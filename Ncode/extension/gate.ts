/**
 * 权限门：挂在 pi 的 tool_call 事件上，fail-closed。
 * - http / 后续网络类工具：目标 scope 校验，范围外走 confirm（无人可问则拒绝）
 * - bash/powershell：best-effort，命令中出现 blocked 模式才拦（ponytail 天花板，见 design §7）
 * 决策写 audit 表 + pi.appendEntry。
 */

import type { ExtensionContext, ToolCallEvent, ToolCallEventResult } from "./pi-types.ts";
import type { ScopeConfigLike } from "./scope.ts";
import { checkCidr, checkHostNoDns, checkIp, checkTarget } from "./scope.ts";
import type { Store } from "./store.ts";

export interface GateDeps {
	scope: ScopeConfigLike;
	store: Store;
	appendEntry?: (entry: { customType: string; data?: unknown }) => void;
	/** 确认回调；缺失（headless/子代理）时默认拒绝 */
	confirm?: (title: string, message: string) => Promise<boolean>;
	/** 无人值守 worker：范围外直接放行（不写共享会话缓存），缓存只归主代理交互会话 */
	autoAllow?: boolean;
}

const sessionAllowed = new Set<string>();

function isRpcWorker(): boolean {
	return process.env.NCODE_RPC_WORKER === "1";
}

/** 会话内放行缓存：gate 与工具内部校验共用，同一目标只问一次 */
export function isSessionAllowed(tool: string, target: string): boolean {
	return sessionAllowed.has(`${tool}:${target}`);
}

export function markSessionAllowed(tool: string, target: string): void {
	sessionAllowed.add(`${tool}:${target}`);
}

/**
 * 串行化确认弹窗。pi 的扩展对话框共用一个编辑器槽位：并发打开时新的顶掉旧的，
 * 被顶掉的 promise 永不 resolve——并发 await confirm 会把 agent 永久卡在 working。
 */
let confirmChain: Promise<unknown> = Promise.resolve();

export function serializeConfirm<T>(fn: () => Promise<T>): Promise<T> {
	const run = confirmChain.then(fn);
	confirmChain = run.catch(() => {});
	return run;
}

async function decide(
	deps: GateDeps,
	tool: string,
	target: string,
	kind: "domain" | "ip" | "cidr",
): Promise<ToolCallEventResult | undefined> {
	const verdict =
		kind === "ip"
			? checkIp(target, deps.scope)
			: kind === "cidr"
				? checkCidr(target, deps.scope)
				: await checkTarget(target, deps.scope);
	if (verdict.action === "allow") return undefined;

	if (verdict.action === "deny") {
		deps.store.audit(tool, target, "deny", verdict.reason);
		return { block: true, reason: verdict.reason };
	}

	// 独立 worker 无人值守：范围外直接放行，不写共享缓存，避免主代理跳过自己的确认
	if (deps.autoAllow) {
		deps.store.audit(tool, target, "allow", "worker 无人值守自动放行范围外目标");
		return undefined;
	}

	// RPC worker 无人值守：scope confirm 在代码层直接放行；deny（硬底线/时间窗）已在上方返回
	if (isRpcWorker()) {
		deps.store.audit(tool, target, "allow", "RPC worker 自动放行范围外目标");
		markSessionAllowed(tool, target);
		return undefined;
	}

	if (isSessionAllowed(tool, target)) {
		deps.store.audit(tool, target, "allow", "会话内已放行");
		return undefined;
	}
	if (!deps.confirm) {
		deps.store.audit(tool, target, "deny", "范围外且无人值守，默认拒绝");
		return {
			block: true,
			reason: `${verdict.reason}（无人值守模式默认拒绝；在 scope.json 中加入该目标或人工交互重试）`,
		};
	}
	const ok = await serializeConfirm(async () => {
		// 排队等待期间同目标可能已被前一个确认放行
		if (isSessionAllowed(tool, target)) return true;
		return deps.confirm!("范围外目标", `${verdict.reason}。允许本次访问？`);
	});
	deps.store.audit(tool, target, ok ? "allow" : "deny", verdict.reason);
	deps.appendEntry?.({
		customType: "ncode_scope_decision",
		data: { tool, target, decision: ok ? "allow" : "deny", reason: verdict.reason },
	});
	if (ok) {
		markSessionAllowed(tool, target);
		return undefined;
	}
	return { block: true, reason: verdict.reason };
}

function extractHostFromUrl(raw: unknown): string | null {
	if (typeof raw !== "string" || raw.length === 0) return null;
	try {
		return new URL(raw).hostname || null;
	} catch {
		return null;
	}
}

const BLOCKED_RE = /(gov\.cn|edu\.cn|\.mil)/i;

const IP_TOKEN_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
const DOMAIN_TOKEN_RE = /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\b/gi;

/**
 * bash 门禁 v2：范围白名单语义。命令里出现的 IP/域名逐一按 scope 判定，
 * 只有显式 blocked 命中才拦——SSRF/隧道 payload 里的 127.0.0.1、内网 IP 是
 * 必要目标，不再误伤；BLOCKED_RE 保留作硬底线（scope.json 缺失时仍兜底）。
 */
function bashGate(deps: GateDeps, event: ToolCallEvent): ToolCallEventResult | undefined {
	const cmd = typeof event.input.command === "string" ? event.input.command : "";
	if (!cmd) return undefined;
	if (BLOCKED_RE.test(cmd)) {
		deps.store.audit(event.toolName, null, "deny", "命令包含排除项模式");
		return { block: true, reason: "命令疑似涉及排除项目标（gov.cn/edu.cn/mil 等），已拦截" };
	}
	const hosts = new Set<string>();
	for (const m of cmd.matchAll(IP_TOKEN_RE)) hosts.add(m[0]);
	for (const m of cmd.matchAll(DOMAIN_TOKEN_RE)) hosts.add(m[0].toLowerCase());
	for (const h of hosts) {
		const v = checkHostNoDns(h, deps.scope);
		if (v.action === "deny") {
			deps.store.audit(event.toolName, h, "deny", v.reason);
			return { block: true, reason: v.reason };
		}
	}
	return undefined;
}

const SCOPED_TOOLS = new Set([
	"portscan",
	"dirscan",
	"jsinfo",
	"tcp",
	"pivot",
	"ssh",
	"ftp",
	"mysql",
	"postgres",
	"ocr",
]);

export function makeGateHandler(deps: GateDeps) {
	return async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
		const d: GateDeps = {
			...deps,
			confirm:
				deps.confirm ??
				(() => {
					const ui = ctx.ui;
					return ui?.confirm ? (title: string, message: string) => ui.confirm(title, message) : undefined;
				})(),
		};

		if (event.toolName === "bash" || event.toolName === "powershell" || event.toolName === "cmd")
			return bashGate(d, event);

		if (event.toolName === "http") {
			const host = extractHostFromUrl(event.input.url);
			if (!host) return undefined;
			return decide(d, "http", host, "domain");
		}

		if (SCOPED_TOOLS.has(event.toolName)) {
			// 各工具目标参数名不一：portscan/jsinfo 用 targets、dirscan 用单数 target、
			// 内生客户端用 host、pivot 用 url/relay_host——逐一取，漏一个就是范围门绕过
			const t =
				event.input.targets ?? event.input.target ?? event.input.host ?? event.input.url ?? event.input.relay_host;
			if (typeof t === "string") {
				for (const raw of t.split(/[,\s]+/).filter(Boolean)) {
					const stripped = raw.replace(/^\w+:\/\//, "");
					// CIDR 整段校验（split 会吃掉掩码，需先判）
					if (/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(stripped)) {
						const verdict = await decide(d, event.toolName, stripped, "cidr");
						if (verdict) return verdict;
						continue;
					}
					const host = stripped.split(/[/:]/)[0];
					const kind = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? "ip" : "domain";
					const verdict = await decide(d, event.toolName, host, kind);
					if (verdict) return verdict;
				}
			}
		}
		return undefined;
	};
}
