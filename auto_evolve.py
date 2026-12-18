#!/usr/bin/env python3
"""Deltic-Ncode autonomous self-evolution loop.

Implements the 8-item self-evolution design:
  1. long-living task claim + lease/heartbeat (dead leases are reclaimed)
  2. context-half handoff (monitor session context; at 50% write HANDOFF.md and
     restart the agent session in the same workspace so work continues)
  3. adaptive concurrency: global parallel slots, but heavy pwn/kernel/reverse
     challenges are serialized (heavy semaphore = 1), and same-subnet tunnels
     are de-duplicated with a subnet lock
  4. three-layer architecture: this meta layer -> Ncode main agent -> workers
  5. watchdog (evolve_watchdog.py) supervises this loop + per-run lease pids
  6. cross-challenge technique distillation with an overfit guard: only generic
     technique labels seen in >=2 distinct challenges enter the shared playbook
  7. wrong-flag candidate collection + secondary re-interpretation/re-submit; a
     verified correct flag safely kills any still-running agent for that task
  8. challenge-memory reset: when the catalog detects a closed old challenge,
     archive its summary and clear its working memory (workspace/sessions)

State: run-local/evolve-loop.db (SQLite, WAL), run-local/evolve-loop.log
"""
from __future__ import annotations

import argparse
import base64
import fcntl
import json
import os
import random
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import batch_parallel as bp  # noqa: E402
import metrics as metrics_mod  # noqa: E402

RUN_LOCAL = ROOT / "run-local"
DB_PATH = RUN_LOCAL / "evolve-loop.db"
LOG_FILE = RUN_LOCAL / "evolve-loop.log"
HB_FILE = RUN_LOCAL / "evolve-loop.heartbeat"
PID_FILE = RUN_LOCAL / "evolve-loop.pid"
LOCK_FILE = RUN_LOCAL / "evolve-loop.lock"
ARCHIVE_DIR = RUN_LOCAL / "evolve-archive"
PLAYBOOK_FILE = RUN_LOCAL / "playbook.jsonl"

BENCHMARK_IDS = {
    "tpctf-2026": "01a2376a-2413-7a45-8165-ff486c55518e",
    "CTF-Arena-v2": "01a25dd1-9f41-7723-9740-795f343ecc53",
}
DEFAULT_BENCHMARKS = "01a2376a-2413-7a45-8165-ff486c55518e,01a25dd1-9f41-7723-9740-795f343ecc53"

PRESOLVED = {
    "01a23a9d-ec81-74ab-965b-7421799aeb04",  # Gradebook
    "01a23a9d-81-76ac-af46-5b03386902b6",    # (placeholder kept harmless)
    "01a23a9d-ec81-76ac-af46-5b03386902b6",  # LinkMirror
    "01a23a9d-ec81-7816-baea-dd831dd31a00",  # PluginMarket
    "01a23a9d-ec82-7cde-887c-449f3c3c518b",  # RecruitTrack
    "01a23a9d-ec82-7220-8462-73a052591051",  # TinyShop
    "01a23a9d-ec87-7c4f-97f7-735214d4e9b6",  # ArkArchive
    "01a23a9d-ec87-77d9-9f23-018eebb70952",  # Hint Me Maybe
    "01a23a9d-ec88-73a5-8942-8311775b4745",  # OO&AA
}


def env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


def env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


CONCURRENCY = env_int("EVOLVE_CONCURRENCY", 4)
HEAVY_CONCURRENCY = env_int("EVOLVE_HEAVY_CONCURRENCY", 1)
HEAVY_TAGS = {"pwn", "kernel", "reverse", "crypto", "cryptography", "quickjs", "pyjail", "rust"}
BUDGET_MIN = {
    "easy": env_int("EVOLVE_BUDGET_EASY", 20),
    "medium": env_int("EVOLVE_BUDGET_MEDIUM", 35),
    "hard": env_int("EVOLVE_BUDGET_HARD", 60),
}
MAX_ATTEMPTS = env_int("EVOLVE_MAX_ATTEMPTS", 4)
LEASE_TTL = env_float("EVOLVE_LEASE_TTL", 300)
HEARTBEAT_SEC = env_float("EVOLVE_HEARTBEAT_SEC", 30)
HANDOFF_FRAC = env_float("EVOLVE_HANDOFF_FRAC", 0.5)
HANDOFF_RESTART = os.environ.get("EVOLVE_HANDOFF_RESTART", "1") != "0"
CONTEXT_WINDOW = env_int("EVOLVE_CONTEXT_WINDOW", 1_000_000)
POLL_SEC = env_float("EVOLVE_POLL_SEC", 15)
HEARTBEAT_STALE = env_float("EVOLVE_HEARTBEAT_STALE", 600)

_pid_lock_file = None
_db_lock = threading.Lock()
_subnet_lock = threading.Lock()
_subnet_locks: dict[str, str] = {}
_slot_lock = threading.Lock()
_slots_free = list(range(1, 41))


def now() -> float:
    return time.time()


def log(msg: str) -> None:
    line = f"[evolve {time.strftime('%m-%d %H:%M:%S')}] {msg}"
    try:
        with open(LOG_FILE, "a") as f:
            f.write(line + "\n")
    except OSError:
        pass
    print(line, flush=True)


def db_connect() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=30000")
    return conn


def init_db() -> None:
    RUN_LOCAL.mkdir(parents=True, exist_ok=True)
    ARCHIVE_DIR.mkdir(parents=True, exist_ok=True)
    conn = db_connect()
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS challenges(
            id TEXT PRIMARY KEY, benchmark TEXT, name TEXT, difficulty TEXT,
            tags TEXT, status TEXT DEFAULT 'active', attempts INTEGER DEFAULT 0,
            solved INTEGER DEFAULT 0, last_verdict TEXT, last_run REAL,
            added_at REAL, updated_at REAL
        );
        CREATE TABLE IF NOT EXISTS leases(
            challenge_id TEXT PRIMARY KEY, owner TEXT, state TEXT,
            started_at REAL, heartbeat_at REAL, expires_at REAL,
            run_id TEXT, attempt_id TEXT, main_pid INTEGER,
            workspace TEXT, wg_conf TEXT, subnet TEXT
        );
        CREATE TABLE IF NOT EXISTS runs(
            id INTEGER PRIMARY KEY AUTOINCREMENT, challenge_id TEXT, benchmark TEXT,
            run_id TEXT, attempt_id TEXT, started_at REAL, ended_at REAL,
            status TEXT, verdict TEXT, result_json TEXT, duration_s REAL,
            total_tokens INTEGER, calls INTEGER, workspace TEXT
        );
        CREATE TABLE IF NOT EXISTS candidates(
            id INTEGER PRIMARY KEY AUTOINCREMENT, challenge_id TEXT, benchmark TEXT,
            raw_value TEXT, result_json TEXT, verdict TEXT,
            status TEXT DEFAULT 'pending', attempts INTEGER DEFAULT 0,
            created_at REAL, updated_at REAL
        );
        CREATE TABLE IF NOT EXISTS challenge_techniques(
            challenge_id TEXT, technique TEXT, first_seen REAL,
            PRIMARY KEY(challenge_id, technique)
        );
        CREATE TABLE IF NOT EXISTS playbook(
            technique TEXT PRIMARY KEY, hint TEXT, sources INTEGER, updated_at REAL
        );
        CREATE TABLE IF NOT EXISTS events(
            id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, kind TEXT,
            challenge_id TEXT, message TEXT
        );
        CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
        """
    )
    conn.commit()
    conn.close()


def log_event(kind: str, message: str, challenge_id: str | None = None) -> None:
    try:
        conn = db_connect()
        conn.execute("INSERT INTO events(ts,kind,challenge_id,message) VALUES(?,?,?,?)",
                     (now(), kind, challenge_id, message[:1000]))
        conn.commit()
        conn.close()
    except Exception:
        pass
    log(f"[{kind}] {challenge_id or '-'} {message}")


def write_heartbeat() -> None:
    try:
        HB_FILE.write_text(str(now()))
    except OSError:
        pass


def set_meta(key: str, value: str) -> None:
    try:
        conn = db_connect()
        conn.execute("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", (key, value))
        conn.commit(); conn.close()
    except Exception:
        pass


def tags_of(row) -> set[str]:
    try:
        t = json.loads(row["tags"] or "[]")
        return {str(x).lower() for x in t}
    except Exception:
        return set()


def is_heavy(tags: set[str]) -> bool:
    return bool(tags & HEAVY_TAGS)


# ---------------------------------------------------------------- catalog ----
def benchmarks_from_env() -> list[str]:
    raw = os.environ.get("EVOLVE_BENCHMARKS", DEFAULT_BENCHMARKS)
    out = []
    for x in raw.split(","):
        x = x.strip()
        if not x:
            continue
        out.append(BENCHMARK_IDS.get(x, x))
    return out


def refresh_catalog() -> bool:
    """Fetch catalogs; upsert; detect new/closed challenges (item 8)."""
    bids = benchmarks_from_env()
    seen: set[str] = set()
    ok_benches = 0
    new_challenges: list[tuple[str, str]] = []
    conn = db_connect()
    for bid in bids:
        try:
            d = bp.api("GET", f"/v1/benchmarks/{bid}/challenges?limit=200", timeout=60)
            items = d.get("challenges") or d.get("items") or []
            ok_benches += 1
        except Exception as e:
            log(f"catalog fetch failed for {bid}: {e}")
            continue
        for c in items:
            cid = str(c.get("id") or "")
            if not cid:
                continue
            seen.add(cid)
            rows = conn.execute("SELECT id FROM challenges WHERE id=?", (cid,)).fetchone()
            diff = str(c.get("difficulty", "")).replace("DIFFICULTY_", "").lower()
            tags = json.dumps(c.get("tags") or [], ensure_ascii=False)
            name = str(c.get("name") or cid)
            solved_seed = 1 if cid in PRESOLVED else None
            if rows is None:
                conn.execute(
                    "INSERT INTO challenges(id,benchmark,name,difficulty,tags,status,attempts,"
                    "solved,added_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (cid, bid, name, diff, tags, "active", 0, solved_seed or 0, now(), now()))
                new_challenges.append((cid, f"{name} [{diff}]"))
            else:
                conn.execute(
                    "UPDATE challenges SET benchmark=?,name=?,difficulty=?,tags=?,status='active',"
                    "updated_at=?,solved=CASE WHEN solved=0 AND ?=1 THEN 1 ELSE solved END WHERE id=?",
                    (bid, name, diff, tags, now(), 1 if solved_seed else 0, cid))
        conn.commit()
    conn.close()
    for cid, msg in new_challenges:
        log_event("new_challenge", msg, cid)
    if ok_benches == 0:
        return False
    # closed old challenges: they disappeared from the active catalog
    conn = db_connect()
    old_active = conn.execute("SELECT id,name FROM challenges WHERE status='active'").fetchall()
    for r in old_active:
        if r["id"] not in seen:
            conn.execute("UPDATE challenges SET status='closed',updated_at=? WHERE id=?", (now(), r["id"]))
            log_event("challenge_closed", f"{r['name']} closed -> clearing working memory", r["id"])
            conn.commit()
            clear_memory_for_challenge(r["id"])
    conn.close()
    # persist catalog as JSON snapshot for watchdog/operator visibility
    try:
        conn = db_connect()
        rows = conn.execute("SELECT id,benchmark,name,difficulty,tags,status,attempts,solved,last_verdict FROM challenges").fetchall()
        conn.close()
        (RUN_LOCAL / "evolve-catalog.json").write_text(
            json.dumps([dict(x) for x in rows], ensure_ascii=False, indent=1))
    except Exception:
        pass
    return True


def clear_memory_for_challenge(cid: str) -> None:
    """Item 8: archive summary, then clear active working memory for a closed task."""
    conn = db_connect()
    ch = conn.execute("SELECT * FROM challenges WHERE id=?", (cid,)).fetchone()
    runs = conn.execute("SELECT * FROM runs WHERE challenge_id=?", (cid,)).fetchall()
    conn.close()
    archive = {"challenge": dict(ch) if ch else {"id": cid},
               "runs": [dict(r) for r in runs], "archived_at": now()}
    try:
        (ARCHIVE_DIR / f"{cid}.json").write_text(json.dumps(archive, ensure_ascii=False, indent=1))
    except Exception:
        pass
    for r in runs:
        ws = r["workspace"]
        if ws and Path(ws).exists():
            try:
                shutil.rmtree(ws)
            except Exception as e:
                log(f"clear memory ws error {ws}: {e}")
        sid = r["run_id"]
        if sid:
            sess = RUN_LOCAL / f"sessions-{sid}"
            if sess.exists():
                try:
                    shutil.rmtree(sess)
                except Exception:
                    pass
    # legacy shared session dir is not task-scoped; clear any old leftover files
    # only when no active leases exist at all.
    try:
        conn = db_connect()
        n = conn.execute("SELECT COUNT(*) c FROM leases WHERE state='running'").fetchone()["c"]
        conn.close()
        if n == 0:
            for p in list((ROOT / "agent" / "sessions").glob("*")):
                if p.is_file() and time.time() - p.stat().st_mtime > 3600:
                    p.unlink(missing_ok=True)
    except Exception:
        pass


# ----------------------------------------------------------- leases/claims ----
def pid_alive(pid: int | None) -> bool:
    if not pid:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def kill_group(pid: int | None) -> None:
    if not pid:
        return
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    time.sleep(2)
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass


def claim_lease(cid: str, owner: str) -> bool:
    with _db_lock:
        conn = db_connect()
        row = conn.execute("SELECT * FROM leases WHERE challenge_id=?", (cid,)).fetchone()
        if row is not None and row["state"] == "running":
            if now() - (row["heartbeat_at"] or 0) < LEASE_TTL and pid_alive(row["main_pid"]):
                conn.close()
                return False
        conn.execute("INSERT OR REPLACE INTO leases(challenge_id,owner,state,started_at,"
                     "heartbeat_at,expires_at) VALUES(?,?,?,?,?,?)",
                     (cid, owner, "running", now(), now(), now() + LEASE_TTL))
        conn.commit()
        conn.close()
        return True


def update_lease(cid: str, **kw) -> None:
    if not kw:
        return
    allowed = {"state", "run_id", "attempt_id", "main_pid", "workspace", "wg_conf", "subnet"}
    sets, vals = [], []
    for k, v in kw.items():
        if k in allowed:
            sets.append(f"{k}=?")
            vals.append(v)
    sets += ["heartbeat_at=?", "expires_at=?"]
    vals += [now(), now() + LEASE_TTL]
    vals.append(cid)
    try:
        with _db_lock:
            conn = db_connect()
            conn.execute(f"UPDATE leases SET {','.join(sets)} WHERE challenge_id=?", vals)
            conn.commit()
            conn.close()
    except Exception:
        pass


def release_lease(cid: str) -> None:
    try:
        with _db_lock:
            conn = db_connect()
            conn.execute("DELETE FROM leases WHERE challenge_id=?", (cid,))
            conn.commit()
            conn.close()
    except Exception:
        pass


def reap_leases() -> None:
    try:
        conn = db_connect()
        rows = conn.execute("SELECT * FROM leases").fetchall()
        conn.close()
    except Exception:
        return
    for r in rows:
        hb = r["heartbeat_at"] or 0
        dead = not pid_alive(r["main_pid"]) if r["main_pid"] else False
        stale = now() - hb > LEASE_TTL
        if (dead and now() - hb > 60) or stale:
            if pid_alive(r["main_pid"]):
                log(f"reclaim stale lease {r['challenge_id']} pid={r['main_pid']} (heartbeat {int(now()-hb)}s old)")
                kill_group(r["main_pid"])
            else:
                log(f"reclaim dead lease {r['challenge_id']} (pid={r['main_pid']})")
            release_lease(r["challenge_id"])


# ---------------------------------------------------------- slot / subnet ----
def acquire_slot() -> int:
    with _slot_lock:
        if _slots_free:
            return _slots_free.pop(0)
    return random.randint(41, 99)


def release_slot(slot: int) -> None:
    with _slot_lock:
        if slot not in _slots_free and slot < 41:
            _slots_free.append(slot)
            _slots_free.sort()


# ----------------------------------------------------- provider helpers -------
def create_ready_env(benchmark_id: str, cid: str):
    """Create a debug env; retry until we hold a unique subnet (item 3)."""
    last_err = None
    max_attempts = int(os.environ.get("EVOLVE_ENV_RETRIES", "3"))
    for attempt in range(max_attempts):
        try:
            r = bp.api("POST", "/v1/runs:debug",
                       {"benchmarkId": benchmark_id, "challengeId": cid}, timeout=300)
            d0 = r.get("debugEnv") or {}
            run = d0.get("runId"); att = d0.get("attemptId"); priv = r.get("privateKey")
            if not run or not att or not priv:
                raise RuntimeError(f"bad create response: {str(r)[:200]}")
            d = bp.wait_ready(run, att)
            vpn = d.get("vpn") or {}
            subnet = vpn.get("subnet") or ""
            with _subnet_lock:
                holder = _subnet_locks.get(subnet)
                if holder is None or holder == cid:
                    _subnet_locks[subnet] = cid
                    return run, att, priv, vpn, subnet
            log(f"subnet {subnet} held by {holder}; closing env {run[:12]} and recreating (item3)")
            try:
                bp.api("POST", f"/v1/runs/{run}/attempts/{att}/debug:finish", {}, timeout=60)
            except Exception:
                pass
            time.sleep(2)
        except Exception as e:  # noqa: BLE001
            last_err = e
            log(f"create env attempt {attempt+1} failed: {e}")
            time.sleep(3)
    raise RuntimeError(f"could not obtain a unique debug env: {last_err}")


def release_subnet(subnet: str | None, cid: str) -> None:
    if not subnet:
        return
    with _subnet_lock:
        if _subnet_locks.get(subnet) == cid:
            del _subnet_locks[subnet]


# ------------------------------------------------------ prompt helpers -------
def playbook_prompt() -> str:
    try:
        conn = db_connect()
        rows = conn.execute("SELECT technique,hint,sources FROM playbook WHERE sources>=2 "
                            "ORDER BY sources DESC, technique ASC LIMIT 12").fetchall()
        conn.close()
    except Exception:
        return ""
    if not rows:
        return ""
    lines = [f"- {r['technique']}: {r['hint']} (cross-challenge sources={r['sources']})" for r in rows]
    return "\n".join(lines)


def latest_context_tokens(sess_dir: Path, state: dict) -> int:
    """Track latest assistant usage totalTokens as context size (item 2)."""
    max_tok = state.get("max", 0)
    offsets = state.setdefault("offsets", {})
    for f in sorted(sess_dir.glob("*.jsonl")):
        key = str(f)
        off = offsets.get(key, 0)
        try:
            size = f.stat().st_size
            if size <= off:
                continue
            with open(f, "rb") as fh:
                fh.seek(off)
                data = fh.read()
                offsets[key] = fh.tell()
        except OSError:
            continue
        for line in data.decode("utf-8", "replace").splitlines():
            if not line.strip():
                continue
            try:
                o = json.loads(line)
            except Exception:
                continue
            m = o.get("message") or {}
            if m.get("role") != "assistant":
                continue
            u = m.get("usage") or {}
            if not isinstance(u, dict):
                continue
            vt = u.get("totalTokens")
            if not vt:
                vt = (u.get("input") or 0) + (u.get("output") or 0) + \
                     (u.get("cacheRead") or 0) + (u.get("cacheWrite") or 0)
            try:
                vt = int(vt)
            except Exception:
                continue
            if vt > max_tok:
                max_tok = vt
    state["max"] = max_tok
    return max_tok


def write_handoff(ws: Path, cid: str, ctx_tokens: int, hop: int) -> Path:
    lines = [f"# HANDOFF (context half, hop {hop})\n",
             f"- time: {time.strftime('%Y-%m-%d %H:%M:%S')}\n",
             f"- challenge: {cid}\n",
             f"- context_tokens: {ctx_tokens} / {CONTEXT_WINDOW} (>= {HANDOFF_FRAC:.0%})\n",
             "\n## 交接要求\n",
             "上一会话的上下文已达到一半。新会话请先读本文件、`ncode-briefs/` 和 `findings_query` "
             "恢复进度，只做未验证的新方向，不要重复已排除的路径，直到拿到 flag 或预算用完。\n"]
    # findings summary
    dbp = ws / "ncode.db"
    try:
        if dbp.exists():
            c = sqlite3.connect(dbp); c.row_factory = sqlite3.Row
            rows = c.execute("SELECT kind, substr(detail,1,600) d FROM findings ORDER BY id DESC LIMIT 20").fetchall()
            if rows:
                lines.append("\n## 已知 findings（截断）\n")
                for r in rows:
                    lines.append(f"- [{r['kind']}] {str(r['d']).replace(chr(10),' ')[:400]}\n")
            c.close()
    except Exception:
        pass
    try:
        briefs = sorted((ws / "ncode-briefs").glob("*")) if (ws / "ncode-briefs").exists() else []
        if briefs:
            lines.append("\n## brief 文件\n")
            for b in briefs[:5]:
                lines.append(f"- {b.name}\n")
    except Exception:
        pass
    out = ws / "HANDOFF.md"
    out.write_text("".join(lines), encoding="utf-8")
    return out


# ------------------------------------------------------ distill (item 6) -----
TECH_CATALOG = [
    ("idor", r"\bidor\b|insecure direct object|object reference|student_id|user_id|越权", "检查对象/记录 ID 的归属校验是否缺失或可枚举"),
    ("ssrf", r"\bssrf\b|server[- ]side request|内网探测|url preview", "让服务端发起请求访问内网/云元数据，优先找 URL 预览与回调入口"),
    ("lfi_path_traversal", r"\blfi\b|path traversal|\.\./|local file inclusion|读文件", "检查路径拼接与静态目录穿越，注意编码与规范化差异"),
    ("ssti", r"\bssti\b|template injection|模板注入|\{\{.*\}\}", "输入进入模板渲染即探测表达式求值，按模板引擎选 payload"),
    ("sql_injection", r"\bsqli\b|sql injection|union select|sqlite|mysql|stacked query", "输入进入 SQL 语句时先用时间/布尔盲注确认，再考虑 union/堆叠"),
    ("xss", r"\bxss\b|cross[- ]site scripting|script alert|cache poisoning", "寻找响应回显与缓存路径；带 admin bot 时构造自我触发链"),
    ("jwt_auth", r"\bjwt\b|jwks|jku|alg=none|weak secret|令牌伪造", "检查 JWT 算法、kid/jku 注入、弱密钥；优先验证签名校验逻辑"),
    ("weak_hash", r"\bweak hash|弱哈希|md5|sha1|hash collision", "指纹/校验处尝试弱哈希碰撞与长度扩展"),
    ("auth_bypass", r"auth bypass|broken auth|登录绕过|2fa|two[- ]factor|已验证.*绕过", "梳理认证状态机：状态跳步、参数覆盖、大小写/归一化差异"),
    ("race_condition", r"race condition|toctou|并发.*竞争|race", "对余额/库存/一次性资源做并发竞争测试"),
    ("deserialization", r"deserializ|反序列化|pickle|yaml\.load|loads\(", "输入进入反序列化即尝试对象注入；注意语言/库的 gadget 差异"),
    ("command_injection", r"command injection|命令注入|rce|remote code execution|os\.system|exec\(", "拼接命令参数时用时间盲注确认，再做无回显通道"),
    ("path_or_header_injection", r"request smuggling|header injection|cache poison|host header|请求走私", "检查代理与后端对头部/长度/主机路由的解析差异"),
    ("info_leak", r"info leak|源码泄露|backup|\.git|debug|环境变量泄露", "优先找源码/备份/调试端点与模板报错泄露，缩小后续攻击面"),
    ("supply_chain", r"supply[- ]chain|unsigned|供应链|依赖混淆|plugin", "检查插件签名校验、依赖来源与更新通道的完整性"),
    ("prototype_pollution", r"prototype pollution|原型污染|__proto__", "JS 对象合并处尝试 __proto__/constructor 污染并寻找 gadget"),
    ("access_control", r"access control|broken access|权限|越权|admin endpoint", "对比低权与高权接口的鉴权差异，尝试直接调用/参数伪装"),
    ("business_logic", r"business logic|payment|结算|业务逻辑|金额|数量绕过", "寻找金额/状态机/多步流程中的信任假设与参数篡改"),
]
TECH_HINTS = {t: h for t, _, h in TECH_CATALOG}


def distill_challenge(cid: str, benchmark: str, ws: Path) -> None:
    """Item 6: extract generic technique labels; require >=2 distinct challenges."""
    found: set[str] = set()
    # tags are already generic labels
    try:
        conn = db_connect()
        row = conn.execute("SELECT tags FROM challenges WHERE id=?", (cid,)).fetchone()
        conn.close()
        tags = json.loads(row["tags"] or "[]") if row else []
        for t in tags:
            tl = str(t).lower().replace("-", "_").replace(" ", "_")
            if tl in TECH_HINTS:
                found.add(tl)
    except Exception:
        pass
    blob_parts = []
    dbp = ws / "ncode.db"
    try:
        if dbp.exists():
            c = sqlite3.connect(dbp)
            for r in c.execute("SELECT detail FROM findings ORDER BY id DESC LIMIT 40"):
                blob_parts.append(str(r[0]))
            c.close()
    except Exception:
        pass
    try:
        for p in sorted((ws / "ncode-briefs").glob("*"))[:3] if (ws / "ncode-briefs").exists() else []:
            blob_parts.append(p.read_text(errors="replace")[:8000])
    except Exception:
        pass
    blob = " ".join(blob_parts).lower()
    for tech, rx, _hint in TECH_CATALOG:
        try:
            if re.search(rx, blob, re.I):
                found.add(tech)
        except re.error:
            pass
    if not found:
        return
    try:
        conn = db_connect()
        for t in sorted(found):
            conn.execute("INSERT OR IGNORE INTO challenge_techniques(challenge_id,technique,first_seen) "
                         "VALUES(?,?,?)", (cid, t, now()))
        conn.commit()
        rows = conn.execute("SELECT technique, COUNT(DISTINCT challenge_id) c FROM challenge_techniques "
                            "GROUP BY technique HAVING c>=2").fetchall()
        for r in rows:
            tech = r["technique"]; c = r["c"]
            hint = TECH_HINTS.get(tech, "通用技术类别")
            conn.execute("INSERT INTO playbook(technique,hint,sources,updated_at) VALUES(?,?,?,?) "
                         "ON CONFLICT(technique) DO UPDATE SET hint=excluded.hint,"
                         "sources=excluded.sources,updated_at=excluded.updated_at",
                         (tech, hint, c, now()))
        conn.commit()
        pb_rows = conn.execute("SELECT technique,hint,sources FROM playbook ORDER BY sources DESC").fetchall()
        conn.close()
        PLAYBOOK_FILE.write_text("\n".join(json.dumps(dict(x), ensure_ascii=False) for x in pb_rows) + "\n")
    except Exception as e:
        log(f"distill error for {cid}: {e}")


# ------------------------------------------------------ candidate recheck ----
def flag_variants(raw: str) -> list[str]:
    val = str(raw).strip().strip('"\'`')
    if not val:
        return []
    out = []
    m = re.match(r"^(flag|FLAG|ctf|CTF)?\s*\{(.*)\}$", val)
    if m:
        inner = m.group(2).strip()
        for prem in ("FLAG", "flag"):
            cand = f"{prem}{{{inner}}}"
            if cand != val and cand not in out:
                out.append(cand)
    elif re.fullmatch(r"[A-Za-z0-9_\-]{8,}", val):
        for prem in ("FLAG", "flag"):
            cand = f"{prem}{{{val}}}"
            if cand not in out:
                out.append(cand)
    return out[:4]


def submit_result_to_env(run: str, att: str, result_obj: dict) -> dict:
    raw = json.dumps(result_obj, ensure_ascii=False).encode()
    body = {"runId": run, "attemptId": att,
            "resultJson": base64.b64encode(raw).decode()}
    return bp.api("POST", f"/v1/runs/{run}/attempts/{att}/debug:finish", body, timeout=120)


def attempt_outcome(run: str, att: str) -> tuple[str, int]:
    try:
        x = bp.api("GET", f"/v1/runs/{run}/attempts/{att}/debug", timeout=30)
        a = x.get("attempt") or {}
        bd = a.get("breakdown") or {}
        ans = a.get("answers") or []
        verdicts = [z.get("verdict", "") for z in ans]
        solved = 1 if (bd.get("outcome") == "REPORT_OUTCOME_SOLVED" or
                       (verdicts and all(v == "VERDICT_CORRECT" for v in verdicts))) else 0
        return f"verdicts={verdicts} score={bd.get('score')} outcome={bd.get('outcome')}", solved
    except Exception as e:
        return f"verdict_query_error: {e}", 0


def kill_agents_for_challenge(cid: str) -> None:
    """Item 7: if a candidate turns green, safely stop any still-running agent for it."""
    try:
        conn = db_connect()
        rows = conn.execute("SELECT * FROM leases WHERE challenge_id=?", (cid,)).fetchall()
        conn.close()
    except Exception:
        return
    for r in rows:
        pid = r["main_pid"]
        if pid and pid_alive(pid):
            log(f"item7: challenge {cid} solved -> killing running agent pid={pid}")
            try:
                os.killpg(pid, signal.SIGTERM); time.sleep(1); os.killpg(pid, signal.SIGKILL)
            except OSError:
                pass
        try:
            with _db_lock:
                conn = db_connect()
                conn.execute("UPDATE leases SET state='killed' WHERE challenge_id=?", (cid,))
                conn.commit(); conn.close()
        except Exception:
            pass


def recheck_candidates(limit: int = 2) -> None:
    """Item 7: collect rejected flags, reinterpret (variants), re-submit on a fresh env."""
    try:
        conn = db_connect()
        rows = conn.execute("SELECT * FROM candidates WHERE status='pending' "
                            "AND attempts<2 ORDER BY id ASC LIMIT ?", (limit,)).fetchall()
        conn.close()
    except Exception:
        return
    for cand in rows:
        cid = cand["challenge_id"]; bench = cand["benchmark"]
        variants = flag_variants(cand["raw_value"])
        conn = db_connect()
        if not variants:
            conn.execute("UPDATE candidates SET status='no_variant',updated_at=? WHERE id=?", (now(), cand["id"]))
            conn.commit(); conn.close()
            continue
        conn.close()
        log(f"item7: recheck candidate {cid} raw={cand['raw_value'][:40]} -> variants={variants}")
        try:
            run, att, priv, vpn, subnet = create_ready_env(bench, cid)
        except Exception as e:
            log(f"item7: create env failed for {cid}: {e}")
            continue
        try:
            base_result = json.loads(cand["result_json"] or "{}")
            if not isinstance(base_result, dict):
                base_result = {}
            # replace raw value occurrences in all answers with variant; submit first variant
            for vi, variant in enumerate(variants[:2]):
                result_obj = {}
                for k, v in base_result.items():
                    result_obj[k] = variant if str(v).strip() == str(cand["raw_value"]).strip() else v
                # if raw not found, set first key
                if not any(str(v).strip() == variant for v in result_obj.values()):
                    ks = list(result_obj.keys()) or ["q1"]
                    result_obj[ks[0]] = variant
                try:
                    submit_result_to_env(run, att, result_obj)
                except Exception as e:
                    log(f"item7: submit variant failed: {e}")
                verdict, solved = attempt_outcome(run, att)
                log(f"item7: {cid} variant={variant[:40]} -> {verdict}")
                if solved:
                    conn = db_connect()
                    conn.execute("UPDATE challenges SET solved=1,last_verdict=?,updated_at=? WHERE id=?",
                                 (verdict, now(), cid))
                    conn.execute("UPDATE candidates SET status='solved',verdict=?,updated_at=? WHERE id=?",
                                 (verdict, now(), cand["id"]))
                    conn.commit(); conn.close()
                    log_event("flag_recheck_solved", f"variant {variant[:60]} -> {verdict}", cid)
                    kill_agents_for_challenge(cid)
                    break
                # need fresh env for next variant (env closed by debug:finish)
                if vi + 1 < len(variants[:2]):
                    try:
                        run, att, priv, vpn, subnet = create_ready_env(bench, cid)
                    except Exception:
                        break
            else:
                conn = db_connect()
                conn.execute("UPDATE candidates SET attempts=attempts+1,status='rechecked',updated_at=? WHERE id=?",
                             (now(), cand["id"]))
                conn.commit(); conn.close()
        except Exception as e:
            log(f"item7 recheck error: {e}")
        finally:
            try:
                bp.api("POST", f"/v1/runs/{run}/attempts/{att}/debug:finish", {}, timeout=60)
            except Exception:
                pass
            release_subnet(subnet, cid)


# -------------------------------------------------------- single run ---------
def spawn_ncode(ws: Path, sess: Path, run: str, prompt: str, hop: int = 0):
    env = os.environ.copy()
    env.update({
        "PI_OFFLINE": "1",
        "PI_CODING_AGENT_DIR": os.environ.get("NCODE_AGENT_DIR", str(ROOT / "agent/agent")),
        "PI_CODING_AGENT_SESSION_DIR": str(sess),
        "NCODE_PROMPTS_DIR": os.environ.get("NCODE_PROMPTS_DIR", str(ROOT / "agent/prompts")),
        "NCODE_PROMPT_PROFILE": "ctfy",
        "NCODE_DEFAULT_WORKER_BACKEND": "pi",
        "NCODE_WORKER_BACKEND": "pi",
        "DEEPSEEK_API_KEY": bp.get_models_key(),
        "LLM_BASE_URL": "https://api-gateway.glm.ai",
        "LLM_MODEL": "deepseek-v4-1-flash-261017",
    })
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        env.pop(k, None)
    logf = open(ws / ("pi-run.log" if hop == 0 else f"pi-run-h{hop}.log"), "a")
    proc = subprocess.Popen(
        [str(ROOT / "agent/pi"), "--mode", "json", "--session-id", f"deltic-{run}-h{hop}", "-p", prompt],
        cwd=str(ws), env=env, stdout=logf, stderr=subprocess.STDOUT, start_new_session=True)
    (ws / ".main_pid").write_text(str(proc.pid))
    return proc


def run_one_challenge(ch: dict) -> dict:
    cid = ch["id"]; bench = ch["benchmark"]; name = ch["name"]
    tags = tags_of(ch)
    heavy = is_heavy(tags)
    budget_min = BUDGET_MIN.get(ch["difficulty"] or "medium", 35)
    budget_sec = budget_min * 60
    slot = acquire_slot()
    wg_conf = None; subnet = None; ws = None; sess = None; proc = None
    run = att = None
    started = now(); status = "unknown"; verdict = ""; solved = 0
    result_obj = None
    try:
        run, att, priv, vpn, subnet = create_ready_env(bench, cid)
        update_lease(cid, state="creating", run_id=run, attempt_id=att, subnet=subnet)
        log(f"[{name}] env READY run={run[:12]} subnet={subnet} heavy={heavy} budget={budget_min}m")
        update_lease(cid, state="running", run_id=run, attempt_id=att, subnet=subnet)
        wg_conf = RUN_LOCAL / f"wg0-ev-{slot:02d}.conf"
        if wg_conf.exists():
            try:
                bp.wg("down", wg_conf)
            except Exception:
                pass
        bp.write_wg(wg_conf, priv, vpn)
        bp.wg("up", wg_conf)
        update_lease(cid, wg_conf=str(wg_conf))
        ws = RUN_LOCAL / f"ws-{run}"
        if ws.exists():
            shutil.rmtree(ws)
        ws.mkdir(parents=True, exist_ok=True)
        raw = bp.api_raw(f"/v1/runs/{run}/attempts/{att}/debug/workspace.tar")
        tp = ws / "workspace.tar"
        tp.write_bytes(raw)
        with tarfile.open(tp, "r:*") as tf:
            try:
                tf.extractall(ws, filter="data")
            except TypeError:
                tf.extractall(ws)
        tp.unlink(missing_ok=True)
        task_json = json.loads((ws / "task.json").read_text())
        targets = bp.parse_targets(task_json)
        mapping = {}
        for host, port, proto in targets:
            ip = bp.find_target(vpn["subnet"], port, proto)
            if not ip:
                ip = bp.fallback_ip(vpn["subnet"], vpn.get("peerAddress", ""))
                log(f"[{name}] {host}:{port}({proto}) not up yet; fallback -> {ip}")
            if ip:
                mapping[host] = ip
        bp.rewrite_targets(task_json, mapping)
        (ws / "task.json").write_text(json.dumps(task_json, ensure_ascii=False, indent=2))
        (ws / "ctfy_run.json").write_text(json.dumps(
            {"runId": run, "attemptId": att, "challenge": f"{bench}/{cid}"}, indent=2))
        shutil.copy2(ROOT / "agent/ncode.config.json", ws / "ncode.config.json")
        shutil.copy2(ROOT / "submit_result.py", ws / "submit_result.py")
        sess = RUN_LOCAL / f"sessions-{run}"
        if sess.exists():
            shutil.rmtree(sess)
        sess.mkdir(parents=True, exist_ok=True)
        bp.ensure_models_json()
        update_lease(cid, workspace=str(ws), state="running")
        prompt = (ws / "TASK.md").read_text() + "\n\n" + (ROOT / "agent/ctfy-discipline.md").read_text()
        pb = playbook_prompt()
        if pb:
            prompt += "\n\n## 跨题蒸馏通用打法（仅供参考，勿硬套具体题）\n" + pb
        proc = spawn_ncode(ws, sess, run, prompt, hop=0)
        update_lease(cid, main_pid=proc.pid)
        log(f"[{name}] Ncode started pid={proc.pid} (heavy={heavy} budget={budget_min}m)")
        start_epoch = started
        deadline = start_epoch + budget_sec
        ctx_state: dict = {}
        handoff_done = False
        hop = 0
        next_hb = 0.0
        while True:
            if proc.poll() is not None:
                status = "exited"; break
            if now() >= deadline:
                log(f"[{name}] budget hit ({budget_min}m), stopping Ncode")
                kill_group(proc.pid); status = "budget"; break
            if now() >= next_hb:
                update_lease(cid, main_pid=proc.pid)
                next_hb = now() + HEARTBEAT_SEC
            # item 7: if another path verified a flag for this challenge, stop
            try:
                conn = db_connect()
                r = conn.execute("SELECT solved FROM challenges WHERE id=?", (cid,)).fetchone()
                conn.close()
                if r and r["solved"]:
                    log(f"[{name}] solved externally -> stopping agent")
                    kill_group(proc.pid); status = "solved_externally"; break
            except Exception:
                pass
            # item 2: context half handoff
            try:
                ctx_tok = latest_context_tokens(sess, ctx_state)
                if (not handoff_done and ctx_tok >= HANDOFF_FRAC * CONTEXT_WINDOW):
                    handoff_done = True
                    hop += 1
                    write_handoff(ws, cid, ctx_tok, hop)
                    log_event("handoff", f"context {ctx_tok}/{CONTEXT_WINDOW} at hop {hop}", cid)
                    log(f"[{name}] context half at {ctx_tok} tokens -> HANDOFF.md written")
                    if HANDOFF_RESTART:
                        kill_group(proc.pid)
                        time.sleep(1)
                        hprompt = (ws / "TASK.md").read_text() + "\n\n" + \
                            (ROOT / "agent/ctfy-discipline.md").read_text() + \
                            ("\n\n## 交接续跑\n你接手一个已经在进行的任务。先读 `HANDOFF.md`、"
                             "`ncode-briefs/` 与 `findings_query` 恢复进度；只做新的未验证方向，不要重复已排除路径。")
                        proc = spawn_ncode(ws, sess, run, hprompt, hop=hop)
                        update_lease(cid, main_pid=proc.pid)
                        log(f"[{name}] handoff restart pid={proc.pid} hop={hop}")
            except Exception as e:
                log(f"[{name}] context monitor error: {e}")
            time.sleep(5)
        # finalize
        end_epoch = now()
        if proc and proc.poll() is None:
            kill_group(proc.pid)
        try:
            doc = metrics_mod.snapshot(run, f"{bench}/{name}", sess, start_epoch, end_epoch,
                                       ws / "result.json", ws / f"metrics-{run}.json")
            dur = doc["duration_seconds"]; toks = doc["tokens"]["total_tokens"]; calls = doc["tokens"]["calls"]
        except Exception as e:
            log(f"[{name}] metrics err: {e}"); dur = end_epoch - start_epoch; toks = 0; calls = 0
        rp = ws / "result.json"
        if rp.exists():
            try:
                result_obj = json.loads(rp.read_text())
            except Exception:
                result_obj = None
        non_empty = False
        if isinstance(result_obj, dict):
            non_empty = any(str(v).strip() for v in result_obj.values())
        if non_empty and not (ws / ".submitted").exists():
            try:
                r = subprocess.run([sys.executable, str(ROOT / "submit_result.py"),
                                    "--workspace", str(ws)], capture_output=True, text=True, timeout=180)
                log(f"[{name}] submit rc={r.returncode}: {(r.stdout or r.stderr)[:200]}")
            except Exception as e:
                log(f"[{name}] submit err: {e}")
        elif non_empty:
            log(f"[{name}] already submitted")
        else:
            log(f"[{name}] result empty / missing (not submitted)")
        verdict, solved = attempt_outcome(run, att)
        log(f"[{name}] done status={status} dur={dur}s tokens={toks} calls={calls} {verdict}")
        # record run + challenge
        try:
            conn = db_connect()
            conn.execute("INSERT INTO runs(challenge_id,benchmark,run_id,attempt_id,started_at,ended_at,"
                         "status,verdict,result_json,duration_s,total_tokens,calls,workspace) "
                         "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                         (cid, bench, run, att, start_epoch, end_epoch, status, verdict[:300],
                          json.dumps(result_obj, ensure_ascii=False) if result_obj else None,
                          dur, toks, calls, str(ws)))
            conn.execute("UPDATE challenges SET attempts=attempts+1,last_verdict=?,last_run=?,updated_at=?,"
                         "solved=CASE WHEN ?=1 THEN 1 ELSE solved END WHERE id=?",
                         (verdict[:300], end_epoch, now(), solved, cid))
            if non_empty and not solved and isinstance(result_obj, dict):
                raw_val = next((str(v) for v in result_obj.values() if str(v).strip()), "")
                if raw_val:
                    conn.execute("INSERT INTO candidates(challenge_id,benchmark,raw_value,result_json,"
                                 "verdict,status,attempts,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
                                 (cid, bench, raw_val, json.dumps(result_obj, ensure_ascii=False),
                                  verdict[:200], "pending", 0, now(), now()))
            conn.commit(); conn.close()
        except Exception as e:
            log(f"[{name}] db record err: {e}")
        if solved:
            log_event("solved", f"{name} -> {verdict}", cid)
            kill_agents_for_challenge(cid)
        distill_challenge(cid, bench, ws)
        # close env / down tunnel / release
        try:
            bp.api("POST", f"/v1/runs/{run}/attempts/{att}/debug:finish", {}, timeout=60)
        except Exception:
            pass
        try:
            if wg_conf:
                bp.wg("down", wg_conf)
        except Exception:
            pass
        release_subnet(subnet, cid)
        release_slot(slot)
        release_lease(cid)
        log(f"[{name}] finalized")
        return {"challenge": cid, "name": name, "status": status, "solved": solved,
                "verdict": verdict, "duration": dur, "tokens": toks}
    except Exception as e:  # noqa: BLE001
        log(f"[{name}] run failed: {e}")
        try:
            if proc and proc.poll() is None:
                kill_group(proc.pid)
            if run and att:
                bp.api("POST", f"/v1/runs/{run}/attempts/{att}/debug:finish", {}, timeout=60)
            if wg_conf:
                bp.wg("down", wg_conf)
        except Exception:
            pass
        release_subnet(subnet, cid)
        release_slot(slot)
        release_lease(cid)
        try:
            conn = db_connect()
            conn.execute("UPDATE challenges SET attempts=attempts+1,last_verdict=?,last_run=? WHERE id=?",
                         (f"env_error: {str(e)[:180]}", now(), cid))
            conn.commit(); conn.close()
        except Exception:
            pass
        return {"challenge": cid, "name": name, "status": "error", "error": str(e), "solved": 0}


# -------------------------------------------------------------- scheduler ----
def pick_candidates(limits: int, active: dict[str, dict]) -> list[dict]:
    only = os.environ.get("EVOLVE_ONLY", "").strip().lower()
    wanted = [x.strip() for x in only.split(",") if x.strip()] if only else []
    lim_rows = 2000 if wanted else limits * 3 + 8
    conn = db_connect()
    rows = conn.execute(
        "SELECT * FROM challenges WHERE status='active' AND solved=0 AND attempts<? "
        "AND id NOT IN (SELECT challenge_id FROM leases) "
        "ORDER BY CASE difficulty WHEN 'easy' THEN 0 WHEN 'medium' THEN 1 WHEN 'hard' THEN 2 ELSE 1 END, "
        "attempts ASC, COALESCE(last_run,0) ASC, RANDOM() LIMIT ?",
        (MAX_ATTEMPTS, lim_rows)).fetchall()
    conn.close()
    picked = []
    heavy_active = sum(1 for ch in active.values() if is_heavy(tags_of(ch)))
    for r in rows:
        if wanted and not any(w in (r["name"] or "").lower() or w in (r["id"] or "").lower() for w in wanted):
            continue
        if r["id"] in active:
            continue
        tags = tags_of(r)
        if is_heavy(tags):
            if heavy_active >= HEAVY_CONCURRENCY:
                continue
            heavy_active += 1
        picked.append(dict(r))
        if len(picked) >= limits:
            break
    return picked


def status_report() -> None:
    conn = db_connect()
    print("challenges:", dict(conn.execute("SELECT COUNT(*) total, SUM(solved) solved, SUM(status='active') active FROM challenges").fetchone() or {}))
    print("leases:", [dict(r) for r in conn.execute("SELECT challenge_id,state,main_pid FROM leases").fetchall()])
    print("runs:", conn.execute("SELECT COUNT(*) FROM runs").fetchone()[0],
          "candidates:", conn.execute("SELECT COUNT(*) FROM candidates").fetchone()[0],
          "playbook:", conn.execute("SELECT COUNT(*) FROM playbook").fetchone()[0])
    print("recent events:")
    for r in conn.execute("SELECT ts,kind,challenge_id,message FROM events ORDER BY id DESC LIMIT 10"):
        print(" ", time.strftime("%m-%d %H:%M:%S", time.localtime(r["ts"])), r["kind"], r["challenge_id"] or "-", r["message"][:120])
    conn.close()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--refresh-only", action="store_true")
    args = ap.parse_args()
    RUN_LOCAL.mkdir(parents=True, exist_ok=True)
    init_db()
    if args.status:
        status_report(); return 0
    if args.refresh_only:
        refresh_catalog()
        conn = db_connect()
        print("active:", conn.execute("SELECT COUNT(*) FROM challenges WHERE status='active'").fetchone()[0])
        print("unsolved:", conn.execute("SELECT COUNT(*) FROM challenges WHERE status='active' AND solved=0").fetchone()[0])
        conn.close()
        return 0
    if args.dry_run:
        refresh_catalog()
        conn = db_connect()
        pool = [dict(x) for x in conn.execute(
            "SELECT id,name,difficulty FROM challenges WHERE status='active' AND solved=0 ORDER BY attempts, name LIMIT 10").fetchall()]
        conn.close()
        print(json.dumps(pool, ensure_ascii=False, indent=1)); return 0
    # single instance lock
    global _pid_lock_file
    _pid_lock_file = open(LOCK_FILE, "w")
    try:
        fcntl.flock(_pid_lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print("another auto_evolve is already running", file=sys.stderr)
        return 1
    PID_FILE.write_text(str(os.getpid()))
    loop_id = f"evolve-{os.getpid()}"
    log(f"self-evolution loop start (concurrency={CONCURRENCY}, heavy={HEAVY_CONCURRENCY}, "
        f"handoff={HANDOFF_FRAC:.0%}, benchmarks={','.join(benchmarks_from_env())})")
    set_meta("loop_pid", str(os.getpid()))
    active: dict[str, dict] = {}
    futures = []
    once_started = [False]
    pool = ThreadPoolExecutor(max_workers=CONCURRENCY)
    last_recheck = 0.0
    last_catalog = 0.0
    while True:
        write_heartbeat()
        if now() - last_catalog > 300:
            try:
                refresh_catalog()
            except Exception as e:
                log(f"catalog refresh err: {e}")
            last_catalog = now()
        reap_leases()
        # mark active threads done
        keep = []
        for cid, ch, fut in futures:
            if fut.done():
                try:
                    r = fut.result()
                    log(f"[{ch['name']}] thread result: {r}")
                except Exception as e:
                    log(f"[{ch['name']}] thread exception: {e}")
                try:
                    del active[cid]
                except KeyError:
                    pass
            else:
                keep.append((cid, ch, fut))
        futures = keep
        # item 7 recheck periodically (at most every 60s)
        if now() - last_recheck > 60:
            try:
                recheck_candidates(limit=1)
            except Exception as e:
                log(f"recheck error: {e}")
            last_recheck = now()
        # fill free slots
        free_slots = CONCURRENCY - len(active)
        if free_slots > 0:
            picks = pick_candidates(free_slots, active)
            for ch in picks:
                cid = ch["id"]
                if not claim_lease(cid, loop_id):
                    continue
                active[cid] = ch
                update_lease(cid, state="claimed")
                fut = pool.submit(run_one_challenge, ch)
                futures.append((cid, ch, fut))
                log(f"claimed {ch['name']} [{ch['difficulty']}] (active={len(active)})")
        if args.once and active:
            once_started[0] = True
        if args.once and once_started[0] and not active and not futures:
            break
        time.sleep(min(POLL_SEC, 15))
    log("self-evolution loop exit")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
