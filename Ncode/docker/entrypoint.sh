#!/bin/sh
# Ncode TSec 托管模式入口：
# 1. 用环境变量生成 models.json（密钥不进镜像）
# 2. 看门狗循环拉起主 agent headless 长跑，直到 agent 写 /app/DONE
#    无轮次上限——平台到点销毁容器即终点；agent 秒退（模型停/网关抖动）会退避 60s 后自动接力。
set -u

APP=/app
KEY="${DEEPSEEK_API_KEY:-}"
# 默认直连 DeepSeek 官方端点；托管平台传 LLM_BASE_URL 覆盖为平台网关
BASE="${LLM_BASE_URL:-https://api.deepseek.com/v1}"

if [ -z "$KEY" ]; then
    echo "[entrypoint] 缺少 DEEPSEEK_API_KEY 环境变量（在平台运行时环境变量里配置）" >&2
    exit 1
fi

sed -e "s|__API_KEY__|$KEY|" -e "s|__BASE_URL__|$BASE|" \
    "$APP/agent/models.json.tmpl" > "$APP/agent/models.json"
echo "[entrypoint] models.json 已生成 baseUrl=$BASE"

# 构建可追溯：打包时写入的源码/二进制/提示词 sha256 清单，启动打一行供部署日志核对
[ -f "$APP/BUILD-INFO" ] && echo "[entrypoint] BUILD-INFO: $(tr '\n' ' ' < "$APP/BUILD-INFO")"

# worker 后端运行时注入：NCODE_WORKER_BACKEND=pi|claude 覆盖镜像内置默认；未设则用镜像打包时的固化值
if [ -n "${NCODE_WORKER_BACKEND:-}" ]; then
    case "$NCODE_WORKER_BACKEND" in
        pi|claude)
            python3 - "$APP/ncode.config.json" "$NCODE_WORKER_BACKEND" <<'PYCFG'
import json, os, sys
p, backend = sys.argv[1], sys.argv[2]
if os.path.exists(p):
    try:
        cfg = json.load(open(p, encoding="utf-8"))
    except Exception:
        print("[entrypoint] ncode.config.json 已存在但解析失败，保持原文件不改后端", file=sys.stderr)
        sys.exit(1)
else:
    cfg = {}
cfg.setdefault("workers", {})["backend"] = backend
tmp = p + ".tmp." + str(os.getpid())
with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
    fh.write(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n")
os.replace(tmp, p)
PYCFG
            if [ $? -eq 0 ]; then
                echo "[entrypoint] worker 后端（env 注入，合并写入）：$NCODE_WORKER_BACKEND"
            else
                echo "[entrypoint] NCODE_WORKER_BACKEND 写入失败，保持镜像默认" >&2
            fi
            ;;
        *) echo "[entrypoint] NCODE_WORKER_BACKEND 值无效（$NCODE_WORKER_BACKEND），保持镜像默认" ;;
    esac
fi

# Claude worker 复用主代理凭据与模型：Anthropic 兼容端点 = base 的 /v1 换成 /anthropic
case "$BASE" in
    */v1) ANTHROPIC_BASE_URL="${ANTHROPIC_BASE_URL:-${BASE%/v1}/anthropic}" ;;
    *) ANTHROPIC_BASE_URL="${ANTHROPIC_BASE_URL:-$BASE}" ;;
esac
ANTHROPIC_AUTH_TOKEN="${ANTHROPIC_AUTH_TOKEN:-$KEY}"
MODEL_ID="$(python3 -c 'import json; print(json.load(open("/app/agent/settings.json")).get("defaultModel", "deepseek-flash"))' 2>/dev/null || echo deepseek-flash)"
ANTHROPIC_MODEL="${ANTHROPIC_MODEL:-$MODEL_ID}"
ANTHROPIC_SMALL_FAST_MODEL="${ANTHROPIC_SMALL_FAST_MODEL:-$MODEL_ID}"
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_MODEL ANTHROPIC_SMALL_FAST_MODEL CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
echo "[entrypoint] Claude worker 凭据：base=$ANTHROPIC_BASE_URL model=$ANTHROPIC_MODEL"

rm -f "$APP/DONE"

# 提示词来源：平台 env 注入 > 镜像内置 platform_prompt.md
# 本地联测可传 VPN_PRECHECK_URL 替换提示词里的预检地址（生产不设，保持原文）
INJ=""
for v in BENCHMARK_PROMPT BENCHMARK_TASK BENCHMARK_TASK_PROMPT BENCHMARK_INJECTION BENCHMARK_CONTEXT \
         TASK_PROMPT AGENT_PROMPT INJECTED_PROMPT TASK_DESCRIPTION AGENT_TASK; do
    val=$(printenv "$v" 2>/dev/null || true)
    if [ -n "$val" ]; then
        INJ="$val"
        echo "[entrypoint] 检测到平台注入提示词：$v（${#val} 字符）"
        break
    fi
done
if [ -z "$INJ" ]; then
    INJ="$(cat "$APP/platform_prompt.md")"
    echo "[entrypoint] 使用镜像内置平台提示词（$(wc -c < "$APP/platform_prompt.md") 字节）"
fi
# 平台提示词头部自定义注入：PLATFORM_PROMPT_HEAD 内容插到最终提示词最前——
# 轮次目标/调度策略等易变文本走环境变量，免改文案重走打包流程
if [ -n "${PLATFORM_PROMPT_HEAD:-}" ]; then
    INJ="$(printf '%s\n\n%s' "$PLATFORM_PROMPT_HEAD" "$INJ")"
    echo "[entrypoint] 平台提示词头部注入：${#PLATFORM_PROMPT_HEAD} 字符"
fi
if [ -n "${VPN_PRECHECK_URL:-}" ]; then
    INJ=$(printf '%s' "$INJ" | sed "s|http://10\.0\.100\.58|$VPN_PRECHECK_URL|g")
    echo "[entrypoint] VPN 预检地址已替换为 $VPN_PRECHECK_URL"
fi
DISC="

——补充纪律（Ncode，务必遵守）：按 AGENTS.md 与上述平台流程执行；非首次先 findings_query/brief_read 恢复进度再继续；若所有资产已完成（无未完成资产），或平台明确返回任务已结束（task_not_found 且 message 不含 token/认证字样，或平台截止提示；invalid_state 按平台提示词分类，只有明确说明任务结束才算）：bash 写 /app/DONE 后正常收工，不要继续派发。token/认证错误、VPN 预检未通过、资源不可用等情形不要写 /app/DONE——报告后等待环境修复或下一轮接力。"
PROMPT="$INJ$DISC"

# 首轮日志打 env 变量名（值不打印），供从平台部署日志确认真实注入机制
echo "[entrypoint] env keys: $(python3 -c 'import os; print(" ".join(sorted(os.environ)))')"

# 平台规则：VPN 预检不通过不得进入跑分流程。entrypoint 机械把关——预检不通就不拉起 agent（不耗 LLM），
# 60s 后重查，VPN 恢复自动继续。本地联测可用 VPN_PRECHECK_URL 覆盖预检地址。
PRECHECK="${VPN_PRECHECK_URL:-http://10.0.100.58}"
vpn_ok() {
    curl -s -m 8 "$PRECHECK" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"ok"'
}
echo "[entrypoint] VPN 预检把关地址：$PRECHECK"

cd "$APP"
i=0
while :; do
    i=$((i + 1))
    echo "[entrypoint] 第 $i 轮接力 $(date '+%F %T')"
    [ -f "$APP/DONE" ] && break
    if ! vpn_ok; then
        echo "[entrypoint] VPN 预检未通过（$PRECHECK），本轮不拉起，60s 后重试"
        sleep 60
        continue
    fi
    t0=$(date +%s)
    ./pi --mode json --session-id tsec-main -p "$PROMPT" 2>&1 | python3 -u /app/logfilter.py || true
    [ -f "$APP/DONE" ] && break
    el=$(( $(date +%s) - t0 ))
    if [ "$el" -lt 30 ]; then
        echo "[entrypoint] agent 仅运行 ${el}s，疑似异常退出，退避 60s 后接力"
        sleep 60
    else
        sleep 5
    fi
done
echo "[entrypoint] 评测结束（共 $i 轮）"
