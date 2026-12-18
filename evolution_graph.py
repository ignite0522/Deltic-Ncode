#!/usr/bin/env python3
"""RSI-A style evolution graph (borrowed from the team planning doc).

Node = one candidate version of Deltic-Ncode:
  kind: seed | normal | branch
  branch: branch name, node: auto id
  summary: short idea summary (<= few hundred chars)
  score: evaluation score
  trace: path/ref of evaluation trace
  worktree: git worktree directory holding this node's code
  retrospective / retrospective_summary: post-eval review

The graph is the shared substrate for an evolver agent:
  - top-k node summaries + experience memory + guidance memory are injected
    into the evolver context (resident memory)
  - a read gate requires reading >=10 nodes (>=5 top-20) before editing
  - experience memory (<=30000 chars) and guidance memory are maintained
    incrementally by independent audit agents (see evolution_loop.py)
"""
from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RUN_LOCAL = ROOT / "run-local"
GRAPH_DB = RUN_LOCAL / "evolution-graph.db"
WORKTREES = RUN_LOCAL / "worktrees"
NODE_ARCHIVE_DIR = RUN_LOCAL / "node-archive"
EXPERIENCE_FILE = RUN_LOCAL / "evolution-experience.md"
GUIDANCE_FILE = RUN_LOCAL / "evolution-guidance.md"
MAX_EXPERIENCE_CHARS = 30000


def now() -> float:
    return time.time()


def conn() -> sqlite3.Connection:
    GRAPH_DB.parent.mkdir(parents=True, exist_ok=True)
    c = sqlite3.connect(GRAPH_DB, timeout=30)
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("PRAGMA busy_timeout=30000")
    return c


def init_graph() -> None:
    c = conn()
    c.executescript(
        """
        CREATE TABLE IF NOT EXISTS nodes(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL DEFAULT 'normal',       -- seed|normal|branch
            branch TEXT DEFAULT 'main',
            parent_id INTEGER,
            name TEXT,
            summary TEXT,
            score REAL,
            eval_json TEXT,
            trace TEXT,
            worktree TEXT,
            commit_sha TEXT,
            retrospective TEXT,
            retrospective_summary TEXT,
            status TEXT DEFAULT 'active',
            created_at REAL,
            updated_at REAL
        );
        CREATE TABLE IF NOT EXISTS node_reads(
            node_id INTEGER, reader TEXT, ts REAL,
            PRIMARY KEY(node_id, reader)
        );
        CREATE TABLE IF NOT EXISTS memory_audit(
            id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, kind TEXT, action TEXT, detail TEXT
        );
        """
    )
    c.commit(); c.close()
    if not EXPERIENCE_FILE.exists():
        EXPERIENCE_FILE.write_text("# 经验记忆（通用开发 tips；<=30000 字符）\n")
    if not GUIDANCE_FILE.exists():
        GUIDANCE_FILE.write_text("# 指导记忆（周期复盘整理）\n")


def create_node(kind: str, summary: str, parent_id: int | None = None,
                branch: str = "main", name: str | None = None,
                commit_sha: str | None = None, worktree: str | None = None) -> int:
    init_graph()
    c = conn()
    c.execute(
        "INSERT INTO nodes(kind,branch,parent_id,name,summary,commit_sha,worktree,status,created_at,updated_at)"
        " VALUES(?,?,?,?,?,?,?,'active',?,?)",
        (kind, branch, parent_id, name or f"{kind}-{int(time.time())}", summary[:500],
         commit_sha, worktree, now(), now()))
    nid = c.execute("SELECT last_insert_rowid()").fetchone()[0]
    c.commit(); c.close()
    return int(nid)


def get_node(node_id: int) -> dict | None:
    c = conn()
    r = c.execute("SELECT * FROM nodes WHERE id=?", (node_id,)).fetchone()
    c.close()
    return dict(r) if r else None


def add_eval(node_id: int, score: float, eval_json: dict | None = None, trace: str | None = None) -> None:
    c = conn()
    c.execute("UPDATE nodes SET score=?, eval_json=?, trace=?, updated_at=? WHERE id=?",
              (score, json.dumps(eval_json or {}, ensure_ascii=False), trace, now(), node_id))
    c.commit(); c.close()


def set_node_commit(node_id: int, commit_sha: str) -> None:
    c = conn()
    c.execute("UPDATE nodes SET commit_sha=?, updated_at=? WHERE id=?", (commit_sha, now(), node_id))
    c.commit(); c.close()


def set_retrospective(node_id: int, retrospective: str, summary: str) -> None:
    c = conn()
    c.execute("UPDATE nodes SET retrospective=?, retrospective_summary=?, updated_at=? WHERE id=?",
              (retrospective[:4000], summary[:500], now(), node_id))
    c.commit(); c.close()


def list_nodes(limit: int = 100) -> list[dict]:
    c = conn()
    rows = [dict(r) for r in c.execute(
        "SELECT * FROM nodes ORDER BY COALESCE(score,-1) DESC, id DESC LIMIT ?", (limit,)).fetchall()]
    c.close()
    return rows


def top_nodes(k: int = 20) -> list[dict]:
    c = conn()
    rows = [dict(r) for r in c.execute(
        "SELECT id,kind,branch,name,summary,score,retrospective_summary,parent_id "
        "FROM nodes WHERE status='active' ORDER BY COALESCE(score,-1) DESC, id DESC LIMIT ?",
        (k,)).fetchall()]
    c.close()
    return rows


def record_read(node_id: int, reader: str) -> None:
    c = conn()
    c.execute("INSERT OR REPLACE INTO node_reads(node_id,reader,ts) VALUES(?,?,?)", (node_id, reader, now()))
    c.commit(); c.close()


def read_gate_ok(reader: str, top_k: int = 20) -> tuple[bool, str]:
    """Gate: must read >=10 nodes (>=5 from top-20), or all nodes if fewer than 10 exist."""
    c = conn()
    total = c.execute("SELECT COUNT(*) FROM nodes").fetchone()[0]
    read_ids = {r[0] for r in c.execute("SELECT node_id FROM node_reads WHERE reader=?", (reader,)).fetchall()}
    top_ids = {r[0] for r in c.execute(
        "SELECT id FROM nodes ORDER BY COALESCE(score,-1) DESC, id DESC LIMIT ?", (min(top_k, 20),)).fetchall()}
    c.close()
    need = min(10, total)
    if len(read_ids) < need:
        return False, f"read {len(read_ids)}/{need} nodes before editing"
    if total >= 5:
        need_top = min(5, len(top_ids))
        got_top = len(read_ids & top_ids)
        if got_top < need_top:
            return False, f"read {got_top}/{need_top} top-{top_k} nodes before editing"
    return True, "ok"


def make_worktree(parent_id: int | None, node_label: str) -> Path:
    """Create a git worktree for a candidate node from parent node (or HEAD)."""
    WORKTREES.mkdir(parents=True, exist_ok=True)
    dest = WORKTREES / f"node-{node_label}"
    if dest.exists():
        raise RuntimeError(f"worktree exists: {dest}")
    base = None
    if parent_id:
        p = get_node(parent_id)
        if p:
            base = p.get("commit_sha")
    cmd = ["git", "worktree", "add", "-b", f"evo/{node_label}", str(dest)]
    if base:
        cmd.append(base)
    subprocess.run(cmd, cwd=ROOT, check=True)
    return dest


def remove_worktree(worktree: str | Path) -> None:
    try:
        subprocess.run(["git", "worktree", "remove", "--force", str(worktree)], cwd=ROOT, check=False)
    except Exception:
        pass


# ------------------------- resident memory helpers -------------------------
def read_text_limited(path: Path, limit: int) -> str:
    try:
        return path.read_text(errors="replace")[:limit]
    except OSError:
        return ""


def resident_memory(top_k: int = 20, max_chars: int = 12000) -> str:
    """Node summaries + experience memory + guidance memory for the evolver context."""
    nodes = top_nodes(top_k)
    lines = ["# 进化图谱节点摘要 (top-k)", ""]
    for n in nodes:
        lines.append(f"- node#{n['id']} [{n['kind']}/{n['branch']}] score={n['score']} "
                     f"name={n['name']} | {n.get('summary') or ''} | "
                     f"复盘: {n.get('retrospective_summary') or '-'}")
    lines.append("\n# 经验记忆")
    lines.append(read_text_limited(EXPERIENCE_FILE, 8000))
    lines.append("\n# 指导记忆")
    lines.append(read_text_limited(GUIDANCE_FILE, 8000))
    return "\n".join(lines)[:max_chars]


def update_memory_file(path: Path, addition: str, max_chars: int = MAX_EXPERIENCE_CHARS) -> None:
    """Incremental append with size cap (audit agent, if configured, reviews separately)."""
    old = read_text_limited(path, max_chars)
    text = (old.rstrip() + "\n" + addition.strip() + "\n")
    if len(text) > max_chars:
        # keep header + newest tail
        head = text.splitlines()[0] if text.splitlines() else ""
        text = head + "\n" + text[-(max_chars - len(head) - 1):]
    path.write_text(text)


def add_experience(text: str) -> None:
    update_memory_file(EXPERIENCE_FILE, text)


def add_guidance(text: str) -> None:
    update_memory_file(GUIDANCE_FILE, text)



# ------------------------------ node archive -------------------------------
def archive_node(node_id: int, extra: dict | None = None) -> Path | None:
    """Persist a node's archive: metadata, eval, retrospective, and a git diff.

    The full source tree is kept in git (branch evo/<id> / commit_sha); we store
    only the diff + metadata here to avoid duplicating trees for every node.
    """
    n = get_node(node_id)
    if not n:
        return None
    NODE_ARCHIVE_DIR.mkdir(parents=True, exist_ok=True)
    adir = NODE_ARCHIVE_DIR / f"node-{node_id:04d}"
    adir.mkdir(parents=True, exist_ok=True)
    meta = dict(n)
    meta["archived_at"] = now()
    if extra:
        meta.update(extra)
    (adir / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1))
    if n.get("eval_json"):
        try:
            (adir / "eval.json").write_text(
                json.dumps(json.loads(n["eval_json"]), ensure_ascii=False, indent=1))
        except Exception:
            (adir / "eval.json").write_text(str(n["eval_json"]))
    ret = []
    if n.get("summary"):
        ret.append(f"# {n.get('name') or ('node-' + str(node_id))}\n\n## 思路摘要\n{n['summary']}\n")
    if n.get("retrospective_summary"):
        ret.append(f"## 复盘摘要\n{n['retrospective_summary']}\n")
    if n.get("retrospective"):
        ret.append(f"## 复盘\n{n['retrospective']}\n")
    (adir / "retrospective.md").write_text("\n".join(ret))
    # git diff / source reference
    wt = n.get("worktree")
    diff_text = ""
    if wt and Path(wt).exists():
        try:
            base = n.get("commit_sha")
            if not base and n.get("parent_id"):
                pp = get_node(int(n["parent_id"]))
                base = pp.get("commit_sha") if pp else None
            if base:
                r = subprocess.run(["git", "-C", str(wt), "diff", base, "--",
                                    ":(exclude)node_modules", ":(exclude)*.log"],
                                   capture_output=True, text=True, timeout=60)
                diff_text = r.stdout
            else:
                r = subprocess.run(["git", "-C", str(wt), "diff", "HEAD"],
                                   capture_output=True, text=True, timeout=60)
                diff_text = r.stdout
        except Exception:
            pass
    if diff_text:
        (adir / "diff.patch").write_text(diff_text[:2_000_000])
    # keep a tiny manifest of files for quick inspection
    manifest = {"node_id": node_id, "commit_sha": n.get("commit_sha"),
                "branch": n.get("branch"), "worktree": wt,
                "score": n.get("score"), "trace": n.get("trace")}
    (adir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=1))
    return adir


def archive_all_nodes() -> int:
    n = 0
    for row in list_nodes(limit=1000):
        archive_node(row["id"])
        n += 1
    return n


if __name__ == "__main__":
    import sys
    init_graph()
    if len(sys.argv) > 1 and sys.argv[1] == "archive":
        print("archived", archive_all_nodes(), "nodes ->", NODE_ARCHIVE_DIR)
    elif len(sys.argv) > 1 and sys.argv[1] == "list":
        for n in list_nodes():
            print(f"#{n['id']} [{n['kind']}/{n['branch']}] score={n['score']} {n['name']} :: {(n['summary'] or '')[:80]}")
    else:
        print(f"graph db: {GRAPH_DB}")
        print(f"nodes: {len(list_nodes())}")
