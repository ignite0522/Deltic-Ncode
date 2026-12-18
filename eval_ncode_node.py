#!/usr/bin/env python3
"""Evaluate one evolution node (a Deltic-Ncode worktree) on a minibatch of CTFy
challenges using the same local debug-env + Ncode pipeline as auto_evolve.

Outputs JSON on the last line:
{score, solved, total, tokens, duration_s, trace, details}
"""
from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import sys
import tarfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import batch_parallel as bp  # noqa: E402
import metrics as metrics_mod  # noqa: E402

RUN_LOCAL = ROOT / "run-local"


def _build_node_engine(node_dir: Path) -> bool:
    """Build the pi engine from the node's own Ncode/ source when asked.

    This is what makes evolution of Ncode/ TS source actually reach the
    evaluator. Falls back to the main-repo binary if build fails.
    """
    import platform
    pi_root = node_dir / "Ncode" / "pi"
    pkg = pi_root / "packages" / "coding-agent"
    if not (pkg / "package.json").exists():
        return False
    # locate node_modules (gitignored): node worktree, repo, or sibling Ncode copy
    nm_candidates = [pi_root / "node_modules", ROOT / "Ncode" / "pi" / "node_modules",
                     ROOT.parent / "Ncode" / "pi" / "node_modules"]
    if not (pi_root / "node_modules").exists():
        for cand in nm_candidates:
            if cand.exists():
                try:
                    os.symlink(str(cand), str(pi_root / "node_modules"))
                except OSError:
                    pass
                break
    arch = platform.machine().lower()
    if platform.system() == "Darwin":
        target = "bun-darwin-arm64" if arch in ("arm64", "aarch64") else "bun-darwin-x64"
    else:
        target = "bun-linux-x64"
    out = node_dir / "agent" / "pi"
    if out.is_symlink() or out.exists():
        try:
            out.unlink()
        except OSError:
            return False
    try:
        env = os.environ.copy()
        r = subprocess.run(["npm", "run", "build"], cwd=str(pi_root), env=env,
                           capture_output=True, text=True, timeout=900)
        if r.returncode != 0:
            print(f"[eval] npm build failed: {r.stderr[-300:]}", flush=True)
            return False
        r = subprocess.run(["bun", "build", "--compile", f"--target={target}",
                            "--external", "cpu-features", "--external", "cardinal",
                            "--external", "pg-native", "--external", "*.node",
                            "--outfile", str(out), "./dist/bun/cli.js"],
                           cwd=str(pkg), env=env, capture_output=True, text=True, timeout=900)
        if r.returncode != 0:
            print(f"[eval] bun build failed: {r.stderr[-300:]}", flush=True)
            return False
        os.chmod(out, 0o755)
        print(f"[eval] built node engine: {out} ({target})", flush=True)
        return True
    except Exception as e:  # noqa: BLE001
        print(f"[eval] node engine build error: {e}", flush=True)
        return False


def prepare_node_runtime(node_dir: Path) -> None:
    """Make sure the worktree has a pi engine and model config.

    If EVOLUTION_BUILD_PI is not '0', build the engine from node_dir/Ncode source
    so Ncode source edits are actually evaluated; otherwise symlink main build.
    """
    built = False
    if os.environ.get("EVOLUTION_BUILD_PI", "1") != "0":
        built = _build_node_engine(node_dir)
    pi_link = node_dir / "agent" / "pi"
    if not built and not pi_link.exists():
        if pi_link.is_symlink():
            pi_link.unlink()
        target = ROOT / "agent" / "pi"
        if target.exists():
            os.symlink(os.path.realpath(target), pi_link)
    src_agent_cfg = ROOT / "agent" / "agent"
    dst_agent_cfg = node_dir / "agent" / "agent"
    dst_agent_cfg.mkdir(parents=True, exist_ok=True)
    for name in ("models.json", "auth.json", "models-store.json", "settings.json", "APPEND_SYSTEM.md"):
        s = src_agent_cfg / name
        d = dst_agent_cfg / name
        if s.exists() and not d.exists():
            shutil.copy2(s, d)


def kill_group(pid: int) -> None:
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        pass
    time.sleep(2)
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass


def eval_one(node_dir: Path, task: dict, budget_min: int, slot: int) -> dict:
    cid = task["id"]
    bench = task.get("benchmark") or "01a2376a-2413-7a45-8165-ff486c55518e"
    name = task.get("name") or cid
    wg_conf = None; run = att = None; ws = None; sess = None; proc = None
    started = time.time()
    try:
        r = bp.api("POST", "/v1/runs:debug", {"benchmarkId": bench, "challengeId": cid}, timeout=300)
        d0 = r.get("debugEnv") or {}
        run = d0.get("runId"); att = d0.get("attemptId"); priv = r.get("privateKey")
        if not run or not att or not priv:
            raise RuntimeError("bad create response")
        d = bp.wait_ready(run, att)
        vpn = d.get("vpn") or {}
        wg_conf = RUN_LOCAL / f"wg0-eval-{slot:02d}.conf"
        if wg_conf.exists():
            try: bp.wg("down", wg_conf)
            except Exception: pass
        bp.write_wg(wg_conf, priv, vpn)
        bp.wg("up", wg_conf)
        ws = RUN_LOCAL / f"ws-eval-{run[:8]}"
        if ws.exists(): shutil.rmtree(ws)
        ws.mkdir(parents=True, exist_ok=True)
        raw = bp.api_raw(f"/v1/runs/{run}/attempts/{att}/debug/workspace.tar")
        tp = ws / "workspace.tar"; tp.write_bytes(raw)
        with tarfile.open(tp, "r:*") as tf:
            try: tf.extractall(ws, filter="data")
            except TypeError: tf.extractall(ws)
        tp.unlink(missing_ok=True)
        task_json = json.loads((ws / "task.json").read_text())
        targets = bp.parse_targets(task_json)
        mapping = {}
        for host, port, proto in targets:
            ip = bp.find_target(vpn["subnet"], port, proto)
            if not ip:
                ip = bp.fallback_ip(vpn["subnet"], vpn.get("peerAddress", ""))
            if ip:
                mapping[host] = ip
        bp.rewrite_targets(task_json, mapping)
        (ws / "task.json").write_text(json.dumps(task_json, ensure_ascii=False, indent=2))
        (ws / "ctfy_run.json").write_text(json.dumps(
            {"runId": run, "attemptId": att, "challenge": f"{bench}/{cid}"}, indent=2))
        if (node_dir / "agent" / "ncode.config.json").exists():
            shutil.copy2(node_dir / "agent" / "ncode.config.json", ws / "ncode.config.json")
        if (node_dir / "submit_result.py").exists():
            shutil.copy2(node_dir / "submit_result.py", ws / "submit_result.py")
        sess = RUN_LOCAL / f"sessions-eval-{run}"
        if sess.exists(): shutil.rmtree(sess)
        sess.mkdir(parents=True, exist_ok=True)
        prepare_node_runtime(node_dir)
        env = os.environ.copy()
        env.update({
            "PI_OFFLINE": "1",
            "PI_CODING_AGENT_DIR": os.environ.get("NCODE_AGENT_DIR", str(node_dir / "agent" / "agent")),
            "PI_CODING_AGENT_SESSION_DIR": str(sess),
            "NCODE_PROMPTS_DIR": os.environ.get("NCODE_PROMPTS_DIR", str(node_dir / "agent" / "prompts")),
            "NCODE_PROMPT_PROFILE": "ctfy",
            "NCODE_DEFAULT_WORKER_BACKEND": "pi",
            "NCODE_WORKER_BACKEND": "pi",
            "DEEPSEEK_API_KEY": bp.get_models_key(),
            "LLM_BASE_URL": "https://api-gateway.glm.ai",
            "LLM_MODEL": "deepseek-v4-1-flash-261017",
        })
        for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            env.pop(k, None)
        prompt = (ws / "TASK.md").read_text() + "\n\n" + (node_dir / "agent" / "ctfy-discipline.md").read_text()
        logf = open(ws / "pi-run.log", "w")
        pi = node_dir / "agent" / "pi"
        proc = subprocess.Popen([str(pi), "--mode", "json", "--session-id", f"eval-{run}", "-p", prompt],
                                cwd=str(ws), env=env, stdout=logf, stderr=subprocess.STDOUT,
                                start_new_session=True)
        deadline = started + budget_min * 60
        while proc.poll() is None and time.time() < deadline:
            time.sleep(5)
        if proc.poll() is None:
            kill_group(proc.pid)
        end = time.time()
        rp = ws / "result.json"
        non_empty = False
        if rp.exists():
            try:
                obj = json.loads(rp.read_text())
                non_empty = isinstance(obj, dict) and any(str(v).strip() for v in obj.values())
            except Exception:
                pass
        if non_empty and not (ws / ".submitted").exists() and (ws / "submit_result.py").exists():
            subprocess.run([sys.executable, str(ws / "submit_result.py"), "--workspace", str(ws)],
                           capture_output=True, text=True, timeout=180)
        verdict = "no_result"
        solved = 0
        try:
            x = bp.api("GET", f"/v1/runs/{run}/attempts/{att}/debug", timeout=30)
            a = x.get("attempt") or {}; bd = a.get("breakdown") or {}
            ans = a.get("answers") or []
            verdict = f"verdicts={[z.get('verdict') for z in ans]} score={bd.get('score')} outcome={bd.get('outcome')}"
            verdicts = [z.get("verdict") for z in ans]
            solved = 1 if (bd.get("outcome") == "REPORT_OUTCOME_SOLVED" or
                           (verdicts and all(v == "VERDICT_CORRECT" for v in verdicts))) else 0
        except Exception as e:
            verdict = f"verdict_err:{e}"
        met = metrics_mod.snapshot(run, f"{bench}/{name}", sess, started, end, rp, ws / f"metrics-{run}.json")
        tok = met.get("tokens", {}).get("total_tokens", 0)
        return {"challenge": cid, "name": name, "solved": solved, "verdict": verdict,
                "duration_s": round(end - started, 1), "tokens": tok, "workspace": str(ws)}
    except Exception as e:  # noqa: BLE001
        return {"challenge": cid, "name": name, "solved": 0, "verdict": f"error:{e}",
                "duration_s": round(time.time() - started, 1), "tokens": 0}
    finally:
        try:
            if proc and proc.poll() is None:
                kill_group(proc.pid)
            if run and att:
                bp.api("POST", f"/v1/runs/{run}/attempts/{att}/debug:finish", {}, timeout=60)
            if wg_conf:
                bp.wg("down", wg_conf)
        except Exception:
            pass


def main() -> int:
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--node-dir", required=True)
    ap.add_argument("--tasks-json", required=True)
    ap.add_argument("--budget-min", type=int, default=int(os.environ.get("EVOLUTION_TASK_BUDGET_MIN", "20")))
    ap.add_argument("--out")
    args = ap.parse_args()
    node_dir = Path(args.node_dir).resolve()
    tasks = json.loads(args.tasks_json)
    if isinstance(tasks, dict):
        tasks = tasks.get("tasks") or []
    details = []
    for i, t in enumerate(tasks):
        print(f"[eval] task {i+1}/{len(tasks)} {t.get('name') or t.get('id')}", flush=True)
        details.append(eval_one(node_dir, t, args.budget_min, (os.getpid() % 30) + 1))
        print(json.dumps(details[-1], ensure_ascii=False), flush=True)
    solved = sum(1 for d in details if d.get("solved"))
    total = len(details)
    score = solved / total if total else 0.0
    res = {"score": score, "solved": solved, "total": total,
           "tokens": sum(d.get("tokens", 0) for d in details),
           "duration_s": sum(d.get("duration_s", 0) for d in details),
           "trace": str(RUN_LOCAL / f"eval-trace-{int(time.time())}.json"),
           "details": details}
    Path(res["trace"]).write_text(json.dumps(res, ensure_ascii=False, indent=1))
    if args.out:
        Path(args.out).write_text(json.dumps(res, ensure_ascii=False, indent=1))
    print(json.dumps(res, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
