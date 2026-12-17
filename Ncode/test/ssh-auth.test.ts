/**
 * ssh 认证回归：本地 ssh2 Server 验证两类曾致进程事件循环卡死的场景。
 * - 服务器只开 keyboard-interactive：密码登录须自动应答成功（自定义 authHandler 曾返回未配置方法 → ssh2 skipAuth 无限 nextTick 循环）
 * - 只有私钥、服务器只接受 password：须快速失败返回（authHandler 曾恒返回 "password" → 同样死循环）
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ssh2 from "ssh2";
import { buildBrutePasswordStages } from "../extension/knowledge.ts";
import { makeSshTool } from "../extension/tools/ssh.ts";

const { Server } = ssh2;

function rsaKey(): string {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "pkcs1", format: "pem" },
	});
	return privateKey;
}

async function startServer(opts: { acceptKiPassword?: string; acceptPassword?: string }): Promise<{ port: number; close: () => Promise<void> }> {
	const server = new Server({ hostKeys: [rsaKey()] }, (client) => {
		client.on("authentication", (ctx: any) => {
			if (ctx.method === "keyboard-interactive" && opts.acceptKiPassword !== undefined) {
				ctx.prompt([{ prompt: "Password: ", echo: false }], (answers: string[]) => {
					if (answers[0] === opts.acceptKiPassword) ctx.accept();
					else ctx.reject(["keyboard-interactive"]);
				});
				return;
			}
			if (ctx.method === "password" && opts.acceptPassword !== undefined) {
				if (ctx.password === opts.acceptPassword) ctx.accept();
				else ctx.reject(["password"]);
				return;
			}
			const left: string[] = [];
			if (opts.acceptKiPassword !== undefined) left.push("keyboard-interactive");
			if (opts.acceptPassword !== undefined) left.push("password");
			ctx.reject(left.length ? left : undefined);
		});
		client.on("ready", () => {
			client.on("session", (accept: any) => {
				const session = accept();
				session.on("exec", (accept2: any) => {
					const stream = accept2();
					stream.write("ok\n");
					stream.exit(0);
					stream.end();
				});
			});
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	return { port, close: () => new Promise((r) => server.close(() => r())) };
}

test("ssh：服务器只开 keyboard-interactive 时密码登录自动应答（不死循环）", async () => {
	const srv = await startServer({ acceptKiPassword: "s3cret" });
	try {
		const ssh = makeSshTool();
		const res = await ssh.execute(
			"t1",
			{ action: "exec", host: "127.0.0.1", port: srv.port, username: "u", password: "s3cret", command: "echo hi", timeout_s: 5 },
			undefined,
			undefined,
			{} as never,
		);
		assert.ok(!res.isError, JSON.stringify(res.content));
		assert.match((res.content[0] as { text: string }).text, /exit=0/);
		assert.match((res.content[0] as { text: string }).text, /ok/);
	} finally {
		await srv.close();
	}
});

test("ssh：纯私钥对 password-only 服务器快速失败返回（不挂死事件循环）", async () => {
	const srv = await startServer({ acceptPassword: "s3cret" });
	try {
		const ssh = makeSshTool();
		const started = Date.now();
		const res = await ssh.execute(
			"t2",
			{
				action: "exec",
				host: "127.0.0.1",
				port: srv.port,
				username: "u",
				private_key: rsaKey(),
				command: "echo hi",
				timeout_s: 5,
			},
			undefined,
			undefined,
			{} as never,
		);
		assert.equal(res.isError, true);
		assert.match((res.content[0] as { text: string }).text, /认证|authentication/i);
		assert.ok(Date.now() - started < 5000, "认证失败应立即返回，而非等超时");
	} finally {
		await srv.close();
	}
});

test("ssh brute：省略 passwords 时内置弱口令兜底（含 P@ssword）", async () => {
	// cwd 切临时目录：仓库内 tools/dict/ 现在能解析到真实字典，会绕过内置兜底；此测试专测兜底路径
	const prevCwd = process.cwd();
	process.chdir(mkdtempSync(join(tmpdir(), "ncode-nodict-")));
	const srv = await startServer({ acceptPassword: "P@ssword" });
	try {
		const res = await makeSshTool().execute(
			"t3",
			{ action: "brute", host: "127.0.0.1", port: srv.port, users: ["admin"], timeout_s: 3 },
			undefined,
			undefined,
			{} as never,
		);
		const text = (res.content[0] as { text: string }).text;
		assert.match(text, /admin \/ P@ssword/);
	} finally {
		await srv.close();
		process.chdir(prevCwd);
	}
});

test("ssh brute：fscan {user} 占位符按用户名展开", { skip: !existsSync(new URL("../tools/dict/rockyou.txt", import.meta.url)) && "tools/dict 资产未安装（发行附件）" }, async () => {
	const srv = await startServer({ acceptPassword: "alice123" });
	try {
		const res = await makeSshTool().execute(
			"t4",
			{
				action: "brute",
				host: "127.0.0.1",
				port: srv.port,
				users: ["alice"],
				passwords: ["{user}123"],
				timeout_s: 3,
			},
			undefined,
			undefined,
			{} as never,
		);
		const text = (res.content[0] as { text: string }).text;
		assert.match(text, /alice \/ alice123/);
		assert.match(text, /密码模板 141526（档位：dictgen 社工字典 1 \/ rockyou 100000 \/ 10k-most-common 2105 \/ 100k-most-used-passwords-NCSC 39420；去重后 141526）/);
		assert.match(text, /理论上限 141526，实际尝试 1 次/);
	} finally {
		await srv.close();
	}
});

test("在线爆破字典顺序：社工 → rockyou → 10k → 100k，跨档去重", () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-dict-"));
	try {
		writeFileSync(join(dir, "rockyou.txt"), "r1\nr2\nshared\n");
		writeFileSync(join(dir, "10k-most-common.txt"), "t1\nshared\n");
		writeFileSync(join(dir, "100k-most-used-passwords-NCSC.txt"), "n1\n");
		const stages = buildBrutePasswordStages({ dict_dir: dir }, ["s1", "shared"]);
		assert.deepEqual(
			stages.map((s) => s.name),
			["dictgen 社工字典", "rockyou", "10k-most-common", "100k-most-used-passwords-NCSC"],
		);
		assert.deepEqual(
			stages.map((s) => s.passwords),
			[["s1", "shared"], ["r1", "r2"], ["t1"], ["n1"]],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
