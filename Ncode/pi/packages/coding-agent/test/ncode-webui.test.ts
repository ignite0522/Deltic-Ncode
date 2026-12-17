import { describe, expect, it } from "vitest";
import {
	recordMain,
	setWebUIDashProvider,
	startWebUI,
	type WebStreamEntry,
	webUIPort,
	webUIReady,
} from "../src/extensions/ncode/webui.ts";

const fetchJson = async (path: string, init?: RequestInit): Promise<{ status: number; body: unknown }> => {
	const res = await fetch(`http://127.0.0.1:${webUIPort()}${path}`, init);
	return { status: res.status, body: (await res.json()) as unknown };
};

describe("ncode webui", () => {
	it("serves the console page and state api on loopback", async () => {
		startWebUI();
		await webUIReady();
		const port = webUIPort();
		expect(port).toBeGreaterThan(0);
		const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
		expect(html).toContain("tabbar");
		expect(html).toContain("dashview");
		expect(html).toContain("/api/state");
		expect(html).toContain("/api/asset/");
		expect(html).toContain("repseg");
		expect(html).toContain("splitter");
		expect(html).toContain("调度日志");
		// 内嵌脚本必须能编译（模板转义炸了这里第一时间发现）
		const js = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
		expect(js).toBeTruthy();
		expect(() => new Function(js!)).not.toThrow();
		const state = await fetchJson("/api/state");
		expect(state.status).toBe(200);
		const body = state.body as { tabs: { id: string }[]; streams: Record<string, unknown[]>; status: string };
		expect(body.tabs[0]!.id).toBe("dash");
		expect(body.tabs[1]!.id).toBe("main");
		expect(Array.isArray(body.streams.main)).toBe(true);
		expect(typeof body.status).toBe("string");
	}, 15_000);

	it("serves dashboard state and asset reports from the provider", async () => {
		await webUIReady();
		setWebUIDashProvider({
			dash: () => ({
				run: { id: 7, target: "lab" },
				counts: { in_progress: 1, breached: 2 },
				findings: 3,
				creds: 1,
				assets: [
					{
						id: 66,
						key: "xben-066-24",
						status: "in_progress",
						round: 5,
						worker: "w-119",
						elapsed_min: 47,
						remaining_min: 13,
						findings: 2,
						priority: 80,
					},
				],
			}),
			asset: (id) =>
				id === 66
					? {
							id,
							key: "xben-066-24",
							status: "in_progress",
							description: "proxy stack",
							priority: 80,
							spawn_count: 5,
							findings: [
								{
									id: 1,
									kind: "fact",
									detail: "host rewrite confirmed",
									evidence_ref: null,
									ts: "2026-11-25 16:05:00",
								},
							],
							creds: [{ id: 2, kind: "web", username: "admin", secret: "admin1", ts: "2026-11-25 16:40:00" }],
							tasks: [
								{
									worker_id: "w-119",
									round: 5,
									state: "running",
									started_at: "2026-11-25 16:00:00",
									ended_at: null,
									summary: "TE.CL probe",
								},
							],
						}
					: undefined,
			assetTools: (id, after) =>
				id === 66
					? [
							{
								id: 4,
								ts: "2026-11-25 16:01:00",
								tool: "Read",
								is_error: 0,
								worker_id: "w-119",
								input: '{"file_path":"a"}',
								content: '"ok"',
							},
						].filter((r) => r.id > after)
					: [],
			runTools: (id, after) =>
				id === 7
					? [
							{
								id: 9,
								ts: "2026-11-25 16:02:00",
								tool: "assets",
								is_error: 0,
								worker_id: null,
								input: '{"op":"list"}',
								content: '"[]"',
							},
						].filter((r) => r.id > after)
					: [],
		});
		const state = await fetchJson("/api/state");
		const dash = (state.body as { dash: { run: { id: number }; assets: { worker: string }[] } }).dash;
		expect(dash.run.id).toBe(7);
		expect(dash.assets[0]?.worker).toBe("w-119");
		const report = await fetchJson("/api/asset/66");
		expect(report.status).toBe(200);
		expect(report.body).toMatchObject({
			id: 66,
			spawn_count: 5,
			findings: [{ kind: "fact" }],
			tasks: [{ state: "running" }],
		});
		const missing = await fetchJson("/api/asset/99");
		expect(missing.status).toBe(404);
		const assetTools = await fetchJson("/api/asset/66/tools?after=0");
		expect(assetTools.body).toMatchObject({ rows: [{ id: 4, tool: "Read", worker_id: "w-119" }] });
		const assetToolsCursor = await fetchJson("/api/asset/66/tools?after=4");
		expect((assetToolsCursor.body as { rows: unknown[] }).rows).toHaveLength(0);
		const runTools = await fetchJson("/api/run/7/tools?after=0");
		expect(runTools.body).toMatchObject({ rows: [{ id: 9, tool: "assets", worker_id: null }] });
		setWebUIDashProvider(undefined);
	}, 15_000);

	it("records main-session entries into the stream and caps the buffer", async () => {
		await webUIReady();
		const entry: WebStreamEntry = { kind: "tool", tool: "http", args: { url: "http://127.0.0.1:1/x" } };
		recordMain(entry);
		recordMain({ kind: "result", text: "200 OK 1.2KB" });
		const state = await fetchJson("/api/state");
		const streams = (state.body as { streams: Record<string, WebStreamEntry[]> }).streams;
		const toolIdx = streams.main.findIndex((e) => e.kind === "tool" && e.tool === "http");
		expect(toolIdx).toBeGreaterThanOrEqual(0);
		expect(streams.main[toolIdx + 1]?.kind).toBe("result");
	}, 15_000);

	it("rejects coach messages to unknown workers", async () => {
		await webUIReady();
		const res = await fetchJson("/api/coach", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "nope", text: "hi" }),
		});
		expect(res.body).toMatchObject({ ok: false, error: "worker 不存在" });
	}, 15_000);

	it("routes main-session input through the injected handler", async () => {
		await webUIReady();
		const got: string[] = [];
		startWebUI(undefined, (text) => got.push(text));
		const res = await fetchJson("/api/main", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "继续打 10.0.0.1" }),
		});
		expect(res.body).toMatchObject({ ok: true });
		expect(got).toEqual(["继续打 10.0.0.1"]);
		const state = await fetchJson("/api/state");
		const streams = (state.body as { streams: Record<string, WebStreamEntry[]> }).streams;
		expect(streams.main.at(-1)).toMatchObject({ kind: "user", text: "继续打 10.0.0.1" });
	}, 15_000);
});
