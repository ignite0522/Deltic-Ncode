import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveAgentDir } from "../src/config.ts";

const HOME = join(tmpdir(), `ncode-agent-home-${Math.random().toString(36).slice(2)}`);
const EXE = join(tmpdir(), `ncode-agent-exe-${Math.random().toString(36).slice(2)}`);

afterAll(() => {
	rmSync(HOME, { recursive: true, force: true });
	rmSync(EXE, { recursive: true, force: true });
});

describe("agent 目录三级解析：env > exeDir/agent > home", () => {
	it("env 显式覆盖最高（支持 ~ 展开）", () => {
		const resolved = resolveAgentDir(EXE, "~/custom-pi-agent", HOME);
		expect(resolved.endsWith("custom-pi-agent")).toBe(true);
	});

	it("二进制旁挂 agent/ 有效 → 采纳（解压即用）", () => {
		mkdirSync(join(EXE, "agent"), { recursive: true });
		writeFileSync(join(EXE, "agent", "models.json"), JSON.stringify({ providers: {} }));
		expect(resolveAgentDir(EXE, undefined, HOME)).toBe(join(EXE, "agent"));
	});

	it("旁挂 models.json 含未解析占位符 → 跳过，回退 home", () => {
		writeFileSync(join(EXE, "agent", "models.json"), JSON.stringify({ apiKey: "__API_KEY__" }));
		expect(resolveAgentDir(EXE, undefined, HOME)).toBe(HOME);
	});

	it("旁挂 models.json 损坏 → 跳过，回退 home", () => {
		writeFileSync(join(EXE, "agent", "models.json"), "{broken");
		expect(resolveAgentDir(EXE, undefined, HOME)).toBe(HOME);
	});

	it("旁挂 agent/ 不存在（npm/源码安装形态）→ 回退 home", () => {
		rmSync(join(EXE, "agent"), { recursive: true, force: true });
		expect(resolveAgentDir(EXE, undefined, HOME)).toBe(HOME);
	});
});
