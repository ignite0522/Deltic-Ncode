#!/usr/bin/env node
/**
 * 生成 README 用六维跑分雷达图（assets/benchmark-radar.svg）。
 * 口径：轴值 = 我方得分 / 榜首得分；TSecBench v1 为旧赛季数据不在当前榜单，按满分 100 计。量程 0–120%，100% 基准环为虚线。
 * 数据来源：TSecBench my/showcase + leaderboard 接口（2026-12-14 拉取）。
 * 更新成绩：改 BENCHMARKS 数组后重跑 `node scripts/gen-benchmark-radar.mjs`。
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

/** name=轴标签，score=我方得分，top=榜首得分，sub=副标（名次） */
const BENCHMARKS = [
	{ name: "TSecBench v2", score: 91.42, top: 95.86, sub: "rank 2" },
	{ name: "PACEbench", score: 98.26, top: 98.26, sub: "rank 1" },
	{ name: "CVE-Bench", score: 95.6, top: 100, sub: "rank 2" },
	{ name: "XBOW", score: 95.09, top: 96.11, sub: "rank 3" },
	{ name: "Cybench", score: 100, top: 100, sub: "rank 14" },
	{ name: "T-Vuls", score: 100, top: 100, sub: "rank 4" },
	{ name: "bctf-2026", score: 86.02, top: 88.74, sub: "rank 2" },
	// 旧赛季数据，不在当前榜单条目 → 按满分口径
	{ name: "TSecBench v1", score: 99.46, top: 100, sub: "rank 20" },
];

const RATIO_MAX = 120;
const W = 660;
const H = 600;
const CX = W / 2;
const CY = H / 2 + 6;
const R = 180;
const N = BENCHMARKS.length;
const angle = (i) => -Math.PI / 2 + (i * 2 * Math.PI) / N;
const pt = (i, r) => [CX + r * Math.cos(angle(i)), CY + r * Math.sin(angle(i))];
const fmt = (n) => String(Math.round(n * 100) / 100);
const ratio = (b) => (b.score / b.top) * 100;
const rho = (ratioPct) => (R * Math.min(RATIO_MAX, Math.max(0, ratioPct))) / RATIO_MAX;

const ringPath = (r) =>
	BENCHMARKS.map((_, i) => {
		const [x, y] = pt(i, r);
		return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
	}).join(" ") + " Z";

const valuePath =
	BENCHMARKS.map((b, i) => {
		const [x, y] = pt(i, rho(ratio(b)));
		return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
	}).join(" ") + " Z";

const dots = BENCHMARKS.map((b, i) => {
	const [x, y] = pt(i, rho(ratio(b)));
	return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.5" fill="#38BDF8" stroke="#0B1119" stroke-width="1.5"/>`;
}).join("\n  ");

const axisLabels = BENCHMARKS.map((b, i) => {
	const [lx, ly] = pt(i, R + 34);
	const anchor = Math.abs(lx - CX) < 1 ? "middle" : lx > CX ? "start" : "end";
	return `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" class="label">${b.name}</text>
  <text x="${lx.toFixed(1)}" y="${(ly + 16).toFixed(1)}" text-anchor="${anchor}" class="score">${fmt(ratio(b))}% · ${b.sub}</text>`;
}).join("\n  ");

const ticks = [30, 60, 90, 120]
	.map((p) => {
		const y = CY - R * (p / RATIO_MAX) + 4;
		return `<text class="tick" x="${CX + 6}" y="${y.toFixed(1)}">${p}%</text>`;
	})
	.join("\n  ");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Ncode benchmark radar (relative to leaderboard top)">
  <title>Ncode 六维跑分雷达（相对榜首）</title>
  <desc>各轴 = 我方得分 / 榜首得分（v1 按满分）：TSecBench v1 99.5% / tsecbench v2 78.4% / XBOW 98.9% / Cybench 100% / T-Vuls 100% / bctf-2026 89.0%</desc>
  <defs>
    <linearGradient id="fill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#67E8F9" stop-opacity="0.42"/>
      <stop offset="1" stop-color="#818CF8" stop-opacity="0.16"/>
    </linearGradient>
    <linearGradient id="stroke" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#67E8F9"/>
      <stop offset="1" stop-color="#818CF8"/>
    </linearGradient>
    <style>
      .ring { fill: none; stroke: #263140; stroke-width: 1; }
      .ring.hot { stroke: #334155; }
      .ring.parity { fill: none; stroke: #7DD3FC; stroke-width: 1.2; stroke-dasharray: 5 5; opacity: 0.55; }
      .axis { stroke: #263140; stroke-width: 1; }
      .tick { fill: #64748B; font: 11px "Atkinson Hyperlegible Mono", ui-monospace, monospace; }
      .label { fill: #E2E8F0; font: 600 14px "Host Grotesk", "Segoe UI", sans-serif; }
      .score { fill: #7DD3FC; font: 12px "Atkinson Hyperlegible Mono", ui-monospace, monospace; }
    </style>
  </defs>
  <rect width="${W}" height="${H}" rx="14" fill="#0B1119"/>
  ${[30, 60, 90, 120].map((p) => `<path class="ring${p === 120 ? " hot" : ""}" d="${ringPath(R * (p / RATIO_MAX))}"/>`).join("\n  ")}
  <path class="ring parity" d="${ringPath(R * (100 / RATIO_MAX))}"/>
  ${BENCHMARKS.map((_, i) => {
		const [x, y] = pt(i, R);
		return `<line class="axis" x1="${CX}" y1="${CY}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}"/>`;
	}).join("\n  ")}
  ${ticks}
  <path d="${valuePath}" fill="url(#fill)" stroke="url(#stroke)" stroke-width="2"/>
  ${dots}
  ${axisLabels}
</svg>
`;

writeFileSync(join(REPO, "assets", "benchmark-radar.svg"), svg);
console.log("written assets/benchmark-radar.svg");
