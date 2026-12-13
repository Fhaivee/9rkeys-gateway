#!/usr/bin/env bash
# Fase 3 verification: per-key model whitelist, fixed-abort, fixed-race, retention
set -uo pipefail
BASE="https://127.0.0.1:9443"; C="curl -sk"
cd "$(dirname "$0")/.."
PW=$(grep '^ADMIN_PASS=' .env | cut -d= -f2)
JAR=/tmp/gw-f3.jar; rm -f $JAR
$C -c $JAR -X POST "$BASE/admin/login" -H 'Content-Type: application/json' -d "{\"user\":\"admin\",\"pass\":\"$PW\"}" -o /dev/null
mint(){ $C -b $JAR -X POST "$BASE/admin/api/keys" -H 'Content-Type: application/json' -d "$1" | python3 -c 'import json,sys;print(json.load(sys.stdin)["key"])'; }

ONE="commandcode/deepseek/deepseek-v4.1-flash"
echo "=== V1: key restricted to exactly 1 model"
K1=$(mint "{\"name\":\"f3-one\",\"quota_tokens\":500000,\"allowed_models\":[\"$ONE\"]}")
echo "-- GET /v1/models must show ONLY that model:"
$C "$BASE/v1/models" -H "Authorization: Bearer $K1" | python3 -c '
import json,sys; d=json.load(sys.stdin); ids=[m["id"] for m in d["data"]]
print("   count:",len(ids)); [print("   -",i) for i in ids]
print("   PASS" if ids==["commandcode/deepseek/deepseek-v4.1-flash"] else "   FAIL")'
echo "-- request to the allowed model:"
$C -m 60 -o /dev/null -w "   %{http_code} (expect 200)\n" -X POST "$BASE/v1/chat/completions" -H "Authorization: Bearer $K1" -H 'Content-Type: application/json' -d "{\"model\":\"$ONE\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"max_tokens\":5}"
echo "-- request to a different (master-allowed) model:"
$C -m 30 -X POST "$BASE/v1/chat/completions" -H "Authorization: Bearer $K1" -H 'Content-Type: application/json' -d '{"model":"commandcode/zai-org/GLM-5.3","messages":[{"role":"user","content":"hi"}],"max_tokens":5}' -w "\n   HTTP %{http_code} (expect 403)\n"

echo
echo "=== V2: GET /v1/models ceiling (master key has 5; cmc aliases must be gone)"
KUID=$(curl -sk -b $JAR -X POST "$BASE/admin/api/keys" -H 'Content-Type: application/json' -d '{"name":"f3-unrestricted","quota_tokens":500000}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
KU=$(sqlite3 data/gateway.db "select key_prefix from api_keys where id='$KUID'")   # placeholder, real key re-minted below
KURESP=$(curl -sk -b $JAR -X POST "$BASE/admin/api/keys" -H 'Content-Type: application/json' -d '{"name":"f3-abortkey","quota_tokens":500000}')
KU=$(echo "$KURESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["key"])')
KUID=$(echo "$KURESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
$C "$BASE/v1/models" -H "Authorization: Bearer $KU" | python3 -c '
import json,sys; ids=[m["id"] for m in json.load(sys.stdin)["data"]]
print("   count:",len(ids)); [print("   -",i) for i in ids]
bad=[i for i in ids if not i.startswith("commandcode/")]
print("   PASS (5 exactly, no aliases)" if len(ids)==5 and not bad else "   FAIL")'

echo
echo "=== V3: mid-stream abort now records tokens (was 0)"
B=$(sqlite3 data/gateway.db "select coalesce(sum(total_tokens),0) from usage_daily where key_id='$KUID'")
$C -N -m 3 -X POST "$BASE/v1/chat/completions" -H "Authorization: Bearer $KU" -H 'Content-Type: application/json' -d "{\"model\":\"$ONE\",\"messages\":[{\"role\":\"user\",\"content\":\"write 500 words about mountains\"}],\"max_tokens\":800,\"stream\":true}" >/dev/null 2>&1
sleep 2
A=$(sqlite3 data/gateway.db "select coalesce(sum(total_tokens),0) from usage_daily where key_id='$KUID'")
echo "   tokens before=$B after=$A delta=$((A-B))"
[ $((A-B)) -gt 0 ] && echo "   PASS (aborted stream accounted)" || echo "   FAIL (still 0)"
sqlite3 -header -column data/gateway.db "select status,input_tokens,output_tokens,total_tokens,substr(error,1,42) err from request_log where status=499 order by id desc limit 1"

echo
echo "=== V4: parallel race on a 1000-token key (was 38x over)"
KR=$(mint '{"name":"f3-race","quota_tokens":1000,"quota_period":"lifetime","rpm":100}')
python3 - "$KR" "$ONE" <<'PY'
import json,sys,urllib.request,ssl,concurrent.futures as cf
key,model=sys.argv[1],sys.argv[2]
ctx=ssl.create_default_context();ctx.check_hostname=False;ctx.verify_mode=ssl.CERT_NONE
def one(_):
    req=urllib.request.Request("https://127.0.0.1:9443/v1/chat/completions",
        data=json.dumps({"model":model,"messages":[{"role":"user","content":"hi"}],"max_tokens":5}).encode(),
        headers={"Authorization":"Bearer "+key,"Content-Type":"application/json"},method="POST")
    try:
        with urllib.request.urlopen(req,timeout=90,context=ctx) as r: return r.status
    except Exception as e: return getattr(e,"code",str(e)[:12])
with cf.ThreadPoolExecutor(5) as ex: codes=list(ex.map(one,range(5)))
print("   codes:",codes)
print("   PASS (some 429)" if 429 in codes else "   FAIL (all passed gate)")
PY
sqlite3 data/gateway.db "select '   used='||coalesce(sum(total_tokens),0)||' / 1000' from usage_daily u join api_keys k on k.id=u.key_id where k.name='f3-race'"

echo
echo "=== V5: /health no longer leaks internals"
$C "$BASE/health" -w "\n   HTTP %{http_code}\n"

echo
echo "=== V6: retention job"
sqlite3 data/gateway.db "insert into request_log (key_id,ts,model,stream,status,total_tokens) values (null, datetime('now','-120 days'), 'old-row', 0, 200, 1)"
echo "   rows older than 90d before: $(sqlite3 data/gateway.db "select count(*) from request_log where ts < datetime('now','-90 days')")"
docker compose restart gateway >/dev/null 2>&1; sleep 7
echo "   rows older than 90d after restart: $(sqlite3 data/gateway.db "select count(*) from request_log where ts < datetime('now','-90 days')")"
docker logs 9rkeys-gateway 2>&1 | grep retention | tail -2
