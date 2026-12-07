/**
 * Antigravity (Gemini Code Assist) channel constants.
 *
 * The Antigravity channel reaches Google's Code Assist backend with a personal
 * Google account's Gemini subscription quota — no API billing, no GCP project.
 */

export const API_ENDPOINT = 'https://cloudcode-pa.googleapis.com'
export const DAILY_API_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com'
export const AICODE_API_ENDPOINT = 'https://aicode.googleapis.com'
export const BUSINESS_AICODE_API_ENDPOINT = 'https://businessaicode.googleapis.com'
export const API_VERSION = 'v1internal'

export const AICODE_SCOPE = 'https://www.googleapis.com/auth/aicode'

/**
 * User-Agent matching the Antigravity Hub client. cloudcode-pa gates on the
 * client version (rejects newer models for clients below 2.23.0), and the
 * changelist segment must stay paired with the version. The version/CL pair
 * is a Google Piper release constant — change both together or neither.
 * To discover the pair for a new version: read the version from the updater
 * manifest (https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-{platform}.yml),
 * then run the official bundle's `language_server --stamp` and use the
 * `Built at CL:` value (NOT the depot baseline also shown there).
 * os_type/arch are Go's GOOS/GOARCH values (win32→windows, x64→amd64).
 * Keep in sync with free-code's src/constants/antigravity-oauth.ts.
 */
export const ANTIGRAVITY_HUB_VERSION = '2.38.0'
export const ANTIGRAVITY_HUB_CL = '1035709027'

function hubOsType(): string {
  // Official os_type is Go's GOOS: windows | linux | darwin
  return process.platform === 'win32' ? 'windows' : process.platform
}

function hubArch(): string {
  // Official arch is Go's GOARCH (amd64), not Node's (x64)
  return process.arch === 'x64' ? 'amd64' : process.arch
}

export function antigravityUserAgent(): string {
  return `antigravity/hub/${ANTIGRAVITY_HUB_VERSION} (aidev_client; os_type=${hubOsType()}; arch=${hubArch()}; cl=${ANTIGRAVITY_HUB_CL})`
}

/**
 * Sentence 1 of the official identity (byte-exact) — the guard key for the
 * supply-when-missing prefix: a system prompt already opening with it is
 * left untouched whether it carries the full core below, the 2025
 * single-sentence form, or an official variant we don't reproduce.
 */
export const ANTIGRAVITY_OFFICIAL_IDENTITY_SENTENCE =
  'You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.'

/**
 * The static identity core of the official Antigravity system prompt — the
 * three sentences every official surface renders (Hub 2.38.0 and CLI 1.5.25,
 * Dec 2026, ship them byte-identical in identity.tmpl's default branch).
 * Verified stable from launch (Nov 2025 IDE dumps) through today across
 * every dumped version (CLI v1.0.4 → v1.5.25; IDE gists Nov 2025 → Mar
 * 2026). Fully static — no user-controlled content anywhere in the block.
 * Binary evidence: identity.tmpl carries
 * `LINT.IfChange(antigravity_identity)` +
 * `LINT.ThenChange(//depot/google3/.../prediction_service/config/abuse.pi:antigravity_identity)`
 * — the server-side abuse config tracks this exact text. Two official
 * variants exist and are deliberately NOT pinned: the IsAutonomous branch
 * ("working for a USER...") and the server-flagged generic-system-prompt
 * experiment ("...AI assistant designed by the Google Deepmind team."),
 * whose else-branch (this text) is still the default rendering. The
 * 2025-era `<identity>` XML section tags are gone from current clients.
 * Reserved for the inbound/upstream adapters and the strict body-marker
 * gate — the dumb passthrough does not touch bodies.
 * Keep in sync with free-code's src/constants/antigravity-oauth.ts.
 */
export const ANTIGRAVITY_OFFICIAL_IDENTITY = [
  ANTIGRAVITY_OFFICIAL_IDENTITY_SENTENCE,
  'You are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.',
  'The USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.'
].join('\n')

const ANTIGRAVITY_UA_RE =
  /^antigravity\/hub\/\d+\.\d+\.\d+ \(aidev_client; os_type=(?:windows|linux|darwin); arch=(?:amd64|arm64); cl=\d+\)$/

/**
 * A client user-agent counts as a working Antigravity fingerprint only when
 * it fully matches the official form. A partial/malformed antigravity UA
 * (e.g. bare "antigravity" or a broken version segment) is a misconfigured
 * fingerprint — forwarding it risks the account, so the proxy replaces it
 * with its own official UA instead of preserving it.
 */
export function isValidAntigravityUserAgent(userAgent: string): boolean {
  return ANTIGRAVITY_UA_RE.test(userAgent)
}
