/**
 * tcp 会话模式 + pivot 隧道 + bash 门禁白名单 测试。
 * pivot 端到端：node 起真中继（模拟 relay.py 协议），SOCKS5 拨号验证多轮回显。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, connect as netConnect, type Socket } from "node:net";
import { createServer as httpCreateServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTcpTool } from "../extension/tools/tcp.ts";
import { makePivotTool } from "../extension/tools/pivot.ts";
import { socksDial, socksHttp } from "../extension/tools/socks5.ts";
import { setTunnel, clearTunnel, resolveProxy } from "../extension/tools/tunnel-state.ts";
import { makeHttpTool } from "../extension/tools/http.ts";
import { makeGateHandler } from "../extension/gate.ts";
import { Store } from "../extension/store.ts";
import { loadProjectScope } from "../extension/config.ts";

const EXEC = {} as never;

async function callTcp(params: Record<string, unknown>) {
	return (await makeTcpTool().execute("t", params, undefined, undefined, EXEC)) as { content: { text: string }[]; isError?: boolean };
}

test("tcp 会话：连接保持、多轮收发、缓冲排干、close", async () => {
	const server = createServer((s) => {
		s.write("WELCOME\n");
		s.on("data", (d: Buffer) => s.write(Buffer.concat([Buffer.from("ECHO:"), d])));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	try {
		const p = { host: "127.0.0.1", port, session: "s1", wait_ms: 2000 };
		const r1 = await callTcp(p);
		assert.match(r1.content[0].text, /WELCOME/);
		assert.match(r1.content[0].text, /保持中/);
		const r2 = await callTcp({ ...p, payload: "PING\r\n", read_lines: 2 });
		assert.match(r2.content[0].text, /ECHO:PING/);
		const r3 = await callTcp({ ...p, payload: "AGAIN\n", read_lines: 2 });
		assert.match(r3.content[0].text, /ECHO:AGAIN/);
		const r4 = await callTcp({ ...p, close: true });
		assert.match(r4.content[0].text, /已关闭/);
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
	}
});

test("tcp 会话：两次调用间到达的数据被缓冲并在下次排干", async () => {
	let clientSock: Socket | undefined;
	const server = createServer((s) => {
		clientSock = s;
		s.write("BANNER\n");
		s.on("data", () => undefined);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	try {
		const p = { host: "127.0.0.1", port, session: "s2" };
		const r1 = await callTcp({ ...p, wait_ms: 1000 });
		assert.match(r1.content[0].text, /BANNER/);
		clientSock!.write("LATER-DATA\n");
		const r2 = await callTcp({ ...p, wait_ms: 1000 });
		assert.match(r2.content[0].text, /LATER-DATA/);
		await callTcp({ ...p, close: true });
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
	}
});

/** 模拟 relay.py：收 "host:port\n" → 拨号 → 双向管道 */
function startMockRelay(): Promise<{ server: ReturnType<typeof createServer>; port: number }> {
	const server = createServer((c: Socket) => {
		c.setTimeout(15000);
		let buf = Buffer.alloc(0);
		c.on("data", function first(d: Buffer) {
			buf = Buffer.concat([buf, d]);
			if (!buf.includes("\n")) return;
			const [line, ...restArr] = buf.toString("latin1").split("\n");
			const rest = restArr.join("\n");
			c.removeListener("data", first);
			const [host, port] = line.trim().split(":");
			const up = netConnect(Number(port), host, () => {
				if (rest) up.write(rest);
				c.pipe(up);
				up.pipe(c);
			});
			up.on("error", () => c.destroy());
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			resolve({ server, port: (server.address() as { port: number }).port });
		});
	});
}

/** 走 SOCKS5 握手并发一段数据，收全响应 */
async function socksRoundtrip(socksPort: number, targetPort: number, payload: string, waitMs: number): Promise<string> {
	const sock = netConnect(socksPort, "127.0.0.1");
	const chunks: Buffer[] = [];
	sock.on("data", (d: Buffer) => chunks.push(d));
	await new Promise<void>((r) => sock.once("connect", r));
	sock.write(Buffer.from([5, 1, 0]));
	await new Promise((r) => setTimeout(r, 100));
	const host = "127.0.0.1";
	const req = Buffer.concat([
		Buffer.from([5, 1, 0, 3, host.length]),
		Buffer.from(host, "latin1"),
		Buffer.from([targetPort >> 8, targetPort & 0xff]),
	]);
	sock.write(req);
	await new Promise((r) => setTimeout(r, 200));
	sock.write(Buffer.from(payload, "utf8"));
	await new Promise((r) => setTimeout(r, waitMs));
	sock.destroy();
	return Buffer.concat(chunks).toString("latin1");
}

test("pivot：gen_relay 注入端口 + SOCKS5 端到端经中继访问内网服务 + socksHttp/自动路由", async () => {
	const { server: relaySrv, port: relayPort } = await startMockRelay();
	const dialTarget = createServer((s) => {
		s.write("INNER-OK\n");
		s.on("data", (d) => s.write(d));
	});
	await new Promise<void>((r) => dialTarget.listen(0, "127.0.0.1", r));
	const innerPort = (dialTarget.address() as { port: number }).port;
	// 内网 HTTP 服务（socksHttp 与隧道自动路由的目标）
	const httpServer = httpCreateServer((req, res) => {
		res.writeHead(200, { "content-type": "text/plain", "x-inner": "yes" });
		res.end("HTTP-INNER-OK");
	});
	await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
	const httpPort = (httpServer.address() as { port: number }).port;
	try {
		const pivot = makePivotTool();
		const gen = (await pivot.execute("p", { action: "gen_relay", relay_port: 47391 }, undefined, undefined, EXEC)) as { content: { text: string }[] };
		assert.match(gen.content[0].text, /PORT = "0\.0\.0\.0", 47391/);

		const start = (await pivot.execute("p", { action: "start", relay_host: "127.0.0.1", relay_port: relayPort, listen_port: 45921 }, undefined, undefined, EXEC)) as {
			content: { text: string }[];
		};
		assert.match(start.content[0].text, /SOCKS5 已启动/);
		assert.match(start.content[0].text, /已登记为当前隧道/);
		// 缺省路由必须按 relay 跳板算（relay_host=127.0.0.1 → 127.0.0.0/24），而不是永远 127.0.0.0/24 兜底
		assert.match(start.content[0].text, /路由网段：127\.0\.0\.0\/24/);

		const out1 = await socksRoundtrip(45921, innerPort, "PING1\n", 400);
		assert.match(out1, /INNER-OK/);
		assert.match(out1, /PING1/);
		// 第二条连接（SOCKS 无状态，每次新拨）验证中继可复用
		const out2 = await socksRoundtrip(45921, innerPort, "PING2\n", 400);
		assert.match(out2, /PING2/);

		// 问候与 CONNECT 在同一 TCP 段内连发（部分客户端会 pipeline）：不能丢请求字节
		const pipelined = netConnect(45921, "127.0.0.1");
		const pipeChunks: Buffer[] = [];
		pipelined.on("data", (d: Buffer) => pipeChunks.push(d));
		await new Promise<void>((r) => pipelined.once("connect", r));
		pipelined.write(
			Buffer.concat([
				Buffer.from([5, 1, 0]),
				Buffer.from([5, 1, 0, 3, "127.0.0.1".length]),
				Buffer.from("127.0.0.1", "latin1"),
				Buffer.from([innerPort >> 8, innerPort & 0xff]),
			]),
		);
		await new Promise((r) => setTimeout(r, 400));
		pipelined.destroy();
		assert.match(Buffer.concat(pipeChunks).toString("latin1"), /INNER-OK/);

		// socksDial 需接受模型常见的 socks5:// 前缀形态（ssh/ftp/mysql/pg 的 socks 参数原样传入）
		const schemeSock = await socksDial("socks5://127.0.0.1:45921", "127.0.0.1", innerPort);
		const schemeData = await new Promise<string>((resolve) => {
			let s = "";
			const t = setTimeout(() => resolve(s), 1000);
			schemeSock.on("data", (d: Buffer) => {
				s += d.toString();
				clearTimeout(t);
				resolve(s);
			});
		});
		schemeSock.destroy();
		assert.match(schemeData, /INNER-OK/);

		// socksHttp：HTTP over SOCKS5 经隧道拿 http 响应（含 headers/text）
		const web = await socksHttp(`http://127.0.0.1:${httpPort}/`, {}, "127.0.0.1:45921");
		assert.equal(web.status, 200);
		assert.equal(web.headers.get("x-inner"), "yes");
		assert.equal(await web.text(), "HTTP-INNER-OK");

		// 隧道登记后，http 工具对内网目标自动走路由（未配 config.proxy、未传 socks）
		setTunnel("127.0.0.1:45921");
		const httpTool = makeHttpTool({ scope: { allowed_cidrs: ["0.0.0.0/0"] }, store: new Store(process.cwd()), confirm: async () => true });
		const viaTunnel = await httpTool.execute("h", { url: `http://127.0.0.1:${httpPort}/`, timeout_ms: 8000 }, undefined, undefined, {} as never);
		assert.equal(viaTunnel.isError, undefined);
		assert.match((viaTunnel.content as { type: string; text: string }[])[0].text, /HTTP 200/);
		assert.match((viaTunnel.content as { type: string; text: string }[])[0].text, /HTTP-INNER-OK/);
		clearTunnel("127.0.0.1:45921");

		const stop = (await pivot.execute("p", { action: "stop", listen_port: 45921 }, undefined, undefined, EXEC)) as { content: { text: string }[] };
		assert.match(stop.content[0].text, /已停止/);
	} finally {
		relaySrv.close();
		await new Promise<void>((r) => dialTarget.close(() => r()));
		await new Promise<void>((r) => httpServer.close(() => r()));
	}
});

test("resolveProxy：路由网段命中走隧道、未命中落 config.proxy、显式 socks 最优先、direct 逃生", () => {
	try {
		setTunnel("127.0.0.1:45921", "10.77.0.0/24");
		assert.equal(resolveProxy(undefined, "10.77.0.5", undefined), "127.0.0.1:45921");
		// 未命中网段的内网目标不劫持 → 落到 config.proxy（可能 undefined）
		assert.equal(resolveProxy(undefined, "10.99.0.5", "http://10888"), "http://10888");
		assert.equal(resolveProxy(undefined, "10.99.0.5", undefined), undefined);
		// 公网目标不受隧道影响
		assert.equal(resolveProxy(undefined, "1.2.3.4", undefined), undefined);
		// 显式 socks 参数最优先；direct=true 时 caller 自行短路，resolveProxy 无需知道
		assert.equal(resolveProxy("127.0.0.1:1111", "10.77.0.5", undefined), "127.0.0.1:1111");
		// 缺省路由：入口 host 的 /24（未传 routeHost 时的兜底行为）
		setTunnel("127.0.0.1:45921");
		assert.equal(resolveProxy(undefined, "127.0.0.55", undefined), "127.0.0.1:45921");
		assert.equal(resolveProxy(undefined, "10.0.0.5", undefined), undefined);
		// 缺省路由按隧道落地机算：pivot start/start_neoreg 必须传 relay_host / URL host——
		// 本地监听地址恒为 127.0.0.1，之前不传导致内网 10.x 目标全部不路由（工具却宣称自动路由）
		setTunnel("127.0.0.1:45921", undefined, "10.77.3.9");
		assert.equal(resolveProxy(undefined, "10.77.3.42", undefined), "127.0.0.1:45921");
		assert.equal(resolveProxy(undefined, "10.78.0.5", undefined), undefined);
		setTunnel("127.0.0.1:45921", undefined, "relay.example.com");
		assert.equal(resolveProxy(undefined, "10.77.3.42", undefined), undefined, "域名落地机无法推导网段，需显式 routes");
	} finally {
		clearTunnel("127.0.0.1:45921");
	}
});

function setupProject(): string {
	const dir = mkdtempSync(join(tmpdir(), "ncode-gate-"));
	writeFileSync(
		join(dir, "scope.json"),
		JSON.stringify({ allowed_cidrs: ["10.0.0.0/8"], blocked: ["*.gov.cn", "*.edu.cn"] }),
	);
	return dir;
}

test("bash 门禁：blocked 目标拦截；127.0.0.1/内网/普通词放行", async () => {
	const dir = setupProject();
	const cwd = process.cwd();
	process.chdir(dir);
	const store = new Store(dir);
	try {
		const scope = loadProjectScope(dir);
		const gate = makeGateHandler({ scope, store });
		const run = (cmd: string) =>
			gate({ type: "tool_call", toolCallId: "g", toolName: "bash", input: { command: cmd } }, {} as never);

		const blocked = await run("curl http://www.gov.cn/x");
		assert.equal(blocked?.block, true);

		assert.equal(await run("python3 -c \"url='http://127.0.0.1/proxy.php?url=http://192.168.10.20/'\""), undefined);
		assert.equal(await run("curl -s http://10.0.182.113/proxy.php"), undefined);
		assert.equal(await run("python3 solve.py --out config.php"), undefined);
	} finally {
		store.close();
		process.chdir(cwd);
		rmSync(dir, { recursive: true, force: true });
	}
});
