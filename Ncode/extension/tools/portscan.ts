/**
 * portscan：原生 TCP connect 扫描（net.Socket）。
 * CIDR 展开 + 端口列表/范围解析；async 池并发；开放端口尝试 banner grab。
 * ponytail: connect 扫描无 SYN 速率，web 资产场景足够；要 masscan 级速率时用外部工具。
 */

import { lookup } from "node:dns";
import { existsSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, Socket } from "node:net";
import { gunzipSync } from "node:zlib";
import { Type } from "@sinclair/typebox";
import type { NcodeConfig } from "../config.ts";
import {
	type BrutePasswordStage,
	buildBrutePasswordStages,
	DEFAULT_BRUTE_USERS,
	DICT_PASSWORD_LIMIT,
	DICT_USER_LIMIT,
	describeBruteStages,
	flattenBrutePasswords,
	passwordForUser,
	readDictLines,
	resolveDictFile,
} from "../knowledge.ts";
import type { ExtensionContext, ToolDefinition } from "../pi-types.ts";
import { makeFtpTool } from "./ftp.ts";
import { makeMysqlTool } from "./mysql.ts";
import { makePostgresTool } from "./postgres.ts";
import { socksDial, socksHttp } from "./socks5.ts";
import { makeSshTool } from "./ssh.ts";

const PortscanParams = Type.Object({
	targets: Type.String({ description: "目标：IP/CIDR/域名，逗号分隔" }),
	socks: Type.Optional(
		Type.String({
			description: "SOCKS5 代理 127.0.0.1:port（pivot 隧道）；所有 TCP 探测与口令尝试都经代理",
		}),
	),
	ports: Type.Optional(Type.String({ description: "端口：逗号分隔的端口或范围；默认 80,443,8080,8443,3389,22" })),
	full: Type.Optional(
		Type.Boolean({
			description: "强制按原始范围全量扫描。范围 >1000 端口时默认降级为常用端口（先探常见服务再决定是否值得全量）",
		}),
	),
	timeout_ms: Type.Optional(Type.Number({ description: "单连接超时，默认 2000" })),
	concurrency: Type.Optional(Type.Number({ description: "并发 socket 数，默认 500" })),
	banner: Type.Optional(
		Type.Boolean({
			description:
				"是否抓取 banner 并做 service 指纹，默认 true；false 只做 connect 扫描（快，但无法区分网关假阳性）",
		}),
	),
	http_banner: Type.Optional(
		Type.Boolean({
			description: "对开放 HTTP/HTTPS 端口抓取状态码/标题/Server/跳转，默认 true；banner=false 时自动关闭",
		}),
	),
	brute: Type.Optional(
		Type.Boolean({
			default: true,
			description:
				"默认 true（省略即开启）；对已开放的 ssh/ftp/mysql/postgres/redis 做口令尝试（内置字典兜底，无 300 组合上限）；brute=false 关闭",
		}),
	),
	brute_services: Type.Optional(
		Type.String({ description: "brute 服务过滤，默认 ssh,ftp,mysql,postgres,redis；逗号分隔" }),
	),
	brute_users: Type.Optional(Type.Array(Type.String(), { description: "brute 用户名列表（优先级高于字典文件）" })),
	brute_passwords: Type.Optional(Type.Array(Type.String(), { description: "brute 密码列表（优先级高于字典文件）" })),
	brute_users_file: Type.Optional(
		Type.String({ description: "brute 用户字典文件；缺省用本地字典 users.txt（tools/dict/）" }),
	),
	brute_passwords_file: Type.Optional(
		Type.String({ description: "brute 社工字典文件（第 0 档）；其后按 rockyou → 10k → 100k 逐档执行" }),
	),
	wait_ms: Type.Optional(
		Type.Number({ description: ">0 时阻塞等待扫描完成并直接返回结果；默认后台执行立即返回 job_id" }),
	),
});

/** 常用端口（web 应用/中间件/数据库/云原生），宽范围降级用 */
const TOP_PORTS = [
	21, 22, 23, 25, 53, 69, 79, 80, 81, 88, 110, 111, 113, 123, 135, 137, 139, 143, 161, 162, 179, 389, 427, 443, 445,
	465, 500, 514, 515, 523, 554, 587, 593, 623, 631, 636, 646, 873, 990, 993, 995, 1080, 1099, 1158, 1234, 1352, 1433,
	1434, 1521, 1723, 1883, 2049, 2082, 2083, 2181, 2375, 2376, 2379, 2381, 3000, 3128, 3268, 3299, 3306, 3389, 3690,
	4444, 4848, 5000, 5001, 5060, 5432, 5555, 5556, 5601, 5672, 5900, 5901, 5902, 5984, 5985, 5986, 6379, 6443, 7001,
	7002, 7474, 8000, 8001, 8002, 8008, 8009, 8010, 8020, 8042, 8080, 8081, 8082, 8083, 8088, 8089, 8090, 8091, 8098,
	8161, 8180, 8443, 8448, 8500, 8800, 8848, 8899, 8983, 9000, 9001, 9042, 9043, 9080, 9090, 9091, 9092, 9200, 9300,
	9443, 10250, 11211, 15672, 18080, 27017, 27018, 28017, 50000, 50030, 50070,
];

/** 宽范围降级：>1000 端口且未 full=true 时收敛到常用端口 */
export function resolveScanPorts(
	spec: string | undefined,
	full: boolean,
): { ports: number[]; degraded: boolean; requested: number } {
	const parsed = parsePorts(spec);
	if (full || parsed.length <= 1000) return { ports: parsed, degraded: false, requested: parsed.length };
	return { ports: TOP_PORTS, degraded: true, requested: parsed.length };
}

function expandCidr(cidr: string): { hosts: string[]; truncated: boolean } {
	const [base, bitsStr] = cidr.split("/");
	const bits = Number(bitsStr);
	if (isIP(base) !== 4 || !Number.isInteger(bits) || bits < 8 || bits > 32) return { hosts: [cidr], truncated: false };
	const baseInt = base.split(".").reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
	const size = 2 ** (32 - bits);
	// ponytail: /8 展开上限保护（16M host），超出时截断并在结果里显式提示
	const MAX_HOSTS = 65536;
	const count = Math.min(size, MAX_HOSTS);
	const out: string[] = [];
	for (let i = 0; i < count; i++) {
		const ip = (baseInt + i) >>> 0;
		out.push(`${(ip >>> 24) & 255}.${(ip >>> 16) & 255}.${(ip >>> 8) & 255}.${ip & 255}`);
	}
	return { hosts: out, truncated: size > MAX_HOSTS };
}

function parsePorts(spec: string | undefined): number[] {
	const DEFAULT = [80, 443, 8080, 8443, 3389, 22];
	if (!spec || !spec.trim()) return DEFAULT;
	const out = new Set<number>();
	for (const part of spec.split(",")) {
		const trimmed = part.trim();
		const range = /^(\d+)-(\d+)$/.exec(trimmed);
		if (range) {
			for (let p = Number(range[1]); p <= Number(range[2]); p++) {
				if (p >= 1 && p <= 65535) out.add(p);
			}
		} else {
			const p = Number(trimmed);
			if (Number.isInteger(p) && p >= 1 && p <= 65535) out.add(p);
		}
	}
	return [...out].sort((a, b) => a - b);
}

function resolveHost(target: string): Promise<string | null> {
	if (isIP(target)) return Promise.resolve(target);
	return new Promise((resolve) => {
		lookup(target, (err, addr) => resolve(err ? null : addr));
	});
}

/** 常见 HTTP 端口：connect 后主动发 HEAD，避免把“接受连接但等请求”的服务误判为无 banner */
const HTTP_PROBE_PORTS = new Set([
	80, 81, 3000, 5000, 7001, 8000, 8001, 8008, 8080, 8081, 8088, 8090, 8888, 9000, 9090, 9200, 10000, 18080, 50070,
]);
/** TLS 端口不发明文 HTTP；交给 tcp tls=true */
const TLS_PORTS = new Set([443, 465, 636, 993, 995, 8443, 9443]);
/** 非标准端口先被动等 banner，超时后再发通用 HTTP 探测 */
const PASSIVE_BANNER_MS = 150;

function httpProbe(host: string): string {
	return `HEAD / HTTP/1.0\r\nHost: ${host}\r\nUser-Agent: ncode\r\nConnection: close\r\n\r\n`;
}

function probeForPort(port: number, host: string): string | undefined {
	if (HTTP_PROBE_PORTS.has(port)) return httpProbe(host);
	return undefined;
}

interface ProbeMatch {
	service: string;
	banner?: string;
}

interface ProtocolProbe {
	payload: () => Buffer;
	match: (data: Buffer) => ProbeMatch | null;
}

interface ProbeOutcome {
	open: boolean;
	match: ProbeMatch | null;
}

const FCGI_MAX_CONTENT = 65535;

function fcgiRecord(type: number, requestId: number, content: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header[0] = 1;
	header[1] = type;
	header.writeUInt16BE(requestId, 2);
	header.writeUInt16BE(content.length, 4);
	return Buffer.concat([header, content]);
}

function fcgiNvLength(length: number): Buffer {
	if (length < 128) return Buffer.from([length]);
	const b = Buffer.alloc(4);
	b.writeUInt32BE((length | 0x80000000) >>> 0, 0);
	return b;
}

/** FastCGI name-value 对：名字长、值长、名字、值 */
function fcgiNv(name: string, value: string): Buffer {
	const n = Buffer.from(name, "utf8");
	const v = Buffer.from(value, "utf8");
	return Buffer.concat([fcgiNvLength(n.length), fcgiNvLength(v.length), n, v]);
}

function fcgiParams(params: [string, string][]): Buffer {
	const parts: Buffer[] = [];
	for (const [name, value] of params) parts.push(fcgiNv(name, value));
	return Buffer.concat(parts);
}

function fcgiChunks(type: number, requestId: number, content: Buffer): Buffer[] {
	const out: Buffer[] = [];
	for (let i = 0; i < content.length; i += FCGI_MAX_CONTENT) {
		out.push(fcgiRecord(type, requestId, content.subarray(i, i + FCGI_MAX_CONTENT)));
	}
	return out;
}

/** 完整请求探针：不存在的脚本，PHP-FPM 仍会回 STDOUT/STDERR/END_REQUEST */
function fcgiBeginRequestProbe(): Buffer {
	const params = fcgiParams([
		["GATEWAY_INTERFACE", "CGI/1.1"],
		["SERVER_PROTOCOL", "HTTP/1.1"],
		["REQUEST_METHOD", "GET"],
		["SCRIPT_FILENAME", "/__ncode_probe__.php"],
		["SCRIPT_NAME", "/__ncode_probe__.php"],
		["REQUEST_URI", "/__ncode_probe__.php"],
		["DOCUMENT_ROOT", "/"],
		["SERVER_NAME", "localhost"],
		["SERVER_PORT", "9000"],
		["REMOTE_ADDR", "127.0.0.1"],
		["QUERY_STRING", ""],
	]);
	const parts: Buffer[] = [
		fcgiRecord(1, 1, Buffer.from([0, 1, 0, 0, 0, 0, 0, 0])),
		...fcgiChunks(4, 1, params),
		fcgiRecord(4, 1, Buffer.alloc(0)),
		fcgiRecord(5, 1, Buffer.alloc(0)),
	];
	return Buffer.concat(parts);
}

/** 只认 FastCGI 响应头：type 10(id=0)，或 STDOUT/STDERR/END_REQUEST(id=1) */
function isFcgiResponse(data: Buffer): boolean {
	if (data.length < 8 || data[0] !== 1) return false;
	const type = data[1];
	const id = data.readUInt16BE(2);
	if (type === 10) return id === 0;
	return (type === 3 || type === 6 || type === 7) && id === 1;
}

// fscan 1.8.4 的 FcgiScan 直接发 BEGIN_REQUEST/PARAMS/STDIN，不先发 FCGI_GET_VALUES；
// PHP-FPM 收到 GET_VALUES 后可能直接断开，后续同 socket 的请求都会落空。
const FCGI_PROBE: ProtocolProbe = {
	payload: fcgiBeginRequestProbe,
	match: (data) => (isFcgiResponse(data) ? { service: "fastcgi" } : null),
};

const SMB1_SIGNATURE = Buffer.from([0xff, 0x53, 0x4d, 0x42]);
const SMB2_SIGNATURE = Buffer.from([0xfe, 0x53, 0x4d, 0x42]);
const SMB2_DIALECTS = [0x0202, 0x0210, 0x0300, 0x0302];

/** fscan 1.8.4 NetBIOS 插件的 SMB1 negotiate 包（含 NetBIOS session 头） */
const NETBIOS_SMB1_NEGOTIATE = Buffer.from(
	"00000085ff534d4272000000001853c80000000000000000000000000000fffe00000000006200025043204e4554574f524b2050524f4752414d20312e3000024c414e4d414e312e30000257696e646f777320666f7220576f726b67726f75707320332e316100024c4d312e325830303200024c414e4d414e322e3100024e54204c4d20302e313200",
	"hex",
);

function smb2NegotiateProbe(): Buffer {
	const body = Buffer.alloc(36 + SMB2_DIALECTS.length * 2);
	body.writeUInt16LE(36, 0);
	body.writeUInt16LE(SMB2_DIALECTS.length, 2);
	body.writeUInt16LE(1, 4);
	SMB2_DIALECTS.forEach((dialect, i) => {
		body.writeUInt16LE(dialect, 36 + i * 2);
	});
	const header = Buffer.alloc(64);
	SMB2_SIGNATURE.copy(header);
	header.writeUInt16LE(64, 4);
	header.writeUInt16LE(1, 14);
	const message = Buffer.concat([header, body]);
	// 445 直连也是 4 字节 NetBIOS/session 长度头，缺了 Windows SMB 会直接 RST
	const session = Buffer.alloc(4);
	session.writeUInt32BE(message.length, 0);
	return Buffer.concat([session, message]);
}

function smbDialectName(dialect: number): string {
	switch (dialect) {
		case 0x0202:
			return "SMB2.0.2";
		case 0x0210:
			return "SMB2.1";
		case 0x0300:
			return "SMB3.0";
		case 0x0302:
			return "SMB3.0.2";
		case 0x0311:
			return "SMB3.1.1";
		default:
			return `SMB2(0x${dialect.toString(16).padStart(4, "0")})`;
	}
}

function matchSmb(data: Buffer, offset: number): ProbeMatch | null {
	if (data.length < offset + 4) return null;
	const signature = data.subarray(offset, offset + 4);
	if (signature.equals(SMB2_SIGNATURE)) {
		const banner = data.length >= offset + 70 ? smbDialectName(data.readUInt16LE(offset + 68)) : "SMB2";
		return { service: "smb", banner };
	}
	if (signature.equals(SMB1_SIGNATURE)) return { service: "smb", banner: "SMB1" };
	return null;
}

function smbProbe(port: number): ProtocolProbe {
	const netbios = port === 139;
	return {
		payload: () => (netbios ? NETBIOS_SMB1_NEGOTIATE : smb2NegotiateProbe()),
		match: (data) => {
			const matched = matchSmb(data, 4);
			if (matched) return { service: netbios ? "netbios" : "smb", banner: matched.banner };
			// Windows 禁用 SMB1 时 139 只回 NetBIOS 负会话响应（83 00 00 01 8f），仍是 NetBIOS 服务
			if (netbios && data.length >= 4 && data[0] === 0x83) return { service: "netbios", banner: "NetBIOS" };
			return null;
		},
	};
}

const NETBIOS_PROBE = smbProbe(139);
const SMB_PROBE = smbProbe(445);

/** fscan 1.8.4 Findnet 的 DCE/RPC bind 包 */
const MSRPC_BIND_PROBE = Buffer.from(
	"05000b03100000004800000001000000b810b810000000000100000000000100c4fefc9960521b10bbcb00aa0021347a00000000045d888aeb1cc9119fe808002b10486002000000",
	"hex",
);

const MSRPC_PROBE: ProtocolProbe = {
	payload: () => MSRPC_BIND_PROBE,
	match: (data) =>
		data.length >= 3 && data[0] === 5 && data[1] === 0 && (data[2] === 0x0c || data[2] === 0x0d)
			? { service: "msrpc", banner: "MSRPC" }
			: null,
};

const RDP_CONNECT_PROBE = Buffer.from([
	0x03, 0x00, 0x00, 0x13, 0x0e, 0xe0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x08, 0x00, 0x03, 0x00, 0x00, 0x00,
]);

const RDP_PROBE: ProtocolProbe = {
	payload: () => RDP_CONNECT_PROBE,
	match: (data) =>
		data.length >= 6 && data[0] === 3 && data[1] === 0 && data[5] === 0xd0 ? { service: "rdp", banner: "RDP" } : null,
};

const POSTGRES_SSL_PROBE = Buffer.from([0x00, 0x00, 0x00, 0x08, 0x04, 0xd2, 0x16, 0x2f]);

const POSTGRES_PROBE: ProtocolProbe = {
	payload: () => POSTGRES_SSL_PROBE,
	match: (data) =>
		data.length >= 1 && (data[0] === 0x53 || data[0] === 0x4e) ? { service: "postgres", banner: "PostgreSQL" } : null,
};

function mssqlPreloginProbe(): Buffer {
	const fields: [number, Buffer][] = [
		[0, Buffer.from([0, 0, 0, 0, 0, 0])],
		[1, Buffer.from([2])],
		[2, Buffer.from([0])],
		[3, Buffer.alloc(4)],
		[4, Buffer.from([0])],
	];
	let offset = fields.length * 5 + 1;
	const table: number[] = [];
	const values: Buffer[] = [];
	for (const [token, value] of fields) {
		table.push(token, (offset >> 8) & 0xff, offset & 0xff, (value.length >> 8) & 0xff, value.length & 0xff);
		values.push(value);
		offset += value.length;
	}
	const payload = Buffer.concat([Buffer.from(table), Buffer.from([0xff]), ...values]);
	const header = Buffer.from([0x12, 0x01, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00]);
	header.writeUInt16BE(payload.length + 8, 2);
	return Buffer.concat([header, payload]);
}

const MSSQL_PROBE: ProtocolProbe = {
	payload: mssqlPreloginProbe,
	match: (data) =>
		data.length >= 8 && data[0] === 0x04 && data.readUInt16BE(2) >= 8 ? { service: "mssql", banner: "MSSQL" } : null,
};

function bsonInt32(name: string, value: number): Buffer {
	const key = Buffer.from(`${name}\0`, "utf8");
	const out = Buffer.alloc(1 + key.length + 4);
	out[0] = 0x10;
	key.copy(out, 1);
	out.writeInt32LE(value, 1 + key.length);
	return out;
}

function bsonString(name: string, value: string): Buffer {
	const key = Buffer.from(`${name}\0`, "utf8");
	const val = Buffer.from(`${value}\0`, "utf8");
	const out = Buffer.alloc(1 + key.length + 4 + val.length);
	out[0] = 0x02;
	key.copy(out, 1);
	out.writeInt32LE(val.length, 1 + key.length);
	val.copy(out, 1 + key.length + 4);
	return out;
}

function mongoIsMasterProbe(): Buffer {
	const elements = Buffer.concat([bsonInt32("isMaster", 1), bsonString("$db", "admin")]);
	const document = Buffer.alloc(4 + elements.length + 1);
	document.writeInt32LE(document.length, 0);
	elements.copy(document, 4);
	const body = Buffer.concat([Buffer.alloc(5), document]);
	const header = Buffer.alloc(16);
	header.writeInt32LE(16 + body.length, 0);
	header.writeInt32LE(1, 4);
	header.writeInt32LE(2013, 12);
	return Buffer.concat([header, body]);
}

const MONGO_PROBE: ProtocolProbe = {
	payload: mongoIsMasterProbe,
	match: (data) => {
		if (data.length < 16) return null;
		const length = data.readInt32LE(0);
		const op = data.readInt32LE(12);
		return length >= 16 && (op === 1 || op === 2013) ? { service: "mongodb", banner: "MongoDB" } : null;
	},
};

const REDIS_PROBE: ProtocolProbe = {
	payload: () => Buffer.from("PING\r\n", "latin1"),
	match: (data) => {
		const text = data.toString("latin1");
		if (/^\+PONG/.test(text) || /^-NOAUTH/.test(text) || /^-ERR/.test(text)) {
			return { service: "redis", banner: text.split("\r\n")[0] };
		}
		return null;
	},
};

const MEMCACHED_PROBE: ProtocolProbe = {
	payload: () => Buffer.from("version\r\n", "latin1"),
	match: (data) => {
		const line = data.toString("latin1").split("\r\n")[0] ?? "";
		return /^VERSION(\s|$)/i.test(line) ? { service: "memcached", banner: line } : null;
	},
};

/** port → 协议握手探针；对齐 fscan Plugins 的“按端口选插件”识别方式 */
export const PROTOCOL_PROBES: Record<number, ProtocolProbe> = {
	135: MSRPC_PROBE,
	139: NETBIOS_PROBE,
	445: SMB_PROBE,
	1433: MSSQL_PROBE,
	3389: RDP_PROBE,
	5432: POSTGRES_PROBE,
	6379: REDIS_PROBE,
	9000: FCGI_PROBE,
	9001: FCGI_PROBE,
	11211: MEMCACHED_PROBE,
	27017: MONGO_PROBE,
};

/** 从 banner 首行/首段猜服务；猜不出返回 null（不代表端口不开放） */
function classifyBanner(port: number, banner: string): string | null {
	const b = banner.trim();
	if (!b) return null;
	if (/^SSH-/i.test(b)) return "ssh";
	if (/^220[\s-]/i.test(b)) return port === 21 ? "ftp" : "smtp";
	if (/^\+OK/i.test(b)) return "pop3";
	if (/^\* OK/i.test(b)) return "imap";
	if (/^HTTP\/\d/i.test(b)) return "http";
	if (/^RFB \d/i.test(b)) return "vnc";
	if (/^\+PONG/i.test(b) || /^-NOAUTH/i.test(b) || (port === 6379 && /^-ERR/i.test(b))) return "redis";
	if (/^VERSION/i.test(b)) return "memcached";
	if (/^MySQL/i.test(b)) return "mysql";
	return null;
}

/** 直连/经 SOCKS5 建立 TCP 连接；portscan 只做 TCP connect，不走 ICMP ping */
function dialScanSocket(host: string, port: number, timeoutMs: number, socks: string | undefined): Promise<Socket> {
	if (socks) return socksDial(socks, host, port, timeoutMs);
	return new Promise((resolve, reject) => {
		const socket = new Socket();
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error(`连接超时（${timeoutMs}ms）`));
		}, timeoutMs);
		socket.once("connect", () => {
			clearTimeout(timer);
			resolve(socket);
		});
		socket.once("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		socket.connect(port, host);
	});
}

/** 独立拨号发送协议探针；连上即算开放，命中返回 service/banner */
export async function probeProtocol(
	host: string,
	port: number,
	timeoutMs: number,
	socks: string | undefined,
	probe: ProtocolProbe,
): Promise<ProbeOutcome> {
	let socket: Socket;
	try {
		socket = await dialScanSocket(host, port, timeoutMs, socks);
	} catch {
		return { open: false, match: null };
	}
	return new Promise((resolve) => {
		let settled = false;
		let head = Buffer.alloc(0);
		const done = (match: ProbeMatch | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve({ open: true, match });
		};
		const timer = setTimeout(() => done(null), timeoutMs);
		socket.setTimeout(timeoutMs);
		socket.on("data", (d: Buffer) => {
			head = Buffer.concat([head, d]).subarray(0, 2048);
			let match: ProbeMatch | null = null;
			try {
				match = probe.match(head);
			} catch {
				match = null;
			}
			if (match) done(match);
		});
		socket.once("error", () => done(null));
		socket.once("timeout", () => done(null));
		socket.once("close", () => done(null));
		try {
			socket.write(probe.payload());
		} catch {
			done(null);
		}
	});
}

async function scanPort(
	host: string,
	port: number,
	timeoutMs: number,
	bannerEnabled: boolean,
	socks?: string,
): Promise<{
	port: number;
	banner: string | null;
	service: string | null;
	verified: boolean;
	fastcgi: boolean;
} | null> {
	// 已知协议端口直接走对应握手探针，避免把无 banner 服务当假开放；
	// 没命中说明端口上是别的服务，继续走通用 banner/HTTP/FastCGI 识别
	if (bannerEnabled) {
		const protocolProbe = PROTOCOL_PROBES[port];
		if (protocolProbe) {
			const result = await probeProtocol(host, port, timeoutMs, socks, protocolProbe);
			if (!result.open) return null;
			if (result.match) {
				const service = result.match.service;
				return {
					port,
					banner: result.match.banner ?? null,
					service,
					verified: true,
					fastcgi: service === "fastcgi",
				};
			}
		}
	}
	let socket: Socket;
	try {
		socket = await dialScanSocket(host, port, timeoutMs, socks);
	} catch {
		return null;
	}
	return new Promise((resolve) => {
		let settled = false;
		let banner = "";
		let probedService: string | null = null;
		let probedBanner = "";
		let passiveTimer: ReturnType<typeof setTimeout> | undefined;
		let fastcgiTimer: ReturnType<typeof setTimeout> | undefined;
		let fallbackActive = false;
		let httpProbed = false;
		let timer: ReturnType<typeof setTimeout>;
		const clearTimers = () => {
			if (passiveTimer) {
				clearTimeout(passiveTimer);
				passiveTimer = undefined;
			}
			if (fastcgiTimer) {
				clearTimeout(fastcgiTimer);
				fastcgiTimer = undefined;
			}
		};
		const done = (open: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearTimers();
			socket.destroy();
			const service = bannerEnabled ? (probedService ?? classifyBanner(port, banner)) : null;
			const verified = bannerEnabled && (probedService !== null || banner.trim().length > 0);
			resolve(
				open
					? { port, banner: probedBanner || banner || null, service, verified, fastcgi: service === "fastcgi" }
					: null,
			);
		};
		timer = setTimeout(() => {
			// 已连接后超时：算开放（慢响应服务）；FastCGI 兜底探针在途时等它收尾
			if (!fallbackActive) done(true);
		}, timeoutMs);
		socket.setTimeout(timeoutMs);
		const handleConnected = () => {
			if (!bannerEnabled) {
				// 纯 connect 扫描：连上即判定开放，不等 banner/超时
				done(true);
				return;
			}
			const probe = probeForPort(port, host);
			if (probe) socket.write(probe);
			else if (!TLS_PORTS.has(port)) {
				// 非标准端口：先给服务 150ms 主动吐 banner；没有就按 HTTP 探一下，
				// 再无响应则用新连接发 FastCGI 完整请求（覆盖非 9000 端口的 PHP-FPM）
				passiveTimer = setTimeout(() => {
					passiveTimer = undefined;
					if (settled || banner.length > 0) return;
					httpProbed = true;
					socket.write(httpProbe(host));
					fastcgiTimer = setTimeout(() => {
						fastcgiTimer = undefined;
						if (settled || banner.length > 0) return;
						fallbackActive = true;
						void probeProtocol(host, port, Math.min(timeoutMs, 1500), socks, FCGI_PROBE).then((result) => {
							fallbackActive = false;
							if (settled) return;
							if (result.match) {
								probedService = result.match.service;
								probedBanner = result.match.banner ?? "";
							}
							done(true);
						});
					}, PASSIVE_BANNER_MS);
				}, PASSIVE_BANNER_MS);
			}
		};
		socket.on("data", (d: Buffer) => {
			if (!bannerEnabled) return;
			clearTimers();
			banner += d.toString("utf8").slice(0, 512);
			// 短协议（SSH/Redis/220 等）一行即可判定；HTTP 头通常也很快超过 8 字节
			if (banner.length >= 128 || (banner.length >= 8 && banner.includes("\n"))) done(true);
		});
		socket.once("error", () => {
			if (!fallbackActive && !httpProbed) done(true);
		});
		socket.once("timeout", () => {
			if (!fallbackActive) done(true);
		});
		handleConnected();
	});
}

interface HttpBannerInfo {
	status: number;
	title: string | null;
	server: string | null;
	location: string | null;
	length: number | null;
	content_type: string | null;
}

function parseHttpBanner(status: number, header: (name: string) => string | null, rawBody: Buffer): HttpBannerInfo {
	let body = rawBody.subarray(0, 64 * 1024);
	if ((header("content-encoding") ?? "").includes("gzip")) {
		try {
			body = gunzipSync(body);
		} catch {
			/* 截断/非 gzip：按原文解析 */
		}
	}
	const contentType = header("content-type");
	let html: string;
	try {
		html = /charset=(gbk|gb2312|gb18030)/i.test(contentType ?? "")
			? new TextDecoder("gbk").decode(body)
			: body.toString("utf8");
	} catch {
		html = body.toString("utf8");
	}
	const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
	const title = m
		? m[1]!
				.replace(/&nbsp;/gi, " ")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 100) || null
		: null;
	const lenHeader = Number(header("content-length"));
	return {
		status,
		title,
		server: header("server"),
		location: header("location"),
		length: Number.isFinite(lenHeader) && lenHeader > 0 ? lenHeader : body.length,
		content_type: contentType,
	};
}

async function httpBanner(
	host: string,
	port: number,
	tls: boolean,
	timeoutMs: number,
	socks?: string,
): Promise<HttpBannerInfo | null> {
	if (socks) {
		try {
			const res = await socksHttp(
				`${tls ? "https" : "http"}://${host}:${port}/`,
				{
					headers: {
						"User-Agent": "ncode",
						Accept: "text/html,*/*",
						"Accept-Encoding": "identity",
						Connection: "close",
					},
				},
				socks,
			);
			return parseHttpBanner(res.status, (n) => res.headers.get(n), Buffer.from(await res.arrayBuffer()));
		} catch {
			return null;
		}
	}
	return new Promise((resolve) => {
		let settled = false;
		const done = (v: HttpBannerInfo | null) => {
			if (settled) return;
			settled = true;
			resolve(v);
		};
		const opts = {
			host,
			port,
			path: "/",
			method: "GET",
			headers: {
				Host: host,
				"User-Agent": "ncode",
				Accept: "text/html,*/*",
				"Accept-Encoding": "identity",
				Connection: "close",
			},
			timeout: timeoutMs,
			...(tls ? { rejectUnauthorized: false, servername: host } : {}),
		};
		const req = tls ? httpsRequest(opts, onResponse) : httpRequest(opts, onResponse);
		const chunks: Buffer[] = [];
		let size = 0;
		function onResponse(res: IncomingMessage) {
			res.on("data", (d: Buffer) => {
				if (size >= 64 * 1024) return;
				chunks.push(d);
				size += d.length;
			});
			res.on("end", () => {
				const header = (name: string): string | null => {
					const v = res.headers[name];
					return Array.isArray(v) ? v.join(", ") : (v ?? null);
				};
				done(parseHttpBanner(res.statusCode ?? 0, header, Buffer.concat(chunks)));
			});
			res.on("error", () => done(null));
		}
		req.on("timeout", () => req.destroy());
		req.on("error", () => done(null));
		req.end();
	});
}

function isHttpCandidate(port: number, service: string | null): boolean {
	if (service === "fastcgi") return false;
	return service === "http" || HTTP_PROBE_PORTS.has(port) || TLS_PORTS.has(port) || port === 80 || port === 443;
}

const BRUTE_PORT_SERVICE: Record<number, string> = {
	21: "ftp",
	22: "ssh",
	3306: "mysql",
	5432: "postgres",
	6379: "redis",
};

function bruteServiceFor(port: number, service: string | null): string | undefined {
	if (service && ["ssh", "ftp", "mysql", "postgres", "redis"].includes(service)) return service;
	return BRUTE_PORT_SERVICE[port];
}

function toolText(result: unknown): string {
	const r = result as { content?: Array<{ type?: string; text?: string }> };
	return (r.content ?? [])
		.filter((c) => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n");
}

function resp(args: string[]): string {
	return `*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join("")}`;
}

async function redisCommand(
	host: string,
	port: number,
	cmd: string,
	timeoutMs: number,
	socks?: string,
): Promise<string | null> {
	let sock: Socket;
	try {
		sock = await dialScanSocket(host, port, timeoutMs, socks);
	} catch {
		return null;
	}
	return new Promise((resolve) => {
		let settled = false;
		let data = "";
		const done = (v: string | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			sock.destroy();
			resolve(v);
		};
		const timer = setTimeout(() => done(null), timeoutMs);
		sock.setTimeout(timeoutMs);
		sock.on("data", (d: Buffer) => {
			data += d.toString("utf8");
			// Redis 单行应答足够判断认证结果
			if (data.includes("\r\n")) done(data.split("\r\n")[0]!);
		});
		sock.once("error", () => done(null));
		sock.once("timeout", () => done(null));
		sock.write(cmd);
	});
}

async function redisBrute(
	host: string,
	port: number,
	passwords: { password: string; stage: string }[],
	timeoutMs: number,
	socks?: string,
): Promise<string> {
	const ping = await redisCommand(host, port, resp(["PING"]), timeoutMs, socks);
	if (ping === null) return "Redis 爆破跳过：连接失败";
	if (ping.startsWith("+PONG")) return "Redis 未授权访问（PING 成功，无需口令）";
	let tried = 0;
	let connectFails = 0;
	// Redis AUTH 无用户名，{user} 模板无法展开；{empty} 表示空口令
	for (const entry of passwords) {
		if (entry.password.includes("{user}")) continue;
		const pw = passwordForUser(entry.password, "");
		tried++;
		const r = await redisCommand(host, port, resp(["AUTH", pw]), timeoutMs, socks);
		if (r?.startsWith("+OK")) return `Redis 爆破成功：${pw}（${entry.stage}）`;
		if (r === null && ++connectFails >= 3) break;
	}
	return `Redis 爆破无命中（共试 ${tried} 次${connectFails >= 3 ? "，连续连接失败已中止" : ""}）`;
}

function runTool(tool: ToolDefinition, params: Record<string, unknown>): Promise<unknown> {
	return tool.execute("portscan-brute", params, undefined, undefined, undefined as unknown as ExtensionContext);
}

function isFalse(v: unknown): boolean {
	if (v === false || v === 0) return true;
	const s = String(v).trim().toLowerCase();
	return s === "false" || s === "0" || s === "off" || s === "no";
}

async function runServiceBrute(
	service: string,
	host: string,
	port: number,
	users: string[],
	stages: BrutePasswordStage[],
	socks: string | undefined,
	config: NcodeConfig,
): Promise<string> {
	const passwordEntries = flattenBrutePasswords(stages);
	const passwords = passwordEntries.map((e) => e.password);
	// ssh 自己按同一字典链重建档位，只把社工档传进去，避免全套口令被标成社工档
	const socialPasswords = stages.find((s) => s.name === "dictgen 社工字典")?.passwords ?? [];
	const common = { action: "brute", host, port, users, passwords, ...(socks ? { socks } : {}) };
	switch (service) {
		case "ssh":
			return toolText(await runTool(makeSshTool({ config }), { ...common, passwords: socialPasswords }));
		case "ftp":
			return toolText(await runTool(makeFtpTool(), common));
		case "mysql":
			return toolText(await runTool(makeMysqlTool(), common));
		case "postgres":
			return toolText(await runTool(makePostgresTool(), common));
		case "redis":
			return redisBrute(host, port, passwordEntries, 3000, socks);
		default:
			return "";
	}
}

async function pool<T, R>(
	items: T[],
	size: number,
	fn: (item: T) => Promise<R>,
	onProgress?: (done: number) => void,
): Promise<R[]> {
	const results: R[] = [];
	let index = 0;
	let doneCount = 0;
	const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
		while (index < items.length) {
			const i = index++;
			results[i] = await fn(items[i]);
			doneCount++;
			if (onProgress && doneCount % 500 === 0) onProgress(doneCount);
		}
	});
	await Promise.all(workers);
	return results;
}

export interface PortscanDeps {
	config: NcodeConfig;
}

export function makePortscanTool(deps: PortscanDeps): ToolDefinition {
	return {
		name: "portscan",
		label: "端口扫描",
		description:
			"对目标 IP/CIDR/域名做 TCP connect 端口扫描，开放端口尝试 banner 抓取并给出 service/verified。" +
			"支持端口列表与端口范围。" +
			"非标准端口会先被动等 banner，150ms 无数据再发 HEAD，所以非标准 HTTP 端口也能识别；TLS 端口交给 tcp tls=true。" +
			"对常见无 banner 服务发协议握手探针（135 MSRPC、139 NetBIOS、445 SMB、1433 MSSQL、3389 RDP、5432 PostgreSQL、6379 Redis、9000/9001 FastCGI、11211 Memcached、27017 MongoDB），按响应头识别 service/verified，不做认证。" +
			"9000/9001 直接发 FastCGI BEGIN_REQUEST/PARAMS/STDIN；其他无 banner 端口在 HTTP 探测无响应后用新连接补发 FastCGI，识别 PHP-FPM；识别出 fastcgi 后再按 FastCGI 协议用 tcp 交互。" +
			"http_banner=true（默认）会对开放 HTTP/HTTPS 端口再抓状态码/标题/Server/跳转，HTTP 400 时自动回退 HTTPS。" +
			"brute 默认开启，可对已开放的 ssh/ftp/mysql/postgres/redis 做口令尝试；密码按 dictgen 社工字典 → rockyou → 10k-most-common → 100k-most-used-passwords-NCSC 顺序逐档执行（brute_passwords/brute_passwords_file 为社工档），无 300 组合上限；brute=false 关闭；未验证的假开放端口默认跳过口令尝试；redis 额外检测未授权访问。" +
			"全开且多数端口无 banner 时会提示疑似全连接网关/透明代理，空 banner 的“开放”不可信，需用 tcp 二次验证；不要因为 portscan 全开就放弃端口维度。" +
			"范围 >1000 端口时自动降级为常用端口防烧时间；全量扫描显式传 full=true。先扫常用端口确认存活服务，再对具体主机全量扫描。" +
			"结果可配合 assets_add 入库。",
		promptSnippet:
			"portscan: TCP 端口扫描（CIDR/域名 + 端口范围，开放端口 banner/service/verified + HTTP 标题/状态，默认对 ssh/ftp/mysql/postgres/redis 做口令尝试，宽范围自动降级常用端口）",
		parameters: PortscanParams,
		async execute(_toolCallId, params, _signal?, onUpdate?) {
			const timeoutMs = Number(params.timeout_ms ?? 2000);
			const socks = params.socks ? String(params.socks) : undefined;
			const concurrency = Math.min(Math.max(Number(params.concurrency ?? 500), 1), 2000);
			const resolved = resolveScanPorts(
				params.ports == null ? undefined : String(params.ports),
				params.full === true,
			);
			const { ports, degraded, requested } = resolved;
			const hostsRaw = String(params.targets ?? "")
				.split(",")
				.map((t) => t.trim())
				.filter(Boolean);
			const hosts: string[] = [];
			const skipped: string[] = [];
			const truncatedCidrs: string[] = [];
			for (const t of hostsRaw) {
				if (/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(t)) {
					const { hosts: expanded, truncated } = expandCidr(t);
					hosts.push(...expanded);
					if (truncated) truncatedCidrs.push(t);
				} else if (isIP(t) || !/^[\w.-]+$/.test(t)) hosts.push(t);
				else if (/^[\w.-]+$/.test(t)) {
					const resolved = await resolveHost(t);
					if (resolved) hosts.push(resolved);
					else skipped.push(t);
				} else skipped.push(t);
			}
			if (hosts.length === 0) {
				return {
					content: [{ type: "text", text: `无有效目标（跳过: ${skipped.join(", ") || "无"}）` }],
					details: {},
					isError: true,
				};
			}
			const total = hosts.length * ports.length;
			const tasks: { host: string; port: number }[] = [];
			for (const h of hosts) for (const p of ports) tasks.push({ host: h, port: p });
			const started = Date.now();
			const bannerEnabled = params.banner !== false;
			const open: {
				ip: string;
				port: number;
				banner: string | null;
				service: string | null;
				verified: boolean;
				fastcgi: boolean;
			}[] = [];
			let lastEmit = 0;
			await pool(
				tasks,
				concurrency,
				async (t) => {
					const r = await scanPort(t.host, t.port, timeoutMs, bannerEnabled, socks);
					if (r)
						open.push({
							ip: t.host,
							port: r.port,
							banner: r.banner,
							service: r.service,
							verified: r.verified,
							fastcgi: r.fastcgi,
						});
				},
				(done) => {
					// 实时进度（job 捕获 + 原生 UI），1s 节流
					const now = Date.now();
					if (!onUpdate || now - lastEmit < 1000) return;
					lastEmit = now;
					(onUpdate as (u: unknown) => void)({
						content: [{ type: "text", text: `portscan 进度 ${done}/${total} 探测，开放 ${open.length}` }],
					});
				},
			);
			open.sort((a, b) => (a.ip === b.ip ? a.port - b.port : a.ip.localeCompare(b.ip)));

			const httpBanners = new Map<string, HttpBannerInfo>();
			if (bannerEnabled && params.http_banner !== false) {
				const candidates = open.filter((o) => isHttpCandidate(o.port, o.service));
				await pool(candidates, 8, async (o) => {
					const tlsFirst = TLS_PORTS.has(o.port) || o.port === 443;
					let b = await httpBanner(o.ip, o.port, tlsFirst, timeoutMs, socks);
					// fscan 启发式：明文 HTTP 返回 400 或直接失败时按 HTTPS 再试；TLS 失败时反向试明文
					if (!tlsFirst && (!b || b.status === 400)) {
						const b2 = await httpBanner(o.ip, o.port, true, timeoutMs, socks);
						if (b2) b = b2;
					} else if (tlsFirst && !b) {
						b = await httpBanner(o.ip, o.port, false, timeoutMs, socks);
					}
					if (b) {
						httpBanners.set(`${o.ip}:${o.port}`, b);
						// 主探针没认出来、但 HTTP 抓到了：按 HTTP 验证，避免 9000 这类端口显示未验证
						if (!o.service) {
							o.service = "http";
							o.verified = true;
						}
					}
				});
			}

			const openRatio = total > 0 ? open.length / total : 0;
			const verifiedCount = bannerEnabled ? open.filter((o) => o.verified).length : 0;
			const unverifiedCount = bannerEnabled ? open.length - verifiedCount : 0;
			const suspectGateway =
				bannerEnabled &&
				open.length >= 4 &&
				openRatio >= 0.8 &&
				unverifiedCount >= Math.max(3, Math.ceil(open.length / 2));

			const bruteResults: { host: string; port: number; service: string; result: string }[] = [];
			let bruteNote = "";
			if (!isFalse(params.brute)) {
				const filter = new Set(
					String(params.brute_services ?? "ssh,ftp,mysql,postgres,redis")
						.split(",")
						.map((s) => s.trim())
						.filter(Boolean),
				);
				const loadDict = (explicit: unknown, name: string, limit: number): string[] => {
					const path = explicit ? String(explicit) : resolveDictFile(deps.config, name);
					if (!path || !existsSync(path)) return [];
					return readDictLines(path, limit);
				};
				let users = ((params.brute_users as unknown[]) ?? []).map(String).filter(Boolean);
				if (!users.length) users = loadDict(params.brute_users_file, "users.txt", DICT_USER_LIMIT);
				if (!users.length) users = DEFAULT_BRUTE_USERS;
				let explicitPasswords = ((params.brute_passwords as unknown[]) ?? []).map(String).filter(Boolean);
				if (!explicitPasswords.length && params.brute_passwords_file) {
					const path = String(params.brute_passwords_file);
					if (existsSync(path)) explicitPasswords = readDictLines(path, DICT_PASSWORD_LIMIT);
				}
				const stages = buildBrutePasswordStages(deps.config, explicitPasswords);
				const flattened = flattenBrutePasswords(stages);
				const combos = users.length * flattened.length;
				const stageNote = `密码档位：${describeBruteStages(stages)}`;
				if (combos > 300) bruteNote = `口令组合 ${combos}（已取消 300 上限，注意目标限速/封禁）；${stageNote}`;
				else bruteNote = stageNote;
				for (const o of open) {
					// 全连接网关会把所有端口显示为开放；未验证端口不做口令尝试，避免对假服务白跑/触发封禁
					if (bannerEnabled && !o.verified) continue;
					const service = bruteServiceFor(o.port, o.service);
					if (!service || !filter.has(service)) continue;
					const result = await runServiceBrute(service, o.ip, o.port, users, stages, socks, deps.config);
					if (result) bruteResults.push({ host: o.ip, port: o.port, service, result });
				}
				if (bannerEnabled) {
					const skipped = open.filter((o) => !o.verified).length;
					if (skipped) bruteNote = `${bruteNote ? `${bruteNote}；` : ""}未验证端口跳过爆破 ${skipped} 个`;
				}
			}

			const byHost = new Map<string, string[]>();
			for (const o of open) {
				const list = byHost.get(o.ip) ?? [];
				const hb = httpBanners.get(`${o.ip}:${o.port}`);
				const bannerText = o.banner && !hb ? `: ${o.banner.slice(0, 40).replace(/\s+/g, " ")}` : "";
				const httpText = hb
					? ` [http ${hb.status}${hb.title ? ` "${hb.title}"` : ""}${hb.server ? ` ${hb.server}` : ""}${hb.location ? ` -> ${hb.location}` : ""}]`
					: "";
				const label = !bannerEnabled
					? String(o.port)
					: o.verified
						? `${o.port}(${o.service ?? "banner"}${bannerText})${httpText}`
						: `${o.port}(open/no-banner,unverified)${httpText}`;
				list.push(label);
				byHost.set(o.ip, list);
			}
			const elapsed = Date.now() - started;
			const hostLines = [...byHost.entries()].map(([h, ps]) => `${h}: ${ps.join(" ")}`).join("\n");
			const text =
				(truncatedCidrs.length
					? `⚠ CIDR 展开截断：${truncatedCidrs.join(", ")} 超过 65536 主机上限，仅扫描每段前 65536 个地址（需全量请拆分子网分批扫）\n\n`
					: "") +
				(degraded
					? `⚠ 端口范围降级：请求 ${requested} 端口，范围过宽，已收敛为 ${TOP_PORTS.length} 常用端口。先看常见服务，确需全量再加 full=true 重跑（单主机全量约需数分钟）。\n\n`
					: "") +
				(suspectGateway
					? `⚠ 开放率 ${Math.round(openRatio * 100)}%（${open.length}/${total}），其中 ${unverifiedCount} 个端口无 banner：疑似全连接网关/透明代理/中间盒，空 banner 的“开放”不可信。请只信目标声明的服务端口；其余端口先看是否有 HTTP/FastCGI/Redis 等协议响应，再用 tcp 做二次验证，不要因为 portscan 全开就放弃端口维度。\n\n`
					: "") +
				`扫描完成：${hosts.length} 主机 × ${ports.length} 端口 = ${total} 探测，开放 ${open.length}${
					bannerEnabled ? `（banner 验证 ${verifiedCount}，未验证 ${unverifiedCount}）` : ""
				}，HTTP 标题 ${httpBanners.size}，耗时 ${(elapsed / 1000).toFixed(1)}s\n` +
				`跳过目标: ${skipped.join(", ") || "无"}\n\n` +
				(hostLines || "(无开放端口)") +
				(bruteNote ? `\n\n${bruteNote}` : "") +
				(bruteResults.length
					? `\n\n口令尝试：\n${bruteResults
							.map((r) => `${r.host}:${r.port}(${r.service}) ${r.result.slice(0, 2000)}`)
							.join("\n")}`
					: "");
			return {
				content: [{ type: "text", text }],
				details: {
					total,
					open: open.length,
					verified: verifiedCount,
					unverified: unverifiedCount,
					http_banners: httpBanners.size,
					brute: bruteResults.length,
					suspect_gateway: suspectGateway,
					elapsed_ms: elapsed,
				},
				structuredContent: {
					open: open.map((o) => ({ ...o, http: httpBanners.get(`${o.ip}:${o.port}`) ?? null })),
					brute: bruteResults,
					skipped,
					elapsed_ms: elapsed,
					suspect_gateway: suspectGateway,
				},
			};
		},
	};
}
