#!/usr/bin/env python3
"""jsinfo 移植（源自 ncode extension/tools/jsinfo.ts，单一真源在 ts）。

用法：
  python3 jsinfo.py <url|本地文件> [更多目标...]      # URL 拉取，逗号/空格分隔
  cat page.js | python3 jsinfo.py -                  # 内容从 stdin 读
"""
import re
import ssl
import sys
import urllib.request

SECRET_PATTERNS = [
    ("aws_access_key", re.compile(r"AKIA[0-9A-Z]{16}")),
    (
        "token_literal",
        re.compile(
            r"\b(?:api[_-]?key|api[_-]?secret|access[_-]?key|secret[_-]?key|auth[_-]?token|client[_-]?secret)\b"
            r"[\"']?\s*[:=]\s*[\"'][A-Za-z0-9_\-+/=]{8,}[\"']",
            re.I,
        ),
    ),
    (
        "credential",
        re.compile(r"(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.)"),
    ),
    ("password_literal", re.compile(r"\b(?:password|passwd|pwd)\b[\"']?\s*[:=]\s*[\"'][^\"'\s]{4,}[\"']", re.I)),
    ("private_key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
]

ENDPOINT_RE = re.compile(r"[\"']((?:/[A-Za-z0-9_-]+){2,}(?:/[A-Za-z0-9_.${}]+)?)[\"']")
URL_RE = re.compile(r"https?://[^\s\"'`<>()\\\\]+")
DOMAIN_RE = re.compile(r"\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\b", re.I)
SCRIPT_RE = re.compile(r"<script[^>]*\bsrc=[\"']([^\"']+)[\"'][^>]*>", re.I)
SOURCEMAP_RE = re.compile(r"//[#@]\s*sourceMappingURL=([^\s*'\"]+)")

STATIC_EXT = re.compile(r"\.(css|png|jpe?g|gif|svg|ico|woff2?|ttf|eot|mp4|webm|wav|mp3|pdf|zip|gz)$", re.I)
DOMAIN_NOISE = re.compile(r"\.(js|mjs|map|css|json|png|jpe?g|gif|svg|ico|woff2?|ttf|html?|xml|txt)$", re.I)


def uniq_cap(items, cap):
    return list(dict.fromkeys(items))[:cap]


def urljoin(base, path):
    if re.match(r"^https?://", path, re.I):
        return path
    m = re.match(r"^(https?://[^/]+)", base, re.I)
    root = m.group(1) if m else ""
    if path.startswith("/"):
        return root + path
    if root:
        dirpath = re.sub(r"[^/]*$", "", base)
        return dirpath + path
    return path


def extract_js_intel(body, base_url):
    is_html = bool(re.search(r"<html[\s>]", body, re.I) or re.search(r"<!doctype\s+html", body, re.I))
    scripts = uniq_cap(
        [u for u in (urljoin(base_url, m.group(1)) for m in SCRIPT_RE.finditer(body)) if re.search(r"\.m?js(\?|$)", u, re.I)],
        40,
    )
    endpoints = uniq_cap([m.group(1) for m in ENDPOINT_RE.finditer(body) if not STATIC_EXT.search(m.group(1))], 80)
    urls = uniq_cap([re.sub(r"[),.]+$", "", m.group(0)) for m in URL_RE.finditer(body)], 40)
    secrets = []
    for name, rx in SECRET_PATTERNS:
        for m in rx.finditer(body):
            secrets.append("[%s] %s" % (name, m.group(0)[:100]))
    sourcemaps = uniq_cap([m.group(1) for m in SOURCEMAP_RE.finditer(body)], 10)
    domains = uniq_cap(
        [m.group(0).lower() for m in DOMAIN_RE.finditer(body) if not DOMAIN_NOISE.search(m.group(0))], 30
    )
    return {
        "is_html": is_html,
        "scripts": scripts,
        "endpoints": endpoints,
        "urls": urls,
        "secrets": secrets[:30],
        "sourcemaps": sourcemaps,
        "domains": domains,
    }


def fetch(url, timeout):
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ncode"})
    with urllib.request.urlopen(req, timeout=timeout, context=ctx) as r:
        return r.status, r.read(3 * 1024 * 1024).decode("utf-8", "replace")


def format_block(url, status, kb, intel):
    lines = ["== %s（HTTP %s，%dKB%s）" % (url, status, kb, "，HTML" if intel["is_html"] else "")]
    if intel["is_html"] and intel["scripts"]:
        lines.append("JS 引用 %d 个（拼入 targets 逐个继续分析）:" % len(intel["scripts"]))
        for s in intel["scripts"]:
            lines.append("  " + s)
    if intel["endpoints"]:
        lines.append("API 端点(%d): %s" % (len(intel["endpoints"]), ", ".join(intel["endpoints"][:60])))
    if intel["urls"]:
        lines.append("绝对 URL(%d): %s" % (len(intel["urls"]), ", ".join(intel["urls"][:40])))
    if intel["secrets"]:
        lines.append("疑似密钥/凭据(%d)（用 http 逐一验证）:" % len(intel["secrets"]))
        for s in intel["secrets"][:20]:
            lines.append("  " + s)
    if intel["sourcemaps"]:
        lines.append("source map(%d): %s —— 可用 http 下载 .map 还原源码" % (len(intel["sourcemaps"]), ", ".join(intel["sourcemaps"])))
    if intel["domains"]:
        lines.append("引用域名(%d): %s" % (len(intel["domains"]), ", ".join(intel["domains"][:30])))
    if len(lines) == 1:
        lines.append("（未提取到情报）")
    return "\n".join(lines)


def main():
    args = [a for arg in sys.argv[1:] for a in arg.split(",") if a]
    if not args:
        print("用法: jsinfo.py <url|文件|-> ...", file=sys.stderr)
        sys.exit(2)
    blocks = []
    for t in args:
        if t == "-":
            body = sys.stdin.read()[: 3 * 1024 * 1024]
            blocks.append(format_block("stdin", "-", len(body) // 1024, extract_js_intel(body, "http://stdin.invalid/")))
            continue
        if re.match(r"^https?://", t, re.I) or "://" not in t:
            url = t if re.match(r"^https?://", t, re.I) else "http://" + t
            try:
                status, body = fetch(url, 10)
            except Exception as e:
                blocks.append("== %s：请求失败 %s" % (url, e))
                continue
            kb = len(body) // 1024
            blocks.append(format_block(url, status, kb, extract_js_intel(body, url)))
        else:
            with open(t, "rb") as f:
                body = f.read(3 * 1024 * 1024).decode("utf-8", "replace")
            blocks.append(format_block(t, "file", len(body) // 1024, extract_js_intel(t, t)))
    print("\n\n".join(blocks))


if __name__ == "__main__":
    main()
