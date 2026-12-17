import { isImageLine } from "../terminal-image.ts";
import type { Component } from "../tui.ts";
import { applyBackgroundToLine } from "../utils.ts";

/**
 * Wrap a component and paint a background color across every rendered line,
 * padding short lines to the viewport width. Image lines are passed through untouched.
 */
export class BackgroundFill implements Component {
	private readonly inner: Component;
	private readonly bgFn: (text: string) => string;

	constructor(inner: Component, bgFn: (text: string) => string) {
		this.inner = inner;
		this.bgFn = bgFn;
	}

	render(width: number): string[] {
		return this.inner
			.render(width)
			.map((line) => (isImageLine(line) ? line : applyBackgroundToLine(line, width, this.bgFn)));
	}

	invalidate(): void {
		this.inner.invalidate();
	}
}
