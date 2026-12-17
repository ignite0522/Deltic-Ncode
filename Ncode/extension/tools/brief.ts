/**
 * brief：每资产测试过程文档（ncode-briefs/asset-<id>.md）。
 * db 只管总体进度（状态机/事实/凭证）；过程细节（尝试、观测、经验、失败尝试）落 brief，
 * worker 用 brief_write 追加——超时被 kill 已写部分仍在，重派 worker 用 brief_read 通读接续。
 * 一资产一 brief；worker 只能读写当前 running 任务资产。
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { projectDir } from "../config.ts";
import type { ToolDefinition } from "../pi-types.ts";
import type { Store } from "../store.ts";
import { isWorkerMode, resolveWorkerAsset, workerId } from "../worker-scope.ts";

export const BRIEF_DIR = "ncode-briefs";

/** 跨进程写锁 + 原子发布：O_EXCL 锁文件（>10s 视为陈旧可回收），tmp 写完 rename 原子替换。
 *  拿锁最坏忙等 5×50ms——超时降级为无锁原子写：最坏丢一次并发追加，不阻塞 worker。 */
function withBriefLock<T>(path: string, fn: () => T): T {
	mkdirSync(dirname(path), { recursive: true });
	const lock = `${path}.lock`;
	let fd: number | null = null;
	for (let i = 0; i < 5 && fd === null; i++) {
		try {
			fd = openSync(lock, "wx");
		} catch {
			try {
				if (Date.now() - statSync(lock).mtimeMs > 10_000) unlinkSync(lock);
			} catch {
				/* 锁已被他人清理 */
			}
			const end = Date.now() + 50;
			while (Date.now() < end) {
				/* 同步工具上下文无可 await，50ms 忙等上限 */
			}
		}
	}
	try {
		return fn();
	} finally {
		if (fd !== null) {
			closeSync(fd);
			try {
				unlinkSync(lock);
			} catch {
				/* ignore */
			}
		}
	}
}

function atomicWrite(path: string, content: string): void {
	const tmp = `${path}.tmp.${process.pid}`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, path);
}

export function briefPath(cwd: string, assetId: number): string {
	return join(cwd, BRIEF_DIR, `asset-${assetId}.md`);
}

/** 读单份 brief（供 spawn 提示词注入与 worker 工具用）；无则 null */
export function readBriefText(cwd: string, assetId: number): string | null {
	try {
		return readFileSync(briefPath(cwd, assetId), "utf8");
	} catch {
		return null;
	}
}

/** 追加一段到 brief（主代理派发时写教练指令用；不覆盖已有过程） */
export function appendBriefText(cwd: string, assetId: number, content: string): void {
	const entry = `${content.trim()}\n`;
	const path = briefPath(cwd, assetId);
	withBriefLock(path, () => {
		const prev = readBriefText(cwd, assetId) ?? "";
		atomicWrite(path, `${prev}${prev && !prev.endsWith("\n") ? "\n" : ""}${entry}`);
	});
}

/** 列出全部 brief：路径 + 大小 + 首个标题行 */
export function listBriefs(cwd: string): { file: string; asset_id: number; bytes: number; title: string }[] {
	const dir = join(cwd, BRIEF_DIR);
	if (!existsSync(dir)) return [];
	const out: { file: string; asset_id: number; bytes: number; title: string }[] = [];
	for (const name of readdirSync(dir)) {
		const m = /^asset-(\d+)\.md$/.exec(name);
		if (!m) continue;
		try {
			const text = readFileSync(join(dir, name), "utf8");
			const title = (/^#\s*(.+)$/m.exec(text)?.[1] ?? "").slice(0, 80);
			out.push({ file: `${BRIEF_DIR}/${name}`, asset_id: Number(m[1]), bytes: Buffer.byteLength(text), title });
		} catch {
			/* 跳过不可读 */
		}
	}
	return out;
}

export function makeBriefTools(deps: { store: Store }): ToolDefinition[] {
	return [
		{
			name: "brief_write",
			label: "写测试过程",
			description:
				"把本资产的测试过程追加/重写到 ncode-briefs/asset-<id>.md（每资产一份，跨 worker 传承）。" +
				"重要节点即写：发现、验证、失败尝试、换向、结论——超时被 kill 已写的部分仍在，下一个 worker 靠它接续。",
			promptSnippet: "brief_write: 测试过程落盘（追加/重写）",
			parameters: Type.Object({
				asset_id: Type.Number({ description: "资产 id（worker 只能写当前任务资产）" }),
				content: Type.String({ description: "过程内容（markdown 片段，含结论与证据引用）" }),
				mode: Type.Optional(
					Type.Union([Type.Literal("append"), Type.Literal("replace")], {
						description: "默认 append；replace 整篇重写",
					}),
				),
			}),
			async execute(_id, params) {
				const assetId = Number(params.asset_id);
				if (!Number.isInteger(assetId) || assetId <= 0)
					return { content: [{ type: "text", text: "asset_id 无效" }], details: {}, isError: true };
				if (isWorkerMode()) {
					const scope = resolveWorkerAsset(deps.store, assetId);
					if (scope.error) {
						return { content: [{ type: "text", text: scope.error }], details: {}, isError: true };
					}
				}
				const content = String(params.content ?? "").trim();
				if (!content) return { content: [{ type: "text", text: "content 为空" }], details: {}, isError: true };
				const path = briefPath(projectDir(), assetId);
				mkdirSync(join(projectDir(), BRIEF_DIR), { recursive: true });
				let entry: string;
				if (params.mode === "replace") {
					entry = `${content}\n`;
					withBriefLock(path, () => atomicWrite(path, entry));
				} else {
					// append 带作者戳：同资产多 worker 并行时区分谁写的（replace 是整篇重写不加）
					const wid = workerId();
					const stamp = new Date().toTimeString().slice(0, 5);
					const who = wid ? `worker ${wid}` : "main";
					entry = `**[${who} ${stamp}]**\n${content}\n`;
					withBriefLock(path, () => {
						const prev = readBriefText(projectDir(), assetId) ?? "";
						atomicWrite(path, `${prev}${prev && !prev.endsWith("\n") ? "\n" : ""}${entry}`);
					});
				}
				return {
					content: [
						{
							type: "text",
							text: `已写入 ${BRIEF_DIR}/asset-${assetId}.md（${Buffer.byteLength(entry)} 字节，mode=${params.mode ?? "append"}）`,
						},
					],
					details: { path: `${BRIEF_DIR}/asset-${assetId}.md` },
				};
			},
		},
		{
			name: "brief_read",
			label: "读测试过程",
			description:
				"读 ncode-briefs/ 下的测试过程文档。传 asset_id（逗号分隔）读指定资产全文；不传则列出全部 brief（标题+大小）——开工先读自己资产的，可参考其他资产的思路。",
			promptSnippet: "brief_read: 读测试过程 brief（经验/失败尝试传承）",
			parameters: Type.Object({
				asset_id: Type.Optional(Type.String({ description: "资产 id，逗号分隔；缺省列出全部" })),
				max_chars: Type.Optional(Type.Number({ description: "单份最多返回字符，默认 16000" })),
			}),
			async execute(_id, params) {
				const maxChars = Number(params.max_chars ?? 16_000);
				const wanted = String(params.asset_id ?? "")
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
					.map(Number)
					.filter((n) => Number.isInteger(n) && n > 0);
				if (isWorkerMode()) {
					const scope = resolveWorkerAsset(deps.store, wanted.length === 1 ? wanted[0] : undefined);
					if (scope.error) {
						return { content: [{ type: "text", text: scope.error }], details: {}, isError: true };
					}
					if (wanted.length > 1) {
						return {
							content: [{ type: "text", text: "worker 一次只能读当前任务资产的 brief" }],
							details: {},
							isError: true,
						};
					}
					if (wanted.length === 0 && scope.assetId) wanted.push(scope.assetId);
				}
				if (wanted.length === 0) {
					const all = listBriefs(projectDir());
					const text =
						all.map((b) => `${b.file}（${b.bytes}B）${b.title ? ` — ${b.title}` : ""}`).join("\n") ||
						"暂无 brief（ncode-briefs/ 为空）";
					return { content: [{ type: "text", text }], details: all, structuredContent: all };
				}
				const parts: string[] = [];
				for (const id of wanted) {
					const text = readBriefText(projectDir(), id);
					parts.push(
						text === null
							? `asset-${id}：无 brief`
							: `===== asset-${id} =====\n${text.length > maxChars ? `${text.slice(0, maxChars)}\n...[截断，共 ${text.length} 字符]` : text}`,
					);
				}
				return { content: [{ type: "text", text: parts.join("\n\n") }], details: { requested: wanted } };
			},
		},
	];
}
