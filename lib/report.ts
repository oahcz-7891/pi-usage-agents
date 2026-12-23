/** 聚合与呈现（token 统计 + 按官网人民币单价估算金额）。 */
import { SOURCES } from "./sources.ts";
import type { SessionContext, Usage } from "./sources.ts";
import { estimateCost } from "./pricing.ts";
import { dayLabel } from "./range.ts";
import type { Range } from "./range.ts";

export const ALL_PROVIDERS = "all";

export interface Tokens {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface Cell extends Tokens {
	agent: string;
	provider: string;
	model: string;
	total: number;
	calls: number;
	/** 估算金额（元）；该模型未计价时为 undefined */
	cost?: number;
}

export interface AgentGroup extends Tokens {
	agent: string;
	models: Cell[];
	total: number;
	calls: number;
}

export interface ProviderInfo {
	id: string;
	total: number;
	calls: number;
}

export interface ProviderSummary extends Tokens {
	id: string;
	total: number;
	calls: number;
	/** 估算金额（元）；没有已计价调用时为 undefined */
	cost?: number;
}

export interface Report extends Tokens {
	range: Range;
	provider: string;
	groups: AgentGroup[];
	total: number;
	calls: number;
	/** 估算金额（元）；全部未计价时为 undefined */
	cost?: number;
	files: number;
	notes: string[];
	/** 全部供应商汇总（首项 all），供 Providers 表展示，与当前筛选无关 */
	providers?: ProviderSummary[];
}

export interface ReportOptions {
	range: Range;
	/** 只扫这些 agent；缺省 = 全部 */
	agents?: Set<string>;
	/** 供应商名；缺省 = all（所有供应商汇总） */
	provider?: string;
	/** session 范围：只统计当前 pi 会话 + 子代理 */
	session?: SessionContext;
}

export interface ScanResult {
	usage: Usage[];
	files: number;
	notes: string[];
}

export function totalOf(t: Tokens): number {
	return t.input + t.output + t.cacheRead + t.cacheWrite;
}

/** 扫一次所有 agent，拿到全部调用（不按供应商过滤）。 */
export async function scanAll(opts: ReportOptions): Promise<ScanResult> {
	const usage: Usage[] = [];
	const notes: string[] = [];
	let files = 0;
	for (const source of SOURCES) {
		if (opts.agents && opts.agents.size > 0 && !opts.agents.has(source.id)) continue;
		// session 范围只属于当前 pi 会话，opencode / qoder 没有对应概念
		if (opts.session && source.id !== "pi") continue;
		let result;
		try {
			result = await source.scan(opts.range, opts.session);
		} catch (err) {
			notes.push(`${source.id}: 扫描失败 ${(err as Error).message}`);
			continue;
		}
		files += result.files;
		notes.push(...result.notes);
		usage.push(...result.usage);
	}
	return { usage, files, notes };
}

/** 供应商选项：第一个固定是 all（所有供应商汇总），后面是按用量降序的各供应商。 */
export function listProviders(usage: Usage[]): ProviderInfo[] {
	const map = new Map<string, ProviderInfo>();
	let allTotal = 0;
	let allCalls = 0;
	for (const u of usage) {
		const total = totalOf(u);
		if (total === 0) continue;
		let p = map.get(u.provider);
		if (!p) {
			p = { id: u.provider, total: 0, calls: 0 };
			map.set(u.provider, p);
		}
		p.total += total;
		p.calls += 1;
		allTotal += total;
		allCalls += 1;
	}
	const list = [...map.values()].sort((a, b) => b.total - a.total || a.id.localeCompare(b.id));
	if (list.length === 0) return [];
	return [{ id: ALL_PROVIDERS, total: allTotal, calls: allCalls }, ...list];
}

function reportForUsage(range: Range, scan: ScanResult, provider: string): Report {
	const includeAll = provider === ALL_PROVIDERS;
	const cells = new Map<string, Cell>();
	for (const u of scan.usage) {
		if (!includeAll && u.provider !== provider) continue;
		if (u.input + u.output + u.cacheRead + u.cacheWrite === 0) continue;
		// all 汇总时同一 agent+模型若来自不同供应商要分开统计
		const key = includeAll ? `${u.agent}\u0000${u.provider}\u0000${u.model}` : `${u.agent}\u0000${u.model}`;
		let cell = cells.get(key);
		if (!cell) {
			cell = { agent: u.agent, provider: u.provider, model: u.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
			cells.set(key, cell);
		}
		cell.input += u.input;
		cell.output += u.output;
		cell.cacheRead += u.cacheRead;
		cell.cacheWrite += u.cacheWrite;
		cell.total += totalOf(u);
		cell.calls += 1;
		const cost = estimateCost(u);
		if (cost !== undefined) cell.cost = (cell.cost ?? 0) + cost;
	}

	const groups = new Map<string, AgentGroup>();
	for (const cell of cells.values()) {
		let g = groups.get(cell.agent);
		if (!g) {
			g = { agent: cell.agent, models: [], input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
			groups.set(cell.agent, g);
		}
		g.models.push(cell);
		g.input += cell.input;
		g.output += cell.output;
		g.cacheRead += cell.cacheRead;
		g.cacheWrite += cell.cacheWrite;
		g.total += cell.total;
		g.calls += cell.calls;
	}
	const groupList = [...groups.values()];
	for (const g of groupList) g.models.sort((a, b) => b.total - a.total || a.model.localeCompare(b.model) || a.provider.localeCompare(b.provider));
	groupList.sort((a, b) => b.total - a.total || a.agent.localeCompare(b.agent));

	const report: Report = {
		range,
		provider,
		groups: groupList,
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		total: 0,
		calls: 0,
		files: scan.files,
		notes: scan.notes,
	};
	for (const g of groupList) {
		report.input += g.input;
		report.output += g.output;
		report.cacheRead += g.cacheRead;
		report.cacheWrite += g.cacheWrite;
		report.total += g.total;
		report.calls += g.calls;
	}
	for (const cell of cells.values()) if (cell.cost !== undefined) report.cost = (report.cost ?? 0) + cell.cost;
	return report;
}

/** 各供应商（首项是 all）的 Tokens 合计，用于 Providers 表 */
export function summarizeProviders(usage: Usage[]): ProviderSummary[] {
	const map = new Map<string, ProviderSummary>();
	const all: ProviderSummary = { id: ALL_PROVIDERS, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
	for (const u of usage) {
		const total = totalOf(u);
		if (total === 0) continue;
		let p = map.get(u.provider);
		if (!p) {
			p = { id: u.provider, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
			map.set(u.provider, p);
		}
		const cost = estimateCost(u);
		for (const s of [p, all]) {
			s.input += u.input;
			s.output += u.output;
			s.cacheRead += u.cacheRead;
			s.cacheWrite += u.cacheWrite;
			s.total += total;
			s.calls += 1;
			if (cost !== undefined) s.cost = (s.cost ?? 0) + cost;
		}
	}
	const list = [...map.values()].sort((a, b) => b.total - a.total || a.id.localeCompare(b.id));
	return list.length === 0 ? [] : [all, ...list];
}

export async function buildReport(opts: ReportOptions): Promise<Report> {
	const scan = await scanAll(opts);
	const provider = String(opts.provider ?? ALL_PROVIDERS).trim().toLowerCase() || ALL_PROVIDERS;
	const report = reportForUsage(opts.range, scan, provider);
	report.providers = summarizeProviders(scan.usage);
	return report;
}

export interface ProviderReports {
	providers: ProviderInfo[];
	reports: Map<string, Report>;
}

/** 扫一次，生成 all 汇总与每个供应商各自的报告（TUI 切换供应商用，不重复扫盘）。 */
export async function buildProviderReports(opts: ReportOptions): Promise<ProviderReports> {
	const scan = await scanAll(opts);
	const providers = listProviders(scan.usage);
	const summaries = summarizeProviders(scan.usage);
	const reports = new Map<string, Report>();
	for (const p of providers) {
		const report = reportForUsage(opts.range, scan, p.id);
		report.providers = summaries;
		reports.set(p.id, report);
	}
	return { providers, reports };
}

// ---------------------------------------------------------------------------
// 格式化
// ---------------------------------------------------------------------------
export function fmtTokens(n: number): string {
	if (!Number.isFinite(n)) n = 0;
	if (Math.abs(n) >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
	if (Math.abs(n) >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
	if (Math.abs(n) >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
	return String(n);
}

export function hitRate(input: number, cacheRead: number, cacheWrite: number): string {
	const denom = input + cacheRead + cacheWrite;
	if (denom === 0) return "0.0%";
	return `${((cacheRead / denom) * 100).toFixed(1)}%`;
}

/** 金额（元）；undefined 显示为 —。 */
export function fmtCost(n: number | undefined): string {
	if (n === undefined || !Number.isFinite(n)) return "—";
	return `¥${n.toFixed(2)}`;
}

export interface FormatOptions {
	verbose?: boolean;
}

export type HitLevel = "good" | "mid" | "low";

export interface StatCell {
	label: string;
	value: string;
}

export interface ProviderRow {
	id: string;
	total: string;
	share: string;
	cost: string;
	hit: string;
	hitLevel: HitLevel;
	active: boolean;
}

export interface TypeSlice {
	kind: "input" | "cacheRead" | "cacheWrite" | "output";
	label: string;
	value: string;
	share: number;
}

export interface BreakdownRow {
	rank: number;
	model: string;
	tag: string;
	total: string;
	share: string;
	cost: string;
	hit: string;
	hitLevel: HitLevel;
	bar: number;
}

export interface ReportView {
	title: string;
	headBig: string;
	headMeta: string;
	stats: StatCell[];
	providers: ProviderRow[];
	types: TypeSlice[];
	breakdown: BreakdownRow[];
	footer: string;
	notes: string[];
	empty: boolean;
}

function hitLevelOf(input: number, cacheRead: number, cacheWrite: number): HitLevel {
	const denom = input + cacheRead + cacheWrite;
	const rate = denom === 0 ? 0 : cacheRead / denom;
	if (rate >= 0.8) return "good";
	if (rate >= 0.5) return "mid";
	return "low";
}

function pct(n: number, d: number): string {
	if (!d) return "0.0%";
	return `${((n / d) * 100).toFixed(1)}%`;
}

/** 把 Report 整理成与 mockups/usage-detail.html 对应的展示模型，供 TUI 与纯文本共用。 */
export function buildReportView(r: Report, opts: FormatOptions = {}): ReportView {
	const includeAll = r.provider === ALL_PROVIDERS;
	const stats: StatCell[] = [
		{ label: "Processed tokens", value: fmtTokens(r.total) },
		{ label: "Requests", value: String(r.calls) },
		{ label: "Cached input", value: fmtTokens(r.cacheRead) },
		{ label: "Uncached input", value: fmtTokens(r.input) },
		{ label: "Output", value: fmtTokens(r.output) },
		{ label: "Cost (RMB · peak)", value: fmtCost(r.cost) },
	];

	const summaries = r.providers ?? [];
	const overall = summaries[0]?.total ?? r.total;
	const providers: ProviderRow[] = summaries.map((p) => ({
		id: p.id,
		total: fmtTokens(p.total),
		share: p.id === ALL_PROVIDERS ? "100%" : pct(p.total, overall),
		cost: fmtCost(p.cost),
		hit: hitRate(p.input, p.cacheRead, p.cacheWrite),
		hitLevel: hitLevelOf(p.input, p.cacheRead, p.cacheWrite),
		active: p.id === r.provider,
	}));

	const types: TypeSlice[] = [
		{ kind: "input", label: "Input", value: fmtTokens(r.input), share: r.total ? r.input / r.total : 0 },
		{ kind: "cacheRead", label: "Cache read", value: fmtTokens(r.cacheRead), share: r.total ? r.cacheRead / r.total : 0 },
		{ kind: "cacheWrite", label: "Cache write", value: fmtTokens(r.cacheWrite), share: r.total ? r.cacheWrite / r.total : 0 },
		{ kind: "output", label: "Output", value: fmtTokens(r.output), share: r.total ? r.output / r.total : 0 },
	];

	const cells = r.groups.flatMap((g) => g.models);
	cells.sort((a, b) => b.total - a.total || a.model.localeCompare(b.model) || a.agent.localeCompare(b.agent) || a.provider.localeCompare(b.provider));
	const max = cells[0]?.total ?? 1;
	const breakdown: BreakdownRow[] = cells.map((c, i) => ({
		rank: i + 1,
		model: c.model,
		tag: includeAll ? `${c.agent} · ${c.provider}` : c.agent,
		total: fmtTokens(c.total),
		share: pct(c.total, r.total),
		cost: fmtCost(c.cost),
		hit: hitRate(c.input, c.cacheRead, c.cacheWrite),
		hitLevel: hitLevelOf(c.input, c.cacheRead, c.cacheWrite),
		bar: max ? c.total / max : 0,
	}));

	return {
		title: `usage-agents — ${dayLabel(r.range)} · provider: ${r.provider}`,
		headBig: `${fmtTokens(r.total)} tokens`,
		headMeta: `${r.calls} calls · ${r.groups.length} agents`,
		stats,
		providers,
		types,
		breakdown,
		footer: `${r.files} file(s), ${r.calls} calls`,
		notes: opts.verbose
			? [...r.notes, "金额：按官网人民币单价估算（deepseek-flash 高峰价 / glm-5.3 / kimi-k3.1-pro，未计价模型显示 —）"]
			: [],
		empty: r.groups.length === 0,
	};
}

function padRight(s: string, w: number): string {
	return s.length >= w ? s : s + " ".repeat(w - s.length);
}

function padLeft(s: string, w: number): string {
	return s.length >= w ? s : " ".repeat(w - s.length) + s;
}

function clip(s: string, w: number): string {
	return s.length <= w ? s : s.slice(0, Math.max(0, w - 1)) + "…";
}

/** 纯文本版（CLI / 非 TUI）：与 mockups/usage-detail.html 同一套版式的无颜色版本。 */
export function formatPlain(r: Report, opts: FormatOptions = {}): string {
	const v = buildReportView(r, opts);
	const lines: string[] = [];
	lines.push(v.title);
	lines.push("");
	lines.push(` ${v.headBig}   ${v.headMeta}`);
	lines.push("");
	const statLabels = v.stats.map((s) => s.label.toUpperCase());
	const statValues = v.stats.map((s) => s.value);
	const statCols = statLabels.map((l, i) => Math.max(l.length, statValues[i].length) + 3);
	lines.push(" " + statLabels.map((l, i) => padRight(l, statCols[i])).join("").trimEnd());
	lines.push(" " + statValues.map((val, i) => padRight(val, statCols[i])).join("").trimEnd());
	lines.push("");

	if (v.providers.length > 0) {
		lines.push(" Providers");
		const costW = Math.max(9, ...v.providers.map((p) => p.cost.length));
		for (const p of v.providers) {
			const mark = p.active ? "▸" : " ";
			lines.push(
				` ${mark} ${p.id.padEnd(14)} ${padLeft(p.total, 8)}  ${padLeft(p.share, 6)}  ${padLeft(p.cost, costW)}  ${padLeft(p.hit, 6)}`,
			);
		}
		lines.push("");
	}

	const BAR = 44;
	lines.push(" Tokens by type");
	lines.push(" " + (v.empty ? "" : "█".repeat(BAR)));
	lines.push(" " + v.types.map((t) => `— ${t.label} ${t.value}`).join("   "));
	lines.push("");

	lines.push(" Breakdown · by model");
	if (v.empty) {
		lines.push(`   (no ${r.provider === ALL_PROVIDERS ? "" : r.provider + " "}usage found)`);
	} else {
		const modelW = Math.min(28, Math.max(12, ...v.breakdown.map((b) => b.model.length)));
		const tagW = Math.min(22, Math.max(6, ...v.breakdown.map((b) => b.tag.length)));
		const tokW = Math.max(8, ...v.breakdown.map((b) => b.total.length));
		const shareW = Math.max(5, ...v.breakdown.map((b) => b.share.length));
		const costW = Math.max(8, ...v.breakdown.map((b) => b.cost.length));
		const hitW = 6;
		const barW = 12;
		lines.push(` ${padLeft("#", 2)}  ${padRight("MODEL", modelW)} ${padRight("", tagW)}  ${padRight("", barW)}  ${padLeft("TOKENS", tokW)}  ${padLeft("SHARE", shareW)}  ${padLeft("COST", costW)}  ${padLeft("CACHE", hitW)}`);
		for (const b of v.breakdown) {
			const filled = b.bar > 0 ? Math.max(1, Math.round(b.bar * barW)) : 0;
			lines.push(
				` ${padLeft(String(b.rank), 2)}  ${padRight(clip(b.model, modelW), modelW)} ${padRight(clip(b.tag, tagW), tagW)}  ${padRight("█".repeat(filled), barW)}  ${padLeft(b.total, tokW)}  ${padLeft(b.share, shareW)}  ${padLeft(b.cost, costW)}  ${padLeft(b.hit, hitW)}`,
			);
		}
	}
	lines.push("");
	lines.push(` ${v.footer}`);
	for (const note of v.notes) lines.push(` · ${note}`);
	return lines.join("\n");
}

export type { Usage };
