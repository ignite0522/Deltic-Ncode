/**
 * ocr：图片/验证码文字识别。默认 vision（模型原生识图）；显式指定时走本地引擎
 * （ddddocr 验证码，tesseract 通用文字）。
 * 输入三选一：本地 path / 远程 url / base64；URL 走当前 pivot 隧道与全局代理。
 * 依赖镜像内 python3 + ddddocr/pytesseract/Pillow；Kali 镜像已内置。
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { Type } from "@sinclair/typebox";
import type { ToolDefinition } from "../pi-types.ts";
import { findPython3 } from "./pivot.ts";
import { proxiedFetch } from "./socks5.ts";
import { resolveProxy } from "./tunnel-state.ts";

const MAX_IMAGE = 20 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

const OcrParams = Type.Object({
	path: Type.Optional(Type.String({ description: "本地图片路径（与 url/base64 三选一）" })),
	url: Type.Optional(Type.String({ description: "图片 URL（与 path/base64 三选一），内网自动走 pivot 隧道" })),
	base64: Type.Optional(Type.String({ description: "图片 base64（可带 data:image/...;base64, 前缀）" })),
	engine: Type.Optional(
		Type.Union([Type.Literal("auto"), Type.Literal("vision"), Type.Literal("ddddocr"), Type.Literal("tesseract")], {
			description:
				"识别引擎，默认 auto：当前模型支持视觉时返回原图由模型识图；显式 vision=强制原图；ddddocr/tesseract=强制本地",
		}),
	),
	lang: Type.Optional(Type.String({ description: "tesseract 语言，默认 eng；中文用 chi_sim+eng" })),
	socks: Type.Optional(
		Type.String({ description: "SOCKS5 127.0.0.1:port（pivot 隧道）；缺省内网目标自动走当前隧道" }),
	),
	timeout_ms: Type.Optional(Type.Number({ description: "识别超时，默认 30000" })),
});

const OCR_PY = `
import sys, base64, io, json
engine, lang = sys.argv[1], sys.argv[2]
data = base64.b64decode(sys.stdin.read())
out = {"text": "", "engine": ""}
def dddd():
    import ddddocr
    return ddddocr.DdddOcr(show_ad=False).classification(data)
def tess():
    import pytesseract
    from PIL import Image
    return pytesseract.image_to_string(Image.open(io.BytesIO(data)), lang=lang)
if engine in ("auto", "ddddocr"):
    try:
        from PIL import Image
        w, h = Image.open(io.BytesIO(data)).size
        if engine == "auto" and (w > 360 or h > 200):
            raise RuntimeError("not captcha")
        out["text"] = dddd() or ""
        out["engine"] = "ddddocr"
    except Exception:
        if engine == "ddddocr":
            raise
if not out["text"] and engine in ("auto", "tesseract"):
    out["text"] = tess() or ""
    out["engine"] = "tesseract"
print(json.dumps(out, ensure_ascii=False))
`;

const VISION_FALLBACK = "（已附原图，直接识别图片中的文字。）";

function sniffMime(buf: Buffer): string {
	if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50) return "image/png";
	if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
	if (buf.length > 6 && buf.subarray(0, 3).toString("ascii") === "GIF") return "image/gif";
	if (buf.length > 12 && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
	if (buf.length > 2 && buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp";
	if (buf.length > 4 && buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return "image/x-icon";
	return "image/png";
}

function modelSupportsVision(ctx: unknown): boolean {
	const input = (ctx as { model?: { input?: unknown } } | undefined)?.model?.input;
	return Array.isArray(input) && input.includes("image");
}

function runOcr(
	py: string,
	engine: string,
	lang: string,
	image: Buffer,
	timeoutMs: number,
): Promise<{ text: string; engine: string }> {
	return new Promise((resolve, reject) => {
		const proc = spawn(py, ["-c", OCR_PY, engine, lang], { stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
		};
		const timer = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {
				/* already dead */
			}
			finish(() => reject(new Error(`OCR 超时（${timeoutMs}ms）`)));
		}, timeoutMs);
		proc.stdout.on("data", (d: Buffer) => {
			stdout += d.toString("utf8");
		});
		proc.stderr.on("data", (d: Buffer) => {
			stderr += d.toString("utf8");
		});
		proc.on("error", (e: Error) => finish(() => reject(e)));
		proc.on("close", (code) => {
			if (code !== 0) {
				finish(() => reject(new Error(`OCR 进程退出 ${code}${stderr ? `：${stderr.trim().slice(-500)}` : ""}`)));
				return;
			}
			// ddddocr 偶尔在 stdout 打日志：取最后一个可解析的 JSON 行
			const lines = stdout.split(/\r?\n/).filter((l) => l.trim());
			for (let i = lines.length - 1; i >= 0; i--) {
				try {
					const parsed = JSON.parse(lines[i]!) as { text?: unknown; engine?: unknown };
					if (typeof parsed.text === "string") {
						const text = parsed.text;
						finish(() => resolve({ text, engine: String(parsed.engine ?? engine) }));
						return;
					}
				} catch {
					/* not json */
				}
			}
			finish(() => reject(new Error(`OCR 输出无法解析：${stdout.trim().slice(-500) || stderr.trim().slice(-500)}`)));
		});
		proc.stdin.on("error", () => {
			/* 进程提前退出时忽略 EPIPE */
		});
		proc.stdin.end(image.toString("base64"));
	});
}

async function loadImage(params: Record<string, unknown>, proxy: string | undefined): Promise<Buffer> {
	const sources = [params.path, params.url, params.base64].filter((v) => typeof v === "string" && v);
	if (sources.length !== 1) throw new Error("参数错误：path / url / base64 三选一");

	if (params.path) {
		const p = String(params.path);
		if (!existsSync(p)) throw new Error(`文件不存在：${p}`);
		return readFileSync(p);
	}
	if (params.base64) {
		const raw = String(params.base64).replace(/^data:image\/[^;]+;base64,/i, "");
		return Buffer.from(raw, "base64");
	}
	const url = String(params.url);
	const host = new URL(url).hostname;
	const res = await proxiedFetch(
		url,
		{ method: "GET", headers: { "User-Agent": "ncode" } },
		resolveProxy(params.socks ? String(params.socks) : undefined, host, proxy),
	);
	if (res.status >= 400) throw new Error(`图片下载失败：HTTP ${res.status} ${res.statusText}`);
	return Buffer.from(await res.arrayBuffer());
}

export function makeOcrTool(deps: { proxy?: string }): ToolDefinition {
	return {
		name: "ocr",
		label: "图片 OCR",
		description:
			"识别图片/验证码文字。输入 path/url/base64 三选一。" +
			"engine 默认 auto：当前模型支持视觉时返回原图由模型识图（免脚本）；显式 ddddocr/tesseract 时走本地。tesseract 中文用 lang=chi_sim+eng（镜像已装）。url 支持内网目标自动走 pivot 隧道。",
		promptSnippet: "ocr: 图片识别（默认 vision，显式 ddddocr/tesseract 走本地）",
		parameters: OcrParams,
		executionMode: "parallel",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				const image = await loadImage(params, deps.proxy);
				if (image.length === 0) throw new Error("图片为空");
				if (image.length > MAX_IMAGE) throw new Error(`图片过大（${image.length} 字节，上限 ${MAX_IMAGE}）`);
				const engine = String(params.engine ?? "auto");
				if (engine === "vision" || (engine === "auto" && modelSupportsVision(ctx))) {
					return {
						content: [
							{ type: "image", data: image.toString("base64"), mimeType: sniffMime(image) },
							{ type: "text", text: VISION_FALLBACK },
						],
						details: { engine: "vision", bytes: image.length },
						structuredContent: { engine: "vision" },
					};
				}
				const py = findPython3();
				if (!py) throw new Error("未找到 Python 3（可用 NCODE_PYTHON 指定路径）");
				const lang = String(params.lang ?? "eng");
				const timeoutMs = Math.min(Math.max(Number(params.timeout_ms ?? DEFAULT_TIMEOUT_MS), 1000), 120_000);
				const result = await runOcr(py, engine, lang, image, timeoutMs);
				const text = result.text.trim();
				return {
					content: [
						{
							type: "text",
							text: text
								? `OCR（${result.engine}）：\n${text}`
								: `OCR 未识别出文字（engine=${result.engine}）；先换更清晰的图重试，仍无文字时显式 engine=ddddocr/tesseract 重试。`,
						},
					],
					details: { engine: result.engine, chars: text.length },
					structuredContent: { text, engine: result.engine },
				};
			} catch (e) {
				const msg = (e as Error).message;
				const hint = /No module named|ModuleNotFoundError/.test(msg)
					? modelSupportsVision(ctx)
						? "；本地 OCR 依赖未就绪，改用默认 engine=auto（模型识图）。"
						: "；本地 OCR 依赖未就绪（需要 python3 + ddddocr/pytesseract/Pillow）。"
					: "";
				return {
					content: [{ type: "text", text: `OCR 失败：${msg}${hint}` }],
					details: {},
					isError: true,
				};
			}
		},
	};
}
