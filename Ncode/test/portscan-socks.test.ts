/**
 * portscan SOCKS5 回归：所有 TCP 探测必须经代理拨号，直连路径不受影响。
 */

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer, connect, type Server, type Socket } from "node:net";
import { test } from "node:test";
import ssh2 from "ssh2";
import { makePortscanTool } from "../extension/tools/portscan.ts";

const { Server: SshServer } = ssh2;

function listen(server: Server): Promise<number> {
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
	});
}

/** 最小 SOCKS5 服务端：只支持无认证 CONNECT，记录拨号次数。 */
async function startSocks5(): Promise<{ port: number; hits: () => number; close: () => Promise<void> }> {
	let hits = 0;
	const server = createServer((client: Socket) => {
		let stage: "greeting" | "request" | "relay" = "greeting";
		let buf = Buffer.alloc(0);
		const fail = () => {
			client.destroy();
		};
		const onData = (chunk: Buffer) => {
			buf = Buffer.concat([buf, chunk]);
			if (stage === "greeting") {
				if (buf.length < 2) return;
				const n = buf[1]!;
				if (buf.length < 2 + n) return;
				buf = buf.subarray(2 + n);
				client.write(Buffer.from([5, 0]));
				stage = "request";
			}
			if (stage === "request") {
				if (buf.length < 4) return;
				const atyp = buf[3]!;
				let addrLen = 0;
				let host = "";
				if (atyp === 1) {
					addrLen = 4;
					if (buf.length < 4 + addrLen + 2) return;
					host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
				} else if (atyp === 3) {
					if (buf.length < 5) return;
					addrLen = buf[4]!;
					if (buf.length < 5 + addrLen + 2) return;
					host = buf.subarray(5, 5 + addrLen).toString();
					addrLen += 1;
				} else {
					fail();
					return;
				}
				const port = buf.readUInt16BE(4 + addrLen);
				buf = buf.subarray(4 + addrLen + 2);
				hits++;
				const upstream = connect(port, host, () => {
					client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
					stage = "relay";
					client.off("data", onData);
					if (buf.length) upstream.write(buf);
					client.pipe(upstream);
					upstream.pipe(client);
				});
				upstream.on("error", fail);
				client.on("error", () => upstream.destroy());
				return;
			}
		};
		client.on("data", onData);
	});
	const port = await listen(server);
	return {
		port,
		hits: () => hits,
		close: () => new Promise((resolve) => server.close(() => resolve())),
	};
}

test("portscan：socks 参数经 SOCKS5 探测并识别 SSH banner", async () => {
	const target = createServer((sock) => {
		sock.write("SSH-2.0-SocksTarget\r\n");
	});
	const targetPort = await listen(target);
	const proxy = await startSocks5();
	try {
		const tool = makePortscanTool({ config: {} });
		const res = await tool.execute(
			"p-socks",
			{
				targets: "127.0.0.1",
				ports: String(targetPort),
				timeout_ms: 1000,
				concurrency: 1,
				brute: false,
				socks: `127.0.0.1:${proxy.port}`,
			},
			undefined,
			undefined,
			{} as never,
		);
		const open = (res.structuredContent as { open: { service: string | null; verified: boolean }[] }).open;
		assert.equal(open.length, 1);
		assert.equal(open[0]!.service, "ssh");
		assert.equal(open[0]!.verified, true);
		assert.ok(proxy.hits() >= 1, "探测必须经过 SOCKS5 代理");
	} finally {
		await proxy.close();
		target.close();
	}
});

/** 接受任意用户名、固定密码的 ssh2 服务端 */
async function startSsh(password: string): Promise<{ port: number; close: () => Promise<void> }> {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "pkcs1", format: "pem" },
	});
	const server = new SshServer({ hostKeys: [privateKey] }, (client) => {
		client.on("authentication", (ctx: any) => {
			if (ctx.method === "password" && ctx.password === password) ctx.accept();
			else ctx.reject(["password"]);
		});
	});
	const port = await listen(server as unknown as Server);
	return { port, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

test("portscan：socks 参数贯穿口令尝试（SSH brute 经代理命中）", async () => {
	const ssh = await startSsh("P@ssword");
	const proxy = await startSocks5();
	try {
		const tool = makePortscanTool({ config: {} });
		const res = await tool.execute(
			"p-socks-brute",
			{
				targets: "127.0.0.1",
				ports: String(ssh.port),
				timeout_ms: 1000,
				concurrency: 1,
				socks: `127.0.0.1:${proxy.port}`,
				brute_users: ["admin"],
				brute_passwords: ["P@ssword"],
			},
			undefined,
			undefined,
			{} as never,
		);
		const text = res.content?.[0]?.type === "text" ? res.content[0].text : "";
		assert.match(text, /admin \/ P@ssword/);
		assert.ok(proxy.hits() >= 2, "扫描与口令尝试都必须经过 SOCKS5 代理");
	} finally {
		await proxy.close();
		await ssh.close();
	}
});
