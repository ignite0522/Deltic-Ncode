/**
 * 机制侧实测时钟：模型累计各资产耗时推算当前时刻会数倍漂移（实证 1h41m 被算成 5h51m），
 * spawn/collect/assets_update 等回合边界工具的结果里统一附一行实测时钟供校准。
 * 时区固定UTC+8（跑分容器多为 UTC，平台健康检查返回北京时间，模型自述须对齐）。
 */

const SH_HM = new Intl.DateTimeFormat("en-GB", {
	timeZone: "Asia/Shanghai",
	hour: "2-digit",
	minute: "2-digit",
	hour12: false,
});

export function nowHHMM(): string {
	return SH_HM.format(new Date());
}

export function clockLine(): string {
	return `⏱ 实测 ${nowHHMM()}（UTC+8）——当前时刻以此为准，勿按各资产耗时/worker 时长累计推算`;
}
