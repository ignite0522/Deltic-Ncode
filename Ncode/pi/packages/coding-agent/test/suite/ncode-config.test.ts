import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, projectConfigPath } from "../../src/extensions/ncode/config.ts";

describe("ncode 项目级配置", () => {
	const dirs: string[] = [];
	const make = (): string => {
		const dir = mkdtempSync(join(tmpdir(), "ncode-config-"));
		dirs.push(dir);
		return dir;
	};
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	it("路径在项目根、与 scope.json 同目录", () => {
		expect(projectConfigPath("/proj")).toBe(join("/proj", "ncode.config.json"));
	});

	it("无配置文件时返回空对象", () => {
		expect(loadConfig(make())).toEqual({});
	});

	it("读取项目 ncode.config.json", () => {
		const dir = make();
		writeFileSync(
			join(dir, "ncode.config.json"),
			JSON.stringify({ apis: { hunter: { key: "k" } }, proxy: "http://127.0.0.1:8080" }),
		);
		const c = loadConfig(dir);
		expect(c.apis?.hunter?.key).toBe("k");
		expect(c.proxy).toBe("http://127.0.0.1:8080");
	});

	it("坏 JSON 按无配置处理不抛异常", () => {
		const dir = make();
		writeFileSync(join(dir, "ncode.config.json"), "{broken");
		expect(loadConfig(dir)).toEqual({});
	});
});
