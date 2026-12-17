/**
 * dirscan：原生目录/路径探测（fetch + 字典文件）。
 * 并发 GET → 状态码过滤 + 404 基线（响应长度/指纹去重）→ structured 路径列表。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import type { NcodeConfig } from "../config.ts";
import { resolveKnowledgeDirs } from "../knowledge.ts";
import type { ToolDefinition } from "../pi-types.ts";
import { proxiedFetch } from "./socks5.ts";

/** 从 body 提取 <title> */
function extractTitle(body: string): string {
	const m = /<title[^>]*>([^<]{0,512})<\/title>/i.exec(body);
	return m ? m[1].trim() : "";
}

import { resolveProxy } from "./tunnel-state.ts";

export interface DirscanDeps {
	config: NcodeConfig;
}

const DirscanParams = Type.Object({
	target: Type.String({ description: "目标 base URL（单个）" }),
	dict: Type.Optional(Type.String({ description: "字典文件路径（每行一个路径）；默认取配置 dict_dir 第一个文件" })),
	paths: Type.Optional(Type.String({ description: "直接给路径列表（逗号分隔），优先于 dict" })),
	concurrency: Type.Optional(Type.Number({ description: "并发数，默认 100" })),
	timeout_ms: Type.Optional(Type.Number({ description: "单请求超时，默认 6000" })),
	wait_ms: Type.Optional(
		Type.Number({ description: ">0 时阻塞等待扫描完成并直接返回结果；默认后台执行立即返回 job_id" }),
	),
});

interface DirHit {
	path: string;
	status: number;
	length: number;
	title?: string;
	snippet?: string;
}

async function fetchProbe(
	url: string,
	timeoutMs: number,
	proxy?: string,
): Promise<{ status: number; length: number; body: string } | null> {
	try {
		const res = await proxiedFetch(
			url,
			{
				redirect: "manual",
				signal: AbortSignal.timeout(timeoutMs),
				headers: { "user-agent": "Mozilla/5.0 ncode" },
			},
			proxy,
		);
		const body = (await res.text()).slice(0, 64 * 1024);
		return { status: res.status, length: Number(res.headers.get("content-length") ?? body.length), body };
	} catch {
		return null;
	}
}

async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = [];
	let index = 0;
	await Promise.all(
		Array.from({ length: Math.min(size, items.length) }, async () => {
			while (index < items.length) {
				const i = index++;
				results[i] = await fn(items[i]);
			}
		}),
	);
	return results;
}

function resolveDictFile(deps: DirscanDeps, explicit?: string): string | undefined {
	if (explicit && existsSync(explicit)) return explicit;
	// URL 路径字典在知识库 api-wordlist/ 子目录；显式配置 dict_dir 优先
	const dirs = deps.config.dict_dir ? [deps.config.dict_dir] : resolveKnowledgeDirs("api-wordlist", deps.config);
	for (const dir of dirs) {
		if (!existsSync(dir)) continue;
		if (statSync(dir).isDirectory()) {
			// 取目录下第一个非黑名单 .txt 字典（按名字排序保证确定性）
			const first = readdirSync(dir)
				.filter((f) => f.endsWith(".txt") && !f.includes("blacklist"))
				.sort()[0];
			if (first) return join(dir, first);
		} else {
			return dir; // 直接指向文件
		}
	}
	return undefined;
}

export function makeDirscanTool(deps: DirscanDeps): ToolDefinition {
	return {
		name: "dirscan",
		label: "目录探测",
		description:
			"对目标站点做目录/路径探测（字典文件或手动路径列表）。返回非 404 路径（状态码/长度），自动过滤 404 基线。结果可配合 http 工具进一步验证。",
		promptSnippet: "dirscan: 目录/路径爆破（字典 + 404 基线过滤），返回存在的路径",
		parameters: DirscanParams,
		async execute(_toolCallId, params, _signal?, onUpdate?) {
			// 目标可能是 "host:port"（与 dirscan 同源输入），无 scheme 时 new URL 必炸——统一补 http://
			let target = String(params.target ?? "")
				.trim()
				.replace(/\/+$/, "");
			if (target && !/^https?:\/\//i.test(target)) target = `http://${target}`;
			if (!target) return { content: [{ type: "text", text: "缺少 target" }], details: {}, isError: true };
			const timeoutMs = Number(params.timeout_ms ?? 6000);
			const concurrency = Math.min(Math.max(Number(params.concurrency ?? 100), 1), 500);

			let paths: string[];
			const inline = String(params.paths ?? "")
				.split(",")
				.map((p) => p.trim())
				.filter(Boolean);
			if (inline.length > 0) {
				paths = inline;
			} else {
				const dictFile = resolveDictFile(deps, params.dict ? String(params.dict) : undefined);
				if (!dictFile) {
					return {
						content: [{ type: "text", text: "未指定字典且配置中无可用 dict_dir（项目 ncode.config.json）" }],
						details: {},
						isError: true,
					};
				}
				paths = readFileSync(dictFile, "utf8")
					.split("\n")
					.map((l) => l.trim())
					.filter((l) => l && !l.startsWith("#"));
			}
			if (paths.length === 0) return { content: [{ type: "text", text: "字典为空" }], details: {}, isError: true };

			// 404 基线：随机不存在路径的响应特征
			const notFoundProbe = await fetchProbe(
				`${target}/ncode-notfound-probe-${Date.now()}`,
				timeoutMs,
				resolveProxy(undefined, new URL(target).hostname, deps.config.proxy),
			);
			const baseline = notFoundProbe ? { status: notFoundProbe.status, length: notFoundProbe.length } : null;

			const started = Date.now();
			let scanned = 0;
			let hitCount = 0; // 进度回调用：hits 在 pool 返回前不可访问（TDZ，曾致 job 全灭）
			let lastEmit = 0;
			const hits = await pool(paths, concurrency, async (path): Promise<DirHit | null> => {
				const p = path.startsWith("/") ? path : `/${path}`;
				const res = await fetchProbe(
					`${target}${p}`,
					timeoutMs,
					resolveProxy(undefined, new URL(target).hostname, deps.config.proxy),
				);
				scanned++;
				if (onUpdate) {
					const now = Date.now();
					if (now - lastEmit >= 1000) {
						lastEmit = now;
						(onUpdate as (u: unknown) => void)({
							content: [{ type: "text", text: `dirscan 进度 ${scanned}/${paths.length}，命中 ${hitCount}` }],
						});
					}
				}
				if (!res) return null;
				if (baseline && res.status === baseline.status && Math.abs(res.length - baseline.length) < 32) return null;
				if (res.status === 404) return null;
				// 附响应片段：agent 无需再发请求即可判断路径内容，避免绕回 bash 手扫
				const flat = res.body.replace(/\s+/g, " ").trim();
				hitCount++;
				return {
					path: p,
					status: res.status,
					length: res.length,
					title: extractTitle(res.body) || undefined,
					snippet: flat.slice(0, 200) || undefined,
				};
			});
			const valid = hits.filter((h): h is DirHit => h !== null);
			const elapsed = Date.now() - started;
			const text =
				`目录探测完成：${paths.length} 路径，命中 ${valid.length}，404 基线 ${baseline ? `status=${baseline.status}/len=${baseline.length}` : "无"}，耗时 ${(elapsed / 1000).toFixed(1)}s\n` +
				valid
					.slice(0, 100)
					.map(
						(h) =>
							`${h.status} ${h.length}\t${h.path}\t${h.title ?? ""}${h.snippet ? ` | ${h.snippet.slice(0, 120)}` : ""}`,
					)
					.join("\n") +
				(valid.length > 100 ? `\n...共 ${valid.length} 条` : "");
			return {
				content: [{ type: "text", text }],
				details: { total: paths.length, hits: valid.length, elapsed_ms: elapsed },
				structuredContent: { hits: valid, baseline, elapsed_ms: elapsed },
			};
		},
	};
}
