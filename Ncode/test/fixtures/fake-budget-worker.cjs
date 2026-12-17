/**
 * 测试用假 RPC worker：第一次进程发满 210 次 tool_execution_start。
 * 第 200 次后停住，等主代理注入收尾消息后再发 201..210；第 210 次由机制强关。
 * 第二次进程只记录 argv/cwd，不发事件，用于验证下一轮同工作区 resume。
 */
const fs = require("node:fs");
const readline = require("node:readline");

const workerId = process.env.NCODE_WORKER_ID || "fake-budget-worker";
const logFile = process.env.FAKE_BUDGET_LOG;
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

const log = (obj) => {
	if (!logFile) return;
	try {
		fs.appendFileSync(logFile, `${JSON.stringify(obj)}\n`);
	} catch {
		/* ignore */
	}
};

log({
	event: "start",
	worker_id: workerId,
	pid: process.pid,
	invocation,
	cwd: process.cwd(),
	argv: process.argv.slice(2),
	budget_calls: Number(process.env.FAKE_BUDGET_CALLS || 200),
	budget_grace: Number(process.env.FAKE_BUDGET_GRACE || 10),
});

const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const respond = (id, command, data) => out({ type: "response", id, command, success: true, data });

let aborted = false;
let emitted = 0;
let waitingWrapUp = false;
const BUDGET_CALLS = Number(process.env.FAKE_BUDGET_CALLS || 200);
const BUDGET_GRACE = Number(process.env.FAKE_BUDGET_GRACE || 10);
const TOTAL = BUDGET_CALLS + BUDGET_GRACE;
const firstProcess = invocation === 0;

function emitOne() {
	if (aborted || emitted >= TOTAL) return;
	emitted += 1;
	out({ type: "tool_execution_start", toolName: "bash", args: { seq: emitted } });
	if (emitted === BUDGET_CALLS) {
		waitingWrapUp = true;
		return;
	}
	if (emitted < TOTAL) setTimeout(emitOne, 0);
}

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
	const text = String(msg.message || "");
	log({ event: "prompt", text: text.slice(0, 500) });
	if (text.includes("工具调用预算已用满")) {
		waitingWrapUp = false;
		log({ event: "wrap_up" });
		setTimeout(emitOne, 0);
		return;
	}
	if (firstProcess && emitted === 0 && !waitingWrapUp) setTimeout(emitOne, 0);
});

process.stdin.on("end", () => process.exit(0));
