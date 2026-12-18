/** 聚合与呈现（只统计 token，不算钱）。 */
import { SOURCES } from "./sources.ts";
import type { SessionContext, Usage } from "./sources.ts";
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

export interface Report extends Tokens {
	range: Range;
	provider: string;
	groups: AgentGroup[];
	total: number;
	calls: number;
	files: number;
	notes: string[];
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
	return report;
}

export async function buildReport(opts: ReportOptions): Promise<Report> {
	const scan = await scanAll(opts);
	const provider = String(opts.provider ?? ALL_PROVIDERS).trim().toLowerCase() || ALL_PROVIDERS;
	return reportForUsage(opts.range, scan, provider);
}

export interface ProviderReports {
	providers: ProviderInfo[];
	reports: Map<string, Report>;
}

/** 扫一次，生成 all 汇总与每个供应商各自的报告（TUI 切换供应商用，不重复扫盘）。 */
export async function buildProviderReports(opts: ReportOptions): Promise<ProviderReports> {
	const scan = await scanAll(opts);
	const providers = listProviders(scan.usage);
	const reports = new Map<string, Report>();
	for (const p of providers) reports.set(p.id, reportForUsage(opts.range, scan, p.id));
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

export interface DisplayLine {
	kind: "title" | "header" | "section" | "row" | "subrow" | "footer" | "note";
	label?: string;
	detail?: string;
	text: string;
}

export interface FormatOptions {
	verbose?: boolean;
}

export function displayLines(r: Report, opts: FormatOptions = {}): DisplayLine[] {
	const lines: DisplayLine[] = [];
	lines.push({ kind: "title", text: `usage-agents — ${dayLabel(r.range)} · provider: ${r.provider}` });
	const headers: Array<[string, string]> = [
		["Total tokens:", `${fmtTokens(r.total)}  (${r.calls} calls)`],
		["Input:", fmtTokens(r.input)],
		["Output:", fmtTokens(r.output)],
		["Cache read:", fmtTokens(r.cacheRead)],
		["Cache write:", fmtTokens(r.cacheWrite)],
		["Cache hit rate:", hitRate(r.input, r.cacheRead, r.cacheWrite)],
	];
	for (const [label, value] of headers) {
		lines.push({ kind: "header", label, detail: value, text: ` ${label.padEnd(18)} ${value}` });
	}
	lines.push({ kind: "section", text: " Usage by agent:" });
	if (r.groups.length === 0) {
		lines.push({ kind: "note", text: `     (no ${r.provider === ALL_PROVIDERS ? "" : r.provider + " "}usage found)` });
	} else {
		const includeAll = r.provider === ALL_PROVIDERS;
		for (const g of r.groups) {
			const label = `${g.agent}:`;
			const detail = `${fmtTokens(g.total)} tokens, ${g.calls} calls  (in ${fmtTokens(g.input)}, out ${fmtTokens(g.output)}, cacheR ${fmtTokens(g.cacheRead)} hit ${hitRate(g.input, g.cacheRead, g.cacheWrite)}, cacheW ${fmtTokens(g.cacheWrite)})`;
			lines.push({ kind: "row", label, detail, text: `   ${label.padEnd(12)} ${detail}` });
			// all 汇总里同一模型来自多个供应商时，行尾标 [provider] 区分
			const providersByModel = new Map<string, Set<string>>();
			for (const m of g.models) {
				let set = providersByModel.get(m.model);
				if (!set) {
					set = new Set();
					providersByModel.set(m.model, set);
				}
				set.add(m.provider);
			}
			const labels = g.models.map((m) =>
				includeAll && (providersByModel.get(m.model)?.size ?? 0) > 1 ? `${m.model} [${m.provider}]` : m.model,
			);
			const width = Math.max(...labels.map((l) => l.length));
			g.models.forEach((m, i) => {
				const mDetail = `${fmtTokens(m.total)} tokens, ${m.calls} calls  (in ${fmtTokens(m.input)}, out ${fmtTokens(m.output)}, cacheR ${fmtTokens(m.cacheRead)} hit ${hitRate(m.input, m.cacheRead, m.cacheWrite)}, cacheW ${fmtTokens(m.cacheWrite)})`;
				lines.push({ kind: "subrow", label: labels[i], detail: mDetail, text: `       ${labels[i].padEnd(width)}  ${mDetail}` });
			});
		}
	}
	lines.push({ kind: "footer", text: ` ${r.files} file(s), ${r.calls} calls` });
	if (opts.verbose) {
		for (const note of r.notes) lines.push({ kind: "note", text: ` · ${note}` });
	}
	return lines;
}

export function formatPlain(r: Report, opts: FormatOptions = {}): string {
	return displayLines(r, opts)
		.map((l) => l.text)
		.join("\n");
}

export type { Usage };
