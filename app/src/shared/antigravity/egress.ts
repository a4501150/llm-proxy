import { ProxyAgent } from 'undici'
import type { ProviderCredentials } from '../oauth/types.js'

/**
 * Egress consistency for the Antigravity channel.
 *
 * A proxy deployment presents two source IPs to Google: the user's browser
 * IP at OAuth login, and the server's (usually datacenter) IP for token
 * refresh + inference. That same-session source mismatch is the primary
 * reverse-proxy ban signal for cloudcode-pa. Route ALL server-side
 * antigravity egress (code exchange, token refresh, discovery, aicode
 * minting, inference passthrough) through one sticky per-account proxy so
 * the account presents a single stable source.
 *
 * Configure per account via `credentials.extra.egressProxyUrl`, or globally
 * via the ANTIGRAVITY_EGRESS_PROXY environment variable (http/https/socks
 * URLs as supported by undici's ProxyAgent).
 */

const agentCache = new Map<string, ProxyAgent>()

export function resolveEgressProxyUrl(credentials?: ProviderCredentials | null): string | undefined {
  const fromCredentials = credentials?.extra?.egressProxyUrl
  if (typeof fromCredentials === 'string' && fromCredentials.trim() !== '') {
    return fromCredentials.trim()
  }
  const fromEnv = process.env.ANTIGRAVITY_EGRESS_PROXY
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return fromEnv.trim()
  }
  return undefined
}

function getProxyAgent(proxyUrl: string): ProxyAgent {
  let agent = agentCache.get(proxyUrl)
  if (!agent) {
    agent = new ProxyAgent(proxyUrl)
    agentCache.set(proxyUrl, agent)
  }
  return agent
}

/**
 * Fetch-init fragment routing a request through the antigravity egress
 * proxy when one is configured (undici's fetch honors `dispatcher`).
 * Spread into the fetch options: `await fetch(url, { ...init, ...antigravityEgressInit(credentials) })`.
 */
export function antigravityEgressInit(credentials?: ProviderCredentials | null): Record<string, unknown> {
  const proxyUrl = resolveEgressProxyUrl(credentials)
  if (!proxyUrl) return {}
  return { dispatcher: getProxyAgent(proxyUrl) }
}
