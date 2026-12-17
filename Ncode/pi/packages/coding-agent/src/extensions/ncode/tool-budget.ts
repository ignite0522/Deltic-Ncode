/**
 * 每轮 worker 的工具调用预算：calls 次后注入收尾消息，再给 grace 次额度，calls+grace 次强制关闭。
 * 预算与思考档位（medium/max）无关；下一轮在同一工作区 resume 会话。
 */

export const TOOL_CALL_BUDGET = 200;
export const TOOL_CALL_GRACE = 10;
export const TOOL_CALL_HARD_LIMIT = TOOL_CALL_BUDGET + TOOL_CALL_GRACE;

export type WorkerBackend = "pi" | "claude";

export interface ToolBudgetConfig {
	calls?: number;
	grace?: number;
}

export interface ToolBudget {
	calls: number;
	grace: number;
	hardLimit: number;
}

export const DEFAULT_TOOL_BUDGET: ToolBudget = {
	calls: TOOL_CALL_BUDGET,
	grace: TOOL_CALL_GRACE,
	hardLimit: TOOL_CALL_HARD_LIMIT,
};

function budgetInt(value: unknown, fallback: number, min: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(min, Math.floor(value));
}

export function resolveToolBudget(config?: { tool_budget?: ToolBudgetConfig }): ToolBudget {
	const calls = budgetInt(config?.tool_budget?.calls, TOOL_CALL_BUDGET, 1);
	const grace = budgetInt(config?.tool_budget?.grace, TOOL_CALL_GRACE, 0);
	return { calls, grace, hardLimit: calls + grace };
}

export function toolBudgetLine(budget: ToolBudget = DEFAULT_TOOL_BUDGET): string {
	return `工具调用预算：每轮 ${budget.calls} 次（medium/max 相同）；第 ${budget.calls} 次后机制注入收尾消息并给 ${budget.grace} 次额度，第 ${budget.hardLimit} 次强制关闭。下一轮在同一工作区 resume 本会话。`;
}

export function toolWrapUpMessage(backend: WorkerBackend, budget: ToolBudget = DEFAULT_TOOL_BUDGET): string {
	const save =
		backend === "claude"
			? "把结论、证据、已打/未达路径与下一步写入 findings/brief（ncode-memory skill）"
			: "用 findings_add/brief_write 落库";
	const end = backend === "claude" ? "然后用最后一条回复收尾" : "然后 worker_task_done(round_done) 交回队列";
	return `工具调用预算已用满 ${budget.calls} 次：立即停止开新路径，用不超过 ${budget.grace} 次工具调用${save}，${end}。达到第 ${budget.hardLimit} 次工具调用时进程将被强制关闭；下一轮在同一工作区 resume 本会话。`;
}
