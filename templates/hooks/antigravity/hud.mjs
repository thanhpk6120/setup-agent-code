#!/usr/bin/env node
/**
 * AGY HUD - Statusline Script
 * Renders a 3-line (or 2-line / compact) HUD for Antigravity CLI (agy) using full
 * statusLine stdin JSON payload + transcript.jsonl (/goal, steps, subagents, phase).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

const ANSI = {
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  orange: "\x1b[38;5;208m",
  red: "\x1b[31m",
  redBlink: "\x1b[5;31m",
  cyan: "\x1b[36m",
  magenta: "\x1b[35m",
  blue: "\x1b[34m",
  reset: "\x1b[0m",
};

const MAX_TAIL_BYTES = 512 * 1024;
const MAX_HEAD_BYTES = 8 * 1024;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_AGENT_DETAIL_LINES = 5;
const MAX_RG_LIVE_RUNS = 3;
const RG_LIVE_STALE_MS = 60_000;
const RG_LIVE_FINISHED_TTL_MS = 20_000;
const MAX_JOB_MONITOR_LINES = 3;
const JOB_MONITOR_FINISHED_TTL_MS = 30_000;
const THINKING_RECENCY_MS = 30_000;
const STALE_AGENT_MS = 15 * 60_000;
const STALE_GOAL_MS = 24 * 60 * 60_000;
const RECENT_GOAL_BADGE_MS = 60_000;
const GIT_CACHE_TTL_MS = 5_000;
const AGENT_TOOL_NAMES = new Set(["invoke_subagent", "run_workflow"]);

const DEFAULT_HUD_CONFIG = {
  layout: "three-line",
  showAccount: true,
  showCost: true,
  showQuota: true,
  showSpeed: true,
  showRequestTime: true,
  showReviewGate: true,
  showChecklist: true,
  showGoal: true,
  showJobs: true,
};

function sanitizeSessionId(sessionId) {
  if (typeof sessionId !== "string") return null;
  const trimmed = sessionId.trim();
  if (!trimmed) return null;
  return trimmed.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function toFiniteNumber(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "string" && !val.trim()) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function readJsonSafe(filePath) {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_JSON_BYTES) return null;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function loadHudConfig() {
  const cfgPath = join(homedir(), ".gemini", "antigravity-cli", "hud-config.json");
  const parsed = readJsonSafe(cfgPath);
  if (!parsed || typeof parsed !== "object") return { ...DEFAULT_HUD_CONFIG };
  const layout = parsed.layout === "compact"
    ? "compact"
    : parsed.layout === "two-line"
      ? "two-line"
      : "three-line";
  return {
    layout,
    showAccount: parsed.showAccount !== false,
    showCost: parsed.showCost !== false,
    showQuota: parsed.showQuota !== false,
    showSpeed: parsed.showSpeed !== false,
    showRequestTime: parsed.showRequestTime !== false,
    showReviewGate: parsed.showReviewGate !== false,
    showChecklist: parsed.showChecklist !== false,
    showGoal: parsed.showGoal !== false,
    showJobs: parsed.showJobs !== false,
  };
}

function readStdin() {
  return new Promise((resolveStdin) => {
    if (process.stdin.isTTY) {
      resolveStdin("");
      return;
    }

    let input = "";
    let settled = false;
    let timer = null;

    const cleanup = () => {
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
      try {
        process.stdin.pause();
        process.stdin.unref?.();
        process.stdin.destroy?.();
      } catch {
        // Ignore stream cleanup errors.
      }
    };

    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveStdin(value);
    };

    const armTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(input), input.trim() ? 50 : 200);
    };

    const onData = (chunk) => {
      input += chunk;
      if (input.length > 1024 * 1024) {
        finish(input.slice(0, 1024 * 1024));
        return;
      }
      const trimmed = input.trim();
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          JSON.parse(trimmed);
          finish(input);
          return;
        } catch {
          // Incomplete JSON chunk, wait for more data.
        }
      }
      armTimer();
    };
    const onEnd = () => finish(input);
    const onError = () => finish("");

    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onError);
    process.stdin.resume();
    armTimer();
  });
}

function colorizeContext(used) {
  if (used < 50) return ANSI.green;
  if (used < 65) return ANSI.yellow;
  if (used < 80) return ANSI.orange;
  return ANSI.redBlink;
}

function formatCompactTokens(tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    const val = tokens / 1_000_000;
    return Number.isInteger(val) ? `${val}M` : `${val.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(Math.round(tokens));
}

function deriveContextUsage(contextWindow) {
  if (!contextWindow || typeof contextWindow !== "object") {
    return { usedPct: null, currentTokens: null, windowSize: null, cacheHitPct: null };
  }

  const windowSize = Number(contextWindow.context_window_size);
  const validWindowSize = Number.isFinite(windowSize) && windowSize > 0 ? windowSize : null;

  let currentTokens = null;
  let cacheHitPct = null;
  const cu = contextWindow.current_usage;
  if (cu && typeof cu === "object") {
    const inputTok = Number(cu.input_tokens) || 0;
    const cacheCreateTok = Number(cu.cache_creation_input_tokens) || 0;
    const cacheReadTok = Number(cu.cache_read_input_tokens) || 0;
    const sum = inputTok + cacheCreateTok + cacheReadTok;
    if (sum > 0) {
      currentTokens = sum;
      if (cacheReadTok > 0) {
        cacheHitPct = Math.max(0, Math.min(100, Math.round((cacheReadTok / sum) * 100)));
      }
    }
  }

  const usedRaw = contextWindow.used_percentage;
  if (usedRaw !== null && usedRaw !== undefined && String(usedRaw).trim() !== "") {
    const usedNum = Number(usedRaw);
    if (Number.isFinite(usedNum)) {
      return {
        usedPct: Math.max(0, Math.min(100, Math.round(usedNum))),
        currentTokens,
        windowSize: validWindowSize,
        cacheHitPct,
      };
    }
  }

  const remRaw = contextWindow.remaining_percentage;
  if (remRaw !== null && remRaw !== undefined && String(remRaw).trim() !== "") {
    const remNum = Number(remRaw);
    if (Number.isFinite(remNum)) {
      return {
        usedPct: Math.max(0, Math.min(100, Math.round(100 - remNum))),
        currentTokens,
        windowSize: validWindowSize,
        cacheHitPct,
      };
    }
  }

  if (currentTokens != null && validWindowSize != null) {
    return {
      usedPct: Math.max(0, Math.min(100, Math.round((currentTokens / validWindowSize) * 100))),
      currentTokens,
      windowSize: validWindowSize,
      cacheHitPct,
    };
  }

  return { usedPct: null, currentTokens, windowSize: validWindowSize, cacheHitPct };
}

function formatContext(contextWindow) {
  const { usedPct, currentTokens, windowSize, cacheHitPct } = deriveContextUsage(contextWindow);
  if (usedPct == null) return null;

  const filled = usedPct > 0 ? Math.max(1, Math.min(10, Math.round(usedPct / 10))) : 0;
  const bar = "█".repeat(filled) + "░".repeat(10 - filled);
  const color = colorizeContext(usedPct);

  const curStr = formatCompactTokens(currentTokens);
  const maxStr = formatCompactTokens(windowSize);
  const tokenSuffix = curStr && maxStr ? ` ${ANSI.dim}(${curStr}/${maxStr})${ANSI.reset}` : "";
  const cacheSuffix = cacheHitPct != null ? ` ${ANSI.dim}💾 ${cacheHitPct}%${ANSI.reset}` : "";

  return `${color}${bar} ${usedPct}%${ANSI.reset}${tokenSuffix}${cacheSuffix}`;
}

function getModelTierColor(model) {
  if (!model) return ANSI.cyan;
  const tier = String(model).toLowerCase();
  if (tier.includes("opus") || tier.includes("fable") || tier.includes("pro") || tier.includes("ultra") || tier.includes("neon")) {
    return ANSI.magenta;
  }
  if (tier.includes("sonnet") || tier.includes("hydrogen") || tier.includes("argon") || tier.includes("medium")) {
    return ANSI.yellow;
  }
  if (tier.includes("haiku") || tier.includes("flash") || tier.includes("lite")) {
    return ANSI.green;
  }
  return ANSI.cyan;
}

function shortenModelName(modelId) {
  if (!modelId || typeof modelId !== "string") return "";
  let short = modelId
    .trim()
    .replace(/^(?:antigravity(?:-cli)?|agy|claude(?:-code)?|codex(?:-cli)?|omp|dsh|opencode):/i, "");
  const effortMatch = short.match(/^(.*?)[-:#](low|medium|high|xhigh|max)$/i);
  const effort = effortMatch ? `-${effortMatch[2].toLowerCase()}` : "";
  if (effortMatch) short = effortMatch[1];
  short = short.replace(/^(?:gemini-[0-9.]+-|claude-|gpt-)/i, "");
  return `${short.slice(0, 22)}${effort}`;
}

function formatDurationCompact(ms) {
  if (!Number.isFinite(ms)) return "0s";
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const minutes = Math.floor(totalSec / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem === 0 ? `${hours}h` : `${hours}h${rem}m`;
}

function formatRequestDuration(ms) {
  if (!Number.isFinite(ms)) return "0s";
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const minutes = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (minutes < 60) {
    return remSec === 0 ? `${minutes}m` : `${minutes}m${String(remSec).padStart(2, "0")}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return remMin === 0 ? `${hours}h` : `${hours}h${remMin}m`;
}

function formatTokenSpeed(tokPerSec) {
  if (!Number.isFinite(tokPerSec) || tokPerSec <= 0 || tokPerSec > 5000) return null;
  if (tokPerSec >= 10) return `${Math.round(tokPerSec)} tok/s`;
  return `${tokPerSec.toFixed(1)} tok/s`;
}

function formatResetCompact(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return "";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

function formatSessionDuration(startTimestamp) {
  if (!startTimestamp) return null;

  const startedAt = typeof startTimestamp === "number" ? startTimestamp : Date.parse(startTimestamp);
  if (!Number.isFinite(startedAt)) return null;

  const minutes = Math.max(0, Math.floor((Date.now() - startedAt) / 60000));
  if (minutes < 60) return `${minutes}m`;

  const hours = Math.floor(minutes / 60);
  const remainderMinutes = minutes % 60;
  if (remainderMinutes === 0) return `${hours}h`;
  return `${hours}h${remainderMinutes}m`;
}

function getOrCreateSessionStart(sessionId) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId) return null;

  const cachePath = join(tmpdir(), `agy-hud-session-${safeSessionId}.json`);
  try {
    if (existsSync(cachePath)) {
      const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
      if (Number.isFinite(parsed?.startedAt)) {
        return parsed.startedAt;
      }
    }
  } catch {
    // Ignore cache read error.
  }

  const startedAt = Date.now();
  try {
    writeFileSync(cachePath, JSON.stringify({ session_id: safeSessionId, startedAt }));
  } catch {
    // Best effort.
  }
  return startedAt;
}

function getGoalCachePath(sessionId) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId) return null;
  return join(tmpdir(), `agy-hud-goal-${safeSessionId}.json`);
}

function readCachedGoal(sessionId) {
  const cachePath = getGoalCachePath(sessionId);
  if (!cachePath) return null;
  const parsed = readJsonSafe(cachePath);
  if (!parsed || typeof parsed !== "object") return null;
  const now = Date.now();
  const startedAt = Number.isFinite(parsed.startedAt) ? parsed.startedAt : (Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : now);
  if (parsed.active && Number.isFinite(parsed.updatedAt) && now - parsed.updatedAt < STALE_GOAL_MS) {
    return { ...parsed, startedAt };
  }
  if (!parsed.active && Number.isFinite(parsed.completedAt) && now - parsed.completedAt <= RECENT_GOAL_BADGE_MS) {
    return { ...parsed, startedAt };
  }
  return null;
}

function writeCachedGoal(sessionId, goal) {
  const cachePath = getGoalCachePath(sessionId);
  if (!cachePath || !goal) return;
  try {
    writeFileSync(cachePath, JSON.stringify({ ...goal, updatedAt: Date.now() }));
  } catch {
    // Best effort.
  }
}

function readCachedRequest(sessionId) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId) return null;
  const parsed = readJsonSafe(join(tmpdir(), `agy-hud-req-${safeSessionId}.json`));
  if (!parsed || typeof parsed !== "object") return null;
  if (Number.isFinite(parsed.updatedAt) && Date.now() - parsed.updatedAt < STALE_GOAL_MS && Number.isFinite(parsed.startedAt)) {
    return parsed;
  }
  return null;
}

function writeCachedRequest(sessionId, reqState) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId || !reqState) return;
  try {
    writeFileSync(join(tmpdir(), `agy-hud-req-${safeSessionId}.json`), JSON.stringify({ ...reqState, updatedAt: Date.now() }));
  } catch {
    // Best effort.
  }
}

function readCachedSpeed(sessionId) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId) return null;
  const parsed = readJsonSafe(join(tmpdir(), `agy-hud-speed-${safeSessionId}.json`));
  if (!parsed || typeof parsed !== "object") return null;
  if (Number.isFinite(parsed.updatedAt) && Date.now() - parsed.updatedAt < STALE_GOAL_MS) {
    return parsed;
  }
  return null;
}

function writeCachedSpeed(sessionId, speedState) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId || !speedState) return;
  try {
    writeFileSync(join(tmpdir(), `agy-hud-speed-${safeSessionId}.json`), JSON.stringify({ ...speedState, updatedAt: Date.now() }));
  } catch {
    // Best effort.
  }
}

function readCachedJobs(sessionId) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId) return { jobIds: [], updatedAt: null };
  const parsed = readJsonSafe(join(tmpdir(), `agy-hud-jobs-${safeSessionId}.json`));
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.jobIds)) return { jobIds: [], updatedAt: null };
  if (Number.isFinite(parsed.updatedAt) && Date.now() - parsed.updatedAt < STALE_GOAL_MS) {
    return {
      jobIds: parsed.jobIds.filter((id) => typeof id === "string" && id.trim()),
      updatedAt: parsed.updatedAt,
    };
  }
  return { jobIds: [], updatedAt: null };
}

function writeCachedJobs(sessionId, jobIds) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId || !Array.isArray(jobIds) || jobIds.length === 0) return;
  try {
    writeFileSync(
      join(tmpdir(), `agy-hud-jobs-${safeSessionId}.json`),
      JSON.stringify({ jobIds: jobIds.slice(-64), updatedAt: Date.now() }),
    );
  } catch {
    // Best effort.
  }
}

function extractJobArgString(val, isRawObject = false) {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  if (!trimmed) return "";
  if (isRawObject) return trimmed;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed.trim();
    } catch {
      // Keep original command string when outer quotes are part of a shell command (e.g. "python.exe" "train.py").
    }
  }
  return trimmed;
}

function classifyJobMonitorTool(toolName, rawArgs) {
  if (typeof toolName !== "string" || !toolName) return null;
  let effectiveName = toolName;
  let effectiveArgs = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
  let fromMcpWrapper = false;
  if (toolName === "call_mcp_tool") {
    const server = unwrapArgString(effectiveArgs.ServerName).toLowerCase();
    if (server !== "process-tool" && server !== "job-monitor") return null;
    effectiveName = unwrapArgString(effectiveArgs.ToolName);
    fromMcpWrapper = true;
    const inner = effectiveArgs.Arguments;
    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      effectiveArgs = inner;
    } else if (typeof inner === "string") {
      try {
        const parsed = JSON.parse(inner);
        effectiveArgs = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        effectiveArgs = {};
      }
    } else {
      effectiveArgs = {};
    }
  }
  const m = String(effectiveName || "").match(/(?:^|__|_|\/|:)(?:proc|job)_(run|wait|status|stop|list)$/i);
  if (!m) return null;
  const action = m[1].toLowerCase();
  const kind = action === "run" ? "run" : (action === "list" ? "list" : "track");
  return {
    kind,
    command: extractJobArgString(effectiveArgs.command, fromMcpWrapper),
    cwd: extractJobArgString(effectiveArgs.cwd, fromMcpWrapper),
    jobId: extractJobArgString(effectiveArgs.jobId, fromMcpWrapper),
  };
}

function extractSingleJobSnapshot(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  const trimmed = text.trim();
  if (/"jobs"\s*:\s*\[/.test(trimmed) && /"count"\s*:/.test(trimmed)) return null;
  const toSnap = (parsed) => {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Array.isArray(parsed.jobs)) return null;
    if (typeof parsed.jobId !== "string" || !parsed.jobId.trim() || typeof parsed.status !== "string") return null;
    return {
      jobId: parsed.jobId.trim(),
      command: typeof parsed.command === "string" ? parsed.command.trim() : "",
      cwd: typeof parsed.cwd === "string" ? parsed.cwd.trim() : "",
    };
  };
  try {
    return toSnap(JSON.parse(trimmed));
  } catch {
    const objStart = trimmed.indexOf("{");
    const objEnd = trimmed.lastIndexOf("}");
    if (objStart >= 0 && objEnd > objStart) {
      const slice = trimmed.slice(objStart, objEnd + 1);
      if (/"jobs"\s*:\s*\[/.test(slice)) return null;
      try {
        const res = toSnap(JSON.parse(slice));
        if (res) return res;
      } catch {
        // Fall through to truncated-JSON regex fallback.
      }
    }
    // Truncated single-job snapshot fallback (e.g. >64KB output cut before closing `}`)
    if (!/"jobs"\s*:\s*\[/.test(trimmed) && /"status"\s*:\s*"[a-zA-Z_-]+"/.test(trimmed)) {
      const idM = trimmed.match(/"jobId"\s*:\s*"([a-zA-Z0-9_-]{3,64})"/);
      if (idM) {
        const cmdM = trimmed.match(/"command"\s*:\s*"((?:\\.|[^"\\])*)"/);
        const cwdM = trimmed.match(/"cwd"\s*:\s*"((?:\\.|[^"\\])*)"/);
        let cmd = "";
        let cwdVal = "";
        if (cmdM) {
          try { cmd = JSON.parse(`"${cmdM[1]}"`).trim(); } catch { cmd = cmdM[1].trim(); }
        }
        if (cwdM) {
          try { cwdVal = JSON.parse(`"${cwdM[1]}"`).trim(); } catch { cwdVal = cwdM[1].trim(); }
        }
        return { jobId: idM[1], command: cmd, cwd: cwdVal };
      }
    }
  }
  return null;
}

function findGitHead(startDir) {
  let current = startDir;
  for (let i = 0; i < 10; i++) {
    const dotGit = join(current, ".git");
    if (existsSync(dotGit)) {
      try {
        const stat = statSync(dotGit);
        if (stat.isDirectory()) {
          return { repoRoot: current, headPath: join(dotGit, "HEAD") };
        }
        if (stat.isFile()) {
          const content = readFileSync(dotGit, "utf8");
          const match = content.match(/^gitdir:\s*(.+)$/m);
          if (match) {
            const gitDir = resolve(current, match[1].trim());
            return { repoRoot: current, headPath: join(gitDir, "HEAD") };
          }
        }
      } catch {
        return null;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function resolveGitBin() {
  if (process.platform === "win32") {
    const directGit = "C:\\Program Files\\Git\\mingw64\\bin\\git.exe";
    if (existsSync(directGit)) return directGit;
  }
  return "git";
}

function getGitInfo(workspacePath, data) {
  if (typeof data?.vcs?.branch === "string" && data.vcs.branch.trim()) {
    return { branch: data.vcs.branch.trim(), dirty: Boolean(data.vcs.dirty) };
  }
  if (!workspacePath || !existsSync(workspacePath)) return null;
  const gitLoc = findGitHead(workspacePath);
  if (!gitLoc || !existsSync(gitLoc.headPath)) return null;

  let branch = null;
  try {
    const head = readFileSync(gitLoc.headPath, "utf8").trim();
    if (head.startsWith("ref:")) {
      branch = head.replace(/^ref:\s*(?:refs\/heads\/)?/, "").trim();
    } else if (head.length >= 7) {
      branch = head.slice(0, 7);
    }
  } catch {
    return null;
  }

  if (!branch) return null;

  const safeRepoKey = createHash("sha1").update(gitLoc.repoRoot).digest("hex").slice(0, 12);
  const cachePath = join(tmpdir(), `agy-hud-git-${safeRepoKey}.json`);
  const now = Date.now();
  let cachedDirty = false;
  try {
    if (existsSync(cachePath)) {
      const cached = JSON.parse(readFileSync(cachePath, "utf8"));
      if (cached && cached.branch === branch && Number.isFinite(cached.ts)) {
        cachedDirty = Boolean(cached.dirty);
        if (now >= cached.ts && now - cached.ts < GIT_CACHE_TTL_MS) {
          return { branch, dirty: cachedDirty };
        }
      }
    }
  } catch {
    // Ignore cache read error.
  }

  let dirty = cachedDirty;
  try {
    const out = execFileSync(
      resolveGitBin(),
      ["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"],
      {
        cwd: gitLoc.repoRoot,
        timeout: 150,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    dirty = Boolean(out && out.trim().length > 0);
  } catch {
    // Keep previous cached dirty state and cache the attempt to prevent retry storms under heavy disk I/O.
  }

  try {
    writeFileSync(cachePath, JSON.stringify({ branch, dirty, ts: now }));
  } catch {
    // Best effort.
  }

  return { branch, dirty };
}

function normalizePathForComparison(targetPath) {
  return process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
}

function isPathInside(parentPath, childPath) {
  const normalizedParent = normalizePathForComparison(parentPath);
  const normalizedChild = normalizePathForComparison(childPath);
  return normalizedChild === normalizedParent || normalizedChild.startsWith(`${normalizedParent}${sep}`);
}

function validateTranscriptPath(candidatePath) {
  if (typeof candidatePath !== "string" || !candidatePath.trim()) return null;

  try {
    const resolvedPath = realpathSync(candidatePath);
    const allowedRoot = realpathSync(join(homedir(), ".gemini", "antigravity-cli"));
    const stat = statSync(resolvedPath);
    if (!stat.isFile()) return null;
    return isPathInside(allowedRoot, resolvedPath) ? resolvedPath : null;
  } catch {
    return null;
  }
}

function deriveTranscriptPath(sessionId, data) {
  const direct = validateTranscriptPath(data?.transcript_path);
  if (direct) return direct;

  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId) return null;

  return validateTranscriptPath(
    join(homedir(), ".gemini", "antigravity-cli", "brain", safeSessionId, ".system_generated", "logs", "transcript.jsonl"),
  );
}

function readHeadAndTail(filePath) {
  try {
    const { size } = statSync(filePath);
    if (size <= MAX_TAIL_BYTES) {
      return { head: "", tail: readFileSync(filePath, "utf8") };
    }

    const fd = openSync(filePath, "r");
    try {
      const headLen = Math.min(MAX_HEAD_BYTES, size);
      const headBuf = Buffer.alloc(headLen);
      readSync(fd, headBuf, 0, headLen, 0);

      const tailStart = size - MAX_TAIL_BYTES;
      const tailBuf = Buffer.alloc(MAX_TAIL_BYTES);
      readSync(fd, tailBuf, 0, MAX_TAIL_BYTES, tailStart);

      const tailText = tailBuf.toString("utf8");
      const firstNewline = tailText.indexOf("\n");
      return {
        head: headBuf.toString("utf8"),
        tail: firstNewline === -1 ? tailText : tailText.slice(firstNewline + 1),
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { head: "", tail: null };
  }
}

function unwrapArgString(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function extractSkillFromPath(pathValue) {
  const clean = unwrapArgString(pathValue);
  if (!clean) return null;
  const match = clean.match(/[/\\]skills[/\\]([^/\\]+)[/\\]SKILL\.md$/i);
  return match ? match[1] : null;
}

function parseEventTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

function hasStandaloneGoalMarker(text, markerName) {
  if (!text) return false;
  const stripped = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`]*`/g, "");
  return new RegExp(`<!--\\s*${markerName}\\s*-->`).test(stripped);
}

function parseStepsArg(rawSteps) {
  let list = rawSteps;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(list) || list.length === 0) return null;
  let done = 0;
  let current = null;
  for (const s of list) {
    if (!s || typeof s !== "object") continue;
    const st = String(s.status || "").toLowerCase();
    if (st === "done" || st === "skipped") done += 1;
    else if (st === "in_progress" && !current) {
      current = String(s.title || "").replace(/[\r\n]+/g, " ").trim().slice(0, 32);
    }
  }
  return { done, total: list.length, current };
}

function getDurationColor(durationMs) {
  const minutes = durationMs / 60000;
  if (minutes >= 5) return ANSI.red;
  if (minutes >= 2) return ANSI.yellow;
  return ANSI.green;
}

function formatDurationPadded(durationMs) {
  const seconds = Math.floor(durationMs / 1000);
  const minutes = Math.floor(seconds / 60);
  if (seconds < 10) return "    ";
  if (seconds < 60) return `${seconds}s`.padStart(4);
  return `${minutes}m`.padStart(4);
}

function renderAgentDetailLines(agents) {
  const now = Date.now();
  const running = agents
    .filter((agent) => agent.status === "running" && now - agent.startTime < STALE_AGENT_MS)
    .sort((a, b) => b.startTime - a.startTime);

  if (running.length === 0) return [];

  const detailLines = [];
  const displayCount = Math.min(running.length, MAX_AGENT_DETAIL_LINES);

  running.slice(0, MAX_AGENT_DETAIL_LINES).forEach((agent, index) => {
    const isLast = index === displayCount - 1 && running.length <= MAX_AGENT_DETAIL_LINES;
    const prefix = isLast ? "└─" : "├─";
    const modelColor = getModelTierColor(agent.model);
    const code = (agent.type || "a").charAt(0).toLowerCase();
    const shortName = String(agent.type || "subagent").slice(0, 12).padEnd(12);
    const durationMs = now - agent.startTime;
    const duration = formatDurationPadded(durationMs);
    const durationColor = getDurationColor(durationMs);
    const description = String(agent.description || "...").replace(/[\r\n]+/g, " ").trim().slice(0, 45);

    detailLines.push(
      `${ANSI.dim}${prefix}${ANSI.reset} ${modelColor}${code}${ANSI.reset} ${ANSI.dim}${shortName}${ANSI.reset}${durationColor}${duration}${ANSI.reset}  ${description}`,
    );
  });

  if (running.length > MAX_AGENT_DETAIL_LINES) {
    detailLines.push(`${ANSI.dim}└─ +${running.length - MAX_AGENT_DETAIL_LINES} more agents...${ANSI.reset}`);
  }

  return detailLines;
}

function parseTranscriptSummary(transcriptPath, sessionId, workspacePath = "") {
  const summary = {
    sessionStartTimestamp: null,
    requestStartTimestamp: null,
    requestLastTimestamp: null,
    transcriptMtimeMs: null,
    transcriptSpeed: null,
    toolCallCount: 0,
    agentCallCount: 0,
    skillCallCount: 0,
    runningAgentCount: 0,
    lastSkill: null,
    lastModel: null,
    orchestratorPhase: null,
    checklist: null,
    goal: null,
    thinkingActive: false,
    agents: [],
    jobIds: new Set(),
    inFlightJobRuns: [],
    hasTranscript: false,
  };

  const cachedJobsInfo = readCachedJobs(sessionId);
  for (const id of cachedJobsInfo.jobIds) summary.jobIds.add(id);

  if (!transcriptPath || !existsSync(transcriptPath)) {
    const cached = readCachedGoal(sessionId);
    if (cached) summary.goal = cached;
    const cachedReq = readCachedRequest(sessionId);
    if (cachedReq) {
      summary.requestStartTimestamp = cachedReq.startedAt;
      summary.requestLastTimestamp = cachedReq.lastTs ?? cachedReq.startedAt;
    }
    const cachedSpd = readCachedSpeed(sessionId);
    if (Number.isFinite(cachedSpd?.transcriptRate)) summary.transcriptSpeed = cachedSpd.transcriptRate;
    return summary;
  }

  try {
    summary.transcriptMtimeMs = statSync(transcriptPath).mtimeMs;
  } catch {
    summary.transcriptMtimeMs = null;
  }

  const { head, tail } = readHeadAndTail(transcriptPath);
  if (!tail) {
    const cached = readCachedGoal(sessionId);
    if (cached) summary.goal = cached;
    const cachedReq = readCachedRequest(sessionId);
    if (cachedReq) {
      summary.requestStartTimestamp = cachedReq.startedAt;
      summary.requestLastTimestamp = cachedReq.lastTs ?? cachedReq.startedAt;
    }
    const cachedSpd = readCachedSpeed(sessionId);
    if (Number.isFinite(cachedSpd?.transcriptRate)) summary.transcriptSpeed = cachedSpd.transcriptRate;
    return summary;
  }

  summary.hasTranscript = true;
  const tailJobIdsOrdered = [];
  const inFlightJobRuns = [];
  let lastToolBatchHadJobMonitor = true;

  if (head) {
    const firstLine = head.split(/\r?\n/, 1)[0];
    try {
      const firstEntry = JSON.parse(firstLine);
      summary.sessionStartTimestamp = firstEntry?.created_at || null;
    } catch {
      // Ignore malformed first line.
    }
  }

  let lastThinkingSeen = null;
  const activeSubagents = new Map();
  const pendingSubagents = [];
  let tailGoal = null;
  const seenContStamps = new Set();
  const now = Date.now();
  let reqStartTs = null;
  let reqLastTs = null;
  let lastEventTs = null;
  let pendingPlanner = null;
  const speedSamples = [];

  for (const line of tail.split(/\r?\n/)) {
    if (!line.trim()) continue;

    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    if (!summary.sessionStartTimestamp && entry?.created_at) {
      summary.sessionStartTimestamp = entry.created_at;
    }

    const timestamp = parseEventTimestamp(entry?.created_at);
    const entryContent = typeof entry?.content === "string" ? entry.content : "";

    if (timestamp != null) {
      lastEventTs = timestamp;
      if (reqStartTs != null) reqLastTs = timestamp;
    }

    if (entry?.type === "USER_INPUT" && entry?.source === "USER_EXPLICIT" && !entryContent.trim().startsWith("<SYSTEM_MESSAGE>")) {
      if (timestamp != null) {
        reqStartTs = timestamp;
        reqLastTs = timestamp;
      }
      pendingPlanner = null;
      inFlightJobRuns.length = 0;
      lastToolBatchHadJobMonitor = false;
    }

    if (pendingPlanner && entry?.type === "GENERIC" && timestamp != null) {
      const dtSec = (timestamp - pendingPlanner.ts) / 1000;
      if (dtSec >= 0.5 && dtSec <= 600) {
        speedSamples.push({ tokens: pendingPlanner.tokens, seconds: dtSec });
      }
      pendingPlanner = null;
    } else if (pendingPlanner && entry?.type !== "PLANNER_RESPONSE") {
      pendingPlanner = null;
    }

    // Track /goal lifecycle from USER_INPUT, goal stop-hook reminders, and standalone completion markers.
    if (entry?.type === "USER_INPUT" && entryContent.includes("/goal is a [Slash Command]:")) {
      seenContStamps.clear();
      tailGoal = {
        active: true,
        status: "active",
        startedAt: timestamp ?? now,
        continuations: 0,
        completedAt: null,
        hasStartInTail: true,
        contStamps: [],
      };
    } else if (
      (entry?.source === "SYSTEM" || entry?.type === "SYSTEM_MESSAGE" || (entry?.type === "USER_INPUT" && entry?.source !== "USER_EXPLICIT"))
      && entryContent.includes("GOAL_COMPLETE")
      && !entryContent.includes("/goal is a [Slash Command]:")
    ) {
      const existing = tailGoal || readCachedGoal(sessionId);
      if (existing && existing.active) {
        if (!tailGoal) {
          const prevStamps = Array.isArray(existing.contStamps) ? existing.contStamps : [];
          for (const s of prevStamps) seenContStamps.add(s);
          tailGoal = {
            ...existing,
            active: true,
            status: "active",
            continuations: Number.isFinite(existing.continuations) ? existing.continuations : 0,
            hasStartInTail: false,
            contStamps: [...prevStamps],
          };
        }
        const stamp = entry?.step_index != null
          ? `s:${entry.step_index}`
          : `h:${createHash("sha1").update(line).digest("hex").slice(0, 12)}`;
        if (!seenContStamps.has(stamp)) {
          seenContStamps.add(stamp);
          tailGoal.continuations += 1;
          tailGoal.contStamps.push(stamp);
          if (tailGoal.contStamps.length > 500) tailGoal.contStamps.shift();
        }
      }
    }

    if (entry?.type === "PLANNER_RESPONSE") {
      inFlightJobRuns.length = 0;
      if (!Array.isArray(entry?.tool_calls) || entry.tool_calls.length === 0) {
        lastToolBatchHadJobMonitor = false;
      }
      if (typeof entry?.model === "string" && entry.model.trim()) {
        summary.lastModel = entry.model.trim();
      }
      if (typeof entry?.thinking === "string" && entry.thinking.trim() && timestamp != null) {
        lastThinkingSeen = timestamp;
      }
      const outTok = toFiniteNumber(entry?.output_tokens ?? entry?.usage?.output_tokens);
      const explicitDurSec = toFiniteNumber(entry?.duration_seconds) ?? ((toFiniteNumber(entry?.duration_ms) ?? 0) / 1000);
      if (outTok != null && outTok > 0) {
        if (explicitDurSec >= 0.5 && explicitDurSec <= 600) {
          speedSamples.push({ tokens: outTok, seconds: explicitDurSec });
          pendingPlanner = null;
        } else if (timestamp != null) {
          pendingPlanner = { ts: timestamp, tokens: outTok };
        }
      } else {
        pendingPlanner = null;
      }
      if (hasStandaloneGoalMarker(entryContent, "GOAL_COMPLETE")) {
        const base = tailGoal || readCachedGoal(sessionId);
        if (base) {
          const doneAt = timestamp ?? (Number.isFinite(base.completedAt) ? base.completedAt : now);
          tailGoal = { ...base, active: false, status: "completed", completedAt: doneAt };
        }
      } else if (hasStandaloneGoalMarker(entryContent, "GOAL_CANCELLED")) {
        const base = tailGoal || readCachedGoal(sessionId);
        if (base) {
          const doneAt = timestamp ?? (Number.isFinite(base.completedAt) ? base.completedAt : now);
          tailGoal = { ...base, active: false, status: "cancelled", completedAt: doneAt };
        }
      }
    }

    // Antigravity Orchestrator always starts every explicit user turn in Plan phase
    // regardless of permission/cycle mode (accept-edits/auto/default); Exec begins
    // only after exit_plan_mode or "Plan mode is off:".
    if (entry?.type === "USER_INPUT" && entry?.source === "USER_EXPLICIT") {
      summary.orchestratorPhase = "plan";
      summary.lastModel = null;
    }

    if (entry?.source === "SYSTEM" || entry?.type === "SYSTEM_MESSAGE") {
      if (entryContent.includes("Plan mode is off:")) {
        summary.orchestratorPhase = "exec";
        summary.lastModel = null;
      } else if (entryContent.includes("[plan review")) {
        summary.orchestratorPhase = "plan";
        summary.lastModel = null;
      }
    }

    if (Array.isArray(entry?.tool_calls)) {
      inFlightJobRuns.length = 0;
      let batchHasJobMonitor = false;
      for (const tc of entry.tool_calls) {
        if (!tc || typeof tc.name !== "string") continue;
        summary.toolCallCount++;

        const args = tc.args && typeof tc.args === "object" ? tc.args : {};

        if (tc.name === "exit_plan_mode") {
          summary.orchestratorPhase = "exec";
          summary.lastModel = null;
        } else if (tc.name === "enter_plan_mode") {
          summary.orchestratorPhase = "plan";
          summary.lastModel = null;
        } else if (tc.name === "update_steps") {
          const parsedSteps = parseStepsArg(args.steps);
          if (parsedSteps) summary.checklist = parsedSteps;
        }

        if (AGENT_TOOL_NAMES.has(tc.name)) {
          summary.agentCallCount++;
          const agentEntry = {
            id: `pending-${summary.agentCallCount}`,
            type: unwrapArgString(args.TypeName) || "subagent",
            model: unwrapArgString(args.Model) || "",
            description: unwrapArgString(args.Role) || unwrapArgString(args.Description) || unwrapArgString(args.Prompt),
            status: "running",
            startTime: timestamp ?? now,
          };
          pendingSubagents.push(agentEntry);
          activeSubagents.set(agentEntry.id, agentEntry);
        } else if (tc.name === "swarm") {
          const action = unwrapArgString(args.action);
          if (action === "add") {
            summary.agentCallCount++;
          } else if (action === "kill") {
            const name = unwrapArgString(args.name);
            if (name) activeSubagents.delete(name);
          }
        } else if (tc.name === "manage_subagents") {
          const action = unwrapArgString(args.Action);
          if (action === "kill_all") {
            activeSubagents.clear();
            pendingSubagents.length = 0;
          } else if (action === "kill") {
            const ids = unwrapArgString(args.ConversationIds);
            for (const key of activeSubagents.keys()) {
              if (ids.includes(key)) activeSubagents.delete(key);
            }
          }
        } else if (tc.name === "read_file") {
          const skillName = extractSkillFromPath(args.Path);
          if (skillName) {
            summary.skillCallCount++;
            summary.lastSkill = skillName;
          }
        }

        const jmTool = classifyJobMonitorTool(tc.name, args);
        if (jmTool) {
          if (jmTool.kind === "run") {
            batchHasJobMonitor = true;
            if (jmTool.command) inFlightJobRuns.push({ command: jmTool.command, cwd: jmTool.cwd, ts: timestamp ?? now });
          } else if (jmTool.kind === "track") {
            batchHasJobMonitor = true;
            if (jmTool.jobId) tailJobIdsOrdered.push(jmTool.jobId);
          }
        }
      }
      lastToolBatchHadJobMonitor = batchHasJobMonitor;
    }

    // Bind returned conversationId (FIFO) or detect subagent completion / server restart message
    if (entry?.type === "GENERIC" && entryContent) {
      if (lastToolBatchHadJobMonitor) {
        const snap = extractSingleJobSnapshot(entryContent);
        if (snap) {
          tailJobIdsOrdered.push(snap.jobId);
          if (snap.command && inFlightJobRuns.length > 0) {
            const snapCwdNorm = snap.cwd ? normalizePathForCompare(snap.cwd, workspacePath) : "";
            const matchIdx = inFlightJobRuns.findIndex(
              (r) => r.command === snap.command && (!r.cwd || !snapCwdNorm || normalizePathForCompare(r.cwd, workspacePath) === snapCwdNorm),
            );
            if (matchIdx >= 0) {
              inFlightJobRuns.splice(matchIdx, 1);
            }
          }
        }
      }

      const idMatch = entryContent.match(/conversation[_\s]?id["'\s:=]+([0-9a-f-]{8,})/i);
      if (idMatch) {
        while (pendingSubagents.length > 0) {
          const nextPending = pendingSubagents.shift();
          if (nextPending && activeSubagents.has(nextPending.id)) {
            activeSubagents.delete(nextPending.id);
            nextPending.id = idMatch[1];
            activeSubagents.set(nextPending.id, nextPending);
            break;
          }
        }
      }
    }

    if (entryContent && activeSubagents.size > 0) {
      if (entryContent.includes("All your subagents and background tasks have been stopped")) {
        activeSubagents.clear();
        pendingSubagents.length = 0;
        continue;
      }
      for (const [subId, agent] of activeSubagents.entries()) {
        if (
          !subId.startsWith("pending-") &&
          entryContent.includes(`sender=${subId}`) &&
          (entryContent.includes("<SYSTEM_MESSAGE>") || entry.type === "USER_INPUT")
        ) {
          agent.status = "completed";
          activeSubagents.delete(subId);
        }
      }
    }
  }

  if (tailGoal) {
    const { hasStartInTail: _ignore, ...persistGoal } = tailGoal;
    writeCachedGoal(sessionId, persistGoal);
    summary.goal = persistGoal;
  } else {
    const cached = readCachedGoal(sessionId);
    if (cached) summary.goal = cached;
  }

  const runningAgents = [...activeSubagents.values()].filter(
    (a) => a.status === "running" && now - a.startTime < STALE_AGENT_MS,
  );
  summary.runningAgentCount = runningAgents.length;
  summary.agents = runningAgents;

  if (lastThinkingSeen != null) {
    summary.thinkingActive = now - lastThinkingSeen <= THINKING_RECENCY_MS;
  }

  if (reqStartTs != null) {
    summary.requestStartTimestamp = reqStartTs;
    summary.requestLastTimestamp = reqLastTs ?? reqStartTs;
    writeCachedRequest(sessionId, { startedAt: reqStartTs, lastTs: summary.requestLastTimestamp });
  } else {
    const cachedReq = readCachedRequest(sessionId);
    if (cachedReq) {
      summary.requestStartTimestamp = cachedReq.startedAt;
      summary.requestLastTimestamp = lastEventTs ?? cachedReq.lastTs ?? cachedReq.startedAt;
      if (lastEventTs != null) {
        writeCachedRequest(sessionId, { startedAt: cachedReq.startedAt, lastTs: summary.requestLastTimestamp });
      }
    }
  }

  if (pendingPlanner && summary.transcriptMtimeMs != null && lastEventTs === pendingPlanner.ts) {
    const dtSec = (summary.transcriptMtimeMs - pendingPlanner.ts) / 1000;
    if (dtSec >= 0.5 && dtSec <= 600) {
      speedSamples.push({ tokens: pendingPlanner.tokens, seconds: dtSec });
    }
  }
  if (speedSamples.length > 0) {
    const recent = speedSamples.slice(-3);
    const sumTok = recent.reduce((acc, s) => acc + s.tokens, 0);
    const sumSec = recent.reduce((acc, s) => acc + s.seconds, 0);
    const rate = sumSec > 0 ? sumTok / sumSec : null;
    if (rate != null && rate > 0 && rate <= 5000) {
      summary.transcriptSpeed = rate;
      const prevSpd = readCachedSpeed(sessionId) || {};
      writeCachedSpeed(sessionId, { ...prevSpd, transcriptRate: rate });
    }
  } else {
    const cachedSpd = readCachedSpeed(sessionId);
    if (Number.isFinite(cachedSpd?.transcriptRate)) summary.transcriptSpeed = cachedSpd.transcriptRate;
  }

  summary.inFlightJobRuns = inFlightJobRuns;
  if (tailJobIdsOrdered.length > 0) {
    const beforeList = [...summary.jobIds];
    for (const id of tailJobIdsOrdered) {
      summary.jobIds.delete(id);
      summary.jobIds.add(id);
    }
    const afterList = [...summary.jobIds];
    const orderOrContentChanged = beforeList.length !== afterList.length
      || beforeList.some((v, idx) => afterList[idx] !== v);
    const cacheStale = !Number.isFinite(cachedJobsInfo.updatedAt) || (now - cachedJobsInfo.updatedAt > 3_600_000);
    if (orderOrContentChanged || cacheStale) {
      writeCachedJobs(sessionId, afterList);
    }
  }

  return summary;
}

function mergeSubagents(payloadSubagents, transcriptAgents) {
  if (!Array.isArray(payloadSubagents)) return transcriptAgents;
  const usedIndices = new Set();
  const runningPayload = payloadSubagents.filter((s) => s && s.status === "running");
  const merged = runningPayload.map((s) => {
    const matchIdx = transcriptAgents.findIndex(
      (ta, idx) =>
        !usedIndices.has(idx) &&
        ((s.role && ta.description && ta.description.includes(s.role)) ||
          (s.name && ta.type && ta.type === s.name)),
    );
    const match = matchIdx >= 0 ? transcriptAgents[matchIdx] : null;
    if (matchIdx >= 0) usedIndices.add(matchIdx);
    return {
      id: match?.id || s.name || s.role || "subagent",
      type: s.name || match?.type || "subagent",
      model: match?.model || "",
      description: s.role || match?.description || s.name || "...",
      status: "running",
      startTime: match?.startTime ?? Date.now(),
    };
  });
  for (let i = 0; i < transcriptAgents.length; i++) {
    if (!usedIndices.has(i) && transcriptAgents[i].type === "run_workflow") {
      merged.push(transcriptAgents[i]);
    }
  }
  return merged;
}

function formatCallCounts(summary) {
  return `🔧 ${summary.toolCallCount} 🤖 ${summary.agentCallCount} ⚡ ${summary.skillCallCount}`;
}

function formatUsd(val) {
  if (!Number.isFinite(val) || val <= 0) return null;
  return val < 0.01 ? `$${val.toFixed(4)}` : `$${val.toFixed(2)}`;
}

function formatCost(costObj) {
  if (!costObj || typeof costObj !== "object") return null;
  const usd = Number(costObj.total_usd ?? costObj.total_cost_usd);
  const main = formatUsd(usd);
  if (!main) return null;
  const prefix = costObj.estimated ? "~" : "";
  const sub = Number(costObj.subagent_usd);
  const subStr = Number.isFinite(sub) && sub > 0 ? ` ${ANSI.dim}(sub:${formatUsd(sub)})${ANSI.reset}` : "";
  return `${ANSI.green}${prefix}${main}${ANSI.reset}${subStr}`;
}

function resolveBucketReset(val) {
  const sec = toFiniteNumber(val?.reset_in_seconds);
  if (sec !== null && sec > 0) return formatResetCompact(sec);
  if (typeof val?.reset_time === "string" && val.reset_time.trim()) {
    const parsed = Date.parse(val.reset_time);
    if (Number.isFinite(parsed) && parsed > Date.now()) {
      return formatResetCompact((parsed - Date.now()) / 1000);
    }
  }
  return "";
}

function formatQuotaPct(label, entry) {
  const color = entry.pct >= 50 ? ANSI.green : entry.pct >= 20 ? ANSI.yellow : ANSI.red;
  const resetSuffix = entry.reset ? `/${entry.reset}` : "";
  return `${color}${label}:${entry.pct}%${resetSuffix}${ANSI.reset}`;
}

function formatQuota(quotaObj, modelName = "") {
  if (!quotaObj || typeof quotaObj !== "object") return null;
  const entries = [];
  for (const [key, val] of Object.entries(quotaObj)) {
    if (!val || typeof val !== "object" || val.disabled) continue;
    const frac = toFiniteNumber(val.remaining_fraction);
    if (frac === null) continue;
    const pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
    entries.push({ key, val, pct, reset: resolveBucketReset(val) });
  }
  if (entries.length === 0) return null;

  const lowerModel = String(modelName || "").toLowerCase();
  let scoped = entries;
  if (/claude|opus|sonnet|haiku|gpt|\bo[134]\b/i.test(lowerModel)) {
    const thirdParty = entries.filter((e) => /^(?:3p|claude|gpt)/i.test(e.key));
    if (thirdParty.length > 0) scoped = thirdParty;
  } else if (/gemini|orchestrator|neon|argon|carbon|hydrogen|flash|pro/i.test(lowerModel)) {
    const geminiOnly = entries.filter((e) => /^gemini/i.test(e.key));
    if (geminiOnly.length > 0) scoped = geminiOnly;
  }

  let fiveHour = null;
  let weekly = null;
  let lowest = null;
  for (const e of scoped) {
    if (!lowest || e.pct < lowest.pct) lowest = e;
    const win = typeof e.val.window === "string" ? e.val.window.toLowerCase() : "";
    if (win === "5h" || /5h|five[_-]?hour/i.test(e.key)) {
      if (!fiveHour || e.pct < fiveHour.pct) fiveHour = e;
    } else if (win === "weekly" || /weekly|7d|seven[_-]?day/i.test(e.key)) {
      if (!weekly || e.pct < weekly.pct) weekly = e;
    }
  }

  if (fiveHour || weekly) {
    const parts = [];
    if (fiveHour) parts.push(formatQuotaPct("5h", fiveHour));
    if (weekly) parts.push(formatQuotaPct("7d", weekly));
    return parts.join(" ");
  }

  return lowest ? formatQuotaPct("Q", lowest) : null;
}

function formatAgentState(data, hasRunningProcesses = false) {
  if (data?.tool_confirmation_pending === true) {
    return `${ANSI.redBlink}⚠ WAIT y/n${ANSI.reset}`;
  }
  const st = typeof data?.agent_state === "string" ? data.agent_state.toLowerCase() : "";
  switch (st) {
    case "working":
      return `${ANSI.cyan}● WORK${ANSI.reset}`;
    case "tool_use":
      return `${ANSI.yellow}● TOOL${ANSI.reset}`;
    case "reviewing":
      return `${ANSI.magenta}● REVIEW${ANSI.reset}`;
    case "idle":
      return hasRunningProcesses ? `${ANSI.cyan}● WORK${ANSI.reset}` : `${ANSI.green}● IDLE${ANSI.reset}`;
    case "initializing":
      return `${ANSI.dim}◌ INIT${ANSI.reset}`;
    case "authenticating":
      return `${ANSI.yellow}🔑 AUTH${ANSI.reset}`;
    case "error":
      return `${ANSI.red}✖ ERR${ANSI.reset}`;
    default:
      return null;
  }
}

function resolveActiveMode(data) {
  for (const raw of [data?.cycle_mode, data?.permission_mode]) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed && trimmed.toLowerCase() !== "default") return trimmed;
  }
  return null;
}

function formatCycleMode(mode) {
  if (!mode) return null;
  const lower = String(mode).trim().toLowerCase();
  if (!lower || lower === "default") return null;
  if (lower === "plan") return `${ANSI.magenta}plan${ANSI.reset}`;
  if (lower === "auto") return `${ANSI.green}auto${ANSI.reset}`;
  if (lower === "accept-edits") return `${ANSI.yellow}accept-edits${ANSI.reset}`;
  return `${ANSI.magenta}${mode}${ANSI.reset}`;
}

function formatGoalBadge(goal) {
  if (!goal) return null;
  const now = Date.now();
  if (goal.active) {
    const elapsed = formatDurationCompact(now - goal.startedAt);
    const cont = goal.continuations > 0 ? ` #${goal.continuations}` : "";
    return `${ANSI.bold}${ANSI.magenta}🎯 GOAL ${elapsed}${cont}${ANSI.reset}`;
  }
  if (goal.completedAt && now - goal.completedAt <= RECENT_GOAL_BADGE_MS) {
    return goal.status === "cancelled"
      ? `${ANSI.dim}✕ GOAL${ANSI.reset}`
      : `${ANSI.green}✓ GOAL${ANSI.reset}`;
  }
  return null;
}

function readReviewGateCooldowns(runner) {
  const override = (process.env.REVIEW_GATE_COOLDOWN_FILE || "").trim();
  const filePath = override
    ? resolve(override)
    : join(
        process.platform === "win32"
          ? join(process.env.LOCALAPPDATA || tmpdir(), "review-gate")
          : join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "review-gate"),
        `model-cooldown-${runner}.json`
      );
  const raw = readJsonSafe(filePath);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const now = Date.now();
  const active = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === "object" && Number(v.blockedUntil) > now) active[k] = v;
  }
  return active;
}

function formatReviewGateBackendTag(backend) {
  const b = String(backend || "").trim().toLowerCase();
  if (!b) return "";
  if (b === "orca") return "[Orca]";
  if (b === "sub" || b === "subagent") return "[sub]";
  return `[${b.toUpperCase()}]`;
}

function resolveReviewGateMethodTag(cfg, activeModel, rawModels) {
  const modelStr = String(activeModel || "").trim();
  const lower = modelStr.toLowerCase().replace(/^flash-lite$/, "flash_lite");
  const isCrossAgent = /^(?:claude(?:-code)?|codex(?:-cli)?|omp|dsh|opencode):/i.test(modelStr);
  const validBackends = Array.isArray(cfg?.backends)
    ? cfg.backends.map((b) => String(b || "").trim().toLowerCase()).filter((b) => b === "acp" || b === "orca" || b === "cli")
    : [];
  const hasExplicitNonCli = validBackends.includes("acp") || validBackends.includes("orca");
  if (lower === "pro" || lower === "flash" || lower === "flash_lite") return "[sub]";
  if (lower === "inherit" && !hasExplicitNonCli) return "[sub]";
  if (isCrossAgent || hasExplicitNonCli) {
    const runnable = validBackends.filter((b) => {
      if (b === "orca" && cfg?.allowUnenforcedOrca !== true) return false;
      if (b === "cli" && isCrossAgent) return false;
      return true;
    });
    if (runnable.length === 0) {
      return validBackends.length > 0 ? "[blocked]" : (isCrossAgent ? "[ACP]" : "[CLI]");
    }
    return formatReviewGateBackendTag(runnable[0]);
  }
  return "[CLI]";
}

function readReviewGateBadge() {
  const cfgPath = join(homedir(), ".gemini", "antigravity-cli", "review-gate.json");
  const cfg = readJsonSafe(cfgPath);
  if (!cfg || typeof cfg !== "object") return null;
  if (cfg.enabled === false) return `${ANSI.dim}RG:off${ANSI.reset}`;
  let rawModels = Array.isArray(cfg.models)
    ? cfg.models.filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim())
    : [];
  if (rawModels.length === 0 && typeof cfg.model === "string" && cfg.model.trim()) {
    rawModels = [cfg.model.trim()];
  }
  if (rawModels.length === 0) return null;
  const cooldowns = readReviewGateCooldowns("antigravity");
  const available = rawModels.filter((m) => !cooldowns[m]);
  const activeModel = available.length > 0
    ? available[0]
    : [...rawModels].sort((a, b) => Number(cooldowns[a]?.blockedUntil || 0) - Number(cooldowns[b]?.blockedUntil || 0))[0];
  const lockedCount = rawModels.length - available.length;
  const methodTag = resolveReviewGateMethodTag(cfg, activeModel, rawModels);
  if (!activeModel || (activeModel === "inherit" && lockedCount === 0 && methodTag === "[sub]")) return null;
  const lockSuffix = lockedCount > 0 ? `(${lockedCount}x)` : "";
  return `${ANSI.dim}RG:${shortenModelName(activeModel)}${methodTag}${lockSuffix}${ANSI.reset}`;
}

function computeLiveWorkspaceKey(dirPath) {
  if (!dirPath || typeof dirPath !== "string") return "";
  let resolved = resolve(dirPath);
  try {
    resolved = realpathSync(resolved);
  } catch {
    // Keep resolved path if target does not exist yet.
  }
  const norm = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return createHash("sha1").update(norm).digest("hex").slice(0, 12);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readReviewGateLiveRuns(workspacePath, livePrefix, sessionId = null) {
  const dirs = [workspacePath];
  const gitRoot = workspacePath ? findGitHead(workspacePath)?.repoRoot : null;
  if (gitRoot) dirs.push(gitRoot);

  const curSid = String(sessionId || "").trim();
  const seenKeys = new Set();
  const byPid = new Map();
  const now = Date.now();

  for (const dir of dirs) {
    const key = computeLiveWorkspaceKey(dir);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const livePath = join(tmpdir(), `${livePrefix}-${key}.json`);
    try {
      const st = lstatSync(livePath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if (process.platform !== "win32" && typeof process.getuid === "function" && st.uid !== process.getuid()) continue;
    } catch {
      continue;
    }
    const data = readJsonSafe(livePath);
    if (!data || !data.runs || typeof data.runs !== "object" || Array.isArray(data.runs)) continue;
    for (const [rawKey, entry] of Object.entries(data.runs)) {
      if (!entry || typeof entry !== "object") continue;
      const entrySid = String(entry.sessionId || entry.conversationId || "").trim();
      if (entrySid && entrySid !== curSid) continue;
      const pid = Number(entry.pid ?? rawKey);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const pidKey = String(pid);
      const isRunning = entry.status === "running";
      const validRunning = isRunning
        && Number.isFinite(entry.updatedAt)
        && now - entry.updatedAt < RG_LIVE_STALE_MS
        && isPidAlive(pid);
      const validFinished = !isRunning
        && (entry.status === "done" || entry.status === "error")
        && Number.isFinite(entry.finishedAt)
        && now >= entry.finishedAt
        && now - entry.finishedAt <= RG_LIVE_FINISHED_TTL_MS;
      if (!validRunning && !validFinished) continue;
      const prev = byPid.get(pidKey);
      if (!prev || (Number(entry.updatedAt) || 0) > (Number(prev.updatedAt) || 0)) {
        byPid.set(pidKey, entry);
      }
    }
  }

  return [...byPid.values()]
    .sort((a, b) => {
      const aRun = a.status === "running" ? 1 : 0;
      const bRun = b.status === "running" ? 1 : 0;
      if (aRun !== bRun) return bRun - aRun;
      if (aRun) return (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0);
      return (Number(b.finishedAt) || 0) - (Number(a.finishedAt) || 0);
    })
    .slice(0, MAX_RG_LIVE_RUNS);
}

function renderReviewGateLiveLines(runs, terminalWidth) {
  if (!Array.isArray(runs) || runs.length === 0) return [];
  const now = Date.now();
  const maxThinkWidth = Math.max(48, Math.min(160, (Number.isFinite(terminalWidth) && terminalWidth > 20 ? terminalWidth : 120) - 10));
  const lines = [];

  runs.forEach((run, idx) => {
    const isLast = idx === runs.length - 1;
    const prefix = isLast ? "└─" : "├─";
    const contPrefix = isLast ? "  " : "│ ";
    const shortModel = shortenModelName(run.model) || "review";
    const backendTag = formatReviewGateBackendTag(run.backend);
    const modelLabel = backendTag ? `${shortModel}${backendTag}` : shortModel;

    if (run.status === "running") {
      const elapsed = formatRequestDuration(Math.max(0, now - (Number(run.startedAt) || now)));
      const pulse = Math.floor(now / 1000) % 2 === 0 ? "♥" : "♡";
      const reads = Number(run.reads) || 0;
      const thinkTok = Number(run.thinkingTokens) || 0;
      const thinkChars = Number(run.thinkingChars) || 0;
      const thinkStr = thinkTok > 0
        ? `think:${formatCompactTokens(thinkTok) || thinkTok}`
        : (thinkChars > 0 ? `think:${thinkChars}c` : "");
      const activity = String(run.lastActivity || "analyzing").replace(/[\r\n]+/g, " ").trim().slice(0, 48);
      const segments = [
        `${ANSI.dim}${prefix}${ANSI.reset} ${ANSI.magenta}🔍 RG${ANSI.reset} ${ANSI.cyan}${modelLabel}${ANSI.reset} ${ANSI.yellow}${elapsed}${ANSI.reset} ${ANSI.red}${pulse}${ANSI.reset}`,
        `reads:${reads}`,
      ];
      if (thinkStr) segments.push(`${ANSI.cyan}${thinkStr}${ANSI.reset}`);
      segments.push(`${ANSI.dim}${activity}${ANSI.reset}`);
      lines.push(segments.join(` ${ANSI.dim}│${ANSI.reset} `));

      const rawThink = typeof run.lastThinking === "string" ? run.lastThinking.replace(/[\r\n]+/g, " ").trim() : "";
      if (rawThink) {
        const stepTag = run.thinkingStep ? `[${String(run.thinkingStep).trim()}] ` : "";
        const avail = Math.max(24, maxThinkWidth - stepTag.length);
        const excerpt = rawThink.length > avail ? `${rawThink.slice(0, avail - 3)}...` : rawThink;
        lines.push(`${ANSI.dim}${contPrefix}${ANSI.reset}  ${ANSI.cyan}💭${ANSI.reset} ${ANSI.dim}${stepTag}${excerpt}${ANSI.reset}`);
      }
      const rawMsg = typeof run.lastMessage === "string" ? run.lastMessage.replace(/[\r\n]+/g, " ").trim() : "";
      if (rawMsg) {
        const avail = Math.max(24, maxThinkWidth);
        const excerpt = rawMsg.length > avail ? `${rawMsg.slice(0, avail - 3)}...` : rawMsg;
        lines.push(`${ANSI.dim}${contPrefix}${ANSI.reset}  ${ANSI.cyan}💬${ANSI.reset} ${ANSI.dim}${excerpt}${ANSI.reset}`);
      }
    } else {
      const dur = formatRequestDuration(Math.max(0, (Number(run.finishedAt) || now) - (Number(run.startedAt) || now)));
      const verdict = String(run.verdict || (run.status === "error" ? "Error" : "Done")).replace(/[\r\n]+/g, " ").trim().slice(0, 80);
      const isOk = run.status === "done" && /^OK\s*(?:—|--|-)\s*no issues/i.test(verdict);
      const icon = run.status === "error" ? `${ANSI.red}✖${ANSI.reset}` : (isOk ? `${ANSI.green}✓${ANSI.reset}` : `${ANSI.yellow}⚠${ANSI.reset}`);
      lines.push(`${ANSI.dim}${prefix}${ANSI.reset} ${icon} ${ANSI.magenta}RG${ANSI.reset} ${ANSI.cyan}${modelLabel}${ANSI.reset} ${ANSI.dim}${dur} │${ANSI.reset} ${verdict}`);
    }
  });

  return lines;
}

function normalizePathForCompare(dirPath, baseDir = "") {
  if (!dirPath || typeof dirPath !== "string") return "";
  let resolved = baseDir ? resolve(baseDir, dirPath) : resolve(dirPath);
  try {
    resolved = realpathSync(resolved);
  } catch {
    // Keep resolved path if target does not exist yet.
  }
  const root = process.platform === "win32" ? resolved.slice(0, 3) : "/";
  if (resolved.length > root.length && (resolved.endsWith("/") || resolved.endsWith("\\"))) {
    resolved = resolved.slice(0, -1);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isNormalizedPathWithin(targetNorm, wsNorm, wsPrefix) {
  if (!targetNorm || !wsNorm) return false;
  return targetNorm === wsNorm || targetNorm.startsWith(wsPrefix);
}

function splitCommandSegmentsQuoteAware(src) {
  const out = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = "";
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === "\\" && i + 1 < src.length) {
        cur += src[++i];
      } else if (ch === '"') {
        quote = "";
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ";") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    if (ch === "&" && src[i + 1] === "&") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function summarizeJobCommand(command, maxLen = 64) {
  const normalized = String(command || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (!normalized) return "job";

  let focus = normalized;
  const ifBlockMatch = focus.match(/if\s*\([^)]*LASTEXITCODE[^)]*\)\s*\{([^}]+)\}\s*$/i);
  if (ifBlockMatch && ifBlockMatch[1].trim()) {
    focus = ifBlockMatch[1].trim();
  } else {
    const segments = splitCommandSegmentsQuoteAware(focus);
    if (segments.length > 1) {
      const meaningful = segments.filter(
        (s) => !/^(?:cd|set-location|pushd|export|\$env:)/i.test(s) && !/\b-m\s+py_compile\b/i.test(s),
      );
      focus = (meaningful.length > 0 ? meaningful[meaningful.length - 1] : segments[segments.length - 1]);
    }
  }

  const tokens = focus.match(/"[^"]*"|'[^']*'|\S+/g) || [focus];
  const shortened = tokens.map((rawTok, idx) => {
    const unquoted = rawTok.replace(/^["']|["']$/g, "");
    const looksLikeAbsPath = /^(?:[a-zA-Z]:[\\/]|\/[^/\s]+\/)/.test(unquoted);
    if (!looksLikeAbsPath) return rawTok;
    let base = unquoted.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || unquoted;
    if (idx === 0) base = base.replace(/\.exe$/i, "");
    return base;
  });

  const text = shortened.join(" ").trim() || "job";
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(8, maxLen - 3))}...`;
}

function matchesInFlightJobRun(meta, targetNorm, inFlightJobRuns, workspacePath = "") {
  if (!Array.isArray(inFlightJobRuns) || inFlightJobRuns.length === 0) return false;
  const metaCmd = String(meta.command || "").trim();
  if (!metaCmd) return false;
  const startedAt = Number(meta.startedAt);
  return inFlightJobRuns.some((entry) => {
    if (!entry || entry.command !== metaCmd) return false;
    if (entry.cwd) {
      const entryNorm = normalizePathForCompare(entry.cwd, workspacePath);
      if (entryNorm && targetNorm && entryNorm !== targetNorm) return false;
    }
    if (Number.isFinite(entry.ts) && Number.isFinite(startedAt)) {
      if (startedAt < entry.ts - 5_000 || startedAt > entry.ts + 120_000) return false;
    }
    return true;
  });
}

function readJobMonitorJobs(workspacePath, sessionScope = null) {
  if (!workspacePath) return [];
  const wsNorm = normalizePathForCompare(workspacePath);
  if (!wsNorm) return [];
  const wsPrefix = wsNorm.endsWith(sep) ? wsNorm : `${wsNorm}${sep}`;

  const scopedSessionId = typeof sessionScope?.sessionId === "string" && sessionScope.sessionId.trim()
    ? sessionScope.sessionId.trim()
    : null;
  const scopedJobIds = sessionScope?.jobIds instanceof Set ? sessionScope.jobIds : null;
  const scopedInFlightRuns = Array.isArray(sessionScope?.inFlightJobRuns) ? sessionScope.inFlightJobRuns : [];

  const jobsDir = (process.env.PROCESS_TOOL_DIR || process.env.JOB_MONITOR_DIR || "").trim() || join(tmpdir(), "agent-process-tool");
  let files;
  try {
    files = readdirSync(jobsDir).filter((f) => f.endsWith(".meta.json"));
  } catch {
    return [];
  }

  const now = Date.now();
  const matched = [];
  for (const file of files) {
    const filePath = join(jobsDir, file);
    try {
      const st = lstatSync(filePath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if (process.platform !== "win32" && typeof process.getuid === "function" && st.uid !== process.getuid()) continue;
    } catch {
      continue;
    }

    const meta = readJsonSafe(filePath);
    if (!meta || typeof meta !== "object" || !meta.jobId || !meta.cwd) continue;
    if (/review-gate(?:-run|-acp-broker)?\.(?:mjs|js)\b/i.test(String(meta.command || ""))) continue;

    let liveStatus = null;
    if (meta.status === "running") {
      const pid = Number(meta.pid);
      if (!isPidAlive(pid)) continue;
      liveStatus = "running";
    } else if (Number.isFinite(Number(meta.finishedAt))) {
      const finishedAt = Number(meta.finishedAt);
      if (now >= finishedAt && now - finishedAt <= JOB_MONITOR_FINISHED_TTL_MS) {
        liveStatus = meta.status || "exited";
      }
    }
    if (!liveStatus) continue;

    const metaSid = typeof meta.sessionId === "string" && meta.sessionId.trim() ? meta.sessionId.trim() : null;
    if (metaSid && metaSid !== scopedSessionId) continue;

    const targetNorm = normalizePathForCompare(meta.cwd);
    if (!isNormalizedPathWithin(targetNorm, wsNorm, wsPrefix)) continue;

    const matchedBySid = Boolean(metaSid && scopedSessionId && metaSid === scopedSessionId);
    const matchedByTranscript = Boolean(scopedJobIds && scopedJobIds.has(meta.jobId));
    const matchedInFlight = liveStatus === "running" && !metaSid && matchesInFlightJobRun(meta, targetNorm, scopedInFlightRuns, workspacePath);
    if (!matchedBySid && !matchedByTranscript && !matchedInFlight) continue;

    matched.push({ ...meta, _liveStatus: liveStatus });
  }

  return matched.sort((a, b) => {
    const aRun = a._liveStatus === "running" ? 1 : 0;
    const bRun = b._liveStatus === "running" ? 1 : 0;
    if (aRun !== bRun) return bRun - aRun;
    if (aRun) return (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0);
    return (Number(b.finishedAt) || 0) - (Number(a.finishedAt) || 0);
  });
}

function formatJobDuration(ms) {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalSec = Math.floor(safeMs / 1000);
  if (totalSec < 3600) return formatRequestDuration(safeMs);
  const hours = Math.floor(totalSec / 3600);
  const remMin = Math.floor((totalSec % 3600) / 60);
  const remSec = totalSec % 60;
  return `${hours}h${String(remMin).padStart(2, "0")}m${String(remSec).padStart(2, "0")}s`;
}

function renderJobMonitorLines(jobs, terminalWidth) {
  if (!Array.isArray(jobs) || jobs.length === 0) return [];
  const now = Date.now();
  const maxCmdWidth = Math.max(36, Math.min(84, (Number.isFinite(terminalWidth) && terminalWidth > 20 ? terminalWidth : 120) - 38));
  const visible = jobs.slice(0, MAX_JOB_MONITOR_LINES);
  const hiddenCount = jobs.length - visible.length;
  const lines = [];

  visible.forEach((job, idx) => {
    const isLast = idx === visible.length - 1 && hiddenCount === 0;
    const prefix = isLast ? "└─" : "├─";
    const rawExplicit = typeof job.name === "string" && job.name.trim()
      ? job.name
      : (typeof job.label === "string" && job.label.trim() ? job.label : "");
    const explicitName = rawExplicit.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
    const label = explicitName
      ? (explicitName.length > maxCmdWidth ? `${explicitName.slice(0, Math.max(8, maxCmdWidth - 3))}...` : explicitName)
      : summarizeJobCommand(job.command, maxCmdWidth);

    if (job._liveStatus === "running") {
      const elapsed = formatJobDuration(Math.max(0, now - (Number(job.startedAt) || now)));
      lines.push(
        `${ANSI.dim}${prefix}${ANSI.reset} ${ANSI.cyan}⚙${ANSI.reset} ${ANSI.cyan}${job.jobId}${ANSI.reset} ${ANSI.yellow}${elapsed}${ANSI.reset} ${ANSI.dim}│ ${label}${ANSI.reset}`,
      );
    } else {
      const dur = formatRequestDuration(Math.max(0, (Number(job.finishedAt) || now) - (Number(job.startedAt) || now)));
      const ok = job._liveStatus === "completed" || (job._liveStatus !== "stopped" && job._liveStatus !== "failed" && job.exitCode === 0);
      const icon = ok ? `${ANSI.green}✓${ANSI.reset}` : `${ANSI.red}✖${ANSI.reset}`;
      lines.push(
        `${ANSI.dim}${prefix}${ANSI.reset} ${icon} ${ANSI.dim}${job.jobId} ${dur} │${ANSI.reset} ${label}`,
      );
    }
  });

  if (hiddenCount > 0) {
    lines.push(`${ANSI.dim}└─ +${hiddenCount} more job${hiddenCount === 1 ? "" : "s"}...${ANSI.reset}`);
  }

  return lines;
}

function extractHostFromUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /^__[A-Z0-9_]+__$/.test(trimmed)) return null;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const parsed = new URL(withScheme);
    return parsed.host || null;
  } catch {
    return trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/)[0] || null;
  }
}

function firstNonEmptyString(candidates) {
  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

function firstValidHost(candidates) {
  for (const val of candidates) {
    const host = extractHostFromUrl(val);
    if (host) return host;
  }
  return null;
}

function resolveAccountInfo(data) {
  const email = firstNonEmptyString([
    data?.email,
    data?.account?.email,
    data?.user?.email,
    data?.account_email,
  ]);
  const planTier = firstNonEmptyString([data?.plan_tier]);

  let host = firstValidHost([
    data?.api_host,
    data?.base_url,
    data?.host,
    data?.endpoint,
    process.env.GOOGLE_GEMINI_BASE_URL,
    process.env.GEMINI_API_BASE_URL,
    process.env.AGY_BASE_URL,
  ]);

  if (!host) {
    const agySettings = readJsonSafe(join(homedir(), ".gemini", "antigravity-cli", "settings.json"));
    if (agySettings && typeof agySettings === "object") {
      host = firstValidHost([
        agySettings?.customModelsConfig?.baseUrl,
        agySettings?.customModelsConfig?.base_url,
        agySettings?.customModelsConfig?.endpoint,
      ]);
      if (!host) {
        const gcpProject = firstNonEmptyString([
          agySettings?.gcp?.projectId,
          agySettings?.gcp?.project,
          process.env.GOOGLE_CLOUD_PROJECT,
          process.env.GCLOUD_PROJECT,
        ]);
        if (gcpProject) host = `gcp:${gcpProject}`;
      }
    } else {
      const gcpProject = firstNonEmptyString([
        process.env.GOOGLE_CLOUD_PROJECT,
        process.env.GCLOUD_PROJECT,
      ]);
      if (gcpProject) host = `gcp:${gcpProject}`;
    }
  }

  return { account: email, planTier, host };
}

function formatAccountBadges(info) {
  const badges = [];
  if (info?.account) {
    const tierSuffix = info.planTier ? ` ${ANSI.dim}(${info.planTier})${ANSI.reset}` : "";
    badges.push(`${ANSI.cyan}👤 ${info.account}${ANSI.reset}${tierSuffix}`);
  } else if (info?.planTier) {
    badges.push(`${ANSI.cyan}👤 ${info.planTier}${ANSI.reset}`);
  }
  if (info?.host) {
    badges.push(`${ANSI.cyan}🌐 ${info.host}${ANSI.reset}`);
  }
  return badges;
}

function formatWorkspacePath(workspacePath, terminalWidth) {
  if (!workspacePath) return "";
  if (Number.isFinite(terminalWidth) && terminalWidth > 0 && terminalWidth < 120 && workspacePath.length > 36) {
    const base = basename(workspacePath);
    const parent = basename(dirname(workspacePath));
    return parent ? `…/${parent}/${base}` : `…/${base}`;
  }
  return workspacePath;
}

function deriveTokenSpeed(data, transcriptSummary, sessionId, isIdleOrStopped) {
  const direct = toFiniteNumber(
    data?.speed?.tokens_per_second
    ?? data?.tokens_per_second
    ?? data?.output_tokens_per_second
    ?? data?.context_window?.tokens_per_second
  );
  if (direct != null && direct > 0 && direct <= 5000) return direct;

  const totalOut = toFiniteNumber(data?.context_window?.total_output_tokens);
  const apiMs = toFiniteNumber(data?.cost?.total_api_duration_ms);
  const prevSpd = readCachedSpeed(sessionId);
  if (totalOut != null && totalOut > 0 && apiMs != null && apiMs > 0) {
    let rate = null;
    if (
      prevSpd
      && Number.isFinite(prevSpd.totalOut)
      && Number.isFinite(prevSpd.apiMs)
      && totalOut > prevSpd.totalOut
      && apiMs > prevSpd.apiMs
    ) {
      const dTok = totalOut - prevSpd.totalOut;
      const dSec = (apiMs - prevSpd.apiMs) / 1000;
      if (dSec >= 0.2 && dTok / dSec <= 5000) rate = dTok / dSec;
    }
    if (rate == null && prevSpd && prevSpd.totalOut === totalOut && Number.isFinite(prevSpd.apiRate)) {
      rate = prevSpd.apiRate;
    }
    if (rate == null) {
      const avg = totalOut / (apiMs / 1000);
      if (avg > 0 && avg <= 5000) rate = avg;
    }
    if (rate != null) {
      writeCachedSpeed(sessionId, { ...(prevSpd || {}), totalOut, apiMs, apiRate: rate });
      return rate;
    }
  }

  if (Number.isFinite(transcriptSummary?.transcriptSpeed) && transcriptSummary.transcriptSpeed > 0) {
    return transcriptSummary.transcriptSpeed;
  }

  if (totalOut != null && totalOut > 0 && !isIdleOrStopped) {
    const now = Date.now();
    let wallRate = Number.isFinite(prevSpd?.wallRate) ? prevSpd.wallRate : null;
    const hasValidAnchor = prevSpd && Number.isFinite(prevSpd.totalOut) && Number.isFinite(prevSpd.wallTs) && totalOut >= prevSpd.totalOut;
    if (!hasValidAnchor) {
      writeCachedSpeed(sessionId, { ...(prevSpd || {}), totalOut, wallTs: now });
      return wallRate != null && wallRate > 0 ? wallRate : null;
    }
    const dTok = totalOut - prevSpd.totalOut;
    const dtSec = (now - prevSpd.wallTs) / 1000;
    if (dTok >= 10 && dtSec >= 0.5 && dtSec <= 120 && dTok / dtSec <= 5000) {
      wallRate = dTok / dtSec;
      writeCachedSpeed(sessionId, { ...(prevSpd || {}), totalOut, wallTs: now, wallRate });
    } else if (dtSec > 120 || (dtSec >= 0.5 && dTok / dtSec > 5000)) {
      writeCachedSpeed(sessionId, { ...(prevSpd || {}), totalOut, wallTs: now });
    }
    if (wallRate != null && wallRate > 0) return wallRate;
  } else if (isIdleOrStopped && prevSpd) {
    if (Number.isFinite(prevSpd.wallTs)) {
      const { wallTs: _drop, ...rest } = prevSpd;
      writeCachedSpeed(sessionId, rest);
    }
    if (Number.isFinite(prevSpd.wallRate) && prevSpd.wallRate > 0) return prevSpd.wallRate;
  }

  return null;
}

function renderFromPayload(data) {
  const cfg = loadHudConfig();
  const modelName = data?.model?.display_name || data?.model?.id || "Antigravity";
  const workspacePath = data?.workspace?.current_dir || data?.cwd || process.cwd();
  const rawTranscript = data?.transcript_path || data?.transcriptPath || "";
  const transcriptConvMatch = typeof rawTranscript === "string"
    ? rawTranscript.replace(/\\/g, "/").match(/\/brain\/([A-Za-z0-9_-]{4,128})\/\.system_generated\/logs\//i)
    : null;
  const sessionId = data?.session_id || data?.conversation_id || data?.conversationId || data?.sessionId || (transcriptConvMatch ? transcriptConvMatch[1] : null);

  const transcriptSummary = parseTranscriptSummary(deriveTranscriptPath(sessionId, data), sessionId, workspacePath);
  const sessionStart = transcriptSummary.sessionStartTimestamp || getOrCreateSessionStart(sessionId);
  const sessionDuration = formatSessionDuration(sessionStart);
  const gitInfo = getGitInfo(workspacePath, data);
  const contextText = formatContext(data?.context_window);
  const costText = cfg.showCost ? formatCost(data?.cost) : null;
  const quotaText = cfg.showQuota ? formatQuota(data?.quota, modelName) : null;
  const activeMode = resolveActiveMode(data);
  const modeBadge = formatCycleMode(activeMode);
  const goalBadge = cfg.showGoal ? formatGoalBadge(transcriptSummary.goal) : null;
  const rgBadge = cfg.showReviewGate ? readReviewGateBadge() : null;

  const agentStateLower = typeof data?.agent_state === "string" ? data.agent_state.toLowerCase() : "";
  const isIdleOrStopped =
    data?.tool_confirmation_pending === true ||
    agentStateLower === "idle" ||
    agentStateLower === "error" ||
    agentStateLower === "initializing" ||
    agentStateLower === "authenticating";

  const speedVal = cfg.showSpeed ? deriveTokenSpeed(data, transcriptSummary, sessionId, isIdleOrStopped) : null;
  const speedStr = speedVal != null ? formatTokenSpeed(speedVal) : null;
  const quotaWithSpeed = [quotaText, speedStr ? `${ANSI.cyan}${speedStr}${ANSI.reset}` : null]
    .filter(Boolean)
    .join(" ");

  let requestBadge = null;
  if (cfg.showRequestTime) {
    const payloadReqStart = parseEventTimestamp(
      data?.turn_started_at ?? data?.request_started_at ?? data?.current_request_started_at,
    );
    const transcriptReqStart = transcriptSummary.requestStartTimestamp;
    const latestTranscriptTs = (transcriptReqStart != null && transcriptSummary.requestLastTimestamp != null)
      ? Math.max(transcriptReqStart, transcriptSummary.requestLastTimestamp)
      : (transcriptReqStart ?? transcriptSummary.requestLastTimestamp);
    const payloadIsNewer = payloadReqStart != null && (latestTranscriptTs == null || payloadReqStart > latestTranscriptTs);
    const reqStart = payloadIsNewer ? payloadReqStart : (transcriptReqStart ?? payloadReqStart);
    if (reqStart != null) {
      if (isIdleOrStopped) {
        const lastTs = transcriptSummary.requestLastTimestamp ?? reqStart;
        const mtimeTs = transcriptSummary.transcriptMtimeMs;
        const endTs = lastTs > reqStart
          ? lastTs
          : ((mtimeTs != null && mtimeTs >= lastTs && mtimeTs - lastTs <= 600_000) ? mtimeTs : lastTs);
        const dur = formatRequestDuration(Math.max(0, endTs - reqStart));
        requestBadge = `${ANSI.dim}req:${dur}${ANSI.reset}`;
      } else {
        const elapsedMs = Math.max(0, Date.now() - reqStart);
        const dur = formatRequestDuration(elapsedMs);
        const reqColor = elapsedMs >= 300_000 ? ANSI.red : elapsedMs >= 120_000 ? ANSI.yellow : ANSI.cyan;
        requestBadge = `${reqColor}req:${dur}${ANSI.reset}`;
      }
    }
  }

  const runningAgents = mergeSubagents(data?.subagents, transcriptSummary.agents);
  const runningCount = runningAgents.length;
  const jobMonitorJobs = cfg.showJobs
    ? readJobMonitorJobs(workspacePath, {
        sessionId,
        jobIds: transcriptSummary.jobIds,
        inFlightJobRuns: transcriptSummary.inFlightJobRuns,
      })
    : [];
  const runningJobCount = jobMonitorJobs.filter((j) => j._liveStatus === "running").length;
  const rgLiveRuns = cfg.showReviewGate ? readReviewGateLiveRuns(workspacePath, "agy-review-gate-live", sessionId) : [];
  const runningRgCount = rgLiveRuns.filter((r) => r.status === "running").length;
  const stateBadge = formatAgentState(data, runningJobCount > 0 || runningCount > 0 || runningRgCount > 0);

  const modelColor = getModelTierColor(modelName);
  let modelLabel = modelName;
  if (/orchestrator/i.test(modelName)) {
    const isPlanCycle = activeMode?.toLowerCase() === "plan";
    // Fallback to cycle_mode when no phase marker exists in the 512 KB tail (e.g. fresh/scrolled session).
    const phaseTag = (transcriptSummary.orchestratorPhase === "plan" || (!transcriptSummary.orchestratorPhase && isPlanCycle))
      ? "Plan"
      : transcriptSummary.orchestratorPhase === "exec"
        ? "Exec"
        : null;
    if (transcriptSummary.lastModel) {
      modelLabel += ` ${ANSI.dim}[${phaseTag || "Exec"}:${shortenModelName(transcriptSummary.lastModel)}]${ANSI.reset}`;
    } else if (phaseTag) {
      modelLabel += ` ${ANSI.dim}[${phaseTag}]${ANSI.reset}`;
    }
  } else if (data?.model?.effort && !modelName.toLowerCase().includes(String(data.model.effort).toLowerCase())) {
    modelLabel += ` ${ANSI.dim}[${data.model.effort}]${ANSI.reset}`;
  }

  const displayWorkspace = formatWorkspacePath(workspacePath, Number(data?.terminal_width));
  const gitBadge = gitInfo
    ? ` ${ANSI.cyan}(${gitInfo.branch}${gitInfo.dirty ? `${ANSI.yellow}*${ANSI.cyan}` : ""})${ANSI.reset}`
    : "";
  const accountBadges = cfg.showAccount ? formatAccountBadges(resolveAccountInfo(data)) : [];

  // Line 1: Identity & Environment (state, model, agent, mode, sandbox/vim, account/host, workspace+git)
  const line1Parts = [];
  if (stateBadge) line1Parts.push(stateBadge);
  line1Parts.push(`${ANSI.bold}${modelColor}${modelLabel}${ANSI.reset}`);
  if (data?.agent?.name && data.agent.name !== "default") {
    line1Parts.push(`${ANSI.magenta}@${data.agent.name}${ANSI.reset}`);
  }
  if (modeBadge) line1Parts.push(modeBadge);
  if (data?.sandbox?.enabled === true) line1Parts.push(`${ANSI.green}🔒SBX${ANSI.reset}`);
  if (data?.vim?.mode) line1Parts.push(`${ANSI.blue}VIM:${data.vim.mode}${ANSI.reset}`);
  for (const badge of accountBadges) line1Parts.push(badge);
  line1Parts.push(`${ANSI.dim}${displayWorkspace}${ANSI.reset}${gitBadge}`);

  // Line 2: Resources & Timing (context bar, cost, quota+speed, session, req)
  const line2Parts = [];
  if (contextText) line2Parts.push(contextText);
  if (costText) line2Parts.push(costText);
  if (quotaWithSpeed) line2Parts.push(quotaWithSpeed);
  if (sessionDuration) line2Parts.push(`${ANSI.cyan}session:${sessionDuration}${ANSI.reset}`);
  if (requestBadge) line2Parts.push(requestBadge);

  // Line 3: Workflow & Activity (goal, review-gate, thinking, skill, checklist, tasks/artifacts/queue, agents, call counts)
  const line3Parts = [];
  if (goalBadge) line3Parts.push(goalBadge);
  if (rgBadge) line3Parts.push(rgBadge);
  if (transcriptSummary.thinkingActive && !isIdleOrStopped) {
    line3Parts.push(`${ANSI.cyan}thinking${ANSI.reset}`);
  }
  if (transcriptSummary.lastSkill) line3Parts.push(`${ANSI.cyan}skill:${transcriptSummary.lastSkill}${ANSI.reset}`);

  if (cfg.showChecklist && transcriptSummary.checklist) {
    const { done, total, current } = transcriptSummary.checklist;
    const curLabel = current ? `: ${current}` : "";
    line3Parts.push(`${ANSI.cyan}☑ ${done}/${total}${curLabel}${ANSI.reset}`);
  }

  if (Number(data?.task_count) > 0) line3Parts.push(`${ANSI.yellow}tasks:${data.task_count}${ANSI.reset}`);
  if (runningJobCount > 0) line3Parts.push(`${ANSI.cyan}jobs:${runningJobCount}${ANSI.reset}`);
  if (Number(data?.artifact_count) > 0) line3Parts.push(`${ANSI.dim}📄${data.artifact_count}${ANSI.reset}`);
  if (Number(data?.pending_input_count) > 0) line3Parts.push(`${ANSI.yellow}📥${data.pending_input_count}${ANSI.reset}`);

  if (runningCount > 0) line3Parts.push(`${ANSI.cyan}agents:${runningCount}${ANSI.reset}`);
  line3Parts.push(`${ANSI.dim}${formatCallCounts(transcriptSummary)}${ANSI.reset}`);

  const sepPipe = ` ${ANSI.dim}│${ANSI.reset} `;
  let header;
  if (cfg.layout === "compact") {
    header = [...line1Parts, ...line2Parts, ...line3Parts].join(sepPipe);
  } else if (cfg.layout === "two-line") {
    const legacyLine1 = [...line1Parts];
    if (goalBadge) legacyLine1.push(goalBadge);
    if (rgBadge) legacyLine1.push(rgBadge);
    const legacyLine2 = [
      ...line2Parts,
      ...line3Parts.filter((item) => item !== goalBadge && item !== rgBadge),
    ];
    header = [legacyLine1, legacyLine2]
      .filter((parts) => parts.length > 0)
      .map((parts) => parts.join(sepPipe))
      .join("\n");
  } else {
    header = [line1Parts, line2Parts, line3Parts]
      .filter((parts) => parts.length > 0)
      .map((parts) => parts.join(sepPipe))
      .join("\n");
  }

  const rgLiveLines = renderReviewGateLiveLines(rgLiveRuns, Number(data?.terminal_width));
  const jobLines = renderJobMonitorLines(jobMonitorJobs, Number(data?.terminal_width));
  const detailLines = [...renderAgentDetailLines(runningAgents), ...jobLines, ...rgLiveLines];
  return detailLines.length > 0 ? `${header}\n${detailLines.join("\n")}` : header;
}

async function main() {
  const stdin = await readStdin();
  try {
    process.stdin.unref?.();
  } catch {
    // Ignore.
  }

  if (stdin.trim()) {
    try {
      const data = JSON.parse(stdin);
      const rendered = renderFromPayload(data);
      if (rendered) {
        process.stdout.write(rendered);
        return;
      }
    } catch {
      // Fall through to safe fallback line.
    }
  }

  process.stdout.write(renderFromPayload({}));
}

process.stdout.on("error", () => {
  process.exit(0);
});
process.on("uncaughtException", () => {
  process.exit(0);
});
process.on("unhandledRejection", () => {
  process.exit(0);
});

main();
