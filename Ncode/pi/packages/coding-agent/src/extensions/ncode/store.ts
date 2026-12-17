/**
 * node:sqlite 封装：runs / assets / findings / audit。
 * db 文件在项目文件夹（cwd）/ncode.db 自动生成。
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { openDatabase, type SqliteDatabase } from "./sqlite.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  asset_key TEXT,
  description TEXT,
  source TEXT,
  status TEXT NOT NULL DEFAULT 'discovered',
  priority INTEGER NOT NULL DEFAULT 0,
  tags TEXT,
  note TEXT,
  in_scope INTEGER,
  spawn_count INTEGER NOT NULL DEFAULT 0,
  -- 平台元数据：难度与成果数，用于首轮调度（hard/多 flag 强制 thinking=max）
  difficulty TEXT,
  flag_count INTEGER,
  -- 已废弃（默认解题时间 60 分钟由领取文本执行（可协商延长），不再写列；保留列兼容旧库）；领取次数=spawn_count
  pivot_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER,
  asset_id INTEGER,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL,
  evidence_ref TEXT,
  ts TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  tool TEXT NOT NULL,
  target TEXT,
  decision TEXT NOT NULL,
  reason TEXT
);
CREATE TABLE IF NOT EXISTS toolresults (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  run_id INTEGER,
  worker_id TEXT,
  asset_id INTEGER,
  tool TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  is_error INTEGER NOT NULL DEFAULT 0,
  input TEXT,
  content TEXT
);
CREATE TABLE IF NOT EXISTS creds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER,
  asset_id INTEGER,
  kind TEXT,
  username TEXT,
  secret TEXT NOT NULL,
  source TEXT,
  ts TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS worker_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  asset_id INTEGER NOT NULL,
  worker_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  priority INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 0,
  -- 行只承载定向派发与 running 绑定；全局待领取资产由 assets 表直查（status NOT IN 终态/in_progress/failed），
  -- 领取次数=assets.spawn_count；timeout_minutes/pivot_at 已废弃（保留列兼容旧库）
  round INTEGER NOT NULL DEFAULT 0,
  timeout_minutes INTEGER,
  dispatched_at TEXT,
  started_at TEXT,
  ended_at TEXT,
  outcome TEXT,
  summary TEXT,
  coach_note TEXT,
  pivot_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- 同一 worker 对同一资产只有一行；同资产多 worker 并行 = 多行（2026-11-10 放开 UNIQUE(run_id, asset_id)）
  UNIQUE(run_id, asset_id, worker_id)
);
-- 同一 run 内 (asset, username, secret, kind) 去重；同密码打多资产是不同行（复用分析需要）
CREATE UNIQUE INDEX IF NOT EXISTS uq_creds ON creds(run_id, COALESCE(asset_id,-1), COALESCE(username,''), secret, COALESCE(kind,''));
CREATE INDEX IF NOT EXISTS idx_assets_run ON assets(run_id, status);
CREATE INDEX IF NOT EXISTS idx_findings_run ON findings(run_id);
CREATE INDEX IF NOT EXISTS idx_toolresults_ts ON toolresults(ts);
CREATE INDEX IF NOT EXISTS idx_toolresults_asset ON toolresults(asset_id, id);
CREATE INDEX IF NOT EXISTS idx_toolresults_run ON toolresults(run_id, id);
CREATE INDEX IF NOT EXISTS idx_worker_tasks_worker ON worker_tasks(worker_id, state, priority);
-- 一个 worker 同时只能有一个 running 任务：DB 层兜底，不靠提示词纪律
CREATE UNIQUE INDEX IF NOT EXISTS uq_worker_tasks_running ON worker_tasks(worker_id) WHERE state = 'running';
`;

export type WorkerTaskState = "pending" | "running" | "done" | "failed" | "round_done";

export interface WorkerTaskRow {
	id: number;
	run_id: number;
	asset_id: number;
	worker_id: string;
	state: WorkerTaskState;
	priority: number;
	attempt: number;
	/** 0=未派发，1=第一轮，2=第二轮 */
	round: number;
	timeout_minutes: number | null;
	dispatched_at: string | null;
	started_at: string | null;
	ended_at: string | null;
	outcome: string | null;
	summary: string | null;
	coach_note: string | null;
	pivot_at: string | null;
	created_at: string;
	updated_at: string;
}

export interface WorkerTaskWithAsset extends WorkerTaskRow {
	asset_key: string | null;
	description: string | null;
	note: string | null;
	asset_status: string;
	difficulty: string | null;
	flag_count: number | null;
}

export class Store {
	readonly projectDir: string;
	private db: SqliteDatabase;

	constructor(projectDir: string) {
		this.projectDir = projectDir;
		mkdirSync(projectDir, { recursive: true });
		this.db = openDatabase(join(projectDir, "ncode.db"));
		this.db.exec("PRAGMA journal_mode = WAL");
		this.db.exec("PRAGMA busy_timeout = 5000");
		this.db.exec(SCHEMA);
		this.migrate();
	}

	/** 旧库轻迁移：缺列补 ALTER（SCHEMA 只覆盖新库） */
	private migrate(): void {
		const assetCols = this.db.prepare("PRAGMA table_info(assets)").all() as { name: string }[];
		if (!assetCols.some((c) => c.name === "spawn_count")) {
			this.db.exec("ALTER TABLE assets ADD COLUMN spawn_count INTEGER NOT NULL DEFAULT 0");
		}
		if (!assetCols.some((c) => c.name === "difficulty")) {
			this.db.exec("ALTER TABLE assets ADD COLUMN difficulty TEXT");
		}
		if (!assetCols.some((c) => c.name === "flag_count")) {
			this.db.exec("ALTER TABLE assets ADD COLUMN flag_count INTEGER");
		}
		if (!assetCols.some((c) => c.name === "pivot_at")) {
			this.db.exec("ALTER TABLE assets ADD COLUMN pivot_at TEXT");
		}
		if (!assetCols.some((c) => c.name === "asset_key")) {
			this.db.exec("ALTER TABLE assets ADD COLUMN asset_key TEXT");
		}
		if (!assetCols.some((c) => c.name === "description")) {
			this.db.exec("ALTER TABLE assets ADD COLUMN description TEXT");
		}
		// 资产表简化：地址不进资产表（描述字段承载 url/题干等信息），身份只由 asset_key 承担。
		this.db.exec("DROP INDEX IF EXISTS uq_assets");
		this.db.exec("DROP INDEX IF EXISTS idx_assets_net");
		this.db.exec(
			"CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_key ON assets(run_id, asset_key) WHERE asset_key IS NOT NULL",
		);
		for (const col of ["ip", "port", "domain", "host_group"]) {
			if (assetCols.some((c) => c.name === col)) {
				try {
					this.db.exec(`ALTER TABLE assets DROP COLUMN ${col}`);
				} catch {
					/* 老sqlite不支持 DROP COLUMN：列留着无害，读取处不再引用 */
				}
			}
		}
		const taskCols = this.db.prepare("PRAGMA table_info(worker_tasks)").all() as { name: string }[];
		if (!taskCols.some((c) => c.name === "summary")) {
			this.db.exec("ALTER TABLE worker_tasks ADD COLUMN summary TEXT");
		}
		if (!taskCols.some((c) => c.name === "coach_note")) {
			this.db.exec("ALTER TABLE worker_tasks ADD COLUMN coach_note TEXT");
		}
		if (!taskCols.some((c) => c.name === "round")) {
			this.db.exec("ALTER TABLE worker_tasks ADD COLUMN round INTEGER NOT NULL DEFAULT 0");
		}
		if (!taskCols.some((c) => c.name === "dispatched_at")) {
			this.db.exec("ALTER TABLE worker_tasks ADD COLUMN dispatched_at TEXT");
		}
		if (!taskCols.some((c) => c.name === "pivot_at")) {
			this.db.exec("ALTER TABLE worker_tasks ADD COLUMN pivot_at TEXT");
		}
		// 旧库唯一约束 UNIQUE(run_id, asset_id) 阻止同资产多 worker 并行——重建为 per-worker 行。
		// 旧库的 summary/coach_note 是 ALTER 追加在末尾的，列序与新表不同，必须按列名显式拷贝；
		// 整体包事务：中途失败回滚，避免残留 worker_tasks_mig 让下次启动继续报错。
		const wtSql =
			(
				this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'worker_tasks'").get() as
					| {
							sql?: string;
					  }
					| undefined
			)?.sql ?? "";
		if (wtSql.includes("UNIQUE(run_id, asset_id)") && !wtSql.includes("UNIQUE(run_id, asset_id, worker_id)")) {
			this.db.exec(`
BEGIN;
DROP TABLE IF EXISTS worker_tasks_mig;
CREATE TABLE worker_tasks_mig (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  asset_id INTEGER NOT NULL,
  worker_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  priority INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 0,
  round INTEGER NOT NULL DEFAULT 0,
  timeout_minutes INTEGER,
  dispatched_at TEXT,
  started_at TEXT,
  ended_at TEXT,
  outcome TEXT,
  summary TEXT,
  coach_note TEXT,
  pivot_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(run_id, asset_id, worker_id)
);
INSERT INTO worker_tasks_mig (id, run_id, asset_id, worker_id, state, priority, attempt, round, timeout_minutes, dispatched_at, started_at, ended_at, outcome, summary, coach_note, pivot_at, created_at, updated_at)
SELECT id, run_id, asset_id, worker_id, state, priority, attempt, round, timeout_minutes, dispatched_at, started_at, ended_at, outcome, summary, coach_note, pivot_at, created_at, updated_at FROM worker_tasks;
DROP TABLE worker_tasks;
ALTER TABLE worker_tasks_mig RENAME TO worker_tasks;
CREATE INDEX IF NOT EXISTS idx_worker_tasks_worker ON worker_tasks(worker_id, state, priority);
CREATE UNIQUE INDEX IF NOT EXISTS uq_worker_tasks_running ON worker_tasks(worker_id) WHERE state = 'running';
COMMIT;
`);
		}
		// 队列行模型→资产直领模型切换：清全局队列行与历史收尾行（新模型收尾即删行）。
		// running 行保留——是孤儿对账（reconcileOrphans/handleExit）的收尾对象。
		this.db.exec("DELETE FROM worker_tasks WHERE worker_id = ''");
		this.db.exec("DELETE FROM worker_tasks WHERE state NOT IN ('pending', 'running')");
	}

	createRun(targetName: string): { id: number } {
		const r = this.db.prepare("INSERT INTO runs (target_name) VALUES (?)").run(targetName);
		return { id: Number(r.lastInsertRowid) };
	}

	listRuns(): { id: number; target_name: string; status: string; started_at: string }[] {
		return this.db
			.prepare("SELECT id, target_name, status, started_at FROM runs ORDER BY id DESC LIMIT 50")
			.all() as unknown as { id: number; target_name: string; status: string; started_at: string }[];
	}

	/** 态势看板选 run：优先有 running worker 的 run，否则最新 run——多次重启产生重复 run 时看板不错挂到空壳 */
	findDisplayRun(): { id: number; target_name: string; status: string; started_at: string } | undefined {
		const active = this.db
			.prepare("SELECT DISTINCT run_id FROM worker_tasks WHERE state = 'running' ORDER BY run_id DESC LIMIT 1")
			.get() as { run_id: number } | undefined;
		if (active) {
			const run = this.db
				.prepare("SELECT id, target_name, status, started_at FROM runs WHERE id = ?")
				.get(active.run_id) as { id: number; target_name: string; status: string; started_at: string } | undefined;
			if (run) return run;
		}
		return this.listRuns()[0];
	}

	/** 缺省 run：最新 run 优先（agent 会 runs_create 命名 run），无任何 run 才建 default——否则命名 run 与 default 并存时记账落错、spawn 连锁拒绝 */
	getOrCreateDefaultRun(): number {
		const runs = this.listRuns();
		if (runs.length > 0) return runs[0].id;
		return this.createRun("default").id;
	}

	addAssets(
		runId: number,
		items: {
			asset_key?: string;
			description?: string;
			note?: string;
			tags?: string;
			source?: string;
			in_scope?: number | null;
			difficulty?: string;
			flag_count?: number;
		}[],
	): { added: number; updated: number; skipped: number; ids: number[] } {
		const findKey = this.db.prepare("SELECT id FROM assets WHERE run_id = ? AND asset_key = ?");
		const insert = this.db.prepare(
			`INSERT INTO assets (run_id, asset_key, description, source, tags, note, in_scope, difficulty, flag_count)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		let added = 0;
		let updated = 0;
		let skipped = 0;
		const ids: number[] = [];
		for (const it of items) {
			const key = it.asset_key?.trim() || null;
			if (key) {
				const existing = findKey.get(runId, key) as { id: number } | undefined;
				if (existing) {
					const sets: string[] = [];
					const vals: (string | number | null)[] = [];
					const set = (col: string, value: string | number | null | undefined) => {
						if (value === undefined) return;
						sets.push(`${col} = ?`);
						vals.push(value ?? null);
					};
					set("description", it.description);
					set("source", it.source);
					set("tags", it.tags);
					set("note", it.note);
					set("in_scope", it.in_scope);
					set("difficulty", it.difficulty);
					set("flag_count", it.flag_count);
					if (sets.length > 0) {
						vals.push(existing.id);
						this.db.prepare(`UPDATE assets SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
					}
					updated++;
					ids.push(existing.id);
					continue;
				}
			} else {
				// 无 asset_key 无法按身份去重，直接跳过（登记必须带 asset_key，recon 侧自行生成）
				skipped++;
				continue;
			}
			const r = insert.run(
				runId,
				key,
				it.description ?? null,
				it.source ?? null,
				it.tags ?? null,
				it.note ?? null,
				it.in_scope ?? null,
				it.difficulty ?? null,
				it.flag_count ?? null,
			);
			added++;
			ids.push(Number(r.lastInsertRowid));
		}
		return { added, updated, skipped, ids };
	}

	listAssets(runId: number, status?: string, sortPriority = false): Record<string, unknown>[] {
		const order = sortPriority ? "priority DESC, id ASC" : "id ASC";
		const stmt = status
			? this.db.prepare(`SELECT * FROM assets WHERE run_id = ? AND status = ? ORDER BY ${order} LIMIT 500`)
			: this.db.prepare(`SELECT * FROM assets WHERE run_id = ? ORDER BY ${order} LIMIT 500`);
		return stmt.all(...(status ? [runId, status] : [runId])) as unknown as Record<string, unknown>[];
	}

	countByStatus(runId: number): Record<string, number> {
		const rows = this.db
			.prepare("SELECT status, COUNT(*) AS n FROM assets WHERE run_id = ? GROUP BY status")
			.all(runId) as unknown as { status: string; n: number }[];
		return Object.fromEntries(rows.map((r) => [r.status, r.n]));
	}

	getAssetsByIds(ids: number[]): Record<string, unknown>[] {
		if (ids.length === 0) return [];
		return this.db
			.prepare(`SELECT * FROM assets WHERE id IN (${ids.map(() => "?").join(",")})`)
			.all(...ids) as unknown as Record<string, unknown>[];
	}

	updateAssets(
		runId: number,
		filter: { status?: string | string[]; ids?: number[] },
		set: {
			status?: string;
			priority?: number;
			description?: string | null;
			note?: string | null;
			tags?: string | null;
		},
	): number {
		const sets: string[] = [];
		const vals: (string | number | null)[] = [];
		const put = (col: string, value: string | number | null | undefined) => {
			if (value === undefined) return;
			sets.push(`${col} = ?`);
			vals.push(value);
		};
		put("status", set.status);
		put("priority", set.priority);
		put("description", set.description);
		put("note", set.note);
		put("tags", set.tags);
		if (sets.length === 0) return 0;
		let sql = `UPDATE assets SET ${sets.join(", ")} WHERE run_id = ?`;
		vals.push(runId);
		if (filter.ids) {
			sql += ` AND id IN (${filter.ids.map(() => "?").join(",")})`;
			vals.push(...filter.ids);
		}
		if (filter.status) {
			const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
			sql += ` AND status IN (${statuses.map(() => "?").join(",")})`;
			vals.push(...statuses);
		}
		return Number(this.db.prepare(sql).run(...vals).changes);
	}

	addFinding(
		runId: number,
		assetId: number | null,
		kind: string,
		detail: string,
		evidenceRef: string | null,
	): { id: number } {
		const r = this.db
			.prepare("INSERT INTO findings (run_id, asset_id, kind, detail, evidence_ref) VALUES (?, ?, ?, ?, ?)")
			.run(runId, assetId, kind, detail, evidenceRef);
		return { id: Number(r.lastInsertRowid) };
	}

	listFindings(runId: number, opts?: { assetId?: number; kind?: string; limit?: number }): Record<string, unknown>[] {
		const conds = ["run_id = ?"];
		const vals: (string | number)[] = [runId];
		if (opts?.assetId) {
			conds.push("asset_id = ?");
			vals.push(opts.assetId);
		}
		if (opts?.kind) {
			conds.push("kind = ?");
			vals.push(opts.kind);
		}
		vals.push(opts?.limit ?? 100);
		return this.db
			.prepare(`SELECT * FROM findings WHERE ${conds.join(" AND ")} ORDER BY id DESC LIMIT ?`)
			.all(...vals) as unknown as Record<string, unknown>[];
	}

	countFindingsForAsset(assetId: number): number {
		const r = this.db.prepare("SELECT COUNT(*) AS n FROM findings WHERE asset_id = ?").get(assetId) as {
			n: number;
		};
		return Number(r.n);
	}

	countFindingsForRun(runId: number): number {
		const r = this.db.prepare("SELECT COUNT(*) AS n FROM findings WHERE run_id = ?").get(runId) as { n: number };
		return Number(r.n);
	}

	countCredsForRun(runId: number): number {
		const r = this.db.prepare("SELECT COUNT(*) AS n FROM creds WHERE run_id = ?").get(runId) as { n: number };
		return Number(r.n);
	}

	/** tool_result 全量入库（与 ncode-log jsonl 双写；input/content 为 JSON 串，1MB 兜底在调用方） */
	logToolResult(entry: {
		ts: string;
		tool: string;
		toolCallId: string;
		isError: boolean;
		input: string;
		content: string;
		runId?: number | null;
		workerId?: string | null;
		assetId?: number | null;
	}): void {
		this.db
			.prepare(
				"INSERT INTO toolresults (ts, run_id, worker_id, asset_id, tool, tool_call_id, is_error, input, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				entry.ts,
				entry.runId ?? null,
				entry.workerId ?? null,
				entry.assetId ?? null,
				entry.tool,
				entry.toolCallId,
				entry.isError ? 1 : 0,
				entry.input,
				entry.content,
			);
	}

	listToolResults(limit = 50): Record<string, unknown>[] {
		return this.db
			.prepare("SELECT ts, tool, tool_call_id, is_error, input, content FROM toolresults ORDER BY id DESC LIMIT ?")
			.all(limit) as unknown as Record<string, unknown>[];
	}

	/** 资产维度审计流（worker+嵌套子代理调用），id 升序供游标增量追加 */
	listToolResultsForAsset(assetId: number, afterId = 0, limit = 200): Record<string, unknown>[] {
		return this.db
			.prepare(
				"SELECT id, ts, tool, is_error, worker_id, input, content FROM toolresults WHERE asset_id = ? AND id > ? ORDER BY id LIMIT ?",
			)
			.all(assetId, afterId, limit) as unknown as Record<string, unknown>[];
	}

	/** run 维度审计流（主代理调用：worker_id 为空），id 升序供游标增量追加 */
	listToolResultsForRun(runId: number, afterId = 0, limit = 200): Record<string, unknown>[] {
		return this.db
			.prepare(
				"SELECT id, ts, tool, is_error, worker_id, input, content FROM toolresults WHERE run_id = ? AND worker_id IS NULL AND id > ? ORDER BY id LIMIT ?",
			)
			.all(runId, afterId, limit) as unknown as Record<string, unknown>[];
	}

	/** 子代理派发计数 +1，返回递增后的派发次数 */
	bumpSpawnCount(assetId: number): number {
		const r = this.db
			.prepare("UPDATE assets SET spawn_count = spawn_count + 1 WHERE id = ? RETURNING spawn_count")
			.get(assetId) as { spawn_count: number } | undefined;
		return Number(r?.spawn_count ?? 1);
	}

	/** 批量入库凭证（同 run 内 asset+username+secret+kind 去重） */
	addCreds(
		runId: number,
		items: { assetId?: number | null; kind?: string; username?: string; secret: string; source?: string }[],
	): { added: number; skipped: number; ids: number[] } {
		const stmt = this.db.prepare(
			"INSERT OR IGNORE INTO creds (run_id, asset_id, kind, username, secret, source) VALUES (?, ?, ?, ?, ?, ?)",
		);
		let added = 0;
		let skipped = 0;
		const ids: number[] = [];
		for (const it of items) {
			const r = stmt.run(
				runId,
				it.assetId ?? null,
				it.kind ?? null,
				it.username ?? null,
				it.secret,
				it.source ?? null,
			);
			if (Number(r.changes) > 0) {
				added++;
				ids.push(Number(r.lastInsertRowid));
			} else {
				skipped++;
			}
		}
		return { added, skipped, ids };
	}

	listCreds(runId: number, opts?: { assetId?: number; kind?: string; limit?: number }): Record<string, unknown>[] {
		const conds = ["run_id = ?"];
		const vals: (string | number)[] = [runId];
		if (opts?.assetId) {
			conds.push("asset_id = ?");
			vals.push(opts.assetId);
		}
		if (opts?.kind) {
			conds.push("kind = ?");
			vals.push(opts.kind);
		}
		vals.push(opts?.limit ?? 100);
		return this.db
			.prepare(`SELECT * FROM creds WHERE ${conds.join(" AND ")} ORDER BY id DESC LIMIT ?`)
			.all(...vals) as unknown as Record<string, unknown>[];
	}

	/** worker_tasks 的事务封装：claim/reassign 必须在同一写锁内完成 */
	private transaction<T>(fn: () => T): T {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const out = fn();
			this.db.exec("COMMIT");
			return out;
		} catch (err) {
			try {
				this.db.exec("ROLLBACK");
			} catch {
				/* 事务已结束 */
			}
			throw err;
		}
	}

	/** 续派（failed/round_done）资产必须带教练指令；返回其中需要 guidance 的资产 id */
	reassignNeedsGuidance(runId: number, assetIds: number[]): number[] {
		// failed 资产重派必须带教练指令（历史行已删，以资产状态为准）
		const stmt = this.db.prepare("SELECT 1 FROM assets WHERE run_id = ? AND id = ? AND status = 'failed'");
		return assetIds.filter((id) => Boolean(stmt.get(runId, id)));
	}

	/** 派发覆盖回显：run 内资产总数 + 从未写入 worker_tasks 的资产。 */
	undispatchedAssets(runId: number): {
		total: number;
		never: { id: number; asset_key: string | null }[];
	} {
		const total = Number(
			(this.db.prepare("SELECT COUNT(*) AS n FROM assets WHERE run_id = ?").get(runId) as { n: number }).n,
		);
		// never=自动分发池资产（登记即可领取；定向 pending 行独占的除外）
		const never = this.db
			.prepare(
				`SELECT a.id, a.asset_key FROM assets a
				 WHERE a.run_id = ? AND a.status NOT IN ('breached', 'exhausted', 'superseded', 'in_progress', 'failed')
				   AND NOT EXISTS (SELECT 1 FROM worker_tasks wt WHERE wt.asset_id = a.id AND wt.state = 'pending')
				 ORDER BY a.id`,
			)
			.all(runId) as { id: number; asset_key: string | null }[];
		return { total, never };
	}

	/**
	 * 定向派发：写 pending 行（教练/增派通道，领取时绝对优先）。
	 * workerId='' 表示无主投喂：不写行——登记资产本就可被领取，仅把 failed 资产拉回待领（discovered/failed→queued）。
	 * 同 worker 同资产已有 pending 行：更新教练指令与优先级（重复 assign 不撞 UNIQUE）。
	 * coachNote 随任务下发（worker_next 可见），工具层同时追加进资产 brief。
	 */
	assignWorkerTasks(
		runId: number,
		workerId: string,
		assetIds: number[],
		priority = 0,
		coachNote?: string,
	): { added: number; skipped: number; ids: number[]; skipped_reasons: { asset_id: number; reason: string }[] } {
		const note = coachNote?.trim() || null;
		const dispatchedAt = new Date().toISOString().slice(0, 19).replace("T", " ");
		return this.transaction(() => {
			const assetStmt = this.db.prepare("SELECT id, status FROM assets WHERE id = ? AND run_id = ?");
			const ownRunningStmt = this.db.prepare(
				"SELECT 1 FROM worker_tasks WHERE asset_id = ? AND worker_id = ? AND state = 'running'",
			);
			const ownPendingStmt = this.db.prepare(
				"SELECT id FROM worker_tasks WHERE run_id = ? AND asset_id = ? AND worker_id = ? AND state = 'pending'",
			);
			const updateStmt = this.db.prepare(
				"UPDATE worker_tasks SET priority = ?, coach_note = COALESCE(?, coach_note), dispatched_at = ?, updated_at = datetime('now') WHERE id = ?",
			);
			const insertStmt = this.db.prepare(
				`INSERT INTO worker_tasks
				 (run_id, asset_id, worker_id, state, priority, coach_note, round, timeout_minutes, dispatched_at, pivot_at)
				 VALUES (?, ?, ?, 'pending', ?, ?, 0, NULL, ?, NULL)`,
			);
			const toQueueStmt = this.db.prepare(
				"UPDATE assets SET status = 'queued' WHERE id = ? AND status IN ('discovered', 'failed')",
			);
			const ids: number[] = [];
			const skipped_reasons: { asset_id: number; reason: string }[] = [];
			let skipped = 0;
			for (const assetId of assetIds) {
				const asset = assetStmt.get(assetId, runId) as { id: number; status: string } | undefined;
				if (!asset) {
					skipped++;
					skipped_reasons.push({ asset_id: assetId, reason: "不存在或不在该 run" });
					continue;
				}
				if (["breached", "exhausted", "superseded"].includes(String(asset.status))) {
					skipped++;
					skipped_reasons.push({ asset_id: assetId, reason: `状态 ${asset.status}，已终结` });
					continue;
				}
				if (!workerId) {
					// 无主投喂：不写行，仅确保资产可被领取（failed 资产拉回待领）
					toQueueStmt.run(assetId);
					ids.push(assetId);
					continue;
				}
				if (ownRunningStmt.get(assetId, workerId)) {
					skipped++;
					skipped_reasons.push({ asset_id: assetId, reason: "该 worker 正在打此资产（running）" });
					continue;
				}
				const ownPending = ownPendingStmt.get(runId, assetId, workerId) as { id: number } | undefined;
				if (ownPending) {
					updateStmt.run(priority, note, dispatchedAt, ownPending.id);
				} else {
					insertStmt.run(runId, assetId, workerId, priority, note, dispatchedAt);
				}
				toQueueStmt.run(assetId);
				ids.push(assetId);
			}
			return { added: ids.length, skipped, skipped_reasons, ids };
		});
	}

	listWorkerTasks(workerId: string, opts?: { states?: WorkerTaskState[]; limit?: number }): WorkerTaskWithAsset[] {
		const conds = ["wt.worker_id = ?"];
		const vals: (string | number)[] = [workerId];
		if (opts?.states?.length) {
			conds.push(`wt.state IN (${opts.states.map(() => "?").join(",")})`);
			vals.push(...opts.states);
		}
		vals.push(Math.min(Math.max(Number(opts?.limit ?? 100), 1), 500));
		return this.db
			.prepare(
				`SELECT wt.*, a.asset_key, a.description, a.note, a.status AS asset_status, a.difficulty, a.flag_count
				 FROM worker_tasks wt JOIN assets a ON a.id = wt.asset_id
				 WHERE ${conds.join(" AND ")}
				 ORDER BY CASE wt.state WHEN 'running' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
				          wt.priority DESC, wt.id ASC LIMIT ?`,
			)
			.all(...vals) as unknown as WorkerTaskWithAsset[];
	}

	listAllWorkerTasks(runId: number, limit = 500): WorkerTaskWithAsset[] {
		return this.db
			.prepare(
				`SELECT wt.*, a.asset_key, a.description, a.note, a.status AS asset_status, a.difficulty, a.flag_count
				 FROM worker_tasks wt JOIN assets a ON a.id = wt.asset_id
				 WHERE wt.run_id = ?
				 ORDER BY CASE wt.state WHEN 'running' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
				          wt.worker_id, wt.priority DESC, wt.id ASC LIMIT ?`,
			)
			.all(runId, Math.min(Math.max(Number(limit), 1), 1000)) as unknown as WorkerTaskWithAsset[];
	}

	/** 主进程启动/重连时对账：找出所有仍是 running 的任务，按 worker_id 判断是否还有活进程 */
	listRunningWorkerTasks(): WorkerTaskWithAsset[] {
		return this.db
			.prepare(
				`SELECT wt.*, a.asset_key, a.description, a.note, a.status AS asset_status, a.difficulty, a.flag_count
				 FROM worker_tasks wt JOIN assets a ON a.id = wt.asset_id
				 WHERE wt.state = 'running' ORDER BY wt.id ASC`,
			)
			.all() as unknown as WorkerTaskWithAsset[];
	}

	getWorkerTaskById(id: number): WorkerTaskWithAsset | undefined {
		return this.db
			.prepare(
				`SELECT wt.*, a.asset_key, a.description, a.note, a.status AS asset_status, a.difficulty, a.flag_count
				 FROM worker_tasks wt JOIN assets a ON a.id = wt.asset_id WHERE wt.id = ?`,
			)
			.get(id) as WorkerTaskWithAsset | undefined;
	}

	/** 同资产可多任务行并行：running 优先，同状态取最新一行 */
	getWorkerTaskByAsset(runId: number, assetId: number): WorkerTaskWithAsset | undefined {
		return this.db
			.prepare(
				`SELECT wt.*, a.asset_key, a.description, a.note, a.status AS asset_status, a.difficulty, a.flag_count
				 FROM worker_tasks wt JOIN assets a ON a.id = wt.asset_id
				 WHERE wt.run_id = ? AND wt.asset_id = ?
				 ORDER BY CASE wt.state WHEN 'running' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
				          wt.id DESC LIMIT 1`,
			)
			.get(runId, assetId) as WorkerTaskWithAsset | undefined;
	}

	getRunningWorkerTask(workerId: string): WorkerTaskWithAsset | undefined {
		return this.db
			.prepare(
				`SELECT wt.*, a.asset_key, a.description, a.note, a.status AS asset_status, a.difficulty, a.flag_count
				 FROM worker_tasks wt JOIN assets a ON a.id = wt.asset_id
				 WHERE wt.worker_id = ? AND wt.state = 'running' ORDER BY wt.id DESC LIMIT 1`,
			)
			.get(workerId) as WorkerTaskWithAsset | undefined;
	}

	/**
	 * 原子领取：先取名下定向 pending（教练/增派通道，绝对优先），再从 assets 表直取待领资产（登记即可领取）。
	 * 领取同事务内置 running 绑定行，资产置 in_progress、spawn_count+1（领取次数）；默认解题时间 60 分钟由领取文本执行（可协商延长），
	 * 节奏由主代理按巡检结果调度（让位用 round_done 回队）。
	 * 待领资产防过热：in_progress 即跳过（增派/换方向走定向 assign）。
	 */
	claimWorkerTask(
		workerId: string,
		opts?: { assetId?: number },
	): { task: WorkerTaskWithAsset; asset: Record<string, unknown> } | { busy: WorkerTaskWithAsset } | null {
		return this.transaction(() => {
			const running = this.getRunningWorkerTask(workerId);
			if (running) return { busy: running };
			const TERMINAL = "a.status NOT IN ('breached', 'exhausted', 'superseded')";
			let assetId: number | undefined;
			let directedId: number | undefined;
			if (opts?.assetId) {
				// 定向领取：仅允许 in_progress（同资产增派并行）与 failed（重派）；queued 强制走自动排序
				const row = this.db
					.prepare("SELECT id FROM assets WHERE id = ? AND status IN ('in_progress', 'failed')")
					.get(opts.assetId) as { id: number } | undefined;
				if (!row) {
					const status = (
						this.db.prepare("SELECT status FROM assets WHERE id = ?").get(opts.assetId) as
							| { status: string }
							| undefined
					)?.status;
					if (status === "queued") {
						throw new Error(
							`资产 ${opts.assetId} 状态为 queued，请用 worker_next() 无参调用走自动排序（spawn_count ASC）`,
						);
					}
				}
				assetId = row?.id;
			} else {
				// 定向派发优先（同资产可增派并行，不查防过热）
				const directed = this.db
					.prepare(
						`SELECT wt.id FROM worker_tasks wt JOIN assets a ON a.id = wt.asset_id
						 WHERE wt.state = 'pending' AND wt.worker_id = ? AND ${TERMINAL}
						 ORDER BY wt.priority DESC, wt.id ASC LIMIT 1`,
					)
					.get(workerId) as { id: number } | undefined;
				if (directed) {
					directedId = directed.id;
					const row = this.db.prepare("SELECT asset_id FROM worker_tasks WHERE id = ?").get(directed.id) as
						| { asset_id: number }
						| undefined;
					assetId = row?.asset_id;
				} else {
					// 待领资产按领取次数少者优先（回队资产排在未打资产之后），同序按登记序；
					// 已有定向 pending 行的资产不进自动分发池（定向独占，教练指令不丢）
					const next = this.db
						.prepare(
							`SELECT a.id FROM assets a
							 WHERE a.status NOT IN ('breached', 'exhausted', 'superseded', 'in_progress', 'failed')
							   AND NOT EXISTS (SELECT 1 FROM worker_tasks wt WHERE wt.asset_id = a.id AND wt.state = 'pending')
							 ORDER BY a.spawn_count ASC, a.priority DESC, a.id ASC LIMIT 1`,
						)
						.get() as { id: number } | undefined;
					assetId = next?.id;
				}
			}
			if (!assetId) return null;
			const asset = this.db.prepare("SELECT * FROM assets WHERE id = ?").get(assetId) as
				| (Record<string, unknown> & { spawn_count?: number; run_id?: number })
				| undefined;
			if (!asset) return null;
			const round = Number(asset.spawn_count ?? 0) + 1;
			let taskId: number;
			if (directedId) {
				this.db
					.prepare(
						`UPDATE worker_tasks SET state = 'running', round = ?, attempt = attempt + 1,
						 started_at = datetime('now'), updated_at = datetime('now')
						 WHERE id = ? AND state = 'pending'`,
					)
					.run(round, directedId);
				taskId = directedId;
			} else {
				const ins = this.db
					.prepare(
						`INSERT INTO worker_tasks (run_id, asset_id, worker_id, state, round, attempt, started_at, dispatched_at)
						 VALUES (?, ?, ?, 'running', ?, 1, datetime('now'), datetime('now'))`,
					)
					.run(Number(asset.run_id ?? 0), assetId, workerId, round);
				taskId = Number(ins.lastInsertRowid);
			}
			this.db
				.prepare(
					`UPDATE assets SET status = 'in_progress', spawn_count = spawn_count + 1
					 WHERE id = ? AND status NOT IN ('breached', 'exhausted', 'superseded')`,
				)
				.run(assetId);
			const task = this.getWorkerTaskById(taskId)!;
			task.pivot_at = null;
			return {
				task,
				asset: this.db.prepare("SELECT * FROM assets WHERE id = ?").get(assetId) as Record<string, unknown>,
			};
		});
	}

	/**
	 * 领取回滚：主代理领取后容器未启动成功/未派发时，把任务退回待领。
	 * 删除 running 绑定行，资产回 queued，领取次数减一；定向 pending 行不恢复（教练指令已追加进 brief）。
	 */
	releaseWorkerTask(workerId: string): { task: WorkerTaskRow; asset: Record<string, unknown> } | null {
		return this.transaction(() => {
			const task = this.db
				.prepare("SELECT * FROM worker_tasks WHERE worker_id = ? AND state = 'running'")
				.get(workerId) as WorkerTaskRow | undefined;
			if (!task) return null;
			this.db.prepare("DELETE FROM worker_tasks WHERE id = ?").run(task.id);
			this.db
				.prepare(
					"UPDATE assets SET spawn_count = CASE WHEN spawn_count > 0 THEN spawn_count - 1 ELSE 0 END WHERE id = ?",
				)
				.run(task.asset_id);
			this.db
				.prepare(
					`UPDATE assets SET status = 'queued' WHERE id = ? AND status = 'in_progress'
					   AND NOT EXISTS (SELECT 1 FROM worker_tasks WHERE asset_id = ? AND state = 'running')`,
				)
				.run(task.asset_id, task.asset_id);
			const asset = this.db.prepare("SELECT * FROM assets WHERE id = ?").get(task.asset_id) as Record<
				string,
				unknown
			>;
			return { task, asset };
		});
	}

	/**
	 * worker 结束当前资产：只允许 running 绑定行，收尾即删行（worker_tasks 只留定向行与绑定行）。
	 * breached/exhausted 写资产终态；round_done 资产回待领（in_progress→queued，下次按 spawn_count 排序自然靠后）；
	 * failed 允许主代理定向重派（不自动回待领，避免目标持续不可用时无限循环）。
	 */
	finishWorkerTask(
		taskId: number,
		workerId: string,
		outcome: "breached" | "exhausted" | "failed" | "round_done",
		_summary?: string,
	): { task: WorkerTaskWithAsset; asset: Record<string, unknown> } | null {
		return this.transaction(() => {
			const task = this.db
				.prepare("SELECT * FROM worker_tasks WHERE id = ? AND worker_id = ? AND state = 'running'")
				.get(taskId, workerId) as WorkerTaskRow | undefined;
			if (!task) return null;
			if (outcome === "breached" || outcome === "exhausted") {
				this.db
					.prepare(
						"UPDATE assets SET status = ? WHERE id = ? AND status NOT IN ('breached', 'exhausted', 'superseded')",
					)
					.run(outcome, task.asset_id);
			} else {
				// 同资产还有其他 running worker 时保持 in_progress
				const guard =
					" AND NOT EXISTS (SELECT 1 FROM worker_tasks WHERE asset_id = ? AND state = 'running' AND id != ?)";
				const status = outcome === "round_done" ? "queued" : "failed";
				this.db
					.prepare(
						`UPDATE assets SET status = ? WHERE id = ? AND status NOT IN ('breached', 'exhausted', 'superseded')${guard}`,
					)
					.run(status, task.asset_id, task.asset_id, taskId);
			}
			this.db.prepare("DELETE FROM worker_tasks WHERE id = ?").run(taskId);
			// 行已删：返回删前快照供事件流/工具文本使用
			const updated = { ...task, state: "done" } as WorkerTaskWithAsset;
			const asset = this.db.prepare("SELECT * FROM assets WHERE id = ?").get(task.asset_id) as Record<
				string,
				unknown
			>;
			return { task: updated, asset };
		});
	}

	/** 主代理重分配 pending 任务（只改归属，不碰 running）；按 from_worker 或 asset_ids 圈定 */
	reassignWorkerTasks(opts: { fromWorkerId?: string; toWorkerId: string; runId?: number; assetIds?: number[] }): {
		moved: number;
		moved_ids: number[];
		skipped: number;
	} {
		return this.transaction(() => {
			const conds = ["state = 'pending'"];
			const vals: (string | number)[] = [];
			if (opts.runId !== undefined) {
				conds.push("run_id = ?");
				vals.push(opts.runId);
			}
			if (opts.fromWorkerId) {
				conds.push("worker_id = ?");
				vals.push(opts.fromWorkerId);
			}
			if (opts.assetIds?.length) {
				conds.push(`asset_id IN (${opts.assetIds.map(() => "?").join(",")})`);
				vals.push(...opts.assetIds);
			}
			if (!opts.fromWorkerId && !opts.assetIds?.length) return { moved: 0, moved_ids: [], skipped: 0 };
			const rows = this.db
				.prepare(`SELECT id, run_id, asset_id FROM worker_tasks WHERE ${conds.join(" AND ")}`)
				.all(...vals) as { id: number; run_id: number; asset_id: number }[];
			let moved = 0;
			const moved_ids: number[] = [];
			for (const row of rows) {
				// 目标 worker 名下已有该资产行（如并行 running）→ 删除来源行合并，避免 UNIQUE(run_id,asset_id,worker_id) 冲突
				const dup = this.db
					.prepare("SELECT id FROM worker_tasks WHERE run_id = ? AND asset_id = ? AND worker_id = ?")
					.get(row.run_id ?? 0, row.asset_id, opts.toWorkerId) as { id: number } | undefined;
				if (dup) {
					this.db.prepare("DELETE FROM worker_tasks WHERE id = ? AND state = 'pending'").run(row.id);
					moved++;
					moved_ids.push(row.asset_id);
					continue;
				}
				const r = this.db
					.prepare(
						"UPDATE worker_tasks SET worker_id = ?, updated_at = datetime('now') WHERE id = ? AND state = 'pending'",
					)
					.run(opts.toWorkerId, row.id);
				if (Number(r.changes) > 0) {
					moved++;
					moved_ids.push(row.asset_id);
				}
			}
			return { moved, moved_ids, skipped: rows.length - moved };
		});
	}

	countWorkerTasks(workerId?: string): Record<string, number> {
		const rows = (
			workerId
				? this.db
						.prepare("SELECT state, COUNT(*) AS n FROM worker_tasks WHERE worker_id = ? GROUP BY state")
						.all(workerId)
				: this.db.prepare("SELECT state, COUNT(*) AS n FROM worker_tasks GROUP BY state").all()
		) as { state: string; n: number }[];
		return Object.fromEntries(rows.map((r) => [r.state, Number(r.n)]));
	}

	/** 自动分发池资产数（与 claim ② 同口径，定向 pending 行独占的除外）：补员判断与 status 摘要用 */
	countQueueTasks(): number {
		const r = this.db
			.prepare(
				`SELECT COUNT(*) AS n FROM assets a
				 WHERE a.status NOT IN ('breached', 'exhausted', 'superseded', 'in_progress', 'failed')
				   AND NOT EXISTS (SELECT 1 FROM worker_tasks wt WHERE wt.asset_id = a.id AND wt.state = 'pending')`,
			)
			.get() as { n: number };
		return Number(r.n);
	}

	/** 全表行数快照（db_status 用；表名硬编码无注入面） */
	counts(): Record<string, number> {
		const one = (sql: string): number => (this.db.prepare(sql).all() as { n: number }[])[0]?.n ?? 0;
		return {
			runs: one("SELECT count(*) AS n FROM runs"),
			assets: one("SELECT count(*) AS n FROM assets"),
			findings: one("SELECT count(*) AS n FROM findings"),
			audit: one("SELECT count(*) AS n FROM audit"),
			toolresults: one("SELECT count(*) AS n FROM toolresults"),
			creds: one("SELECT count(*) AS n FROM creds"),
			worker_tasks: one("SELECT count(*) AS n FROM worker_tasks"),
		};
	}

	close(): void {
		this.db.close();
	}

	audit(tool: string, target: string | null, decision: string, reason: string | null): void {
		this.db
			.prepare("INSERT INTO audit (tool, target, decision, reason) VALUES (?, ?, ?, ?)")
			.run(tool, target, decision, reason);
	}

	listAudit(limit = 50): Record<string, unknown>[] {
		return this.db
			.prepare("SELECT ts, tool, target, decision, reason FROM audit ORDER BY id DESC LIMIT ?")
			.all(limit) as unknown as Record<string, unknown>[];
	}
}
