/**
 * 工具调用全量留痕：tool_result hook 把完整 input+content 写 ncode.db toolresults 表（jsonl 已停写）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ncodeFactory from "../extension/index.ts";
import { Store } from "../extension/store.ts";
import type { ExtensionAPI, ToolDefinition, ToolResultEvent } from "../extension/pi-types.ts";

function mockPi(): { pi: ExtensionAPI; toolResultHandlers: ((e: ToolResultEvent) => unknown)[] } {
	const toolResultHandlers: ((e: ToolResultEvent) => unknown)[] = [];
	const pi: ExtensionAPI = {
		registerTool(_t: ToolDefinition) {},
		on(event: string, handler: (e: never, ctx: never) => unknown) {
			if (event === "tool_result") toolResultHandlers.push(handler as (e: ToolResultEvent) => unknown);
			return () => undefined;
		},
	} as ExtensionAPI;
	return { pi, toolResultHandlers };
}

test("audit 留痕：tool_result 全量入 ncode.db toolresults（不再写 jsonl）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-audit-"));
	const cwd = process.cwd();
	process.chdir(dir);
	try {
		const { pi, toolResultHandlers } = mockPi();
		ncodeFactory(pi);
		assert.ok(toolResultHandlers.length > 0, "工厂应注册 tool_result handler");
		for (const h of toolResultHandlers) {
			h({
				type: "tool_result",
				toolCallId: "c1",
				toolName: "bash",
				input: { command: "curl http://10.0.182.113/proxy.php" },
				content: [{ type: "text", text: "x".repeat(200_000) }],
				isError: false,
			});
		}
		const store = new Store(dir);
		const rows = store.listToolResults(10) as { tool: string; input: string; content: string }[];
		store.close();
		assert.equal(rows.length, 1);
		assert.equal(rows[0].tool, "bash");
		const input = JSON.parse(rows[0].input);
		assert.equal(input.command, "curl http://10.0.182.113/proxy.php");
		const content = JSON.parse(rows[0].content);
		assert.ok((content[0].text as string).length >= 200_000, "留痕应为全量（先于上下文截断）");
		assert.ok(!existsSync(join(dir, "ncode-log")), "jsonl 已停写");
	} finally {
		process.chdir(cwd);
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* Windows 文件锁留给系统清理 */
		}
	}
});
