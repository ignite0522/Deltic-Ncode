/**
 * scope 校验：CIDR / 域名通配 / 排除项 / 时间窗。
 * 判定顺序：blocked 命中 → 硬拒绝；allowed（域名/CIDR）命中 → 放行；未命中 → 需确认。
 * 授权范围统一由 scope.json 声明——无代码级默认放行（私网目标也不例外）。
 */

import { lookup } from "node:dns/promises";
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ScopeConfigLike {
	allowed_domains?: string[];
	allowed_cidrs?: string[];
	blocked?: string[];
	time_window?: string;
}

export type Verdict = { action: "allow" } | { action: "deny"; reason: string } | { action: "confirm"; reason: string };

export function ipToUint32(ip: string): number | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
	if (!m) return null;
	const parts = m.slice(1).map(Number);
	if (parts.some((p) => p > 255)) return null;
	// eslint-disable-next-line no-bitwise
	return parts.reduce((acc, p) => (acc << 8) + p, 0) >>> 0;
}

export function cidrMatch(ip: string, cidr: string): boolean {
	const [range, bitsRaw] = cidr.split("/");
	const base = ipToUint32(range);
	const target = ipToUint32(ip);
	if (base === null || target === null) return false;
	const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
	if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
	// eslint-disable-next-line no-bitwise
	const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
	// eslint-disable-next-line no-bitwise
	return (base & mask) === (target & mask);
}

/** 域名模式：精确或 *.suffix（含自身）。pattern 为 IP 时退化为 cidr/32。 */
export function domainMatch(host: string, pattern: string): boolean {
	const h = host.toLowerCase();
	const p = pattern.toLowerCase();
	if (ipToUint32(p) !== null) return cidrMatch(h, p);
	if (p.startsWith("*.")) {
		const suffix = p.slice(2);
		return h === suffix || h.endsWith(`.${suffix}`);
	}
	return h === p;
}

function matchAny(
	host: string,
	patterns: string[] | undefined,
	test: (h: string, p: string) => boolean,
): string | null {
	if (!patterns) return null;
	for (const p of patterns) {
		if (test(host, p)) return p;
	}
	return null;
}

function inTimeWindow(scope: ScopeConfigLike): boolean {
	if (!scope.time_window) return true;
	const [start, end] = scope.time_window.split("/");
	if (!start || !end) return true;
	const now = new Date();
	return now >= new Date(start) && now <= new Date(`${end}T23:59:59`);
}

/** 永久排除项（与 scope.json 无关的硬底线）：gov.cn / edu.cn / mil 及其子域，任何工具都不得访问 */
const HARD_BLOCKED_RE = /(^|\.)(gov\.cn|edu\.cn|mil)\.?$/i;

function hardBlockedBy(host: string): string | null {
	return HARD_BLOCKED_RE.test(host.trim()) ? "gov.cn/edu.cn/mil 为永久排除项" : null;
}

function blockedBy(host: string, scope: ScopeConfigLike): string | null {
	// 硬底线优先于一切配置：即使 scope.json 的 allowed_domains 误配也拒绝
	const hard = hardBlockedBy(host);
	if (hard) return hard;
	// blocked 支持 CIDR：默认放行内网后，它是排除内网网段的唯一途径（allowed_cidrs 同款判定）
	const hit = matchAny(host, scope.blocked, (h, p) =>
		/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(p) ? cidrMatch(h, p) : domainMatch(h, p),
	);
	return hit ? `blocked 规则命中: ${hit}` : null;
}

function allowedBy(host: string, scope: ScopeConfigLike): string | null {
	const domHit = matchAny(host, scope.allowed_domains, domainMatch);
	if (domHit) return `allowed_domains: ${domHit}`;
	const cidrHit = matchAny(host, scope.allowed_cidrs, (h, p) => cidrMatch(h, p));
	if (cidrHit) return `allowed_cidrs: ${cidrHit}`;
	return null;
}

export function timeWindowError(scope: ScopeConfigLike): string | null {
	return inTimeWindow(scope) ? null : `超出授权时间窗 ${scope.time_window}`;
}

/** 私网 IPv4 分类（仅 pivot 隧道启发式使用；授权判定不默认放行私网，见 checkIp/checkTarget/checkCidr）。 */
const PRIVATE_CIDRS = [
	"127.0.0.0/8",
	"10.0.0.0/8",
	"172.16.0.0/12",
	"192.168.0.0/16",
	"100.64.0.0/10",
	"169.254.0.0/16",
];

export function isPrivateIpv4(ip: string): boolean {
	return PRIVATE_CIDRS.some((c) => cidrMatch(ip, c));
}

/** CIDR a 是否整体落在 CIDR b 内（b 掩码不长于 a 且包含 a 的网络地址） */
export function cidrContainedBy(cidr: string, container: string): boolean {
	const [base] = cidr.split("/");
	const tBits = Number(cidr.split("/")[1] ?? 32);
	const cBits = Number(container.split("/")[1] ?? 32);
	return Number.isInteger(tBits) && Number.isInteger(cBits) && cBits <= tBits && cidrMatch(base, container);
}

/**
 * CIDR 目标判定（如 10.0.171.0/24）：与 blocked CIDR 有交集 → deny；
 * 整段落在 allowed_cidrs 内 → allow；其余 → confirm。
 * （checkIp 只吃单 IP， CIDR 串会因解析失败误入 confirm——headless 下即拒绝）
 */
export function checkCidr(cidr: string, scope: ScopeConfigLike): Verdict {
	const twErr = timeWindowError(scope);
	if (twErr) return { action: "deny", reason: twErr };
	for (const p of scope.blocked ?? []) {
		if (!/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(p)) continue;
		if (cidrContainedBy(cidr, p) || cidrContainedBy(p, cidr))
			return { action: "deny", reason: `目标 ${cidr} 与排除项 ${p} 有交集` };
	}
	const containers = scope.allowed_cidrs ?? [];
	if (containers.some((c) => cidrContainedBy(cidr, c))) return { action: "allow" };
	return { action: "confirm", reason: `目标 ${cidr} 不在授权范围内，需要确认` };
}

/**
 * 归一化 v4-mapped IPv6（含 Node URL 带括号、压缩十六进制形态）：
 * ::ffff:203.0.113.10 / [::ffff:cb00:710a] → 203.0.113.10，还原成 dotted 走 IP 判定，
 * 堵住 checkTarget 把映射地址当域名（DNS 失败→confirm）的编码绕过。
 */
function normalizeV4Mapped(host: string): string {
	let h = host.trim().toLowerCase();
	if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
	const dotted = h.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
	if (dotted) return dotted[1];
	const hex = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
	if (hex) {
		const hi = Number.parseInt(hex[1], 16);
		const lo = Number.parseInt(hex[2], 16);
		return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
	}
	return h;
}

/**
 * 校验目标（域名或 IP）。
 * - blocked 命中 → deny
 * - allowed（域名/解析后 IP）命中 → allow
 * - 未命中 → confirm
 */
export async function checkTarget(host: string, scope: ScopeConfigLike): Promise<Verdict> {
	const target = normalizeV4Mapped(host);
	const twErr = timeWindowError(scope);
	if (twErr) return { action: "deny", reason: twErr };

	const blocked = blockedBy(target, scope);
	if (blocked) return { action: "deny", reason: `目标 ${host} 在排除项中（${blocked}）` };

	const directHit = allowedBy(target, scope);
	if (directHit) return { action: "allow" };

	// 域名未命中 → 尝试解析 IP 后按 CIDR 判定
	if (ipToUint32(target) === null) {
		let ips: string[];
		try {
			ips = (await lookup(target, { all: true })).map((r) => r.address);
		} catch {
			return { action: "confirm", reason: `目标 ${host} 不在授权范围内（域名解析失败）` };
		}
		for (const ip of ips) {
			const b = blockedBy(ip, scope);
			if (b) return { action: "deny", reason: `目标 ${host} 解析到 ${ip}，在排除项中（${b}）` };
			const hit = allowedBy(ip, scope);
			if (hit) return { action: "allow" };
		}
	}

	return { action: "confirm", reason: `目标 ${host} 不在授权范围内，需要确认` };
}

/** 单值（无 DNS）快速判定：用于已知 IP 的资产。 */
export function checkIp(ip: string, scope: ScopeConfigLike): Verdict {
	const twErr = timeWindowError(scope);
	if (twErr) return { action: "deny", reason: twErr };
	const blocked = blockedBy(ip, scope);
	if (blocked) return { action: "deny", reason: `目标 ${ip} 在排除项中（${blocked}）` };
	const hit = allowedBy(ip, scope);
	if (hit) return { action: "allow" };
	return { action: "confirm", reason: `目标 ${ip} 不在授权范围内，需要确认` };
}

/**
 * 无 DNS 判定：bash 门禁用。bash 命令里的字符串可能是 payload/文件名，
 * 不能为它们做解析或弹确认——只关心显式 blocked 硬拒，其余一律放行。
 */
export function checkHostNoDns(host: string, scope: ScopeConfigLike): Verdict {
	const twErr = timeWindowError(scope);
	if (twErr) return { action: "deny", reason: twErr };
	const blocked = blockedBy(host, scope);
	if (blocked) return { action: "deny", reason: `命令引用了排除项目标 ${host}（${blocked}）` };
	return { action: "confirm", reason: `目标 ${host} 不在授权范围内` };
}

// ---------------------------------------------------------------------------
// scope.json 实时读取 / 原子写入（WebUI 热配置）
// ---------------------------------------------------------------------------

export function scopeFilePath(projectDir: string): string {
	return join(projectDir, "scope.json");
}

interface LiveCacheEntry {
	mtimeMs: number;
	size: number;
	scope: ScopeConfigLike;
}

const LIVE_CACHE = new Map<string, LiveCacheEntry>();
const LAST_GOOD = new Map<string, ScopeConfigLike>();

/**
 * 实时读取 scope.json：mtime+size 未变走缓存；损坏回退 last-good；
 * 文件缺失回退空对象（gate 的 BLOCKED_RE 硬底线仍兜底）。
 * 主代理、worker、嵌套子代理各进程共用该语义——文件一改，下一次判定立即生效。
 */
export function readScopeLive(projectDir: string): ScopeConfigLike {
	const file = scopeFilePath(projectDir);
	let stat: { mtimeMs: number; size: number };
	try {
		const s = statSync(file);
		stat = { mtimeMs: s.mtimeMs, size: s.size };
	} catch (e) {
		LIVE_CACHE.delete(file);
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
		return LAST_GOOD.get(file) ?? {};
	}
	const hit = LIVE_CACHE.get(file);
	if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.scope;
	try {
		const scope = JSON.parse(readFileSync(file, "utf8")) as ScopeConfigLike;
		LIVE_CACHE.set(file, { ...stat, scope: scope });
		LAST_GOOD.set(file, scope);
		return scope;
	} catch {
		LIVE_CACHE.delete(file);
		return LAST_GOOD.get(file) ?? {};
	}
}

/** scope 实时代理：属性访问即读最新文件。gate/http/recon 无需感知缓存与热更新。 */
export function liveScope(projectDir: string): ScopeConfigLike {
	const target: ScopeConfigLike = {};
	const handler: ProxyHandler<ScopeConfigLike> = {
		get(_t, prop) {
			const scope = readScopeLive(projectDir) as unknown as Record<string | symbol, unknown>;
			const value = scope[prop];
			return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(scope) : value;
		},
		has(_t, prop) {
			return prop in (readScopeLive(projectDir) as object);
		},
		ownKeys() {
			return Reflect.ownKeys(readScopeLive(projectDir) as object);
		},
		getOwnPropertyDescriptor(_t, prop) {
			const desc = Reflect.getOwnPropertyDescriptor(readScopeLive(projectDir) as object, prop);
			if (desc) desc.configurable = true;
			return desc;
		},
	};
	return new Proxy(target, handler) as ScopeConfigLike;
}

/** 校验 scope.json 文本：JSON 对象 + 字段类型；返回规范化后的对象。 */
export function validateScopeText(raw: string): ScopeConfigLike {
	const obj = JSON.parse(raw) as unknown;
	if (obj === null || typeof obj !== "object" || Array.isArray(obj)) throw new Error("scope.json 必须是 JSON 对象");
	const record = obj as Record<string, unknown>;
	const stringArray = (value: unknown, name: string): string[] | undefined => {
		if (value === undefined) return undefined;
		if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
			throw new Error(`${name} 必须是字符串数组`);
		return value as string[];
	};
	const out: ScopeConfigLike = {};
	const domains = stringArray(record.allowed_domains, "allowed_domains");
	if (domains) out.allowed_domains = domains;
	const cidrs = stringArray(record.allowed_cidrs, "allowed_cidrs");
	if (cidrs) out.allowed_cidrs = cidrs;
	const blocked = stringArray(record.blocked, "blocked");
	if (blocked) out.blocked = blocked;
	if (record.time_window !== undefined) {
		if (typeof record.time_window !== "string") throw new Error(`time_window 必须是 "start/end" 字符串`);
		out.time_window = record.time_window;
	}
	return out;
}

/**
 * WebUI 写入红线：blocked 只增不减；time_window 只能收紧（缺省视为放宽）。
 * 硬底线（gov.cn/edu.cn/mil）由 gate 的 BLOCKED_RE 兜底，与此无关。
 */
export function enforceScopeRedLines(prev: ScopeConfigLike, next: ScopeConfigLike): void {
	const prevBlocked = prev.blocked ?? [];
	const nextBlocked = next.blocked ?? [];
	const missing = prevBlocked.filter((rule) => !nextBlocked.includes(rule));
	if (missing.length) throw new Error(`blocked 项不可移除：${missing.join(", ")}`);
	if (prev.time_window) {
		if (!next.time_window) throw new Error("time_window 不可移除（只能收紧）");
		const [prevStart, prevEnd] = prev.time_window.split("/");
		const [nextStart, nextEnd] = next.time_window.split("/");
		if (prevStart && nextStart && nextStart < prevStart)
			throw new Error(`time_window 只能收紧（开始时间早于原窗口 ${prev.time_window}）`);
		if (prevEnd && nextEnd && nextEnd > prevEnd)
			throw new Error(`time_window 只能收紧（结束时间晚于原窗口 ${prev.time_window}）`);
	}
}

/** 原子写 scope.json（tmp+rename），规范化为 2 空格缩进；写入后刷新实时缓存。 */
export function writeScopeFile(projectDir: string, raw: string): ScopeConfigLike {
	const scope = validateScopeText(raw);
	const file = scopeFilePath(projectDir);
	const tmp = join(projectDir, ".scope.json.tmp");
	writeFileSync(tmp, `${JSON.stringify(scope, null, 2)}\n`, "utf8");
	renameSync(tmp, file);
	try {
		const s = statSync(file);
		LIVE_CACHE.set(file, { mtimeMs: s.mtimeMs, size: s.size, scope: scope });
		LAST_GOOD.set(file, scope);
	} catch {
		/* 缓存刷新失败不影响写入结果 */
	}
	return scope;
}
