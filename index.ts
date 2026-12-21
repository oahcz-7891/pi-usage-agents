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
import { ALL_PROVIDERS, buildReport, buildProviderReports, displayLines, fmtTokens, formatPlain } from "./lib/report.ts";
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

function renderThemed(report: Report, theme: ExtensionCommandContext["ui"]["theme"], verbose: boolean): string[] {
	const out: string[] = [];
	for (const line of displayLines(report, { verbose })) {
		switch (line.kind) {
			case "title":
				out.push(theme.fg("accent", theme.bold(line.text)));
				break;
			case "header": {
				const label = theme.fg("dim", ` ${String(line.label).padEnd(18)} `);
				out.push(label + theme.fg("accent", String(line.detail)));
				break;
			}
			case "section":
				out.push(theme.fg("muted", line.text));
				break;
			case "row":
				out.push(`   ${theme.fg("accent", theme.bold(String(line.label)))} ${theme.fg("muted", String(line.detail))}`);
				break;
			case "subrow":
				out.push(`       ${theme.fg("accent", String(line.label))}  ${theme.fg("muted", String(line.detail))}`);
				break;
			case "footer":
				out.push(theme.fg("dim", line.text));
				break;
			default:
				out.push(theme.fg("dim", line.text));
		}
	}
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

		const selectorLine = () => {
			if (providers.length === 0) return theme.fg("dim", " Provider: (none)");
			const tabs = providers.map((p) => {
				const text = `${p.id} ${fmtTokens(p.total)}`;
				return p.id === selected ? theme.fg("accent", theme.bold(`[${text}]`)) : theme.fg("muted", ` ${text} `);
			});
			return ` Provider: ${tabs.join(" ")}`;
		};

		const controlsLine = () =>
			` ${theme.fg("accent", theme.bold("[ p / ← → ] Switch provider"))}   ${theme.fg("accent", theme.bold("[ r ] Refresh"))}   ${theme.fg("dim", "[ Enter/Esc ] Close")}`;

		return {
			render: (width: number) => {
				const out: string[] = [];
				const report = selected ? reports.get(selected) : undefined;
				if (report) out.push(...renderThemed(report, theme, parsed.verbose));
				else if (busy) out.push(theme.fg("dim", " Loading usage…"));
				else out.push(theme.fg("dim", " (no usage found)"));
				if (busy && report) out.push(theme.fg("dim", " Refreshing…"));
				if (error) out.push(theme.fg("error", ` ${error}`));
				out.push(selectorLine());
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
