/**
 * postgres：PostgreSQL 客户端（pg 库）。query 执行 SQL / brute 口令尝试。
 * 支持经 pivot SOCKS5 打内网；md5/cleartext/SCRAM-SHA-256 认证由 pg 处理。
 */

import pg from "pg";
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

// pg 连接失败会挂起进程级监听器，压掉 MaxListeners 警告
pg.defaults.connectionTimeoutMillis ??= 10_000;

async function tryConnect(
	host: string,
	port: number,
	user: string,
	password: string,
	socks?: string,
	database?: string,
) {
	const stream = socks ? await socksDial(socks, host, port) : undefined;
	const client = new pg.Client({
		host,
		port,
		user,
		password,
		database,
		connectionTimeoutMillis: 10_000,
		statement_timeout: 30_000,
		...(stream ? { stream } : {}),
	} as pg.ClientConfig);
	// 连接建立后 stream 级 fatal 会 emit('error')，无监听会崩进程（查询失败本身走 promise reject 不受影响）
	client.on("error", () => {});
	try {
		if (stream) {
			// socks 拨号返回的 socket 已建立，pg 会对它再调 connect() 触发 EISCONN：置空 connect 并补发 'connect' 事件
			stream.connect = (() => undefined) as unknown as typeof stream.connect;
			setImmediate(() => stream.emit("connect"));
		}
		await client.connect();
		return client;
	} catch (e) {
		// pg 失败路径只半关闭不 destroy（僵尸 socket），主动销毁（含自定义 socks stream）
		try {
			stream?.destroy();
		} catch {
			/* ignore */
		}
		try {
			(client as unknown as { connection?: { stream?: { destroy: () => void } } }).connection?.stream?.destroy();
		} catch {
			/* ignore */
		}
		throw e;
	}
}

export function makePostgresTool(): ToolDefinition {
	return {
		name: "postgres",
		label: "PostgreSQL 客户端",
		description:
			'PostgreSQL 内生客户端（免临场写 psycopg 脚本）。action="query"：登录后执行一条 SQL，返回前 50 行。' +
			'action="brute"：users×passwords 逐个尝试（每用户命中即停，无 300 组合上限），成功的组合列出后记得 creds_add 入库。' +
			"socks 可指向 pivot 隧道打内网。口令优先用 creds_query。常见打法：query current_database()/version()/pg_tables/pg_shadow（需超权）。",
		promptSnippet: "postgres: PostgreSQL 查询/口令尝试（支持隧道）",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("query"), Type.Literal("brute")], {
				description: "query=执行 SQL；brute=口令尝试",
			}),
			host: Type.String({ description: "目标主机" }),
			port: Type.Optional(Type.Number({ description: "端口，默认 5432" })),
			username: Type.Optional(Type.String({ description: "用户名（brute 可省略，用 users；PG 默认 postgres）" })),
			password: Type.Optional(Type.String({ description: "密码" })),
			database: Type.Optional(Type.String({ description: "库名，默认 postgres" })),
			sql: Type.Optional(Type.String({ description: "query：SQL 语句" })),
			users: Type.Optional(Type.Array(Type.String(), { description: "brute：用户名列表" })),
			passwords: Type.Optional(Type.Array(Type.String(), { description: "brute：密码列表" })),
			socks: Type.Optional(Type.String({ description: "SOCKS5 代理 127.0.0.1:port（pivot 隧道）" })),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params) {
			const action = String(params.action ?? "");
			const host = String(params.host ?? "").trim();
			const port = Number(params.port ?? 5432);
			if (!host || !Number.isInteger(port) || port <= 0 || port > 65535)
				return text("参数错误：需要 host 与有效 port", true);
			const socks = params.socks ? String(params.socks) : undefined;
			const database = params.database ? String(params.database) : "postgres";

			if (action === "query") {
				const username = String(params.username ?? "").trim();
				const sql = String(params.sql ?? "").trim();
				if (!username || !sql) return text("参数错误：query 需要 username + sql", true);
				if (!params.password && !params.socks) return text("参数错误：需要 password", true);
				let client: Awaited<ReturnType<typeof tryConnect>>;
				try {
					client = await tryConnect(host, port, username, String(params.password ?? ""), socks, database);
				} catch (e) {
					return text(`PostgreSQL 连接失败 ${host}:${port}/${database}: ${(e as Error).message}`, true);
				}
				try {
					const res = await client.query(sql);
					const fields = res.fields?.map((f) => f.name) ?? [];
					const rows = (res.rows ?? []).slice(0, 50) as Record<string, unknown>[];
					const clip = (v: unknown) => {
						const s =
							v === null || v === undefined ? "NULL" : typeof v === "object" ? JSON.stringify(v) : String(v);
						return s.length > 120 ? `${s.slice(0, 120)}…` : s;
					};
					const body = rows.length
						? rows.map((r) => fields.map((n) => clip(r[n])).join(" | ")).join("\n")
						: "(无结果行)";
					return text(
						`PostgreSQL ${username}@${host}:${port}/${database} — ${sql.slice(0, 80)}\n[${fields.join(" | ")}]\n${body}${(res.rowCount ?? 0) > 50 ? `\n…（共 ${res.rowCount} 行，只显示 50）` : ""}`,
					);
				} finally {
					await client.end().catch(() => undefined);
				}
			}

			if (action === "brute") {
				const users = ((params.users as unknown[]) ?? []).map(String).filter(Boolean);
				const passwords = ((params.passwords as unknown[]) ?? []).map(String).filter(Boolean);
				if (!users.length || !passwords.length) return text("参数错误：brute 需要 users + passwords", true);
				const found: string[] = [];
				let tried = 0;
				let next = 0;
				// 服务端有应答（SQLSTATE 以数字开头）才算认证失败继续；连接层失败累计 3 次即中止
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
									const client = await tryConnect(host, port, user, pw, socks, database);
									await client.end().catch(() => undefined);
									found.push(`${user} / ${pw}`);
									break;
								} catch (e) {
									const code = String((e as { code?: string }).code ?? "");
									if (!/^\d/.test(code) && ++connectFails >= 3) aborted = true;
								}
							}
						}
					}),
				);
				return text(
					found.length
						? `PostgreSQL 爆破成功 ${found.length} 组（共试 ${tried} 次）：\n${found.map((f) => `- ${f}`).join("\n")}\n记得 creds_add 入库。`
						: `PostgreSQL 爆破无命中（共试 ${tried} 次${aborted ? "，连续连接失败已中止——目标可能不可达或已封禁" : ""}）。`,
				);
			}

			return text("参数错误：action 须为 query|brute", true);
		},
	};
}
