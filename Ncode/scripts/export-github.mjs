#!/usr/bin/env node
/**
 * 增量导出 opensource 分支到 GitHub（正常 commit，不强推）：
 * 首次 clone（或 init+push）；后续 pull → rsync → commit → push。
 *
 * 用法：
 *   node scripts/export-github.mjs                     # 导出并推送
 *   node scripts/export-github.mjs --out D:/path       # 指定输出目录
 *   node scripts/export-github.mjs --branch opensource # 源分支
 *   node scripts/export-github.mjs --remote <url>      # 远程仓库
 *   node scripts/export-github.mjs --message "..."     # 覆盖提交信息
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const opt = (name, dflt) => {
	const i = args.indexOf(`--${name}`);
	return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const branch = opt("branch", "opensource");
const out = resolve(opt("out", join(REPO, "_export", "github")));
const remote = opt("remote", "https://github.com/N0b1e6/Ncode.git");
const defaultMessage = opt("message", "");

const git = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).trim();

const head = git(REPO, "rev-parse", "--short", branch);
const subject = defaultMessage || git(REPO, "log", "-1", "--format=%s", branch);

// 1) 快照解压到临时目录
const tmp = mkdtempSync(join(tmpdir(), "ncode-gh-"));
try {
	git(REPO, "archive", "--format=tar", "-o", join(tmp, "snap.tar"), branch);
	const tree = join(tmp, "tree");
	mkdirSync(tree, { recursive: true });
	const sysTar = "C:/Windows/System32/tar.exe";
	execFileSync(existsSync(sysTar) ? sysTar : "tar", ["-xf", join(tmp, "snap.tar"), "-C", tree], { stdio: "inherit" });

	// 2) 目标目录：首次 clone，后续保留 .git 增量 commit
	if (!existsSync(join(out, ".git"))) {
		mkdirSync(out, { recursive: true });
		git(out, "init", "-b", "main");
		git(out, "remote", "add", "origin", remote);
		console.log(`[export] 初始化 ${out} → ${remote}`);
	} else {
		// 拉最新（远端可能被网页编辑过）
		try {
			git(out, "pull", "origin", "main", "--ff-only");
		} catch {
			console.warn("[export] pull 失败（远端有分叉或首次推送前），继续");
		}
	}

	// 3) 清空工作区（保留 .git），复制新快照
	for (const entry of readdirSync(out)) {
		if (entry === ".git") continue;
		rmSync(join(out, entry), { recursive: true, force: true });
	}
	for (const entry of readdirSync(tree)) cpSync(join(tree, entry), join(out, entry), { recursive: true });

	// 4) 恢复可执行位：Windows tar 解包丢 +x，按源分支 ls-tree 批量补回
	git(out, "add", "-A");
	const execPaths = git(REPO, "ls-tree", "-r", branch)
		.split("\n")
		.filter(Boolean)
		.map((l) => /^100755 (?:blob|commit) [0-9a-f]+\t(.+)$/.exec(l)?.[1])
		.filter(Boolean);
	for (let i = 0; i < execPaths.length; i += 100) {
		git(out, "update-index", "--chmod=+x", "--", ...execPaths.slice(i, i + 100));
	}
	if (execPaths.length) console.log(`[export] 恢复 ${execPaths.length} 个文件的可执行位`);

	// 5) 检测有无实质变更
	const status = git(out, "status", "--porcelain");
	if (!status) {
		console.log(`[export] ${head} 无变更，跳过提交`);
	} else {
		const files = status.split("\n").filter(Boolean).length;
		git(out, "commit", "-m", `${subject} (${head})`);
		console.log(`[export] 源=${branch}@${head} 变更 ${files} 文件：${subject}`);
	}

	// 6) 正常推送（不强推）
	try {
		git(out, "push", "-u", "origin", "main");
		console.log(`[export] 已推送到 ${remote} (main)`);
	} catch (e) {
		// 首次推送远端可能为空仓
		console.log(`[export] push: ${e.message?.slice(0, 120)}`);
	}
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
