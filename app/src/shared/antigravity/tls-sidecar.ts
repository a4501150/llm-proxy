import { spawn, type ChildProcess } from 'child_process'
import { existsSync } from 'fs'
import { logger } from '../../logger.js'
import { resolveEgressProxyUrl } from './egress.js'
import { resolveAgTlsBinaryPath } from './agtls-provision.js'
import type { ProviderCredentials } from '../oauth/types.js'

/**
 * ag-tls relay (same Go sidecar free-code vendors — see free-code's
 * scripts/agTls): re-originates antigravity requests with a genuine Go
 * crypto/tls client, matching the official language_server / agy CLI TLS
 * class. Any other stack is a client-fingerprint mismatch that risks the
 * account, so the relay is REQUIRED for all cloudcode-pa-family traffic
 * (main/daily/aicode/business-aicode hosts) — there is deliberately NO
 * fallback to the runtime's own TLS stack; unavailability fails fast with
 * a configuration error (free-code's fail-fast policy). Google's generic
 * OAuth endpoints (token exchange, userinfo) stay on the native stack —
 * that infra is fingerprint-agnostic (see docs/fingerprints.md).
 *
 * With ANTIGRAVITY_TLS_SIDECAR unset the relay is AUTO-PROVISIONED: the
 * binary is located in a sibling free-code checkout or the .agtls cache,
 * or built from the vendored source (downloading the pinned Go toolchain
 * from go.dev when no system Go exists — see agtls-provision.ts; docker
 * images bake the binary at build time). The env var remains an optional
 * override: a running relay base URL (http://127.0.0.1:PORT), a binary
 * path, or 'disabled' to skip auto-provisioning entirely.
 */

interface RelayState {
  base: string
}

export class AntigravityRelayUnavailableError extends Error {
  constructor() {
    super(
      'Antigravity requires the ag-tls TLS relay — the official client is a Go binary ' +
        '(Go crypto/tls class), and any other TLS stack is a client-fingerprint mismatch ' +
        'that risks the account. Auto-provisioning could not produce the relay binary. ' +
        'Fix the ag-tls provisioning error in the logs, or set ANTIGRAVITY_TLS_SIDECAR to ' +
        'a running relay base URL (http://127.0.0.1:PORT) or an ag-tls binary path.'
    )
    this.name = 'AntigravityRelayUnavailableError'
  }
}

let relayPromise: Promise<RelayState | null> | null = null

function relayEnv(): string | undefined {
  const value = process.env.ANTIGRAVITY_TLS_SIDECAR
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

async function spawnRelay(binary: string): Promise<RelayState | null> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'ignore'] })
    } catch (err) {
      logger.warn('Failed to spawn ag-tls relay', { binary, error: (err as Error).message })
      resolve(null)
      return
    }

    const fail = () => {
      child.kill()
      resolve(null)
    }
    const timer = setTimeout(fail, 10_000)
    timer.unref?.()

    let buffer = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const match = buffer.match(/AGTLS_READY (\d+)/)
      if (match) {
        clearTimeout(timer)
        const teardown = () => {
          try {
            child.kill()
          } catch {
            // already gone
          }
        }
        process.once('exit', teardown)
        resolve({ base: `http://127.0.0.1:${match[1]}` })
      }
    })
    child.on('error', fail)
    child.on('exit', fail)
  })
}

/** Resolve (and lazily start) the relay; null when unavailable. */
export function getAntigravityRelay(): Promise<RelayState | null> {
  if (relayPromise) return relayPromise
  relayPromise = (async () => {
    const configured = relayEnv()
    if (configured === 'disabled' || configured === 'off' || configured === 'none') {
      logger.error('ag-tls relay explicitly disabled — antigravity requests fail fast')
      return null
    }
    if (configured) {
      if (/^https?:\/\//.test(configured)) return { base: configured }
      if (!existsSync(configured)) {
        logger.error('ANTIGRAVITY_TLS_SIDECAR binary not found', { path: configured })
        return null
      }
      return spawnRelay(configured)
    }
    // Unset: auto-provision the relay binary (sibling checkout, cache, or
    // build with a downloaded Go toolchain — see agtls-provision.ts).
    const binary = await resolveAgTlsBinaryPath()
    if (!binary) {
      logger.error(
        'ag-tls relay unavailable: auto-provisioning found no binary and could not build one — ' +
          'antigravity requests fail fast (there is no native-TLS fallback)'
      )
      return null
    }
    return spawnRelay(binary)
  })()
  relayPromise = relayPromise.then(
    (relay) => {
      if (!relay) logger.error('ag-tls relay unavailable — antigravity requests fail fast')
      return relay
    },
    (err) => {
      logger.error('ag-tls relay startup failed', { error: (err as Error).message })
      return null
    }
  )
  return relayPromise
}

/** Test hook: force re-resolution on the next call. */
export function resetAntigravityRelay(): void {
  relayPromise = null
}

/**
 * Reverse-proxy relay descriptor: fetches go to relay.base with X-Target-Url
 * carrying the real upstream URL; a configured per-account egress proxy is
 * passed through X-Upstream-Proxy so the relay dials it (the proxy's TLS
 * would otherwise still be the caller's own). Null when unavailable — the
 * antigravity mounts set requireRelay so the proxy 503s instead of
 * egressing on the native stack.
 */
export async function antigravityRelayUpstream(
  credentials?: ProviderCredentials | null
): Promise<{ base: string; headers: Record<string, string> } | null> {
  const relay = await getAntigravityRelay()
  if (!relay) return null
  const upstreamProxy = resolveEgressProxyUrl(credentials)
  const headers: Record<string, string> = {}
  if (upstreamProxy) headers['X-Upstream-Proxy'] = upstreamProxy
  return { base: relay.base, headers }
}

/**
 * Relay-routed fetch for helper call sites (discovery/quota/transform):
 * REQUIRED — fails fast with AntigravityRelayUnavailableError when the
 * relay is not configured/startable. Never egresses on the native stack.
 */
export async function antigravityRelayFetch(
  url: string,
  init: RequestInit,
  credentials?: ProviderCredentials | null
): Promise<Response> {
  const relay = await antigravityRelayUpstream(credentials)
  if (!relay) throw new AntigravityRelayUnavailableError()
  const headers = new Headers(init.headers)
  headers.set('X-Target-Url', url)
  for (const [key, value] of Object.entries(relay.headers)) {
    headers.set(key, value)
  }
  return fetch(relay.base, { ...init, headers })
}
