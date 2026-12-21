/**
 * 四个本地 agent 的数据源，收集每次模型调用并归到统一供应商（provider）名下：
 *
 * - pi：`~/.pi/agent/sessions/**\/*.jsonl`，assistant 消息自带 `provider`；
 *   续聊/派生会复制旧消息，按 message.id 去重；`subagent-artifacts/` 是子会话副本，
 *   跳过（子会话目录本身照常计入）。
 * - opencode：`~/.local/share/opencode/opencode.db` 的 `session_message`，
 *   `model.providerID` 对照 `~/.config/opencode/opencode.jsonc` 的 baseURL 归一供应商名；
 *   db 在跑时有 WAL，复制 db+wal+shm 再只读打开。
 * - qoder：`~/.qoder{,-cn}/projects/**\/*.jsonl`，`customProviderId` 到
 *   `<home>/settings.json` 的 providers[].baseUrl 查 endpoint 归一供应商；
 *   同一条响应多行（thinking/text）按 message.id 合并，usage 为 0 的跳过。
 * - codex：`~/.codex/sessions/**\/*.jsonl`（含子代理会话），`token_usage_record` 是
 *   每次响应的 usage（旧文件只有 `token_count` 事件时用其 last_token_usage）；
 *   model 取记录自带字段，缺省用 turn_context / thread_settings_applied 的当前模型；
 *   model_provider 对照 `~/.codex/config.toml` 的 [model_providers.*] base_url 归一。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Range } from "./range.ts";

export interface Usage {
	t: number;
	agent: string;
	provider: string;
	model: string;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/** session 范围：只统计当前 pi 会话文件 + 其名下的子代理会话。 */
export interface SessionContext {
	sessionFile: string;
	sessionId?: string;
}

export interface SourceResult {
	/** 真正贡献了数据的文件/db 数 */
	files: number;
	usage: Usage[];
	notes: string[];
}

export interface AgentSource {
	id: string;
	scan(range: Range, session?: SessionContext): Promise<SourceResult>;
}

const HOME = os.homedir();
const MOMA_HOST = "moma.cmecloud.cn";

// ---------------------------------------------------------------------------
// 供应商归一
// ---------------------------------------------------------------------------
/** 按 baseUrl 的 host/path 归一供应商名；认不出来返回 undefined。 */
export function providerFromUrl(url: string): string | undefined {
	const raw = String(url ?? "").trim();
	if (!raw) return undefined;
	try {
		const u = new URL(raw);
		const host = u.hostname.toLowerCase();
		if (host === MOMA_HOST || host.endsWith(`.${MOMA_HOST}`)) return "moma";
		if (host === "opencode.ai" || host.endsWith(".opencode.ai")) {
			return /\/go(\/|$)/.test(u.pathname) ? "opencode-go" : "opencode";
		}
		if (host === "api.deepseek.com" || host.endsWith(".deepseek.com")) return "deepseek";
		return host;
	} catch {
		return undefined;
	}
}

/** 把 provider id（可带 baseUrl）归一到统一的供应商名。 */
export function canonicalProvider(id: string, baseUrl?: string): string {
	const fromUrl = baseUrl ? providerFromUrl(baseUrl) : undefined;
	if (fromUrl) return fromUrl;
	const raw = String(id ?? "")
		.trim()
		.toLowerCase();
	if (!raw) return "unknown";
	if (raw.includes("moma")) return "moma";
	if (raw === "opencode-go" || raw === "opencode_go") return "opencode-go";
	if (raw === "opencode") return "opencode";
	if (raw === "deepseek") return "deepseek";
	return raw;
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------
function walkFiles(dir: string, match: (file: string) => boolean, minMtime = 0): string[] {
	const out: string[] = [];
	const stack: string[] = [dir];
	while (stack.length > 0) {
		const cur = stack.pop() as string;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(cur, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of entries) {
			const p = path.join(cur, e.name);
			if (e.isDirectory()) {
				stack.push(p);
			} else if (e.isFile() && match(p)) {
				try {
					if (fs.statSync(p).mtimeMs >= minMtime) out.push(p);
				} catch {
					/* ignore */
				}
			}
		}
	}
	return out;
}

/** 逐行喂 JSON，遇到坏行就跳过。 */
function forEachLine(file: string, fn: (obj: any) => void): boolean {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return false;
	}
	let start = 0;
	while (start < text.length) {
		let nl = text.indexOf("\n", start);
		if (nl === -1) nl = text.length;
		const line = text.slice(start, nl).trim();
		start = nl + 1;
		if (!line) continue;
		if (line.charCodeAt(0) !== 123 /* { */) continue;
		try {
			fn(JSON.parse(line));
		} catch {
			/* ignore bad line */
		}
	}
	return true;
}

function ok(usage: Usage[], notes: string[], files: number): SourceResult {
	return { files, usage, notes };
}

function copySqliteSet(dbPath: string, tmpDir: string): void {
	for (const suffix of ["", "-wal", "-shm"]) {
		try {
			fs.copyFileSync(dbPath + suffix, path.join(tmpDir, path.basename(dbPath) + suffix));
		} catch {
			/* ignore missing */
		}
	}
}

/** 去掉 JSONC 的注释和尾逗号（字符串内的 // 和 /* 不动）。 */
function stripJsonc(text: string): string {
	let out = "";
	let inStr = false;
	let esc = false;
	let inLine = false;
	let inBlock = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		const n = text[i + 1];
		if (inLine) {
			if (c === "\n") {
				inLine = false;
				out += c;
			}
			continue;
		}
		if (inBlock) {
			if (c === "*" && n === "/") {
				inBlock = false;
				i++;
			}
			continue;
		}
		if (inStr) {
			out += c;
			if (esc) esc = false;
			else if (c === "\\") esc = true;
			else if (c === '"') inStr = false;
			continue;
		}
		if (c === '"') {
			inStr = true;
			out += c;
			continue;
		}
		if (c === "/" && n === "/") {
			inLine = true;
			i++;
			continue;
		}
		if (c === "/" && n === "*") {
			inBlock = true;
			i++;
			continue;
		}
		out += c;
	}
	return out.replace(/,(\s*[}\]])/g, "$1");
}

// ---------------------------------------------------------------------------
// pi — `~/.pi/agent/sessions/**\/*.jsonl`
// ---------------------------------------------------------------------------
function isSubagentArtifact(file: string): boolean {
	return file.split(path.sep).includes("subagent-artifacts");
}

export const piSource: AgentSource = {
	id: "pi",
	async scan(range: Range, session?: SessionContext): Promise<SourceResult> {
		let files: string[];
		if (session?.sessionFile) {
			const set = new Set<string>();
			if (fs.existsSync(session.sessionFile)) set.add(session.sessionFile);
			if (session.sessionId) {
				const subDir = path.join(path.dirname(session.sessionFile), session.sessionId);
				for (const f of walkFiles(subDir, (p) => p.endsWith(".jsonl"), 0)) set.add(f);
			}
			files = [...set].filter((f) => !isSubagentArtifact(f));
		} else {
			const base = path.join(HOME, ".pi", "agent", "sessions");
			files = walkFiles(base, (p) => p.endsWith(".jsonl") && !isSubagentArtifact(p), range.start);
		}
		const seen = new Set<string>();
		const usage: Usage[] = [];
		let used = 0;
		for (const file of files) {
			let hit = false;
			forEachLine(file, (o) => {
				const msg = o?.message;
				if (o?.type !== "message" || msg?.role !== "assistant" || !msg.usage) return;
				const ts = Date.parse(o?.timestamp ?? "");
				if (!Number.isFinite(ts) || ts < range.start || ts >= range.end) return;
				// 续聊 / 派生会把旧消息整段复制进新会话文件：同一条调用只算一次
				const id = msg.id ?? o?.id;
				if (typeof id === "string" && id) {
					if (seen.has(id)) return;
					seen.add(id);
				}
				usage.push({
					t: ts,
					agent: "pi",
					provider: canonicalProvider(String(msg.provider ?? "")),
					model: String(msg.model ?? "unknown"),
					input: msg.usage.input ?? 0,
					// reasoning 是 output 的子集，不能再叠加
					output: msg.usage.output ?? 0,
					cacheRead: msg.usage.cacheRead ?? 0,
					cacheWrite: msg.usage.cacheWrite ?? 0,
				});
				hit = true;
			});
			if (hit) used++;
		}
		const notes: string[] = [];
		if (used > 0)
			notes.push(
				session?.sessionFile
					? "pi: session 范围 = 当前会话文件 + 其子代理会话（按 assistant 消息逐次调用，按 message.id 去重）"
					: "pi: 按 assistant 消息逐次调用统计（provider 取消息自带字段；子代理会话目录计入，transcript 副本跳过，续聊复制按 message.id 去重）",
			);
		return ok(usage, notes, used);
	},
};

// ---------------------------------------------------------------------------
// opencode — `~/.local/share/opencode/opencode.db`（session_message 表）
// ---------------------------------------------------------------------------
/** opencode 配置里的 provider id → 统一供应商名（按 baseURL 判）。 */
function opencodeProviderMap(): Map<string, string> {
	const out = new Map<string, string>();
	for (const name of ["opencode.jsonc", "opencode.json"]) {
		const file = path.join(HOME, ".config", "opencode", name);
		let cfg: any;
		try {
			cfg = JSON.parse(stripJsonc(fs.readFileSync(file, "utf8")));
		} catch {
			continue;
		}
		const providers = cfg?.provider ?? cfg?.providers ?? {};
		for (const [id, p] of Object.entries(providers as Record<string, any>)) {
			const urls = [p?.settings?.baseURL, p?.settings?.baseUrl, p?.options?.baseURL, p?.options?.baseUrl, p?.baseURL, p?.baseUrl];
			const base = urls.map((u) => String(u ?? "").trim()).find(Boolean);
			out.set(id.toLowerCase(), canonicalProvider(id, base || undefined));
		}
	}
	return out;
}

export const opencodeSource: AgentSource = {
	id: "opencode",
	async scan(range: Range): Promise<SourceResult> {
		const dbPath = [
			path.join(HOME, ".local", "share", "opencode", "opencode.db"),
			path.join(HOME, "AppData", "Local", "opencode", "opencode.db"),
		].find((p) => fs.existsSync(p));
		const notes: string[] = [];
		if (!dbPath) return ok([], ["opencode: 未找到 opencode.db"], 0);
		const providerMap = opencodeProviderMap();
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-agents-oc-"));
		try {
			copySqliteSet(dbPath, tmp);
			const { DatabaseSync } = await import("node:sqlite");
			const db = new DatabaseSync(path.join(tmp, "opencode.db"), { readOnly: true });
			const rows = db
				.prepare("select time_created, data from session_message where time_created >= ? and time_created < ?")
				.all(range.start, range.end) as Array<{ time_created: number; data: string }>;
			const seen = new Set<string>();
			const usage: Usage[] = [];
			for (const row of rows) {
				let o: any;
				try {
					o = JSON.parse(row.data);
				} catch {
					continue;
				}
				if (!o?.tokens || !o?.model) continue;
				const providerID = String(o.model.providerID ?? "");
				const provider = providerMap.get(providerID.toLowerCase()) ?? canonicalProvider(providerID);
				const id = typeof o.id === "string" ? o.id : undefined;
				if (id) {
					if (seen.has(id)) continue;
					seen.add(id);
				}
				usage.push({
					t: row.time_created,
					agent: "opencode",
					provider,
					model: String(o.model.id ?? "unknown"),
					input: o.tokens.input ?? 0,
					// opencode 把 reasoning 单列，按输出计费，这里合并
					output: (o.tokens.output ?? 0) + (o.tokens.reasoning ?? 0),
					cacheRead: o.tokens.cache?.read ?? 0,
					cacheWrite: o.tokens.cache?.write ?? 0,
				});
			}
			db.close();
			if (usage.length > 0)
				notes.push("opencode: 读 session_message，providerID 对照 opencode.jsonc 的 baseURL 归一供应商（reasoning 并入 output）");
			return ok(usage, notes, usage.length > 0 ? 1 : 0);
		} catch (err) {
			notes.push(`opencode: 读取失败 ${(err as Error).message}`);
			return ok([], notes, 0);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	},
};

// ---------------------------------------------------------------------------
// qoder — `~/.qoder{,-cn}/projects/**\/*.jsonl`
// ---------------------------------------------------------------------------
function qoderProviders(): Map<string, string> {
	const out = new Map<string, string>();
	for (const home of [".qoder", ".qoder-cn"]) {
		let settings: any;
		try {
			settings = JSON.parse(fs.readFileSync(path.join(HOME, home, "settings.json"), "utf8"));
		} catch {
			continue;
		}
		const providers = settings?.providers;
		if (!providers || typeof providers !== "object") continue;
		for (const [id, cfg] of Object.entries(providers as Record<string, any>)) {
			const base = String((cfg as any)?.baseUrl ?? "").trim();
			if (base) out.set(id, base);
		}
	}
	return out;
}

export const qoderSource: AgentSource = {
	id: "qoder",
	async scan(range: Range): Promise<SourceResult> {
		const providers = qoderProviders();
		// 同一条响应会写多行（thinking/text 各一行，message.id 相同），且可能一行有 usage、
		// 一行没有。先按 id 收成一条，优先保留带 usage 的那行。
		const records = new Map<
			string,
			{ t: number; file: string; model: string; customProviderId: string; tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number } }
		>();
		let anon = 0;
		for (const home of [".qoder", ".qoder-cn"]) {
			const files = walkFiles(path.join(HOME, home, "projects"), (p) => p.endsWith(".jsonl"), range.start);
			for (const file of files) {
				forEachLine(file, (o) => {
					const msg = o?.message;
					if (!msg || msg.role !== "assistant") return;
					const ts = Date.parse(o?.timestamp ?? "");
					if (!Number.isFinite(ts) || ts < range.start || ts >= range.end) return;
					const id = typeof msg.id === "string" && msg.id ? msg.id : `anon:${anon++}`;
					const tokens = msg.usage
						? {
								input: msg.usage.input_tokens ?? 0,
								output: msg.usage.output_tokens ?? 0,
								cacheRead: msg.usage.cache_read_input_tokens ?? 0,
								cacheWrite: msg.usage.cache_creation_input_tokens ?? 0,
							}
						: undefined;
					const prev = records.get(id);
					if (prev?.tokens && !tokens) return;
					records.set(id, {
						t: ts,
						file,
						model: String(msg.model ?? "unknown"),
						customProviderId: String(o?.customProviderId ?? ""),
						tokens,
					});
				});
			}
		}
		const usage: Usage[] = [];
		const hitFiles = new Set<string>();
		for (const rec of records.values()) {
			if (!rec.tokens) continue;
			if (rec.tokens.input + rec.tokens.output + rec.tokens.cacheRead + rec.tokens.cacheWrite === 0) continue;
			const base = providers.get(rec.customProviderId);
			const provider = base ? canonicalProvider(rec.customProviderId, base) : "qoder";
			usage.push({
				t: rec.t,
				agent: "qoder",
				provider,
				// 自定义模型的 model 形如 `qoder-custom-<id>/deepseek-v4.1-flash`，去掉本地前缀
				model: rec.model.replace(/^qoder-custom-[^/]+\//, ""),
				...rec.tokens,
			});
			hitFiles.add(rec.file);
		}
		const notes: string[] = [];
		if (usage.length > 0)
			notes.push("qoder: 按 message.id 合并 transcript 多行；customProviderId 对照 settings.json 的 baseUrl 归一供应商（Qoder 托管模型 usage 为 0，未计入）");
		return ok(usage, notes, hitFiles.size);
	},
};

// ---------------------------------------------------------------------------
// codex — `~/.codex/sessions/**\/*.jsonl`
// ---------------------------------------------------------------------------
/** config.toml 的 [model_providers.<id>] base_url → 统一供应商名。 */
function codexProviderMap(): Map<string, string> {
	const out = new Map<string, string>();
	let text: string;
	try {
		text = fs.readFileSync(path.join(HOME, ".codex", "config.toml"), "utf8");
	} catch {
		return out;
	}
	let cur: string | undefined;
	for (const line of text.split(/\r?\n/)) {
		const sec = /^\s*\[model_providers\.([^\]]+)\]\s*$/.exec(line);
		if (sec) {
			cur = sec[1].trim().replace(/^["']|["']$/g, "");
			continue;
		}
		if (/^\s*\[/.test(line)) {
			cur = undefined;
			continue;
		}
		if (!cur) continue;
		const m = /^\s*base_url\s*=\s*["']([^"']+)["']/.exec(line);
		if (m) out.set(cur.toLowerCase(), canonicalProvider(cur, m[1]));
	}
	return out;
}

export const codexSource: AgentSource = {
	id: "codex",
	async scan(range: Range): Promise<SourceResult> {
		const base = path.join(HOME, ".codex");
		const files = [
			...walkFiles(path.join(base, "sessions"), (p) => p.endsWith(".jsonl"), range.start),
			...walkFiles(path.join(base, "archived_sessions"), (p) => p.endsWith(".jsonl"), range.start),
		];
		const providerMap = codexProviderMap();
		const seen = new Set<string>();
		const usage: Usage[] = [];
		const hitFiles = new Set<string>();
		for (const file of files) {
			const events: any[] = [];
			forEachLine(file, (o) => events.push(o));
			if (events.length === 0) continue;
			// 新版本每个响应一条 token_usage_record；旧文件只有 token_count 事件的 last_token_usage
			const useRecords = events.some((e) => e?.type === "token_usage_record");
			const turnModels = new Map<string, string>();
			let currentModel = "";
			let provider = "";
			for (const o of events) {
				const p = o?.payload ?? {};
				if (o?.type === "session_meta") {
					if (p.model_provider) provider = String(p.model_provider);
					continue;
				}
				if (o?.type === "turn_context") {
					if (p.model) {
						currentModel = String(p.model);
						if (p.turn_id) turnModels.set(String(p.turn_id), currentModel);
					}
					continue;
				}
				if (o?.type === "event_msg" && p.type === "thread_settings_applied") {
					const ts = p.thread_settings ?? {};
					if (ts.model) currentModel = String(ts.model);
					if (ts.model_provider_id) provider = String(ts.model_provider_id);
					continue;
				}
				let u: any;
				let model = "";
				let id = "";
				if (useRecords) {
					if (o?.type !== "token_usage_record") continue;
					u = p.usage;
					model = String(p.model ?? turnModels.get(String(p.turn_id ?? "")) ?? currentModel);
					id = String(p.response_id ?? "");
				} else {
					if (!(o?.type === "event_msg" && p.type === "token_count")) continue;
					u = p.info?.last_token_usage;
					model = currentModel;
				}
				if (!u) continue;
				const ts = Date.parse(o?.timestamp ?? "");
				if (!Number.isFinite(ts) || ts < range.start || ts >= range.end) continue;
				if (id) {
					if (seen.has(id)) continue;
					seen.add(id);
				}
				const totalInput = u.input_tokens ?? 0;
				const cached = u.cached_input_tokens ?? 0;
				if (totalInput + (u.output_tokens ?? 0) === 0) continue;
				const key = String(provider ?? "").toLowerCase();
				usage.push({
					t: ts,
					agent: "codex",
					provider: providerMap.get(key) ?? canonicalProvider(provider),
					model: model || "unknown",
					// codex 的 input_tokens 含 cached，拆开记避免 total 重复计入
					input: Math.max(0, totalInput - cached),
					// reasoning_output_tokens 已含在 output_tokens 内
					output: u.output_tokens ?? 0,
					cacheRead: cached,
					cacheWrite: u.cache_write_input_tokens ?? 0,
				});
				hitFiles.add(file);
			}
		}
		const notes: string[] = [];
		if (usage.length > 0)
			notes.push(
				"codex: 按 token_usage_record 逐次响应统计（旧文件退回 token_count 的 last_token_usage）；input = input_tokens − cached_input_tokens，reasoning 已含在 output 内；model_provider 对照 config.toml 的 base_url 归一",
			);
		return ok(usage, notes, hitFiles.size);
	},
};

export const SOURCES: AgentSource[] = [piSource, opencodeSource, qoderSource, codexSource];
