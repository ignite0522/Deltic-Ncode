import { describe, expect, it } from "vitest";
import { makeOcrTool } from "../src/extensions/ncode/tools/ocr.ts";

// 1x1 PNG
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const VISION_CTX = { model: { id: "deepseek-flash", input: ["text", "image"] } };
const TEXT_CTX = { model: { id: "deepseek-v4-pro", input: ["text"] } };

describe("ocr vision routing", () => {
	it("engine=vision attaches the image block regardless of model", async () => {
		const tool = makeOcrTool({});
		const result = await tool.execute("t1", { base64: PNG_B64, engine: "vision" }, undefined, undefined, TEXT_CTX);
		expect(result.content[0]).toMatchObject({ type: "image", mimeType: "image/png" });
		expect(result.content[1]).toMatchObject({ type: "text" });
	});

	it("engine=auto prefers vision when the model supports images", async () => {
		const tool = makeOcrTool({});
		const result = await tool.execute("t2", { base64: PNG_B64 }, undefined, undefined, VISION_CTX);
		expect(result.content[0]).toMatchObject({ type: "image" });
	});

	it("engine=auto falls back to local engines when the model has no vision", async () => {
		const tool = makeOcrTool({});
		const result = await tool.execute("t3", { base64: PNG_B64 }, undefined, undefined, TEXT_CTX);
		// No ddddocr/tesseract on the test machine, so the local path errors out —
		// what matters is that it did NOT return an image block.
		expect(result.content[0].type).not.toBe("image");
	});
});
