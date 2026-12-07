/**
 * IR stream events → OpenAI chat-completions SSE dialect, and aggregation
 * into the non-streaming completion JSON. Tool-use blocks map to indexed
 * `tool_calls`; reasoning blocks map to `reasoning_content` deltas (the
 * DeepSeek-style field most OpenAI-compatible clients understand).
 */
import type { Response } from 'express'
import type {
  IRAssistantMessage,
  IRContentBlock,
  IRStreamEvent,
  IRStreamingResponse,
  IRUsage
} from '../shared/ir/types.js'
import { setupSSEHeaders } from '../shared/sse-utils.js'

function chunkId(): string {
  return `chatcmpl-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function openaiFinishReason(stopReason: IRAssistantMessage['stop_reason'] | null | undefined): string | null {
  if (stopReason === 'tool_use') return 'tool_calls'
  if (stopReason === 'stop_sequence') return 'stop'
  if (stopReason === 'max_tokens') return 'length'
  if (typeof stopReason === 'string' && stopReason) return 'stop'
  return null
}

/** Stream an upstream IR response as chat.completion.chunk SSE frames. */
export async function emitOpenAIStream(
  res: Response,
  model: string,
  upstream: IRStreamingResponse
): Promise<void> {
  setupSSEHeaders(res)
  const id = chunkId()
  const created = Math.floor(Date.now() / 1000)

  const writeChunk = (delta: Record<string, unknown>, finish: string | null = null): void => {
    res.write(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }]
      })}\n\n`
    )
  }

  // role-only opener, per the chat-completions streaming contract
  writeChunk({ role: 'assistant', content: '' })

  // tool_use blocks surface as tool_calls with their own stable index;
  // text/reasoning deltas ride the content / reasoning_content fields.
  const toolCallIndex = new Map<number, number>()
  let nextToolIndex = 0
  let finishReason: string | null = null
  let usage: IRUsage | undefined

  for await (const event of upstream.stream) {
    switch (event.type) {
      case 'content_block_start':
        if (event.content_block.type === 'tool_use') {
          const idx = nextToolIndex++
          toolCallIndex.set(event.index, idx)
          const block = event.content_block as { id: string; name: string }
          writeChunk({
            tool_calls: [
              {
                index: idx,
                id: block.id,
                type: 'function',
                function: { name: block.name, arguments: '' }
              }
            ]
          })
        }
        break
      case 'content_block_delta': {
        const delta = event.delta
        if (delta.type === 'text_delta') {
          writeChunk({ content: delta.text })
        } else if (delta.type === 'thinking_delta') {
          writeChunk({ reasoning_content: delta.thinking })
        } else if (delta.type === 'input_json_delta') {
          const idx = toolCallIndex.get(event.index)
          if (idx !== undefined) {
            writeChunk({
              tool_calls: [
                {
                  index: idx,
                  function: { arguments: delta.partial_json }
                }
              ]
            })
          }
        }
        break
      }
      case 'message_delta':
        if (event.usage) usage = event.usage
        finishReason = openaiFinishReason(event.delta.stop_reason) ?? finishReason
        break
      case 'message_stop':
        break
    }
  }

  writeChunk({}, finishReason ?? 'stop')
  if (usage) {
    res.write(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [],
        usage: {
          prompt_tokens: usage.input_tokens,
          completion_tokens: usage.output_tokens,
          total_tokens: usage.input_tokens + usage.output_tokens
        }
      })}\n\n`
    )
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

/** Aggregate into the non-streaming chat.completion JSON. */
export async function emitOpenAIMessage(
  res: Response,
  model: string,
  upstream: IRStreamingResponse
): Promise<void> {
  let message: IRAssistantMessage | null = null
  const blocks: IRContentBlock[] = []
  const openBlocks = new Map<number, IRContentBlock>()
  let finishReason: string | null = null
  let usage: IRUsage | undefined

  for await (const event of upstream.stream) {
    switch (event.type) {
      case 'message_start':
        message = event.message
        break
      case 'content_block_start':
        openBlocks.set(event.index, event.content_block as IRContentBlock)
        break
      case 'content_block_delta': {
        const block = openBlocks.get(event.index)
        if (!block) break
        const delta = event.delta
        if (delta.type === 'text_delta') {
          ;(block as { text: string }).text = ((block as { text: string }).text ?? '') + delta.text
        } else if (delta.type === 'thinking_delta') {
          ;(block as { text: string }).text = ((block as { text: string }).text ?? '') + delta.thinking
        } else if (delta.type === 'input_json_delta') {
          ;(block as { _partial?: string })._partial =
            ((block as { _partial?: string })._partial ?? '') + delta.partial_json
        }
        break
      }
      case 'content_block_stop': {
        const block = openBlocks.get(event.index)
        if (!block) break
        if (event.providerState) {
          block.providerState = { ...(block.providerState ?? {}), ...event.providerState }
        }
        const partial = (block as { _partial?: string })._partial
        if (typeof partial === 'string') {
          delete (block as { _partial?: string })._partial
          try {
            ;(block as { input: unknown }).input = JSON.parse(partial || '{}')
          } catch {
            ;(block as { input: unknown }).input = {}
          }
        }
        blocks.push(block)
        openBlocks.delete(event.index)
        break
      }
      case 'message_delta':
        if (event.usage) usage = event.usage
        finishReason = openaiFinishReason(event.delta.stop_reason) ?? finishReason
        break
    }
  }

  let text = ''
  let reasoning = ''
  const toolCalls: Array<Record<string, unknown>> = []
  for (const block of blocks) {
    if (block.type === 'text') text += block.text
    else if (block.type === 'reasoning') reasoning += block.text
    else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) }
      })
    }
  }
  if (toolCalls.length > 0) finishReason = 'tool_calls'

  const messageOut: Record<string, unknown> = {
    role: 'assistant',
    content: text || null,
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
  }

  res.status(200).json({
    id: chunkId(),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || message?.model || '',
    choices: [{ index: 0, message: messageOut, finish_reason: finishReason ?? 'stop' }],
    usage: {
      prompt_tokens: usage?.input_tokens ?? 0,
      completion_tokens: usage?.output_tokens ?? 0,
      total_tokens: (usage?.input_tokens ?? 0) + (usage?.output_tokens ?? 0)
    }
  })
}
