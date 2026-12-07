/**
 * Integration tests for the Antigravity proxy mounts and models endpoint
 */

import { expect } from '../../setup'
import request from 'supertest'
import express from 'express'
import { json } from 'express'
import sinon from 'sinon'
import { setupAntigravityProxy } from '../../../src/antigravity-proxy'
import { tokenManager } from '../../../src/shared/oauth/token-manager.js'
import type { Application } from '../../../src/declarations'
import { mockUsers } from '../../fixtures/mock-data'
import { resetAntigravityRelay } from '../../../src/shared/antigravity/tls-sidecar.js'

const VALID_AUTH = { Authorization: 'Bearer test-secret-1' }
const RELAY_BASE = 'http://127.0.0.1:45678'

/** Effective URL of a relay-routed fetch (X-Target-Url header). */
function targetUrl(input: unknown, init?: RequestInit): string {
  const headers = new Headers(init?.headers)
  return headers.get('X-Target-Url') ?? String(input)
}

function makeApp(): express.Application {
  const app = express()
  app.use(json())
  app.set('users', mockUsers)
  setupAntigravityProxy(app as unknown as Application)
  return app
}

function seedCredentials(project?: string): void {
  tokenManager.updateCredentials('antigravity', {
    accessToken: 'antigravity-access-token',
    refreshToken: 'antigravity-refresh-token',
    expiresAt: Date.now() + 3600_000,
    extra: project ? { cloudaicompanionProject: project } : {}
  })
}

describe('Antigravity proxy', () => {
  let fetchStub: sinon.SinonStub

  beforeEach(() => {
    tokenManager.deleteCredentials('antigravity')
    // The relay is mandatory: fake a running relay and route the stub on
    // X-Target-Url like the real sidecar.
    process.env.ANTIGRAVITY_TLS_SIDECAR = RELAY_BASE
    resetAntigravityRelay()
    fetchStub = sinon.stub(globalThis, 'fetch')
  })

  afterEach(() => {
    tokenManager.deleteCredentials('antigravity')
    sinon.restore()
    delete process.env.ANTIGRAVITY_TLS_SIDECAR
    resetAntigravityRelay()
  })

  describe('mounts enforce client authentication', () => {
    const unauthenticatedCases: [string, string][] = [
      ['POST', '/antigravity/v1internal:generateContent'],
      ['POST', '/antigravity/daily/v1internal:loadCodeAssist'],
      ['POST', '/antigravity/aicode/v1alpha:claimBankedQuotaReset'],
      ['POST', '/antigravity/business-aicode/v1alpha:claimBankedQuotaReset'],
      ['GET', '/antigravity/models']
    ]

    for (const [method, path] of unauthenticatedCases) {
      it(`returns 401 for unauthenticated ${method} ${path}`, async () => {
        const app = makeApp()
        const response = await request(app)[method.toLowerCase() as 'get' | 'post'](path).send({})
        expect(response.status).to.equal(401)
        expect(response.body.error.type).to.equal('authentication_error')
      })
    }

    it('aicode mount surfaces missing credentials as 401 with a login hint', async () => {
      const app = makeApp()
      const response = await request(app)
        .post('/antigravity/aicode/v1alpha:claimBankedQuotaReset')
        .set(VALID_AUTH)
        .send({ resetId: 'reset-1' })

      expect(response.status).to.equal(401)
      expect(response.body.error.message).to.match(/complete login at \/oauth/)
    })
  })

  describe('GET /antigravity/models', () => {
    it('returns the catalog using the stored project without discovery', async () => {
      seedCredentials('proj-123')
      fetchStub.resolves(new Response(JSON.stringify({ models: { 'gemini-3-flash': {} } }), { status: 200 }))

      const app = makeApp()
      const response = await request(app).get('/antigravity/models').set(VALID_AUTH)

      expect(response.status).to.equal(200)
      expect(response.body.models).to.exist

      expect(fetchStub.callCount).to.equal(1)
      const [fetchUrl, init] = fetchStub.firstCall.args as [string, RequestInit]
      // The request egressed through the mandatory relay (X-Target-Url routing)
      expect(fetchUrl).to.equal(RELAY_BASE)
      expect(targetUrl(fetchUrl, init)).to.equal(
        'https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels'
      )
      expect(JSON.parse(String(init.body))).to.deep.equal({ project: 'proj-123' })
      // Antigravity UA and Bearer injection (headers ride as a Headers instance)
      const headers = new Headers(init.headers)
      expect(headers.get('user-agent')).to.match(/^antigravity\/hub\//)
      expect(headers.get('x-target-url')).to.equal(
        'https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels'
      )
      expect(headers.get('authorization')).to.equal('Bearer antigravity-access-token')
    })

    it('discovers the project on demand and persists it', async () => {
      seedCredentials()
      fetchStub.callsFake(async (input: unknown, init?: RequestInit) => {
        const url = targetUrl(input, init)
        if (url.includes('loadCodeAssist')) {
          return new Response(
            JSON.stringify({
              cloudaicompanionProject: { id: 'proj-discovered' },
              currentTier: { id: 'tier-individual' }
            }),
            { status: 200 }
          )
        }
        if (url.includes('fetchAvailableModels')) {
          return new Response(JSON.stringify({ models: {} }), { status: 200 })
        }
        throw new Error(`unexpected fetch: ${url}`)
      })

      const app = makeApp()
      const response = await request(app).get('/antigravity/models').set(VALID_AUTH)

      expect(response.status).to.equal(200)
      const stored = tokenManager.getCredentials('antigravity')
      expect(stored?.extra?.cloudaicompanionProject).to.equal('proj-discovered')
      expect(stored?.extra?.currentTier).to.equal('tier-individual')
    })

    it('returns 500 with an onboard hint when discovery yields no project', async () => {
      seedCredentials()
      fetchStub.resolves(new Response(JSON.stringify({}), { status: 200 }))

      const app = makeApp()
      const response = await request(app).get('/antigravity/models').set(VALID_AUTH)

      expect(response.status).to.equal(500)
      expect(response.body.error.message).to.match(/onboard/)
    })

    it('returns 401 when antigravity is not logged in', async () => {
      const app = makeApp()
      const response = await request(app).get('/antigravity/models').set(VALID_AUTH)

      expect(response.status).to.equal(401)
      expect(response.body.error.message).to.match(/\/oauth/)
    })

    it('fails fast with 503 when the TLS relay is unavailable (no native fallback)', async () => {
      // An explicit missing path skips auto-provisioning -> relay unavailable
      process.env.ANTIGRAVITY_TLS_SIDECAR = '/nonexistent/ag-tls'
      resetAntigravityRelay()
      seedCredentials('proj-123')

      const app = makeApp()
      const response = await request(app).get('/antigravity/models').set(VALID_AUTH)

      expect(response.status).to.equal(503)
      expect(response.body.error.message).to.match(/ag-tls TLS relay/)
      expect(fetchStub.callCount).to.equal(0)
    })
  })
})
