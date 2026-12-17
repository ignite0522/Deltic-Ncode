import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../../src/extensions/ncode/store.ts";

describe("ncode store toolresults audit", () => {
	const dirs: string[] = [];
	const stores: Store[] = [];
	const make = (): Store => {
		const dir = mkdtempSync(join(tmpdir(), "ncode-store-"));
		dirs.push(dir);
		const store = new Store(dir);
		stores.push(store);
		return store;
	};
	afterEach(() => {
		for (const s of stores.splice(0)) s.close();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	it("tags rows by run/worker/asset and serves cursor queries", () => {
		const store = make();
		store.logToolResult({
			ts: "t",
			tool: "assets",
			toolCallId: "c1",
			isError: false,
			input: "{}",
			content: "[]",
			runId: 7,
		});
		store.logToolResult({
			ts: "t",
			tool: "Bash",
			toolCallId: "c2",
			isError: true,
			input: "{}",
			content: "err",
			runId: 7,
			workerId: "w-1",
			assetId: 66,
		});
		store.logToolResult({
			ts: "t",
			tool: "Read",
			toolCallId: "c3",
			isError: false,
			input: "{}",
			content: "ok",
			runId: 7,
			workerId: "w-2",
			assetId: 67,
		});
		// 主代理流只取 worker_id 为空的行
		const run = store.listToolResultsForRun(7, 0);
		expect(run).toMatchObject([{ id: 1, tool: "assets", worker_id: null }]);
		expect(store.listToolResultsForRun(7, 1)).toHaveLength(0);
		// 资产流按 asset_id 过滤，游标 after=id
		const a66 = store.listToolResultsForAsset(66, 0);
		expect(a66).toMatchObject([{ tool: "Bash", worker_id: "w-1", is_error: 1 }]);
		expect(store.listToolResultsForAsset(66, Number(a66[0]!.id))).toHaveLength(0);
		expect(store.listToolResultsForAsset(67, 0)).toMatchObject([{ tool: "Read" }]);
	});
});
