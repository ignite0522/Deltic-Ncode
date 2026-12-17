/**
 * pi 扩展 API 的最小结构类型（本地定义，运行时零依赖 pi 包）。
 * 结构对齐 pi monorepo packages/coding-agent/src/core/extensions/types.ts，
 * 升级 pi 版本时对照核对。
 */

export interface TextContent {
	type: "text";
	text: string;
}

export interface AgentToolResult {
	content: (TextContent | { type: "image"; data: string; mimeType: string })[];
	details?: unknown;
	structuredContent?: unknown;
	isError?: boolean;
	terminate?: boolean;
}

export interface ToolCallEvent {
	type: "tool_call";
	toolCallId: string;
	toolName: string;
	input: Record<string, unknown>;
	parentToolCallId?: string;
}

export interface ToolCallEventResult {
	block?: boolean;
	reason?: string;
	terminate?: boolean;
}

export type WidgetPlacement = "top" | "bottom" | "aboveEditor" | "belowEditor";

/** 主题样式的最小结构类型（工具渲染/查看器用；运行时为 pi 的 Theme） */
export interface ThemeLike {
	fg(token: string, text: string): string;
	bold?(text: string): string;
}

export interface ExtensionUI {
	confirm(title: string, message: string, opts?: Record<string, unknown>): Promise<boolean>;
	notify(message: string, level?: string): void;
	onTerminalInput?(handler: (data: string) => { consume?: boolean; data?: string } | undefined): () => void;
	custom?<T = unknown>(
		render: (tui: unknown, theme: unknown, kb: unknown, done: (value?: T) => void) => unknown,
	): Promise<T>;
	setWidget?(
		key: string,
		content: string[] | ((tui: unknown, theme: unknown) => unknown) | undefined,
		options?: { placement?: WidgetPlacement },
	): void;
}

export interface ExtensionContext {
	mode?: string;
	ui?: ExtensionUI;
	[key: string]: unknown;
}

/** TypeBox schema 对象在运行时就是普通 JSON Schema（带 symbol 标记），这里只要求可传 */
export type TSchema = object;

export interface ToolDefinition {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	parameters: TSchema;
	executionMode?: "sequential" | "parallel";
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: ((details: unknown) => void) | undefined,
		ctx: ExtensionContext,
	): Promise<AgentToolResult>;
	/** TUI 调用行渲染（pi ToolDefinition.renderCall） */
	renderCall?(args: Record<string, unknown>, theme: ThemeLike, context: unknown): unknown;
	/** TUI 结果行渲染（pi ToolDefinition.renderResult） */
	renderResult?(
		result: { content?: { type?: string; text?: string }[]; details?: unknown },
		options: { expanded?: boolean },
		theme: ThemeLike,
		context: unknown,
	): unknown;
}

export interface BeforeAgentStartEvent {
	type: "before_agent_start";
	/** mutable：改 customPrompt 即替换默认 preamble；contextFiles 即 project_context（AGENTS.md） */
	systemPromptOptions: {
		customPrompt?: string;
		contextFiles?: Array<{ path: string; content: string }>;
		[k: string]: unknown;
	};
}

export interface ToolResultEvent {
	type: "tool_result";
	toolCallId: string;
	toolName: string;
	input: Record<string, unknown>;
	content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
	structuredContent?: unknown;
	isError: boolean;
}

export interface MessageEndEvent {
	type: "message_end";
	message: {
		role?: string;
		content?: string | ({ type: string; text?: string; [k: string]: unknown } | Record<string, unknown>)[];
		[k: string]: unknown;
	};
}

export interface ToolResultEventResult {
	content?: ToolResultEvent["content"];
	isError?: boolean;
}

export interface SessionBeforeCompactEvent {
	type: "session_before_compact";
	preparation: { firstKeptEntryId: string; tokensBefore: number; [k: string]: unknown };
	[k: string]: unknown;
}

export interface SessionBeforeCompactResult {
	cancel?: boolean;
	compaction?: {
		summary: string;
		firstKeptEntryId: string;
		tokensBefore: number;
		estimatedTokensAfter?: number;
		[k: string]: unknown;
	};
}

export interface ExtensionAPI {
	on(
		event: "tool_call",
		handler: (event: ToolCallEvent, ctx: ExtensionContext) => ToolCallEventResult | Promise<ToolCallEventResult>,
	): () => void;
	on(
		event: "before_agent_start",
		handler: (event: BeforeAgentStartEvent, ctx: ExtensionContext) => void | Promise<void>,
	): () => void;
	on(
		event: "tool_result",
		handler: (
			event: ToolResultEvent,
			ctx: ExtensionContext,
		) => ToolResultEventResult | undefined | Promise<ToolResultEventResult | undefined>,
	): () => void;
	on(
		event: "message_end",
		handler: (event: MessageEndEvent, ctx: ExtensionContext) => void | Promise<void>,
	): () => void;
	on(
		event: "session_before_compact",
		handler: (
			event: SessionBeforeCompactEvent,
			ctx: ExtensionContext,
		) => SessionBeforeCompactResult | undefined | Promise<SessionBeforeCompactResult | undefined>,
	): () => void;
	on(event: string, handler: (event: never, ctx: ExtensionContext) => unknown): () => void;
	registerTool(tool: ToolDefinition): void;
	registerCommand?(
		name: string,
		options: { description?: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> | void },
	): void;
	/** 持久化非上下文会话数据（进 pi 会话日志） */
	appendEntry?(customType: string, data?: unknown): void;
	/** 注入进 LLM 上下文的 custom 消息（convertToLlm 转为 user 角色）；流式中默认 steer */
	sendMessage?(
		message: { customType: string; content: string | { type: "text"; text: string }[]; display?: boolean },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): void;
}

export type ExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>;

export type InlineExtension =
	| ExtensionFactory
	| {
			name: string;
			factory: ExtensionFactory;
			builtin?: boolean;
			hidden?: boolean;
			replaceable?: boolean;
			[k: string]: unknown;
	  };
