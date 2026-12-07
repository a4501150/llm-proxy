/**
 * Intermediate representation (IR) for the transform layer.
 *
 * Port of free-code's domain-transport types: every inbound API format
 * (Anthropic messages, OpenAI chat completions) normalizes to these, and
 * every upstream adapter (antigravity, claude, openai, google, ...) consumes
 * the request form and emits the stream events. Field names intentionally
 * follow Anthropic's snake_case (the richest of the wire dialects) so the
 * /v1/messages boundary is near-identity.
 */

// ── Cache control ──────────────────────────────────────────────────

export type IRCacheControl = { type: 'ephemeral'; [key: string]: unknown }

/** Opaque provider-scoped state (e.g. antigravity thought signatures). */
export type IRProviderState = Record<string, Record<string, unknown>>

// ── Assistant content blocks (output) ───────────────────────────────

export type IRTextBlock = {
  type: 'text'
  text: string
  citations?: unknown
  providerState?: IRProviderState
}

export type IRToolUseBlock = {
  type: 'tool_use'
  id: string
  name: string
  input: unknown
  providerState?: IRProviderState
}

export type IRReasoningBlock = {
  type: 'reasoning'
  text: string
  providerState?: IRProviderState
}

export type IRRedactedReasoningBlock = {
  type: 'redacted_reasoning'
  providerState?: IRProviderState
}

export type IRContentBlock =
  | IRTextBlock
  | IRToolUseBlock
  | IRReasoningBlock
  | IRRedactedReasoningBlock
  | { type: string; [key: string]: unknown }

// ── User content blocks (input) ─────────────────────────────────────

export type IRBase64Source = { type: 'base64'; media_type: string; data: string }

export type IRUserTextBlock = {
  type: 'text'
  text: string
  cache_control?: IRCacheControl
  citations?: unknown
}

export type IRUserImageBlock = {
  type: 'image'
  source: IRBase64Source
  cache_control?: IRCacheControl
}

export type IRToolResultContentItem =
  IRUserTextBlock | IRUserImageBlock | { type: string; [key: string]: unknown }

export type IRToolResultBlock = {
  type: 'tool_result'
  tool_use_id: string
  content?: string | IRToolResultContentItem[]
  is_error?: boolean
  cache_control?: IRCacheControl
}

export type IRUserContentBlock =
  IRUserTextBlock | IRUserImageBlock | IRToolResultBlock | { type: string; [key: string]: unknown }

// ── Messages / request ─────────────────────────────────────────────

export type IRMessageParam =
  { role: 'user'; content: IRUserContentBlock[] } | { role: 'assistant'; content: IRContentBlock[] }

export type IRSystemBlock = {
  type: 'text'
  text: string
  cache_control?: IRCacheControl
}

export type IRToolDefinition = {
  name: string
  description?: string | null
  input_schema?: Record<string, unknown>
  type?: string | null
  cache_control?: IRCacheControl
  [key: string]: unknown
}

export type IRToolChoice =
  | { type: 'auto'; disable_parallel_tool_use?: boolean }
  | { type: 'any'; disable_parallel_tool_use?: boolean }
  | { type: 'tool'; name: string; disable_parallel_tool_use?: boolean }
  | { type: 'none' }

export type IRThinkingConfig =
  { type: 'enabled'; budget_tokens: number } | { type: 'adaptive' } | { type: 'disabled' }

export type IRMessageRequest = {
  model: string
  messages: IRMessageParam[]
  system?: IRSystemBlock[]
  tools?: IRToolDefinition[]
  tool_choice?: IRToolChoice
  max_tokens: number
  thinking?: IRThinkingConfig
  temperature?: number
  stop_sequences?: string[]
  /** Effort selector consumed by thinking-aware upstreams (e.g. antigravity). */
  effort?: string
  metadata?: Record<string, unknown>
  /** Upstream-specific pass-through fields. */
  extra_body?: Record<string, unknown>
}

// ── Stop reason / usage ────────────────────────────────────────────

export type IRStopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'stop_sequence'
  | 'tool_use'
  | 'pause_turn'
  | 'refusal'
  | { type: string; [key: string]: unknown }

export type IRUsage = {
  input_tokens: number
  output_tokens: number
  cache_creation_input_tokens?: number | null
  cache_read_input_tokens?: number | null
  server_tool_use?: unknown
  service_tier?: string | null
}

// ── Assistant message (non-streaming) ──────────────────────────────

export type IRAssistantMessage = {
  id: string
  type: 'message'
  role: 'assistant'
  content: IRContentBlock[]
  model: string
  stop_reason: IRStopReason | null
  stop_sequence: string | null
  usage: IRUsage
}

// ── Stream events ──────────────────────────────────────────────────

export type IRContentDelta =
  | { type: 'text_delta'; text: string }
  | { type: 'input_json_delta'; partial_json: string }
  | { type: 'thinking_delta'; thinking: string }
  | { type: 'signature_delta'; signature: string }
  | { type: string; [key: string]: unknown }

export type IRStreamEvent =
  | { type: 'message_start'; message: IRAssistantMessage }
  | {
      type: 'content_block_start'
      index: number
      content_block: IRContentBlock | { type: string; [key: string]: unknown }
    }
  | { type: 'content_block_delta'; index: number; delta: IRContentDelta }
  | {
      type: 'content_block_stop'
      index: number
      providerState?: IRProviderState
    }
  | {
      type: 'message_delta'
      delta: { stop_reason?: IRStopReason | null; stop_sequence?: string | null }
      usage?: IRUsage
    }
  | { type: 'message_stop' }

/** Streaming contract every upstream adapter produces. */
export type IRStreamingResponse = {
  stream: AsyncIterable<IRStreamEvent>
  abort(): void
}
