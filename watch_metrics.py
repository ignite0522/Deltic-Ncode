#!/usr/bin/env python3
"""Watch one Ncode local run: record start, wait for end, write metrics and submit.

Typical use (from run-local.sh or manually):
  python3 watch_metrics.py --run-id RUN --challenge ORG/NAME \
      --workspace WS --session-dir SESS --pid 12345 [--submit]

Start is recorded as soon as this script starts (or --start-epoch is taken from
the workspace's .start_epoch if present). It waits until the main Ncode process
exits (or result.json is written and the process is gone), then:
  1. runs metrics.py logic (duration + token totals from pi session JSONL)
  2. writes <workspace>/metrics-<run>.json and run-local/report-<run>.md
  3. if --submit and result.json exists and .submitted is absent:
       runs submit_result.py --workspace WS
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import metrics as metrics_mod  # noqa: E402


def pid_alive(pid: int | None) -> bool:
    if not pid:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def write_report(doc: dict, workspace: Path, challenge: str, submitted: str | None) -> Path:
    tokens = doc.get("tokens") or {}
    lines = [
        "# Deltic-Ncode run report\n",
        f"- run_id: {doc.get('run_id')}\n",
        f"- challenge: {challenge or doc.get('challenge')}\n",
        f"- duration: {doc.get('duration_seconds')}s ({doc.get('duration_minutes')} min)\n",
        f"- model calls: {tokens.get('calls')}\n",
        f"- input tokens: {tokens.get('input_tokens')}\n",
        f"- output tokens: {tokens.get('output_tokens')}\n",
        f"- cache read tokens: {tokens.get('cache_read_tokens')}\n",
        f"- total tokens: {tokens.get('total_tokens')}\n",
        f"- cost_usd: {tokens.get('cost_usd')}\n",
        f"- result.json written: {doc.get('result_written')}\n",
        f"- result: `{json.dumps(doc.get('result'), ensure_ascii=False)}`\n",
        f"- submitted: {submitted or 'no'}\n",
    ]
    out = workspace / f"report-{doc.get('run_id')}.md"
    out.write_text("".join(lines), encoding="utf-8")
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-id", required=True)
    ap.add_argument("--challenge", default="")
    ap.add_argument("--workspace", required=True)
    ap.add_argument("--session-dir", required=True)
    ap.add_argument("--pid", type=int)
    ap.add_argument("--start-epoch", type=float)
    ap.add_argument("--interval", type=float, default=5.0)
    ap.add_argument("--submit", action="store_true")
    ap.add_argument("--max-wait-hours", type=float, default=6.0)
    args = ap.parse_args()

    ws = Path(args.workspace).resolve()
    ws.mkdir(parents=True, exist_ok=True)
    start_file = ws / ".start_epoch"
    if args.start_epoch is not None:
        start_epoch = args.start_epoch
    elif start_file.exists():
        try:
            start_epoch = float(start_file.read_text().strip())
        except ValueError:
            start_epoch = time.time()
    else:
        start_epoch = time.time()
        start_file.write_text(str(start_epoch))

    deadline = time.time() + args.max_wait_hours * 3600
    # Wait for the agent process to finish. If no pid was given, finish when result.json appears.
    while time.time() < deadline:
        if args.pid:
            if not pid_alive(args.pid):
                break
        else:
            if (ws / "result.json").exists():
                break
        time.sleep(args.interval)

    end_epoch = time.time()
    result_path = ws / "result.json"
    if result_path.exists():
        try:
            # end at the moment the answer file was written, when available
            end_epoch = min(end_epoch, max(start_epoch, result_path.stat().st_mtime))
        except OSError:
            pass

    doc = metrics_mod.snapshot(
        args.run_id, args.challenge, Path(args.session_dir),
        start_epoch, end_epoch, result_path,
        ws / f"metrics-{args.run_id}.json",
    )

    submitted = None
    marker = ws / ".submitted"
    if args.submit and result_path.exists() and not marker.exists():
        try:
            p = subprocess.run(
                [sys.executable, str(ROOT / "submit_result.py"), "--workspace", str(ws)],
                capture_output=True, text=True, timeout=180,
            )
            submitted = "yes" if p.returncode == 0 else f"failed: {(p.stderr or p.stdout)[:200]}"
        except Exception as e:  # noqa: BLE001
            submitted = f"failed: {e}"
    elif marker.exists():
        submitted = "already"

    report = write_report(doc, ws, args.challenge, submitted)
    print(f"metrics: {ws / ('metrics-' + args.run_id + '.json')}")
    print(f"report: {report}")
    print(f"duration_s={doc['duration_seconds']} total_tokens={doc['tokens']['total_tokens']} "
          f"calls={doc['tokens']['calls']} submitted={submitted}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
