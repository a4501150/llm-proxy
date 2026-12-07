/**
 * Unit tests for the codex (openai) and google upstreams: outbound body
 * shape and SSE → IR event mapping.
 */
import { expect } from 'chai'
import sinon from 'sinon'
import type express from 'express'
import { openaiUpstream } from '../../../src/transform/upstreams/openai.js'
import { googleUpstream } from '../../../src/transform/upstreams/google.js'
import { tokenManager } from '../../../src/shared/oauth/token-manager.js'
import type { IRMessageRequest, IRStreamEvent } from '../../../src/shared/ir/types.js'

const CREDENTIALS = {
  accessToken: 'tok',
  refreshToken: 'refresh',
  expiresAt: Date.now() + 3600_000,
  extra: { accountId: 'acct-123' }
}

function makeRequest(): IRMessageRequest {
  return {
    model: 'gpt-5.3-codex',
    max_tokens: 1024,
    system: [{ type: 'text', text: 'You are a harness.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }]
  }
}

async function drain(events: AsyncIterable<IRStreamEvent>): Promise<IRStreamEvent[]> {
  const out: IRStreamEvent[] = []
  for await (const event of events) out.push(event)
  return out
}

describe('openai (codex) upstream', () => {
  let fetchStub: sinon.SinonStub
  const captured: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []

  beforeEach(() => {
    captured.length = 0
    sinon.stub(tokenManager, 'getCredentials').withArgs('openai').returns(CREDENTIALS)
    sinon.stub(tokenManager, 'getToken').withArgs('openai').resolves({ type: 'oauth', token: 'tok' })
    fetchStub = sinon.stub(globalThis, 'fetch')
    fetchStub.callsFake(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      captured.push({
        url,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: JSON.parse(String(init?.body ?? '{}'))
      })
      const frames = [
        { type: 'response.output_item.added', item: { type: 'message', id: 'msg_1' } },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Hi ' },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'there' },
        { type: 'response.output_item.done', item: { type: 'message', id: 'msg_1' } },
        {
          type: 'response.completed',
          response: {
            usage: { input_tokens: 8, output_tokens: 3, input_tokens_details: { cached_tokens: 2 } }
          }
        }
      ]
      return new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      })
    })
  })

  afterEach(() => {
    sinon.restore()
  })

  it('sends the codex responses body with a developer-message system and emits IR deltas', async () => {
    const upstream = await openaiUpstream.createStream({
      request: makeRequest(),
      signal: new AbortController().signal,
      clientHeaders: {} as express.Request['headers']
    })
    const events = await drain(upstream.stream)

    expect(captured).to.have.lengthOf(1)
    const call = captured[0]!
    expect(call.url).to.equal('https://chatgpt.com/backend-api/codex/responses')
    expect(call.headers['user-agent']).to.equal('codex-cli')
    expect(call.headers['chatgpt-account-id']).to.equal('acct-123')

    const body = call.body
    expect(body.store).to.equal(false)
    expect(body.stream).to.equal(true)
    expect(body.model).to.equal('gpt-5.3-codex')
    // System rides as the first input item (developer message)
    const input = body.input as Array<Record<string, unknown>>
    expect(input[0]!.type).to.equal('message')
    expect(input[0]!.role).to.equal('developer')

    const text = events
      .filter(
        (e) =>
          e.type === 'content_block_delta' && (e as { delta: { type: string } }).delta.type === 'text_delta'
      )
      .map((e) => (e as { delta: { text: string } }).delta.text)
      .join('')
    expect(text).to.equal('Hi there')
    const messageDelta = events.find((e) => e.type === 'message_delta') as {
      usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number | null }
    }
    expect(messageDelta.usage.input_tokens).to.equal(8)
    expect(messageDelta.usage.output_tokens).to.equal(3)
    expect(messageDelta.usage.cache_read_input_tokens).to.equal(2)
  })
})

describe('google upstream', () => {
  beforeEach(() => {
    sinon.stub(tokenManager, 'getToken').withArgs('google').resolves({ type: 'oauth', token: 'gtok' })
    sinon.stub(globalThis, 'fetch').callsFake(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      expect(init?.headers).to.exist
      const frames = [
        {
          candidates: [
            { content: { role: 'model', parts: [{ text: 'Hello from Gemini' }] }, finishReason: 'STOP' }
          ],
          usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 3 }
        }
      ]
      return new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      })
    })
  })

  afterEach(() => {
    sinon.restore()
  })

  it('posts bare v1beta generateContent and maps the SSE to IR events', async () => {
    const upstream = await googleUpstream.createStream({
      request: { ...makeRequest(), model: 'gemini-3-flash' },
      signal: new AbortController().signal,
      clientHeaders: {} as express.Request['headers']
    })
    const events = await drain(upstream.stream)

    const text = events
      .filter(
        (e) =>
          e.type === 'content_block_delta' && (e as { delta: { type: string } }).delta.type === 'text_delta'
      )
      .map((e) => (e as { delta: { text: string } }).delta.text)
      .join('')
    expect(text).to.equal('Hello from Gemini')
    const stop = events.find((e) => e.type === 'message_delta') as {
      delta: { stop_reason: string }
    }
    expect(stop.delta.stop_reason).to.equal('end_turn')
  })
})
