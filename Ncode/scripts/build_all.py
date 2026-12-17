#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""一键全量构建：tsc → esbuild bundle → bun compile (win+linux) → 双平台打包。

用法:
  python scripts/build_all.py                # 全量（编译+打包）
  python scripts/build_all.py --pkg-only     # 跳过编译，仅重打包（exe 已最新时）
"""
import os
import shutil
import subprocess
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_PI_ROOTS = [os.path.join(REPO, "refs", "pi-mono"), os.path.join(REPO, "pi")]
AGENT = os.path.join(
    next((p for p in _PI_ROOTS if os.path.isdir(os.path.join(p, "packages", "coding-agent", "src", "extensions", "ncode"))), _PI_ROOTS[-1]),
    "packages",
    "coding-agent",
)
BUN = os.path.join(os.environ["APPDATA"], r"npm\node_modules\bun\bin\bun.exe")
OVEN_LINUX = os.path.join(os.environ["APPDATA"], r"npm\node_modules\bun\node_modules\@oven\bun-linux-x64-baseline\bin\bun")
EXTERNALS = ["--external", "cpu-features", "--external", "cardinal", "--external", "pg-native", "--external", "*.node"]
SOURCES = ["./dist/bun/cli.js", "./src/utils/image-resize-worker.ts", "./src/extensions/codemode/worker.ts"]
ICON = os.path.join(REPO, "assets", "ncode.ico")


def run(cmd, cwd):
    resolved = shutil.which(cmd[0]) or cmd[0]  # npx/npm 是 .cmd，CreateProcess 找不到裸名
    print("+ %s" % " ".join([os.path.basename(resolved)] + cmd[1:]), flush=True)
    r = subprocess.run([resolved] + cmd[1:], cwd=cwd)
    if r.returncode != 0:
        sys.exit("FAILED (exit %d): %s" % (r.returncode, cmd[0]))


def strip_stale_icon_group(path):
    """Bun 的 --windows-icon 会追加新图标组，但保留基线的 IDI_MYICON 组；
    旧组指向已被覆盖的 icon id，Explorer 读取失败会回退默认图标。"""
    import ctypes
    from ctypes import wintypes

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.LoadLibraryExW.argtypes = [wintypes.LPCWSTR, wintypes.HANDLE, wintypes.DWORD]
    k32.LoadLibraryExW.restype = wintypes.HMODULE
    k32.FindResourceW.argtypes = [wintypes.HMODULE, wintypes.LPCWSTR, ctypes.c_void_p]
    k32.FindResourceW.restype = wintypes.HANDLE
    k32.FreeLibrary.argtypes = [wintypes.HMODULE]
    k32.FreeLibrary.restype = wintypes.BOOL
    hmod = k32.LoadLibraryExW(path, None, 0x2)  # LOAD_LIBRARY_AS_DATAFILE
    if not hmod:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if not k32.FindResourceW(hmod, "IDI_MYICON", ctypes.c_void_p(14)):
            return
    finally:
        k32.FreeLibrary(hmod)

    k32.BeginUpdateResourceW.argtypes = [wintypes.LPCWSTR, wintypes.BOOL]
    k32.BeginUpdateResourceW.restype = wintypes.HANDLE
    k32.UpdateResourceW.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.LPCWSTR, wintypes.WORD, ctypes.c_void_p, wintypes.DWORD]
    k32.UpdateResourceW.restype = wintypes.BOOL
    k32.EndUpdateResourceW.argtypes = [wintypes.HANDLE, wintypes.BOOL]
    k32.EndUpdateResourceW.restype = wintypes.BOOL
    h = k32.BeginUpdateResourceW(path, False)
    if not h:
        raise ctypes.WinError(ctypes.get_last_error())
    if not k32.UpdateResourceW(h, ctypes.c_void_p(14), "IDI_MYICON", 1033, None, 0):
        err = ctypes.get_last_error()
        k32.EndUpdateResourceW(h, True)
        raise ctypes.WinError(err)
    if not k32.EndUpdateResourceW(h, False):
        raise ctypes.WinError(ctypes.get_last_error())
    print("+ stripped stale icon group: IDI_MYICON", flush=True)


def main():
    pkg_only = "--pkg-only" in sys.argv
    if not pkg_only:
        run(["npx", "tsc", "-p", "tsconfig.build.json"], AGENT)
        run(["npm", "run", "build:unbundled"], AGENT)
        run(["node", "../../scripts/build-coding-agent-bundle.mjs"], AGENT)
        base = ["bun", "build", "--compile", "--no-compile-autoload-bunfig", "--no-compile-autoload-dotenv"] + EXTERNALS + SOURCES
        run(base + ["--target=bun-windows-x64-baseline", "--compile-executable-path=" + BUN, "--windows-icon=" + ICON, "--outfile", "binaries/windows-x64/pi.exe"], AGENT)
        strip_stale_icon_group(os.path.join(AGENT, "binaries", "windows-x64", "pi.exe"))
        run(base + ["--target=bun-linux-x64-baseline", "--compile-executable-path=" + OVEN_LINUX, "--outfile", "binaries/linux-x64/pi"], AGENT)
        run([sys.executable, "scripts/package_clean.py"], REPO)  # python3：py2.7 处理不了 knowledge 的 GBK 文件名
    else:
        run([sys.executable, "scripts/package_clean.py"], REPO)
    print("BUILD ALL DONE")


if __name__ == "__main__":
    main()
