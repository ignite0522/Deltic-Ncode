/**
 * db_status 快照 + compact findings 接管测试。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../extension/store.ts";
import { makeDbStatusTool } from "../extension/tools/dbstatus.ts";
import { makeCompactHandler } from "../extension/compact.ts";

function tmpStore(): { store: Store; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "ncode-db-"));
	const store = new Store(dir);
	return { store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("db_status：表计数 + findings 摘要（纯只读）", async () => {
	const { store, cleanup } = tmpStore();
	try {
		const runId = store.getOrCreateDefaultRun();
		store.addFinding(runId, null, "attempt", "试了 jwt kid 注入，失败", "t1");
		const tool = makeDbStatusTool({ store });
		const r = await (tool.execute as unknown as (id: string, p: never) => Promise<{ content: { text: string }[] }>)("c1", {} as never);
		const t = r.content[0].text;
		assert.match(t, /findings 1/);
		assert.match(t, /jwt kid 注入/);
	} finally {
		cleanup();
	}
});

test("compact 检查点：findings 非空（无资产）也接管", () => {
	const { store, cleanup } = tmpStore();
	try {
		const runId = store.getOrCreateDefaultRun();
		store.addFinding(runId, null, "attempt", "sqlmap 跑完无注入", null);
		const handler = makeCompactHandler({ store });
		const result = handler({ preparation: { firstKeptEntryId: "e1", tokensBefore: 90000 } });
		assert.ok(result, "findings 有数据应接管压缩");
		assert.ok(result.compaction);
		assert.match(result.compaction.summary, /sqlmap 跑完无注入/);
		assert.match(result.compaction.summary, /attempt/);

		const empty = new Store(mkdtempSync(join(tmpdir(), "ncode-empty-")));
		const r2 = makeCompactHandler({ store: empty })({ preparation: { firstKeptEntryId: "e1", tokensBefore: 1 } });
		assert.equal(r2, undefined, "无任何数据走 pi 默认压缩");
		empty.close();
	} finally {
		cleanup();
	}
});
