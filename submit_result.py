#!/usr/bin/env python3
"""Submit CTFy result.json to the platform's debug environment.

The debug environment's FinishDebugEnv API takes the three output files
base64-encoded in JSON:
  POST /v1/runs/{run_id}/attempts/{attempt_id}/debug:finish
  {"runId":..., "attemptId":..., "resultJson": base64, "findingsJson":..., "reportMd":...}

Usage (from workspace or anywhere):
  python3 submit_result.py --workspace <workspace> [--force]
  python3 submit_result.py --run-id <id> --attempt-id <id> --result-file result.json

Environment: CTFY_URL / CTFY_TOKEN (falls back to ~/.config/ctfy/env).
Network requests bypass system proxies (the platform is direct-access).
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path


def load_env() -> tuple[str, str]:
    base = os.environ.get("CTFY_URL", "https://v2.ctfy.io").rstrip("/")
    token = os.environ.get("CTFY_TOKEN", "")
    if not token:
        try:
            for line in (Path.home() / ".config/ctfy/env").read_text().splitlines():
                line = line.strip()
                if line.startswith("CTFY_URL=") and not os.environ.get("CTFY_URL"):
                    base = line.split("=", 1)[1].strip().rstrip("/")
                elif line.startswith("CTFY_TOKEN="):
                    token = line.split("=", 1)[1].strip()
        except OSError:
            pass
    if not token:
        raise SystemExit("CTFY_TOKEN is not set and ~/.config/ctfy/env has no token")
    return base, token


def load_run_info(workspace: Path, run_id: str | None, attempt_id: str | None):
    if run_id and attempt_id:
        return run_id, attempt_id
    p = workspace / "ctfy_run.json"
    if p.exists():
        try:
            d = json.loads(p.read_text())
            run_id = run_id or d.get("runId") or d.get("run_id")
            attempt_id = attempt_id or d.get("attemptId") or d.get("attempt_id")
        except (OSError, json.JSONDecodeError):
            pass
    run_id = run_id or os.environ.get("CTFY_RUN_ID")
    attempt_id = attempt_id or os.environ.get("CTFY_ATTEMPT_ID")
    if not run_id or not attempt_id:
        raise SystemExit(
            "missing run id / attempt id: provide --run-id/--attempt-id or ctfy_run.json in workspace"
        )
    return run_id, attempt_id


def b64file(path: Path | None) -> str | None:
    if not path or not path.is_file():
        return None
    return base64.b64encode(path.read_bytes()).decode("ascii")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--workspace", default=".")
    ap.add_argument("--run-id")
    ap.add_argument("--attempt-id")
    ap.add_argument("--result-file")
    ap.add_argument("--findings-file")
    ap.add_argument("--report-file")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--allow-empty", action="store_true")
    args = ap.parse_args()

    ws = Path(args.workspace).resolve()
    run_id, attempt_id = load_run_info(ws, args.run_id, args.attempt_id)
    result_path = Path(args.result_file).resolve() if args.result_file else ws / "result.json"
    if not result_path.is_file():
        raise SystemExit(f"result file not found: {result_path}")
    try:
        result = json.loads(result_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        raise SystemExit(f"result.json is not valid JSON: {e}")
    # CTFy expects a flat mapping {"q1":"...","q2":"..."}; accept the old
    # {"answers": {...}} wrapper for compatibility.
    if isinstance(result, dict) and isinstance(result.get("answers"), dict):
        result = result["answers"]
    # Do not submit an all-empty result: calling debug:finish closes the
    # challenge environment, killing any remaining chance to keep working.
    if isinstance(result, dict) and result and all(
        (str(v).strip() == "" if v is not None else True) for v in result.values()
    ) and not args.allow_empty:
        print("result.json answers are all empty; refusing to submit (use --allow-empty to force)")
        return 1

    marker = ws / ".submitted"
    if marker.exists() and not args.force:
        print(f"already submitted: {marker.read_text(errors='replace').strip()}")
        return 0

    findings_path = Path(args.findings_file) if args.findings_file else ws / "findings.json"
    report_path = Path(args.report_file) if args.report_file else ws / "report.md"

    body = {
        "runId": run_id,
        "attemptId": attempt_id,
        "resultJson": base64.b64encode(
            json.dumps(result, ensure_ascii=False).encode("utf-8")
        ).decode("ascii"),
    }
    f_b64 = b64file(findings_path)
    r_b64 = b64file(report_path)
    if f_b64:
        body["findingsJson"] = f_b64
    if r_b64:
        body["reportMd"] = r_b64

    base, token = load_env()
    url = f"{base}/v1/runs/{run_id}/attempts/{attempt_id}/debug:finish"
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        method="POST",
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=120) as resp:
            raw = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        raise SystemExit(f"submit failed: HTTP {e.code}: {raw[:1000]}")

    try:
        out = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError:
        print(raw[:1000])
        out = {}

    attempt = out.get("attempt") or out
    summary = {
        "status": attempt.get("status"),
        "answers": attempt.get("answers"),
        "breakdown": attempt.get("breakdown"),
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    marker.write_text(
        json.dumps({"runId": run_id, "attemptId": attempt_id, "result": result,
                    "status": attempt.get("status")}, ensure_ascii=False) + "\n"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
