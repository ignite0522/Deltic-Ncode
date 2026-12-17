/**
 * 计划清单（todo）：内置自 @diegopetrucci/pi-todo（源自 pi 官方 examples/extensions/todo.ts）——
 * 状态以快照存进 tool result details，按会话分支重建（分支切换/压缩后清单对应当前分支）；
 * /todos 打开交互查看器。出厂内置，无需安装外部包。
 */

import { matchesKey, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";
import type { ExtensionAPI, ExtensionContext, ThemeLike, ToolDefinition } from "../pi-types.ts";

export interface Todo {
	id: number;
	text: string;
	done: boolean;
}

export interface TodoDetails {
	action: "list" | "add" | "toggle" | "clear";
	todos: Todo[];
	nextId: number;
	error?: string;
}

interface SessionEntryLike {
	type?: string;
	message?: { role?: string; toolName?: string; details?: unknown };
}

const cloneTodos = (items: Todo[]): Todo[] => items.map((todo) => ({ ...todo }));

/** 从会话分支里的 todo tool result 快照重建状态（最后一个快照即当前状态） */
export function reconstructTodos(ctx: ExtensionContext): { todos: Todo[]; nextId: number } {
	let todos: Todo[] = [];
	let nextId = 1;
	const session = ctx.sessionManager as { getBranch?: () => SessionEntryLike[] } | undefined;
	for (const entry of session?.getBranch?.() ?? []) {
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (!msg || msg.role !== "toolResult" || msg.toolName !== "todo") continue;
		const details = msg.details as TodoDetails | undefined;
		if (!details || !Array.isArray(details.todos)) continue;
		todos = cloneTodos(details.todos);
		nextId = Number(details.nextId ?? 1);
	}
	return { todos, nextId };
}

class TodoListComponent {
	private todos: Todo[];
	private theme: ThemeLike;
	private onClose: () => void;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(todos: Todo[], theme: ThemeLike, onClose: () => void) {
		this.todos = todos;
		this.theme = theme;
		this.onClose = onClose;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) this.onClose();
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const th = this.theme;
		const lines: string[] = [""];
		lines.push(
			truncateToWidth(
				th.fg("borderMuted", "─".repeat(3)) +
					th.fg("accent", " 待办 ") +
					th.fg("borderMuted", "─".repeat(Math.max(0, width - 10))),
				width,
			),
		);
		lines.push("");
		if (this.todos.length === 0) {
			lines.push(truncateToWidth(`  ${th.fg("dim", "（无待办）")}`, width));
		} else {
			const done = this.todos.filter((t) => t.done).length;
			lines.push(truncateToWidth(`  ${th.fg("muted", `${done}/${this.todos.length} 已完成`)}`, width));
			lines.push("");
			for (const todo of this.todos) {
				const check = todo.done ? th.fg("success", "✓") : th.fg("dim", "○");
				const id = th.fg("accent", `#${todo.id}`);
				const text = todo.done ? th.fg("dim", todo.text) : th.fg("text", todo.text);
				lines.push(truncateToWidth(`  ${check} ${id} ${text}`, width));
			}
		}
		lines.push("");
		lines.push(truncateToWidth(`  ${th.fg("dim", "Esc 关闭")}`, width));
		lines.push("");
		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

/** 注册 todo 工具 + /todos 查看器（工具会话感知：每次执行从当前分支重建状态） */
export function installTodoExtension(pi: ExtensionAPI): void {
	let todos: Todo[] = [];
	let nextId = 1;

	const resync = (ctx: ExtensionContext | undefined): void => {
		if (!ctx) return;
		const state = reconstructTodos(ctx);
		todos = state.todos;
		nextId = state.nextId;
	};

	pi.on("session_start", (_event, ctx) => resync(ctx));
	pi.on("session_tree", (_event, ctx) => resync(ctx));

	const tool: ToolDefinition = {
		name: "todo",
		label: "计划清单",
		description:
			"管理待办清单（list/add/toggle/clear）。接到多步任务先 add 拆解成清单再逐项执行，完成一项立即 toggle；" +
			"清单状态存于会话记录（tool result details），压缩与分支回滚后仍在当前分支上可见。",
		promptSnippet: "todo: 管理自己的待办计划（拆解任务/跟踪进度）",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("list"), Type.Literal("add"), Type.Literal("toggle"), Type.Literal("clear")]),
			text: Type.Optional(Type.String({ description: "add：待办内容" })),
			id: Type.Optional(Type.Number({ description: "toggle：待办编号" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			resync(ctx);
			const reply = (text: string, error?: string) => ({
				content: [{ type: "text" as const, text }],
				details: {
					action: params.action as TodoDetails["action"],
					todos: cloneTodos(todos),
					nextId,
					...(error ? { error } : {}),
				} as TodoDetails,
			});

			if (params.action === "add") {
				const text = String(params.text ?? "").trim();
				if (!text) return reply("add 需要 text。", "text required");
				const todo: Todo = { id: nextId++, text, done: false };
				todos = [...todos, todo];
				return reply(`已加 todo#${todo.id}：${todo.text}`);
			}
			if (params.action === "toggle") {
				if (params.id === undefined) return reply("toggle 需要 id。", "id required");
				const targetId = Number(params.id);
				const todo = todos.find((t) => t.id === targetId);
				if (!todo) return reply(`todo#${targetId} 不存在（当前分支无此条）。`, `#${targetId} not found`);
				todos = todos.map((t) => (t.id === targetId ? { ...t, done: !t.done } : t));
				return reply(`todo#${targetId} ${todo.done ? "已恢复未完成" : "已完成"}`);
			}
			if (params.action === "clear") {
				const count = todos.length;
				todos = [];
				nextId = 1;
				return reply(`已清空 ${count} 条待办。`);
			}
			const lines = todos.map((t) => `[${t.done ? "x" : " "}] #${t.id} ${t.text}`);
			return reply(lines.length ? lines.join("\n") : "（无待办）");
		},
		renderCall(args: Record<string, unknown>, theme: ThemeLike) {
			let text =
				theme.fg("toolTitle", theme.bold?.("todo ") ?? "todo ") + theme.fg("muted", String(args.action ?? ""));
			if (args.text) text += ` ${theme.fg("dim", `"${args.text}"`)}`;
			if (args.id !== undefined) text += ` ${theme.fg("accent", `#${args.id}`)}`;
			return new Text(text, 0, 0);
		},
		renderResult(
			result: { content?: { type?: string; text?: string }[]; details?: unknown },
			options: { expanded?: boolean },
			theme: ThemeLike,
		) {
			const details = result.details as TodoDetails | undefined;
			if (!details) {
				const first = result.content?.[0];
				return new Text(first?.type === "text" ? String(first.text ?? "") : "", 0, 0);
			}
			if (details.error) return new Text(theme.fg("error", `错误：${details.error}`), 0, 0);
			const list = details.todos;
			if (details.action === "list") {
				if (list.length === 0) return new Text(theme.fg("dim", "（无待办）"), 0, 0);
				let out = theme.fg("muted", `${list.length} 条待办：`);
				const display = options.expanded ? list : list.slice(0, 5);
				for (const t of display) {
					out += `\n${t.done ? theme.fg("success", "✓") : theme.fg("dim", "○")} ${theme.fg("accent", `#${t.id}`)} ${t.done ? theme.fg("dim", t.text) : theme.fg("muted", t.text)}`;
				}
				if (!options.expanded && list.length > 5) out += `\n${theme.fg("dim", `…另 ${list.length - 5} 条`)}`;
				return new Text(out, 0, 0);
			}
			if (details.action === "add") {
				const added = list[list.length - 1];
				return new Text(
					theme.fg("success", "✓ 已加 ") +
						theme.fg("accent", `#${added?.id ?? "?"}`) +
						" " +
						theme.fg("muted", added?.text ?? ""),
					0,
					0,
				);
			}
			if (details.action === "toggle") {
				const first = result.content?.[0];
				return new Text(
					theme.fg("success", "✓ ") + theme.fg("muted", first?.type === "text" ? String(first.text ?? "") : ""),
					0,
					0,
				);
			}
			return new Text(theme.fg("success", "✓ ") + theme.fg("muted", "已清空待办"), 0, 0);
		},
	};
	pi.registerTool(tool);

	pi.registerCommand?.("todos", {
		description: "查看当前分支的待办清单",
		handler: async (_args, ctx) => {
			resync(ctx);
			if (ctx.mode !== "tui" || !ctx.ui?.custom) {
				ctx.ui?.notify?.("/todos 仅在交互模式可用", "error");
				return;
			}
			await ctx.ui.custom<void>(
				(_tui, theme, _kb, done) => new TodoListComponent(todos, theme as ThemeLike, () => done()),
			);
		},
	});
}
