/**
 * 内生服务客户端（ssh/ftp/mysql/postgres）测试：
 * 门禁 scope 覆盖 + 参数校验 + 失败路径（无网络依赖；真实服务端到端见 WSL 冒烟）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSshTool } from "../extension/tools/ssh.ts";
import { makeFtpTool } from "../extension/tools/ftp.ts";
import { makeMysqlTool } from "../extension/tools/mysql.ts";
import { makePostgresTool } from "../extension/tools/postgres.ts";
import { makeGateHandler } from "../extension/gate.ts";
import { Store } from "../extension/store.ts";
import { loadProjectScope } from "../extension/config.ts";
import type { ToolDefinition } from "../extension/pi-types.ts";

async function call(tool: ToolDefinition, params: Record<string, unknown>) {
	return (await tool.execute("t", params, undefined, undefined, {} as never)) as { content: { text: string }[]; isError?: boolean };
}

function setupProject(): string {
	const dir = mkdtempSync(join(tmpdir(), "ncode-svc-"));
	writeFileSync(join(dir, "scope.json"), JSON.stringify({ allowed_cidrs: ["10.0.0.0/8"], blocked: ["*.gov.cn", "*.edu.cn"] }));
	return dir;
}

test("门禁：ssh/mysql/postgres 的 host 被 scope 校验拦截与放行", async () => {
	const dir = setupProject();
	const cwd = process.cwd();
	process.chdir(dir);
	const store = new Store(dir);
	try {
		const scope = loadProjectScope(dir);
		const gate = makeGateHandler({ scope, store });
		const run = (tool: string, input: Record<string, unknown>) =>
			gate({ type: "tool_call", toolCallId: "g", toolName: tool, input }, {} as never);

		assert.equal((await run("ssh", { action: "exec", host: "www.gov.cn", username: "root", command: "id" }))?.block, true);
		assert.equal((await run("mysql", { action: "query", host: "www.gov.cn", username: "root", sql: "select 1" }))?.block, true);
		assert.equal((await run("postgres", { action: "query", host: "www.edu.cn", username: "pg" }))?.block, true);
		assert.equal(await run("ssh", { action: "exec", host: "10.0.190.33", username: "root", command: "id" }), undefined);
		assert.equal(await run("mysql", { action: "query", host: "10.0.190.33", username: "root", sql: "select 1" }), undefined);

		// 放行后工具自身参数校验先于网络：缺 password 应报参数错误而非连接
		const sshRes = await call(makeSshTool(), { action: "exec", host: "10.0.190.33", username: "root", command: "id" });
		assert.match(sshRes.content[0].text, /password 或 private_key/);
		const pgRes = await call(makePostgresTool(), { action: "query", host: "10.0.190.33", username: "postgres", sql: "select 1" });
		assert.match(pgRes.content[0].text, /需要 password/);
	} finally {
		store.close();
		process.chdir(cwd);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("brute 取消组合上限 + ftp 连接失败路径", async () => {
	const bigUsers = Array.from({ length: 30 }, (_, i) => `u${i}`);
	const bigPw = Array.from({ length: 20 }, (_, i) => `p${i}`);
	const sshRes = await call(makeSshTool(), {
		action: "brute",
		host: "127.0.0.1",
		port: 1,
		users: bigUsers,
		passwords: bigPw,
		timeout_s: 0.2,
	});
	assert.doesNotMatch(sshRes.content[0].text, /超上限/);
	assert.match(sshRes.content[0].text, /无命中/);
	const ftpRes = await call(makeFtpTool(), { action: "brute", host: "127.0.0.1", port: 1, users: bigUsers, passwords: bigPw });
	assert.doesNotMatch(ftpRes.content[0].text, /超上限/);
	assert.match(ftpRes.content[0].text, /无命中/);

	const ftpDead = await call(makeFtpTool(), { action: "login", host: "127.0.0.1", port: 1, username: "a", password: "b" });
	assert.equal(ftpDead.isError, true);
});
