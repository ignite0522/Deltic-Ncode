/**
 * creds：渗透过程中发现的所有凭证（密码/密钥/token/cookie/ssh key）。
 * 发现即入库（secret+来源+关联资产，支持批量）；口令复用/横向移动前先 creds_query。
 */

import { Type } from "@sinclair/typebox";
import type { ToolDefinition } from "../pi-types.ts";
import type { Store } from "../store.ts";
import { isWorkerMode, resolveWorkerAsset, resolveWorkerRun } from "../worker-scope.ts";

export interface CredsDeps {
	store: Store;
}

const CredItem = Type.Object({
	secret: Type.String({ description: "凭证值全文（密码/私钥/token/cookie 等）" }),
	kind: Type.Optional(Type.String({ description: "password|api_key|token|ssh_key|cookie|database|其他，缺省 other" })),
	username: Type.Optional(Type.String({ description: "配套用户名/邮箱，无则省略" })),
	asset_id: Type.Optional(Type.Number({ description: "关联资产 id（在哪发现的/对哪个资产有效）" })),
	source: Type.Optional(Type.String({ description: "发现来源：漏洞名、文件路径或接口" })),
});

export function makeCredsTools(deps: CredsDeps): ToolDefinition[] {
	return [
		{
			name: "creds_add",
			label: "记录凭证",
			description:
				"把渗透中发现的凭证入库（支持批量）。发现即记：登录口令、API key、JWT、cookie、ssh 私钥、数据库连接串等。" +
				"后续口令复用（同密码打其他资产）、横向移动、字典生成都在 creds_query 里查。",
			promptSnippet: "creds_add: 凭证入库（批量，secret+来源+关联资产）",
			parameters: Type.Object({
				items: Type.Array(CredItem, { description: "凭证列表，一次可批量多条" }),
				run_id: Type.Optional(Type.Number({ description: "缺省用最近 run" })),
			}),
			async execute(_toolCallId, params) {
				const runScope = resolveWorkerRun(deps.store, params.run_id ? Number(params.run_id) : undefined);
				if (runScope.error) {
					return { content: [{ type: "text", text: runScope.error }], details: {}, isError: true };
				}
				const runId = runScope.runId ?? deps.store.getOrCreateDefaultRun();
				let currentAssetId: number | undefined;
				if (isWorkerMode()) {
					const assetScope = resolveWorkerAsset(deps.store);
					if (assetScope.error) {
						return { content: [{ type: "text", text: assetScope.error }], details: {}, isError: true };
					}
					currentAssetId = assetScope.assetId;
				}
				const rawItems = (Array.isArray(params.items) ? params.items : [params.items]) as Record<string, unknown>[];
				const items: {
					assetId: number | null;
					kind: string;
					username: string | undefined;
					secret: string;
					source: string | undefined;
				}[] = [];
				for (const o of rawItems) {
					const requested = o.asset_id ? Number(o.asset_id) : undefined;
					if (isWorkerMode() && requested !== undefined && requested !== currentAssetId) {
						return {
							content: [
								{
									type: "text",
									text: `无权操作资产 #${requested}：当前任务资产为 #${currentAssetId}`,
								},
							],
							details: {},
							isError: true,
						};
					}
					const secret = String(o.secret ?? "");
					if (!secret) continue;
					items.push({
						assetId: isWorkerMode() ? (currentAssetId ?? null) : (requested ?? null),
						kind: o.kind ? String(o.kind) : "other",
						username: o.username ? String(o.username) : undefined,
						secret,
						source: o.source ? String(o.source) : undefined,
					});
				}
				if (items.length === 0) {
					return { content: [{ type: "text", text: "无有效凭证（secret 必填）" }], details: {}, isError: true };
				}
				const r = deps.store.addCreds(runId, items);
				return {
					content: [
						{
							type: "text",
							text: `凭证入库 ${r.added} 条（重复跳过 ${r.skipped}）：creds#${r.ids.join(", creds#") || "无"}`,
						},
					],
					details: r,
					structuredContent: { added: r.added, skipped: r.skipped, ids: r.ids, run_id: runId },
				};
			},
		},
		{
			name: "creds_query",
			label: "查询凭证",
			description: "查询已入库凭证（口令复用/横向移动/生成字典前查）。可按资产与 kind 过滤。",
			promptSnippet: "creds_query: 查询已发现凭证（复用/横向用）",
			parameters: Type.Object({
				run_id: Type.Optional(Type.Number()),
				asset_id: Type.Optional(Type.Number({ description: "只看该资产的凭证" })),
				kind: Type.Optional(Type.String({ description: "password|api_key|token|ssh_key|cookie|database|other" })),
				limit: Type.Optional(Type.Number({ description: "缺省 100" })),
			}),
			async execute(_id, params) {
				const runScope = resolveWorkerRun(deps.store, params.run_id ? Number(params.run_id) : undefined);
				if (runScope.error) {
					return { content: [{ type: "text", text: runScope.error }], details: {}, isError: true };
				}
				let assetId = params.asset_id ? Number(params.asset_id) : undefined;
				if (isWorkerMode()) {
					const assetScope = resolveWorkerAsset(deps.store, assetId);
					if (assetScope.error) {
						return { content: [{ type: "text", text: assetScope.error }], details: {}, isError: true };
					}
					assetId = assetScope.assetId;
				}
				const runId = runScope.runId ?? deps.store.getOrCreateDefaultRun();
				const rows = deps.store.listCreds(runId, {
					assetId,
					kind: params.kind ? String(params.kind) : undefined,
					limit: params.limit ? Number(params.limit) : undefined,
				});
				const lines = rows.map((c) => {
					const secret = String(c.secret ?? "");
					const short = secret.length > 120 ? `${secret.slice(0, 120)}...(${secret.length} 字符)` : secret;
					return `creds#${c.id} [${c.kind ?? "other"}] ${c.username || "(无用户)"}: ${short} @asset=${c.asset_id ?? "-"}（${c.source ?? "-"}）`;
				});
				return {
					content: [{ type: "text", text: `共 ${rows.length} 条\n${lines.join("\n") || "（无）"}` }],
					details: { count: rows.length },
					structuredContent: { creds: rows },
				};
			},
		},
	];
}
