/**
 * SOCKS5 拨号与 web 请求代理：
 * - socksDial：ssh/mysql/pg/ftp/tcp 经 pivot 本地 SOCKS5（127.0.0.1:listen_port）进内网；
 * - socksHttp：HTTP(S) over SOCKS5（bun/node fetch 均不支持 socks 代理，用 node:http createConnection 自实现）；
 * - proxiedFetch：web 工具统一出口——socks（socks5:// 或裸 host:port 隧道形态）走 socksHttp，
 *   http(s):// 代理走 bun 原生 proxy 选项（node 源码模式走 undici ProxyAgent）。
 */

import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { SocksClient } from "socks";

/** http 代理 Agent 缓存（按代理地址复用；未使用代理时不创建） */
const httpProxyAgents = new Map<string, unknown>();

export async function socksDial(
	proxy: string,
	destHost: string,
	destPort: number,
	timeoutMs = 10_000,
): Promise<Socket> {
	// 模型常把配置里的 socks5://host:port 原样传进 ssh/ftp/mysql/pg 的 socks 参数，统一在这里剥
	const cleaned = proxy.startsWith("socks5://") ? proxy.slice("socks5://".length) : proxy;
	const i = cleaned.lastIndexOf(":");
	const host = cleaned.slice(0, i);
	const port = Number(cleaned.slice(i + 1));
	if (!host || !Number.isInteger(port) || port <= 0 || port > 65535)
		throw new Error(`SOCKS5 代理地址无效: ${proxy}（形如 127.0.0.1:1080）`);
	const { socket } = await SocksClient.createConnection({
		proxy: { host, port, type: 5 },
		command: "connect",
		destination: { host: destHost, port: destPort },
		timeout: timeoutMs,
	});
	return socket;
}

/** web 工具统一响应形状（fetch 与 socksHttp 两条路径都归一到此，调用方无感） */
export interface WebResponse {
	ok: boolean;
	status: number;
	statusText: string;
	url: string;
	headers: {
		forEach: (cb: (v: string, k: string) => void) => void;
		get: (k: string) => string | null;
		getSetCookie: () => string[];
	};
	text: () => Promise<string>;
	arrayBuffer: () => Promise<ArrayBuffer>;
}

interface SocksRequestInit {
	method?: string;
	headers?: Record<string, string>;
	body?: string;
	signal?: AbortSignal;
}

/** HTTP(S) over SOCKS5：拨号（https 再升级 TLS）→ node:http 走该 socket。不跟随重定向（渗透要看 302） */
export async function socksHttp(url: string, opts: SocksRequestInit, socks: string): Promise<WebResponse> {
	const u = new URL(url);
	const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
	const raw = await socksDial(socks, u.hostname, port);
	const sock =
		u.protocol === "https:" ? tlsConnect({ socket: raw, servername: u.hostname, rejectUnauthorized: false }) : raw;
	try {
		const res = await new Promise<IncomingMessage>((resolve, reject) => {
			// TLS 升级失败等 socket 级错误不经过 req，必须挂到 sock 上否则永久挂起
			sock.once("error", reject);
			const req = httpRequest(
				{
					host: u.hostname,
					port,
					path: `${u.pathname}${u.search}`,
					method: opts.method ?? "GET",
					headers: opts.headers,
					signal: opts.signal,
					createConnection: () => sock,
				} as RequestOptions,
				resolve,
			);
			req.on("error", reject);
			if (opts.body) req.write(opts.body);
			req.end();
		});
		const chunks: Buffer[] = [];
		for await (const c of res) chunks.push(c as Buffer);
		const body = Buffer.concat(chunks);
		const hdrs = new Map<string, string>();
		for (const [k, v] of Object.entries(res.headers))
			hdrs.set(k.toLowerCase(), Array.isArray(v) ? v.join(", ") : (v ?? ""));
		const setCookies = (res.headers["set-cookie"] as string[] | undefined) ?? [];
		return {
			ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
			status: res.statusCode ?? 0,
			statusText: res.statusMessage ?? "",
			url,
			headers: {
				forEach: (cb) => {
					hdrs.forEach((v, k) => {
						cb(v, k);
					});
				},
				get: (k: string) => hdrs.get(k.toLowerCase()) ?? null,
				getSetCookie: () => setCookies,
			},
			text: async () => body.toString("utf8"),
			arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
		};
	} finally {
		// 响应读完/失败都销毁拨号 socket，不留 ESTABLISHED/CLOSE_WAIT
		try {
			sock.destroy();
		} catch {
			/* ignore */
		}
	}
}

async function toWebResponse(fetchRes: Promise<Response>, url: string): Promise<WebResponse> {
	const res = await fetchRes;
	let bodyCache: Buffer | undefined;
	const getBody = async (): Promise<Buffer> => {
		if (!bodyCache) bodyCache = Buffer.from(await res.arrayBuffer());
		return bodyCache;
	};
	const hdrs = new Map<string, string>();
	res.headers.forEach((v, k) => {
		hdrs.set(k.toLowerCase(), v);
	});
	return {
		ok: res.ok,
		status: res.status,
		statusText: res.statusText,
		url: res.url || url,
		headers: {
			forEach: (cb) => {
				hdrs.forEach((v, k) => {
					cb(v, k);
				});
			},
			get: (k) => hdrs.get(k.toLowerCase()) ?? null,
			getSetCookie: () => res.headers.getSetCookie(),
		},
		text: async () => (await getBody()).toString("utf8"),
		arrayBuffer: async () =>
			(await getBody()).buffer.slice(
				bodyCache!.byteOffset,
				bodyCache!.byteOffset + bodyCache!.byteLength,
			) as ArrayBuffer,
	};
}

/** socks 形态判定：socks5:// 前缀或裸 host:port（隧道登记形态）→ 剥好后的地址；否则 undefined（http 代理） */
function normalizeSocks(proxy: string): string | undefined {
	if (proxy.startsWith("socks5://")) return proxy.slice("socks5://".length);
	if (!proxy.includes("://")) return proxy;
	return undefined;
}

/** web 工具统一出口：socks（隧道）走 socksHttp；http(s):// 代理 bun 走原生 proxy 选项，node 源码模式走 undici ProxyAgent */
export function proxiedFetch(url: string, init: RequestInit, proxy?: string): Promise<WebResponse> {
	if (!proxy) return toWebResponse(fetch(url, init), url);
	const socks = normalizeSocks(proxy);
	if (socks)
		return socksHttp(
			url,
			{
				method: init.method ? String(init.method) : undefined,
				headers: init.headers as Record<string, string> | undefined,
				body: typeof init.body === "string" ? init.body : undefined,
				signal: init.signal ?? undefined,
			},
			socks,
		);
	if (process.versions.bun) return toWebResponse(fetch(url, { ...init, proxy } as RequestInit), url);
	// 每个代理地址复用同一个 undici Agent：按请求新建会让连接池/agent 对象随请求数累积
	let agent = httpProxyAgents.get(proxy);
	if (!agent) {
		const req = createRequire(import.meta.url);
		try {
			agent = new (req("undici") as { ProxyAgent: new (uri: string) => unknown }).ProxyAgent(proxy);
		} catch {
			throw new Error(
				`全局 http 代理在 node 源码模式需安装 undici；当前环境不支持 proxy=${proxy}（编译版 bun 原生支持）`,
			);
		}
		httpProxyAgents.set(proxy, agent);
	}
	return toWebResponse(fetch(url, { ...init, dispatcher: agent } as RequestInit), url);
}
