/**
 * M3 测试：worker_tasks 队列化（全局队列/轮次原子计数/预算自动写入）+ 资产工具 + worker 写权限隔离。
 * RPC 进程管理（spawn pi --mode rpc）不在此处跑真实进程，由 scripts/rpc-spike.cjs 覆盖。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../extension/store.ts";
import { makeAssetTools } from "../extension/tools/assets.ts";
import { makeCredsTools } from "../extension/tools/creds.ts";
import { makeFindingTools } from "../extension/tools/findings.ts";
import { makeSubagentTools } from "../extension/tools/subagent.ts";
import { makeWorkerTaskTools } from "../extension/tools/worker-tasks.ts";
import { resolveWorkerAsset } from "../extension/worker-scope.ts";
import type { ExtensionContext } from "../extension/pi-types.ts";

const ctx = {} as ExtensionContext;

test("assets_add：asset_key 必填并原地更新", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m3k-"));
	const store = new Store(dir);
	try {
		const runId = store.createRun("t").id;
		const deps = { store, currentRunId: () => runId };
		const tools = makeAssetTools(deps);
		const add = tools.find((t) => t.name === "assets_add")!;

		const missing = await add.execute("t", { assets: [{}] }, undefined, undefined, ctx);
		assert.equal(missing.isError, true);

		const first = await add.execute(
			"t",
			{
				assets: [
					{
						asset_key: "web-a-01",
						description: JSON.stringify({ flag_count: 1, difficulty: 2, total_score: 500, is_completed: false }),
					},
					{
						asset_key: "web-b-01",
						description: JSON.stringify({ flag_count: 3, difficulty: 8, total_score: 300, is_completed: false }),
					},
					{
						asset_key: "web-c-01",
						description: JSON.stringify({ flag_count: 1, difficulty: 1, total_score: 500, is_completed: true }),
					},
				],
			},
			undefined,
			undefined,
			ctx,
		);
		assert.equal((first.structuredContent as { added: number }).added, 3);

		const updatedDesc = JSON.stringify({
			flag_count: 1,
			difficulty: 2,
			total_score: 500,
			is_completed: false,
			marker: "updated",
		});
		const again = await add.execute(
			"t",
			{ assets: [{ asset_key: "web-a-01", description: updatedDesc }] },
			undefined,
			undefined,
			ctx,
		);
		const againSc = again.structuredContent as { added: number; updated: number };
		assert.equal(againSc.added, 0);
		assert.equal(againSc.updated, 1);
		const rows = store.listAssets(runId) as { asset_key: string; description: string }[];
		assert.equal(rows.length, 3);
		const a = rows.find((r) => r.asset_key === "web-a-01")!;
		assert.equal(a.description, updatedDesc);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("assets_update：breached 终态拒绝回退 in_progress（提示 assets_add 用新 asset_key 登记）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m3c-"));
	const store = new Store(dir);
	try {
		const runId = store.createRun("t").id;
		store.addAssets(runId, [{ asset_key: "web-a-09" }]);
		const [aid] = (store.listAssets(runId) as { id: number }[]).map((r) => r.id);
		store.updateAssets(runId, { ids: [aid] }, { status: "breached" });
		const deps = { store, currentRunId: () => runId };
		const [upd] = makeAssetTools(deps).filter((t) => t.name === "assets_update");

		const denied = await upd.execute("t", { ids: [aid], status: "in_progress" }, undefined, undefined, ctx);
		assert.equal(denied.isError, true);
		assert.match((denied.content as { type: string; text: string }[])[0].text, /assets_add/);
		assert.equal((store.listAssets(runId) as { status: string }[])[0].status, "breached");

		const deniedFs = await upd.execute("t", { filter_status: "breached", status: "in_progress" }, undefined, undefined, ctx);
		assert.equal(deniedFs.isError, true);
		const deniedBulk = await upd.execute("t", { status: "exhausted" }, undefined, undefined, ctx);
		assert.equal(deniedBulk.isError, true);
		assert.equal((store.listAssets(runId) as { status: string }[])[0].status, "breached");

		const [add] = makeAssetTools(deps).filter((t) => t.name === "assets_add");
		await add.execute("t", { assets: [{ asset_key: "web-a-10" }] }, undefined, undefined, ctx);
		const rows = store.listAssets(runId) as { id: number; asset_key: string }[];
		assert.equal(rows.length, 2);
		const newId = rows.find((r) => r.asset_key === "web-a-10")!.id;
		await upd.execute("t", { ids: [newId], status: "in_progress" }, undefined, undefined, ctx);
		assert.equal((store.getAssetsByIds([newId])[0] as { status: string }).status, "in_progress");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("worker_tasks：分配/原子领取/单 worker 单 running/完成终态/失败重派", () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m3w-"));
	const store = new Store(dir);
	try {
		const runId = store.createRun("t").id;
		const [a1, a2, a3] = store.addAssets(runId, [
			{ asset_key: "host-10-0-0-1-80" },
			{ asset_key: "host-10-0-0-2-80" },
			{ asset_key: "host-10-0-0-3-80" },
		]).ids;
		const assigned = store.assignWorkerTasks(runId, "w1", [a1, a2]);
		assert.equal(assigned.added, 2);
		assert.equal(store.listWorkerTasks("w1", { states: ["pending"] }).length, 2);

		const c1 = store.claimWorkerTask("w1");
		assert.ok(c1 && "task" in c1);
		assert.equal(c1.task.asset_id, a1);
		assert.equal(c1.task.round, 1, "首次领取后 round=1");
		assert.equal(c1.task.attempt, 1);
		assert.equal(c1.task.timeout_minutes, null, "不写预算列（默认 60 分钟走领取文本）");
		assert.equal(c1.task.pivot_at, null, "不写换面时点");
		assert.equal(c1.task.worker_id, "w1", "领取后归属领取者");
		assert.equal((store.getAssetsByIds([a1])[0] as { status: string }).status, "in_progress");

		const busy = store.claimWorkerTask("w1");
		assert.ok(busy && "busy" in busy, "同一 worker 第二次 claim 必须 busy");
		assert.equal(busy.busy.asset_id, a1);

		const f1 = store.finishWorkerTask(c1.task.id, "w1", "breached");
		assert.equal(String(f1?.asset.status), "breached");
		assert.equal(store.getRunningWorkerTask("w1"), undefined);

		const c2 = store.claimWorkerTask("w1");
		assert.ok(c2 && "task" in c2);
		assert.equal(c2.task.asset_id, a2);
		store.finishWorkerTask(c2.task.id, "w1", "exhausted");
		assert.equal((store.getAssetsByIds([a2])[0] as { status: string }).status, "exhausted");
		// a3 未定向派发但登记即可领取（自动分发）；先打失败为重派场景做铺垫
		const cAuto = store.claimWorkerTask("w1");
		assert.ok(cAuto && "task" in cAuto);
		assert.equal(cAuto.task.asset_id, a3, "无定向行时从待领资产自动分发");
		store.finishWorkerTask(cAuto.task.id, "w1", "failed");
		assert.equal(store.getRunningWorkerTask("w1"), undefined);
		assert.equal(store.claimWorkerTask("w1"), null, "仅剩 failed 资产时不可自动领取");

		// 失败后可定向重派；教练指令随定向行下发
		store.assignWorkerTasks(runId, "w2", [a3], 0, "下一步：测 /admin；已打：/login；未达：/api");
		const c3 = store.claimWorkerTask("w2");
		assert.ok(c3 && "task" in c3);
		assert.match(String(c3.task.coach_note), /下一步：测 \/admin/);
		store.finishWorkerTask(c3.task.id, "w2", "failed", "结论：/login 无弱口令；已打：/login；未达：/admin");
		assert.equal((store.getAssetsByIds([a3])[0] as { status: string }).status, "failed");
		assert.equal(store.getWorkerTaskByAsset(runId, a3), undefined, "收尾即删行");
		assert.deepEqual(store.reassignNeedsGuidance(runId, [a3]), [a3], "failed 资产续派必须带 guidance");
		const again = store.assignWorkerTasks(runId, "w2", [a3], 0, "下一步：换 /admin 弱口令；已打：/login；未达：/admin");
		assert.equal(again.added, 1);
		const c4 = store.claimWorkerTask("w2");
		assert.ok(c4 && "task" in c4);
		assert.equal(c4.task.round, 3, "failed 后再次重派领取次数累计");
		assert.equal(c4.task.pivot_at, null, "不写换面时点");
		assert.match(String(c4.task.coach_note), /换 \/admin/);
		assert.deepEqual(store.reassignNeedsGuidance(runId, [a3]), [], "running 任务不属于续派");

		// round_done：资产回待领、收尾即删行；任何 worker 可再领取，轮次继续累计
		store.finishWorkerTask(c4.task.id, "w2", "round_done", "结论：/admin 需验证码；未达：源码/备份");
		assert.equal((store.getAssetsByIds([a3])[0] as { status: string }).status, "queued");
		assert.equal(store.getWorkerTaskByAsset(runId, a3), undefined, "round_done 行已删");
		const requeued = store.claimWorkerTask("w3");
		assert.ok(requeued && "task" in requeued, "round_done 后任何 worker 可领取");
		assert.equal(requeued.task.asset_id, a3);
		assert.equal(requeued.task.round, 4, "轮次=spawn_count，继续累计");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("worker_tasks：未打资产优先于回队资产（run 47338 直接续派第二轮回归）", () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m3ord-"));
	const store = new Store(dir);
	try {
		const runId = store.createRun("t").id;
		// 全量登记（无需 assign）：硬题在前，未打资产在后
		const [hard, fresh1, fresh2] = store.addAssets(runId, [
			{ asset_key: "host-10-0-7-1-80" },
			{ asset_key: "host-10-0-7-2-80" },
			{ asset_key: "host-10-0-7-3-80" },
		]).ids;
		const c1 = store.claimWorkerTask("w1");
		assert.ok(c1 && "task" in c1);
		assert.equal(c1.task.asset_id, hard, "登记序消费：硬题先被领取");
		store.finishWorkerTask(c1.task.id, "w1", "round_done", "硬题无果");

		// 回归核心：round_done 回队后，新 worker 必须先领未打资产，不得直接续派第二轮
		const c2 = store.claimWorkerTask("w2");
		assert.ok(c2 && "task" in c2);
		assert.equal(c2.task.asset_id, fresh1, "未打资产优先于回队资产");
		const c3 = store.claimWorkerTask("w3");
		assert.ok(c3 && "task" in c3);
		assert.equal(c3.task.asset_id, fresh2);
		store.finishWorkerTask(c2.task.id, "w2", "exhausted");
		store.finishWorkerTask(c3.task.id, "w3", "exhausted");
		// 未打资产全部消费完，回队资产才可被第二轮领取
		const c4 = store.claimWorkerTask("w4");
		assert.ok(c4 && "task" in c4);
		assert.equal(c4.task.asset_id, hard, "仅当无可领新资产时才进第二轮");
		assert.equal(c4.task.round, 2);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("worker_tasks：登记即可领取按序分发，定向派发优先，防同资产并行过热", () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m3q-"));
	const store = new Store(dir);
	try {
		const runId = store.createRun("t").id;
		const [a1, a2, a3] = store.addAssets(runId, [
			{ asset_key: "host-10-0-6-1-80" },
			{ asset_key: "host-10-0-6-2-80" },
			{ asset_key: "host-10-0-6-3-80" },
		]).ids;
		// 全部待领（无需 assign 即可领取）；assign("") 仅把资产标记 queued
		store.assignWorkerTasks(runId, "", [a1, a2, a3]);
		assert.equal(store.countQueueTasks(), 3);

		// worker A 领 a1（登记序第一）
		const c1 = store.claimWorkerTask("wA");
		assert.ok(c1 && "task" in c1);
		assert.equal(c1.task.asset_id, a1);
		// worker B 领 a2
		const c2 = store.claimWorkerTask("wB");
		assert.ok(c2 && "task" in c2);
		assert.equal(c2.task.asset_id, a2);
		// 同资产无第二队列行被领（a1 running 时其重复行不存在——防过热靠同资产 running 检查）
		// 定向派发 a3 给 wC，wC 领自己的定向行而非自动分发
		store.assignWorkerTasks(runId, "wC", [a3], 0, "增派专用");
		const c3 = store.claimWorkerTask("wC");
		assert.ok(c3 && "task" in c3);
		assert.equal(c3.task.asset_id, a3);
		assert.match(String(c3.task.coach_note), /增派专用/);
		// wA 完成 a1 后：a4 同时可自动分发+定向给 wA，定向优先
		store.finishWorkerTask(c1.task.id, "wA", "breached");
		const [a4] = store.addAssets(runId, [{ asset_key: "host-10-0-6-4-80" }]).ids;
		store.assignWorkerTasks(runId, "", [a4]);
		store.assignWorkerTasks(runId, "wA", [a4]);
		const c4 = store.claimWorkerTask("wA");
		assert.ok(c4 && "task" in c4);
		assert.equal(c4.task.worker_id, "wA", "定向行优先于自动分发");

		// 防过热：a4 已有 running worker（wA），in_progress 不被其他 worker 自动领取
		assert.equal(store.claimWorkerTask("wD"), null, "同资产 running 时不再派（防过热）");
		store.finishWorkerTask(c4.task.id, "wA", "round_done", "先收尾让位");
		const c5 = store.claimWorkerTask("wD");
		assert.ok(c5 && "task" in c5);
		assert.equal(c5.task.asset_id, a4, "running 收尾后回待领可再领");
		assert.equal(store.countQueueTasks(), 0, "全部资产已消费/终态");
		assert.equal(store.claimWorkerTask("wE"), null);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("worker_tasks：领取不写预算列与换面时点，领取次数继续累计", () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m3t-"));
	const store = new Store(dir);
	try {
		const runId = store.createRun("timing").id;
		const [a1, a2, a3] = store.addAssets(runId, [
			{ asset_key: "host-10-0-9-1-80" },
			{ asset_key: "host-10-0-9-2-80" },
			{ asset_key: "host-10-0-9-3-80" },
		]).ids;
		store.assignWorkerTasks(runId, "", [a1, a2, a3]);
		const c1 = store.claimWorkerTask("w1");
		assert.ok(c1 && "task" in c1);
		assert.equal(c1.task.round, 1);
		assert.equal(c1.task.timeout_minutes, null);
		assert.ok(c1.task.dispatched_at);
		assert.equal(c1.task.pivot_at, null);
		const c1b = store.claimWorkerTask("w2");
		assert.ok(c1b && "task" in c1b);

		// w1 让位后重领同一资产：领取次数累计，仍不写预算列/换面时点
		store.finishWorkerTask(c1.task.id, "w1", "round_done", "结论：进展慢；未达：/admin");
		store.assignWorkerTasks(runId, "w1", [a1], 0, "换面打后台");
		const c2 = store.claimWorkerTask("w1");
		assert.ok(c2 && "task" in c2);
		assert.equal(c2.task.round, 2, "定向重派后领取次数+1");
		assert.equal(c2.task.timeout_minutes, null);
		assert.equal(c2.task.pivot_at, null);

		// 再让位重领：仍只累计领取次数
		store.finishWorkerTask(c1b.task.id, "w2", "breached");
		const c3 = store.claimWorkerTask("w3");
		assert.ok(c3 && "task" in c3, "a3 队列行被领取");
		assert.equal(c3.task.asset_id, a3);
		store.finishWorkerTask(c3.task.id, "w3", "breached");
		store.finishWorkerTask(c2.task.id, "w1", "round_done", "仍无果");
		store.assignWorkerTasks(runId, "w1", [a1], 0, "再换面");
		const c4 = store.claimWorkerTask("w1");
		assert.ok(c4 && "task" in c4);
		assert.equal(c4.task.round, 3);
		assert.equal(c4.task.timeout_minutes, null);
		assert.equal(c4.task.pivot_at, null);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("worker_tasks：同 worker 重领自己 round_done 的资产不撞唯一约束", () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m3t-"));
	const store = new Store(dir);
	try {
		const runId = store.createRun("reclaim").id;
		const [a1] = store.addAssets(runId, [{ asset_key: "host-10-0-8-1-80" }]).ids;
		store.assignWorkerTasks(runId, "", [a1]);
		const c1 = store.claimWorkerTask("w1");
		assert.ok(c1 && "task" in c1);
		assert.equal(c1.task.round, 1);
		store.finishWorkerTask(c1.task.id, "w1", "round_done", "结论：本轮无果；未达：/admin");

		// round_done 收尾即删行、资产回待领；同一 w1 补员后重领同一资产
		assert.equal(store.listAllWorkerTasks(runId).filter((x) => x.asset_id === a1).length, 0, "收尾行已删");
		assert.equal((store.getAssetsByIds([a1])[0] as { status: string }).status, "queued");
		const c2 = store.claimWorkerTask("w1");
		assert.ok(c2 && "task" in c2, "同 worker 重领成功（历史行已删，不撞唯一约束）");
		assert.equal(c2.task.round, 2, "轮次继续累计");
		const left = store.listAllWorkerTasks(runId).filter((x) => x.asset_id === a1);
		assert.equal(left.length, 1, "重领后只剩一行 running");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("worker_tasks：主进程重启后孤儿 running 任务自动收尾", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m3orphan-"));
	const store = new Store(dir);
	try {
		const runId = store.createRun("t").id;
		const [a1] = store.addAssets(runId, [{ asset_key: "host-10-0-9-1-80" }]).ids;
		store.assignWorkerTasks(runId, "w-old", [a1]);
		const claimed = store.claimWorkerTask("w-old");
		assert.ok(claimed && "task" in claimed);
		assert.ok(store.getRunningWorkerTask("w-old"));

		const tools = makeSubagentTools({ config: {}, scope: {}, store, currentRunId: () => runId });
		const status = tools.find((t) => t.name === "subagent_status");
		assert.ok(status);
		await status.execute("t", {}, undefined, undefined, ctx);

		assert.equal(store.getRunningWorkerTask("w-old"), undefined, "孤儿 running 应被收尾");
		assert.equal((store.getAssetsByIds([a1])[0] as { status: string }).status, "failed", "资产标 failed 等定向重派");
		assert.equal((store.getAssetsByIds([a1])[0] as { status: string }).status, "failed");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("worker_tasks：reassign 只动 pending，不动 running/其他 worker 的任务", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m3r-"));
	const store = new Store(dir);
	try {
		const runId = store.createRun("t").id;
		const [a1, a2, a3] = store.addAssets(runId, [
			{ asset_key: "host-10-0-1-1-80" },
			{ asset_key: "host-10-0-1-2-80" },
			{ asset_key: "host-10-0-1-3-80" },
		]).ids;
		store.assignWorkerTasks(runId, "w1", [a1, a2]);
		store.assignWorkerTasks(runId, "w3", [a3]);
		const c1 = store.claimWorkerTask("w1");
		assert.ok(c1 && "task" in c1);
		assert.equal(c1.task.asset_id, a1);

		const moved = store.reassignWorkerTasks({ fromWorkerId: "w1", toWorkerId: "w2", runId });
		assert.equal(moved.moved, 1);
		assert.equal(store.getWorkerTaskByAsset(runId, a2)?.worker_id, "w2");
		assert.equal(store.getRunningWorkerTask("w1")?.asset_id, a1, "running 不随 reassign 移动");
		assert.equal(store.getWorkerTaskByAsset(runId, a3)?.worker_id, "w3");

		// 只按 asset_ids 也能转；不提供 from/asset_ids 时拒绝
		const movedByIds = store.reassignWorkerTasks({ toWorkerId: "w4", runId, assetIds: [a2, a3] });
		assert.equal(movedByIds.moved, 2);
		assert.equal(store.reassignWorkerTasks({ toWorkerId: "w4", runId }).moved, 0);

		// assets_query 展示任务归属
		const [query] = makeAssetTools({ store, currentRunId: () => runId }).filter((t) => t.name === "assets_query");
		const res = await query.execute("q", { run_id: runId }, undefined, undefined, ctx);
		const text = (res.content as { type: string; text: string }[])[0].text;
		assert.match(text, /worker=w4:pending/);
		assert.match(text, /worker=w1:running/);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("worker 工具：worker_task_done 收尾（breached 终态 + round_done 回队）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m3t-"));
	const store = new Store(dir);
	const oldEnv = { rpc: process.env.NCODE_RPC_WORKER, id: process.env.NCODE_WORKER_ID };
	try {
		const runId = store.createRun("t").id;
		const [a1, a2] = store.addAssets(runId, [
			{ asset_key: "host-10-0-2-1-80" },
			{ asset_key: "host-10-0-2-2-80" },
		]).ids;
		process.env.NCODE_RPC_WORKER = "1";
		process.env.NCODE_WORKER_ID = "w1";
		const entries: { customType: string; data?: unknown }[] = [];
		const [doneTool] = makeWorkerTaskTools({
			store,
			appendEntry: (e) => entries.push(e),
		});

		const claimed1 = store.claimWorkerTask("w1");
		assert.ok(claimed1 && "task" in claimed1);
		const done = await doneTool.execute("d1", { outcome: "breached", summary: "RCE 已验证" }, undefined, undefined, ctx);
		assert.equal(done.isError, undefined);
		assert.equal((store.getAssetsByIds([a1])[0] as { status: string }).status, "breached");
		assert.ok(
			entries.some(
				(e) =>
					e.customType === "ncode_worker_task" &&
					(e.data as { event: string; summary?: string }).event === "done" &&
					(e.data as { summary?: string }).summary === "RCE 已验证",
			),
			"summary 进事件流（结论落 brief 由 worker 负责）",
		);

		const doneAgain = await doneTool.execute("d2", { outcome: "exhausted" }, undefined, undefined, ctx);
		assert.equal(doneAgain.isError, true);

		store.claimWorkerTask("w1");
		const roundDone = await doneTool.execute("d3", { outcome: "round_done", summary: "已打：登录；未达：上传" }, undefined, undefined, ctx);
		assert.equal(roundDone.isError, undefined);
		const a2row = store.getAssetsByIds([a2])[0] as { status: string };
		assert.equal(a2row.status, "queued", "round_done 资产回待领");
	} finally {
		if (oldEnv.rpc === undefined) delete process.env.NCODE_RPC_WORKER;
		else process.env.NCODE_RPC_WORKER = oldEnv.rpc;
		if (oldEnv.id === undefined) delete process.env.NCODE_WORKER_ID;
		else process.env.NCODE_WORKER_ID = oldEnv.id;
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("worker 工具：没有 running 任务时 worker_task_done 报错", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m3n-"));
	const store = new Store(dir);
	const oldEnv = { rpc: process.env.NCODE_RPC_WORKER, id: process.env.NCODE_WORKER_ID };
	try {
		process.env.NCODE_RPC_WORKER = "1";
		process.env.NCODE_WORKER_ID = "w9";
		const [doneTool] = makeWorkerTaskTools({ store });
		const res = await doneTool.execute("n1", { outcome: "breached" }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match((res.content as { type: string; text: string }[])[0].text, /当前没有 running 任务/);
	} finally {
		if (oldEnv.rpc === undefined) delete process.env.NCODE_RPC_WORKER;
		else process.env.NCODE_RPC_WORKER = oldEnv.rpc;
		if (oldEnv.id === undefined) delete process.env.NCODE_WORKER_ID;
		else process.env.NCODE_WORKER_ID = oldEnv.id;
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("worker 失败收尾：failed 后任务不再接受写入", () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m3f-"));
	const store = new Store(dir);
	const oldEnv = { rpc: process.env.NCODE_RPC_WORKER, id: process.env.NCODE_WORKER_ID };
	try {
		const runId = store.createRun("t").id;
		const [a1] = store.addAssets(runId, [{ asset_key: "host-10-0-4-1-80" }]).ids;
		store.assignWorkerTasks(runId, "w1", [a1]);
		const claimed = store.claimWorkerTask("w1");
		assert.ok(claimed && "task" in claimed);

		process.env.NCODE_RPC_WORKER = "1";
		process.env.NCODE_WORKER_ID = "w1";
		assert.equal(resolveWorkerAsset(store, a1).assetId, a1);

		store.finishWorkerTask(claimed.task.id, "w1", "failed");
		assert.match(resolveWorkerAsset(store, a1).error ?? "", /running/);
	} finally {
		if (oldEnv.rpc === undefined) delete process.env.NCODE_RPC_WORKER;
		else process.env.NCODE_RPC_WORKER = oldEnv.rpc;
		if (oldEnv.id === undefined) delete process.env.NCODE_WORKER_ID;
		else process.env.NCODE_WORKER_ID = oldEnv.id;
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("worker 写权限：findings/creds 只能当前资产，不能跨 run", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m3s-"));
	const store = new Store(dir);
	const oldEnv = { rpc: process.env.NCODE_RPC_WORKER, id: process.env.NCODE_WORKER_ID };
	try {
		const runId = store.createRun("t").id;
		const otherRun = store.createRun("other").id;
		const [a1, a2] = store.addAssets(runId, [
			{ asset_key: "host-10-0-3-1-80" },
			{ asset_key: "host-10-0-3-2-80" },
		]).ids;
		store.assignWorkerTasks(runId, "w1", [a1]);
		store.claimWorkerTask("w1");
		process.env.NCODE_RPC_WORKER = "1";
		process.env.NCODE_WORKER_ID = "w1";
		const [fadd, fquery] = makeFindingTools({ store });
		const [cadd, cquery] = makeCredsTools({ store });

		const deniedAsset = await fadd.execute("f1", { asset_id: a2, kind: "fact", detail: "x" }, undefined, undefined, ctx);
		assert.equal(deniedAsset.isError, true);
		const deniedRun = await fadd.execute("f2", { run_id: otherRun, kind: "fact", detail: "x" }, undefined, undefined, ctx);
		assert.equal(deniedRun.isError, true);
		const added = await fadd.execute("f3", { kind: "fact", detail: "当前资产事实" }, undefined, undefined, ctx);
		assert.equal(added.isError, undefined);
		assert.equal((store.listFindings(runId, { assetId: a1 }) as { detail: string }[])[0].detail, "当前资产事实");
		const queried = await fquery.execute("f4", {}, undefined, undefined, ctx);
		assert.match((queried.content as { type: string; text: string }[])[0].text, /当前资产事实/);

		const credDenied = await cadd.execute(
			"c1",
			{ items: [{ secret: "s", asset_id: a2 }] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(credDenied.isError, true);
		const credOk = await cadd.execute("c2", { items: [{ secret: "s", username: "u" }] }, undefined, undefined, ctx);
		assert.equal(credOk.isError, undefined);
		const credRows = store.listCreds(runId, { assetId: a1 }) as { username: string }[];
		assert.equal(credRows[0]?.username, "u");
		const credQuery = await cquery.execute("c3", {}, undefined, undefined, ctx);
		assert.match((credQuery.content as { type: string; text: string }[])[0].text, /u: s/);
	} finally {
		if (oldEnv.rpc === undefined) delete process.env.NCODE_RPC_WORKER;
		else process.env.NCODE_RPC_WORKER = oldEnv.rpc;
		if (oldEnv.id === undefined) delete process.env.NCODE_WORKER_ID;
		else process.env.NCODE_WORKER_ID = oldEnv.id;
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("migrate：老库带 ip/port 列升级后 DROP COLUMN 且数据保留", () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-mig-"));
	const db = new DatabaseSync(join(dir, "ncode.db"));
	db.exec(`
		CREATE TABLE runs (id INTEGER PRIMARY KEY AUTOINCREMENT, target_name TEXT, started_at TEXT DEFAULT CURRENT_TIMESTAMP);
		CREATE TABLE assets (
			id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER NOT NULL,
			asset_key TEXT, ip TEXT, port INTEGER, domain TEXT, host_group TEXT,
			description TEXT, source TEXT, status TEXT DEFAULT 'discovered',
			priority INTEGER DEFAULT 0, tags TEXT, note TEXT, in_scope INTEGER,
			spawn_count INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP
		);
		CREATE TABLE worker_tasks (
			id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER, asset_id INTEGER,
			worker_id TEXT, state TEXT DEFAULT 'pending', priority INTEGER DEFAULT 0,
			round INTEGER DEFAULT 0, timeout_minutes INTEGER, dispatched_at TEXT,
			started_at TEXT, ended_at TEXT, outcome TEXT, summary TEXT,
			coach_note TEXT, pivot_at TEXT, attempt INTEGER DEFAULT 0,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		INSERT INTO runs (target_name) VALUES ('old-run');
		INSERT INTO assets (run_id, asset_key, ip, port, domain, description, status) VALUES
			(1, 'web-a-09', '10.0.162.232', 80, 'a-09', '旧数据', 'in_progress'),
			(1, 'web-a-10', '10.0.162.233', 80, 'a-10', '旧数据2', 'discovered');
		INSERT INTO worker_tasks (run_id, asset_id, worker_id, state, round, attempt) VALUES (1, 1, 'w1', 'pending', 1, 1);
	`);
	db.close();

	const store = new Store(dir);
	try {
		const cols = (
			store as unknown as { db: { prepare: (s: string) => { all: () => { name: string }[] } } }
		).db.prepare("PRAGMA table_info(assets)").all().map((c) => c.name);
		for (const gone of ["ip", "port", "domain", "host_group"]) {
			assert.ok(!cols.includes(gone), `${gone} 列应已删除`);
		}
		assert.ok(cols.includes("asset_key") && cols.includes("description"));
		const rows = store.listAssets(1) as { asset_key: string; status: string }[];
		assert.equal(rows.length, 2);
		assert.equal(rows.find((r) => r.asset_key === "web-a-09")?.status, "in_progress");
		const claimed = store.claimWorkerTask("w1");
		assert.ok(claimed && "task" in claimed && claimed.task.asset_key === "web-a-09");
		const added = store.addAssets(1, [{ asset_key: "web-a-11", description: "新" }]);
		assert.equal(added.added, 1);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
