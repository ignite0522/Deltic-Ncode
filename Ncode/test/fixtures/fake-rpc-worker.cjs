/**
 * 测试用假 RPC worker：模拟 pi --mode rpc 的最小协议。
 * 第一次 prompt 发 started+done，用于触发主代理的 spawn 生命周期重启；
 * 后续进程只应答握手/prompt，保持存活供测试断言新 pid。
 */
const fs = require("node:fs");
const readline = require("node:readline");

const workerId = process.env.NCODE_WORKER_ID || "fake-worker";
const counterFile = process.env.FAKE_COUNTER_FILE;
let invocation = 0;
if (counterFile) {
	try {
		invocation = fs
			.readFileSync(counterFile, "utf8")
			.split("\n")
			.filter(Boolean).length;
	} catch {
		invocation = 0;
	}
	try {
		fs.appendFileSync(counterFile, `${process.pid}\n`);
	} catch {
		/* ignore */
	}
}

let aborted = false;
const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const respond = (id, command, data) => out({ type: "response", id, command, success: true, data });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
	let msg;
	try {
		msg = JSON.parse(line);
	} catch {
		return;
	}
	if (msg.type === "get_state") {
		respond(msg.id, "get_state", {});
		return;
	}
	if (msg.type === "abort") {
		aborted = true;
		respond(msg.id, "abort", {});
		return;
	}
	if (msg.type !== "prompt") return;
	respond(msg.id, "prompt", {});
	if (process.env.FAKE_MANUAL === "1") return;
	if (invocation !== 0) return;

	const taskId = Number(process.env.FAKE_TASK_ID || 1);
	const assetId = Number(process.env.FAKE_ASSET_ID || 1);
	const runId = Number(process.env.FAKE_RUN_ID || 1);
	const target = "fake-target";
	const doneDelay = Number(process.env.FAKE_DONE_DELAY_MS || 30);
	setTimeout(() => {
		if (aborted) return;
		out({ type: "agent_start" });
		out({
			type: "entry_appended",
			entry: {
				customType: "ncode_worker_task",
				data: { event: "started", worker_id: workerId, task_id: taskId, asset_id: assetId, run_id: runId, target, round: 1 },
			},
		});
		setTimeout(() => {
			if (aborted) return;
			out({
				type: "entry_appended",
				entry: {
					customType: "ncode_worker_task",
					data: {
						event: "done",
						worker_id: workerId,
						task_id: taskId,
						asset_id: assetId,
						run_id: runId,
						target,
						round: 1,
						outcome: "breached",
						summary: "fake done",
					},
				},
			});
			out({ type: "agent_end" });
		}, doneDelay);
	}, 10);
});

process.stdin.on("end", () => process.exit(0));
