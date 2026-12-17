#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""打包纯净 ncode 运行包（windows / linux）。

必需（缺失即失败）：
  pi 二进制、bin/agent、bin/{scope.json,AGENTS.md,claude-skills}、knowledge/、prompts/、tools/
可选（缺失只告警，仍产出最小可运行包）：
  pi 旁挂（package.json/theme/export-html/photon wasm/docs/README/CHANGELOG）——优先 binaries/，回退源码树
  ncode-tunnel（pivot neoreg 隧道；GPLv3，不随源码仓分发）
  tools/sidecar/{fd,rg}（kb_query 回退 PATH/内置索引）
  claude 侧车、pi-goal 扩展（需联网获取）

用法:
  python scripts/package_clean.py                # 默认双平台 ncode-clean-YYYYMMDD{,-linux}.zip
  python scripts/package_clean.py --tag=20261029-rpc-spawn  # 指定包名后缀
  python scripts/package_clean.py --windows      # 仅 windows
  python scripts/package_clean.py --linux        # 仅 linux
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_PI_ROOTS = [os.path.join(REPO, "refs", "pi-mono"), os.path.join(REPO, "pi")]
PI_ROOT = next(
    (p for p in _PI_ROOTS if os.path.isdir(os.path.join(p, "packages", "coding-agent", "binaries"))),
    _PI_ROOTS[-1],
)
CODING_AGENT = os.path.join(PI_ROOT, "packages", "coding-agent")
PKG = os.path.join(CODING_AGENT, "binaries")
WIN = os.path.join(PKG, "windows-x64")
LNX = os.path.join(PKG, "linux-x64")
DEPLOY = os.path.join(REPO, "bin")

SIDECARS = ["package.json", "CHANGELOG.md", "README.md", "photon_rs_bg.wasm", "assets", "docs", "export-html", "theme"]
# pi 旁挂全部可选：binaries 未 staging 时从源码树回退（对应 pi copy-binary-assets 的扁平布局）
SIDECAR_SOURCES = {
    "package.json": [os.path.join(CODING_AGENT, "package.json")],
    "CHANGELOG.md": [os.path.join(CODING_AGENT, "CHANGELOG.md")],
    "README.md": [os.path.join(CODING_AGENT, "README.md")],
    "docs": [os.path.join(CODING_AGENT, "docs")],
    "theme": [os.path.join(CODING_AGENT, "src", "modes", "interactive", "theme")],
    "assets": [os.path.join(CODING_AGENT, "src", "modes", "interactive", "assets")],
    "export-html": [os.path.join(CODING_AGENT, "src", "core", "export-html")],
    "photon_rs_bg.wasm": [
        os.path.join(PI_ROOT, "node_modules", "@silvia-odwyer", "photon-node", "photon_rs_bg.wasm"),
        os.path.join(REPO, "node_modules", "@silvia-odwyer", "photon-node", "photon_rs_bg.wasm"),
    ],
}
# export-html 源码目录含 .ts，只取运行时模板与 vendor
EXPORT_HTML_FILES = ["template.html", "template.css", "template.js"]
EXPORT_HTML_DIRS = ["vendor"]
FROM_DEPLOY = ["scope.json", "AGENTS.md"]
CLAUDE_SKILLS_SRC = os.path.join(DEPLOY, "claude-skills")
PROMPTS_SRC = os.path.join(REPO, "prompts")
TOOLS_SRC = os.path.join(REPO, "tools")
# fd/rg 随包旁挂（tools-manager getToolPath 会查 execPath 同目录），免去运行机每次启动联网下载
SIDE_BIN_SRC = os.path.join(REPO, "tools", "sidecar")
SIDE_BINS = ["fd", "rg"]  # linux 无后缀；win 加 .exe
# Claude worker 默认后端：claude 可执行文件旁挂到包根 claude/claude[.exe]（bunfs 内无法 resolve SDK 平台包）
SDK_PKG = os.path.join(REPO, "node_modules", "@anthropic-ai", "claude-agent-sdk")
CLAUDE_CACHE = os.path.join(REPO, ".cache", "claude-sdk")


def sdk_version():
    with open(os.path.join(SDK_PKG, "package.json"), encoding="utf-8") as f:
        return json.load(f)["version"]


def ensure_claude(platform, arch="x64"):
    """返回 SDK 平台包内的 claude 二进制路径；本平台未安装时用 npm pack 拉取并缓存。"""
    pkg = "claude-agent-sdk-%s-%s" % (platform, arch)
    bin_name = "claude.exe" if platform == "win32" else "claude"
    local = os.path.join(REPO, "node_modules", "@anthropic-ai", pkg, bin_name)
    if os.path.exists(local):
        return local
    cached = os.path.join(CLAUDE_CACHE, pkg, bin_name)
    if os.path.exists(cached):
        return cached
    os.makedirs(os.path.dirname(cached), exist_ok=True)
    tmp = tempfile.mkdtemp(prefix="claude-sdk-")
    try:
        npm = shutil.which("npm") or "npm"
        subprocess.run([npm, "pack", "@anthropic-ai/%s@%s" % (pkg, sdk_version()), "--pack-destination", tmp], check=True)
        tgz = os.path.join(tmp, next(f for f in os.listdir(tmp) if f.endswith(".tgz")))
        subprocess.run(["tar", "-xzf", tgz, "-C", tmp], check=True)
        shutil.copy2(os.path.join(tmp, "package", bin_name), cached)
        os.chmod(cached, 0o755)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return cached


def claude_sidecar(staging, linux):
    try:
        src = ensure_claude("linux" if linux else "win32")
    except Exception as e:  # 需联网 npm pack；缺失不阻塞最小包
        warn("claude 侧车获取失败（workers.backend=pi 仍可运行）: %s" % e)
        return False
    d = os.path.join(staging, "claude")
    os.makedirs(d)
    dst = os.path.join(d, "claude" if linux else "claude.exe")
    shutil.copy2(src, dst)
    os.chmod(dst, 0o755)
    return True


def warn(msg):
    print("[可选] " + msg, flush=True)


def copy_optional(src, staging, dest_name, why=""):
    if not os.path.exists(src):
        warn("跳过 %s%s" % (os.path.basename(src.rstrip("/\\")), ("（%s）" % why) if why else ""))
        return False
    copy_to(src, staging, dest_name)
    return True


def copy_export_html(src_dir, staging):
    dst = os.path.join(staging, "export-html")
    os.makedirs(dst, exist_ok=True)
    for name in EXPORT_HTML_FILES:
        p = os.path.join(src_dir, name)
        if os.path.exists(p):
            shutil.copy2(p, dst)
    for name in EXPORT_HTML_DIRS:
        p = os.path.join(src_dir, name)
        if os.path.isdir(p):
            shutil.copytree(p, os.path.join(dst, name))


def copy_sidecars(staging):
    """pi 旁挂全部可选：优先 binaries/ 的发行布局，其次源码树；缺失只告警。"""
    for name in SIDECARS:
        candidates = [os.path.join(WIN, name)] + SIDECAR_SOURCES.get(name, [])
        src = next((p for p in candidates if os.path.exists(p)), None)
        if src is None:
            warn("缺少 pi 旁挂 %s，已跳过（功能降级，不影响启动）" % name)
            continue
        if name == "export-html":
            copy_export_html(src, staging)
        else:
            copy_to(src, staging, name)


def copy_to(src, staging, dest_name):
    if not os.path.exists(src):
        raise SystemExit("缺少资源: %s" % src)
    dst = os.path.join(staging, dest_name)
    if os.path.isdir(src):
        shutil.copytree(src, dst)
    else:
        shutil.copy2(src, dst)
    return dst


RUN_SH = """#!/bin/sh
DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$DIR/pi" "$@"
"""

# 无人值守接力看门狗（与 docker entrypoint 同构）：headless 循环拉起主会话，
# 秒退退避 60s；task.txt 可覆盖接力提示词；agent 写 DONE 文件后正常退出。
RUN_AUTO_PS1 = """$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$env:PI_CODING_AGENT_DIR = Join-Path $dir 'agent'
$promptFile = Join-Path $dir 'task.txt'
$prompt = if (Test-Path $promptFile) { Get-Content $promptFile -Raw -Encoding UTF8 } else {
  '继续任务：按 AGENTS.md 纪律执行。先 findings_query/brief_read 恢复进度再继续；平台明确返回任务已结束（task_not_found 且 message 不含 token/认证字样，或平台截止提示）才写 DONE 文件收工，token/认证问题报告后不写 DONE。'
}
$done = Join-Path $dir 'DONE'
if (Test-Path $done) { Remove-Item $done -Force }
$i = 0
while ($true) {
  $i++
  Write-Host ("[watchdog] 第 {0} 轮接力 {1}" -f $i, (Get-Date -Format 'HH:mm:ss'))
  $t0 = Get-Date
  & (Join-Path $dir 'pi.exe') --session-id ncode-main -p $prompt
  if (Test-Path $done) { break }
  $el = ((Get-Date) - $t0).TotalSeconds
  if ($el -lt 30) { Write-Host ("[watchdog] 仅运行 {0:N0}s，疑似异常，退避 60s" -f $el); Start-Sleep 60 } else { Start-Sleep 5 }
}
Write-Host ("[watchdog] 任务结束（共 {0} 轮）" -f $i)
"""

RUN_AUTO_BAT = """@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0run-auto.ps1" %*
"""

RUN_AUTO_SH = """#!/bin/sh
# 无人值守接力看门狗：headless 循环拉起主会话，秒退退避 60s；agent 写 DONE 后退出
DIR="$(cd "$(dirname "$0")" && pwd)"
export PI_CODING_AGENT_DIR="$DIR/agent"
if [ -f "$DIR/task.txt" ]; then
    PROMPT="$(cat "$DIR/task.txt")"
else
    PROMPT="继续任务：按 AGENTS.md 纪律执行。先 findings_query/brief_read 恢复进度再继续；平台明确返回任务已结束（task_not_found 且 message 不含 token/认证字样，或平台截止提示）才写 DONE 文件收工，token/认证问题报告后不写 DONE。"
fi
rm -f "$DIR/DONE"
i=0
while :; do
    i=$((i + 1))
    echo "[watchdog] 第 $i 轮接力 $(date '+%H:%M:%S')"
    t0=$(date +%s)
    "$DIR/run.sh" --session-id ncode-main -p "$PROMPT"
    [ -f "$DIR/DONE" ] && break
    el=$(( $(date +%s) - t0 ))
    if [ "$el" -lt 30 ]; then
        echo "[watchdog] 仅运行 ${el}s，疑似异常，退避 60s"
        sleep 60
    else
        sleep 5
    fi
done
echo "[watchdog] 任务结束（共 $i 轮）"
"""


def agent_files(staging):
    """双平台统一：包内 agent/（settings+models）+ 启动器经 PI_CODING_AGENT_DIR 重定向，解压即用不污染 ~/.pi"""
    agent_dir = os.path.join(staging, "agent")
    os.makedirs(agent_dir)
    copy_to(os.path.join(DEPLOY, "agent", "models.json"), agent_dir, "models.json")
    copy_to(os.path.join(DEPLOY, "agent", "settings.json"), agent_dir, "settings.json")
    copy_to(os.path.join(DEPLOY, "agent", "APPEND_SYSTEM.md"), agent_dir, "APPEND_SYSTEM.md")


def vendor_pi_goal(staging, pi_bin):
    """物化 pi-goal 到 agent/extensions/（fork 加载器只扫 extensions/ 目录，不读 settings.packages）。

    步骤：pi install 装到包内 agent/npm → 拷 .pi/extensions/pi-goal → 删 npm 与 packages 设置。
    """
    agent_dir = os.path.join(staging, "agent")
    env = dict(os.environ, PI_CODING_AGENT_DIR=agent_dir)
    try:
        subprocess.run([pi_bin, "install", "npm:pi-goal"], env=env, check=True, capture_output=True)
        src = os.path.join(agent_dir, "npm", "node_modules", "pi-goal", ".pi", "extensions", "pi-goal")
        shutil.copytree(src, os.path.join(agent_dir, "extensions", "pi-goal"))
        shutil.rmtree(os.path.join(agent_dir, "npm"))
        sp = os.path.join(agent_dir, "settings.json")
        with open(sp, encoding="utf-8") as f:
            cfg = json.load(f)
        cfg.pop("packages", None)
        with open(sp, "w", encoding="utf-8", newline="\n") as f:
            json.dump(cfg, f, indent=2)
    except Exception as e:  # 需联网 npm install；失败不阻塞最小包
        warn("pi-goal 物化失败，已跳过（需联网）: %s" % e)
        shutil.rmtree(os.path.join(agent_dir, "npm"), ignore_errors=True)
        shutil.rmtree(os.path.join(agent_dir, "extensions", "pi-goal"), ignore_errors=True)


def collect_staging(linux):
    staging = tempfile.mkdtemp(prefix="ncode-pkg-")
    if linux:
        copy_to(os.path.join(LNX, "pi"), staging, "pi")
    else:
        copy_to(os.path.join(WIN, "pi.exe"), staging, "pi.exe")
    copy_optional(os.path.join(WIN, "ncode-tunnel"), staging, "ncode-tunnel", "pivot neoreg 隧道不可用")
    copy_sidecars(staging)
    agent_files(staging)
    vendor_pi_goal(staging, os.path.join(WIN, "pi.exe"))
    if linux:
        run_sh = os.path.join(staging, "run.sh")
        with open(run_sh, "w", encoding="utf-8", newline="\n") as f:
            f.write(RUN_SH)
        os.chmod(run_sh, 0o755)
        with open(os.path.join(staging, "run-auto.sh"), "w", encoding="utf-8", newline="\n") as f:
            f.write(RUN_AUTO_SH)
        os.chmod(os.path.join(staging, "run-auto.sh"), 0o755)
    else:
        with open(os.path.join(staging, "run-auto.ps1"), "w", encoding="utf-8-sig", newline="\r\n") as f:
            f.write(RUN_AUTO_PS1)
        with open(os.path.join(staging, "run-auto.bat"), "w", encoding="utf-8", newline="\r\n") as f:
            f.write(RUN_AUTO_BAT)
    copy_to(os.path.join(REPO, "knowledge"), staging, "knowledge")
    for name in FROM_DEPLOY:
        copy_to(os.path.join(DEPLOY, name), staging, name)
    copy_to(CLAUDE_SKILLS_SRC, staging, ".claude/skills")
    copy_to(PROMPTS_SRC, staging, "prompts")
    ext = ".exe" if not linux else ""
    for name in SIDE_BINS:
        copy_optional(
            os.path.join(SIDE_BIN_SRC, name + ext),
            staging,
            name + ext,
            "kb_query 回退 PATH/内置索引",
        )
    copy_to(TOOLS_SRC, staging, "tools")
    claude_sidecar(staging, linux)
    return staging


def write_zip(staging, out):
    if os.path.exists(out):
        os.remove(out)
    EXECUTABLES = {"pi", "run.sh", "fd", "rg", "claude"}
    TOOL_EXECUTABLES = {"jadx", "jadx-gui", "dex-tools", "apktool", "de4dot", "dnspy", "phpggc", "captcha_zoom.py"}
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for root, _dirs, files in os.walk(staging):
            for f in files:
                full = os.path.join(root, f)
                rel = os.path.relpath(full, staging)
                rel_unix = rel.replace(os.sep, "/")
                is_exec = f in EXECUTABLES or (
                    rel_unix.startswith("tools/") and (f.endswith(".sh") or f in TOOL_EXECUTABLES)
                )
                with open(full, "rb") as src:
                    zi = zipfile.ZipInfo(rel)
                    zi.create_system = 3  # Unix，否则 unzip 不应用权限位
                    zi.external_attr = (0o755 if is_exec else 0o644) << 16
                    z.writestr(zi, src.read())
    n = len(zipfile.ZipFile(out).namelist())
    print("OK %s (%d entries, %.1f MB)" % (out, n, os.path.getsize(out) / 1048576.0))


def main():
    linux_only = "--linux" in sys.argv
    windows_only = "--windows" in sys.argv
    do_linux = linux_only or not windows_only
    do_win = windows_only or not linux_only
    tag = time.strftime("%Y%m%d")
    for arg in sys.argv[1:]:
        if arg.startswith("--tag="):
            tag = arg.split("=", 1)[1].strip() or tag
    outs = []
    if do_win:
        outs.append((ncode_zip(tag, ""), False))
    if do_linux:
        outs.append((ncode_zip(tag, "-linux"), True))
    for out, is_linux in outs:
        staging = collect_staging(is_linux)
        try:
            write_zip(staging, out)
        finally:
            shutil.rmtree(staging, ignore_errors=True)


def ncode_zip(tag, suffix):
    return os.path.join(REPO, "ncode-clean-%s%s.zip" % (tag, suffix))


if __name__ == "__main__":
    main()
