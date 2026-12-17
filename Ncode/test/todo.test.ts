/**
 * 内置 todo（移植 @diegopetrucci/pi-todo）：状态从会话分支的 tool result 快照重建，不依赖 ncode.db。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../extension/pi-types.ts";
import { installTodoExtension, reconstructTodos, type TodoDetails } from "../extension/tools/todo.ts";

const ctxWith = (entries: unknown[]): ExtensionContext => ({
	sessionManager: { getBranch: () => entries },
});

function fakePi() {
	const tools = new Map<string, ToolDefinition>();
	const commands = new Map<string, unknown>();
	const pi = {
		registerTool: (t: ToolDefinition) => tools.set(t.name, t),
		registerCommand: (name: string, opts: unknown) => commands.set(name, opts),
		on: () => () => {},
	} as unknown as ExtensionAPI;
	return { pi, tools, commands };
}

test("reconstructTodos：最后一个快照即当前状态，非 todo 结果忽略", () => {
	const empty = reconstructTodos(ctxWith([]));
	assert.deepEqual(empty, { todos: [], nextId: 1 });

	const last: TodoDetails = { action: "add", todos: [{ id: 1, text: "a", done: true }], nextId: 2 };
	const state = reconstructTodos(
		ctxWith([{ type: "message", message: { role: "user", content: "hi" } }, { type: "message", message: { role: "toolResult", toolName: "todo", details: last } }]),
	);
	assert.deepEqual(state.todos, [{ id: 1, text: "a", done: true }]);
	assert.equal(state.nextId, 2);
});

test("内置 todo：add/toggle/list/clear 快照可被下一次执行重建（含新进程）", async () => {
	const { pi, tools, commands } = fakePi();
	installTodoExtension(pi);
	const tool = tools.get("todo");
	assert.ok(tool);
	assert.ok(commands.has("todos"));

	const branch: unknown[] = [];
	const run = async (params: Record<string, unknown>) => {
		const res = await tool.execute("t", params, undefined, undefined, ctxWith(branch));
		branch.push({ type: "message", message: { role: "toolResult", toolName: "todo", details: res.details } });
		return { details: res.details as TodoDetails, text: (res.content[0] as { text: string }).text };
	};

	const added = await run({ action: "add", text: "打 /admin" });
	assert.equal(added.details.todos.length, 1);
	assert.match(added.text, /todo#1/);

	const toggled = await run({ action: "toggle", id: 1 });
	assert.equal(toggled.details.todos[0].done, true);

	const listed = await run({ action: "list" });
	assert.match(listed.text, /\[x\] #1 打 \/admin/);

	// 新进程/新会话：仅凭分支快照继续操作
	const second = fakePi();
	installTodoExtension(second.pi);
	const tool2 = second.tools.get("todo");
	assert.ok(tool2);
	const afterRestart = await tool2.execute("t", { action: "toggle", id: 1 }, undefined, undefined, ctxWith(branch));
	assert.equal((afterRestart.details as TodoDetails).todos[0].done, false);

	const cleared = await run({ action: "clear" });
	assert.deepEqual(cleared.details.todos, []);
	assert.equal(cleared.details.nextId, 1);

	const missing = await run({ action: "toggle", id: 99 });
	assert.ok(missing.details.error);
});
