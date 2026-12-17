/**
 * Ncode — 授权渗透测试扩展（内置）。
 * 工具：http/fofa/hunter/quake/assets/findings/kb；
 * 门禁：tool_call 拦截 + scope.json 校验（fail-closed）+ 审计留痕。
 */

import type { ExtensionFactory, InlineExtension } from "../../core/extensions/types.ts";
import { makeCompactHandler, makeWorkerCompactHandler } from "./compact.ts";
import { loadConfig, projectDir } from "./config.ts";
import { makeGateHandler } from "./gate.ts";
import { makeJobsStatusTool, withAsyncJobs } from "./jobs.ts";
import type { ExtensionAPI, ExtensionContext, ToolDefinition, ToolResultEvent } from "./pi-types.ts";
import { getNcodePrompts } from "./prompt.ts";
import { liveScope } from "./scope.ts";
import { Store, type WorkerTaskWithAsset } from "./store.ts";
import { type AssetsDeps, makeAssetTools } from "./tools/assets.ts";
import { makeNcodeBashTool } from "./tools/bash.ts";
import { makeBriefTools } from "./tools/brief.ts";
import { clockLine, nowHHMM } from "./tools/clock.ts";
import { type CredsDeps, makeCredsTools } from "./tools/creds.ts";
import { makeDbStatusTool } from "./tools/dbstatus.ts";
import { makeDictgenTool } from "./tools/dictgen.ts";
import { type DirscanDeps, makeDirscanTool } from "./tools/dirscan.ts";
import { type FindingsDeps, makeFindingTools } from "./tools/findings.ts";
import { makeFtpTool } from "./tools/ftp.ts";
import { type GhsearchDeps, makeGhsearchTool } from "./tools/ghsearch.ts";
import { type HttpDeps, makeHttpTool } from "./tools/http.ts";
import { makeJsinfoTool } from "./tools/jsinfo.ts";
import { type KbDeps, makeKbTool } from "./tools/kb.ts";
import { makeMysqlTool } from "./tools/mysql.ts";
import { makeOcrTool } from "./tools/ocr.ts";
import { makePivotTool } from "./tools/pivot.ts";
import { makePortscanTool } from "./tools/portscan.ts";
import { makePostgresTool } from "./tools/postgres.ts";
import { makeReconTools, type ReconDeps } from "./tools/recon.ts";
import { makeReportTool, type ReportDeps } from "./tools/report.ts";
import { makeSshTool } from "./tools/ssh.ts";
import { makeSubagentTools, type SubagentDeps } from "./tools/subagent.ts";
import { makeTcpTool } from "./tools/tcp.ts";
import { installTodoExtension } from "./tools/todo.ts";
import { makeWorkerTaskTools } from "./tools/worker-tasks.ts";
import { handleWorkerPaneKey, refreshWorkerPane } from "./tui.ts";
import {
	recordMain,
	setWebUIDashProvider,
	setWebUIScopeAudit,
	setWebUIStatus,
	startWebUI,
	type ToolLogRow,
} from "./webui.ts";
import { isWorkerMode, workerId } from "./worker-scope.ts";

function textFromContent(content: unknown): string {
	// 保留换行：WebUI 流按 Markdown 渲染（表格/标题/加粗），入库前不折叠空白
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part !== "object" || part === null) continue;
		const p = part as { type?: unknown; text?: unknown };
		if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
	}
	return parts.join("\n").replace(/\r/g, "").trim();
}

export function ncodeFactory(pi: ExtensionAPI): void {
	// Windows 控制台/子进程默认 GBK：统一 UTF-8，避免 Python 脚本与工具输出的中文在摘要里变乱码
	if (process.platform === "win32") {
		process.env.PYTHONIOENCODING ??= "utf-8";
		process.env.PYTHONUTF8 ??= "1";
		process.env.LANG ??= "C.UTF-8";
		process.env.LC_ALL ??= "C.UTF-8";
	}
	const config = loadConfig();
	// scope 实时读取：gate/http/recon 每次判定都拿最新 scope.json（mtime 缓存解析，损坏回退 last-good）。
	// 主代理、worker、嵌套子代理共用该语义——文件一改（WebUI/手工编辑），下一次判定立即生效。
	const scope = liveScope(projectDir());

	// 惰性建库：首次用到 ncode 工具/门禁才在项目文件夹生成 ncode.db
	let storeInstance: Store | undefined;
	const getStore = (): Store => {
		if (!storeInstance) storeInstance = new Store(projectDir());
		return storeInstance;
	};
	// 注册期不触发建库：deps 需要实例，用 Proxy 转发到首次访问时的真实 Store
	const storeProxy = new Proxy({} as Store, {
		get(_t, prop) {
			const v = Reflect.get(getStore(), prop);
			return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(getStore()) : v;
		},
	});

	const auditEntry = (entry: { customType: string; data?: unknown }) => pi.appendEntry?.(entry.customType, entry.data);

	const workerMode = isWorkerMode();
	const commonTools: ToolDefinition[] = [
		// 同名覆盖内置 bash：默认超时 + 代理注入 + 渗透向描述
		makeNcodeBashTool({ proxy: config.proxy }),
		makeHttpTool({ scope, store: storeProxy, appendEntry: auditEntry, proxy: config.proxy } satisfies HttpDeps),
		makeKbTool({ config } satisfies KbDeps),
		makeGhsearchTool({ config } satisfies GhsearchDeps),
		makeJsinfoTool({ proxy: config.proxy }),
		makeTcpTool({ proxy: config.proxy }),
		makePivotTool(),
		makeOcrTool({ proxy: config.proxy }),
		makeDictgenTool(),
		makeSshTool({ config }),
		makeFtpTool(),
		makeMysqlTool(),
		makePostgresTool(),
		// 扫描类默认后台执行（异步 job），避免长任务阻塞 agent 循环；wait_ms>0 可原地等
		...[makePortscanTool({ config }), makeDirscanTool({ config } satisfies DirscanDeps)].map((def) =>
			withAsyncJobs(def, (p) => String(p?.targets ?? p?.target ?? "")),
		),
		makeJobsStatusTool(),
		...makeBriefTools({ store: storeProxy }),
		...makeFindingTools({ store: storeProxy } satisfies FindingsDeps),
		...makeCredsTools({ store: storeProxy } satisfies CredsDeps),
	];
	const mainTools: ToolDefinition[] = [
		...makeReconTools({ config, scope, store: storeProxy } satisfies ReconDeps),
		...makeAssetTools({ store: storeProxy } satisfies AssetsDeps),
		makeDbStatusTool({ store: storeProxy }),
		...makeSubagentTools({ config, scope, store: storeProxy } satisfies SubagentDeps),
		makeReportTool({ store: storeProxy } satisfies ReportDeps),
	];
	const workerTools: ToolDefinition[] = [...makeWorkerTaskTools({ store: storeProxy, appendEntry: auditEntry })];
	const tools = workerMode ? [...commonTools, ...workerTools] : [...commonTools, ...mainTools];
	for (const t of tools) pi.registerTool(t);
	// 内置 todo（含 /todos 查看器）：出厂自带，不依赖外部扩展包
	installTodoExtension(pi);

	if (!workerMode) {
		const minutesSince = (ts: string | null): number | null => {
			if (!ts) return null;
			const ms = Date.parse(ts.replace(" ", "T") + "Z");
			return Number.isFinite(ms) ? Math.max(0, Math.floor((Date.now() - ms) / 60_000)) : null;
		};
		const latestTaskByAsset = (runId: number): Map<number, WorkerTaskWithAsset> => {
			const latest = new Map<number, WorkerTaskWithAsset>();
			for (const t of storeProxy.listAllWorkerTasks(runId, 1000)) {
				const prev = latest.get(t.asset_id);
				if (!prev || t.state === "running" || (prev.state !== "running" && t.id > prev.id))
					latest.set(t.asset_id, t);
			}
			return latest;
		};
		const dash = () => {
			const run = storeProxy.findDisplayRun();
			if (!run) return { run: null, counts: {}, findings: 0, creds: 0, assets: [] };
			const counts = storeProxy.countByStatus(run.id);
			const latest = latestTaskByAsset(run.id);
			const assets = storeProxy.listAssets(run.id).map((a) => {
				const id = Number(a.id);
				const task = latest.get(id);
				const running = task?.state === "running" ? task : undefined;
				const elapsed = running ? minutesSince(running.started_at) : null;
				return {
					id,
					key: String(a.asset_key ?? `#${id}`),
					status: String(a.status),
					round: Number(a.spawn_count ?? 0),
					worker: running?.worker_id ?? "",
					elapsed_min: elapsed,
					findings: storeProxy.countFindingsForAsset(id),
					priority: Number(a.priority ?? 0),
				};
			});
			return {
				run: { id: run.id, target: run.target_name },
				counts,
				findings: storeProxy.countFindingsForRun(run.id),
				creds: storeProxy.countCredsForRun(run.id),
				assets,
			};
		};
		// WebUI：本机浏览器界面，态势面板 + worker 会话流 + 教练指令
		setWebUIStatus(() => {
			try {
				const run = storeProxy.findDisplayRun();
				if (!run) return clockLine().split("——")[0] ?? "";
				const st = storeProxy.countByStatus(run.id);
				const total = Object.values(st).reduce((sum, n) => sum + n, 0);
				return `${clockLine().split("——")[0] ?? ""} / 资产 ${total} / breached ${st.breached ?? 0} / in_progress ${st.in_progress ?? 0} / findings ${storeProxy.countFindingsForRun(run.id)} / creds ${storeProxy.countCredsForRun(run.id)}`;
			} catch {
				return clockLine().split("——")[0] ?? "";
			}
		});
		setWebUIDashProvider({
			dash,
			asset: (id) => {
				const run = storeProxy.listRuns()[0];
				if (!run) return undefined;
				const a = storeProxy.getAssetsByIds([id])[0];
				if (!a || Number(a.run_id) !== run.id) return undefined;
				const findings = (storeProxy.listFindings(run.id, { assetId: id, limit: 200 }) as Record<string, unknown>[])
					.map((f) => ({
						id: Number(f.id),
						kind: String(f.kind),
						detail: String(f.detail),
						evidence_ref: f.evidence_ref == null ? null : String(f.evidence_ref),
						ts: String(f.ts),
					}))
					.reverse();
				const creds = (storeProxy.listCreds(run.id, { assetId: id, limit: 100 }) as Record<string, unknown>[])
					.map((c) => ({
						id: Number(c.id),
						kind: c.kind == null ? null : String(c.kind),
						username: c.username == null ? null : String(c.username),
						secret: String(c.secret),
						ts: String(c.ts),
					}))
					.reverse();
				const tasks = storeProxy
					.listAllWorkerTasks(run.id, 1000)
					.filter((t) => t.asset_id === id)
					.sort((x, y) => x.id - y.id)
					.map((t) => ({
						worker_id: t.worker_id,
						round: t.round,
						state: t.state,
						started_at: t.started_at,
						ended_at: t.ended_at,
						summary: t.summary,
					}));
				return {
					id,
					key: String(a.asset_key ?? `#${id}`),
					status: String(a.status),
					description: a.description == null ? null : String(a.description),
					priority: Number(a.priority ?? 0),
					spawn_count: Number(a.spawn_count ?? 0),
					findings,
					creds,
					tasks,
				};
			},
			assetTools: (id, after) => storeProxy.listToolResultsForAsset(id, after) as unknown as ToolLogRow[],
			runTools: (id, after) => storeProxy.listToolResultsForRun(id, after) as unknown as ToolLogRow[],
		});
		// WebUI scope 写入的审计留痕（POST /api/scope 成功后调用）
		setWebUIScopeAudit((tool, target, decision, reason) => {
			try {
				storeProxy.audit(tool, target, decision, reason);
			} catch {
				/* db 留痕失败不阻塞 */
			}
		});
		// 下方 worker 区：Alt+W 聚焦输入，Ctrl+←/→ 切 tab，↑/↓ 滚动，Enter 发送
		let paneCtx: ExtensionContext | undefined;
		let inputUnsub: (() => void) | undefined;
		pi.on("session_start", (_event, ctx) => {
			paneCtx = ctx;
			// WebUI 幂等启动（server 已存在则跳过）；实际端口经 notify 告知（7654 占用自动 +1）
			// 主会话输入经 sendMessage(customType+triggerTurn) 驱动主 agent——模型侧以 user 角色看到（同自检注入），可能 reject 必须吞掉
			startWebUI(
				(msg) => {
					try {
						ctx.ui?.notify?.(msg);
					} catch {
						/* 通知不可用不影响会话 */
					}
				},
				(text) => {
					try {
						const p = pi.sendMessage?.(
							{ customType: "ncode_webui_main", content: text, display: true },
							{ triggerTurn: true },
						) as unknown;
						if (p && typeof (p as Promise<unknown>).catch === "function") (p as Promise<unknown>).catch(() => {});
					} catch {
						/* 会话已结束：输入失败不影响 server */
					}
				},
			);
			inputUnsub?.();
			inputUnsub = ctx.ui?.onTerminalInput?.((data) => {
				try {
					return handleWorkerPaneKey(data, ctx) ? { consume: true } : undefined;
				} catch {
					return undefined;
				}
			});
			refreshWorkerPane(ctx);
		});
		const timer = setInterval(() => {
			if (!paneCtx) return;
			try {
				refreshWorkerPane(paneCtx);
			} catch {
				/* 会话已结束：停止刷新 */
				paneCtx = undefined;
			}
		}, 1000);
		timer.unref?.();
	}

	// 系统提示词替换为渗透身份（customPrompt 分支不生成 coding 向的 tools/rules/docs）
	// AGENTS.md 由本文件按 profile 注入 project_context，覆盖 pi 默认从 cwd 加载的根 AGENTS.md
	// worker 模式用 AGENTS-worker.md（存在时），主代理用 AGENTS.md
	pi.on("before_agent_start", (event) => {
		const prompts = getNcodePrompts();
		event.systemPromptOptions.customPrompt = workerMode ? prompts.worker : prompts.main;
		// worker 变体以 AGENTS.md 路径为身份键（压制 pi 默认的 cwd 根 AGENTS.md 加载），内容换成 worker 版
		event.systemPromptOptions.contextFiles = [
			{ path: prompts.agentsPath, content: workerMode ? prompts.agentsWorker : prompts.agents },
		];
	});

	// 长跑保护：tool_result 兜底截断（扫描工具已各自截断，此处防御未知的超长输出）
	const MAX_RESULT_CHARS = 64 * 1024;
	// 单字符串 1MB 兜底序列化
	const json1m = (v: unknown): string =>
		JSON.stringify(v, (_k, x) =>
			typeof x === "string" && x.length > 1_000_000 ? `${x.slice(0, 1_000_000)}...[截断，共 ${x.length} 字符]` : x,
		);
	// 留痕只记图片占位：vision 引擎回传的 base64 全文进 db 只会产生 1MB 级垃圾行
	const auditContent = (event: ToolResultEvent): unknown =>
		event.content?.map((c) =>
			c.type === "image"
				? { type: "image", mime: c.mimeType, bytes: Math.floor((c.data.length * 3) / 4), data: "[omitted]" }
				: c,
		);
	// 工具调用全量留痕（授权渗透回溯）：完整 input+output 入 ncode.db toolresults 表，
	// 先于上下文截断执行——上下文里被截掉的内容留痕里是全的。失败不阻塞 agent。
	// 主代理行打当前 run；rpc worker 行打 running 任务的 run/worker/asset；claude worker 不经此处。
	const auditScope = (): { runId: number | null; workerTag: string | null; assetId: number | null } => {
		if (workerMode) {
			const wid = workerId();
			const task = wid ? storeProxy.getRunningWorkerTask(wid) : undefined;
			return { runId: task?.run_id ?? null, workerTag: wid ?? null, assetId: task?.asset_id ?? null };
		}
		return { runId: storeProxy.listRuns()[0]?.id ?? null, workerTag: null, assetId: null };
	};
	const auditLog = (event: ToolResultEvent): void => {
		try {
			const scope = auditScope();
			storeProxy.logToolResult({
				ts: new Date().toISOString(),
				tool: event.toolName,
				toolCallId: event.toolCallId,
				isError: event.isError,
				input: json1m(event.input ?? null),
				content: json1m(auditContent(event) ?? null),
				runId: scope.runId,
				workerId: scope.workerTag,
				assetId: scope.assetId,
			});
		} catch {
			/* db 留痕失败不阻塞 agent */
		}
	};

	// 工具调用门禁：跑分模式无人值守，范围外自动放行并写会话缓存（http 等工具内部校验也随之跳过）
	const unattended = getNcodePrompts().profile === "benchmark";
	const gate = makeGateHandler({
		scope,
		store: storeProxy,
		appendEntry: auditEntry,
		...(unattended ? { confirm: async () => true } : {}),
	});
	pi.on("tool_call", async (event, ctx) => {
		if (!workerMode) recordMain({ kind: "tool", tool: event.toolName, args: event.input });
		return gate(event, ctx);
	});

	// WebUI 主会话流：assistant 的 thinking 与 text 分块、user 文本
	pi.on("message_end", (event) => {
		const role = event.message?.role;
		if (role !== "assistant" && role !== "user") return;
		if (role === "user") {
			const t = textFromContent(event.message.content).slice(0, 4000);
			if (t) recordMain({ kind: "user", text: t });
			return;
		}
		for (const block of (event.message.content ?? []) as { type?: string; thinking?: unknown }[]) {
			if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
				recordMain({ kind: "thinking", text: block.thinking.slice(0, 4000) });
			}
		}
		const text = textFromContent(event.message.content).slice(0, 4000);
		if (text) recordMain({ kind: "text", text });
	});

	// WebUI 主会话流：tool_call 即时入流（阻塞中的 bash/sleep 也可见），tool_result 只记结果
	const recordMainResult = (event: ToolResultEvent): void => {
		const first = event.content?.[0];
		const text = first && first.type === "text" ? first.text.slice(0, 4000) : "(无文本输出)";
		recordMain({ kind: event.isError ? "error" : "result", text });
	};

	pi.on("tool_result", (event) => {
		auditLog(event);
		if (!workerMode) recordMainResult(event);
		const first = event.content?.[0];
		if (!first || first.type !== "text") return undefined;
		let text = first.text;
		if (text.length > MAX_RESULT_CHARS) {
			const half = Math.floor(MAX_RESULT_CHARS / 2);
			text = `${text.slice(0, half)}\n...[ncode 截断，共 ${text.length} 字符]...\n${text.slice(-half)}`;
		}
		// 时间幻觉根因=模型拿静态锚点反推现在（run47472 实证 124 条错钟）；每个结果喂实测时刻供自行校准
		return { content: [{ type: "text", text: `${text}\n⏱ 现在(UTC+8) ${nowHHMM()}` }] };
	});

	// 压缩接管：主代理看全局检查点；worker 只看当前任务资产的检查点，避免泄漏全局资产/队列
	if (workerMode) pi.on("session_before_compact", makeWorkerCompactHandler({ store: storeProxy }));
	else pi.on("session_before_compact", makeCompactHandler({ store: storeProxy }));
}

export const ncodeExtension = {
	name: "ncode",
	factory: ncodeFactory as unknown as ExtensionFactory,
	builtin: true,
} satisfies InlineExtension;

export default ncodeFactory;
