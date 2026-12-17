/**
 * 后台任务：长扫描（portscan/dirscan）默认后台执行立即返回 job_id，
 * 后台执行，jobs_status 收结果。避免单个长工具阻塞整个 agent 循环。
 * 门禁在 tool_call 提交时照常拦截；任务记录进程内存（随进程生命周期）。
 */

import { Type } from "@sinclair/typebox";
import type { ToolDefinition } from "./pi-types.ts";

export interface JobRecord {
	id: number;
	tool: string;
	label: string;
	startedAt: number;
	finishedAt?: number;
	status: "running" | "done" | "error";
	result?: unknown;
}

const jobs = new Map<number, JobRecord>();
let nextJobId = 1;

/** 提交后台任务并立即返回 job_id */
export function submitJob(tool: string, label: string, fn: () => Promise<unknown>): { job_id: number } {
	const id = nextJobId++;
	const rec: JobRecord = { id, tool, label, startedAt: Date.now(), status: "running" };
	jobs.set(id, rec);
	void (async () => {
		try {
			rec.result = await fn();
		} catch (e) {
			rec.result = {
				content: [{ type: "text", text: `job#${id} 执行失败: ${(e as Error).message}` }],
				details: {},
				isError: true,
			};
		} finally {
			rec.finishedAt = Date.now();
			rec.status = "done";
		}
	})();
	return { job_id: id };
}

/** 等待任务完成；完成返回其 ToolResult，超时/仍在跑返回 undefined */
export async function collectJob(jobId: number, waitMs: number): Promise<unknown | undefined> {
	const rec = jobs.get(jobId);
	if (!rec) return undefined;
	const deadline = Date.now() + waitMs;
	while (rec.status === "running" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
	return rec.status === "running" ? undefined : rec.result;
}

/** 包装扫描工具：默认提交后台任务秒回 job_id；params.wait_ms>0 时原地等待并直接返回结果 */
export function withAsyncJobs(
	def: ToolDefinition,
	labelOf: (params: Record<string, unknown>) => string,
): ToolDefinition {
	const base = def.execute?.bind(def);
	if (!base) return def;
	const wrapped = {
		...def,
		async execute(
			toolCallId: string,
			params: Record<string, unknown>,
			signal?: AbortSignal,
			onUpdate?: unknown,
			ctx?: unknown,
		) {
			const label = labelOf(params);
			const { job_id } = submitJob(def.name, label, () =>
				base(toolCallId, params, signal, onUpdate as (details: unknown) => void, ctx as never),
			);
			const waitMs = Number(params?.wait_ms ?? 0);
			if (waitMs > 0) {
				const result = await collectJob(job_id, waitMs);
				if (result !== undefined) return result;
				return jobReceipt(job_id, def.name, `${label}（wait_ms 超时未完成，稍后 jobs_status ids=${job_id}）`);
			}
			return jobReceipt(job_id, def.name, label);
		},
	};
	return wrapped as ToolDefinition;
}

/** 立即返回给模型的 job 受理回执 */
export function jobReceipt(
	jobId: number,
	tool: string,
	label: string,
): {
	content: { type: string; text: string }[];
	details: Record<string, unknown>;
	structuredContent: Record<string, unknown>;
} {
	return {
		content: [
			{
				type: "text",
				text: `job#${jobId} 已后台启动（${tool} ${label}），期间可继续其他操作；稍后用 jobs_status ids=${jobId} 收结果`,
			},
		],
		details: { job_id: jobId },
		structuredContent: { job_id: jobId, tool, label },
	};
}

export function makeJobsStatusTool(): ToolDefinition {
	return {
		name: "jobs_status",
		label: "后台任务状态",
		description: "查询/收集后台任务结果（async=true 提交的扫描）。ids 缺省=全部；wait_ms>0 时阻塞等待所选任务完成。",
		promptSnippet: "jobs_status: 收取后台扫描任务的结果",
		parameters: Type.Object({
			ids: Type.Optional(Type.String({ description: "job_id 逗号分隔；缺省全部" })),
			wait_ms: Type.Optional(Type.Number({ description: "最长等待毫秒，默认 0（不等待）" })),
		}),
		async execute(_id, params) {
			const wanted = String(params.ids ?? "")
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean)
				.map(Number)
				.filter(Number.isInteger);
			const list = [...jobs.values()].filter((r) => wanted.length === 0 || wanted.includes(r.id));
			// 与 subagent_collect 一致：显式等待也要有上限，模型传超长 wait 会把回合卡死
			const waitMs = Math.min(Math.max(Number(params.wait_ms ?? 0), 0), 120_000);
			const deadline = Date.now() + waitMs;
			while (waitMs > 0 && list.some((r) => r.status === "running") && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 300));
			}
			const lines: string[] = [];
			for (const r of list) {
				const dur = ((r.finishedAt ?? Date.now()) - r.startedAt) / 1000;
				lines.push(`job#${r.id} [${r.tool}] ${r.label} — ${r.status}（${dur.toFixed(0)}s）`);
				if (r.status !== "running") {
					const res = r.result as { content?: { type: string; text: string }[] } | undefined;
					const text = res?.content?.find((c) => c.type === "text")?.text ?? "";
					if (text) lines.push(text.split("\n").slice(0, 40).join("\n"));
				}
			}
			const text = lines.join("\n") || "无后台任务";
			return {
				content: [{ type: "text", text }],
				details: { count: list.length },
				structuredContent: {
					jobs: list.map((r) => ({ id: r.id, tool: r.tool, label: r.label, status: r.status })),
				},
			};
		},
	};
}
