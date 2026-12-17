/**
 * tcp：原生 TCP 交互（非 HTTP 协议原语）。
 * 一次性模式（缺省）：连接 → 发 payload → wait_ms 窗口收响应 → 断开。
 * 会话模式（session="名字"）：首调建立连接并保持，后续调用复用；两次调用间
 * 到达的数据缓冲在会话里，下次调用先排干再等新数据（telnet/SMTP 多轮协商用）。
 * gate 按 host 校验（SCOPED_TOOLS）。
 */

import { connect as netConnect, type Socket } from "node:net";
import { type TLSSocket, connect as tlsConnect } from "node:tls";
import { Type } from "@sinclair/typebox";
import type { ToolDefinition } from "../pi-types.ts";
import { socksDial } from "./socks5.ts";
import { resolveProxy } from "./tunnel-state.ts";

export function unescapePayload(s: string): string {
	return s.replace(/\\x([0-9a-fA-F]{2})|\\n|\\r|\\t|\\\\/g, (m, hex) => {
		if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16));
		return m === "\\n" ? "\n" : m === "\\r" ? "\r" : m === "\\t" ? "\t" : "\\";
	});
}

const RECV_CAP = 512 * 1024;
const SESSION_BUF_CAP = 512 * 1024;
const SESSION_IDLE_MS = 10 * 60_000;

type Sock = Socket | TLSSocket;

/** telnet 模式：剥离 IAC 序列，对 WILL/DO 一律回 DONT/WONT（拒绝一切协商）；状态跨 chunk 保持 */
class TelnetFilter {
	private pending: Buffer = Buffer.alloc(0);

	push(d: Buffer): { clean: Buffer; reply: Buffer } {
		const buf = Buffer.concat([this.pending, d]);
		const clean: number[] = [];
		const reply: number[] = [];
		let i = 0;
		while (i < buf.length) {
			const b = buf[i]!;
			if (b !== 0xff) {
				clean.push(b);
				i++;
				continue;
			}
			if (i + 1 >= buf.length) break;
			const cmd = buf[i + 1]!;
			if (cmd === 0xff) {
				clean.push(0xff);
				i += 2;
				continue;
			}
			if (cmd >= 0xfb && cmd <= 0xfe) {
				if (i + 2 >= buf.length) break;
				// WILL opt→DONT opt；DO opt→WONT opt
				reply.push(0xff, cmd === 0xfd ? 0xfc : 0xfe, buf[i + 2]!);
				i += 3;
				continue;
			}
			if (cmd === 0xfa) {
				// SB … IAC SE：整个子协商丢弃
				let j = i + 2;
				let end = -1;
				while (j + 1 < buf.length) {
					if (buf[j] === 0xff && buf[j + 1] === 0xf0) {
						end = j + 2;
						break;
					}
					j += buf[j] === 0xff ? 2 : 1;
				}
				if (end < 0) break;
				i = end;
				continue;
			}
			// 其他命令（NOP/AYT/…）单字节丢弃
			i += 2;
		}
		this.pending = buf.subarray(i);
		return { clean: Buffer.from(clean), reply: Buffer.from(reply) };
	}
}

interface TcpSession {
	sock: Sock;
	host: string;
	port: number;
	tls: boolean;
	telnet: boolean;
	telnetFilter?: TelnetFilter;
	chunks: Buffer[];
	received: number;
	dropped: number;
	lastActive: number;
}

const sessions = new Map<string, TcpSession>();

function destroySession(name: string): void {
	const s = sessions.get(name);
	if (!s) return;
	try {
		s.sock.destroy();
	} catch {
		/* already dead */
	}
	sessions.delete(name);
}

function gcSessions(): void {
	const now = Date.now();
	for (const [name, s] of sessions) {
		if (now - s.lastActive > SESSION_IDLE_MS) destroySession(name);
	}
}

/** socks 缺省直连；给 socks 时先 SOCKS5 拨号（已连上），TLS 在其上升级 */
async function dial(host: string, port: number, tls: boolean, socks: string | undefined): Promise<Sock> {
	// 挂 noop error 监听：控制流用 waitConnected/dead 的 once 监听，但 once 消耗后
	// 同一 socket 再发 error 就无监听 → 未捕获异常崩主进程（对端 RST 连击场景）
	if (!socks) {
		const sock = tls
			? tlsConnect({ host, port, servername: host, rejectUnauthorized: false })
			: netConnect({ host, port });
		sock.on("error", () => {});
		return sock;
	}
	const raw = await socksDial(socks, host, port);
	raw.on("error", () => {});
	if (!tls) return raw;
	const tlsSock = tlsConnect({ socket: raw, servername: host, rejectUnauthorized: false });
	tlsSock.on("error", () => {});
	return tlsSock;
}

function waitConnected(sock: Sock, tls: boolean, timeoutMs: number): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		// socks 直拨的裸 socket 已连上（无 connect 事件），直接放行
		if (!tls && sock.readyState === "open") return resolve();
		const t = setTimeout(() => reject(new Error(`连接超时（${timeoutMs}ms）`)), timeoutMs);
		sock.once(tls ? "secureConnect" : "connect", () => {
			clearTimeout(t);
			resolve();
		});
		sock.once("error", (e) => {
			clearTimeout(t);
			reject(e);
		});
	});
}

function renderTcpResult(
	header: string,
	data: Buffer,
): { content: { type: "text"; text: string }[]; details: Record<string, unknown> } {
	const text = data.toString("utf8");
	const printable = text.slice(0, 16 * 1024);
	const nonPrintable = [...printable].filter((c) => {
		const code = c.charCodeAt(0);
		return code < 0x20 && code !== 9 && code !== 10 && code !== 13;
	}).length;
	const lines = [header];
	if (printable.trim()) lines.push("", printable);
	if (data.length > 0 && (printable.length === 0 || nonPrintable > printable.length * 0.1))
		lines.push("", `[hex 前 256 字节] ${data.subarray(0, 256).toString("hex")}`);
	return { content: [{ type: "text", text: lines.join("\n") }], details: {} };
}

export function makeTcpTool(deps?: { proxy?: string }): ToolDefinition {
	return {
		name: "tcp",
		label: "原生 TCP",
		description:
			"原生 TCP 协议交互：连接 host:port，可选发送 payload，收集响应文本（二进制附 hex）。" +
			'一次性模式（缺省）收完即断；session="名字" 保持连接多轮交互（SMTP/POP3/redis 会话），' +
			"两次调用间到达的数据会缓冲并在下次调用返回；close=true 关闭会话。" +
			"telnet=true 处理 23 端口：自动拒绝 IAC 协商并从输出剥离控制序列。" +
			"socks 可指向 pivot 隧道；全局 proxy 配置为 socks5:// 时缺省走全局。" +
			"先 portscan 发现端口再交互。",
		promptSnippet: "tcp: 原生 TCP 交互（banner/会话多轮/telnet/redis/smtp/二进制 payload，支持隧道）",
		parameters: Type.Object({
			host: Type.String({ description: "目标主机（IP 或域名）" }),
			port: Type.Number({ description: "目标端口" }),
			payload: Type.Optional(Type.String({ description: "连接后发送的数据，支持 \\n \\r \\t \\xHH 转义" })),
			payload_hex: Type.Optional(Type.String({ description: "二进制 payload（hex 编码），优先于 payload" })),
			tls: Type.Optional(Type.Boolean({ description: "true 走 TLS（465/993/995/8443 等）" })),
			socks: Type.Optional(
				Type.String({ description: "SOCKS5 代理 127.0.0.1:port（pivot 隧道）；内网目标缺省自动走当前隧道" }),
			),
			direct: Type.Optional(Type.Boolean({ description: "true 强制直连（不走隧道/代理）" })),
			session: Type.Optional(
				Type.String({ description: "会话名：给定时保持连接（首调建立、后续复用），适合多轮协议交互" }),
			),
			telnet: Type.Optional(
				Type.Boolean({
					description: "true 走 telnet 模式：自动拒绝 IAC 协商并从输出剥离，适合 23 端口 BBS/路由器/老设备",
				}),
			),
			close: Type.Optional(Type.Boolean({ description: "true 时关闭并移除该会话（需 session）" })),
			read_lines: Type.Optional(Type.Number({ description: "收到 N 行（\\n 计数）即返回；缺省收满 wait_ms 窗口" })),
			wait_ms: Type.Optional(Type.Number({ description: "接收窗口毫秒，默认 3000；会话模式缓冲有数据时立即返回" })),
			timeout_ms: Type.Optional(Type.Number({ description: "连接超时毫秒，默认 5000" })),
		}),
		executionMode: "parallel",
		async execute(_toolCallId, params) {
			const host = String(params.host ?? "").trim();
			const port = Number(params.port);
			if (!host || !Number.isInteger(port) || port <= 0 || port > 65535)
				return { content: [{ type: "text", text: "参数错误：需要 host 与有效 port" }], details: {}, isError: true };
			const connectTimeout = Number(params.timeout_ms ?? 5000);
			const waitMs = Number(params.wait_ms ?? 3000);
			const maxLines = Number(params.read_lines ?? 0);
			const sessionName =
				typeof params.session === "string" && params.session.trim() ? params.session.trim() : undefined;
			const socks = params.direct
				? undefined
				: resolveProxy(
						params.socks ? String(params.socks) : undefined,
						host,
						deps?.proxy?.startsWith("socks5") ? deps.proxy : undefined,
					);

			if (sessionName) {
				gcSessions();
				if (params.close) {
					const existed = sessions.has(sessionName);
					destroySession(sessionName);
					return {
						content: [{ type: "text", text: `会话 ${sessionName} 已关闭${existed ? "" : "（原本不存在）"}` }],
						details: { closed: true, existed },
					};
				}
			}

			let payloadBuf: Buffer | undefined;
			if (params.payload_hex) payloadBuf = Buffer.from(String(params.payload_hex).replace(/\s+/g, ""), "hex");
			else if (params.payload) payloadBuf = Buffer.from(unescapePayload(String(params.payload)), "utf8");

			// ---- 会话模式 ----
			if (sessionName) {
				let s = sessions.get(sessionName);
				const telnet = Boolean(params.telnet);
				const stale =
					s &&
					(s.host !== host ||
						s.port !== port ||
						Boolean(params.tls) !== s.tls ||
						telnet !== s.telnet ||
						s.sock.destroyed);
				if (stale) destroySession(sessionName);
				s = sessions.get(sessionName);
				if (!s) {
					let sock: Sock | undefined;
					try {
						sock = await dial(host, port, Boolean(params.tls), socks);
						s = {
							sock,
							host,
							port,
							tls: Boolean(params.tls),
							telnet,
							telnetFilter: telnet ? new TelnetFilter() : undefined,
							chunks: [],
							received: 0,
							dropped: 0,
							lastActive: Date.now(),
						};
						sock.on("data", (d: Buffer) => {
							if (s!.telnetFilter) {
								const { clean, reply } = s!.telnetFilter.push(d);
								if (reply.length) s!.sock.write(reply);
								d = clean;
							}
							if (s!.received + d.length > SESSION_BUF_CAP) {
								s!.dropped += d.length;
								return;
							}
							s!.chunks.push(d);
							s!.received += d.length;
						});
						sock.on("error", () => {});
						// 不由会话保活进程（空闲会话随进程结束，也避免测试泄漏句柄）
						sock.unref();
						await waitConnected(sock, Boolean(params.tls), connectTimeout);
						sessions.set(sessionName, s);
					} catch (e) {
						// 拨号成功但握手/超时失败时 socket 已建立，必须销毁
						try {
							sock?.destroy();
						} catch {
							/* ignore */
						}
						return {
							content: [
								{
									type: "text",
									text: `连接失败 ${host}:${port}${params.tls ? " (TLS)" : ""}: ${(e as Error).message}`,
								},
							],
							details: { connected: false },
							isError: true,
						};
					}
				}
				s.lastActive = Date.now();
				const sentNote = payloadBuf?.length ? `，发送 ${payloadBuf.length} 字节` : "";
				if (payloadBuf?.length) s.sock.write(payloadBuf);

				// 缓冲已有数据且本次未发送 → 立即排干；否则等新数据
				if (s.received === 0 || payloadBuf?.length) {
					const deadline = Date.now() + waitMs;
					while (Date.now() < deadline) {
						if (s.received > 0 && (maxLines <= 0 || lineCountOf(s.chunks) >= maxLines)) break;
						await new Promise((r) => setTimeout(r, 20));
					}
				}
				const data = Buffer.concat(s.chunks);
				s.chunks = [];
				s.received = 0;
				const dropped = s.dropped;
				s.dropped = 0; // 只报本次调用期间的溢出，别把历史计数一直挂在结果里
				const { content, details } = renderTcpResult(
					`TCP ${host}:${port} [session=${sessionName}${s.sock.destroyed ? ", 已断开" : ", 保持中"}]${sentNote}，接收 ${data.length} 字节${dropped ? `（缓冲溢出丢弃 ${dropped} 字节）` : ""}`,
					data,
				);
				return {
					content,
					details: { ...details, received: data.length, session: sessionName, alive: !s.sock.destroyed },
				};
			}

			// ---- 一次性模式 ----
			const sock = await dial(host, port, Boolean(params.tls), socks);
			const chunks: Buffer[] = [];
			let received = 0;
			let lineResolver: (() => void) | undefined;
			const telnetFilter = params.telnet ? new TelnetFilter() : undefined;
			const lineCount = () => Buffer.concat(chunks).toString("latin1").split("\n").length - 1;
			sock.on("data", (d: Buffer) => {
				if (telnetFilter) {
					const { clean, reply } = telnetFilter.push(d);
					if (reply.length) sock.write(reply);
					d = clean;
				}
				chunks.push(d);
				received += d.length;
				if (received > RECV_CAP) sock.destroy();
				else if (maxLines > 0 && lineCount() >= maxLines) lineResolver?.();
			});
			const dead = new Promise<void>((r) => {
				sock.once("close", r);
				sock.once("error", r);
			});
			try {
				await waitConnected(sock, Boolean(params.tls), connectTimeout);
			} catch (e) {
				sock.destroy();
				return {
					content: [
						{
							type: "text",
							text: `连接失败 ${host}:${port}${params.tls ? " (TLS)" : ""}: ${(e as Error).message}`,
						},
					],
					details: { connected: false },
					isError: true,
				};
			}

			if (payloadBuf?.length) sock.write(payloadBuf);
			await new Promise<void>((resolve) => {
				lineResolver = resolve;
				if (maxLines > 0 && lineCount() >= maxLines) return resolve();
				const timer = setTimeout(resolve, waitMs);
				void dead.then(() => {
					clearTimeout(timer);
					resolve();
				});
			});
			sock.destroy();
			const data = Buffer.concat(chunks);
			const { content, details } = renderTcpResult(
				`TCP ${host}:${port}${params.tls ? " (TLS)" : ""} — 已连接${payloadBuf?.length ? `，发送 ${payloadBuf.length} 字节` : ""}，接收 ${received} 字节`,
				data,
			);
			if (received === 0) content[0].text += "\n（无响应数据）";
			return { content, details: { ...details, received, connected: true } };
		},
	};
}

function lineCountOf(chunks: Buffer[]): number {
	return Buffer.concat(chunks).toString("latin1").split("\n").length - 1;
}
