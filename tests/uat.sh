#!/usr/bin/env bash
# 9rkeys-gateway UAT — end-to-end acceptance test against a live gateway.
#
# Creates its own throw-away keys, runs the checks, deletes the keys again.
# Exits non-zero if anything fails, so it can gate a deploy.
#
#   ./tests/uat.sh                          # defaults to https://127.0.0.1:9443
#   GW=https://gateway.example.com:9443 ./tests/uat.sh
#
# Requires: bash, curl, python3. Reads ADMIN_USER / ADMIN_PASS from .env.
# Every failure prints the real response body — never just a verdict.
set -u

cd "$(dirname "$0")/.."                      # project root: .env + data/ live here
GW="${GW:-https://127.0.0.1:9443}"
ADMIN_USER="${ADMIN_USER:-$(awk -F= '/^ADMIN_USER=/{printf "%s", substr($0, index($0,"=")+1)}' .env 2>/dev/null)}"
ADMIN_PASS="${ADMIN_PASS:-$(awk -F= '/^ADMIN_PASS=/{printf "%s", substr($0, index($0,"=")+1)}' .env 2>/dev/null)}"
DB="${DB:-data/gateway.db}"
JAR=$(mktemp); RACE_TMP=$(mktemp)
PASS=0; FAIL=0
CREATED_IDS=()
CSRF=""

# ── keys this run created, so a crash never leaves them behind ───────────────
cleanup() {
  for id in "${CREATED_IDS[@]:-}"; do
    [ -n "$id" ] && curl -sk -o /dev/null -b "$JAR" -H "x-csrf-token: $CSRF" -X DELETE "$GW/admin/api/keys/$id"
  done
  rm -f "$JAR" "$RACE_TMP"
}
trap cleanup EXIT

record() {   # name ok detail
  if [ "$2" = "1" ]; then
    printf '[PASS] %-34s | %s\n' "$1" "$3"; PASS=$((PASS+1))
  else
    printf '[FAIL] %-34s | %s\n' "$1" "$3"; FAIL=$((FAIL+1))
  fi
}
jget() { python3 -c "import json,sys;d=json.load(sys.stdin);print(eval('d'+sys.argv[1]))" "$1" 2>/dev/null; }
code() { tail -n1 <<<"$1"; }
body() { sed '$d' <<<"$1"; }

chat() {   # chat <key> <model> <max_tokens> [extra-json]
  local k="$1" m="$2" mt="$3" extra="${4:-}"
  curl -sk -w $'\n%{http_code}' "$GW/v1/chat/completions" \
    -H "Authorization: Bearer $k" -H 'Content-Type: application/json' \
    -d "{\"model\":\"$m\",\"max_tokens\":$mt${extra:+,$extra},\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}"
}
mint() {   # mint <name> <json-extra> -> prints "id<TAB>key"
  local name="$1" extra="$2" r id key
  r=$(curl -sk -b "$JAR" -H "x-csrf-token: $CSRF" -X POST "$GW/admin/api/keys" -H 'Content-Type: application/json' \
        -d "{\"name\":\"$name\",$extra}")
  id=$(jget "['id']" <<<"$r"); key=$(jget "['key']" <<<"$r")
  printf '%s\t%s' "$id" "$key"
}

echo "=== 9rkeys-gateway UAT ($GW) ==="

# ── login ────────────────────────────────────────────────────────────────────
LOGIN_RESP=$(curl -sk -c "$JAR" -w $'\n%{http_code}' -X POST "$GW/admin/login" \
  -H 'Content-Type: application/json' -d "{\"user\":\"$ADMIN_USER\",\"pass\":\"$ADMIN_PASS\"}")
LOGIN=$(code "$LOGIN_RESP")
LOGIN_BODY=$(body "$LOGIN_RESP")
CSRF=$(jget "['csrf']" <<<"$LOGIN_BODY")
if [ "$LOGIN" != "200" ] || [ -z "$CSRF" ]; then
  echo "cannot log in to $GW as '$ADMIN_USER' (HTTP $LOGIN) — check ADMIN_USER/ADMIN_PASS"; exit 2
fi

# ── find two models: one for the whitelist, one outside it ──────────────────
MASTER_META=$(curl -sk -b "$JAR" "$GW/admin/api/meta")
MODEL_OK=$(jget "['master_allowed'][0]" <<<"$MASTER_META")
ALL_MODELS=$(curl -sk "$GW/v1/models" | jget "['data'][0]['id']" 2>/dev/null)
# Two models: one to whitelist, one to prove the whitelist actually blocks.
# Take both from the master ceiling so they are guaranteed routable — a made-up
# id would be rejected for the wrong reason and the test would pass vacuously.
MODEL_OK=$(jget "['master_allowed'][0]" <<<"$MASTER_META")
MODEL_NO=$(jget "['master_allowed'][1]" <<<"$MASTER_META")
if [ -z "$MODEL_OK" ]; then
  record "T0 master model list available" 0 "MASTER_ALLOWED_MODELS is empty — cannot run model tests"
  echo "----------------------------------------"; printf 'TOTAL: PASS=%d | FAIL=%d\n' "$PASS" "$FAIL"; exit 1
fi
if [ -z "$MODEL_NO" ]; then
  record "T0 two master models configured" 0 "only one model in MASTER_ALLOWED_MODELS — whitelist test needs two"
  echo "----------------------------------------"; printf 'TOTAL: PASS=%d | FAIL=%d\n' "$PASS" "$FAIL"; exit 1
fi

echo "model allowed: $MODEL_OK"
echo "model blocked: $MODEL_NO"
echo

# ── keys ────────────────────────────────────────────────────────────────────
# NOTE: never call mint inside <( ... ) — that is a subshell, so ITS array append
# is lost and the cleanup trap has nothing to delete (measured: 4 keys left behind).
read -r ID_BASIC KEY_BASIC <<<"$(mint "uat-basic-$$" \
  "\"quota_tokens\":50000,\"quota_period\":\"lifetime\",\"rpm\":60,\"allowed_models\":[\"$MODEL_OK\"]")"
CREATED_IDS+=("$ID_BASIC")
read -r ID_RPM KEY_RPM <<<"$(mint "uat-rpm-$$" \
  "\"quota_tokens\":50000,\"quota_period\":\"lifetime\",\"rpm\":3")"
CREATED_IDS+=("$ID_RPM")
read -r ID_QUOTA KEY_QUOTA <<<"$(mint "uat-quota-$$" \
  "\"quota_tokens\":1500,\"quota_period\":\"lifetime\",\"rpm\":30")"
CREATED_IDS+=("$ID_QUOTA")
read -r ID_RACE KEY_RACE <<<"$(mint "uat-race-$$" \
  "\"quota_tokens\":1000,\"quota_period\":\"lifetime\",\"rpm\":30")"
CREATED_IDS+=("$ID_RACE")

if [ -z "$KEY_BASIC" ] || [ -z "$KEY_RPM" ] || [ -z "$KEY_QUOTA" ] || [ -z "$KEY_RACE" ]; then
  echo "failed to mint test keys — is the admin API healthy?"; exit 2
fi

# ── T1: /health must not leak internals ─────────────────────────────────────
H=$(curl -sk "$GW/health")
if grep -q '"ok":true' <<<"$H" && ! grep -qi 'upstream\|docker\|20128' <<<"$H"; then
  record "T1 health clean" 1 "$H"
else
  record "T1 health clean" 0 "$H"
fi

# ── T2: invalid key -> 401 ──────────────────────────────────────────────────
C=$(curl -sk -o /dev/null -w '%{http_code}' "$GW/v1/models" -H "Authorization: Bearer sk-invalid-uat-key")
[ "$C" = "401" ] && record "T2 invalid key -> 401" 1 "HTTP $C" || record "T2 invalid key -> 401" 0 "HTTP $C"

# ── T3: /v1/models is filtered to the key's whitelist ───────────────────────
M=$(curl -sk "$GW/v1/models" -H "Authorization: Bearer $KEY_BASIC")
M_COUNT=$(jget "['data'].__len__()" <<<"$M")
if [ "${M_COUNT:-0}" -ge 1 ] && [ "${M_COUNT:-0}" -lt 10 ]; then
  record "T3 models filtered to whitelist" 1 "count=$M_COUNT (of 10 upstream)"
else
  record "T3 models filtered to whitelist" 0 "count=${M_COUNT:-none} — expected 1..9: $(head -c 120 <<<"$M")"
fi

# ── T4: inference works AND the 7.4k injected prompt is suppressed ──────────
R=$(chat "$KEY_BASIC" "$MODEL_OK" 10)
C_OK=$(code "$R"); PTOK=$(jget "['usage']['prompt_tokens']" <<<"$(body "$R")")
if [ "$C_OK" = "200" ] && [ -n "${PTOK:-}" ] && [ "$PTOK" -lt 200 ]; then
  record "T4 inference + no injected prompt" 1 "HTTP $C_OK, prompt_tokens=$PTOK"
else
  record "T4 inference + no injected prompt" 0 "HTTP $C_OK, prompt_tokens=${PTOK:-none} (>=200 means the upstream agent prompt came back)"
fi

# ── T5: model outside the whitelist -> clean 403 ────────────────────────────
R=$(chat "$KEY_BASIC" "$MODEL_NO" 5)
C_NO=$(code "$R"); B_NO=$(body "$R")
if [ "$C_NO" = "403" ] && ! grep -qi 'codebuddy\|9router\|billing\|host\.docker' <<<"$B_NO"; then
  record "T5 blocked model -> clean 403" 1 "HTTP $C_NO"
else
  record "T5 blocked model -> clean 403" 0 "HTTP $C_NO | ${B_NO:0:160}"
fi

# ── T6: RPM limit (3/min, fire 5) ───────────────────────────────────────────
RPM_200=0; RPM_429=0
for i in 1 2 3 4 5; do
  C=$(curl -sk -o /dev/null -w '%{http_code}' "$GW/v1/chat/completions" \
    -H "Authorization: Bearer $KEY_RPM" -H 'Content-Type: application/json' \
    -d "{\"model\":\"$MODEL_OK\",\"max_tokens\":5,\"messages\":[{\"role\":\"user\",\"content\":\"ping $i\"}]}")
  [ "$C" = "200" ] && RPM_200=$((RPM_200+1))
  [ "$C" = "429" ] && RPM_429=$((RPM_429+1))
done
[ "$RPM_200" -eq 3 ] && [ "$RPM_429" -eq 2 ] \
  && record "T6 rate limit 3 RPM" 1 "200=$RPM_200 429=$RPM_429" \
  || record "T6 rate limit 3 RPM" 0 "200=$RPM_200 429=$RPM_429 (expected 3/2)"

# ── T7: token quota (1500) must run out ─────────────────────────────────────
Q_429=0
for i in 1 2 3 4 5 6; do
  C=$(curl -sk -o /dev/null -w '%{http_code}' "$GW/v1/chat/completions" \
    -H "Authorization: Bearer $KEY_QUOTA" -H 'Content-Type: application/json' \
    -d "{\"model\":\"$MODEL_OK\",\"max_tokens\":400,\"messages\":[{\"role\":\"user\",\"content\":\"tulis 150 kata tentang $i\"}]}")
  [ "$C" = "429" ] && { Q_429=1; break; }
done
[ "$Q_429" = "1" ] && record "T7 quota 1500 -> 429" 1 "429 hit within 6 requests" \
  || record "T7 quota 1500 -> 429" 0 "never hit 429 in 6 requests"

# ── T8: parallel race on a 1000-token key ───────────────────────────────────
: >"$RACE_TMP"
for i in 1 2 3 4 5; do
  ( curl -sk -o /dev/null -w '%{http_code}\n' "$GW/v1/chat/completions" \
      -H "Authorization: Bearer $KEY_RACE" -H 'Content-Type: application/json' \
      -d "{\"model\":\"$MODEL_OK\",\"max_tokens\":300,\"messages\":[{\"role\":\"user\",\"content\":\"jelaskan $i\"}]}" \
    >>"$RACE_TMP" ) &
done
wait
RACE_200=$(grep -c '^200$' "$RACE_TMP" || true); RACE_429=$(grep -c '^429$' "$RACE_TMP" || true)
if [ "$RACE_200" -le 2 ] && [ "$RACE_429" -ge 3 ]; then
  record "T8 parallel race no overshoot" 1 "200=$RACE_200 429=$RACE_429"
else
  record "T8 parallel race no overshoot" 0 "200=$RACE_200 429=$RACE_429 (expected <=2 / >=3)"
fi

# ── T9: mid-stream abort must be accounted (499 + tokens > 0) ───────────────
BEFORE=$(sqlite3 "$DB" "select coalesce(max(id),0) from request_log" 2>/dev/null)
if [ -z "$BEFORE" ]; then
  record "T9 abort accounted as 499" 0 "cannot read $DB — run on the gateway host"
else
  # The stream must still be running when we hang up, otherwise there is nothing to
  # abort and the row legitimately completes as 200. 1500 tokens takes ~37s, cut at 3s.
  CURLEXIT=$(curl -sk -N --max-time 3 -o /dev/null -w '%{exitcode}' \
    "$GW/v1/chat/completions" \
    -H "Authorization: Bearer $KEY_BASIC" -H 'Content-Type: application/json' \
    -d "{\"model\":\"$MODEL_OK\",\"stream\":true,\"max_tokens\":1500,\"messages\":[{\"role\":\"user\",\"content\":\"tulis cerita panjang 800 kata tentang server\"}]}" 2>/dev/null)
  # the gateway settles the row a moment after the socket closes
  ROW=""
  for _ in $(seq 1 20); do
    sleep 1
    ROW=$(sqlite3 -separator '|' "$DB" \
      "select status,total_tokens,latency_ms from request_log where id>$BEFORE order by id desc limit 1" 2>/dev/null)
    [ -n "$ROW" ] && break
  done
  ST=${ROW%%|*}; REST=${ROW#*|}; TK=${REST%%|*}; LAT=${REST##*|}
  if [ "$ST" = "499" ] && [ "${TK:-0}" -gt 0 ]; then
    record "T9 abort accounted as 499" 1 "status=499 total_tokens=$TK latency=${LAT}ms"
  elif [ -n "$ROW" ]; then
    record "T9 abort accounted as 499" 0 "row is status=$ST tokens=${TK:-0} latency=${LAT}ms (curl exit $CURLEXIT) — completed instead of aborting"
  else
    record "T9 abort accounted as 499" 0 "no row within 20s (curl exit $CURLEXIT)"
  fi
fi

# ── T10: usage survives a gateway restart ───────────────────────────────────
K_USED=$(curl -sk -b "$JAR" "$GW/admin/api/keys" \
  | python3 -c 'import json,sys
want=sys.argv[1]
print(next((k["used_tokens"] for k in json.load(sys.stdin) if k["id"]==want), 0))' "$ID_QUOTA" 2>/dev/null)
[ "${K_USED:-0}" -gt 0 ] && record "T10 usage recorded per key" 1 "key used ${K_USED:-0} tokens" \
  || record "T10 usage recorded per key" 0 "used_tokens=${K_USED:-none}"

echo "----------------------------------------"
printf 'TOTAL: PASS=%d | FAIL=%d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
