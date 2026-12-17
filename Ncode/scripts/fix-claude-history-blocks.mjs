#!/usr/bin/env node
/**
 * 修复 Claude Code 会话记录中 Anthropic 端点不认的内容块。
 *
 * 背景：Z.ai(GLM) 等服务端 MCP 内置工具会把 `mcp_tool_use` / `mcp_tool_result`
 * 写进 Claude Code 的会话 JSONL。官方 Anthropic 端点接受这两种块，DeepSeek 的
 * /anthropic 兼容端点不接受（422 unknown variant `mcp_tool_use`），且历史里只要
 * 留有一对，之后每一轮请求都会原样重放、整段会话永久卡住。
 *
 * 做法：把不支持的块就地改写成等价的 text 块（内容不丢：MCP 内置工具本身在
 * 同一消息里已有 text 渲染），其余行逐字节保留；写入前自动备份。
 *
 * 用法：
 *   node scripts/fix-claude-history-blocks.mjs --session 76d97ed7-xxxx     # 预演
 *   node scripts/fix-claude-history-blocks.mjs --file  <path.jsonl> --write
 * 选项：
 *   --write      真正写回（缺省只预演）
 *   --json       以 JSON 输出结果
 *   (会话按 id 查找时扫描 ~/.claude/projects/*\/<id>.jsonl)
 *
 * 幂等：修好后再跑一次会报告“没有需要修复的块”。
 */

import { copyFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Anthropic 兼容端点明确接受的内容块类型（不含 mcp_*）。 */
const SUPPORTED = new Set([
	"text",
	"image",
	"document",
	"thinking",
	"server_tool_use",
	"tool_use",
	"tool_result",
	"web_search_tool_result",
	"web_fetch_tool_result",
	"tool_addition",
	"tool_removal",
]);

function parseArgs(argv) {
	const out = { write: false, json: false, file: undefined, session: undefined };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--write") out.write = true;
		else if (a === "--json") out.json = true;
		else if (a === "--file") out.file = argv[++i];
		else if (a === "--session") out.session = argv[++i];
		else if (a === "-h" || a === "--help") out.help = true;
		else throw new Error(`未知参数：${a}`);
	}
	return out;
}

function findSessionFile(sessionId) {
	const projects = join(homedir(), ".claude", "projects");
	if (!existsSync(projects)) throw new Error(`找不到 ${projects}`);
	const hits = [];
	for (const dir of readdirSync(projects)) {
		const p = join(projects, dir, `${sessionId}.jsonl`);
		if (existsSync(p)) hits.push(p);
	}
	if (hits.length === 0) throw new Error(`找不到会话 ${sessionId}（~/.claude/projects/*/${sessionId}.jsonl）`);
	if (hits.length > 1) throw new Error(`会话 ${sessionId} 命中多个文件：\n${hits.join("\n")}`);
	return hits[0];
}

/** tool 结果内容（字符串或块数组）转成一行文本。 */
function contentText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return content === undefined || content === null ? "" : JSON.stringify(content);
	return content
		.map((part) => {
			if (typeof part === "string") return part;
			if (part && typeof part === "object") {
				if (typeof part.text === "string") return part.text;
				return JSON.stringify(part);
			}
			return String(part);
		})
		.join("\n");
}

/** 不支持的块 → 等价 text 块。 */
function toTextBlock(block) {
	if (block.type === "mcp_tool_use") {
		const where = [block.server_name, block.name].filter(Boolean).join("/") || "mcp";
		return { type: "text", text: `[mcp_tool_use] ${where} input=${JSON.stringify(block.input ?? {})}` };
	}
	if (block.type === "mcp_tool_result") {
		const flag = block.is_error ? " (error)" : "";
		return { type: "text", text: `[mcp_tool_result]${flag} ${contentText(block.content)}`.trimEnd() };
	}
	return { type: "text", text: `[${block.type}] ${JSON.stringify(block)}` };
}

function rewriteLine(line) {
	if (!line.includes('"type":"mcp_') && !line.includes("mcp_tool")) return undefined;
	let record;
	try {
		record = JSON.parse(line);
	} catch {
		return undefined; // 坏行不碰，交给调用方报告
	}
	const content = record?.message?.content;
	if (!Array.isArray(content)) return undefined;
	const replaced = [];
	const next = content.map((block) => {
		if (!block || typeof block !== "object" || typeof block.type !== "string") return block;
		if (SUPPORTED.has(block.type)) return block;
		replaced.push({ from: block.type, to: "text", preview: toTextBlock(block).text.slice(0, 160) });
		return toTextBlock(block);
	});
	if (replaced.length === 0) return undefined;
	record.message.content = next;
	return { record, replaced };
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	if (args.help || (!args.file && !args.session)) {
		console.log("用法：node scripts/fix-claude-history-blocks.mjs (--session <id> | --file <jsonl>) [--write] [--json]");
		process.exit(args.help ? 0 : 2);
	}
	const file = resolve(args.file ?? findSessionFile(args.session));
	if (!existsSync(file)) throw new Error(`文件不存在：${file}`);

	const raw = readFileSync(file, "utf8");
	const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
	const body = bom ? raw.slice(1) : raw;
	const hadFinalNewline = body.endsWith("\n");
	const lines = body.split("\n");
	if (hadFinalNewline) lines.pop();

	const out = [];
	const changes = [];
	let badJson = 0;
	lines.forEach((line, index) => {
		if (line.trim() === "") {
			out.push(line);
			return;
		}
		try {
			JSON.parse(line);
		} catch {
			badJson++;
		}
		const hit = rewriteLine(line);
		if (!hit) {
			out.push(line);
			return;
		}
		out.push(JSON.stringify(hit.record));
		changes.push({
			line: index + 1,
			uuid: hit.record.uuid,
			role: hit.record?.message?.role,
			blocks: hit.replaced,
		});
	});

	const summary = {
		file,
		bytes: Buffer.byteLength(raw),
		lines: lines.length,
		badJson,
		changedLines: changes.length,
		changedBlocks: changes.reduce((n, c) => n + c.blocks.length, 0),
		changes,
		wrote: false,
		backup: undefined,
	};

	if (changes.length > 0 && args.write) {
		const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
		const backup = `${file}.bak-${stamp}`;
		copyFileSync(file, backup);
		const text = bom + out.join("\n") + (hadFinalNewline ? "\n" : "");
		writeFileSync(file, text, "utf8");
		// 写后校验：逐行仍是合法 JSON，且不再含不支持的块
		const verify = readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
		let broken = 0;
		let remaining = 0;
		for (const l of verify) {
			let rec;
			try {
				rec = JSON.parse(l);
			} catch {
				broken++;
				continue;
			}
			const c = rec?.message?.content;
			if (Array.isArray(c)) remaining += c.filter((b) => b && typeof b.type === "string" && !SUPPORTED.has(b.type)).length;
		}
		summary.wrote = true;
		summary.backup = backup;
		summary.verify = { lines: verify.length, brokenJson: broken, unsupportedBlocks: remaining };
		if (broken > 0 || remaining > 0) {
			console.error("写后校验未通过，已保留备份：", backup);
			process.exitCode = 1;
		}
	}

	if (args.json) {
		console.log(JSON.stringify(summary, null, 2));
	} else {
		console.log(`文件：${summary.file}（${summary.bytes} 字节，${summary.lines} 行）`);
		if (badJson) console.log(`⚠ 有 ${badJson} 行不是合法 JSON（未改动）`);
		if (summary.changedLines === 0) {
			console.log("没有需要修复的块。");
		} else {
			console.log(`待改写：${summary.changedLines} 行 / ${summary.changedBlocks} 个块`);
			for (const c of summary.changes) {
				for (const b of c.blocks) console.log(`  L${c.line} ${b.from} → ${b.to}：${b.preview}`);
			}
			if (summary.wrote) {
				console.log(`已写回；备份：${summary.backup}`);
				if (summary.verify) {
					console.log(
						`校验：${summary.verify.lines} 行，坏 JSON ${summary.verify.brokenJson}，残留不支持块 ${summary.verify.unsupportedBlocks}`,
					);
				}
			} else {
				console.log("（预演：加 --write 才写回）");
			}
		}
	}
}

try {
	main();
} catch (e) {
	console.error(`错误：${e.message}`);
	process.exitCode = 1;
}
