import type express from 'express'
import { sendAuthError, validateAuthentication } from '../auth.js'
import { logger } from '../../logger.js'
import { claudeCodeUserAgent } from '../claude-attribution.js'

const ANTHROPIC_MODELS_URL = 'https://api.anthropic.com/v1/models'
const CHATGPT_MODELS_URL = 'https://chatgpt.com/backend-api/models'

function clientIp(req: express.Request): string {
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string') return forwarded.split(',')[0].trim()
  return req.socket.remoteAddress || 'unknown'
}

/**
 * GET /v1/models with the subscription OAuth token — the documented
 * Anthropic Models API. With an OAuth login the request carries the OAuth
 * app scheme (anthropic-beta + Claude Code user-agent) like the usage
 * endpoint.
 */
export async function fetchClaudeModels(accessToken: string): Promise<unknown> {
  const response = await fetch(ANTHROPIC_MODELS_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': claudeCodeUserAgent()
    }
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(
      `Claude models returned status ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`
    )
  }
  const data = await response.json()
  logger.info('Claude models fetched', {
    count: (data as { data?: unknown[] })?.data?.length ?? 0
  })
  return data
}

/**
 * GET chatgpt.com/backend-api/models with the ChatGPT OAuth token — the
 * ChatGPT backend's REST model list (the same family of endpoints the codex
 * client's auth uses; the codex-specific catalog rides the app-server gRPC
 * channel, which a plain REST proxy cannot reach).
 */
export async function fetchChatgptModels(accessToken: string): Promise<unknown> {
  const response = await fetch(CHATGPT_MODELS_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': 'codex-cli'
    }
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(
      `ChatGPT models returned status ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`
    )
  }
  const data = await response.json()
  logger.info('ChatGPT models fetched', {
    count: (data as { models?: unknown[] })?.models?.length ?? 0
  })
  return data
}

/**
 * GET /claude/models — the account's available Claude models via the
 * documented /v1/models API, with the proxy's OAuth token filled in.
 */
export async function claudeModelsHandler(
  req: express.Request,
  res: express.Response
): Promise<void> {
  const requestId = `claude-models-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`
  const authResult = validateAuthentication(req, requestId, clientIp(req))
  if (!authResult.success) {
    sendAuthError(res, authResult.statusCode, authResult.error)
    return
  }

  const { tokenManager } = await import('../oauth/token-manager.js')
  const resolved = await tokenManager.getToken('anthropic')
  if (resolved.type !== 'oauth') {
    res.status(400).json({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'Claude models listing requires the subscription (OAuth) login'
      }
    })
    return
  }

  try {
    res.status(200).json(await fetchClaudeModels(resolved.token))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('claude models endpoint error', { requestId, error: message })
    if (!res.headersSent) {
      res.status(502).json({
        type: 'error',
        error: { type: 'api_error', message: `Proxy error: ${message}` }
      })
    }
  }
}

/**
 * GET /openai/models — the ChatGPT backend model list with the proxy's
 * OAuth token filled in (ChatGPT-plan logins; API-key logins can call the
 * /openai passthrough against api.openai.com/v1/models directly).
 */
export async function openaiModelsHandler(
  req: express.Request,
  res: express.Response
): Promise<void> {
  const requestId = `openai-models-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`
  const authResult = validateAuthentication(req, requestId, clientIp(req))
  if (!authResult.success) {
    sendAuthError(res, authResult.statusCode, authResult.error)
    return
  }

  const { tokenManager } = await import('../oauth/token-manager.js')
  const resolved = await tokenManager.getToken('openai')
  if (resolved.type !== 'oauth') {
    res.status(400).json({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'ChatGPT models listing requires the ChatGPT-plan (OAuth) login; API-key logins can use the /openai passthrough directly'
      }
    })
    return
  }

  try {
    res.status(200).json(await fetchChatgptModels(resolved.token))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('openai models endpoint error', { requestId, error: message })
    if (!res.headersSent) {
      res.status(502).json({
        type: 'error',
        error: { type: 'api_error', message: `Proxy error: ${message}` }
      })
    }
  }
}
