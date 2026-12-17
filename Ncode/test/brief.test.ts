/**
 * brief 工具测试：append/replace 落盘 + worker 越权拒绝 + read 单读/列表。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBriefTools, briefPath } from "../extension/tools/brief.ts";
import { Store } from "../extension/store.ts";
import type { ExtensionContext } from "../extension/pi-types.ts";

test("brief：append/replace + worker 当前任务越权 + read", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-brief-"));
	const oldCwd = process.cwd();
	process.chdir(dir);
	const store = new Store(dir);
	try {
		const runId = store.createRun("t").id;
		const [assetA, assetB] = store.addAssets(runId, [
			{ asset_key: "host-10-0-4-1-80" },
			{ asset_key: "host-10-0-4-2-80" },
		]).ids;
		const [writeTool, readTool] = makeBriefTools({ store });

		// append 两次都在
		await writeTool.execute("t", { asset_id: assetA, content: "发现 80 端口 nginx" }, undefined, undefined, {} as ExtensionContext);
		await writeTool.execute("t", { asset_id: assetA, content: "死路：admin 目录 404" }, undefined, undefined, {} as ExtensionContext);
		const text = readFileSync(briefPath(dir, assetA), "utf8");
		assert.match(text, /nginx/);
		assert.match(text, /死路/);

		// replace 整篇重写
		await writeTool.execute("t", { asset_id: assetA, content: "全新过程", mode: "replace" }, undefined, undefined, {} as ExtensionContext);
		assert.equal(readFileSync(briefPath(dir, assetA), "utf8").trim(), "全新过程");

		// read：单读全文 + 列表 + 缺失（主代理）
		const one = await readTool.execute("t", { asset_id: String(assetA) }, undefined, undefined, {} as ExtensionContext);
		assert.match((one.content as { type: string; text: string }[])[0].text, /全新过程/);
		const all = await readTool.execute("t", {}, undefined, undefined, {} as ExtensionContext);
		assert.match((all.content as { type: string; text: string }[])[0].text, new RegExp(`asset-${assetA}\\.md`));
		const none = await readTool.execute("t", { asset_id: "99" }, undefined, undefined, {} as ExtensionContext);
		assert.match((none.content as { type: string; text: string }[])[0].text, /无 brief/);

		// worker：只有当前 running 任务资产可读写；未指定资产时自动限定当前资产
		store.assignWorkerTasks(runId, "w1", [assetA]);
		const claimed = store.claimWorkerTask("w1");
		assert.ok(claimed && "task" in claimed);
		const running = store.getRunningWorkerTask("w1");
		assert.equal(running?.asset_id, assetA);
		process.env.NCODE_RPC_WORKER = "1";
		process.env.NCODE_WORKER_ID = "w1";
		try {
			const denied = await writeTool.execute("t", { asset_id: assetB, content: "x" }, undefined, undefined, {} as ExtensionContext);
			assert.equal(denied.isError, true);
			assert.match((denied.content as { type: string; text: string }[])[0].text, /无权操作资产/);
			const ok = await writeTool.execute("t", { asset_id: assetA, content: "worker 补一段" }, undefined, undefined, {} as ExtensionContext);
			assert.equal(ok.isError, undefined);
			const scoped = await readTool.execute("t", {}, undefined, undefined, {} as ExtensionContext);
			assert.match((scoped.content as { type: string; text: string }[])[0].text, /worker 补一段/);
			const deniedRead = await readTool.execute("t", { asset_id: String(assetB) }, undefined, undefined, {} as ExtensionContext);
			assert.equal(deniedRead.isError, true);
		} finally {
			delete process.env.NCODE_RPC_WORKER;
			delete process.env.NCODE_WORKER_ID;
		}
	} finally {
		store.close();
		process.chdir(oldCwd);
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* Windows 文件锁留给系统清理 */
		}
	}
});
