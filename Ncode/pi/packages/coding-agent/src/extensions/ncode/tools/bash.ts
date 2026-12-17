/**
 * 同名覆盖内置 bash：默认超时防挂死 + 可选代理 env 注入 + 中文渗透向描述。
 * 复用 pi 内置 createBashToolDefinition（进程树 kill、输出截断、temp 落盘全保留），
 * 仅包装 execute 做参数改写；范围门禁由 gate.ts 按 toolName=bash 拦截，不受覆盖影响。
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type BashSpawnContext, createBashToolDefinition } from "../../../core/tools/bash.ts";
import type { ToolDefinition } from "../pi-types.ts";
import { isWorkerMode } from "../worker-scope.ts";

const DB_ACCESS_RE = /ncode\.db(?:[-.]|\b)/i;
const WORKER_PI_RE = /(^|[;&|()\n]|\s)(?:[^\s"'`]*[/\\])?pi(?:\.exe)?(?=\s|$)/i;

function blocked(text: string): {
	content: { type: "text"; text: string }[];
	details: { blocked: boolean };
	isError: true;
} {
	return { content: [{ type: "text", text }], details: { blocked: true }, isError: true };
}

export interface NcodeBashDeps {
	defaultTimeoutS?: number;
	maxTimeoutS?: number;
	proxy?: string;
	/** 显式 shell 路径；缺省读 ~/.pi/agent/settings.json 的 shellPath */
	shellPath?: string;
}

function resolveShellPath(explicit?: string): string | undefined {
	if (explicit) return explicit;
	try {
		const p = join(homedir(), ".pi", "agent", "settings.json");
		if (existsSync(p)) {
			const s = JSON.parse(readFileSync(p, "utf8")) as { shellPath?: string };
			return s.shellPath;
		}
	} catch {
		/* settings 不可读则走默认解析 */
	}
	return undefined;
}

export function makeNcodeBashTool(deps: NcodeBashDeps = {}): ToolDefinition {
	const defaultTimeoutS = deps.defaultTimeoutS ?? 300;
	const maxTimeoutS = deps.maxTimeoutS ?? 3600;
	const base = createBashToolDefinition(process.cwd(), {
		shellPath: resolveShellPath(deps.shellPath),
		spawnHook: (ctx: BashSpawnContext) => {
			if (!deps.proxy) return ctx;
			return {
				...ctx,
				env: {
					...ctx.env,
					HTTP_PROXY: deps.proxy,
					HTTPS_PROXY: deps.proxy,
					http_proxy: deps.proxy,
					https_proxy: deps.proxy,
				},
			};
		},
	});
	const baseExec = base.execute.bind(base) as (
		id: string,
		params: unknown,
		signal?: AbortSignal,
		onUpdate?: unknown,
		ctx?: unknown,
	) => Promise<unknown>;
	const def = {
		...base,
		label: "bash (ncode)",
		description:
			`在项目目录执行 shell 命令并返回 stdout/stderr（截断至最后 2000 行/50KB，全量输出落临时文件）。` +
			`默认超时 ${defaultTimeoutS} 秒、上限 ${maxTimeoutS} 秒，长任务请分段；` +
			`访问测试目标默认用内生工具（http/dirscan）；内生工具不支持的操作再用 bash。bash 用于本地文件与文本处理。`,
		async execute(toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) {
			const p = params as { command: string; timeout?: number };
			const command = String(p.command ?? "");
			if (DB_ACCESS_RE.test(command)) {
				return blocked(
					"禁止直接读写 ncode.db：资产清单用 assets_query / worker_tasks；进度用 findings/creds 工具。",
				);
			}
			if (isWorkerMode()) {
				if (WORKER_PI_RE.test(command)) {
					return blocked("worker 禁止启动 pi/pi.exe（不得自派子代理）；需要更多并发只能由主代理创建 worker。");
				}
			}
			const requested = p.timeout ?? defaultTimeoutS;
			const timeout = Math.min(Math.max(Math.floor(requested), 1), maxTimeoutS);
			return baseExec(toolCallId, { command: p.command, timeout }, signal, onUpdate, ctx);
		},
	};
	return def as unknown as ToolDefinition;
}
