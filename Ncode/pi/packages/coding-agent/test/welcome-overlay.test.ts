import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { WelcomeOverlay } from "../src/modes/interactive/components/welcome.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const data = {
	version: "1.1.0",
	model: "Opus 5",
	provider: "anthropic",
	contextFiles: 2,
	extensions: 4,
	skills: 3,
	prompts: 1,
	countdown: 30,
};

describe("welcome overlay", () => {
	it("renders a bordered card with logo, tips and loaded counts", () => {
		initTheme("dark");
		const lines = new WelcomeOverlay(data).render(78);
		const text = lines.join("\n");
		expect(text).toContain("Ncode");
		expect(text).toContain("Welcome back!");
		expect(text).toContain("Tips");
		expect(text).toContain("2 context files");
		expect(text).toContain("3 skills");
		expect(text).toContain("Press any key to continue (30s)");
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(78);
	});

	it("updates the countdown", () => {
		initTheme("dark");
		const overlay = new WelcomeOverlay(data);
		overlay.setCountdown(7);
		expect(overlay.render(78).join("\n")).toContain("(7s)");
	});
});
