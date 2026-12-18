/** 统计窗口。start 含、end 不含。 */
export interface Range {
	label: string;
	start: number;
	end: number;
}

export const RANGE_WORDS = ["today", "yesterday", "week", "month", "all", "session"] as const;

const DAY = 24 * 3600 * 1000;

function startOfLocalDay(d: Date): Date {
	return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

export function isRangeWord(word: string): boolean {
	const key = word.trim().toLowerCase();
	return (RANGE_WORDS as readonly string[]).includes(key) || /^\d{4}-\d{2}-\d{2}$/.test(key);
}

/** 含今天整天的滚动窗口：今天 00:00 往前数 days-1 天，到明天 00:00。 */
function lastDays(midnight: number, days: number, label: string): Range {
	return { label, start: midnight - (days - 1) * DAY, end: midnight + DAY };
}

export function parseRange(word: string): Range {
	const now = new Date();
	const midnight = startOfLocalDay(now).getTime();
	const key = word.trim().toLowerCase();

	if (/^\d{4}-\d{2}-\d{2}$/.test(key)) {
		const start = new Date(`${key}T00:00:00`).getTime();
		return { label: key, start, end: start + DAY };
	}
	switch (key) {
		case "session":
			// 当前 pi 会话（含其子代理会话），文件清单由 SessionContext 提供
			return { label: "session", start: 0, end: Number.MAX_SAFE_INTEGER };
		case "yesterday":
			return { label: "yesterday", start: midnight - DAY, end: midnight };
		case "week":
			return lastDays(midnight, 7, "last 7 days");
		case "month":
			return lastDays(midnight, 30, "last 30 days");
		case "all":
			return { label: "all time", start: 0, end: Number.MAX_SAFE_INTEGER };
		default:
			return { label: "today", start: midnight, end: midnight + DAY };
	}
}

export function dayLabel(range: Range): string {
	if (range.label === "session") return "current session";
	return range.label === "today" ? `today (${new Date(range.start).toLocaleDateString("sv")})` : range.label;
}
