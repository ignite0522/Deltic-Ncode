#!/usr/bin/env python3
"""Thin adapter layer for the RSI-A style evolution graph.

Implement these hooks for a new target (benchmark / agent / task family) without
touching evolution_graph.py or evolution_loop.py:

  regress(node_dir) -> (ok, feedback)
  select_minibatch(limit) -> list[task dict]
  evaluate(node_dir, tasks, full=False) -> dict(
      score=float, solved=int, total=int, tokens=int, duration_s=float,
      trace=str, details=dict)
  evolver_prompt(memory, parent_node, node_dir) -> str
  audit_memory(experience_text, guidance_text) -> (experience, guidance) [optional]

The default NcodeCtfAdapter uses the CTFy evolve-loop DB for minibatch selection,
py_compile for regression, and an external evaluation command
(EVOLUTION_EVAL_CMD) for scoring; everything else can be overridden.
"""
from __future__ import annotations

import json
import os
import sqlite3
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RUN_LOCAL = ROOT / "run-local"
EVOLVE_DB = RUN_LOCAL / "evolve-loop.db"


class EvolutionAdapter:
    name = "base"

    def regress(self, node_dir: Path) -> tuple[bool, str]:
        return True, "no regressor configured"

    def select_minibatch(self, limit: int = 4) -> list[dict]:
        return []

    def evaluate(self, node_dir: Path, tasks: list[dict], full: bool = False) -> dict:
        raise NotImplementedError("override evaluate() for your benchmark/target")

    def evolver_prompt(self, memory: str, parent: dict, node_dir: Path) -> str:
        return (
            "你是 Deltic-Ncode 的进化器 Agent。你可以修改整个仓库的所有代码、提示词、配置"
            "（agent/、Ncode/ 源码、脚本、Dockerfile 等，不受限），目标是在评测中拿更高分。\n"
            "硬性红线（违反直接拒绝，节点不发布）：\n"
            "1. 禁止把任何题解/WP/具体 flag 或答案/题号/challenge ID/具体靶机端点或一次性 payload "
            "写进代码、prompt、注释或文件名；不能针对某道已命名题目加特判。\n"
            "2. 只做可泛化的通用能力提升：方法、工具体系、调度/重试、输出正确性、资源管理、提示词方法论。\n"
            "3. 如果某个改动只能帮助一道具体的题，就不要改。\n"
            "4. 改动限定在工作目录内，保持 git diff 整洁。\n\n"
            f"{memory}\n\n"
            f"当前父节点: {parent}\n工作目录: {node_dir}\n"
            "修改完成后简要说明：观察到的问题、改了什么、为什么能泛化、跑过什么检查。")

    def audit_memory(self, experience: str, guidance: str) -> tuple[str, str]:
        return experience, guidance


class NcodeCtfAdapter(EvolutionAdapter):
    name = "ncode-ctfy"

    def regress(self, node_dir: Path) -> tuple[bool, str]:
        """Basic functional regression: files present + py_compile key scripts."""
        missing = [p for p in ("auto_evolve.py", "batch_parallel.py", "submit_result.py")
                   if not (node_dir / p).exists()]
        if missing:
            return False, f"missing required files: {missing}"
        targets = [str(node_dir / p) for p in
                   ("auto_evolve.py", "batch_parallel.py", "submit_result.py",
                    "metrics.py", "watch_metrics.py")
                   if (node_dir / p).exists()]
        r = subprocess.run(["python3", "-m", "py_compile", *targets],
                           capture_output=True, text=True, timeout=120)
        if r.returncode != 0:
            return False, f"py_compile failed:\n{r.stderr[-2000:]}"
        return True, "py_compile ok"

    def select_minibatch(self, limit: int = 4) -> list[dict]:
        if not EVOLVE_DB.exists():
            return []
        try:
            c = sqlite3.connect(EVOLVE_DB, timeout=10)
            c.row_factory = sqlite3.Row
            rows = c.execute(
                "SELECT id,name,difficulty,benchmark FROM challenges WHERE status='active' "
                "AND solved=0 ORDER BY CASE difficulty WHEN 'easy' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,"
                "attempts ASC LIMIT ?", (limit,)).fetchall()
            c.close()
            return [dict(x) for x in rows]
        except Exception:
            return []

    def evaluate(self, node_dir: Path, tasks: list[dict], full: bool = False) -> dict:
        cmd = os.environ.get("EVOLUTION_EVAL_CMD", "")
        if cmd:
            env = os.environ.copy()
            env["EVOLUTION_NODE_DIR"] = str(node_dir)
            env["EVOLUTION_TASKS"] = json.dumps(tasks, ensure_ascii=False)
            env["EVOLUTION_FULL"] = "1" if full else "0"
            r = subprocess.run(cmd, shell=True, cwd=str(ROOT), env=env,
                               capture_output=True, text=True, timeout=int(os.environ.get("EVOLUTION_EVAL_TIMEOUT", "7200")))
            if r.returncode != 0:
                raise RuntimeError(f"EVOLUTION_EVAL_CMD rc={r.returncode}: {r.stderr[-2000:]}")
            return json.loads(r.stdout.strip().splitlines()[-1])
        # default: evaluate the node worktree with our own debug-env/Ncode pipeline
        budget = os.environ.get("EVOLUTION_TASK_BUDGET_MIN", "20")
        r = subprocess.run(
            ["python3", str(ROOT / "eval_ncode_node.py"), "--node-dir", str(node_dir),
             "--tasks-json", json.dumps(tasks, ensure_ascii=False), "--budget-min", budget],
            cwd=str(ROOT), capture_output=True, text=True,
            timeout=int(os.environ.get("EVOLUTION_EVAL_TIMEOUT", "7200")))
        if r.returncode != 0:
            raise RuntimeError(f"eval_ncode_node failed rc={r.returncode}: {r.stderr[-2000:]}")
        return json.loads(r.stdout.strip().splitlines()[-1])


def get_adapter(name: str | None = None) -> EvolutionAdapter:
    name = (name or os.environ.get("EVOLUTION_ADAPTER", "ncode-ctfy")).lower()
    if name in ("ncode", "ncode-ctfy", "ctfy"):
        return NcodeCtfAdapter()
    return EvolutionAdapter()
