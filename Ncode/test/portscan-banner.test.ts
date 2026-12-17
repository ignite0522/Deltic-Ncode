/**
 * portscan banner 指纹：SSH banner 识别、无 banner 标记、全开无 banner 网关告警。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import { makePortscanTool } from "../extension/tools/portscan.ts";

function listen(server: Server): Promise<number> {
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
	});
}

test("portscan：banner 指纹、无 banner 标记、全开网关告警", async () => {
	const sshServer = createServer((sock) => {
		sock.write("SSH-2.0-TestServer\r\n");
	});
	const blackhole = createServer(() => {
		/* 接受连接但不发数据，模拟全连接网关/黑洞 */
	});
	// 非标准 HTTP 端口：等客户端发请求才响应，用于验证 150ms 后的通用 HEAD 兜底
	const httpServer = createServer((sock) => {
		sock.once("data", () => {
			sock.write("HTTP/1.1 200 OK\r\nServer: TestHTTP\r\nContent-Length: 0\r\n\r\n");
		});
	});
	const sshPort = await listen(sshServer);
	const holePort = await listen(blackhole);
	const httpPort = await listen(httpServer);
	const tool = makePortscanTool({ config: {} });

	try {
		const sshRes = await tool.execute(
			"p1",
			{ targets: "127.0.0.1", ports: String(sshPort), timeout_ms: 500, brute: false },
			undefined,
			undefined,
			{},
		);
		const sshOpen = (sshRes.structuredContent as { open: { service: string | null; verified: boolean }[] }).open;
		assert.equal(sshOpen[0].service, "ssh");
		assert.equal(sshOpen[0].verified, true);

		// 非标准端口：被动等不到 banner，150ms 后发 HEAD 识别 HTTP
		const httpRes = await tool.execute(
			"p4",
			{ targets: "127.0.0.1", ports: String(httpPort), timeout_ms: 800, brute: false },
			undefined,
			undefined,
			{},
		);
		const httpOpen = (httpRes.structuredContent as { open: { service: string | null; verified: boolean }[] }).open;
		assert.equal(httpOpen[0].service, "http");
		assert.equal(httpOpen[0].verified, true);

		const holeRes = await tool.execute(
			"p2",
			{ targets: "127.0.0.1", ports: String(holePort), timeout_ms: 300, brute: false },
			undefined,
			undefined,
			{},
		);
		const holeOpen = (holeRes.structuredContent as { open: { verified: boolean }[] }).open;
		assert.equal(holeOpen[0].verified, false);
		assert.equal((holeRes.structuredContent as { suspect_gateway: boolean }).suspect_gateway, false);

		// banner=false：连上即返回，不等超时；无 service/verified
		const fastRes = await tool.execute(
			"p5",
			{ targets: "127.0.0.1", ports: String(holePort), timeout_ms: 300, banner: false, brute: false },
			undefined,
			undefined,
			{},
		);
		const fast = fastRes.structuredContent as { open: { banner: string | null; verified: boolean }[] };
		assert.equal(fast.open.length, 1);
		assert.equal(fast.open[0].banner, null);
		assert.equal(fast.open[0].verified, false);

		// 4 个黑洞端口全开 → 疑似全连接网关（默认 6 端口扫描也会命中）
		const holes: Server[] = [];
		const ports: number[] = [];
		for (let i = 0; i < 4; i++) {
			const s = createServer(() => {});
			holes.push(s);
			ports.push(await listen(s));
		}
		try {
			const gwRes = await tool.execute(
				"p3",
				{ targets: "127.0.0.1", ports: ports.join(","), timeout_ms: 300, concurrency: 8, brute: false },
				undefined,
				undefined,
				{},
			);
			const gw = gwRes.structuredContent as { open: { verified: boolean }[]; suspect_gateway: boolean };
			assert.equal(gw.open.length, 4);
			assert.equal(gw.open.every((o) => !o.verified), true);
			assert.equal(gw.suspect_gateway, true);
			const text = gwRes.content?.[0]?.type === "text" ? gwRes.content[0].text : "";
			assert.match(text, /疑似全连接网关/);
		} finally {
			for (const s of holes) s.close();
		}
	} finally {
		sshServer.close();
		blackhole.close();
		httpServer.close();
	}
});
