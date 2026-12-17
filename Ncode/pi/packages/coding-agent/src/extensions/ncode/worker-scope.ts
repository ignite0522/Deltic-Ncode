/**
 * 主代理 / worker 权限边界：worker 只认自己当前 running 任务。
 * 写入类工具必须通过这里解析 asset_id/run_id，不依赖提示词自觉。
 */

import type { Store, WorkerTaskWithAsset } from "./store.ts";

export function isWorkerMode(): boolean {
	return process.env.NCODE_RPC_WORKER === "1";
}

export function workerId(): string | undefined {
	const id = process.env.NCODE_WORKER_ID?.trim();
	return id || undefined;
}

export interface AssetScope {
	assetId?: number;
	task?: WorkerTaskWithAsset;
	error?: string;
}

/** 主代理返回请求值；worker 缺省当前任务资产，显式指定必须是当前任务资产 */
export function resolveWorkerAsset(store: Store, requested?: number): AssetScope {
	if (!isWorkerMode()) return { assetId: requested };
	const wid = workerId();
	if (!wid) return { error: "worker 环境缺少 NCODE_WORKER_ID" };
	const task = store.getRunningWorkerTask(wid);
	if (!task) return { error: "当前没有 running 任务；等待主代理任务单" };
	if (requested !== undefined && Number(requested) !== task.asset_id) {
		return { error: `无权操作资产 #${requested}：当前任务资产为 #${task.asset_id}` };
	}
	return { assetId: task.asset_id, task };
}

export interface RunScope {
	runId?: number;
	task?: WorkerTaskWithAsset;
	error?: string;
}

/** worker 的 run_id 固定为当前任务 run；显式传其他 run 直接拒绝 */
export function resolveWorkerRun(store: Store, requested?: number): RunScope {
	if (!isWorkerMode()) return { runId: requested };
	const wid = workerId();
	if (!wid) return { error: "worker 环境缺少 NCODE_WORKER_ID" };
	const task = store.getRunningWorkerTask(wid);
	if (!task) return { error: "当前没有 running 任务；等待主代理任务单" };
	if (requested !== undefined && Number(requested) !== task.run_id) {
		return { error: `无权操作 run #${requested}：当前任务属于 run #${task.run_id}` };
	}
	return { runId: task.run_id, task };
}
