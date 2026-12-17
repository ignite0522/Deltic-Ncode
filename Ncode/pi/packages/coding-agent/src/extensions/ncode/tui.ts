/**
 * 主会话下方 worker 区：powerline tabs + 可滚动消息流 + 每个 tab 自带输入框。
 * 消息流按主会话样式渲染（Markdown 正文、工具标题/输出），不是原始日志行。
 * 快捷键：Alt+W 进入/退出 worker 输入；Ctrl+←/→ 全局切 tab（聚焦后 ←/→ 亦可）；↑/↓ 滚动；Enter 发送；Esc 返回主会话。
 */

import { Container, Markdown, type MarkdownTheme, parseColor, ScrollView, Text, VStack } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "./pi-types.ts";
import { sendWorkerMessage, type WorkerSnapshot, type WorkerStreamEntry, workerSnapshots } from "./tools/subagent.ts";

const WIDGET_KEY = "ncode-workers";
const PANE_BG = "#1f2b3f";
const PANE_BG_LIGHT = "#d3ddef";
const INPUT_BG = "#33445e";
const INPUT_BG_LIGHT = "#bfcfe6";
const TAB_ACTIVE_BG = "#d787af";
const TAB_IDLE_BG = "#2a3a52";
const TAB_IDLE_BG_LIGHT = "#b6c6dc";
const RESULT_PREVIEW_LINES = 8;

let selectedId: string | undefined;
let paneShown = false;
let currentCtx: ExtensionContext | undefined;
let focus: "main" | "worker" = "main";
let notice = "";
const drafts = new Map<string, string>();

interface ThemeLike {
	style(text: string, opts: { fg?: unknown; bg?: unknown; bold?: boolean }): string;
	fg(color: string, text: string): string;
	bold(text: string): string;
	italic(text: string): string;
	underline(text: string): string;
	strikethrough(text: string): string;
	appearance?: string;
}

function buildMarkdownTheme(theme: ThemeLike): MarkdownTheme {
	return {
		heading: (text) => theme.fg("mdHeading", text),
		link: (text) => theme.fg("mdLink", text),
		linkUrl: (text) => theme.fg("mdLinkUrl", text),
		code: (text) => theme.fg("mdCode", text),
		codeBlock: (text) => theme.fg("mdCodeBlock", text),
		codeBlockBorder: (text) => theme.fg("mdCodeBlockBorder", text),
		quote: (text) => theme.fg("mdQuote", text),
		quoteBorder: (text) => theme.fg("mdQuoteBorder", text),
		hr: (text) => theme.fg("mdHr", text),
		listBullet: (text) => theme.fg("mdListBullet", text),
		bold: (text) => theme.bold(text),
		italic: (text) => theme.italic(text),
		strikethrough: (text) => theme.strikethrough(text),
		underline: (text) => theme.underline(text),
	};
}

function argsPreview(args: unknown): string {
	if (args === undefined || args === null) return "";
	const entries =
		typeof args === "object" && !Array.isArray(args)
			? Object.entries(args as Record<string, unknown>)
			: ([["args", args]] as [string, unknown][]);
	const pairs = entries.map(([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`).join(" ");
	return pairs.length > 120 ? `${pairs.slice(0, 117)}...` : pairs;
}

class WorkerPane {
	private theme: ThemeLike | undefined;
	private mdTheme: MarkdownTheme | undefined;
	private readonly tabBar: Text;
	private readonly streamBox: Container;
	private readonly stream: ScrollView;
	private readonly inputLine: Text;
	readonly root: VStack;
	private snaps: WorkerSnapshot[] = [];

	constructor() {
		this.tabBar = new Text("", 1, 0, (text) => this.paintBg(text, this.paneBg()));
		this.streamBox = new Container();
		this.stream = new ScrollView(this.streamBox, {
			follow: "end",
			scrollbar: "auto",
			scrollbarHideDelayMs: 800,
			background: (text) => this.paintBg(text, this.paneBg()),
		});
		this.inputLine = new Text("", 1, 0, (text) =>
			this.paintBg(text, focus === "worker" ? this.inputBg() : this.paneBg()),
		);
		this.root = new VStack(
			[
				{ component: this.tabBar, basis: "auto", grow: 0, shrink: 0 },
				{ component: this.stream, basis: 0, grow: 1, shrink: 1, minSize: 1 },
				{ component: this.inputLine, basis: "auto", grow: 0, shrink: 0 },
			],
			{ background: (text) => this.paintBg(text, this.paneBg()) },
		);
	}

	private light(): boolean {
		return this.theme?.appearance === "light";
	}

	private paneBg(): string {
		return this.light() ? PANE_BG_LIGHT : PANE_BG;
	}

	private inputBg(): string {
		return this.light() ? INPUT_BG_LIGHT : INPUT_BG;
	}

	private tabIdleBg(): string {
		return this.light() ? TAB_IDLE_BG_LIGHT : TAB_IDLE_BG;
	}

	private paintBg(text: string, bg: string): string {
		return this.theme ? this.theme.style(text, { bg: parseColor(bg) }) : text;
	}

	setTheme(theme: ThemeLike | undefined): void {
		this.theme = theme;
		this.mdTheme = theme ? buildMarkdownTheme(theme) : undefined;
	}

	private selected(): WorkerSnapshot | undefined {
		return this.snaps.find((s) => s.id === selectedId) ?? this.snaps[0];
	}

	refresh(snaps: WorkerSnapshot[]): void {
		this.snaps = snaps;
		if (snaps.length === 0) return;
		if (!snaps.some((s) => s.id === selectedId)) selectedId = snaps[0]!.id;
		this.renderTabs();
		this.renderStream();
		this.renderInput();
	}

	private renderTabs(): void {
		const segments = this.snaps.map((snap) => {
			const on = snap.id === selectedId;
			const dot = snap.state === "running" ? "●" : "○";
			const text = ` ${dot} ${snap.id} ${snap.target || "-"} `;
			if (!this.theme) return text;
			return this.theme.style(text, {
				fg: parseColor(on ? "#0b1119" : "#94a3b8"),
				bg: parseColor(on ? TAB_ACTIVE_BG : this.tabIdleBg()),
				bold: true,
			});
		});
		this.tabBar.setText(segments.join(""));
	}

	private textLine(text: string, color?: string): Text {
		const styled = color && this.theme ? this.theme.fg(color, text) : text;
		return new Text(styled, 1, 0, (t) => this.paintBg(t, this.paneBg()));
	}

	private tokenLine(text: string, color: string | undefined, bgToken: string): Text {
		const styled = color && this.theme ? this.theme.fg(color, text) : text;
		return new Text(styled, 1, 0, (t) => (this.theme ? this.theme.style(t, { bg: bgToken }) : t));
	}

	private entryComponent(entry: WorkerStreamEntry): Text | Markdown {
		const theme = this.theme;
		if (entry.kind === "tool") {
			const name = theme ? theme.fg("toolTitle", theme.bold(entry.tool ?? "tool")) : (entry.tool ?? "tool");
			const preview = argsPreview(entry.args);
			const muted = preview && theme ? theme.fg("muted", preview) : preview;
			const bar = theme ? theme.fg("accent", "▌") : "▌";
			return this.tokenLine(`${bar} ${name} ${muted}`, undefined, "toolPendingBg");
		}
		if (entry.kind === "result") {
			const lines = entry.text.split("\n");
			const shown = lines.slice(0, RESULT_PREVIEW_LINES);
			const rest = lines.length - shown.length;
			const body = shown.join("\n") + (rest > 0 ? `\n…（另 ${rest} 行）` : "");
			return this.tokenLine(body, "toolOutput", "toolSuccessBg");
		}
		if (entry.kind === "error") {
			const bar = theme ? theme.fg("error", "▌") : "▌";
			return this.tokenLine(`${bar} ${entry.text}`, undefined, "toolErrorBg");
		}
		if (entry.kind === "event") return this.textLine(`· ${entry.text}`, "dim");
		if (entry.user) {
			return new Text(entry.text, 1, 0, (t) =>
				theme ? theme.style(t, { fg: "userMessageText", bg: "userMessageBg" }) : t,
			);
		}
		if (!this.mdTheme) return this.textLine(entry.text);
		return new Markdown(entry.text, 1, 0, this.mdTheme, {
			bgColor: (t) => this.paintBg(t, this.paneBg()),
		});
	}

	private renderStream(): void {
		this.streamBox.clear();
		const snap = this.selected();
		const entries = snap?.stream ?? [];
		if (entries.length === 0) {
			this.streamBox.addChild(this.textLine("（暂无消息流）", "muted"));
		}
		for (const entry of entries) {
			if (entry.kind === "text") this.streamBox.addChild(this.textLine(" "));
			this.streamBox.addChild(this.entryComponent(entry));
		}
		// 用背景色补齐空视口，避免下半区出现未着色的空白
		const viewport = this.stream.viewportHeight;
		for (let i = this.streamBox.children.length; i < viewport; i++) {
			this.streamBox.addChild(this.textLine(" "));
		}
	}

	private renderInput(): void {
		const draft = selectedId ? (drafts.get(selectedId) ?? "") : "";
		const cursor = focus === "worker" ? "█" : "";
		let text = `> ${draft}${cursor}`;
		if (notice) text += `   ${notice}`;
		if (focus === "main") text += "   Alt+W 输入";
		this.inputLine.setText(text);
	}

	private switchTab(dir: number): void {
		if (this.snaps.length === 0) return;
		const index = this.snaps.findIndex((s) => s.id === selectedId);
		const next = (index + dir + this.snaps.length) % this.snaps.length;
		selectedId = this.snaps[next]!.id;
		notice = "";
	}

	private scroll(delta: number): void {
		this.stream.scrollBy(delta);
	}

	private async send(): Promise<void> {
		const id = selectedId;
		if (!id) return;
		const text = (drafts.get(id) ?? "").trim();
		if (!text) return;
		drafts.set(id, "");
		const result = await sendWorkerMessage(id, text);
		notice = result.ok ? "已发送" : `发送失败：${result.error}`;
		if (currentCtx) refreshWorkerPane(currentCtx);
	}

	handleKey(data: string, _ctx: ExtensionContext): boolean {
		if (data === "\x1bw" || data === "\x1bW") {
			focus = focus === "main" ? "worker" : "main";
			notice = "";
			return true;
		}
		// Ctrl+左右：全局切 tab
		if (data === "\x1b[1;5D" || data === "\x1b[1;5C") {
			this.switchTab(data.endsWith("D") ? -1 : 1);
			return true;
		}
		if (focus !== "worker") return false;
		// Ctrl+C / Ctrl+D 留给主会话中断与退出
		if (data === "\x03" || data === "\x04") return false;

		if (data === "\x1b[D") {
			this.switchTab(-1);
			return true;
		}
		if (data === "\x1b[C") {
			this.switchTab(1);
			return true;
		}
		if (data === "\x1b[A") {
			this.scroll(-3);
			return true;
		}
		if (data === "\x1b[B") {
			this.scroll(3);
			return true;
		}
		if (data === "\x1b[5~") {
			this.scroll(-10);
			return true;
		}
		if (data === "\x1b[6~") {
			this.scroll(10);
			return true;
		}
		if (data === "\r" || data === "\n") {
			void this.send();
			return true;
		}
		if (data === "\x1b") {
			focus = "main";
			notice = "";
			return true;
		}
		if (data === "\x7f") {
			if (!selectedId) return true;
			const draft = drafts.get(selectedId) ?? "";
			drafts.set(selectedId, draft.slice(0, -1));
			return true;
		}
		if (data === "\x15") {
			if (selectedId) drafts.set(selectedId, "");
			return true;
		}
		if (/^[^\x00-\x1f\x7f]+$/.test(data)) {
			if (selectedId) drafts.set(selectedId, (drafts.get(selectedId) ?? "") + data);
			return true;
		}
		// worker 焦点下吞掉其余按键，避免漏进主编辑器
		return true;
	}
}

export const workerPane = new WorkerPane();

export function workerPaneFactory(_tui: unknown, theme: unknown): unknown {
	workerPane.setTheme(theme as ThemeLike);
	return workerPane.root;
}

/** 刷新 worker 区；无 worker 时收起 */
export function refreshWorkerPane(ctx: ExtensionContext): void {
	currentCtx = ctx;
	const snaps = workerSnapshots();
	if (snaps.length === 0) {
		if (paneShown) {
			ctx.ui?.setWidget?.(WIDGET_KEY, undefined);
			paneShown = false;
		}
		return;
	}
	workerPane.refresh(snaps);
	ctx.ui?.setWidget?.(WIDGET_KEY, workerPaneFactory, { placement: "bottom" });
	paneShown = true;
}

/** 终端原始按键入口；返回 true 表示已消费 */
export function handleWorkerPaneKey(data: string, ctx: ExtensionContext): boolean {
	if (workerSnapshots().length === 0) return false;
	const consumed = workerPane.handleKey(data, ctx);
	if (consumed) refreshWorkerPane(ctx);
	return consumed;
}

export function workerPaneFocus(): "main" | "worker" {
	return focus;
}
