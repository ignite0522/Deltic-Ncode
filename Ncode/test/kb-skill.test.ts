import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("ncode-kb skill：Python 脚本优先 + JSONL 行级打分", () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-kb-skill-"));
	try {
		mkdirSync(join(dir, "docs"));
		mkdirSync(join(dir, "scripts"));
		mkdirSync(join(dir, "poc"));
		writeFileSync(
			join(dir, "docs", "thinkphp.md"),
			"thinkphp ".repeat(10),
		);
		writeFileSync(join(dir, "scripts", "thinkphp_rce.py"), "print('thinkphp rce')\n");
		writeFileSync(
			join(dir, "poc", "engine-pocs.jsonl"),
			'{"name":"other","body":"unrelated"}\n{"name":"thinkphp","body":"thinkphp rce poc"}\n',
		);
		const r = spawnSync(
			"python3",
			[join("bin", "claude-skills", "ncode-kb", "kb.py"), "thinkphp", "20"],
			{ encoding: "utf8", env: { ...process.env, NCODE_KB_DIRS: dir } },
		);
		assert.equal(r.status, 0, r.stderr);
		const out = r.stdout;
		assert.match(out, /【第一梯队·Python 脚本】/);
		const pyIdx = out.indexOf("thinkphp_rce.py");
		const mdIdx = out.indexOf("thinkphp.md");
		assert.ok(pyIdx >= 0 && mdIdx > pyIdx, "Python 脚本应排在文档之前");
		const jsonl = out.split("\n").find((line) => line.includes("engine-pocs.jsonl"));
		assert.ok(jsonl, "JSONL 应命中");
		assert.match(jsonl!, /thinkphp rce poc/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
