import { logger } from '../../logger.js'

/**
 * Codex (ChatGPT plan) usage windows via GET /api/codex/usage on the ChatGPT
 * backend — the same request the Codex CLI's app server makes for /usage.
 * Contract verified against openai/codex backend-client
 * (rate_limit_resets.rs, PathStyle::CodexApi):
 *   GET {codex backend base}/api/codex/usage with the ChatGPT OAuth token,
 *   User-Agent codex-cli, optional chatgpt-account-id for multi-workspace
 *   accounts. Windows are duration-described (window_minutes), not named —
 *   plan configuration decides which windows exist. API-key logins have no
 *   subscription windows.
 */
const CODEX_USAGE_URL = 'https://chatgpt.com/api/codex/usage'

export interface CodexRateLimitWindow {
  window_minutes?: number
  used_percent?: number
  resets_at?: string
  plan_type?: string
  [key: string]: unknown
}

export interface CodexUsageResponse {
  rate_limits?: {
    rate_limit?: Array<CodexRateLimitWindow | null> | null
    [key: string]: unknown
  }
  additional_rate_limits?: Array<{
    normal_model_slug?: string
    details?: CodexRateLimitWindow
    [key: string]: unknown
  }>
  rate_limit_reset_credits?: unknown
  account_id?: string
  user_id?: string
  [key: string]: unknown
}

export async function fetchCodexUsage(
  accessToken: string,
  chatgptAccountId?: string
): Promise<CodexUsageResponse> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': 'codex-cli'
  }
  if (chatgptAccountId) headers['chatgpt-account-id'] = chatgptAccountId

  const response = await fetch(CODEX_USAGE_URL, { headers })

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(
      `Codex usage returned status ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`
    )
  }

  const data = (await response.json()) as CodexUsageResponse
  logger.info('Codex usage fetched', {
    windows: data.rate_limits?.rate_limit?.length ?? 0
  })
  return data
}
