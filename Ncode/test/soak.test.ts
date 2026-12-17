/**
 * 内生工具 soak：本地靶场（TCP/HTTP/FTP/SSH mock）一次性跑全套工具的成功与失败路径。
 * 目的：抓"读代码读不出来"的三类问题——挂死无超时、异步 error 崩进程、socket 泄漏。
 * 每个调用有耗时上限断言；结束后断言活动 socket 句柄回落到基线。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer as httpCreateServer } from "node:http";
import { type AddressInfo, createServer as netCreateServer, type Server as NetServer, type Socket } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ssh2 from "ssh2";
import { Store } from "../extension/store.ts";
import { makeDirscanTool } from "../extension/tools/dirscan.ts";
import { makeFtpTool } from "../extension/tools/ftp.ts";
import { makeHttpTool } from "../extension/tools/http.ts";
import { makeJsinfoTool } from "../extension/tools/jsinfo.ts";
import { makeMysqlTool } from "../extension/tools/mysql.ts";
import { makePortscanTool } from "../extension/tools/portscan.ts";
import { makePostgresTool } from "../extension/tools/postgres.ts";
import { socksDial } from "../extension/tools/socks5.ts";
import { makeSshTool } from "../extension/tools/ssh.ts";
import { makeTcpTool } from "../extension/tools/tcp.ts";

const { Server: SshServer } = ssh2;
const EXEC = {} as never;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function timed(label: string, fn: () => Promise<unknown>, maxMs = 15_000): Promise<void> {
	const t0 = Date.now();
	await fn();
	const dt = Date.now() - t0;
	assert.ok(dt < maxMs, `${label} 耗时 ${dt}ms 超过上限 ${maxMs}ms（疑似挂死）`);
}

const textOf = (res: unknown): string =>
	((res as { content?: { type: string; text?: string }[] })?.content ?? []).map((c) => c.text ?? "").join("\n");

function rsaKey(): string {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "pkcs1", format: "pem" },
	});
	return privateKey;
}

// ---------------- mock TCP ----------------
function startEcho(): Promise<{ server: NetServer; port: number }> {
	const server = netCreateServer((s: Socket) => {
		s.on("error", () => {});
		s.write("SOAK-TCP-OK\n");
		s.on("data", (d: Buffer) => s.write(Buffer.concat([Buffer.from("ECHO:"), d])));
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port })));
}

// ---------------- mock 黑洞（接受连接、永不回包） ----------------
function startBlackhole(): Promise<{ server: NetServer; port: number }> {
	const server = netCreateServer((s: Socket) => {
		s.on("error", () => {});
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port })));
}

// ---------------- mock HTTP ----------------
const HTML_PAGE =
	'<html><head><title>Soak App</title><script src="/app.js"></script></head>' +
	'<body>SOAK-HTTP-OK<a href="/api/v2/users">u</a></body></html>';

function startHttp(): Promise<{ server: ReturnType<typeof httpCreateServer>; port: number }> {
	const server = httpCreateServer((req, res) => {
		const url = req.url ?? "/";
		if (url === "/") {
			res.writeHead(200, { "content-type": "text/html" });
			res.end(HTML_PAGE);
			return;
		}
		if (url === "/app.js") {
			res.writeHead(200, { "content-type": "application/javascript" });
			res.end('const api = "/api/v2/users";\n//# sourceMappingURL=app.js.map\n');
			return;
		}
		if (url === "/ok.txt") {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("hello-dirscan");
			return;
		}
		res.writeHead(404, { "content-type": "text/plain" });
		res.end("nope");
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port })));
}

// ---------------- mock FTP ----------------
function startFtp(): Promise<{ server: NetServer; port: number }> {
	const server = netCreateServer((ctrl: Socket) => {
		ctrl.on("error", () => {});
		let buf = "";
		let logged = false;
		let dataSrv: NetServer | undefined;
		let dataSock: Socket | undefined;
		let pending: ((s: Socket) => void) | undefined;
		const openData = (): Promise<Socket> =>
			new Promise((resolve) => {
				if (dataSock) return resolve(dataSock);
				pending = resolve;
			});
		const reply = (line: string) => ctrl.write(`${line}\r\n`);
		ctrl.write("220 soak ftp\r\n");
		ctrl.on("data", (chunk: Buffer) => {
			buf += chunk.toString("latin1");
			let idx = buf.indexOf("\r\n");
			while (idx >= 0) {
				const line = buf.slice(0, idx);
				buf = buf.slice(idx + 2);
				idx = buf.indexOf("\r\n");
				const [cmdRaw, ...rest] = line.split(" ");
				const cmd = cmdRaw.toUpperCase();
				const arg = rest.join(" ");
				void (async () => {
					if (cmd === "QUIT") return reply("221 bye");
					if (cmd === "USER") return reply("331 password required");
					if (cmd === "PASS") {
						if (arg === "good") {
							logged = true;
							return reply("230 logged in");
						}
						return reply("530 login incorrect");
					}
					if (!logged) return reply("530 not logged in");
					if (cmd === "SIZE") return reply(arg === "/ok.txt" || arg === "ok.txt" ? "213 12" : "550 no such file");
					if (cmd === "PASV") {
						dataSrv = netCreateServer((d: Socket) => {
							d.on("error", () => {});
							dataSock = d;
							pending?.(d);
							dataSrv?.close();
						});
						await new Promise<void>((r) => dataSrv!.listen(0, "127.0.0.1", r));
						const p = (dataSrv.address() as AddressInfo).port;
						return reply(`227 Entering Passive Mode (127,0,0,1,${p >> 8},${p & 0xff})`);
					}
					if (cmd === "LIST") {
						reply("150 opening data");
						const d = await openData();
						// 错开应答与数据收尾：客户端的数据读取监听是在收到 150 之后才挂上的
						setTimeout(() => d.end("drwxr-xr-x 1 ftp ftp 0 pub\r\n"), 20);
						return reply("226 transfer complete");
					}
					if (cmd === "RETR") {
						if (!(arg === "/ok.txt" || arg === "ok.txt")) return reply("550 no such file");
						reply("150 opening data");
						const d = await openData();
						setTimeout(() => d.end("SOAK-FTP-OK\n"), 20);
						return reply("226 transfer complete");
					}
					return reply("502 not implemented");
				})();
			}
		});
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port })));
}

// ---------------- mock SSH ----------------
function startSsh(): Promise<{ server: InstanceType<typeof SshServer>; port: number }> {
	const server = new SshServer({ hostKeys: [rsaKey()] }, (client) => {
		client.on("authentication", (ctx: any) => {
			if (ctx.method === "password" && ctx.password === "good") ctx.accept();
			else ctx.reject(["password"]);
		});
		client.on("ready", () => {
			client.on("session", (accept: any) => {
				const session = accept();
				session.on("exec", (acceptExec: any, _reject: unknown, info: { command: string }) => {
					const stream = acceptExec();
					stream.write(`ran:${info.command}\n`);
					stream.exit(0);
					stream.end();
				});
			});
		});
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port })));
}

async function closeAll(servers: unknown[]): Promise<void> {
	for (const s of servers) {
		if (!s) continue;
		const srv = s as {
			close: (cb?: () => void) => void;
			closeAllConnections?: () => void;
		};
		srv.closeAllConnections?.();
		await Promise.race([new Promise<void>((r) => srv.close(() => r())), sleep(2000)]);
	}
}

// Windows 下被管道化的 stdout/stderr 也是 Socket 形态（writeOnly、无远端地址），只统计真实网络连接
type SockHandle = {
	constructor: { name: string };
	localPort?: number;
	remotePort?: number;
	remoteAddress?: string;
	destroyed?: boolean;
	readyState?: string;
};

const netSockets = (): SockHandle[] =>
	(
		process as unknown as { _getActiveHandles: () => unknown[] }
	)._getActiveHandles().filter((h) => {
		const s = h as SockHandle;
		return (s?.constructor?.name ?? "").endsWith("Socket") && s.remotePort !== undefined;
	}) as SockHandle[];

const activeSockets = (): number => netSockets().length;

const dumpSockets = (): string =>
	netSockets()
		.map((s) => `${s.constructor.name} ${s.localPort}->${s.remotePort} destroyed=${s.destroyed} state=${s.readyState}`)
		.join("; ");

test("soak：全套内生工具成功/失败路径不挂死、不崩、不泄漏 socket", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-soak-"));
	const store = new Store(dir);
	const servers: unknown[] = [];
	try {
		const echo = await startEcho();
		servers.push(echo.server);
		const blackhole = await startBlackhole();
		servers.push(blackhole.server);
		const web = await startHttp();
		servers.push(web.server);
		const ftp = await startFtp();
		servers.push(ftp.server);
		const ssh = await startSsh();
		servers.push(ssh.server);

		const scope = { allowed_cidrs: ["127.0.0.0/8"] };
		const httpTool = makeHttpTool({ scope, store });
		const tcpTool = makeTcpTool();
		const jsinfoTool = makeJsinfoTool();
		const dirscanTool = makeDirscanTool({ config: {} });
		const portscanTool = makePortscanTool({ config: {} });
		const ftpTool = makeFtpTool();
		const sshTool = makeSshTool();
		const mysqlTool = makeMysqlTool();
		const pgTool = makePostgresTool();

		// ---- tcp：成功 / 会话 / 拒连 / 不可达超时 ----
		await timed("tcp 一次性", async () => {
			const r = await tcpTool.execute(
				"t1",
				{ host: "127.0.0.1", port: echo.port, payload: "PING\\n", read_lines: 2, wait_ms: 1000 },
				undefined,
				undefined,
				EXEC,
			);
			const t = textOf(r);
			assert.match(t, /SOAK-TCP-OK/);
			assert.match(t, /ECHO:PING/);
		});
		await timed("tcp 会话", async () => {
			const p = { host: "127.0.0.1", port: echo.port, session: "soak-s1", wait_ms: 1000 };
			const r1 = textOf(await tcpTool.execute("t2", p, undefined, undefined, EXEC));
			assert.match(r1, /SOAK-TCP-OK/);
			const r2 = textOf(await tcpTool.execute("t3", { ...p, payload: "X\n", read_lines: 2 }, undefined, undefined, EXEC));
			assert.match(r2, /ECHO:X/);
			const r3 = textOf(await tcpTool.execute("t4", { ...p, close: true }, undefined, undefined, EXEC));
			assert.match(r3, /已关闭/);
		});
		await timed("tcp 拒连", async () => {
			const r = (await tcpTool.execute("t5", { host: "127.0.0.1", port: 1, timeout_ms: 1000 }, undefined, undefined, EXEC)) as {
				isError?: boolean;
			};
			assert.equal(r.isError, true);
		}, 5000);
		await timed("tcp 无响应", async () => {
			// 本地黑洞：接受连接但永不回数据。不用 10.255.255.1 测连接超时——
			// Windows 下被 destroy 的 pending connect 仍会拖住事件循环约 30s，拖慢整个套件。
			const t0 = Date.now();
			const r = await tcpTool.execute(
				"t6",
				{ host: "127.0.0.1", port: blackhole.port, timeout_ms: 1000, wait_ms: 500 },
				undefined,
				undefined,
				EXEC,
			);
			assert.match(textOf(r), /无响应数据/);
			assert.ok(Date.now() - t0 < 4000, "接收窗口必须受 wait_ms 约束");
		}, 6000);

		// ---- http：成功 / 拒连 ----
		await timed("http 成功", async () => {
			const r = await httpTool.execute("h1", { url: `http://127.0.0.1:${web.port}/`, timeout_ms: 3000 }, undefined, undefined, EXEC);
			const t = textOf(r);
			assert.match(t, /HTTP 200/);
			assert.match(t, /SOAK-HTTP-OK/);
		});
		await timed("http 拒连", async () => {
			const r = (await httpTool.execute("h2", { url: "http://127.0.0.1:1/", timeout_ms: 1000 }, undefined, undefined, EXEC)) as {
				isError?: boolean;
			};
			assert.equal(r.isError, true);
		}, 5000);

		// ---- jsinfo：成功提取 / 拒连降级 ----
		await timed("jsinfo 成功", async () => {
			const r = await jsinfoTool.execute(
				"j1",
				{ targets: `http://127.0.0.1:${web.port}/,http://127.0.0.1:${web.port}/app.js`, timeout_ms: 3000 },
				undefined,
				undefined,
				EXEC,
			);
			const t = textOf(r);
			assert.match(t, /JS 引用 1 个/);
			assert.match(t, /\/api\/v2\/users/);
			assert.match(t, /source map/);
		});
		await timed("jsinfo 拒连", async () => {
			const r = await jsinfoTool.execute("j2", { targets: "http://127.0.0.1:1/a.js", timeout_ms: 1000 }, undefined, undefined, EXEC);
			assert.match(textOf(r), /请求失败/);
		}, 5000);

		// ---- dirscan：命中 + 404 基线过滤 ----
		await timed("dirscan", async () => {
			const r = await dirscanTool.execute(
				"d1",
				{ target: `http://127.0.0.1:${web.port}`, paths: "ok.txt,missing1,missing2", timeout_ms: 2000 },
				undefined,
				undefined,
				EXEC,
			);
			const t = textOf(r);
			assert.match(t, /\/ok\.txt/);
			assert.doesNotMatch(t, /missing1/);
		});

		// ---- portscan：开放 + 关闭端口 ----
		await timed("portscan", async () => {
			const r = await portscanTool.execute(
				"p1",
				{ targets: "127.0.0.1", ports: `${web.port},${echo.port},1`, timeout_ms: 800, concurrency: 8, brute: false },
				undefined,
				undefined,
				EXEC,
			);
			const t = textOf(r);
			assert.match(t, new RegExp(`127\\.0\\.0\\.1: .*${web.port}`));
			assert.match(t, new RegExp(`127\\.0\\.0\\.1: .*${echo.port}`));
		});

		// ---- ftp：登录 / 列目录 / 取文件 / 错误口令 / brute 命中 / 拒连 ----
		await timed("ftp 全流程", async () => {
			const login = textOf(await ftpTool.execute("ft1", { action: "login", host: "127.0.0.1", port: ftp.port, username: "u", password: "good" }, undefined, undefined, EXEC));
			assert.match(login, /登录成功/);
			const list = textOf(await ftpTool.execute("ft2", { action: "list", host: "127.0.0.1", port: ftp.port, username: "u", password: "good", path: "/" }, undefined, undefined, EXEC));
			assert.match(list, /pub/);
			const got = textOf(await ftpTool.execute("ft3", { action: "get", host: "127.0.0.1", port: ftp.port, username: "u", password: "good", path: "/ok.txt" }, undefined, undefined, EXEC));
			assert.match(got, /SOAK-FTP-OK/);
			const bad = (await ftpTool.execute("ft4", { action: "login", host: "127.0.0.1", port: ftp.port, username: "u", password: "bad" }, undefined, undefined, EXEC)) as {
				isError?: boolean;
			};
			assert.equal(bad.isError, true);
			const brute = textOf(
				await ftpTool.execute(
					"ft5",
					{ action: "brute", host: "127.0.0.1", port: ftp.port, users: ["u"], passwords: ["bad", "good"] },
					undefined,
					undefined,
					EXEC,
				),
			);
			assert.match(brute, /爆破成功 1 组/);
			const refused = (await ftpTool.execute("ft6", { action: "login", host: "127.0.0.1", port: 1, username: "u", password: "good" }, undefined, undefined, EXEC)) as {
				isError?: boolean;
			};
			assert.equal(refused.isError, true);
		});
		await timed("ftp 取不存在文件", async () => {
			await assert.rejects(
				ftpTool.execute("ft7", { action: "get", host: "127.0.0.1", port: ftp.port, username: "u", password: "good", path: "/missing" }, undefined, undefined, EXEC),
			);
		});

		// ---- ssh：exec 成功 / 错误口令 / brute 命中 ----
		await timed("ssh exec", async () => {
			const r = await sshTool.execute(
				"s1",
				{ action: "exec", host: "127.0.0.1", port: ssh.port, username: "u", password: "good", command: "id", timeout_s: 5 },
				undefined,
				undefined,
				EXEC,
			);
			const t = textOf(r);
			assert.match(t, /exit=0/);
			assert.match(t, /ran:id/);
		});
		await timed("ssh 错误口令", async () => {
			const r = (await sshTool.execute(
				"s2",
				{ action: "exec", host: "127.0.0.1", port: ssh.port, username: "u", password: "bad", command: "id", timeout_s: 5 },
				undefined,
				undefined,
				EXEC,
			)) as { isError?: boolean };
			assert.equal(r.isError, true);
		});
		await timed("ssh brute", async () => {
			const r = textOf(
				await sshTool.execute(
					"s3",
					{ action: "brute", host: "127.0.0.1", port: ssh.port, users: ["u"], passwords: ["bad", "good"], timeout_s: 5 },
					undefined,
					undefined,
					EXEC,
				),
			);
			assert.match(r, /爆破成功 1 组/);
		});

		// ---- mysql/postgres：拒连快速失败 + brute 连续失败中止 ----
		for (const [label, tool, action] of [
			["mysql", mysqlTool, "query"],
			["postgres", pgTool, "query"],
		] as const) {
			await timed(`${label} 拒连`, async () => {
				const r = (await tool.execute(
					"q1",
					{ action, host: "127.0.0.1", port: 1, username: "u", password: "p", sql: "select 1", socks: undefined },
					undefined,
					undefined,
					EXEC,
				)) as { isError?: boolean };
				assert.equal(r.isError, true);
				assert.match(textOf(r), /连接失败/);
			}, 8000);
			await timed(`${label} brute 拒连中止`, async () => {
				const r = textOf(
					await tool.execute(
						"q2",
						{ action: "brute", host: "127.0.0.1", port: 1, users: ["u"], passwords: ["a", "b", "c", "d", "e"] },
						undefined,
						undefined,
						EXEC,
					),
				);
				assert.match(r, /无命中/);
				assert.match(r, /中止/);
			}, 15_000);
		}

		// ---- socksDial：死代理快速报错 ----
		await timed("socksDial 死代理", async () => {
			await assert.rejects(socksDial("127.0.0.1:1", "example.com", 80));
		}, 5000);
	} finally {
		await closeAll(servers);
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}

	// socket 句柄回落（undici keep-alive 最多 4s 后自关）
	const baseline = 0;
	const deadline = Date.now() + 8000;
	while (Date.now() < deadline && activeSockets() > baseline) await sleep(100);
	assert.ok(activeSockets() <= baseline, `soak 结束后仍有 ${activeSockets()} 个 socket 句柄未释放（疑似泄漏）: ${dumpSockets()}`);
});
