/**
 * findings：渗透发现（漏洞/shell/信息）+ 进度记账（fact/vector），evidence_ref 回链会话日志。
 * 进度记账落库供后续 worker findings_query 消费（避免重复验证）。凭证走 creds 表（creds_add），此处不收。
 */

import { Type } from "@sinclair/typebox";
import type { ToolDefinition } from "../pi-types.ts";
import type { Store } from "../store.ts";
import { isWorkerMode, resolveWorkerAsset, resolveWorkerRun } from "../worker-scope.ts";

export interface FindingsDeps {
	store: Store;
}

const KINDS = ["vuln", "shell", "info", "fact", "vector"] as const;

export function makeFindingTools(deps: FindingsDeps): ToolDefinition[] {
	return [
		{
			name: "findings_add",
			label: "记录发现",
			description:
				"记录一条渗透发现或进度记账，自动附带当前调用 id 作为证据回链。" +
				"kind: vuln|shell|info 为发现；fact（结论性事实）/vector（攻击树向量）为进度记账，" +
				"落库后后续 worker 用 findings_query 读取，避免重复验证。",
			promptSnippet: "findings_add: 记录发现/进度记账（带证据回链）",
			parameters: Type.Object({
				run_id: Type.Optional(Type.Number({ description: "缺省用最近 run" })),
				asset_id: Type.Optional(Type.Number()),
				kind: Type.Union(KINDS.map((k) => Type.Literal(k))),
				detail: Type.String({ description: "发现详情（漏洞名、验证方式、影响）" }),
				evidence_ref: Type.Optional(
					Type.String({ description: "证据引用（会话日志/HTTP 响应）；缺省自动用本次调用 id" }),
				),
			}),
			async execute(toolCallId, params) {
				const requestedRun = params.run_id ? Number(params.run_id) : undefined;
				const runScope = resolveWorkerRun(deps.store, requestedRun);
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
				const r = deps.store.addFinding(
					runId,
					assetId ?? null,
					String(params.kind),
					String(params.detail),
					String(params.evidence_ref ?? `tool_call:${toolCallId}`),
				);
				return {
					content: [{ type: "text", text: `findings#${r.id} 已记录` }],
					details: r,
					structuredContent: { finding_id: r.id, run_id: runId },
				};
			},
		},
		{
			name: "findings_query",
			label: "查询发现",
			description: "查询渗透发现列表（按 run/资产/类型过滤）。",
			promptSnippet: "findings_query: 查询已记录的发现",
			parameters: Type.Object({
				run_id: Type.Optional(Type.Number()),
				asset_id: Type.Optional(Type.Number()),
				kind: Type.Optional(Type.Union(KINDS.map((k) => Type.Literal(k)))),
				limit: Type.Optional(Type.Number()),
			}),
			async execute(_id, params) {
				const requestedRun = params.run_id ? Number(params.run_id) : undefined;
				const runScope = resolveWorkerRun(deps.store, requestedRun);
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
				const rows = deps.store.listFindings(runId, {
					assetId,
					kind: params.kind as string | undefined,
					limit: params.limit ? Number(params.limit) : undefined,
				});
				const lines = rows.map(
					(f) => `#${f.id} [${f.kind}] asset=${f.asset_id ?? "-"} ${String(f.detail).slice(0, 120)}`,
				);
				return {
					content: [{ type: "text", text: `共 ${rows.length} 条\n${lines.join("\n")}` }],
					details: { count: rows.length },
					structuredContent: { findings: rows },
				};
			},
		},
	];
}
