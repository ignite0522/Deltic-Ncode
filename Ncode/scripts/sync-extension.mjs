/**
 * embedded ncode → standalone extension/ 同步脚本。
 * 处理两副本已知差异：typebox 包名、bash 工具（依赖 pi 核心树，standalone 摘除）。
 * 用法：node scripts/sync-extension.mjs
 */

import { cpSync, rmSync, readdirSync, readFileSync, writeFileSync, statSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
// 开发机优先 refs 最新源；开源用户只有合并进仓的 pi/ 快照（以源文件存在为准，空目录不算）
const NCODE_SRC_REL = "packages/coding-agent/src/extensions/ncode/index.ts";
const PI_ROOT = [join(REPO, "refs/pi-mono"), join(REPO, "pi")].find((p) => existsSync(join(p, NCODE_SRC_REL))) ?? join(REPO, "pi");
const SRC = join(PI_ROOT, "packages/coding-agent/src/extensions/ncode");
const DST = join(REPO, "extension");

function walk(dir) {
	const out = [];
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) out.push(...walk(p));
		else if (p.endsWith(".ts")) out.push(p);
	}
	return out;
}

cpSync(SRC, DST, { recursive: true });
// embedded 已删除但 standalone 可能残留的文件（改名/删除工具时维护此列表）
for (const gone of ["tools/bash.ts", "tools/case.ts"]) rmSync(join(DST, gone), { force: true });
for (const f of walk(DST)) {
	let src = readFileSync(f, "utf8");
	src = src.replaceAll('from "typebox"', 'from "@sinclair/typebox"');
	// pi 核心树类型 → 本地 pi-types（standalone 没有 ../../core）
	src = src.replaceAll('from "../../core/extensions/types.ts"', 'from "./pi-types.ts"');
	src = src.replace(/import \{ makeNcodeBashTool \} from "\.\/tools\/bash\.ts";\n/, "");
	src = src.replace(
		/\t*\/\/[^\n]*同名覆盖内置 bash[^\n]*\n\t*makeNcodeBashTool\(\{ proxy: config\.proxy \}\),\n/,
		"",
	);
	writeFileSync(f, src);
}
console.log(`synced ${walk(DST).length} files → ${DST}`);
