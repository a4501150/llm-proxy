/**
 * IR stream events → Anthropic Messages SSE dialect, and aggregation into
 * the non-streaming Messages JSON. Near-identity: IR's event/block names
 * deliberately follow Anthropic's, so emission is mostly passthrough.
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

export function writeAnthropicSse(res: Response, event: IRStreamEvent): void {
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
}

/** Stream an upstream IR response to the client as Anthropic SSE. */
export async function emitAnthropicStream(res: Response, upstream: IRStreamingResponse): Promise<void> {
  setupSSEHeaders(res)
  for await (const event of upstream.stream) {
    writeAnthropicSse(res, event)
  }
  res.end()
}

/** Aggregate an IR stream into a single Messages-API message object. */
export async function aggregateIRStream(upstream: IRStreamingResponse): Promise<IRAssistantMessage> {
  let message: IRAssistantMessage | null = null
  const blocks: IRContentBlock[] = []
  const openBlocks = new Map<number, IRContentBlock>()
  let finalUsage: IRUsage | undefined
  let stopReason: IRAssistantMessage['stop_reason'] = null
  let stopSequence: string | null = null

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
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          ;(block as { text: string }).text = ((block as { text: string }).text ?? '') + delta.text
        } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          ;(block as { text: string }).text = ((block as { text: string }).text ?? '') + delta.thinking
        } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          ;(block as { _partial?: string })._partial =
            ((block as { _partial?: string })._partial ?? '') + delta.partial_json
        }
        break
      }
      case 'content_block_stop': {
        const block = openBlocks.get(event.index)
        if (!block) break
        if (event.providerState) {
          block.providerState = {
            ...(block.providerState ?? {}),
            ...event.providerState
          }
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
        if (event.usage) finalUsage = event.usage
        stopReason = event.delta.stop_reason ?? stopReason
        stopSequence = event.delta.stop_sequence ?? stopSequence
        break
      case 'message_stop':
        break
    }
  }

  const base = message ?? {
    id: `msg_${Date.now()}`,
    type: 'message' as const,
    role: 'assistant' as const,
    content: [],
    model: '',
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 }
  }
  return {
    ...base,
    content: blocks.length > 0 ? blocks : base.content,
    stop_reason: stopReason ?? base.stop_reason,
    stop_sequence: stopSequence ?? base.stop_sequence,
    usage: finalUsage ?? base.usage
  }
}

/** Emit the aggregated message as the non-streaming Messages JSON. */
export function emitAnthropicMessage(res: Response, message: IRAssistantMessage): void {
  // Strip internal aggregation fields before serialization.
  const clean = JSON.parse(JSON.stringify(message, (key, value) => (key === '_partial' ? undefined : value)))
  res.status(200).json(clean)
}
