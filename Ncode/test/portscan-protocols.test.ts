/**
 * portscan 协议指纹：按 fscan Plugins 的端口→探针方式，验证各协议请求与响应匹配。
 * 445/3389 在本机常被系统占用，这里直接对 probeProtocol 用临时端口测试，不绑定真实服务端口。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { makePortscanTool, PROTOCOL_PROBES, probeProtocol } from "../extension/tools/portscan.ts";

function listen(server: Server, port = 0): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
	});
}

function fcgiRecord(type: number, id: number, content: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header[0] = 1;
	header[1] = type;
	header.writeUInt16BE(id, 2);
	header.writeUInt16BE(content.length, 4);
	return Buffer.concat([header, content]);
}

function smb2NegotiateResponse(dialect: number): Buffer {
	const header = Buffer.alloc(64);
	Buffer.from([0xfe, 0x53, 0x4d, 0x42]).copy(header);
	header.writeUInt16LE(64, 4);
	const body = Buffer.alloc(8);
	body.writeUInt16LE(65, 0);
	body.writeUInt16LE(1, 2);
	body.writeUInt16LE(dialect, 4);
	const message = Buffer.concat([header, body]);
	const session = Buffer.alloc(4);
	session.writeUInt32BE(message.length, 0);
	return Buffer.concat([session, message]);
}

interface ProbeCase {
	name: string;
	port: number;
	service: string;
	banner?: string;
	reply: Buffer;
	check?: (sent: Buffer) => void;
}

const mongoReply = Buffer.alloc(16);
mongoReply.writeInt32LE(16, 0);
mongoReply.writeInt32LE(2013, 12);

const cases: ProbeCase[] = [
	{
		name: "FastCGI",
		port: 9000,
		service: "fastcgi",
		reply: Buffer.concat([
			fcgiRecord(6, 1, Buffer.from("Content-type: text/html\r\n\r\nFile not found")),
			fcgiRecord(3, 1, Buffer.alloc(8)),
		]),
		check: (sent) => {
			assert.equal(sent[0], 1);
			assert.equal(sent[1], 1, "首包必须是 BEGIN_REQUEST，不能是 GET_VALUES");
			const beginLen = sent.readUInt16BE(4);
			const paramsOff = 8 + beginLen;
			assert.equal(sent[paramsOff + 1], 4, "BEGIN_REQUEST 后应紧接 PARAMS");
			const paramsLen = sent.readUInt16BE(paramsOff + 4);
			const params = sent.subarray(paramsOff + 8, paramsOff + 8 + paramsLen);
			const pairs = new Map<string, string>();
			let p = 0;
			while (p < params.length) {
				const nameLen = params[p++]!;
				const valueLen = params[p++]!;
				const name = params.subarray(p, p + nameLen).toString();
				p += nameLen;
				const value = params.subarray(p, p + valueLen).toString();
				p += valueLen;
				pairs.set(name, value);
			}
			assert.equal(pairs.get("SCRIPT_FILENAME"), "/__ncode_probe__.php", "FastCGI 参数编码");
			assert.equal(pairs.get("REQUEST_METHOD"), "GET");
		},
	},
	{
		name: "NetBIOS",
		port: 139,
		service: "netbios",
		banner: "SMB1",
		reply: Buffer.concat([Buffer.from([0, 0, 0, 4]), Buffer.from([0xff, 0x53, 0x4d, 0x42])]),
		check: (sent) => {
			assert.equal(sent[0], 0, "NetBIOS session 头");
			assert.ok(sent.subarray(4, 8).equals(Buffer.from([0xff, 0x53, 0x4d, 0x42])));
		},
	},
	{
		name: "NetBIOS（SMB1 禁用）",
		port: 139,
		service: "netbios",
		banner: "NetBIOS",
		reply: Buffer.from([0x83, 0, 0, 1, 0x8f]),
		check: (sent) => {
			assert.equal(sent[0], 0, "NetBIOS session 头");
			assert.ok(sent.subarray(4, 8).equals(Buffer.from([0xff, 0x53, 0x4d, 0x42])));
		},
	},
	{
		name: "SMB",
		port: 445,
		service: "smb",
		banner: "SMB2.1",
		reply: smb2NegotiateResponse(0x0210),
		check: (sent) => {
			assert.equal(sent.readUInt32BE(0), sent.length - 4, "445 直连须带 4 字节长度头");
			assert.ok(sent.subarray(4, 8).equals(Buffer.from([0xfe, 0x53, 0x4d, 0x42])));
		},
	},
	{
		name: "MSRPC",
		port: 135,
		service: "msrpc",
		banner: "MSRPC",
		reply: Buffer.from([5, 0, 0x0c, 3, 0x10, 0, 0, 0]),
		check: (sent) => {
			assert.equal(sent[0], 5);
			assert.equal(sent[1], 0);
			assert.ok(sent.length >= 64);
		},
	},
	{
		name: "MSSQL",
		port: 1433,
		service: "mssql",
		banner: "MSSQL",
		reply: Buffer.from([4, 1, 0, 10, 0, 0, 1, 0, 0, 0]),
		check: (sent) => {
			assert.equal(sent[0], 0x12, "TDS prelogin");
			assert.equal(sent.readUInt16BE(2), 47);
		},
	},
	{
		name: "RDP",
		port: 3389,
		service: "rdp",
		banner: "RDP",
		reply: Buffer.from([3, 0, 0, 0x13, 0x0e, 0xd0, 0, 0, 0, 0, 0, 2, 0, 8, 0, 0, 0, 0, 0]),
		check: (sent) => {
			assert.equal(sent.length, 19);
			assert.equal(sent[5], 0xe0, "X.224 Connection Request");
		},
	},
	{
		name: "PostgreSQL",
		port: 5432,
		service: "postgres",
		banner: "PostgreSQL",
		reply: Buffer.from("N"),
		check: (sent) => {
			assert.ok(sent.equals(Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f])));
		},
	},
	{
		name: "Redis",
		port: 6379,
		service: "redis",
		banner: "+PONG",
		reply: Buffer.from("+PONG\r\n"),
		check: (sent) => {
			assert.equal(sent.toString("latin1"), "PING\r\n");
		},
	},
	{
		name: "Memcached",
		port: 11211,
		service: "memcached",
		banner: "VERSION 1.6.0",
		reply: Buffer.from("VERSION 1.6.0\r\n"),
		check: (sent) => {
			assert.equal(sent.toString("latin1"), "version\r\n");
		},
	},
	{
		name: "MongoDB",
		port: 27017,
		service: "mongodb",
		banner: "MongoDB",
		reply: mongoReply,
		check: (sent) => {
			assert.equal(sent.readInt32LE(12), 2013, "OP_MSG");
		},
	},
];

for (const c of cases) {
	test(`portscan 协议探针：${c.name}`, async () => {
		const received: Buffer[] = [];
		const sockets = new Set<Socket>();
		const server = createServer((sock) => {
			sockets.add(sock);
			sock.on("close", () => sockets.delete(sock));
			sock.on("data", (d: Buffer) => {
				received.push(d);
				sock.write(c.reply);
			});
		});
		const port = await listen(server);
		try {
			const result = await probeProtocol("127.0.0.1", port, 500, undefined, PROTOCOL_PROBES[c.port]!);
			assert.equal(result.open, true, `${c.name}: 端口应判定开放`);
			assert.equal(result.match?.service, c.service, `${c.name}: service`);
			if (c.banner) assert.equal(result.match?.banner, c.banner, `${c.name}: banner`);
			c.check?.(Buffer.concat(received));
		} finally {
			for (const s of sockets) s.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
}

test("portscan 协议探针：连接成功但无协议响应仍算开放", async () => {
	const sockets = new Set<Socket>();
	const server = createServer((sock) => {
		sockets.add(sock);
		sock.on("close", () => sockets.delete(sock));
	});
	const port = await listen(server);
	try {
		const result = await probeProtocol("127.0.0.1", port, 120, undefined, PROTOCOL_PROBES[445]!);
		assert.equal(result.open, true);
		assert.equal(result.match, null);
	} finally {
		for (const s of sockets) s.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("portscan 协议探针：对端正常关闭时不等满超时", async () => {
	const sockets = new Set<Socket>();
	const server = createServer((sock) => {
		sockets.add(sock);
		sock.on("close", () => sockets.delete(sock));
		sock.end();
	});
	const port = await listen(server);
	try {
		const started = Date.now();
		const result = await probeProtocol("127.0.0.1", port, 1000, undefined, PROTOCOL_PROBES[445]!);
		assert.equal(result.open, true);
		assert.equal(result.match, null);
		assert.ok(Date.now() - started < 800, `应在对端关闭后立即返回（实际 ${Date.now() - started}ms）`);
	} finally {
		for (const s of sockets) s.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("portscan：已知协议端口探针未命中时回退通用 HTTP 识别", async (t) => {
	const sockets = new Set<Socket>();
	const server = createServer((sock) => {
		sockets.add(sock);
		sock.on("close", () => sockets.delete(sock));
		sock.once("data", () => {
			sock.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
		});
	});
	let port: number;
	try {
		port = await listen(server, 6379);
	} catch {
		t.skip("本机 6379 已被占用，跳过已知端口回退测试");
		return;
	}
	try {
		const tool = makePortscanTool({ config: {} });
		const res = await tool.execute(
			"fallback",
			{ targets: "127.0.0.1", ports: "6379", timeout_ms: 500, brute: false },
			undefined,
			undefined,
			{},
		);
		const open = (res.structuredContent as { open: { service: string | null; verified: boolean }[] }).open;
		assert.equal(open.length, 1);
		assert.equal(open[0].service, "http", "Redis 探针未命中后应继续按 HTTP 识别");
		assert.equal(open[0].verified, true);
	} finally {
		for (const s of sockets) s.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
