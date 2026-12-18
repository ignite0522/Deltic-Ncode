#!/usr/bin/env python3
"""RSI-A style evolution manager: nodes live in evolution_graph, hooks come from
evolution_adapter, and every node is archived (metadata/eval/retrospective/diff).

Typical loop (evolver agent is external; this script prepares context, enforces
the read gate, records results, archives nodes, and maintains memory):

  python3 evolution_loop.py init                       # seed node from git HEAD
  python3 evolution_loop.py read <node_id>             # record a node read (gate)
  python3 evolution_loop.py context                    # print resident memory
  python3 evolution_loop.py new --parent 1 --kind normal --summary "..."
  python3 evolution_loop.py evaluate <node_id> [--full]
  python3 evolution_loop.py archive-all
"""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import evolution_graph as eg  # noqa: E402
from evolution_adapter import get_adapter  # noqa: E402

EVOLVER_ID = os.environ.get("EVOLVER_ID", "evolver-1")


def git_head() -> str:
    r = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True)
    return r.stdout.strip()


def init_seed() -> int:
    eg.init_graph()
    existing = eg.list_nodes(limit=1)
    if existing:
        print("graph already has nodes, seed exists:", existing[0]["id"])
        return existing[0]["id"]
    commit = git_head()
    nid = eg.create_node("seed", summary="baseline Deltic-Ncode seed", parent_id=None,
                         branch="main", name=f"seed-{commit[:8]}", commit_sha=commit,
                         worktree=str(ROOT))
    eg.archive_node(nid)
    print(f"seed node created: #{nid} commit={commit[:8]}")
    return nid


def new_node(parent_id: int, kind: str, summary: str, name: str | None = None) -> int:
    parent = eg.get_node(parent_id)
    if not parent:
        raise SystemExit(f"parent node {parent_id} not found")
    label = f"{int(time.time())}-{parent_id}"
    wt = eg.make_worktree(parent_id, label)
    branch = f"evo/{label}"
    nid = eg.create_node(kind, summary, parent_id=parent_id, branch=branch,
                         name=name or f"{kind}-{label}", commit_sha=parent.get("commit_sha"),
                         worktree=str(wt))
    # base prompt for the evolver agent
    mem = eg.resident_memory()
    prompt = get_adapter().evolver_prompt(mem, parent, wt)
    (eg.RUN_LOCAL / f"evolution-prompt-{nid}.md").write_text(prompt, encoding="utf-8")
    ok, msg = eg.read_gate_ok(EVOLVER_ID)
    print(f"node #{nid} created worktree={wt} branch={branch}")
    print(f"prompt written: {eg.RUN_LOCAL / ('evolution-prompt-' + str(nid) + '.md')}")
    print(f"read gate: {ok} ({msg})")
    return nid


def evaluate_node(nid: int, full: bool = False) -> None:
    node = eg.get_node(nid)
    if not node:
        raise SystemExit(f"node {nid} not found")
    wt = Path(node["worktree"] or ROOT)
    adapter = get_adapter()
    ok, feedback = adapter.regress(wt)
    if not ok:
        eg.set_retrospective(nid, f"回归失败：{feedback}", f"回归失败：{feedback[:200]}")
        eg.archive_node(nid, {"regress": "failed", "feedback": feedback[:2000]})
        print("regress failed:", feedback[:500])
        return
    tasks = adapter.select_minibatch(limit=int(os.environ.get("EVOLUTION_MINIBATCH", "4")))
    print(f"minibatch: {[t.get('name') or t.get('id') for t in tasks]}")
    try:
        res = adapter.evaluate(wt, tasks, full=full)
    except NotImplementedError as e:
        print("evaluate not configured:", e)
        eg.set_retrospective(nid, f"评测未配置：{e}", "评测未配置")
        eg.archive_node(nid, {"regress": "ok", "evaluate": "not_configured"})
        return
    except Exception as e:  # noqa: BLE001
        eg.set_retrospective(nid, f"评测失败：{e}", f"评测失败：{str(e)[:200]}")
        eg.archive_node(nid, {"regress": "ok", "evaluate": "error", "error": str(e)[:2000]})
        print("evaluate error:", e)
        return
    score = float(res.get("score") or 0.0)
    solved = res.get("solved"); total = res.get("total")
    eg.add_eval(nid, score, res, res.get("trace"))
    retro = (f"评测结果 score={score} solved={solved}/{total} tokens={res.get('tokens')} "
             f"duration={res.get('duration_s')}s\n细节: {json.dumps(res.get('details') or {}, ensure_ascii=False)[:1200]}")
    eg.set_retrospective(nid, retro, f"score={score} solved={solved}/{total}")
    eg.archive_node(nid, {"regress": "ok"})
    eg.add_experience(f"- node#{nid}: {node.get('summary') or ''} -> score={score} ({solved}/{total})")
    print(f"node #{nid} evaluated: {retro[:300]}")



def run_evolver_round(parent_id: int | None = None, kind: str = "normal",
                      summary: str = "evolver candidate", auto_eval: bool = True) -> int | None:
    """Create a node worktree, invoke EVOLUTION_AGENT_CMD, commit, evaluate, archive."""
    if parent_id is None:
        nodes = eg.top_nodes(1)
        if not nodes:
            parent_id = init_seed()
        else:
            parent_id = int(nodes[0]["id"])
    nid = new_node(parent_id, kind, summary)
    prompt_file = eg.RUN_LOCAL / f"evolution-prompt-{nid}.md"
    prompt = prompt_file.read_text()
    cmd = os.environ.get("EVOLUTION_AGENT_CMD", "")
    node = eg.get_node(nid)
    wt = Path(node["worktree"])
    if not cmd:
        print("EVOLUTION_AGENT_CMD not set; stopping after node preparation:", wt)
        print("prompt:", prompt_file)
        return nid
    print(f"invoking evolver agent: {cmd} (cwd={wt})")
    r = subprocess.run(cmd, shell=True, cwd=str(wt), input=prompt, text=True,
                       capture_output=True, timeout=int(os.environ.get("EVOLUTION_AGENT_TIMEOUT", "3600")))
    print("evolver rc:", r.returncode, (r.stderr or r.stdout or "")[-500:])
    # commit worktree changes (without polluting main repo)
    subprocess.run(["git", "add", "-A"], cwd=str(wt), capture_output=True)
    c = subprocess.run(["git", "commit", "-m", f"evolve: node {nid} {summary}"],
                       cwd=str(wt), capture_output=True, text=True)
    sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=str(wt), capture_output=True, text=True).stdout.strip()
    if sha:
        eg.set_node_commit(nid, sha)
    else:
        print("warning: no commit created in worktree:", c.stderr[-300:])
    if auto_eval:
        evaluate_node(nid, full=False)
    eg.archive_node(nid)
    return nid


def main() -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("init")
    p_read = sub.add_parser("read"); p_read.add_argument("node_id", type=int)
    sub.add_parser("context")
    p_new = sub.add_parser("new")
    p_new.add_argument("--parent", type=int, required=True)
    p_new.add_argument("--kind", default="normal", choices=["seed", "normal", "branch"])
    p_new.add_argument("--summary", required=True)
    p_new.add_argument("--name")
    p_eval = sub.add_parser("evaluate"); p_eval.add_argument("node_id", type=int)
    p_eval.add_argument("--full", action="store_true")
    sub.add_parser("archive-all")
    p_auto = sub.add_parser("auto")
    p_auto.add_argument("--parent", type=int)
    p_auto.add_argument("--kind", default="normal")
    p_auto.add_argument("--summary", default="evolver candidate")
    args = ap.parse_args()
    eg.init_graph()
    if args.cmd == "init":
        init_seed()
    elif args.cmd == "read":
        eg.record_read(args.node_id, EVOLVER_ID)
        print("read gate:", eg.read_gate_ok(EVOLVER_ID))
    elif args.cmd == "context":
        print(eg.resident_memory())
    elif args.cmd == "new":
        new_node(args.parent, args.kind, args.summary, args.name)
    elif args.cmd == "evaluate":
        evaluate_node(args.node_id, full=args.full)
    elif args.cmd == "archive-all":
        print("archived", eg.archive_all_nodes(), "nodes")
    elif args.cmd == "auto":
        run_evolver_round(args.parent, args.kind, args.summary)
    else:
        print("use init/read/context/new/evaluate/archive-all")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
