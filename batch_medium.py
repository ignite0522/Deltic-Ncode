#!/usr/bin/env python3
"""Generic parallel batch runner driven by env vars.

BATCH_CHALLENGES  path to JSON file: [{"id":..., "name":...}, ...]
BATCH_BENCHMARK   benchmark id (default: tpctf-2026 01a2376a-...)
BATCH_BUDGET_MIN  per-challenge budget in minutes (default 30)
BATCH_PARALLEL    max concurrent challenges (default 7)
BATCH_ONLY        comma-separated name filter, optional
"""
import os, sys, json

os.environ.setdefault("BATCH_BUDGET_MIN", os.environ.get("BATCH_BUDGET_MIN", "30"))
os.environ.setdefault("BATCH_PARALLEL", "7")

_chal_file = os.environ.get("BATCH_CHALLENGES", "/tmp/deltic-medium-challenges.json")
_bench = os.environ.get("BATCH_BENCHMARK", "01a2376a-2413-7a45-8165-ff486c55518e")

_chals = json.load(open(_chal_file))
_chal_str = "CHALLENGES = [\n" + "\n".join(
    f'    ({c["name"]!r}, "{c["id"]}"),' for c in _chals
) + "\n]"

_src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "batch_parallel.py")).read()
import re
_src = re.sub(r"CHALLENGES = \[.*?\n\]", _chal_str, _src, count=1, flags=re.S)
_src = re.sub(r'BENCHMARK_ID = "[0-9a-f-]+"', f'BENCHMARK_ID = "{_bench}"', _src, count=1)
exec(compile(_src, "batch_parallel_patched", "exec"))
