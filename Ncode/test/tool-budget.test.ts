/**
 * 工具调用预算：测试配置 20/2（第 20 次注入收尾、第 22 次强关）；下一轮同一工作区、同一 session 再派发。
 * 假 worker 只发 22 次事件：若代码仍在第 23 次才关，资产不会回 queued，测试会超时失败。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type NcodeConfig, loadConfig } from "../extension/config.ts";
import { makeSubagentTools, type SubagentDeps } from "../extension/tools/subagent.ts";
import { resolveToolBudget, toolBudgetLine, toolWrapUpMessage } from "../extension/tool-budget.ts";
import { Store, type WorkerTaskWithAsset } from "../extension/store.ts";
import type { ToolDefinition } from "../extension/pi-types.ts";

const ctx = {} as never;
const fakeWorker = fileURLToPath(new URL("./fixtures/fake-budget-worker.cjs", import.meta.url));

interface LogEntry {
	event: string;
	pid?: number;
	invocation?: number;
	cwd?: string;
	argv?: string[];
	text?: string;
}

function readLog(file: string): LogEntry[] {
	try {
		return readFileSync(file, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as LogEntry);
	} catch {
		return [];
	}
}

async function waitFor(check: () => boolean, timeoutMs = 8000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`等待超时（${timeoutMs}ms）`);
}

function makeTools(store: Store, runId: number, logFile: string, counterFile: string) {
	const config: NcodeConfig = {
		workers: { backend: "pi", command: process.execPath, args: [fakeWorker] },
		tool_budget: { calls: 20, grace: 2 },
	};
	const deps: SubagentDeps = { config, scope: {}, store, currentRunId: () => runId };
	process.env.FAKE_BUDGET_LOG = logFile;
	process.env.FAKE_COUNTER_FILE = counterFile;
	process.env.FAKE_BUDGET_CALLS = "20";
	process.env.FAKE_BUDGET_GRACE = "2";
	const tools = makeSubagentTools(deps);
	const byName = (name: string) => {
		const tool = tools.find((t) => t.name === name);
		assert.ok(tool, `缺少工具 ${name}`);
		return tool;
	};
	return { byName };
}

test("工具预算：20 收尾、22 强关，下一轮同工作区同 session resume", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-tool-budget-"));
	const store = new Store(dir);
	const logFile = join(dir, "budget.jsonl");
	const counterFile = join(dir, "pids.txt");
	const old = {
		log: process.env.FAKE_BUDGET_LOG,
		counter: process.env.FAKE_COUNTER_FILE,
		calls: process.env.FAKE_BUDGET_CALLS,
		grace: process.env.FAKE_BUDGET_GRACE,
	};
	let byNameRef: ((name: string) => ToolDefinition) | undefined;
	const dispatchIds: string[] = [];
	try {
		const runId = store.createRun("budget").id;
		const [assetId] = store.addAssets(runId, [{ asset_key: "host-budget-1" }]).ids;
		const { byName } = makeTools(store, runId, logFile, counterFile);
		byNameRef = byName;

		const next1 = await byName("worker_next").execute("b1", {}, undefined, undefined, ctx);
		const c1 = next1.structuredContent as { dispatch_id: string; task: WorkerTaskWithAsset };
		assert.equal(c1.task.asset_id, assetId);
		dispatchIds.push(c1.dispatch_id);
		const dispatch1 = await byName("subagent_dispatch").execute(
			"b2",
			{ dispatch_id: c1.dispatch_id, order: "任务单：第一轮，按任务单执行" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(dispatch1.isError, undefined);

		// 22 次后机制必须 closeForBudget：round_done 把资产放回 queued；若仍是 >22 语义会超时
		await waitFor(
			() => (store.getAssetsByIds([assetId])[0] as { status: string } | undefined)?.status === "queued",
			10_000,
		);
		assert.equal(store.getRunningWorkerTask(c1.dispatch_id), undefined, "强关后不应残留 running 行");

		await waitFor(() => readLog(logFile).some((e) => e.event === "wrap_up"), 5000);
		const first = readLog(logFile).find((e) => e.event === "start" && e.invocation === 0);
		assert.ok(first, "第一个 worker 应有启动日志");
		const argv1 = first.argv ?? [];
		const sidAt = argv1.indexOf("--session-id");
		assert.ok(sidAt >= 0, "首轮应下发 --session-id");
		const sessionId = argv1[sidAt + 1];
		assert.match(sessionId, /^[0-9a-f-]{36}$/);
		const thinkingAt = argv1.indexOf("--thinking");
		assert.equal(argv1[thinkingAt + 1], "max", "默认档位应为 max");
		assert.ok(first.cwd?.includes(join("ncode-workspaces", `run-${runId}`, `asset-${assetId}`)));

		const status = await byName("subagent_status").execute("b3", { worker_id: c1.dispatch_id }, undefined, undefined, ctx);
		assert.equal((status.structuredContent as { workers: unknown[] }).workers.length, 0, "强关后 worker 槽位应已移除");

		// 第二轮：同一个资产、同一个工作区、同一个 session id
		const next2 = await byName("worker_next").execute("b4", {}, undefined, undefined, ctx);
		const c2 = next2.structuredContent as { dispatch_id: string; task: WorkerTaskWithAsset };
		assert.equal(c2.task.asset_id, assetId, "应重新领取同一资产");
		assert.equal(c2.task.round, 2, "领取次数递增");
		dispatchIds.push(c2.dispatch_id);
		const dispatch2 = await byName("subagent_dispatch").execute(
			"b5",
			{ dispatch_id: c2.dispatch_id, order: "任务单：第二轮，resume 上一轮" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(dispatch2.isError, undefined);

		await waitFor(() => readLog(logFile).some((e) => e.event === "start" && e.invocation === 1), 5000);
		const second = readLog(logFile).find((e) => e.event === "start" && e.invocation === 1);
		assert.ok(second, "第二轮 worker 应有启动日志");
		assert.equal(second.cwd, first.cwd, "第二轮必须使用同一工作区");
		const argv2 = second.argv ?? [];
		const sidAt2 = argv2.indexOf("--session-id");
		assert.ok(sidAt2 >= 0, "第二轮应下发 --session-id");
		assert.equal(argv2[sidAt2 + 1], sessionId, "第二轮必须 resume 同一会话");
	} finally {
		for (const id of dispatchIds) {
			try {
				await byNameRef?.("subagent_kill").execute("cleanup", { worker_id: id }, undefined, undefined, ctx);
			} catch {
				/* 已强关的 worker 无法再 kill */
			}
		}
		if (old.log === undefined) delete process.env.FAKE_BUDGET_LOG;
		else process.env.FAKE_BUDGET_LOG = old.log;
		if (old.counter === undefined) delete process.env.FAKE_COUNTER_FILE;
		else process.env.FAKE_COUNTER_FILE = old.counter;
		if (old.calls === undefined) delete process.env.FAKE_BUDGET_CALLS;
		else process.env.FAKE_BUDGET_CALLS = old.calls;
		if (old.grace === undefined) delete process.env.FAKE_BUDGET_GRACE;
		else process.env.FAKE_BUDGET_GRACE = old.grace;
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("工具预算配置：默认 200/10，自定义 20/2，grace=0 直接硬关", () => {
	assert.deepEqual(resolveToolBudget(), { calls: 200, grace: 10, hardLimit: 210 });
	assert.deepEqual(resolveToolBudget({ tool_budget: { calls: 20, grace: 2 } }), {
		calls: 20,
		grace: 2,
		hardLimit: 22,
	});
	assert.deepEqual(resolveToolBudget({ tool_budget: { calls: 20, grace: 0 } }), {
		calls: 20,
		grace: 0,
		hardLimit: 20,
	});
	assert.match(toolBudgetLine({ calls: 20, grace: 2, hardLimit: 22 }), /每轮 20 次.*第 22 次强制关闭/);
	assert.match(
		toolWrapUpMessage("pi", { calls: 20, grace: 2, hardLimit: 22 }),
		/已用满 20 次.*达到第 22 次工具调用时进程将被强制关闭/,
	);

	const dir = mkdtempSync(join(tmpdir(), "ncode-budget-config-"));
	try {
		writeFileSync(
			join(dir, "ncode.config.json"),
			JSON.stringify({ tool_budget: { calls: 20, grace: 2 } }),
			"utf8",
		);
		assert.deepEqual(resolveToolBudget(loadConfig(dir)), { calls: 20, grace: 2, hardLimit: 22 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
