/**
 * 知识库路径解析：显式配置 → 项目 knowledge/ → exe 旁挂 knowledge/。
 * 打包形态：包根 knowledge/（与 pi 同级）随 exe 分发；源码仓位于仓库根 knowledge/，项目模式用 <项目>/knowledge 或配置。
 */

import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { type NcodeConfig, projectDir } from "./config.ts";

export function resolveKnowledgeRoots(): string[] {
	const out: string[] = [];
	for (const d of [join(projectDir(), "knowledge"), join(dirname(process.execPath), "knowledge")])
		if (existsSync(d) && !out.includes(d)) out.push(d);
	return out;
}

export function resolveKnowledgeDirs(kind: string, config: NcodeConfig): string[] {
	const out: string[] = [];
	const configured = config.knowledge_dirs?.[kind];
	if (configured) for (const d of configured) if (existsSync(d) && !out.includes(d)) out.push(d);
	for (const root of resolveKnowledgeRoots()) {
		const d = join(root, kind);
		if (existsSync(d) && !out.includes(d)) out.push(d);
	}
	return out;
}

export function resolveDictFile(config: NcodeConfig, name: string): string | undefined {
	// 字典是工具数据不是知识库文档：独立旁挂 tools/dict/（与 exe 同级），不进 kb 检索
	const dirs = [
		...(config.dict_dir ? [config.dict_dir] : []),
		join(projectDir(), "tools", "dict"),
		join(dirname(process.execPath), "tools", "dict"),
	];
	for (const d of dirs) {
		const p = join(d, name);
		if (existsSync(p)) return p;
	}
	return undefined;
}

/** 只读前 limit 行：rockyou 这类大字典不整文件读入内存 */
export function readDictLines(path: string, limit: number): string[] {
	const fd = openSync(path, "r");
	const out: string[] = [];
	const buf = Buffer.alloc(64 * 1024);
	let carry = "";
	try {
		while (out.length < limit) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) break;
			const parts = (carry + buf.subarray(0, n).toString("utf8")).split(/\r?\n/);
			carry = parts.pop() ?? "";
			for (const part of parts) {
				const s = part.trim();
				if (!s || s.startsWith("#")) continue;
				out.push(s);
				if (out.length >= limit) break;
			}
		}
		const tail = carry.trim();
		if (out.length < limit && tail && !tail.startsWith("#")) out.push(tail);
	} finally {
		closeSync(fd);
	}
	return out;
}

export const DICT_USER_LIMIT = 1000;
export const DICT_PASSWORD_LIMIT = 100_000;

/** fscan 1.8.4 风格占位符：{user} 按当前用户名展开；{empty} 表示空口令 */
export function passwordForUser(password: string, user: string): string {
	if (password === "{empty}") return "";
	return password.includes("{user}") ? password.split("{user}").join(user) : password;
}

export const DEFAULT_BRUTE_USERS = ["root", "admin", "administrator", "user"];
export const DEFAULT_BRUTE_PASSWORDS = [
	"123456",
	"password",
	"admin",
	"root",
	"P@ssword",
	"P@ssw0rd",
	"P@ssw0rd!",
	"Passw0rd",
	"Admin@123",
	"admin@123",
	"1qaz@WSX",
	"1qaz2wsx",
	"12345678",
	"1234",
	"qwerty",
	"111111",
	"123123",
	"admin123",
	"password123",
	"123456789",
	"toor",
	"Password123",
	"root123",
	"Admin123",
	"Aa123456",
	"123qwe",
	"qwe123",
	"test123",
	"abc123",
	"123321",
	"666666",
	"000000",
];

/** 在线爆破默认字典链：社工档（显式口令/dictgen 产物）之后按此顺序逐档尝试 */
export const BRUTE_DICT_ORDER = [
	{ name: "rockyou", file: "rockyou.txt" },
	{ name: "10k-most-common", file: "10k-most-common.txt" },
	{ name: "100k-most-used-passwords-NCSC", file: "100k-most-used-passwords-NCSC.txt" },
] as const;

export interface BrutePasswordStage {
	name: string;
	passwords: string[];
}

/**
 * 构造在线爆破密码档位：显式口令为社工档，随后 rockyou → 10k → 100k；
 * 一档都没有时用内置弱口令兜底。跨档去重，先出现的档位保留（顺序即优先级）。
 */
export function buildBrutePasswordStages(config: NcodeConfig, explicit: string[] = []): BrutePasswordStage[] {
	const raw: BrutePasswordStage[] = [];
	const social = [...new Set(explicit)];
	if (social.length) raw.push({ name: "dictgen 社工字典", passwords: social });
	for (const d of BRUTE_DICT_ORDER) {
		const path = resolveDictFile(config, d.file);
		if (!path) continue;
		const passwords = readDictLines(path, DICT_PASSWORD_LIMIT);
		if (passwords.length) raw.push({ name: d.name, passwords });
	}
	if (raw.length === 0) raw.push({ name: "内置弱口令", passwords: [...DEFAULT_BRUTE_PASSWORDS] });
	const seen = new Set<string>();
	const stages: BrutePasswordStage[] = [];
	for (const stage of raw) {
		const passwords = stage.passwords.filter((p) => {
			if (seen.has(p)) return false;
			seen.add(p);
			return true;
		});
		if (passwords.length) stages.push({ name: stage.name, passwords });
	}
	return stages;
}

/** 展平档位并保留每条的档位名；调用方按数组顺序尝试即满足字典顺序 */
export function flattenBrutePasswords(stages: BrutePasswordStage[]): { password: string; stage: string }[] {
	return stages.flatMap((s) => s.passwords.map((password) => ({ password, stage: s.name })));
}

export function describeBruteStages(stages: BrutePasswordStage[]): string {
	return stages.map((s) => `${s.name} ${s.passwords.length}`).join(" / ");
}
