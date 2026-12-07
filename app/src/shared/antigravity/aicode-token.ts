import { logger } from '../../logger.js'
import { tokenManager } from '../oauth/token-manager.js'
import { antigravityEgressInit } from './egress.js'
import type { ProviderCredentials, ResolvedToken } from '../oauth/types.js'

/**
 * Downscoped auth/aicode tokens for the aicode.googleapis.com endpoints.
 *
 * Minted via a standard OAuth refresh-token grant restricted to the single
 * aicode scope (mirrors CLIProxyAPI's antigravity provider). The refresh
 * token never leaves the proxy, so the proxy must mint these on the client's
 * behalf. Accounts not entitled to the scope get a 1-hour cooldown before we
 * retry, matching the Antigravity Hub behavior.
 */

const AICODE_SCOPE = 'https://www.googleapis.com/auth/aicode'
const AICODE_TTL_CAP_MS = 24 * 60 * 60 * 1000
const AICODE_COOLDOWN_MS = 60 * 60 * 1000
const AICODE_EXPIRY_BUFFER_MS = 60 * 1000

interface AICodeTokenState {
  token: string
  expiresAt: number
}

export class AICodeNotEntitledError extends Error {
  constructor(detail: string) {
    super(`Antigravity account not entitled to auth/aicode: ${detail}`)
    this.name = 'AICodeNotEntitledError'
  }
}

interface AICodeGrant {
  scope?: string
  access_token?: string
  expires_in?: number
  error?: string | { message?: string }
}

function isEntitledScope(scope: unknown): boolean {
  return typeof scope === 'string' && scope.trim().split(/\s+/).join(' ') === AICODE_SCOPE
}

function grantErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message?: unknown }).message ?? 'unknown error')
  }
  return 'unknown error'
}

function setCooldown(credentials: ProviderCredentials, reason: string): void {
  const extra = credentials.extra ?? {}
  extra.aicodeCooldownUntil = Date.now() + AICODE_COOLDOWN_MS
  credentials.extra = extra
  tokenManager.updateCredentials('antigravity', credentials)
  logger.warn('Antigravity aicode token rejected — cooling down 1h', { reason })
}

async function mintAICodeToken(credentials: ProviderCredentials): Promise<ResolvedToken> {
  const provider = tokenManager.getProviders().find((p) => p.id === 'antigravity')
  if (!provider) {
    throw new Error('antigravity provider not registered')
  }
  if (!credentials.refreshToken) {
    throw new Error('No antigravity refresh token; re-login at /oauth')
  }

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: credentials.refreshToken,
    client_id: provider.clientId,
    client_secret: provider.clientSecret ?? '',
    scope: AICODE_SCOPE
  })

  logger.info('Minting antigravity aicode token')

  let response: Response
  try {
    response = await fetch(provider.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      ...antigravityEgressInit(credentials)
    })
  } catch (err) {
    // Network failure — no cooldown, retryable
    throw new Error(`aicode token exchange request failed: ${(err as Error).message}`)
  }

  const raw = await response.text()
  let grant: AICodeGrant = {}
  try {
    grant = JSON.parse(raw) as AICodeGrant
  } catch {
    // Non-JSON error body
  }

  if (!response.ok || grant.error !== undefined) {
    const reason = grant.error
      ? grantErrorMessage(grant.error)
      : `status ${response.status}: ${raw.slice(0, 200)}`
    setCooldown(credentials, reason)
    throw new AICodeNotEntitledError(reason)
  }

  if (typeof grant.access_token !== 'string' || !grant.access_token) {
    setCooldown(credentials, 'exchange returned no access token')
    throw new AICodeNotEntitledError('exchange returned no access token')
  }

  if (!isEntitledScope(grant.scope)) {
    setCooldown(credentials, `granted scope ${JSON.stringify(grant.scope)}`)
    throw new AICodeNotEntitledError(
      `exchange did not grant the exact ${AICODE_SCOPE} scope (got ${JSON.stringify(grant.scope)})`
    )
  }

  const expiresIn = typeof grant.expires_in === 'number' ? grant.expires_in : 0
  if (expiresIn <= 0) {
    setCooldown(credentials, 'exchange returned no usable lifetime')
    throw new AICodeNotEntitledError('exchange returned no usable lifetime')
  }

  const expiresAt = Date.now() + Math.min(expiresIn * 1000, AICODE_TTL_CAP_MS)
  const extra = credentials.extra ?? {}
  extra.aicodeToken = { token: grant.access_token, expiresAt } satisfies AICodeTokenState
  delete extra.aicodeCooldownUntil
  credentials.extra = extra
  tokenManager.updateCredentials('antigravity', credentials)
  logger.info('Antigravity aicode token minted', { expiresAt: new Date(expiresAt).toISOString() })

  return { type: 'oauth', token: grant.access_token, extra: credentials.extra }
}

let inFlight: Promise<ResolvedToken> | null = null

/**
 * Resolve a downscoped auth/aicode token. `forceRefresh` bypasses the cache
 * (used by the reverse-proxy 401/403 retry path) but never bypasses the
 * entitlement cooldown.
 */
export async function getAICodeToken(forceRefresh = false): Promise<ResolvedToken> {
  const credentials = tokenManager.getCredentials('antigravity')
  if (!credentials) {
    throw new Error('No antigravity credentials; complete login at /oauth')
  }

  const extra = credentials.extra ?? {}
  if (typeof extra.aicodeCooldownUntil === 'number' && Date.now() < extra.aicodeCooldownUntil) {
    throw new AICodeNotEntitledError(`in cooldown until ${new Date(extra.aicodeCooldownUntil).toISOString()}`)
  }

  const cached = extra.aicodeToken as AICodeTokenState | undefined
  if (!forceRefresh && cached && cached.expiresAt > Date.now() + AICODE_EXPIRY_BUFFER_MS) {
    return { type: 'oauth', token: cached.token, extra }
  }

  // Deduplicate concurrent mints (a forced refresh still waits on an
  // in-flight mint — its result is equally fresh)
  if (inFlight) return inFlight
  inFlight = mintAICodeToken(credentials).finally(() => {
    inFlight = null
  })
  return inFlight
}
