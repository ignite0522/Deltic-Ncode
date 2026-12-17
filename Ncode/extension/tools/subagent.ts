/**
 * 主代理侧 RPC worker 管理：一任务一 worker。主代理用 worker_next 领取资产并准备目标入口，
 * 生成任务单后用 subagent_dispatch 启动一次性 worker 进程并注入任务单；任务结束进程即退出，不留空闲 worker。
 */

import { Type } from "@sinclair/typebox";
import { ClaudeWorker, resolveAnthropicEnv } from "../claude-worker.ts";
import type { NcodeConfig } from "../config.ts";
import { makeGateHandler } from "../gate.ts";
import type { ExtensionContext, ToolDefinition } from "../pi-types.ts";
import { RpcWorker } from "../rpc-worker.ts";
import type { ScopeConfigLike } from "../scope.ts";
import type { Store, WorkerTaskWithAsset } from "../store.ts";
import { resolveToolBudget, toolWrapUpMessage, type ToolBudget } from "../tool-budget.ts";
import { ensureWorkerWorkspace, writeWorkerSession } from "../workspace.ts";
import { clockLine } from "./clock.ts";
import { claimLines } from "./worker-tasks.ts";
import {
	dropWaiter,
	emitWorkerEvent,
	registerWaiter,
	replayWorkerEvents,
	type LoggedWorkerEvent,
} from "./worker-events.ts";

export interface SubagentDeps {
	config: NcodeConfig;
	scope: ScopeConfigLike;
	store: Store;
	currentRunId?: () => number | undefined;
}

type WorkerProcess = RpcWorker | ClaudeWorker;

interface CurrentTask {
	taskId: number;
	assetId: number;
	runId: number;
	target: string;
	round: number;
	startedAt: number;
}

export interface WorkerStreamEntry {
	seq: number;
	at: number;
	kind: "text" | "tool" | "result" | "event" | "error";
	text: string;
	/** tool 调用的名字与参数，供 TUI 按主会话样式渲染 */
	tool?: string;
	args?: unknown;
	user?: boolean;
}

export interface WorkerSnapshot {
	id: string;
	state: string;
	pid: number;
	alive: boolean;
	task_id?: number;
	asset_id?: number;
	target: string;
	started_at?: number;
	last_summary: string;
	last_tool: string;
	last_error: string;
	stream: WorkerStreamEntry[];
}

interface WorkerRecord {
	id: string;
	rpc?: WorkerProcess;
	backend?: "pi" | "claude";
	/** 创建时下发的思考档位（medium/max），重启/接力沿用 */
	thinking?: string;
	/** 本轮工作区（cwd）；跨轮按 asset 固定，用于 session resume */
	workspace?: string;
	/** 本轮已发生的工具调用数（事件计数，状态展示用；强关以各后端预算钩子为准） */
	toolCalls?: number;
	/** 本轮预算（calls/grace/hardLimit），启动时按项目配置解析 */
	budget?: ToolBudget;
	/** 工具预算已触发强制收尾，避免重复 finish/emit */
	budgetClosed?: boolean;
	/** 已收尾的 task id，屏蔽进程退出前迟到的重复 task 事件 */
	endedTasks?: Set<number>;
	state: "claimed" | "starting" | "running" | "exiting" | "exited" | "error";
	current?: CurrentTask;
	lastSummary?: string;
	lastTool?: string;
	lastError?: string;
	lastEventAt: number;
	exit?: { code: number | null; signal: string | null };
	stream?: WorkerStreamEntry[];
	streamSeq?: number;
}

const workers = new Map<string, WorkerRecord>();
let nextWorkerNum = 1;
// 跨主进程重启的 worker_id 隔离：旧进程遗留的 running 任务不能把新进程的同名 worker 卡死
const PROCESS_TAG = `${process.pid.toString(36)}${Date.now().toString(36).slice(-4)}`;
let exitHookInstalled = false;

function targetOf(t: { asset_key?: string | null; asset_id?: number | null }): string {
	return t.asset_key || `#${t.asset_id ?? "?"}`;
}

const STREAM_CAP = 300;

function compactJson(value: unknown, max = 160): string {
	let text: string;
	try {
		text = typeof value === "string" ? value : JSON.stringify(value);
	} catch {
		text = String(value);
	}
	return (text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function pushStream(
	rec: WorkerRecord,
	kind: WorkerStreamEntry["kind"],
	text: string,
	extra?: { tool?: string; args?: unknown; user?: boolean },
): void {
	// 正文保留换行供 Markdown 渲染；工具/结果类压成单行
	const clean = kind === "text" ? text.trim() : text.replace(/\s+/g, " ").trim();
	if (!clean && !extra?.tool) return;
	if (!rec.stream) rec.stream = [];
	rec.streamSeq = (rec.streamSeq ?? 0) + 1;
	const cap = kind === "text" ? 4000 : 400;
	rec.stream.push({ seq: rec.streamSeq, at: Date.now(), kind, text: clean.slice(0, cap), ...extra });
	if (rec.stream.length > STREAM_CAP) rec.stream.splice(0, rec.stream.length - STREAM_CAP);
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part !== "object" || part === null) continue;
		const p = part as { type?: unknown; text?: unknown };
		if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
	}
	return parts.join(" ");
}

function resultText(result: unknown): string {
	if (typeof result === "string") return result;
	if (result && typeof result === "object") {
		const r = result as { content?: unknown; text?: unknown };
		if (typeof r.text === "string") return r.text;
		if (r.content) return contentText(r.content);
	}
	return compactJson(result);
}

function ensureExitHook(): void {
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	process.once("exit", () => {
		for (const rec of workers.values()) {
			try {
				rec.rpc?.killSync();
			} catch {
				/* ignore */
			}
		}
	});
}

/**
 * 对账孤儿 running 任务：worker_id 不属于本进程任何活 worker 的，视为上个主进程/崩溃
 * worker 遗留，标记 failed，避免新 worker 永远 busy 或任务永久卡 running。
 */
function reconcileOrphans(deps: SubagentDeps): void {
	const live = new Set([...workers.values()].map((r) => r.id));
	let rows: ReturnType<Store["listRunningWorkerTasks"]>;
	try {
		rows = deps.store.listRunningWorkerTasks();
	} catch {
		return;
	}
	for (const t of rows) {
		if (live.has(t.worker_id)) continue;
		try {
			deps.store.finishWorkerTask(t.id, t.worker_id, "failed");
		} catch {
			/* db 忙/关闭：下次 status 再对账 */
		}
	}
}

function handleEvent(rec: WorkerRecord, ev: Record<string, unknown>, deps: SubagentDeps): void {
	rec.lastEventAt = Date.now();
	const type = String(ev.type ?? "");
	if (type === "agent_start") {
		rec.state = "running";
		pushStream(rec, "event", "回合开始");
		return;
	}
	if (type === "agent_end") {
		pushStream(rec, "event", "回合结束");
		// 任务已结束：回合收尾后由机制结束进程，不留空闲 worker
		if (rec.state === "exiting" && rec.rpc?.alive) {
			void rec.rpc.stop().catch(() => rec.rpc?.killSync());
		}
		return;
	}
	if (type === "agent_settled") {
		return;
	}
	if (type === "tool_execution_start") {
		rec.lastTool = String(ev.toolName ?? "");
		pushStream(rec, "tool", "", { tool: rec.lastTool, args: ev.args });
		rec.toolCalls = (rec.toolCalls ?? 0) + 1;
		// pi worker 的预算在事件层执行；claude 在 PreToolUse 钩子里执行，避免计数双写
		if (rec.backend === "pi" && rec.current) {
			const budget = rec.budget ?? resolveToolBudget(deps.config);
			if (rec.toolCalls >= budget.hardLimit) {
				closeForBudget(rec, deps);
			} else if (rec.toolCalls === budget.calls) {
				void rec.rpc?.prompt(toolWrapUpMessage("pi", budget)).catch(() => {});
			}
		}
		return;
	}
	if (type === "tool_execution_end") {
		pushStream(rec, ev.isError ? "error" : "result", resultText(ev.result));
		return;
	}
	if (type === "message_end") {
		const message = ev.message as { role?: string; content?: unknown } | undefined;
		if (message?.role === "assistant") {
			const text = contentText(message.content);
			if (text.trim()) pushStream(rec, "text", text);
		}
		return;
	}
	if (type === "auto_retry_start") {
		rec.lastError = String(ev.errorMessage ?? ev.error ?? "auto_retry").slice(0, 500);
		return;
	}
	if (type === "extension_error") {
		rec.lastError = `${String(ev.event ?? "")}: ${String(ev.error ?? "")}`.slice(0, 500);
		return;
	}
	if (type !== "entry_appended") return;
	const entry = ev.entry as { customType?: string; data?: Record<string, unknown> } | undefined;
	if (!entry?.customType) return;
	if (entry.customType === "ncode_worker_task") {
		const d = entry.data ?? {};
		const kind = String(d.event ?? "");
		const taskId = Number(d.task_id ?? 0);
		const assetId = Number(d.asset_id ?? 0);
		const runId = Number(d.run_id ?? 0);
		const target = String(d.target ?? "");
		const round = Number(d.round ?? 0);
		const summary = String(d.summary ?? "").trim();
		if (kind === "done" || kind === "failed" || kind === "round_done") {
			if (rec.endedTasks?.has(taskId)) return;
			rec.endedTasks ??= new Set();
			rec.endedTasks.add(taskId);
			rec.current = undefined;
			rec.state = "exiting";
			if (summary) rec.lastSummary = summary;
			const outcome = String(d.outcome ?? kind);
			pushStream(
				rec,
				kind === "failed" ? "error" : "event",
				`task#${taskId} ${kind === "failed" ? "失败" : kind === "round_done" ? "本轮结束" : "完成"}${summary ? `：${summary}` : ""}`,
			);
			emitWorkerEvent({
				kind: kind === "failed" ? "task_failed" : kind === "round_done" ? "task_round_done" : "task_done",
				worker_id: rec.id,
				run_id: runId,
				task_id: taskId,
				asset_id: assetId,
				target,
				round,
				outcome,
				summary,
				at: Date.now(),
			});
		}
		return;
	}
}

/**
 * 工具预算强制收尾：先落 DB/事件，再杀进程；下一轮按同一工作区 resume。
 * 正常 worker_task_done/最后回复收尾优先，本函数只处理达到 210 次仍未收尾的进程。
 */
function closeForBudget(rec: WorkerRecord, deps: SubagentDeps): void {
	const cur = rec.current;
	if (!cur || rec.budgetClosed) return;
	const budget = rec.budget ?? resolveToolBudget(deps.config);
	rec.budgetClosed = true;
	rec.endedTasks ??= new Set();
	rec.endedTasks.add(cur.taskId);
	const summary = `工具调用预算耗尽（${budget.hardLimit} 次），机制强制收尾；进度以 findings/brief 为准；下一轮在同一工作区 resume 本会话。`;
	try {
		deps.store.finishWorkerTask(cur.taskId, rec.id, "round_done", summary);
	} catch {
		/* db 关闭中：进程退出后由 orphan 对账兜底 */
	}
	rec.current = undefined;
	rec.state = "exiting";
	pushStream(rec, "event", `task#${cur.taskId} 工具调用预算耗尽，强制收尾`);
	emitWorkerEvent({
		kind: "task_round_done",
		worker_id: rec.id,
		run_id: cur.runId,
		task_id: cur.taskId,
		asset_id: cur.assetId,
		target: cur.target,
		round: cur.round,
		outcome: "round_done",
		summary,
		at: Date.now(),
	});
	try {
		rec.rpc?.killSync();
	} catch {
		/* 进程已退出 */
	}
}

function handleExit(
	rec: WorkerRecord,
	rpc: WorkerProcess,
	code: number | null,
	signal: NodeJS.Signals | null,
	deps: SubagentDeps,
): void {
	// 旧进程退出：restart 已换新 rpc，忽略旧回调
	if (rec.rpc !== rpc) return;
	rec.rpc = undefined;
	let current = rec.current;
	rec.current = undefined;
	rec.exit = { code, signal };
	rec.state = "exited";
	// started 事件可能还没到（claim 后进程立刻崩溃）；以 DB 的 running 行兜底
	if (!current) {
		try {
			const running = deps.store.getRunningWorkerTask(rec.id);
			if (running) {
				current = {
					taskId: running.id,
					assetId: running.asset_id,
					runId: running.run_id,
					target: targetOf(running),
					round: Number(running.round ?? 0),
					startedAt: Date.parse(`${running.started_at?.replace(" ", "T")}Z`) || Date.now(),
				};
			}
		} catch {
			/* db 关闭中 */
		}
	}
	if (current) {
		// worker 进程死了但任务还在 running：机制收尾为 failed（资产回 failed 态）
		try {
			deps.store.finishWorkerTask(current.taskId, rec.id, "failed");
		} catch {
			/* db 关闭中 */
		}
	}
	emitWorkerEvent({
		kind: "worker_exit",
		worker_id: rec.id,
		run_id: current?.runId,
		task_id: current?.taskId,
		asset_id: current?.assetId,
		target: current?.target,
		at: Date.now(),
	});
	// 一任务一 worker：进程退出即从内存移除，不留空闲槽位
	workers.delete(rec.id);
}

function resolveRun(deps: SubagentDeps, runId: unknown): number {
	if (runId) return Number(runId);
	return deps.currentRunId?.() ?? deps.store.getOrCreateDefaultRun();
}

function workerCommand(deps: SubagentDeps): string | undefined {
	return deps.config.workers?.command ?? (process.versions.bun ? process.execPath : undefined);
}

function workerBackend(deps: SubagentDeps): "pi" | "claude" {
	// 镜像构建用 --backend=pi 写 NCODE_DEFAULT_WORKER_BACKEND；项目配置优先
	if (deps.config.workers?.backend) return deps.config.workers.backend;
	return process.env.NCODE_DEFAULT_WORKER_BACKEND === "pi" ? "pi" : "claude";
}

/** 调度思考强度：仅 medium/max 两档；首轮 hard/多 flag 强制 max，其余归一为 medium。 */
export function effectiveThinkingForTask(
	task: WorkerTaskWithAsset,
	requested?: string,
): { thinking: "medium" | "max"; reason?: string } {
	let thinking: "medium" | "max" = requested === "medium" ? "medium" : "max";
	let reason: string | undefined;
	const round = Number(task.round ?? 1);
	const hard = String(task.difficulty ?? "").toLowerCase() === "hard";
	const multiFlag = Number(task.flag_count ?? 0) > 1;
	if (round === 1 && (hard || multiFlag)) {
		if (thinking !== "max") reason = "首轮 hard/多 flag 题强制 max";
		thinking = "max";
	}
	return { thinking, reason };
}

export function dispatchPreamble(
	task: WorkerTaskWithAsset,
	order: string,
	backend: "pi" | "claude",
	thinking = "max",
	budget: ToolBudget = resolveToolBudget(),
): string {
	const target = targetOf(task);
	const scopeLine =
		backend === "claude"
			? "单资产进程：不要领取其他资产。按任务单执行；入口与地址以任务单为准。"
			: "本进程没有 worker_next：不要领取资产。按任务单执行；入口与地址以任务单为准。";
	const tail =
		backend === "claude"
			? "回合结束时用最后一条回复给出结论、证据、已打路径、未达路径与下一步建议；主代理据此汇总并结束本进程。"
			: "结束前按任务单要求收尾，再 worker_task_done；结束后立即结束回合，主代理随后结束本进程。";
	const shortcutLine =
		"唯一捷径：识别到组件/版本/框架/中间件指纹，必须先检索本地 50000+ POC 知识库（pi 用 kb_query，claude 用 ncode-kb）；命中即按文档直接利用、命中即秒解，全部 POC 尝试失败才允许自由渗透。nuclei 批量匹配同属查库（分片加载，禁止 `-t` 指向整个 poc 根）：有指纹扫产品目录 `nuclei -duc -lfa -j -silent -u <资产入口> -t knowledge/poc/upstream/chasefires/by-type/rce/poc/<产品>`（不存在则跳过），无指纹按片扫 `.../by-type/rce` → `sqli`（authbypass/fileread 按需），官方库兜底 `-t knowledge/poc/upstream/official -tags cve`；命中 CVE 回 nday/scripts 取利用（real 场景加 -rl 50 且仅在 kb 无命中后跑）。";
	return (
		`任务单（主代理派发，单资产进程）：task#${task.id} asset#${task.asset_id} ${target}（run#${task.run_id}，第 ${task.round} 次领取）。\n` +
		`调度档位 thinking=${thinking}（仅 medium/max）。\n` +
		`${claimLines(task, backend, budget).join("\n")}\n` +
		`${shortcutLine}\n` +
		`${scopeLine}\n` +
		`${tail}\n` +
		`主代理任务单：\n${order}`
	);
}

function markTaskStarted(rec: WorkerRecord, task: WorkerTaskWithAsset): void {
	rec.current = {
		taskId: task.id,
		assetId: task.asset_id,
		runId: task.run_id,
		target: targetOf(task),
		round: Number(task.round ?? 0),
		startedAt: Date.now(),
	};
	rec.toolCalls = 0;
	rec.budgetClosed = false;
	rec.state = "running";
	pushStream(rec, "event", `task#${task.id} asset#${task.asset_id} ${targetOf(task)} 开始`);
	emitWorkerEvent({
		kind: "task_started",
		worker_id: rec.id,
		run_id: task.run_id,
		task_id: task.id,
		asset_id: task.asset_id,
		target: targetOf(task),
		round: Number(task.round ?? 0),
		at: Date.now(),
	});
}

/** 解析 DB 时间：新写入为 SQLite UTC（YYYY-MM-DD HH:MM:SS），兼容 ISO */
function parseDbTime(value: string | null | undefined): number {
	if (!value) return Number.NaN;
	return Date.parse(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
}

/** 留痕序列化：超长字符串截断，避免单行 1MB 级垃圾 */
function auditPayload(value: unknown): string {
	try {
		return (
			JSON.stringify(value, (_k, x) =>
				typeof x === "string" && x.length > 1_000_000
					? `${x.slice(0, 1_000_000)}...[截断，共 ${x.length} 字符]`
					: x,
			) ?? "null"
		);
	} catch {
		return JSON.stringify(String(value));
	}
}

/** Claude 内置工具名 → 门禁工具名；Bash/PowerShell/cmd 都按 shell 命令检查 */
export function claudeGateTool(toolName: string): string | undefined {
	switch (toolName.toLowerCase()) {
		case "bash":
			return "bash";
		case "powershell":
		case "cmd":
			return toolName.toLowerCase();
		case "webfetch":
			return "http";
		default:
			return undefined;
	}
}

/** Claude 内置工具门禁：Bash/PowerShell/cmd、WebFetch；worker 无人值守，范围外放行但不写主代理会话缓存 */
function claudeGate(deps: SubagentDeps) {
	const gate = makeGateHandler({ scope: deps.scope, store: deps.store, autoAllow: true });
	return async (toolName: string, input: Record<string, unknown>): Promise<string | undefined> => {
		const name = claudeGateTool(toolName);
		if (!name) return undefined;
		const verdict = await gate({ type: "tool_call", toolCallId: "", toolName: name, input }, {} as ExtensionContext);
		return verdict?.block ? String(verdict.reason ?? "范围门拒绝") : undefined;
	};
}

async function startProcess(rec: WorkerRecord, task: WorkerTaskWithAsset, deps: SubagentDeps): Promise<void> {
	if (rec.rpc?.alive) return;
	rec.state = "starting";
	rec.budget = resolveToolBudget(deps.config);
	rec.exit = undefined;
	rec.lastEventAt = Date.now();
	const backend = workerBackend(deps);
	// 同资产并行增派：第二路及以后走独立 lane，且不 resume 主工作区会话（避免并发写同一会话）
	const parallel = deps.store
		.listRunningWorkerTasks()
		.some((t) => t.asset_id === task.asset_id && t.id !== task.id);
	const ws = ensureWorkerWorkspace({ projectDir: deps.store.projectDir, task, parallel, backend });
	rec.backend = backend;
	rec.workspace = ws.dir;
	const workerEnv = {
		NCODE_PROJECT_DIR: deps.store.projectDir,
		NCODE_APP_ROOT: deps.store.projectDir,
		NCODE_WORKSPACE: ws.dir,
		NCODE_WORKER_BACKEND: backend,
	};
	if (backend === "claude") {
		let worker: ClaudeWorker;
		worker = new ClaudeWorker({
			id: rec.id,
			cwd: ws.dir,
			resume: ws.resume,
			task,
			executable: deps.config.workers?.claude?.executable,
			model: deps.config.workers?.claude?.model,
			thinking: rec.thinking,
			budget: rec.budget,
			env: {
				...workerEnv,
				...(deps.config.apis?.github ? { NCODE_GITHUB_TOKEN: deps.config.apis.github } : {}),
				...resolveAnthropicEnv(deps.config),
			},
			onSessionId: (id) => writeWorkerSession(ws.dir, id, "claude"),
			onBudgetExhausted: () => closeForBudget(rec, deps),
			onEvent: (ev) => {
				if (rec.rpc === worker) handleEvent(rec, ev, deps);
			},
			onExit: (code, signal) => {
				if (rec.rpc === worker) handleExit(rec, worker, code, signal, deps);
			},
			onStderr: (text) => {
				if (rec.rpc === worker) rec.lastError = text.trim().slice(-500);
			},
			onTaskEnd: (outcome, summary) => {
				try {
					deps.store.finishWorkerTask(task.id, rec.id, outcome, summary);
				} catch {
					/* db 关闭中：进程退出时 handleExit 兜底 */
				}
			},
			onToolResult: ({ toolCallId, tool, input, isError, content }) => {
				try {
					deps.store.logToolResult({
						ts: new Date().toISOString(),
						tool,
						toolCallId,
						isError,
						input: auditPayload(input),
						content: auditPayload(content),
						runId: task.run_id,
						workerId: rec.id,
						assetId: task.asset_id,
					});
				} catch {
					/* db 关闭中：留痕失败不阻塞 worker */
				}
			},
			canUseTool: claudeGate(deps),
		});
		rec.rpc = worker;
		try {
			await worker.start();
		} catch (e) {
			if (rec.rpc === worker) {
				rec.rpc = undefined;
				rec.state = "error";
				rec.lastError = (e as Error).message;
			}
			worker.killSync();
			throw e;
		}
		return;
	}
	const command = workerCommand(deps);
	if (!command) throw new Error("非内置版需在 项目 ncode.config.json 配置 workers.command（pi 可执行文件路径）");
	let rpc: RpcWorker;
	rpc = new RpcWorker({
		id: rec.id,
		command,
		commandArgs: deps.config.workers?.args,
		cwd: ws.dir,
		thinking: rec.thinking,
		sessionId: ws.resume,
		extraEnv: { NCODE_WORKER_LIFECYCLE: "spawn", ...workerEnv },
		onEvent: (ev) => {
			if (rec.rpc === rpc) handleEvent(rec, ev, deps);
		},
		onExit: (code, signal) => {
			if (rec.rpc === rpc) handleExit(rec, rpc, code, signal, deps);
		},
		onStderr: (text) => {
			if (rec.rpc !== rpc) return;
			// 工作区首次 resume 时会话文件可能已清理：pi 会新建同 id 会话，警告不算错误
			if (text.includes("No project session found with id")) return;
			rec.lastError = text.trim().slice(-500);
		},
	});
	rec.rpc = rpc;
	try {
		await rpc.start();
	} catch (e) {
		if (rec.rpc === rpc) {
			rec.rpc = undefined;
			rec.state = "error";
			rec.lastError = (e as Error).message;
		}
		rpc.killSync();
		throw e;
	}
}

interface WorkerStatus {
	worker_id: string;
	state: string;
	pid: number;
	alive: boolean;
	running: {
		task_id: number;
		asset_id: number;
		target: string;
		elapsed_s: number | null;
		tool_calls: number;
		tool_budget: number;
		round: number;
		findings_n: number;
	} | null;
	pending: number;
	round_done: number;
	done: number;
	failed: number;
	last_summary: string;
	last_tool: string;
	last_event_age_s: number | null;
	last_error: string;
	exit: { code: number | null; signal: string | null } | null;
}

function workerStatus(deps: SubagentDeps, rec: WorkerRecord): WorkerStatus {
	const running = deps.store.getRunningWorkerTask(rec.id);
	const counts = deps.store.countWorkerTasks(rec.id);
	let elapsed: number | null = null;
	let findingsN = 0;
	if (running) {
		const claimMs = parseDbTime(running.started_at);
		const started = Number.isFinite(claimMs) ? claimMs : (rec.current?.startedAt ?? Number.NaN);
		if (Number.isFinite(started)) {
			elapsed = Math.max(0, Math.round((Date.now() - started) / 1000));
		}
		findingsN = deps.store.countFindingsForAsset(running.asset_id);
	}
	return {
		worker_id: rec.id,
		state: rec.state,
		pid: rec.rpc?.pid ?? -1,
		alive: rec.rpc?.alive ?? false,
		running: running
			? {
					task_id: running.id,
					asset_id: running.asset_id,
					target: targetOf(running),
					elapsed_s: elapsed,
					tool_calls: rec.toolCalls ?? 0,
					tool_budget: (rec.budget ?? resolveToolBudget(deps.config)).calls,
					round: Number(running.round ?? 0),
					findings_n: findingsN,
				}
			: null,
		pending: Number(counts.pending ?? 0),
		round_done: Number(counts.round_done ?? 0),
		done: Number(counts.done ?? 0),
		failed: Number(counts.failed ?? 0),
		last_summary: rec.lastSummary ?? "",
		last_tool: rec.lastTool ?? "",
		last_event_age_s: rec.lastEventAt ? Math.round((Date.now() - rec.lastEventAt) / 1000) : null,
		last_error: rec.lastError ?? "",
		exit: rec.exit ?? null,
	};
}

function formatStatus(s: WorkerStatus): string {
	const r = s.running
		? `running task#${s.running.task_id} asset#${s.running.asset_id} ${s.running.target}` +
			` claim=${s.running.round || "-"}` +
			` elapsed=${s.running.elapsed_s ?? "?"}s` +
			` tool_calls=${s.running.tool_calls}/${s.running.tool_budget}` +
			` findings=${s.running.findings_n}`
		: "running -";
	return (
		`worker ${s.worker_id} [${s.state}] pid=${s.pid} alive=${s.alive} pending=${s.pending} round_done=${s.round_done} done=${s.done} failed=${s.failed}\n` +
		`  ${r}\n` +
		`  last_tool=${s.last_tool || "-"} last_event=${s.last_event_age_s ?? "?"}s前` +
		(s.last_summary ? `\n  摘要：${s.last_summary}` : "") +
		(s.last_error ? `\n  最近错误：${s.last_error}` : "")
	);
}

function allStatus(deps: SubagentDeps, workerId?: string): WorkerStatus[] {
	const list = workerId
		? [...workers.values()].filter((r) => r.id === workerId)
		: [...workers.values()].sort((a, b) => a.id.localeCompare(b.id));
	return list.map((r) => workerStatus(deps, r));
}

/** TUI 顶部会话栏数据：worker 槽位 + 最近消息流 */
export function workerSnapshots(): WorkerSnapshot[] {
	return [...workers.values()]
		.sort((a, b) => a.id.localeCompare(b.id))
		.map((rec) => ({
			id: rec.id,
			state: rec.state,
			pid: rec.rpc?.pid ?? -1,
			alive: rec.rpc?.alive ?? false,
			task_id: rec.current?.taskId,
			asset_id: rec.current?.assetId,
			target: rec.current?.target ?? "",
			started_at: rec.current?.startedAt,
			last_summary: rec.lastSummary ?? "",
			last_tool: rec.lastTool ?? "",
			last_error: rec.lastError ?? "",
			stream: rec.stream ? rec.stream.slice(-STREAM_CAP) : [],
		}));
}

/** 用户从 TUI 直接给 running worker 发消息；未运行的 worker 由主代理先领取并派发 */
export async function sendWorkerMessage(workerId: string, message: string): Promise<{ ok: boolean; error?: string }> {
	const rec = workers.get(workerId);
	if (!rec) return { ok: false, error: "worker 不存在" };
	if (!rec.rpc?.alive) {
		return { ok: false, error: "worker 进程未运行；先用 worker_next 领取并由 subagent_dispatch 派发任务单" };
	}
	try {
		await rec.rpc.prompt(message);
		pushStream(rec, "text", message, { user: true });
		return { ok: true };
	} catch (e) {
		return { ok: false, error: (e as Error).message };
	}
}

export function makeSubagentTools(deps: SubagentDeps): ToolDefinition[] {
	ensureExitHook();
	return [
		{
			name: "worker_next",
			label: "主代理领取下一个资产",
			description:
				"主代理原子领取下一个资产（可选 asset_id 定向领取；否则定向 pending 优先，按领取次数少者优先、同序按登记序）。" +
				"只领取，不启动 worker、不操作目标入口；返回 dispatch_id（本任务唯一进程身份，此时没有进程）。" +
				"领取后准备该资产的目标入口与实时地址，生成任务单，再用 subagent_dispatch(dispatch_id, order) 启动 worker。" +
				"启动失败/无名额用 worker_release(dispatch_id) 退回待领。",
			promptSnippet: "worker_next: 主代理领取下一个资产（返回 dispatch_id；不启动进程）",
			parameters: Type.Object({
				asset_id: Type.Optional(Type.Number({ description: "定向领取指定资产；缺省按队列顺序领取" })),
			}),
			async execute(_id, params) {
				const dispatchId = `w${PROCESS_TAG}-${nextWorkerNum++}`;
				const rec: WorkerRecord = { id: dispatchId, state: "claimed", lastEventAt: Date.now() };
				workers.set(dispatchId, rec);
				let claimed: ReturnType<Store["claimWorkerTask"]>;
				try {
					claimed = deps.store.claimWorkerTask(dispatchId, {
						assetId: params.asset_id === undefined ? undefined : Number(params.asset_id),
					});
				} catch (e) {
					workers.delete(dispatchId);
					return {
						content: [{ type: "text", text: `领取任务失败：${(e as Error).message}` }],
						details: {},
						isError: true,
					};
				}
				if (!claimed) {
					workers.delete(dispatchId);
					return {
						content: [
							{ type: "text", text: "暂无可领任务；用 subagent_wait/subagent_status 等资产结束或新登记。" },
						],
						details: { empty: true },
						structuredContent: { empty: true },
					};
				}
				if ("busy" in claimed) {
					const t = claimed.busy;
					workers.delete(dispatchId);
					return {
						content: [
							{
								type: "text",
								text: `dispatch_id ${dispatchId} 已有 running task#${t.id} asset#${t.asset_id} ${targetOf(t)}；先结束或 worker_release。`,
							},
						],
						details: { task: t },
						structuredContent: { task: t },
					};
				}
				const { task, asset } = claimed;
				return {
					content: [
						{
							type: "text",
							text:
								`已领取 task#${task.id} asset#${task.asset_id} ${targetOf(task)}，dispatch_id=${dispatchId}` +
								`（run#${task.run_id}，第 ${task.round} 次领取）。\n` +
								`${claimLines(task, workerBackend(deps), resolveToolBudget(deps.config)).join("\n")}\n` +
								`下一步：准备该资产的目标入口与实时地址，生成任务单；然后用 subagent_dispatch(dispatch_id:"${dispatchId}", order:"<任务单>") 启动 worker。` +
								`启动失败或无名额：worker_release(dispatch_id:"${dispatchId}") 退回待领。\n` +
								`资产信息：${JSON.stringify({ asset_key: task.asset_key, description: task.description, note: task.note, status: task.asset_status })}`,
						},
					],
					details: { dispatch_id: dispatchId, task, asset },
					structuredContent: { dispatch_id: dispatchId, task, asset },
				};
			},
		},
		{
			name: "subagent_dispatch",
			label: "下发任务单并启动 worker",
			description:
				"主代理已用 worker_next 领取任务后，用本工具把主代理生成的任务单注入新 worker 会话并启动进程。" +
				"只做任务单下发与进程启动：不领取资产、不操作目标入口。dispatch_id 必须先由 worker_next 领取 running 任务。",
			promptSnippet: "subagent_dispatch: 用 worker_next 的 dispatch_id 启动一次性 worker 并注入任务单",
			parameters: Type.Object({
				dispatch_id: Type.String({ description: "worker_next 返回的 dispatch_id" }),
				order: Type.String({
					description: "主代理生成的任务单：资产标识、实时地址或地址拉取方式、已打/未达/下一步、结束要求",
				}),
				thinking: Type.Optional(
					Type.Union([Type.Literal("medium"), Type.Literal("max")], {
						description:
							"调度档位，仅 medium/max，缺省 max；首轮 hard/多 flag 题强制 max。两档工具调用预算相同，以任务单注入为准",
					}),
				),
			}),
			async execute(_id, params) {
				const rec = workers.get(String(params.dispatch_id));
				if (!rec) {
					return {
						content: [{ type: "text", text: "dispatch_id 不存在；先 worker_next 领取任务。" }],
						details: {},
						isError: true,
					};
				}
				if (rec.state !== "claimed" && rec.state !== "error") {
					return {
						content: [{ type: "text", text: `dispatch_id ${rec.id} 已启动或已结束（state=${rec.state}）。` }],
						details: {},
						isError: true,
					};
				}
				if (rec.rpc?.alive) {
					return {
						content: [{ type: "text", text: `worker ${rec.id} 进程已在运行；补充指令用 subagent_send。` }],
						details: {},
						isError: true,
					};
				}
				const running = deps.store.getRunningWorkerTask(rec.id);
				if (!running) {
					return {
						content: [
							{
								type: "text",
								text: `dispatch_id ${rec.id} 没有已领取的 running 任务；先 worker_next 领取并生成任务单。`,
							},
						],
						details: {},
						isError: true,
					};
				}
				if (rec.current) {
					return {
						content: [
							{
								type: "text",
								text: `worker ${rec.id} 已有绑定任务 task#${rec.current.taskId}；先结束或 worker_release。`,
							},
						],
						details: {},
						isError: true,
					};
				}
				const order = String(params.order ?? "").trim();
				if (!order) {
					return {
						content: [{ type: "text", text: "任务单为空；order 必须写清资产标识、地址拉取方式与下一步。" }],
						details: {},
						isError: true,
					};
				}
				const requested = typeof params.thinking === "string" ? params.thinking : undefined;
				const picked = effectiveThinkingForTask(running, requested);
				const budget = resolveToolBudget(deps.config);
				try {
					rec.thinking = picked.thinking;
					await startProcess(rec, running, deps);
					markTaskStarted(rec, running);
					await rec.rpc?.prompt(dispatchPreamble(running, order, workerBackend(deps), picked.thinking, budget));
				} catch (e) {
					rec.current = undefined;
					try {
						rec.rpc?.killSync();
					} catch {
						/* ignore */
					}
					rec.rpc = undefined;
					rec.state = "error";
					rec.lastError = (e as Error).message;
					return {
						content: [
							{
								type: "text",
								text: `下发任务单失败：${(e as Error).message}。任务仍为 running；可重试 subagent_dispatch，或用 worker_release 退回待领。`,
							},
						],
						details: {},
						isError: true,
					};
				}
				return {
					content: [
						{
							type: "text",
							text:
								`已启动 worker ${rec.id}（pid=${rec.rpc?.pid ?? -1}）并下发 task#${running.id} asset#${running.asset_id} ${targetOf(running)} 的任务单。` +
								`\nthinking=${picked.thinking}（仅 medium/max），工具调用预算 ${budget.calls} 次（第 ${budget.hardLimit} 次强制关闭）` +
								(picked.reason ? `（${picked.reason}）` : "") +
								`\n${clockLine()}`,
						},
					],
					details: { dispatch_id: rec.id, task_id: running.id, asset_id: running.asset_id },
					structuredContent: { dispatch_id: rec.id, task_id: running.id, asset_id: running.asset_id },
				};
			},
		},
		{
			name: "worker_release",
			label: "退回已领取任务",
			description:
				"把指定 dispatch_id 已领取但尚未完成的任务退回待领（删除 running 绑定行、资产回 queued、领取次数减一）。" +
				"用于启动失败/无名额/任务单未下发；不操作目标入口与目标环境。",
			promptSnippet: "worker_release: 用 dispatch_id 把已领取任务退回待领（启动失败/无名额）",
			parameters: Type.Object({
				dispatch_id: Type.String({ description: "worker_next 返回的 dispatch_id" }),
			}),
			async execute(_id, params) {
				const rec = workers.get(String(params.dispatch_id));
				if (!rec) {
					return {
						content: [{ type: "text", text: "dispatch_id 不存在。" }],
						details: {},
						isError: true,
					};
				}
				if (rec.rpc?.alive) {
					return {
						content: [{ type: "text", text: `worker ${rec.id} 进程仍在运行；先 subagent_kill 或等任务结束。` }],
						details: {},
						isError: true,
					};
				}
				let released: ReturnType<Store["releaseWorkerTask"]>;
				try {
					released = deps.store.releaseWorkerTask(rec.id);
				} catch (e) {
					return {
						content: [{ type: "text", text: `退回失败：${(e as Error).message}` }],
						details: {},
						isError: true,
					};
				}
				if (!released) {
					return {
						content: [{ type: "text", text: `dispatch_id ${rec.id} 没有可退回的 running 任务。` }],
						details: {},
						isError: true,
					};
				}
				rec.current = undefined;
				workers.delete(rec.id);
				return {
					content: [
						{
							type: "text",
							text: `已退回 task#${released.task.id} asset#${released.task.asset_id} ${targetOf(released.task)}（资产回 queued，领取次数-1）。`,
						},
					],
					details: released,
					structuredContent: released,
				};
			},
		},
		{
			name: "subagent_status",
			label: "查看 worker 状态",
			description:
				"查看 worker 状态与进度摘要（不返回原始事件流）：状态、pid、当前资产、领取次数、已运行时长、工具调用次数/预算（预算数字以任务单注入为准）、当前资产 findings 数、pending/round_done/done/failed、最后工具与摘要。" +
				"主代理每分钟轮询用；不要用 bash sleep。",
			promptSnippet: "subagent_status: 查看 worker 当前资产/待领/摘要",
			parameters: Type.Object({
				worker_id: Type.Optional(Type.String({ description: "缺省全部 worker" })),
				run_id: Type.Optional(Type.Number()),
			}),
			async execute(_id, params) {
				reconcileOrphans(deps);
				const statuses = allStatus(deps, params.worker_id ? String(params.worker_id) : undefined);
				if (statuses.length === 0) {
					return {
						content: [
							{
								type: "text",
								text: "当前没有 worker 进程；先 worker_next 领取资产，再用 subagent_dispatch 注入任务单。",
							},
						],
						details: { workers: [] },
						structuredContent: { workers: [] },
					};
				}
				const runId = resolveRun(deps, params.run_id);
				const counts = deps.store.countWorkerTasks();
				const queue = deps.store.countQueueTasks();
				return {
					content: [
						{
							type: "text",
							text:
								`run#${runId} worker_tasks：pending ${counts.pending ?? 0}（待领资产 ${queue}）/ running ${counts.running ?? 0}\n` +
								statuses.map(formatStatus).join("\n\n") +
								`\n${clockLine()}`,
						},
					],
					details: { run_id: runId, counts, workers: statuses },
					structuredContent: { run_id: runId, counts, workers: statuses },
				};
			},
		},
		{
			name: "subagent_wait",
			label: "等待 worker 事件",
			description:
				"等待任一 worker 的任务开始/完成/本轮收尾/失败/退出事件，或超时后返回当前状态。默认 60 秒，最多 60 秒；" +
				"替代 bash sleep 做每分钟轮询。返回自带全部 worker 状态快照与 next_cursor：两次 wait 之间发生的事件不会丢，" +
				"下一轮带 after=next_cursor 即可补读积压；游标过期时返回 reset 并附全量快照。",
			promptSnippet: "subagent_wait: 等待 worker 事件（默认 60s，替代 sleep）",
			parameters: Type.Object({
				wait_s: Type.Optional(Type.Number({ description: "等待秒数，默认 60，最大 60" })),
				worker_id: Type.Optional(Type.String()),
				run_id: Type.Optional(Type.Number()),
				after: Type.Optional(
					Type.Number({
						description:
							"事件游标：上一轮 wait 返回的 next_cursor；带它可先补读两次等待之间积压的事件（无需恰好在线等待），再进入实时等待",
					}),
				),
			}),
			async execute(_id, params) {
				const runId = resolveRun(deps, params.run_id);
				const workerId = params.worker_id ? String(params.worker_id) : undefined;
				const predicate: (ev: LoggedWorkerEvent) => boolean = (ev) =>
					(!workerId || ev.worker_id === workerId) &&
					(ev.run_id === undefined || ev.run_id === runId) &&
					(ev.kind === "task_started" ||
						ev.kind === "task_done" ||
						ev.kind === "task_round_done" ||
						ev.kind === "task_failed" ||
						ev.kind === "worker_exit" ||
						ev.kind === "worker_error");
				const after = params.after === undefined ? undefined : Number(params.after);
				const replayed = replayWorkerEvents(after, predicate);
				let event: LoggedWorkerEvent | null = null;
				let waitMs = 0;
				let requestedWait = 60;
				if (replayed.events.length === 0 && !replayed.reset && workers.size > 0) {
					const rawWait = Number(params.wait_s ?? 60);
					requestedWait = Number.isFinite(rawWait) ? Math.max(rawWait, 0) : 60;
					waitMs = Math.min(requestedWait, 60) * 1000;
					let timer: ReturnType<typeof setTimeout> | undefined;
					event = await new Promise<LoggedWorkerEvent | null>((resolve) => {
						const w = {
							predicate,
							resolve,
							timer: setTimeout(() => {
								dropWaiter(w);
								resolve(null);
							}, waitMs),
						};
						timer = w.timer;
						timer.unref?.();
						registerWaiter(w);
					});
					if (timer) clearTimeout(timer);
				}
				const events = event ? [...replayed.events, event] : replayed.events;
				const statuses = allStatus(deps, workerId);
				const capNote = requestedWait > 60 ? `（wait_s 请求 ${requestedWait}s，上限 60s）` : "";
				const resetNote = replayed.reset ? "游标无效或早于日志起点，已重置为最新（以下为全量状态快照）\n" : "";
				const eventLines = events
					.slice(-8)
					.map(
						(e) =>
							`#${e.seq} ${e.kind} worker=${e.worker_id}` +
							(e.task_id ? ` task#${e.task_id}` : "") +
							(e.asset_id ? ` asset#${e.asset_id}` : "") +
							(e.outcome ? ` outcome=${e.outcome}` : "") +
							(e.summary ? ` 摘要=${String(e.summary).slice(0, 120)}` : ""),
					);
				const moreNote = events.length > 8 ? `…另有 ${events.length - 8} 条早前事件（details.events 全量）\n` : "";
				const head =
					events.length > 0
						? `事件 ×${events.length}：\n${eventLines.join("\n")}${moreNote}`
						: replayed.reset
							? "无积压事件（游标已重置）"
							: workers.size === 0
								? "当前没有 worker 进程；先 worker_next 领取资产，再用 subagent_dispatch 注入任务单。"
								: `等待 ${Math.round(waitMs / 1000)} 秒无新事件，返回当前状态`;
				return {
					content: [
						{
							type: "text",
							text:
								`${resetNote}${head}${capNote}\nnext_cursor=${replayed.nextCursor}（下一轮 wait 带 after=${replayed.nextCursor} 补读积压）\n\n` +
								`${statuses.map(formatStatus).join("\n\n")}\n${clockLine()}`,
						},
					],
					details: { events, next_cursor: replayed.nextCursor, reset: replayed.reset, workers: statuses },
					structuredContent: {
						events,
						next_cursor: replayed.nextCursor,
						reset: replayed.reset,
						workers: statuses,
					},
				};
			},
		},
		{
			name: "subagent_send",
			label: "给 worker 发指令",
			description:
				"给指定 worker 发送一条教练指令（仅限该 worker 有 running 任务时）。" +
				"用于换面、补充目标背景、要求先落库等；指令必须写清下一步、已打路径、未达路径。它只做 running 任务内的补充，不派新任务。",
			promptSnippet: "subagent_send: 给 running 任务发教练指令（下一步/已打/未达）",
			parameters: Type.Object({
				worker_id: Type.String(),
				message: Type.String(),
			}),
			async execute(_id, params) {
				const rec = workers.get(String(params.worker_id));
				if (!rec || !rec.rpc?.alive) {
					return {
						content: [{ type: "text", text: "worker 不存在或已退出" }],
						details: {},
						isError: true,
					};
				}
				const running = deps.store.getRunningWorkerTask(rec.id);
				if (!running) {
					return {
						content: [
							{
								type: "text",
								text: "该 worker 当前没有 running 任务；派活请用 worker_next 领取资产后用 subagent_dispatch 注入任务单。subagent_send 只用于 running 任务内的补充指令。",
							},
						],
						details: {},
						isError: true,
					};
				}
				if (rec.state === "exiting" || rec.state === "exited") {
					return {
						content: [{ type: "text", text: "该 worker 回合已结束、进程正在退出；补充指令不再接收。" }],
						details: {},
						isError: true,
					};
				}
				try {
					await rec.rpc.prompt(String(params.message));
					return {
						content: [{ type: "text", text: `已发送给 worker ${rec.id}（当前状态 ${rec.state}）` }],
						details: { worker_id: rec.id, state: rec.state },
						structuredContent: { worker_id: rec.id, state: rec.state },
					};
				} catch (e) {
					return {
						content: [{ type: "text", text: `发送失败：${(e as Error).message}` }],
						details: {},
						isError: true,
					};
				}
			},
		},
		{
			name: "subagent_kill",
			label: "终止 worker",
			description:
				"终止指定 worker 进程（abort 当前任务 + stdin close，超时 taskkill 杀树）。" +
				"其 running 任务退出时标 failed；未启动进程的 dispatch 直接退回待领。重试用 worker_next 定向领取。",
			promptSnippet: "subagent_kill: 终止 worker 进程（running 任务标 failed）",
			parameters: Type.Object({
				worker_id: Type.String(),
				reason: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				const rec = workers.get(String(params.worker_id));
				if (!rec) {
					return { content: [{ type: "text", text: "worker 不存在" }], details: {}, isError: true };
				}
				const reason = String(params.reason ?? "主代理主动终止");
				if (rec.rpc) {
					try {
						await rec.rpc.stop();
					} catch {
						rec.rpc.killSync();
					}
				} else {
					// 未启动进程的 dispatch：退回待领并移除，避免留下孤儿 running 行
					try {
						deps.store.releaseWorkerTask(rec.id);
					} catch {
						/* db 关闭中；下次 status 对账 */
					}
					workers.delete(rec.id);
				}
				return {
					content: [
						{
							type: "text",
							text: `已终止 ${rec.id}（${reason}）；running 任务退出时标 failed。`,
						},
					],
					details: { worker_id: rec.id },
					structuredContent: { worker_id: rec.id },
				};
			},
		},
	];
}
