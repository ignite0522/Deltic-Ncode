import { describe, expect, it } from "vitest";
import { checkTarget, cidrMatch, ipToUint32, isPrivateIpv4 } from "../../src/extensions/ncode/scope.ts";

const scope = { allowed_domains: ["ncode-lab"], allowed_cidrs: ["10.0.0.0/8"], blocked: ["203.0.113.0/24"] };

describe("ncode scope 校验", () => {
	it("dotted 基线：blocked CIDR deny / 范围外 confirm / allowed_cidrs 放行", async () => {
		expect((await checkTarget("203.0.113.10", scope)).action).toBe("deny");
		expect((await checkTarget("198.51.100.7", scope)).action).toBe("confirm");
		expect((await checkTarget("10.1.2.3", scope)).action).toBe("allow");
		expect((await checkTarget("ncode-lab", scope)).action).toBe("allow");
	});

	it("v4-mapped IPv6 归一化：dotted 尾 / 压缩十六进制 / 带括号全部还原成 IP 判定", async () => {
		expect((await checkTarget("::ffff:203.0.113.10", scope)).action).toBe("deny");
		expect((await checkTarget("::ffff:cb00:710a", scope)).action).toBe("deny");
		expect((await checkTarget("[::ffff:cb00:710a]", scope)).action).toBe("deny");
		expect((await checkTarget("[::ffff:10.1.2.3]", scope)).action).toBe("allow");
	});

	it("CIDR/整数工具函数", () => {
		expect(ipToUint32("203.0.113.10")).toBe(0xcb00710a >>> 0);
		expect(cidrMatch("203.0.113.200", "203.0.113.0/24")).toBe(true);
		expect(cidrMatch("203.0.114.1", "203.0.113.0/24")).toBe(false);
		expect(isPrivateIpv4("127.0.0.1")).toBe(true);
		expect(isPrivateIpv4("8.8.8.8")).toBe(false);
	});
});
