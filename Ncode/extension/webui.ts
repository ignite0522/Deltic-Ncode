/**
 * WebUI——启动 pi 后在本机起浏览器界面（Hallmark Console 主题）：
 * - GET /            → 态势台账 + 单资产报告 + 主会话/worker 流 + 教练指令
 * - GET /api/state   → JSON：tabs / streams / strip / status / dash（run、计数、资产行）
 * - GET  /api/scope  → 当前 scope.json（path/exists/raw/scope，实时解析）
 * - POST /api/scope  → {raw} 校验 + 红线（blocked 只增不减、时间窗只收紧）+ 原子写 + 审计
 * - GET /api/asset/<id> → 单资产报告（findings / creds / 领取记录）
 * - GET /api/asset/<id>/tools?after= → 资产审计流（worker+嵌套子代理 toolcall）
 * - GET /api/run/<id>/tools?after=   → run 审计流（主代理 toolcall）
 * - POST /api/coach  → {id, text} 发送教练指令（复用 sendWorkerMessage）
 * 只绑 127.0.0.1；worker 模式不起（防多实例）。
 * 前端增量渲染：1s 轮询绝不重建 inputline（打字不丢），流按 seq+条数追加。
 */

import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { projectDir } from "./config.ts";
import {
	enforceScopeRedLines,
	readScopeLive,
	type ScopeConfigLike,
	scopeFilePath,
	validateScopeText,
	writeScopeFile,
} from "./scope.ts";
import { sendWorkerMessage, type WorkerStreamEntry, workerSnapshots } from "./tools/subagent.ts";

export interface WebStreamEntry {
	kind: "tool" | "result" | "error" | "event" | "text" | "user" | "thinking";
	text?: string;
	tool?: string;
	args?: unknown;
	/** 单调序号：ring 缓冲满后从头裁剪、条数不再增长，前端靠首条 seq 检测位移 */
	seq?: number;
}

export interface DashAssetRow {
	id: number;
	key: string;
	status: string;
	round: number;
	worker: string;
	elapsed_min: number | null;
	findings: number;
	priority: number;
}

export interface DashState {
	run: { id: number; target: string } | null;
	counts: Record<string, number>;
	findings: number;
	creds: number;
	assets: DashAssetRow[];
}

export interface AssetReportFinding {
	id: number;
	kind: string;
	detail: string;
	evidence_ref: string | null;
	ts: string;
}

export interface AssetReportCred {
	id: number;
	kind: string | null;
	username: string | null;
	secret: string;
	ts: string;
}

export interface AssetReportTask {
	worker_id: string;
	round: number;
	state: string;
	started_at: string | null;
	ended_at: string | null;
	summary: string | null;
}

export interface AssetReport {
	id: number;
	key: string;
	status: string;
	description: string | null;
	priority: number;
	spawn_count: number;
	findings: AssetReportFinding[];
	creds: AssetReportCred[];
	tasks: AssetReportTask[];
}

/** 审计流单行（toolresults 表）：input/content 为 JSON 串 */
export interface ToolLogRow {
	id: number;
	ts: string;
	tool: string;
	is_error: number;
	worker_id: string | null;
	input: string | null;
	content: string | null;
}

export interface WebUIDashProvider {
	dash: () => DashState;
	asset: (id: number) => AssetReport | undefined;
	assetTools: (id: number, after: number) => ToolLogRow[];
	runTools: (runId: number, after: number) => ToolLogRow[];
}

let dashProvider: WebUIDashProvider | undefined;

export function setWebUIDashProvider(provider: WebUIDashProvider | undefined): void {
	dashProvider = provider;
}

const mainBuffer: WebStreamEntry[] = [];
const MAX_MAIN = 500;
let mainSeq = 0;
let statusFn: (() => string) | undefined;

export function setWebUIStatus(fn: (() => string) | undefined): void {
	statusFn = fn;
}

let scopeAudit: ((tool: string, target: string, decision: string, reason: string) => void) | undefined;

/** scope 写入审计：index 注入 store.audit，POST /api/scope 成功后调用。 */
export function setWebUIScopeAudit(fn: typeof scopeAudit): void {
	scopeAudit = fn;
}

export function recordMain(entry: WebStreamEntry): void {
	mainSeq += 1;
	mainBuffer.push({ ...entry, seq: mainSeq });
	if (mainBuffer.length > MAX_MAIN) mainBuffer.splice(0, mainBuffer.length - MAX_MAIN);
}

const clip = (s: string, n: number): string => {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const workerStateLabel = (state: string): string =>
	state === "running" || state === "starting" ? "进行中" : state === "exited" ? "已结束" : "待领取";

function buildState(): Record<string, unknown> {
	const snaps = workerSnapshots();
	const tabs = [
		{ id: "dash", label: "态势" },
		{ id: "main", label: "主会话" },
		...snaps.map((s) => ({
			id: s.id,
			label: s.id.toUpperCase(),
			tgt: clip(s.target || "-", 24),
		})),
	];
	const streams: Record<string, (WorkerStreamEntry | WebStreamEntry)[]> = { main: mainBuffer };
	for (const s of snaps) streams[s.id] = s.stream ?? [];
	const strip = snaps
		.slice(0, 6)
		.map((s) => {
			const summary = s.last_summary || s.last_tool || (s.state === "running" ? "…" : "空闲");
			return `${s.id.toUpperCase()} ${workerStateLabel(s.state)}，${clip(s.target || "-", 20)}，${clip(summary, 26)}`;
		})
		.join("   ");
	return { tabs, streams, strip, status: statusFn?.() ?? "", dash: dashProvider?.dash() ?? null };
}

/** Ncode 徽标（assets/logo-mark.svg 内联 base64：页签 favicon 与顶栏共用，单文件部署不依赖外部资源） */
const LOGO_MARK_URI =
	"data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI1MTIiIGhlaWdodD0iNTEyIiB2aWV3Qm94PSIwIDAgMjIwIDIyMCIgcm9sZT0iaW1nIiBhcmlhLWxhYmVsbGVkYnk9InRpdGxlIGRlc2MiPgogIDx0aXRsZSBpZD0idGl0bGUiPk5jb2RlIG1hcms8L3RpdGxlPgogIDxkZXNjIGlkPSJkZXNjIj5OY29kZSBtb25vZ3JhbTogYSBnZW9tZXRyaWMgTiBpbiBhIGRhcmsgcHJlY2lzaW9uIGJhZGdlIHdpdGggYSBjeWFuLXRvLWluZGlnbyBncmFkaWVudCBhbmQgdGFyZ2V0IHJldGljbGUuPC9kZXNjPgogIDxkZWZzPgogICAgPGxpbmVhckdyYWRpZW50IGlkPSJiYWRnZSIgeDE9IjAiIHkxPSIwIiB4Mj0iMjIwIiB5Mj0iMjIwIiBncmFkaWVudFVuaXRzPSJ1c2VyU3BhY2VPblVzZSI+CiAgICAgIDxzdG9wIG9mZnNldD0iMCIgc3RvcC1jb2xvcj0iIzBCMTExOSIvPgogICAgICA8c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiMxMzFDMjkiLz4KICAgIDwvbGluZWFyR3JhZGllbnQ+CiAgICA8bGluZWFyR3JhZGllbnQgaWQ9ImVkZ2UiIHgxPSIwIiB5MT0iMCIgeDI9IjIyMCIgeTI9IjIyMCIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPgogICAgICA8c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiMzMzQxNTUiLz4KICAgICAgPHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjMUUyOTNCIi8+CiAgICA8L2xpbmVhckdyYWRpZW50PgogICAgPGxpbmVhckdyYWRpZW50IGlkPSJtYXJrIiB4MT0iNTgiIHkxPSI1MiIgeDI9IjE2MiIgeTI9IjE2OCIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPgogICAgICA8c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiM2N0U4RjkiLz4KICAgICAgPHN0b3Agb2Zmc2V0PSIwLjUiIHN0b3AtY29sb3I9IiMzOEJERjgiLz4KICAgICAgPHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjODE4Q0Y4Ii8+CiAgICA8L2xpbmVhckdyYWRpZW50PgogICAgPGxpbmVhckdyYWRpZW50IGlkPSJiZWFtIiB4MT0iMzAiIHkxPSIxOTAiIHgyPSIxOTAiIHkyPSIzMCIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPgogICAgICA8c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiMzOEJERjgiIHN0b3Atb3BhY2l0eT0iMCIvPgogICAgICA8c3RvcCBvZmZzZXQ9IjAuNSIgc3RvcC1jb2xvcj0iIzY3RThGOSIgc3RvcC1vcGFjaXR5PSIwLjUiLz4KICAgICAgPHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjODE4Q0Y4IiBzdG9wLW9wYWNpdHk9IjAiLz4KICAgIDwvbGluZWFyR3JhZGllbnQ+CiAgICA8ZmlsdGVyIGlkPSJnbG93IiB4PSItNTAlIiB5PSItNTAlIiB3aWR0aD0iMjAwJSIgaGVpZ2h0PSIyMDAlIj4KICAgICAgPGZlR2F1c3NpYW5CbHVyIHN0ZERldmlhdGlvbj0iMy41IiByZXN1bHQ9ImJsdXIiLz4KICAgICAgPGZlTWVyZ2U+CiAgICAgICAgPGZlTWVyZ2VOb2RlIGluPSJibHVyIi8+CiAgICAgICAgPGZlTWVyZ2VOb2RlIGluPSJTb3VyY2VHcmFwaGljIi8+CiAgICAgIDwvZmVNZXJnZT4KICAgIDwvZmlsdGVyPgogICAgPGZpbHRlciBpZD0iZG90R2xvdyIgeD0iLTIwMCUiIHk9Ii0yMDAlIiB3aWR0aD0iNTAwJSIgaGVpZ2h0PSI1MDAlIj4KICAgICAgPGZlR2F1c3NpYW5CbHVyIHN0ZERldmlhdGlvbj0iNCIgcmVzdWx0PSJibHVyIi8+CiAgICAgIDxmZU1lcmdlPgogICAgICAgIDxmZU1lcmdlTm9kZSBpbj0iYmx1ciIvPgogICAgICAgIDxmZU1lcmdlTm9kZSBpbj0iU291cmNlR3JhcGhpYyIvPgogICAgICA8L2ZlTWVyZ2U+CiAgICA8L2ZpbHRlcj4KICAgIDxjbGlwUGF0aCBpZD0iYmFkZ2VDbGlwIj4KICAgICAgPHJlY3Qgd2lkdGg9IjIyMCIgaGVpZ2h0PSIyMjAiIHJ4PSI0OCIvPgogICAgPC9jbGlwUGF0aD4KICA8L2RlZnM+CgogIDxyZWN0IHdpZHRoPSIyMjAiIGhlaWdodD0iMjIwIiByeD0iNDgiIGZpbGw9InVybCgjYmFkZ2UpIi8+CiAgPHJlY3QgeD0iMC43NSIgeT0iMC43NSIgd2lkdGg9IjIxOC41IiBoZWlnaHQ9IjIxOC41IiByeD0iNDcuMjUiIGZpbGw9Im5vbmUiIHN0cm9rZT0idXJsKCNlZGdlKSIgc3Ryb2tlLXdpZHRoPSIxLjUiLz4KICA8cmVjdCB4PSIxMCIgeT0iMTAiIHdpZHRoPSIyMDAiIGhlaWdodD0iMjAwIiByeD0iNDAiIGZpbGw9Im5vbmUiIHN0cm9rZT0iIzdERDNGQyIgc3Ryb2tlLW9wYWNpdHk9IjAuMTIiIHN0cm9rZS13aWR0aD0iMSIvPgoKICA8ZyBjbGlwLXBhdGg9InVybCgjYmFkZ2VDbGlwKSI+CiAgICA8cGF0aCBkPSJNMzAgMTkwIEwxOTAgMzAiIHN0cm9rZT0idXJsKCNiZWFtKSIgc3Ryb2tlLXdpZHRoPSIxIi8+CiAgICA8cGF0aCBkPSJNMTggMjAyIEwyMDIgMTgiIHN0cm9rZT0idXJsKCNiZWFtKSIgc3Ryb2tlLXdpZHRoPSIxIiBvcGFjaXR5PSIwLjQ1Ii8+CiAgICA8Y2lyY2xlIGN4PSIxMTAiIGN5PSIxMTAiIHI9Ijg0IiBmaWxsPSJub25lIiBzdHJva2U9IiMzOEJERjgiIHN0cm9rZS1vcGFjaXR5PSIwLjE2IiBzdHJva2Utd2lkdGg9IjEiLz4KICAgIDxwYXRoIGQ9Ik0xMTAgMTggVjMwIE0xMTAgMTkwIFYyMDIgTTE4IDExMCBIMzAgTTE5MCAxMTAgSDIwMiIgc3Ryb2tlPSIjN0REM0ZDIiBzdHJva2Utb3BhY2l0eT0iMC40MiIgc3Ryb2tlLXdpZHRoPSIxLjUiLz4KICAgIDxwYXRoIGQ9Ik0xMTAgMzggVjUwIE0xMTAgMTcwIFYxODIiIHN0cm9rZT0iIzgxOENGOCIgc3Ryb2tlLW9wYWNpdHk9IjAuMyIgc3Ryb2tlLXdpZHRoPSIxIi8+CiAgPC9nPgoKICA8ZyBmaWx0ZXI9InVybCgjZ2xvdykiPgogICAgPHBhdGggZD0iTTUyIDU4IEg3NiBWMTYyIEg1MiBaIiBmaWxsPSJ1cmwoI21hcmspIi8+CiAgICA8cGF0aCBkPSJNMTQ0IDU4IEgxNjggVjE2MiBIMTQ0IFoiIGZpbGw9InVybCgjbWFyaykiLz4KICAgIDxwYXRoIGQ9Ik01MiA1OCBMODQgNTggTDE2OCAxNjIgTDEzNiAxNjIgWiIgZmlsbD0idXJsKCNtYXJrKSIvPgogIDwvZz4KICA8Y2lyY2xlIGN4PSIxNTYiIGN5PSI1OCIgcj0iNSIgZmlsbD0iI0Y0NzJCNiIgZmlsdGVyPSJ1cmwoI2RvdEdsb3cpIi8+Cjwvc3ZnPgo=";

function page(): string {
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ncode 作战台</title>
<meta name="description" content="Ncode 授权渗透作战台：资产台账、单资产渗透报告、worker 会话流与教练指令。">
<link rel="icon" type="image/svg+xml" href="${LOGO_MARK_URI}">
<style>
/* Hallmark · shape: app screen · genre: modern-minimal · theme: Console (deal 2/3, seed ncode-pentest-operations-console-31bf·bc27d46e·2026-11-26·r0) · redesign: full
 * nav: top bar with tab strip · signature: the asset ledger, operators in amber and measurements in cool mono · states: loading, empty, error, full · console: graphite
 * axes: dark/grotesk-sans/chromatic-amber · posture: restrained · contrast: pass · v2.0.0 */
/* Hallmark · pre-emit critique: P asset ledger leads · H one table, one report · E no ornament · S four states · R amber person, cool instrument · V values carry time and unit · weakest: dense rows at 1280, answered with a 12.5px table face and sticky heads */
/* Hallmark · dropped #mainin · the read-only 态势 screen has no input; the field renders on 主会话 and worker tabs */
@import url("https://fonts.googleapis.com/css2?family=Host+Grotesk:wght@400;500&family=Atkinson+Hyperlegible+Mono:wght@400;500&display=swap");
:root {
  color-scheme: dark;
  --space-3xs: 2px; --space-2xs: 4px; --space-xs: 8px; --space-sm: 12px; --space-md: 16px; --space-lg: 24px; --space-xl: 40px;
  --text-xs: 0.75rem; --text-sm: 0.8125rem; --text-md: 1rem; --text-lg: 1.2rem; --text-xl: 1.44rem; --text-2xl: 1.728rem;
  --ease-out: cubic-bezier(0.16, 1, 0.3, 1);
  --dur-micro: 120ms; --dur-short: 220ms;
  --color-paper: oklch(17% 0.008 250); --color-paper-2: oklch(21% 0.009 250); --color-paper-3: oklch(13.5% 0.007 250);
  --color-ink: oklch(95% 0.005 250); --color-ink-2: oklch(83% 0.008 250); --color-muted: oklch(71% 0.01 250);
  --color-rule: oklch(31% 0.01 250); --color-rule-2: oklch(42% 0.012 250);
  --color-accent: oklch(82% 0.15 80); --color-accent-ink: oklch(18% 0.04 75); --color-accent-soft: oklch(29% 0.05 80); --color-focus: oklch(82% 0.15 80);
  --color-cool: oklch(77% 0.12 245); --color-cool-soft: oklch(29% 0.05 245);
  --color-ok: oklch(76% 0.15 150); --color-ok-soft: oklch(24.5% 0.03 150); --color-bad: oklch(70% 0.17 25); --color-bad-soft: oklch(24.5% 0.035 25);
  --color-error: var(--color-bad); --color-success: var(--color-ok);
  --font-display: "Host Grotesk", ui-sans-serif, system-ui, sans-serif; --font-body: var(--font-display);
  --font-outlier: "Atkinson Hyperlegible Mono", ui-monospace, monospace;
  --radius-card: 10px; --radius-pill: 6px; --rule-hair: 1px;
  --tracking-display: -0.03em; --display-weight: 500;
  --bar-h: 52px;
}
*, *::before, *::after { box-sizing: border-box; }
html, body { overflow-x: clip; }
body { margin: 0; background: var(--color-paper); color: var(--color-ink); font-family: var(--font-body); font-size: var(--text-sm); line-height: 1.5; -webkit-font-smoothing: antialiased; caret-color: var(--color-accent); }
::selection { background: color-mix(in oklab, var(--color-accent) 25%, transparent); }
:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 2px; }
h1, h2, h3 { margin: 0; font-family: var(--font-display); font-weight: var(--display-weight); letter-spacing: var(--tracking-display); line-height: 1.2; overflow-wrap: break-word; min-width: 0; text-wrap: balance; }
button, input { font: inherit; }
button { color: inherit; }
[hidden] { display: none !important; }
.measured { font-family: var(--font-outlier); font-variant-numeric: tabular-nums slashed-zero; }
.app { display: flex; flex-direction: column; height: 100vh; min-height: 560px; background: var(--color-paper); }
.topbar { flex: 0 0 auto; display: flex; align-items: center; gap: var(--space-lg); height: var(--bar-h); padding: 0 var(--space-md); background: var(--color-paper-2); border-bottom: var(--rule-hair) solid var(--color-rule); }
.brand { display: flex; align-items: center; gap: var(--space-xs); min-width: 0; }
.logomark { width: 24px; height: 24px; border-radius: 6px; display: block; }
.wordmark { font-family: var(--font-display); font-weight: 500; font-size: var(--text-lg); letter-spacing: var(--tracking-display); color: var(--color-ink); }
.runlabel { color: var(--color-muted); font-size: var(--text-xs); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tabs { display: flex; align-items: stretch; gap: var(--space-3xs); flex: 1 1 auto; min-width: 0; overflow-x: auto; }
.tabs::-webkit-scrollbar { height: 3px; }
.tabs::-webkit-scrollbar-track { background: transparent; }
.tabs::-webkit-scrollbar-thumb { background: var(--color-rule-2); border-radius: 2px; }
.tabs::-webkit-scrollbar { display: none; }
.tab { appearance: none; background: transparent; border: 0; border-bottom: 2px solid transparent; padding: var(--space-xs) var(--space-sm); cursor: pointer; color: var(--color-muted); font-weight: 500; white-space: nowrap; display: flex; align-items: center; gap: var(--space-xs); transition: color var(--dur-micro) var(--ease-out), border-color var(--dur-micro) var(--ease-out); }
.tab:hover { color: var(--color-ink-2); }
.tab[aria-selected="true"] { color: var(--color-ink); border-bottom-color: var(--color-accent); }
.tab .tab-target { color: var(--color-muted); font-family: var(--font-outlier); font-size: var(--text-xs); font-weight: 400; }
.topmeta { flex: 0 0 auto; color: var(--color-muted); font-size: var(--text-xs); }
.view { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
#view { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.dash { padding: var(--space-md); gap: var(--space-md); }
.summary { flex: 0 0 auto; display: flex; flex-wrap: wrap; gap: var(--space-xl); align-items: baseline; padding-bottom: var(--space-sm); border-bottom: var(--rule-hair) solid var(--color-rule); }
.stat { display: flex; align-items: baseline; gap: var(--space-xs); }
.stat-label { color: var(--color-muted); font-size: var(--text-xs); }
.stat-value { font-family: var(--font-outlier); font-size: var(--text-xl); color: var(--color-ink); letter-spacing: -0.02em; }
.stat-value.accent { color: var(--color-accent); }
.stat-value.ok { color: var(--color-ok); }
.stat-value.cool { color: var(--color-cool); }
.split { flex: 1 1 auto; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) 6px minmax(0, 1fr); gap: var(--space-md); }
.splitter { cursor: col-resize; position: relative; touch-action: none; }
.splitter::before { content: ""; position: absolute; left: 50%; top: 0; bottom: 0; width: 2px; transform: translateX(-1px); background: var(--color-rule); border-radius: 1px; transition: background-color var(--dur-micro) var(--ease-out); }
.splitter:hover::before, .splitter.dragging::before { background: var(--color-accent); }
.panel { display: flex; flex-direction: column; min-height: 0; background: var(--color-paper-2); color: var(--color-ink-2); border: var(--rule-hair) solid var(--color-rule); border-radius: var(--radius-card); overflow: hidden; }
.panel-hd { flex: 0 0 auto; display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-sm); padding: var(--space-xs) var(--space-sm); background: var(--color-paper-3); color: var(--color-ink); border-bottom: var(--rule-hair) solid var(--color-rule); }
.panel-hd h2 { font-size: var(--text-md); }
.panel-hd .hd-meta { color: var(--color-muted); font-size: var(--text-xs); }
.panel-bd { flex: 1 1 auto; min-height: 0; overflow: auto; scrollbar-color: var(--color-rule-2) var(--color-paper-2); }
table { width: 100%; border-collapse: collapse; font-size: var(--text-xs); }
thead { position: sticky; top: 0; z-index: 2; }
thead th { background: var(--color-paper-3); color: var(--color-muted); font-weight: 500; text-align: left; padding: var(--space-xs) var(--space-sm); border-bottom: var(--rule-hair) solid var(--color-rule); white-space: nowrap; }
tbody td { padding: var(--space-xs) var(--space-sm); border-bottom: var(--rule-hair) solid var(--color-rule); white-space: nowrap; color: var(--color-ink-2); }
tbody tr { cursor: pointer; transition: background-color var(--dur-micro) var(--ease-out); }
tbody tr:hover { background: var(--color-paper-3); }
tbody tr[aria-selected="true"] { background: var(--color-cool-soft); box-shadow: inset 2px 0 0 var(--color-rule-2); }
tbody tr.quiet td { color: var(--color-muted); }
td.asset-key { color: var(--color-ink); max-width: 24ch; overflow: hidden; text-overflow: ellipsis; }
td.worker { color: var(--color-accent); }
td.num { font-family: var(--font-outlier); font-variant-numeric: tabular-nums slashed-zero; text-align: left; color: var(--color-cool); }
td.time { font-family: var(--font-outlier); font-variant-numeric: tabular-nums slashed-zero; color: var(--color-cool); }
td.time.over { color: var(--color-bad); }
.chip { display: inline-block; padding: 1px var(--space-xs); border: var(--rule-hair) solid var(--color-rule-2); border-radius: var(--radius-pill); font-size: var(--text-xs); font-weight: 500; color: var(--color-muted); background: var(--color-paper-3); }
.chip.run { color: var(--color-cool); border-color: var(--color-cool); background: var(--color-cool-soft); }
.chip.ok { color: var(--color-ok); border-color: var(--color-ok); background: var(--color-ok-soft); }
.chip.fail { color: var(--color-bad); border-color: var(--color-bad); background: var(--color-bad-soft); }
.chip.hot { color: var(--color-accent); border-color: var(--color-accent); background: var(--color-accent-soft); }
.report { padding: var(--space-sm) var(--space-md) var(--space-lg); font-size: var(--text-xs); line-height: 1.55; }
.rep-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-xs); margin-bottom: var(--space-2xs); }
.rep-head h3 { font-size: var(--text-md); color: var(--color-ink); }
.rep-meta { display: flex; flex-wrap: wrap; gap: var(--space-sm); color: var(--color-muted); font-size: var(--text-xs); margin-bottom: var(--space-sm); }
.rep-meta .measured { color: var(--color-cool); }
.desc { color: var(--color-ink-2); background: var(--color-paper-3); border-left: 2px solid var(--color-rule-2); padding: var(--space-xs) var(--space-sm); margin: 0 0 var(--space-md); }
.sec { margin-bottom: var(--space-md); }
.sec h3 { margin: 0 0 var(--space-2xs); padding-bottom: var(--space-3xs); border-bottom: var(--rule-hair) solid var(--color-rule); color: var(--color-muted); font-size: var(--text-xs); font-weight: 500; letter-spacing: 0; }
.entry { padding: var(--space-2xs) 0; border-bottom: var(--rule-hair) solid color-mix(in oklab, var(--color-rule) 55%, transparent); }
.entry:last-child { border-bottom: 0; }
.entry .when { font-family: var(--font-outlier); font-variant-numeric: tabular-nums slashed-zero; color: var(--color-cool); font-size: var(--text-xs); margin-right: var(--space-xs); }
.entry .kind { color: var(--color-muted); font-size: var(--text-xs); margin-right: var(--space-xs); }
.entry .who { color: var(--color-accent); font-family: var(--font-outlier); font-size: var(--text-xs); margin-right: var(--space-xs); }
.entry .what { color: var(--color-ink-2); }
.entry .sub { color: var(--color-muted); padding-left: var(--space-sm); margin-top: var(--space-3xs); font-size: var(--text-xs); }
.empty { color: var(--color-muted); padding: var(--space-xs) 0; }
.seg { display: flex; gap: var(--space-3xs); }
.seg button, .runlogbtn { appearance: none; background: transparent; border: var(--rule-hair) solid var(--color-rule); border-radius: var(--radius-pill); padding: 2px var(--space-xs); font-size: var(--text-xs); color: var(--color-muted); cursor: pointer; white-space: nowrap; transition: color var(--dur-micro) var(--ease-out), border-color var(--dur-micro) var(--ease-out); }
.seg button:hover, .runlogbtn:hover { color: var(--color-ink-2); }
.seg button[aria-pressed="true"], .runlogbtn[aria-pressed="true"] { color: var(--color-accent); border-color: var(--color-accent); }
.runlogbtn { margin-left: auto; }
.toollog { display: flex; flex-direction: column; gap: var(--space-2xs); padding: var(--space-xs) var(--space-sm); }
.tl { border-left: 2px solid var(--color-rule); padding: var(--space-3xs) var(--space-xs); }
.tl.tl-err { border-left-color: var(--color-bad); }
.tl > summary { display: flex; align-items: baseline; gap: var(--space-xs); min-width: 0; cursor: pointer; list-style: none; color: var(--color-ink-2); }
.tl > summary::-webkit-details-marker { display: none; }
.tl > summary::before { content: "▸"; color: var(--color-muted); font-size: var(--text-xs); }
.tl[open] > summary::before { content: "▾"; }
.tl-body { display: flex; flex-direction: column; gap: var(--space-3xs); padding-top: var(--space-3xs); }
.tl > summary .when { font-family: var(--font-outlier); font-variant-numeric: tabular-nums slashed-zero; color: var(--color-cool); font-size: var(--text-xs); }
.tl > summary b { font-family: var(--font-outlier); font-weight: 500; color: var(--color-ink); font-size: var(--text-xs); }
.tl > summary .targs { color: var(--color-muted); font-family: var(--font-outlier); font-size: var(--text-xs); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1 1 auto; min-width: 0; }

.tl > summary .tl-badge { color: var(--color-bad); font-size: var(--text-xs); }
.tl-sec { display: flex; flex-direction: column; gap: 2px; }
.tl-label { font-size: var(--text-xs); color: var(--color-muted); }
.tl pre { margin: 0; padding: var(--space-3xs) var(--space-2xs); border-radius: var(--radius-pill); font-family: var(--font-outlier); font-size: var(--text-xs); line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 14em; overflow: auto; }
.tl .tl-in { border-left: 2px solid var(--color-cool); background: var(--color-cool-soft); color: var(--color-ink); }
.tl .tl-out { border-left: 2px solid var(--color-rule-2); background: var(--color-paper-3); color: var(--color-muted); }
.skeleton { padding: var(--space-md); display: grid; gap: var(--space-xs); }
.sk-line { height: 10px; border-radius: var(--radius-pill); background: var(--color-paper-3); }
.sk-line.short { width: 40%; }
.sk-line.mid { width: 70%; }
.streamview { min-height: 0; }
.stream { flex: 1 1 auto; overflow-y: auto; padding: var(--space-sm) var(--space-md); font-size: var(--text-sm); line-height: 1.55; scrollbar-color: var(--color-rule-2) var(--color-paper); }
.msg { margin-bottom: var(--space-sm); }
.msg.user { background: var(--color-paper-2); border-left: 2px solid var(--color-accent); border-radius: var(--radius-pill); padding: var(--space-xs) var(--space-sm); color: var(--color-ink); }
.msg.assistant { color: var(--color-ink-2); white-space: pre-wrap; }
.mdtable { border-collapse: collapse; margin: var(--space-2xs) 0; font-size: var(--text-xs); }
.mdtable th, .mdtable td { border: var(--rule-hair) solid var(--color-rule); padding: 2px var(--space-2xs); text-align: left; vertical-align: top; }
.mdtable th { background: var(--color-paper-3); color: var(--color-ink); font-weight: 500; }
.tool, .result, .msg.thinking { border: var(--rule-hair) solid var(--color-rule); border-radius: var(--radius-pill); padding: var(--space-xs) var(--space-sm); margin: var(--space-xs) 0; background: var(--color-paper-2); }
.tool { border-left: 2px solid var(--color-accent); }
.result { border-left: 2px solid var(--color-ok); font-family: var(--font-outlier); font-size: var(--text-xs); color: var(--color-ink-2); white-space: pre-wrap; }
.result.err { border-left-color: var(--color-bad); }
.msg.thinking { border-left: 2px solid var(--color-rule-2); color: var(--color-muted); white-space: pre-wrap; overflow-wrap: anywhere; }
.tname { color: var(--color-accent); font-weight: 500; }
.targs { color: var(--color-muted); font-family: var(--font-outlier); font-size: var(--text-xs); }
.event { color: var(--color-muted); font-size: var(--text-xs); }
.fullargs { margin-top: var(--space-2xs); color: var(--color-muted); white-space: pre-wrap; font-size: var(--text-xs); font-family: var(--font-outlier); }
code { background: var(--color-paper-3); border-radius: var(--radius-pill); padding: 0 var(--space-2xs); font-family: var(--font-outlier); font-size: 0.95em; color: var(--color-cool); }
details summary { cursor: pointer; }
.scene { flex: 0 0 auto; display: flex; flex-wrap: wrap; gap: var(--space-md); padding: var(--space-2xs) var(--space-md); border-top: var(--rule-hair) solid var(--color-rule); background: var(--color-paper-2); color: var(--color-muted); font-size: var(--text-xs); white-space: pre-wrap; }
.scene b { color: var(--color-accent); font-weight: 500; }
.inputline { flex: 0 0 auto; display: flex; align-items: center; gap: var(--space-xs); padding: var(--space-xs) var(--space-md); background: var(--color-paper-2); border-top: var(--rule-hair) solid var(--color-rule); }
.inputline label { color: var(--color-muted); font-size: var(--text-xs); white-space: nowrap; }
.inputline input { flex: 1 1 auto; height: 36px; min-width: 0; padding: 0 var(--space-sm); background: var(--color-paper-3); border: var(--rule-hair) solid var(--color-muted); border-radius: var(--radius-pill); color: var(--color-ink); }
.inputline input:hover { border-color: var(--color-ink-2); }
.btn-primary { height: 36px; padding: 0 var(--space-md); border: var(--rule-hair) solid var(--color-accent); border-radius: var(--radius-pill); background: var(--color-accent); color: var(--color-accent-ink); font-weight: 500; white-space: nowrap; cursor: pointer; transition: background-color var(--dur-micro) var(--ease-out); }
.btn-primary:hover { background: color-mix(in oklab, var(--color-accent) 88%, var(--color-ink)); }
.btn-primary:active { background: color-mix(in oklab, var(--color-accent) 80%, var(--color-ink)); }
.btn-primary:disabled { background: var(--color-paper-3); border-color: var(--color-rule-2); color: var(--color-muted); cursor: not-allowed; }
.inputline .hint { color: var(--color-muted); font-size: var(--text-xs); white-space: nowrap; }
.notice { color: var(--color-ok); font-size: var(--text-xs); white-space: nowrap; }
.statusbar { flex: 0 0 auto; display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-md); padding: var(--space-2xs) var(--space-md); background: var(--color-paper-2); border-top: var(--rule-hair) solid var(--color-rule); color: var(--color-muted); font-size: var(--text-xs); }
.statusmeta { display: flex; align-items: baseline; gap: var(--space-md); }
.poweredby { color: var(--color-muted); }
.poweredby b { color: var(--color-ink-2); font-weight: 500; }
.errornote { color: var(--color-bad); padding: var(--space-xs) var(--space-sm); border-bottom: var(--rule-hair) solid var(--color-bad); background: var(--color-bad-soft); }
.noscript { padding: var(--space-md); color: var(--color-muted); }
@media (max-width: 60rem) {
  .split { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1.2fr) minmax(0, 1fr); }
  .summary { gap: var(--space-lg); }
  .topbar { gap: var(--space-sm); }
  .topmeta { display: none; }
  .inputline .hint, .inputline .notice { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  *:not(.keep-motion), *:not(.keep-motion)::before, *:not(.keep-motion)::after { animation-duration: 0.01ms !important; animation-iteration-count: 1 !important; transition-duration: 0.01ms !important; scroll-behavior: auto !important; }
}
</style>
</head>
<body>
<div class="app">
  <header class="topbar">
    <div class="brand"><img class="logomark" src="${LOGO_MARK_URI}" alt="Ncode 徽标"><span class="wordmark">Ncode</span><span class="runlabel" id="runlabel"></span></div>
    <nav class="tabs" id="tabbar" aria-label="视图"></nav>
    <div class="topmeta measured" id="topmeta"></div>
  </header>

  <div id="view">
  <main class="view dash" id="dashview">
    <div class="errornote" id="conn" hidden>连接中断，正在重试。</div>
    <section class="summary" id="summary" aria-label="态势汇总"></section>
    <div class="split" id="split">
      <section class="panel">
        <div class="panel-hd"><h2>资产台账</h2><span class="hd-meta measured" id="assetcount"></span></div>
        <div class="panel-bd">
          <table>
            <thead><tr><th>状态</th><th>资产</th><th>轮次</th><th>操作者</th><th>用时 / 剩余 60m</th><th>findings</th></tr></thead>
            <tbody id="assets"><tr><td colspan="6"><div class="empty">载入中。</div></td></tr></tbody>
          </table>
        </div>
      </section>
      <div class="splitter" id="splitter" role="separator" aria-orientation="vertical" aria-label="调整左右栏宽度"></div>
      <section class="panel">
        <div class="panel-hd"><h2 id="rephd">渗透报告</h2><span class="hd-meta measured" id="repmeta"></span><div class="seg" id="repseg"><button type="button" data-m="report" aria-pressed="true">报告</button><button type="button" data-m="asset" aria-pressed="false">任务日志</button></div></div>
        <div class="panel-bd report" id="report"></div>
      </section>
    </div>
  </main>

  <main class="view streamview" id="streamview" hidden>
    <div class="stream" id="stream"></div>
    <div class="scene" id="strip"></div>
  </main>
  </div>

  <form class="inputline" id="inputline" hidden></form>
  <div id="scopepanel" hidden style="position:fixed;left:12px;bottom:44px;z-index:60;width:440px;max-width:92vw;background:#0b1220;color:#dbeafe;border:1px solid #334155;border-radius:8px;padding:10px;font:12px/1.5 ui-monospace,SFMono-Regular,monospace;box-shadow:0 8px 24px rgba(0,0,0,.45)">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px"><b>scope.json</b><span id="scopepath" style="opacity:.7"></span></div>
    <textarea id="scopeta" spellcheck="false" style="width:100%;height:180px;box-sizing:border-box;background:#0f172a;color:#dbeafe;border:1px solid #334155;border-radius:6px;padding:6px;resize:vertical"></textarea>
    <div style="margin-top:6px;display:flex;gap:8px;align-items:center">
      <button type="button" id="scopesave" style="background:#1d4ed8;color:#fff;border:0;border-radius:6px;padding:4px 12px;cursor:pointer">保存</button>
      <button type="button" id="scoperevert" style="background:transparent;color:#94a3b8;border:1px solid #334155;border-radius:6px;padding:4px 12px;cursor:pointer">还原</button>
      <span id="scopemsg" style="opacity:.75"></span>
    </div>
  </div>
  <footer class="statusbar" id="statusbar"><span id="status"></span><span class="statusmeta"><button type="button" id="scopebtn" style="background:transparent;color:#94a3b8;border:0;cursor:pointer;font:inherit;padding:0 8px 0 0">Scope</button><span class="poweredby">Powered by <b>N0b1e6</b></span><span class="measured">本机 / 127.0.0.1</span></span></footer>
</div>
<noscript><p class="noscript">此界面需要 JavaScript。</p></noscript>
<script>
var state = { tabs: [{ id: "dash", label: "态势" }, { id: "main", label: "主会话" }], streams: {}, strip: "", status: "", dash: null };
var active = "dash";
var drafts = {};
var notice = "";
var rendered = {};
var selected = null;
var reportData = null;
var reportLoading = true;
var repMode = "report";
var toolLog = { key: "", rows: [], after: 0, shown: 0 };
var stateError = false;

function esc(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function BT() { return String.fromCharCode(96); }
function NL() { return String.fromCharCode(10); }

function mdInline(s) {
  var e = esc(s);
  var b = BT();
  e = e.replace(new RegExp(b + "([^" + b + NL() + "]+)" + b, "g"), "<code>$1</code>");
  e = e.replace(/\\*\\*([^*\\n]+)\\*\\*/g, "<b>$1</b>");
  e = e.replace(/\\*([^*\\n]+)\\*(?!\\*)/g, "<i>$1</i>");
  e = e.replace(/\\[([^\\]]+)\\]\\(([^)\\s]+)\\)/g, "<code>$1</code> ($2)");
  return e;
}
function mdTable(rows) {
  var cells = [];
  for (var i = 0; i < rows.length; i++) {
    var line = rows[i].replace(/^\\s*\\|/, "").replace(/\\|\\s*$/, "");
    if (/^\\s*[-: ]+$/.test(line)) continue;
    cells.push(line.split("|").map(function (c) { return c.trim(); }));
  }
  if (!cells.length) return "";
  var out = "<table class='mdtable'>";
  for (var r = 0; r < cells.length; r++) {
    var tag = r === 0 ? "th" : "td";
    out += "<tr>";
    for (var c = 0; c < cells[r].length; c++) out += "<" + tag + ">" + mdInline(cells[r][c]) + "</" + tag + ">";
    out += "</tr>";
  }
  return out + "</table>";
}
function md(s) {
  var lines = String(s).split(NL());
  var out = [];
  var i = 0;
  while (i < lines.length) {
    var line = lines[i];
    if (/^\\s*\\|.*\\|\\s*$/.test(line)) {
      var block = [];
      while (i < lines.length && /^\\s*\\|.*\\|\\s*$/.test(lines[i])) { block.push(lines[i]); i++; }
      out.push(mdTable(block));
      continue;
    }
    if (/^\\s*[-*]{3,}\\s*$/.test(line)) { out.push("<hr>"); i++; continue; }
    var h = /^#{1,4}\\s+(.*)$/.exec(line);
    if (h) { out.push("<b>" + mdInline(h[1]) + "</b>"); i++; continue; }
    out.push(mdInline(line));
    i++;
  }
  return out.join(NL());
}
function argsPreview(e) {
  var args = e.args ? JSON.stringify(e.args) : "";
  if (args.length > 140) args = args.slice(0, 137) + "...";
  return args;
}
function renderEntry(e) {
  if (e.kind === "tool") {
    return "<details class='tool'><summary><span class='tname'>" + esc(e.tool || "tool") + "</span> <span class='targs'>" + esc(argsPreview(e)) + "</span></summary><div class='fullargs'>" + esc(JSON.stringify(e.args == null ? {} : e.args, null, 2)) + "</div></details>";
  }
  if (e.kind === "result" || e.kind === "error") {
    var text = String(e.text || "");
    var lines = text.split(NL());
    var cls = e.kind === "error" ? "result err" : "result";
    if (lines.length > 3) {
      return "<details class='" + cls + "'><summary>" + lines.length + " 行结果，展开</summary><div class='rbody'>" + md(text) + "</div></details>";
    }
    return "<div class='" + cls + "'>" + md(text) + "</div>";
  }
  if (e.kind === "thinking") {
    return "<details class='msg thinking' open><summary>思考过程</summary><div>" + md(e.text || "") + "</div></details>";
  }
  if (e.kind === "event") return "<div class='event'>" + esc(e.text) + "</div>";
  if (e.kind === "user") return "<div class='msg user'>" + md(e.text || "") + "</div>";
  return "<div class='msg assistant'>" + md(e.text || "") + "</div>";
}

var ST_LABEL = { discovered: "待领", queued: "队列", in_progress: "进行中", breached: "已通关", exhausted: "已穷尽", failed: "失败", superseded: "已取代" };
var ST_RANK = { in_progress: 0, queued: 1, discovered: 2, failed: 3, exhausted: 4, breached: 5, superseded: 6 };
var ST_CHIP = { in_progress: "run", breached: "ok", failed: "fail", exhausted: "hot" };
var TASK_LABEL = { pending: "待领取", running: "进行中", done: "已结束", failed: "失败" };
var KIND_LABEL = { vuln: "漏洞", shell: "控制权", info: "信息", fact: "事实", vector: "方向" };

function stLabel(s) { return ST_LABEL[s] || s; }
function taskLabel(s) { return TASK_LABEL[s] || s; }
function chip(s, cls) { return "<span class='chip " + (ST_CHIP[s] || "") + (cls ? " " + cls : "") + "'>" + esc(stLabel(s)) + "</span>"; }

function findTab(id) {
  for (var i = 0; i < state.tabs.length; i++) if (state.tabs[i].id === id) return state.tabs[i];
  return null;
}

function setHash() {
  var h = "#/" + active + (active === "dash" && selected ? "/" + selected : "");
  if (location.hash !== h) history.replaceState(null, "", h);
}
function readHash() {
  var m = String(location.hash || "").match(/^#\\/(dash|main|[^/]+)(?:\\/(\\d+))?$/);
  if (!m) return;
  active = m[1];
  if (active === "dash" && m[2]) selected = Number(m[2]);
}

function renderTabs() {
  var el = document.getElementById("tabbar");
  el.innerHTML = "";
  for (var i = 0; i < state.tabs.length; i++) {
    var t = state.tabs[i];
    var b = document.createElement("button");
    b.type = "button";
    b.className = "tab";
    b.setAttribute("aria-selected", t.id === active ? "true" : "false");
    b.innerHTML = esc(t.label) + (t.tgt ? " <span class='tab-target'>" + esc(t.tgt) + "</span>" : "");
    b.onclick = (function (id) { return function () { switchTo(id); }; })(t.id);
    el.appendChild(b);
    if (t.id === active) b.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

function switchTo(id) {
  if (id === active) return;
  active = id;
  if (active !== "dash") selected = selected;
  renderTabs();
  renderViews();
  setHash();
}

function renderViews() {
  var dash = document.getElementById("dashview");
  var stream = document.getElementById("streamview");
  var form = document.getElementById("inputline");
  if (active === "dash") {
    dash.hidden = false;
    stream.hidden = true;
    form.hidden = true;
  } else {
    dash.hidden = true;
    stream.hidden = false;
    form.hidden = false;
    updateStream(true);
    updateScene();
    renderInputline();
  }
}

function fmtMinutes(row) {
  if (row.elapsed_min == null) return "—";
  return row.elapsed_min + "m";
}

function renderSummary(d) {
  var el = document.getElementById("summary");
  var c = d.counts || {};
  var total = 0;
  for (var k in c) total += Number(c[k] || 0);
  var items = [
    ["资产", total, ""],
    ["已通关", c.breached || 0, "ok"],
    ["进行中", c.in_progress || 0, "accent"],
    ["队列", c.queued || 0, "cool"],
    ["findings", d.findings || 0, "cool"],
    ["凭证", d.creds || 0, "cool"]
  ];
  var h = "";
  for (var i = 0; i < items.length; i++) {
    h += "<div class='stat'><span class='stat-label'>" + items[i][0] + "</span><span class='stat-value measured " + items[i][2] + "'>" + items[i][1] + "</span></div>";
  }
  h += "<button type='button' class='runlogbtn' data-m='run' aria-pressed='" + (repMode === "run" ? "true" : "false") + "'>调度日志</button>";
  el.innerHTML = h;
}

function sortedAssets(d) {
  var a = (d.assets || []).slice();
  a.sort(function (x, y) {
    var rx = ST_RANK[x.status] == null ? 9 : ST_RANK[x.status];
    var ry = ST_RANK[y.status] == null ? 9 : ST_RANK[y.status];
    if (rx !== ry) return rx - ry;
    if (x.priority !== y.priority) return y.priority - x.priority;
    return x.id - y.id;
  });
  return a;
}

function renderAssets(d) {
  var tb = document.getElementById("assets");
  var rows = sortedAssets(d);
  var focused = document.activeElement && document.activeElement.closest ? document.activeElement.closest("tr[data-id]") : null;
  var keepFocus = focused ? focused.getAttribute("data-id") : null;
  document.getElementById("assetcount").textContent = rows.length + " 行";
  var h = "";
  for (var i = 0; i < rows.length; i++) {
    var a = rows[i];
    var quiet = a.status === "breached" || a.status === "exhausted" || a.status === "failed" || a.status === "superseded";
    h += "<tr tabindex='0' aria-selected='" + (a.id === selected ? "true" : "false") + "' class='" + (quiet ? "quiet" : "") + "' data-id='" + a.id + "'>" +
      "<td>" + chip(a.status) + "</td>" +
      "<td class='asset-key' title='" + esc(a.key) + "'>" + esc(a.key) + "</td>" +
      "<td class='num'>" + (a.round ? "R" + a.round : "—") + "</td>" +
      "<td class='worker'>" + (a.worker ? esc(a.worker) : "—") + "</td>" +
      "<td class='time'>" + fmtMinutes(a) + "</td>" +
      "<td class='num'>" + a.findings + "</td>" +
      "</tr>";
  }
  tb.innerHTML = h || "<tr><td colspan='6'><div class='empty'>还没有资产。主代理登记后会出现在这里。</div></td></tr>";
  var trs = tb.querySelectorAll("tr[data-id]");
  for (var j = 0; j < trs.length; j++) {
    trs[j].onclick = function () { selectAsset(Number(this.getAttribute("data-id"))); };
    trs[j].onkeydown = function (ev) {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); selectAsset(Number(this.getAttribute("data-id"))); }
    };
  }
  if (keepFocus) {
    var again = tb.querySelector("tr[data-id='" + keepFocus + "']");
    if (again) again.focus();
  }
}

function selectAsset(id) {
  selected = id;
  setHash();
  var trs = document.querySelectorAll("#assets tr[data-id]");
  for (var i = 0; i < trs.length; i++) trs[i].setAttribute("aria-selected", Number(trs[i].getAttribute("data-id")) === id ? "true" : "false");
  loadReport();
  if (repMode !== "report") loadToolLog();
}

function repSection(title, body) {
  return "<section class='sec'><h3>" + esc(title) + "</h3>" + (body || "<div class='empty'>暂无</div>") + "</section>";
}

function entryHtml(when, kind, who, what, sub) {
  var h = "<div class='entry'>";
  if (when) h += "<span class='when'>" + esc(when) + "</span>";
  if (kind) h += "<span class='kind'>" + esc(kind) + "</span>";
  if (who) h += "<span class='who'>" + esc(who) + "</span>";
  h += "<span class='what'>" + esc(what) + "</span>";
  if (sub) h += "<div class='sub'>" + esc(sub) + "</div>";
  return h + "</div>";
}

function shortTime(ts) {
  if (!ts) return "";
  var s = String(ts);
  var t = s.indexOf("T") >= 0 ? s.slice(s.indexOf("T") + 1, s.indexOf("T") + 6) : s.slice(11, 16);
  return t || s;
}

function renderReport() {
  if (repMode !== "report") { renderToolLog(); return; }
  var box = document.getElementById("report");
  var hd = document.getElementById("rephd");
  var meta = document.getElementById("repmeta");
  if (selected == null) { hd.textContent = "渗透报告"; meta.textContent = ""; box.innerHTML = "<div class='empty'>从左侧台账选择一项资产。</div>"; return; }
  var row = null;
  var assets = (state.dash && state.dash.assets) || [];
  for (var i = 0; i < assets.length; i++) if (assets[i].id === selected) { row = assets[i]; break; }
  hd.textContent = "渗透报告";
  meta.textContent = row ? "第 " + row.round + " 次领取 / findings " + row.findings : "";
  if (reportLoading && (!reportData || reportData.id !== selected)) {
    box.innerHTML = "<div class='skeleton'><div class='sk-line short'></div><div class='sk-line'></div><div class='sk-line mid'></div><div class='sk-line'></div></div>";
    return;
  }
  var R = reportData && reportData.id === selected ? reportData : null;
  if (!R) { box.innerHTML = "<div class='empty'>读取失败，下一次轮询自动重试。</div>"; return; }
  var h = "<div class='rep-head'>" + chip(R.status) + "<h3>" + esc(R.key) + "</h3></div>";
  h += "<div class='rep-meta'><span>第 <span class='measured'>" + R.spawn_count + "</span> 次领取</span><span>findings <span class='measured'>" + R.findings.length + "</span></span><span>资产 <span class='measured'>#" + R.id + "</span></span></div>";
  if (R.description) h += "<p class='desc'>" + esc(R.description) + "</p>";
  var results = [], facts = [], creds = [];
  for (var f = 0; f < R.findings.length; f++) {
    var x = R.findings[f];
    if (x.kind === "vuln" || x.kind === "shell" || x.kind === "info") results.push(x);
    else facts.push(x);
  }
  h += repSection("成果", results.map(function (x) { return entryHtml(shortTime(x.ts), KIND_LABEL[x.kind] || x.kind, "", x.detail, x.evidence_ref ? "证据 " + x.evidence_ref : ""); }).join(""));
  h += repSection("已验证事实", facts.map(function (x) { return entryHtml(shortTime(x.ts), KIND_LABEL[x.kind] || x.kind, "", x.detail, ""); }).join(""));
  h += repSection("凭证", R.creds.map(function (c) { return entryHtml(shortTime(c.ts), c.kind || "凭证", "", (c.username ? c.username + " : " : "") + c.secret, ""); }).join(""));
  h += repSection("领取记录", R.tasks.map(function (t) { return entryHtml(shortTime(t.started_at), "R" + t.round, t.worker_id, taskLabel(t.state), t.summary || ""); }).join(""));
  box.innerHTML = h;
}

function loadReport() {
  if (selected == null) { reportData = null; renderReport(); return; }
  reportLoading = true;
  renderReport();
  fetch("/api/asset/" + selected)
    .then(function (r) { return r.json(); })
    .then(function (j) { reportData = j && j.id ? j : null; reportLoading = false; renderReport(); })
    .catch(function () { reportLoading = false; reportData = null; renderReport(); });
}

// 日志值还原：toolresults 里 input/content 是 JSON 串（字符串转义/数组块），
// 直接显示会把换行转义挤成一行——解析后字符串取原文、对象格式化缩进，再交给 md() 渲染
function fmtLogValue(raw, n) {
  var t = String(raw == null ? "" : raw);
  try {
    var v = JSON.parse(t);
    if (typeof v === "string") t = v;
    else t = JSON.stringify(v, null, 2);
  } catch (e) { /* 非 JSON 原样 */ }
  return t.length > n ? t.slice(0, n) + "…" : t;
}

function tlEntryHtml(r) {
  var args = r.input ? String(r.input).replace(/\\s+/g, " ").trim() : "";
  if (args.length > 140) args = args.slice(0, 137) + "...";
  var head = "<summary><span class='when'>" + esc(shortTime(r.ts)) + "</span><b>" + esc(r.tool) + "</b>" + (args ? "<span class='targs'>" + esc(args) + "</span>" : "") + (r.is_error ? "<span class='tl-badge'>失败</span>" : "") + "</summary>";
  var body = "";
  if (r.input) body += "<div class='tl-sec'><span class='tl-label'>输入</span><pre class='tl-in'>" + md(fmtLogValue(r.input, 4000)) + "</pre></div>";
  if (r.content) body += "<div class='tl-sec'><span class='tl-label'>输出</span><pre class='tl-out'>" + md(fmtLogValue(r.content, 4000)) + "</pre></div>";
  return "<details class='tl" + (r.is_error ? " tl-err" : "") + "'>" + head + "<div class='tl-body'>" + body + "</div></details>";
}

// full=true 重建容器（切换资产/模式）；否则只增量追加新行——已展开的条目轮询后保持展开
function renderToolLog(full) {
  var box = document.getElementById("report");
  var hd = document.getElementById("rephd");
  var meta = document.getElementById("repmeta");
  hd.textContent = repMode === "run" ? "调度日志" : "任务日志";
  meta.textContent = toolLog.rows.length ? toolLog.rows.length + " 条" : "";
  if (repMode === "asset" && selected == null) { box.innerHTML = "<div class='empty'>从左侧台账选择一项资产。</div>"; toolLog.shown = 0; return; }
  if (repMode === "run" && !(state.dash && state.dash.run)) { box.innerHTML = "<div class='empty'>还没有运行数据。主代理建立 run 后自动刷新。</div>"; toolLog.shown = 0; return; }
  if (!toolLog.rows.length) { box.innerHTML = "<div class='empty'>暂无工具调用，开始执行后自动刷新。</div>"; toolLog.shown = 0; return; }
  var wrap = box.querySelector(".toollog");
  var rebuild = !wrap || !!full;
  var near = !rebuild && box.scrollTop + box.clientHeight >= box.scrollHeight - 24;
  if (rebuild) {
    box.innerHTML = "<div class='toollog'></div>";
    wrap = box.querySelector(".toollog");
    toolLog.shown = 0;
  }
  for (; toolLog.shown < toolLog.rows.length; toolLog.shown++) {
    var holder = document.createElement("div");
    holder.innerHTML = tlEntryHtml(toolLog.rows[toolLog.shown]);
    wrap.appendChild(holder.firstChild);
  }
  if (rebuild || near) box.scrollTop = box.scrollHeight;
}

function loadToolLog() {
  var key = repMode + ":" + (repMode === "run" ? (state.dash && state.dash.run ? state.dash.run.id : 0) : (selected == null ? 0 : selected));
  var keyChanged = key !== toolLog.key;
  if (keyChanged) toolLog = { key: key, rows: [], after: 0, shown: 0 };
  var id = repMode === "run" ? (state.dash && state.dash.run ? state.dash.run.id : null) : selected;
  if (id == null) { renderToolLog(keyChanged); return; }
  fetch("/api/" + (repMode === "run" ? "run" : "asset") + "/" + id + "/tools?after=" + toolLog.after)
    .then(function (r) { return r.json(); })
    .then(function (j) {
      var rows = (j && j.rows) || [];
      for (var i = 0; i < rows.length; i++) toolLog.rows.push(rows[i]);
      var rebuilt = false;
      if (toolLog.rows.length > 500) { toolLog.rows = toolLog.rows.slice(toolLog.rows.length - 500); rebuilt = true; }
      if (rows.length) toolLog.after = rows[rows.length - 1].id;
      renderToolLog(keyChanged || rebuilt);
    })
    .catch(function () { renderToolLog(false); });
}

function renderInputline() {
  var el = document.getElementById("inputline");
  if (active === "main") {
    el.innerHTML = "<label for='mainin'>主会话</label><input id='mainin' autocomplete='off' placeholder='Enter 发送，终端亦可输入'><button class='btn-primary' type='submit'>发送</button><span class='hint'>回复进入主会话</span><span class='notice' id='notice'>" + esc(notice) + "</span>";
    var minp = document.getElementById("mainin");
    minp.value = drafts["main"] || "";
    minp.oninput = function () { drafts["main"] = this.value; };
    el.onsubmit = function (ev) { ev.preventDefault(); sendMain(minp.value); };
  } else {
    var tab = findTab(active);
    if (!tab) { el.innerHTML = "<span class='hint'>载入 worker 会话…</span>"; return; }
    el.innerHTML = "<label for='coach'>教练指令</label><input id='coach' autocomplete='off' placeholder='发送给 " + esc(tab.label) + "'><button class='btn-primary' type='submit'>发送</button><span class='hint'>只传已验证事实与约束变化</span><span class='notice' id='notice'>" + esc(notice) + "</span>";
    var inp = document.getElementById("coach");
    inp.value = drafts[active] || "";
    inp.oninput = function () { drafts[active] = this.value; };
    el.onsubmit = function (ev) { ev.preventDefault(); sendCoach(active, inp.value); };
  }
}

function updateScene() {
  var el = document.getElementById("strip");
  if (active === "main") { el.hidden = false; el.innerHTML = esc(state.strip || "暂无运行中的 worker。"); }
  else { el.hidden = true; el.innerHTML = ""; }
}

function updateNotice() {
  var n = document.getElementById("notice");
  if (n) n.textContent = notice;
}

function sendCoach(id, text) {
  if (!text || !text.trim()) return;
  fetch("/api/coach", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: id, text: text }) })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      notice = j.ok ? "已发送" : "发送失败 " + (j.error || "");
      if (j.ok) { drafts[id] = ""; var inp = document.getElementById("coach"); if (inp) inp.value = ""; }
      updateNotice();
    });
}
function sendMain(text) {
  if (!text || !text.trim()) return;
  fetch("/api/main", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: text }) })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      notice = j.ok ? "已发送" : "发送失败 " + (j.error || "");
      if (j.ok) { drafts["main"] = ""; var inp = document.getElementById("mainin"); if (inp) inp.value = ""; }
      updateNotice();
    });
}

function toggleScope() {
  var panel = document.getElementById("scopepanel");
  if (panel.hidden) {
    fetch("/api/scope").then(function (r) { return r.json(); }).then(function (j) {
      document.getElementById("scopepath").textContent = j.path || "";
      document.getElementById("scopeta").value = j.exists ? (j.raw || "") : JSON.stringify(j.scope || {}, null, 2);
      document.getElementById("scopemsg").textContent = j.exists ? "" : "scope.json 不存在，保存后创建";
      panel.hidden = false;
    });
  } else { panel.hidden = true; }
}
function saveScope() {
  var raw = document.getElementById("scopeta").value;
  fetch("/api/scope", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ raw: raw }) })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      var msg = document.getElementById("scopemsg");
      if (j.ok) { msg.textContent = "已保存，立即生效"; notice = "scope.json 已更新"; updateNotice(); }
      else { msg.textContent = "保存失败：" + (j.error || ""); }
    });
}
function revertScope() {
  fetch("/api/scope").then(function (r) { return r.json(); }).then(function (j) {
    document.getElementById("scopeta").value = j.raw || "";
    document.getElementById("scopemsg").textContent = "已还原为当前文件内容";
  });
}
document.getElementById("scopebtn").addEventListener("click", toggleScope);
document.getElementById("scopesave").addEventListener("click", saveScope);
document.getElementById("scoperevert").addEventListener("click", revertScope);

function updateStream(full) {
  var box = document.getElementById("stream");
  var entries = state.streams[active] || [];
  var r = rendered[active] || { n: 0, first: -1 };
  var firstSeq = entries.length ? (entries[0].seq || 0) : 0;
  var reset = !!full || firstSeq !== r.first || entries.length < r.n;
  if (reset) { box.innerHTML = ""; r = { n: 0, first: firstSeq }; }
  // 只在用户贴底阅读时跟随新消息；向上翻看历史时不打断
  var near = !reset && box.scrollTop + box.clientHeight >= box.scrollHeight - 24;
  if (entries.length > r.n) {
    for (var i = r.n; i < entries.length; i++) {
      var wrap = document.createElement("div");
      wrap.innerHTML = renderEntry(entries[i]);
      box.appendChild(wrap);
    }
    r.n = entries.length;
    if (reset || near) box.scrollTop = box.scrollHeight;
  }
  rendered[active] = r;
}

var lastDashJson = "";
function poll() {
  fetch("/api/state").then(function (r) { return r.json(); }).then(function (j) {
    stateError = false;
    document.getElementById("conn").hidden = true;
    var tabsChanged = JSON.stringify(j.tabs) !== JSON.stringify(state.tabs);
    var stripChanged = j.strip !== state.strip;
    var dashJson = JSON.stringify(j.dash || null);
    state = j;
    document.getElementById("runlabel").textContent = j.dash && j.dash.run ? "run #" + j.dash.run.id + " / " + j.dash.run.target : "";
    document.getElementById("topmeta").textContent = j.dash ? "findings " + j.dash.findings : "";
    if (tabsChanged) { renderTabs(); if (active !== "dash" && active !== "main" && findTab(active)) renderInputline(); }
    if (active !== "dash" && !findTab(active)) { active = "dash"; renderTabs(); renderViews(); setHash(); }
    if (active === "dash") {
      if (!j.dash) {
        reportLoading = false;
        document.getElementById("summary").innerHTML = "";
        document.getElementById("assets").innerHTML = "<tr><td colspan='6'><div class='empty'>还没有运行数据。主代理建立 run 后自动刷新。</div></td></tr>";
        renderReport();
      } else {
        if (dashJson !== lastDashJson) {
          lastDashJson = dashJson;
          renderSummary(j.dash);
          renderAssets(j.dash);
          if (selected == null && j.dash.assets.length) selectAsset(sortedAssets(j.dash)[0].id);
          else if (selected != null) {
            var row = null;
            for (var i = 0; i < j.dash.assets.length; i++) if (j.dash.assets[i].id === selected) row = j.dash.assets[i];
            if (!row) { selected = null; reportData = null; }
            else if (!reportData || reportData.id !== selected || reportData.findings.length !== row.findings) loadReport();
          }
          if (repMode === "report") renderReport();
          else loadToolLog();
        }
      }
    } else {
      if (stripChanged) updateScene();
      updateStream(false);
    }
    document.getElementById("status").textContent = stateError ? "连接中断，正在重试" : (j.status || "");
  }).catch(function () {
    stateError = true;
    document.getElementById("status").textContent = "连接中断，正在重试";
    document.getElementById("conn").hidden = false;
  }).finally(function () { setTimeout(poll, 1000); });
}

function setRepMode(m) {
  repMode = m;
  var bs = document.querySelectorAll("#repseg button[data-m]");
  for (var i = 0; i < bs.length; i++) bs[i].setAttribute("aria-pressed", bs[i].getAttribute("data-m") === m ? "true" : "false");
  var rb = document.querySelector(".runlogbtn");
  if (rb) rb.setAttribute("aria-pressed", m === "run" ? "true" : "false");
  if (repMode === "report") renderReport();
  else loadToolLog();
}
document.getElementById("repseg").onclick = function (ev) {
  var b = ev.target.closest("button[data-m]");
  if (b) setRepMode(b.getAttribute("data-m"));
};
// 调度日志入口在态势汇总行：点按切换，再点回报告
document.getElementById("summary").onclick = function (ev) {
  if (!ev.target.closest(".runlogbtn")) return;
  setRepMode(repMode === "run" ? "report" : "run");
};
// 左右栏拖拽：按住分隔条调整资产台账/右栏宽度比
(function () {
  var sp = document.getElementById("splitter");
  var split = document.getElementById("split");
  if (!sp || !split) return;
  var dragging = false;
  sp.addEventListener("pointerdown", function (ev) {
    dragging = true;
    sp.classList.add("dragging");
    sp.setPointerCapture(ev.pointerId);
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    ev.preventDefault();
  });
  sp.addEventListener("pointermove", function (ev) {
    if (!dragging) return;
    var r = split.getBoundingClientRect();
    var left = Math.max(320, Math.min(ev.clientX - r.left, r.width - 380));
    split.style.gridTemplateColumns = left + "px 6px minmax(340px, 1fr)";
  });
  var end = function () {
    if (!dragging) return;
    dragging = false;
    sp.classList.remove("dragging");
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
  };
  sp.addEventListener("pointerup", end);
  sp.addEventListener("pointercancel", end);
})();
readHash();
var first = true;
renderTabs();
renderViews();
renderReport();
poll();
</script>
</body>
</html>
`;
}

function sendJson(res: ServerResponse, code: number, body: unknown): void {
	const data = JSON.stringify(body);
	res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
	res.end(data);
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve) => {
		let buf = "";
		req.on("data", (c: Buffer) => {
			buf += c.toString("utf8");
			if (buf.length > 64 * 1024) resolve(buf.slice(0, 65536));
		});
		req.on("end", () => resolve(buf));
	});
}

let server: Server | undefined;
let boundPort = 0;
let readyResolve: (() => void) | undefined;
const ready = new Promise<void>((resolve) => {
	readyResolve = resolve;
});
/** 主会话输入回调（index.ts 注入 pi.sendMessage triggerTurn） */
let mainHandler: ((text: string) => void) | undefined;

/** 首次成功监听后 resolve；用于测试/调用方等待端口就绪 */
export function webUIReady(): Promise<void> {
	return ready;
}

export function startWebUI(notify?: (msg: string) => void, onMain?: (text: string) => void): void {
	mainHandler = onMain;
	if (server) return;
	const tryListen = (port: number, attemptsLeft: number): void => {
		const s = createServer(async (req, res) => {
			try {
				if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
					res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
					res.end(page());
					return;
				}
				if (req.method === "GET" && req.url === "/api/state") {
					sendJson(res, 200, buildState());
					return;
				}
				if (req.method === "GET" && req.url === "/api/scope") {
					const dir = projectDir();
					const file = scopeFilePath(dir);
					let raw = "";
					let exists = true;
					try {
						raw = readFileSync(file, "utf8");
					} catch {
						exists = false;
					}
					sendJson(res, 200, { path: file, exists: exists, scope: readScopeLive(dir), raw: raw });
					return;
				}
				const assetMatch = req.method === "GET" ? /^\/api\/asset\/(\d+)$/.exec(req.url ?? "") : null;
				if (assetMatch) {
					const report = dashProvider?.asset(Number(assetMatch[1]));
					if (!report) {
						sendJson(res, 404, { error: "not found" });
						return;
					}
					sendJson(res, 200, report);
					return;
				}
				const reqUrl = new URL(req.url ?? "/", "http://local");
				const toolsMatch = req.method === "GET" ? /^\/api\/(asset|run)\/(\d+)\/tools$/.exec(reqUrl.pathname) : null;
				if (toolsMatch) {
					const after = Number(reqUrl.searchParams.get("after") ?? "0") || 0;
					const id = Number(toolsMatch[2]);
					const rows =
						toolsMatch[1] === "asset" ? dashProvider?.assetTools(id, after) : dashProvider?.runTools(id, after);
					sendJson(res, 200, { rows: rows ?? [] });
					return;
				}
				if (req.method === "POST" && req.url === "/api/main") {
					const body = await readBody(req);
					let parsed: { text?: string } = {};
					try {
						parsed = JSON.parse(body);
					} catch {
						sendJson(res, 400, { ok: false, error: "无效 JSON" });
						return;
					}
					const text = String(parsed.text ?? "")
						.trim()
						.slice(0, 16_000);
					if (!text) {
						sendJson(res, 200, { ok: false, error: "内容为空" });
						return;
					}
					recordMain({ kind: "user", text });
					try {
						mainHandler?.(text);
						sendJson(res, 200, { ok: true });
					} catch {
						sendJson(res, 200, { ok: false, error: "主会话不可用" });
					}
					return;
				}
				if (req.method === "POST" && req.url === "/api/coach") {
					const body = await readBody(req);
					let parsed: { id?: string; text?: string } = {};
					try {
						parsed = JSON.parse(body);
					} catch {
						sendJson(res, 400, { ok: false, error: "无效 JSON" });
						return;
					}
					const id = String(parsed.id ?? "");
					const text = String(parsed.text ?? "").slice(0, 16_000);
					const result = await sendWorkerMessage(id, text);
					sendJson(res, 200, result);
					return;
				}
				if (req.method === "POST" && req.url === "/api/scope") {
					const body = await readBody(req);
					let parsedBody: { raw?: string } = {};
					try {
						parsedBody = JSON.parse(body);
					} catch {
						sendJson(res, 400, { ok: false, error: "无效 JSON" });
						return;
					}
					const raw = String(parsedBody.raw ?? "");
					const dir = projectDir();
					const prev = readScopeLive(dir);
					let next: ScopeConfigLike;
					try {
						next = validateScopeText(raw);
						enforceScopeRedLines(prev, next);
					} catch (e) {
						sendJson(res, 400, { ok: false, error: (e as Error).message });
						return;
					}
					const nextScope = writeScopeFile(dir, raw);
					const summary = `scope.json 更新（WebUI）：allowed_domains=${(nextScope.allowed_domains ?? []).length} allowed_cidrs=${(nextScope.allowed_cidrs ?? []).length} blocked=${(nextScope.blocked ?? []).length}${nextScope.time_window ? ` time_window=${nextScope.time_window}` : ""}`;
					try {
						scopeAudit?.("scope_config", "-", "update", summary);
					} catch {
						/* 留痕失败不阻塞写入 */
					}
					notify?.(summary);
					sendJson(res, 200, { ok: true, scope: nextScope });
					return;
				}
				res.writeHead(404);
				res.end();
			} catch {
				res.writeHead(500);
				res.end();
			}
		});
		s.on("error", () => {
			if (attemptsLeft > 0) tryListen(port + 1, attemptsLeft - 1);
		});
		s.listen(port, "127.0.0.1", () => {
			boundPort = port;
			server = s;
			s.unref();
			readyResolve?.();
			notify?.(`ncode WebUI: http://127.0.0.1:${port}`);
		});
	};
	tryListen(7654, 20);
}

export function webUIPort(): number {
	return boundPort;
}
