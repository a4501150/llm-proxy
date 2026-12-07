# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

A multi-provider AI proxy providing endpoint-based reverse-proxy mounts to Anthropic/OpenAI/Google/Vertex AI/Antigravity APIs with multi-provider OAuth authentication. Dumb passthrough by design: the client builds the upstream request; the proxy supplies auth and a reasonable client fingerprint (never overwriting a client's own). Built with FeathersJS and Express.

## Development Commands

All commands run from the `app/` directory:

```bash
cd app
npm install          # Install dependencies
npm run dev          # Development server with hot reload (nodemon + ts-node)
npm run compile      # Compile TypeScript to lib/
npm start            # Production server (runs compiled JS from lib/)
npm test             # Run tests with Mocha
npm run prettier     # Format TypeScript files
```

## Architecture

```
app/
├── src/
│   ├── index.ts                    # Entry point - creates app, startup banner
│   ├── app.ts                      # FeathersJS/Express app configuration
│   ├── declarations.ts             # TypeScript type declarations
│   ├── logger.ts                   # Winston logger with timestamps
│   ├── hooks/
│   │   └── log-error.ts            # Error logging hook
│   ├── shared/
│   │   ├── auth.ts                 # Bearer token authentication (proxy users)
│   │   ├── reverse-proxy.ts        # Generic reverse proxy factory (used by claude/openai/google proxies)
│   │   ├── errors.ts               # Typed error handling utilities
│   │   ├── sse-utils.ts            # SSE header setup utility
│   │   ├── claude-attribution.ts   # Claude Code subscription fingerprint (headers, betas, user_id, billing block, xxHash64)
│   │   ├── client-cache.ts         # Generic client cache factory
│   │   ├── connection-pool.ts      # HTTP connection pooling
│   │   ├── constants.ts            # Shared constants (max tokens)
│   │   ├── antigravity/            # Antigravity (Gemini Code Assist) channel support
│   │   │   ├── constants.ts        # Endpoints, Antigravity Hub user-agent
│   │   │   ├── discovery.ts        # loadCodeAssist / fetchAvailableModels helpers
│   │   │   └── aicode-token.ts     # Downscoped auth/aicode token minting + cooldown
│   │   └── oauth/                  # Multi-provider OAuth system
│   │       ├── types.ts            # OAuthProviderConfig, ProviderCredentials, LLMProvider
│   │       ├── token-manager.ts    # TokenManager - token resolution, refresh, flow state
│   │       ├── credential-store.ts # Persisted credential storage
│   │       ├── pkce.ts             # PKCE code verifier/challenge generation
│   │       └── providers/
│   │           ├── anthropic.ts    # Anthropic OAuth provider config
│   │           ├── openai.ts       # OpenAI OAuth provider config
│   │           ├── google.ts       # Google OAuth provider config (AI Studio, Gemini CLI client)
│   │           └── antigravity.ts  # Antigravity OAuth provider config (Gemini Code Assist client)
│   ├── claude-proxy/               # Reverse proxy to api.anthropic.com
│   │   ├── index.ts                # Registers /claude/* route
│   │   ├── proxy.ts                # Claude-specific proxy handler
│   │   └── messages.ts             # Message handling utilities
│   ├── openai-proxy/               # Reverse proxy to api.openai.com
│   │   └── index.ts                # Registers /openai/* route
│   ├── google-proxy/               # Reverse proxy to generativelanguage.googleapis.com
│   │   └── index.ts                # Registers /google/* route
│   ├── antigravity-proxy/          # Passthrough proxies to cloudcode-pa.googleapis.com family
│   │   └── index.ts                # Registers /antigravity/* routes + GET /antigravity/models
│   ├── vertexai-proxy/             # Reverse proxy to {location}-aiplatform.googleapis.com
│   │   └── index.ts                # Registers /vertex-ai/* route (service account auth)
│   ├── chatgpt-proxy/              # Reverse proxy to chatgpt.com/backend-api
│   │   └── index.ts                # Registers /chatgpt/* route (OpenAI OAuth, adds chatgpt-account-id)
│   └── oauth/                      # OAuth UI and callback routes
│       ├── index.ts                # Registers /oauth/* routes
│       ├── callback.ts             # OAuth callback handler (all providers)
│       └── dashboard.ts            # OAuth status dashboard
├── test/
│   ├── setup.ts                    # Test configuration
│   ├── fixtures/mock-data.ts       # Test fixtures
│   ├── unit/                       # Unit tests
│   └── integration/                # Integration tests
├── config/
│   ├── default.json.example        # Sanitized app-config template (default.json itself is untracked)
│   └── vertex-ai.json.example      # Google service account credentials template (real file not in repo)
└── lib/                            # Compiled JavaScript output
```

## Key Implementation Details

### API Endpoints

#### Format-conversion routes (transform layer)

1. **`POST /v1/messages` (Anthropic Messages) and `POST /v1/chat/completions` (OpenAI chat completions)**: normalize the inbound body to the IR (`app/src/shared/ir/types.ts`, a port of free-code's domain-transport types), dispatch to the upstream named in `X-LLM-Provider` (`claude`, `openai`, `google`, `vertex-ai`, `antigravity`, `taskforce`), and re-emit in the inbound dialect — streamed or aggregated (`app/src/transform/`).
   - Upstreams implement one streaming entry point; non-streaming requests aggregate the IR stream (`emit-anthropic.ts` / `emit-openai.ts`). Antigravity is a full port of free-code's aligned adapter (envelope, labels, requestId/sessionId, identity prefix, sentinel, continuation legs, mandatory TLS relay, jetski branch — `transform/upstreams/antigravity.ts`); google/vertex-ai share the Gemini wire conversion (`transform/gemini-payload.ts`); openai targets the Codex backend Responses API (`chatgpt.com/backend-api/codex/responses`); taskforce is near-identity Anthropic. All antigravity traffic (mounts, handlers, transform upstream) goes through the MANDATORY ag-tls relay — no native-TLS fallback, unavailability fails fast (see `shared/antigravity/tls-sidecar.ts`).
   - The antigravity upstream is guarded by a **strict marker gate** (`transform/provider-gate.ts`): requests whose prompt bodies carry third-party harness markers (Claude Code identity sentences, `x-anthropic-billing-header`/`cc_version`/`cc_entrypoint`/`cch` pseudo-headers) are FAILED with 400 — forwarding them is the documented cloudcode-pa WAF/ban vector. Fenced/inline code is exempt (anti-false-positive).
   - Claude upstream applies Claude Code subscription attribution (headers + billing system blocks + `metadata.user_id`) unless the inbound client is itself a confirmed Claude Code client.

#### Direct Proxies (passthrough, no format conversion)

3. **Claude Direct Proxy**: `/claude/*` -> `api.anthropic.com`
   - Reverse proxy using OAuth or `ANTHROPIC_API_KEY`
   - With OAuth credentials, applies Claude Code subscription attribution (see below); POST `/v1/messages` gets `?beta=true`
   - 429 responses carrying `anthropic-ratelimit-unified-*` rejected headers are decorated with `error.subscription_limits`

4. **OpenAI Direct Proxy**: `/openai/*` -> `api.openai.com`
   - Reverse proxy using OAuth or `OPENAI_API_KEY`

5. **Google Direct Proxy**: `/google/*` -> `generativelanguage.googleapis.com`
   - Reverse proxy using OAuth or `GOOGLE_API_KEY`

5b. **Antigravity Direct Proxies**: passthrough to the Gemini Code Assist backend (see "Google channels" below)
   - `/antigravity/*` -> `cloudcode-pa.googleapis.com` — `v1internal:generateContent` / `:streamGenerateContent` / `:countTokens` / `:fetchAvailableModels`. Injects the main antigravity OAuth token + Antigravity Hub user-agent
   - `/antigravity/daily/*` -> `daily-cloudcode-pa.googleapis.com` — `v1internal:loadCodeAssist` / `:onboardUser` (+ LRO poll via `GET /v1internal/<op>`)
   - `/antigravity/aicode/*` -> `aicode.googleapis.com` and `/antigravity/business-aicode/*` -> `businessaicode.googleapis.com` — v1alpha endpoints (`:claimBankedQuotaReset` etc.). These inject a **downscoped `auth/aicode` token** minted from the refresh-token grant (`shared/antigravity/aicode-token.ts`; cached 24h max, 1-hour cooldown after a rejection, 403 `AICodeNotEntitledError` while cooling down)
   - `GET /antigravity/models` — convenience model-catalog endpoint; fills in the discovered `cloudaicompanionProject` (running `loadCodeAssist` on demand and persisting it) plus the OAuth token. 500 with an onboard hint when the account has no project
   - **No format conversion**: the client builds the `v1internal` envelope (`{project, requestId, request, model, userAgent: "antigravity", requestType: "agent"}`) and owns all protocol behavior (continuation legs on `finishReason: "CONTINUATION"`, in-band errors at HTTP 200, thought-signature sentinel (Base64 `c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=`), quota/credits operations). The reference client is free-code's antigravity adapter (`/Users/jinyangl/src/free-code`)
   - OAuth login via the dashboard (`/oauth`), loopback callback port 51121 (compose-mapped), credentials persisted to `config/antigravity-oauth.json` with `extra.cloudaicompanionProject` / tier info

#### Google channels

Three distinct Google channels (separate endpoints, credentials, and quota pools — not interchangeable despite shared "Gemini" branding):

| | AI Studio | Gemini platform (Vertex AI) | Antigravity (Code Assist) |
|---|---|---|---|
| Endpoint | `generativelanguage.googleapis.com` | `{region}-aiplatform.googleapis.com` | `cloudcode-pa.googleapis.com` family |
| Credential | Google-account OAuth (Gemini CLI client) or `GOOGLE_API_KEY` | GCP service account (`GOOGLE_APPLICATION_CREDENTIALS`) | Google-account OAuth impersonating the Antigravity IDE client |
| Billing | Free tier; pay-as-you-go settles via the GCP project the API key belongs to | Enterprise GCP project billing | **Gemini subscription-tier quota** — no API billing, no GCP project |
| Proxy | `google` provider, `/google/*` | `vertex-ai` provider, `/vertex-ai/*` | `antigravity` provider, `/antigravity/*` mounts |

Paid Antigravity tiers also serve Claude models. AI Studio ≠ Vertex: separate endpoints, auth, and billing (Google's consumer vs enterprise products), even though both serve the same Gemini model family.

6. **Vertex AI Direct Proxy**: `/vertex-ai/*` -> `{location}-aiplatform.googleapis.com`
   - Reverse proxy using service account auth (`GOOGLE_APPLICATION_CREDENTIALS`)
   - Dynamically resolves hostname from the location in the URL path

7. **ChatGPT Direct Proxy**: `/chatgpt/*` -> `chatgpt.com/backend-api`
   - Reverse proxy using OpenAI OAuth (reuses `openai` provider credentials)
   - Automatically injects `chatgpt-account-id` header from the JWT-extracted account ID

8. **OAuth Dashboard & Routes**: `/oauth`
   - `GET /oauth` — Status dashboard showing all provider auth states
   - `GET /oauth/login/:provider` — Initiate OAuth flow for a provider
   - `GET /oauth/callback/:provider` — OAuth callback handler
   - `GET /oauth/token/:provider` — Retrieve current token (requires Bearer auth)
   - `POST /oauth/logout/:provider` — Delete provider credentials (requires Bearer auth)

### Authentication

Two layers of authentication:

1. **Client-to-Proxy**: Bearer token in `Authorization` header, validated against `users[].secret` in `config/default.json`. Required for all proxy endpoints.

2. **Proxy-to-Upstream**: Depends on the provider:
   - **Direct proxies (claude/openai/google/chatgpt/antigravity)**: OAuth system or environment variable (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`)
   - **Antigravity aicode mounts** (`/antigravity/aicode`, `/antigravity/business-aicode`): downscoped `auth/aicode` token minted by the proxy (the refresh token never leaves the proxy)
   - **Vertex AI proxy**: Service account via `GOOGLE_APPLICATION_CREDENTIALS`
   - **Transform layer**: Uses `tokenManager` to resolve tokens per provider (env var checked first, then OAuth)


### Other Details
- **Claude subscription attribution** (`shared/claude-attribution.ts`): with OAuth credentials, `/claude/*` requests from non-Claude-Code clients are given a Claude Code fingerprint — `claude-cli` UA + `X-Stainless-*` headers, `x-app: cli`, ordered `anthropic-beta`, `X-Claude-Code-Session-Id`, JSON `metadata.user_id` (`device_id` is a stable per-credential id persisted in `config/anthropic-oauth.json` `extra.deviceId`), and a billing-header + identity `system` block with an xxHash64 `cch` signature. Confirmed Claude Code clients (x-app + claude-cli UA + `claude-code-20250219` beta + valid user_id) pass through untouched. API-key mode sends no attribution. The transform layer only adds the static CLI headers (`TRANSFORM_LAYER_CLI_HEADERS`). Ported from CLIProxyAPI; the cch normalization (blank model, drop max_tokens/fallbacks/fallback_credit_token) is a best-effort match and unverified against upstream.
- **Logging**: Request/response logging with timestamps, request IDs, and duration
- **Error Handling**: Typed error utilities in `shared/errors.ts` for safe error extraction
- **Reverse Proxy**: Generic `createReverseProxy()` factory handles header stripping, auth injection, streaming, and auto-retry on 401/403 with token refresh; an optional `resolveToken` config overrides the default token resolution (used by the antigravity aicode mounts for downscoped tokens)

## Configuration

`config/default.json` (untracked — copy from `config/default.json.example`; contains secrets):
- `users`: Array of `{username, secret}` for authentication
- `vertex.project`: Google Cloud Project ID (used by vertex-ai provider in transform layer)
- `vertex.location`: Vertex AI region (e.g., `global`, `us-central1`)
- `claudeAttribution`: Subscription attribution for the Claude proxy — `enabled`, `userAgent`, `anthropicBetaStrip`/`anthropicBetaAppend` (applied to the final beta header), `injectSystemBlocks`, `signBillingCch`, `clientRequestId` (`on`/`off`)

## Environment Variables

- `NODE_ENV`: Set to `development` for detailed error messages in responses
- `LOG_LEVEL`: Logging level (`debug`, `info`, `warn`, `error`)
- `GOOGLE_APPLICATION_CREDENTIALS`: Path to service account JSON (for Vertex AI)
- `ANTHROPIC_API_KEY`: Anthropic API key (bypasses OAuth for Claude proxy and transform layer)
- `OPENAI_API_KEY`: OpenAI API key (bypasses OAuth for OpenAI proxy and transform layer)
- `GOOGLE_API_KEY`: Google API key (bypasses OAuth for Google proxy and transform layer)
- `ANTIGRAVITY_API_KEY`: if set, bypasses antigravity OAuth for all `/antigravity/*` mounts (normally unused — the antigravity channel is OAuth-only; setting it makes every mount send this raw token upstream)
- `ANTIGRAVITY_TLS_SIDECAR` (optional override): the ag-tls Go relay is **auto-provisioned** for all antigravity traffic — the binary is found in a sibling free-code checkout or `.agtls/bin/`, or built from the vendored `app/agtls-src` source (downloading the pinned Go 1.26.0 toolchain from go.dev when no system Go exists; docker images bake the binary at build time). The env var overrides: a running relay base URL (`http://127.0.0.1:PORT`), an ag-tls binary path, or `disabled` to skip auto-provisioning. When the relay cannot be produced, every antigravity mount, the quota/models handlers and the transform upstream fail fast with 503 — there is deliberately NO native-TLS fallback (a client-fingerprint mismatch risks the account). Google OAuth endpoints (token exchange, userinfo) stay on the native stack.
- `ANTIGRAVITY_EGRESS_PROXY` (optional): per-account egress proxy (also settable via `credentials.extra.egressProxyUrl`); the relay dials it via `X-Upstream-Proxy`

## Docker

```bash
# Using docker-compose (recommended)
docker-compose up -d

# View logs
docker-compose logs -f

# Rebuild after code changes
docker-compose up --build -d
```

## Development Guidelines

- **Type Safety**: Avoid `any` casts. Use `unknown` with type guards or `getErrorDetails()` for errors.
- **Error Handling**: Use utilities from `shared/errors.ts` (`getErrorDetails`, `isNotFoundError`)
- **Constants**: Use constants from `shared/constants.ts` instead of magic numbers
- **SSE Headers**: Use `setupSSEHeaders()` from `shared/sse-utils.ts` for streaming responses
- **Client Caching**: Use `createClientCache()` from `shared/client-cache.ts` for SDK clients
- **Reverse Proxies**: New direct proxies should use `createReverseProxy()` from `shared/reverse-proxy.ts`
- **OAuth Providers**: New providers implement `OAuthProviderConfig` in `shared/oauth/providers/` and register in `token-manager.ts`
- **Testing**: Run `npm test` before committing. Maintain test coverage.
