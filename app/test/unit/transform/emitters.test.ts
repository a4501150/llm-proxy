/**
 * Unit tests for IR stream aggregation/emission (both dialects).
 */
import { expect } from 'chai'
import type { IRStreamEvent, IRStreamingResponse } from '../../../src/shared/ir/types.js'
import { aggregateIRStream } from '../../../src/transform/emit-anthropic.js'

function streamOf(events: IRStreamEvent[]): IRStreamingResponse {
  async function* gen(): AsyncGenerator<IRStreamEvent> {
    for (const event of events) yield event
  }
  return { stream: gen(), abort: () => {} }
}

describe('aggregateIRStream', () => {
  it('assembles text, reasoning and tool_use blocks with usage and stop reason', async () => {
    const message = await aggregateIRStream(
      streamOf([
        {
          type: 'message_start',
          message: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            content: [],
            model: 'gemini-3-pro',
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 }
          }
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello ' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'world' } },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'bash', input: {} }
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"cmd":"' }
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: 'ls"}' }
        },
        {
          type: 'content_block_stop',
          index: 1,
          providerState: { antigravity: { thoughtSignature: 'sig-1' } }
        },
        {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use', stop_sequence: null },
          usage: { input_tokens: 10, output_tokens: 5 }
        },
        { type: 'message_stop' }
      ])
    )

    expect(message.id).to.equal('msg_1')
    expect(message.stop_reason).to.equal('tool_use')
    expect(message.usage.input_tokens).to.equal(10)

    const text = message.content.find((b) => b.type === 'text') as { text: string }
    expect(text.text).to.equal('Hello world')
    const toolUse = message.content.find((b) => b.type === 'tool_use') as {
      id: string
      input: unknown
      providerState?: Record<string, Record<string, unknown>>
    }
    expect(toolUse.id).to.equal('toolu_1')
    expect(toolUse.input).to.deep.equal({ cmd: 'ls' })
    expect(toolUse.providerState!.antigravity!.thoughtSignature).to.equal('sig-1')
  })

  it('carries reasoning thinking deltas into reasoning block text', async () => {
    const message = await aggregateIRStream(
      streamOf([
        {
          type: 'message_start',
          message: {
            id: 'msg_2',
            type: 'message',
            role: 'assistant',
            content: [],
            model: 'm',
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 }
          }
        },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'reasoning', text: '' }
        },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'ponder' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } },
        { type: 'message_stop' }
      ])
    )
    const reasoning = message.content.find((b) => b.type === 'reasoning') as { text: string }
    expect(reasoning.text).to.equal('ponder')
  })
})
