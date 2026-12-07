/**
 * Google (AI Studio / Gemini API) upstream: plain v1beta generateContent
 * with the google-provider OAuth token. Gemini payload conversion is
 * shared with antigravity (../gemini-payload.ts) minus the envelope,
 * identity prefix and continuation legs — the v1beta API serves bare
 * Gemini SSE frames.
 */
import { tokenManager } from '../../shared/oauth/token-manager.js'
import type { IRStreamingResponse, IRStreamEvent } from '../../shared/ir/types.js'
import { assembleSseFrames } from '../sse-frames.js'
import { GeminiStreamTracker, irToGeminiPayload } from '../gemini-payload.js'
import { assertUpstreamOk, type UpstreamAdapter, type UpstreamRequestContext } from './types.js'

const BASE = 'https://generativelanguage.googleapis.com/v1beta'

async function geminiStream(
  ctx: UpstreamRequestContext,
  url: string,
  headers: Record<string, string>
): Promise<IRStreamingResponse> {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  ctx.signal.addEventListener('abort', onAbort, { once: true })

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(irToGeminiPayload(ctx.request)),
    signal: controller.signal
  })
  await assertUpstreamOk(response)

  const tracker = new GeminiStreamTracker()

  async function* irEvents(): AsyncGenerator<IRStreamEvent> {
    try {
      yield tracker.messageStart(ctx.request.model)
      for await (const frame of assembleSseFrames(response!)) {
        for (const event of tracker.handleFrame(frame)) {
          yield event
        }
      }
      for (const event of tracker.final()) yield event
    } finally {
      ctx.signal.removeEventListener('abort', onAbort)
    }
  }

  return { stream: irEvents(), abort: () => controller.abort() }
}

async function createGoogleStream(ctx: UpstreamRequestContext): Promise<IRStreamingResponse> {
  const resolved = await tokenManager.getToken('google')
  const url = `${BASE}/models/${encodeURIComponent(ctx.request.model)}:streamGenerateContent?alt=sse`
  return geminiStream(ctx, url, {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${resolved.token}`
  })
}

export const googleUpstream: UpstreamAdapter = {
  id: 'google',
  createStream: createGoogleStream
}

// ── Vertex AI (same Gemini wire, regional aiplatform endpoint) ───────────────

interface VertexConfig {
  project?: string
  location?: string
}

async function createVertexStream(ctx: UpstreamRequestContext): Promise<IRStreamingResponse> {
  const vertex = ctx.app?.get('vertex') as VertexConfig | undefined
  const project = vertex?.project
  const location = vertex?.location
  if (!project || !location) {
    throw new Error('Vertex AI project/location not configured — set them on the home page')
  }
  const resolved = await tokenManager.getToken('google')
  const url =
    `https://${location}-aiplatform.googleapis.com/v1/projects/${project}` +
    `/locations/${location}/publishers/google/models/${encodeURIComponent(ctx.request.model)}:streamGenerateContent`
  return geminiStream(ctx, url, {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${resolved.token}`
  })
}

export const vertexUpstream: UpstreamAdapter = {
  id: 'vertex-ai',
  createStream: createVertexStream
}
