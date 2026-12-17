# Deltic-Ncode

Deltic-Ncode is a self-evolving CTFy agent. The target agent is Ncode (a pi fork with the built-in ncode extension); the meta-agent reviews complete practice traces and changes prompts, orchestration, or source code. Every candidate and verdict is retained in git.

## Layout

- `agent/` — CTFy image definition, runtime adapter, CTFy prompt profile, and configuration.
- `Ncode/` — versioned Ncode source. The canonical built-in extension is `pi/packages/coding-agent/src/extensions/ncode/`.
- `scripts/build-linux-pi.sh` — rebuilds the linux/amd64 engine from `Ncode/` into `agent/pi`.
- `evolve.py` — deltarena 0.4.x evolution loop with full-trace review and git version retention.
- `history/` — per-practice decisions (also retained under `result/*` tags).

The compiled `agent/pi`, `node_modules`, `dist`, run archives, credentials, and local state are intentionally gitignored.

## Prerequisites

- Docker with linux/amd64 build support
- `ctfy` CLI and an authenticated CTFy account
- `deltarena` Python SDK 0.4.x
- Node.js/npm and Bun for source rebuilds

## Build and smoke-test

```bash
# Only needed initially or after changing Ncode source:
bash scripts/build-linux-pi.sh

cd agent
docker build --platform linux/amd64 -t deltic-ncode:candidate .
cd ..
ctfy agent push deltic-ncode:candidate --name deltic-ncode

# Run one unranked challenge before starting an experiment:
ctfy run start deltic-ncode --benchmark CTF-Arena-v2 \
  --challenge ctfarena/ctfarena-003 \
  --env LLM_BASE_URL=https://api-gateway.glm.ai \
  --env LLM_MODEL=deepseek-v4-1-flash-261017 \
  --secret DEEPSEEK_API_KEY="$DEEPSEEK_API_KEY"
```

## Evolve

```bash
export DEEPSEEK_API_KEY=...
python3 evolve.py
```

Defaults: CTF-Arena-v2, 10 practice challenges (`Sample(10, seed=7)`), 3 repeats, 4 evolution rounds, 5 concurrent attempts, USD 80 experiment cap. Override with `EVOLVE_SAMPLE`, `EVOLVE_REPEATS`, `EVOLVE_ROUNDS`, `EVOLVE_CONCURRENCY`, and `EVOLVE_BUDGET_USD`.

A candidate is kept only when `practice.improvement.low > 0`. SDK noisy retries are enabled; an unreliable comparison is not used to accept an improvement. Set `EVOLVE_RUN_EXAM=1` to run the platform exam after practice.

## Version policy

- `candidate/practice-N-*`: exact source used to build and evaluate each candidate.
- `result/practice-N-*`: source plus score and keep/discard history.
- `best`: current best source lineage.

A discarded candidate is never deleted. The working tree returns to the best candidate, while its commit, result, and tags remain available locally and on the private GitHub remote.

## Meta-agent rules

The meta-agent reads the entire practice archive (WHY.md, model calls, tool output, debrief, and result files), not only the summary. Changes must generalize to unseen tasks. Challenge-specific answers, flags, one-off endpoints, and practice writeups are forbidden in the agent.
