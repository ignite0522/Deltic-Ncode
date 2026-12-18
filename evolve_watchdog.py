#!/usr/bin/env python3
"""Watchdog for the Deltic-Ncode autonomous self-evolution loop (item 5).

Runs independently (launchd or nohup):
  - keeps a heartbeat file for itself
  - if auto_evolve.py's heartbeat is stale or the process is gone, restarts it
  - reaps leases whose agent PID is dead / heartbeat is stale (kills the process
    group and releases the lease so the task can be claimed again)
  - logs to run-local/evolve-watchdog.log
"""
from __future__ import annotations

import os
import signal
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RUN_LOCAL = ROOT / "run-local"
DB_PATH = RUN_LOCAL / "evolve-loop.db"
HB_FILE = RUN_LOCAL / "evolve-loop.heartbeat"
PID_FILE = RUN_LOCAL / "evolve-loop.pid"
WD_HB = RUN_LOCAL / "evolve-watchdog.heartbeat"
WD_LOG = RUN_LOCAL / "evolve-watchdog.log"

STALE = float(os.environ.get("WATCHDOG_STALE_SEC", "600"))
LEASE_STALE = float(os.environ.get("WATCHDOG_LEASE_STALE_SEC", "180"))
INTERVAL = float(os.environ.get("WATCHDOG_INTERVAL_SEC", "30"))


def log(msg: str) -> None:
    line = f"[watchdog {time.strftime('%m-%d %H:%M:%S')}] {msg}"
    try:
        with open(WD_LOG, "a") as f:
            f.write(line + "\n")
    except OSError:
        pass
    print(line, flush=True)


def pid_alive(pid: int | None) -> bool:
    if not pid:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def find_auto_evolve_pids() -> list[int]:
    out = subprocess.run(["pgrep", "-f", "auto_evolve.py"], capture_output=True, text=True)
    pids = []
    for line in out.stdout.splitlines():
        try:
            pids.append(int(line.strip()))
        except ValueError:
            pass
    return [p for p in pids if p != os.getpid()]


def start_auto_evolve() -> None:
    logf = open(RUN_LOCAL / "evolve-loop.out", "a")
    env = os.environ.copy()
    subprocess.Popen([sys.executable, str(ROOT / "auto_evolve.py")],
                     cwd=str(ROOT), env=env, stdout=logf, stderr=subprocess.STDOUT,
                     start_new_session=True)
    log("auto_evolve.py restarted")


def check_loop() -> None:
    global _STALE_SINCE
    hb = 0.0
    try:
        hb = float(HB_FILE.read_text().strip())
    except Exception:
        pass
    age = time.time() - hb if hb else 1e9
    pids = find_auto_evolve_pids()
    if pids and age <= STALE:
        _STALE_SINCE = None
        return
    if pids and age > STALE:
        # grace period so a freshly started loop can write its first heartbeat
        if _STALE_SINCE is None:
            _STALE_SINCE = time.time()
            log(f"auto_evolve heartbeat looks stale ({int(age)}s), grace 60s for pids={pids}")
            return
        if time.time() - _STALE_SINCE < 60:
            return
        _STALE_SINCE = None
        log(f"auto_evolve heartbeat stale ({int(age)}s) -> killing {pids}")
        for p in pids:
            try:
                os.kill(p, signal.SIGTERM)
            except OSError:
                pass
        time.sleep(2)
        for p in pids:
            try:
                os.kill(p, signal.SIGKILL)
            except OSError:
                pass
    _STALE_SINCE = None
    log(f"auto_evolve not running (pids={pids}, hb_age={int(age)}s) -> starting")
    start_auto_evolve()


def reap_stale_leases() -> None:
    if not DB_PATH.exists():
        return
    try:
        conn = sqlite3.connect(DB_PATH, timeout=10)
        conn.row_factory = sqlite3.Row
        rows = conn.execute("SELECT * FROM leases WHERE state='running'").fetchall()
        conn.close()
    except Exception:
        return
    for r in rows:
        hb = r["heartbeat_at"] or 0
        age = time.time() - hb
        pid = r["main_pid"]
        if age > LEASE_STALE:
            if pid and pid_alive(pid):
                log(f"lease {r['challenge_id']} stale ({int(age)}s) -> killing pid {pid}")
                try:
                    os.killpg(pid, signal.SIGTERM)
                    time.sleep(1)
                    os.killpg(pid, signal.SIGKILL)
                except OSError:
                    pass
            try:
                conn = sqlite3.connect(DB_PATH, timeout=10)
                conn.execute("DELETE FROM leases WHERE challenge_id=?", (r["challenge_id"],))
                conn.commit(); conn.close()
                log(f"released stale lease {r['challenge_id']}")
            except Exception:
                pass



# ---- borrowed from the planning doc: small (5min) + big (20min/event) watchdog ----
import json

_SESSION_SIZES: dict[str, int] = {}
_LAST_AUDIT = 0.0
_LAST_DEEP = 0.0
_STALE_SINCE = None
_CLEAN_LAST = 0.0
CLEAN_INTERVAL = float(os.environ.get('WATCHDOG_CLEAN_SEC', '3600'))
AUDIT_SEC = float(os.environ.get("WATCHDOG_AUDIT_SEC", "300"))
DEEP_SEC = float(os.environ.get("WATCHDOG_DEEP_SEC", "1200"))
STALL_SEC = float(os.environ.get("WATCHDOG_STALL_SEC", "900"))


def _record_event(kind: str, cid: str, msg: str) -> None:
    try:
        conn = sqlite3.connect(DB_PATH, timeout=10)
        conn.execute("INSERT INTO events(ts,kind,challenge_id,message) VALUES(?,?,?,?)",
                     (time.time(), kind, cid, msg[:800]))
        conn.commit(); conn.close()
    except Exception:
        pass


def audit_active_leases() -> None:
    """Small/large watchdog: repeated tool calls, stalled output, token-rate anomalies."""
    global _LAST_AUDIT, _LAST_DEEP
    if not DB_PATH.exists():
        return
    try:
        conn = sqlite3.connect(DB_PATH, timeout=10)
        conn.row_factory = sqlite3.Row
        rows = conn.execute("SELECT * FROM leases WHERE state='running'").fetchall()
        conn.close()
    except Exception:
        return
    for r in rows:
        ws = r["workspace"]
        if not ws or not Path(ws).exists():
            continue
        cid = r["challenge_id"]
        # 1) last tool activity + repeated identical calls (event-triggered)
        try:
            db = sqlite3.connect(str(Path(ws) / "ncode.db"), timeout=5)
            db.row_factory = sqlite3.Row
            q = db.execute("SELECT ts, tool, substr(input,1,200) inp FROM toolresults ORDER BY id DESC LIMIT 60").fetchall()
            db.close()
        except Exception:
            q = []
        if q:
            last_ts = str(q[0]["ts"] or "")
            # repeated same tool+input within the last 60 tool calls
            from collections import Counter
            cnt = Counter((x["tool"], x["inp"]) for x in q[:40])
            top, n = cnt.most_common(1)[0]
            if n >= 12:
                _record_event("watchdog_repeat", cid,
                              f"repeated tool call {top[0]} x{n} in last 40 results")
                log(f"audit {cid}: repeated tool {top[0]} x{n}")
            # stalled: mtime of ncode.db old
            try:
                mt = Path(ws, "ncode.db").stat().st_mtime
                if time.time() - mt > STALL_SEC and pid_alive(r["main_pid"]):
                    _record_event("watchdog_stall", cid,
                                  f"no db write for {int(time.time()-mt)}s (pid {r['main_pid']})")
                    log(f"audit {cid}: stalled {int(time.time()-mt)}s")
            except OSError:
                pass
        # 2) session file growth (token consumption rate proxy)
        sess = RUN_LOCAL / f"sessions-{r['run_id']}"
        if sess.exists():
            total = 0
            for f in sess.glob("*.jsonl"):
                try:
                    total += f.stat().st_size
                except OSError:
                    pass
            prev = _SESSION_SIZES.get(cid, 0)
            _SESSION_SIZES[cid] = total
            if prev and total == prev and pid_alive(r["main_pid"]):
                _record_event("watchdog_no_token_growth", cid, f"session size unchanged {total}")
                log(f"audit {cid}: session size unchanged ({total})")
    _LAST_AUDIT = time.time()
    if time.time() - _LAST_DEEP > DEEP_SEC:
        _LAST_DEEP = time.time()
        log(f"deep audit: {len(rows)} active leases")


def platform_health() -> None:
    """Small watchdog health probe: platform API reachable."""
    try:
        import urllib.request
        token = ""
        for line in open(os.path.expanduser("~/.config/ctfy/env")):
            if line.strip().startswith("CTFY_TOKEN="):
                token = line.strip().split("=", 1)[1]
        req = urllib.request.Request("https://v2.ctfy.io/v1/benchmarks?limit=1",
                                     headers={"Authorization": "Bearer " + token})
        op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with op.open(req, timeout=10) as resp:
            resp.read()
    except Exception as e:
        _record_event("watchdog_platform", "", f"platform probe failed: {e}")
        log(f"platform probe failed: {e}")


def main() -> int:
    global _CLEAN_LAST
    RUN_LOCAL.mkdir(parents=True, exist_ok=True)
    log(f"watchdog start (stale={STALE}s lease_stale={LEASE_STALE}s interval={INTERVAL}s)")
    while True:
        try:
            WD_HB.write_text(str(time.time()))
            check_loop()
            reap_stale_leases()
            if time.time() - _LAST_AUDIT > AUDIT_SEC:
                audit_active_leases()
                platform_health()
            if time.time() - _CLEAN_LAST > CLEAN_INTERVAL:
                _CLEAN_LAST = time.time()
                subprocess.run([sys.executable, str(ROOT / "cleanup_evolve_storage.py"),
                                "--max-gb", os.environ.get("EVOLVE_STORAGE_MAX_GB", "2")],
                               cwd=str(ROOT), capture_output=True, timeout=600)
        except Exception as e:  # noqa: BLE001
            log(f"watchdog error: {e}")
        time.sleep(INTERVAL)


if __name__ == "__main__":
    raise SystemExit(main())
