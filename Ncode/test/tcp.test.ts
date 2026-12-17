/**
 * tcp 工具测试：本地 echo server 端到端 + 转义 + 连接失败。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { makeTcpTool, unescapePayload } from "../extension/tools/tcp.ts";

test("tcp：banner+回显（read_lines 提前返回）与 payload 转义", async () => {
	const server = createServer((s) => {
		s.write("HELLO\n");
		s.on("data", (d) => s.write(d));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	try {
		const def = makeTcpTool();
		const res = (await def.execute("1", { host: "127.0.0.1", port, payload: "PING\r\n", read_lines: 2, wait_ms: 5000 }, undefined, undefined, {} as never)) as {
			content: { text: string }[];
		};
		assert.match(res.content[0].text, /HELLO/);
		assert.match(res.content[0].text, /PING/);
		assert.equal(unescapePayload("\\x41\\n"), "A\n");
		assert.equal(unescapePayload("a\\\\b"), "a\\b");
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
	}
});

test("tcp：连接失败返回 isError", async () => {
	const def = makeTcpTool();
	const res = (await def.execute("2", { host: "127.0.0.1", port: 1, timeout_ms: 2000 }, undefined, undefined, {} as never)) as { isError?: boolean };
	assert.equal(res.isError, true);
});
