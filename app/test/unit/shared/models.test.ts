/**
 * Unit tests for the provider model-listing fetchers
 * (Claude /v1/models and ChatGPT backend-api/models).
 */

import { expect } from 'chai'
import sinon from 'sinon'
import { fetchClaudeModels, fetchChatgptModels } from '../../../src/shared/models/models-routes.js'

let fetchStub: sinon.SinonStub

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 })
}

describe('models fetchers', () => {
  beforeEach(() => {
    fetchStub = sinon.stub(globalThis, 'fetch')
  })

  afterEach(() => {
    sinon.restore()
  })

  describe('fetchClaudeModels', () => {
    it('calls /v1/models with the OAuth scheme headers and parses the list', async () => {
      fetchStub.resolves(
        okResponse({
          data: [
            { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' },
            { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' }
          ]
        })
      )

      const models = (await fetchClaudeModels('token-1')) as {
        data: Array<{ id: string }>
      }

      expect(fetchStub.calledOnce).to.be.true
      const [url, init] = fetchStub.firstCall.args as [string, RequestInit]
      expect(url).to.equal('https://api.anthropic.com/v1/models')
      const headers = new Headers(init?.headers)
      expect(headers.get('authorization')).to.equal('Bearer token-1')
      expect(headers.get('anthropic-version')).to.equal('2023-06-01')
      expect(headers.get('anthropic-beta')).to.equal('oauth-2025-04-20')
      expect(headers.get('user-agent')).to.match(/^claude-cli\//)
      expect(models.data).to.have.lengthOf(2)
      expect(models.data[0]?.id).to.equal('claude-sonnet-4-5')
    })

    it('surfaces non-200 responses as errors', async () => {
      fetchStub.resolves(new Response('denied', { status: 403 }))
      let rejected: Error | null = null
      try {
        await fetchClaudeModels('bad')
      } catch (err) {
        rejected = err as Error
      }
      expect(rejected).to.be.instanceOf(Error)
      expect((rejected as Error).message).to.match(/status 403/)
    })
  })

  describe('fetchChatgptModels', () => {
    it('calls backend-api/models with the codex identity and parses the list', async () => {
      fetchStub.resolves(
        okResponse({
          models: [
            { slug: 'gpt-5.3-codex' },
            { slug: 'gpt-5.3' }
          ]
        })
      )

      const models = (await fetchChatgptModels('token-2')) as {
        models: Array<{ slug: string }>
      }

      expect(fetchStub.calledOnce).to.be.true
      const [url, init] = fetchStub.firstCall.args as [string, RequestInit]
      expect(url).to.equal('https://chatgpt.com/backend-api/models')
      const headers = new Headers(init?.headers)
      expect(headers.get('authorization')).to.equal('Bearer token-2')
      expect(headers.get('user-agent')).to.equal('codex-cli')
      expect(models.models).to.have.lengthOf(2)
    })

    it('surfaces non-200 responses as errors', async () => {
      fetchStub.resolves(new Response('nope', { status: 401 }))
      let rejected: Error | null = null
      try {
        await fetchChatgptModels('expired')
      } catch (err) {
        rejected = err as Error
      }
      expect(rejected).to.be.instanceOf(Error)
      expect((rejected as Error).message).to.match(/status 401/)
    })
  })
})
