/**
 * Unit tests for the antigravity upstream: the aligned v1internal envelope
 * on the wire (labels, requestId, sessionId, identity-prefixed
 * systemInstruction, requestType policy) and the SSE legs → IR events.
 */
import { expect } from 'chai'
import sinon from 'sinon'
import type express from 'express'
import {
  antigravityUpstream,
  resetAntigravityModelEnumCache
} from '../../../src/transform/upstreams/antigravity.js'
import {
  antigravityRelayFetch,
  AntigravityRelayUnavailableError,
  resetAntigravityRelay
} from '../../../src/shared/antigravity/tls-sidecar.js'
import { tokenManager } from '../../../src/shared/oauth/token-manager.js'
import type { ProviderCredentials } from '../../../src/shared/oauth/types.js'
import type { IRMessageRequest, IRStreamEvent } from '../../../src/shared/ir/types.js'
import {
  ANTIGRAVITY_OFFICIAL_IDENTITY,
  ANTIGRAVITY_OFFICIAL_IDENTITY_SENTENCE
} from '../../../src/shared/antigravity/constants.js'

const RELAY_BASE = 'http://127.0.0.1:45678'

const CREDENTIALS: ProviderCredentials = {
  accessToken: 'tok',
  refreshToken: 'refresh',
  expiresAt: Date.now() + 3600_000,
  extra: {
    cloudaicompanionProject: 'proj-test',
    email: 'test@gmail.com'
  }
}

function makeRequest(overrides?: Partial<IRMessageRequest>): IRMessageRequest {
  return {
    model: 'gemini-3-pro',
    max_tokens: 1024,
    system: [{ type: 'text', text: 'You are a coding harness.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
    ...overrides
  }
}

interface CapturedCall {
  url: string
  relayCalled: boolean
  headers: Record<string, string>
  body: Record<string, unknown>
}

function geminiSse(payload: Record<string, unknown>): Response {
  return new Response(`data: ${JSON.stringify({ response: payload })}\n\n`, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' }
  })
}

describe('antigravity upstream', () => {
  let fetchStub: sinon.SinonStub
  let getCredentialsStub: sinon.SinonStub
  let getTokenStub: sinon.SinonStub
  const captured: CapturedCall[] = []

  beforeEach(() => {
    resetAntigravityModelEnumCache()
    resetAntigravityRelay()
    // The relay is mandatory: point it at a fake running relay base and let
    // the fetch stub route on X-Target-Url like the real sidecar would.
    process.env.ANTIGRAVITY_TLS_SIDECAR = RELAY_BASE
    captured.length = 0
    getCredentialsStub = sinon
      .stub(tokenManager, 'getCredentials')
      .withArgs('antigravity')
      .returns(CREDENTIALS)
    getTokenStub = sinon
      .stub(tokenManager, 'getToken')
      .withArgs('antigravity')
      .resolves({ type: 'oauth', token: 'tok' })
    fetchStub = sinon.stub(globalThis, 'fetch')
    fetchStub.callsFake(async (input: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      // Relay-routed request: the real upstream URL rides in X-Target-Url.
      const url = headers.get('X-Target-Url') ?? String(input)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      captured.push({
        url,
        relayCalled: String(input) === RELAY_BASE,
        headers: Object.fromEntries(headers.entries()),
        body
      })
      if (url.includes('fetchAvailableModels')) {
        return new Response(JSON.stringify({ models: { 'gemini-3-pro': { model: 'MODEL_TEST' } } }), {
          status: 200
        })
      }
      if (url.includes('streamGenerateContent')) {
        return geminiSse({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'Hello back' }] },
              finishReason: 'STOP'
            }
          ],
          usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 }
        })
      }
      return new Response('{}', { status: 200 })
    })
  })

  afterEach(() => {
    sinon.restore()
    delete process.env.ANTIGRAVITY_TLS_SIDECAR
    resetAntigravityRelay()
  })

  async function drain(events: AsyncIterable<IRStreamEvent>): Promise<IRStreamEvent[]> {
    const out: IRStreamEvent[] = []
    for await (const event of events) out.push(event)
    return out
  }

  it('sends the aligned v1internal envelope with official labels and identity', async () => {
    const upstream = await antigravityUpstream.createStream({
      request: makeRequest(),
      signal: new AbortController().signal,
      clientHeaders: {} as express.Request['headers']
    })
    const events = await drain(upstream.stream)

    // discovery (catalog) + chat
    expect(captured).to.have.lengthOf(2)
    const chat = captured.find((c) => c.url.includes('streamGenerateContent'))!
    // Every request went through the mandatory relay (X-Target-Url routing)
    expect(chat.relayCalled).to.equal(true)
    expect(chat.url).to.equal('https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse')
    expect(chat.headers['user-agent']).to.match(/^antigravity\/hub\//)

    const envelope = chat.body
    expect(envelope.project).to.equal('proj-test')
    expect(String(envelope.requestId)).to.match(/^agent\/[0-9a-f-]{36}\/\d+\/[0-9a-f-]{36}\/1$/)
    expect(envelope.model).to.equal('gemini-3-pro')
    // Consumer account: antigravity identity; plain chat (no tools) omits requestType
    expect(envelope.userAgent).to.equal('antigravity')
    expect(envelope.requestType).to.equal(undefined)

    const request = envelope.request as Record<string, unknown>
    // Official label set, alphabetically ordered
    const labels = request.labels as Record<string, string>
    expect(Object.keys(labels)).to.deep.equal([
      'last_step_index',
      'model_enum',
      'request_id',
      'trajectory_id',
      'used_claude',
      'used_claude_conservative',
      'used_non_gemini_model'
    ])
    expect(labels.model_enum).to.equal('MODEL_TEST')
    expect(labels.request_id).to.equal(envelope.requestId)
    expect(labels.used_non_gemini_model).to.equal('false')
    // sessionId: signed int64 decimal
    expect(String(request.sessionId)).to.match(/^-?\d+$/)
    // systemInstruction opens with the official identity sentence
    const si = request.systemInstruction as { role: string; parts: Array<{ text: string }> }
    expect(si.role).to.equal('user')
    expect(si.parts[0]!.text).to.equal(`${ANTIGRAVITY_OFFICIAL_IDENTITY}\n\nYou are a coding harness.`)
    // Official inner field order
    const keys = Object.keys(request)
    expect(keys.indexOf('contents')).to.be.below(keys.indexOf('systemInstruction'))
    expect(keys.indexOf('systemInstruction')).to.be.below(keys.indexOf('labels'))
    expect(keys.indexOf('labels')).to.be.below(keys.indexOf('generationConfig'))
    expect(keys.indexOf('generationConfig')).to.be.below(keys.indexOf('sessionId'))

    // Stream events: text delta surfaced with usage
    const textDelta = events.find(
      (e) => e.type === 'content_block_delta' && e.delta.type === 'text_delta'
    ) as { delta: { text: string } } | undefined
    expect(textDelta?.delta.text).to.equal('Hello back')
    const messageDelta = events.find((e) => e.type === 'message_delta') as {
      usage: { input_tokens: number; output_tokens: number }
    }
    expect(messageDelta.usage.input_tokens).to.equal(12)
    expect(messageDelta.usage.output_tokens).to.equal(4)
  })

  it('does not double the identity prefix when only the first sentence is present', async () => {
    // The 2025-era single-sentence form (or any official variant) must not
    // get the full core prefixed on top of it.
    const upstream = await antigravityUpstream.createStream({
      request: makeRequest({
        system: [
          { type: 'text', text: `${ANTIGRAVITY_OFFICIAL_IDENTITY_SENTENCE}\n\nYou are a coding harness.` }
        ]
      }),
      signal: new AbortController().signal,
      clientHeaders: {} as express.Request['headers']
    })
    await drain(upstream.stream)

    const chat = captured.find((c) => c.url.includes('streamGenerateContent'))!
    const si = (chat.body.request as Record<string, unknown>).systemInstruction as {
      parts: Array<{ text: string }>
    }
    expect(si.parts[0]!.text).to.equal(
      `${ANTIGRAVITY_OFFICIAL_IDENTITY_SENTENCE}\n\nYou are a coding harness.`
    )
  })

  it('marks tool-carrying requests as agent and applies the signature sentinel', async () => {
    const request = makeRequest({
      tools: [{ name: 'bash', description: 'run', input_schema: { type: 'object' } }]
    })
    const upstream = await antigravityUpstream.createStream({
      request,
      signal: new AbortController().signal,
      clientHeaders: {} as express.Request['headers']
    })
    await drain(upstream.stream)

    const chat = captured.find((c) => c.url.includes('streamGenerateContent'))!
    expect(chat.body.requestType).to.equal('agent')

    const inner = chat.body.request as Record<string, unknown>
    const tools = inner.tools as Array<{ functionDeclarations: Array<{ name: string }> }>
    expect(tools).to.have.lengthOf(1)
    expect(tools[0]!.functionDeclarations[0]!.name).to.equal('bash')
    expect(inner.generationConfig).to.exist
  })

  it('uses the jetski identity for enterprise (non-@gmail) accounts', async () => {
    getCredentialsStub.returns({
      ...CREDENTIALS,
      extra: { cloudaicompanionProject: 'proj-ent', email: 'dev@company.com' }
    })
    const upstream = await antigravityUpstream.createStream({
      request: makeRequest(),
      signal: new AbortController().signal,
      clientHeaders: {} as express.Request['headers']
    })
    await drain(upstream.stream)

    const chat = captured.find((c) => c.url.includes('streamGenerateContent'))!
    expect(chat.body.userAgent).to.equal('jetski')
  })

  it('applies the bypass sentinel to synthetic tool_use history', async () => {
    const request = makeRequest({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'go' }] },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'running' },
            { type: 'tool_use', id: 't1', name: 'bash', input: { cmd: 'ls' } }
          ]
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]
        }
      ]
    })
    const upstream = await antigravityUpstream.createStream({
      request,
      signal: new AbortController().signal,
      clientHeaders: {} as express.Request['headers']
    })
    await drain(upstream.stream)

    const chat = captured.find((c) => c.url.includes('streamGenerateContent'))!
    const inner = chat.body.request as Record<string, unknown>
    const contents = inner.contents as Array<{
      role: string
      parts: Array<Record<string, unknown>>
    }>
    const modelTurn = contents.find((c) => c.role === 'model')!
    const fnCall = modelTurn.parts.find((p) => p.functionCall)!
    // Only the first synthetic functionCall carries the sentinel
    expect(fnCall.thoughtSignature).to.equal('c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=')
    // Tool result normalized to the official output form
    const resultTurn = contents.find((c) => c.parts.some((p) => p.functionResponse))!
    const fnResp = resultTurn.parts.find((p) => p.functionResponse) as {
      functionResponse: { name: string; response: Record<string, unknown> }
    }
    expect(fnResp.functionResponse.name).to.equal('bash')
    expect(fnResp.functionResponse.response).to.deep.equal({ output: 'ok' })
  })

  it('fails fast with no native-TLS fallback when the relay is unavailable', async () => {
    // An explicit missing path skips auto-provisioning -> relay unavailable
    process.env.ANTIGRAVITY_TLS_SIDECAR = '/nonexistent/ag-tls'
    resetAntigravityRelay()

    let rejected: unknown
    try {
      await antigravityUpstream.createStream({
        request: makeRequest(),
        signal: new AbortController().signal,
        clientHeaders: {} as express.Request['headers']
      })
    } catch (err) {
      rejected = err
    }
    expect(rejected).to.be.instanceOf(AntigravityRelayUnavailableError)
    expect((rejected as Error).message).to.match(/ag-tls TLS relay/)
    // Nothing egressed on the native stack
    expect(captured).to.have.lengthOf(0)
  })

  it('antigravityRelayFetch throws (never falls back) without the relay', async () => {
    process.env.ANTIGRAVITY_TLS_SIDECAR = '/nonexistent/ag-tls'
    resetAntigravityRelay()

    let rejected: unknown
    try {
      await antigravityRelayFetch('https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist', {})
    } catch (err) {
      rejected = err
    }
    expect(rejected).to.be.instanceOf(AntigravityRelayUnavailableError)
  })
})
