# Client fingerprint notes (Google / Anthropic / OpenAI)

Working notes for the three labs' client fingerprints we emulate or supply,
what our code pins, and how to re-derive each value when the official client
changes. Fingerprint facts that affect code live here, not in AGENTS.md.

## Google Antigravity (Gemini Code Assist / cloudcode-pa)

- **User-Agent** (HTTP header AND `userAgent` envelope field context):
  `antigravity/hub/<version> (aidev_client; os_type=<GOOS>; arch=<GOARCH>; cl=<CL>)`
  - `os_type`/`arch` are Go's `runtime.GOOS`/`GOARCH` values — `darwin` on
    macOS (NOT "macos"), `amd64` not Node's `x64`, `windows` not `win32`.
  - **version ↔ CL is a strict pair**: every official release maps to exactly
    one Piper changelist; ALL genuine clients report the same pair. Never
    change one without the other.
  - Pinned in `src/constants/antigravity-oauth.ts` (keep in sync with
    llm-proxy `app/src/shared/antigravity/constants.ts`).
- **TLS class**: the official client is the Go `language_server` binary /
  agy CLI — Go `crypto/tls` + HTTP/2 via ALPN. Direct-mode requests MUST
  go through our ag-tls relay (same Go TLS class); there is deliberately no
  fallback (free-code: `src/services/api/adapters/antigravityTlsShim.ts`;
  llm-proxy: `app/src/shared/antigravity/tls-sidecar.ts` — REQUIRED for all
  antigravity traffic, auto-provisioned from `app/agtls-src` when no
  binary/relay is supplied; unavailability fails fast with 503). Google's
  generic OAuth endpoints (token exchange, userinfo) stay native.
- **v1internal envelope**: requestId `agent/{conversationId}/{unixMs}/{trajectoryId}/{step}`
  (conversation + trajectory stable per conversation); labels are the
  7-key official set; `enabledCreditTypes`/`x-goog-user-project` are
  enterprise-only (consumer accounts must NOT send them); the
  thought-signature sentinel goes on the wire Base64-encoded
  (`c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=`, decoded
  `skip_thought_signature_validator`).
- **systemInstruction identity prefix**: the official client's SI always
  opens with the official identity core
  (`ANTIGRAVITY_OFFICIAL_IDENTITY` in `app/src/shared/antigravity/constants.ts`
  — three static sentences, byte-exact default rendering of the client's
  `identity.tmpl`; guard on sentence 1 via
  `ANTIGRAVITY_OFFICIAL_IDENTITY_SENTENCE` so official variants never get
  doubled). Binary evidence (Hub 2.38.0 + CLI 1.5.25, 2026-12): the SI is
  assembled from ~13 Go `embed.FS` `.tmpl` templates and `identity.tmpl`
  carries `LINT.IfChange(antigravity_identity)` +
  `LINT.ThenChange(//depot/google3/.../prediction_service/config/abuse.pi:antigravity_identity)`
  — the server-side abuse config lockstep-tracks the identity text. The
  core is byte-identical across every dumped version (IDE leaks Nov 2025
  → Mar 2026; CLI v1.0.4 → v1.1.5 traeai snapshots; current binaries);
  NOT pinned: the `IsAutonomous` branch and the server-flagged
  `generic-system-prompt` experiment (else-branch = pinned text is the
  default). The 2025-era `<identity>` XML section tags are gone from
  current clients; capital-M "DeepMind" sightings are transcription errors
  (binary: "Deepmind"); Gemini CLI shares nothing with this identity.
  Reserved for the inbound/upstream adapters (#10/#11) and the strict
  body-marker gate; the dumb passthrough never touches bodies. Evidence
  basis (Antigravity-Manager issue #3990 + cross-checks, 2026-12): proven
  batch bans were UA/CL miscalibration + flat envelope bodies (Manager PR
  #3959) — the proxy already pins the UA pair and never produces flat
  bodies; SI-content inspection is a plausible soft signal only (Manager
  sideloads to the bare identity; CLIProxyAPI does neither; official SI
  is long, so length is not a signal).
- **Ban states**: 403 `details[].reason: TOS_VIOLATION` is the account ban
  (with `metadata.appeal_url`); `VALIDATION_REQUIRED` is a distinct
  re-verification state, not a ban. Control-plane endpoints return 200
  while banned — only generateContent 403s.
- **Enterprise branch**: non-@gmail accounts use the `jetski`/`JETSKI`
  identity instead of `antigravity`/`ANTIGRAVITY`.

### How to analyze a future Google change

1. Latest version: `https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-{platform}.yml`
   (platforms: `mac`, `arm64-mac`, `win`→`latest.yml`, `linux`, `x64-linux`).
2. Download the zip from the manifest's `files[0].url`, unpack
   `Antigravity.app/Contents/Resources/bin/language_server`.
3. Run `language_server --stamp` → use the **`Built at CL:`** value (NOT the
   depot baseline also shown). That pairs with the manifest version.
4. `strings -a language_server | grep -i <marker>` to confirm/refresh wire
   constants (sentinel, label keys, ideType values, new headers).
   For the prompt/identity specifically, the CLI is easier and official:
   `gh release download --repo google-antigravity/antigravity-cli`
   (public; e.g. `agy_cli_mac_arm64.tar.gz`) → `strings -a` the binary and
   read `identity.tmpl` and the other `.tmpl` templates directly — Hub and
   CLI ship the SAME identity template (verified 2.38.0 vs 1.5.25).
5. Behavioral deltas: cross-check Antigravity-Manager
   (`github.com/lbjlaq/Antigravity-Manager`, `official_alignment_tests.rs`)
   and CLIProxyAPI's `internal/misc/antigravity_version.go` changelist map —
   both track official captures.

## Anthropic (Claude / api.anthropic.com)

- Claude Code ≥2.x ships as **native per-platform binaries**
  (`@anthropic-ai/claude-code-<platform>` npm packages; the base package is
  just a spawner).
- Stable fingerprint core (verified against 2.1.337): betas
  `claude-code-20250219` + `oauth-2025-04-20`; billing salt `59cf53e54c78`
  (cch seed `0x4d659218e32a3268`); identity
  `You are Claude Code, Anthropic's official CLI for Claude.`; UA
  `claude-cli/<version> (external, <entrypoint>)` (suffix assembled at
  runtime; `cli` for terminal runs); `x-app: cli`; `anthropic-version: 2023-06-01`.
- Per-release movers: the CLI **version** and the bundled SDK's
  `x-stainless-package-version`. Pinned in llm-proxy's
  `app/src/shared/claude-attribution.ts` (free-code speaks Anthropic
  natively and doesn't emulate Claude Code).

### How to analyze a future Anthropic change

1. `npm view @anthropic-ai/claude-code version`, then download its
   `<platform>` package tarball (`npm view @anthropic-ai/claude-code-darwin-arm64 dist.tarball`).
2. `strings -a package/claude | grep <marker>` — grep for the salt, the beta
   strings, `(external`, `x-stainless-package-version` value,
   `"x-app"`, and the identity sentence. Minified code splits template
   literals, so grep fragments (`claude-cli/`, `} (external`) rather than
   whole strings.
3. Diff against the pinned constants; bump the movers. The salt/betas/seed
   changing would be a protocol change — re-derive from the strings context.

## OpenAI

- No client emulation needed: OpenAI officially supports third-party
  harnesses (Pi et al.), so plain API-key auth with the caller's own
  headers is correct. Supply-nothing behavior is the fingerprint policy.

## Shared rules

- "Supply when missing, never overwrite a working fingerprint" — a
  fully-official client-supplied fingerprint is preserved; a malformed
  near-miss is REPLACED (forwarding it is the ban risk, not the fix).
- Keep paired constants (version/CL, UA/package-version) together in one
  committed change.
- When Google ships a breaking client, expect the community trackers
  (Antigravity-Manager, CLIProxyAPI, linux.do) to have captures within days
  — verify against them before shipping our own guess.
