import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureWorkerWorkspace, readWorkerSession, WORKSPACE_ROOT } from "../extension/workspace.ts";
import type { WorkerTaskWithAsset } from "../extension/store.ts";

function task(id: number, assetId = 2, runId = 3): WorkerTaskWithAsset {
	return { id, asset_id: assetId, run_id: runId } as WorkerTaskWithAsset;
}

test("workspace：每资产独立目录，跨轮 resume 同一 session，并行走 lane", () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-ws-"));
	try {
		const first = ensureWorkerWorkspace({ projectDir: dir, task: task(11), parallel: false, backend: "pi" });
		assert.equal(first.dir, join(dir, WORKSPACE_ROOT, "run-3", "asset-2"));
		assert.ok(first.resume, "pi 首轮生成 session id");
		assert.equal(readWorkerSession(first.dir), first.resume);

		// 下一轮同资产：同一工作区、同一 session
		const second = ensureWorkerWorkspace({ projectDir: dir, task: task(12), parallel: false, backend: "pi" });
		assert.equal(second.dir, first.dir);
		assert.equal(second.resume, first.resume);

		// claude 首轮不预生成：等 system init 回传后落盘
		const claude = ensureWorkerWorkspace({ projectDir: dir, task: task(13, 5), parallel: false, backend: "claude" });
		assert.equal(claude.resume, undefined);

		// 同资产并行增派：独立 lane，不 resume 主工作区会话
		const lane = ensureWorkerWorkspace({ projectDir: dir, task: task(14), parallel: true, backend: "pi" });
		assert.equal(lane.dir, join(first.dir, "lane-14"));
		assert.equal(lane.resume, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
