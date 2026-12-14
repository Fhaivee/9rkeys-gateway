# Security review fixes — evidence

> Historical: this report describes commit `6c570ca`. The second review found two
> remaining blockers (proxy trust and upstream output-bound injection). See
> `docs/second-review-fixes.md` for the current implementation and evidence.

- Worktree: `/home/fhaive/.hermes/cache/scratch/9rkeys-multitenant`
- Branch: `feat/multitenant`
- Base reviewed commit: `8dee065`
- Production DB/config: not touched (DB mtimes unchanged).

## Fixed findings

### 1. Usage-less 2xx billed zero — HIGH

`src/proxy.mjs` now treats a missing/empty `usage` object on a successful non-stream
response as billable work. It records the admitted input bound plus an output estimate
from the response text (`src/estimate.mjs`) and sets `estimated=1`. Streaming success
without usage already estimated; now empty `usage` objects are also treated as absent.
Regression: mock upstream `omit_usage`, then assert cycle total increases and
`request_log.estimated=1` in `tests/gateway.test.mjs`.

### 2. Admin login scrypt blocking + no throttle — HIGH

- `src/auth.mjs` uses async `scrypt` through `promisify`; the admin hash is precomputed
  once asynchronously. Login verifies with one async scrypt, not two synchronous calls.
- `ADMIN_LOGIN_RPM` (default 10) is enforced per client in a bounded 5,000-entry
  `WindowCounter`; over-limit returns 429 + `Retry-After`.
- `src/net.mjs` ignores `X-Forwarded-For` / `CF-Connecting-IP` unless `TRUST_PROXY=1`.
  The default is untrusted; docs state the proxy must overwrite those headers.
Regression: 10 wrong attempts → 401, 11th → 429, different client still logs in; unit
tests cover trusted/untrusted address resolution and bounded map size.

### 3. Reservation ignored body / output bound — HIGH

`src/server.mjs` now reads and validates the body first, then computes a conservative
reservation:

- input bound from the whole serialized request body (`/3` heuristic + framing),
- output bound from `max_tokens` / `max_completion_tokens` / `max_output_tokens`,
  multiplied by `n`,
- missing output uses `DEFAULT_OUTPUT_TOKEN_BOUND` (8192),
- output above `MAX_OUTPUT_TOKEN_BOUND` (131072) fails 400,
- the synchronous per-key/per-account check-and-reserve runs only after that.

Regression: a 30,000-char body on a 1,200-token cycle → 429 without touching upstream;
missing `max_tokens` → 429; `max_tokens=20000` → 400; upstream mock call count stays 0.
This remains an estimate, not a hard cap against a dishonest upstream.

## Additional fixes

| item | fix | test |
|---|---|---|
| legacy TPS bypass | TPS admission check now runs for legacy keys with a quota too | quota+tps key: first 200, immediate second 429 |
| Google JWKS rotation | `verifyIdTokenWithJwks` force-refetches once on unknown `kid` | mock rotates key after a successful cache fill; next sign-in succeeds |
| malformed `allowed_models` | absent = unrestricted; malformed/non-array/empty = deny-all Set | direct DB `'{bad'` → 403; unit cases |
| GET logout CSRF | POST requires session-bound CSRF; GET only same-origin / `Sec-Fetch-Site` same-origin or none; UI uses POST | cross-origin GET 403, POST without CSRF 403, valid POST 302 |
| retention timestamps | `strftime('%Y-%m-%dT%H:%M:%fZ', …)` for ISO log comparisons | 90d+1m row pruned, fresh row kept |
| session write amplification | `last_seen_at` refreshed at most once per `SESSION_TOUCH_MS` (5m) | immediate second `getSession` leaves timestamp unchanged; stale row updates |

## Command outputs

```bash
node --test tests/*.test.mjs
# tests 60
# pass 60
# fail 0
```

```bash
GW=http://127.0.0.1:9557 ADMIN_USER=admin ADMIN_PASS=… DB=/tmp/uat-gw2.db ./tests/uat.sh
# TOTAL: PASS=10 | FAIL=0
```

```bash
docker build -t 9rkeys-gateway:security-fixes .
# success
# container: curl /health -> {"ok":true}
#            POST /admin/login -> {"ok":true,"csrf":"…"}
```

`node --check src/*.mjs` and `bash -n tests/uat.sh` pass. No production gateway,
production DB, or production config was used.

## Unmet / limits

- Real Google sign-in and deployment were not run (no credentials / HTTPS callback).
- `tests/uat.sh` was run only against an isolated gateway + mock upstream.
- Reservation is an estimate; a dishonest upstream can still return more tokens than
  the hold. Approval overshoot model remains: actual recorded, remaining clamped to 0,
  no rollover debt.
- Login throttling is per client IP in a single process; multi-replica would need a
  shared store.
- Per-key legacy TPS remains a local token bucket by design.
