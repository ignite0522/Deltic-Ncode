import { describe, expect, it } from "vitest";
import { sendWorkerMessage, type WorkerSnapshot } from "../src/extensions/ncode/tools/subagent.ts";
import { workerPane } from "../src/extensions/ncode/tui.ts";

const snap: WorkerSnapshot = {
	id: "w1",
	state: "running",
	pid: 1234,
	alive: true,
	task_id: 7,
	asset_id: 12,
	target: "example.com:443",
	started_at: Date.now() - 65_000,
	last_summary: "admin/admin 登录成功",
	last_tool: "http",
	last_error: "",
	stream: [
		{ seq: 1, at: Date.now() - 3000, kind: "event", text: "回合开始" },
		{
			seq: 2,
			at: Date.now() - 2000,
			kind: "tool",
			text: "",
			tool: "http",
			args: { url: "http://example.com/admin" },
		},
		{ seq: 3, at: Date.now() - 1000, kind: "result", text: "200 text/html 1.2KB" },
		{ seq: 4, at: Date.now() - 500, kind: "text", text: "发现 **admin/admin** 登录成功" },
	],
};

const plainTheme = {
	style: (text: string) => text,
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	underline: (text: string) => text,
	strikethrough: (text: string) => text,
};

describe("worker pane", () => {
	it("renders tabs, stream and input", () => {
		workerPane.setTheme(plainTheme);
		workerPane.refresh([snap]);
		const text = workerPane.root.render(100).join("\n");
		expect(text).toContain("w1");
		expect(text).toContain("example.com:443");
		// VStack.render 不带视口高度时 stream 只拿到 minSize 行；完整消息流见 layout 测试
		expect(text).toContain("回合开始");
		expect(text).toContain(">");
	});

	it("keeps rendered lines within the given width", () => {
		workerPane.setTheme(plainTheme);
		workerPane.refresh([snap]);
		for (const line of workerPane.root.render(60)) expect(line.length).toBeLessThanOrEqual(60);
	});
});

describe("sendWorkerMessage", () => {
	it("rejects unknown workers", async () => {
		await expect(sendWorkerMessage("nope", "hi")).resolves.toEqual({ ok: false, error: "worker 不存在" });
	});
});
