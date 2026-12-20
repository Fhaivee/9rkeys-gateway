# MAG (My AI Guah) / 9rkeys-gateway

An OpenAI-compatible multi-tenant **API gateway in front of 9router**. It issues its own `sk-gw-...` keys, enforces shared per-cycle token quotas, model whitelists, custom model aliases, and RPM/TPS rate limits, and ships a dark Obsidian & Prism web UI (Customer Portal + Admin Console) in casual Indonesian.

```
client ──sk-gw-...──▶ Caddy ──▶ gateway ──master key──▶ 9router :20128 ──▶ providers
                                  │
                        SQLite (users, plans, cycles,
                         plan_history, aliases, keys, logs)
```

## What is built today

- **Zero runtime npm dependencies:** the server runs on Node 22 built-ins (`node:sqlite`, `node:crypto`, native `fetch` SSE streaming). Tailwind CSS v4 is used only as a dev dependency (`npm run build:css`) to compile `src/app.css` into `public/app.css`.
- **Two-way authentication & account sync:**
  - Sign in or register via **Google OIDC + PKCE** (`/auth/google/start`, `/auth/google/callback`) or **local username & password** (`/auth/register`, `/auth/login`, async `scrypt` hashing).
  - Sync both methods onto the same account from `/portal`: Google users can add/update local credentials (`POST /api/account/credentials`), and local users can link a Google account (`POST /api/account/link-google`) while keeping their plan, cycle usage, API keys, history, and admin role intact.
  - Seamless back-and-forth between `/portal` and `/admin` using separate `gw_admin` / `gw_admin_user` and `gw_user` cookies so admins do not get re-prompted when switching views.
- **Multi-tenant plans, cycles & history:**
  - New accounts start as `pending` until approved by an admin.
  - Shared monthly anniversary quota (`Asia/Jakarta` default, drift-free 31st-of-month clamping) across all keys under an account.
  - Immutable `plan_versions`, auditable `plan_history`, scheduled next-cycle changes, and **immediate mid-cycle plan switching** (with optional usage reset).
- **Model access control & custom aliases:**
  - Two-layer ceiling: `MASTER_ALLOWED_MODELS` env ceiling plus per-plan / per-key `allowed_models` checkboxes populated live from 9router (removed upstream models drop automatically when 9router is online).
  - Custom client-facing model aliases (`model_aliases`) that rewrite client model names to allowed 9router upstream IDs before forwarding and **echo the requested alias back in `response.model`** (both non-streaming JSON and SSE chunks).
- **Portal analytics, key controls & alerts:**
  - 7-day daily usage bar chart, per-key token/request breakdown, **model usage breakdown** and **CSV log export** in `Riwayat`.
  - Optional per-key token cap (million-token decimals, e.g. `1,1` = `1.1M`), duration-based expiry (`expires_in_days`), and **1-click API key rotation** (`POST /api/keys/:id/rotate`).
  - Admin **token top-up** (`POST /admin/api/users/:id/topup`) to add bonus tokens to a user's active cycle without changing plans or resetting usage.
  - Optional fire-and-forget **Webhook / Telegram alerts** (`src/alerts.mjs`) for 80%/95% quota thresholds and upstream `429`/`5xx` error bursts.
- **Public status page & onboarding:**
  - Lightweight public status page (`/status`, `GET /api/status`) showing gateway/upstream health, check latency, and 24h request/error summary without exposing private data.
  - Homepage `#sec-connect` section (supported tools, 3-step setup guide, `/v1/*` endpoint list) plus inline SVG tool icons and setup hints in `Konek cepat` (`cURL`, `Python`, `Node`, `Cursor`, `Roo / Cline`, `OpenCode`, `9Router`, `Env`).
- **Obsidian & Prism UI (`MAG · My AI Guah`):**
  - Interactive cursor-tracking 3D triangular prism centerpiece (`public/prism.js`) with scroll morphing, animated dashboards, live quota/risk cards, inline quickstart snippets (`cURL`, `Python`, `Node`), and gradient prism browser favicon (`public/favicon.svg`).

## Layout

```text
src/db.mjs           SQLite schema, queries, transactional migrations (node:sqlite)
src/cycle.mjs        pure Asia/Jakarta / UTC anniversary cycle arithmetic
src/auth.mjs         admin sessions, Google OIDC/PKCE, scrypt password hashing, cookies/CSRF
src/ratelimit.mjs    token bucket (TPS) + fixed window (RPM)
src/estimate.mjs     request input/output token bounding and usage-less 2xx estimation
src/net.mjs          trusted proxy CIDR matching and client IP extraction
src/proxy.mjs        SSE-safe upstream proxy, alias response echo, usage capture, atomic settlement
src/alerts.mjs       optional fire-and-forget webhook / Telegram notifications with cooldowns
src/server.mjs       HTTP routing, gates, auth, admin & customer APIs, static ETag serving
src/app.css          Tailwind v4 source stylesheet
public/portal.html   MAG customer portal & homepage
public/index.html    MAG Admin Console
public/status.html   public gateway & upstream status page
public/app.css       minified compiled stylesheet
public/prism.js      interactive 3D prism & ambient canvas renderer
public/favicon.svg   gradient prism browser tab icon
schema.sql           SQLite tables and indexes
Caddyfile            SSE-safe reverse proxy (split /v1/* uncompressed vs compressible UI)
docker-compose.yml   gateway + caddy stack
tests/*.test.mjs     deterministic automated test suite (73 tests)
```

## Endpoints

| Route | Who | Purpose |
|---|---|---|
| `POST /v1/chat/completions` (and `/v1/*`) | API key holder | Proxied to 9router with quota, alias & whitelist enforcement |
| `GET /health`, `GET /status`, `GET /api/status` | Anyone | Liveness check, public status page, and sanitized 24h health/latency summary |
| `GET /`, `GET /portal` | Browser | MAG homepage, sign-in/register, plan, sync, keys & logs |
| `GET /auth/google/start`, `/auth/google/callback` | Browser | Google OIDC + PKCE sign-in and account linking |
| `POST /auth/register`, `POST /auth/login` | Browser | Local username + password registration (`pending`) & login |
| `GET /api/me`, `GET /api/usage` | Customer session | Account state, `has_admin_session`, cycle usage, 7-day `daily`, `models` breakdown, plan history, keys & logs |
| `POST /api/keys`, `POST /api/keys/:id/rotate`, `DELETE /api/keys/:id` | Customer session | Mint (optional `quota_tokens`, `expires_in_days` / `expires_at`), 1-click rotate, or revoke own API key |
| `POST /api/account/credentials` | Customer session | Add or update local username + password on current account |
| `POST /api/account/link-google` | Customer session | Start server-bound OAuth flow to link Google to current account |
| `POST /api/logout` | Customer session | Revoke portal `gw_user` session |
| `GET /admin` | Browser | Admin Console (legacy password, synced admin password, or Google admin) |
| `POST /admin/login`, `GET/POST /admin/logout` | Admin | Admin sign-in and full admin + portal sign-out |
| `GET/POST /admin/api/keys`, `PATCH/DELETE /admin/api/keys/:id` | Admin session | Legacy key CRUD |
| `GET /admin/api/meta` | Admin session | `master_allowed`, live 9router `upstream_models` (`?refresh=1`), `selectable_models`, `aliases`, `default_rpm` |
| `GET/POST /admin/api/aliases`, `PATCH/DELETE /admin/api/aliases/:alias` | Admin session | Custom client model alias mapping to allowed upstream targets |
| `GET/POST /admin/api/plans`, `PATCH/DELETE /admin/api/plans/:id` | Admin session | Plan CRUD; edits create a new immutable version |
| `GET /admin/api/users`, `GET /admin/api/users/:id` | Admin session | Accounts, cycle usage, plan history, keys |
| `POST /admin/api/users/:id/{approve,reject,suspend,unsuspend,expire,plan,topup,logout}` | Admin session | Approval, lifecycle status, scheduled/immediate plan changes, bonus token top-up, and force logout |

### Admin authority & sessions

Admin access is granted by either:
1. The legacy `.env` admin credentials (`ADMIN_USER` / `ADMIN_PASS` -> `gw_admin` cookie), or
2. A database user whose pinned `users.is_admin = 1` flag is set (via Google OAuth or synced local username + password -> `gw_admin_user` / `gw_user`).

The role and status are re-read from SQLite on every request: removing `is_admin` or suspending/rejecting/expiring the account revokes admin access on the very next request. No HTTP API can self-assign `is_admin`.

Google/DB admin authority expires 12 hours after session creation (`ADMIN_GOOGLE_TTL_MS`), while standard customer portal sessions last 7 days.

Gateway keys look like `sk-gw-...`. Only the **SHA-256 hash** is stored; plaintext appears once at creation. Pass keys via `Authorization: Bearer sk-gw-...`.

## Enforcement & accounting

- **Hard quota:** `quota_tokens` + `quota_period` (`lifetime` / `daily` / `monthly`) for legacy keys, or shared monthly `usage_cycles` for customer accounts. Over-cap returns HTTP `429` in OpenAI error format with `x-quota-limit` / `x-quota-used`.
- **RPM & TPS:** fixed one-minute window (`Retry-After`) and continuous token bucket (for legacy keys).
- **Streaming metering:** injects `stream_options: { include_usage: true }` upstream so 9router emits final usage even when the client omits it. Usage-less 2xx responses are estimated from the admitted prompt bound and response content (`estimated = 1`).
- **Atomic settlement:** cycle counters, per-key counters, and `request_log` commit in a single SQLite transaction; reservations are always released in `finally`.

## Model access control (`MASTER_ALLOWED_MODELS` & `allowed_models`)

1. **`MASTER_ALLOWED_MODELS` (env ceiling):** comma-separated list of exact upstream 9router model IDs exposed by the gateway:
   ```dotenv
   MASTER_ALLOWED_MODELS=deepseek/deepseek-chat,deepseek/deepseek-reasoner,glm/glm-4.5
   ```
   When set, `GET /v1/models` filters upstream models down to this set, and plans/aliases outside it are rejected with HTTP `400`.
2. **`allowed_models` (per-plan & per-legacy-key whitelist):**
   - Customer accounts inherit `allowed_models` from their active cycle's plan snapshot (`plan ∩ MASTER_ALLOWED_MODELS`).
   - Legacy keys can configure their own `allowed_models` (`key ∩ MASTER_ALLOWED_MODELS`).
   - Empty/`null` means unrestricted up to `MASTER_ALLOWED_MODELS`.

Disallowed models on `/v1/{chat/completions,completions,responses,embeddings}` are rejected with HTTP `403` (`permission_error`) before calling 9router.

## Tests

```bash
npm test                               # 73 deterministic tests (isolated SQLite + mock upstream + mock OIDC)
node tests/compose-config-check.mjs    # validates docker-compose IPs/subnets
./tests/compose-smoke.sh               # isolated compose cold-start smoke test
bash -n tests/uat.sh
```

The test suite never contacts Google or 9router. It covers cycle boundaries and leap years, legacy & v2 SQLite migrations, OIDC/PKCE/JWKS verification, username/password registration & login, two-way Google/local account linking & conflict protection, dual-session `/portal` <-> `/admin` switching, model aliases, plan history & immediate mid-cycle plan changes, parallel quota races, 499 mid-stream aborts, and proxy CIDR header spoofing.

## Deploy

### 1. Configure

```bash
cp .env.example .env
chmod 600 .env
```

Key environment variables:

| Variable | Meaning |
|---|---|
| `NINE_ROUTER_KEY` | Working 9router API key (gateway master key) |
| `ADMIN_USER`, `ADMIN_PASS` | Legacy admin credentials (`ADMIN_PASS` required for `.env` login) |
| `SESSION_SECRET` | HMAC cookie signing secret (set a persistent random string so sessions survive restarts) |
| `UPSTREAM_URL` | 9router address (`http://host.docker.internal:20128` in Docker, `http://127.0.0.1:20128` bare-metal) |
| `COOKIE_SECURE` | `1` behind HTTPS |
| `PUBLIC_BASE_URL` | Public HTTPS origin (Google callback is `${PUBLIC_BASE_URL}/auth/google/callback`) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth web client (optional if using local username/password only) |
| `MASTER_ALLOWED_MODELS` | Comma-separated upstream model IDs allowed through the gateway |
| `DEFAULT_RPM` | Default RPM when omitted on plans/keys (default `60`) |
| `ADMIN_LOGIN_RPM` | Per-IP login/register throttle per minute (default `10`) |
| `ADMIN_GOOGLE_TTL_MS` | Admin session lifetime for Google/DB admin logins (default `43200000` / 12h) |
| `CYCLE_TIMEZONE` | `Asia/Jakarta` (default) or `UTC` |
| `LOG_RETENTION_DAYS` | Days to retain `request_log` before daily pruning (default `90`) |
| `ALERT_WEBHOOK_URL` | Optional Discord/Slack/JSON webhook URL for quota (80%/95%) and upstream `429`/`5xx` burst alerts |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Optional Telegram Bot API credentials for the same alerts |
| `TRUST_PROXY_CIDRS` | Trusted proxy peer CIDRs allowed to set `X-9Rkeys-Client-IP` |
| `CADDY_TAILSCALE_BIND`, `CADDY_TAILSCALE_PORT`, `CADDY_TAILSCALE_SITE`, `CADDY_PUBLIC_SITE` | Optional Caddy TLS / Tailscale / public site overrides |
| `NINEKEYS_SUBNET`, `NINEKEYS_CADDY_IP`, `NINEKEYS_GATEWAY_IP` | Pinned Compose network addresses |

### 2. Build & run

```bash
docker compose -p 9rkeys-gateway up -d --build --wait --wait-timeout 90
docker compose -p 9rkeys-gateway ps
curl -s localhost:9100/health
```

### 3. Point OpenAI clients at it

```bash
curl https://router.fhaive.online/v1/chat/completions \
  -H "Authorization: Bearer sk-gw-..." \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek/deepseek-chat","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

Set `base_url` to `https://<your-domain>/v1` in any OpenAI-compatible SDK or IDE.

> **SSE note:** never enable `encode` on `/v1/*` in Caddy. Compression buffers the stream instead of flushing chunks live; `Caddyfile` splits `/v1/*` (uncompressed, `flush_interval -1`) from the dashboard routes (`encode zstd gzip`).

## Deliberate limits

- **Single replica:** rate-limit state is in-memory (`Map`). Use a shared store like Redis before running multiple replicas.
- **Overshoot handling:** an in-flight response can finish slightly above remaining quota (`actual > estimate`); actual usage is recorded truthfully, displayed remaining clamps to `0`, no negative debt carries into the next cycle, and subsequent requests return `429`.
- **SQLite sessions:** only SHA-256 session token hashes are stored; sign-out revokes the row immediately.
