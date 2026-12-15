# 9rkeys-gateway

An OpenAI-compatible **API gateway in front of 9router**: it issues its own keys,
enforces a hard token quota and token-per-second rate limit per key, and shows you
who is spending what. v2 adds Google customer sign-in, admin approval, monthly
anniversary plans and one shared allowance per account.

9router itself has no per-key quota, TPS or expiry — its `apiKeys` table is only
`id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow`.
This gateway is the layer that adds them.

```
client ──sk-gw-…──▶ Caddy ──▶ gateway ──master key──▶ 9router :20128 ──▶ providers
                                  │
                        SQLite (keys, usage, log)
```

## Why no dependencies

Node 22 ships `node:sqlite` and `node:crypto`, and native `fetch` streams SSE, so
the whole gateway is **zero npm packages**. No `node_modules`, no build step, no
lockfile to audit. The dashboard is one server-rendered HTML file.

Rate limiting is in-memory, which is correct for a single process and avoids a
network hop on the hot path. **It is single-replica only** — see Limits.

## Layout

```
src/db.mjs          schema + queries + transactional migration (node:sqlite)
src/cycle.mjs       pure Asia/Jakarta anniversary cycle arithmetic
src/auth.mjs        admin session, Google OIDC/PKCE, opaque customer sessions
src/ratelimit.mjs   token bucket (TPS) + fixed window (RPM)
src/proxy.mjs       the proxy: SSE tee, usage capture, one-transaction settlement
src/server.mjs      routing, gates, admin + customer APIs
public/index.html   admin dashboard
public/portal.html  customer portal
schema.sql          tables
Caddyfile           SSE-safe reverse proxy
docker-compose.yml  gateway + caddy
```

## Endpoints

| route | who | what |
|---|---|---|
| `POST /v1/chat/completions` (and any `/v1/*`) | key holder | proxied to 9router |
| `GET /health` | anyone | liveness only |
| `GET /portal` | browser | customer sign-in / plan / usage / keys |
| `GET /auth/google/start`, `GET /auth/google/callback` | — | Google OIDC authorization-code flow with PKCE |
| `GET /api/me`, `GET /api/usage` | customer session | account status, cycle usage, own keys/logs |
| `POST /api/keys`, `DELETE /api/keys/:id` | customer session | mint (show once) / revoke own key |
| `POST /api/logout` | customer session | revoke the opaque session |
| `GET /admin` | browser | admin dashboard (password or Google admin session) |
| `POST /admin/login` | — | admin HMAC cookie + CSRF token |
| `GET/POST /admin/api/keys`, `PATCH/DELETE /admin/api/keys/:id` | admin session | legacy key CRUD |
| `GET /admin/api/meta` | admin session | `master_allowed`, live 9router `upstream_models` (`?refresh=1` bypasses 60s cache), `selectable_models`, and `aliases` |
| `GET/POST /admin/api/aliases`, `PATCH/DELETE /admin/api/aliases/:alias` | admin session | custom client model alias mapping to allowed upstream targets |
| `GET/POST /admin/api/plans`, `PATCH/DELETE /admin/api/plans/:id` | admin session | plan CRUD; edits create a new immutable version |
| `GET /admin/api/users`, `GET /admin/api/users/:id` | admin session | account, cycle, key detail |
| `POST /admin/api/users/:id/{approve,reject,suspend,unsuspend,expire,plan}` | admin session | approval, status and scheduled plan changes |

Admin authority is either the legacy password cookie or a Google customer
session whose pinned `users.is_admin` flag is set. The role is re-read from the
database on every request: a normal or pending account has no admin access, and
removing the flag or suspending/rejecting/expiring the account revokes it on the
next request. Grant access by setting `is_admin=1` on the existing row identified
by immutable `id`/`google_sub` (never by matching email at runtime). No API can
assign the role, and OAuth sign-up always inserts `is_admin=0`.

The Google session remains valid for customer access for its normal seven-day
lifetime, but Google admin authority expires 12 hours after persisted session
creation. This bound does not slide on activity; after 12 hours an administrator
must sign in with Google again from `/admin` (or use the legacy password login).

Gateway keys look like `sk-gw-…`. Only the **SHA-256 hash** is stored — the
plaintext appears once, at creation. Pass it as `Authorization: Bearer sk-gw-…`.

## Enforcement

- **Hard quota** — `quota_tokens` + `quota_period` (`lifetime` / `daily` /
  `monthly`). Checked before every request; over the cap returns **429** in OpenAI
  error shape with `x-quota-limit` / `x-quota-used`.
- **TPS** — token bucket, refilled continuously, capacity = one second's worth.
  The prompt cost is reserved up front from a ~4 chars/token estimate, then
  corrected to the real total once usage arrives.
- **RPM** — fixed one-minute window, returns `Retry-After`.
- **Expiry / disable** — `expires_at` in the past → 403; `active=0` → 403.
- Changing any limit in the dashboard applies on the **next request** — the
  buckets are keyed per key and reset when you PATCH.

Token accounting reads the `usage` object from the response. For streaming it
injects `stream_options:{include_usage:true}` upstream so 9router emits a final
usage chunk even when the client didn't ask, then parses the tail of the stream.
Verified live: 7,601 in / 22 out recorded for a streamed completion.

## Model Access Control (`MASTER_ALLOWED_MODELS` & `allowed_models`)

The gateway enforces a two-layer model ceiling so customers can only see and call
models you explicitly expose from 9router (for example, `deepseek` and `glm`
routes backed by your AI subscription):

1. **`MASTER_ALLOWED_MODELS` (env ceiling)** — comma-separated list of exact
   upstream model IDs (matching 9router's `/v1/models` `id` values) that the
   gateway master key is allowed to expose:

   ```dotenv
   MASTER_ALLOWED_MODELS=deepseek/deepseek-chat,deepseek/deepseek-reasoner,glm/glm-4.5
   ```

   - When set, `GET /v1/models` filters upstream models down to this set, and
     admin plan creation/updates reject models outside it with HTTP `400`.
   - When unset/empty, no master ceiling is imposed by the gateway (9router's own
     routing/key rules still apply).

2. **`allowed_models` (per-plan & per-legacy-key whitelist)** — optional model list
   configured on a plan (`/admin/api/plans`) or legacy key (`/admin/api/keys`):
   - **Customer accounts** inherit `allowed_models` from their active cycle's
     plan snapshot (`plan ∩ MASTER_ALLOWED_MODELS`; customer-minted keys always
     share the account's plan models).
   - **Legacy keys** can set their own `allowed_models` array (or comma-separated
     string) via the admin API/dashboard (`key ∩ MASTER_ALLOWED_MODELS`).
   - Empty/`null` `allowed_models` means unrestricted up to `MASTER_ALLOWED_MODELS`.

At request time on `/v1/{chat/completions,completions,responses,embeddings}`,
disallowed models are rejected with HTTP `403` (`permission_error`) **before**
any upstream call to 9router.

## Multi-tenant accounts

1. A visitor signs in with Google. The account is created `pending`.
2. An admin approves it and assigns a plan. Approval is the cycle anchor
   (`anchor_at`); the first cycle starts at that exact instant.
3. Every key the customer creates belongs to the account and shares one
   `usage_cycles` allowance. Keys do not add quota.
4. The cycle resets on the approval anniversary in `CYCLE_TIMEZONE`
   (`Asia/Jakarta` by default). A 31st anchor clamps to Feb 28/29 and returns to
   Mar 31: the stored anchor day never drifts.
5. Plan edits create a new `plan_versions` row. A running cycle keeps its
   immutable snapshot. A scheduled `next_plan_id` applies at the next rollover.

Admission and settlement:

- The per-account gate reads and validates the request body first, bounds the
  input estimate from the whole JSON body and the requested output
  (`max_tokens` / `max_completion_tokens` / `max_output_tokens`; missing output
  uses `DEFAULT_OUTPUT_TOKEN_BOUND`, excess is rejected at
  `MAX_OUTPUT_TOKEN_BOUND`), then reserves synchronously in the same event-loop
  turn. Parallel keys cannot all pass the same stored total.
- A 2xx response that omits `usage` is estimated from the admitted prompt bound
  and response text and stored with `estimated=1`; successful work is never
  billed as zero.
- If a generation request omits its output limit, the gateway injects the
  endpoint-appropriate bound (`max_tokens` for chat/completions,
  `max_output_tokens` for responses) before forwarding. Conflicting or misplaced
  output fields and invalid `n` are rejected.
- Settlement writes cycle counters, per-key legacy counters and `request_log` in
  one SQLite transaction; the reservation is released exactly once in `finally`.
- Admin login is throttled per client IP (`ADMIN_LOGIN_RPM`, bounded map) and
  verifies with async scrypt. The gateway reads only the dedicated
  `X-9Rkeys-Client-IP` header, and only from peers in `TRUST_PROXY_CIDRS`;
  client-supplied `X-Forwarded-For` / `CF-Connecting-IP` are ignored. No CIDRs
  means trust nothing.
- Estimates cannot guarantee a hard cap. An admitted response may finish above
  the remaining allowance (`actual > estimate`); it is recorded truthfully,
  displayed remaining is clamped to `>= 0`, and no negative debt carries into
  the next cycle. Later requests are refused with `429`.
- A stream that crosses a rollover settles to the cycle it was admitted under.
- `pending`, `suspended`, `rejected` and `expired` accounts are refused before
  any upstream call. Suspension is immediate for every existing key.
- Model-bearing requests are only accepted on `/v1/{chat/completions,completions,
  responses,embeddings}`; a missing model is rejected. The effective model set is
  key ∩ plan ∩ `MASTER_ALLOWED_MODELS`.

### Migration

On first boot against a populated legacy DB, the gateway writes a consistent
`VACUUM INTO` backup next to the DB (`*.pre-v2-*.bak`) before changing anything.
The migration is idempotent and adds `api_keys.user_id` plus `request_log`
attribution columns without rewriting legacy keys, usage or logs. Set
`SKIP_DB_BACKUP=1` only when an external backup already exists.

## Tests

```bash
node --test tests/*.test.mjs   # isolated DB + mock upstream + mock OIDC issuer
node tests/compose-config-check.mjs
./tests/compose-smoke.sh       # isolated real compose cold start; cleans up
bash -n tests/uat.sh
```

The deterministic suite covers cycle boundaries/leap years, legacy migration with
a populated WAL DB and backup, OIDC signature/issuer/audience/expiry/nonce/PKCE/
state failures plus JWKS key rotation, pending approval, shared parallel quota,
revocation, suspension, scheduled rollover, in-flight stream settlement, 499 abort
accounting, account RPM, ownership isolation and legacy keys. It also covers
reservation body/output bounds and upstream injection, usage-less 2xx estimation,
login throttling plus CIDR/dedicated-header spoof attempts, malformed model lists,
legacy TPS, retention timestamp boundaries and session write amplification. It
never contacts Google or 9router.

## Deploy

### 1. Configure

```bash
cd 9rkeys-gateway
cp .env.example .env
```

Fill in `.env`:

| var | meaning |
|---|---|
| `NINE_ROUTER_KEY` | a working 9router key (it becomes the master key) |
| `ADMIN_PASS` | dashboard password — **required**, logins are refused when empty |
| `SESSION_SECRET` | signs the cookie; blank = random per boot (sessions die on restart) |
| `UPSTREAM_URL` | 9router address: `http://host.docker.internal:20128` in Docker, `http://127.0.0.1:20128` bare-metal |
| `COOKIE_SECURE` | `1` once you're behind HTTPS |
| `PUBLIC_BASE_URL` | public HTTPS origin; Google callback is `${PUBLIC_BASE_URL}/auth/google/callback` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth web client; blank disables customer sign-in |
| `MASTER_ALLOWED_MODELS` | comma-separated upstream model IDs allowed through the gateway (empty = unrestricted ceiling) |
| `LOG_RETENTION_DAYS` | days to keep `request_log` rows before daily pruning (default `90`) |
| `CYCLE_TIMEZONE` | `Asia/Jakarta` (default) or `UTC` |
| `TRUST_PROXY_CIDRS` | comma-separated proxy peer CIDRs allowed to set `X-9Rkeys-Client-IP`; empty = trust none |
| `ADMIN_LOGIN_RPM` | admin login attempts per client IP per minute (default 10) |
| `DEFAULT_RPM` | default account/key RPM applied when RPM is omitted/blank (default `60`) |
| `DEFAULT_OUTPUT_TOKEN_BOUND` | injected and reserved output bound when a generation request omits its limit (default 8192) |
| `MAX_OUTPUT_TOKEN_BOUND` | reject requested output above this bound (default 131072) |
| `NINEKEYS_SUBNET` | compose network subnet, default `10.250.250.0/24` |
| `NINEKEYS_CADDY_IP` | pinned Caddy address, default `10.250.250.2` |
| `NINEKEYS_GATEWAY_IP` | pinned gateway address, default `10.250.250.3` |
| `GATEWAY_IMAGE_TAG` | image tag, default `0.2.0` |

The bundled Caddyfile overwrites `X-9Rkeys-Client-IP` on every route: with
`{remote_host}` for direct HTTPS listeners and with `CF-Connecting-IP` on the
loopback-only Cloudflare listener. Set `TRUST_PROXY_CIDRS` to Caddy's peer
address (docker-compose derives it from `NINEKEYS_CADDY_IP`). Keep both pinned
IPs inside `NINEKEYS_SUBNET`; `tests/compose-config-check.mjs` enforces this.
Without trusted CIDRs the gateway uses the immediate TCP peer, so all clients
behind a proxy share one login bucket. Point a Cloudflare tunnel at
`http://127.0.0.1:80`, not the TLS listener, if you need per-client throttling
behind Cloudflare.

```bash
chmod 600 .env
NINE_ROUTER_KEY=$(sqlite3 ~/.9router/db/data.sqlite "select key from apiKeys where isActive=1 limit 1")
```

### 2. Build and run

```bash
docker compose build
docker compose up -d
docker compose ps
docker compose images       # gateway must show local/9rkeys-gateway:0.2.0
curl -s localhost:9100/health
```

Use `docker compose up -d --build` after pulling changes. Without `--build` or a
fresh `docker compose build`, compose can keep using an older image with the same
tag.

### 3. TLS and the public origin

The bundled Caddyfile has two origins, deliberately:

- `https://127.0.0.1:8443` / `https://100.64.0.1:8443` use `tls internal` for
  local and Tailscale access. This is not a public certificate.
- `http://:80` is the Cloudflare tunnel listener. Compose publishes it on
  `127.0.0.1` only.

There is no `auto_https off`. The global option `auto_https disable_redirects`
keeps the loopback tunnel listener serving plain HTTP instead of redirecting to a
TLS listener the tunnel cannot reach; certificates are still issued for the
explicit HTTPS sites.

**Behind Cloudflare** (this host: campus inbound is dead): point the tunnel at
`http://127.0.0.1:80`, **not** `https://127.0.0.1:9443`. The `:80` site maps
`CF-Connecting-IP` to the dedicated client header, so per-client admin throttling
works. Via the HTTPS listener the tunnel peer is the client, so all users share
one bucket. Set `COOKIE_SECURE=1` and `PUBLIC_BASE_URL` to the public HTTPS
origin.

**Before changing the tunnel**, verify the current cloudflared origin
(`cloudflared tunnel info`, its config, or the dashboard). This repo does not
record the production origin; replacing a working `9443` origin with `80` without
checking can break the live site.

**On a VPS with open 80/443** — add a hostname site; do not copy `tls internal`:

```
gateway.example.com {
    @llm path /v1/*
    handle @llm { reverse_proxy gateway:9100 { flush_interval -1 } }
    handle     { encode zstd gzip
                 reverse_proxy gateway:9100 { flush_interval -1 } }
}
```

> **SSE gotcha, learned the hard way:** never put `encode` on the `/v1/*` route.
> Compression buffers the stream and the client receives the whole answer in one
> lump at the end. Measured on this box: direct upstream spread 1.96 s over 81
> chunks; the same request with `encode` enabled arrived with first-chunk 7.5 s
> and 0.0 s spread. The split `handle` blocks in the Caddyfile exist for this.

### 4. Point clients at it

```bash
curl https://gateway.example.com/v1/chat/completions \
  -H "Authorization: Bearer sk-gw-…" \
  -H 'Content-Type: application/json' \
  -d '{"model":"deepseek/deepseek-chat","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

Any OpenAI SDK works — set `base_url` to `https://gateway.example.com/v1`.

## Verified behaviour

| case | result |
|---|---|
| request without a key | 401 OpenAI-shaped error |
| unknown key | 401 |
| disabled key | 403 |
| expired key | 403 |
| quota exhausted | 429 + `x-quota-limit` / `x-quota-used` |
| over RPM | 429 + `Retry-After` |
| over TPS | 429 |
| streaming | 87 chunks over 2.55 s through Caddy |
| usage recorded | `request_log` + `usage_daily` per period |
| limit change | applies next request, same PID |
| pending/rejected/suspended/expired account | 403 before upstream |
| two keys, one account | one shared cycle allowance |
| parallel keys at the quota edge | no admission beyond reservations; overshoot only from `actual > estimate` |
| revoke one key | other keys under the account keep working |
| scheduled plan change | current cycle and model set unchanged until rollover |
| Google ID token | RS256/JWKS, issuer, audience, expiry, nonce, PKCE and state verified |

## Limits (deliberate)

- **Single replica.** Rate-limit state is a local `Map`. Running two gateways
  behind a load balancer would let a client get `N ×` the configured TPS. Swap
  `ratelimit.mjs` for a Redis client before scaling out.
- **TPS is enforced per server, per second.** A single streaming response can
  overshoot its reservation before the real token count lands; the bucket
  settles afterwards, so sustained rate is correct but a burst can spike.
- **No output throttling.** The spec mentioned optional SSE throttling; not
  implemented. TPS gates admission, it does not slow the stream.
- **`request_log` & `oauth_transactions` retention.** `request_log` rows older than `LOG_RETENTION_DAYS` (default `90`) and expired `oauth_transactions` rows are pruned automatically on boot and once every 24 hours.
- **Quota counts output tokens as they complete.** A single huge response can
  finish slightly over the cap; the next request is then refused. This is the
  approved overshoot model: actual usage is recorded, remaining is clamped to 0,
  and no debt carries over.
- **Customer sessions are in SQLite.** Only SHA-256 token hashes are stored;
  sign-out revokes the row. Google's JWKS cache is 5 minutes and in-process.
- **Plan edits are versioned, not backdated.** An existing cycle keeps its
  snapshot; only a rollover picks up a new version or `next_plan_id`.
