/**
 * report：findings + 资产 + 审计 → 中文 markdown 报告（项目 report/ 目录）。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Type } from "@sinclair/typebox";
import { projectDir } from "../config.ts";
import type { ToolDefinition } from "../pi-types.ts";
import type { Store } from "../store.ts";

export interface ReportDeps {
	store: Store;
	currentRunId?: () => number | undefined;
}

const FIX_MAP: Record<string, string> = {
	弱口令: "修改为强密码并启用登录失败锁定；关闭不必要的管理入口。",
	sqli: "使用参数化查询/ORM，对输入做白名单校验；数据库账号最小权限。",
	xss: "对输出做 HTML 实体编码，启用 CSP；富文本输入用白名单过滤。",
	rce: "立即隔离受影响主机，升级组件至最新版本，排查是否已被植入后门。",
	文件上传: "限制上传类型与目录执行权限，文件重命名存储，独立域名/目录提供访问。",
	信息泄露: "移除敏感信息输出（报错详情/注释/备份文件），关闭目录列举。",
	未授权访问: "补齐鉴权与鉴权校验，接口默认拒绝，最小权限原则。",
	命令注入: "禁止拼接执行系统命令，使用参数化 API 与白名单校验。",
	ssrf: "校验出网目标白名单，禁止请求内网地址与云元数据端点。",
	反序列化: "升级组件版本，禁止反序列化不可信数据。",
};

function fixAdvice(kind: string): string {
	for (const key of Object.keys(FIX_MAP)) {
		if (kind.toLowerCase().includes(key.toLowerCase())) return FIX_MAP[key];
	}
	return "限制暴露面并升级至最新版本，按最小权限原则复核相关配置。";
}

export function makeReportTool(deps: ReportDeps): ToolDefinition {
	return {
		name: "report",
		label: "生成报告",
		description:
			"从 ncode.db 生成中文渗透测试报告（markdown）：资产概览、漏洞清单与证据、修复建议、范围决策审计。写入项目 report/ 目录并返回路径。",
		promptSnippet: "report: 从 db 生成渗透测试报告（markdown）",
		parameters: Type.Object({
			run_id: Type.Optional(Type.Number({ description: "战役 id；缺省最近创建的 run" })),
			out: Type.Optional(Type.String({ description: "输出文件路径；缺省 <项目>/report/<时间戳>.md" })),
		}),
		async execute(_toolCallId, params) {
			const runs = deps.store.listRuns();
			if (runs.length === 0) return { content: [{ type: "text", text: "无 run 数据" }], details: {}, isError: true };
			const runId = params.run_id ? Number(params.run_id) : (deps.currentRunId?.() ?? runs[0].id);
			const run = runs.find((r) => r.id === runId) ?? runs[0];

			const assets = deps.store.listAssets(runId, undefined, true) as Record<string, unknown>[];
			const counts = deps.store.countByStatus(runId);
			const findings = deps.store.listFindings(runId, { limit: 500 }) as Record<string, unknown>[];
			const auditRows = deps.store.listAudit(50) as Record<string, unknown>[];

			const assetsById = new Map(assets.map((a) => [Number(a.id), a]));
			const lines: string[] = [];
			lines.push(`# Ncode 渗透测试报告`);
			lines.push("");
			lines.push(`- 战役：${run.target_name}（run_id=${run.id}，开始于 ${run.started_at}）`);
			lines.push(`- 生成时间：${new Date().toLocaleString("zh-CN")}`);
			lines.push("");
			lines.push("## 资产概览");
			lines.push("");
			lines.push(
				Object.entries(counts)
					.map(([k, v]) => `${k}: ${v}`)
					.join(" / ") || "无资产",
			);
			lines.push("");
			lines.push("| id | 目标 | 状态 | 优先级 |");
			lines.push("|---|---|---|---|");
			for (const a of assets.slice(0, 100)) {
				lines.push(`| #${a.id} | ${a.asset_key ?? `#${a.id}`} | ${a.status} | ${a.priority} |`);
			}
			lines.push("");
			lines.push("## 漏洞与发现");
			lines.push("");
			if (findings.length === 0) lines.push("（无）");
			for (const f of findings) {
				const a = f.asset_id ? assetsById.get(Number(f.asset_id)) : undefined;
				const target = a ? a.asset_key || `#${a.id}` : "-";
				lines.push(`### [${f.kind}] ${String(f.detail).slice(0, 200)}`);
				lines.push(`- 资产：#${f.asset_id ?? "-"} ${target}`);
				lines.push(`- 证据：${f.evidence_ref ?? "-"}`);
				lines.push(`- 时间：${f.ts}`);
				lines.push(`- 修复建议：${fixAdvice(String(f.kind))}`);
				lines.push("");
			}
			lines.push("## 范围决策审计（最近 50 条）");
			lines.push("");
			lines.push("| 时间 | 工具 | 目标 | 决策 | 原因 |");
			lines.push("|---|---|---|---|---|");
			for (const r of auditRows) {
				lines.push(
					`| ${r.ts} | ${r.tool} | ${r.target ?? "-"} | ${r.decision} | ${String(r.reason ?? "").slice(0, 80)} |`,
				);
			}
			lines.push("");
			lines.push("> 本报告由 Ncode 确定性生成；漏洞证据请结合会话记录（evidence_ref 指向 tool_call id）复核。");

			const outPath = params.out
				? String(params.out)
				: join(projectDir(), "report", `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.md`);
			// dirname 兜底：out 为裸文件名时 dirname 返回 "."，不能把文件名本身当目录建
			mkdirSync(dirname(outPath), { recursive: true });
			writeFileSync(outPath, lines.join("\n"), "utf8");
			const text = `报告已生成：${outPath}\n资产 ${assets.length}（${Object.entries(counts)
				.map(([k, v]) => `${k} ${v}`)
				.join(", ")}），漏洞/发现 ${findings.length} 条`;
			return {
				content: [{ type: "text", text }],
				details: { path: outPath },
				structuredContent: { path: outPath, assets: assets.length, findings: findings.length, counts },
			};
		},
	};
}
