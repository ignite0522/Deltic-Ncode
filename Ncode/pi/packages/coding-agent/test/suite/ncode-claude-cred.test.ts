import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAnthropicEnv } from "../../src/extensions/ncode/claude-worker.ts";

describe("claude worker 凭据解析", () => {
	const dirs: string[] = [];
	const makeAgentDir = (baseUrl?: string): string => {
		const dir = mkdtempSync(join(tmpdir(), "ncode-cred-"));
		dirs.push(dir);
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({ defaultProvider: "gw", defaultModel: "deepseek-flash" }),
		);
		writeFileSync(
			join(dir, "models.json"),
			JSON.stringify({ providers: { gw: baseUrl ? { baseUrl, apiKey: "sk-test" } : {} } }),
		);
		return dir;
	};
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	it("已设 env 优先，不覆盖", () => {
		const agentDir = makeAgentDir("https://gw.example/v1");
		const out = resolveAnthropicEnv({}, { env: { ANTHROPIC_BASE_URL: "https://keep" }, agentDir });
		expect(out.ANTHROPIC_BASE_URL).toBeUndefined();
		expect(out.ANTHROPIC_AUTH_TOKEN).toBe("sk-test");
	});

	it("项目配置 workers.claude 直接生效且优先于 pi 派生", () => {
		const agentDir = makeAgentDir("https://gw.example/v1");
		const out = resolveAnthropicEnv(
			{ workers: { claude: { base_url: "https://proj/anthropic", auth_token: "sk-proj", model: "m1" } } },
			{ agentDir, env: {} },
		);
		expect(out).toEqual({
			ANTHROPIC_BASE_URL: "https://proj/anthropic",
			ANTHROPIC_AUTH_TOKEN: "sk-proj",
			ANTHROPIC_MODEL: "m1",
			ANTHROPIC_SMALL_FAST_MODEL: "m1",
		});
	});

	it("pi 默认 provider 派生：/v1 → /anthropic 网关约定", () => {
		const agentDir = makeAgentDir("https://gw.example/v1/");
		const out = resolveAnthropicEnv({}, { agentDir, env: {} });
		expect(out.ANTHROPIC_BASE_URL).toBe("https://gw.example/anthropic");
		expect(out.ANTHROPIC_AUTH_TOKEN).toBe("sk-test");
		expect(out.ANTHROPIC_MODEL).toBe("deepseek-flash");
		expect(out.ANTHROPIC_SMALL_FAST_MODEL).toBe("deepseek-flash");
	});

	it("baseUrl 非 /v1 网关形态不猜", () => {
		const agentDir = makeAgentDir("https://api.openai.com");
		expect(resolveAnthropicEnv({}, { agentDir })).toEqual({});
	});

	it("pi 配置缺失时回落空对象", () => {
		const dir = mkdtempSync(join(tmpdir(), "ncode-cred-empty-"));
		dirs.push(dir);
		expect(resolveAnthropicEnv({}, { agentDir: dir })).toEqual({});
	});
});
