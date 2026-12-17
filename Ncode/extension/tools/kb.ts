/**
 * kb：知识库全文查询（rg 优先，内置索引回退）。
 * 目录解析链见 knowledge.ts：config.knowledge_dirs → 项目 knowledge/<kind> → exe 旁挂 knowledge/<kind>。
 * 未命中提示 ghsearch 互联网检索。
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Type } from "@sinclair/typebox";
import { type NcodeConfig, projectDir } from "../config.ts";
import { resolveKnowledgeDirs, resolveKnowledgeRoots } from "../knowledge.ts";
import type { ToolDefinition } from "../pi-types.ts";

export interface KbDeps {
	config: NcodeConfig;
}

interface KbIndex {
	kind: string;
	dirs: string;
	dirsList: string[];
	files: { path: string; name: string }[];
}

const indexes = new Map<string, KbIndex>();
let rgPath: string | null | undefined;

/** rg 查找顺序：环境变量 → 源码 tools/sidecar → 运行包同目录/旁挂 → PATH */
function resolveRg(): string | null {
	if (rgPath !== undefined) return rgPath;
	const name = process.platform === "win32" ? "rg.exe" : "rg";
	const candidates = [
		process.env.NCODE_RG,
		join(projectDir(), "tools", "sidecar", name),
		join(dirname(process.execPath), "tools", "sidecar", name),
		join(dirname(process.execPath), name),
	].filter((p): p is string => Boolean(p));
	for (const p of candidates) {
		if (existsSync(p)) {
			rgPath = p;
			return p;
		}
	}
	const probe = spawnSync(name, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 2000 });
	rgPath = probe.status === 0 ? name : null;
	return rgPath;
}

/** 兜底索引认的文本后缀（rg 不可用时才用到；与 rg 的实际覆盖面尽量对齐） */
const KB_TEXT_FILE_RE =
	/\.(md|markdown|mdx|txt|json|jsonl|ya?ml|toml|py|go|sh|bash|zsh|ps1|bat|cmd|xml|html?|xhtml|js|mjs|cjs|jsx|tsx?|php|phtml|conf|cfg|ini|properties|csv|tsv|sql|java|kt|scala|groovy|c|h|cc|cpp|cxx|hpp|hh|rs|cs|rb|pl|lua|r|swift|vb|asm|s|diff|patch|jsp|jspx|aspx?|ashx|vue|svelte|css|scss|sass|less|feature|cmake|ftl|dockerfile|dist|snap|log|env)$/i;
/** 元数据/依赖目录不索引（.svn-base 等不是知识资产） */
const KB_SKIP_DIRS = new Set([".git", ".svn", "node_modules"]);

function walk(dir: string, out: { path: string; name: string }[]): void {
	let entries: import("node:fs").Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const e of entries) {
		const full = join(dir, e.name);
		if (e.isDirectory()) {
			if (!KB_SKIP_DIRS.has(e.name)) walk(full, out);
		} else if (KB_TEXT_FILE_RE.test(e.name)) {
			out.push({ path: full, name: e.name });
		}
	}
}

function _getIndex(config: NcodeConfig, kind: string): KbIndex {
	const cached = indexes.get(kind);
	if (cached) return cached;
	const dirsList = resolveKnowledgeDirs(kind, config);
	const files: { path: string; name: string }[] = [];
	for (const d of dirsList) walk(d, files);
	const idx: KbIndex = { kind, dirs: dirsList.join(","), dirsList, files };
	indexes.set(kind, idx);
	return idx;
}

/** 全库索引：knowledge 根下所有子目录一次查完（不按 kind 过滤，避免漏 nday/poc 互串的命中） */
function getRootIndex(): KbIndex {
	const cached = indexes.get("__all__");
	if (cached) return cached;
	const dirsList = resolveKnowledgeRoots();
	const files: { path: string; name: string }[] = [];
	for (const d of dirsList) walk(d, files);
	const idx: KbIndex = { kind: "__all__", dirs: dirsList.join(","), dirsList, files };
	indexes.set("__all__", idx);
	return idx;
}

/** 查询词分词：空格/逗号/分号/竖线分隔，保留 CVE 号与 php://filter 这类整词 */
function queryTokens(keyword: string): string[] {
	const out: string[] = [];
	for (const t of keyword.toLowerCase().split(/[\s,，、;；|]+/)) {
		if (!t) continue;
		if (t.length >= 2 || /[㐀-鿿]/.test(t)) out.push(t);
	}
	return [...new Set(out)].slice(0, 12);
}

function countOccurrences(haystack: string, needle: string): number {
	let n = 0;
	let i = haystack.indexOf(needle);
	while (i !== -1) {
		n++;
		i = haystack.indexOf(needle, i + needle.length);
	}
	return n;
}

/** 单行/单文件打分：命中 token 越多分越高；标题取首个命中位置附近片段 */
function scoreLine(text: string, name: string, tokens: string[]): { score: number; title?: string } {
	const lower = text.toLowerCase();
	let distinct = 0;
	let total = 0;
	let first = -1;
	for (const t of tokens) {
		const n = countOccurrences(lower, t);
		if (n > 0) {
			distinct++;
			total += n;
			if (first < 0) first = lower.indexOf(t);
		}
	}
	const nameHit = tokens.some((t) => name.includes(t));
	if (first < 0 && !nameHit) return { score: 0 };
	const title =
		first >= 0
			? text
					.slice(Math.max(0, first - 100), Math.min(text.length, first + 220))
					.replace(/\s+/g, " ")
					.trim()
			: name;
	return { score: distinct * 100 + Math.min(total, 60) + (nameHit ? 5 : 0), title };
}

/** JSONL 按行打分，避免片段落到相邻 POC；其余文件整体打分 */
function scoreFile(path: string, tokens: string[]): { score: number; title?: string } {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return { score: 0 };
	}
	const name = path.toLowerCase();
	if (name.endsWith(".jsonl")) {
		let best: { score: number; title?: string } = { score: 0 };
		for (const line of raw.split(/\r?\n/)) {
			if (!line) continue;
			const hit = scoreLine(line, name, tokens);
			if (hit.score > best.score) best = hit;
		}
		return best;
	}
	return scoreLine(raw, name, tokens);
}

/** 展示梯队：Python 脚本最前，其余脚本次之，普通文档/数据最后 */
const PY_SUFFIX_RE = /\.py$/i;
const OTHER_SCRIPT_SUFFIX_RE = /\.(java|sh|bash|zsh|pl|rb|go|js|mjs|cjs|ts|php|ps1|sql|ya?ml|jsonl|json)$/i;
const TIER_TITLES = ["【第一梯队·Python 脚本】", "【第二梯队·其它脚本】", "【第三梯队·文档/数据】"];

function tierOf(path: string): number {
	const lower = path.toLowerCase();
	if (PY_SUFFIX_RE.test(lower)) return 0;
	if (OTHER_SCRIPT_SUFFIX_RE.test(lower)) return 1;
	return 2;
}

/** rg 不可用时返回 undefined；成功无命中返回 [] */
function rgFiles(dirs: string[], tokens: string[]): string[] | undefined {
	if (dirs.length === 0 || tokens.length === 0) return [];
	const bin = resolveRg();
	if (!bin) return undefined;
	const args = ["-l", "-i", "-F", "--no-messages", "--no-ignore"];
	for (const t of tokens) args.push("-e", t);
	args.push("--", ...dirs);
	const r = spawnSync(bin, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 8000, windowsHide: true });
	if (r.error || r.status === null || (r.status !== 0 && r.status !== 1)) return undefined;
	if (r.status === 1) return [];
	return String(r.stdout ?? "")
		.split(/\r?\n/)
		.map((s) => s.trim())
		.filter(Boolean);
}

export function makeKbTool(_deps: KbDeps): ToolDefinition {
	return {
		name: "kb_query",
		label: "知识库查询",
		description:
			"查询本地知识库全库（poc/nday/md-docs/api-wordlist/cyberspace/tips/scripts 等所有子目录一次查完），关键词按空格分词后全文检索（rg，回退内置索引），命中词多的排前。" +
			"未命中时用 ghsearch 互联网检索。",
		promptSnippet: "kb_query: 查询本地 POC/漏洞情报/经验笔记知识库",
		parameters: Type.Object({
			keyword: Type.String({ description: "关键词，空格分隔多个词" }),
			limit: Type.Optional(Type.Number({ description: "默认 20" })),
		}),
		async execute(_id, params) {
			const idx = getRootIndex();
			const tokens = queryTokens(String(params.keyword));
			const limit = Math.max(1, Math.min(Number(params.limit ?? 20), 100));
			let scored: { path: string; title?: string; score: number; tier: number }[] = [];
			if (tokens.length > 0 && idx.files.length > 0) {
				const paths = rgFiles(idx.dirsList, tokens);
				const candidates = paths ?? idx.files.map((f) => f.path);
				scored = candidates
					.map((p) => ({ path: p, ...scoreFile(p, tokens) }))
					.filter((h) => h.score > 0)
					.map((h) => ({ ...h, tier: tierOf(h.path) }))
					.sort((a, b) => a.tier - b.tier || b.score - a.score);
			}
			const hits: typeof scored = [];
			const lines: string[] = [];
			for (let tier = 0; tier < TIER_TITLES.length; tier++) {
				const group = scored.filter((h) => h.tier === tier).slice(0, limit);
				if (group.length === 0) continue;
				hits.push(...group);
				if (lines.length > 0) lines.push("");
				lines.push(TIER_TITLES[tier]);
				for (const h of group) lines.push(`${h.path}${h.title ? ` — ${h.title}` : ""}`);
			}
			const suffix = hits.length === 0 && idx.files.length > 0 ? "\n本地未命中，可用 ghsearch 检索 GitHub。" : "";
			return {
				content: [
					{
						type: "text",
						text: `命中 ${hits.length} 条（目录 ${idx.dirs || "无"}；每档上限 ${limit}；rg 不可用时回退索引 ${idx.files.length} 文件）\n${lines.join("\n")}${suffix}`,
					},
				],
				details: { count: hits.length, indexed: idx.files.length },
				structuredContent: { hits },
			};
		},
	};
}
