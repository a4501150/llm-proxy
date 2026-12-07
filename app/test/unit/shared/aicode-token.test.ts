/**
 * Unit tests for the antigravity aicode downscoped-token module
 */

import { expect } from 'chai'
import sinon from 'sinon'
import { AICodeNotEntitledError, getAICodeToken } from '../../../src/shared/antigravity/aicode-token.js'
import { tokenManager } from '../../../src/shared/oauth/token-manager.js'
import type { ProviderCredentials } from '../../../src/shared/oauth/types.js'

const AICODE_SCOPE = 'https://www.googleapis.com/auth/aicode'

let fetchStub: sinon.SinonStub

function makeCredentials(extra: Record<string, unknown> = {}): ProviderCredentials {
  return {
    accessToken: 'main-access-token',
    refreshToken: 'main-refresh-token',
    expiresAt: Date.now() + 3600_000,
    extra
  }
}

function setCredentials(extra: Record<string, unknown> = {}): void {
  tokenManager.updateCredentials('antigravity', makeCredentials(extra))
}

/** Configure the beforeEach stub with a fresh Response per call — a Response body can only be read once. */
function stubFetch(body: unknown, status = 200): sinon.SinonStub {
  return fetchStub.callsFake(async () => {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' }
    })
  })
}

/** chai-as-promised is not installed; assert rejection shape manually */
async function expectRejection(
  promise: Promise<unknown>,
  match: RegExp | typeof AICodeNotEntitledError
): Promise<unknown> {
  let caught: unknown
  try {
    await promise
  } catch (err) {
    caught = err
  }
  expect(caught, 'expected the promise to reject').to.exist
  if (match === AICodeNotEntitledError) {
    expect(caught).to.be.instanceOf(AICodeNotEntitledError)
  } else {
    expect((caught as Error).message).to.match(match)
  }
  return caught
}

describe('Antigravity aicode token', () => {
  beforeEach(() => {
    // Fresh credentials reset any cached token/cooldown between tests
    setCredentials()
    fetchStub = sinon.stub(globalThis, 'fetch')
  })

  afterEach(() => {
    tokenManager.deleteCredentials('antigravity')
    sinon.restore()
  })

  it('mints a token with the exact aicode scope and persists it', async () => {
    fetchStub.callsFake(async () => {
      return new Response(
        JSON.stringify({ access_token: 'aicode-1', expires_in: 3600, scope: AICODE_SCOPE }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    })

    const resolved = await getAICodeToken()
    expect(resolved.type).to.equal('oauth')
    expect(resolved.token).to.equal('aicode-1')

    // Exchange used the refresh grant restricted to the aicode scope
    const [url, init] = fetchStub.firstCall.args as [string, RequestInit]
    expect(url).to.equal('https://oauth2.googleapis.com/token')
    const body = new URLSearchParams(String(init.body))
    expect(body.get('grant_type')).to.equal('refresh_token')
    expect(body.get('refresh_token')).to.equal('main-refresh-token')
    expect(body.get('scope')).to.equal(AICODE_SCOPE)

    // Persisted for later requests
    const stored = tokenManager.getCredentials('antigravity')
    const cached = stored?.extra?.aicodeToken as { token: string; expiresAt: number }
    expect(cached.token).to.equal('aicode-1')
  })

  it('uses the cached token without re-minting', async () => {
    stubFetch({ access_token: 'aicode-1', expires_in: 3600, scope: AICODE_SCOPE })
    await getAICodeToken()
    await getAICodeToken()
    expect(fetchStub.callCount).to.equal(1)
  })

  it('forceRefresh bypasses the cache but not the cooldown', async () => {
    stubFetch({ access_token: 'aicode-2', expires_in: 3600, scope: AICODE_SCOPE })
    await getAICodeToken()
    await getAICodeToken(true)
    expect(fetchStub.callCount).to.equal(2)
    const resolved = await getAICodeToken()
    expect(resolved.token).to.equal('aicode-2')
  })

  it('caps the TTL at 24 hours', async () => {
    stubFetch({ access_token: 'aicode-1', expires_in: 100000, scope: AICODE_SCOPE })
    const before = Date.now()
    await getAICodeToken()
    const cached = tokenManager.getCredentials('antigravity')?.extra?.aicodeToken as {
      expiresAt: number
    }
    expect(cached.expiresAt).to.be.at.most(before + 24 * 60 * 60 * 1000 + 1000)
  })

  it('rejects grants with the wrong scope and enters cooldown', async () => {
    stubFetch({
      access_token: 'aicode-1',
      expires_in: 3600,
      scope: `${AICODE_SCOPE} https://www.googleapis.com/auth/cloud-platform`
    })

    await expectRejection(getAICodeToken(), AICodeNotEntitledError)

    const stored = tokenManager.getCredentials('antigravity')
    const cooldownUntil = stored?.extra?.aicodeCooldownUntil as number
    expect(cooldownUntil).to.be.a('number').and.to.be.greaterThan(Date.now())

    // Cooldown blocks further attempts without touching Google
    const callsBefore = fetchStub.callCount
    await expectRejection(getAICodeToken(true), AICodeNotEntitledError)
    expect(fetchStub.callCount).to.equal(callsBefore)
  })

  it('rejects in-band error grants with cooldown', async () => {
    stubFetch({ error: 'invalid_scope', error_description: 'not entitled' }, 400)

    await expectRejection(getAICodeToken(), AICodeNotEntitledError)
    expect(tokenManager.getCredentials('antigravity')?.extra?.aicodeCooldownUntil).to.exist
  })

  it('does not enter cooldown on network failures', async () => {
    fetchStub.rejects(new Error('ECONNREFUSED'))

    await expectRejection(getAICodeToken(), /ECONNREFUSED/)
    expect(tokenManager.getCredentials('antigravity')?.extra?.aicodeCooldownUntil).to.not.exist
  })

  it('requires antigravity credentials', async () => {
    tokenManager.deleteCredentials('antigravity')
    await expectRejection(getAICodeToken(), /complete login at \/oauth/)
  })
})
