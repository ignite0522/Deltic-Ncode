/**
 * 事件游标：两次 wait 之间发生的事件不丢——wait(after=cursor) 先补读积压再等待；
 * 游标过期/超前回 reset + 全量快照语义。单元级测 worker-events 模块，集成级用假 worker
 * 走真实 worker_next→dispatch→exit 流程后带游标补读。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitWorkerEvent, replayWorkerEvents } from "../extension/tools/worker-events.ts";
import { makeSubagentTools, type SubagentDeps } from "../extension/tools/subagent.ts";
import { Store, type WorkerTaskWithAsset } from "../extension/store.ts";
import type { ToolDefinition } from "../extension/pi-types.ts";

const ctx = {} as never;
const fakeExitWorker = fileURLToPath(new URL("./fixtures/fake-exit-worker.cjs", import.meta.url));

function ev(kind: "task_started" | "worker_exit") {
	return { kind, worker_id: "w-test", run_id: 1, task_id: 1, asset_id: 1, at: Date.now() };
}

test("unit: 日志补读、过滤与 reset 语义", () => {
	emitWorkerEvent(ev("task_started"));
	const started = emitWorkerEvent(ev("worker_exit"));
	const r1 = replayWorkerEvents(0, () => true);
	assert.equal(r1.reset, false);
	assert.ok(r1.events.length >= 2);
	assert.equal(r1.nextCursor, started.seq);
	const r2 = replayWorkerEvents(started.seq, () => true);
	assert.equal(r2.events.length, 0);
	assert.equal(r2.reset, false);
	const r3 = replayWorkerEvents(started.seq + 5, () => true);
	assert.equal(r3.reset, true);
	for (let i = 0; i < 300; i++) emitWorkerEvent(ev("task_started"));
	const r4 = replayWorkerEvents(0, () => true);
	assert.equal(r4.reset, true);
	const r5 = replayWorkerEvents(undefined, () => true);
	assert.equal(r5.events.length, 0);
});

test("integration: 无人等待时的退出事件可经 after 游标补读", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-cursor-"));
	const store = new Store(dir);
	const deps: SubagentDeps = {
		config: { workers: { backend: "pi", command: process.execPath, args: [fakeExitWorker] } },
		scope: {},
		store,
		currentRunId: () => runId,
	};
	const tools = makeSubagentTools(deps);
	const byName = (name: string) => {
		const tool = tools.find((t) => t.name === name);
		assert.ok(tool, `缺少工具 ${name}`);
		return tool;
	};
	const runTool = async (name: string, args: Record<string, unknown>) =>
		(await byName(name).execute("t", args, undefined, undefined, ctx)) as unknown as {
			structuredContent: Record<string, unknown>;
			content: { text?: string }[];
		};
	const runId = store.createRun("cursor").id;
	const [assetId] = store.addAssets(runId, [{ asset_key: "host-cursor-1" }]).ids;
	// 基线游标：本测试进程内日志可能已被单元测试推进，不能用 0
	const baselineCursor = replayWorkerEvents(undefined, () => true).nextCursor;

	try {
		const next = await runTool("worker_next", {});
		const claim = next.structuredContent as { dispatch_id: string; task: WorkerTaskWithAsset };
		assert.ok(claim.dispatch_id);
		const dispatch = await runTool("subagent_dispatch", {
			dispatch_id: claim.dispatch_id,
			order: "【资产】测试\n【地址】实时拉取\n【已验证事实】无（首次领取）\n【结束】完成后收尾",
		});
		assert.equal(dispatch.content.length > 0, true);

		// 等 fake worker 退出（task_started / worker_exit 均在主代理两次工具调用之间发出，无人等待）：
		// 退出后 running 任务行释放（回 queued 或 failed）
		const deadline = Date.now() + 20_000;
		let exited = false;
		while (Date.now() < deadline) {
			if (store.getRunningWorkerTask(claim.dispatch_id) === undefined) {
				exited = true;
				break;
			}
			await new Promise((r) => setTimeout(r, 200));
		}
		assert.ok(exited, "fake worker 应已退出（running 行应释放）");

		// 带 after=0 补读：应立即返回 task_started 与 worker_exit，不进入实时等待
		const t0 = Date.now();
		const wait = await runTool("subagent_wait", { wait_s: 10, after: baselineCursor });
		const kinds = (wait.structuredContent.events as { kind: string }[]).map((e) => e.kind);
		assert.ok(kinds.includes("task_started"), `应补读 task_started，实得 ${kinds.join(",")}`);
		assert.ok(kinds.includes("worker_exit"), `应补读 worker_exit，实得 ${kinds.join(",")}`);
		assert.ok(Date.now() - t0 < 5000, "有积压时不应实时等待");
		assert.equal(wait.structuredContent.reset, false);
		assert.ok(typeof wait.structuredContent.next_cursor === "number");

		// 超前游标 → reset
		const wait2 = await runTool("subagent_wait", { wait_s: 1, after: 999_999 });
		assert.equal(wait2.structuredContent.reset, true);
	} finally {
		try {
			store.close();
		} catch {
			/* db 已关 */
		}
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* Windows 句柄延迟释放，残留临时目录无害 */
		}
	}
});
