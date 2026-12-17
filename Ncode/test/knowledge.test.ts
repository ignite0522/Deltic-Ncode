/**
 * 知识库内置链路测试：kb_query 子目录泛化 + 未命中提示 ghsearch。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { passwordForUser } from "../extension/knowledge.ts";
import { makeKbTool } from "../extension/tools/kb.ts";

test("kb_query：知识库子目录泛化 + 未命中提示 ghsearch", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-kb2-"));
	const oldCwd = process.cwd();
	process.chdir(dir);
	try {
		mkdirSync(join(dir, "knowledge", "poc"), { recursive: true });
		writeFileSync(join(dir, "knowledge", "poc", "hugegraph-cve-2024-27348.yaml"), "id: hugegraph-cve-2024-27348\n");
		writeFileSync(
			join(dir, "knowledge", "poc", "toolshell-cve-2025-53770.yaml"),
			"id: CVE-2025-53770\ninfo:\n  name: Microsoft SharePoint ToolShell\n",
		);
		writeFileSync(
			join(dir, "knowledge", "poc", "engine-pocs.jsonl"),
			'{"id":"alpha-cve","name":"Alpha Product RCE"}\n{"id":"beta-cve","name":"Beta Product RCE"}\n',
		);
		const kb = makeKbTool({ config: {} });
		const hit = await kb.execute("t", { kind: "poc", keyword: "hugegraph" }, undefined, undefined, {} as never);
		assert.match((hit.content as { type: string; text: string }[])[0].text, /hugegraph/);
		const multi = await kb.execute(
			"t",
			{ kind: "poc", keyword: "ToolShell CVE-2025-53770" },
			undefined,
			undefined,
			{} as never,
		);
		const multiText = (multi.content as { type: string; text: string }[])[0].text;
		assert.match(multiText, /toolshell-cve-2025-53770/);
		assert.match(multiText, /ToolShell/);
		const jsonl = await kb.execute("t", { kind: "poc", keyword: "beta-cve" }, undefined, undefined, {} as never);
		const jsonlText = (jsonl.content as { type: string; text: string }[])[0].text;
		assert.match(jsonlText, /engine-pocs\.jsonl/);
		assert.match(jsonlText, /Beta Product RCE/);
		assert.doesNotMatch(jsonlText, /Alpha Product RCE/);
		const miss = await kb.execute("t", { kind: "poc", keyword: "notexist-xyz" }, undefined, undefined, {} as never);
		assert.match((miss.content as { type: string; text: string }[])[0].text, /ghsearch/);
	} finally {
		process.chdir(oldCwd);
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* Windows 文件锁留给系统清理 */
		}
	}
});

const DICT_URL = new URL("../tools/dict/passwords.txt", import.meta.url);

test("passwords.txt：一行一个密码、无 user:pass、无重复", { skip: !existsSync(DICT_URL) && "tools/dict 资产未安装（发行附件）" }, () => {
	const raw = readFileSync(DICT_URL, "utf8");
	const lines = raw
		.split(/\r?\n/)
		.map((s) => s.trim())
		.filter((s) => s && !s.startsWith("#"));
	assert.ok(lines.includes("P@ssword"), "内置字典必须包含 P@ssword");
	assert.ok(lines.includes("{user}123"), "fscan 占位符模板应保留");
	assert.ok(lines.includes("{empty}"), "fscan 空口令应保留");
	assert.equal(
		lines.some((s) => s.includes(":")),
		false,
		"密码行不能写成 user:pass",
	);
	assert.equal(new Set(lines).size, lines.length, "字典不能有重复密码");
});

test("passwordForUser：展开 {user} 占位符与 {empty} 空口令", () => {
	assert.equal(passwordForUser("{user}123", "alice"), "alice123");
	assert.equal(passwordForUser("{empty}", "alice"), "");
	assert.equal(passwordForUser("P@ssword", "alice"), "P@ssword");
});
