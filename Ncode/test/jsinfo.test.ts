/**
 * jsinfo 提取逻辑测试（纯正则，无网络）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { extractJsIntel } from "../extension/tools/jsinfo.ts";

test("extractJsIntel：端点/密钥/source map/域名/绝对 URL 提取", () => {
	const js = `
	fetch("/api/v1/user/info"); var p="/api/v1/admin/login";
	var cfg={apiKey:"AKIAIOSFODNN7EXAMPLE",authToken:"tok_abcdefgh12345678"};
	var t="sk-proj-abcdefghijklmnopqrstuvwx";
	//# sourceMappingURL=app.js.map
	var u="https://api.target.com/v2/data";
	var d="sso.target.com";
	var noise="/static/logo.png";
	`;
	const r = extractJsIntel(js, "https://target.com/static/app.js");
	assert.ok(r.endpoints.includes("/api/v1/user/info"));
	assert.ok(r.endpoints.includes("/api/v1/admin/login"));
	assert.ok(!r.endpoints.some((e) => e.includes("logo.png")), "静态资源不应算端点");
	assert.ok(r.secrets.some((s) => s.includes("AKIA")));
	assert.ok(r.secrets.some((s) => s.includes("sk-proj-")));
	assert.ok(r.secrets.some((s) => s.includes("authToken")));
	assert.deepEqual(r.sourcemaps, ["app.js.map"]);
	assert.ok(r.domains.includes("api.target.com"));
	assert.ok(r.domains.includes("sso.target.com"));
	assert.ok(!r.domains.includes("app.js.map"), "文件名不应算域名");
	assert.ok(r.urls.some((u) => u.startsWith("https://api.target.com")));
	assert.equal(r.isHtml, false);
});

test("extractJsIntel：HTML 返回 script 清单（相对路径基于 baseUrl 解析）", () => {
	const html = `<html><script src="/static/app.js"></script><script src="https://cdn.x.com/b.js?v=2"></script></html>`;
	const h = extractJsIntel(html, "https://target.com/");
	assert.equal(h.isHtml, true);
	assert.deepEqual(h.scripts, ["https://target.com/static/app.js", "https://cdn.x.com/b.js?v=2"]);
});
