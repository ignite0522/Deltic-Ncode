#!/usr/bin/env python3
"""把 xray/goby 格式的 poc 适配成 nuclei 模板（保守转换）。

只处理能完整解析的规则：expression 支持 status==N、body.bcontains(b'x')、
headers["k"].contains("v")；含 set 变量/regex/其它 DSL 的规则跳过。
每个模板取第一条可解析规则做单请求探测；解析不了任何规则的文件移到
knowledge/poc-xray/（保留 kb 检索）。

用法：python3 scripts/convert_xray_poc.py <file>...（或 --from-log <nuclei_err_log>）
"""
from __future__ import annotations

import re
import shutil
import sys
from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parents[1]
POC = REPO / "knowledge" / "poc"
XRAY = REPO / "knowledge" / "poc-xray"

BCONTAINS_RE = re.compile(r"body\.bcontains\(\s*b(['\"])(.+?)\1\s*\)", re.S)
HCONTAINS_RE = re.compile(r'headers?\[\s*["\']([^"\']+)["\']\s*\]\.contains\(\s*["\']([^"\']*)["\']\s*\)')
CT_CONTAINS_RE = re.compile(r'content[_-]?type\.contains\(\s*["\']([^"\']*)["\']\s*\)', re.I)
STATUS_RE = re.compile(r"status\s*==\s*(\d{3})")
UNSUPPORTED = re.compile(r"bstartsWith|regex\(|md5\(|base64\(|startswith\(|\.bmatches|random|substr\(|shortyear|month\(|day\(|year\(")


def parse_expr(expr: str):
    if UNSUPPORTED.search(expr):
        return None
    status = STATUS_RE.search(expr)
    words = [m.group(2) for m in BCONTAINS_RE.finditer(expr)]
    headers = [(m.group(1), m.group(2)) for m in HCONTAINS_RE.finditer(expr)]
    ct = CT_CONTAINS_RE.search(expr)
    # 只允许已知构造：把命中的部分抠掉后剩余应只剩逻辑连接符
    residue = expr
    for rx in (BCONTAINS_RE, HCONTAINS_RE, CT_CONTAINS_RE, STATUS_RE):
        residue = rx.sub("", residue)
    if re.search(r"[A-Za-z_]+(?:\.|\()", residue.replace("response", "")):
        return None
    return {
        "status": int(status.group(1)) if status else None,
        "words": words,
        "headers": headers,
        "content_type": ct.group(1) if ct else None,
    }


def convert(path: Path) -> str | None:
    data = yaml.safe_load(path.read_text(encoding="utf-8", errors="replace"))
    if not isinstance(data, dict) or not isinstance(data.get("rules"), dict):
        return None
    for name in sorted(data["rules"]):
        rule = data["rules"][name] or {}
        req = rule.get("request") or {}
        parsed = parse_expr(str(rule.get("expression") or ""))
        if not parsed or not req.get("path") or "{{" in str(req.get("path")):
            continue
        info = data.get("info") or {}
        ident = str(data.get("id") or path.stem)
        lines = [
            f"id: {ident}",
            "",
            "info:",
            f"  name: {info.get('name') or path.stem}",
            f"  author: {info.get('author') or 'ncode-auto'}",
            f"  severity: {info.get('severity') or 'high'}",
            f"  description: Auto-converted from xray-format poc ({path.name}, rule {name}).",
        ]
        if info.get("reference"):
            lines.append("  reference:")
            refs = info["reference"] if isinstance(info["reference"], list) else [info["reference"]]
            lines += [f"    - {str(r)}" for r in refs[:5]]
        if re.match(r"CVE-\d+-\d+", ident):
            lines += ["  classification:", f"    cve-id: {ident}"]
        lines.append(f"  tags: {info.get('tags') or 'auto,xray-convert'}")
        lines.append("")
        lines.append("http:")
        lines.append("  - method: " + str(req.get("method") or "GET").upper())
        lines.append("    path:")
        p = str(req["path"])
        lines.append(f"      - \"{{{{BaseURL}}}}{p if p.startswith('/') else '/' + p}\"")
        if req.get("headers"):
            lines.append("    headers:")
            for k, v in dict(req["headers"]).items():
                lines.append(f"      {k}: {v}")
        if req.get("body"):
            lines.append(f"    body: '{str(req['body']).replace(chr(39), chr(39)*2)}'")
        lines.append("    matchers-condition: and")
        lines.append("    matchers:")
        if parsed["status"]:
            lines += ["      - type: status", "        status:", f"          - {parsed['status']}"]
        if parsed["words"]:
            lines += ["      - type: word", "        part: body", "        words:"]
            lines += [f"          - '{w.replace(chr(39), chr(39)*2)}'" for w in parsed["words"]]
            lines += ["        condition: and"]
        if parsed["content_type"] or parsed["headers"]:
            lines += ["      - type: word", "        part: header", "        words:"]
            vals = [parsed["content_type"]] if parsed["content_type"] else []
            vals += [v for _, v in parsed["headers"]]
            lines += [f"          - '{v.replace(chr(39), chr(39)*2)}'" for v in vals if v]
            lines += ["        condition: or"]
        return "\n".join(lines) + "\n"
    return None


def main() -> int:
    files: list[Path] = []
    if "--from-log" in sys.argv:
        log = Path(sys.argv[sys.argv.index("--from-log") + 1])
        for line in log.read_text(encoding="utf-8", errors="replace").splitlines():
            m = re.search(r"/work/knowledge/poc/(\S+?\.ya?ml)", line)
            if m:
                files.append(POC / m.group(1))
    else:
        files = [Path(a) for a in sys.argv[1:]]
    XRAY.mkdir(parents=True, exist_ok=True)
    ok = moved = 0
    for f in files:
        if not f.exists():
            continue
        out = convert(f)
        if out:
            f.write_text(out, encoding="utf-8")
            ok += 1
        else:
            target = XRAY / f.name
            n = 2
            while target.exists():
                target = XRAY / f"{f.stem}-{n}{f.suffix}"
                n += 1
            shutil.move(str(f), str(target))
            moved += 1
    print(f"converted={ok} moved_to_xray={moved} total={len(files)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
