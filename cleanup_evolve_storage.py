#!/usr/bin/env python3
"""Storage retention for the autonomous evolution loops.

Keeps run-local bounded:
  - deletes old per-run workspaces (ws-*) and sessions (sessions-*)
  - archives a tiny summary (result/metrics) into run-local/archived-runs/ first
  - skips active runs (alive .main_pid, lease workspace, or process using it)
  - removes ws-eval-* / sessions-eval-* older than EVAL_KEEP_HOURS
  - optional: removes git worktrees that are already archived (branches/commits
    keep the code), --prune-worktrees
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RUN_LOCAL = ROOT / "run-local"
ARCHIVE = RUN_LOCAL / "archived-runs"
EVALUATE_DB = RUN_LOCAL / "evolve-loop.db"


def pid_alive(pid: int | None) -> bool:
    if not pid:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def active_workspaces() -> set[str]:
    active = set()
    try:
        c = sqlite3.connect(EVALUATE_DB, timeout=10)
        c.row_factory = sqlite3.Row
        for r in c.execute("SELECT workspace,main_pid FROM leases").fetchall():
            if r["workspace"] and (not r["main_pid"] or pid_alive(r["main_pid"])):
                active.add(str(Path(r["workspace"]).resolve()))
        c.close()
    except Exception:
        pass
    for ws in RUN_LOCAL.glob("ws-*"):
        p = ws / ".main_pid"
        try:
            if p.exists() and pid_alive(int(p.read_text().strip())):
                active.add(str(ws.resolve()))
        except Exception:
            pass
    return active


def dir_size(path: Path) -> int:
    total = 0
    for root, dirs, files in os.walk(path):
        for f in files:
            try:
                total += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return total


def archive_run_summary(ws: Path, run: str) -> None:
    ARCHIVE.mkdir(parents=True, exist_ok=True)
    summary = {"run": run, "workspace": ws.name}
    for name in ("result.json", f"metrics-{run}.json", "ctfy_run.json"):
        p = ws / name
        if p.exists():
            try:
                summary[name] = json.loads(p.read_text())
            except Exception:
                summary[name] = p.read_text(errors="replace")[:2000]
    (ARCHIVE / f"{run}.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1))


def cleanup(max_gb: float = 2.0, keep_days: float = 3.0, dry_run: bool = False,
            prune_worktrees: bool = False) -> None:
    active = active_workspaces()
    ws_dirs = sorted([p for p in RUN_LOCAL.glob("ws-*") if p.is_dir()],
                     key=lambda p: p.stat().st_mtime)
    total_bytes = sum(dir_size(p) for p in ws_dirs if str(p.resolve()) not in active)
    cap = int(max_gb * 1024 ** 3)
    cutoff = time.time() - keep_days * 86400
    print(f"active workspaces: {len(active)}; ws dirs: {len(ws_dirs)}; "
          f"inactive total: {total_bytes/1e6:.1f} MB; cap: {max_gb} GB")
    freed = 0
    for ws in ws_dirs:
        if str(ws.resolve()) in active:
            continue
        size = dir_size(ws)
        old = ws.stat().st_mtime < cutoff
        over = total_bytes > cap
        if not (old or over):
            continue
        run = ws.name[3:]
        if dry_run:
            print(f"[dry] would delete {ws.name} ({size/1e6:.1f} MB) old={old} over={over}")
            continue
        archive_run_summary(ws, run)
        shutil.rmtree(ws, ignore_errors=True)
        sess = RUN_LOCAL / f"sessions-{run}"
        if sess.exists():
            shutil.rmtree(sess, ignore_errors=True)
        # also drop old per-run watch logs
        for p in RUN_LOCAL.glob(f"watch-{run}.log"):
            p.unlink(missing_ok=True)
        freed += size
        total_bytes -= size
    # eval temporary workspaces
    eval_cutoff = time.time() - 3600  # 1h
    for p in list(RUN_LOCAL.glob("ws-eval-*")) + list(RUN_LOCAL.glob("sessions-eval-*")):
        if p.is_dir() and p.stat().st_mtime < eval_cutoff:
            if dry_run:
                print(f"[dry] would delete eval dir {p.name}")
                continue
            shutil.rmtree(p, ignore_errors=True)
    if prune_worktrees:
        try:
            for wt in sorted((RUN_LOCAL / "worktrees").glob("node-*")):
                # check node archived: node-archive has this node id
                suffix = wt.name.replace("node-", "")
                adir = RUN_LOCAL / "node-archive" / f"node-{int(suffix):04d}"
                if adir.exists() and adir.stat().st_mtime < cutoff:
                    if dry_run:
                        print(f"[dry] would remove worktree {wt.name}")
                    else:
                        subprocess.run(["git", "worktree", "remove", "--force", str(wt)],
                                       cwd=ROOT, capture_output=True)
        except Exception as e:
            print("worktree prune error:", e)
    if not dry_run:
        print(f"freed ~{freed/1e6:.1f} MB; remaining ws dirs: "
              f"{len([p for p in RUN_LOCAL.glob('ws-*') if p.is_dir()])}")
        try:
            out = subprocess.run(["du", "-sh", str(RUN_LOCAL)], capture_output=True, text=True)
            print("run-local now:", out.stdout.strip())
        except Exception:
            pass


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--max-gb", type=float, default=2.0)
    ap.add_argument("--keep-days", type=float, default=3.0)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--prune-worktrees", action="store_true")
    a = ap.parse_args()
    cleanup(a.max_gb, a.keep_days, a.dry_run, a.prune_worktrees)
