/**
 * portscan：无 banner 的 FastCGI/PHP-FPM 端口识别。
 * - 9000 已知端口：首包必须是 BEGIN_REQUEST（不能先发 GET_VALUES，PHP-FPM 会直接断开）
 * - 非标准端口：HTTP HEAD 探不到东西后，必须用新连接补发 FastCGI（复用被污染的连接会失败）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { makePortscanTool } from "../extension/tools/portscan.ts";

function record(type: number, id: number, content: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header[0] = 1;
	header[1] = type;
	header.writeUInt16BE(id, 2);
	header.writeUInt16BE(content.length, 4);
	return Buffer.concat([header, content]);
}

function fastcgiReply(): Buffer {
	const end = Buffer.alloc(8);
	return Buffer.concat([
		record(6, 1, Buffer.from("Content-type: text/html\r\n\r\nFile not found")),
		record(3, 1, end),
	]);
}

function listen(server: Server, port = 0): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
	});
}

function closeServer(server: Server, sockets: Set<Socket>): Promise<void> {
	for (const s of sockets) s.destroy();
	return new Promise((resolve) => server.close(() => resolve()));
}

async function runPortscan(port: number): Promise<{ service: string | null; verified: boolean; fastcgi: boolean }[]> {
	const tool = makePortscanTool({ config: {} });
	const res = await tool.execute(
		"fcgi",
		{ targets: "127.0.0.1", ports: String(port), timeout_ms: 1000, http_banner: false, brute: false },
		undefined,
		undefined,
		{},
	);
	return (res.structuredContent as { open: { service: string | null; verified: boolean; fastcgi: boolean }[] }).open;
}

test("portscan：9000 首包发 BEGIN_REQUEST，PHP-FPM 返回 STDOUT 即识别为 fastcgi", async (t) => {
	let firstPacket: Buffer | null = null;
	const sockets = new Set<Socket>();
	const server = createServer((sock) => {
		sockets.add(sock);
		sock.on("close", () => sockets.delete(sock));
		sock.on("data", (d: Buffer) => {
			if (firstPacket === null) firstPacket = Buffer.from(d);
			// 模拟 PHP-FPM：只认 BEGIN_REQUEST，GET_VALUES/HTTP 一律断开
			if (d[0] !== 1 || d[1] !== 1) {
				sock.destroy();
				return;
			}
			sock.write(fastcgiReply());
		});
	});
	let port: number;
	try {
		port = await listen(server, 9000);
	} catch {
		t.skip("本机 9000 已被占用，跳过真实端口测试");
		return;
	}
	try {
		const open = await runPortscan(port);
		assert.equal(open.length, 1);
		assert.equal(open[0].service, "fastcgi");
		assert.equal(open[0].verified, true);
		assert.equal(open[0].fastcgi, true);
		assert.ok(firstPacket !== null);
		assert.equal((firstPacket as Buffer)[0], 1, "FastCGI version");
		assert.equal((firstPacket as Buffer)[1], 1, "首包必须是 BEGIN_REQUEST，不能是 GET_VALUES");
	} finally {
		await closeServer(server, sockets);
	}
});

test("portscan：非标准端口 HTTP 探测无响应后，用新连接补发 FastCGI 识别", async () => {
	let connections = 0;
	let sawHttp = false;
	let sawFastcgi = false;
	const sockets = new Set<Socket>();
	const server = createServer((sock) => {
		connections++;
		sockets.add(sock);
		sock.on("close", () => sockets.delete(sock));
		sock.on("data", (d: Buffer) => {
			const text = d.toString("latin1");
			if (text.startsWith("HEAD ") || text.startsWith("GET ")) {
				sawHttp = true;
				sock.destroy();
				return;
			}
			if (d[0] === 1 && d[1] === 1) {
				sawFastcgi = true;
				sock.write(fastcgiReply());
			}
		});
	});
	const port = await listen(server);
	try {
		const open = await runPortscan(port);
		assert.equal(open.length, 1);
		assert.equal(open[0].service, "fastcgi");
		assert.equal(open[0].verified, true);
		assert.equal(open[0].fastcgi, true);
		assert.ok(sawHttp, "应先做 HTTP 探测");
		assert.ok(sawFastcgi, "HTTP 无响应后应补发 FastCGI");
		assert.ok(connections >= 2, `FastCGI 兜底必须用新连接（实际 ${connections} 次连接）`);
	} finally {
		await closeServer(server, sockets);
	}
});
