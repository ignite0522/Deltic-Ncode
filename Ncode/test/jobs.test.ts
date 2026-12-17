/**
 * 后台任务包装测试：扫描工具默认秒回 job#N，jobs_status 可收结果。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Type } from "@sinclair/typebox";
import { withAsyncJobs, makeJobsStatusTool } from "../extension/jobs.ts";
import type { ToolDefinition } from "../extension/pi-types.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("withAsyncJobs：默认立即返回 job_id，jobs_status 等待并收取结果", async () => {
	const def = {
		name: "fakescan",
		label: "fake",
		description: "",
		promptSnippet: "",
		parameters: Type.Object({}),
		async execute() {
			await sleep(150);
			return { content: [{ type: "text", text: "scan-done 42 hits" }], details: {} };
		},
	} as unknown as ToolDefinition;
	const wrapped = withAsyncJobs(def, () => "fake-target");

	const fast = (await wrapped.execute("1", {}, undefined, undefined, {} as never)) as { content: { text: string }[] };
	assert.match(fast.content[0].text, /job#\d+/, "默认应立即返回 job 受理回执");

	const status = makeJobsStatusTool();
	const collected = (await status.execute("2", { wait_ms: 5000 }, undefined, undefined, {} as never)) as {
		content: { text: string }[];
	};
	assert.match(collected.content[0].text, /scan-done 42 hits/, "jobs_status 应等待并返回后台结果");

	// wait_ms 直等模式：调用即拿最终结果
	const slow = withAsyncJobs(
		{
			...def,
			async execute() {
				await sleep(150);
				return { content: [{ type: "text", text: "blocking-result" }], details: {} };
			},
		} as unknown as ToolDefinition,
		() => "t2",
	);
	const waited = (await slow.execute("3", { wait_ms: 5000 }, undefined, undefined, {} as never)) as { content: { text: string }[] };
	assert.match(waited.content[0].text, /blocking-result/);
});
