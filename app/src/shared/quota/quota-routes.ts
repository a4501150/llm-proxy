import type express from 'express'
import { sendAuthError, validateAuthentication } from '../auth.js'
import { logger } from '../../logger.js'
import { claudeCodeUserAgent } from '../claude-attribution.js'
import { fetchClaudeUsage } from './anthropic.js'
import { fetchCodexUsage } from './openai.js'

function clientIp(req: express.Request): string {
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string') return forwarded.split(',')[0].trim()
  return req.socket.remoteAddress || 'unknown'
}

/**
 * GET /claude/quota — Claude subscription usage windows (5h / weekly /
 * per-model scoped limits / spend) via the OAuth /api/oauth/usage endpoint.
 * Subscription (OAuth) logins only; API-key logins don't expose it.
 */
export async function claudeQuotaHandler(req: express.Request, res: express.Response): Promise<void> {
  const requestId = `claude-quota-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`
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
        message: 'Claude usage requires the subscription (OAuth) login; API-key logins do not expose it'
      }
    })
    return
  }

  try {
    const usage = await fetchClaudeUsage(resolved.token, claudeCodeUserAgent())
    res.status(200).json(usage)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('claude quota endpoint error', { requestId, error: message })
    if (!res.headersSent) {
      res.status(502).json({
        type: 'error',
        error: { type: 'api_error', message: `Proxy error: ${message}` }
      })
    }
  }
}

/**
 * GET /openai/quota — Codex (ChatGPT plan) usage windows via
 * GET chatgpt.com/api/codex/usage, the same request the Codex CLI's app
 * server makes. ChatGPT-plan logins only; API-key logins have metered API
 * billing instead of subscription windows.
 */
export async function openaiQuotaHandler(req: express.Request, res: express.Response): Promise<void> {
  const requestId = `openai-quota-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`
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
        message:
          'Codex usage requires the ChatGPT-plan (OAuth) login; API-key logins use metered billing instead'
      }
    })
    return
  }

  const credentials = tokenManager.getCredentials('openai')
  const accountId =
    typeof credentials?.extra?.accountId === 'string' ? (credentials.extra.accountId as string) : undefined

  try {
    const usage = await fetchCodexUsage(resolved.token, accountId)
    res.status(200).json(usage)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('openai quota endpoint error', { requestId, error: message })
    if (!res.headersSent) {
      res.status(502).json({
        type: 'error',
        error: { type: 'api_error', message: `Proxy error: ${message}` }
      })
    }
  }
}
