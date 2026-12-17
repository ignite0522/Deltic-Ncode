#!/usr/bin/env python3
"""Collect per-challenge Ncode runtime metrics.

Token accounting comes from pi session JSONL files: every assistant message
carries one `usage` block (input, output, cacheRead, cacheWrite, totalTokens,
cost). Walls time is measured from the moment the Ncode process starts to the
moment it exits (or result.json is written), not from platform env creation.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path


def _usage_of(msg: dict) -> dict | None:
    if msg.get("role") != "assistant":
        return None
    u = msg.get("usage")
    return u if isinstance(u, dict) else None


def collect_tokens(session_files: list[Path]) -> dict:
    total = {
        "calls": 0,
        "input_tokens": 0,
        "output_tokens": 0,
        "cache_read_tokens": 0,
        "cache_write_tokens": 0,
        "total_tokens": 0,
        "cost_usd": 0.0,
    }
    by_session = []
    for path in session_files:
        s = {"file": path.name, "calls": 0, "input_tokens": 0,
             "output_tokens": 0, "cache_read_tokens": 0,
             "cache_write_tokens": 0, "total_tokens": 0, "cost_usd": 0.0}
        try:
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        for line in lines:
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            u = _usage_of(obj.get("message") or {})
            if not u:
                continue
            inp = int(u.get("input", 0) or 0)
            out = int(u.get("output", 0) or 0)
            cr = int(u.get("cacheRead", 0) or 0)
            cw = int(u.get("cacheWrite", 0) or 0)
            tot = int(u.get("totalTokens", inp + out + cr + cw) or 0)
            cost = float(((u.get("cost") or {}).get("total", 0)) or 0)
            for d in (s, total):
                d["calls"] += 1
                d["input_tokens"] += inp
                d["output_tokens"] += out
                d["cache_read_tokens"] += cr
                d["cache_write_tokens"] += cw
                d["total_tokens"] += tot
                d["cost_usd"] += cost
        if s["calls"]:
            by_session.append(s)
    total["cost_usd"] = round(total["cost_usd"], 6)
    for s in by_session:
        s["cost_usd"] = round(s["cost_usd"], 6)
    total["by_session"] = by_session
    return total


def collect(session_dir: Path, since_epoch: float | None = None,
            until_epoch: float | None = None) -> list[Path]:
    files = []
    if not session_dir.is_dir():
        return files
    for p in sorted(session_dir.glob("*.jsonl")):
        try:
            m = p.stat().st_mtime
        except OSError:
            continue
        if since_epoch is not None and m < since_epoch - 5:
            continue
        if until_epoch is not None and m > until_epoch + 5:
            continue
        files.append(p)
    return files


def snapshot(run_id: str, challenge: str, session_dir: Path,
             start_epoch: float, end_epoch: float,
             result_path: Path | None = None,
             output: Path | None = None) -> dict:
    files = collect(session_dir, start_epoch, end_epoch)
    tokens = collect_tokens(files)
    duration = max(0.0, end_epoch - start_epoch)
    result = None
    if result_path and result_path.exists():
        try:
            result = json.loads(result_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            result = None
    doc = {
        "run_id": run_id,
        "challenge": challenge,
        "started_at_epoch": start_epoch,
        "ended_at_epoch": end_epoch,
        "duration_seconds": round(duration, 2),
        "duration_minutes": round(duration / 60, 2),
        "tokens": tokens,
        "result_written": result is not None,
        "result": result,
        "recorded_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    if output:
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n")
        output.chmod(0o600)
    return doc


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-id", required=True)
    ap.add_argument("--challenge", default="")
    ap.add_argument("--session-dir", required=True)
    ap.add_argument("--start-epoch", type=float, required=True)
    ap.add_argument("--end-epoch", type=float, default=None)
    ap.add_argument("--result-file", default=None)
    ap.add_argument("--output", required=True)
    args = ap.parse_args()
    end = args.end_epoch if args.end_epoch is not None else time.time()
    doc = snapshot(args.run_id, args.challenge, Path(args.session_dir),
                   args.start_epoch, end,
                   Path(args.result_file) if args.result_file else None,
                   Path(args.output))
    print(json.dumps(doc, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
