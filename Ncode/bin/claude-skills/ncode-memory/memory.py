#!/usr/bin/env python3
"""ncode-memory skill：claude worker 的 findings/creds 落库查询与 brief 读写。

作用域由机制锁定：按 NCODE_WORKER_ID 在 worker_tasks 里找 running 任务，
读写只作用于该任务的 run/asset；无 running 任务直接失败。
主代理侧继续用 pi 原生工具，不经过本脚本。
"""

import argparse
import os
import sqlite3
import sys
from datetime import datetime

KINDS = ("vuln", "shell", "info", "fact", "vector")
CRED_KINDS = ("password", "api_key", "token", "ssh_key", "cookie", "database", "other")
DB_FILE = "ncode.db"
BRIEF_DIR = "ncode-briefs"

# Windows 控制台默认 GBK：统一 UTF-8 输出，避免调用方按 UTF-8 解码乱码
sys.stdin.reconfigure(encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def fail(msg):
    sys.stderr.write(msg + "\n")
    sys.exit(1)


# 数据根（ncode.db 与 ncode-briefs 所在目录）：显式传 --root 或 NCODE_APP_ROOT env；
# 都没有时才从 cwd 向上找（兼容手工调试），脚本不猜生产路径。
ROOT = None


def resolve_root(explicit):
    global ROOT
    candidates = [explicit, os.environ.get("NCODE_APP_ROOT")]
    root = next((c for c in candidates if c), None)
    if root:
        root = os.path.abspath(root)
        if not os.path.exists(os.path.join(root, DB_FILE)):
            fail("ncode.db 不在 %s：确认任务运行目录后重试，或用 --root 指定" % root)
    else:
        d = os.getcwd()
        for _ in range(6):
            if os.path.exists(os.path.join(d, DB_FILE)):
                root = d
                break
            parent = os.path.dirname(d)
            if parent == d:
                break
            d = parent
        if not root:
            fail("未找到 ncode.db：用 --root <任务运行目录> 指定（容器内通常是 --root /app）")
    ROOT = root


def connect(args):
    resolve_root(getattr(args, "root", None))
    con = sqlite3.connect(os.path.join(ROOT, DB_FILE), timeout=10)
    con.execute("PRAGMA busy_timeout = 5000")
    return con


def current_task(con):
    wid = (os.environ.get("NCODE_WORKER_ID") or "").strip()
    if not wid:
        fail("缺少 NCODE_WORKER_ID")
    row = con.execute(
        "SELECT wt.id, wt.run_id, wt.asset_id FROM worker_tasks wt "
        "WHERE wt.worker_id = ? AND wt.state = 'running' ORDER BY wt.id DESC LIMIT 1",
        (wid,),
    ).fetchone()
    if not row:
        fail("当前没有 running 任务；等待主代理任务单")
    return {"wid": wid, "task_id": row[0], "run_id": row[1], "asset_id": row[2]}


def stdin_or_value(value):
    return sys.stdin.read() if value == "-" else value


def cmd_findings_add(args):
    if args.kind not in KINDS:
        fail("kind 无效：%s" % args.kind)
    detail = (stdin_or_value(args.detail) or "").strip()
    if not detail:
        fail("detail 为空")
    con = connect(args)
    task = current_task(con)
    evidence = args.evidence_ref or ("skill:ncode-memory:%s" % task["wid"])
    cur = con.execute(
        "INSERT INTO findings (run_id, asset_id, kind, detail, evidence_ref) VALUES (?, ?, ?, ?, ?)",
        (task["run_id"], task["asset_id"], args.kind, detail, evidence),
    )
    con.commit()
    print("findings#%d 已记录" % cur.lastrowid)


def cmd_findings_query(args):
    if args.kind and args.kind not in KINDS:
        fail("kind 无效：%s" % args.kind)
    con = connect(args)
    task = current_task(con)
    sql = "SELECT id, kind, detail FROM findings WHERE run_id = ? AND asset_id = ?"
    params = [task["run_id"], task["asset_id"]]
    if args.kind:
        sql += " AND kind = ?"
        params.append(args.kind)
    sql += " ORDER BY id DESC LIMIT ?"
    params.append(args.limit)
    rows = con.execute(sql, params).fetchall()
    lines = ["#%d [%s] %s" % (r[0], r[1], str(r[2])[:120]) for r in rows]
    print("共 %d 条" % len(rows))
    if lines:
        print("\n".join(lines))


def cmd_creds_add(args):
    if args.kind not in CRED_KINDS:
        fail("kind 无效：%s" % args.kind)
    secret = (stdin_or_value(args.secret) or "").strip()
    if not secret:
        fail("secret 为空")
    con = connect(args)
    task = current_task(con)
    added, skipped, ids = 0, 0, []
    cur = con.execute(
        "INSERT OR IGNORE INTO creds (run_id, asset_id, kind, username, secret, source) VALUES (?, ?, ?, ?, ?, ?)",
        (task["run_id"], task["asset_id"], args.kind, args.username, secret, args.source),
    )
    if cur.rowcount:
        added += 1
        ids.append(cur.lastrowid)
    else:
        skipped += 1
    con.commit()
    print("凭证入库 %d 条（重复跳过 %d）：%s" % (added, skipped, ", ".join("creds#%d" % i for i in ids) or "无"))


def cmd_creds_query(args):
    if args.kind and args.kind not in CRED_KINDS:
        fail("kind 无效：%s" % args.kind)
    con = connect(args)
    task = current_task(con)
    sql = "SELECT id, kind, username, secret, source FROM creds WHERE run_id = ? AND asset_id = ?"
    params = [task["run_id"], task["asset_id"]]
    if args.kind:
        sql += " AND kind = ?"
        params.append(args.kind)
    sql += " ORDER BY id DESC LIMIT ?"
    params.append(args.limit)
    rows = con.execute(sql, params).fetchall()
    lines = [
        "#%d [%s] %s:%s%s" % (r[0], r[1] or "other", r[2] or "-", r[3], (" (来源 %s)" % r[4]) if r[4] else "")
        for r in rows
    ]
    print("共 %d 条" % len(rows))
    if lines:
        print("\n".join(lines))


def brief_path(task):
    return os.path.join(ROOT, BRIEF_DIR, "asset-%d.md" % task["asset_id"])


def cmd_brief_read(args):
    con = connect(args)
    task = current_task(con)
    path = brief_path(task)
    if not os.path.exists(path):
        print("暂无 brief（%s/%s 不存在）" % (BRIEF_DIR, os.path.basename(path)))
        return
    with open(path, encoding="utf-8") as f:
        text = f.read()
    if args.max_chars and len(text) > args.max_chars:
        text = text[: args.max_chars] + "\n…（截断，共 %d 字符）" % len(text)
    print(text)


def cmd_brief_write(args):
    content = (stdin_or_value(args.content) or "").strip()
    if not content:
        fail("内容为空（从 stdin 读入）")
    con = connect(args)
    task = current_task(con)
    os.makedirs(os.path.join(ROOT, BRIEF_DIR), exist_ok=True)
    path = brief_path(task)
    if args.replace:
        entry = content + "\n"
        mode = "replace"
        prev = ""
    else:
        stamp = datetime.now().strftime("%H:%M")
        entry = "**[worker %s %s]**\n%s\n" % (task["wid"], stamp, content)
        mode = "append"
        prev = ""
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                prev = f.read()
    with open(path, "w", encoding="utf-8") as f:
        f.write(prev + ("" if not prev or prev.endswith("\n") else "\n") + entry)
    print(
        "已写入 %s/%s（%d 字节，mode=%s）"
        % (BRIEF_DIR, os.path.basename(path), len(entry.encode("utf-8")), mode)
    )


def main():
    ap = argparse.ArgumentParser(prog="memory.py", description="ncode-memory：findings/creds/brief")
    ap.add_argument(
        "--root",
        default=None,
        help="任务运行目录（ncode.db 所在）；缺省读 NCODE_APP_ROOT env，再缺省从 cwd 向上找",
    )
    sub = ap.add_subparsers(dest="group", required=True)

    f = sub.add_parser("findings", help="发现与进度记账")
    fa = f.add_subparsers(dest="action", required=True)
    add = fa.add_parser("add")
    add.add_argument("--kind", required=True, choices=KINDS)
    add.add_argument("--detail", required=True, help="详情；传 - 从 stdin 读")
    add.add_argument("--evidence-ref", default=None)
    add.set_defaults(fn=cmd_findings_add)
    q = fa.add_parser("query")
    q.add_argument("--kind", default=None, choices=KINDS)
    q.add_argument("--limit", type=int, default=100)
    q.set_defaults(fn=cmd_findings_query)

    c = sub.add_parser("creds", help="凭证入库与查询")
    ca = c.add_subparsers(dest="action", required=True)
    add = ca.add_parser("add")
    add.add_argument("--secret", required=True, help="凭证本体；传 - 从 stdin 读")
    add.add_argument("--kind", default="other", choices=CRED_KINDS)
    add.add_argument("--username", default=None)
    add.add_argument("--source", default=None)
    add.set_defaults(fn=cmd_creds_add)
    q = ca.add_parser("query")
    q.add_argument("--kind", default=None, choices=CRED_KINDS)
    q.add_argument("--limit", type=int, default=100)
    q.set_defaults(fn=cmd_creds_query)

    b = sub.add_parser("brief", help="测试过程 brief")
    ba = b.add_subparsers(dest="action", required=True)
    r = ba.add_parser("read")
    r.add_argument("--max-chars", type=int, default=16000)
    r.set_defaults(fn=cmd_brief_read)
    w = ba.add_parser("write")
    w.add_argument("--replace", action="store_true", help="整篇重写；缺省追加")
    w.add_argument("--content", default="-", help="内容；缺省从 stdin 读")
    w.set_defaults(fn=cmd_brief_write)

    args = ap.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
