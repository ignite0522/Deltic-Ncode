/**
 * worker 独立工作区：每资产一个目录，跨轮保留，用于 cwd 隔离与 session resume。
 * 同资产并行增派走独立 lane 目录（不复用主工作区的 session）。
 * 项目级数据（ncode.db/scope/brief/knowledge/tools）仍由 NCODE_PROJECT_DIR 指向主代理项目根。
 */

import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkerTaskWithAsset } from "./store.ts";

export const WORKSPACE_ROOT = "ncode-workspaces";
const SESSION_FILE = ".ncode-session-id";

export function workerWorkspaceDir(projectDir: string, task: WorkerTaskWithAsset, parallel: boolean): string {
	const assetDir = join(projectDir, WORKSPACE_ROOT, `run-${task.run_id}`, `asset-${task.asset_id}`);
	return parallel ? join(assetDir, `lane-${task.id}`) : assetDir;
}

export function readWorkerSession(dir: string, expectedBackend?: string): string | undefined {
	try {
		const lines = readFileSync(join(dir, SESSION_FILE), "utf8").split("\n");
		const id = (lines[0] ?? "").trim();
		if (!id) return undefined;
		// 第二行为写入时的 worker 后端；旧格式无此行视为未知（放行）
		const backend = (lines[1] ?? "").trim();
		if (expectedBackend && backend && backend !== expectedBackend) return undefined;
		return id;
	} catch {
		return undefined;
	}
}

export function writeWorkerSession(dir: string, id: string, backend?: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, SESSION_FILE), `${id}\n${backend ?? ""}\n`, "utf8");
}

function linkProjectDir(projectDir: string, dir: string, name: string): void {
	const src = join(projectDir, name);
	const dst = join(dir, name);
	if (!existsSync(src) || existsSync(dst)) return;
	try {
		symlinkSync(src, dst, "dir");
	} catch {
		/* Windows 无权限建链：目标仍在项目根，worker 工具按 NCODE_PROJECT_DIR 解析 */
	}
}

export function ensureWorkerWorkspace(opts: {
	projectDir: string;
	task: WorkerTaskWithAsset;
	parallel: boolean;
	backend: "pi" | "claude";
}): { dir: string; resume?: string } {
	const dir = workerWorkspaceDir(opts.projectDir, opts.task, opts.parallel);
	mkdirSync(dir, { recursive: true });
	// 相对路径（tools/dict、knowledge/、ncode-briefs/）在 worker 提示词里很常见，软链到项目根
	for (const name of ["knowledge", "tools", "ncode-briefs"]) linkProjectDir(opts.projectDir, dir, name);
	if (opts.backend === "claude") {
		// Claude CLI 从 cwd/.claude/skills 发现 skill，必须随工作区带上
		const src = join(opts.projectDir, ".claude");
		const dst = join(dir, ".claude");
		if (existsSync(src) && !existsSync(dst)) {
			try {
				cpSync(src, dst, { recursive: true });
			} catch {
				/* skill 复制失败时 worker 仍可用 bash/native tools，Skill 调用会报缺失 */
			}
		}
	}
	if (opts.parallel) return { dir };
	let resume = readWorkerSession(dir, opts.backend);
	if (opts.backend === "pi" && !resume) {
		resume = randomUUID();
		writeWorkerSession(dir, resume, "pi");
	}
	return { dir, resume };
}
