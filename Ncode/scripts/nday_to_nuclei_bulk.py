#!/usr/bin/env python3
"""批量把 knowledge/nday 文档转成 nuclei 模板（knowledge/poc/auto-nday/）。

提取规则（缺一跳过，宁缺勿滥）：
  1. 请求：fenced 原始 HTTP（GET/POST ... HTTP/）> fenced curl > fenced python requests。
  2. 成功特征：请求块之后 500 字内的『返回/出现/包含/响应/成功』关键字，或紧随其后的
     fenced 响应块首行。提不出特征的不生成（避免纯 status==200 的盲模板）。
  3. id：CVE/CNVD 优先，否则用文件名 slug；按 (path, keyword) 去重，同一漏洞多篇只出一份。

用法：
  python3 scripts/nday_to_nuclei_bulk.py            # dry-run 统计
  python3 scripts/nday_to_nuclei_bulk.py --write    # 写入 knowledge/poc/auto-nday/
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlparse

REPO = Path(__file__).resolve().parents[1]
NDAY = REPO / "knowledge" / "nday"
OUT = REPO / "knowledge" / "poc" / "auto-nday"

FENCE_RE = re.compile(r"```([a-zA-Z0-9+-]*)\r?\n(.*?)```", re.S)
CVE_RE = re.compile(r"(CVE-\d{4}-\d{4,})")
CNVD_RE = re.compile(r"(CNVD-\d{4}-\d{4,})")
RAW_HTTP_RE = re.compile(r"^(GET|POST|PUT|DELETE|HEAD|OPTIONS)\s+(\S+)\s+HTTP/", re.M)
SEV_MAP = [("critical", "critical"), ("危急", "critical"), ("严重", "critical"), ("高危", "high"), ("high", "high"), ("中危", "medium"), ("medium", "medium"), ("低危", "low"), ("low", "low")]
KW_RE = re.compile(r"(?:返回|出现|包含|响应|成功|存在)[^\n]{0,20}?[\"'“」‘]([A-Za-z0-9_\-{}./+\[\]=:&?%]{5,90})[\"'”‘]")
TYPE_MAP = [("sql", "sqli"), ("注入", "sqli"), ("rce", "rce"), ("命令执行", "rce"), ("代码执行", "rce"), ("上传", "file-upload"), ("泄露", "disclosure"), ("未授权", "unauth"), ("绕过", "auth-bypass"), ("弱口令", "default-login"), ("反序列化", "deserialization"), ("ssrf", "ssrf"), ("xss", "xss"), ("csrf", "csrf"), ("xxe", "xxe"), ("文件读取", "lfi"), ("目录遍历", "lfi")]


def severity(text: str) -> str:
    low = text.lower()
    for k, v in SEV_MAP:
        if k in low:
            return v
    return "high"


def vuln_types(title: str) -> list[str]:
    out = []
    for k, v in TYPE_MAP:
        if k in title.lower() and v not in out:
            out.append(v)
    return out[:3]


def slug(name: str) -> str:
    s = re.sub(r"[^A-Za-z0-9]+", "-", name).strip("-").lower()
    return s[:60] or "vuln"


def parse_curl(block: str) -> tuple[str, list[str]] | None:
    text = " ".join(block.split())
    m = re.search(r"curl\s+[^ ]*?https?://[^/\s]+(/\S*)", text)
    if not m:
        return None
    path = unquote(m.group(1))
    method = "POST" if re.search(r"-X\s*POST|--data|-d\s", text) else "GET"
    lines = [f"{method} {path} HTTP/1.1", "Host: {{Hostname}}"]
    for h in re.findall(r"-H\s*[\"']([^\"':]+):\s*([^\"']+)[\"']", text):
        lines.append(f"{h[0]}: {h[1]}")
    if h := re.search(r"(?:--data(?:-raw)?|-d)\s*[\"']([^\"']+)[\"']", text):
        lines += ["Content-Type: application/x-www-form-urlencoded", "", h.group(1)]
    return "raw", lines


def parse_raw_http(block: str) -> tuple[str, list[str]] | None:
    if not RAW_HTTP_RE.search(block):
        return None
    lines = []
    for ln in block.strip().splitlines():
        ln = ln.rstrip()
        if not ln.strip():
            continue
        low = ln.lower()
        if low.startswith("host:"):
            continue
        if low.startswith(("content-length:", "connection:")):
            continue
        lines.append(ln)
    lines.insert(1, "Host: {{Hostname}}")
    return "raw", lines


def parse_python(block: str) -> tuple[str, list[str]] | None:
    m = re.search(r"requests\.(get|post|put|delete)\(\s*[\"']([^\"']+)[\"']", block)
    if not m:
        return None
    url = m.group(2)
    path = urlparse(url).path or "/"
    if q := urlparse(url).query:
        path += "?" + q
    lines = [f"{m.group(1).upper()} {path} HTTP/1.1", "Host: {{Hostname}}"]
    return "raw", lines


def kw_ok(k: str | None) -> bool:
    return bool(k) and not k.lower().startswith(("http", "/")) and "://" not in k and " " not in k and 3 <= len(k) <= 90


def find_keyword(text_after: str, fences_after: list[tuple[str, str, int]]) -> str | None:
    for lang, body, _ in fences_after[:2]:
        if lang.lower() in ("", "text", "json", "html", "http"):
            first = next((ln.strip() for ln in body.splitlines() if ln.strip()), "")
            if kw_ok(first):
                return first
    m = KW_RE.search(text_after[:500])
    if m and kw_ok(m.group(1)):
        return m.group(1)
    return None


def yaml_str(s: str) -> str:
    return json.dumps(s, ensure_ascii=False)


def build(md: Path) -> tuple[str, str, str, str] | None:
    text = md.read_text(encoding="utf-8", errors="replace")
    fences = [(m.group(1) or "", m.group(2), m.start()) for m in FENCE_RE.finditer(text)]
    req = None
    kw = None
    for i, (lang, body, pos) in enumerate(fences):
        parsed = None
        low = body.strip().lower()
        if low.startswith(("get ", "post ", "put ", "delete ", "head ", "options ")) or RAW_HTTP_RE.search(body):
            parsed = parse_raw_http(body)
        elif "curl " in body:
            parsed = parse_curl(body)
        elif "requests." in body:
            parsed = parse_python(body)
        if not parsed:
            continue
        after = text[pos: pos + 900]
        kw = find_keyword(after, fences[i + 1:])
        if kw:
            req = parsed
            break
    if not (req and kw):
        return None
    _, lines = req
    if not lines or len(lines[0].split(" ", 2)) < 2:
        return None
    ident = (CVE_RE.search(text) or CNVD_RE.search(text))
    title = md.stem
    vid = ident.group(1) if ident else ""
    path_key = lines[0].split(" ")[1]
    sev = severity(text)
    types = vuln_types(title)
    vendor_dir = md.parent.name if md.parent != NDAY else md.relative_to(NDAY).parts[0]
    vendor = slug(vendor_dir)
    ascii_title = next((w for w in re.findall(r"[A-Za-z0-9]{3,}", title)), "")
    if not vid:
        vid = f"{vendor or ascii_title or 'vuln'}-{abs(hash(path_key + kw)) % 100000}"
    tags = ["auto"] + (["cve"] if vid.startswith("CVE") else ["cnvd"] if vid.startswith("CNVD") else []) + ([vendor] if vendor else []) + types
    content = "\n".join(
        [
            f"id: {vid}-{abs(hash(path_key + kw)) % 100000}",
            "",
            "info:",
            f"  name: {yaml_str(title)}",
            "  author: ncode-auto",
            f"  severity: {sev}",
            f"  description: Bulk-converted from {md.relative_to(REPO).as_posix()}",
            "  classification: {}",
            "  tags: " + ",".join(dict.fromkeys(tags)),
            "",
            "http:",
            "  - raw:",
            "      - |",
        ]
        + [f"        {ln}" for ln in lines]
        + [
            "",
            "    matchers-condition: and",
            "    matchers:",
            "      - type: status",
            "        status:",
            "          - 200",
            "      - type: word",
            "        part: body",
            "        words:",
            f"          - {yaml_str(kw)}",
            "",
        ]
    )
    return vid, path_key, kw, content


def main() -> int:
    write = "--write" in sys.argv
    OUT.mkdir(parents=True, exist_ok=True)
    seen: set[tuple[str, str, str]] = set()
    plan: list[tuple[Path, Path, str]] = []
    stats = {"docs": 0, "no_request": 0, "no_keyword": 0, "dup": 0}
    for md in sorted(NDAY.rglob("*.md")):
        stats["docs"] += 1
        built = build(md)
        if not built:
            stats["no_request"] += 1
            continue
        vid, path_key, kw, content = built
        key = (vid, path_key, kw)
        if key in seen:
            stats["dup"] += 1
            continue
        seen.add(key)
        out = OUT / f"{vid.lower()}.yaml"
        n = 2
        while out.exists():
            out = OUT / f"{vid.lower()}-{n}.yaml"
            n += 1
        plan.append((md, out, content))
    for md, out, content in plan:
        print(("WRITE " if write else "PLAN  ") + f"{out.relative_to(REPO)}  <-  {md.relative_to(REPO)}")
        if write:
            out.write_text(content, encoding="utf-8")
    print("STATS " + json.dumps({**stats, "generated": len(plan), "write": write}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
