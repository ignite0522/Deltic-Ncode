import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cidrMatch, domainMatch, checkCidr, checkIp, checkTarget, timeWindowError } from "../extension/scope.ts";

test("cidrMatch", () => {
	assert.equal(cidrMatch("192.168.1.55", "192.168.1.0/24"), true);
	assert.equal(cidrMatch("192.168.2.55", "192.168.1.0/24"), false);
	assert.equal(cidrMatch("10.0.0.1", "10.0.0.1"), true);
	assert.equal(cidrMatch("203.0.113.5", "203.0.113.0/24"), true);
	assert.equal(cidrMatch("999.1.1.1", "0.0.0.0/0"), false);
});

test("domainMatch", () => {
	assert.equal(domainMatch("www.example.com", "*.example.com"), true);
	assert.equal(domainMatch("example.com", "*.example.com"), true);
	assert.equal(domainMatch("evil-example.com", "*.example.com"), false);
	assert.equal(domainMatch("a.b.example.com", "*.example.com"), true);
	assert.equal(domainMatch("example.com", "example.com"), true);
});

const SCOPE = {
	allowed_domains: ["*.example.com"],
	allowed_cidrs: ["203.0.113.0/24"],
	blocked: ["*.gov.cn"],
	time_window: "2026-01-01/2099-12-31",
};

test("checkIp", async () => {
	assert.equal((await checkIp("203.0.113.9", SCOPE)).action, "allow");
	const v = await checkIp("8.8.8.8", SCOPE);
	assert.equal(v.action, "confirm");
	const d = await checkIp("1.2.3.4", { ...SCOPE, blocked: ["1.2.3.4"] });
	assert.equal(d.action, "deny");
});

test("checkTarget blocked domain", async () => {
	const v = await checkTarget("www.gov.cn", { ...SCOPE, allowed_domains: ["*.gov.cn"] });
	assert.equal(v.action, "deny");
});

test("checkTarget allowed domain (no DNS needed)", async () => {
	const v = await checkTarget("app.example.com", SCOPE);
	assert.equal(v.action, "allow");
});

test("checkTarget unknown host confirms", async () => {
	const v = await checkTarget("nonexistent.invalid", { ...SCOPE, allowed_domains: [], allowed_cidrs: [] });
	assert.equal(v.action, "confirm");
});

test("time window", () => {
	assert.equal(timeWindowError({ time_window: "2020-01-01/2020-12-31" }), "超出授权时间窗 2020-01-01/2020-12-31");
	assert.equal(timeWindowError({ time_window: "2026-01-01/2099-12-31" }), null);
	assert.equal(timeWindowError({}), null);
});

const SHIPPED_SCOPE = JSON.parse(readFileSync(new URL("../bin/scope.json", import.meta.url), "utf8"));

test("私网目标默认 confirm，scope 显式授权后放行", async () => {
	for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.9", "100.64.0.1", "169.254.1.1"]) {
		assert.equal((await checkIp(ip, {})).action, "confirm", ip);
		assert.equal((await checkIp(ip, SHIPPED_SCOPE)).action, "allow", ip);
	}
	assert.equal((await checkIp("8.8.8.8", SHIPPED_SCOPE)).action, "confirm");
	assert.equal(checkCidr("100.64.0.0/24", {}).action, "confirm");
	assert.equal(checkCidr("100.64.0.0/24", SHIPPED_SCOPE).action, "allow");
	assert.equal(checkCidr("203.0.113.0/24", {}).action, "confirm");
});

test("打包 scope.json：通用示例——example 放行、硬底线拒绝", async () => {
	assert.equal((await checkTarget("app.example.com", SHIPPED_SCOPE)).action, "allow");
	assert.equal((await checkTarget("www.gov.cn", SHIPPED_SCOPE)).action, "deny");
});
