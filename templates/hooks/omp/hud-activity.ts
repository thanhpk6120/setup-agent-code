// Workflow/activity HUD row for OMP.
// Native statusLine already shows identity + resources; this row only adds what native lacks:
// RG (:review-gate) config badge + live progress message, thinking/skill state, and tool/agent/skill call counters.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const WIDGET_ID = "hud-activity";
const CONFIG_TTL_MS = 4000;
const LIVE_TTL_MS = 800;
const LIVE_FILE_FRESH_MS = 15 * 60_000;

const ESC = "\x1b[";
const RESET = `${ESC}0m`;
const BOLD = `${ESC}1m`;
const DIM = `${ESC}2m`;
const ITAL = `${ESC}3m`;
const REV = `${ESC}7m`;

type Obj = Record<string, unknown>;

interface HudContext {
	agent?: { kind?: string };
	cwd?: string;
	sessionManager?: { getSessionId?: () => unknown };
	setInterval?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
	ui?: { setWidget?: (key: string, widget: unknown, options?: unknown) => void };
}

interface RgConfig {
	available: boolean;
	enabled: boolean;
	modelLabel: string;
	backend: string;
	advisorRole: string;
}

interface LiveRg {
	pid: number;
	startedAt: number;
	updatedAt: number;
	cwd: string;
	sessionId: string;
	model: string;
	backend: string;
	message: string;
	reads: number;
	thinkingChars: number;
	thinkingTokens: number;
	lastActivity: string;
	lastThinking: string;
	lastMessage: string;
	thinkingStep: string;
}

const asObj = (value: unknown): Obj | undefined =>
	value !== null && typeof value === "object" ? (value as Obj) : undefined;
const asStr = (value: unknown): string => (typeof value === "string" ? value : "");
const asNum = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) ? value : 0;

function oneLine(value: unknown, max = 48): string {
	const text = String(value ?? "").replace(/[\x00-\x1f\x7f]/g, "").replace(/\s+/g, " ").trim();
	return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function fmtElapsed(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	const seconds = total % 60;
	if (minutes < 60) return seconds ? `${minutes}m${String(seconds).padStart(2, "0")}s` : `${minutes}m`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

function readAdvisorRole(): string {
	try {
		const text = fs.readFileSync(path.join(os.homedir(), ".omp", "agent", "config.yml"), "utf8");
		// Bun exposes YAML only at runtime; narrow once into a typed local before calling.
		const bunGlobal: unknown = globalThis;
		const bunObj = asObj(bunGlobal);
		const yamlApi = asObj(bunObj?.Bun)?.YAML;
		const yamlObj = asObj(yamlApi);
		if (typeof yamlObj?.parse === "function") {
			const parsed = asObj(yamlObj.parse(text));
			const roleField = asObj(parsed?.modelRoles)?.advisor;
			const role = asStr(roleField).trim() || asStr(asObj(roleField)?.model).trim();
			if (role) return role;
		}
		let inRoles = false;
		for (const line of text.split(/\r?\n/)) {
			if (/^[^\s#]/.test(line)) {
				inRoles = /^modelRoles:\s*$/.test(line);
				continue;
			}
			if (!inRoles) continue;
			const match = line.match(/^\s+advisor:\s*([^#]+)/);
			if (match) return match[1].trim().replace(/^["']|["']$/g, "");
		}
	} catch {
		// config unreadable; caller falls back to raw model id
	}
	return "";
}

function formatModelLabel(raw: string, advisorRole: string): string {
	let ref = !raw || raw === "inherit" ? advisorRole || "inherit" : raw;
	ref = ref.replace(/^(?:antigravity(?:-cli)?|agy|claude(?:-code)?|codex(?:-cli)?|omp|dsh|opencode):/i, "");
	const slash = ref.lastIndexOf("/");
	if (slash >= 0) ref = ref.slice(slash + 1);
	let effort = "";
	const colon = ref.lastIndexOf(":");
	if (colon > 0) {
		effort = ref.slice(colon + 1);
		ref = ref.slice(0, colon);
	}
	ref = ref.replace(/^claude-/, "");
	return effort ? `${ref}-${effort}` : ref;
}

function readRgConfig(): RgConfig {
	const advisorRole = readAdvisorRole();
	try {
		const parsed = asObj(JSON.parse(fs.readFileSync(path.join(os.homedir(), ".omp", "agent", "review-gate.json"), "utf8")));
		if (!parsed) throw new Error("empty config");
		const models = Array.isArray(parsed.models) ? parsed.models.map(asStr).filter(Boolean) : [];
		const first = models[0] || asStr(parsed.model) || "inherit";
		const backends = Array.isArray(parsed.backends) ? parsed.backends.map(asStr).filter(Boolean) : [];
		return {
			available: true,
			enabled: parsed.enabled !== false,
			modelLabel: formatModelLabel(first, advisorRole),
			backend: (backends[0] || "acp").toUpperCase(),
			advisorRole,
		};
	} catch {
		return { available: false, enabled: false, modelLabel: "inherit", backend: "ACP", advisorRole };
	}
}

function liveDirs(): string[] {
	const dirs: string[] = [];
	const packetDir = (process.env.REVIEW_GATE_PACKET_DIR || "").trim();
	if (packetDir) dirs.push(path.join(path.dirname(path.resolve(packetDir)), "live"));
	if (process.platform === "win32" && process.env.LOCALAPPDATA) {
		dirs.push(path.join(process.env.LOCALAPPDATA, "omp-review-gate", "live"));
	} else if (process.platform !== "win32") {
		dirs.push(path.join(os.homedir(), ".cache", "omp-review-gate", "live"));
	}
	dirs.push(path.join(os.tmpdir(), "omp-review-gate", "live"));
	return dirs;
}

function normCwd(dirPath: string): string {
	const raw = String(dirPath || "").trim();
	if (!raw) return "";
	let resolved = raw;
	try {
		resolved = fs.realpathSync(raw);
	} catch {
		resolved = path.resolve(raw);
	}
	const clean = resolved.replace(/[\\/]+$/, "");
	return process.platform === "win32" ? clean.toLowerCase() : clean;
}

function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function readLiveRg(curSessionId: string): LiveRg | undefined {
	const now = Date.now();
	let best: LiveRg | undefined;
	for (const dir of liveDirs()) {
		let names: string[];
		try {
			names = fs.readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.startsWith("live-") || !name.endsWith(".json")) continue;
			try {
				const text = fs.readFileSync(path.join(dir, name), "utf8");
				if (!text.trim()) continue;
				const rec = asObj(JSON.parse(text));
				if (!rec) continue;
				const pid = asNum(rec.pid);
				const updatedAt = asNum(rec.updatedAt);
				if (now - updatedAt > LIVE_FILE_FRESH_MS) continue;
				if (!pidAlive(pid)) continue;
				const status = asStr(rec.status);
				if (status && status !== "running") continue;
				const sessionId = asStr(rec.sessionId).trim();
				// Legacy runners (pre-sessionId) and other sessions must never show here.
				if (!sessionId || !curSessionId || sessionId !== curSessionId) continue;
				const cwd = normCwd(asStr(rec.cwd));
				const live: LiveRg = {
					pid,
					startedAt: asNum(rec.startedAt) || updatedAt,
					updatedAt,
					cwd,
					sessionId,
					model: asStr(rec.model),
					backend: asStr(rec.backend),
					message: asStr(rec.message),
					reads: asNum(rec.reads),
					thinkingChars: asNum(rec.thinkingChars),
					thinkingTokens: asNum(rec.thinkingTokens),
					lastActivity: asStr(rec.lastActivity),
					lastThinking: asStr(rec.lastThinking),
					lastMessage: asStr(rec.lastMessage),
					thinkingStep: asStr(rec.thinkingStep),
				};
				if (!best || live.updatedAt > best.updatedAt) best = live;
			} catch {
				// Partial/empty file while the runner is writing: try again next tick.
			}
		}
	}
	return best;
}

export default function hudActivity(pi: {
	on(name: string, handler: (event: unknown, ctx?: HudContext) => void): void;
}) {
	const state = {
		thinking: false,
		lastSkill: "",
		toolCalls: 0,
		agentCalls: 0,
		skillCalls: 0,
	};

	let requestRender: (() => void) | undefined;
	let ticker: { handle: unknown; clear: (handle: unknown) => void } | undefined;
	let widgetCtx: HudContext | undefined;
	let lastLinesKey = "";
	let cachedConfig: { at: number; value: RgConfig } | undefined;
	let cachedLive: { at: number; value?: LiveRg } | undefined;

	const isMain = (ctx: HudContext | undefined) => !ctx?.agent || ctx.agent.kind === "main";
	const safe = <T>(fn: () => T, fallback: T): T => {
		try {
			return fn();
		} catch {
			return fallback;
		}
	};

	function rgConfig(): RgConfig {
		const now = Date.now();
		if (!cachedConfig || now - cachedConfig.at > CONFIG_TTL_MS) {
			cachedConfig = { at: now, value: safe(() => readRgConfig(), {
				available: false,
				enabled: false,
				modelLabel: "inherit",
				backend: "ACP",
				advisorRole: "",
			}) };
		}
		return cachedConfig.value;
	}

	function liveRg(): LiveRg | undefined {
		const now = Date.now();
		if (!cachedLive || now - cachedLive.at > LIVE_TTL_MS) {
			const curSessionId = safe(() => asStr(widgetCtx?.sessionManager?.getSessionId?.()).trim(), "") || asStr(process.env.PI_SESSION_ID).trim();
			cachedLive = { at: now, value: safe(() => readLiveRg(curSessionId), undefined) };
		}
		return cachedLive.value;
	}

	function computeLines(): string[] {
		const now = Date.now();
		const parts: string[] = [];
		const rg = rgConfig();
		const live = liveRg();

		if (live) {
			const model = live.model && live.model !== "inherit" ? formatModelLabel(live.model, rg.advisorRole) : rg.modelLabel;
			const backend = (live.backend || rg.backend).toUpperCase();
			parts.push(`${REV} RG:${model}[${backend}] ● ${fmtElapsed(now - live.startedAt)} ${RESET}`);
			const meta: string[] = [];
			if (live.reads > 0) meta.push(`reads:${live.reads}`);
			if (live.thinkingTokens > 0) meta.push(`think:${live.thinkingTokens}`);
			else if (live.thinkingChars > 0) meta.push(`think:${live.thinkingChars}c`);
			const activity = oneLine(live.lastActivity, 40);
			if (activity && activity !== "starting") meta.push(activity);
			if (meta.length > 0) parts.push(`${DIM}${meta.join(" │ ")}${RESET}`);
		} else if (rg.available) {
			parts.push(rg.enabled ? `${BOLD}RG:${rg.modelLabel}[${rg.backend}]${RESET}` : `${DIM}RG:off${RESET}`);
		}

		if (state.thinking) parts.push(`${ITAL}thinking${RESET}`);
		if (state.lastSkill) parts.push(`${DIM}skill:${oneLine(state.lastSkill, 24)}${RESET}`);
		parts.push(`${DIM}🔧 ${state.toolCalls} 🤖 ${state.agentCalls} ⚡ ${state.skillCalls}${RESET}`);

		const lines = [parts.join(` ${DIM}│${RESET} `)];
		if (live) {
			const step = live.thinkingStep ? `[${oneLine(live.thinkingStep, 24)}] ` : "";
			const thinking = oneLine(live.lastThinking, 130);
			if (thinking) lines.push(`  ${DIM}💭 ${step}${thinking}${RESET}`);
			const message = oneLine(live.lastMessage, 140);
			if (message) lines.push(`  ${DIM}💬 ${message}${RESET}`);
			else if (live.message) lines.push(`  ${DIM}↳ ${oneLine(live.message, 140)}${RESET}`);
		}
		return lines;
	}

	function refresh(force = false): void {
		if (!widgetCtx) return;
		const next = computeLines();
		const key = next.join("\n");
		if (!force && key === lastLinesKey) return;
		lastLinesKey = key;
		try {
			requestRender?.();
		} catch {
			// UI may be disposed mid-refresh.
		}
	}

	function reset(): void {
		state.thinking = false;
		state.lastSkill = "";
		state.toolCalls = 0;
		state.agentCalls = 0;
		state.skillCalls = 0;
	}

	function mount(ctx: HudContext | undefined): void {
		if (!ctx?.ui || typeof ctx.ui.setWidget !== "function") return;
		widgetCtx = ctx;
		cachedLive = undefined;
		ctx.ui.setWidget(
			WIDGET_ID,
			(ui: unknown) => {
				const renderFn = asObj(ui)?.requestRender;
				if (typeof renderFn === "function") {
					requestRender = () => renderFn.call(ui);
				}
				// OMP contract: factory returns pi-tui nodes or a { render(width) } rows object.
				return { render: () => safe(() => computeLines(), [`${DIM}hud-activity error${RESET}`]) };
			},
			{ placement: "aboveEditor" },
		);
	}

	function stopTicker(): void {
		if (!ticker) return;
		try {
			ticker.clear(ticker.handle);
		} catch {
			// Timer already cleared on session shutdown.
		}
		ticker = undefined;
	}

	function startTicker(ctx: HudContext | undefined): void {
		if (ticker) return;
		const tick = () => safe(() => refresh(), undefined);
		if (typeof ctx?.setInterval === "function") {
			const clearTimer = ctx.clearTimer?.bind(ctx);
			ticker = {
				handle: ctx.setInterval(tick, 1000),
				clear: (handle) => {
					if (clearTimer) clearTimer(handle);
					else clearInterval(handle as number);
				},
			};
			return;
		}
		const handle = setInterval(tick, 1000);
		handle.unref?.();
		ticker = { handle, clear: (h) => clearInterval(h as number) };
	}

	pi.on("session_start", (_event, ctx) => {
		if (!isMain(ctx)) return;
		reset();
		mount(ctx);
		startTicker(ctx);
	});

	pi.on("session_switch", (_event, ctx) => {
		if (!isMain(ctx)) return;
		stopTicker();
		reset();
		mount(ctx);
		startTicker(ctx);
	});

	pi.on("session_clear", (_event, ctx) => {
		if (!isMain(ctx)) return;
		reset();
		refresh(true);
	});

	pi.on("session_branch", (_event, ctx) => {
		if (!isMain(ctx)) return;
		refresh(true);
	});

	pi.on("agent_start", () => refresh(true));

	pi.on("agent_end", () => {
		state.thinking = false;
		refresh(true);
	});

	pi.on("turn_end", () => {
		state.thinking = false;
		refresh(true);
	});

	pi.on("message_update", (event) => {
		const ev = asObj(event);
		const kind = asStr(asObj(ev?.assistantMessageEvent)?.type);
		if (kind === "thinking_start" || kind === "thinking_delta") {
			if (!state.thinking) {
				state.thinking = true;
				refresh(true);
			}
		} else if (
			kind === "thinking_end" ||
			kind === "text_start" ||
			kind === "text_delta" ||
			kind === "toolcall_start"
		) {
			if (state.thinking) {
				state.thinking = false;
				refresh(true);
			}
		}
	});

	pi.on("tool_execution_start", (event) => {
		const ev = asObj(event);
		state.toolCalls++;
		const name = asStr(ev?.toolName);
		if (name === "task" || name === "Agent" || name === "invoke_subagent") state.agentCalls++;
		if (name === "skill") {
			state.skillCalls++;
			const args = ev?.args;
			let obj = asObj(args);
			if (!obj && typeof args === "string") {
				try {
					obj = asObj(JSON.parse(args));
				} catch {
					obj = undefined;
				}
			}
			const skill = asStr(obj?.name ?? obj?.skill ?? obj?.id).trim();
			if (skill) state.lastSkill = skill;
		}
		if (state.thinking) state.thinking = false;
		refresh(true);
	});

	pi.on("tool_execution_end", () => refresh(true));

	pi.on("session_shutdown", () => {
		stopTicker();
		widgetCtx = undefined;
	});
}
