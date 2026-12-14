# Multi-tenant upgrade — verification report

- Worktree: `/home/fhaive/.hermes/cache/scratch/9rkeys-multitenant`
- Branch: `feat/multitenant` (base `202765b02b1c67605a54efe73a8bab1f91c4bb8f`)
- Date: 2026-12-13
- Deployment: **not performed**. Live `data/gateway.db`, `.env` and production config untouched.
- Follow-up: see `docs/security-review-fixes.md` for the later security-review fixes and current test totals.

## Implemented

- Versioned, transactional migration in `src/db.mjs`; populated legacy WAL DB gets a
  `VACUUM INTO` backup, then `api_keys.user_id` and `request_log` attribution columns.
- `src/cycle.mjs`: Asia/Jakarta / UTC anniversary cycles, short-month clamp without
  drift, lazy cycle index, immutable `usage_cycles` snapshots.
- `src/auth.mjs`: Google authorization-code + PKCE, server-side one-time state/nonce/
  verifier transaction, transaction-binding cookie, RS256/JWKS verification of
  signature/issuer/audience/expiry/nonce/email_verified, opaque customer sessions
  (SHA-256 hash only), HttpOnly/SameSite/Secure cookies, separate admin authority.
- Account status gates, admin approval with plan, reject/suspend/unsuspend/expire,
  scheduled `next_plan_id`, plan CRUD with immutable `plan_versions`.
- Account-wide synchronous reservation gate, account RPM from the cycle snapshot,
  shared quota across all keys, one SQLite settlement transaction, one `finally`
  release, in-flight stream cycle pinning, 499 estimated abort accounting.
- Model-bearing route allowlist and key ∩ plan ∩ master model intersection.
- Customer portal (`public/portal.html`) and upgraded admin dashboard
  (`public/index.html`), CSRF headers on every cookie-authenticated mutation.
- `tests/uat.sh` updated for the new CSRF requirement; multi-tenant cases are covered
  by deterministic Node tests rather than live Google/live DB.

## Commands and results

```bash
node --test tests/*.test.mjs
# tests 46, pass 46, fail 0

GW=http://127.0.0.1:9557 ADMIN_USER=admin ADMIN_PASS=… DB=/tmp/uat-gw.db ./tests/uat.sh
# TOTAL: PASS=10 | FAIL=0   (isolated local gateway + mock upstream, no production)
```

| suite | cases | result |
|---|---|---|
| `tests/cycle.test.mjs` | 8 | pass |
| `tests/migration.test.mjs` | 2 | pass |
| `tests/oidc.test.mjs` | 18 | pass |
| `tests/gateway.test.mjs` | 18 | pass |

Covered end-to-end with an isolated SQLite file, mock upstream and local mock OIDC
issuer:

- Jan 31 → Feb 28 → Mar 31, leap Feb 29, exact boundary instants, missed cycles,
  unsupported timezone rejection.
- Populated legacy DB migration, data preservation, rollback backup, reopen,
  foreign-key check, idempotence.
- OIDC bad signature / issuer / audience / expiry / future `iat` / nonce / PKCE /
  state replay; no session issued on failure.
- Pending account cannot mint usable keys or call `/v1`; approval starts cycle 0.
- Two keys share one allowance; 5 parallel requests against 1,200 tokens with a
  500-token reservation floor produce 2 admissions and 3 × 429, total 1,200.
- Revoke one key leaves the other working; cross-user revoke 404; customer cannot
  reach admin APIs.
- Suspension/rejection/expiry block existing keys immediately; unsuspend restores.
- Scheduled plan change leaves the current snapshot untouched and applies on lazy
  rollover; old `usage_cycles` row remains immutable.
- In-flight stream crossing rollover settles to its admission cycle.
- Aborted stream records `499`, estimated tokens, and updates the cycle.
- Account RPM is shared across two keys.
- Unsupported model-bearing route 403, missing model 400, plan/key/master model
  intersection enforced, `/v1/models` filtered.
- Streaming upstream errors are buffered and sanitized (no provider/URL leakage).
- Legacy keys still proxy and account per key.

## UI verification

Real Chromium, local isolated gateway, no production DB:

- Admin login → overview/cards/RISK/pending approvals/accounts/plans/keys/logs.
- Created plan, rendered pending approval row, approved demo account.
- Customer portal: sign-in shell, pending state, active plan/usage/key controls.
- Desktop and `390px` (`Emulation.setDeviceMetricsOverride`, DPR 2):
  `scrollWidth === innerWidth === 390`; no horizontal overflow or overlap.
- Fixed during review: 5-card grid hole at mid width, mobile table body width,
  chart tick clipping, pending-row mobile stacking, light-theme primary button
  contrast, duplicate "account status" label.
- Keyboard/labels present on all inputs (`label for=…`), focus-visible rings kept,
  `prefers-reduced-motion` retained.

## Image

```bash
docker build -t 9rkeys-gateway:multitenant-test .
# success
docker run ... 9rkeys-gateway:multitenant-test
curl /health -> {"ok":true}
curl /portal  -> portal HTML
```

## Not verified / deliberate gaps

- `tests/uat.sh` passes 10/10 against an isolated local gateway with a mock upstream
  and temporary DB. It was **not** run against the production gateway or production
  SQLite file. It requires a deployed gateway and real admin password to do that.
- Real Google sign-in was not attempted (no client credentials / HTTPS callback).
  A real Google client, callback URL and SQLite backup remain deployment gates.
- Deployment, production migration and rollback rehearsal were not performed.
- Single-replica in-memory RPM/reservation model is retained (existing limit).
- Estimate-based reservations cannot guarantee a hard cap; approved overshoot model
  is implemented (`actual > estimate`, remaining clamped to 0, no rollover debt).
- No automated billing/payment or customer-initiated plan changes (out of scope v1).

## Issue encountered and corrected

The first integration-test iteration started the gateway without an explicit
`UPSTREAM_URL`, so it briefly used the default local 9router address instead of the
mock. The fixture was corrected before the recorded runs; every final test run uses
the local mock only. No production DB or config was modified. The production DB
files still show their pre-task mtimes (DB 2026-12-09, WAL 2026-12-11).
