#!/usr/bin/env python3
"""把上游 nuclei 模板仓库同步进 knowledge/poc/upstream/<name>/。

按内容 sha256 全局去重（与 knowledge/poc 现有文件 + 已导入 upstream 比较），
重复跳过。用法：python3 scripts/sync_nuclei_upstream.py <src_repo_dir> <name>
"""
from __future__ import annotations

import hashlib
import shutil
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
POC = REPO / "knowledge" / "poc"


def sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def main() -> int:
    src = Path(sys.argv[1]).resolve()
    name = sys.argv[2]
    out = POC / "upstream" / name
    seen = {sha(p) for p in POC.rglob("*.y*ml") if "upstream" not in p.parts}
    seen |= {sha(p) for p in (POC / "upstream").rglob("*.y*ml")} if (POC / "upstream").exists() else set()
    copied = dup = 0
    for f in sorted(src.rglob("*.y*ml")):
        if ".git" in f.parts:
            continue
        h = sha(f)
        if h in seen:
            dup += 1
            continue
        seen.add(h)
        rel = f.relative_to(src)
        dst = out / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(f, dst)
        copied += 1
    print(f"src={src} name={name} copied={copied} dup_skipped={dup}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
