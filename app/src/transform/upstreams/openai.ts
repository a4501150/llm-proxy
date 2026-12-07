/**
 * OpenAI (ChatGPT Codex subscription) upstream.
 *
 * Speaks the Codex backend Responses API (chatgpt.com/backend-api/codex/
 * responses) — the same wire the codex CLI uses; OpenAI officially
 * supports third-party harnesses (Pi et al.), so the client identity is
 * plain `codex-cli` with the originator login (no fingerprint emulation).
 *
 * Request conversion is a port of free-code's codex adapter (IR ≈ its
 * domain types): system rides as the first input item (a developer
 * message) so it participates in prefix caching; tool results become
 * function_call_output items; reasoning items replay through
 * providerState.openaiResponses when the client echoes them.
 */
import { tokenManager } from '../../shared/oauth/token-manager.js'
import type {
  IRMessageRequest,
  IRStreamEvent,
  IRStreamingResponse,
  IRToolDefinition
} from '../../shared/ir/types.js'
import { assembleSseFrames } from '../sse-frames.js'
import { assertUpstreamOk, type UpstreamAdapter, type UpstreamRequestContext } from './types.js'

const CODEX_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses'

/** Permissive block view — the IR unions carry an open-ended member. */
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

// ── IR → codex body ──────────────────────────────────────────────────────────

function irToolsToCodex(tools: IRToolDefinition[]): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = []
  for (const tool of tools) {
    if (tool.type && tool.type !== 'function') continue
    result.push({
      type: 'function',
      name: tool.name,
      description: tool.description || '',
      parameters: tool.input_schema ?? { type: 'object', properties: {} }
    })
  }
  return result
}

function irToolChoiceToCodex(choice: IRMessageRequest['tool_choice']): string {
  if (!choice) return 'auto'
  if (choice.type === 'any' || choice.type === 'tool') return 'required'
  return 'auto'
}

function irMessagesToCodexInput(request: IRMessageRequest): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = []
  const contentArr: Array<Record<string, unknown>> = []
  let toolCallCounter = 0

  for (const msg of request.messages) {
    if (msg.role === 'user') {
      for (const blockRaw of msg.content) {
        const block = blockRaw as AnyIRBlock
        if (block.type === 'tool_result') {
          let outputText = ''
          if (typeof block.content === 'string') {
            outputText = block.content
          } else if (Array.isArray(block.content)) {
            outputText = block.content
              .map((c) => {
                if (c.type === 'text') return c.text ?? ''
                if (c.type === 'image') return '[Image data attached]'
                return ''
              })
              .join('\n')
          }
          input.push({
            type: 'function_call_output',
            call_id: block.tool_use_id || `call_${toolCallCounter++}`,
            output: outputText || ''
          })
        } else if (block.type === 'text') {
          contentArr.push({ type: 'input_text', text: block.text })
        } else if (block.type === 'image') {
          const src = block.source
          if (src?.type === 'base64') {
            contentArr.push({
              type: 'input_image',
              image_url: `data:${src.media_type};base64,${src.data}`
            })
          }
        }
      }
    } else {
      for (const blockRaw of msg.content) {
        const block = blockRaw as AnyIRBlock
        if (block.type === 'text') {
          input.push({
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: block.text ?? '', annotations: [] }],
            status: 'completed'
          })
        } else if (block.type === 'tool_use') {
          input.push({
            type: 'function_call',
            call_id: block.id || `call_${toolCallCounter++}`,
            name: block.name || '',
            arguments: JSON.stringify(block.input || {})
          })
        } else if (block.type === 'reasoning') {
          const state = block.providerState?.openaiResponses as
            { reasoningId?: string; encryptedContent?: string } | undefined
          if (!state?.reasoningId) continue
          input.push({
            type: 'reasoning',
            id: state.reasoningId,
            encrypted_content: state.encryptedContent ?? '',
            summary: block.text ? [{ type: 'summary_text', text: block.text }] : []
          })
        }
      }
    }
  }

  if (contentArr.length > 0) {
    if (contentArr.length === 1 && contentArr[0]!.type === 'input_text') {
      input.push({ role: 'user', content: contentArr[0]!.text })
    } else {
      input.push({ role: 'user', content: contentArr })
    }
  }

  return input
}

function irToCodexBody(request: IRMessageRequest): Record<string, unknown> {
  const input = irMessagesToCodexInput(request)

  const instructions = (request.system ?? [])
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
  if (instructions) {
    input.unshift({
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: instructions }]
    })
  }

  const body: Record<string, unknown> = {
    model: request.model,
    store: false,
    stream: true,
    input,
    tool_choice: irToolChoiceToCodex(request.tool_choice),
    parallel_tool_calls: true,
    include: ['reasoning.encrypted_content']
  }
  if (request.tools && request.tools.length > 0) {
    body.tools = irToolsToCodex(request.tools)
  }
  if (request.thinking?.type === 'adaptive' && request.effort) {
    body.reasoning = { effort: request.effort }
  }
  if (request.max_tokens) body.max_output_tokens = request.max_tokens
  if (request.temperature !== undefined) body.temperature = request.temperature
  return body
}

// ── Codex SSE → IR events ────────────────────────────────────────────────────

async function createStream(ctx: UpstreamRequestContext): Promise<IRStreamingResponse> {
  const credentials = tokenManager.getCredentials('openai')
  if (!credentials) {
    throw new Error('OpenAI (ChatGPT) not authenticated — complete OAuth login at /oauth')
  }
  const resolved = await tokenManager.getToken('openai')

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${resolved.token}`,
    'User-Agent': 'codex-cli'
  }
  const accountId = credentials.extra?.accountId
  if (typeof accountId === 'string' && accountId.length > 0) {
    headers['chatgpt-account-id'] = accountId
  }

  const controller = new AbortController()
  const onAbort = () => controller.abort()
  ctx.signal.addEventListener('abort', onAbort, { once: true })

  const response = await fetch(CODEX_RESPONSES_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(irToCodexBody(ctx.request)),
    signal: controller.signal
  })
  await assertUpstreamOk(response)

  async function* irEvents(): AsyncGenerator<IRStreamEvent> {
    try {
      yield {
        type: 'message_start',
        message: {
          id: `msg_codex_${Date.now()}`,
          type: 'message',
          role: 'assistant',
          content: [],
          model: ctx.request.model,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 }
        }
      }

      // Open-block bookkeeping keyed by the codex item id.
      const blockIndexByItemId = new Map<string, number>()
      const providerStateByItemId = new Map<string, Record<string, unknown>>()
      let nextIndex = 0
      let hadToolCalls = false

      const closeBlock = (itemId: string): IRStreamEvent | null => {
        const index = blockIndexByItemId.get(itemId)
        if (index === undefined) return null
        blockIndexByItemId.delete(itemId)
        const providerState = providerStateByItemId.get(itemId)
        providerStateByItemId.delete(itemId)
        return {
          type: 'content_block_stop',
          index,
          ...(providerState
            ? { providerState: providerState as import('../../shared/ir/types.js').IRProviderState }
            : {})
        }
      }

      for await (const frame of assembleSseFrames(response!)) {
        const type = frame.type as string | undefined
        if (!type) continue

        if (type === 'response.output_item.added') {
          const item = frame.item as Record<string, unknown> | undefined
          const itemType = item?.type as string | undefined
          const itemId = (item?.id as string) ?? ''
          if (itemType === 'message') {
            yield {
              type: 'content_block_start',
              index: nextIndex,
              content_block: { type: 'text', text: '' }
            }
            blockIndexByItemId.set(itemId, nextIndex++)
          } else if (itemType === 'reasoning') {
            yield {
              type: 'content_block_start',
              index: nextIndex,
              content_block: { type: 'reasoning', text: '' }
            }
            blockIndexByItemId.set(itemId, nextIndex++)
          } else if (itemType === 'function_call') {
            hadToolCalls = true
            yield {
              type: 'content_block_start',
              index: nextIndex,
              content_block: {
                type: 'tool_use',
                id: String(item?.call_id ?? `call_${nextIndex}`),
                name: String(item?.name ?? ''),
                input: {}
              }
            }
            yield {
              type: 'content_block_delta',
              index: nextIndex,
              delta: { type: 'input_json_delta', partial_json: '' }
            }
            blockIndexByItemId.set(itemId, nextIndex++)
          }
        } else if (type === 'response.output_text.delta') {
          const index = blockIndexByItemId.get(String(frame.item_id))
          if (index !== undefined && typeof frame.delta === 'string') {
            yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: frame.delta } }
          }
        } else if (type === 'response.reasoning_summary_text.delta') {
          const index = blockIndexByItemId.get(String(frame.item_id))
          if (index !== undefined && typeof frame.delta === 'string') {
            yield {
              type: 'content_block_delta',
              index,
              delta: { type: 'thinking_delta', thinking: frame.delta }
            }
          }
        } else if (type === 'response.function_call_arguments.delta') {
          const index = blockIndexByItemId.get(String(frame.item_id))
          if (index !== undefined && typeof frame.delta === 'string') {
            yield {
              type: 'content_block_delta',
              index,
              delta: { type: 'input_json_delta', partial_json: frame.delta }
            }
          }
        } else if (type === 'response.output_item.done') {
          const item = frame.item as Record<string, unknown> | undefined
          const itemId = (item?.id as string) ?? ''
          if (item?.type === 'reasoning') {
            // Capture the encrypted reasoning item for cache-friendly
            // replay when the client echoes the block back.
            providerStateByItemId.set(itemId, {
              openaiResponses: {
                reasoningId: itemId,
                encryptedContent: String(item.encrypted_content ?? '')
              }
            })
          }
          const closeEvent = closeBlock(itemId)
          if (closeEvent) yield closeEvent
        } else if (type === 'response.completed') {
          const resp = frame.response as Record<string, unknown> | undefined
          const usage = resp?.usage as Record<string, unknown> | undefined
          const inputDetails = usage?.input_tokens_details as { cached_tokens?: number } | undefined
          yield {
            type: 'message_delta',
            delta: { stop_reason: hadToolCalls ? 'tool_use' : 'end_turn', stop_sequence: null },
            usage: {
              input_tokens: (usage?.input_tokens as number) ?? 0,
              output_tokens: (usage?.output_tokens as number) ?? 0,
              cache_read_input_tokens: inputDetails?.cached_tokens ?? null,
              cache_creation_input_tokens: null
            }
          }
        } else if (type === 'response.failed' || type === 'error') {
          const message =
            (frame.response as { error?: { message?: string } } | undefined)?.error?.message ??
            (frame.message as string) ??
            'codex stream failed'
          throw Object.assign(new Error(message), { status: 502 })
        }
      }

      yield { type: 'message_stop' }
    } finally {
      ctx.signal.removeEventListener('abort', onAbort)
    }
  }

  return { stream: irEvents(), abort: () => controller.abort() }
}

export const openaiUpstream: UpstreamAdapter = {
  id: 'openai',
  createStream
}
