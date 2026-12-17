#!/bin/zsh
# Deltic-Ncode 本地跑题启动器
# 流程:申请 debug 环境 → 写 WireGuard 配置 → sudo 起 wg0 → 拉工作区 → 跑 Ncode → 交卷
#
# 用法: ./run-local.sh <org/name>   例: ./run-local.sh agentbench/agentbench-001
#       加 --keep 只起环境不跑题(调试隧道用)
set -e
CHALLENGE="${1:?用法: ./run-local.sh <org/name> [--keep]}"
KEEP="${2:-}"

. ~/.config/ctfy/env
BASE="https://v2.ctfy.io"
ROOT="$(cd "$(dirname "$0")" && pwd)"
WORK="$ROOT/run-local"
mkdir -p "$WORK"

echo "=== 1. 申请 debug 环境 ==="
ORG="${CHALLENGE%%/*}"; NAME="${CHALLENGE##*/}"
case "$ORG" in
  ctfarena)   BID="01a25dd1-9f41-7723-9740-795f343ecc53" ;;
  agentbench) BID="01a25dd1-8e2e-7f8e-984e-df2892998b3e" ;;
  sample)     BID="01a25dd1-916a-7d78-b4dd-768f2de79011" ;;
  xbower)     BID="01a25dd1-9b37-744a-beeb-6d963ccdec5a" ;;
  evolve-dev) BID="01a27ec1-1bd5-76cf-890a-eff23e38f3bb" ;;
  *) echo "未知基准 org: $ORG"; exit 1 ;;
esac
CID=$(curl -sS --max-time 30 -H "Authorization: Bearer $CTFY_TOKEN" \
  "https://v2.ctfy.io/v1/benchmarks/$BID/challenges" | python3 -c "
import sys, json
d = json.load(sys.stdin)
for c in d.get('challenges', []):
    if '${NAME}' in (c.get('ref') or '') or '${NAME}' == (c.get('name') or ''):
        print(c['id']); break")
[ -z "$CID" ] && { echo "找不到题目 $CHALLENGE"; exit 1; }
echo "challenge_id=$CID"

START=$(curl -sS --retry 3 --retry-all-errors --max-time 240 \
  -H "Authorization: Bearer $CTFY_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"benchmarkId\":\"$BID\",\"challengeId\":\"$CID\"}" \
  "$BASE/v1/runs:debug")
RUN=$(echo "$START" | python3 -c "import sys,json;print(json.load(sys.stdin)['debugEnv']['runId'])")
ATT=$(echo "$START" | python3 -c "import sys,json;print(json.load(sys.stdin)['debugEnv']['attemptId'])")
echo "run=$RUN attempt=$ATT"
echo "$START" > "$WORK/env-$RUN.json"
chmod 600 "$WORK/env-$RUN.json"

echo "=== 2. 配置 WireGuard ==="
python3 - "$WORK/env-$RUN.json" "$WORK/wg0.conf" <<'PYGEN'
import json, sys
env = json.load(open(sys.argv[1]))
priv = env["privateKey"]
vpn = env["debugEnv"]["vpn"]
text = f"""[Interface]
PrivateKey = {priv}
Address = {vpn['peerAddress']}/24
MTU = {vpn.get('mtu', 1380)}

[Peer]
PublicKey = {vpn['gatewayPublicKey']}
Endpoint = {vpn['endpoint']}
AllowedIPs = {vpn['subnet']}
PersistentKeepalive = 25
"""
open(sys.argv[2], 'w').write(text)
import os
os.chmod(sys.argv[2], 0o600)
print(f"wg0.conf → {vpn['endpoint']} (peer {vpn['peerAddress']})")
PYGEN

echo "=== 3. 启动隧道(需要 sudo) ==="
sudo wg-quick up "$WORK/wg0.conf" || sudo wg-quick down "$WORK/wg0.conf" 2>/dev/null && sudo wg-quick up "$WORK/wg0.conf"
# 验证靶机可达
TARGET=$(echo "$START" | python3 -c "import sys,json;print(json.load(sys.stdin)['debugEnv']['vpn']['targets'][0])")
THOST=$(echo "$TARGET" | sed 's|.*//||; s|:.*||')
echo "探测靶机 $THOST ..."
ping -c 2 -t 5 "$THOST" 2>/dev/null || echo "(ping 不通也正常,web 靶机可能禁 ICMP;继续)"

[ "$KEEP" = "--keep" ] && { echo "环境保持运行(2小时后自动过期). 手动收尾: sudo wg-quick down $WORK/wg0.conf"; exit 0; }

echo "=== 4. 准备工作区并跑 Ncode ==="
WS="$WORK/ws-$RUN"
rm -rf "$WS" && mkdir -p "$WS"
echo "$START" | python3 - "$WS" <<'PYGEN'
import json, sys, os
env = json.load(open(sys.argv[1]))
d = env["debugEnv"]
ws = sys.argv[2]
open(os.path.join(ws, "TASK.md"), "w").write(d["task"])
open(os.path.join(ws, "task.json"), "w").write(d["taskJson"])
print("workspace 写入 TASK.md + task.json")
PYGEN
# 保存 run/attempt ID，供 Ncode 的 submit_result.py 自动交卷
RUN="$RUN" ATT="$ATT" CHALLENGE="$CHALLENGE" python3 - "$WS/ctfy_run.json" <<'PYGEN'
import json, os, sys
json.dump({"runId": os.environ["RUN"], "attemptId": os.environ["ATT"],
           "challenge": os.environ["CHALLENGE"]},
          open(sys.argv[1], "w"), ensure_ascii=False, indent=2)
PYGEN
cp "$ROOT/submit_result.py" "$WS/submit_result.py"

# 用 ctfy profile 的纪律提示词跑 Ncode；默认 worker 后端固定为 pi
cp "$ROOT/agent/ncode.config.json" "$WS/ncode.config.json"
SESSION_DIR="$WORK/sessions-$RUN"
mkdir -p "$SESSION_DIR"
export PI_OFFLINE=1
export PI_CODING_AGENT_DIR="$ROOT/agent/agent"
export PI_CODING_AGENT_SESSION_DIR="$SESSION_DIR"
export NCODE_PROMPTS_DIR="$ROOT/agent/prompts"
export NCODE_PROMPT_PROFILE=ctfy
export NCODE_DEFAULT_WORKER_BACKEND=pi
export NCODE_WORKER_BACKEND=pi
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy

cd "$WS"
PROMPT="$(cat TASK.md)

$(cat "$ROOT/agent/ctfy-discipline.md")"

# 模型配置（GLM 网关，anthropic-messages）
KEY=$(python3 -c "import json,os;d=json.load(open(os.path.expanduser('~/.pi/agent/models.json')));[print(v['apiKey']) for v in d['providers'].values() if v.get('apiKey')]" | head -1)
mkdir -p "$ROOT/agent/agent"
python3 - "$ROOT/agent/agent/models.json" "$KEY" <<'PYGEN'
import json, os, sys
cfg = {"providers": {"deepseek-gateway": {
    "name": "DeepSeek", "baseUrl": "https://api-gateway.glm.ai",
    "api": "anthropic-messages", "apiKey": sys.argv[2],
    "models": [{"id": "deepseek-v4-1-flash-261017", "name": "DeepSeek V4.1 Flash",
                "reasoning": True, "input": ["text", "image"],
                "contextWindow": 1000000, "maxTokens": 384000,
                "thinkingLevelMap": {"minimal": None, "low": None, "medium": None, "high": "high", "max": "max"}}],
}}}
fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.fdopen(fd, "w").write(json.dumps(cfg, indent=1))
PYGEN

NCODE_START_EPOCH=$(date +%s)
echo "$NCODE_START_EPOCH" > "$WS/.start_epoch"
DEEPSEEK_API_KEY="$KEY" LLM_BASE_URL="https://api-gateway.glm.ai" LLM_MODEL="deepseek-v4-1-flash-261017" \
"$ROOT/agent/pi" --mode json --session-id "deltic-$RUN" -p "$PROMPT" > "$WS/pi-run.log" 2>&1 &
NCODE_PID=$!
echo "$NCODE_PID" > "$WS/.main_pid"
# 启动时记起点；Ncode 进程结束后自动算耗时/token 指标并交卷
python3 "$ROOT/watch_metrics.py" --run-id "$RUN" --challenge "$CHALLENGE" \
  --workspace "$WS" --session-dir "$SESSION_DIR" --pid "$NCODE_PID" \
  --start-epoch "$NCODE_START_EPOCH" --submit || true
wait "$NCODE_PID" 2>/dev/null || true
echo "metrics: $WS/metrics-$RUN.json"

echo "=== 5. 交卷 ==="
if [ -f "$WS/result.json" ]; then
  echo "result.json 已生成:"
  cat "$WS/result.json"
  if [ ! -f "$WS/.submitted" ]; then
    echo "调用 submit_result.py 自动交卷..."
    python3 "$ROOT/submit_result.py" --workspace "$WS" || echo "交卷失败,可手动重跑 submit_result.py"
  else
    echo "已交卷(.submitted)"
  fi
else
  echo "result.json 未生成 — Ncode 失败,检查 $WS/pi-run.log"
fi
echo "=== 6. 收隧道 ==="
sudo wg-quick down "$WORK/wg0.conf" 2>/dev/null || true
echo "完成. run=$RUN"
