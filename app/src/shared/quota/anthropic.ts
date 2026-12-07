import { logger } from '../../logger.js'

/**
 * Claude subscription usage windows via the OAuth /api/oauth/usage endpoint —
 * the same source Claude Code's /usage command reads. Contract verified
 * against the official client (2026-12): subscription (OAuth) logins only;
 * API-key/Bedrock/Vertex logins don't expose it.
 */
const ANTHROPIC_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'

export interface ClaudeUsageWindow {
  utilization?: number
  resets_at?: string
}

export interface ClaudeUsageResponse {
  five_hour?: ClaudeUsageWindow
  seven_day?: ClaudeUsageWindow
  seven_day_opus?: ClaudeUsageWindow
  seven_day_sonnet?: ClaudeUsageWindow
  limits?: Array<{
    kind?: string
    scope?: { model?: { display_name?: string } }
    percent?: number
    resets_at?: string
  }>
  spend?: {
    enabled?: boolean
    used?: { amount_minor?: number; exponent?: number; currency?: string }
    percent?: number
  }
  [key: string]: unknown
}

/**
 * GET /api/oauth/usage with the subscription OAuth token. The endpoint is
 * tied to the OAuth app auth scheme — anthropic-beta: oauth-2025-04-20 and
 * a Claude Code user-agent are required.
 */
export async function fetchClaudeUsage(accessToken: string, userAgent: string): Promise<ClaudeUsageResponse> {
  const response = await fetch(ANTHROPIC_USAGE_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'Content-Type': 'application/json',
      'User-Agent': userAgent
    }
  })

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(
      `Claude usage returned status ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`
    )
  }

  const data = (await response.json()) as ClaudeUsageResponse
  logger.info('Claude usage fetched', {
    fiveHour: data.five_hour?.utilization,
    sevenDay: data.seven_day?.utilization
  })
  return data
}
