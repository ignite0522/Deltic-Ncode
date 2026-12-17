import { type Component, parseColor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";

export interface WelcomeOverlayData {
	version: string;
	model: string;
	provider: string;
	contextFiles: number;
	extensions: number;
	skills: number;
	prompts: number;
	countdown: number;
}

const LOGO = [
	"█   █ █████ █████ ████  █████",
	"██  █ █     █   █ █   █ █    ",
	"██  █ █     █   █ █   █ █    ",
	"█ █ █ █     █   █ █   █ ████ ",
	"█  ██ █     █   █ █   █ █    ",
	"█  ██ █     █   █ █   █ █    ",
	"█   █ █████ █████ ████  █████",
];

function lerpHex(a: string, b: string, t: number): string {
	const pa = parseHex(a);
	const pb = parseHex(b);
	const mix = pa.map((value, i) => Math.round(value + (pb[i]! - value) * t));
	return `#${mix.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

/** Ncode brand gradient: cyan → sky → indigo (same stops as assets/logo.svg). */
function brandColor(t: number): string {
	if (t <= 0.5) return lerpHex("#67e8f9", "#38bdf8", t / 0.5);
	return lerpHex("#38bdf8", "#818cf8", (t - 0.5) / 0.5);
}

function parseHex(hex: string): [number, number, number] {
	return [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
}

function padLine(text: string, width: number): string {
	const pad = Math.max(0, width - visibleWidth(text));
	return text + " ".repeat(pad);
}

function centerLine(text: string, width: number): string {
	const pad = Math.max(0, width - visibleWidth(text));
	const left = Math.floor(pad / 2);
	return " ".repeat(left) + text + " ".repeat(pad - left);
}

/** Centered startup card: big logo on the left, tips and loaded counts on the right. */
export class WelcomeOverlay implements Component {
	private readonly data: WelcomeOverlayData;
	private countdown: number;

	constructor(data: WelcomeOverlayData) {
		this.data = data;
		this.countdown = data.countdown;
	}

	setCountdown(seconds: number): void {
		this.countdown = seconds;
	}

	invalidate(): void {}

	private divider(width: number): string {
		return theme.fg("dim", "─".repeat(width));
	}

	private leftColumn(width: number): string[] {
		const lines: string[] = [];
		lines.push(centerLine(theme.bold(theme.fg("accent", "Welcome back!")), width));
		lines.push("");
		LOGO.forEach((row, index) => {
			const color = brandColor(index / Math.max(1, LOGO.length - 1));
			const painted = theme.style(row, { fg: parseColor(color), bold: true });
			lines.push(centerLine(truncateToWidth(painted, width, ""), width));
		});
		lines.push("");
		lines.push(centerLine(theme.bold(this.data.model), width));
		lines.push(centerLine(theme.fg("muted", this.data.provider), width));
		return lines;
	}

	private rightColumn(width: number): string[] {
		const lines: string[] = [];
		const item = (mark: string, label: string) => `  ${theme.fg("accent", mark)} ${theme.fg("muted", label)}`;
		lines.push(theme.bold(theme.fg("warning", "Tips")));
		lines.push(item("?", "keyboard shortcuts"));
		lines.push(item("/", "commands"));
		lines.push(item("!", "run bash"));
		lines.push(this.divider(width));
		lines.push(theme.bold(theme.fg("success", "Loaded")));
		const loaded: Array<[string, number]> = [
			["context file", this.data.contextFiles],
			["extension", this.data.extensions],
			["skill", this.data.skills],
			["prompt template", this.data.prompts],
		];
		for (const [label, count] of loaded) {
			const plural = count === 1 ? "" : "s";
			lines.push(`  ${theme.fg("success", "✓")} ${theme.fg("muted", `${count} ${label}${plural}`)}`);
		}
		return lines;
	}

	render(width: number): string[] {
		const total = Math.max(40, Math.floor(width));
		const inner = total - 2;
		const leftWidth = Math.min(30, Math.max(16, inner - 20));
		const gap = 1;
		const rightWidth = Math.max(10, inner - leftWidth - gap);
		const left = this.leftColumn(leftWidth);
		const right = this.rightColumn(rightWidth);
		const rows = Math.max(left.length, right.length) + 1;
		while (left.length < rows) left.push(" ".repeat(leftWidth));
		while (right.length < rows) right.push(" ".repeat(rightWidth));

		const topTitle = ` ${theme.bold("Ncode")} ${theme.fg("muted", `v${this.data.version}`)} `;
		const topFill = Math.max(0, inner - visibleWidth(topTitle) - 1);
		const lines: string[] = [
			`${theme.fg("borderAccent", "╭─")}${topTitle}${theme.fg("borderAccent", `${"─".repeat(topFill)}╮`)}`,
		];
		for (let i = 0; i < rows; i++) {
			const leftText = padLine(left[i] ?? "", leftWidth);
			const rightText = padLine(right[i] ?? "", rightWidth);
			lines.push(
				`${theme.fg("borderAccent", "│")}${leftText}${" ".repeat(gap)}${rightText}${theme.fg("borderAccent", "│")}`,
			);
		}
		const bottomTitle = ` Press any key to continue (${this.countdown}s) `;
		const bottomFill = Math.max(0, inner - visibleWidth(bottomTitle) - 1);
		lines.push(
			`${theme.fg("borderAccent", "╰─")}${theme.fg("dim", bottomTitle)}${theme.fg("borderAccent", `${"─".repeat(bottomFill)}╯`)}`,
		);
		return lines.map((line) => padLine(line, total));
	}
}
