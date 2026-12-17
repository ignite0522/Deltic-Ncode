#!/usr/bin/env python3
"""组装托管模式镜像构建上下文；默认只构建镜像，验收通过后才导出。

用法：python scripts/build_hosted_image.py [--no-build | --save] [--backend=claude|pi] [--tag=rpc-spawn] [--no-squash] [--rebuild-data]
  默认：组装 docker/_context/ → docker build -t ncode-agent-<backend>:<tag>（验收前不导出）
  --save：仅对已存在的镜像执行 docker save | gzip -1 → ncode-agent-<backend>[-<tag>].tar.gz
  --no-build：只组装 docker/_context/，不构建、不导出
  --no-squash：跳过 export/import 压层（迭代验证用，镜像大 ~8GB 但功能等价；省 ~10-15min）
  --rebuild-data：强制重建 ncode-data:latest（knowledge/tools/skills/PostgreSQL 大层；仅在知识库或工具变更时需要）
  --backend 决定镜像内 ncode.config.json 的 workers.backend 与镜像 env NCODE_DEFAULT_WORKER_BACKEND；
  侧车/镜像内容两版一致。

镜像内不包含：API key（env 注入）、ncode.db/ncode-briefs（任务过程状态）、平台下发的任务数据。
"""

import json
import os
import shutil
import subprocess
import time
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STAGE = os.path.join(REPO, "docker", "_context")
STAGE_DATA = os.path.join(REPO, "docker", "_context_data")


def sync_tree(src, dst):
    """增量镜像同步目录：Windows 用 robocopy /MIR（原生快），其它平台退回全量拷贝。"""
    os.makedirs(dst, exist_ok=True)
    if os.name == "nt":
        rc = subprocess.run(["robocopy", src, dst, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"],
                            capture_output=True).returncode
        if rc >= 8:
            sys.exit("robocopy failed(%d): %s -> %s" % (rc, src, dst))
    else:
        shutil.rmtree(dst, ignore_errors=True)
        shutil.copytree(src, dst)


def image_exists(tag):
    return subprocess.run(["docker", "image", "inspect", tag], capture_output=True).returncode == 0


def _pi_root():
    # 开发机优先 refs 最新源；开源用户只有合并进仓的 pi/ 快照（以 ncode 源文件存在为准，空目录不算）
    marker = os.path.join("packages", "coding-agent", "src", "extensions", "ncode")
    for p in (os.path.join(REPO, "refs", "pi-mono"), os.path.join(REPO, "pi")):
        if os.path.isdir(os.path.join(p, marker)):
            return p
    return os.path.join(REPO, "pi")


PI_ROOT = _pi_root()
PI_SRC = os.path.join(PI_ROOT, "packages", "coding-agent", "binaries", "linux-x64", "pi")
BIN = os.path.join(REPO, "bin")
TOOLS = os.path.join(REPO, "tools")


def save_image(image, backend, image_tag):
    """验收通过后的独立导出步骤；不构建、不改构建上下文。"""
    if subprocess.run(["docker", "image", "inspect", image], capture_output=True).returncode != 0:
        sys.exit("镜像不存在：%s；先构建并验收，再执行 --save" % image)
    out_name = "ncode-agent-%s.tar.gz" % backend if image_tag == "latest" else "ncode-agent-%s-%s.tar.gz" % (backend, image_tag)
    out = os.path.join(REPO, out_name)
    save = subprocess.Popen(["docker", "save", image], stdout=subprocess.PIPE)
    with open(out, "wb") as f:
        gz = subprocess.Popen(["gzip", "-1", "-c"], stdin=save.stdout, stdout=f)
        gz.wait()
    save.wait()
    if save.returncode != 0:
        sys.exit("docker save failed")
    print("OK", out, os.path.getsize(out), "bytes")


def main():
    build = "--no-build" not in sys.argv
    # --backend 决定 ncode.config.json 与镜像 env；镜像内容两版一致（侧车都在）
    backend = "claude"
    image_tag = "latest"
    args = sys.argv[1:]
    save = "--save" in args
    no_squash = "--no-squash" in args
    rebuild_data = "--rebuild-data" in args
    for i, arg in enumerate(args, 1):
        if arg.startswith("--backend="):
            backend = arg.split("=", 1)[1].strip() or backend
        elif arg.startswith("--tag="):
            image_tag = arg.split("=", 1)[1].strip() or image_tag
        elif arg == "--tag" and i + 1 < len(args):
            image_tag = args[i + 1].strip() or image_tag
    if backend not in ("claude", "pi"):
        sys.exit("--backend 仅支持 claude | pi")
    image = "ncode-agent-%s:%s" % (backend, image_tag)
    if save:
        save_image(image, backend, image_tag)
        return
    if os.path.exists(STAGE):
        shutil.rmtree(STAGE)
    os.makedirs(os.path.join(STAGE, "agent"))

    shutil.copy2(PI_SRC, os.path.join(STAGE, "pi"))
    # pi 旁挂资源：photon wasm（read 图片内联必需，缺了 agent 永远看不到截图/验证码）
    # + ncode-tunnel（pivot gen_neoreg 需要，缺了隧道全灭只能手搓 relay）
    shutil.copy2(os.path.join(BIN, "photon_rs_bg.wasm"), os.path.join(STAGE, "photon_rs_bg.wasm"))
    shutil.copytree(os.path.join(BIN, "ncode-tunnel"), os.path.join(STAGE, "ncode-tunnel"))
    for f in ["Dockerfile", "entrypoint.sh", "logfilter.py"]:
        shutil.copy2(os.path.join(REPO, "docker", f), os.path.join(STAGE, f))
    # 基准镜像（完整 kali，变更率最低）与 base 镜像（瘦身层）不存在时先建；
    # 应用镜像 FROM ncode-base:latest，apt 不再随应用改动重装
    full_exists = subprocess.run(["docker", "image", "inspect", "ncode-kali-full:latest"],
                                 capture_output=True).returncode == 0
    if not full_exists:
        # php-static 与 jdk8.tar.gz 只需进构建 context（两个 Dockerfile COPY 它们）；
        # 应用镜像不 COPY，避免 context 双份 120MB
        shutil.copytree(os.path.join(REPO, "docker", "php-static"), os.path.join(STAGE, "php-static"))
        shutil.copy2(os.path.join(REPO, "docker", "jdk8.tar.gz"), os.path.join(STAGE, "jdk8.tar.gz"))
        print("base image missing, building ncode-kali-full:latest (完整 kali 基准，首次 ~30min)…", flush=True)
        subprocess.run(["docker", "build", "-t", "ncode-kali-full:latest",
                        "-f", os.path.join(REPO, "docker", "Dockerfile.kali-full"), STAGE], check=True)
    base_exists = subprocess.run(["docker", "image", "inspect", "ncode-base:latest"],
                                 capture_output=True).returncode == 0
    if not base_exists:
        if not os.path.isdir(os.path.join(STAGE, "php-static")):
            shutil.copytree(os.path.join(REPO, "docker", "php-static"), os.path.join(STAGE, "php-static"))
            shutil.copy2(os.path.join(REPO, "docker", "jdk8.tar.gz"), os.path.join(STAGE, "jdk8.tar.gz"))
        print("base image missing, building ncode-base:latest (瘦身层)…", flush=True)
        subprocess.run(["docker", "build", "-t", "ncode-base:latest",
                        "-f", os.path.join(REPO, "docker", "Dockerfile.base"), STAGE], check=True)
        shutil.rmtree(os.path.join(STAGE, "php-static"))
        os.remove(os.path.join(STAGE, "jdk8.tar.gz"))

    # 数据基镜像：knowledge/tools/skills/PostgreSQL 只在 --rebuild-data 或缺失时重建
    if rebuild_data or not image_exists("ncode-data:latest"):
        os.makedirs(STAGE_DATA, exist_ok=True)
        sync_tree(os.path.join(REPO, "knowledge"), os.path.join(STAGE_DATA, "knowledge"))
        sync_tree(TOOLS, os.path.join(STAGE_DATA, "tools"))
        os.makedirs(os.path.join(STAGE_DATA, ".claude"), exist_ok=True)
        sync_tree(os.path.join(BIN, "claude-skills"), os.path.join(STAGE_DATA, ".claude", "skills"))
        sync_tree(os.path.join(REPO, "docker", "postgres"), os.path.join(STAGE_DATA, "postgres"))
        print("building ncode-data:latest (knowledge/tools 大层，仅在知识库或工具变更时重建)…", flush=True)
        subprocess.run(["docker", "build", "-t", "ncode-data:latest",
                        "-f", os.path.join(REPO, "docker", "Dockerfile.data"), STAGE_DATA], check=True)

    shutil.copytree(os.path.join(REPO, "prompts"), os.path.join(STAGE, "prompts"))
    shutil.copy2(os.path.join(REPO, "docker", "platform_prompt.md"), os.path.join(STAGE, "platform_prompt.md"))
    shutil.copy2(os.path.join(BIN, "agent", "models.json"), os.path.join(STAGE, "agent", "models.json.tmpl"))
    shutil.copy2(os.path.join(BIN, "AGENTS.md"), os.path.join(STAGE, "AGENTS.md"))
    shutil.copy2(os.path.join(BIN, "AGENTS-worker.md"), os.path.join(STAGE, "AGENTS-worker.md"))
    shutil.copy2(os.path.join(BIN, "scope.json"), os.path.join(STAGE, "scope.json"))
    # 构建可追溯清单：pi 二进制 + 关键提示词 sha256（产物↔源码对应，entrypoint 启动时打印摘要）
    import hashlib as _hl
    def _sha(path):
        with open(path, "rb") as fh:
            return _hl.sha256(fh.read()).hexdigest()[:12]
    _pi_bin = os.path.join(PI_ROOT, "packages", "coding-agent", "binaries", "linux-x64", "pi")
    try:
        _rev = subprocess.run(["git", "rev-parse", "--short", "HEAD"], capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=REPO)
        _st = subprocess.run(["git", "status", "--porcelain"], capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=REPO)
        if _rev.returncode == 0 and _rev.stdout.strip() and _st.returncode == 0:
            _git_rev = _rev.stdout.strip()
            _dirty = "dirty" if _st.stdout.strip() else "clean"
        else:
            _git_rev, _dirty = "unknown", "unknown"
    except Exception:
        _git_rev, _dirty = "unknown", "unknown"
    _manifest_lines = [
        "built=%s" % time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "git_rev=%s(%s)" % (_git_rev, _dirty),
        "backend=%s" % backend,
        "pi_sha256=%s" % _sha(_pi_bin),
        "append_system_sha256=%s" % _sha(os.path.join(BIN, "agent", "APPEND_SYSTEM.md")),
        "agents_sha256=%s" % _sha(os.path.join(BIN, "AGENTS.md")),
        "agents_worker_sha256=%s" % _sha(os.path.join(BIN, "AGENTS-worker.md")),
        "platform_prompt_sha256=%s" % _sha(os.path.join(REPO, "docker", "platform_prompt.md")),
        "tools_ref_sha256=%s" % _sha(os.path.join(REPO, "prompts", "reference", "tools.md")),
        "main_prompt_sha256=%s" % _sha(os.path.join(REPO, "prompts", "benchmark", "main.md")),
        "worker_prompt_sha256=%s" % _sha(os.path.join(REPO, "prompts", "benchmark", "worker.md")),
    ]
    with open(os.path.join(STAGE, "BUILD-INFO"), "w", encoding="utf-8") as fh:
        fh.write(chr(10).join(_manifest_lines) + chr(10))
    # settings.json 不含密钥，直接进镜像；models.json 由 entrypoint 从模板+env 生成；本地凭据文件不进镜像
    shutil.copy2(os.path.join(BIN, "agent", "settings.json"), os.path.join(STAGE, "agent", "settings.json"))
    shutil.copy2(os.path.join(BIN, "agent", "APPEND_SYSTEM.md"), os.path.join(STAGE, "agent", "APPEND_SYSTEM.md"))
    # 物化扩展目录（pi-web-search 等，fork 加载器只扫 agent/extensions/）
    ext_src = os.path.join(BIN, "agent", "extensions")
    if os.path.isdir(ext_src):
        shutil.copytree(ext_src, os.path.join(STAGE, "agent", "extensions"))
    # Ncode 侧唯一配置：worker 后端随镜像固化；pi 的 settings/models 只作为运行时文件
    with open(os.path.join(STAGE, "ncode.config.json"), "w", encoding="utf-8") as f:
        json.dump({"workers": {"backend": backend}}, f, ensure_ascii=False, indent=2)
        f.write("\n")

    # 物化 pi-goal 到 agent/extensions（fork 加载器只认 extensions/ 目录）
    sys.path.insert(0, os.path.join(REPO, "scripts"))
    from package_clean import ensure_claude, vendor_pi_goal
    vendor_pi_goal(STAGE, os.path.join(PKG_SRC := os.path.join(PI_ROOT, "packages", "coding-agent", "binaries", "windows-x64"), "pi.exe"))
    # Claude worker 旁挂：pi 同目录 claude/claude（pi 内无法从 bunfs resolve SDK 平台包）；两版镜像都带，切后端只改 settings.json
    claude_dir = os.path.join(STAGE, "claude")
    os.makedirs(claude_dir)
    shutil.copy2(ensure_claude("linux"), os.path.join(claude_dir, "claude"))
    os.chmod(os.path.join(claude_dir, "claude"), 0o755)

    if not build:
        print("context ready:", STAGE)
        return
    subprocess.run(["docker", "build", "-t", image, STAGE], check=True)
    if no_squash:
        print("image ready (no-squash):", image)
        print("验收通过后运行: python3 scripts/build_hosted_image.py --tag=%s --save" % image_tag)
        return
    # 压成单层镜像：purge 掉的包在分层镜像里仍占底层空间（白洞），squash 后体积大幅下降
    subprocess.run(["docker", "rm", "-f", "ncode-squash"], capture_output=True)
    subprocess.run(["docker", "create", "--name", "ncode-squash", "--entrypoint", "/bin/true",
                    image], check=True, capture_output=True)
    exp = subprocess.Popen(["docker", "export", "ncode-squash"], stdout=subprocess.PIPE)
    subprocess.run(["docker", "import",
                    "-c", "ENV TZ=Asia/Shanghai",
                    "-c", "ENV PI_CODING_AGENT_DIR=/app/agent",
                    "-c", "ENV PI_CODING_AGENT_SESSION_DIR=/app/sessions",
                    "-c", "ENV PI_OFFLINE=1",
                    "-c", "ENV NCODE_DEFAULT_WORKER_BACKEND=%s" % backend,
                    "-c", "WORKDIR /app",
                    "-c", 'ENTRYPOINT ["/app/entrypoint.sh"]',
                    "-", image], stdin=exp.stdout, check=True)
    exp.wait()
    subprocess.run(["docker", "rm", "-f", "ncode-squash"], capture_output=True)
    print("image ready:", image)
    print("验收通过后运行: python3 scripts/build_hosted_image.py --tag=%s --save" % image_tag)


if __name__ == "__main__":
    main()
