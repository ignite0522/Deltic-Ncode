/**
 * worker 生命周期事件总线 + 有界历史日志（事件游标）。
 * 在线 waiter 只覆盖等待窗口；两次 wait 之间发生的事件落入日志，
 * subagent_wait(after=<cursor>) 先补读积压再进入等待。日志仅进程内，
 * 跨重启以持久状态对账（重置游标回全量快照）。
 */

export interface WorkerEvent {
	kind:
		| "task_started"
		| "task_done"
		| "task_round_done"
		| "task_failed"
		| "worker_exit"
		| "worker_error";
	worker_id: string;
	run_id?: number;
	task_id?: number;
	asset_id?: number;
	target?: string;
	attempt?: number;
	round?: number;
	outcome?: string;
	summary?: string;
	at: number;
}

export interface LoggedWorkerEvent extends WorkerEvent {
	seq: number;
}

export type WorkerEventPredicate = (ev: LoggedWorkerEvent) => boolean;

/** ponytail: 环形上限 256——覆盖一轮高并发（≤8 worker × ~5 生命周期事件 × 数轮）足够，更早事件靠 db 对账 */
const LOG_MAX = 256;
const log: LoggedWorkerEvent[] = [];
let seq = 0;

export interface EventWaiter {
	predicate: WorkerEventPredicate;
	resolve: (ev: LoggedWorkerEvent) => void;
	timer: ReturnType<typeof setTimeout>;
}
const waiters = new Set<EventWaiter>();

export function emitWorkerEvent(ev: WorkerEvent): LoggedWorkerEvent {
	const logged = { ...ev, seq: ++seq };
	log.push(logged);
	if (log.length > LOG_MAX) log.splice(0, log.length - LOG_MAX);
	for (const w of [...waiters]) {
		if (!w.predicate(logged)) continue;
		clearTimeout(w.timer);
		waiters.delete(w);
		w.resolve(logged);
	}
	return logged;
}

export function registerWaiter(w: EventWaiter): void {
	waiters.add(w);
}

export function dropWaiter(w: EventWaiter): void {
	waiters.delete(w);
}

export interface ReplayResult {
	events: LoggedWorkerEvent[];
	/** 游标落后于日志起点或超前于当前：调用方应回全量快照并从 nextCursor 重新起算 */
	reset: boolean;
	nextCursor: number;
}

export function replayWorkerEvents(
	after: number | undefined,
	predicate: WorkerEventPredicate,
): ReplayResult {
	const nextCursor = seq;
	if (after === undefined) return { events: [], reset: false, nextCursor };
	const a = Number(after);
	const oldestValid = (log[0]?.seq ?? 1) - 1;
	if (!Number.isFinite(a) || a > nextCursor || a < oldestValid) {
		return { events: [], reset: true, nextCursor };
	}
	const events = log.filter((e) => e.seq > a && predicate(e));
	return { events, reset: false, nextCursor };
}
