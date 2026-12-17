/**
 * 冒烟测试：mock ExtensionAPI 加载完整扩展，验证工具注册 + 门禁拦截。
 * 不需要真实 pi 进程。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ncodeExtension from "../extension/index.ts";
import { loadProjectScope } from "../extension/config.ts";
import { Store } from "../extension/store.ts";
import { makeGateHandler } from "../extension/gate.ts";
import { claudeGateTool } from "../extension/tools/subagent.ts";
import { makeHttpTool } from "../extension/tools/http.ts";
import type { ExtensionAPI, ToolCallEvent, ToolDefinition } from "../extension/pi-types.ts";

function mockPi(): {
	pi: ExtensionAPI;
	tools: Map<string, ToolDefinition>;
	handlers: ((e: ToolCallEvent, ctx: any) => any)[];
	byEvent: Map<string, (e: any, ctx: any) => any>;
} {
	const tools = new Map<string, ToolDefinition>();
	const handlers: ((e: ToolCallEvent, ctx: any) => any)[] = [];
	const byEvent = new Map<string, (e: any, ctx: any) => any>();
	const pi: ExtensionAPI = {
		registerTool(t) {
			tools.set(t.name, t);
		},
		on(event: string, handler: (e: never, ctx: never) => unknown) {
			handlers.push(handler as never);
			byEvent.set(event, handler as never);
			return () => {};
		},
		appendEntry() {},
	};
	return { pi, tools, handlers, byEvent };
}

function setupProject(): string {
	const dir = mkdtempSync(join(tmpdir(), "ncode-e2e-"));
	writeFileSync(
		join(dir, "scope.json"),
		JSON.stringify({ allowed_domains: ["*.example.com"], allowed_cidrs: ["203.0.113.0/24"], blocked: ["*.gov.cn"] }),
	);
	return dir;
}

test("扩展注册全部工具 + 门禁按 scope 拦截", async () => {
	const dir = setupProject();
	const cwd = process.cwd();
	const prevProfile = process.env.NCODE_PROMPT_PROFILE;
	process.chdir(dir);
	// 实战 profile：保留人工确认/无人值守拒绝路径
	process.env.NCODE_PROMPT_PROFILE = "real";
	try {
		const { pi, tools, handlers, byEvent } = mockPi();
		ncodeExtension(pi);

		for (const expected of ["http", "fofa", "hunter", "quake", "runs_create", "assets_add", "assets_query", "assets_update", "findings_add", "findings_query", "kb_query", "worker_next", "subagent_dispatch", "worker_release", "subagent_wait"]) {
			assert.ok(tools.has(expected), `缺少工具 ${expected}`);
		}
		assert.equal(tools.has("worker_tasks"), false, "主代理不应注册 worker 私有任务工具");
		assert.equal(tools.has("subagent_workers_create"), false, "旧槽位工具已移除");
		assert.equal(tools.has("subagent_spawn"), false, "旧逐资产派发工具已移除");
		assert.equal(handlers.length, 8, "应有 session_start/before_agent_start/tool_call/tool_result/message_end(webui)/session_before_compact + todo 的 session_start/session_tree 八个处理器");

		// before_agent_start 处理器应把系统提示词替换为渗透身份
		const promptEvent = { type: "before_agent_start", systemPromptOptions: {} } as never;
		await byEvent.get("before_agent_start")!(promptEvent, {});
		const opts = (promptEvent as { systemPromptOptions: { customPrompt?: string } }).systemPromptOptions;
		assert.match(opts.customPrompt ?? "", /授权(实战|测评)?渗透.*(执行者|调度员)/);

		const gate = byEvent.get("tool_call")!;

		// blocked 域名 → 拦截
		const blocked = await gate({ type: "tool_call", toolCallId: "1", toolName: "http", input: { url: "https://www.gov.cn/" } }, {});
		assert.equal(blocked?.block, true);

		// 范围内 → 放行
		const allowed = await gate({ type: "tool_call", toolCallId: "2", toolName: "http", input: { url: "https://app.example.com/x" } }, {});
		assert.equal(allowed, undefined);

		// 范围外 + 无人值守 → 拒绝
		const denied = await gate({ type: "tool_call", toolCallId: "3", toolName: "http", input: { url: "https://8.8.8.8/" } }, {});
		assert.equal(denied?.block, true);
		assert.match(denied?.reason ?? "", /无人值守/);

		// 范围外 + 有确认 UI 且拒绝
		const ui = { confirm: async () => false };
		const denied2 = await gate({ type: "tool_call", toolCallId: "4", toolName: "http", input: { url: "https://9.9.9.9/" } }, { ui });
		assert.equal(denied2?.block, true);

		// 确认后 → 会话内放行
		const uiOk = { confirm: async () => true };
		const pass1 = await gate({ type: "tool_call", toolCallId: "5", toolName: "http", input: { url: "https://9.9.9.9/" } }, { ui: uiOk });
		assert.equal(pass1, undefined);
		const pass2 = await gate({ type: "tool_call", toolCallId: "6", toolName: "http", input: { url: "https://9.9.9.9/other" } }, {});
		assert.equal(pass2, undefined, "会话内放行缓存应生效");

		// bash 含 blocked 模式 → 拦截
		const bashBlocked = await gate({ type: "tool_call", toolCallId: "7", toolName: "bash", input: { command: "curl http://www.gov.cn" } }, {});
		assert.equal(bashBlocked?.block, true);

		// dirscan 的目标参数是单数 target，门禁必须同样校验（漏取 target 曾导致范围门整体绕过）
		const dirscanBlocked = await gate({ type: "tool_call", toolCallId: "8", toolName: "dirscan", input: { target: "http://www.gov.cn/" } }, {});
		assert.equal(dirscanBlocked?.block, true);
		const dirscanAllowed = await gate({ type: "tool_call", toolCallId: "9", toolName: "dirscan", input: { target: "https://app.example.com/" } }, {});
		assert.equal(dirscanAllowed, undefined);

		// 硬底线：gov.cn/edu.cn/mil 永久禁止，独立于 scope.json——即使人工确认放行也必须拒绝
		const alwaysYes = { confirm: async () => true };
		const hardEdu = await gate({ type: "tool_call", toolCallId: "10", toolName: "http", input: { url: "https://portal.edu.cn/" } }, { ui: alwaysYes });
		assert.equal(hardEdu?.block, true);
		assert.match(hardEdu?.reason ?? "", /永久排除/);
		const hardMil = await gate({ type: "tool_call", toolCallId: "11", toolName: "tcp", input: { host: "mail.example.mil", port: 443 } }, { ui: alwaysYes });
		assert.equal(hardMil?.block, true);
		assert.match(hardMil?.reason ?? "", /永久排除/);
		const privateOk = await gate({ type: "tool_call", toolCallId: "12", toolName: "tcp", input: { host: "10.1.2.3", port: 22 } }, {});
		assert.equal(privateOk?.block, true, "私网目标不再代码级默认放行——需在 scope.json 显式授权");
	} finally {
		if (prevProfile === undefined) delete process.env.NCODE_PROMPT_PROFILE;
		else process.env.NCODE_PROMPT_PROFILE = prevProfile;
		process.chdir(cwd);
		// 不 rmSync：extension 内 Store 持有 db 句柄，Windows 上无法删除打开的文件；留给系统清临时目录
	}
});

test("跑分模式：主代理门禁无任何审批，硬底线仍拦截", async () => {
	const dir = setupProject();
	const cwd = process.cwd();
	const prevProfile = process.env.NCODE_PROMPT_PROFILE;
	process.chdir(dir);
	process.env.NCODE_PROMPT_PROFILE = "benchmark";
	try {
		const { pi, byEvent } = mockPi();
		ncodeExtension(pi);
		const gate = byEvent.get("tool_call")!;
		const out = await gate(
			{ type: "tool_call", toolCallId: "b1", toolName: "http", input: { url: "https://8.8.8.8/" } },
			{},
		);
		assert.equal(out, undefined, "跑分模式范围外直接放行，不弹确认");
		const uiNo = await gate(
			{ type: "tool_call", toolCallId: "b2", toolName: "http", input: { url: "https://9.9.9.9/" } },
			{ ui: { confirm: async () => false } },
		);
		assert.equal(uiNo, undefined, "跑分模式即使 UI 拒绝也放行（无任何审批）");
		const hard = await gate(
			{ type: "tool_call", toolCallId: "b3", toolName: "http", input: { url: "https://www.gov.cn/" } },
			{},
		);
		assert.equal(hard?.block, true, "硬底线不受免审批影响");
	} finally {
		if (prevProfile === undefined) delete process.env.NCODE_PROMPT_PROFILE;
		else process.env.NCODE_PROMPT_PROFILE = prevProfile;
		process.chdir(cwd);
	}
});

const gateCall = (gate: (e: ToolCallEvent, ctx: never) => unknown, id: string, url: string) =>
	gate({ type: "tool_call", toolCallId: id, toolName: "http", input: { url } }, {} as never);

test("门禁：并发确认串行化（pi 对话框同一时刻只能有一个，被顶掉的会永久 pending）", async () => {
	const dir = setupProject();
	const cwd = process.cwd();
	process.chdir(dir);
	const store = new Store(dir);
	try {
		let active = 0;
		let maxActive = 0;
		const gate = makeGateHandler({
			scope: loadProjectScope(dir),
			store,
			confirm: async () => {
				active++;
				maxActive = Math.max(maxActive, active);
				await new Promise((r) => setTimeout(r, 20));
				active--;
				return true;
			},
		});
		await Promise.all([gateCall(gate, "a", "http://192.0.2.11/"), gateCall(gate, "b", "http://192.0.2.12/"), gateCall(gate, "c", "http://192.0.2.13/")]);
		assert.equal(maxActive, 1, "确认必须逐个弹出");
	} finally {
		store.close();
		process.chdir(cwd);
	}
});

test("门禁：同目标在确认队列里已被放行时不再重复弹窗", async () => {
	const dir = setupProject();
	const cwd = process.cwd();
	process.chdir(dir);
	const store = new Store(dir);
	try {
		let calls = 0;
		const gate = makeGateHandler({
			scope: loadProjectScope(dir),
			store,
			confirm: async () => {
				calls++;
				await new Promise((r) => setTimeout(r, 20));
				return true;
			},
		});
		await Promise.all([gateCall(gate, "a", "http://192.0.2.21/"), gateCall(gate, "b", "http://192.0.2.21/x")]);
		assert.equal(calls, 1);
	} finally {
		store.close();
		process.chdir(cwd);
	}
});

test("门禁：autoAllow 放行范围外目标但不写会话缓存", async () => {
	const dir = setupProject();
	const cwd = process.cwd();
	process.chdir(dir);
	const store = new Store(dir);
	try {
		const scope = loadProjectScope(dir);
		const workerGate = makeGateHandler({ scope, store, autoAllow: true });
		assert.equal(await gateCall(workerGate, "w1", "http://192.0.2.31/"), undefined);

		let prompts = 0;
		const mainGate = makeGateHandler({
			scope,
			store,
			confirm: async () => {
				prompts++;
				return true;
			},
		});
		assert.equal(await gateCall(mainGate, "m1", "http://192.0.2.31/"), undefined);
		assert.equal(prompts, 1, "worker 自动放行不应让主代理跳过确认");
	} finally {
		store.close();
		process.chdir(cwd);
	}
});

test("Claude 工具名映射：Bash/PowerShell/cmd 都进 shell 门禁", async () => {
	assert.equal(claudeGateTool("Bash"), "bash");
	assert.equal(claudeGateTool("PowerShell"), "powershell");
	assert.equal(claudeGateTool("cmd"), "cmd");
	assert.equal(claudeGateTool("WebFetch"), "http");
	assert.equal(claudeGateTool("Read"), undefined);

	const dir = setupProject();
	const cwd = process.cwd();
	process.chdir(dir);
	const store = new Store(dir);
	try {
		const gate = makeGateHandler({ scope: loadProjectScope(dir), store });
		const blocked = await gate(
			{ type: "tool_call", toolCallId: "c1", toolName: "cmd", input: { command: "curl https://www.gov.cn/" } },
			{} as never,
		);
		assert.equal(blocked?.block, true, "cmd 命令应命中硬拦截");
	} finally {
		store.close();
		process.chdir(cwd);
	}
});

test("worker 模式：只注册执行/任务工具，scope confirm 代码层放行，硬 deny 保留", async () => {
	const dir = setupProject();
	const cwd = process.cwd();
	const prev = {
		rpc: process.env.NCODE_RPC_WORKER,
		wid: process.env.NCODE_WORKER_ID,
	};
	process.chdir(dir);
	process.env.NCODE_RPC_WORKER = "1";
	process.env.NCODE_WORKER_ID = "w-test";
	try {
		const { pi, tools, handlers, byEvent } = mockPi();
		ncodeExtension(pi);

		for (const expected of ["http", "worker_task_done", "findings_add", "creds_add", "brief_write"]) {
			assert.ok(tools.has(expected), `worker 缺少工具 ${expected}`);
		}
		for (const forbidden of ["assets_query", "assets_add", "assets_update", "runs_create", "fofa", "hunter", "quake", "db_status", "report", "subagent_workers_create", "worker_reassign", "worker_next", "subagent_dispatch", "worker_release"]) {
			assert.equal(tools.has(forbidden), false, `worker 不应注册 ${forbidden}`);
		}
		assert.equal(handlers.length, 7, "worker 需注册 message_end、worker 版 session_before_compact 与 todo 的两个会话事件处理器");

		const promptEvent = { type: "before_agent_start", systemPromptOptions: {} } as never;
		await byEvent.get("before_agent_start")!(promptEvent, {});
		const opts = (promptEvent as { systemPromptOptions: { customPrompt?: string } }).systemPromptOptions;
		assert.match(opts.customPrompt ?? "", /RPC worker/);

		const gate = byEvent.get("tool_call")!;
		const outOfScope = await gate(
			{ type: "tool_call", toolCallId: "w1", toolName: "http", input: { url: "https://8.8.8.8/" } },
			{},
		);
		assert.equal(outOfScope, undefined, "worker scope confirm 应在代码层放行");
		const hardDenied = await gate(
			{ type: "tool_call", toolCallId: "w2", toolName: "http", input: { url: "https://www.gov.cn/" } },
			{},
		);
		assert.equal(hardDenied?.block, true, "硬 deny 不受 worker 自动放行影响");
	} finally {
		if (prev.rpc === undefined) delete process.env.NCODE_RPC_WORKER;
		else process.env.NCODE_RPC_WORKER = prev.rpc;
		if (prev.wid === undefined) delete process.env.NCODE_WORKER_ID;
		else process.env.NCODE_WORKER_ID = prev.wid;
		process.chdir(cwd);
	}
});

test("http 工具：门禁已放行的目标不再二次弹窗", async () => {
	const dir = setupProject();
	const cwd = process.cwd();
	process.chdir(dir);
	const store = new Store(dir);
	try {
		const scope = loadProjectScope(dir);
		const gate = makeGateHandler({ scope, store, confirm: async () => true });
		assert.equal(await gateCall(gate, "1", "http://198.51.100.77/"), undefined);

		let prompts = 0;
		const http = makeHttpTool({ scope, store });
		await http.execute("t1", { url: "http://198.51.100.77/", timeout_ms: 300 }, undefined, undefined, {
			ui: {
				confirm: async () => {
					prompts++;
					return true;
				},
			},
		} as never);
		assert.equal(prompts, 0, "gate 已确认过的会话内目标不应再次询问");
	} finally {
		store.close();
		process.chdir(cwd);
	}
});
