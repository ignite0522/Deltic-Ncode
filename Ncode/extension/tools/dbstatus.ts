/**
 * db_status：ncode.db 只读快照（表计数 + cases 进度 + findings 摘要）。
 * 防误诊：agent 手写 sqlite 脚本读库（py2 sqlite3 不支持 WAL）会误判 db 损坏/路径错误。
 */

import { Type } from "@sinclair/typebox";
import type { ToolDefinition } from "../pi-types.ts";
import type { Store } from "../store.ts";

export interface DbStatusDeps {
	store: Store;
}

export function makeDbStatusTool(deps: DbStatusDeps): ToolDefinition {
	return {
		name: "db_status",
		label: "数据库状态",
		description:
			"查看 ncode.db 只读快照：各表行数、findings 摘要。" +
			"检查进度或验证数据库是否可用时用本工具——不要手写 sqlite 脚本读库（系统自带 python 的 sqlite3 太老不支持 WAL 会误报损坏）。",
		promptSnippet: "db_status: 查看 ncode.db 快照（进度/健康自检）",
		parameters: Type.Object({}),
		async execute() {
			const counts = deps.store.counts();
			// 纯只读：不 getOrCreateDefaultRun（那会 INSERT）。取 default run，缺省取最新 run
			const runs = deps.store.listRuns();
			const run = runs.find((r) => r.target_name === "default") ?? runs[0];
			const findings = run
				? ((deps.store.listFindings(run.id, { limit: 5 }) ?? []) as Record<string, unknown>[])
				: [];

			const lines = [
				`ncode.db 只读快照${run ? `（run ${run.id}「${run.target_name}」）` : "（空库，无 run——首次写库请走 assets_add/findings_add）"}：runs ${counts.runs} | assets ${counts.assets} | findings ${counts.findings} | creds ${counts.creds} | worker_tasks ${counts.worker_tasks ?? 0} | audit ${counts.audit} | toolresults ${counts.toolresults}`,
			];
			if (findings.length > 0) {
				lines.push("", "findings（最近 5 条）:");
				for (const f of findings) lines.push(`- [${f.kind}] ${String(f.detail).slice(0, 120)}`);
			}
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: counts,
			};
		},
	};
}
