/**
 * 资产管理与进度管理：runs / assets_query / assets_add / assets_update。
 * 进度=状态机（discovered→queued→in_progress→breached|exhausted|failed|superseded）。
 */

import { Type } from "@sinclair/typebox";
import type { ToolDefinition } from "../pi-types.ts";
import type { Store } from "../store.ts";
import { clockLine } from "./clock.ts";

export interface AssetsDeps {
	store: Store;
	currentRunId?: () => number | undefined;
}

const RUN_ID = Type.Optional(Type.Number({ description: "战役 id；缺省用最近创建的 run" }));

function resolveRun(deps: AssetsDeps, params: Record<string, unknown>): number {
	if (params.run_id) return Number(params.run_id);
	// 缺省必须 get-or-create（不能每次新建）：否则连续调用把资产/findings 碎到多个 run，查询空、spawn 全拒
	if (deps.currentRunId) return deps.currentRunId() ?? deps.store.getOrCreateDefaultRun();
	return deps.store.getOrCreateDefaultRun();
}

/** 资产 description 里承载的平台/上下文元数据；普通文本返回空对象。 */
function _parseAssetMeta(value: unknown): Record<string, unknown> {
	if (typeof value !== "string" || !value.trim()) return {};
	try {
		const parsed = JSON.parse(value) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

export function makeAssetTools(deps: AssetsDeps): ToolDefinition[] {
	return [
		{
			name: "runs_create",
			label: "创建战役",
			description: "为一次渗透战役创建 run（目标名），返回 run_id；后续资产/findings 都挂在它下面。",
			promptSnippet: "runs_create: 创建渗透战役（目标名 → run_id）",
			parameters: Type.Object({ target_name: Type.String() }),
			async execute(_id, params) {
				const r = deps.store.createRun(String(params.target_name));
				return { content: [{ type: "text", text: `run_id=${r.id}` }], details: r, structuredContent: r };
			},
		},
		{
			name: "assets_add",
			label: "添加资产",
			description:
				"批量登记资产。每项必须带 asset_key（类型-标识-编号）；按 asset_key 去重，已存在则更新 description/source/note/tags。" +
				"description 放资产描述与上下文信息；本工具不做范围标注，范围由 recon/门禁判定。",
			promptSnippet: "assets_add: 批量登记资产（asset_key 必填，按 key 去重/更新）",
			parameters: Type.Object({
				assets: Type.Array(
					Type.Object({
						asset_key: Type.Optional(
							Type.String({
								description: "资产标识：类型-标识-编号；必填",
							}),
						),
						source: Type.Optional(Type.String()),
						description: Type.Optional(Type.String({ description: "资产描述：目标上下文、标识与已知信息" })),
						note: Type.Optional(Type.String({ description: "调度备注" })),
						tags: Type.Optional(Type.String({ description: "标签，逗号分隔" })),
						difficulty: Type.Optional(
							Type.String({ description: "平台难度（easy/medium/hard…）；hard 首轮强制 max 调度" }),
						),
						flag_count: Type.Optional(
							Type.Number({ description: "平台成果数；>1 为多 flag 题，首轮强制 max 调度" }),
						),
					}),
				),
				run_id: RUN_ID,
			}),
			async execute(_id, params) {
				const runId = resolveRun(deps, params);
				const items = params.assets as { asset_key?: string }[];
				const missing = items.filter((it) => !String(it.asset_key ?? "").trim());
				if (missing.length > 0) {
					return {
						content: [
							{
								type: "text",
								text: `缺少 asset_key：${missing.length} 项未生成资产标识。请为每个资产生成“类型-标识-编号”短语后整批重试。`,
							},
						],
						details: { blocked: true, missing: missing.length },
						isError: true,
					};
				}
				const r = deps.store.addAssets(runId, params.assets as never);
				return {
					content: [
						{
							type: "text",
							text: `入库 ${r.added}，更新 ${r.updated}，去重跳过 ${r.skipped}${r.ids.length ? `，ids=${r.ids.join(",")}` : ""}`,
						},
					],
					details: r,
					structuredContent: { run_id: runId, ...r },
				};
			},
		},
		{
			name: "assets_query",
			label: "查询资产",
			description:
				"查询资产列表（可按状态过滤、按优先级排序），或返回各状态计数（进度总览）。" +
				"列表附带 worker_tasks 归属（worker/状态），供主代理调度；worker 不注册本工具。",
			promptSnippet: "assets_query: 查询资产、任务归属与渗透进度",
			parameters: Type.Object({
				run_id: RUN_ID,
				status: Type.Optional(
					Type.String({ description: "discovered|queued|in_progress|breached|exhausted|failed|superseded" }),
				),
				sort_priority: Type.Optional(Type.Boolean({ description: "按优先级降序，默认 true" })),
				as_count: Type.Optional(Type.Boolean({ description: "只返回各状态计数" })),
				with_tasks: Type.Optional(Type.Boolean({ description: "附带 worker_tasks 归属，默认 true" })),
			}),
			async execute(_id, params) {
				const runId = resolveRun(deps, params);
				const tasks = params.with_tasks === false ? [] : deps.store.listAllWorkerTasks(runId, 1000);
				if (params.as_count) {
					const counts = deps.store.countByStatus(runId);
					const taskCounts = deps.store.countWorkerTasks();
					const text =
						Object.entries(counts)
							.map(([k, v]) => `${k}: ${v}`)
							.join(" / ") +
						` || worker_tasks pending ${taskCounts.pending ?? 0} / running ${taskCounts.running ?? 0} / round_done ${taskCounts.round_done ?? 0} / done ${taskCounts.done ?? 0} / failed ${taskCounts.failed ?? 0}`;
					return {
						content: [{ type: "text", text }],
						details: { ...counts, worker_tasks: taskCounts },
						structuredContent: { run_id: runId, counts, worker_tasks: taskCounts },
					};
				}
				const rows = deps.store.listAssets(
					runId,
					params.status as string | undefined,
					params.sort_priority !== false,
				);
				const taskByAsset = new Map(tasks.map((t) => [Number(t.asset_id), t]));
				const lines = rows.slice(0, 100).map((a) => {
					const t = taskByAsset.get(Number(a.id));
					const assign = t ? ` worker=${t.worker_id}:${t.state}` : " 未分配";
					const meta = `${a.difficulty ? ` D=${a.difficulty}` : ""}${a.flag_count ? ` F=${a.flag_count}` : ""}`;
					const desc = a.description ? ` ${String(a.description).replace(/\s+/g, " ").trim().slice(0, 180)}` : "";
					return `#${a.id} ${a.asset_key ?? `#${a.id}`} [${a.status}] P${a.priority}${meta}${assign}${desc}`;
				});
				return {
					content: [{ type: "text", text: `共 ${rows.length} 条\n${lines.join("\n")}` }],
					details: { count: rows.length, tasks: tasks.length },
					structuredContent: { run_id: runId, assets: rows, tasks },
				};
			},
		},
		{
			name: "assets_update",
			label: "更新资产",
			description:
				"迁移资产状态/优先级，或更新 description/note/tags。拿到目标环境信息后用本工具把快照写进 description 或 note，不新建资产。",
			promptSnippet: "assets_update: 更新资产状态/优先级/描述/备注",
			parameters: Type.Object({
				run_id: RUN_ID,
				ids: Type.Optional(Type.Array(Type.Number(), { description: "资产 id 列表；与 filter_status 二选一" })),
				filter_status: Type.Optional(
					Type.String({ description: "按当前状态过滤（claim 语义：只更新仍处于该状态的）" }),
				),
				status: Type.Optional(Type.String()),
				priority: Type.Optional(Type.Number()),
				description: Type.Optional(Type.String({ description: "资产描述（结构化字段可写紧凑 JSON）" })),
				note: Type.Optional(Type.String({ description: "调度备注" })),
				tags: Type.Optional(Type.String({ description: "标签，逗号分隔" })),
			}),
			async execute(_id, params) {
				const runId = resolveRun(deps, params);
				const ids = params.ids as number[] | undefined;
				// 无过滤条件 = 整 run 全量更新，误触一次就把所有资产状态改掉——必须显式给 ids 或 filter_status
				if (!ids?.length && !params.filter_status) {
					return {
						content: [{ type: "text", text: "拒绝：需提供 ids 或 filter_status（禁止无过滤全量更新）" }],
						details: { blocked: true },
						isError: true,
					};
				}
				// breached 是终态（目标已破）：禁止回退 in_progress，防复用他目标资产串 brief/跨目标累计尝试次数。
				// 按 ids 或 filter_status 圈定实际受影响集合（只查 ids 时 filter_status:"breached" 可绕过闸）
				if (params.status === "in_progress") {
					const rows = ids?.length
						? deps.store.getAssetsByIds(ids)
						: deps.store.listAssets(runId, String(params.filter_status));
					const affected = rows.filter((a) => !params.filter_status || String(a.status) === params.filter_status);
					const breached = affected.filter((a) => String(a.status) === "breached");
					if (breached.length > 0) {
						const names = breached.map((a) => `#${a.id} ${a.asset_key ?? `#${a.id}`}`).join("、");
						return {
							content: [
								{
									type: "text",
									text: `拒绝：${names} 已 breached（终态，不可回退 in_progress）。不同上下文请 assets_add 新条目并带新的 asset_key（按 key 去重，不会合并），再对新资产 worker_next 定向领取。`,
								},
							],
							details: { blocked: true, breached_ids: breached.map((a) => a.id) },
							isError: true,
						};
					}
				}
				const n = deps.store.updateAssets(
					runId,
					{ ids: params.ids as number[] | undefined, status: params.filter_status as string | undefined },
					{
						status: params.status as string | undefined,
						priority: params.priority as number | undefined,
						description: params.description as string | undefined,
						note: params.note as string | undefined,
						tags: params.tags as string | undefined,
					},
				);
				return {
					content: [{ type: "text", text: `更新 ${n} 条\n${clockLine()}` }],
					details: { changed: n },
					structuredContent: { changed: n },
				};
			},
		},
	];
}
