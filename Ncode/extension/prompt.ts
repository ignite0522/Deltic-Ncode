/**
 * Ncode 提示词体系加载器。
 * 三层：内置 system prompt（本加载器）+ AGENTS.md（project_context）+ 工具报错提示。
 * 两套 profile：benchmark（跑分测评，默认）与 real（实战渗透）。
 * 文件可配置：NCODE_PROMPTS_DIR / 项目 ncode.config.json prompt_dir；profile 用 NCODE_PROMPT_PROFILE / prompt_profile。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, projectDir } from "./config.ts";

export interface NcodePromptBundle {
	profile: string;
	root: string;
	main: string;
	worker: string;
	agents: string;
	agentsPath: string;
	/** worker 专属 AGENTS（AGENTS-worker.md）；未提供时回退 agents（主/worker 共用同一份） */
	agentsWorker: string;
	agentsWorkerPath: string;
}

const cache = new Map<string, NcodePromptBundle>();

function configuredProfile(): string {
	const env = process.env.NCODE_PROMPT_PROFILE?.trim();
	if (env) return env;
	return loadConfig().prompt_profile?.trim() || "benchmark";
}

function promptRoots(): string[] {
	const roots: string[] = [];
	const push = (p: string | undefined) => {
		if (!p) return;
		const abs = resolve(projectDir(), p);
		if (!roots.includes(abs)) roots.push(abs);
	};
	push(process.env.NCODE_PROMPTS_DIR?.trim());
	push(loadConfig().prompt_dir?.trim());
	push(join(projectDir(), "prompts"));
	push(join(dirname(process.execPath), "prompts"));
	push(join(dirname(process.execPath), "..", "prompts"));
	// 源码运行/测试：extension/ 的上级即仓库根
	push(resolve(dirname(fileURLToPath(import.meta.url)), "..", "prompts"));
	return roots;
}

function findRoot(profile: string): string {
	for (const root of promptRoots()) {
		if (existsSync(join(root, profile, "main.md")) && existsSync(join(root, profile, "worker.md"))) return root;
	}
	throw new Error(
		`Ncode 提示词目录不存在：profile=${profile}，已查找 ${promptRoots()
			.map((r) => join(r, profile))
			.join("、")}；用 NCODE_PROMPTS_DIR 或 项目 ncode.config.json 的 prompt_dir 指定`,
	);
}

/** 支持 {{include:../common/methods.md}}，相对当前文件解析；最多展开 8 层 */
function expand(path: string): string {
	let text = readFileSync(path, "utf8");
	for (let i = 0; i < 8; i++) {
		let changed = false;
		text = text.replace(/\{\{include:([^}]+)\}\}/g, (_m, rel: string) => {
			const inc = resolve(dirname(path), String(rel).trim());
			if (!existsSync(inc)) throw new Error(`Ncode 提示词 include 不存在：${inc}（来自 ${path}）`);
			changed = true;
			return readFileSync(inc, "utf8").trimEnd();
		});
		if (!changed) return text;
	}
	throw new Error(`Ncode 提示词 include 层级超过 8 层：${path}`);
}

function findAgents(profile: string, root: string): { path: string; content: string } {
	const candidates = [join(root, profile, "AGENTS.md"), join(root, profile, "AGENTS.MD")];
	if (profile === "benchmark") {
		candidates.push(
			// 包内布局：prompts/ 与 AGENTS.md 同级；源码布局：仓库根或 bin/
			join(root, "..", "AGENTS.md"),
			join(root, "..", "bin", "AGENTS.md"),
			join(projectDir(), "AGENTS.md"),
			join(projectDir(), "bin", "AGENTS.md"),
			join(dirname(process.execPath), "AGENTS.md"),
			join(dirname(process.execPath), "..", "AGENTS.md"),
		);
	}
	for (const p of candidates) {
		if (existsSync(p)) return { path: p, content: expand(p).trimEnd() };
	}
	throw new Error(`Ncode 提示词体系缺少 AGENTS.md：profile=${profile}，已查找 ${candidates.join("、")}`);
}

function findAgentsWorker(
	profile: string,
	root: string,
	fallback: { path: string; content: string },
): { path: string; content: string } {
	const candidates = [join(root, profile, "AGENTS-worker.md")];
	if (profile === "benchmark") {
		candidates.push(
			join(root, "..", "AGENTS-worker.md"),
			join(root, "..", "bin", "AGENTS-worker.md"),
			join(projectDir(), "AGENTS-worker.md"),
			join(projectDir(), "bin", "AGENTS-worker.md"),
			join(dirname(process.execPath), "AGENTS-worker.md"),
			join(dirname(process.execPath), "..", "AGENTS-worker.md"),
		);
	}
	for (const p of candidates) {
		if (existsSync(p)) return { path: p, content: expand(p).trimEnd() };
	}
	return fallback;
}

function lifecycleNote(): string {
	return "spawn——一任务一 worker：任务单由主代理在启动会话时注入，worker 以最后一条回复结束回合（pi 后端先 worker_task_done(round_done) 交回队列、再发最后一条回复），进程由主代理侧机制结束后退出；不存在空闲 worker 等任务。";
}

export function getNcodePrompts(profileOverride?: string): NcodePromptBundle {
	const profile = profileOverride?.trim() || configuredProfile();
	const root = findRoot(profile);
	const key = `${root}\0${profile}`;
	const hit = cache.get(key);
	if (hit) return hit;
	const mainPath = join(root, profile, "main.md");
	const workerPath = join(root, profile, "worker.md");
	const agents = findAgents(profile, root);
	const agentsWorker = findAgentsWorker(profile, root, agents);
	const lifecycle = lifecycleNote();
	const bundle: NcodePromptBundle = {
		profile,
		root,
		main: expand(mainPath).replaceAll("{{WORKER_LIFECYCLE}}", lifecycle).trimEnd(),
		worker: expand(workerPath).replaceAll("{{WORKER_LIFECYCLE}}", lifecycle).trimEnd(),
		agents: agents.content,
		agentsPath: agents.path,
		agentsWorker: agentsWorker.content,
		agentsWorkerPath: agentsWorker.path,
	};
	cache.set(key, bundle);
	return bundle;
}

/** 测试/配置热切换用：清空已加载缓存 */
export function resetNcodePromptCache(): void {
	cache.clear();
}
