/**
 * ncode-memory skill 脚本：running 任务作用域内的 findings/creds/brief 读写与越权拒绝。
 * 真子进程跑 python3 脚本，对真 sqlite 库（Store 建）读写。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../extension/store.ts";

const SCRIPT = fileURLToPath(new URL("../bin/claude-skills/ncode-memory/memory.py", import.meta.url));

test("ncode-memory：findings/creds/brief 按 running 任务作用域落库", () => {
	const dir = mkdtempSync(join(tmpdir(), "ncode-memory-"));
	const store = new Store(dir);
	try {
		const runId = store.createRun("t").id;
		const [assetA, assetB] = store.addAssets(runId, [{ asset_key: "host-a" }, { asset_key: "host-b" }]).ids;
		const claimed = store.claimWorkerTask("w-mem");
		assert.ok(claimed && "task" in claimed, "claim 应返回任务");
		const taskAsset = claimed.task.asset_id;
		assert.equal(taskAsset, assetA);

		const env = { ...process.env, NCODE_WORKER_ID: "w-mem" };
		const run = (args: string[], input?: string) =>
			execFileSync("python3", [SCRIPT, ...args], { cwd: dir, env, input, encoding: "utf8" });

		const found = run(["findings", "add", "--kind", "fact", "--detail", "-"], "ThinkPHP 命中 RCE");
		assert.match(found, /findings#\d+ 已记录/);
		const facts = store.listFindings(runId, { assetId: taskAsset });
		assert.equal(facts.length, 1);
		assert.match(String(facts[0].detail), /ThinkPHP/);
		assert.equal(store.listFindings(runId, { assetId: assetB }).length, 0, "不得落到其他资产");
		assert.match(run(["findings", "query"]), /ThinkPHP/);

		assert.match(run(["creds", "add", "--secret", "admin:admin", "--kind", "password", "--username", "admin"]), /凭证入库 1 条（重复跳过 0）/);
		assert.match(run(["creds", "add", "--secret", "admin:admin", "--kind", "password", "--username", "admin"]), /凭证入库 0 条（重复跳过 1）/);
		assert.equal(store.listCreds(runId, { assetId: taskAsset }).length, 1);
		assert.match(run(["creds", "query"]), /admin:admin/);

		run(["brief", "write"], "已探测 /admin 默认口令");
		run(["brief", "write"], "死路：备份文件 404");
		const briefFile = join(dir, "ncode-briefs", `asset-${taskAsset}.md`);
		const brief = readFileSync(briefFile, "utf8");
		assert.match(brief, /worker w-mem/);
		assert.match(brief, /默认口令/);
		assert.match(brief, /死路/);
		run(["brief", "write", "--replace"], "全新过程");
		assert.equal(readFileSync(briefFile, "utf8").trim(), "全新过程");
		assert.match(run(["brief", "read"]), /全新过程/);

		let rejected = false;
		try {
			execFileSync("python3", [SCRIPT, "findings", "query"], {
				cwd: dir,
				env: { ...process.env, NCODE_WORKER_ID: "w-none" },
				encoding: "utf8",
				stdio: "pipe",
			});
		} catch (e) {
			rejected = true;
			assert.match(String((e as { stderr?: string }).stderr ?? ""), /没有 running 任务/);
		}
		assert.ok(rejected, "无 running 任务的 worker 必须被拒绝");

		// cwd 漂移：从任务根的深层子目录调用，ncode.db 靠向上查找定位
		const deep = join(dir, "ncode-briefs", "sub");
		mkdirSync(deep, { recursive: true });
		const drifted = execFileSync("python3", [SCRIPT, "brief", "read"], {
			cwd: deep,
			env,
			encoding: "utf8",
		});
		assert.match(drifted, /全新过程/);

		// 显式 --root：任意 cwd 都能定位
		const viaArg = execFileSync("python3", [SCRIPT, "--root", dir, "brief", "read"], {
			cwd: tmpdir(),
			env,
			encoding: "utf8",
		});
		assert.match(viaArg, /全新过程/);

		// NCODE_APP_ROOT env：SKILL.md 推荐的无参路径
		const viaEnv = execFileSync("python3", [SCRIPT, "findings", "query"], {
			cwd: tmpdir(),
			env: { ...env, NCODE_APP_ROOT: dir },
			encoding: "utf8",
		});
		assert.match(viaEnv, /ThinkPHP/);

		// --root 指向无库目录：报错并指引，不静默猜路径
		let guided = false;
		try {
			execFileSync("python3", [SCRIPT, "--root", tmpdir(), "findings", "query"], {
				cwd: dir,
				env,
				encoding: "utf8",
				stdio: "pipe",
			});
		} catch (e) {
			guided = true;
			assert.match(String((e as { stderr?: string }).stderr ?? ""), /--root/);
		}
		assert.ok(guided, "--root 无 ncode.db 必须报错指引");
	} finally {
		store.close();
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* Windows 文件锁留给系统清理 */
		}
	}
});
