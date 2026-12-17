"""提取容器内会话时间线：assistant 文本/工具调用摘要。"""
import json
import subprocess
import sys

out = subprocess.run(
    ["docker", "exec", "ncode-sim", "sh", "-c", "find /app/sessions -name '*.jsonl' | head -1"],
    capture_output=True, text=True,
).stdout.strip()
data = subprocess.run(["docker", "exec", "ncode-sim", "cat", out], capture_output=True).stdout.decode("utf-8", "ignore")

for line in data.splitlines():
    try:
        d = json.loads(line)
    except Exception:
        continue
    m = d.get("message") or {}
    role = m.get("role")
    if role == "assistant":
        for c in m.get("content", []):
            if c.get("type") == "text" and c.get("text", "").strip():
                print("A-TEXT:", c["text"][:150].replace("\n", " "))
            elif c.get("type") == "toolCall":
                args = json.dumps(c.get("arguments", {}), ensure_ascii=False)[:180]
                print(f"A-CALL {c.get('name')}: {args}")
    elif role == "toolResult":
        txt = ""
        for c in m.get("content", []):
            if c.get("type") == "text":
                txt = c.get("text", "")
        tn = m.get("toolName")
        flag = " [ERR]" if m.get("isError") else ""
        print(f"   ={tn}{flag}: {txt[:120].replace(chr(10), ' ')}")
