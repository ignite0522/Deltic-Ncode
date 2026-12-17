import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolBudgetConfig } from "./tool-budget.ts";

export interface ApisConfig {
	fofa?: { email: string; key: string };
	hunter?: { key: string };
	quake?: { key: string };
	/** GitHub token（ghsearch 可选，未认证 10 次/分钟） */
	github?: string;
}

export interface NcodeConfig {
	apis?: ApisConfig;
	knowledge_dirs?: Record<string, string[]>;
	dict_dir?: string;
	/** 提示词体系：benchmark=跑分测评（默认），real=实战渗透；也可指向自定义 profile 目录名 */
	prompt_profile?: string;
	/** 提示词根目录（含 <profile>/main.md、worker.md、AGENTS.md）；缺省按 cwd/prompts、exe 旁 prompts 查找 */
	prompt_dir?: string;
	/** 每轮工具调用预算：calls 次后注入收尾，grace 次后强关；缺省 200/10 */
	tool_budget?: ToolBudgetConfig;
	workers?: {
		/** worker 后端：claude（默认，Claude Code Agent SDK）或 pi（pi --mode rpc） */
		backend?: "pi" | "claude";
		command?: string;
		/** 传给 workers.command 的额外参数（自定义包装脚本用） */
		args?: string[];
		claude?: {
			/** claude 可执行文件路径；缺省按 SDK 平台包 → exe 旁 claude/ → PATH 顺序解析 */
			executable?: string;
			/** 模型名或别名；缺省用 Claude Code 默认 */
			model?: string;
			/** Anthropic 兼容端点（多协议网关）；未配且无 env 时从 pi 默认 provider 派生 */
			base_url?: string;
			auth_token?: string;
		};
	};
	/** 全局代理：http://… 对 web 工具（http/jsinfo/dirscan）与 bash 生效；socks5://… 仅 tcp 生效（pivot 隧道）。未配置则全部直连 */
	proxy?: string;
}

export interface ScopeConfig {
	allowed_domains?: string[];
	allowed_cidrs?: string[];
	blocked?: string[];
	time_window?: string;
}

export const EMPTY_SCOPE: ScopeConfig = {};

/** 项目根：worker 进程经 NCODE_PROJECT_DIR 指回主代理项目目录；主进程缺省 cwd。 */
export function projectDir(): string {
	return process.env.NCODE_PROJECT_DIR?.trim() || process.cwd();
}

/** 项目级配置：与 scope.json 同目录同风格，项目自包含（密钥/代理/worker 路径随项目走），无全局层 */
export function projectConfigPath(dir = projectDir()): string {
	return join(dir, "ncode.config.json");
}

export function loadConfig(dir = projectDir()): NcodeConfig {
	const p = projectConfigPath(dir);
	if (!existsSync(p)) return {};
	try {
		return JSON.parse(readFileSync(p, "utf8")) as NcodeConfig;
	} catch (e) {
		console.error(`[ncode] ${p} 解析失败，按无配置处理：${(e as Error).message}`);
		return {};
	}
}

export function loadProjectScope(projectDir: string): ScopeConfig {
	const p = join(projectDir, "scope.json");
	if (!existsSync(p)) return EMPTY_SCOPE;
	return JSON.parse(readFileSync(p, "utf8")) as ScopeConfig;
}

/** 未解析占位符模板（entrypoint 会用 env 替换；本地检测到则跳过旁挂目录）。 */
const UNRESOLVED_PLACEHOLDER_RE = /__[A-Z0-9_]+__/;

/** 二进制旁挂 agent/ 是否可用：models.json 存在、可解析、无未解析占位符。 */
export function isUsableBundledAgentDir(dir: string): boolean {
	try {
		const text = readFileSync(join(dir, "models.json"), "utf8");
		if (UNRESOLVED_PLACEHOLDER_RE.test(text)) return false;
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

/**
 * agent 目录三级解析：env（支持 ~ 展开）→ 二进制旁挂 agent/（存在且有效才采纳，
 * "解压即用"不依赖启动器）→ ~/.pi/agent（全局兜底）。
 * standalone extension 零依赖 pi 包，故与 core config.ts 各持一份同逻辑。
 */
export function resolveAgentDir(exeDir: string, envDir?: string, homeDir = join(homedir(), ".pi", "agent")): string {
	if (envDir) {
		return envDir.startsWith("~") ? join(homedir(), envDir.slice(1)) : envDir;
	}
	const bundled = join(exeDir, "agent");
	if (isUsableBundledAgentDir(bundled)) return bundled;
	return homeDir;
}
