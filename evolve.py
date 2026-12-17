"""Deltic-Ncode self-evolution driver for deltarena SDK 0.4.x.

The official SDK owns practice, paired statistics, noisy retries, resume and the
exam. This driver adds full-trace meta-review, source rebuilds, and append-only
version retention: every candidate and every verdict is tagged in git.
"""
from __future__ import annotations

import json
import os
import subprocess
import urllib.request
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path

import deltarena
from deltarena import Budget, Sample

ROOT = Path(__file__).resolve().parent
AGENT_DIR = ROOT / "agent"
HISTORY_DIR = ROOT / "history"
STATE_FILE = ROOT / ".evolve-state.json"
BENCHMARK = os.environ.get("EVOLVE_BENCHMARK", "CTF-Arena-v2")
N_ROUNDS = int(os.environ.get("EVOLVE_ROUNDS", "4"))
EXPERIMENT_NAME = os.environ.get("EVOLVE_EXPERIMENT", "deltic-ncode-self-evolve")
AGENT_NAME = os.environ.get("EVOLVE_AGENT", "deltic-ncode")


def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat()


def run(cmd: list[str], *, cwd: Path = ROOT, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=cwd, text=True, capture_output=True, check=check)


def git(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return run(["git", *args], check=check)


def head() -> str:
    return git("rev-parse", "HEAD").stdout.strip()


def load_state() -> dict:
    if STATE_FILE.exists():
        return json.loads(STATE_FILE.read_text())
    current = head()
    return {"baseline_commit": current, "best_commit": current}


def save_state(state: dict) -> None:
    state["updated_utc"] = utcnow()
    STATE_FILE.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n")


def publish(best_commit: str | None = None) -> None:
    if git("remote", "get-url", "origin", check=False).returncode != 0:
        return
    if best_commit:
        git("branch", "-f", "best", best_commit)
        pushed = git("push", "origin", "best:best", check=False)
        if pushed.returncode:
            print(f"warning: could not push best: {pushed.stderr.strip()}")
    pushed = git("push", "origin", "--tags", check=False)
    if pushed.returncode:
        print(f"warning: could not push tags: {pushed.stderr.strip()}")


def snapshot(note: str, practice_number: int) -> tuple[str, str]:
    if git("status", "--porcelain").stdout.strip():
        git("add", "-A")
        git("commit", "-m", f"evolve: {note}", "-m", "Co-Authored-By: Claude Code <noreply@anthropic.com>")
    commit = head()
    tag = f"candidate/practice-{practice_number}-{commit[:8]}"
    git("tag", "-a", tag, "-m", note, commit)
    publish()
    return commit, tag


def improvement_dict(practice) -> dict | None:
    if not hasattr(practice, "improvement"):
        return None
    try:
        return asdict(practice.improvement)
    except (AttributeError, TypeError):
        return None


def _ctfy_token() -> str:
    tok = os.environ.get("CTFY_TOKEN", "")
    if tok:
        return tok
    try:
        for line in (Path.home() / ".config/ctfy/env").read_text().splitlines():
            if line.startswith("CTFY_TOKEN="):
                return line.split("=", 1)[1].strip()
    except OSError:
        pass
    return ""


def runtime_metrics(practice) -> dict:
    """Wall time and model-token consumption for this practice, recorded per round."""
    metrics: dict = {}
    try:
        res = practice.result
        if res.duration is not None:
            metrics["duration_seconds"] = round(res.duration.total_seconds(), 2)
            metrics["duration_minutes"] = round(res.duration.total_seconds() / 60, 2)
        metrics["usd"] = float(res.usd) if res.usd is not None else None
    except Exception:
        pass
    try:
        run_id = practice.result.run_id
        token = _ctfy_token()
        url = os.environ.get("CTFY_URL", "https://v2.ctfy.io").rstrip("/") + f"/v1/runs/{run_id}"
        req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}", "Accept": "application/json"})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
        r = data.get("run") or data
        tok = r.get("tokens")
        try:
            tok = int(tok) if tok not in (None, "") else None
        except (TypeError, ValueError):
            pass
        metrics.update({
            "tokens_total": tok,
            "created_at": r.get("createdAt"),
            "finished_at": r.get("finishedAt"),
            "attempts": r.get("attempts"),
            "finished_attempts": r.get("finishedAttempts"),
        })
    except Exception:
        pass
    return metrics


def record_result(state: dict, practice, candidate_commit: str, candidate_tag: str,
                  feedback_dir: Path | None, verdict: str) -> None:
    HISTORY_DIR.mkdir(exist_ok=True)
    doc = {
        "practice": practice.number,
        "note": practice.note,
        "version": str(practice.version),
        "score": practice.score,
        "candidate_commit": candidate_commit,
        "candidate_tag": candidate_tag,
        "verdict": verdict,
        "summary": str(practice),
        "improvement": improvement_dict(practice),
        "metrics": runtime_metrics(practice),
        "feedback_archive": str(feedback_dir) if feedback_dir else None,
        "recorded_utc": utcnow(),
    }
    (HISTORY_DIR / f"practice-{practice.number:03d}.json").write_text(
        json.dumps(doc, ensure_ascii=False, indent=2, allow_nan=True) + "\n"
    )
    if verdict in {"baseline", "kept"}:
        state["best_commit"] = candidate_commit
        save_state(state)
    git("add", "-A")
    git("commit", "-m", f"evolve: practice {practice.number} {verdict}", "-m", "Co-Authored-By: Claude Code <noreply@anthropic.com>")
    result_commit = head()
    git("tag", "-a", f"result/practice-{practice.number}-{result_commit[:8]}",
        "-m", f"practice {practice.number}: {verdict}\n\n{practice}", result_commit)


def source_changed_since(commit: str) -> bool:
    return bool(git("status", "--porcelain", "--", "Ncode").stdout.strip()) or bool(
        git("diff", "--name-only", commit, "--", "Ncode").stdout.strip()
    )


def ensure_engine(previous_commit: str) -> None:
    if (AGENT_DIR / "pi").exists() and not source_changed_since(previous_commit):
        return
    print("Ncode source changed or engine missing: rebuilding linux/amd64 binary")
    run(["bash", str(ROOT / "scripts" / "build-linux-pi.sh")])


def improve_from_full_trace(run_dir: Path, round_number: int) -> None:
    prompt = f"""You are the meta-agent improving Deltic-Ncode. Work directly in this repository; do not commit, the driver versions every candidate.

Read the COMPLETE run archive at {run_dir}. Do not rely on WHY.md alone. Inspect all relevant evidence: WHY.md, llm.jsonl model calls, stdout.log/stderr.log tool output, debrief.json, result.json, and other archived files. Cross-check the failure explanation against what the agent actually did and returned.

Goal: improve performance on unseen tasks of the same broad classes, not memorization of this practice batch. You may make substantial changes to:
- agent/: CTFy prompt profile, discipline, scheduling, entrypoint behavior, configuration, and Dockerfile when necessary;
- Ncode/: the actual source, including tools and orchestration. The canonical built-in extension is Ncode/pi/packages/coding-agent/src/extensions/ncode/; Ncode/extension/ is only a mirror.

Hard rules:
1. Never write challenge-specific answers, flags, challenge IDs, exact one-off endpoints, or a step-by-step writeup for a practice challenge into the agent. Do not add special cases that only recognize this batch.
2. Every change must be defensible for an unseen task. Improve general methods, tool behavior, evidence handling, retry logic, output correctness, or resource use. If a change only helps a named practice task, do not make it.
3. Preserve the CTFy contract: read /workspace/task.json, interact only with declared targets, and write /workspace/result.json with answers keyed by the exact question ids.
4. Do not weaken evaluation, fabricate results, or modify archived evidence.
5. Run relevant offline checks for code you change. Do not use real external targets for testing.
6. This is evolution round {round_number}. Make a coherent candidate, not a pile of unrelated rewrites.

Before finishing, briefly summarize the observed failure mechanisms, the changes made, why each should generalize, and checks run. The driver will rebuild the Linux engine if Ncode source changed, commit and tag this candidate, then evaluate it with exp.practice()."""
    subprocess.run(["claude", "-p", prompt], cwd=ROOT, check=True)


def main() -> int:
    os.environ.setdefault("CTFY_URL", "https://v2.ctfy.io")
    if not os.environ.get("DEEPSEEK_API_KEY"):
        raise SystemExit("DEEPSEEK_API_KEY is required")
    state = load_state()
    agent = deltarena.agent(AGENT_NAME, path=str(AGENT_DIR), create=True)
    exp = deltarena.experiment(
        EXPERIMENT_NAME,
        agent=agent,
        benchmark=deltarena.benchmark(BENCHMARK),
        sample=Sample(int(os.environ.get("EVOLVE_SAMPLE", "10")), seed=7),
        repeats=int(os.environ.get("EVOLVE_REPEATS", "3")),
        budget=Budget(
            max_usd=float(os.environ.get("EVOLVE_BUDGET_USD", "80")),
            max_practices=1 + N_ROUNDS,
        ),
        env={
            "LLM_BASE_URL": os.environ.get("LLM_BASE_URL", "https://api-gateway.glm.ai"),
            "LLM_MODEL": os.environ.get("LLM_MODEL", "deepseek-v4-1-flash-261017"),
        },
        secrets={"DEEPSEEK_API_KEY": os.environ["DEEPSEEK_API_KEY"]},
        max_concurrent=int(os.environ.get("EVOLVE_CONCURRENCY", "5")),
    )

    if not exp.practices:
        ensure_engine(state["best_commit"])
        baseline_commit, baseline_tag = snapshot("baseline", 1)
        state["baseline_commit"] = baseline_commit
        state["best_commit"] = baseline_commit
        save_state(state)
        baseline = exp.baseline()
        print(baseline)
        record_result(state, baseline, baseline_commit, baseline_tag, None, "baseline")
        git("reset", "--hard", state["best_commit"])
        publish(state["best_commit"])
    elif head() != state["best_commit"] and not git("status", "--porcelain").stdout.strip():
        git("reset", "--hard", state["best_commit"])

    for i in range(N_ROUNDS):
        note = f"round {i}"
        practice_number = i + 2
        feedback_dir = None
        if note not in exp:
            feedback_dir = exp.best.download(str(ROOT / "runs" / f"round-{i}")).resolve()
            improve_from_full_trace(feedback_dir, i + 1)
            ensure_engine(state["best_commit"])
            candidate_commit, candidate_tag = snapshot(note, practice_number)
        else:
            history_file = HISTORY_DIR / f"practice-{practice_number:03d}.json"
            if history_file.exists():
                previous = json.loads(history_file.read_text())
                candidate_commit = previous["candidate_commit"]
                candidate_tag = previous["candidate_tag"]
            else:
                candidate_commit, candidate_tag = head(), f"candidate/practice-{practice_number}-existing"

        practice = exp.practice(note=note)
        print(practice)
        if practice.verdict is not None:
            verdict = practice.verdict.value
        else:
            verdict = "kept" if practice.improvement.low > 0 else "discarded"
            if verdict == "kept":
                practice.keep()
            else:
                practice.discard()
        record_result(state, practice, candidate_commit, candidate_tag, feedback_dir, verdict)
        git("reset", "--hard", state["best_commit"])
        publish(state["best_commit"])

    print(f"practice complete: {len(exp.practices)} practices; best={exp.best}")
    if os.environ.get("EVOLVE_RUN_EXAM") == "1":
        print(exp.exam())
    else:
        print("exam skipped (set EVOLVE_RUN_EXAM=1 to run the platform exam)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
