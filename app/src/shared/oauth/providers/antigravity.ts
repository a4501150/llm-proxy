import { logger } from '../../../logger.js'
import { loadCodeAssist } from '../../antigravity/discovery.js'
import { antigravityUserAgent } from '../../antigravity/constants.js'
import { antigravityEgressInit } from '../../antigravity/egress.js'
import { antigravityRelayFetch } from '../../antigravity/tls-sidecar.js'
import type { OAuthProviderConfig, ProviderCredentials } from '../types.js'

const USERINFO_ENDPOINT = 'https://www.googleapis.com/oauth2/v2/userinfo'

export const antigravityProvider: OAuthProviderConfig = {
  id: 'antigravity',
  name: 'Google Antigravity (Gemini Code Assist subscription)',
  envKeyName: 'ANTIGRAVITY_API_KEY',
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  // Antigravity IDE public client (from CLIProxyAPI's antigravity provider) —
  // public first-party client credentials shipped in every Antigravity IDE
  // install; approved in GitHub secret scanning. Keep in sync with free-code's
  // antigravity constants, which reuse the same pair.
  clientId: '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com',
  clientSecret: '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',
  scopes:
    'https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/aicode https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs',
  callbackPath: '/oauth-callback',
  fixedRedirectUri: 'http://localhost:51121/oauth-callback',

  extraAuthorizeParams: {
    access_type: 'offline',
    prompt: 'consent'
  },

  buildAuthHeaders(token: string): Record<string, string> {
    return {
      authorization: `Bearer ${token}`,
      'user-agent': antigravityUserAgent()
    }
  },

  buildEgressInit(credentials: ProviderCredentials): Record<string, unknown> {
    return antigravityEgressInit(credentials)
  },

  async onLoginComplete(credentials: ProviderCredentials): Promise<void> {
    try {
      const response = await fetch(USERINFO_ENDPOINT, {
        headers: { Authorization: `Bearer ${credentials.accessToken}` },
        ...antigravityEgressInit(credentials)
      })
      if (response.ok) {
        const data = (await response.json()) as { email?: string }
        if (data.email) {
          if (!credentials.extra) credentials.extra = {}
          credentials.extra.email = data.email
        }
      } else {
        logger.warn('Failed to fetch Google user info for antigravity', { status: response.status })
      }
    } catch (err) {
      logger.warn('Error fetching Google user info for antigravity', { error: (err as Error).message })
    }

    // Best-effort project/tier discovery — never fails the login; the client
    // can discover/onboard through the /antigravity/daily passthrough itself
    try {
      // cloudcode-pa traffic goes through the mandatory ag-tls relay
      const info = await loadCodeAssist(credentials.accessToken, (url, init) =>
        antigravityRelayFetch(url, init ?? {}, credentials)
      )
      if (!credentials.extra) credentials.extra = {}
      if (info.cloudaicompanionProject)
        credentials.extra.cloudaicompanionProject = info.cloudaicompanionProject
      if (info.currentTier) credentials.extra.currentTier = info.currentTier
      if (info.paidTier) credentials.extra.paidTier = info.paidTier
      if (info.region) credentials.extra.region = info.region
      logger.info('Antigravity user info fetched', {
        email: credentials.extra.email as string | undefined,
        tier: info.currentTier
      })
    } catch (err) {
      logger.warn(
        'Antigravity login-time project discovery failed (non-fatal; discovery retries on first use)',
        { error: (err as Error).message }
      )
    }
  },

  getDisplayInfo(credentials: ProviderCredentials): Record<string, string> {
    const extra = credentials.extra ?? {}
    const info: Record<string, string> = {}
    if (extra.email) info.email = String(extra.email)
    if (extra.currentTier) info.tier = String(extra.currentTier)
    if (extra.cloudaicompanionProject) info.project = String(extra.cloudaicompanionProject)
    return info
  }
}
