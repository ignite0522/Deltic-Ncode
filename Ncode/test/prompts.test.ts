import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { getNcodePrompts } from "../extension/prompt.ts";

const BANNED = /机制不强制|预算靠纪律|自行判断|自行决定|deadline_at|比如|例如|如：|诸如/;

test("提示词体系：benchmark 分层后职责正确——profile 指针化、纪律在 AGENTS、无静态预算与化石", () => {
	const p = getNcodePrompts("benchmark");
	for (const content of [p.main, p.worker, p.agents, p.agentsWorker]) assert.doesNotMatch(content, BANNED);
	// profile 是身份+指针，不含调度细节复述
	assert.match(p.main, /调度员/);
	assert.match(p.main, /调度流程[^。]*见 AGENTS\.md/);
	assert.match(p.main, /APPEND_SYSTEM(\.md)?/);
	assert.match(p.main, /统一优先级/);
	assert.match(p.worker, /渗透执行者/);
	assert.match(p.worker, /强制查库/);
	assert.match(p.worker, /AGENTS-worker\.md/);
	// 调度纪律唯一归属 AGENTS
	assert.match(p.agents, /asset_key`?（类型-标识-编号/);
	assert.match(p.agents, /next_cursor/);
	assert.match(p.agents, /预算前半段/);
	assert.match(p.agents, /禁止增段/);
	assert.match(p.agents, /收工前必须核对未解资产清单/);
	// 全层无静态预算数字与旧时间档位
	for (const content of [p.main, p.worker, p.agents, p.agentsWorker]) {
		assert.doesNotMatch(content, /200 次|210 次|前 100 次|给具体下一步|解题时限|medium 20|额外时长/);
	}
	assert.match(p.agents, /以任务单注入为准|任务单注入的 calls/);
	assert.match(p.agentsWorker, /一资产一 brief/);
	assert.match(p.agentsWorker, /exhausted 仅在分层方法/);
	assert.doesNotMatch(p.agentsWorker, /subagent_wait\(wait_s/, "worker 文档不含主代理调度职责");
	assert.ok(p.agentsPath.endsWith("AGENTS.md"));
});

test("平台提示词独立：main/worker/AGENTS 不绑定具体测评平台", () => {
	const p = getNcodePrompts("benchmark");
	const platformBound =
		/TSec|BENCHMARK_TOKEN|BENCHMARK_BASE_URL|unique_code|flag_count|correct_flag_count|container_status|container_addr|is_completed|openapi\/v1\/challenges/;
	for (const content of [p.main, p.worker, p.agents, p.agentsWorker]) assert.doesNotMatch(content, platformBound);
	assert.match(p.agents, /ncode-briefs\/platform-/);
	assert.equal(existsSync("prompts/benchmark/platform.md"), false);
	assert.equal(existsSync("docker/platform_prompt.md"), true);
	assert.match(readFileSync("docker/platform_prompt.md", "utf8"), /openapi\/v1\/challenges/);
	assert.match(readFileSync("docker/platform_prompt.md", "utf8"), /APPEND_SYSTEM.*§5 为唯一定义|唯一定义/);
});

test("提示词体系：real 预算刻度化、出洞即止、不混入跑分概念", () => {
	const p = getNcodePrompts("real");
	for (const content of [p.main, p.worker, p.agents]) assert.doesNotMatch(content, BANNED);
	assert.match(p.main, /预算机制|APPEND_SYSTEM/);
	assert.doesNotMatch(p.main, /前 100 次|200 次|210 次/);
	assert.match(p.main, /出洞即止/);
	assert.match(p.worker, /出洞即止|工具调用预算/);
	for (const content of [p.main, p.worker, p.agents]) {
		assert.doesNotMatch(content, /TSec|跑分|解题时限|medium 20/);
	}
});

test("harness2 已取消：提示词不再引用经验库", () => {
	for (const profile of ["benchmark", "real"]) {
		const p = getNcodePrompts(profile);
		for (const content of [p.main, p.worker, p.agents, p.agentsWorker]) {
			assert.doesNotMatch(content, /ncode-experience|EXPERIENCE\.md/);
			assert.doesNotMatch(content, /## 4\.5 经验库|harness2/);
		}
	}
});

test("查库硬纪律：APPEND 层保留唯一详细版，profile 只留指针，细则在 reference", () => {
	const append = readFileSync("bin/agent/APPEND_SYSTEM.md", "utf8");
	const reference = readFileSync("prompts/reference/tools.md", "utf8");
	assert.match(append, /50000\+ 知识库|50000\+/);
	assert.match(append, /唯一捷径/);
	assert.match(append, /命中即秒解/);
	assert.match(append, /均无命中|全部 POC 尝试失败/);
	assert.match(append, /nuclei -duc -lfa/);
	assert.match(reference, /nuclei -duc -lfa/);
	assert.match(reference, /dictgen/);
	const bench = getNcodePrompts("benchmark");
	assert.match(bench.worker, /APPEND_SYSTEM §3/);
	assert.doesNotMatch(bench.worker, /nuclei -duc/, "命令唯一归属 APPEND 层，worker profile 不复述");
	assert.match(bench.main, /reference\/tools\.md/);
	assert.match(bench.worker, /reference\/tools\.md/);
});

test("提示词分离：agentsWorker 加载 AGENTS-worker.md，缺省回退 AGENTS.md", () => {
	const bench = getNcodePrompts("benchmark");
	assert.ok(bench.agentsWorkerPath.endsWith("AGENTS-worker.md"), "benchmark 应找到 AGENTS-worker.md");
	assert.notEqual(bench.agentsWorker, bench.agents, "worker 变体应与主文档不同");
	assert.match(bench.agentsWorker, /执行环境|执行与落库/);
	assert.doesNotMatch(bench.agentsWorker, /subagent_wait\(wait_s/, "worker 文档不含主代理调度职责");
	assert.doesNotMatch(bench.agentsWorker, BANNED);
	const real = getNcodePrompts("real");
	assert.equal(real.agentsWorkerPath, real.agentsPath, "real 无 worker 文档时回退 AGENTS.md");
});
