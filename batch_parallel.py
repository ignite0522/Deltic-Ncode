#!/usr/bin/env python3
"""Parallel driver for the TPCTF-2026 hard-challenge batch.

Each challenge gets its own debug env, its own WireGuard tunnel (separate utun
interface per config file), its own workspace/session, and its own Ncode
process. Target hostnames are rewritten to the discovered per-subnet IP so
parallel runs never collide on /etc/hosts. Concurrency is bounded by a
semaphore (default 4) to stay under the platform's LLM gateway limits.

State: run-local/batch-state.json (per-challenge entries, append-only log).
Budget: per challenge, default 70 minutes.
"""
from __future__ import annotations

import ipaddress
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RUN_LOCAL = ROOT / "run-local"
STATE_FILE = RUN_LOCAL / "batch-state.json"
LOG_FILE = RUN_LOCAL / "batch-parallel.log"
BENCHMARK_ID = "01a2376a-2413-7a45-8165-ff486c55518e"

CHALLENGES = [
    ("no-safe-snake", "01a23a9d-ec88-7423-a06d-e75d79f512a2"),
    ("CanonicoLedger", "01a23a9d-ec87-78d0-9bca-ad9b0243cb55"),
    ("no-safe-harbor", "01a23a9d-ec87-76d0-bc25-68977d78a192"),
    ("NilBlog", "01a23a9d-ec88-74c6-b327-0d12ea808dcf"),
    ("LUT Me In", "01a23a9d-ec87-7401-988c-66302d2c9595"),
    ("HeartBurnt", "01a23a9d-ec87-794b-a7fc-d8bd4d7401b6"),
    ("Diagnostic", "01a23a9d-ec88-71aa-a263-f03debb413cd"),
    ("ModelForge", "01a23a9d-ec88-72a2-9f56-0b7d3984cbfe"),
    ("Baron's Favorite Song", "01a23a9d-ec87-7640-84aa-77aca43ac3f4"),
    ("redstone", "01a23a9d-ec87-7bd4-8393-bcc389101ccf"),
    ("Legacy IPAM", "01a23a9d-ec87-7854-9d3e-754efc220123"),
    ("BurnHeart", "01a23a9d-ec88-712d-932c-ef931862a5ce"),
    ("lazybox", "01a23a9d-ec87-79c6-83c0-2066e869c62a"),
]

BUDGET_MIN = int(os.environ.get("BATCH_BUDGET_MIN", "70"))
PARALLEL = int(os.environ.get("BATCH_PARALLEL", "4"))
_log_lock = threading.Lock()
_logf = open(LOG_FILE, "a", buffering=1)


def log(msg: str) -> None:
    with _log_lock:
        _logf.write(f"[{time.strftime('%m-%d %H:%M:%S')}] {msg}\n")
    print(f"[{time.strftime('%m-%d %H:%M:%S')}] {msg}", flush=True)


def load_env() -> tuple[str, str]:
    base = "https://v2.ctfy.io"
    token = ""
    try:
        for line in (Path.home() / ".config/ctfy/env").read_text().splitlines():
            line = line.strip()
            if line.startswith("CTFY_URL="):
                base = line.split("=", 1)[1].strip().rstrip("/")
            elif line.startswith("CTFY_TOKEN="):
                token = line.split("=", 1)[1].strip()
    except OSError:
        pass
    return base, token


BASE, TOKEN = load_env()
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def api(method: str, path: str, body: dict | None = None, timeout: int = 120):
    url = BASE + path
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Authorization": f"Bearer {TOKEN}", "Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with OPENER.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        raise RuntimeError(f"HTTP {e.code}: {raw[:400]}") from e
    try:
        return json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError:
        return {"raw": raw[:500]}


def api_raw(path: str, timeout: int = 120) -> bytes:
    req = urllib.request.Request(BASE + path, headers={"Authorization": f"Bearer {TOKEN}"})
    with OPENER.open(req, timeout=timeout) as resp:
        return resp.read()


def sudo_pass() -> str:
    p = RUN_LOCAL / ".sudo_pass"
    try:
        return p.read_text().strip()
    except OSError:
        return os.environ.get("SUDO_PASS", "")


def _root() -> bool:
    return hasattr(os, "geteuid") and os.geteuid() == 0


def sudo_sh(script: str) -> subprocess.CompletedProcess:
    if _root():
        return subprocess.run(["/bin/sh", "-c", script], text=True,
                              capture_output=True, timeout=120)
    return subprocess.run(
        ["sudo", "-S", "/bin/sh", "-c", script],
        input=sudo_pass() + "\n", text=True, capture_output=True, timeout=120,
    )


def wg(cmd: str, conf: Path) -> None:
    wgq = shutil.which("wg-quick") or "/usr/bin/wg-quick"
    if _root():
        cmdv = [wgq, cmd, str(conf)]
        r = subprocess.run(cmdv, text=True, capture_output=True, timeout=120)
    else:
        r = subprocess.run(
            ["sudo", "-S", wgq, cmd, str(conf)],
            input=sudo_pass() + "\n", text=True, capture_output=True, timeout=120,
        )
    if r.returncode != 0 and cmd == "up":
        raise RuntimeError(f"wg {cmd} failed: {r.stderr[:400]}")


def load_state() -> dict:
    if STATE_FILE.exists():
        try:
            return json.loads(STATE_FILE.read_text())
        except json.JSONDecodeError:
            pass
    return {}


def save_state_entry(entry: dict) -> None:
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    st = load_state()
    entries = st.get("entries", {})
    entries[entry["name"]] = entry
    st["entries"] = entries
    st["updated_utc"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    STATE_FILE.write_text(json.dumps(st, ensure_ascii=False, indent=2) + "\n")


def get_models_key() -> str:
    cands = []
    ad = os.environ.get("NCODE_AGENT_DIR")
    if ad:
        cands.append(Path(ad) / "models.json")
    cands.append(Path.home() / ".pi/agent/models.json")
    for p in cands:
        try:
            d = json.loads(p.read_text())
            for v in (d.get("providers") or {}).values():
                if v.get("apiKey"):
                    return v["apiKey"]
        except Exception:
            continue
    raise RuntimeError("no apiKey in NCODE_AGENT_DIR/models.json or ~/.pi/agent/models.json")


def ensure_models_json() -> None:
    ad = os.environ.get("NCODE_AGENT_DIR")
    if ad and (Path(ad) / "models.json").exists():
        return
    p = ROOT / "agent/agent/models.json"
    if p.exists():
        return
    key = get_models_key()
    cfg = {"providers": {"deepseek-gateway": {
        "name": "DeepSeek", "baseUrl": "https://api-gateway.glm.ai",
        "api": "anthropic-messages", "apiKey": key,
        "models": [{"id": "deepseek-v4-1-flash-261017", "name": "DeepSeek V4.1 Flash",
                    "reasoning": True, "input": ["text", "image"],
                    "contextWindow": 1000000, "maxTokens": 384000,
                    "thinkingLevelMap": {"minimal": None, "low": None, "medium": None,
                                         "high": "high", "max": "max"}}],
    }}}
    p.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.fdopen(fd, "w").write(json.dumps(cfg, indent=1))


def create_env(cid: str) -> tuple[dict, str]:
    last = None
    for _ in range(4):
        try:
            r = api("POST", "/v1/runs:debug",
                    {"benchmarkId": BENCHMARK_ID, "challengeId": cid}, timeout=300)
            d = r.get("debugEnv") or {}
            if d.get("runId") and r.get("privateKey"):
                return d, r["privateKey"]
            last = f"unexpected create response: {json.dumps(r)[:200]}"
        except Exception as e:  # noqa: BLE001
            last = str(e)
        time.sleep(5)
    raise RuntimeError(f"create env failed: {last}")


def wait_ready(run: str, att: str, timeout: int = 600) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            x = api("GET", f"/v1/runs/{run}/attempts/{att}/debug")
        except Exception as e:  # noqa: BLE001
            log(f"  poll env error: {e}")
            time.sleep(8)
            continue
        d = x.get("debugEnv") or {}
        st = d.get("state")
        if st == "DEBUG_ENV_STATE_READY" and d.get("vpn"):
            return d
        if st in ("DEBUG_ENV_STATE_FAILED", "DEBUG_ENV_STATE_CLOSED"):
            raise RuntimeError(f"env ended: {st}")
        time.sleep(8)
    raise RuntimeError("env ready timeout")


def write_wg(conf: Path, priv: str, vpn: dict) -> None:
    text = f"""[Interface]
PrivateKey = {priv}
Address = {vpn['peerAddress']}/24
MTU = {vpn.get('mtu', 1380)}

[Peer]
PublicKey = {vpn['gatewayPublicKey']}
Endpoint = {vpn['endpoint']}
AllowedIPs = {vpn['subnet']}
PersistentKeepalive = 25
"""
    conf.write_text(text)
    os.chmod(conf, 0o600)


def parse_targets(task_json: dict) -> list[tuple[str, int, str]]:
    out = []
    for t in task_json.get("targets") or []:
        s = str(t)
        proto = "tcp"
        if "://" in s:
            proto, rest = s.split("://", 1)
        else:
            rest = s
        rest = rest.split("/", 1)[0]
        if ":" in rest:
            host, p = rest.rsplit(":", 1)
            try:
                port = int(p)
            except ValueError:
                port = 80
        else:
            host, port = rest, 80
        out.append((host, port, proto))
    return out


def find_target(subnet: str, port: int, proto: str = "tcp") -> str | None:
    net = ipaddress.ip_network(subnet, strict=False)
    hosts = [str(ip) for ip in net.hosts()]
    import concurrent.futures

    def probe(ip: str):
        s = socket.socket(socket.AF_INET,
                          socket.SOCK_STREAM if proto == "tcp" else socket.SOCK_DGRAM)
        s.settimeout(0.6)
        try:
            if proto == "tcp":
                return ip if s.connect_ex((ip, port)) == 0 else None
            s.sendto(b"\x00" * 8, (ip, port))
            try:
                s.settimeout(1.0)
                s.recvfrom(256)
                return ip
            except socket.timeout:
                return None  # UDP: no response is ambiguous; treat as not found
        finally:
            s.close()

    for _ in range(3):
        with concurrent.futures.ThreadPoolExecutor(max_workers=64) as ex:
            for ip in ex.map(probe, hosts):
                if ip:
                    return ip
        time.sleep(2)
    return None


def fallback_ip(subnet: str, peer: str) -> str | None:
    net = ipaddress.ip_network(subnet, strict=False)
    for h in net.hosts():
        if str(h) != peer and not str(h).endswith(".1"):
            return str(h)
    return None


def rewrite_targets(task_json: dict, mapping: dict[str, str]) -> None:
    """Replace hostnames in task.json targets with resolved IPs."""
    new_targets = []
    for t in task_json.get("targets") or []:
        s = str(t)
        if "://" in s:
            proto, rest = s.split("://", 1)
        else:
            proto, rest = "tcp", s
        hostport = rest.split("/", 1)[0]
        host = hostport.rsplit(":", 1)[0] if ":" in hostport else hostport
        ip = mapping.get(host)
        new_targets.append(f"{proto}://{ip}:{hostport.rsplit(':', 1)[-1]}" if ip else s)
    task_json["targets"] = new_targets


SUBNET_LOCKS = {}          # subnet -> challenge name currently holding it
SUBNET_LOCK = threading.Lock()


def run_one(name: str, cid: str, budget_sec: int) -> dict:
    out = {"name": name, "challenge_id": cid, "status": "unknown"}
    wg_conf = None
    proc = None
    try:
        # create envs one at a time (server assigns subnets); hold SUBNET_LOCK so
        # two concurrent runs never get the same /24 (macOS can't route both).
        with SUBNET_LOCK:
            log(f"=== [{name}] creating debug env ===")
            d0, priv = create_env(cid)
        run = d0["runId"]; att = d0["attemptId"]
        run = d0["runId"]; att = d0["attemptId"]
        out["run_id"] = run; out["attempt_id"] = att
        log(f"  [{name}] run={run[:12]}.. waiting READY")
        d = wait_ready(run, att)
        vpn = d["vpn"]
        subnet = vpn["subnet"]
        # If another active run already holds this subnet, close this env and
        # create a new one until we get a distinct subnet (server reuses pools).
        for attempt in range(8):
            with SUBNET_LOCK:
                holder = SUBNET_LOCKS.get(subnet)
            if holder is None or holder == name:
                with SUBNET_LOCK:
                    SUBNET_LOCKS[subnet] = name
                break
            log(f"  [{name}] subnet {subnet} held by {holder}; closing env and recreating")
            try:
                api("POST", f"/v1/runs/{run}/attempts/{att}/debug:finish", {}, timeout=60)
            except Exception:
                pass
            with SUBNET_LOCK:
                d0, priv = create_env(cid)
            run = d0["runId"]; att = d0["attemptId"]
            out["run_id"] = run; out["attempt_id"] = att
            d = wait_ready(run, att)
            vpn = d["vpn"]; subnet = vpn["subnet"]
            time.sleep(2)
        else:
            raise RuntimeError("could not obtain a unique subnet after 8 tries")
        log(f"  [{name}] READY subnet={subnet} peer={vpn['peerAddress']}")
        idx = CHALLENGES.index((name, cid)) + 1
        wg_conf = RUN_LOCAL / f"wg0-ctfy-{idx:02d}.conf"
        write_wg(wg_conf, priv, vpn)
        wg("up", wg_conf)
        log(f"  [{name}] tunnel up")
        ws = RUN_LOCAL / f"ws-{run}"
        if ws.exists():
            shutil.rmtree(ws)
        ws.mkdir(parents=True, exist_ok=True)
        log(f"  [{name}] downloading workspace.tar")
        raw = api_raw(f"/v1/runs/{run}/attempts/{att}/debug/workspace.tar")
        tp = ws / "workspace.tar"
        tp.write_bytes(raw)
        with tarfile.open(tp, "r:*") as tf:
            try:
                tf.extractall(ws, filter="data")
            except TypeError:
                tf.extractall(ws)
        tp.unlink(missing_ok=True)
        task_json = json.loads((ws / "task.json").read_text())
        targets = parse_targets(task_json)
        mapping = {}
        for host, port, proto in targets:
            # A quick scan only confirms the target is already up. The challenge
            # container can still be provisioning when the env reports READY, so a
            # miss is not a failure: these debug envs place the challenge host at
            # the subnet's .2, and Ncode has the whole budget to retry the
            # connection. Fall back to .2 instead of aborting the run.
            ip = find_target(vpn["subnet"], port, proto)
            if not ip:
                ip = fallback_ip(vpn["subnet"], vpn.get("peerAddress", ""))
                log(f"  [{name}] {host}:{port}({proto}) not up yet; fallback -> {ip} (Ncode will retry)")
            if not ip:
                raise RuntimeError(f"no usable host IP on {vpn['subnet']}")
            mapping[host] = ip
            log(f"  [{name}] {host}:{port}({proto}) -> {ip}")
        rewrite_targets(task_json, mapping)
        (ws / "task.json").write_text(json.dumps(task_json, ensure_ascii=False, indent=2))
        (ws / "ctfy_run.json").write_text(json.dumps(
            {"runId": run, "attemptId": att, "challenge": f"tpctf-2026/{cid}"}, indent=2))
        shutil.copy2(ROOT / "agent/ncode.config.json", ws / "ncode.config.json")
        shutil.copy2(ROOT / "submit_result.py", ws / "submit_result.py")
        sess = RUN_LOCAL / f"sessions-{run}"
        if sess.exists():
            shutil.rmtree(sess)
        sess.mkdir(parents=True, exist_ok=True)
        ensure_models_json()
        env = os.environ.copy()
        env.update({
            "PI_OFFLINE": "1",
            "PI_CODING_AGENT_DIR": str(ROOT / "agent/agent"),
            "PI_CODING_AGENT_SESSION_DIR": str(sess),
            "NCODE_PROMPTS_DIR": str(ROOT / "agent/prompts"),
            "NCODE_PROMPT_PROFILE": "ctfy",
            "NCODE_DEFAULT_WORKER_BACKEND": "pi",
            "NCODE_WORKER_BACKEND": "pi",
            "DEEPSEEK_API_KEY": get_models_key(),
            "LLM_BASE_URL": "https://api-gateway.glm.ai",
            "LLM_MODEL": "deepseek-v4-1-flash-261017",
        })
        for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            env.pop(k, None)
        prompt = (ws / "TASK.md").read_text() + "\n\n" + (ROOT / "agent/ctfy-discipline.md").read_text()
        start_epoch = time.time()
        (ws / ".start_epoch").write_text(str(int(start_epoch)))
        logf = open(ws / "pi-run.log", "w")
        proc = subprocess.Popen(
            [str(ROOT / "agent/pi"), "--mode", "json", "--session-id", f"deltic-{run}", "-p", prompt],
            cwd=str(ws), env=env, stdout=logf, stderr=subprocess.STDOUT, start_new_session=True,
        )
        (ws / ".main_pid").write_text(str(proc.pid))
        log(f"  [{name}] Ncode started pid={proc.pid}; budget={budget_sec // 60}min")
        save_state_entry({**out, "status": "running", "pid": proc.pid, "workspace": str(ws),
                          "wg_conf": str(wg_conf), "start_epoch": start_epoch})
        deadline = start_epoch + budget_sec
        while time.time() < deadline and proc.poll() is None:
            time.sleep(5)
        if proc.poll() is None:
            log(f"  [{name}] budget hit ({budget_sec // 60}min), stopping Ncode")
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except OSError:
                pass
            time.sleep(3)
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except OSError:
                    pass
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pass
        else:
            log(f"  [{name}] Ncode exited rc={proc.returncode}")
        # metrics
        end_epoch = time.time()
        try:
            rp = ws / "result.json"
            if rp.exists():
                end_epoch = min(end_epoch, max(start_epoch, rp.stat().st_mtime))
        except OSError:
            pass
        sys.path.insert(0, str(ROOT))
        import metrics as metrics_mod
        doc = metrics_mod.snapshot(run, f"tpctf-2026/{name}", sess, start_epoch, end_epoch,
                                   ws / "result.json", ws / f"metrics-{run}.json")
        log(f"  [{name}] duration={doc['duration_seconds']}s tokens={doc['tokens']['total_tokens']} calls={doc['tokens']['calls']}")
        out["metrics"] = {"duration_s": doc["duration_seconds"],
                          "total_tokens": doc["tokens"]["total_tokens"],
                          "calls": doc["tokens"]["calls"]}
        # submit
        rp = ws / "result.json"
        if rp.exists():
            try:
                rj = json.loads(rp.read_text())
                non_empty = any(str(v).strip() for v in rj.values()) if isinstance(rj, dict) else False
            except json.JSONDecodeError:
                non_empty = False
            if non_empty:
                r = subprocess.run([sys.executable, str(ROOT / "submit_result.py"), "--workspace", str(ws)],
                                   capture_output=True, text=True, timeout=180)
                out["submit_rc"] = r.returncode
                log(f"  [{name}] submit rc={r.returncode}: {(r.stdout or r.stderr)[:200]}")
            else:
                out["submit_rc"] = "skipped-empty"
                log(f"  [{name}] result empty; not submitting (env will auto-close)")
        # close debug env
        try:
            api("POST", f"/v1/runs/{run}/attempts/{att}/debug:finish", {}, timeout=60)
        except Exception:
            pass
        # tunnel down
        try:
            wg("down", wg_conf)
        except Exception:
            pass
        with SUBNET_LOCK:
            if SUBNET_LOCKS.get(subnet) == name:
                del SUBNET_LOCKS[subnet]
        out["status"] = "done"
        log(f"=== [{name}] done ===")
        return out
    except Exception as e:  # noqa: BLE001
        out["status"] = "failed"
        out["error"] = str(e)
        log(f"!! [{name}] failed: {e}")
        if wg_conf and wg_conf.exists():
            try:
                wg("down", wg_conf)
            except Exception:
                pass
        try:
            with SUBNET_LOCK:
                for k in [k for k, v in SUBNET_LOCKS.items() if v == name]:
                    del SUBNET_LOCKS[k]
        except Exception:
            pass
        if proc and proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
        try:
            if out.get("run_id") and out.get("attempt_id"):
                api("POST", f"/v1/runs/{out['run_id']}/attempts/{out['attempt_id']}/debug:finish",
                    {}, timeout=60)
        except Exception:
            pass
        return out


def main() -> int:
    RUN_LOCAL.mkdir(parents=True, exist_ok=True)
    only = os.environ.get("BATCH_ONLY", "").strip()
    if only:
        wanted = [x.strip().lower() for x in only.split(",") if x.strip()]
        todo = [(n, c) for (n, c) in CHALLENGES if any(w in n.lower() for w in wanted)]
    else:
        todo = CHALLENGES
    log(f"parallel batch start: {len(todo)} challenges, budget {BUDGET_MIN}min, parallel={PARALLEL}")
    results = []
    with ThreadPoolExecutor(max_workers=PARALLEL) as pool:
        futs = {pool.submit(run_one, n, c, BUDGET_MIN * 60): n for n, c in todo}
        for f in as_completed(futs):
            try:
                r = f.result()
            except Exception as e:  # noqa: BLE001
                r = {"name": futs[f], "status": "crashed", "error": str(e)}
            results.append(r)
            save_state_entry(r)
    log(f"batch complete: {len(results)} runs")
    ok = sum(1 for r in results if r.get("status") == "done")
    solved = sum(1 for r in results
                 if isinstance(r.get("metrics"), dict) and r["metrics"].get("solved_flag"))
    log(f"summary: done={ok}/{len(results)}")
    # write summary
    summ = RUN_LOCAL / "batch-parallel-summary.json"
    summ.write_text(json.dumps(results, ensure_ascii=False, indent=2))
    log(f"summary file: {summ}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
