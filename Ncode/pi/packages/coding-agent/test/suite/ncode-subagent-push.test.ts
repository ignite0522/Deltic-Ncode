/**
 * ncode 工具注册隔离：主代理有全局资产/worker 调度工具；RPC worker 只有执行与
 * worker_tasks/worker_next/worker_task_done，且注册 worker 专用压缩接管。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import ncodeFactory from "../../src/extensions/ncode/index.ts";
import type { ExtensionAPI, ToolDefinition } from "../../src/extensions/ncode/pi-types.ts";
import { Store } from "../../src/extensions/ncode/store.ts";

function mockPi(): {
	pi: ExtensionAPI;
	tools: Map<string, ToolDefinition>;
	handlers: Map<string, ((event: never, ctx: never) => unknown)[]>;
} {
	const tools = new Map<string, ToolDefinition>();
	const handlers = new Map<string, ((event: never, ctx: never) => unknown)[]>();
	const pi: ExtensionAPI = {
		registerTool(t) {
			tools.set(t.name, t);
		},
		on(event: string, handler: (e: never, ctx: never) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		appendEntry() {},
	};
	return { pi, tools, handlers };
}

function withProject<T>(fn: (dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), "ncode-tools-"));
	const cwd = process.cwd();
	writeFileSync(join(dir, "scope.json"), JSON.stringify({ allowed_domains: ["*.example.com"] }));
	process.chdir(dir);
	try {
		return fn(dir);
	} finally {
		process.chdir(cwd);
		rmSync(dir, { recursive: true, force: true });
	}
}

async function withProjectAsync<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "ncode-tools-"));
	const cwd = process.cwd();
	writeFileSync(join(dir, "scope.json"), JSON.stringify({ allowed_domains: ["*.example.com"] }));
	process.chdir(dir);
	try {
		return await fn(dir);
	} finally {
		process.chdir(cwd);
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// 扩展的惰性 Store 仍持有 ncode.db（Windows 锁文件），交给系统临时目录清理
		}
	}
}

it("主代理注册全局资产 + RPC worker 调度工具，不注册 worker 私有任务工具", () => {
	withProject(() => {
		const { pi, tools, handlers } = mockPi();
		ncodeFactory(pi);
		for (const name of ["assets_query", "subagent_workers_create", "subagent_assign", "subagent_wait"]) {
			expect(tools.has(name), name).toBe(true);
		}
		expect(tools.has("worker_tasks")).toBe(false);
		expect(tools.has("subagent_spawn")).toBe(false);
		// before_agent_start + tool_call + message_end + tool_result + session_before_compact + webui message_end
		expect(handlers.size).toBe(6);
	});
});

it("RPC worker 只注册执行/任务工具与 worker 压缩接管，不注册全局资产/子代理工具", () => {
	const prev = {
		rpc: process.env.NCODE_RPC_WORKER,
		wid: process.env.NCODE_WORKER_ID,
	};
	process.env.NCODE_RPC_WORKER = "1";
	process.env.NCODE_WORKER_ID = "w-test";
	try {
		withProject(() => {
			const { pi, tools, handlers } = mockPi();
			ncodeFactory(pi);
			for (const name of [
				"http",
				"worker_tasks",
				"worker_next",
				"worker_task_done",
				"findings_add",
				"brief_write",
			]) {
				expect(tools.has(name), name).toBe(true);
			}
			for (const name of [
				"assets_query",
				"assets_add",
				"runs_create",
				"fofa",
				"report",
				"subagent_workers_create",
			]) {
				expect(tools.has(name), name).toBe(false);
			}
			expect(handlers.size).toBe(5);
		});
	} finally {
		if (prev.rpc === undefined) delete process.env.NCODE_RPC_WORKER;
		else process.env.NCODE_RPC_WORKER = prev.rpc;
		if (prev.wid === undefined) delete process.env.NCODE_WORKER_ID;
		else process.env.NCODE_WORKER_ID = prev.wid;
	}
});

it("第 21 次工具调用不阻断，自检快照追加到工具结果", async () => {
	await withProjectAsync(async () => {
		const { pi, handlers } = mockPi();
		ncodeFactory(pi);
		const store = new Store(process.cwd());
		const runId = store.createRun("self-check").id;
		store.addAssets(runId, [{ asset_key: "host-a-1-80" }]);
		store.close();
		const toolCall = handlers.get("tool_call")?.[0] as unknown as (
			event: Record<string, unknown>,
			ctx: Record<string, unknown>,
		) => Promise<{ block?: boolean } | undefined>;
		const toolResult = handlers.get("tool_result")?.[0] as unknown as (
			event: Record<string, unknown>,
			ctx: Record<string, unknown>,
		) => Promise<{ content?: ({ type: string; text?: string } | { type: "image" })[] } | undefined>;
		expect(handlers.get("tool_call")?.length).toBe(1);
		expect(handlers.get("tool_result")?.length).toBe(1);
		for (let i = 1; i <= 21; i++) {
			const result = await toolCall(
				{ type: "tool_call", toolCallId: `c${i}`, toolName: "assets_query", input: {} },
				{},
			);
			expect(result?.block).not.toBe(true);
		}
		const short = await toolResult(
			{
				type: "tool_result",
				toolCallId: "c21",
				toolName: "assets_query",
				input: {},
				content: [{ type: "text", text: "工具结果" }],
				isError: false,
			},
			{},
		);
		expect(short).toBeUndefined();
		const long = await toolResult(
			{
				type: "tool_result",
				toolCallId: "c22",
				toolName: "assets_query",
				input: {},
				content: [{ type: "text", text: "x".repeat(200_000) }],
				isError: false,
			},
			{},
		);
		expect(long?.content?.length).toBe(1);
		expect((long?.content?.[0] as { text: string }).text).toContain("ncode 截断");
	});
});
