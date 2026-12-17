/**
 * 基线计量脚手架：1/2/4/8 并发 worker 梯度，采样
 *  - dispatch 调用延迟（含 spawn+握手）
 *  - 首事件延迟（task_started 经 after 游标补读）
 *  - 完成延迟（worker 退出被检测）
 *  - 事件循环延迟（setTimeout 漂移，dispatch 风暴期间）
 *  - SQLite 写延迟（findings_add ×50 均/尾）
 * 用法：bun scripts/bench-ladder.ts [--delay=800]
 * 说明：假 worker 只 sleep 后退出，不代表真实 LLM 延迟；本工具测的是机制开销。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../extension/store.ts";
import { makeSubagentTools, type SubagentDeps } from "../extension/tools/subagent.ts";
import { makeFindingTools } from "../extension/tools/findings.ts";
import type { ToolDefinition } from "../extension/pi-types.ts";

const fakeWorker = fileURLToPath(new URL("../test/fixtures/fake-bench-worker.cjs", import.meta.url));
const delayArg = process.argv.find((a) => a.startsWith("--delay="));
const DELAY_MS = delayArg ? Number(delayArg.split("=")[1]) : 800;
process.env.FAKE_BENCH_DELAY_MS = String(DELAY_MS);

const ctx = {} as never;

async function runLane(n: number): Promise<Record<string, number>> {
	const dir = mkdtempSync(join(tmpdir(), `bench-${n}-`));
	const store = new Store(dir);
	const runId = store.createRun(`bench-${n}`).id;
	const deps: SubagentDeps = {
		config: { workers: { backend: "pi", command: process.execPath, args: [fakeWorker] } },
		scope: {},
		store,
		currentRunId: () => runId,
	};
	const tools = [...makeSubagentTools(deps), ...makeFindingTools({ store })];
	const byName = (name: string) => tools.find((t) => t.name === name) as ToolDefinition;
	const run = async (name: string, args: Record<string, unknown>) =>
		(await byName(name).execute("b", args, undefined, undefined, ctx)) as unknown as {
			structuredContent: Record<string, unknown>;
		};

	// 事件循环延迟采样
	const loopSamples: number[] = [];
	let loopStop = false;
	const loopProbe = (async () => {
		while (!loopStop) {
			const t0 = performance.now();
			await new Promise((r) => setTimeout(r, 0));
			loopSamples.push(performance.now() - t0);
		}
	})();

	const results: Record<string, number> = {};
	try {
		store.addAssets(runId, Array.from({ length: n }, (_, i) => ({ asset_key: `bench-${n}-${i}` })));
		// 领取 + 派发 N 路（并发）
		const claims: { dispatch_id: string; t0: number }[] = [];
		for (let i = 0; i < n; i++) {
			const nx = await run("worker_next", {});
			claims.push({ dispatch_id: String((nx.structuredContent as { dispatch_id: string }).dispatch_id), t0: 0 });
		}
		const dispatches = await Promise.all(
			claims.map(async (c) => {
				const t0 = performance.now();
				await run("subagent_dispatch", {
					dispatch_id: c.dispatch_id,
					order: "【资产】bench\n【地址】n/a\n【已验证事实】无（首次领取）\n【结束】完成后收尾",
				});
				return performance.now() - t0;
			}),
		);
		results[`dispatch_p50_ms`] = avg(dispatches);
		results[`dispatch_p95_ms`] = p95(dispatches);

		// 首事件：带 after=0 的 wait 从日志补读（不发等待）
		const probe = await run("subagent_wait", { wait_s: 0, after: 0 });
		const evs = (probe.structuredContent.events as { kind: string }[]) ?? [];
		results[`first_events_seen`] = evs.filter((e) => e.kind === "task_started").length;

		// 完成延迟：派发完成 → 全部 worker 退出
		const tDone = performance.now();
		const deadline = Date.now() + 60_000;
		while (Date.now() < deadline) {
			const st = await run("subagent_status", {});
			const exited = !JSON.stringify(st.structuredContent).includes('"running"');
			if (exited) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		results[`all_exited_ms`] = performance.now() - tDone;

		// wait(after=cursor) 往返（补读全部退出事件）
		const w1 = await run("subagent_wait", { wait_s: 5, after: 0 });
		results[`wait_replay_ms`] = performance.now() - tDone - results.all_exited_ms;
		results[`replayed_events`] = ((w1.structuredContent.events as unknown[]) ?? []).length;

		// SQLite 写延迟：findings_add ×50
		const assetId = Number(store.listAssets(runId)[0]?.id ?? 1);
		const sql: number[] = [];
		for (let i = 0; i < 50; i++) {
			const t0 = performance.now();
			await run("findings_add", { asset_id: assetId, kind: "fact", detail: `bench fact ${i}` });
			sql.push(performance.now() - t0);
		}
		results[`findings_avg_ms`] = avg(sql);
		results[`findings_p95_ms`] = p95(sql);

		loopStop = true;
		await loopProbe;
		results[`loop_max_ms`] = Math.max(...loopSamples, 0);
		results[`loop_p95_ms`] = p95(loopSamples);
	} finally {
		loopStop = true;
		try {
			store.close();
		} catch {
			/* ignore */
		}
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* Windows 句柄延迟释放 */
		}
	}
	return results;
}

function avg(xs: number[]): number {
	return xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : 0;
}
function p95(xs: number[]): number {
	if (!xs.length) return 0;
	const s = [...xs].sort((a, b) => a - b);
	return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] * 10) / 10;
}

const rows: { n: number; m: Record<string, number> }[] = [];
for (const n of [1, 2, 4, 8]) {
	rows.push({ n, m: await runLane(n) });
}
const keys = ["dispatch_p50_ms", "dispatch_p95_ms", "first_events_seen", "all_exited_ms", "wait_replay_ms", "replayed_events", "findings_avg_ms", "findings_p95_ms", "loop_p95_ms", "loop_max_ms"];
console.log(`\n=== 基线（假 worker sleep ${DELAY_MS}ms；机制开销口径）===`);
console.log(["n", ...keys].join("\t"));
for (const r of rows) console.log([r.n, ...keys.map((k) => r.m[k] ?? "-")].join("\t"));
