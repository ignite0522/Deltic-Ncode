#!/usr/bin/env python3
"""知识库检索（与 extension/tools/kb.ts 行为对齐）。

用法：
  python3 kb.py "关键词 空格 分词" [limit]

扫描 NCODE_KB_DIRS（os.pathsep 分隔；缺省 /app/knowledge 全库）。
rg 优先（NCODE_RG、工作目录/仓库旁挂 tools/sidecar、PATH），缺失时 grep -ril 回退。
打分与 ts 版一致：命中词数计分；JSONL 按行取最佳；按 Python 脚本、其它脚本、
文档/数据三档展示，每档最多 limit 条。未命中提示 ncode-ghsearch。
"""
import os
import re
import shutil
import subprocess
import sys

TOKEN_SPLIT = re.compile(r"[\s,，、;；|]+")
PY_SUFFIX_RE = re.compile(r"\.py$", re.I)
OTHER_SCRIPT_SUFFIX_RE = re.compile(
    r"\.(java|sh|bash|zsh|pl|rb|go|js|mjs|cjs|ts|php|ps1|sql|ya?ml|jsonl|json)$", re.I
)
TIER_TITLES = ("【第一梯队·Python 脚本】", "【第二梯队·其它脚本】", "【第三梯队·文档/数据】")


def tokens_of(keyword):
    out = []
    for t in TOKEN_SPLIT.split(keyword.lower()):
        if t and (len(t) >= 2 or re.search(r"[㐀-鿿]", t)):
            out.append(t)
    seen, uniq = set(), []
    for t in out:
        if t not in seen:
            seen.add(t)
            uniq.append(t)
    return uniq[:12]


def scan_dirs():
    env = os.environ.get("NCODE_KB_DIRS", "").strip()
    if env:
        return [d for d in env.split(os.pathsep) if os.path.isdir(d)]
    for root in ("/app/knowledge", os.path.join(os.getcwd(), "knowledge")):
        if os.path.isdir(root):
            return [root]
    return []


def resolve_rg():
    name = "rg.exe" if os.name == "nt" else "rg"
    root = os.path.dirname(os.path.abspath(__file__))
    for _ in range(3):
        root = os.path.dirname(root)
    candidates = [os.environ.get("NCODE_RG")]
    for base in (os.getcwd(), root):
        candidates.append(os.path.join(base, "tools", "sidecar", name))
    for p in candidates:
        if p and os.path.isfile(p):
            return p
    return shutil.which("rg")


def _run(args):
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=30, errors="replace")
    except Exception:
        return None
    return r


def rg_files(dirs, tokens):
    bin = resolve_rg()
    if bin:
        args = [bin, "-l", "-i", "-F", "--no-messages", "--no-ignore"]
        for t in tokens:
            args += ["-e", t]
        args += ["--"] + dirs
        r = _run(args)
        if r is not None and r.returncode in (0, 1):
            return [l.strip() for l in (r.stdout or "").splitlines() if l.strip()]
    args = ["grep", "-rilI", "-F", "--exclude-dir=.git", "--exclude-dir=.svn", "--exclude-dir=node_modules"]
    for t in tokens:
        args += ["-e", t]
    args += ["--"] + dirs
    r = _run(args)
    if r is None or r.returncode not in (0, 1):
        return []
    return [l.strip() for l in (r.stdout or "").splitlines() if l.strip()]


def tier_of(path):
    lower = path.lower()
    if PY_SUFFIX_RE.search(lower):
        return 0
    if OTHER_SCRIPT_SUFFIX_RE.search(lower):
        return 1
    return 2


def score_line(text, name, tokens):
    lower = text.lower()
    distinct = total = 0
    first = -1
    for t in tokens:
        n = lower.count(t)
        if n > 0:
            distinct += 1
            total += n
            if first < 0:
                first = lower.find(t)
    name_hit = any(t in name for t in tokens)
    if first < 0 and not name_hit:
        return 0, ""
    if first >= 0:
        title = re.sub(r"\s+", " ", text[max(0, first - 100) : first + 220]).strip()
    else:
        title = os.path.basename(name)
    return distinct * 100 + min(total, 60) + (5 if name_hit else 0), title


def score_file(path, tokens):
    try:
        with open(path, "rb") as f:
            text = f.read().decode("utf-8", "replace")
    except OSError:
        return 0, ""
    name = path.lower()
    if name.endswith(".jsonl"):
        best_score, best_title = 0, ""
        for line in text.splitlines():
            if not line:
                continue
            s, title = score_line(line, name, tokens)
            if s > best_score:
                best_score, best_title = s, title
        return best_score, best_title
    return score_line(text, name, tokens)


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if len(sys.argv) < 2:
        print("用法: kb.py <关键词> [limit]", file=sys.stderr)
        sys.exit(2)
    tokens = tokens_of(sys.argv[1])
    limit = max(1, min(int(sys.argv[2]), 100)) if len(sys.argv) > 2 else 20
    dirs = scan_dirs()
    if not dirs or not tokens:
        print("命中 0 条（目录 %d 个，关键词 %d 个）" % (len(dirs), len(tokens)))
        print("本地未命中，可用 ncode-ghsearch 检索 GitHub。")
        return
    paths = rg_files(dirs, tokens)
    scored = []
    for p in paths:
        s, title = score_file(p, tokens)
        if s > 0:
            scored.append((tier_of(p), s, p, title))
    scored.sort(key=lambda h: (h[0], -h[1]))
    groups = []
    shown = 0
    for tier in range(len(TIER_TITLES)):
        group = [h for h in scored if h[0] == tier][:limit]
        if group:
            groups.append((tier, group))
            shown += len(group)
    print("命中 %d 条（初筛 %d 文件，目录 %d 个；每档上限 %d）" % (shown, len(paths), len(dirs), limit))
    if not groups:
        print("本地未命中，可用 ncode-ghsearch 检索 GitHub。")
        return
    for i, (tier, group) in enumerate(groups):
        if i:
            print()
        print(TIER_TITLES[tier])
        for _tier, _score, p, title in group:
            print("%s — %s" % (p, (title or "")[:160]))


if __name__ == "__main__":
    main()
