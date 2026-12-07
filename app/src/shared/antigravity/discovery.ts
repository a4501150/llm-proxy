import { logger } from '../../logger.js'
import { API_ENDPOINT, DAILY_API_ENDPOINT, API_VERSION, antigravityUserAgent } from './constants.js'

export interface LoginProjectInfo {
  cloudaicompanionProject?: string
  currentTier?: string
  paidTier?: string
  region?: string
}

/** Fetch implementation for upstream calls (relay-routed: antigravityRelayFetch). */
export type DiscoveryFetch = (url: string, init?: RequestInit) => Promise<Response>

interface LoadCodeAssistResponse {
  cloudaicompanionProject?: { id?: string } | string
  currentTier?: { id?: string }
  paidTier?: { id?: string }
  region?: string
}

function antigravityHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': antigravityUserAgent()
  }
}

/**
 * Project/tier discovery. `cloudaicompanionProject.id` is required by the
 * v1internal envelope's `project` field; tiers/region describe the account's
 * Gemini subscription standing.
 */
export async function loadCodeAssist(
  accessToken: string,
  fetchImpl: DiscoveryFetch = fetch
): Promise<LoginProjectInfo> {
  const response = await fetchImpl(`${DAILY_API_ENDPOINT}/${API_VERSION}:loadCodeAssist`, {
    method: 'POST',
    headers: antigravityHeaders(accessToken),
    body: JSON.stringify({
      metadata: { ideType: 'ANTIGRAVITY' },
      mode: 'FULL_ELIGIBILITY_CHECK'
    })
  })

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(
      `loadCodeAssist returned status ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`
    )
  }

  const data = (await response.json()) as LoadCodeAssistResponse
  const project =
    typeof data.cloudaicompanionProject === 'string'
      ? data.cloudaicompanionProject
      : data.cloudaicompanionProject?.id

  if (project) {
    logger.info('Antigravity project discovered', {
      project,
      currentTier: data.currentTier?.id,
      paidTier: data.paidTier?.id
    })
  } else {
    logger.warn('Antigravity loadCodeAssist returned no project (client will onboard via /antigravity/daily)')
  }

  return {
    cloudaicompanionProject: project,
    currentTier: data.currentTier?.id,
    paidTier: data.paidTier?.id,
    region: data.region
  }
}

/** Model catalog for a discovered project (per-account entitlements). */
export async function fetchAvailableModels(
  accessToken: string,
  projectId: string,
  fetchImpl: DiscoveryFetch = fetch
): Promise<unknown> {
  const response = await fetchImpl(`${API_ENDPOINT}/${API_VERSION}:fetchAvailableModels`, {
    method: 'POST',
    headers: antigravityHeaders(accessToken),
    body: JSON.stringify({ project: projectId })
  })

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(
      `fetchAvailableModels returned status ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`
    )
  }

  return response.json()
}
