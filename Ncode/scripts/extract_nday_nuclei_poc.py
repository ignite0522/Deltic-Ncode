#!/usr/bin/env python3
"""从 knowledge/nday 的 md 里提取内嵌 nuclei 片段，生成完整模板到 knowledge/poc。

md 约定：『以下为 nuclei 模板原文』后跟 ```yaml 代码块；块内可能是
完整模板（以 id: 开头）或纯 http 片段（以 - raw:/- method: 开头）。
片段会被包上 id/info 头；完整模板原样落盘。已存在的 poc（按文件名）跳过。

用法：
  python3 scripts/extract_nday_nuclei_poc.py            # dry-run，只打印计划
  python3 scripts/extract_nday_nuclei_poc.py --write    # 实际写文件
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
NDAY = REPO / "knowledge" / "nday"
POC = REPO / "knowledge" / "poc"

MARKER = "以下为 nuclei 模板原文"
FENCE_RE = re.compile(r"```yaml\r?\n(.*?)```", re.S)
CVE_RE = re.compile(r"(CVE-\d{4}-\d+)")
SEV_RE = re.compile(r"严重级别[:：]\s*(info|low|medium|high|critical)", re.I)
TITLE_RE = re.compile(r"^##\s+(.+)$", re.M)


def slug_tags(title: str, limit: int = 4) -> list[str]:
    out: list[str] = []
    for w in re.findall(r"[A-Za-z0-9]{3,}", title):
        lw = w.lower()
        if lw in ("cve", "rce") or lw in out:
            continue
        out.append(lw)
        if len(out) >= limit:
            break
    return out


def build(md: Path, frag: str) -> tuple[str, str] | None:
    text = md.read_text(encoding="utf-8", errors="replace")
    cm = CVE_RE.search(text) or CVE_RE.search(md.name) or CVE_RE.search(md.parent.name)
    if not cm:
        return None
    cve = cm.group(1)
    year = cve.split("-")[1]
    tm = TITLE_RE.search(text)
    title = tm.group(1).strip() if tm else md.stem
    sm = SEV_RE.search(text)
    sev = sm.group(1).lower() if sm else "high"
    refs = re.findall(r"https?://\S+", text.split("## 参考", 1)[-1])[:4]
    frag = frag.rstrip()
    if re.match(r"\s*id:", frag):
        return cve, frag + "\n"
    lines = [
        f"id: {cve}",
        "",
        "info:",
        f"  name: {title}",
        "  author: ncode-auto",
        f"  severity: {sev}",
        f"  description: Extracted from {md.relative_to(REPO).as_posix()}",
    ]
    if refs:
        lines.append("  reference:")
        lines += [f"    - {r}" for r in refs]
    lines += [
        "  classification:",
        f"    cve-id: {cve}",
        "  tags: " + ",".join(dict.fromkeys(["cve", f"cve{year}", "auto"] + slug_tags(title))),
        "",
        "http:",
        frag,
        "",
    ]
    return cve, "\n".join(lines)


def main() -> int:
    write = "--write" in sys.argv
    existing = {p.name for p in POC.rglob("*.y*ml")}
    plan: list[tuple[Path, Path, str]] = []
    skipped = 0
    for md in sorted(NDAY.rglob("*.md")):
        text = md.read_text(encoding="utf-8", errors="replace")
        if MARKER not in text:
            continue
        m = FENCE_RE.search(text, text.index(MARKER))
        if not m:
            continue
        built = build(md, m.group(1))
        if not built:
            continue
        cve, content = built
        out = POC / cve.split("-")[1] / f"{cve}.yaml"
        if out.name in existing or out.exists():
            skipped += 1
            continue
        existing.add(out.name)
        plan.append((md, out, content))
    for md, out, content in plan:
        print(("WRITE " if write else "PLAN  ") + f"{out.relative_to(REPO)}  <-  {md.relative_to(REPO)}")
        if write:
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_text(content, encoding="utf-8")
    print(f"total={len(plan)} skipped_existing={skipped} write={write}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
