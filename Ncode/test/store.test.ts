import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../extension/store.ts";

function tmpStore(): { store: Store; dir: string } {
	const dir = mkdtempSync(join(tmpdir(), "ncode-test-"));
	return { store: new Store(dir), dir };
}

function cleanup(store: Store, dir: string): void {
	store.close();
	rmSync(dir, { recursive: true, force: true });
}

test("runs + assets dedup + counts", () => {
	const { store, dir } = tmpStore();
	try {
		const run = store.createRun("test-corp");
		const r1 = store.addAssets(run.id, [
			{ asset_key: "host-1-2-3-4-443", source: "fofa" },
			{ asset_key: "host-1-2-3-4-443", source: "hunter" },
			{ asset_key: "host-a-example-com-80", description: "a.example.com:80", source: "fofa" },
		]);
		assert.equal(r1.added, 2);
		assert.equal(r1.updated, 1);
		assert.equal(r1.skipped, 0);

		assert.equal(store.listAssets(run.id, "discovered").length, 2);
		const counts = store.countByStatus(run.id);
		assert.equal(counts["discovered"], 2);

		// claim 原子性：只更新仍为 queued 的
		store.updateAssets(run.id, { ids: [1] }, { status: "queued" });
		store.updateAssets(run.id, { ids: [1], status: "queued" }, { status: "in_progress" });
		const again = store.updateAssets(run.id, { ids: [1], status: "queued" }, { status: "in_progress" });
		assert.equal(again, 0);
		assert.equal(store.listAssets(run.id, "in_progress").length, 1);
	} finally {
		cleanup(store, dir);
	}
});

test("findings + audit", () => {
	const { store, dir } = tmpStore();
	try {
		const run = store.createRun("r2");
		const assets = store.addAssets(run.id, [{ asset_key: "host-9-9-9-9-8080", source: "quake" }]);
		assert.equal(assets.added, 1);
		const f = store.addFinding(run.id, 1, "vuln", "GitLab CVE-2021-22205 未授权 RCE", "tool_call:abc");
		assert.ok(f.id > 0);
		const list = store.listFindings(run.id, { kind: "vuln" });
		assert.equal(list.length, 1);
		assert.equal(list[0].evidence_ref, "tool_call:abc");
		store.audit("http", "9.9.9.9", "allow", "在范围内");
		assert.ok(true);
	} finally {
		cleanup(store, dir);
	}
});

test("getOrCreateDefaultRun idempotent", () => {
	const { store, dir } = tmpStore();
	try {
		const a = store.getOrCreateDefaultRun();
		const b = store.getOrCreateDefaultRun();
		assert.equal(a, b);
	} finally {
		cleanup(store, dir);
	}
});

