/**
 * 测试用假 RPC worker（事件游标用）：应答 get_state/prompt 后立即退出 0。
 * 生命周期事件（task_started / worker_exit）由主代理侧在无人等待时发出，落入事件日志供 after 游标补读。
 */
const readline = require("node:readline");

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
		process.exit(0);
	}
});
process.stdin.on("end", () => process.exit(0));
