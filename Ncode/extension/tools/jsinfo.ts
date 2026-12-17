/**
 * jsinfo：JS/HTML 情报提取（信息收集核心原语）。
 * 拉取目标文件，正则提取 API 端点、绝对 URL、密钥/凭据、source map、引用域名；
 * HTML 返回 script 引用清单引导逐文件分析。gate 按 targets 域名校验（SCOPED_TOOLS）。
 */

import { Type } from "@sinclair/typebox";
import type { ToolDefinition } from "../pi-types.ts";
import { proxiedFetch } from "./socks5.ts";
import { resolveProxy } from "./tunnel-state.ts";

export interface JsIntel {
	isHtml: boolean;
	scripts: string[];
	endpoints: string[];
	urls: string[];
	secrets: string[];
	sourcemaps: string[];
	domains: string[];
}

const SECRET_PATTERNS: { name: string; re: RegExp }[] = [
	{ name: "aws_access_key", re: /AKIA[0-9A-Z]{16}/g },
	{
		name: "token_literal",
		re: /\b(?:api[_-]?key|api[_-]?secret|access[_-]?key|secret[_-]?key|auth[_-]?token|client[_-]?secret)\b["']?\s*[:=]\s*["'][A-Za-z0-9_\-+/=]{8,}["']/gi,
	},
	{
		name: "credential",
		re: /(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.)/g,
	},
	{ name: "password_literal", re: /\b(?:password|passwd|pwd)\b["']?\s*[:=]\s*["'][^"'\s]{4,}["']/gi },
	{ name: "private_key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
];

const ENDPOINT_RE = /["']((?:\/[A-Za-z0-9_-]+){2,}(?:\/[A-Za-z0-9_.${}]+)?)["']/g;
const URL_RE = /https?:\/\/[^\s"'`<>()\\]+/g;
const DOMAIN_RE = /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\b/gi;
const SCRIPT_RE = /<script[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;
const SOURCEMAP_RE = /\/\/[#@]\s*sourceMappingURL=([^\s*'"]+)/g;

const STATIC_EXT = /\.(css|png|jpe?g|gif|svg|ico|woff2?|ttf|eot|mp4|webm|wav|mp3|pdf|zip|gz)$/i;
const DOMAIN_NOISE = /\.(js|mjs|map|css|json|png|jpe?g|gif|svg|ico|woff2?|ttf|html?|xml|txt)$/i;

function uniqCap(items: string[], cap: number): string[] {
	return [...new Set(items)].slice(0, cap);
}

export function extractJsIntel(body: string, baseUrl: string): JsIntel {
	const isHtml = /<html[\s>]/i.test(body) || /<!doctype\s+html/i.test(body);
	const scripts = uniqCap(
		[...body.matchAll(SCRIPT_RE)]
			.map((m) => {
				try {
					return new URL(m[1], baseUrl).toString();
				} catch {
					return m[1];
				}
			})
			.filter((u) => /\.m?js(\?|$)/i.test(u)),
		40,
	);
	const endpoints = uniqCap(
		[...body.matchAll(ENDPOINT_RE)].map((m) => m[1]).filter((p) => !STATIC_EXT.test(p)),
		80,
	);
	const urls = uniqCap(
		[...body.matchAll(URL_RE)].map((m) => m[0].replace(/[),.]+$/, "")),
		40,
	);
	const secrets: string[] = [];
	for (const { name, re } of SECRET_PATTERNS) {
		for (const m of body.matchAll(re)) secrets.push(`[${name}] ${m[0].slice(0, 100)}`);
	}
	const sourcemaps = uniqCap(
		[...body.matchAll(SOURCEMAP_RE)].map((m) => m[1]),
		10,
	);
	const domains = uniqCap(
		[...body.matchAll(DOMAIN_RE)].map((m) => m[0].toLowerCase()).filter((d) => !DOMAIN_NOISE.test(d)),
		30,
	);
	return { isHtml, scripts, endpoints, urls, secrets: uniqCap(secrets, 30), sourcemaps, domains };
}

function normalizeTargets(targets: string): string[] {
	return targets
		.split(/[,\s]+/)
		.map((t) => t.trim())
		.filter(Boolean)
		.map((t) => (/^https?:\/\//i.test(t) ? t : `http://${t}`));
}

export function makeJsinfoTool(deps?: { proxy?: string }): ToolDefinition {
	return {
		name: "jsinfo",
		label: "JS 情报提取",
		description:
			"信息收集核心：拉取 JS/HTML 并提取 API 端点、绝对 URL、密钥/凭据、source map、引用域名。" +
			"传入 HTML 页面会返回 script 引用清单（.js 逐个再分析）；发现 source map 可用 http 下载 .map 还原源码。多目标逗号分隔。",
		promptSnippet: "jsinfo: 分析 JS/HTML 提取接口端点、密钥、隐藏路径、source map",
		parameters: Type.Object({
			targets: Type.String({
				description: "JS/HTML 的 URL，逗号分隔",
			}),
			timeout_ms: Type.Optional(Type.Number({ description: "单请求超时，默认 10000" })),
		}),
		executionMode: "parallel",
		async execute(_toolCallId, params) {
			const targets = normalizeTargets(String(params.targets ?? ""));
			if (targets.length === 0)
				return { content: [{ type: "text", text: "无有效目标" }], details: {}, isError: true };
			const timeoutMs = Number(params.timeout_ms ?? 10_000);
			const blocks: string[] = [];
			for (const url of targets) {
				let body: string;
				let status = 0;
				try {
					const res = await proxiedFetch(
						url,
						{
							redirect: "follow",
							signal: AbortSignal.timeout(timeoutMs),
							headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ncode" },
						},
						resolveProxy(undefined, new URL(url).hostname, deps?.proxy),
					);
					status = res.status;
					body = await res.text();
				} catch (e) {
					blocks.push(`== ${url}：请求失败 ${(e as Error).message}`);
					continue;
				}
				// ponytail: 3MB 截断，超大 bundle 罕见
				const intel = extractJsIntel(body.slice(0, 3 * 1024 * 1024), url);
				const lines: string[] = [
					`== ${url}（HTTP ${status}，${Math.round(body.length / 1024)}KB${intel.isHtml ? "，HTML" : ""}）`,
				];
				if (intel.isHtml && intel.scripts.length > 0) {
					lines.push(`JS 引用 ${intel.scripts.length} 个（拼入 targets 逐个继续分析）:`);
					for (const s of intel.scripts) lines.push(`  ${s}`);
				}
				if (intel.endpoints.length)
					lines.push(`API 端点(${intel.endpoints.length}): ${intel.endpoints.slice(0, 60).join(", ")}`);
				if (intel.urls.length) lines.push(`绝对 URL(${intel.urls.length}): ${intel.urls.slice(0, 40).join(", ")}`);
				if (intel.secrets.length) {
					lines.push(`疑似密钥/凭据(${intel.secrets.length})（用 http 逐一验证）:`);
					for (const s of intel.secrets.slice(0, 20)) lines.push(`  ${s}`);
				}
				if (intel.sourcemaps.length)
					lines.push(
						`source map(${intel.sourcemaps.length}): ${intel.sourcemaps.join(", ")} —— 可用 http 下载 .map 还原源码`,
					);
				if (intel.domains.length)
					lines.push(`引用域名(${intel.domains.length}): ${intel.domains.slice(0, 30).join(", ")}`);
				if (lines.length === 1) lines.push("（未提取到情报）");
				blocks.push(lines.join("\n"));
			}
			return { content: [{ type: "text", text: blocks.join("\n\n") }], details: { count: targets.length } };
		},
	};
}
