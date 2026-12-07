/**
 * Antigravity upstream: port of free-code's aligned v1internal adapter.
 *
 * Every wire detail matches the official Antigravity Hub client:
 * - envelope `{project, requestId, request, model, userAgent, requestType}`
 *   with requestId `agent/{conversationId}/{unixMs}/{trajectoryId}/{step}`
 * - inner request in the official field order with the 7-label set
 *   (model_enum from the account's fetchAvailableModels catalog)
 * - systemInstruction opens with the official identity sentence
 * - enterprise accounts (non-@gmail) use the jetski/JETSKI identity
 * - TLS class: requests re-originate through the MANDATORY ag-tls Go relay
 *   (see tls-sidecar.ts) — no native-TLS fallback, fail fast
 * - server-side continuation legs (continuationToken) followed transparently
 *
 * Gemini payload/stream conversion is shared with the google/vertex
 * upstreams (../gemini-payload.ts).
 */
import { randomUUID } from 'crypto'
import type { ProviderCredentials } from '../../shared/oauth/types.js'
import { tokenManager } from '../../shared/oauth/token-manager.js'
import {
  ANTIGRAVITY_OFFICIAL_IDENTITY,
  API_ENDPOINT,
  API_VERSION,
  antigravityUserAgent
} from '../../shared/antigravity/constants.js'
import { fetchAvailableModels, loadCodeAssist } from '../../shared/antigravity/discovery.js'
import {
  antigravityRelayFetch,
  antigravityRelayUpstream,
  AntigravityRelayUnavailableError
} from '../../shared/antigravity/tls-sidecar.js'
import type { IRStreamingResponse, IRStreamEvent } from '../../shared/ir/types.js'
import { assembleSseFrames } from '../sse-frames.js'
import { GeminiStreamTracker, irToGeminiPayload } from '../gemini-payload.js'
import { assertUpstreamOk, type UpstreamAdapter, type UpstreamRequestContext } from './types.js'

// ── Envelope builder ─────────────────────────────────────────────────────────

/** FNV-1a 64-bit hash as a signed int64 decimal string (official sessionId). */
function fnv1a64SignedDecimal(input: string): string {
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (const byte of Buffer.from(input, 'utf8')) {
    hash ^= BigInt(byte)
    hash = (hash * prime) & mask
  }
  return BigInt.asIntN(64, hash).toString()
}

interface ConversationIds {
  sessionIdSource: string
  conversationId: string
  trajectoryId: string
}

/** Enterprise (non-@gmail) accounts use the jetski client identity. */
function clientFingerprint(email?: string): { userAgent: string; ideType: string } {
  const isEnterprise = !!email && !email.endsWith('@gmail.com') && !email.endsWith('@googlemail.com')
  return isEnterprise
    ? { userAgent: 'jetski', ideType: 'JETSKI' }
    : { userAgent: 'antigravity', ideType: 'ANTIGRAVITY' }
}

function isClaudeModelFamily(model: string): boolean {
  return model.toLowerCase().includes('claude')
}

function isNonGeminiModelFamily(model: string): boolean {
  const lower = model.toLowerCase()
  if (lower.startsWith('gemini') || lower.startsWith('imagen')) return false
  return lower.includes('claude') || lower.includes('gpt') || lower.includes('o3') || lower.includes('o4')
}

function buildLabels(opts: {
  ids: ConversationIds
  requestId: string
  model: string
  modelEnum: string
  contents: Array<{ role: string }>
}): Record<string, string> {
  const isClaude = isClaudeModelFamily(opts.model)
  const steps = opts.contents.filter((c) => c.role === 'model').length
  return {
    last_step_index: String(steps),
    model_enum: opts.modelEnum,
    request_id: opts.requestId,
    trajectory_id: opts.ids.trajectoryId,
    used_claude: String(isClaude),
    used_claude_conservative: String(isClaude),
    used_non_gemini_model: String(isNonGeminiModelFamily(opts.model))
  }
}

/** Assemble the inner request in the official field order. */
function assembleInnerRequest(
  payload: Record<string, unknown>,
  opts: {
    ids: ConversationIds
    requestId: string
    model: string
    modelEnum: string
  }
): Record<string, unknown> {
  const { contents, systemInstruction, tools, generationConfig, ...rest } = payload
  const out: Record<string, unknown> = {}
  if (contents !== undefined) out.contents = contents
  if (systemInstruction !== undefined) out.systemInstruction = systemInstruction
  if (tools !== undefined) out.tools = tools
  out.labels = buildLabels({
    ids: opts.ids,
    requestId: opts.requestId,
    model: opts.model,
    modelEnum: opts.modelEnum,
    contents: (contents as Array<{ role: string }> | undefined) ?? []
  })
  if (generationConfig !== undefined) out.generationConfig = generationConfig
  out.sessionId = fnv1a64SignedDecimal(opts.ids.sessionIdSource)
  Object.assign(out, rest)
  return out
}

function isAgentPayload(payload: Record<string, unknown>): boolean {
  const tools = payload.tools as unknown[] | undefined
  if (tools && tools.length > 0) return true
  const contents = payload.contents as Array<{ parts?: Array<Record<string, unknown>> }> | undefined
  return (
    contents?.some((c) =>
      c.parts?.some((p) => p.functionCall !== undefined || p.functionResponse !== undefined)
    ) ?? false
  )
}

function buildEnvelope(opts: {
  projectId: string
  model: string
  payload: Record<string, unknown>
  ids: ConversationIds
  step: number
  modelEnum: string
  accountEmail?: string
}): Record<string, unknown> {
  const requestId = `agent/${opts.ids.conversationId}/${Date.now()}/${opts.ids.trajectoryId}/${opts.step}`
  const request = assembleInnerRequest(opts.payload, {
    ids: opts.ids,
    requestId,
    model: opts.model,
    modelEnum: opts.modelEnum
  })
  return {
    project: opts.projectId,
    requestId,
    request,
    model: opts.model,
    userAgent: clientFingerprint(opts.accountEmail).userAgent,
    ...(isAgentPayload(opts.payload) ? { requestType: 'agent' } : {})
  }
}

/** Continuation leg: only continuation bookkeeping in `request`. */
function buildContinuationEnvelope(opts: {
  previous: Record<string, unknown>
  model: string
  continuationToken: string
  ids: ConversationIds
  step: number
  modelEnum: string
  accountEmail?: string
}): Record<string, unknown> {
  const requestId = `agent/${opts.ids.conversationId}/${Date.now()}/${opts.ids.trajectoryId}/${opts.step}`
  return {
    project: opts.previous.project,
    requestId,
    request: {
      continuationToken: opts.continuationToken,
      sessionId: fnv1a64SignedDecimal(opts.ids.sessionIdSource),
      labels: buildLabels({
        ids: opts.ids,
        requestId,
        model: opts.model,
        modelEnum: opts.modelEnum,
        contents: []
      })
    },
    model: opts.model,
    userAgent: clientFingerprint(opts.accountEmail).userAgent,
    ...(opts.previous.requestType !== undefined ? { requestType: opts.previous.requestType } : {})
  }
}

// ── Account state (project, model enum) ──────────────────────────────────────

/** Best-effort model-enum default: the official default catalog entry. */
const DEFAULT_MODEL_ENUM = 'MODEL_PLACEHOLDER_M318'

let modelEnumCache: Record<string, string> | null = null

/** Test hook: drop the cached model-enum catalog. */
export function resetAntigravityModelEnumCache(): void {
  modelEnumCache = null
}

async function resolveProjectId(credentials: ProviderCredentials, token: string): Promise<string> {
  const existing = credentials.extra?.cloudaicompanionProject as string | undefined
  if (existing) return existing

  const info = await loadCodeAssist(token, (url, init) => antigravityRelayFetch(url, init ?? {}, credentials))
  const project = info.cloudaicompanionProject
  if (!project) {
    throw new Error(
      'No cloudaicompanion project for this account — onboard via /antigravity/daily/v1internal:onboardUser, then retry'
    )
  }
  const extra = { ...(credentials.extra ?? {}), cloudaicompanionProject: project }
  credentials.extra = extra
  tokenManager.updateCredentials('antigravity', credentials)
  return project
}

async function resolveModelEnum(
  model: string,
  credentials: ProviderCredentials,
  token: string,
  projectId: string
): Promise<string> {
  if (!modelEnumCache) {
    try {
      const catalog = await fetchAvailableModels(token, projectId, (url, init) =>
        antigravityRelayFetch(url, init ?? {}, credentials)
      )
      const map: Record<string, string> = {}
      const models = (catalog as { models?: Record<string, { model?: string }> }).models ?? {}
      for (const [id, info] of Object.entries(models)) {
        if (typeof info?.model === 'string' && info.model) map[id] = info.model
      }
      modelEnumCache = map
    } catch {
      modelEnumCache = {}
    }
  }
  return modelEnumCache[model] ?? DEFAULT_MODEL_ENUM
}

// ── Relay plumbing ────────────────────────────────────────────────────────────

/** Route one antigravity request through the MANDATORY ag-tls relay. */
function antigravityFetch(
  url: string,
  init: RequestInit,
  credentials: ProviderCredentials | null
): Promise<Response> {
  return antigravityRelayFetch(url, init, credentials)
}

function antigravityHeaders(token: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'User-Agent': antigravityUserAgent()
  }
}

// ── Stream: envelope-wrapped SSE legs → IR events ────────────────────────────

const MAX_CONTINUATION_LEGS = 8

/** Unwrap the envelope `{response: <gemini response>}`, surface in-band errors. */
function unwrapAntigravityFrame(frame: Record<string, unknown>): Record<string, unknown> {
  const error = frame.error as Record<string, unknown> | undefined
  if (error && typeof error === 'object') {
    const message = (error.message as string) ?? 'Antigravity in-band error'
    throw Object.assign(new Error(message), { status: 403, body: { error } })
  }
  const response = frame.response as Record<string, unknown> | undefined
  if (response?.error && typeof response.error === 'object') {
    const err = response.error as Record<string, unknown>
    throw Object.assign(new Error((err.message as string) ?? 'Antigravity error'), {
      status: 403,
      body: { error: err }
    })
  }
  if (response) return response
  return frame
}

async function createStream(ctx: UpstreamRequestContext): Promise<IRStreamingResponse> {
  const credentials = tokenManager.getCredentials('antigravity')
  if (!credentials) {
    throw new Error('Antigravity not authenticated — complete OAuth login at /oauth')
  }
  // Fail fast BEFORE any message events when the relay is unavailable.
  if (!(await antigravityRelayUpstream())) {
    throw new AntigravityRelayUnavailableError()
  }
  // Narrowed alias so the nested generator below sees the non-null type.
  const creds: ProviderCredentials = credentials
  const resolved = await tokenManager.getToken('antigravity')
  const accountEmail = credentials.extra?.email as string | undefined

  const request = ctx.request
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  ctx.signal.addEventListener('abort', onAbort, { once: true })

  async function* irEvents(): AsyncGenerator<IRStreamEvent> {
    try {
      const projectId = await resolveProjectId(creds, resolved.token)
      const modelEnum = await resolveModelEnum(request.model, creds, resolved.token, projectId)

      const tracker = new GeminiStreamTracker()
      yield tracker.messageStart(request.model)

      const ids: ConversationIds = {
        sessionIdSource: randomUUID(),
        conversationId: randomUUID(),
        trajectoryId: randomUUID()
      }
      const payload = irToGeminiPayload(request, {
        officialIdentity: ANTIGRAVITY_OFFICIAL_IDENTITY
      })
      let envelope = buildEnvelope({
        projectId,
        model: request.model,
        payload,
        ids,
        step: 1,
        modelEnum,
        accountEmail: accountEmail
      })
      let step = 1
      let moreLegs = true

      while (moreLegs) {
        const url = `${API_ENDPOINT}/${API_VERSION}:streamGenerateContent?alt=sse`
        const legResponse = await antigravityFetch(
          url,
          {
            method: 'POST',
            headers: antigravityHeaders(resolved.token),
            body: JSON.stringify(envelope),
            signal: controller.signal
          },
          credentials
        )
        await assertUpstreamOk(legResponse)

        let legContinuation: string | null = null

        for await (const frame of assembleSseFrames(legResponse)) {
          const unwrapped = unwrapAntigravityFrame(frame)
          for (const event of tracker.handleFrame(unwrapped)) {
            yield event
          }

          const candidates = unwrapped.candidates as Array<Record<string, unknown>> | undefined
          const candidate = candidates?.[0]
          const finishReason = candidate?.finishReason as string | undefined
          const continuationToken = candidate?.continuationToken as string | undefined
          if (continuationToken) legContinuation = continuationToken
          else if (finishReason === 'CONTINUATION') legContinuation = ''
        }

        if (legContinuation !== null && step < MAX_CONTINUATION_LEGS) {
          step++
          envelope = buildContinuationEnvelope({
            previous: envelope,
            model: request.model,
            continuationToken: legContinuation,
            ids,
            step,
            modelEnum,
            accountEmail: accountEmail
          })
          continue
        }
        moreLegs = false
      }

      for (const event of tracker.final()) yield event
    } finally {
      ctx.signal.removeEventListener('abort', onAbort)
    }
  }

  return {
    stream: irEvents(),
    abort: () => controller.abort()
  }
}

export const antigravityUpstream: UpstreamAdapter = {
  id: 'antigravity',
  createStream
}
