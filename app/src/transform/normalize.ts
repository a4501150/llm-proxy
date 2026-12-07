/**
 * Inbound request normalization: wire dialects → IRMessageRequest.
 *
 * Two entry points — anthropicInboundToIR (POST /v1/messages) and
 * openaiInboundToIR (POST /v1/chat/completions). Both are total: unknown
 * block types ride through IR's open-ended block unions so upstreams can
 * decide what to do with them.
 */
import type {
  IRMessageRequest,
  IRMessageParam,
  IRSystemBlock,
  IRToolDefinition,
  IRToolChoice,
  IRThinkingConfig,
  IRUserContentBlock,
  IRContentBlock,
  IRUserTextBlock
} from '../shared/ir/types.js'

// ── Anthropic Messages → IR ─────────────────────────────────────────────────

export class InboundValidationError extends Error {
  status = 400

  constructor(message: string) {
    super(message)
    this.name = 'InboundValidationError'
  }
}

export function anthropicInboundToIR(body: Record<string, unknown>): IRMessageRequest {
  const model = typeof body.model === 'string' ? body.model : ''
  if (!model) throw new InboundValidationError('model is required')
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new InboundValidationError('messages is required')
  }

  const messages: IRMessageParam[] = []
  for (const raw of body.messages as Array<Record<string, unknown>>) {
    const role = raw.role === 'assistant' ? 'assistant' : 'user'
    let content: IRUserContentBlock[] | IRContentBlock[]
    if (typeof raw.content === 'string') {
      content = [{ type: 'text', text: raw.content }]
    } else if (Array.isArray(raw.content)) {
      content = raw.content as typeof content
    } else {
      throw new InboundValidationError('each message needs string or array content')
    }
    messages.push({ role, content } as IRMessageParam)
  }

  let system: IRSystemBlock[] | undefined
  if (typeof body.system === 'string') {
    system = [{ type: 'text', text: body.system }]
  } else if (Array.isArray(body.system)) {
    system = body.system as IRSystemBlock[]
  }

  let tools: IRToolDefinition[] | undefined
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    tools = body.tools as IRToolDefinition[]
  }

  let tool_choice: IRToolChoice | undefined
  if (body.tool_choice && typeof body.tool_choice === 'object') {
    tool_choice = body.tool_choice as IRToolChoice
  }

  let thinking: IRThinkingConfig | undefined
  if (body.thinking && typeof body.thinking === 'object') {
    thinking = body.thinking as IRThinkingConfig
  }

  const maxTokens = typeof body.max_tokens === 'number' && body.max_tokens > 0 ? body.max_tokens : 65536

  const stop_sequences =
    Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0
      ? (body.stop_sequences as string[])
      : undefined

  const out: IRMessageRequest = {
    model,
    messages,
    system,
    tools,
    tool_choice,
    max_tokens: maxTokens,
    thinking,
    ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    ...(stop_sequences ? { stop_sequences } : {}),
    ...(body.metadata && typeof body.metadata === 'object'
      ? { metadata: body.metadata as Record<string, unknown> }
      : {})
  }
  return out
}

// ── OpenAI chat completions → IR ────────────────────────────────────────────

interface OpenAIInboundMessage {
  role?: string
  content?: string | Array<Record<string, unknown>>
  tool_call_id?: string
  tool_calls?: Array<Record<string, unknown>>
  reasoning?: string
  reasoning_content?: string
}

/**
 * OpenAI tool_call arguments arrive as a JSON string; parse to an object
 * for the IR tool_use block. Unparseable arguments pass through as a
 * string (upstreams serialize again anyway).
 */
function parseToolCallArguments(args: unknown): unknown {
  if (typeof args !== 'string') return args ?? {}
  try {
    return JSON.parse(args)
  } catch {
    return {}
  }
}

export function openaiInboundToIR(body: Record<string, unknown>): IRMessageRequest {
  const model = typeof body.model === 'string' ? body.model : ''
  if (!model) throw new InboundValidationError('model is required')
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new InboundValidationError('messages is required')
  }

  const systemTexts: string[] = []
  const messages: IRMessageParam[] = []

  for (const raw of body.messages as OpenAIInboundMessage[]) {
    const role = raw.role ?? 'user'

    if (role === 'system' || role === 'developer') {
      // Content may be a string or parts array; take the text pieces.
      if (typeof raw.content === 'string') {
        systemTexts.push(raw.content)
      } else if (Array.isArray(raw.content)) {
        for (const part of raw.content) {
          if (part.type === 'text' && typeof part.text === 'string') {
            systemTexts.push(part.text)
          }
        }
      }
      continue
    }

    if (role === 'tool') {
      // OpenAI tool results become user tool_result blocks.
      const contentBlocks: IRUserContentBlock[] = [
        {
          type: 'tool_result',
          tool_use_id: String(raw.tool_call_id ?? ''),
          content: typeof raw.content === 'string' ? raw.content : JSON.stringify(raw.content ?? '')
        }
      ]
      messages.push({ role: 'user', content: contentBlocks })
      continue
    }

    if (role === 'assistant') {
      const content: IRContentBlock[] = []
      const reasoningText = raw.reasoning_content ?? raw.reasoning
      if (typeof reasoningText === 'string' && reasoningText) {
        content.push({ type: 'reasoning', text: reasoningText })
      }
      if (typeof raw.content === 'string') {
        if (raw.content) content.push({ type: 'text', text: raw.content })
      } else if (Array.isArray(raw.content)) {
        for (const part of raw.content) {
          if (part.type === 'text' && typeof part.text === 'string') {
            content.push({ type: 'text', text: part.text })
          }
        }
      }
      for (const call of raw.tool_calls ?? []) {
        const fn = call.function as { name?: string; arguments?: unknown } | undefined
        content.push({
          type: 'tool_use',
          id: String(call.id ?? `call_${messages.length}`),
          name: String(fn?.name ?? ''),
          input: parseToolCallArguments(fn?.arguments)
        })
      }
      if (content.length > 0) messages.push({ role: 'assistant', content })
      continue
    }

    // user (and unknown roles default to user)
    const contentBlocks: IRUserContentBlock[] = []
    if (typeof raw.content === 'string') {
      contentBlocks.push({ type: 'text', text: raw.content })
    } else if (Array.isArray(raw.content)) {
      for (const part of raw.content) {
        if (part.type === 'text' && typeof part.text === 'string') {
          contentBlocks.push({ type: 'text', text: part.text })
        } else if (part.type === 'image_url') {
          const url = (part.image_url as { url?: string } | undefined)?.url ?? ''
          const match = /^data:([^;]+);base64,(.*)$/s.exec(url)
          if (match) {
            contentBlocks.push({
              type: 'image',
              source: { type: 'base64', media_type: match[1], data: match[2] }
            })
          }
        }
      }
    }
    if (contentBlocks.length > 0) {
      messages.push({ role: 'user', content: contentBlocks })
    }
  }

  if (messages.length === 0) {
    throw new InboundValidationError('no usable messages after normalization')
  }

  let tools: IRToolDefinition[] | undefined
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    tools = []
    for (const raw of body.tools as Array<Record<string, unknown>>) {
      const fn = raw.function as
        { name?: string; description?: string; parameters?: Record<string, unknown> } | undefined
      if (raw.type && raw.type !== 'function') continue
      tools.push({
        name: String(fn?.name ?? ''),
        description: fn?.description ?? null,
        input_schema: fn?.parameters ?? { type: 'object', properties: {} }
      })
    }
    if (tools.length === 0) tools = undefined
  }

  let tool_choice: IRToolChoice | undefined
  if (typeof body.tool_choice === 'string') {
    if (body.tool_choice === 'auto' || body.tool_choice === 'none') {
      tool_choice = { type: body.tool_choice }
    } else if (body.tool_choice === 'required') {
      tool_choice = { type: 'any' }
    }
  } else if (body.tool_choice && typeof body.tool_choice === 'object') {
    const name = (body.tool_choice as { function?: { name?: string } }).function?.name
    if (name) tool_choice = { type: 'tool', name }
  }

  // reasoning_effort (low/medium/high...) maps to adaptive thinking.
  let thinking: IRThinkingConfig | undefined
  const effort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : undefined
  if (effort) thinking = { type: 'adaptive' }

  const maxTokens =
    (typeof body.max_tokens === 'number' ? body.max_tokens : undefined) ??
    (typeof body.max_completion_tokens === 'number' ? body.max_completion_tokens : undefined) ??
    65536

  const stop = Array.isArray(body.stop)
    ? (body.stop as unknown[]).map((s) => String(s))
    : body.stop !== undefined
      ? [String(body.stop)]
      : undefined

  const system: IRSystemBlock[] | undefined = systemTexts.length
    ? [{ type: 'text', text: systemTexts.join('\n\n') }]
    : undefined

  return {
    model,
    messages,
    system,
    tools,
    tool_choice,
    max_tokens: maxTokens,
    thinking,
    ...(effort ? { effort } : {}),
    ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    ...(stop && stop.length > 0 ? { stop_sequences: stop } : {})
  }
}

/** Text of a user-content text block (helper shared by the marker gate). */
export function irTextBlocks(request: IRMessageRequest): IRUserTextBlock[] {
  const out: IRUserTextBlock[] = []
  for (const block of request.system ?? []) {
    out.push({ type: 'text', text: block.text })
  }
  for (const msg of request.messages) {
    for (const block of msg.content) {
      if (block.type === 'text' && typeof (block as { text?: string }).text === 'string') {
        out.push({ type: 'text', text: (block as { text: string }).text })
      }
    }
  }
  return out
}
