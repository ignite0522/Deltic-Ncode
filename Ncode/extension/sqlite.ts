/**
 * 跨运行时 sqlite 适配：编译进 pi.exe（bun）时用 bun:sqlite，
 * node 直跑时用 node:sqlite。只暴露 Store 用到的子集。
 */

import { createRequire } from "node:module";

export interface SqliteStmt {
	run: (...vals: (string | number | null)[]) => { changes: number | bigint; lastInsertRowid: number | bigint };
	all: (...vals: (string | number | null)[]) => unknown[];
	get: (...vals: (string | number | null)[]) => unknown;
}

export interface SqliteDatabase {
	exec(sql: string): void;
	prepare(sql: string): SqliteStmt;
	close(): void;
}

export function openDatabase(path: string): SqliteDatabase {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const req = createRequire(import.meta.url);
	if (process.versions.bun) {
		const { Database } = req("bun:sqlite");
		const db = new Database(path);
		return {
			exec: (sql: string) => db.exec(sql),
			prepare: (sql: string) => {
				const s = db.prepare(sql);
				return {
					run: (...vals: (string | number | null)[]) =>
						s.run(...vals) as { changes: number; lastInsertRowid: number },
					all: (...vals: (string | number | null)[]) => s.all(...vals) as unknown[],
					get: (...vals: (string | number | null)[]) => s.get(...vals) as unknown,
				};
			},
			close: () => db.close(),
		};
	}
	const { DatabaseSync } = req("node:sqlite");
	return new DatabaseSync(path) as SqliteDatabase;
}
