/**
 * Taskforce (Hendrix GenAI gateway) upstream: the gateway natively serves
 * an Anthropic-messages endpoint (/taskforce/v1/messages in the passthrough
 * mount), so IR — which follows Anthropic's shape — maps near-identity.
 * Model dispatch is body-driven; the gateway's VAK auth comes from
 * tokenManager('taskforce').
 */
import { tokenManager } from '../../shared/oauth/token-manager.js'
import type { IRMessageRequest, IRStreamingResponse, IRStreamEvent } from '../../shared/ir/types.js'
import { assembleSseFrames } from '../sse-frames.js'
import { assertUpstreamOk, type UpstreamAdapter, type UpstreamRequestContext } from './types.js'

const TASKFORCE_MESSAGES_URL = 'https://hendrix-genai.spotify.net/taskforce/v1/messages'

function irToTaskforceBody(request: IRMessageRequest): Record<string, unknown> {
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
  return body
}

async function createStream(ctx: UpstreamRequestContext): Promise<IRStreamingResponse> {
  const resolved = await tokenManager.getToken('taskforce')

  const controller = new AbortController()
  const onAbort = () => controller.abort()
  ctx.signal.addEventListener('abort', onAbort, { once: true })

  const response = await fetch(TASKFORCE_MESSAGES_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${resolved.token}`
    },
    body: JSON.stringify(irToTaskforceBody(ctx.request)),
    signal: controller.signal
  })
  await assertUpstreamOk(response)

  async function* irEvents(): AsyncGenerator<IRStreamEvent> {
    try {
      // The gateway emits Anthropic-style SSE frames (same names as IR).
      for await (const frame of assembleSseFrames(response!)) {
        yield frame as unknown as IRStreamEvent
      }
    } finally {
      ctx.signal.removeEventListener('abort', onAbort)
    }
  }

  return { stream: irEvents(), abort: () => controller.abort() }
}

export const taskforceUpstream: UpstreamAdapter = {
  id: 'taskforce',
  createStream
}
