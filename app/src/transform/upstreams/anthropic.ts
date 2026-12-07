/**
 * Claude upstream: IR is Anthropic-shaped, so the outbound body is
 * near-identity. The proxy's Claude Code attribution (headers + billing
 * system blocks + metadata.user_id) is applied unless the inbound client
 * is itself a confirmed Claude Code client.
 *
 * Auth: tokenManager('anthropic') — OAuth (Bearer + oauth beta) or an
 * env API key. Anthropic SSE frames are already IR events (same names),
 * so the stream mapping is a passthrough cast.
 */
import type { IncomingHttpHeaders } from 'http'
import { tokenManager } from '../../shared/oauth/token-manager.js'
import {
  applyClaudeAttributionToBody,
  claudeCodeUserAgent,
  computeClaudeAttribution,
  ensureDeviceId
} from '../../shared/claude-attribution.js'
import type { IRMessageRequest, IRStreamingResponse } from '../../shared/ir/types.js'
import { assembleSseFrames } from '../sse-frames.js'
import { assertUpstreamOk, type UpstreamAdapter, type UpstreamRequestContext } from './types.js'

const MESSAGES_URL = 'https://api.anthropic.com/v1/messages'

function irToAnthropicBody(request: IRMessageRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model,
    messages: request.messages,
    max_tokens: request.max_tokens,
    stream: true
  }
  if (request.system) body.system = request.system
  if (request.tools) body.tools = request.tools
  if (request.tool_choice) body.tool_choice = request.tool_choice
  if (request.thinking) body.thinking = request.thinking
  if (request.temperature !== undefined) body.temperature = request.temperature
  if (request.stop_sequences) body.stop_sequences = request.stop_sequences
  if (request.metadata) body.metadata = request.metadata
  return body
}

async function createStream(ctx: UpstreamRequestContext): Promise<IRStreamingResponse> {
  const resolved = await tokenManager.getToken('anthropic')

  let headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    'User-Agent': claudeCodeUserAgent()
  }
  if (resolved.type === 'oauth') {
    headers.Authorization = `Bearer ${resolved.token}`
    headers['anthropic-beta'] = 'oauth-2025-04-20'
  } else {
    headers['x-api-key'] = resolved.token
  }

  let body = irToAnthropicBody(ctx.request)

  if (resolved.type === 'oauth') {
    const credentials = tokenManager.getCredentials('anthropic')
    if (credentials) {
      const persist = () => tokenManager.updateCredentials('anthropic', credentials)
      const deviceId = ensureDeviceId(credentials, persist)
      const attribution = computeClaudeAttribution(
        ctx.clientHeaders as IncomingHttpHeaders,
        body,
        credentials,
        deviceId
      )
      Object.assign(headers, attribution.headers)
      body = applyClaudeAttributionToBody(body, attribution, credentials, deviceId)
    }
  }

  const controller = new AbortController()
  const onAbort = () => controller.abort()
  ctx.signal.addEventListener('abort', onAbort, { once: true })

  const doFetch = async (): Promise<Response> =>
    fetch(MESSAGES_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    })

  let response = await doFetch()
  await assertUpstreamOk(response)

  async function* events(): AsyncGenerator<Record<string, unknown>> {
    try {
      for await (const frame of assembleSseFrames(response!)) {
        yield frame
      }
    } finally {
      ctx.signal.removeEventListener('abort', onAbort)
    }
  }

  const gen = events()
  const stream = (async function* irEvents() {
    for await (const frame of gen) {
      // Anthropic SSE frames are IR events by construction (same names).
      yield frame as unknown as import('../../shared/ir/types.js').IRStreamEvent
    }
  })()

  return {
    stream,
    abort: () => controller.abort()
  }
}

export const anthropicUpstream: UpstreamAdapter = {
  id: 'claude',
  createStream
}
