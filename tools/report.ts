#!/usr/bin/env node
/**
 * 不装 pi 也能跑的命令行入口（也是冒烟测试）：
 *
 *   node tools/report.ts                       今天（默认 all 所有供应商汇总）
 *   node tools/report.ts week                  最近 7 天
 *   node tools/report.ts all verbose           全部时间 + 口径说明
 *   node tools/report.ts 2026-12-18 agent=pi,qoder
 *   node tools/report.ts all provider=moma     只看指定供应商
 */
import { buildReport, formatPlain } from "../lib/report.ts";
import { isRangeWord, parseRange } from "../lib/range.ts";

const argv = process.argv.slice(2);
const verbose = argv.includes("verbose") || argv.includes("-v");
const agents = new Set<string>();
let rangeWord = "today";
let provider: string | undefined;

for (const part of argv) {
	if (part === "verbose" || part === "-v") continue;
	if (part.startsWith("agent=")) {
		for (const id of part.slice("agent=".length).split(",")) if (id.trim()) agents.add(id.trim());
		continue;
	}
	if (part.startsWith("provider=")) {
		provider = part.slice("provider=".length).trim() || undefined;
		continue;
	}
	if (isRangeWord(part)) rangeWord = part;
}

if (rangeWord === "session") {
	console.error("session 范围需在 pi 里使用：/usage-agents session");
	process.exit(1);
}

const report = await buildReport({
	range: parseRange(rangeWord),
	agents: agents.size > 0 ? agents : undefined,
	provider,
});

console.log(formatPlain(report, { verbose }));
