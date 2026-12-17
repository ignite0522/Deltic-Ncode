/**
 * Claude Code worker 后端：Agent SDK 流式会话，与 RpcWorker 同一切面（start/prompt/abort/stop/killSync/alive/pid）。
 * 不桥接 ncode 工具：worker 用 Bash/Read/Write 与旁挂 knowledge/、tools/ 工作；
 * 回合结束（result）即本轮结束，最终回复作为摘要落库并交主代理汇总。
 */

import { type ChildProcess, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type {
	HookInput,
	PermissionResult,
	Query,
	SDKMessage,
	SDKUserMessage,
	SpawnedProcess,
	SpawnOptions,
	SyncHookJSONOutput,
} from "@anthropic-ai/claude-agent-sdk/core";
import crossSpawn from "cross-spawn";
import { type NcodeConfig, projectDir, resolveAgentDir } from "./config.ts";
import { getNcodePrompts } from "./prompt.ts";
import type { WorkerTaskWithAsset } from "./store.ts";
import { type ToolBudget, resolveToolBudget, toolWrapUpMessage } from "./tool-budget.ts";

type SdkModule = typeof import("@anthropic-ai/claude-agent-sdk/core");

export interface ClaudeWorkerOptions {
	id: string;
	cwd: string;
	task: WorkerTaskWithAsset;
	/** 配置文件指定的 claude 可执行文件；缺省从 PATH 解析 */
	executable?: string;
	/** 模型名或别名；缺省用 Claude Code 默认 */
	model?: string;
	/** 思考档位（medium/max）→ Claude effort */
	thinking?: string;
	/** 工具调用预算；缺省 200/10 */
	budget?: ToolBudget;
	/** 跨轮会话 resume：上轮 init 落盘的 session_id */
	resume?: string;
	/** 会话建立后回传 session_id（首轮落盘，下一轮 resume） */
	onSessionId?: (id: string) => void;
	/** 工具调用超过硬上限：宿主机强制收尾（落库 round_done 并杀进程） */
	onBudgetExhausted?: () => void;
	/** 额外注入 worker 进程的环境变量（如 NCODE_GITHUB_TOKEN） */
	env?: Record<string, string>;
	onEvent: (event: Record<string, unknown>) => void;
	onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
	onStderr?: (text: string) => void;
	/** 回合结束先落库（round_done/failed），再交给主代理事件流 */
	onTaskEnd: (outcome: "round_done" | "failed", summary: string) => void;
	/** 内置工具门禁：返回拒绝原因即拒绝；undefined 放行 */
	canUseTool?: (toolName: string, input: Record<string, unknown>) => Promise<string | undefined>;
	/** 工具调用留痕：Claude 工具不经过 pi 的 tool_result 钩子，由宿主写审计表 */
	onToolResult?: (entry: {
		toolCallId: string;
		tool: string;
		input: unknown;
		isError: boolean;
		content: unknown;
	}) => void;
	/** 测试注入；缺省动态加载 SDK */
	loadSdk?: () => Promise<SdkModule>;
}

const EFFORT: Record<string, "medium" | "max"> = {
	medium: "medium",
	max: "max",
};

export interface AnthropicEnvDeps {
	/** 已存在的环境（默认 process.env）：已设置的 ANTHROPIC_* 优先，不覆盖 */
	env?: Record<string, string | undefined>;
	/** pi 配置目录（默认 PI_CODING_AGENT_DIR 或 ~/.pi/agent），测试注入用 */
	agentDir?: string;
}

/**
 * claude worker 的 Anthropic 兼容凭据解析，优先级：已设 env > 项目配置 workers.claude.{base_url,auth_token} >
 * pi 默认 provider 派生（models.json 的 baseUrl 以 /v1 结尾 → /anthropic 网关约定，cc-switch/new-api 形态）。
 * 都派生不出时不注入，落到 claude.exe 自身登录态；网关形态不符只提示不猜。
 */
export function resolveAnthropicEnv(config: NcodeConfig, deps: AnthropicEnvDeps = {}): Record<string, string> {
	const env = deps.env ?? process.env;
	const out: Record<string, string> = {};
	const setIfAbsent = (k: string, v: string | undefined) => {
		if (!v) return;
		const existing = env[k];
		if (existing !== undefined && existing !== "") return;
		out[k] = v;
	};
	const claude = config.workers?.claude;
	if (claude?.base_url && claude.auth_token) {
		setIfAbsent("ANTHROPIC_BASE_URL", claude.base_url);
		setIfAbsent("ANTHROPIC_AUTH_TOKEN", claude.auth_token);
		setIfAbsent("ANTHROPIC_MODEL", claude.model);
		setIfAbsent("ANTHROPIC_SMALL_FAST_MODEL", claude.model);
		return out;
	}
	try {
		const agentDir = deps.agentDir ?? resolveAgentDir(dirname(process.execPath), process.env.PI_CODING_AGENT_DIR);
		const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as {
			defaultProvider?: string;
			defaultModel?: string;
		};
		const provider = settings.defaultProvider?.trim();
		if (!provider) return out;
		const models = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")) as {
			providers?: Record<string, { baseUrl?: string; apiKey?: string }>;
		};
		const def = models.providers?.[provider];
		if (!def?.baseUrl || !def.apiKey) return out;
		const base = def.baseUrl.replace(/\/+$/, "");
		if (!base.endsWith("/v1")) {
			console.warn(
				`[ncode] pi 默认 provider ${provider} 的 baseUrl 非 /v1 网关形态，无法派生 claude 端点；请配置项目 ncode.config.json 的 workers.claude 或改用 workers.backend=pi`,
			);
			return out;
		}
		setIfAbsent("ANTHROPIC_BASE_URL", `${base.slice(0, -3)}/anthropic`);
		setIfAbsent("ANTHROPIC_AUTH_TOKEN", def.apiKey);
		if (settings.defaultModel) {
			setIfAbsent("ANTHROPIC_MODEL", settings.defaultModel);
			setIfAbsent("ANTHROPIC_SMALL_FAST_MODEL", settings.defaultModel);
		}
	} catch {
		/* pi 配置缺失/不可读：交给 claude 自身登录态 */
	}
	return out;
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

/** 旁挂目录：cwd、exe 同目录、包根（exe 上一级）、cwd/bin */
function deployDir(name: string): string {
	const exeDir = dirname(process.execPath);
	const candidates = [
		resolve(projectDir(), name),
		resolve(projectDir(), "bin", name),
		resolve(exeDir, name),
		resolve(exeDir, "..", name),
	];
	return candidates.find((p) => existsSync(p)) ?? resolve(projectDir(), name);
}

function sdkPlatformPackage(): string | undefined {
	const arch = process.arch;
	if (process.platform === "win32") return `@anthropic-ai/claude-agent-sdk-win32-${arch}`;
	if (process.platform === "darwin") return `@anthropic-ai/claude-agent-sdk-darwin-${arch}`;
	if (process.platform === "linux") {
		const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined;
		return `@anthropic-ai/claude-agent-sdk-linux-${arch}${report?.header?.glibcVersionRuntime ? "" : "-musl"}`;
	}
	return undefined;
}

/** SDK 自带平台包内的 claude 二进制（Node 源码运行可用；bun 单文件内 require.resolve 不可用） */
function bundledExecutable(): string | undefined {
	const pkg = sdkPlatformPackage();
	if (!pkg) return undefined;
	try {
		const bin = process.platform === "win32" ? "claude.exe" : "claude";
		return createRequire(import.meta.url).resolve(`${pkg}/${bin}`);
	} catch {
		return undefined;
	}
}

function resolveExecutable(configured?: string): string {
	const explicit = configured?.trim();
	if (explicit) {
		// Windows 上 Node 对不存在的可执行文件先发 spawn 再异步报 ENOENT，路径形配置先查存在性
		if (/[\\/]/.test(explicit) && !existsSync(explicit)) {
			throw new Error(`Claude 可执行文件不存在：${explicit}`);
		}
		return explicit;
	}
	const bundled = bundledExecutable();
	if (bundled) return bundled;
	const bin = process.platform === "win32" ? "claude.exe" : "claude";
	const exeDir = dirname(process.execPath);
	const sidecar = [resolve(exeDir, "claude", bin), resolve(exeDir, "claude-agent-sdk", bin)].find((p) =>
		existsSync(p),
	);
	if (sidecar) return sidecar;
	const finder = process.platform === "win32" ? "where" : "which";
	const r = spawnSync(finder, ["claude"], { encoding: "utf8", windowsHide: true });
	const first = r.stdout
		?.split(/\r?\n/)
		.map((s) => s.trim())
		.find(Boolean);
	if (r.status === 0 && first) return first;
	throw new Error(
		"找不到 Claude Code 可执行文件：SDK 平台包未安装，PATH 无 claude；用 workers.claude.executable 指定",
	);
}

/** worker 系统提示词：外置 profile + 全局 APPEND_SYSTEM + AGENTS + 运行环境（Kali、旁挂目录、无内置工具） */
export function buildClaudeWorkerPrompt(): string {
	const prompts = getNcodePrompts();
	const knowledge = deployDir("knowledge");
	const tools = deployDir("tools");
	let append = "";
	try {
		const agentDir = resolveAgentDir(dirname(process.execPath), process.env.PI_CODING_AGENT_DIR);
		append = readFileSync(join(agentDir, "APPEND_SYSTEM.md"), "utf8").trim();
	} catch (e) {
		// 镜像内缺该文件意味着部署异常：打出告警便于核对（本地源码运行属正常降级）
		console.warn(`[ncode] claude worker 未加载 APPEND_SYSTEM（${(e as Error).message}），worker 将缺少全局约定层`);
	}
	return [
		prompts.worker,
		append,
		prompts.agentsWorker,
		"## 运行环境\n" +
			"运行环境是 Kali。外挂知识库与本地 tools 在以下目录：\n" +
			`- 知识库：${knowledge}\n` +
			`- 本地工具：${tools}\n` +
			"使用目录内现有内容；不要安装、下载或新增工具与 skill。\n\n" +
			"## 本会话约束\n" +
			"kb_query/ghsearch/jsinfo/dictgen/ocr 以 skill 形式提供（Skill 工具调用，ncode-* 前缀）；findings/creds/brief 的落库与查询由 ncode-memory skill 提供，任务单中的 findings_add/findings_query/creds_add/creds_query/brief_write/brief_read 按该 skill 的子命令执行。\n" +
			"无人值守：不要请求确认，不要询问用户。\n" +
			"只处理任务单中的资产，任务单外的目标不碰。\n" +
			"回合结束时用最后一条回复给出结论、证据、已打路径、未达路径与下一步建议；主代理据此汇总。",
	].join("\n\n");
}

export class ClaudeWorker {
	readonly id: string;
	pid = -1;
	private readonly options: ClaudeWorkerOptions;
	private readonly budget: ToolBudget;
	private q: Query | undefined;
	private child: ChildProcess | undefined;
	private executable = "";
	private abortController: AbortController | undefined;
	private queue: SDKUserMessage[] = [];
	private waiter: (() => void) | undefined;
	private closed = false;
	private exited = false;
	private finished = false;
	private turnActive = false;
	private spawnPromise: Promise<void>;
	private resolveSpawn: (() => void) | undefined;
	private rejectSpawn: ((err: Error) => void) | undefined;
	private exitPromise: Promise<void>;
	private resolveExit: (() => void) | undefined;
	private toolCalls = new Map<string, { name: string; input: unknown }>();
	private toolCallCount = 0;

	constructor(options: ClaudeWorkerOptions) {
		this.id = options.id;
		this.options = options;
		this.budget = options.budget ?? resolveToolBudget();
		this.spawnPromise = new Promise<void>((resolveSpawn, rejectSpawn) => {
			this.resolveSpawn = resolveSpawn;
			this.rejectSpawn = rejectSpawn;
		});
		// 启动前失败（如可执行文件不存在）时无人 await 该 promise，先吃掉拒绝
		this.spawnPromise.catch(() => {});
		this.exitPromise = new Promise((resolveExit) => {
			this.resolveExit = resolveExit;
		});
	}

	get alive(): boolean {
		return Boolean(this.child && !this.exited);
	}

	async start(timeoutMs = 30_000): Promise<void> {
		if (this.q) throw new Error(`worker ${this.id} 已启动`);
		const executable = resolveExecutable(this.options.executable);
		this.executable = executable;
		const sdk = await (this.options.loadSdk ?? (() => import("@anthropic-ai/claude-agent-sdk/core")))();
		this.abortController = new AbortController();
		try {
			this.q = sdk.query({
				prompt: this.inputStream(),
				options: {
					cwd: this.options.cwd,
					pathToClaudeCodeExecutable: executable,
					...(this.options.resume ? { resume: this.options.resume } : {}),
					model: this.options.model,
					systemPrompt: buildClaudeWorkerPrompt(),
					// skill 发现依赖 CLI 扫描 .claude/skills：传 [] 会全部 skill 不可见、Skill 工具报 Unknown skill
					settingSources: ["project"],
					strictMcpConfig: true,
					skills: ["ncode-ocr", "ncode-kb", "ncode-ghsearch", "ncode-jsinfo", "ncode-dictgen", "ncode-memory"],
					disallowedTools: ["Task", "AskUserQuestion"],
					// todo 机制：CLI 2.1.326 对非官方模型默认关闭 Task* 门禁（YZ()），TaskCreate/TaskUpdate 是 TodoWrite 的现代替代
					allowedTools: ["TaskCreate", "TaskGet", "TaskList", "TaskUpdate"],
					permissionMode: "default",
					canUseTool: (toolName, input) => this.decide(toolName, input),
					// canUseTool 只在 CLI 判定需要询问时触发；PreToolUse 每次工具调用都走，门禁以此为准
					hooks: {
						PreToolUse: [{ hooks: [(input) => this.hookDecision(input)] }],
						// Workflow 嵌套子代理不进父流，靠 post hook 收割（带 agent_id）；父级调用 agent_id 为空走流式路径，勿双写
						PostToolUse: [{ hooks: [(input) => this.nestedAudit(input, false)] }],
						PostToolUseFailure: [{ hooks: [(input) => this.nestedAudit(input, true)] }],
					},
					effort: EFFORT[this.options.thinking ?? "medium"] ?? "medium",
					// 独立编排模式：复杂任务可动态编排多步工作流（Workflow 工具）
					settings: { ultracode: true, skipWebFetchPreflight: true },
					abortController: this.abortController,
					spawnClaudeCodeProcess: (opts) => this.spawn(opts),
				},
			});
		} catch (e) {
			this.killSync();
			throw e;
		}
		void this.pump();
		try {
			await new Promise<void>((resolveStart, rejectStart) => {
				const timer = setTimeout(
					() => rejectStart(new Error(`worker ${this.id} 启动超时（${timeoutMs}ms）`)),
					timeoutMs,
				);
				this.spawnPromise.then(
					() => {
						clearTimeout(timer);
						resolveStart();
					},
					(err: Error) => {
						clearTimeout(timer);
						rejectStart(err);
					},
				);
			});
		} catch (e) {
			this.killSync();
			throw e;
		}
	}

	private async decide(toolName: string, input: Record<string, unknown>): Promise<PermissionResult> {
		let reason: string | undefined;
		try {
			reason = await this.options.canUseTool?.(toolName, input);
		} catch (e) {
			reason = (e as Error).message;
		}
		if (reason) return { behavior: "deny", message: reason };
		return { behavior: "allow", updatedInput: input };
	}

	/** 前置门禁：PreToolUse 覆盖每个工具调用（含 CLI 自动放行的命令），嵌套子代理同样触发 */
	private async hookDecision(input: HookInput): Promise<SyncHookJSONOutput> {
		const ev = input as {
			hook_event_name?: string;
			tool_name?: string;
			tool_input?: Record<string, unknown>;
			agent_id?: string | null;
			tool_use_id?: string;
		};
		if (ev.hook_event_name !== "PreToolUse") return {};
		this.toolCallCount += 1;
		if (this.toolCallCount >= this.budget.hardLimit) {
			try {
				this.options.onBudgetExhausted?.();
			} catch {
				/* ignore */
			}
			return {
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: `工具调用预算耗尽（${this.budget.hardLimit} 次），机制强制收尾。`,
				},
			};
		}
		const wrapUp =
			this.toolCallCount === this.budget.calls ? toolWrapUpMessage("claude", this.budget) : undefined;
		let reason: string | undefined;
		try {
			reason = await this.options.canUseTool?.(ev.tool_name ?? "", ev.tool_input ?? {});
		} catch (e) {
			reason = (e as Error).message;
		}
		if (!reason) {
			return wrapUp
				? { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: wrapUp } }
				: {};
		}
		// 被拒的调用无 post hook（工具未执行），嵌套的越界尝试在此补记
		if (ev.agent_id) {
			this.options.onToolResult?.({
				toolCallId: ev.tool_use_id ?? `deny-${Date.now()}`,
				tool: ev.tool_name ?? "?",
				input: ev.tool_input ?? null,
				isError: true,
				content: `scope deny: ${reason}`,
			});
		}
		return {
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				permissionDecision: "deny",
				permissionDecisionReason: reason,
				...(wrapUp ? { additionalContext: wrapUp } : {}),
			},
		};
	}

	/** 嵌套子代理调用留痕：post hook 仅在 agent_id 非空时转发（父级由 handleMessage 流式路径记录） */
	private async nestedAudit(input: HookInput, isError: boolean): Promise<SyncHookJSONOutput> {
		const ev = input as {
			agent_id?: string | null;
			tool_name?: string;
			tool_input?: unknown;
			tool_response?: unknown;
			error?: unknown;
			tool_use_id?: string;
		};
		if (!ev.agent_id) return {};
		this.options.onToolResult?.({
			toolCallId: ev.tool_use_id ?? `nested-${Date.now()}`,
			tool: ev.tool_name ?? "?",
			input: ev.tool_input ?? null,
			isError,
			content: isError ? (ev.error ?? ev.tool_response ?? null) : (ev.tool_response ?? null),
		});
		return {};
	}

	private spawn(opts: SpawnOptions): SpawnedProcess {
		const child = crossSpawn(this.executable || opts.command, opts.args, {
			cwd: opts.cwd,
			env: {
				...opts.env,
				...(this.options.env ?? {}),
				// todo 工具门禁开关：非官方模型（deepseek 等）缺省不启用 Task*/TodoWrite，显式打开
				CLAUDE_CODE_ENABLE_TODO_TOOLS: "1",
				// AGENTS 已进 systemPrompt；关掉 CLI 项目记忆自动加载，避免 /app/AGENTS.md 被重复注入
				CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
				NCODE_WORKER_ID: this.id,
				NCODE_WORKER_BACKEND: "claude",
			},
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			signal: opts.signal as AbortSignal | undefined,
		});
		this.child = child;
		this.pid = child.pid ?? -1;
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			try {
				this.options.onStderr?.(String(chunk).slice(0, 4000));
			} catch {
				/* 诊断输出失败不影响 worker */
			}
		});
		child.once("spawn", () => {
			// Node 先发 spawn 再异步报 ENOENT/EACCES：留一个事件循环窗口，错误先到则 reject
			setTimeout(() => this.resolveSpawn?.(), 100).unref?.();
		});
		child.once("error", (err: Error) => {
			this.options.onStderr?.(`claude spawn: ${err.message}`);
			this.rejectSpawn?.(new Error(`worker ${this.id} 启动失败：${err.message}`));
			this.markExited(-1, null);
		});
		child.once("exit", (code, signal) => this.markExited(code, signal));
		return child as unknown as SpawnedProcess;
	}

	private async pump(): Promise<void> {
		try {
			for await (const msg of this.q!) this.handleMessage(msg);
		} catch (e) {
			const message = (e as Error).message;
			try {
				this.options.onStderr?.(message);
			} catch {
				/* ignore */
			}
		} finally {
			// 迭代器先于子进程结束（异常/中断）时不留孤儿进程
			if (this.alive) this.killSync();
			else this.markExited(null, null);
		}
	}

	private handleMessage(msg: SDKMessage): void {
		this.resolveSpawn?.();
		if (msg.type === "system") {
			const sys = msg as { subtype?: string; session_id?: string };
			if (sys.subtype === "init" && sys.session_id) this.options.onSessionId?.(sys.session_id);
			return;
		}
		if (msg.type === "assistant") {
			this.ensureTurn();
			if (msg.error) this.options.onEvent({ type: "extension_error", event: "claude", error: msg.error });
			const texts: { type: "text"; text: string }[] = [];
			for (const block of msg.message?.content ?? []) {
				if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
					texts.push({ type: "text", text: block.text });
				} else if (block.type === "tool_use") {
					this.toolCalls.set(block.id, { name: block.name, input: block.input });
					this.options.onEvent({ type: "tool_execution_start", toolName: block.name, args: block.input });
				}
			}
			if (texts.length) {
				this.options.onEvent({ type: "message_end", message: { role: "assistant", content: texts } });
			}
			return;
		}
		if (msg.type === "user") {
			const content = msg.message?.content;
			if (!Array.isArray(content)) return;
			for (const block of content) {
				if (block.type !== "tool_result") continue;
				const call = this.toolCalls.get(block.tool_use_id);
				this.toolCalls.delete(block.tool_use_id);
				const tool = call?.name ?? "tool";
				this.options.onEvent({
					type: "tool_execution_end",
					toolName: tool,
					isError: Boolean(block.is_error),
					result: { content: toolResultText(block.content) },
				});
				try {
					this.options.onToolResult?.({
						toolCallId: block.tool_use_id,
						tool,
						input: call?.input ?? null,
						isError: Boolean(block.is_error),
						content: sanitizeToolContent(block.content),
					});
				} catch {
					/* 留痕失败不阻塞 worker */
				}
			}
			return;
		}
		if (msg.type === "result") {
			const ok = msg.subtype === "success" && !msg.is_error;
			const summary = msg.subtype === "success" ? msg.result : msg.errors.join("；");
			this.finishTask(ok ? "round_done" : "failed", summary);
			this.turnActive = false;
			this.options.onEvent({ type: "agent_end" });
		}
	}

	private ensureTurn(): void {
		if (this.turnActive) return;
		this.turnActive = true;
		this.options.onEvent({ type: "agent_start" });
	}

	private finishTask(outcome: "round_done" | "failed", summary: string): void {
		if (this.finished) return;
		this.finished = true;
		const text = (summary ?? "").trim().slice(0, 4000);
		try {
			this.options.onTaskEnd(outcome, text);
		} catch {
			/* 落库失败交给进程退出兜底 */
		}
		const t = this.options.task;
		this.options.onEvent({
			type: "entry_appended",
			entry: {
				customType: "ncode_worker_task",
				data: {
					event: outcome === "failed" ? "failed" : "round_done",
					worker_id: this.id,
					task_id: t.id,
					asset_id: t.asset_id,
					run_id: t.run_id,
					round: Number(t.round ?? 0),
					target: t.asset_key || `#${t.asset_id}`,
					outcome,
					summary: text,
					ended_at: new Date().toISOString(),
				},
			},
		});
	}

	private async *inputStream(): AsyncIterable<SDKUserMessage> {
		for (;;) {
			if (this.closed) return;
			const msg = this.queue.shift();
			if (msg) {
				yield msg;
				continue;
			}
			await new Promise<void>((wake) => {
				this.waiter = wake;
			});
		}
	}

	private wake(): void {
		const waiter = this.waiter;
		this.waiter = undefined;
		waiter?.();
	}

	private push(text: string): void {
		this.queue.push({
			type: "user",
			message: { role: "user", content: text },
			parent_tool_use_id: null,
		});
		this.wake();
	}

	async prompt(message: string): Promise<void> {
		if (!this.q || this.exited) throw new Error(`worker ${this.id} 未运行`);
		this.push(message);
	}

	async abort(): Promise<void> {
		if (!this.q || this.exited) return;
		try {
			await this.q.interrupt();
		} catch {
			/* 回合可能已结束 */
		}
	}

	async stop(): Promise<void> {
		try {
			await this.abort();
		} catch {
			/* ignore */
		}
		this.closed = true;
		this.wake();
		await Promise.race([this.exitPromise, sleep(3000)]);
		if (this.alive) this.killSync();
	}

	killSync(): void {
		this.closed = true;
		this.wake();
		try {
			this.abortController?.abort();
		} catch {
			/* ignore */
		}
		const child = this.child;
		if (child) {
			if (process.platform === "win32" && this.pid > 0) {
				const taskkill = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
				try {
					spawnSync(taskkill, ["/F", "/T", "/PID", String(this.pid)], { stdio: "ignore", windowsHide: true });
				} catch {
					/* ignore */
				}
			} else {
				try {
					child.kill("SIGKILL");
				} catch {
					/* ignore */
				}
			}
			try {
				child.stdin?.destroy();
			} catch {
				/* ignore */
			}
		}
		this.markExited(null, null);
	}

	private markExited(code: number | null, signal: NodeJS.Signals | null): void {
		if (this.exited) return;
		this.exited = true;
		this.closed = true;
		this.wake();
		this.rejectSpawn?.(new Error(`worker ${this.id} 提前退出（code=${code}, signal=${signal}）`));
		this.resolveExit?.();
		try {
			this.options.onExit(code, signal);
		} catch {
			/* ignore */
		}
	}
}

/** 留痕用：图片块只记元信息，base64 不落库 */
function sanitizeToolContent(content: unknown): unknown {
	if (!Array.isArray(content)) return content ?? null;
	return content.map((part) => {
		if (typeof part !== "object" || part === null) return part;
		const p = part as { type?: unknown; source?: { data?: unknown; media_type?: unknown } };
		if (p.type !== "image") return part;
		const data = typeof p.source?.data === "string" ? p.source.data : "";
		return {
			type: "image",
			mimeType: p.source?.media_type,
			bytes: Math.floor((data.length * 3) / 4),
			data: "[omitted]",
		};
	});
}

/** SDK tool_result content → pi 事件流的文本形式 */
function toolResultText(content: unknown): { type: "text"; text: string }[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (!Array.isArray(content)) return [];
	const texts: { type: "text"; text: string }[] = [];
	for (const part of content) {
		if (typeof part !== "object" || part === null) continue;
		const p = part as { type?: unknown; text?: unknown };
		if (p.type === "text" && typeof p.text === "string") texts.push({ type: "text", text: p.text });
	}
	return texts;
}
