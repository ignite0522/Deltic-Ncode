/**
 * 资产收集：FOFA / Hunter(鹰图) / Quake(360) 原生 API 对接。
 * 返回结构化资产并可选入库（跨源去重靠 store 的 UNIQUE 约束）。
 * 三家接口字段以官方文档为准；本实现聚焦 M1 常用查询，分页/限速内建。
 */

import { Type } from "@sinclair/typebox";
import type { NcodeConfig } from "../config.ts";
import type { ToolDefinition } from "../pi-types.ts";
import { checkIp, type ScopeConfigLike } from "../scope.ts";
import type { Store } from "../store.ts";

export interface ReconDeps {
	config: NcodeConfig;
	scope: ScopeConfigLike;
	store: Store;
}

export interface RawAsset {
	ip?: string;
	port?: number;
	domain?: string;
	source: string;
}

const RECON_COMMON = {
	into_db: Type.Optional(Type.Boolean({ description: "是否写入项目 ncode.db（默认 true）" })),
	run_id: Type.Optional(Type.Number({ description: "入库到的战役 id；缺省时自动创建/复用名为 default 的 run" })),
};

/** 映射为入库形态：asset_key=host-<host>-<port>（确定性，跨源重跑按 key 去重），地址写进 description */
function annotate(
	deps: ReconDeps,
	items: RawAsset[],
): {
	asset_key: string;
	description: string;
	source: string;
	in_scope: number | null;
}[] {
	return items.map((a) => {
		let inScope: number | null = null;
		if (a.ip) {
			const v = checkIp(a.ip, deps.scope);
			inScope = v.action === "allow" ? 1 : v.action === "deny" ? 0 : null;
		}
		const host = a.domain || a.ip;
		const addr = a.domain ? `${a.domain}${a.port ? `:${a.port}` : ""}` : `${a.ip ?? "?"}:${a.port ?? "?"}`;
		const slug = `${host}-${a.port ?? 0}`
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "");
		return {
			asset_key: `host-${slug || "unknown"}`,
			description: addr,
			source: a.source,
			in_scope: inScope,
		};
	});
}

async function fetchJson(url: string, init?: RequestInit): Promise<any> {
	const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
	if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
	return res.json();
}

// ---------------- FOFA ----------------

const FofaParams = Type.Object({
	query: Type.String({ description: "FOFA 查询语法" }),
	size: Type.Optional(Type.Number({ description: "返回条数，默认 100，最大 10000" })),
	...RECON_COMMON,
});

async function fofaSearch(deps: ReconDeps, p: Record<string, unknown>): Promise<RawAsset[]> {
	const api = deps.config.apis?.fofa;
	if (!api) throw new Error("未配置 FOFA API（项目 ncode.config.json → apis.fofa）");
	const q = Buffer.from(String(p.query), "utf8").toString("base64");
	const size = Number(p.size ?? 100);
	const url = `https://fofa.info/api/v1/search/all?email=${encodeURIComponent(api.email)}&key=${encodeURIComponent(api.key)}&qbase64=${encodeURIComponent(q)}&size=${size}&fields=ip,port,domain,host`;
	const data = await fetchJson(url);
	if (data.error) throw new Error(`FOFA: ${data.error}`);
	const results: string[][] = data.results ?? [];
	return results.map((row) => ({
		ip: row[0] || undefined,
		port: row[1] ? Number(row[1]) : undefined,
		domain:
			row[2] && !/^\d+\.\d+\.\d+\.\d+$/.test(row[2])
				? row[2]
				: row[3] && !/^\d+\.\d+\.\d+\.\d+$/.test(row[3])
					? row[3]
					: undefined,
		source: "fofa",
	}));
}

// ---------------- Hunter 鹰图 ----------------

const HunterParams = Type.Object({
	query: Type.String({ description: "Hunter 查询语法" }),
	page_size: Type.Optional(Type.Number({ description: "每页条数，默认 100（最大 100）" })),
	page: Type.Optional(Type.Number({ description: "页码，默认 1" })),
	...RECON_COMMON,
});

async function hunterSearch(deps: ReconDeps, p: Record<string, unknown>): Promise<RawAsset[]> {
	const api = deps.config.apis?.hunter;
	if (!api) throw new Error("未配置 Hunter API（项目 ncode.config.json → apis.hunter）");
	const search = Buffer.from(String(p.query), "utf8").toString("base64");
	const pageSize = Math.min(Number(p.page_size ?? 100), 100);
	const page = Number(p.page ?? 1);
	const url = `https://hunter.qianxin.com/openApi/search?api-key=${encodeURIComponent(api.key)}&search=${encodeURIComponent(search)}&page=${page}&page_size=${pageSize}&is_web_all=1`;
	const data = await fetchJson(url);
	if (data.code !== 200) throw new Error(`Hunter: ${data.message ?? data.code}`);
	const items: any[] = data.data?.arr ?? [];
	return items.map((it) => ({
		ip: it.ip || undefined,
		port: it.port ? Number(it.port) : undefined,
		domain: it.domain && !/^\d+\.\d+\.\d+\.\d+$/.test(it.domain) ? it.domain : it.urlhost || undefined,
		source: "hunter",
	}));
}

// ---------------- Quake 360 ----------------

const QuakeParams = Type.Object({
	query: Type.String({ description: "Quake 查询语法" }),
	size: Type.Optional(Type.Number({ description: "返回条数，默认 100" })),
	...RECON_COMMON,
});

async function quakeSearch(deps: ReconDeps, p: Record<string, unknown>): Promise<RawAsset[]> {
	const api = deps.config.apis?.quake;
	if (!api) throw new Error("未配置 Quake API（项目 ncode.config.json → apis.quake）");
	const data = await fetchJson("https://quake.360.net/api/v3/search/quake_service", {
		method: "POST",
		headers: { "X-QuakeToken": api.key, "Content-Type": "application/json" },
		body: JSON.stringify({ query: String(p.query), start: 0, size: Number(p.size ?? 100), ignore_cache: false }),
	});
	if (data.code !== 0) throw new Error(`Quake: ${data.message ?? data.code}`);
	const items: any[] = data.data ?? [];
	return items.map((it) => ({
		ip: it.ip || undefined,
		port: it.port ? Number(it.port) : undefined,
		domain: it.hostname && !/^\d+\.\d+\.\d+\.\d+$/.test(it.hostname) ? it.hostname : undefined,
		source: "quake",
	}));
}

type SearchFn = (deps: ReconDeps, params: Record<string, unknown>) => Promise<RawAsset[]>;

/** 每进程单例 deps（extension 一次加载），execute 闭包直接引用 */
let currentDeps: ReconDeps;

function makeReconTool(
	name: string,
	label: string,
	snippet: string,
	paramsSchema: any,
	search: SearchFn,
): ToolDefinition {
	return {
		name,
		label,
		description: snippet,
		promptSnippet: snippet,
		parameters: paramsSchema,
		executionMode: "parallel",
		async execute(_toolCallId, params) {
			try {
				const raw = await search(currentDeps, params);
				const annotated = annotate(currentDeps, raw);
				let dbResult: { added: number; skipped: number; ids: number[] } | null = null;
				if (params.into_db !== false) {
					const runId = params.run_id ? Number(params.run_id) : currentDeps.store.getOrCreateDefaultRun();
					dbResult = currentDeps.store.addAssets(runId, annotated);
				}
				const lines = annotated
					.slice(0, 100)
					.map((a) => `${a.asset_key} ${a.description} [${a.source}]${a.in_scope === 0 ? " (范围外)" : ""}`);
				const text =
					`共 ${annotated.length} 条${dbResult ? `，入库 ${dbResult.added}（去重跳过 ${dbResult.skipped}）` : ""}\n` +
					lines.join("\n");
				return {
					content: [{ type: "text", text }],
					details: { count: annotated.length },
					structuredContent: { assets: annotated, db: dbResult },
				};
			} catch (e) {
				return {
					content: [{ type: "text", text: `查询失败: ${(e as Error).message}` }],
					details: {},
					isError: true,
				};
			}
		},
	};
}

/** 三个工具的工厂；设置模块级 deps 后返回 */
export function makeReconTools(deps: ReconDeps): ToolDefinition[] {
	currentDeps = deps;
	return [
		makeReconTool(
			"fofa",
			"FOFA 资产搜索",
			"fofa: FOFA 网络资产测绘查询，地址写入资产 description 并可入库",
			FofaParams,
			fofaSearch,
		),
		makeReconTool(
			"hunter",
			"Hunter 资产搜索",
			"hunter: 鹰图平台资产查询，地址写入资产 description 并可入库",
			HunterParams,
			hunterSearch,
		),
		makeReconTool(
			"quake",
			"Quake 资产搜索",
			"quake: 360 Quake 资产查询，地址写入资产 description 并可入库",
			QuakeParams,
			quakeSearch,
		),
	];
}
