/**
 * RPC dispatch：worker_next 领取 + subagent_dispatch 启动一次性 worker；任务结束进程退出，不补员。
 * 使用 fake-rpc-worker.cjs，不调用真实模型。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NcodeConfig } from "../extension/config.ts";
import { dispatchPreamble, effectiveThinkingForTask, makeSubagentTools, type SubagentDeps } from "../extension/tools/subagent.ts";
import { claimLines } from "../extension/tools/worker-tasks.ts";
import { toolWrapUpMessage } from "../extension/tool-budget.ts";
import { Store, type WorkerTaskWithAsset } from "../extension/store.ts";
import type { ToolDefinition } from "../extension/pi-types.ts";

const ctx = {} as never;
const fakeWorker = fileURLToPath(new URL("./fixtures/fake-rpc-worker.cjs", import.meta.url));

function pids(file: string): number[] {
	try {
		return readFileSync(file, "utf8")
			.split("\n")
			.filter(Boolean)
			.map(Number);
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

function makeTools(store: Store, runId: number, counter: string): {
	tools: ToolDefinition[];
	byName: (name: string) => ToolDefinition;
} {
	const config: NcodeConfig = { workers: { backend: "pi", command: process.execPath, args: [fakeWorker] } };
	const deps: SubagentDeps = { config, scope: {}, store, currentRunId: () => runId };
	process.env.FAKE_MANUAL = "1";
	process.env.FAKE_COUNTER_FILE = counter;
	const tools = makeSubagentTools(deps);
	const byName = (name: string) => {
		const tool = tools.find((t) => t.name === name);
		assert.ok(tool, `缺少工具 ${name}`);
		return tool;
	};
	return { tools, byName };
}

test("RPC dispatch：一次任务一个进程，结束后退出不补员", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-rpc-dispatch-"));
	const store = new Store(dir);
	const counter = join(dir, "pids.txt");
	const old = { manual: process.env.FAKE_MANUAL, counter: process.env.FAKE_COUNTER_FILE };
	let dispatchId = "";
	try {
		const runId = store.createRun("dispatch").id;
		const [a1] = store.addAssets(runId, [{ asset_key: "host-10-0-7-1-80" }]).ids;
		const { byName } = makeTools(store, runId, counter);

		const next = await byName("worker_next").execute("e1", {}, undefined, undefined, ctx);
		const claimed = next.structuredContent as { dispatch_id: string; task: { id: number; asset_id: number } };
		assert.equal(claimed.task.asset_id, a1);
		dispatchId = claimed.dispatch_id;

		const dispatched = await byName("subagent_dispatch").execute(
			"e2",
			{ dispatch_id: dispatchId, order: "任务单：单资产攻坚；结束前收尾" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(dispatched.isError, undefined);
		await waitFor(() => pids(counter).length >= 1);
		assert.equal(pids(counter).length, 1);

		const status = await byName("subagent_status").execute("e3", { worker_id: dispatchId }, undefined, undefined, ctx);
		const w = (status.structuredContent as { workers: { state: string; running: { task_id: number } | null }[] }).workers[0];
		assert.equal(w.state, "running");
		assert.equal(w.running?.task_id, claimed.task.id);

		const running = store.getRunningWorkerTask(dispatchId);
		assert.ok(running, "dispatch 后应有 running 任务");
		store.finishWorkerTask(running.id, dispatchId, "breached");
		await byName("subagent_kill").execute("e4", { worker_id: dispatchId }, undefined, undefined, ctx);

		await new Promise((r) => setTimeout(r, 800));
		assert.equal(pids(counter).length, 1, "任务结束后不应启动第二个进程");
		const after = await byName("subagent_status").execute("e5", {}, undefined, undefined, ctx);
		assert.equal((after.structuredContent as { workers: unknown[] }).workers.length, 0, "进程退出后不留空闲槽位");
		assert.equal((store.getAssetsByIds([a1])[0] as { status: string }).status, "breached");
	} finally {
		if (old.manual === undefined) delete process.env.FAKE_MANUAL;
		else process.env.FAKE_MANUAL = old.manual;
		if (old.counter === undefined) delete process.env.FAKE_COUNTER_FILE;
		else process.env.FAKE_COUNTER_FILE = old.counter;
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("RPC dispatch：round_done 回队列后自动重领并派发新进程", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-rpc-round-"));
	const store = new Store(dir);
	const counter = join(dir, "pids.txt");
	const old = { manual: process.env.FAKE_MANUAL, counter: process.env.FAKE_COUNTER_FILE };
	const dispatchIds: string[] = [];
	let byNameRef: ((name: string) => ToolDefinition) | undefined;
	try {
		const runId = store.createRun("round").id;
		const [a1] = store.addAssets(runId, [{ asset_key: "host-10-0-9-1-80" }]).ids;
		const { byName } = makeTools(store, runId, counter);
		byNameRef = byName;

		const first = await byName("worker_next").execute("r1", {}, undefined, undefined, ctx);
		const c1 = first.structuredContent as { dispatch_id: string; task: { id: number; round: number } };
		assert.equal(c1.task.round, 1);
		dispatchIds.push(c1.dispatch_id);
		await byName("subagent_dispatch").execute(
			"r2",
			{ dispatch_id: c1.dispatch_id, order: "任务单：第一轮" },
			undefined,
			undefined,
			ctx,
		);
		await waitFor(() => pids(counter).length >= 1);

		const running1 = store.getRunningWorkerTask(c1.dispatch_id);
		assert.ok(running1);
		store.finishWorkerTask(running1.id, c1.dispatch_id, "round_done");
		await byName("subagent_kill").execute("r3", { worker_id: c1.dispatch_id }, undefined, undefined, ctx);
		await new Promise((r) => setTimeout(r, 300));

		// round_done 后资产回 queued（定向领取按设计被禁止），走无参自动排序重领
		const second = await byName("worker_next").execute("r4", {}, undefined, undefined, ctx);
		const c2 = second.structuredContent as { dispatch_id: string; task: { id: number; round: number; asset_id: number } };
		assert.equal(c2.task.asset_id, a1, "round_done 回队列后自动重领到同一资产");
		assert.equal(c2.task.round, 2, "领取次数递增");
		dispatchIds.push(c2.dispatch_id);
		assert.equal((store.getAssetsByIds([a1])[0] as { status: string }).status, "in_progress");

		await byName("subagent_dispatch").execute(
			"r5",
			{ dispatch_id: c2.dispatch_id, order: "任务单：第二轮换面" },
			undefined,
			undefined,
			ctx,
		);
		await waitFor(() => pids(counter).length >= 2);
		const seen = pids(counter);
		assert.equal(seen.length, 2);
		assert.notEqual(seen[0], seen[1], "第二轮必须是新进程");
	} finally {
		for (const id of dispatchIds) {
			try {
				await byNameRef?.("subagent_kill").execute("cleanup", { worker_id: id }, undefined, undefined, ctx);
			} catch {
				/* 清理失败不覆盖断言 */
			}
		}
		if (old.manual === undefined) delete process.env.FAKE_MANUAL;
		else process.env.FAKE_MANUAL = old.manual;
		if (old.counter === undefined) delete process.env.FAKE_COUNTER_FILE;
		else process.env.FAKE_COUNTER_FILE = old.counter;
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("dispatchPreamble：任务单不注入 todo/Workflow 前导，claude 以最后回复收尾", () => {
	const task = { id: 7, asset_id: 9, run_id: 3, round: 1, asset_key: "host-a" } as WorkerTaskWithAsset;
	const claude = dispatchPreamble(task, "任务单正文", "claude");
	assert.doesNotMatch(claude, /ToolSearch/);
	assert.doesNotMatch(claude, /Workflow 编排/);
	assert.match(claude, /最后一条回复/);
	assert.match(claude, /任务单正文/);
	assert.match(claude, /50000\+ POC 知识库/);
	assert.match(claude, /唯一捷径/);
	assert.match(claude, /命中即秒解/);
	assert.match(claude, /全部 POC 尝试失败/);
	assert.match(claude, /ncode-kb/);
	const pi = dispatchPreamble(task, "任务单正文", "pi");
	assert.doesNotMatch(pi, /ToolSearch/);
	assert.doesNotMatch(pi, /Workflow 编排/);
	assert.match(pi, /任务单正文/);
	assert.match(pi, /50000\+ POC 知识库/);
	assert.match(pi, /唯一捷径/);
	assert.match(pi, /命中即秒解/);
	assert.match(pi, /全部 POC 尝试失败/);
	assert.match(pi, /kb_query/);
	assert.doesNotMatch(claimLines(task, "claude").join("\n"), /worker_task_done/);
	assert.match(claimLines(task, "pi").join("\n"), /worker_task_done/);
});

test("调度档位：仅 medium/max 且缺省 max，首轮 hard/多 flag 强制 max", () => {
	const base = { id: 1, asset_id: 2, run_id: 3, round: 1 } as WorkerTaskWithAsset;

	assert.deepEqual(
		effectiveThinkingForTask({ ...base, difficulty: "hard", flag_count: 1 } as WorkerTaskWithAsset, "medium"),
		{ thinking: "max", reason: "首轮 hard/多 flag 题强制 max" },
	);
	assert.equal(
		effectiveThinkingForTask({ ...base, difficulty: "easy", flag_count: 3 } as WorkerTaskWithAsset).thinking,
		"max",
	);
	// 缺省 max：显式 medium 才降档；未知档位归一为 max
	assert.equal(
		effectiveThinkingForTask({ ...base, difficulty: "hard", flag_count: 1, round: 2 } as WorkerTaskWithAsset, "high")
			.thinking,
		"max",
	);
	assert.equal(effectiveThinkingForTask(base).thinking, "max");
	assert.equal(effectiveThinkingForTask(base, "low").thinking, "max");
	assert.equal(effectiveThinkingForTask(base, "xhigh").thinking, "max");
	assert.equal(effectiveThinkingForTask(base, "max").thinking, "max");

	const medium = dispatchPreamble(base, "任务单正文", "claude", "medium");
	assert.match(medium, /调度档位 thinking=medium（仅 medium\/max）/);
	assert.match(medium, /工具调用预算：每轮 200 次/);
	assert.match(medium, /第 210 次强制关闭/);
	assert.doesNotMatch(medium, /解题时限/);
	const max = dispatchPreamble(base, "任务单正文", "pi", "max");
	assert.match(max, /调度档位 thinking=max/);
	assert.match(max, /工作区 resume/);

	assert.match(toolWrapUpMessage("pi"), /findings_add\/brief_write/);
	assert.match(toolWrapUpMessage("pi"), /worker_task_done/);
	assert.match(toolWrapUpMessage("claude"), /ncode-memory/);
	assert.match(toolWrapUpMessage("claude"), /最后一条回复/);
});
