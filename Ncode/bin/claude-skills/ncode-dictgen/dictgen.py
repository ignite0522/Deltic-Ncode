#!/usr/bin/env python3
"""dictgen 移植（源自 ncode extension/tools/dictgen.ts，单一真源在 ts）。

用法：
  python3 dictgen.py --keywords "公司名,域名,姓名" [--size mini|normal] [--output social-dict.txt] [--max-lines 200000]
  python3 dictgen.py --mode paths --keywords "公司名,产品名" [--size mini|normal] [--output path-dict.txt]
"""
import argparse
import itertools
import sys

MIDDLE = ["@", "#", ".", "$", "%", "!", ","]
USERS = [
    "root", "test", "admin", "sys", "system", "manager", "administrator",
    "server", "sa", "mysql", "oracle", "mssql", "sqlserver", "web", "super",
    "superman", "webadmin", "apache", "iis",
]
PASSWORDS = [
    "123", "321", "1234", "12345", "123456", "12345678", "123123", "111", "888", "666",
    "111111", "666666", "888888", "1234abcd", "2000", "2003", "2008", "2012", "2016", "2018",
    "2019", "2020", "2021", "2022", "2023", "2024", "2025", "2026", "abc", "abcd", "aaa",
    "passwd", "pass", "pass123", "password", "pwd", "1qaz", "!QAZ",
]
MINI_PASSWORDS = [
    "123", "321", "1234", "12345", "123456", "666666", "2018", "2019", "2020", "2021",
    "2022", "2023", "2024", "2025", "2026", "1234abcd", "abc", "abcd",
]
MINI_FIXED = ["P@ssw0rd", "123456", "1qaz@WSX", "1qaz2WSX"]

PATH_SEGS = [
    "admin", "manage", "console", "portal", "app", "api", "service", "system",
    "test", "dev", "uat", "demo", "backend", "web", "gateway", "auth", "sso",
    "login", "oa", "crm", "erp", "hr", "report", "monitor", "dashboard",
    "file", "upload", "static", "public", "data", "internal", "intranet", "v1", "v2",
    "metadata", "search", "ledger", "health", "config", "info", "status", "version",
    "users", "token", "docs", "swagger", "graph",
]
PATH_SEGS_MINI = [
    "admin", "api", "app", "test", "console", "portal", "manage", "service",
    "web", "v1", "v2", "login",
]
FILE_ROOTS = [
    "credentials", "creds", "secret", "secrets", "password", "passwd", "pwd",
    "token", "key", "keys", "auth", "db", "database", "config", "backup", "sync",
    "connection", "dsn",
]
FILE_ROOTS_MINI = ["credentials", "password", "secret", "token", "config", "backup"]
FILE_EXTS = [
    ".conf", ".cfg", ".ini", ".env", ".json", ".yml", ".yaml", ".txt", ".xml", ".properties", ".bak",
]
FILE_EXTS_MINI = [".conf", ".env", ".json", ".txt"]


def generate_file_dict(keywords, size):
    """凭据/配置文件名字典：关键词×凭据词根×扩展名组合。"""
    kws = []
    seen_k = set()
    for kw in keywords:
        k = kw.strip().lower()
        if k and k not in seen_k:
            seen_k.add(k)
            kws.append(k)
    roots = FILE_ROOTS_MINI if size == "mini" else FILE_ROOTS
    exts = FILE_EXTS_MINI if size == "mini" else FILE_EXTS

    out = []
    seen = set()

    def add(p):
        if p and p not in seen:
            seen.add(p)
            out.append(p)

    for root in roots:
        for ext in exts:
            add(root + ext)
    for k in kws:
        for ext in exts:
            add(k + ext)
        for root in roots:
            for ext in exts:
                add("%s_%s%s" % (k, root, ext))
                add("%s_%s%s" % (root, k, ext))
                if size == "normal":
                    add("%s-%s%s" % (k, root, ext))
    return out


def capitalize_keyword(keyword):
    return keyword[:1].upper() + keyword[1:] if keyword else keyword


def generate_path_dict(keywords, size):
    """API 路径字典：关键词×通用段的多段组合（平铺字典只探根路径，组合需在此生成）。"""
    kws = []
    seen_k = set()
    for kw in keywords:
        k = kw.strip().strip("/").lower()
        if k and k not in seen_k:
            seen_k.add(k)
            kws.append(k)
    segs = PATH_SEGS_MINI if size == "mini" else PATH_SEGS

    out = []
    seen = set()

    def add(p):
        if p and p not in seen:
            seen.add(p)
            out.append(p)

    for k in kws:
        add(k)
    for s in segs:
        add(s)
    for k in kws:
        for s in segs:
            add(k + "/" + s)
            add(s + "/" + k)
            if size == "normal":
                add(k + "-" + s)
                add(s + "-" + k)
                add(k + s)
    for a, b in itertools.permutations(kws, 2):
        add(a + "/" + b)
        if size == "normal":
            add(a + "-" + b)
    return out


def generate_social_dict(keywords, size):
    variants = []
    seen_v = set()
    for kw in keywords:
        t = kw.strip()
        if not t:
            continue
        for v in (t, capitalize_keyword(t)):
            if v not in seen_v:
                seen_v.add(v)
                variants.append(v)

    out = []
    seen = set()

    def add(v):
        if v and v not in seen:
            seen.add(v)
            out.append(v)

    if size == "mini":
        for fixed in MINI_FIXED:
            add(fixed)
        for keyword in variants:
            add(keyword + "@@123")
            add(keyword + "123!@#")
            for password in MINI_PASSWORDS:
                add(keyword + password)
                add(keyword + "@" + password)
        return out

    for keyword in variants:
        for user in USERS:
            add(keyword + "@" + user)
            add(user + "@" + keyword)
        for middle in MIDDLE:
            for password in PASSWORDS:
                add(keyword + middle + password)
                add(keyword + middle + password + "!")
                add(keyword + password + middle)
                add(keyword + "@" + password + middle)
        for password in PASSWORDS:
            add(keyword + password)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--keywords", required=True, help="逗号分隔关键词：姓名/公司/域名/项目名/年份等")
    ap.add_argument("--mode", choices=["social", "paths", "files"], default="social", help="social=口令字典；paths=API 路径字典（关键词×通用段多段组合）；files=凭据/配置文件名字典（关键词×凭据词根×扩展名）")
    ap.add_argument("--size", choices=["mini", "normal"], default="normal", help="mini 约 30 条/关键词；normal 约 1100 条/关键词")
    ap.add_argument("--output", default="social-dict.txt")
    ap.add_argument("--max-lines", type=int, default=200000)
    a = ap.parse_args()
    keywords = list(dict.fromkeys(k.strip() for k in a.keywords.split(",") if k.strip()))
    if not keywords:
        print("缺少关键词", file=sys.stderr)
        sys.exit(2)
    if a.mode == "paths" and a.output == "social-dict.txt":
        a.output = "path-dict.txt"
    if a.mode == "files" and a.output == "social-dict.txt":
        a.output = "file-dict.txt"
    gen = generate_path_dict if a.mode == "paths" else generate_file_dict if a.mode == "files" else generate_social_dict
    all_lines = gen(keywords, a.size)
    lines = all_lines[: max(1, a.max_lines)]
    with open(a.output, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    truncated = len(all_lines) > len(lines)
    print(
        "社工字典已生成：%s\n关键词 %d 个（含首字母大写变体），size=%s，共 %d 行%s"
        % (a.output, len(keywords), a.size, len(lines), "（上限 %d，已截断）" % a.max_lines if truncated else "")
    )
    print("预览：")
    print("\n".join(lines[:20]))


if __name__ == "__main__":
    main()
