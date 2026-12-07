/**
 * Upstream adapter contract: every provider exposes one streaming entry
 * point over the IR. Non-streaming inbound requests aggregate the stream
 * (emit helpers) — upstreams never need a separate non-streaming path.
 */
import type { IncomingHttpHeaders } from 'http'
import type { IRMessageRequest, IRStreamingResponse } from '../../shared/ir/types.js'

export type UpstreamId = 'claude' | 'openai' | 'google' | 'vertex-ai' | 'antigravity' | 'taskforce'

export interface UpstreamRequestContext {
  request: IRMessageRequest
  signal: AbortSignal
  /** Inbound client headers (attribution confirmed-client detection). */
  clientHeaders: IncomingHttpHeaders
  /** Express app handle (vertex config lookup). */
  app?: { get(key: string): unknown }
}

export interface UpstreamAdapter {
  id: UpstreamId
  createStream(ctx: UpstreamRequestContext): Promise<IRStreamingResponse>
}

/** Upstream failure with the provider's status/body for dialect mapping. */
export class UpstreamError extends Error {
  status: number
  body: unknown

  constructor(status: number, message: string, body: unknown) {
    super(message)
    this.name = 'UpstreamError'
    this.status = status
    this.body = body
  }
}

/** Assert an upstream response is OK, surfacing its body as UpstreamError. */
export async function assertUpstreamOk(response: Response): Promise<void> {
  if (response.ok) return
  const text = await response.text().catch(() => '')
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {
    // keep raw text
  }
  throw new UpstreamError(response.status, `upstream returned ${response.status}`, body)
}
