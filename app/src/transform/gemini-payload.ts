/**
 * Shared IR ↔ Gemini conversion: payload building (used by the
 * antigravity, google and vertex-ai upstreams) and the Gemini
 * candidates/parts stream → IR event state machine.
 *
 * The antigravity upstream passes `officialIdentity` so the
 * systemInstruction opens with the official Antigravity identity
 * sentence; plain google/vertex requests keep the caller's system text
 * unmodified.
 */
import type { IRMessageRequest, IRStreamEvent, IRStopReason, IRToolDefinition } from '../shared/ir/types.js'

/**
 * The IR block unions include an open-ended `{ type: string }` member, so
 * TypeScript cannot narrow on `block.type` — every branch reads through
 * this permissive view (same approach as free-code's adapter).
 */
type AnyIRBlock = {
  type: string
  text?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  content?: string | Array<{ type: string; text?: string }>
  source?: { type: string; media_type: string; data: string }
  providerState?: Record<string, Record<string, unknown>>
}

// ── Schema subset ────────────────────────────────────────────────────────────

const GEMINI_SCHEMA_KEYS = new Set([
  'type',
  'format',
  'description',
  'nullable',
  'enum',
  'default',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
  'minItems',
  'maxItems',
  'properties',
  'required',
  'items',
  'propertyOrdering',
  'anyOf'
])

export function toGeminiSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') return {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (!GEMINI_SCHEMA_KEYS.has(key)) continue
    if (key === 'properties' && value && typeof value === 'object') {
      out[key] = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([name, sub]) => [name, toGeminiSchema(sub)])
      )
    } else if (key === 'items') {
      out[key] = toGeminiSchema(value)
    } else if (key === 'anyOf' && Array.isArray(value)) {
      out[key] = value.map(toGeminiSchema)
    } else if (key === 'type' && Array.isArray(value)) {
      const types = value.filter((t) => t !== 'null')
      out.type = types[0] ?? 'string'
      if (value.includes('null')) out.nullable = true
    } else {
      out[key] = value
    }
  }
  return out
}

/** Official clients split tools into one functionDeclarations entry each. */
export function irToolsToGemini(tools: IRToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((tool) => ({
    functionDeclarations: [
      {
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        parameters: tool.input_schema ? toGeminiSchema(tool.input_schema) : { type: 'object', properties: {} }
      }
    ]
  }))
}

export function irToolChoiceToGemini(
  toolChoice: IRMessageRequest['tool_choice']
): Record<string, unknown> | undefined {
  if (!toolChoice) return undefined
  const modeMap: Record<string, string> = { auto: 'AUTO', any: 'ANY', none: 'NONE' }
  const mode = modeMap[toolChoice.type]
  if (!mode) return undefined
  return { functionCallingConfig: { mode } }
}

// ── Wire types ───────────────────────────────────────────────────────────────

export interface GeminiPart {
  text?: string
  functionCall?: { name: string; args: Record<string, unknown> }
  functionResponse?: { name: string; response: Record<string, unknown> }
  inlineData?: { mimeType: string; data: string }
  thought?: boolean
  thoughtSignature?: string
}

export interface GeminiContent {
  role: string
  parts: GeminiPart[]
}

/** Documented bypass sentinel for synthetic tool calls (Base64 wire form). */
export const SKIP_THOUGHT_SIGNATURE_VALIDATOR = 'c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I='

// ── Messages → contents ─────────────────────────────────────────────────────

export function irMessagesToContents(request: IRMessageRequest): GeminiContent[] {
  const toolIdToName = new Map<string, string>()
  for (const msg of request.messages) {
    if (msg.role !== 'assistant') continue
    for (const blockRaw of msg.content) {
      const block = blockRaw as AnyIRBlock
      if (block.type === 'tool_use' && block.id && block.name) {
        toolIdToName.set(block.id, block.name)
      }
    }
  }

  const contents: GeminiContent[] = []
  for (const msg of request.messages) {
    const role = msg.role === 'assistant' ? 'model' : 'user'
    const parts: GeminiPart[] = []
    // Only the first functionCall of a synthetic model turn carries the
    // sentinel; later parallel calls keep their unsigned native shape.
    let appliedSentinelThisTurn = false

    for (const blockRaw of msg.content) {
      const block = blockRaw as AnyIRBlock
      const signature = block.providerState?.antigravity?.thoughtSignature as string | undefined
      const withSignature = <T extends GeminiPart>(part: T): T =>
        signature ? { ...part, thoughtSignature: signature } : part

      if (block.type === 'reasoning') {
        parts.push(withSignature({ text: block.text || '', thought: true }))
      } else if (block.type === 'text') {
        parts.push(withSignature({ text: block.text ?? '' }))
      } else if (block.type === 'tool_use') {
        const base: GeminiPart = {
          functionCall: {
            name: block.name || '',
            args: (block.input as Record<string, unknown>) || {}
          }
        }
        if (signature) {
          parts.push({ ...base, thoughtSignature: signature })
        } else if (role === 'model' && !appliedSentinelThisTurn) {
          parts.push({ ...base, thoughtSignature: SKIP_THOUGHT_SIGNATURE_VALIDATOR })
          appliedSentinelThisTurn = true
        } else {
          parts.push(base)
        }
      } else if (block.type === 'tool_result') {
        const toolName = toolIdToName.get(block.tool_use_id || '') || 'unknown'
        let resultContent: unknown
        if (typeof block.content === 'string') {
          resultContent = block.content
        } else if (Array.isArray(block.content)) {
          resultContent = block.content
            .map((c) => {
              if (c.type === 'text') return c.text ?? ''
              if (c.type === 'image') return '[Image data]'
              return ''
            })
            .join('\n')
        } else {
          resultContent = ''
        }
        parts.push({
          functionResponse: { name: toolName, response: { content: resultContent } }
        })
      } else if (block.type === 'image') {
        const src = block.source
        if (src?.type === 'base64') {
          parts.push({ inlineData: { mimeType: src.media_type, data: src.data } })
        }
      }
    }

    if (parts.length > 0) contents.push({ role, parts })
  }

  // Antigravity rejects single-key string functionResponses; normalize to
  // the official `{"output": ...}` form.
  for (const content of contents) {
    for (const part of content.parts) {
      const response = part.functionResponse?.response
      if (!response || typeof response !== 'object') continue
      const keys = Object.keys(response)
      if (
        keys.length === 1 &&
        (keys[0] === 'result' || keys[0] === 'content') &&
        typeof response[keys[0]] === 'string'
      ) {
        part.functionResponse!.response = { output: response[keys[0]] }
      }
    }
  }

  // cloudcode-pa 400s when history starts on a model turn or ends on one.
  // (Harmless for plain google/vertex: the Gemini API accepts any order,
  // but normalized history is also required for antigravity.)
  if (contents.length > 0) {
    if (contents[0]!.role !== 'user') {
      contents.unshift({ role: 'user', parts: [{ text: '' }] })
    }
    if (contents[contents.length - 1]!.role === 'model') {
      contents.push({ role: 'user', parts: [{ text: '' }] })
    }
  }

  return contents
}

// ── Thinking config ──────────────────────────────────────────────────────────

const THINKING_LEVELS: Record<string, string> = {
  none: 'minimal',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'high'
}

export function irThinkingToGemini(request: IRMessageRequest): Record<string, unknown> | undefined {
  if (!request.thinking) return undefined
  if (request.thinking.type === 'disabled') {
    return { thinkingBudget: 0, includeThoughts: false }
  }
  if (request.thinking.type === 'adaptive') {
    const level = request.effort ? THINKING_LEVELS[request.effort] : undefined
    return { includeThoughts: true, ...(level && { thinkingLevel: level }) }
  }
  const budget = request.thinking.budget_tokens
  const level = budget <= 4096 ? 'low' : budget <= 16384 ? 'medium' : 'high'
  return { includeThoughts: true, thinkingLevel: level }
}

// ── Payload assembly ─────────────────────────────────────────────────────────

export const DEFAULT_SAFETY_SETTINGS = [
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'OFF' },
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'OFF' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'OFF' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'OFF' },
  { category: 'HARM_CATEGORY_CIVIC_INTEGRITY', threshold: 'BLOCK_NONE' }
]

function isClaudeModelFamily(model: string): boolean {
  return model.toLowerCase().includes('claude')
}

export function irToGeminiPayload(
  request: IRMessageRequest,
  opts: { officialIdentity?: string } = {}
): Record<string, unknown> {
  const body: Record<string, unknown> = {}

  if (request.system && request.system.length > 0) {
    let systemText = request.system
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
    if (systemText) {
      // Guard on the identity's first line (sentence 1), not the full
      // block: a caller already opening with the identity — full core,
      // 2025 single-sentence form, or an official variant — must not get
      // a second copy prefixed.
      const guard = opts.officialIdentity?.split('\n')[0]
      if (guard && !systemText.startsWith(guard)) {
        systemText = `${opts.officialIdentity}\n\n${systemText}`
      }
      body.systemInstruction = { role: 'user', parts: [{ text: systemText }] }
    }
  }

  body.contents = irMessagesToContents(request)

  if (request.tools && request.tools.length > 0) {
    body.tools = irToolsToGemini(request.tools)
    const toolConfig = irToolChoiceToGemini(request.tool_choice)
    if (toolConfig) body.toolConfig = toolConfig
  }

  const generationConfig: Record<string, unknown> = {}
  generationConfig.maxOutputTokens =
    request.max_tokens ?? (isClaudeModelFamily(request.model) ? 64_000 : 65_536)
  if (request.temperature !== undefined) generationConfig.temperature = request.temperature
  if (request.stop_sequences) generationConfig.stopSequences = request.stop_sequences
  const thinkingConfig = irThinkingToGemini(request)
  if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig
  if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig

  body.safetySettings = DEFAULT_SAFETY_SETTINGS
  return body
}

// ── Stream state machine: Gemini response frames → IR events ───────────────

/**
 * Converts candidate parts of a Gemini (or envelope-wrapped antigravity)
 * response into IR lifecycle events. One instance per logical message;
 * feed each frame's payload through handleFrame and emit what it returns.
 */
export class GeminiStreamTracker {
  private contentBlockIndex = 0
  private openBlockKind: 'text' | 'reasoning' | null = null
  private pendingSignature: string | undefined
  private hadToolCalls = false
  private lastFinishReason: string | undefined
  private inputTokens = 0
  private outputTokens = 0
  private cacheReadInputTokens = 0

  messageStart(model: string): IRStreamEvent {
    return {
      type: 'message_start',
      message: {
        id: `msg_gemini_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        content: [],
        model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 }
      }
    }
  }

  private closeCurrentTextBlock(): IRStreamEvent | null {
    if (!this.openBlockKind) return null
    this.openBlockKind = null
    const signature = this.pendingSignature
    this.pendingSignature = undefined
    const event: IRStreamEvent = {
      type: 'content_block_stop',
      index: this.contentBlockIndex,
      ...(signature ? { providerState: { antigravity: { thoughtSignature: signature } } } : {})
    }
    this.contentBlockIndex++
    return event
  }

  /** Feed one unwrapped Gemini response payload; returns the IR events. */
  handleFrame(unwrapped: Record<string, unknown>): IRStreamEvent[] {
    const events: IRStreamEvent[] = []
    const usageMetadata = unwrapped.usageMetadata as Record<string, number> | undefined
    if (usageMetadata) {
      if (usageMetadata.candidatesTokenCount !== undefined) {
        this.outputTokens = usageMetadata.candidatesTokenCount
      }
      if (usageMetadata.promptTokenCount !== undefined) {
        const cached = usageMetadata.cachedContentTokenCount ?? this.cacheReadInputTokens
        this.cacheReadInputTokens = cached
        this.inputTokens = Math.max(0, usageMetadata.promptTokenCount - cached)
      }
    }

    const candidates = unwrapped.candidates as Array<Record<string, unknown>> | undefined
    if (!candidates || candidates.length === 0) return events
    const candidate = candidates[0]!
    const content = candidate.content as { role?: string; parts?: GeminiPart[] } | undefined

    if (content?.parts) {
      for (const part of content.parts) {
        if (part.text !== undefined && (part.text || part.thoughtSignature)) {
          const kind = part.thought ? 'reasoning' : 'text'
          if (this.openBlockKind !== kind) {
            const closeEvent = this.closeCurrentTextBlock()
            if (closeEvent) events.push(closeEvent)
            events.push({
              type: 'content_block_start',
              index: this.contentBlockIndex,
              content_block:
                kind === 'reasoning' ? { type: 'reasoning', text: '' } : { type: 'text', text: '' }
            })
            this.openBlockKind = kind
          }
          if (part.text) {
            events.push({
              type: 'content_block_delta',
              index: this.contentBlockIndex,
              delta:
                kind === 'reasoning'
                  ? { type: 'thinking_delta', thinking: part.text }
                  : { type: 'text_delta', text: part.text }
            })
          }
          if (part.thoughtSignature) this.pendingSignature = part.thoughtSignature
        }

        if (part.functionCall) {
          const closeEvent = this.closeCurrentTextBlock()
          if (closeEvent) events.push(closeEvent)

          this.hadToolCalls = true
          events.push(
            {
              type: 'content_block_start',
              index: this.contentBlockIndex,
              content_block: {
                type: 'tool_use',
                id: `toolu_gemini_${Date.now()}_${this.contentBlockIndex}`,
                name: part.functionCall.name,
                input: {}
              }
            },
            {
              type: 'content_block_delta',
              index: this.contentBlockIndex,
              delta: {
                type: 'input_json_delta',
                partial_json: JSON.stringify(part.functionCall.args || {})
              }
            },
            {
              type: 'content_block_stop',
              index: this.contentBlockIndex,
              ...(part.thoughtSignature
                ? {
                    providerState: {
                      antigravity: { thoughtSignature: part.thoughtSignature }
                    }
                  }
                : {})
            }
          )
          this.contentBlockIndex++
        }
      }
    }

    const finishReason = candidate.finishReason as string | undefined
    if (finishReason) {
      this.lastFinishReason = finishReason
      const closeEvent = this.closeCurrentTextBlock()
      if (closeEvent) events.push(closeEvent)
    }

    return events
  }

  /** Terminal events (close block, usage, stop reason, message_stop). */
  final(): IRStreamEvent[] {
    const events: IRStreamEvent[] = []
    const closeEvent = this.closeCurrentTextBlock()
    if (closeEvent) events.push(closeEvent)

    const finish = this.lastFinishReason ?? 'STOP'
    let stopReason: IRStopReason | null
    if (this.hadToolCalls) stopReason = 'tool_use'
    else if (finish === 'MAX_TOKENS') stopReason = 'max_tokens'
    else if (finish === 'SAFETY' || finish === 'RECITATION') stopReason = null
    else stopReason = 'end_turn'

    events.push(
      {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: {
          input_tokens: this.inputTokens,
          output_tokens: this.outputTokens,
          cache_read_input_tokens: this.cacheReadInputTokens,
          cache_creation_input_tokens: null
        }
      },
      { type: 'message_stop' }
    )
    return events
  }
}
