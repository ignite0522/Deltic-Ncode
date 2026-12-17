import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openDatabase } from "../../src/extensions/ncode/sqlite.ts";
import { Store } from "../../src/extensions/ncode/store.ts";

const dirs: string[] = [];

function makeStore(): Store {
	const dir = mkdtempSync(join(tmpdir(), "ncode-store-"));
	dirs.push(dir);
	return new Store(dir);
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("round_done 保留资产，可用原 asset_id 续派；breached 后不再重派", () => {
	const store = makeStore();
	const runId = store.createRun("t").id;
	const assetId = store.addAssets(runId, [{ asset_key: "host-a-1-8080" }]).ids[0];
	if (!assetId) throw new Error("资产入库失败");

	expect(store.assignWorkerTasks(runId, "w1", [assetId]).added).toBe(1);
	const first = store.claimWorkerTask("w1");
	if (!first || !("task" in first)) throw new Error("首次领取失败");
	expect(first.task.round).toBe(1);
	expect(first.task.timeout_minutes).toBe(10);

	const round = store.finishWorkerTask(first.task.id, "w1", "round_done");
	expect(round?.task.state).toBe("round_done");
	expect(round?.asset.status).toBe("queued");

	// round_done 自动回全局队列；定向重派重置 worker 自己的行
	expect(store.countQueueTasks()).toBe(1);
	const again = store.assignWorkerTasks(runId, "w1", [assetId]);
	expect(again.added).toBe(1);
	expect(again.ids).toEqual([first.task.id]);

	const second = store.claimWorkerTask("w1");
	if (!second || !("task" in second)) throw new Error("续派领取失败");
	expect(second.task.attempt).toBe(2);
	expect(second.task.round).toBe(2);
	store.finishWorkerTask(second.task.id, "w1", "breached");

	const skipped = store.assignWorkerTasks(runId, "w1", [assetId]);
	expect(skipped.added).toBe(0);
	expect(skipped.skipped_reasons[0]?.reason).toContain("已终结");
	store.close();
});

it("同资产增派：running 资产给第二个 worker 插入并行行，资产保持 in_progress", () => {
	const store = makeStore();
	const runId = store.createRun("t").id;
	const assetId = store.addAssets(runId, [{ asset_key: "host-a-1-8080" }]).ids[0];
	if (!assetId) throw new Error("资产入库失败");

	expect(store.assignWorkerTasks(runId, "w1", [assetId]).added).toBe(1);
	const first = store.claimWorkerTask("w1");
	if (!first || !("task" in first)) throw new Error("首次领取失败");

	// running 中的资产给 w2 → 增派（新行），不是转派
	const para = store.assignWorkerTasks(runId, "w2", [assetId]);
	expect(para.added).toBe(1);
	expect(para.ids[0]).not.toBe(first.task.id);
	const second = store.claimWorkerTask("w2");
	if (!second || !("task" in second)) throw new Error("并行领取失败");
	expect(second.task.id).toBe(para.ids[0]);
	expect(store.getAssetsByIds([assetId])[0]?.status).toBe("in_progress");
	store.close();
});

it("round_done 不降级：同资产另一个 worker 还在 running 时保持 in_progress", () => {
	const store = makeStore();
	const runId = store.createRun("t").id;
	const assetId = store.addAssets(runId, [{ asset_key: "host-a-1-8080" }]).ids[0];
	if (!assetId) throw new Error("资产入库失败");

	store.assignWorkerTasks(runId, "w1", [assetId]);
	const t1 = store.claimWorkerTask("w1");
	if (!t1 || !("task" in t1)) throw new Error("领取失败");
	// w1 已 running，w2 派同资产 → 增派并行行
	store.assignWorkerTasks(runId, "w2", [assetId]);
	const t2 = store.claimWorkerTask("w2");
	if (!t2 || !("task" in t2)) throw new Error("领取失败");

	const round = store.finishWorkerTask(t1.task.id, "w1", "round_done");
	expect(round?.task.state).toBe("round_done");
	expect(round?.asset.status).toBe("in_progress");

	// 最后一个 running 收尾才回 queued
	const last = store.finishWorkerTask(t2.task.id, "w2", "round_done");
	expect(last?.asset.status).toBe("queued");
	store.close();
});

it("对 pending/failed 资产派新 worker 是转派（改归属），不产生新行", () => {
	const store = makeStore();
	const runId = store.createRun("t").id;
	const assetId = store.addAssets(runId, [{ asset_key: "host-a-1-8080" }]).ids[0];
	if (!assetId) throw new Error("资产入库失败");

	store.assignWorkerTasks(runId, "w1", [assetId]);
	const t = store.claimWorkerTask("w1");
	if (!t || !("task" in t)) throw new Error("领取失败");
	store.finishWorkerTask(t.task.id, "w1", "failed", "容器不可达");

	// w2 接手 → 转派原行
	const take = store.assignWorkerTasks(runId, "w2", [assetId]);
	expect(take.added).toBe(1);
	expect(take.ids).toEqual([t.task.id]);
	const claim = store.claimWorkerTask("w2");
	if (!claim || !("task" in claim)) throw new Error("转派后领取失败");
	expect(claim.task.attempt).toBe(2);
	store.close();
});

it("reassign 到已拥有该资产行的 worker 时合并（删来源行）", () => {
	const store = makeStore();
	const runId = store.createRun("t").id;
	const assetId = store.addAssets(runId, [{ asset_key: "host-a-1-8080" }]).ids[0];
	if (!assetId) throw new Error("资产入库失败");

	store.assignWorkerTasks(runId, "w1", [assetId]);
	const t1 = store.claimWorkerTask("w1");
	if (!t1 || !("task" in t1)) throw new Error("领取失败");
	store.assignWorkerTasks(runId, "w2", [assetId]);
	const t2 = store.claimWorkerTask("w2");
	if (!t2 || !("task" in t2)) throw new Error("领取失败");

	// w1 本轮收尾后重派成 pending，再整体转给已持有 running 行的 w2
	// round_done 同时自动回了一个 '' 队列行；reassign 只转定向行，队列行留在队列
	store.finishWorkerTask(t1.task.id, "w1", "round_done");
	store.assignWorkerTasks(runId, "w1", [assetId]);
	const r = store.reassignWorkerTasks({ fromWorkerId: "w1", toWorkerId: "w2", runId });
	expect(r.moved).toBe(1);
	expect(r.moved_ids).toEqual([assetId]);
	const rows = store.listAllWorkerTasks(runId).filter((x) => x.asset_id === assetId);
	expect(rows).toHaveLength(2);
	expect(rows.find((x) => x.worker_id === "w2")?.state).toBe("running");
	expect(rows.some((x) => x.worker_id === "")).toBe(true);
	store.close();
});

it("旧库迁移：13 列老 schema（summary/coach_note 由 ALTER 追加在末尾）按列名拷贝，数据不丢不串", () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-mig-"));
	dirs.push(dir);
	// 复刻 2026-10 之前的真实表形状：无 summary/coach_note，旧 UNIQUE(run_id, asset_id)
	const raw = openDatabase(join(dir, "ncode.db"));
	raw.exec(`
CREATE TABLE worker_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  asset_id INTEGER NOT NULL,
  worker_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  priority INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 0,
  timeout_minutes INTEGER,
  started_at TEXT,
  ended_at TEXT,
  outcome TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(run_id, asset_id)
);
INSERT INTO worker_tasks (run_id, asset_id, worker_id, state, priority, attempt, created_at, updated_at)
VALUES (1, 11, 'w1', 'round_done', 5, 2, '2026-01-01 00:00:00', '2026-01-02 00:00:00'),
       (1, 12, 'w2', 'running', 0, 1, '2026-01-03 00:00:00', '2026-01-04 00:00:00');
`);
	raw.close();

	const store = new Store(dir); // 构造即迁移
	store.close();

	const check = openDatabase(join(dir, "ncode.db"));
	const rows = check.prepare("SELECT * FROM worker_tasks ORDER BY id").all() as Record<string, unknown>[];
	expect(rows).toHaveLength(2);
	expect(rows[0].worker_id).toBe("w1");
	expect(rows[0].priority).toBe(5);
	expect(rows[0].attempt).toBe(2);
	expect(rows[0].summary).toBeNull();
	expect(rows[0].coach_note).toBeNull();
	expect(rows[0].created_at).toBe("2026-01-01 00:00:00");
	expect(rows[0].updated_at).toBe("2026-01-02 00:00:00");
	const sql = (
		check.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'worker_tasks'").get() as {
			sql: string;
		}
	).sql;
	expect(sql).toContain("UNIQUE(run_id, asset_id, worker_id)");
	const leftover = check
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'worker_tasks_mig'")
		.get();
	expect(leftover).toBeUndefined();
	check.close();
});
