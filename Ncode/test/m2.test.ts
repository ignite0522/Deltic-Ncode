/**
 * M2 扫描引擎测试：本地 http server 端到端（dirscan）+ portscan。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePortscanTool } from "../extension/tools/portscan.ts";
import { makeDirscanTool } from "../extension/tools/dirscan.ts";
import type { NcodeConfig } from "../extension/config.ts";

function startTestServer(dict: string): Promise<{ server: Server; url: string; dir: string }> {
	return new Promise((resolve) => {
		const dir = mkdtempSync(join(tmpdir(), "ncode-m2-"));
		writeFileSync(join(dir, "dict.txt"), dict);
		const server = createServer((req, res) => {
			const u = req.url ?? "/";
			if (u === "/") {
				res.writeHead(200, { "Server": "nginx", "Content-Type": "text/html" });
				res.end("<html><title>GitLab Test Instance</title><body>gitlab 16.1</body></html>");
			} else if (u === "/admin") {
				res.writeHead(200, { "Content-Type": "text/html" });
				res.end("<html>admin panel secret-content-xyz</html>");
			} else if (u === "/vulnerable-endpoint") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end('{"vuln": "confirmed-marker-9876"}');
			} else {
				res.writeHead(404);
				res.end("custom not found page with a long body to differ from hits");
			}
		});
		server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, dir }));
	});
}

test("M2 端到端：dirscan/portscan", async () => {
	const { server, url, dir } = await startTestServer(["admin", "backup", "nonexistent-path"].join("\n"));
	const oldCwd = process.cwd();
	process.chdir(dir);
	try {
		const config: NcodeConfig = { dict_dir: join(dir, "dict.txt") };

		// dirscan：404 基线过滤
		const ds = makeDirscanTool({ config });
		const dsRes = await ds.execute("t2", { target: url }, undefined, undefined, {});
		const dsStructured = dsRes.structuredContent as { hits: { path: string; status: number }[] };
		assert.equal(dsRes.isError, undefined);
		assert.deepEqual(dsStructured.hits.map((h) => h.path), ["/admin"]);
		assert.equal(dsStructured.hits[0].status, 200);

		// portscan：扫本机已监听端口
		const port = (server.address() as { port: number }).port;
		const ps = makePortscanTool({ config });
		const psRes = await ps.execute("t4", { targets: "127.0.0.1", ports: String(port), banner: false, brute: false }, undefined, undefined, {});
		const psStructured = psRes.structuredContent as { open: { ip: string; port: number }[] };
		assert.equal(psRes.isError, undefined);
		assert.ok(psStructured.open.some((o) => o.port === port));
	} finally {
		process.chdir(oldCwd);
		server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
