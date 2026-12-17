/**
 * kb 兜底索引验收：rg 不可用时（PATH 无 rg、无 sidecar），walk 索引应覆盖
 * 深层目录（>5 层）与非旧白名单后缀（.java），并返回新的提示文案。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeKbTool } from "../extension/tools/kb.ts";

test("kb 兜底：深目录 + .java 后缀 + 无 rg 时仍可检索", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-kb-fallback-"));
	const oldCwd = process.cwd();
	const oldPath = process.env.PATH;
	const oldRg = process.env.NCODE_RG;
	try {
		// 深度 8 的 .java（旧规则：深度>5 且后缀不在白名单，双杀）
		const deep = join(dir, "knowledge", "scripts", "poc-x", "CVE-2099-0001", "src", "a", "b", "c");
		mkdirSync(deep, { recursive: true });
		writeFileSync(join(deep, "Exploit.java"), "class MarkerXyzFallback {}\n");
		// 同层白名单文件做对照
		writeFileSync(join(dir, "knowledge", "readme.md"), "markerXyzFallback normal doc\n");

		process.chdir(dir);
		process.env.PATH = ""; // 让 resolveRg 的 PATH 探测失败 → 强制走 walk 兜底
		delete process.env.NCODE_RG;

		const tool = makeKbTool({ config: {} });
		const res = await tool.execute("t1", { keyword: "markerXyzFallback" }, undefined, undefined, {} as never);
		const text = String((res as { content: { text?: string }[] }).content[0]?.text ?? "");
		assert.match(text, /回退索引/, "应走兜底索引路径");
		assert.match(text, /Exploit\.java/, "深层 .java 应被兜底索引覆盖");
		assert.match(text, /readme\.md/, "白名单文件仍应命中");
	} finally {
		process.chdir(oldCwd);
		if (oldPath === undefined) delete process.env.PATH;
		else process.env.PATH = oldPath;
		if (oldRg !== undefined) process.env.NCODE_RG = oldRg;
		rmSync(dir, { recursive: true, force: true });
	}
});
