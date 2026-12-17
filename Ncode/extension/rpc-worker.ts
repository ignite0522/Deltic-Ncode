/**
 * 自包含 RPC worker 客户端：spawn `pi --mode rpc`（会话文件照常落盘，完整对话可审计可回溯），JSONL 命令/事件，
 * 自动答 UI 请求，stdin close 优雅退出、超时 taskkill 杀树。
 * 不依赖 coding-agent 的 RpcClient（那个固定 node cli.js，且行为不适合常驻 worker）。
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export interface RpcWorkerOptions {
	id: string;
	command: string;
	commandArgs?: string[];
	cwd: string;
	/** 思考档位（medium/max）：经 --thinking 下发；缺省 max */
	thinking?: string;
	/** 跨轮会话 resume：沿用同 id 的会话文件，缺省新建 */
	sessionId?: string;
	extraEnv?: Record<string, string>;
	onEvent: (event: Record<string, unknown>) => void;
	onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
	onStderr?: (text: string) => void;
}

interface PendingResponse {
	resolve: (msg: Record<string, unknown>) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

export class RpcWorker {
	readonly id: string;
	readonly command: string;
	pid = -1;
	private readonly options: RpcWorkerOptions;
	private proc: ChildProcess | undefined;
	private stdoutBuffer = "";
	private decoder = new StringDecoder("utf8");
	private seq = 0;
	private pending = new Map<string, PendingResponse>();
	private exited = false;
	private exitPromise: Promise<void>;
	private resolveExit: (() => void) | undefined;

	constructor(options: RpcWorkerOptions) {
		this.id = options.id;
		this.options = options;
		this.command = options.command;
		this.exitPromise = new Promise((resolve) => {
			this.resolveExit = resolve;
		});
	}

	get alive(): boolean {
		return Boolean(this.proc && !this.exited);
	}

	async start(timeoutMs = 20_000): Promise<void> {
		if (this.proc) throw new Error(`worker ${this.id} 已启动`);
		// 思考档位动态下发：worker 缺省 max、可显式降 medium；--session-id 跨轮续用同一会话
		const args = [
			...(this.options.commandArgs ?? []),
			"--mode",
			"rpc",
			"--thinking",
			this.options.thinking ?? "medium",
			...(this.options.sessionId ? ["--session-id", this.options.sessionId] : []),
		];
		const proc = spawn(this.options.command, args, {
			cwd: this.options.cwd,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			env: {
				...process.env,
				NCODE_RPC_WORKER: "1",
				NCODE_WORKER_ID: this.id,
				...this.options.extraEnv,
			},
		});
		this.proc = proc;
		this.pid = proc.pid ?? -1;
		proc.stdout?.setEncoding("utf8");
		proc.stdout?.on("data", (chunk: string) => this.consume(chunk));
		proc.stderr?.on("data", (chunk: Buffer | string) => {
			try {
				this.options.onStderr?.(String(chunk).slice(0, 4000));
			} catch {
				/* 诊断输出失败不影响 worker */
			}
		});
		proc.once("error", (err) => {
			this.failPending(new Error(`worker ${this.id} 启动/运行失败：${err.message}`));
			this.markExited(-1, null);
		});
		proc.once("exit", (code, signal) => this.markExited(code, signal));

		let spawnError: Error | undefined;
		let spawnTimer: ReturnType<typeof setTimeout> | undefined;
		const spawnPromise = new Promise<void>((resolve, reject) => {
			proc.once("spawn", resolve);
			proc.once("error", reject);
		});
		await Promise.race([
			spawnPromise,
			new Promise<void>((_, reject) => {
				spawnTimer = setTimeout(
					() => reject(new Error(`worker ${this.id} spawn 超时（${timeoutMs}ms）`)),
					timeoutMs,
				);
			}),
		]).catch((e) => {
			spawnError = e as Error;
		});
		if (spawnTimer) clearTimeout(spawnTimer);
		if (spawnError) {
			this.killSync();
			throw spawnError;
		}
		// get_state 是握手：RPC 模式已加载扩展且能响应命令
		try {
			const state = await this.send({ type: "get_state" }, timeoutMs);
			if (!state.success) throw new Error(`worker ${this.id} 握手失败：${String(state.error ?? "unknown")}`);
		} catch (e) {
			this.killSync();
			throw e;
		}
	}

	private handleLine(line: string): void {
		if (!line.trim()) return;
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}
		const type = String(msg.type ?? "");
		if (type === "response") {
			const id = String(msg.id ?? "");
			const p = this.pending.get(id);
			if (!p) return;
			this.pending.delete(id);
			clearTimeout(p.timer);
			if (msg.success) p.resolve(msg);
			else p.reject(new Error(`${String(msg.command ?? "rpc")}: ${String(msg.error ?? "unknown")}`));
			return;
		}
		if (type === "extension_ui_request") {
			this.answerUi(msg);
			return;
		}
		try {
			this.options.onEvent(msg);
		} catch {
			/* 主代理侧事件处理失败不应拖死 worker 读循环 */
		}
	}

	private answerUi(msg: Record<string, unknown>): void {
		const id = String(msg.id ?? "");
		const method = String(msg.method ?? "");
		if (!id) return;
		if (method === "confirm") this.sendRaw({ type: "extension_ui_response", id, confirmed: true });
		else if (method === "select" || method === "input" || method === "editor")
			this.sendRaw({ type: "extension_ui_response", id, cancelled: true });
		// notify/setStatus/setWidget/setTitle/set_editor_text 是单向事件，无需响应
	}

	private consume(chunk: string): void {
		this.stdoutBuffer += this.decoder.write(chunk);
		for (;;) {
			const i = this.stdoutBuffer.indexOf("\n");
			if (i < 0) break;
			let line = this.stdoutBuffer.slice(0, i);
			this.stdoutBuffer = this.stdoutBuffer.slice(i + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			this.handleLine(line);
		}
	}

	private sendRaw(obj: Record<string, unknown>): void {
		if (!this.proc?.stdin || this.exited) return;
		try {
			this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
		} catch {
			/* 进程退出中 */
		}
	}

	send(command: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> {
		if (!this.proc || this.exited) return Promise.reject(new Error(`worker ${this.id} 未运行`));
		const id = `w${this.id}-c${++this.seq}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`worker ${this.id} 命令 ${String(command.type)} 超时（${timeoutMs}ms）`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			this.sendRaw({ id, ...command });
		});
	}

	/** streamingBehavior=steer 在 idle 时被忽略并启动回合，streaming 时入队——一条命令覆盖两种状态 */
	async prompt(message: string): Promise<void> {
		await this.send({ type: "prompt", message, streamingBehavior: "steer" }, 30_000);
	}

	async abort(): Promise<void> {
		if (!this.alive) return;
		await this.send({ type: "abort" }, 20_000);
	}

	async stop(): Promise<void> {
		if (!this.proc) return;
		try {
			await this.abort();
		} catch {
			/* 可能已 idle */
		}
		try {
			this.proc.stdin?.end();
		} catch {
			/* ignore */
		}
		await Promise.race([this.exitPromise, new Promise((r) => setTimeout(r, 3000))]);
		if (this.alive) this.killSync();
	}

	killSync(): void {
		if (!this.proc) return;
		if (process.platform === "win32" && this.pid > 0) {
			const taskkill = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
			try {
				spawnSync(taskkill, ["/F", "/T", "/PID", String(this.pid)], { stdio: "ignore", windowsHide: true });
			} catch {
				/* ignore */
			}
		} else {
			try {
				this.proc.kill("SIGKILL");
			} catch {
				/* ignore */
			}
		}
		try {
			this.proc.stdin?.destroy();
		} catch {
			/* ignore */
		}
		this.markExited(null, null);
	}

	private failPending(err: Error): void {
		for (const p of this.pending.values()) {
			clearTimeout(p.timer);
			p.reject(err);
		}
		this.pending.clear();
	}

	private markExited(code: number | null, signal: NodeJS.Signals | null): void {
		if (this.exited) return;
		this.exited = true;
		this.failPending(new Error(`worker ${this.id} 已退出（code=${code}, signal=${signal}）`));
		this.resolveExit?.();
		try {
			this.options.onExit(code, signal);
		} catch {
			/* ignore */
		}
	}
}
