/**
 * Unit tests for the provider subscription-usage fetchers
 * (Claude /api/oauth/usage and Codex /api/codex/usage).
 */

import { expect } from 'chai'
import sinon from 'sinon'
import { fetchClaudeUsage } from '../../../src/shared/quota/anthropic.js'
import { fetchCodexUsage } from '../../../src/shared/quota/openai.js'

let fetchStub: sinon.SinonStub

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 })
}

describe('quota fetchers', () => {
  beforeEach(() => {
    fetchStub = sinon.stub(globalThis, 'fetch')
  })

  afterEach(() => {
    sinon.restore()
  })

  describe('fetchClaudeUsage', () => {
    it('calls /api/oauth/usage with the OAuth scheme headers and parses windows', async () => {
      fetchStub.resolves(
        okResponse({
          five_hour: { utilization: 42.5, resets_at: '2026-12-08T00:00:00Z' },
          seven_day: { utilization: 10, resets_at: '2026-12-14T00:00:00Z' },
          limits: [
            {
              kind: 'weekly_scoped',
              scope: { model: { display_name: 'Opus' } },
              percent: 5,
              resets_at: '2026-12-14T00:00:00Z'
            }
          ]
        })
      )

      const usage = await fetchClaudeUsage('token-1', 'claude-cli/2.1.337 (external, cli)')

      expect(fetchStub.calledOnce).to.be.true
      const [url, init] = fetchStub.firstCall.args as [string, RequestInit]
      expect(url).to.equal('https://api.anthropic.com/api/oauth/usage')
      const headers = new Headers(init?.headers)
      expect(headers.get('authorization')).to.equal('Bearer token-1')
      expect(headers.get('anthropic-beta')).to.equal('oauth-2025-04-20')
      expect(headers.get('user-agent')).to.equal('claude-cli/2.1.337 (external, cli)')
      expect(usage.five_hour?.utilization).to.equal(42.5)
      expect(usage.limits?.[0]?.scope?.model?.display_name).to.equal('Opus')
    })

    it('surfaces non-200 responses as errors', async () => {
      fetchStub.resolves(new Response('nope', { status: 401 }))
      let rejected: Error | null = null
      try {
        await fetchClaudeUsage('expired', 'ua')
      } catch (err) {
        rejected = err as Error
      }
      expect(rejected).to.be.instanceOf(Error)
      expect((rejected as Error).message).to.match(/status 401/)
    })
  })

  describe('fetchCodexUsage', () => {
    it('calls /api/codex/usage with codex-cli identity and the account header', async () => {
      fetchStub.resolves(
        okResponse({
          rate_limits: { rate_limit: [{ window_minutes: 300, used_percent: 20, plan_type: 'plus' }] },
          account_id: 'acc-1'
        })
      )

      const usage = await fetchCodexUsage('token-2', 'acc-1')

      expect(fetchStub.calledOnce).to.be.true
      const [url, init] = fetchStub.firstCall.args as [string, RequestInit]
      expect(url).to.equal('https://chatgpt.com/api/codex/usage')
      const headers = new Headers(init?.headers)
      expect(headers.get('authorization')).to.equal('Bearer token-2')
      expect(headers.get('user-agent')).to.equal('codex-cli')
      expect(headers.get('chatgpt-account-id')).to.equal('acc-1')
      expect(usage.rate_limits?.rate_limit?.[0]?.window_minutes).to.equal(300)
    })

    it('omits the account header when no multi-workspace account is known', async () => {
      fetchStub.resolves(okResponse({ rate_limits: {} }))

      await fetchCodexUsage('token-3')

      const [, init] = fetchStub.firstCall.args as [string, RequestInit]
      const headers = new Headers(init?.headers)
      expect(headers.has('chatgpt-account-id')).to.be.false
    })

    it('surfaces non-200 responses as errors', async () => {
      fetchStub.resolves(new Response('denied', { status: 403 }))
      let rejected: Error | null = null
      try {
        await fetchCodexUsage('bad', 'acc')
      } catch (err) {
        rejected = err as Error
      }
      expect(rejected).to.be.instanceOf(Error)
      expect((rejected as Error).message).to.match(/status 403/)
    })
  })
})
