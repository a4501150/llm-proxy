import { logger } from '../../logger.js'
import { antigravityUserAgent, API_ENDPOINT, API_VERSION } from './constants.js'

export interface UserQuotaSummary {
  groups?: Array<Record<string, unknown>>
  [key: string]: unknown
}

/**
 * Subscription usage quota (5-hour / weekly windows) via
 * v1internal:retrieveUserQuotaSummary. Control-plane endpoint: still returns
 * 200 even for ToS-banned accounts (only the inference endpoints 403), so
 * quota alone is NOT a ban probe.
 */
export async function retrieveUserQuotaSummary(
  accessToken: string,
  projectId: string,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch
): Promise<UserQuotaSummary> {
  const response = await fetchImpl(`${API_ENDPOINT}/${API_VERSION}:retrieveUserQuotaSummary`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'User-Agent': antigravityUserAgent()
    },
    body: JSON.stringify({ project: projectId })
  })

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(
      `retrieveUserQuotaSummary returned status ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`
    )
  }

  const data = (await response.json()) as UserQuotaSummary
  logger.info('Antigravity quota summary fetched', {
    groups: data.groups?.length ?? 0
  })
  return data
}
