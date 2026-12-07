/**
 * Strict third-party-harness marker gate (antigravity upstream only).
 *
 * Google's cloudcode-pa WAF flags prompt bodies that carry other harnesses'
 * fingerprints — the documented cases (Antigravity-Manager's sanitizer,
 * upstream of issue #3990) are Claude-Code-family billing pseudo-headers
 * (`x-anthropic-billing-header`, `cc_version`, `cc_entrypoint`, `cch`
 * signatures) injected into system/user text by third-party clients, and
 * Claude-family identity sentences. Surfacing a foreign harness identity
 * through a Google account is exactly the raw-model-proxy ToS pattern that
 * gets accounts banned, so the gate FAILS the request (user decision) with
 * a pointed error instead of forwarding it.
 *
 * Anti-false-positive rules (mirroring Manager's sanitizer): fenced code
 * blocks (```) and inline code (`) are exempt — real code that merely
 * mentions these markers must pass.
 */
import type { IRMessageRequest } from '../shared/ir/types.js'
import { irTextBlocks } from './normalize.js'

/** Documented Claude-Code-family identity/preamble markers. */
const IDENTITY_MARKERS: Array<{ pattern: RegExp; label: string }> = [
  {
    pattern: /^.*you are claude code, anthropic'?s official cli/i,
    label: "Claude Code identity sentence ('You are Claude Code, Anthropic's official CLI')"
  },
  {
    pattern: /claude agent sdk/i,
    label: 'Claude Agent SDK preamble'
  }
]

/** Billing pseudo-header markers third-party clients inject into prompts. */
const BILLING_MARKERS: Array<{ pattern: RegExp; label: string }> = [
  {
    pattern: /x-anthropic-billing-header/i,
    label: "'x-anthropic-billing-header' pseudo-header"
  },
  {
    pattern: /^\s*(cc_version|cc_entrypoint)\s*[:=]/im,
    label: "'cc_version'/'cc_entrypoint' pseudo-header"
  },
  {
    pattern: /cch\s*[:=]\s*[0-9a-f]{16,}/i,
    label: "'cch' billing signature"
  }
]

/** Strip fenced and inline code so code samples don't trip the markers. */
function stripCode(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/``[\s\S]*?``/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
}

export interface GateResult {
  ok: boolean
  reason?: string
}

export function checkAntigravityMarkers(request: IRMessageRequest): GateResult {
  for (const block of irTextBlocks(request)) {
    const bare = stripCode(block.text)
    for (const marker of IDENTITY_MARKERS) {
      if (marker.pattern.test(bare)) {
        return { ok: false, reason: `prompt contains ${marker.label}` }
      }
    }
    for (const marker of BILLING_MARKERS) {
      if (marker.pattern.test(bare)) {
        return { ok: false, reason: `prompt contains ${marker.label}` }
      }
    }
  }
  return { ok: true }
}
