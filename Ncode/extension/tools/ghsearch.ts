/**
 * ghsearch：GitHub 漏洞情报检索（REST search API）。
 * 本地知识库未命中时的互联网兜底：搜 POC 仓库 / advisory issue。
 * ponytail: 未认证 10 req/min 速率上限；要更高配 apis.github token。
 */

import { connect } from "node:net";
import { Type } from "@sinclair/typebox";
import type { NcodeConfig } from "../config.ts";
import type { ToolDefinition } from "../pi-types.ts";

export interface GhsearchDeps {
	config: NcodeConfig;
}

/** 外网预检：5s TCP 直连判定，不通则快速失败——fetch 的 DNS 阶段不吃 AbortSignal，离线时会挂 10min+ */
function netReachable(host: string, port: number, ms = 5000): Promise<boolean> {
	return new Promise((resolve) => {
		const s = connect({ host, port });
		const t = setTimeout(() => {
			s.destroy();
			resolve(false);
		}, ms);
		s.once("connect", () => {
			clearTimeout(t);
			s.destroy();
			resolve(true);
		});
		s.once("error", () => {
			clearTimeout(t);
			resolve(false);
		});
	});
}

const Params = Type.Object({
	query: Type.String({ description: "搜索词：CVE 编号或组件名加漏洞类型" }),
	type: Type.Optional(
		Type.Union([Type.Literal("repos"), Type.Literal("issues")], {
			description: "repos=POC/工具仓库（默认）；issues=advisory/漏洞讨论",
		}),
	),
	limit: Type.Optional(Type.Number({ description: "默认 10，最大 30" })),
});

export function makeGhsearchTool(deps: GhsearchDeps): ToolDefinition {
	return {
		name: "ghsearch",
		label: "GitHub 检索",
		description:
			"在 GitHub 搜索漏洞情报（POC 仓库或 advisory/issues），本地知识库 kb_query 未命中时的兜底。" +
			"仅用于情报检索，不用于访问测试目标。",
		promptSnippet: "ghsearch: GitHub 搜索 POC 仓库/漏洞情报（kb 未命中时兜底）",
		parameters: Params,
		async execute(_id, params) {
			if (!(await netReachable("api.github.com", 443))) {
				return {
					content: [
						{
							type: "text",
							text: "网络预检未通过：外网不可达，跳过 GitHub 检索。转用本地知识库 kb_query 或直接分析手头材料。",
						},
					],
					details: {},
					isError: true,
				};
			}
			const q = encodeURIComponent(String(params.query).trim());
			const type = String(params.type ?? "repos");
			const perPage = Math.min(Math.max(Number(params.limit ?? 10), 1), 30);
			const url =
				type === "issues"
					? `https://api.github.com/search/issues?q=${q}&per_page=${perPage}&sort=updated`
					: `https://api.github.com/search/repositories?q=${q}&per_page=${perPage}&sort=updated`;
			const headers: Record<string, string> = { accept: "application/vnd.github+json", "user-agent": "ncode" };
			const token = deps.config.apis?.github;
			if (token) headers.authorization = `Bearer ${token}`;
			let res: Response;
			try {
				res = await fetch(url, { headers, signal: AbortSignal.timeout(15000), redirect: "follow" });
			} catch (e) {
				return {
					content: [{ type: "text", text: `GitHub 检索失败: ${(e as Error).message}` }],
					details: {},
					isError: true,
				};
			}
			if (res.status === 403 || res.status === 429) {
				return {
					content: [
						{
							type: "text",
							text: "GitHub API 限流（未认证 10 次/分钟），稍后再试或在 项目 ncode.config.json 配置 apis.github token",
						},
					],
					details: { status: res.status },
					isError: true,
				};
			}
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `GitHub API ${res.status}: ${(await res.text()).slice(0, 300)}` }],
					details: { status: res.status },
					isError: true,
				};
			}
			const data = (await res.json()) as { items?: Record<string, unknown>[]; total_count?: number };
			const items = data.items ?? [];
			const lines = items.map((it) => {
				if (type === "issues") {
					return `${it.title}\n  ${it.html_url} [${it.state}]`;
				}
				return `${it.full_name} ★${it.stargazers_count} 更新 ${String(it.pushed_at ?? "").slice(0, 10)}\n  ${it.html_url}\n  ${it.description ?? ""}`;
			});
			const text = `GitHub ${type} 检索：共 ${data.total_count ?? items.length} 结果，显示 ${lines.length}\n${lines.join("\n") || "(无结果)"}`;
			return {
				content: [{ type: "text", text }],
				details: { total: data.total_count ?? items.length },
				structuredContent: { items: lines },
			};
		},
	};
}
