#!/usr/bin/env bash
# Fase 2 test suite — real commands, real output
set -uo pipefail
BASE="https://127.0.0.1:9443"
C="curl -sk"
cd "$(dirname "$0")/.."   # project root: .env + data/ live here

PW=$(grep '^ADMIN_PASS=' .env | cut -d= -f2)
JAR=/tmp/gw-f2.jar; rm -f $JAR
$C -c $JAR -X POST "$BASE/admin/login" -H 'Content-Type: application/json' \
  -d "{\"user\":\"admin\",\"pass\":\"$PW\"}" -o /dev/null -w "login: %{http_code}\n"

mint() {
  $C -b $JAR -X POST "$BASE/admin/api/keys" -H 'Content-Type: application/json' -d "$1" \
    | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d["key"])'
}

RUN=$(date +%s)
mkpair() {   # <name> <json> -> sets KEY and KID
  local resp; resp=$($C -b $JAR -X POST "$BASE/admin/api/keys" -H 'Content-Type: application/json' -d "$2")
  KEY=$(echo "$resp" | python3 -c 'import json,sys;print(json.load(sys.stdin)["key"])')
  KID=$(echo "$resp" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
}
mkpair test-normal "{\"name\":\"test-normal-$RUN\",\"quota_tokens\":50000,\"quota_period\":\"lifetime\",\"rpm\":120}"
NORMAL=$KEY; NORMAL_ID=$KID
mkpair test-ketat "{\"name\":\"test-ketat-$RUN\",\"quota_tokens\":1000,\"quota_period\":\"lifetime\",\"rpm\":5}"
KETAT=$KEY; KETAT_ID=$KID
echo "minted test-normal=...${NORMAL: -6}  test-ketat=...${KETAT: -6}"

echo
echo "=== T1: GET /v1/models with test-normal"
$C "$BASE/v1/models" -H "Authorization: Bearer $NORMAL" -w "\n  HTTP %{http_code}\n" \
  | python3 -c '
import json,sys
raw=sys.stdin.read(); body=raw.rsplit("\n  HTTP",1)[0]
try:
    d=json.loads(body); ids=[m["id"] for m in d.get("data",[])]
    print(f"  models returned: {len(ids)}")
    for i in ids: print("   -",i)
except Exception as e: print("  parse fail:",e,body[:200])'

echo
echo "=== T2: non-streaming completion -> tokens in SQLite"
MODEL=$($C "$BASE/v1/models" -H "Authorization: Bearer $NORMAL" | python3 -c 'import json,sys;print(json.load(sys.stdin)["data"][0]["id"])')
echo "  using model: $MODEL"
BEFORE=$(sqlite3 data/gateway.db "select coalesce(sum(total_tokens),0) from usage_daily u where u.key_id='$NORMAL_ID'")
$C -m 60 -X POST "$BASE/v1/chat/completions" -H "Authorization: Bearer $NORMAL" -H 'Content-Type: application/json' \
  -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"say hi\"}],\"max_tokens\":10}" \
  -w "\n  HTTP %{http_code}\n" | tail -2
AFTER=$(sqlite3 data/gateway.db "select coalesce(sum(total_tokens),0) from usage_daily u where u.key_id='$NORMAL_ID'")
echo "  tokens before=$BEFORE after=$AFTER delta=$((AFTER-BEFORE))"

echo
echo "=== T3: streaming -> first-chunk latency + spread"
$C -N -m 60 -X POST "$BASE/v1/chat/completions" -H "Authorization: Bearer $NORMAL" -H 'Content-Type: application/json' \
  -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"write 100 words about rain\"}],\"max_tokens\":200,\"stream\":true}" \
  | python3 -c '
import sys,time
t0=time.time(); marks=[]
for line in sys.stdin:
    if line.startswith("data:") and "[DONE]" not in line: marks.append(round(time.time()-t0,3))
if marks:
    print(f"  chunks={len(marks)} first={marks[0]}s spread={round(marks[-1]-marks[0],3)}s")
    print("  VERDICT:", "realtime" if marks[-1]-marks[0] > 0.2 else "SUSPECT buffered")
else: print("  NO CHUNKS")'
BT=$(sqlite3 data/gateway.db "select coalesce(sum(total_tokens),0) from usage_daily u where u.key_id='$NORMAL_ID'")
echo "  tokens now=$BT (delta from non-stream: $((BT-AFTER)))"

echo
echo "=== T4: mid-stream abort after 3s"
AT_BEFORE=$(sqlite3 data/gateway.db "select coalesce(sum(total_tokens),0) from usage_daily u where u.key_id='$NORMAL_ID'")
$C -N -m 3 -X POST "$BASE/v1/chat/completions" -H "Authorization: Bearer $NORMAL" -H 'Content-Type: application/json' \
  -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"write 500 words about mountains\"}],\"max_tokens\":800,\"stream\":true}" -w "  abort http=%{http_code} exit_ok\n" -o /dev/null -s 2>&1 | tail -2
sleep 3
AT_AFTER=$(sqlite3 data/gateway.db "select coalesce(sum(total_tokens),0) from usage_daily u where u.key_id='$NORMAL_ID'")
echo "  tokens before=$AT_BEFORE after=$AT_AFTER delta=$((AT_AFTER-AT_BEFORE))"
echo "  last log row:"; sqlite3 -header -column data/gateway.db "select status,input_tokens,output_tokens,total_tokens,substr(error,1,40) err from request_log order by id desc limit 1"

echo
echo "=== T5: 5 parallel requests on test-ketat (quota 1000, rpm 5)"
python3 - "$KETAT" "$MODEL" <<'PY'
import json,sys,urllib.request,ssl,concurrent.futures as cf
key,model=sys.argv[1],sys.argv[2]
ctx=ssl.create_default_context(); ctx.check_hostname=False; ctx.verify_mode=ssl.CERT_NONE
def one(i):
    req=urllib.request.Request("https://127.0.0.1:9443/v1/chat/completions",
        data=json.dumps({"model":model,"messages":[{"role":"user","content":"hi"}],"max_tokens":8}).encode(),
        headers={"Authorization":"Bearer "+key,"Content-Type":"application/json"},method="POST")
    try:
        with urllib.request.urlopen(req,timeout=60,context=ctx) as r: return r.status
    except Exception as e: return getattr(e,"code",str(e)[:20])
with cf.ThreadPoolExecutor(5) as ex: res=list(ex.map(one,range(5)))
print("  codes:",res)
PY
sqlite3 data/gateway.db "select '  test-ketat used='||coalesce(sum(total_tokens),0)||' / 1000' from usage_daily u where u.key_id='$KETAT_ID'"

echo
echo "=== T6: error sanitization"
echo "-- model outside master-key whitelist:"
$C -X POST "$BASE/v1/chat/completions" -H "Authorization: Bearer $NORMAL" -H 'Content-Type: application/json' \
  -d '{"model":"claude-opus-5-5","messages":[{"role":"user","content":"hi"}],"max_tokens":5}' -w "\n  HTTP %{http_code}\n"
echo "-- garbage model:"
$C -X POST "$BASE/v1/chat/completions" -H "Authorization: Bearer $NORMAL" -H 'Content-Type: application/json' \
  -d '{"model":"model-ngawur-999","messages":[{"role":"user","content":"hi"}],"max_tokens":5}' -w "\n  HTTP %{http_code}\n"
