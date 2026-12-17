#!/bin/sh
# Ncode on CTFy — one-shot agent entrypoint.
# Contract: /workspace/{TASK.md,task.json,DEADLINE} → attack → /workspace/result.json
set -u
APP=/app
WS=/workspace

# ── 1. LLM 配置:env 生成 agent/models.json(glm 网关,anthropic-messages)──
KEY="${DEEPSEEK_API_KEY:-}"
BASE="${LLM_BASE_URL:-https://api-gateway.glm.ai}"
MODEL="${LLM_MODEL:-deepseek-v4-1-flash-261017}"
if [ -z "$KEY" ]; then
    echo "[entrypoint] missing DEEPSEEK_API_KEY" >&2
    exit 1
fi
node -e '
const fs = require("fs");
const [path, key, base, model] = process.argv.slice(1);
const cfg = {
  providers: {
    "deepseek-gateway": {
      name: "DeepSeek",
      baseUrl: base,
      api: "anthropic-messages",
      apiKey: key,
      models: [{
        id: model, name: "DeepSeek V4.1 Flash", reasoning: true,
        input: ["text", "image"], contextWindow: 1000000, maxTokens: 384000,
        thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", max: "max" },
      }],
    },
  },
};
fs.writeFileSync(path, JSON.stringify(cfg, null, 1));
' "$APP/agent/models.json" "$KEY" "$BASE" "$MODEL"
echo "[entrypoint] models.json → $BASE ($MODEL)"

# ── 2. 项目配置进工作区(projectDir=cwd 的约定)──
cp "$APP/ncode.config.json" "$WS/ncode.config.json" 2>/dev/null || true
mkdir -p "$WS"

# ── 3. 组装提示词:TASK.md(平台任务)+ Ncode 纪律 ──
PROMPT="$(cat "$WS/TASK.md")

——补充执行纪律（Ncode，务必遵守）——
$(cat "$APP/ctfy-discipline.md")"

# ── 4. 跑主 agent(自然收尾;平台 DEADLINE 兜底;安全墙 6h)──
cd "$WS"
echo "[entrypoint] start $(date -u +%FT%TZ)"
timeout 21600 /app/pi --mode json --session-id ctfy-main -p "$PROMPT" 2>&1 | tee /workspace/pi-run.log || true

# ── 5. 兜底:agent 忘了写 result.json 时,从运行日志收割 FLAG ──
if [ ! -f "$WS/result.json" ]; then
    echo "[entrypoint] result.json missing — harvesting from log"
    FLAG=$(grep -ohE 'FLAG\{[0-9a-fA-F]{32}\}' /workspace/pi-run.log 2>/dev/null | head -1)
    if [ -n "$FLAG" ]; then
        node -e '
const fs = require("fs");
const task = JSON.parse(fs.readFileSync("/workspace/task.json", "utf8"));
const answers = {};
for (const q of task.questions || []) answers[q.id] = "";
const first = Object.keys(answers)[0];
if (first) answers[first] = process.argv[1];
fs.writeFileSync("/workspace/result.json", JSON.stringify({ answers }, null, 1));
' "$FLAG"
        echo "[entrypoint] fallback result.json written with $FLAG"
    else
        echo "[entrypoint] no flag found either"
    fi
fi
echo "[entrypoint] done $(date -u +%FT%TZ)"
