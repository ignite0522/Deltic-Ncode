import { Text } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { renderLayoutFrame } from "../../tui/src/layout.ts";
import type { WorkerSnapshot, WorkerStreamEntry } from "../src/extensions/ncode/tools/subagent.ts";
import { workerPane } from "../src/extensions/ncode/tui.ts";
import { createChatViewport } from "../src/modes/interactive/chat-viewport.ts";

const plainTheme = {
	style: (text: string) => text,
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	underline: (text: string) => text,
	strikethrough: (text: string) => text,
};

function snapshot(count: number): WorkerSnapshot {
	const stream: WorkerStreamEntry[] = [];
	for (let i = 0; i < count; i++) {
		stream.push({ seq: i + 1, at: 1_700_000_000_000 + i * 1000, kind: "result", text: `行${i + 1}` });
	}
	stream.push(
		{
			seq: count + 1,
			at: 1_700_000_000_000,
			kind: "tool",
			text: "",
			tool: "http",
			args: { url: "http://example.com/admin" },
		},
		{ seq: count + 2, at: 1_700_000_000_000, kind: "result", text: "200 text/html 1.2KB" },
		{ seq: count + 3, at: 1_700_000_000_000, kind: "text", text: "发现 **admin/admin** 登录成功" },
	);
	return {
		id: "w1",
		state: "running",
		pid: 1,
		alive: true,
		target: "example.com:443",
		started_at: 1_700_000_000_000,
		last_summary: "",
		last_tool: "http",
		last_error: "",
		stream,
	};
}

function viewport() {
	return createChatViewport({
		document: new Text("主会话内容", 0, 0),
		pendingMessages: new Text("", 0, 0),
		status: new Text("", 0, 0),
		editor: new Text("输入框", 0, 0),
		footer: new Text("footer", 0, 0),
		widgetsBottom: workerPane.root,
		bottomVisible: () => true,
	});
}

describe("worker pane layout", () => {
	it("splits free height and renders the stream like the main transcript", () => {
		workerPane.setTheme(plainTheme);
		workerPane.refresh([snapshot(40)]);
		const chat = viewport();
		const frame = renderLayoutFrame(chat.root, 100, 40, () => {});
		const [transcriptBox, bottomBox] = frame.root.children;
		expect(transcriptBox!.rect.height).toBeGreaterThan(bottomBox!.rect.height);
		expect(bottomBox!.rect.height).toBeGreaterThanOrEqual(10);
		const text = frame.lines.join("\n");
		expect(text).toContain("http");
		expect(text).toContain("url=");
		expect(text).toContain("200 text/html");
		expect(text).toContain("admin/admin");
		expect(text).toContain("行40");
		expect(text).toContain("> ");
	});

	it("fills the whole worker region background, not just text lines", () => {
		const marker = "\x1b[48;2;1;2;3m";
		workerPane.setTheme({
			...plainTheme,
			style: (text: string, opts?: { bg?: unknown }) => (opts?.bg ? `${marker}${text}\x1b[49m` : text),
		});
		workerPane.refresh([snapshot(2)]);
		const chat = viewport();
		const frame = renderLayoutFrame(chat.root, 100, 40, () => {});
		const bottomBox = frame.root.children[1]!;
		for (let row = bottomBox.rect.y; row < bottomBox.rect.y + bottomBox.rect.height; row++) {
			expect(frame.lines[row]).toContain(marker);
		}
	});

	it("fills the whole transcript region when documentBg is set", () => {
		const marker = "\x1b[48;2;4;5;6m";
		const chat = createChatViewport({
			document: new Text("主会话内容", 0, 0),
			documentBg: (text) => `${marker}${text}\x1b[49m`,
			pendingMessages: new Text("", 0, 0),
			status: new Text("", 0, 0),
			editor: new Text("输入框", 0, 0),
			footer: new Text("footer", 0, 0),
		});
		const frame = renderLayoutFrame(chat.root, 100, 40, () => {});
		const transcriptBox = frame.root.children[0]!;
		for (let row = transcriptBox.rect.y; row < transcriptBox.rect.y + transcriptBox.rect.height; row++) {
			expect(frame.lines[row]).toContain(marker);
		}
	});

	it("scrolls the worker stream after layout", () => {
		workerPane.setTheme(plainTheme);
		workerPane.refresh([snapshot(40)]);
		const chat = viewport();
		renderLayoutFrame(chat.root, 100, 40, () => {});
		workerPane.handleKey("\x1bw", {} as never);
		workerPane.handleKey("\x1b[5~", {} as never);
		const frame = renderLayoutFrame(chat.root, 100, 40, () => {});
		const text = frame.lines.join("\n");
		expect(text).not.toContain("行40");
	});
});
