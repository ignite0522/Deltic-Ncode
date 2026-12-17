/**
 * 基线计量用假 RPC worker：应答 get_state/prompt 后 sleep(FAKE_BENCH_DELAY_MS) 再退出。
 * 用于测 dispatch/首事件/退出检测/事件循环延迟的机制开销（不含真实模型延迟）。
 */
const readline = require("node:readline");

const DELAY = Number(process.env.FAKE_BENCH_DELAY_MS || 800);
const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const respond = (id, command) => out({ type: "response", id, command, success: true, data: {} });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
	let msg;
	try {
		msg = JSON.parse(line);
	} catch {
		return;
	}
	if (msg.type === "get_state") {
		respond(msg.id, "get_state");
		return;
	}
	if (msg.type === "prompt") {
		respond(msg.id, "prompt");
		setTimeout(() => process.exit(0), DELAY);
	}
});
process.stdin.on("end", () => process.exit(0));
