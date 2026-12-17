/**
 * dictgen：normal/mini 生成、首字母大写变体、去重与截断。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDictgenTool } from "../extension/tools/dictgen.ts";

function lines(path: string): string[] {
	return readFileSync(path, "utf8").trimEnd().split("\n");
}

test("dictgen：mini 含首字母大写变体且去重", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-dictgen-"));
	const out = join(dir, "mini.txt");
	try {
		const tool = makeDictgenTool();
		const r = await tool.execute(
			"d1",
			{ keywords: ["alice", "alice", "example"], size: "mini", output: out },
			undefined,
			undefined,
			undefined as never,
		);
		assert.equal(r.isError, undefined);
		const list = lines(out);
		assert.equal(new Set(list).size, list.length);
		assert.ok(list.includes("Alice@123"));
		assert.ok(list.includes("Alice@@123"));
		assert.ok(list.includes("Alice123!@#"));
		assert.ok(list.includes("alice@123"));
		assert.ok(list.includes("Example2026"));
		assert.ok(list.includes("P@ssw0rd"));
		assert.equal((r.structuredContent as { count: number }).count, list.length);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("dictgen：normal 覆盖用户名/符号/年份组合与首字母大写", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-dictgen-"));
	const out = join(dir, "normal.txt");
	try {
		const tool = makeDictgenTool();
		const r = await tool.execute(
			"d2",
			{ keyword: "acme,2026", size: "normal", output: out },
			undefined,
			undefined,
			undefined as never,
		);
		assert.equal(r.isError, undefined);
		const list = lines(out);
		assert.ok(list.includes("Acme@root"));
		assert.ok(list.includes("root@Acme"));
		assert.ok(list.includes("Acme@123!"));
		assert.ok(list.includes("Acme123@"));
		assert.ok(list.includes("Acme2026"));
		assert.ok(list.includes("acme@root"));
		assert.ok(list.includes("2026@root"));
		assert.ok((r.structuredContent as { count: number }).count > 2000);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("dictgen：max_lines 截断与缺关键词报错", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-dictgen-"));
	const out = join(dir, "cap.txt");
	try {
		const tool = makeDictgenTool();
		const r = await tool.execute(
			"d3",
			{ keywords: ["alice"], size: "normal", output: out, max_lines: 10 },
			undefined,
			undefined,
			undefined as never,
		);
		assert.equal(lines(out).length, 10);
		assert.equal((r.structuredContent as { truncated: boolean }).truncated, true);

		const bad = await tool.execute(
			"d4",
			{ keywords: [] },
			undefined,
			undefined,
			undefined as never,
		);
		assert.equal(bad.isError, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("dictgen paths：关键词×通用段二段组合（双向/连字符/拼接）与去重", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-dictgen-p-"));
	const out = join(dir, "path.txt");
	try {
		const tool = makeDictgenTool();
		const r = await tool.execute("p1", { keywords: ["Atlas"], mode: "paths", size: "normal", output: out }, undefined, undefined, undefined as never);
		assert.equal(r.isError, undefined);
		const list = lines(out);
		assert.equal(new Set(list).size, list.length, "路径字典不得重复");
		assert.ok(list.includes("atlas"), "关键词小写单段");
		assert.ok(list.includes("atlas/admin") && list.includes("admin/atlas"), "二段双向");
		assert.ok(list.includes("atlas-admin") && list.includes("atlasadmin"), "normal 含连字符与拼接形态");
		assert.ok(list.includes("atlas/metadata") && list.includes("atlas/v1"), "API 名词段");
		assert.ok(!list.includes("atlas/flag"), "不得出现靶场语汇段");
		const mini = await tool.execute("p2", { keywords: ["atlas"], mode: "paths", size: "mini", output: join(dir, "m.txt") }, undefined, undefined, undefined as never);
		const miniList = lines(join(dir, "m.txt"));
		assert.ok(miniList.includes("atlas/api") && !miniList.includes("atlas/metadata"), "mini 段表收窄");
		assert.equal((mini.structuredContent as { mode: string }).mode, "paths");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("dictgen files：关键词×凭据词根×扩展名组合", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-dictgen-f-"));
	const out = join(dir, "file.txt");
	try {
		const tool = makeDictgenTool();
		const r = await tool.execute("f1", { keywords: ["vault", "DB"], mode: "files", size: "normal", output: out }, undefined, undefined, undefined as never);
		assert.equal(r.isError, undefined);
		const list = lines(out);
		assert.equal(new Set(list).size, list.length, "文件名字典不得重复");
		assert.ok(list.includes("credentials.conf"), "通用单文件 root+ext");
		assert.ok(list.includes("vault.conf") && list.includes("db.env"), "关键词+扩展名");
		assert.ok(list.includes("vault_credentials.conf") && list.includes("credentials_vault.conf"), "双向组合");
		assert.ok(list.includes("vault-password.cfg"), "连字符形态（normal）");
		assert.ok(list.every((f) => /\.(conf|cfg|ini|env|json|yml|yaml|txt|xml|properties|bak)$/.test(f)), "全部带已知扩展名");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("dictgen：无 mode 默认 social 且默认文件名随模式切换", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-dictgen-d-"));
	const cwd = process.cwd();
	process.chdir(dir);
	try {
		const tool = makeDictgenTool();
		await tool.execute("d1", { keywords: ["alice"], size: "mini" }, undefined, undefined, undefined as never);
		assert.ok(existsSync("social-dict.txt"), "默认 social 输出 social-dict.txt");
		await tool.execute("d2", { keywords: ["alice"], mode: "paths", size: "mini" }, undefined, undefined, undefined as never);
		assert.ok(existsSync("path-dict.txt"), "paths 默认 path-dict.txt");
		await tool.execute("d3", { keywords: ["alice"], mode: "files", size: "mini" }, undefined, undefined, undefined as never);
		assert.ok(existsSync("file-dict.txt"), "files 默认 file-dict.txt");
	} finally {
		process.chdir(cwd);
		rmSync(dir, { recursive: true, force: true });
	}
});
