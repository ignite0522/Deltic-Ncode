/**
 * ClaudeWorker 适配器：SDK 消息 → 现有 worker 事件映射、回合结束落库、工具门禁拒绝。
 * 用注入的 fake SDK，不启动真实 claude 进程。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { ClaudeWorker } from "../extension/claude-worker.ts";
import { getNcodePrompts } from "../extension/prompt.ts";
import type { WorkerTaskWithAsset } from "../extension/store.ts";

const TASK = {
	id: 7,
	asset_id: 3,
	run_id: 2,
	round: 1,
	asset_key: "host-10-0-0-3",
	started_at: "2026-11-17 00:00:00",
} as unknown as WorkerTaskWithAsset;

function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const timer = setInterval(() => {
			if (predicate()) {
				clearInterval(timer);
				resolve();
			} else if (Date.now() - started > timeoutMs) {
				clearInterval(timer);
				reject(new Error("等待超时"));
			}
		}, 10);
	});
}

test("ClaudeWorker：消息映射、round_done 落库、门禁拒绝、stop 收尾", async () => {
	const events: Record<string, unknown>[] = [];
	const outcomes: { outcome: string; summary: string }[] = [];
	const toolAudits: { toolCallId: string; tool: string; input: unknown; isError: boolean; content: unknown }[] = [];
	let denied: unknown;
	let exits = 0;
	let queriedOptions: any;

	const fakeQuery = (params: any) => {
		queriedOptions = params.options;
		const out: any[] = [];
		let wake: (() => void) | undefined;
		let ended = false;
		const push = (msg: any) => {
			out.push(msg);
			wake?.();
		};
		const iterable = {
			[Symbol.asyncIterator]() {
				return this;
			},
			async next() {
				for (;;) {
					if (out.length) return { value: out.shift(), done: false };
					if (ended) return { value: undefined, done: true };
					await new Promise<void>((r) => {
						wake = r;
					});
				}
			},
			async return() {
				ended = true;
				wake?.();
				return { value: undefined, done: true };
			},
			async interrupt() {
				return undefined;
			},
		};
		const input = params.prompt[Symbol.asyncIterator]();
		void (async () => {
			push({ type: "system", subtype: "init" });
			await input.next();
			denied = await params.options.canUseTool("Bash", { command: "curl http://blocked.example" });
			push({
				type: "assistant",
				message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "id" } }] },
			});
			push({
				type: "user",
				message: {
					content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "uid=0" }] }],
				},
			});
			push({ type: "assistant", message: { content: [{ type: "text", text: "结论：未发现新洞" }] } });
			push({ type: "result", subtype: "success", is_error: false, result: "结论：未发现新洞", num_turns: 1 });
			ended = true;
			wake?.();
		})();
		return iterable;
	};

	const worker = new ClaudeWorker({
		id: "w-test",
		cwd: process.cwd(),
		task: TASK,
		executable: process.execPath,
		loadSdk: async () => ({ query: fakeQuery }) as any,
		canUseTool: async (toolName) => (toolName === "Bash" ? "命中测试门禁" : undefined),
		onEvent: (ev) => events.push(ev),
		onExit: () => {
			exits++;
		},
		onTaskEnd: (outcome, summary) => outcomes.push({ outcome, summary }),
		onToolResult: (entry) => toolAudits.push(entry),
	});

	await worker.start();
	await worker.prompt("任务单");
	await waitFor(() => outcomes.length > 0);

	assert.deepEqual(outcomes[0], { outcome: "round_done", summary: "结论：未发现新洞" });
	assert.equal((denied as { behavior?: string }).behavior, "deny");
	assert.ok(events.some((e) => e.type === "agent_start"));
	assert.ok(
		events.some(
			(e) =>
				e.type === "message_end" &&
				(e.message as { content: { text: string }[] }).content[0]?.text === "结论：未发现新洞",
		),
	);
	assert.ok(events.some((e) => e.type === "tool_execution_start" && e.toolName === "Bash"));
	assert.ok(events.some((e) => e.type === "tool_execution_end" && e.isError === false));
	assert.deepEqual(toolAudits[0], {
		toolCallId: "t1",
		tool: "Bash",
		input: { command: "id" },
		isError: false,
		content: [{ type: "text", text: "uid=0" }],
	});
	const entry = events.find((e) => e.type === "entry_appended") as
		| { entry: { customType: string; data: { event: string; outcome: string; summary: string } } }
		| undefined;
	assert.equal(entry?.entry.customType, "ncode_worker_task");
	assert.equal(entry?.entry.data.event, "round_done");
	assert.equal(entry?.entry.data.outcome, "round_done");
	assert.equal(entry?.entry.data.summary, "结论：未发现新洞");

	const hook = queriedOptions.hooks.PreToolUse[0].hooks[0];
	const hookVerdict = await hook(
		{ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "id" } },
		"t1",
		{ signal: new AbortController().signal },
	);
	assert.equal(hookVerdict.hookSpecificOutput?.permissionDecision, "deny", "PreToolUse 应拦截每次工具调用");
	assert.match(String(hookVerdict.hookSpecificOutput?.permissionDecisionReason), /命中测试门禁/);

	assert.deepEqual(queriedOptions.skills, ["ncode-ocr", "ncode-kb", "ncode-ghsearch", "ncode-jsinfo", "ncode-dictgen", "ncode-memory"]);
	assert.ok(!queriedOptions.disallowedTools.includes("Skill"), "Skill 工具必须放行，skills 才可调用");
	assert.deepEqual(queriedOptions.settingSources, ["project"], "必须含 project，CLI 才会扫描 .claude/skills");
	assert.deepEqual(
		queriedOptions.allowedTools,
		["TaskCreate", "TaskGet", "TaskList", "TaskUpdate"],
		"Task* 是 TodoWrite 的现代替代，必须显式放行",
	);
	assert.equal(queriedOptions.effort, "medium", "缺省思考强度 medium");
	assert.equal(queriedOptions.settings?.ultracode, true, "独立编排模式必须开启");
	assert.ok(
		queriedOptions.systemPrompt.includes(getNcodePrompts().agentsWorker),
		"AGENTS-worker 必须回到 Claude systemPrompt",
	);

	await worker.stop();
	assert.equal(worker.alive, false);
	assert.equal(exits, 1);
});

test("ClaudeWorker：spawn 注入 todo 门禁开关与 worker 标识", async () => {
	let output = "";
	// 父环境若自带同名变量会掩盖注入行缺失，传子进程前剔除；options.env 传伪造值断言硬编码优先
	const baseEnv = { ...process.env };
	delete baseEnv.CLAUDE_CODE_ENABLE_TODO_TOOLS;
	delete baseEnv.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
	delete baseEnv.NCODE_WORKER_ID;
	delete baseEnv.NCODE_WORKER_BACKEND;
	const fakeQuery = (params: any) => {
		let proc: any;
		let step = 0;
		return {
			[Symbol.asyncIterator]() {
				return this;
			},
			async next() {
				if (step === 0) {
					step = 1;
					proc = params.options.spawnClaudeCodeProcess({
						command: process.execPath,
						args: [
							"-e",
							"process.stdout.write([process.env.CLAUDE_CODE_ENABLE_TODO_TOOLS, process.env.NCODE_WORKER_ID, process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS].join(','))",
						],
						env: baseEnv,
						cwd: process.cwd(),
					});
					proc.stdout.setEncoding("utf8");
					proc.stdout.on("data", (d: string) => {
						output += d;
					});
					// 真实 SDK 首条消息即 system init，同时确认启动（免 100ms spawn 窗口竞态）
					return { value: { type: "system", subtype: "init" }, done: false };
				}
				await waitFor(() => output.length > 0, 5000);
				return { value: undefined, done: true };
			},
			async interrupt() {},
		};
	};
	const worker = new ClaudeWorker({
		id: "w-test-env",
		cwd: process.cwd(),
		task: TASK,
		executable: process.execPath,
		env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: "0", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "0", NCODE_WORKER_ID: "spoofed" },
		loadSdk: async () => ({ query: fakeQuery }) as any,
		onEvent: () => {},
		onExit: () => {},
		onTaskEnd: () => {},
	});
	try {
		await worker.start();
		await waitFor(() => output.length > 0, 5000);
		assert.equal(output, "1,w-test-env,1", "spawn 必须带 todo 门禁并关闭项目记忆自动加载");
	} finally {
		worker.killSync();
	}
});

test("ClaudeWorker：迭代器异常时终止仍存活的子进程", async () => {
	let childPid = -1;
	let exits = 0;
	const fakeQuery = (params: any) => {
		let spawned = false;
		return {
			[Symbol.asyncIterator]() {
				return this;
			},
			async next() {
				if (!spawned) {
					spawned = true;
					const proc = params.options.spawnClaudeCodeProcess({
						command: process.execPath,
						args: ["-e", "setInterval(() => {}, 1000)"],
						env: { ...process.env },
						cwd: process.cwd(),
					});
					childPid = Number(proc.pid ?? -1);
					await new Promise((r) => setTimeout(r, 400));
					throw new Error("stream broken");
				}
				return { value: undefined, done: true };
			},
			async interrupt() {},
		};
	};
	const worker = new ClaudeWorker({
		id: "w-test-crash",
		cwd: process.cwd(),
		task: TASK,
		executable: process.execPath,
		loadSdk: async () => ({ query: fakeQuery }) as any,
		onEvent: () => {},
		onExit: () => {
			exits++;
		},
		onTaskEnd: () => {},
	});
	try {
		await worker.start();
		assert.ok(childPid > 0, "子进程应已启动");
		await waitFor(() => exits === 1, 5000);
		await waitFor(() => {
			try {
				process.kill(childPid, 0);
				return false;
			} catch {
				return true;
			}
		}, 5000);
	} finally {
		worker.killSync();
	}
});
