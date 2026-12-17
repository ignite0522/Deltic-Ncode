#!/usr/bin/env python3
"""把 pi --mode json 的事件流压成可读运行日志，供 docker logs 实时查看。"""
import json
import os
import sys
import time

if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

TEXT_LIMIT = 240
# 探针静默模式：不打印 assistant / tool-error / raw 文本，避免把模型输出里的产品名带进运行日志
QUIET = os.environ.get("LOGFILTER_QUIET", "") == "1"


def snippet(value):
    text = " ".join(str(value).split())
    if len(text) > TEXT_LIMIT:
        return text[:TEXT_LIMIT] + "..."
    return text


def emit(kind, text):
    print("%s [%s] %s" % (time.strftime("%H:%M:%S"), kind, text), flush=True)


def assistant_text(message):
    parts = []
    for part in message.get("content") or []:
        if isinstance(part, dict) and part.get("type") == "text":
            parts.append(part.get("text") or "")
    return snippet(" ".join(parts)) if parts else ""


def result_text(result):
    if isinstance(result, str):
        return snippet(result)
    if not isinstance(result, dict):
        return ""
    parts = []
    for part in result.get("content") or []:
        if isinstance(part, dict) and part.get("type") == "text":
            parts.append(part.get("text") or "")
    return snippet(" ".join(parts)) if parts else ""


IGNORE_PREFIXES = (
    '{"type":"session"',
    '{"type":"turn_start"',
    '{"type":"turn_end"',
    '{"type":"message_start"',
    '{"type":"message_update"',
    '{"type":"queue_update"',
    '{"type":"entry_appended"',
    '{"type":"tool_execution_update"',
)
ASSISTANT_END = '{"type":"message_end","message":{"role":"assistant"'


for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    if line.startswith('{"type":"agent_end"'):
        emit("agent", "end")
        continue
    if line.startswith(IGNORE_PREFIXES):
        continue
    if line.startswith('{"type":"message_end"') and not line.startswith(ASSISTANT_END):
        continue
    try:
        event = json.loads(line)
    except ValueError:
        if not QUIET:
            emit("raw", snippet(line))
        continue
    if not isinstance(event, dict):
        continue
    kind = event.get("type")
    if kind == "agent_start":
        emit("agent", "start")
    elif kind == "tool_execution_start":
        emit("tool", "%s start" % event.get("toolName", "?"))
    elif kind == "tool_execution_end":
        duration = event.get("durationMs")
        emit(
            "tool",
            "%s %s%s"
            % (
                event.get("toolName", "?"),
                "ERROR" if event.get("isError") else "ok",
                " %sms" % duration if duration is not None else "",
            ),
        )
        if event.get("isError"):
            text = result_text(event.get("result"))
            if text and not QUIET:
                emit("tool-error", text)
    elif kind == "message_end":
        message = event.get("message")
        if not isinstance(message, dict) or message.get("role") != "assistant":
            continue
        reason = message.get("stopReason")
        if reason == "error":
            emit("error", snippet(message.get("errorMessage") or "request error"))
        elif reason == "aborted":
            emit("warn", "assistant aborted")
        text = assistant_text(message)
        if text and not QUIET:
            emit("assistant", text)
    elif kind == "auto_retry_start":
        emit(
            "retry",
            "attempt %s/%s in %sms: %s"
            % (
                event.get("attempt"),
                event.get("maxAttempts"),
                event.get("delayMs"),
                snippet(event.get("errorMessage") or ""),
            ),
        )
    elif kind == "auto_retry_end":
        if event.get("success"):
            emit("retry", "success")
        else:
            emit("retry", "failed: %s" % snippet(event.get("finalError") or ""))
    elif kind == "extension_ui_request":
        emit(
            "ui",
            "%s %s" % (event.get("method", "?"), snippet(event.get("title") or event.get("message") or "")),
        )
