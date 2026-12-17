import { type Static, Type } from "@sinclair/typebox";
import { isSessionAllowed, markSessionAllowed, serializeConfirm } from "../gate.ts";
import type { ExtensionContext, ToolDefinition } from "../pi-types.ts";
import { checkTarget, type ScopeConfigLike } from "../scope.ts";
import type { Store } from "../store.ts";
import { proxiedFetch, type WebResponse } from "./socks5.ts";
import { resolveProxy } from "./tunnel-state.ts";

export interface HttpDeps {
	scope: ScopeConfigLike;
	store: Store;
	appendEntry?: (entry: { customType: string; data?: unknown }) => void;
	confirm?: (title: string, message: string) => Promise<boolean>;
	/** 全局 http 代理（config.proxy）；内网目标自动走当前 pivot 隧道，socks 参数可显式指定 */
	proxy?: string;
}

const HttpParams = Type.Object({
	url: Type.String({ description: "完整 URL" }),
	method: Type.Optional(Type.String({ description: "HTTP 方法，默认 GET" })),
	headers: Type.Optional(Type.Record(Type.String(), Type.String())),
	body: Type.Optional(Type.String()),
	follow_redirects: Type.Optional(Type.Boolean({ description: "默认 false，渗透需看见 302" })),
	timeout_ms: Type.Optional(Type.Number({ description: "默认 15000" })),
	socks: Type.Optional(
		Type.String({ description: "SOCKS5 127.0.0.1:port（pivot 隧道）；缺省内网目标自动走当前隧道" }),
	),
	direct: Type.Optional(Type.Boolean({ description: "true 强制直连（不走隧道/代理）" })),
});

const MAX_BODY = 16 * 1024;

function truncateBody(body: string): string {
	if (body.length <= MAX_BODY) return body;
	const half = Math.floor(MAX_BODY / 2);
	return `${body.slice(0, half)}\n...[截断，共 ${body.length} 字符]...\n${body.slice(-half)}`;
}

export function makeHttpTool(deps: HttpDeps): ToolDefinition {
	return {
		name: "http",
		label: "HTTP 请求",
		description:
			"向任意授权目标发送 HTTP 请求并返回响应（状态码、响应头、截断的响应体）。" +
			"支持自定义 method/headers/body，默认不跟随重定向。范围外目标会被权限门拦截。",
		promptSnippet: "http: 向授权目标发送自定义 HTTP 请求（渗透验证的基础工具）",
		parameters: HttpParams,
		executionMode: "parallel",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
			const url = String(params.url);
			const method = String(params.method ?? "GET").toUpperCase();

			// 门内校验（tool_call 拦截之外再确认一次，双保险：直接调用 execute 的路径也受保护）
			// 会话缓存与 gate 共用：gate 已确认过的目标不再重复弹窗（并发弹窗会被 pi 顶掉导致永久卡死）
			const host = new URL(url).hostname;
			const verdict = await checkTarget(host, deps.scope);
			if (verdict.action === "deny") {
				return {
					content: [{ type: "text", text: `拒绝：${verdict.reason}` }],
					details: { blocked: true },
					isError: true,
				};
			}
			if (verdict.action === "confirm" && !isSessionAllowed("http", host)) {
				const confirmFn =
					deps.confirm ?? (ctx.ui?.confirm ? (t: string, m: string) => ctx.ui!.confirm!(t, m) : undefined);
				if (!confirmFn) {
					deps.store.audit("http", host, "deny", "范围外且无人值守");
					return {
						content: [{ type: "text", text: `拒绝：${verdict.reason}（无人值守默认拒绝）` }],
						details: { blocked: true },
						isError: true,
					};
				}
				const ok = await serializeConfirm(async () => {
					if (isSessionAllowed("http", host)) return true;
					return confirmFn("范围外目标", `${verdict.reason}。允许本次访问？`);
				});
				deps.store.audit("http", host, ok ? "allow" : "deny", verdict.reason);
				deps.appendEntry?.({
					customType: "ncode_scope_decision",
					data: { tool: "http", target: host, decision: ok ? "allow" : "deny", reason: verdict.reason },
				});
				if (!ok)
					return {
						content: [{ type: "text", text: `拒绝：${verdict.reason}` }],
						details: { blocked: true },
						isError: true,
					};
				markSessionAllowed("http", host);
			}

			const started = Date.now();
			let res: WebResponse;
			try {
				res = await proxiedFetch(
					url,
					{
						method,
						headers: (params.headers as Record<string, string> | undefined) ?? undefined,
						body: method === "GET" || method === "HEAD" ? undefined : (params.body as string | undefined),
						redirect: params.follow_redirects ? "follow" : "manual",
						signal: AbortSignal.timeout(Number(params.timeout_ms ?? 15000)),
					},
					resolveProxy(
						params.direct ? undefined : params.socks ? String(params.socks) : undefined,
						host,
						params.direct ? undefined : deps.proxy,
					),
				);
			} catch (e) {
				return {
					content: [{ type: "text", text: `请求失败: ${(e as Error).message}` }],
					details: {},
					isError: true,
				};
			}
			const elapsed = Date.now() - started;
			const body = await res.text();
			const respHeaders: Record<string, string> = {};
			res.headers.forEach((v, k) => {
				respHeaders[k] = v;
			});
			const headerLines = Object.entries(respHeaders)
				.map(([k, v]) => `${k}: ${v}`)
				.join("\n");
			const text = `HTTP ${res.status} ${res.statusText}（${elapsed}ms，最终 URL: ${res.url || url}）\n\n${headerLines}\n\n${truncateBody(body)}`;
			return {
				content: [{ type: "text", text }],
				details: { status: res.status, elapsed_ms: elapsed },
				structuredContent: {
					status: res.status,
					final_url: res.url || url,
					headers: respHeaders,
					body_length: body.length,
					body_sample: body.slice(0, 2048),
					elapsed_ms: elapsed,
				},
			};
		},
	};
}

export type HttpParamsType = Static<typeof HttpParams>;
