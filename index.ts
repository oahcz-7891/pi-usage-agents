/**
 * /usage-agents — 统计本机 pi / opencode / qoder / codex 的 token 消耗（按 agent 分组）。
 *
 * 数据来源：
 *   pi        ~/.pi/agent/sessions/**\/*.jsonl（含子代理会话；provider 取消息自带字段）
 *   opencode  ~/.local/share/opencode/opencode.db（session_message；providerID 对照 opencode.jsonc）
 *   qoder     ~/.qoder{,-cn}/projects/**\/*.jsonl（customProviderId 对照 settings.json baseUrl）
 *   codex     ~/.codex/sessions/**\/*.jsonl（token_usage_record / token_count；model_provider 对照 config.toml）
 *
 * 用法：
 *   /usage-agents                        今天（首屏 all 所有供应商汇总）
 *   /usage-agents today|yesterday|week|month|all|session
 *   /usage-agents 2026-12-18             指定本地日期
 *   /usage-agents today agent=pi,qoder   只看指定 agent
 *   /usage-agents all provider=moma      初始供应商（面板里可 p / ← → 切换）
 *   /usage-agents all verbose            额外打出各数据源的口径说明
 *   /usage-agents session                当前 pi 会话 + 其子代理会话
 *
 * TUI 面板：供应商选择（第一个是 all 汇总）、r 刷新、Enter/Esc 关闭。
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { ALL_PROVIDERS, buildReport, buildProviderReports, buildReportView, formatPlain } from "./lib/report.ts";
import type { ProviderInfo, Report } from "./lib/report.ts";
import { isRangeWord, parseRange, RANGE_WORDS } from "./lib/range.ts";
import { SOURCES } from "./lib/sources.ts";
import type { SessionContext } from "./lib/sources.ts";

const AGENT_IDS = SOURCES.map((s) => s.id);

interface ParsedArgs {
	rangeWord: string;
	agents: Set<string> | undefined;
	provider: string | undefined;
	verbose: boolean;
}

export function parseArgs(args: string): ParsedArgs {
	const parts = args
		.trim()
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean);
	const out: ParsedArgs = { rangeWord: "today", agents: undefined, provider: undefined, verbose: false };
	for (const part of parts) {
		if (part === "verbose" || part === "-v") {
			out.verbose = true;
			continue;
		}
		if (part.startsWith("agent=")) {
			const ids = part
				.slice("agent=".length)
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
			out.agents = new Set(ids);
			continue;
		}
		if (part.startsWith("provider=")) {
			const id = part.slice("provider=".length).trim();
			if (id) out.provider = id;
			continue;
		}
		if (isRangeWord(part)) {
			out.rangeWord = part;
		}
	}
	return out;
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

/** 版式同 mockups/usage-detail.html：头的统计条 + Providers + Tokens by type + Breakdown。 */
function renderThemed(report: Report, theme: ExtensionCommandContext["ui"]["theme"], verbose: boolean): string[] {
	const v = buildReportView(report, { verbose });
	const out: string[] = [];
	const dim = (s: string) => theme.fg("dim", s);
	const muted = (s: string) => theme.fg("muted", s);
	const hitColor = (level: "good" | "mid" | "low") => (level === "good" ? "success" : level === "mid" ? "warning" : "error");
	const palette: Array<"accent" | "success" | "warning" | "error" | "muted"> = ["accent", "success", "warning", "error", "muted"];

	out.push(theme.fg("accent", theme.bold(v.title)));
	out.push("");
	out.push(` ${theme.fg("accent", theme.bold(v.headBig))}   ${muted(v.headMeta)}`);
	out.push("");

	// 统计条
	const labels = v.stats.map((s) => s.label.toUpperCase());
	const values = v.stats.map((s) => s.value);
	const colW = labels.map((l, i) => Math.max(l.length, values[i].length) + 3);
	out.push(" " + labels.map((l, i) => dim(padRight(l, colW[i]))).join("").trimEnd());
	out.push(" " + values.map((val, i) => (i === 0 ? theme.fg("accent", padRight(val, colW[i])) : padRight(val, colW[i]))).join("").trimEnd());
	out.push("");

	// Providers
	if (v.providers.length > 0) {
		out.push(" " + theme.fg("muted", theme.bold("Providers")));
		const idW = Math.max(14, ...v.providers.map((p) => p.id.length));
		const tokW = Math.max(8, ...v.providers.map((p) => p.total.length));
		const shareW = Math.max(6, ...v.providers.map((p) => p.share.length));
		const pCostW = Math.max(8, ...v.providers.map((p) => p.cost.length));
		out.push(`   ${dim(padRight("PROVIDER", idW))}  ${dim(padLeft("TOKENS", tokW))}  ${dim(padLeft("SHARE", shareW))}  ${dim(padLeft("COST", pCostW))}  ${dim(padLeft("CACHE", 6))}`);
		for (const p of v.providers) {
			const prefix = p.active ? theme.fg("accent", theme.bold("▸")) : " ";
			const name = p.active ? theme.fg("accent", theme.bold(padRight(p.id, idW))) : muted(padRight(p.id, idW));
			const hit = theme.fg(hitColor(p.hitLevel), padLeft(p.hit, 6));
			const cost = p.cost === "—" ? dim(padLeft(p.cost, pCostW)) : theme.fg("success", padLeft(p.cost, pCostW));
			out.push(` ${prefix} ${name}  ${padLeft(p.total, tokW)}  ${muted(padLeft(p.share, shareW))}  ${cost}  ${hit}`);
		}
		out.push("");
	}

	// Tokens by type
	const BAR = 44;
	const segColor: Record<string, "accent" | "success" | "warning" | "muted"> = {
		input: "accent",
		cacheRead: "success",
		cacheWrite: "warning",
		output: "muted",
	};
	const segChars = v.types.map((t) => Math.round(t.share * BAR));
	const diff = BAR - segChars.reduce((a, b) => a + b, 0);
	if (diff !== 0 && segChars.some((n) => n > 0)) {
		const i = segChars.indexOf(Math.max(...segChars));
		segChars[i] = Math.max(0, segChars[i] + diff);
	}
	out.push(" " + theme.fg("muted", theme.bold("Tokens by type")));
	out.push(" " + v.types.map((t, i) => theme.fg(segColor[t.kind] ?? "muted", "█".repeat(Math.max(0, segChars[i])))).join(""));
	out.push(
		" " + v.types.map((t) => `${theme.fg(segColor[t.kind] ?? "muted", "—")} ${muted(t.label)} ${t.value}`).join("   "),
	);
	out.push("");

	// Breakdown
	out.push(" " + theme.fg("muted", theme.bold("Breakdown")) + dim(" · by model"));
	if (v.empty) {
		out.push(dim(`   (no ${report.provider === ALL_PROVIDERS ? "" : report.provider + " "}usage found)`));
	} else {
		const modelW = Math.min(28, Math.max(12, ...v.breakdown.map((b) => b.model.length)));
		const tagW = Math.min(22, Math.max(6, ...v.breakdown.map((b) => b.tag.length)));
		const tokW = Math.max(8, ...v.breakdown.map((b) => b.total.length));
		const shareW = Math.max(5, ...v.breakdown.map((b) => b.share.length));
		const bCostW = Math.max(8, ...v.breakdown.map((b) => b.cost.length));
		const hitW = 6;
		const barW = 12;
		out.push(
			` ${dim(padLeft("#", 2))}  ${dim(padRight("MODEL", modelW))} ${dim(padRight("", tagW))}  ${padRight("", barW)}  ${dim(padLeft("TOKENS", tokW))}  ${dim(padLeft("SHARE", shareW))}  ${dim(padLeft("COST", bCostW))}  ${dim(padLeft("CACHE", hitW))}`,
		);
		for (const b of v.breakdown) {
			const color = palette[(b.rank - 1) % palette.length];
			const filled = b.bar > 0 ? Math.max(1, Math.round(b.bar * barW)) : 0;
			const cost = b.cost === "—" ? dim(padLeft(b.cost, bCostW)) : theme.fg("success", padLeft(b.cost, bCostW));
			out.push(
				` ${dim(padLeft(String(b.rank), 2))}  ${theme.fg(color, "●")} ${padRight(clip(b.model, modelW), modelW)} ${dim(padRight(clip(b.tag, tagW), tagW))}  ${theme.fg(color, padRight("█".repeat(filled), barW))}  ${padLeft(b.total, tokW)}  ${muted(padLeft(b.share, shareW))}  ${cost}  ${theme.fg(hitColor(b.hitLevel), padLeft(b.hit, hitW))}`,
			);
		}
	}
	out.push("");
	out.push(dim(` ${v.footer}`));
	for (const note of v.notes) out.push(dim(` · ${note}`));
	return out;
}

/** TUI 面板：Enter / Esc / q 关闭。非 TUI 由调用方自己兜底。 */
async function showClosablePanel(
	ctx: ExtensionCommandContext,
	buildLines: (theme: ExtensionCommandContext["ui"]["theme"]) => string[],
): Promise<void> {
	await ctx.ui.custom((_tui, theme, _kb, done) => {
		const children = buildLines(theme).map((line) => new Text(line, 1, 0));
		children.push(new Text(theme.fg("dim", "Press Enter or Esc to close"), 1, 0));
		return {
			render: (width: number) => children.flatMap((child) => child.render(width)),
			invalidate: () => {
				for (const child of children) child.invalidate?.();
			},
			handleInput: (data: string) => {
				if (matchesKey(data, "enter") || matchesKey(data, "escape") || data === "q") done(undefined);
			},
		};
	});
}

/** 报告面板：首个供应商选项是 all 汇总；p / ← → 切换供应商，r 刷新，Enter/Esc 关闭。 */
async function showReport(args: string, ctx: ExtensionCommandContext): Promise<void> {
	const parsed = parseArgs(args);
	const range = parseRange(parsed.rangeWord);

	const sessionFor = (): SessionContext | undefined => {
		if (parsed.rangeWord !== "session") return undefined;
		const file = ctx.sessionManager?.getSessionFile?.();
		if (!file) throw new Error("当前会话没有持久化 session 文件");
		return { sessionFile: file, sessionId: ctx.sessionManager?.getSessionId?.() };
	};

	if (ctx.mode !== "tui") {
		const report = await buildReport({ range, agents: parsed.agents, provider: parsed.provider, session: sessionFor() });
		if (ctx.hasUI) ctx.ui.notify(formatPlain(report, { verbose: parsed.verbose }), "info");
		return;
	}
	await ctx.ui.custom((tui, theme, _kb, done) => {
		let providers: ProviderInfo[] = [];
		let reports = new Map<string, Report>();
		let selected: string | undefined = parsed.provider;
		let busy = true;
		let error: string | undefined;
		let closed = false;

		const pickDefault = () => {
			if (selected && reports.has(selected)) return;
			// listProviders 第一项固定是 all
			selected = providers[0]?.id ?? ALL_PROVIDERS;
		};

		const load = async () => {
			busy = true;
			error = undefined;
			tui.requestRender();
			try {
				const res = await buildProviderReports({ range, agents: parsed.agents, session: sessionFor() });
				providers = res.providers;
				reports = res.reports;
				pickDefault();
			} catch (err) {
				error = `usage-agents 出错：${(err as Error).message}`;
			} finally {
				busy = false;
				if (!closed) tui.requestRender();
			}
		};
		void load();

		const switchProvider = (delta: number) => {
			if (providers.length <= 1) return;
			const idx = Math.max(0, providers.findIndex((p) => p.id === selected));
			const next = (idx + delta + providers.length) % providers.length;
			selected = providers[next].id;
			tui.requestRender();
		};

		const controlsLine = () =>
			` ${theme.fg("accent", theme.bold("p/←→"))} ${theme.fg("muted", "provider")}   ${theme.fg("accent", theme.bold("r"))} ${theme.fg("muted", "refresh")}   ${theme.fg("dim", "enter/esc close")}`;

		return {
			render: (width: number) => {
				const out: string[] = [];
				const report = selected ? reports.get(selected) : undefined;
				if (report) out.push(...renderThemed(report, theme, parsed.verbose));
				else if (busy) out.push(theme.fg("dim", " Loading usage…"));
				else out.push(theme.fg("dim", " (no usage found)"));
				if (busy && report) out.push(theme.fg("dim", " Refreshing…"));
				if (error) out.push(theme.fg("error", ` ${error}`));
				out.push(controlsLine());
				return out.map((line) => truncateToWidth(line, width));
			},
			invalidate: () => {},
			handleInput: (data: string) => {
				if (data === "r" || data === "R") {
					if (!busy) void load();
					return;
				}
				if (data === "p" || matchesKey(data, "right")) {
					switchProvider(1);
					return;
				}
				if (data === "P" || matchesKey(data, "left")) {
					switchProvider(-1);
					return;
				}
				if (matchesKey(data, "enter") || matchesKey(data, "escape") || data === "q") {
					closed = true;
					done(undefined);
				}
			},
		};
	});
}

export default function usageAgentsExtension(pi: ExtensionAPI) {
	pi.registerCommand("usage-agents", {
		description: "token 消耗报告（pi / opencode / qoder / codex，首屏 all 汇总，可切换供应商）",
		getArgumentCompletions: (prefix: string) => {
			const options = [
				...RANGE_WORDS.map((w) => ({ value: w, label: w === "week" || w === "month" ? `${w}  (${parseRange(w).label})` : w })),
				...[
					"verbose",
					"agent=pi,opencode,qoder,codex",
					"provider=all",
					"provider=moma",
					"provider=opencode-go",
					"provider=deepseek",
				].map((value) => ({ value, label: value })),
			];
			const filtered = options.filter((o) => o.value.startsWith(prefix.trim().toLowerCase()));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			try {
				await showReport(args ?? "", ctx);
			} catch (err) {
				ctx.ui.notify(`usage-agents 出错：${(err as Error).message}`, "error");
			}
		},
	});

	pi.registerCommand("usage-agents-sources", {
		description: "列出 usage-agents 支持的 agent 数据源",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				if (ctx.hasUI) ctx.ui.notify(`usage-agents 数据源：\n  ${AGENT_IDS.join("\n  ")}`, "info");
				return;
			}
			await showClosablePanel(ctx, (theme) => {
				const out = [theme.fg("accent", theme.bold("usage-agents 数据源"))];
				for (const id of AGENT_IDS) out.push(`${theme.fg("accent", id)}`);
				return out;
			});
		},
	});
}
