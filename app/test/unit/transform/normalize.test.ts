/**
 * Unit tests for the transform layer's inbound normalization
 * (Anthropic Messages + OpenAI chat completions → IR) and the strict
 * antigravity marker gate.
 */
import { expect } from 'chai'
import {
  anthropicInboundToIR,
  openaiInboundToIR,
  InboundValidationError
} from '../../../src/transform/normalize.js'
import { checkAntigravityMarkers } from '../../../src/transform/provider-gate.js'
import type { IRMessageRequest } from '../../../src/shared/ir/types.js'

function baseAnthropicBody(): Record<string, unknown> {
  return {
    model: 'claude-sonnet-4-5',
    max_tokens: 1024,
    system: 'You are a harness.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]
  }
}

describe('anthropicInboundToIR', () => {
  it('normalizes system, messages, tools and thinking near-identity', () => {
    const ir = anthropicInboundToIR({
      ...baseAnthropicBody(),
      tools: [{ name: 'bash', description: 'run', input_schema: { type: 'object' } }],
      tool_choice: { type: 'auto' },
      thinking: { type: 'enabled', budget_tokens: 4096 },
      temperature: 0.7,
      stop_sequences: ['END'],
      metadata: { user_id: 'user_x_account_y_session_z' }
    })

    expect(ir.model).to.equal('claude-sonnet-4-5')
    expect(ir.max_tokens).to.equal(1024)
    expect(ir.system).to.deep.equal([{ type: 'text', text: 'You are a harness.' }])
    expect(ir.messages).to.have.lengthOf(1)
    expect(ir.messages[0]!.role).to.equal('user')
    expect(ir.tools![0]!.name).to.equal('bash')
    expect(ir.tool_choice).to.deep.equal({ type: 'auto' })
    expect(ir.thinking).to.deep.equal({ type: 'enabled', budget_tokens: 4096 })
    expect(ir.temperature).to.equal(0.7)
    expect(ir.stop_sequences).to.deep.equal(['END'])
    expect((ir.metadata as Record<string, unknown>).user_id).to.equal('user_x_account_y_session_z')
  })

  it('defaults max_tokens and passes string content through', () => {
    const ir = anthropicInboundToIR({
      model: 'claude-sonnet-4-5',
      messages: [{ role: 'user', content: 'hi' }]
    })
    expect(ir.max_tokens).to.equal(65536)
    expect(ir.messages[0]!.content[0]).to.deep.equal({ type: 'text', text: 'hi' })
  })

  it('rejects missing model or messages', () => {
    expect(() => anthropicInboundToIR({ messages: [] })).to.throw(InboundValidationError)
    expect(() => anthropicInboundToIR({ model: 'm', messages: [] })).to.throw(InboundValidationError)
  })
})

function baseOpenAIBody(): Record<string, unknown> {
  return {
    model: 'gpt-5.3',
    messages: [
      { role: 'system', content: 'be helpful' },
      { role: 'user', content: 'hi' }
    ]
  }
}

describe('openaiInboundToIR', () => {
  it('maps system/developer, user, assistant tool_calls and tool results', () => {
    const ir = openaiInboundToIR({
      ...baseOpenAIBody(),
      messages: [
        { role: 'system', content: 'be helpful' },
        { role: 'developer', content: 'and safe' },
        { role: 'user', content: 'run it' },
        {
          role: 'assistant',
          content: 'calling',
          tool_calls: [{ id: 'call_1', function: { name: 'bash', arguments: '{"cmd":"ls"}' } }]
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'ok' }
      ],
      tools: [
        { type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object' } } }
      ],
      tool_choice: 'required',
      max_completion_tokens: 512,
      reasoning_effort: 'high'
    })

    expect(ir.system!.map((b) => b.text).join('\n\n')).to.equal('be helpful\n\nand safe')
    // user, assistant, tool-result-user
    expect(ir.messages).to.have.lengthOf(3)
    expect(ir.messages[0]!.role).to.equal('user')
    const assistant = ir.messages[1]!
    expect(assistant.role).to.equal('assistant')
    const toolUse = assistant.content.find((b) => b.type === 'tool_use') as {
      id: string
      name: string
      input: unknown
    }
    expect(toolUse.id).to.equal('call_1')
    expect(toolUse.name).to.equal('bash')
    expect(toolUse.input).to.deep.equal({ cmd: 'ls' })
    const toolResult = ir.messages[2]!.content[0] as {
      type: string
      tool_use_id: string
      content: string
    }
    expect(toolResult.type).to.equal('tool_result')
    expect(toolResult.tool_use_id).to.equal('call_1')
    expect(toolResult.content).to.equal('ok')

    expect(ir.tools![0]!.name).to.equal('bash')
    expect(ir.tool_choice).to.deep.equal({ type: 'any' })
    expect(ir.max_tokens).to.equal(512)
    expect(ir.thinking).to.deep.equal({ type: 'adaptive' })
    expect(ir.effort).to.equal('high')
  })

  it('maps multimodal image parts and reasoning content', () => {
    const ir = openaiInboundToIR({
      model: 'gpt-5.3',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
          ]
        },
        { role: 'assistant', content: 'thinking...', reasoning_content: 'hmm' }
      ]
    })
    const image = ir.messages[0]!.content.find((b) => b.type === 'image') as {
      source: { media_type: string; data: string }
    }
    expect(image.source.media_type).to.equal('image/png')
    expect(image.source.data).to.equal('AAAA')
    const reasoning = ir.messages[1]!.content.find((b) => b.type === 'reasoning') as {
      text: string
    }
    expect(reasoning.text).to.equal('hmm')
  })

  it('rejects missing model or messages', () => {
    expect(() => openaiInboundToIR({ messages: [] })).to.throw(InboundValidationError)
  })
})

describe('checkAntigravityMarkers (strict gate)', () => {
  const request = (system: string, user: string): IRMessageRequest => ({
    model: 'gemini-3-pro',
    max_tokens: 1024,
    messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
    system: [{ type: 'text', text: system }]
  })

  it('passes clean prompts', () => {
    const gate = checkAntigravityMarkers(request('You are a harness.', 'hello'))
    expect(gate.ok).to.be.true
  })

  it('fails the Claude Code identity sentence in the system prompt', () => {
    const gate = checkAntigravityMarkers(
      request("You are Claude Code, Anthropic's official CLI for Claude.", 'hi')
    )
    expect(gate.ok).to.be.false
    expect(gate.reason).to.match(/Claude Code identity/)
  })

  it('fails billing pseudo-headers in user text', () => {
    const gate = checkAntigravityMarkers(request('harness', 'x-anthropic-billing-header: q=1.0'))
    expect(gate.ok).to.be.false
    expect(gate.reason).to.match(/pseudo-header/)
  })

  it('fails cc_version / cch signature markers', () => {
    expect(checkAntigravityMarkers(request('s', 'cc_version: 2.1.0')).ok).to.be.false
    expect(checkAntigravityMarkers(request('s', 'cch: 0123456789abcdef0123456789abcdef')).ok).to.be.false
  })

  it('exempts fenced and inline code mentioning the markers', () => {
    const gate = checkAntigravityMarkers(
      request('harness', '```json\n"x-anthropic-billing-header": "mentioned in a payload sample"\n```')
    )
    expect(gate.ok).to.be.true
    expect(checkAntigravityMarkers(request('s', 'see `cc_version: 1` docs')).ok).to.be.true
  })
})
