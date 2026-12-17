/**
 * 压缩接管：session_before_compact 时从 ncode.db 确定性生成渗透进度检查点
 * （资产状态机 + findings 试错留痕 + 队列 Top），替代默认对话摘要——长跑时进度不被压丢。
 * 资产或 findings 任一有数据即接管；普通编码（无 ncode 数据）走 pi 默认压缩。
 */

import type { SessionBeforeCompactResult } from "./pi-types.ts";
import { projectDir } from "./config.ts";
import type { Store } from "./store.ts";
import { listBriefs, readBriefText } from "./tools/brief.ts";
import { workerId } from "./worker-scope.ts";

export interface CompactCheckpointDeps {
	store: Store;
}

export interface CompactEventLike {
	preparation: { firstKeptEntryId: string; tokensBefore: number };
}

export function makeCompactHandler(deps: CompactCheckpointDeps) {
	return (event: CompactEventLike): SessionBeforeCompactResult | undefined => {
		const runs = deps.store.listRuns();
		if (runs.length === 0) return undefined;
		const run = runs[0];
		const counts = deps.store.countByStatus(run.id);
		const findings = deps.store.listFindings(run.id, { limit: 50 }) as Record<string, unknown>[];
		const creds = deps.store.listCreds(run.id, { limit: 20 }) as Record<string, unknown>[];
		// 资产/findings/creds 任一有数据即接管（进度记账 fact/vector 也是进度）
		if (Object.keys(counts).length === 0 && findings.length === 0 && creds.length === 0) return undefined;

		const lines: string[] = ["# Ncode 渗透进度检查点（确定性生成自 ncode.db，非对话摘要）"];

		const workerTasks = deps.store.countWorkerTasks();
		if (Object.keys(workerTasks).length > 0) {
			lines.push(
				"",
				"## worker_tasks",
				`pending ${workerTasks.pending ?? 0} / running ${workerTasks.running ?? 0} / round_done ${workerTasks.round_done ?? 0} / done ${workerTasks.done ?? 0} / failed ${workerTasks.failed ?? 0}`,
			);
		}

		if (Object.keys(counts).length > 0) {
			const fmtAsset = (a: Record<string, unknown>) =>
				`#${a.id} [${a.status}] P${a.priority} ${a.asset_key ?? `#${a.id}`}（asset_id=${a.id}）`;
			const assetDesc = (a: Record<string, unknown>) =>
				a.description ? ` ${String(a.description).replace(/\s+/g, " ").trim().slice(0, 180)}` : "";
			const breached = (deps.store.listAssets(run.id, "breached", true) ?? []) as Record<string, unknown>[];
			const inProgress = (deps.store.listAssets(run.id, "in_progress", true) ?? []) as Record<string, unknown>[];
			const allAssets = deps.store.listAssets(run.id) as Record<string, unknown>[];
			const unresolved = allAssets.filter(
				(a) => !["breached", "exhausted", "superseded"].includes(String(a.status)),
			);
			const taskByAsset = new Map(deps.store.listAllWorkerTasks(run.id, 1000).map((t) => [Number(t.asset_id), t]));
			const fmtUnresolved = (a: Record<string, unknown>) => {
				const t = taskByAsset.get(Number(a.id));
				return `#${a.id} [${a.status}${t ? `/${t.state}` : "/未派"}] ${a.asset_key ?? `#${a.id}`}（asset_id=${a.id}）${assetDesc(a)}`;
			};
			lines.push(
				"",
				`## 战役 run #${run.id}「${run.target_name}」资产状态：${Object.entries(counts)
					.map(([k, v]) => `${k} ${v}`)
					.join("、")}`,
				"",
				`## 未解资产（未终结 ${unresolved.length} 个，close/收工前逐项确认下一步）`,
				unresolved.slice(0, 30).map(fmtUnresolved).join("\n") || "（无）",
				unresolved.length > 30 ? `…另 ${unresolved.length - 30} 个` : "",
				"",
				"## 已出洞（breached）",
				breached.slice(0, 20).map(fmtAsset).join("\n") || "（无）",
				"",
				"## 验证中（in_progress）",
				inProgress.slice(0, 20).map(fmtAsset).join("\n") || "（无）",
				"",
			);
		}

		lines.push(
			"## findings（最新 50 条，含进度记账 fact/vector）",
			findings
				.map(
					(f) =>
						`- [${f.kind}] ${String(f.detail).slice(0, 160)}（asset_id=${f.asset_id ?? "-"}，evidence=${f.evidence_ref ?? "-"}）`,
				)
				.join("\n") || "（无）",
			"",
		);
		if (creds.length > 0) {
			lines.push(
				"## 已获取凭证（最新 20 条，口令复用/横向前先 creds_query）",
				creds
					.map((c) => {
						const secret = String(c.secret ?? "");
						return `- creds#${c.id} [${c.kind ?? "other"}] ${c.username || "(无用户)"}: ${secret.length > 100 ? `${secret.slice(0, 100)}...(${secret.length} 字符)` : secret} @asset=${c.asset_id ?? "-"}`;
					})
					.join("\n"),
				"",
			);
		}
		const briefs = listBriefs(projectDir());
		if (briefs.length > 0) {
			lines.push(
				"## 测试过程 brief（ncode-briefs/，brief_read 可读全文）",
				briefs.map((b) => `- ${b.file}（${b.bytes}B）${b.title ? `— ${b.title}` : ""}`).join("\n"),
				"",
			);
		}
		lines.push(
			"## 下一步",
			"1. `subagent_status` 看 worker 当前资产/队列/摘要；2. `assets_query` 拿回带任务归属的资产清单，对照上面的未解资产逐项确认下一步（续派/换面/确认不可用），不要静默放弃；3. 未派发资产用 `worker_next` 领取并按任务说明准备入口，再用 `subagent_dispatch` 启动一次性 worker（一任务一 worker）；4. 续派让位收尾/failed 资产用原 asset_id（`worker_next(asset_id)`），并在任务单或 `brief_write` 写清已验证事实（照抄 brief）；worker 开工会看到上一次 summary 与事实区；5. 轮询用 `subagent_wait(wait_s:60)`，不要 bash sleep；6. 主代理是全局调度员+教练员：每次 wait 返回后按 subagent_status 的 elapsed、tool_calls/当前预算、findings 与 findings_query 巡检——预算前半段只巡检不介入（不发指令、不让位；无响应/挂死仍可 kill）；预算过半 findings 无新增 → subagent_send 只传已验证事实与约束变化（禁止解题指导、下一步指令与程序性提醒）；预算 3/4 仍无重大进展可查 hint；预算机制以任务单注入为准（收尾步骤按 AGENTS-worker 收尾纪律执行）；无响应/挂死用 subagent_kill；工具层超时只约束单次调用；漏洞结论与已试路径以 findings 为准，测试过程 brief_read 通读；新一轮结论性进展继续 findings_add(kind=fact/vector) + brief_write 落盘。",
			"",
			`（对话细节已压缩；本检查点由 db 实时数据生成，可信。）`,
		);
		return {
			compaction: {
				summary: lines.join("\n"),
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
			},
		};
	};
}

/** worker 压缩接管：只保留当前任务资产，不暴露全局资产/队列/其他 worker。 */
export function makeWorkerCompactHandler(deps: CompactCheckpointDeps) {
	return (event: CompactEventLike): SessionBeforeCompactResult | undefined => {
		const wid = workerId();
		if (!wid) return undefined;
		const task = deps.store.getRunningWorkerTask(wid);
		if (!task) return undefined;
		const target = task.asset_key || `#${task.asset_id ?? "?"}`;
		const findings = deps.store.listFindings(task.run_id, {
			assetId: task.asset_id,
			limit: 50,
		}) as Record<string, unknown>[];
		const creds = deps.store.listCreds(task.run_id, {
			assetId: task.asset_id,
			limit: 20,
		}) as Record<string, unknown>[];
		const brief = readBriefText(projectDir(), task.asset_id);
		const lines: string[] = [
			"# Ncode worker 进度检查点（当前资产，确定性生成自 ncode.db/brief，非对话摘要）",
			"",
			"## 当前任务",
			`task#${task.id} asset#${task.asset_id} ${target} [${task.asset_status}] 第 ${task.round ?? 0} 次领取`,
			`run#${task.run_id}，worker=${wid}；一次只处理这个资产。`,
			...(task.description ? [`资产描述：${String(task.description).slice(0, 2000)}`] : []),
			"",
			"## findings（当前资产，最新 50 条）",
			findings
				.map((f) => `- [${f.kind}] ${String(f.detail).slice(0, 200)}（evidence=${f.evidence_ref ?? "-"}）`)
				.join("\n") || "（无）",
			"",
			"## creds（当前资产，最新 20 条）",
			creds.length
				? creds
						.map((c) => {
							const secret = String(c.secret ?? "");
							return `- creds#${c.id} [${c.kind ?? "other"}] ${c.username || "(无用户)"}: ${secret.length > 100 ? `${secret.slice(0, 100)}...(${secret.length} 字符)` : secret}`;
						})
						.join("\n")
				: "（无）",
			"",
			"## brief（当前资产过程，最多 12000 字符，超长时保留结尾——最近交接在尾部）",
			brief ? `${brief.length > 12_000 ? "...[头部截断]\n" + brief.slice(-12_000) : brief}` : "（无）",
			"",
			"## 下一步",
			"1. 继续当前资产，不要 worker_next 领取新资产；2. 教练发送的已验证事实与约束变化优先对齐，已验证失败的尝试不重复原样重试，可以用新思路尝试；3. 每轮工具调用预算以任务单注入为准（机制语义与收尾流程见全局约定 §4 与 AGENTS-worker 收尾纪律，含同资产多 worker 的关容器例外与 pi 后端先 worker_task_done 再最后回复的顺序）；下一轮在同一工作区 resume 本会话；第 2 次起换面换容器；工具层超时只约束单次调用；4. 需要历史用 findings_query/brief_read。",
			"",
			"（对话细节已压缩；本检查点只含当前 worker 当前资产，不含全局资产/其他 worker。）",
		];
		return {
			compaction: {
				summary: lines.join("\n"),
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
			},
		};
	};
}
