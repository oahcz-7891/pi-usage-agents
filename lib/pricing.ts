/**
 * 价格估算（人民币，元/百万 tokens）。只计 3 个主模型（不含变体）：
 * - deepseek-flash（V4.1 Flash 系列，含 deepseek-v4-flash / -1017 / -1214 / -fast 等后缀变体）：官网高峰时段价
 * - glm-5.3
 * - kimi-k3.1-pro（缓存写入不计）
 * 其他模型返回 undefined，展示为 —。
 *
 * 来源：
 *   https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 *   https://docs.bigmodel.cn/cn/guide/start/pricing
 *   https://platform.kimi.com/docs/pricing/chat
 */

export interface Price {
	/** 元 / 百万 tokens */
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/** DeepSeek 官网高峰时段价（空闲时段为半价，这里统一按峰价算） */
export const DEEPSEEK_FLASH_PEAK: Price = {
	input: 2,
	output: 8,
	cacheRead: 0.04,
	cacheWrite: 0,
};

/** GLM-5.3 官网价（缓存存储限时免费 → cacheWrite 0） */
export const GLM_5_3: Price = {
	input: 8,
	output: 28,
	cacheRead: 2,
	cacheWrite: 0,
};

/** Kimi K3.1 Pro 官网价（缓存写入分 5min/1h 两档，不计入） */
export const KIMI_K3_1_PRO: Price = {
	input: 13,
	output: 68,
	cacheRead: 1.3,
	cacheWrite: 0,
};

const FLASH_RE = /deepseek[-_.v0-9p]*flash/i;

/** 按模型名查单价；只认上面 3 个主模型（deepseek-flash 系列含后缀变体）。 */
export function priceFor(model: string): Price | undefined {
	const raw = String(model ?? "").trim();
	const name = (raw.split("/").pop() ?? raw).toLowerCase();
	if (FLASH_RE.test(name)) return DEEPSEEK_FLASH_PEAK;
	if (name === "glm-5.3") return GLM_5_3;
	if (name === "kimi-k3.1-pro" || name === "kimi-k3p1-pro") return KIMI_K3_1_PRO;
	return undefined;
}

export interface PricedTokens {
	model: string;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/** 估算一条调用的金额（元）；模型没有价格时返回 undefined。 */
export function estimateCost(t: PricedTokens): number | undefined {
	const p = priceFor(t.model);
	if (!p) return undefined;
	return (
		(t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + t.cacheWrite * p.cacheWrite) / 1e6
	);
}
