/**
 * M4 测试：report 生成 + 压缩检查点 + tool_result 截断。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ncodeExtension from "../extension/index.ts";
import { Store } from "../extension/store.ts";
import { makeReportTool } from "../extension/tools/report.ts";
import { makeCompactHandler, makeWorkerCompactHandler } from "../extension/compact.ts";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../extension/pi-types.ts";

test("report：从 db 生成 markdown 报告", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m4-"));
	const store = new Store(dir);
	try {
		const runId = store.createRun("xx科技有限公司").id;
		store.addAssets(runId, [{ asset_key: "host-oa-xx-com-443", description: "oa.xx.com:443" }]);
		const rows = store.listAssets(runId) as { id: number }[];
		store.updateAssets(runId, { ids: [rows[0].id] }, { status: "breached", priority: 36 });
		store.addFinding(runId, rows[0].id, "弱口令", "admin/admin123 登录成功", "tool_call:abc");
		store.audit("http", "9.9.9.9", "deny", "范围外且无人值守");

		const [report] = [makeReportTool({ store, currentRunId: () => runId })];
		const res = await report.execute("t1", { out: join(dir, "report.md") }, undefined, undefined, {} as ExtensionContext);
		const sc = res.structuredContent as { path: string; findings: number };
		assert.equal(res.isError, undefined);
		assert.equal(sc.findings, 1);
		const content = readFileSync(sc.path, "utf8");
		assert.match(content, /Ncode 渗透测试报告/);
		assert.match(content, /xx科技有限公司/);
		assert.match(content, /弱口令/);
		assert.match(content, /host-oa-xx-com-443/);
		assert.match(content, /范围决策审计/);
		assert.match(content, /tool_call:abc/);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("compact 检查点：有数据接管 / 无数据放行", () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m4c-"));
	const store = new Store(dir);
	try {
		const handler = makeCompactHandler({ store });
		// 无数据 → 放行默认压缩
		assert.equal(handler({ preparation: { firstKeptEntryId: "e1", tokensBefore: 1000 } }), undefined);
		// 有资产 → 检查点
		const runId = store.createRun("t").id;
		store.addAssets(runId, [{ asset_key: "host-1-1-1-1-443" }]);
		const rows = store.listAssets(runId) as { id: number }[];
		store.updateAssets(runId, { ids: [rows[0].id] }, { status: "breached" });
		store.addFinding(runId, rows[0].id, "sqli", "id=1 报错注入", null);
		const result = handler({ preparation: { firstKeptEntryId: "e1", tokensBefore: 1000 } });
		assert.ok(result);
		assert.ok(result.compaction);
		assert.match(result.compaction.summary, /渗透进度检查点/);
		assert.match(result.compaction.summary, /breached/);
		assert.match(result.compaction.summary, /id=1 报错注入/);
		assert.match(result.compaction.summary, /下一步/);
		assert.equal(result.compaction.firstKeptEntryId, "e1");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("worker compact 检查点：只含当前资产，不泄漏全局", () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m4w-"));
	const store = new Store(dir);
	const oldEnv = { rpc: process.env.NCODE_RPC_WORKER, id: process.env.NCODE_WORKER_ID };
	try {
		const runId = store.createRun("t").id;
		const [a1, a2] = store.addAssets(runId, [
			{ asset_key: "host-a-1-80" },
			{ asset_key: "host-a-2-80" },
		]).ids;
		store.assignWorkerTasks(runId, "w1", [a1]);
		const claimed = store.claimWorkerTask("w1");
		assert.ok(claimed && "task" in claimed);
		store.addFinding(runId, a1, "fact", "CURRENT-ASSET-FACT", null);
		store.addFinding(runId, a2, "fact", "OTHER-ASSET-FACT", null);
		process.env.NCODE_RPC_WORKER = "1";
		process.env.NCODE_WORKER_ID = "w1";

		const result = makeWorkerCompactHandler({ store })({
			preparation: { firstKeptEntryId: "e1", tokensBefore: 1000 },
		})?.compaction;
		assert.ok(result);
		assert.match(result.summary, /worker 进度检查点/);
		assert.match(result.summary, /CURRENT-ASSET-FACT/);
		assert.match(result.summary, /a-1/);
		assert.doesNotMatch(result.summary, /OTHER-ASSET-FACT/);
		assert.doesNotMatch(result.summary, /W2-OTHER-PLAN/);
		assert.doesNotMatch(result.summary, /a-2/);
	} finally {
		if (oldEnv.rpc === undefined) delete process.env.NCODE_RPC_WORKER;
		else process.env.NCODE_RPC_WORKER = oldEnv.rpc;
		if (oldEnv.id === undefined) delete process.env.NCODE_WORKER_ID;
		else process.env.NCODE_WORKER_ID = oldEnv.id;
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("工厂注册：tool_result 截断 + session_before_compact 接管", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-m4d-"));
	const oldCwd = process.cwd();
	process.chdir(dir);
	try {
		const tools = new Map<string, ToolDefinition>();
		const handlers: ((e: never, ctx: never) => unknown)[] = [];
		const byEvent = new Map<string, (e: any, ctx: any) => unknown>();
		const pi = {
			registerTool: (t: ToolDefinition) => tools.set(t.name, t),
			on: (event: string, handler: (e: never, ctx: never) => unknown) => {
				handlers.push(handler);
				byEvent.set(event, handler as never);
				return () => {};
			},
			appendEntry() {},
		} as unknown as ExtensionAPI;
		ncodeExtension(pi);

		// handlers: [session_start, before_agent_start, tool_call, tool_result, message_end(webui), session_before_compact, session_start(todo), session_tree(todo)]
		assert.equal(handlers.length, 8, `应有 8 个处理器，实际 ${handlers.length}`);
		const trim = byEvent.get("tool_result") as (e: { content: { type: string; text: string }[] }, ctx: unknown) => unknown;
		const longText = "x".repeat(70 * 1024);
		const trimmed = trim({ content: [{ type: "text", text: longText }] }, {}) as { content: { text: string }[] } | undefined;
		assert.ok(trimmed);
		assert.ok(trimmed.content[0].text.length < 70 * 1024);
		assert.match(trimmed.content[0].text, /ncode 截断/);
		// 每个文本结果都附实测时钟行（时间幻觉锚点，固定UTC+8），短结果也不例外
		const short = trim({ content: [{ type: "text", text: "short" }] }, {}) as { content: { text: string }[] };
		assert.match(short.content[0].text, /^short\n⏱ 现在\(UTC\+8\) \d{2}:\d{2}$/);

		// compact handler 存在（无 db 数据时 undefined）
		const compact = byEvent.get("session_before_compact") as (
			e: { preparation: { firstKeptEntryId: string; tokensBefore: number } },
			ctx: unknown,
		) => unknown;
		assert.equal(compact({ preparation: { firstKeptEntryId: "e", tokensBefore: 1 } }, {}), undefined);
	} finally {
		process.chdir(oldCwd);
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* Windows 下 SQLite 文件锁，留给系统清理 */
		}
	}
});
