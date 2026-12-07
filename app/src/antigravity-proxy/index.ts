import type express from 'express'
import type { Application } from '../declarations.js'
import { createReverseProxy } from '../shared/reverse-proxy.js'
import { sendAuthError, validateAuthentication } from '../shared/auth.js'
import {
  API_ENDPOINT,
  DAILY_API_ENDPOINT,
  AICODE_API_ENDPOINT,
  BUSINESS_AICODE_API_ENDPOINT,
  isValidAntigravityUserAgent
} from '../shared/antigravity/constants.js'
import { fetchAvailableModels, loadCodeAssist } from '../shared/antigravity/discovery.js'
import { getAICodeToken } from '../shared/antigravity/aicode-token.js'
import { retrieveUserQuotaSummary } from '../shared/antigravity/quota.js'
import {
  antigravityRelayFetch,
  antigravityRelayUpstream,
  AntigravityRelayUnavailableError
} from '../shared/antigravity/tls-sidecar.js'
import { logger } from '../logger.js'

// A client already presenting a fully-official Antigravity Hub user-agent
// keeps it. A missing, non-antigravity, or malformed antigravity UA (a
// misconfigured fingerprint that risks the account) is replaced by the
// proxy's official UA.
const preserveAntigravityUserAgent = isValidAntigravityUserAgent

// Main Code Assist endpoints: generateContent / streamGenerateContent /
// countTokens / fetchAvailableModels. The client builds the v1internal
// envelope; the proxy injects the OAuth token and Antigravity UA.
const antigravityProxyHandler = createReverseProxy({
  providerId: 'antigravity',
  upstreamBaseUrl: API_ENDPOINT,
  stripPrefix: '/antigravity',
  requestIdPrefix: 'antigravity',
  relayUpstream: antigravityRelayUpstream,
  requireRelay: true,
  preserveClientUserAgent: preserveAntigravityUserAgent
})

// Discovery/onboarding host (loadCodeAssist, onboardUser + LRO poll)
const antigravityDailyProxyHandler = createReverseProxy({
  providerId: 'antigravity',
  upstreamBaseUrl: DAILY_API_ENDPOINT,
  stripPrefix: '/antigravity/daily',
  requestIdPrefix: 'antigravity-daily',
  relayUpstream: antigravityRelayUpstream,
  requireRelay: true,
  preserveClientUserAgent: preserveAntigravityUserAgent
})

// AICode endpoints (v1alpha, incl. claimBankedQuotaReset) — these require the
// downscoped auth/aicode token, which only the proxy can mint (it holds the
// refresh token)
const antigravityAicodeProxyHandler = createReverseProxy({
  providerId: 'antigravity',
  upstreamBaseUrl: AICODE_API_ENDPOINT,
  stripPrefix: '/antigravity/aicode',
  requestIdPrefix: 'antigravity-aicode',
  resolveToken: (forceRefresh) => getAICodeToken(forceRefresh),
  relayUpstream: antigravityRelayUpstream,
  requireRelay: true,
  preserveClientUserAgent: preserveAntigravityUserAgent
})

const antigravityBusinessAicodeProxyHandler = createReverseProxy({
  providerId: 'antigravity',
  upstreamBaseUrl: BUSINESS_AICODE_API_ENDPOINT,
  stripPrefix: '/antigravity/business-aicode',
  requestIdPrefix: 'antigravity-business-aicode',
  resolveToken: (forceRefresh) => getAICodeToken(forceRefresh),
  relayUpstream: antigravityRelayUpstream,
  requireRelay: true,
  preserveClientUserAgent: preserveAntigravityUserAgent
})

/**
 * GET /antigravity/models — convenience model-catalog endpoint. Fills in the
 * discovered cloudaicompanion project and the OAuth token so the client does
 * not need either; clients may also call fetchAvailableModels directly
 * through the /antigravity passthrough.
 */
export async function modelsHandler(req: express.Request, res: express.Response): Promise<void> {
  const requestId = `antigravity-models-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`
  const clientIP =
    (typeof req.headers['x-forwarded-for'] === 'string' &&
      req.headers['x-forwarded-for'].split(',')[0].trim()) ||
    req.socket.remoteAddress ||
    'unknown'

  const authResult = validateAuthentication(req, requestId, clientIP)
  if (!authResult.success) {
    sendAuthError(res, authResult.statusCode, authResult.error)
    return
  }

  // Lazy import to avoid circular dependencies (matches the proxy factory)
  const { tokenManager } = await import('../shared/oauth/token-manager.js')

  const credentials = tokenManager.getCredentials('antigravity')
  if (!credentials) {
    sendAuthError(res, 401, 'Antigravity not authenticated — complete OAuth login at /oauth')
    return
  }

  try {
    const resolved = await tokenManager.getToken('antigravity')

    let projectId = credentials.extra?.cloudaicompanionProject as string | undefined
    if (!projectId) {
      // On-demand discovery — persist the result for later requests
      const info = await loadCodeAssist(resolved.token, (url, init) =>
        antigravityRelayFetch(url, init ?? {}, credentials)
      )
      const extra = credentials.extra ?? {}
      if (info.cloudaicompanionProject) extra.cloudaicompanionProject = info.cloudaicompanionProject
      if (info.currentTier) extra.currentTier = info.currentTier
      if (info.paidTier) extra.paidTier = info.paidTier
      if (info.region) extra.region = info.region
      credentials.extra = extra
      tokenManager.updateCredentials('antigravity', credentials)
      projectId = info.cloudaicompanionProject
    }

    if (!projectId) {
      res.status(500).json({
        type: 'error',
        error: {
          type: 'api_error',
          message:
            'No cloudaicompanion project for this account — onboard via POST /antigravity/daily/v1internal:onboardUser, then retry'
        }
      })
      return
    }

    const models = await fetchAvailableModels(resolved.token, projectId, (url, init) =>
      antigravityRelayFetch(url, init ?? {}, credentials)
    )
    res.status(200).json(models)
  } catch (err) {
    if (err instanceof AntigravityRelayUnavailableError) {
      if (!res.headersSent)
        res.status(503).json({ type: 'error', error: { type: 'api_error', message: err.message } })
      return
    }
    const message = err instanceof Error ? err.message : String(err)
    logger.error('antigravity models endpoint error', { requestId, error: message })
    if (!res.headersSent) {
      res.status(502).json({
        type: 'error',
        error: { type: 'api_error', message: `Proxy error: ${message}` }
      })
    }
  }
}

/**
 * GET /antigravity/quota — subscription usage quota (5h / weekly windows)
 * via v1internal:retrieveUserQuotaSummary, with the discovered project and
 * OAuth token filled in like /antigravity/models. Control-plane read: the
 * quota alone is not a ban probe (banned accounts still get 200 here).
 */
export async function quotaHandler(req: express.Request, res: express.Response): Promise<void> {
  const requestId = `antigravity-quota-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`
  const clientIP =
    (typeof req.headers['x-forwarded-for'] === 'string' &&
      req.headers['x-forwarded-for'].split(',')[0].trim()) ||
    req.socket.remoteAddress ||
    'unknown'

  const authResult = validateAuthentication(req, requestId, clientIP)
  if (!authResult.success) {
    sendAuthError(res, authResult.statusCode, authResult.error)
    return
  }

  const { tokenManager } = await import('../shared/oauth/token-manager.js')

  const credentials = tokenManager.getCredentials('antigravity')
  if (!credentials) {
    sendAuthError(res, 401, 'Antigravity not authenticated — complete OAuth login at /oauth')
    return
  }

  try {
    const resolved = await tokenManager.getToken('antigravity')

    let projectId = credentials.extra?.cloudaicompanionProject as string | undefined
    if (!projectId) {
      const info = await loadCodeAssist(resolved.token, (url, init) =>
        antigravityRelayFetch(url, init ?? {}, credentials)
      )
      if (info.cloudaicompanionProject) {
        const extra = credentials.extra ?? {}
        extra.cloudaicompanionProject = info.cloudaicompanionProject
        credentials.extra = extra
        tokenManager.updateCredentials('antigravity', credentials)
        projectId = info.cloudaicompanionProject
      }
    }

    if (!projectId) {
      res.status(500).json({
        type: 'error',
        error: {
          type: 'api_error',
          message:
            'No cloudaicompanion project for this account — onboard via POST /antigravity/daily/v1internal:onboardUser, then retry'
        }
      })
      return
    }

    const quota = await retrieveUserQuotaSummary(resolved.token, projectId, (url, init) =>
      antigravityRelayFetch(url, init ?? {}, credentials)
    )
    res.status(200).json(quota)
  } catch (err) {
    if (err instanceof AntigravityRelayUnavailableError) {
      if (!res.headersSent)
        res.status(503).json({ type: 'error', error: { type: 'api_error', message: err.message } })
      return
    }
    const message = err instanceof Error ? err.message : String(err)
    logger.error('antigravity quota endpoint error', { requestId, error: message })
    if (!res.headersSent) {
      res.status(502).json({
        type: 'error',
        error: { type: 'api_error', message: `Proxy error: ${message}` }
      })
    }
  }
}

export const setupAntigravityProxy = (app: Application): void => {
  const expressApp = app as unknown as express.Application

  // Specific mounts and routes must be registered before the generic
  // /antigravity prefix mount
  expressApp.use('/antigravity/daily', antigravityDailyProxyHandler)
  expressApp.use('/antigravity/aicode', antigravityAicodeProxyHandler)
  expressApp.use('/antigravity/business-aicode', antigravityBusinessAicodeProxyHandler)
  expressApp.get('/antigravity/models', modelsHandler)
  expressApp.get('/antigravity/quota', quotaHandler)
  expressApp.use('/antigravity', antigravityProxyHandler)
}
