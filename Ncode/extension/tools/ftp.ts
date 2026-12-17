/**
 * ftp：FTP 客户端（手写文本协议，无依赖）。list 列目录 / get 拉文件 / brute 口令尝试。
 * 支持经 pivot SOCKS5 打内网（控制与 PASV 数据连接都走代理）。
 * 认证：USER/PASS；匿名试 anonymous/ftp。TLS/FTPS 不支持（用 bash openssl s_client 或 http 替代）。
 */

import { connect as netConnect, type Socket } from "node:net";
import { Type } from "@sinclair/typebox";
import { passwordForUser } from "../knowledge.ts";
import type { ToolDefinition } from "../pi-types.ts";
import { socksDial } from "./socks5.ts";

const BRUTE_LANES = 4;
const MAX_TEXT = 16 * 1024;
const MAX_FILE = 1024 * 1024;

const text = (s: string, isError = false) => ({
	content: [{ type: "text" as const, text: s }],
	...(isError ? { isError: true } : {}),
	details: {},
});

function parsePasv(reply: string): { host: string; port: number } {
	const m = reply.match(/(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/);
	if (!m) throw new Error(`PASV 应答解析失败: ${reply.slice(0, 100)}`);
	const [, a, b, c, d, p1, p2] = m.map(Number) as unknown as number[];
	return { host: `${a}.${b}.${c}.${d}`, port: p1! * 256 + p2! };
}

class FtpClient {
	private sock: Socket;
	private buf = "";
	private waiter: (() => void) | undefined;
	banner = "";

	private constructor(sock: Socket) {
		this.sock = sock;
		// 会话中 RST/ECONNRESET 无监听会崩进程，兜底吞掉（应答层用超时感知断连）
		sock.on("error", () => {});
		sock.on("data", (d: Buffer) => {
			this.buf += d.toString("latin1");
			this.waiter?.();
		});
	}

	static async connect(host: string, port: number, socks?: string, timeoutMs = 10_000): Promise<FtpClient> {
		const sock = socks ? await socksDial(socks, host, port, timeoutMs) : netConnect({ host, port });
		await new Promise<void>((resolve, reject) => {
			// socks 拨号返回的 socket 已建立（'connect' 在代理握手前就发过了），直接放行，否则永远等到超时
			if (sock.readyState === "open") return resolve();
			const t = setTimeout(() => {
				sock.destroy();
				reject(new Error("FTP 连接超时"));
			}, timeoutMs);
			sock.once("connect", () => {
				clearTimeout(t);
				resolve();
			});
			sock.once("error", (e) => {
				clearTimeout(t);
				reject(e);
			});
		});
		const client = new FtpClient(sock);
		// 220 欢迎语必须在任何命令前消费，否则第一条 USER 的应答会读到 banner。
		// brute 前每连接自行登录，曾因此永远判失败（显式登录路径单独读过 banner，掩盖了这一点）。
		client.banner = await client.reply(timeoutMs);
		return client;
	}

	private line(): string | undefined {
		const i = this.buf.indexOf("\n");
		if (i < 0) return undefined;
		const l = this.buf.slice(0, i).replace(/\r$/, "");
		this.buf = this.buf.slice(i + 1);
		return l;
	}

	/** 读一条完整应答（多行：code 开头行直到 "code " 行） */
	async reply(timeoutMs = 15_000): Promise<string> {
		const deadline = Date.now() + timeoutMs;
		let first: string | undefined;
		const lines: string[] = [];
		while (Date.now() < deadline) {
			const l = this.line();
			if (l === undefined) {
				await new Promise<void>((r) => {
					this.waiter = r;
					setTimeout(r, 50);
				});
				continue;
			}
			lines.push(l);
			if (!first) first = l;
			if (/^\d{3} /.test(l)) return lines.join("\n");
			if (!/^\d{3}-/.test(lines[0] ?? "")) return lines.join("\n");
		}
		throw new Error(`FTP 应答超时: ${lines.join(" / ").slice(0, 100)}`);
	}

	private async cmd(cmd: string, timeoutMs = 15_000): Promise<string> {
		this.sock.write(`${cmd}\r\n`);
		return this.reply(timeoutMs);
	}

	async login(user: string, pass: string): Promise<string> {
		const u = await this.cmd(`USER ${user}`);
		if (!u.startsWith("3")) return u;
		return this.cmd(`PASS ${pass}`);
	}

	/** 建立 PASV 数据连接（socks 模式下代理拨号；PASV 地址不可达时回退控制主机 IP） */
	private async dataConn(pasvReply: string, controlHost: string, socks?: string): Promise<Socket> {
		const { host, port } = parsePasv(pasvReply);
		const dial = (h: string) =>
			socks
				? socksDial(socks, h, port)
				: new Promise<Socket>((resolve, reject) => {
						const s = netConnect({ host: h, port });
						s.once("connect", () => resolve(s));
						s.once("error", reject);
					});
		try {
			return await dial(host);
		} catch {
			return dial(controlHost);
		}
	}

	async list(path: string, controlHost: string, socks?: string): Promise<string> {
		const pasv = await this.cmd("PASV");
		const data = await this.dataConn(pasv, controlHost, socks);
		try {
			const r = await this.cmd(`LIST ${path}`);
			if (!r.startsWith("1")) {
				throw new Error(`LIST 失败: ${r.slice(0, 150)}`);
			}
			const body = await new Promise<Buffer>((resolve, reject) => {
				const chunks: Buffer[] = [];
				// 兜底定时器必须在正常收尾时清掉，否则每次 LIST 都把事件循环多拖 15s
				let timer: ReturnType<typeof setTimeout> | undefined;
				const finish = (v: Buffer) => {
					if (timer) clearTimeout(timer);
					resolve(v);
				};
				data.on("data", (d: Buffer) => chunks.push(d));
				data.on("close", () => finish(Buffer.concat(chunks)));
				data.on("error", (e) => {
					if (timer) clearTimeout(timer);
					reject(e);
				});
				timer = setTimeout(() => finish(Buffer.concat(chunks)), 15_000);
			});
			const tail = await this.reply();
			if (!tail.startsWith("226")) throw new Error(`LIST 传输异常: ${tail.slice(0, 150)}`);
			return body.toString("utf8");
		} finally {
			data.destroy();
		}
	}

	async get(path: string, controlHost: string, socks?: string): Promise<{ data: Buffer; text: boolean }> {
		const sizeReply = await this.cmd(`SIZE ${path}`);
		const size = parseInt(sizeReply.split(" ")[1] ?? "", 10);
		if (Number.isInteger(size) && size > MAX_FILE) throw new Error(`文件 ${size} 字节超过 ${MAX_FILE} 上限`);
		const pasv = await this.cmd("PASV");
		const data = await this.dataConn(pasv, controlHost, socks);
		try {
			const r = await this.cmd(`RETR ${path}`);
			if (!r.startsWith("1")) {
				throw new Error(`RETR 失败: ${r.slice(0, 150)}`);
			}
			const body = await new Promise<Buffer>((resolve, reject) => {
				const chunks: Buffer[] = [];
				let n = 0;
				// 同上：兜底定时器漏清会让每次 RETR 拖住事件循环 30s
				let timer: ReturnType<typeof setTimeout> | undefined;
				const finish = (v: Buffer) => {
					if (timer) clearTimeout(timer);
					resolve(v);
				};
				const fail = (e: Error) => {
					if (timer) clearTimeout(timer);
					reject(e);
				};
				data.on("data", (d: Buffer) => {
					n += d.length;
					if (n > MAX_FILE) {
						fail(new Error(`文件超过 ${MAX_FILE} 字节上限`));
						return;
					}
					chunks.push(d);
				});
				data.on("close", () => finish(Buffer.concat(chunks)));
				data.on("error", fail);
				timer = setTimeout(() => finish(Buffer.concat(chunks)), 30_000);
			});
			const tail = await this.reply();
			if (!tail.startsWith("226")) throw new Error(`RETR 传输异常: ${tail.slice(0, 150)}`);
			const printable =
				body.length === 0 ||
				body
					.subarray(0, 4096)
					.every((b) => b === 9 || b === 10 || b === 13 || (b >= 0x20 && b < 0x7f) || b >= 0x80);
			return { data: body, text: printable };
		} finally {
			data.destroy();
		}
	}

	quit(): void {
		try {
			this.sock.write("QUIT\r\n");
			this.sock.destroy();
		} catch {
			/* ignore */
		}
	}

	destroy(): void {
		this.sock.destroy();
	}
}

export function makeFtpTool(): ToolDefinition {
	return {
		name: "ftp",
		label: "FTP 客户端",
		description:
			'FTP 内生客户端（免临场写 ftplib 脚本）。action="login"：验证凭证；"list"：列目录；"get"：取文件（≤1MB，二进制附 hex 预览）。' +
			'action="brute"：users×passwords 逐个尝试（无 300 组合上限），成功的组合列出后记得 creds_add 入库；匿名 FTP 直接 users=[anonymous] passwords=[ftp]。 ' +
			"socks 可指向 pivot 隧道打内网。口令优先用 creds_query。",
		promptSnippet: "ftp: FTP 列目录/取文件/口令尝试（支持隧道）",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("login"), Type.Literal("list"), Type.Literal("get"), Type.Literal("brute")], {
				description: "login=验证凭证；list=列目录；get=取文件；brute=口令尝试",
			}),
			host: Type.String({ description: "目标主机" }),
			port: Type.Optional(Type.Number({ description: "端口，默认 21" })),
			username: Type.Optional(Type.String({ description: "用户名（brute 可省略，用 users）" })),
			password: Type.Optional(Type.String({ description: "密码" })),
			path: Type.Optional(Type.String({ description: "list/get：路径，缺省 /" })),
			users: Type.Optional(Type.Array(Type.String(), { description: "brute：用户名列表" })),
			passwords: Type.Optional(Type.Array(Type.String(), { description: "brute：密码列表" })),
			socks: Type.Optional(Type.String({ description: "SOCKS5 代理 127.0.0.1:port（pivot 隧道）" })),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params) {
			const action = String(params.action ?? "");
			const host = String(params.host ?? "").trim();
			const port = Number(params.port ?? 21);
			if (!host || !Number.isInteger(port) || port <= 0 || port > 65535)
				return text("参数错误：需要 host 与有效 port", true);
			const socks = params.socks ? String(params.socks) : undefined;

			if (action === "brute") {
				const users = ((params.users as unknown[]) ?? []).map(String).filter(Boolean);
				const passwords = ((params.passwords as unknown[]) ?? []).map(String).filter(Boolean);
				if (!users.length || !passwords.length) return text("参数错误：brute 需要 users + passwords", true);
				const found: string[] = [];
				let tried = 0;
				let next = 0;
				// 连接层失败（connect 抛错）累计 3 次即中止：目标不可达时逐密码烧满超时纯属浪费
				let connectFails = 0;
				let aborted = false;
				await Promise.all(
					Array.from({ length: Math.min(BRUTE_LANES, users.length) }, async () => {
						while (next < users.length && !aborted) {
							const user = users[next++];
							for (const template of passwords) {
								if (aborted) break;
								const pw = passwordForUser(template, user);
								tried++;
								let c: FtpClient;
								try {
									c = await FtpClient.connect(host, port, socks);
								} catch {
									if (++connectFails >= 3) aborted = true;
									break; // 连不上，换 lane 继续没意义
								}
								try {
									const r = await c.login(user, pw);
									if (r.startsWith("230") || r.startsWith("232")) {
										found.push(`${user} / ${pw}`);
										break;
									}
								} catch {
									// 读应答失败视为失败
								} finally {
									c.destroy();
								}
							}
						}
					}),
				);
				return text(
					found.length
						? `FTP 爆破成功 ${found.length} 组（共试 ${tried} 次）：\n${found.map((f) => `- ${f}`).join("\n")}\n记得 creds_add 入库。`
						: `FTP 爆破无命中（共试 ${tried} 次${aborted ? "，连续连接失败已中止——目标可能不可达或已封禁" : ""}）。`,
				);
			}

			const username = String(params.username ?? "").trim() || "anonymous";
			const password = String(params.password ?? "");
			let client: FtpClient;
			try {
				client = await FtpClient.connect(host, port, socks);
			} catch (e) {
				return text(`FTP 连接失败 ${host}:${port}: ${(e as Error).message}`, true);
			}
			try {
				const banner = client.banner;
				const login = await client.login(username, password);
				if (!login.startsWith("2"))
					return text(`FTP 登录失败 ${username}@${host}:${port}：${login.slice(0, 150)}`, true);

				if (action === "login")
					return text(`FTP 登录成功 ${username}@${host}:${port}（banner: ${banner.slice(0, 80).trim()}）`);
				if (action === "list") {
					const out = await client.list(String(params.path ?? "/"), host, socks);
					return text(`FTP ${host}:${port} LIST ${params.path ?? "/"}（${username}）\n${out.slice(0, MAX_TEXT)}`);
				}
				if (action === "get") {
					const path = String(params.path ?? "").trim();
					if (!path) return text("参数错误：get 需要 path", true);
					const { data, text: isText } = await client.get(path, host, socks);
					if (isText)
						return text(
							`FTP ${host}:${port} RETR ${path}（${data.length} 字节）\n${data.toString("utf8").slice(0, MAX_TEXT)}`,
						);
					return text(
						`FTP ${host}:${port} RETR ${path}（${data.length} 字节，二进制）\n[hex 前 256] ${data.subarray(0, 256).toString("hex")}`,
					);
				}
				return text("参数错误：action 须为 login|list|get|brute", true);
			} finally {
				client.destroy();
			}
		},
	};
}
