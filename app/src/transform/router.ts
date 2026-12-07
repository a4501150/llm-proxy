/**
 * Format-conversion routes (the rewritten transform layer).
 *
 * POST /v1/messages          — Anthropic Messages inbound
 * POST /v1/chat/completions  — OpenAI chat-completions inbound
 *
 * Both normalize to the IR, dispatch to the upstream selected via
 * X-LLM-Provider (see registry.ts), and re-emit in the inbound dialect —
 * streaming or aggregated. The antigravity upstream is guarded by the
 * strict third-party-harness marker gate (provider-gate.ts).
 */
import express from 'express'
import type { Application } from '../declarations.js'
import { logger } from '../logger.js'
import { validateAuthentication } from '../shared/auth.js'
import { logRequestBody } from '../shared/body-log.js'
import { getErrorDetails } from '../shared/errors.js'
import { InboundValidationError, anthropicInboundToIR, openaiInboundToIR } from './normalize.js'
import { checkAntigravityMarkers } from './provider-gate.js'
import { getUpstreamAdapter, VALID_UPSTREAM_IDS } from './registry.js'
import { aggregateIRStream, emitAnthropicMessage, emitAnthropicStream } from './emit-anthropic.js'
import { emitOpenAIMessage, emitOpenAIStream } from './emit-openai.js'
import { UpstreamError } from './upstreams/types.js'

type Dialect = 'anthropic' | 'openai'

function getClientIP(req: express.Request): string {
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string') return forwarded.split(',')[0].trim()
  return req.socket.remoteAddress || 'unknown'
}

interface ErrorShape {
  type: string
  message: string
}

/** Map an error to the inbound dialect's error body shape. */
function errorBodyForDialect(dialect: Dialect, errType: string, message: string): Record<string, unknown> {
  if (dialect === 'anthropic') {
    return { type: 'error', error: { type: errType, message } }
  }
  return { error: { object: 'error', type: errType, message } }
}

async function handleTransformRequest(
  req: express.Request,
  res: express.Response,
  dialect: Dialect
): Promise<void> {
  const startTime = Date.now()
  const requestId = `transform-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
  const clientIP = getClientIP(req)
  res.setHeader('X-Request-Id', requestId)

  const fail = (status: number, errType: string, message: string): void => {
    if (!res.headersSent) {
      res.status(status).json(errorBodyForDialect(dialect, errType, message))
    }
  }

  // 1. Client → proxy auth
  const authResult = validateAuthentication(req, requestId, clientIP)
  if (!authResult.success) {
    fail(authResult.statusCode, 'authentication_error', authResult.error)
    return
  }

  // 2. Provider selection
  const providerHeader = req.headers['x-llm-provider']
  const providerId = typeof providerHeader === 'string' ? providerHeader : ''
  const adapter = getUpstreamAdapter(providerId)
  if (!adapter) {
    fail(
      400,
      'invalid_request_error',
      `X-LLM-Provider header is required. Valid values: ${VALID_UPSTREAM_IDS.join(', ')}`
    )
    return
  }

  // 3. Inbound normalization → IR
  const body = (req.body ?? {}) as Record<string, unknown>
  logRequestBody(`${dialect} transform`, requestId, body)
  const isStreaming = body.stream === true

  let irRequest
  try {
    irRequest = dialect === 'anthropic' ? anthropicInboundToIR(body) : openaiInboundToIR(body)
  } catch (err) {
    if (err instanceof InboundValidationError) {
      fail(400, 'invalid_request_error', err.message)
      return
    }
    throw err
  }

  // 4. Strict marker gate (antigravity upstream only)
  if (adapter.id === 'antigravity') {
    const gate = checkAntigravityMarkers(irRequest)
    if (!gate.ok) {
      logger.warn('antigravity marker gate rejected a request', {
        requestId,
        reason: gate.reason,
        user: authResult.username
      })
      fail(
        400,
        'invalid_request_error',
        `Refused: ${gate.reason}. Third-party harness markers in prompt bodies ` +
          'are a documented cloudcode-pa WAF/ban vector — remove them (or strip them ' +
          'at the client) and retry.'
      )
      return
    }
  }

  // 5. Dispatch upstream and re-emit in the inbound dialect
  const controller = new AbortController()
  res.on('close', () => controller.abort())

  logger.info('transform request dispatched', {
    requestId,
    dialect,
    provider: adapter.id,
    model: irRequest.model,
    streaming: isStreaming,
    user: authResult.username
  })

  try {
    const upstream = await adapter.createStream({
      request: irRequest,
      signal: controller.signal,
      clientHeaders: req.headers,
      app: req.app as unknown as { get(key: string): unknown }
    })

    if (dialect === 'anthropic') {
      if (isStreaming) {
        await emitAnthropicStream(res, upstream)
      } else {
        const message = await aggregateIRStream(upstream)
        emitAnthropicMessage(res, message)
      }
    } else {
      if (isStreaming) {
        await emitOpenAIStream(res, irRequest.model, upstream)
      } else {
        await emitOpenAIMessage(res, irRequest.model, upstream)
      }
    }

    logger.info('transform request completed', {
      requestId,
      duration: `${Date.now() - startTime}ms`,
      provider: adapter.id
    })
  } catch (err) {
    const details = getErrorDetails(err)
    const upstreamErr = err instanceof UpstreamError ? err : null

    logger.error('transform request failed', {
      requestId,
      provider: adapter.id,
      error: details.message,
      status: details.status
    })

    if (res.headersSent) {
      // Mid-stream failure: terminate the SSE stream with an error event.
      if (dialect === 'anthropic') {
        res.write(
          `event: error\ndata: ${JSON.stringify({
            type: 'error',
            error: { type: 'api_error', message: details.message }
          })}\n\n`
        )
      } else {
        res.write(
          `data: ${JSON.stringify({
            error: { message: details.message, type: 'api_error' }
          })}\n\n`
        )
      }
      res.end()
      return
    }

    const status = upstreamErr?.status ?? details.status ?? 500
    if (upstreamErr?.body && typeof upstreamErr.body === 'object') {
      res.status(status).json(upstreamErr.body)
      return
    }
    fail(status, 'api_error', details.errorMessage ?? details.message ?? 'Internal server error')
  }
}

export const setupTransformRoutes = (app: Application): void => {
  const expressApp = app as unknown as express.Application
  expressApp.post('/v1/messages', (req: express.Request, res: express.Response) =>
    handleTransformRequest(req, res, 'anthropic')
  )
  expressApp.post('/v1/chat/completions', (req: express.Request, res: express.Response) =>
    handleTransformRequest(req, res, 'openai')
  )
}
