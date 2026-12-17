/**
 * dictgen：字典生成。
 * social：社工/弱口令字典（关键词 + 常见后缀/年份/符号组合），参考 guesser.py：normal/mini 两档；关键词额外生成首字母大写变体。
 * paths：API 路径字典（关键词×通用路径段的多段组合；平铺字典只探根路径，二段组合在此生成）。
 * files：凭据/配置文件名字典（关键词×凭据词根×扩展名组合）。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Type } from "@sinclair/typebox";
import type { ToolDefinition } from "../pi-types.ts";

const MIDDLE = ["@", "#", ".", "$", "%", "!", ","];
const USERS = [
	"root",
	"test",
	"admin",
	"sys",
	"system",
	"manager",
	"administrator",
	"server",
	"sa",
	"mysql",
	"oracle",
	"mssql",
	"sqlserver",
	"web",
	"super",
	"superman",
	"webadmin",
	"apache",
	"iis",
];
const PASSWORDS = [
	"123",
	"321",
	"1234",
	"12345",
	"123456",
	"12345678",
	"123123",
	"111",
	"888",
	"666",
	"111111",
	"666666",
	"888888",
	"1234abcd",
	"2000",
	"2003",
	"2008",
	"2012",
	"2016",
	"2018",
	"2019",
	"2020",
	"2021",
	"2022",
	"2023",
	"2024",
	"2025",
	"2026",
	"abc",
	"abcd",
	"aaa",
	"passwd",
	"pass",
	"pass123",
	"password",
	"pwd",
	"1qaz",
	"!QAZ",
];
const MINI_PASSWORDS = [
	"123",
	"321",
	"1234",
	"12345",
	"123456",
	"666666",
	"2018",
	"2019",
	"2020",
	"2021",
	"2022",
	"2023",
	"2024",
	"2025",
	"2026",
	"1234abcd",
	"abc",
	"abcd",
];
const MINI_FIXED = ["P@ssw0rd", "123456", "1qaz@WSX", "1qaz2WSX"];
const PATH_SEGS = [
	"admin",
	"manage",
	"console",
	"portal",
	"app",
	"api",
	"service",
	"system",
	"test",
	"dev",
	"uat",
	"demo",
	"backend",
	"web",
	"gateway",
	"auth",
	"sso",
	"login",
	"oa",
	"crm",
	"erp",
	"hr",
	"report",
	"monitor",
	"dashboard",
	"file",
	"upload",
	"static",
	"public",
	"data",
	"internal",
	"intranet",
	"v1",
	"v2",
	"metadata",
	"search",
	"ledger",
	"health",
	"config",
	"info",
	"status",
	"version",
	"users",
	"token",
	"docs",
	"swagger",
	"graph",
];
const PATH_SEGS_MINI = [
	"admin",
	"api",
	"app",
	"test",
	"console",
	"portal",
	"manage",
	"service",
	"web",
	"v1",
	"v2",
	"login",
];
const FILE_ROOTS = [
	"credentials",
	"creds",
	"secret",
	"secrets",
	"password",
	"passwd",
	"pwd",
	"token",
	"key",
	"keys",
	"auth",
	"db",
	"database",
	"config",
	"backup",
	"sync",
	"connection",
	"dsn",
];
const FILE_ROOTS_MINI = ["credentials", "password", "secret", "token", "config", "backup"];
const FILE_EXTS = [".conf", ".cfg", ".ini", ".env", ".json", ".yml", ".yaml", ".txt", ".xml", ".properties", ".bak"];
const FILE_EXTS_MINI = [".conf", ".env", ".json", ".txt"];

const DictgenParams = Type.Object({
	keywords: Type.Optional(
		Type.Array(Type.String(), {
			description: "关键词：姓名/公司/域名/项目名/年份等；与 keyword 二选一，优先本参数",
		}),
	),
	keyword: Type.Optional(Type.String({ description: "逗号分隔关键词" })),
	mode: Type.Optional(
		Type.Union([Type.Literal("social"), Type.Literal("paths"), Type.Literal("files")], {
			description:
				"social=口令字典（默认）；paths=API 路径字典（关键词×通用段多段组合）；files=凭据/配置文件名字典（关键词×凭据词根×扩展名）",
		}),
	),
	size: Type.Optional(
		Type.Union([Type.Literal("mini"), Type.Literal("normal")], {
			description: "mini 约 30 条/关键词；normal 约 1100 条/关键词，默认 normal",
		}),
	),
	output: Type.Optional(
		Type.String({
			description: "输出文件路径，缺省 ./social-dict.txt（paths 为 path-dict.txt、files 为 file-dict.txt）",
		}),
	),
	max_lines: Type.Optional(Type.Number({ description: "输出上限，默认 200000，超出截断" })),
});

function capitalizeKeyword(keyword: string): string {
	const chars = [...keyword];
	if (chars.length === 0) return keyword;
	return chars[0].toUpperCase() + chars.slice(1).join("");
}

export function generateSocialDict(keywords: string[], size: "mini" | "normal"): string[] {
	const variants = new Set<string>();
	for (const keyword of keywords) {
		const trimmed = keyword.trim();
		if (!trimmed) continue;
		variants.add(trimmed);
		variants.add(capitalizeKeyword(trimmed));
	}

	const out: string[] = [];
	const seen = new Set<string>();
	const add = (value: string) => {
		if (!value || seen.has(value)) return;
		seen.add(value);
		out.push(value);
	};

	if (size === "mini") {
		for (const fixed of MINI_FIXED) add(fixed);
		for (const keyword of variants) {
			add(`${keyword}@@123`);
			add(`${keyword}123!@#`);
			for (const password of MINI_PASSWORDS) {
				add(`${keyword}${password}`);
				add(`${keyword}@${password}`);
			}
		}
		return out;
	}

	for (const keyword of variants) {
		for (const middle of MIDDLE) {
			if (middle !== "@") continue;
			for (const user of USERS) {
				add(`${keyword}${middle}${user}`);
				add(`${user}${middle}${keyword}`);
			}
		}
		for (const middle of MIDDLE) {
			for (const password of PASSWORDS) {
				add(`${keyword}${middle}${password}`);
				add(`${keyword}${middle}${password}!`);
				add(`${keyword}${password}${middle}`);
				add(`${keyword}@${password}${middle}`);
			}
		}
		for (const password of PASSWORDS) add(`${keyword}${password}`);
	}
	return out;
}

export function generatePathDict(keywords: string[], size: "mini" | "normal"): string[] {
	const kws: string[] = [];
	const seenK = new Set<string>();
	for (const keyword of keywords) {
		const k = keyword
			.trim()
			.replace(/^[/]+|[/]+$/g, "")
			.toLowerCase();
		if (k && !seenK.has(k)) {
			seenK.add(k);
			kws.push(k);
		}
	}
	const segs = size === "mini" ? PATH_SEGS_MINI : PATH_SEGS;

	const out: string[] = [];
	const seen = new Set<string>();
	const add = (value: string) => {
		if (!value || seen.has(value)) return;
		seen.add(value);
		out.push(value);
	};

	for (const k of kws) add(k);
	for (const s of segs) add(s);
	for (const k of kws) {
		for (const s of segs) {
			add(`${k}/${s}`);
			add(`${s}/${k}`);
			if (size === "normal") {
				add(`${k}-${s}`);
				add(`${s}-${k}`);
				add(`${k}${s}`);
			}
		}
	}
	for (let i = 0; i < kws.length; i++) {
		for (let j = 0; j < kws.length; j++) {
			if (i === j) continue;
			add(`${kws[i]}/${kws[j]}`);
			if (size === "normal") add(`${kws[i]}-${kws[j]}`);
		}
	}
	return out;
}

export function generateFileDict(keywords: string[], size: "mini" | "normal"): string[] {
	const kws: string[] = [];
	const seenK = new Set<string>();
	for (const keyword of keywords) {
		const k = keyword.trim().toLowerCase();
		if (k && !seenK.has(k)) {
			seenK.add(k);
			kws.push(k);
		}
	}
	const roots = size === "mini" ? FILE_ROOTS_MINI : FILE_ROOTS;
	const exts = size === "mini" ? FILE_EXTS_MINI : FILE_EXTS;

	const out: string[] = [];
	const seen = new Set<string>();
	const add = (value: string) => {
		if (!value || seen.has(value)) return;
		seen.add(value);
		out.push(value);
	};

	for (const root of roots) for (const ext of exts) add(`${root}${ext}`);
	for (const k of kws) {
		for (const ext of exts) add(`${k}${ext}`);
		for (const root of roots) {
			for (const ext of exts) {
				add(`${k}_${root}${ext}`);
				add(`${root}_${k}${ext}`);
				if (size === "normal") add(`${k}-${root}${ext}`);
			}
		}
	}
	return out;
}

export function makeDictgenTool(): ToolDefinition {
	return {
		name: "dictgen",
		label: "字典生成",
		description:
			"按关键词生成字典：social=社工/弱口令字典（姓名、公司、域名、项目名、年份与常见后缀/符号/用户名组合，" +
			"normal 约 1100 条/关键词、mini 约 30 条、含首字母大写变体，是在线爆破第 0 档，其后按 rockyou → 10k → 100k 逐档执行）；" +
			"paths=API 路径字典（关键词×通用路径段二段组合，平铺字典探不到的二级路径）；" +
			"files=凭据/配置文件名字典（关键词×凭据词根×扩展名组合）。",
		promptSnippet: "dictgen: 关键词生成字典（social 口令 / paths 路径组合 / files 凭据文件名）",
		parameters: DictgenParams,
		async execute(_toolCallId, params) {
			const raw = Array.isArray(params.keywords)
				? params.keywords.map((k) => String(k))
				: params.keyword
					? String(params.keyword).split(",")
					: [];
			const keywords = [...new Set(raw.map((k) => k.trim()).filter(Boolean))];
			if (keywords.length === 0) {
				return {
					content: [{ type: "text", text: "缺少关键词：传 keywords 数组或逗号分隔的 keyword" }],
					details: {},
					isError: true,
				};
			}

			const size = params.size === "mini" ? "mini" : "normal";
			const mode = params.mode === "paths" || params.mode === "files" ? params.mode : "social";
			const maxLines = Math.max(1, Number(params.max_lines) || 200000);
			const all =
				mode === "paths"
					? generatePathDict(keywords, size)
					: mode === "files"
						? generateFileDict(keywords, size)
						: generateSocialDict(keywords, size);
			const lines = all.slice(0, maxLines);
			const defaultName =
				mode === "paths" ? "path-dict.txt" : mode === "files" ? "file-dict.txt" : "social-dict.txt";
			const outPath = resolve(params.output ? String(params.output) : defaultName);
			mkdirSync(dirname(outPath), { recursive: true });
			writeFileSync(outPath, `${lines.join("\n")}\n`, "utf8");

			const preview = lines.slice(0, 20).join("\n");
			const kindLabel =
				mode === "paths"
					? "API 路径字典（关键词×通用段多段组合）"
					: mode === "files"
						? "凭据/配置文件名字典（关键词×凭据词根×扩展名）"
						: "社工字典（含首字母大写变体）";
			const truncated = all.length > lines.length;
			return {
				content: [
					{
						type: "text",
						text:
							`字典已生成：${outPath}\n模式=${mode}，${kindLabel}，关键词 ${keywords.length} 个，` +
							`size=${size}，共 ${lines.length} 行${truncated ? `（上限 ${maxLines}，已截断）` : ""}\n预览：\n${preview}`,
					},
				],
				details: { path: outPath, count: lines.length, keywords, size, mode, truncated },
				structuredContent: { path: outPath, count: lines.length, keywords, size, mode, truncated },
			};
		},
	};
}
