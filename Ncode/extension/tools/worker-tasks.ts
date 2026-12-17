/**
 * worker 侧任务工具：worker_task_done（结束当前资产）。
 * 任务单由主代理在启动 worker 会话时直接注入；worker 没有领取/查询队列的工具。
 */

import { Type } from "@sinclair/typebox";
import type { ToolDefinition } from "../pi-types.ts";
import type { Store, WorkerTaskWithAsset } from "../store.ts";
import { resolveToolBudget, toolBudgetLine, type ToolBudget } from "../tool-budget.ts";
import { workerId } from "../worker-scope.ts";

export interface WorkerTaskDeps {
	store: Store;
	appendEntry?: (entry: { customType: string; data?: unknown }) => void;
}

function targetOf(task: { asset_key?: string | null; asset_id?: number | null }): string {
	return task.asset_key || `#${task.asset_id ?? "?"}`;
}

/** 解析 DB 时间：新写入为 SQLite UTC（YYYY-MM-DD HH:MM:SS），兼容 ISO */
function parseDbTime(value: string | null | undefined): number {
	if (!value) return Number.NaN;
	return Date.parse(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
}

/** 展示用时（UTC+8，模型自述与 ⏱ 时钟行对齐）；DB 存储仍为 UTC */
const SH_FULL = new Intl.DateTimeFormat("en-CA", {
	timeZone: "Asia/Shanghai",
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	hour12: false,
});

function fmtShanghai(ms: number): string {
	const parts = SH_FULL.formatToParts(new Date(ms));
	const g = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
	return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}:${g("second")}`;
}

/** 领取信息行：每轮工具调用预算按项目配置解析（缺省 200 次 + 10 次额度），第 2 次起换面 */
export function claimLines(
	task: WorkerTaskWithAsset,
	backend: "pi" | "claude" = "pi",
	budget: ToolBudget = resolveToolBudget(),
): string[] {
	const round = Number(task.round ?? 1);
	const startedMs = parseDbTime(task.started_at);
	const lines = [
		`领取：第 ${round} 次；领取时戳：${Number.isFinite(startedMs) ? fmtShanghai(startedMs) : (task.started_at ?? "-")}（UTC+8）。`,
		toolBudgetLine(budget) +
			(backend === "claude"
				? "收到收尾消息后先落库，再用最后一条回复写结论、已打/未达与下一步。"
				: "收到收尾消息后先 findings_add/brief_write 落库，再用 worker_task_done(round_done) 交回队列。"),
	];
	if (round >= 2) {
		lines.push(
			backend === "claude"
				? "第 2 次起换面：上一轮已打与未达路径见任务单，换入口/手法；入口与实时地址以任务单为准。"
				: "第 2 次起换面：brief_read/findings_query 读上一轮已打与未达路径，换入口/手法；入口与实时地址以任务单为准。",
		);
	}
	return lines;
}

function requireWorker(): { id: string } | { error: string } {
	const id = workerId();
	if (!id) return { error: "worker 环境缺少 NCODE_WORKER_ID；本工具只在 RPC worker 中使用" };
	return { id };
}

export function makeWorkerTaskTools(deps: WorkerTaskDeps): ToolDefinition[] {
	return [
		{
			name: "worker_task_done",
			label: "结束当前资产",
			description:
				"结束当前 running 任务：breached（拿到洞）/ exhausted（穷尽无洞）/ failed（目标不可用等）/ " +
				"round_done（让位/收尾：资产未终结但需交回队列，资产自动回待领，无需主代理重派）。" +
				"本进程只处理一个资产；worker_task_done 交回队列后，用最后一条回复写清已打/未达/下一步并结束回合，机制随后结束本进程。",
			promptSnippet: "worker_task_done: 结束当前资产（breached/exhausted/failed/round_done）",
			parameters: Type.Object({
				outcome: Type.Union([
					Type.Literal("breached"),
					Type.Literal("exhausted"),
					Type.Literal("failed"),
					Type.Literal("round_done"),
				]),
				summary: Type.Optional(
					Type.String({
						description: "格式：结论：…；下一步：…（进事件流供主代理巡检；结论本身务必用 brief_write 落 brief）",
					}),
				),
			}),
			async execute(_id, params) {
				const w = requireWorker();
				if ("error" in w) return { content: [{ type: "text", text: w.error }], details: {}, isError: true };
				const running = deps.store.getRunningWorkerTask(w.id);
				if (!running) {
					return {
						content: [{ type: "text", text: "当前没有 running 任务；等待主代理任务单。" }],
						details: {},
						isError: true,
					};
				}
				const outcome = String(params.outcome) as "breached" | "exhausted" | "failed" | "round_done";
				const summary = String(params.summary ?? "").trim();
				const finished = deps.store.finishWorkerTask(running.id, w.id, outcome, summary);
				if (!finished) {
					return {
						content: [{ type: "text", text: "任务已不在 running 状态（可能已被机制收尾）。" }],
						details: {},
						isError: true,
					};
				}
				const target = targetOf(finished.task);
				deps.appendEntry?.({
					customType: "ncode_worker_task",
					data: {
						event: outcome === "failed" ? "failed" : outcome === "round_done" ? "round_done" : "done",
						worker_id: w.id,
						task_id: finished.task.id,
						asset_id: finished.task.asset_id,
						run_id: finished.task.run_id,
						round: finished.task.round,
						target,
						outcome,
						summary,
						ended_at: new Date().toISOString(),
					},
				});
				return {
					content: [
						{
							type: "text",
							text:
								`task#${finished.task.id} asset#${finished.task.asset_id} ${target} 已结束：${outcome}（资产状态 ${finished.asset.status}）。` +
								"结束当前回合，机制随后结束本进程。",
						},
					],
					details: finished,
					structuredContent: finished,
				};
			},
		},
	];
}
