/**
 * 当前活动隧道登记（进程内动态状态，随进程隔离——worker 间互不影响）：
 * pivot start/start_neoreg 成功时写入，stop 时清除。
 * 路由带网段过滤：缺省取隧道入口 host 的 /24（跳板/隧道 URL 所在 C 段），
 * pivot 的 routes 参数可指定多网段；范围外的内网目标直连不劫持。
 */

import { cidrMatch, ipToUint32, isPrivateIpv4 } from "../scope.ts";

interface TunnelEntry {
	addr: string;
	routes: string[];
}

let currentTunnel: TunnelEntry | undefined;

const stripScheme = (s: string): string => s.replace(/^socks5:\/\//, "");

/** 入口 host 为 IP 时取其 /24 作缺省路由网段；域名入口不自动路由（agent 需显式 routes） */
function defaultRoutes(addr: string): string[] {
	const i = addr.lastIndexOf(":");
	const host = i > 0 ? addr.slice(0, i) : addr;
	const u32 = ipToUint32(host);
	if (u32 === null) return [];
	const masked = (u32 & 0xffffff00) >>> 0;
	const base = [(masked >>> 24) & 255, (masked >>> 16) & 255, (masked >>> 8) & 255, masked & 255].join(".");
	return [`${base}/24`];
}

/**
 * @param routeHost 缺省路由所依据的机器（relay 跳板 IP / neoreg URL host）。
 *   不传则用 socks 入口地址——pivot 的入口恒为 127.0.0.1，不传会算出 127.0.0.0/24，内网目标全不命中。
 */
export function setTunnel(socks: string, routes?: string, routeHost?: string): void {
	const addr = stripScheme(socks);
	const list = routes
		? routes
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean)
		: defaultRoutes(routeHost ?? addr);
	currentTunnel = { addr, routes: list };
}

export function getTunnel(): TunnelEntry | undefined {
	return currentTunnel;
}

export function clearTunnel(socks?: string): void {
	if (!socks || currentTunnel?.addr === stripScheme(socks)) currentTunnel = undefined;
}

/** 纯 IP 字面量的内网/环回判定（不解析域名；域名字面量按公网处理，可显式传 socks） */
export function isPrivateHost(host: string): boolean {
	return ipToUint32(host) !== null && isPrivateIpv4(host);
}

/** web/tcp 出口解析：显式 socks 参数 > 当前隧道且目标命中其路由网段 > 全局 config.proxy */
export function resolveProxy(explicit: string | undefined, host: string, configProxy?: string): string | undefined {
	if (explicit) return stripScheme(explicit);
	const t = currentTunnel;
	if (t && t.routes.length > 0 && isPrivateHost(host) && t.routes.some((c) => cidrMatch(host, c))) return t.addr;
	return configProxy;
}
