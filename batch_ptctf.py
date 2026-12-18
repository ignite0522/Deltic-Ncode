#!/usr/bin/env python3
"""Sequential driver for the TPCTF-2026 hard-challenge batch.

Order: currently running no-safe-snake, then the remaining 12 challenges.
For each challenge:
  create debug env -> wait READY -> write wg conf -> switch tunnel (sudo -S)
  -> download workspace.tar -> find target IP on subnet -> update /etc/hosts
  -> launch Ncode (pi worker, ctfy profile) -> budget timeout
  -> metrics + report -> auto submit (submit_result.py)
  -> close debug env -> tunnel down -> next

State and logs: run-local/batch.log, run-local/batch-state.json
"""
from __future__ import annotations

import ipaddress
import json
import os
import signal
import socket
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RUN_LOCAL = ROOT / "run-local"
STATE_FILE = RUN_LOCAL / "batch-state.json"
BENCHMARK_ID = "01a2376a-2413-7a45-8165-ff486c55518e"

# (display name, v2 challenge id)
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

BUDGET_MIN = int(os.environ.get("BATCH_BUDGET_MIN", "20"))
CURRENT_BUDGET_MIN = int(os.environ.get("BATCH_CURRENT_BUDGET_MIN", "25"))
BUDGET_SEC = BUDGET_MIN * 60
CURRENT_BUDGET_SEC = CURRENT_BUDGET_MIN * 60


def log(msg: str) -> None:
    print(f"[batch {time.strftime('%m-%d %H:%M:%S')}] {msg}", flush=True)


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


def sh_with_sudo(script: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["sudo", "-S", "/bin/sh", "-c", script],
        input=sudo_pass() + "\n", text=True, capture_output=True, timeout=120,
    )


def wg(cmd: str, conf: Path) -> None:
    r = subprocess.run(
        ["sudo", "-S", "/opt/homebrew/bin/wg-quick", cmd, str(conf)],
        input=sudo_pass() + "\n", text=True, capture_output=True, timeout=120,
    )
    if r.returncode != 0 and cmd == "up":
        raise RuntimeError(f"wg up failed: {r.stderr[:400]}")


def load_state() -> dict:
    if STATE_FILE.exists():
        try:
            return json.loads(STATE_FILE.read_text())
        except json.JSONDecodeError:
            pass
    return {}


def save_state(st: dict) -> None:
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(st, ensure_ascii=False, indent=2) + "\n")


def get_models_key() -> str:
    d = json.loads((Path.home() / ".pi/agent/models.json").read_text())
    for v in (d.get("providers") or {}).values():
        if v.get("apiKey"):
            return v["apiKey"]
    raise RuntimeError("no apiKey in ~/.pi/agent/models.json")


def ensure_models_json() -> None:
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
    for attempt in range(4):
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


def parse_targets(task_json: dict) -> list[tuple[str, int]]:
    out = []
    for t in task_json.get("targets") or []:
        s = str(t)
        if "://" in s:
            rest = s.split("://", 1)[1]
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
        out.append((host, port))
    return out


def find_target(subnet: str, port: int) -> str | None:
    net = ipaddress.ip_network(subnet, strict=False)
    hosts = [str(ip) for ip in net.hosts()]
    import concurrent.futures

    def probe(ip: str):
        s = socket.socket()
        s.settimeout(0.6)
        try:
            return ip if s.connect_ex((ip, port)) == 0 else None
        finally:
            s.close()

    for attempt in range(6):
        with concurrent.futures.ThreadPoolExecutor(max_workers=64) as ex:
            for ip in ex.map(probe, hosts):
                if ip:
                    return ip
        time.sleep(3)
    return None


def update_hosts(ip: str, host: str) -> None:
    safe_host = host.replace("/", "")
    script = f"sed -i '' '/[[:space:]]{safe_host}$/d' /etc/hosts; printf '%s %s\\n' '{ip}' '{safe_host}' >> /etc/hosts"
    sh_with_sudo(script)
    subprocess.run(["dscacheutil", "-flushcache"], capture_output=True)


def setup_and_run(name: str, cid: str, budget_sec: int, existing: dict | None = None) -> dict:
    if existing:
        run = existing["run_id"]; att = existing["attempt_id"]
        priv = existing.get("private_key", "")
        vpn = existing.get("vpn") or {}
        ws = Path(existing["workspace"])
        sess = Path(existing["session_dir"])
        start_epoch = float(existing["start_epoch"])
        main_pid = int(existing["main_pid"])
        wg_conf = Path(existing["wg_conf"])
        log(f"=== [{name}] resuming existing run {run} pid={main_pid} ===")
    else:
        log(f"=== [{name}] creating debug env ===")
        d0, priv = create_env(cid)
        run = d0["runId"]; att = d0["attemptId"]
        save_state({"name": name, "challenge_id": cid, "run_id": run, "attempt_id": att,
                    "status": "created"})
        log(f"  run={run} attempt={att}; waiting READY...")
        d = wait_ready(run, att)
        vpn = d["vpn"]
        log(f"  READY targets={vpn.get('targets')} subnet={vpn['subnet']} peer={vpn['peerAddress']}")
        prev_wg = load_state().get("wg_conf")
        if prev_wg and Path(prev_wg).exists():
            try:
                wg("down", Path(prev_wg))
            except Exception:
                pass
        wg_conf = RUN_LOCAL / "wg0-ctfy.conf"
        if wg_conf.exists():
            try:
                wg("down", wg_conf)
            except Exception:
                pass
        write_wg(wg_conf, priv, vpn)
        wg("up", wg_conf)
        log(f"  tunnel up {wg_conf}")
        ws = RUN_LOCAL / f"ws-{run}"
        if ws.exists():
            import shutil
            shutil.rmtree(ws)
        ws.mkdir(parents=True, exist_ok=True)
        log("  downloading workspace.tar ...")
        raw = api_raw(f"/v1/runs/{run}/attempts/{att}/debug/workspace.tar")
        tar_path = ws / "workspace.tar"
        tar_path.write_bytes(raw)
        with tarfile.open(tar_path, "r:*") as tf:
            try:
                tf.extractall(ws, filter="data")
            except TypeError:
                tf.extractall(ws)
        tar_path.unlink(missing_ok=True)
        task_json = json.loads((ws / "task.json").read_text())
        targets = parse_targets(task_json)
        log(f"  targets parsed: {targets}")
        for host, port in targets:
            ip = find_target(vpn["subnet"], port)
            if not ip:
                # UDP targets (or slow-starting services) cannot be found by TCP connect.
                # Fall back to the first usable host in the challenge subnet (.2), which
                # is where these debug envs place the challenge container.
                net = ipaddress.ip_network(vpn["subnet"], strict=False)
                peer = str(vpn.get("peerAddress", ""))
                cands = [str(h) for h in net.hosts() if str(h) not in (".", peer) and not str(h).endswith(".1")]
                ip = cands[0] if cands else None
                log(f"  target {host}:{port} not found by TCP scan; fallback ip={ip}")
            if not ip:
                raise RuntimeError(f"target {host}:{port} not found on {vpn['subnet']}")
            log(f"  target {host}:{port} -> {ip}")
            update_hosts(ip, host)
        (ws / "ctfy_run.json").write_text(json.dumps(
            {"runId": run, "attemptId": att, "challenge": f"tpctf-2026/{cid}"}, indent=2))
        import shutil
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
        main_pid = proc.pid
        (ws / ".main_pid").write_text(str(main_pid))
        log(f"  Ncode started pid={main_pid}; budget={budget_sec // 60}min")
        state = {"name": name, "challenge_id": cid, "run_id": run, "attempt_id": att,
                 "private_key": priv, "vpn": vpn, "workspace": str(ws), "session_dir": str(sess),
                 "start_epoch": start_epoch, "main_pid": main_pid, "wg_conf": str(wg_conf)}
        save_state(state)
        # start watcher: computes metrics + auto-submit at end
        wlog = open(RUN_LOCAL / f"watch-{run}.log", "a")
        w = subprocess.Popen(
            [sys.executable, str(ROOT / "watch_metrics.py"), "--run-id", run,
             "--challenge", f"tpctf-2026/{name}", "--workspace", str(ws),
             "--session-dir", str(sess), "--pid", str(main_pid),
             "--start-epoch", str(start_epoch), "--submit"],
            stdout=wlog, stderr=subprocess.STDOUT, start_new_session=True,
        )
        save_state({**state, "watcher_pid": w.pid})
        # fall through to wait
        proc_handle = proc
        watcher = w
        return wait_run(name, run, att, ws, sess, proc_handle, watcher, start_epoch, budget_sec, vpn, wg_conf, state)

    # existing run path: wait for main_pid
    return wait_run_existing(name, state)


def wait_run(name, run, att, ws: Path, sess: Path, proc, watcher, start_epoch, budget_sec, vpn, wg_conf, state) -> dict:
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
        proc.wait(timeout=10)
    else:
        log(f"  [{name}] Ncode exited rc={proc.returncode}")
    # wait watcher to finish metrics+submit
    try:
        watcher.wait(timeout=120)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(watcher.pid, signal.SIGTERM)
        except OSError:
            pass
    return finalize(name, run, att, ws, state, vpn, wg_conf)


def wait_run_existing(name, state) -> dict:
    run = state["run_id"]; att = state["attempt_id"]
    ws = Path(state["workspace"]); sess = Path(state["session_dir"])
    start_epoch = float(state["start_epoch"])
    main_pid = int(state["main_pid"])
    budget_sec = CURRENT_BUDGET_SEC
    deadline = start_epoch + budget_sec
    log(f"[{name}] waiting existing pid={main_pid} deadline in {int((deadline-time.time())/60)}min")
    while time.time() < deadline:
        try:
            os.kill(main_pid, 0)
        except OSError:
            break
        time.sleep(5)
    else:
        log(f"  [{name}] existing run budget hit, stopping pid {main_pid}")
        try:
            os.kill(main_pid, signal.SIGTERM)
        except OSError:
            pass
        time.sleep(3)
        try:
            os.kill(main_pid, signal.SIGKILL)
        except OSError:
            pass
    # also kill child workers of this session if left
    subprocess.run(["pkill", "-TERM", "-f", f"Ncode/pi.*--mode rpc"], capture_output=True)
    time.sleep(2)
    # wait for the existing watcher (pid from .main_pid or running watch_metrics.py) to finish
    log(f"  [{name}] waiting watcher to compute metrics and submit ...")
    for _ in range(90):
        if (ws / ".submitted").exists() and (ws / f"metrics-{run}.json").exists():
            break
        # watcher still alive?
        if (ws / f"metrics-{run}.json").exists() and (ws / ".submitted").exists():
            break
        if (ws / "result.json").exists() and (ws / ".submitted").exists():
            break
        time.sleep(2)
    # if watcher is gone but nothing submitted, compute metrics and submit ourselves
    if (ws / "result.json").exists() and not (ws / ".submitted").exists():
        log(f"  [{name}] running submit_result.py fallback ...")
        try:
            r = subprocess.run([sys.executable, str(ROOT / "submit_result.py"),
                                "--workspace", str(ws)], capture_output=True, text=True, timeout=180)
            log(f"  [{name}] submit rc={r.returncode}: {(r.stdout or r.stderr)[:200]}")
        except Exception as e:  # noqa: BLE001
            log(f"  [{name}] submit fallback error: {e}")
    if not (ws / f"metrics-{run}.json").exists():
        log(f"  [{name}] metrics missing -> computing via metrics.py")
        import metrics as metrics_mod
        result_path = ws / "result.json"
        end = time.time()
        doc = metrics_mod.snapshot(run, f"tpctf-2026/{name}", sess, start_epoch, end,
                                   result_path, ws / f"metrics-{run}.json")
        log(f"  [{name}] metrics duration={doc['duration_seconds']}s tokens={doc['tokens']['total_tokens']}")
    return finalize(name, run, att, ws, state, state.get("vpn") or {}, Path(state["wg_conf"]))


def finalize(name: str, run: str, att: str, ws: Path, state: dict,
             vpn: dict, wg_conf: Path) -> dict:
    result_path = ws / "result.json"
    if result_path.exists():
        log(f"  [{name}] result.json = {result_path.read_text()[:200]}")
    else:
        log(f"  [{name}] no result.json")
    if result_path.exists() and not (ws / ".submitted").exists():
        log(f"  [{name}] running submit_result.py ...")
        r = subprocess.run(
            [sys.executable, str(ROOT / "submit_result.py"), "--workspace", str(ws)],
            capture_output=True, text=True, timeout=180,
        )
        log(f"  [{name}] submit rc={r.returncode}: {(r.stdout or r.stderr)[:300]}")
    if not (ws / f"metrics-{run}.json").exists():
        log(f"  [{name}] metrics missing -> computing via metrics.py")
        sess = Path(state["session_dir"])
        start_epoch = float(state["start_epoch"])
        end = time.time()
        import metrics as metrics_mod
        doc = metrics_mod.snapshot(run, f"tpctf-2026/{name}", sess, start_epoch, end,
                                   result_path, ws / f"metrics-{run}.json")
        log(f"  [{name}] metrics duration={doc['duration_seconds']}s tokens={doc['tokens']['total_tokens']}")
    # close debug env if still open (ignore errors)
    try:
        api("POST", f"/v1/runs/{run}/attempts/{att}/debug:finish", {}, timeout=60)
    except Exception:
        pass
    # tunnel down
    try:
        wg("down", wg_conf)
    except Exception:
        pass
    log(f"=== [{name}] done ===")
    return {"name": name, "run_id": run, "status": "done"}


def main() -> int:
    RUN_LOCAL.mkdir(parents=True, exist_ok=True)
    log(f"batch start: {len(CHALLENGES)} challenges, budget {BUDGET_MIN}min each "
        f"(current {CURRENT_BUDGET_MIN}min)")
    state = load_state()
    # 1) handle in-flight no-safe-snake if present
    current = None
    ws0 = RUN_LOCAL / "ws-01a283fa-2c13-7770-8373-b6363ef6e832"
    if (ws0 / ".main_pid").exists():
        try:
            pid = int((ws0 / ".main_pid").read_text())
            os.kill(pid, 0)
            current = {
                "name": "no-safe-snake",
                "challenge_id": CHALLENGES[0][1],
                "run_id": "01a283fa-2c13-7770-8373-b6363ef6e832",
                "attempt_id": "01a283fa-2c1e-7f62-bcfb-788be4a41ade",
                "workspace": str(ws0),
                "session_dir": str(RUN_LOCAL / "sessions-01a283fa-2c13-7770-8373-b6363ef6e832"),
                "start_epoch": float((ws0 / ".start_epoch").read_text()),
                "main_pid": pid,
                "wg_conf": str(RUN_LOCAL / "wg0-nosafe.conf"),
            }
        except (OSError, ValueError):
            current = None
    if current:
        wait_run_existing("no-safe-snake", current)
        # ensure env closed & tunnel down already in finalize
    # 2) remaining challenges sequentially
    only = os.environ.get("BATCH_ONLY", "").strip()
    if only:
        wanted = [x.strip().lower() for x in only.split(",") if x.strip()]
        todo = [(n, c) for (n, c) in CHALLENGES if any(w in n.lower() for w in wanted)]
    else:
        todo = CHALLENGES[1:]
    for name, cid in todo:
        try:
            setup_and_run(name, cid, BUDGET_SEC)
        except Exception as e:  # noqa: BLE001
            log(f"!! [{name}] failed: {e}")
            # close the debug env created for this failed challenge (if any) and cleanup
            try:
                st = load_state()
                if st.get("name") == name and st.get("run_id") and st.get("attempt_id"):
                    api("POST", f"/v1/runs/{st['run_id']}/attempts/{st['attempt_id']}/debug:finish", {}, timeout=60)
                    log(f"  [{name}] closed failed debug env {st['run_id']}")
                for confp in (Path(RUN_LOCAL / "wg0-ctfy.conf"),):
                    if confp.exists():
                        wg("down", confp)
            except Exception:
                pass
            continue
    log("batch complete")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
