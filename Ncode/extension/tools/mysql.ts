/**
 * mysql：MySQL 客户端（mysql2 库）。query 执行 SQL / brute 口令尝试。
 * 支持经 pivot SOCKS5 打内网；mysql_native_password 与 caching_sha2_password 均由 mysql2 处理。
 */

import mysql from "mysql2/promise";
import { Type } from "@sinclair/typebox";
import { passwordForUser } from "../knowledge.ts";
import type { ToolDefinition } from "../pi-types.ts";
import { socksDial } from "./socks5.ts";

const BRUTE_LANES = 4;

const text = (s: string, isError = false) => ({
	content: [{ type: "text" as const, text: s }],
	...(isError ? { isError: true } : {}),
	details: {},
});

async function tryConnect(
	host: string,
	port: number,
	user: string,
	password: string,
	socks?: string,
	database?: string,
) {
	const stream = socks ? await socksDial(socks, host, port) : undefined;
	try {
		const conn = await mysql.createConnection({
			host,
			port,
			user,
			password,
			database,
			connectTimeout: 10_000,
			stream,
		});
		// 连接建立后 fatal 错误会 emit('error') 到内部 Connection，无监听会崩进程（查询失败本身走 promise reject 不受影响）
		(conn as unknown as { connection?: { on: (e: string, l: () => void) => void } }).connection?.on(
			"error",
			() => {},
		);
		return conn;
	} catch (e) {
		// 认证失败/握手失败时 mysql2 不保证销毁传入的自定义 stream，brute 会按口令数累积僵尸隧道 socket
		try {
			stream?.destroy();
		} catch {
			/* ignore */
		}
		throw e;
	}
}

export function makeMysqlTool(): ToolDefinition {
	return {
		name: "mysql",
		label: "MySQL 客户端",
		description:
			'MySQL 内生客户端（免临场写 pymysql 脚本）。action="query"：登录后执行一条 SQL（SELECT/SHOW 等），返回前 50 行。' +
			'action="brute"：users×passwords 逐个尝试（每用户命中即停，无 300 组合上限），成功的组合列出后记得 creds_add 入库。' +
			"socks 可指向 pivot 隧道打内网。口令优先用 creds_query 里的已获取凭证。常见打法：query version()/所有库/用户表/慢查询日志路径。",
		promptSnippet: "mysql: MySQL 查询/口令尝试（支持隧道）",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("query"), Type.Literal("brute")], {
				description: "query=执行 SQL；brute=口令尝试",
			}),
			host: Type.String({ description: "目标主机" }),
			port: Type.Optional(Type.Number({ description: "端口，默认 3306" })),
			username: Type.Optional(Type.String({ description: "用户名（brute 可省略，用 users）" })),
			password: Type.Optional(Type.String({ description: "密码" })),
			database: Type.Optional(Type.String({ description: "连接后选库（可选）" })),
			sql: Type.Optional(Type.String({ description: "query：SQL 语句" })),
			users: Type.Optional(Type.Array(Type.String(), { description: "brute：用户名列表" })),
			passwords: Type.Optional(Type.Array(Type.String(), { description: "brute：密码列表" })),
			socks: Type.Optional(Type.String({ description: "SOCKS5 代理 127.0.0.1:port（pivot 隧道）" })),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params) {
			const action = String(params.action ?? "");
			const host = String(params.host ?? "").trim();
			const port = Number(params.port ?? 3306);
			if (!host || !Number.isInteger(port) || port <= 0 || port > 65535)
				return text("参数错误：需要 host 与有效 port", true);
			const socks = params.socks ? String(params.socks) : undefined;

			if (action === "query") {
				const username = String(params.username ?? "").trim();
				const sql = String(params.sql ?? "").trim();
				if (!username || !sql) return text("参数错误：query 需要 username + sql", true);
				if (!params.password && !params.socks) return text("参数错误：需要 password", true);
				let conn: Awaited<ReturnType<typeof tryConnect>>;
				try {
					conn = await tryConnect(
						host,
						port,
						username,
						String(params.password ?? ""),
						socks,
						params.database ? String(params.database) : undefined,
					);
				} catch (e) {
					return text(`MySQL 连接失败 ${host}:${port}: ${(e as Error).message}`, true);
				}
				try {
					const [rows, fields] = (await conn.query({ sql, timeout: 30_000 })) as [unknown, { name: string }[]];
					const names = (fields ?? []).map((f) => f.name);
					const list = Array.isArray(rows) ? (rows as Record<string, unknown>[]).slice(0, 50) : [];
					const clip = (v: unknown) => {
						const s =
							v === null || v === undefined ? "NULL" : typeof v === "object" ? JSON.stringify(v) : String(v);
						return s.length > 120 ? `${s.slice(0, 120)}…` : s;
					};
					const body = list.length
						? list.map((r) => names.map((n) => clip(r[n])).join(" | ")).join("\n")
						: "(无结果行)";
					return text(
						`MySQL ${username}@${host}:${port} — ${sql.slice(0, 80)}\n[${names.join(" | ")}]\n${body}${Array.isArray(rows) && (rows as unknown[]).length > 50 ? `\n…（共 ${(rows as unknown[]).length} 行，只显示 50）` : ""}`,
					);
				} finally {
					await conn.end().catch(() => undefined);
				}
			}

			if (action === "brute") {
				const users = ((params.users as unknown[]) ?? []).map(String).filter(Boolean);
				const passwords = ((params.passwords as unknown[]) ?? []).map(String).filter(Boolean);
				if (!users.length || !passwords.length) return text("参数错误：brute 需要 users + passwords", true);
				const found: string[] = [];
				let tried = 0;
				let next = 0;
				// 连接层失败（errno 风格 code，如 ECONNREFUSED/ETIMEDOUT）累计 3 次即中止；
				// 服务端错误（ER_/PROTOCOL_/HANDSHAKE_）算认证失败继续
				let connectFails = 0;
				let aborted = false;
				await Promise.all(
					Array.from({ length: Math.min(BRUTE_LANES, users.length) }, async () => {
						while (next < users.length && !aborted) {
							const user = users[next++];
							for (const template of passwords) {
								if (aborted) break;
								const pw = passwordForUser(template, user);
								tried++;
								try {
									const conn = await tryConnect(host, port, user, pw, socks);
									await conn.end().catch(() => undefined);
									found.push(`${user} / ${pw}`);
									break;
								} catch (e) {
									if (/^E[A-Z]+$/.test(String((e as { code?: string }).code ?? "")) && ++connectFails >= 3)
										aborted = true;
								}
							}
						}
					}),
				);
				return text(
					found.length
						? `MySQL 爆破成功 ${found.length} 组（共试 ${tried} 次）：\n${found.map((f) => `- ${f}`).join("\n")}\n记得 creds_add 入库。`
						: `MySQL 爆破无命中（共试 ${tried} 次${aborted ? "，连续连接失败已中止——目标可能不可达或已封禁" : ""}）。`,
				);
			}

			return text("参数错误：action 须为 query|brute", true);
		},
	};
}
