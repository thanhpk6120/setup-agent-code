#!/usr/bin/env node
/**
 * OMC HUD - Statusline Script
 * Renders a 3-line (or 2-line / compact) HUD from Claude Code statusline stdin payload
 * + transcript.jsonl (TodoWrite/TaskCreate/TaskUpdate, subagents, skills) + OMC state.
 * Falls back to the OMC HUD runtime when stdin data is unavailable.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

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

const AUTO_COMPACT_BUFFER_PCT = 16.5;
const MAX_TAIL_BYTES = 512 * 1024;
const MAX_HEAD_BYTES = 8 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_AGENT_DETAIL_LINES = 5;
const MAX_RG_LIVE_RUNS = 3;
const RG_LIVE_STALE_MS = 60_000;
const RG_LIVE_FINISHED_TTL_MS = 20_000;
const MAX_JOB_MONITOR_LINES = 3;
const JOB_MONITOR_FINISHED_TTL_MS = 30_000;
const THINKING_RECENCY_MS = 30_000;
const STALE_AGENT_MS = 15 * 60_000;
const GIT_CACHE_TTL_MS = 5_000;
const THINKING_PART_TYPES = new Set(["thinking", "reasoning"]);
const AGENT_TOOL_NAMES = new Set(["Task", "proxy_Task", "Agent"]);
const SKILL_TOOL_NAMES = new Set(["Skill", "proxy_Skill"]);

const DEFAULT_HUD_CONFIG = {
  layout: "three-line",
  showAccount: true,
  showCost: true,
  showQuota: true,
  showSpeed: true,
  showRequestTime: true,
  showReviewGate: true,
  showChecklist: true,
  showMode: true,
  showJobs: true,
};

function toFiniteNumber(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "string" && !val.trim()) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function readJson(filePath) {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_JSON_BYTES) return null;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function loadHudConfig() {
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const parsed = readJson(join(configDir, "hud-config.json"));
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
    showMode: parsed.showMode !== false,
    showJobs: parsed.showJobs !== false,
  };
}

function sanitizeSessionId(sessionId) {
  if (typeof sessionId !== "string") return null;
  const trimmed = sessionId.trim();
  if (!trimmed) return null;
  return trimmed.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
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
      resolve(value);
    };

    const armTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(input), input.trim() ? 50 : 250);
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

function calculateUsedContext(remainingPercentage) {
  const usableRemaining = Math.max(
    0,
    ((remainingPercentage - AUTO_COMPACT_BUFFER_PCT) / (100 - AUTO_COMPACT_BUFFER_PCT)) * 100,
  );
  return Math.max(0, Math.min(100, Math.round(100 - usableRemaining)));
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

function deriveContextDetails(data, stdinCache) {
  const cw = data?.context_window || stdinCache?.context_window;
  if (!cw || typeof cw !== "object") {
    return { currentTokens: null, windowSize: null, cacheHitPct: null };
  }

  const ws = Number(cw.context_window_size);
  const windowSize = Number.isFinite(ws) && ws > 0 ? ws : null;
  let currentTokens = null;
  let cacheHitPct = null;

  const cu = cw.current_usage;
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
  return { currentTokens, windowSize, cacheHitPct };
}

function formatContext(remainingPercentage, details) {
  const used = calculateUsedContext(remainingPercentage);
  const filled = used > 0 ? Math.max(1, Math.min(10, Math.round(used / 10))) : 0;
  const bar = "█".repeat(filled) + "░".repeat(10 - filled);
  const color = colorizeContext(used);

  const curStr = formatCompactTokens(details?.currentTokens);
  const maxStr = formatCompactTokens(details?.windowSize);
  const tokenSuffix = curStr && maxStr ? ` ${ANSI.dim}(${curStr}/${maxStr})${ANSI.reset}` : "";
  const cacheSuffix = details?.cacheHitPct != null ? ` ${ANSI.dim}💾 ${details.cacheHitPct}%${ANSI.reset}` : "";

  return `${color}${bar} ${used}%${ANSI.reset}${tokenSuffix}${cacheSuffix}`;
}

function writeContextBridge(sessionId, remainingPercentage, used) {
  if (remainingPercentage == null) return;

  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId) return;

  try {
    const bridgePath = join(tmpdir(), `claude-ctx-${safeSessionId}.json`);
    const bridgeData = JSON.stringify({
      session_id: safeSessionId,
      remaining_percentage: remainingPercentage,
      used_pct: used,
      timestamp: Math.floor(Date.now() / 1000),
    });
    writeFileSync(bridgePath, bridgeData);
  } catch {
    // Best effort only.
  }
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

const STALE_CACHE_MS = 24 * 60 * 60_000;

function readCachedRequest(sessionId) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId) return null;
  const parsed = readJson(join(tmpdir(), `claude-hud-req-${safeSessionId}.json`));
  if (!parsed || typeof parsed !== "object") return null;
  if (parsed.requestMode === "api") return null;
  if (Number.isFinite(parsed.updatedAt) && Date.now() - parsed.updatedAt < STALE_CACHE_MS && Number.isFinite(parsed.startedAt)) {
    return parsed;
  }
  return null;
}

function writeCachedRequest(sessionId, reqState) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId || !reqState) return;
  try {
    writeFileSync(join(tmpdir(), `claude-hud-req-${safeSessionId}.json`), JSON.stringify({ ...reqState, updatedAt: Date.now() }));
  } catch {
    // Best effort.
  }
}

function readCachedSpeed(sessionId) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId) return null;
  const parsed = readJson(join(tmpdir(), `claude-hud-speed-${safeSessionId}.json`));
  if (!parsed || typeof parsed !== "object") return null;
  if (Number.isFinite(parsed.updatedAt) && Date.now() - parsed.updatedAt < STALE_CACHE_MS) {
    return parsed;
  }
  return null;
}

function writeCachedSpeed(sessionId, speedState) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId || !speedState) return;
  try {
    writeFileSync(join(tmpdir(), `claude-hud-speed-${safeSessionId}.json`), JSON.stringify({ ...speedState, updatedAt: Date.now() }));
  } catch {
    // Best effort.
  }
}

function readCachedJobs(sessionId) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId) return { jobIds: [], updatedAt: null };
  const parsed = readJson(join(tmpdir(), `claude-hud-jobs-${safeSessionId}.json`));
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.jobIds)) return { jobIds: [], updatedAt: null };
  if (Number.isFinite(parsed.updatedAt) && Date.now() - parsed.updatedAt < STALE_CACHE_MS) {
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
      join(tmpdir(), `claude-hud-jobs-${safeSessionId}.json`),
      JSON.stringify({ jobIds: jobIds.slice(-64), updatedAt: Date.now() }),
    );
  } catch {
    // Best effort.
  }
}

function classifyJobMonitorTool(toolName, rawInput) {
  if (typeof toolName !== "string" || !toolName) return null;
  let effectiveName = toolName;
  let effectiveArgs = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : {};
  if (toolName === "call_mcp_tool") {
    const server = String(effectiveArgs.ServerName || "").trim().toLowerCase();
    if (server !== "process-tool" && server !== "job-monitor") return null;
    effectiveName = String(effectiveArgs.ToolName || "").trim();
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
    command: typeof effectiveArgs.command === "string" ? effectiveArgs.command.trim() : "",
    cwd: typeof effectiveArgs.cwd === "string" ? effectiveArgs.cwd.trim() : "",
    jobId: typeof effectiveArgs.jobId === "string" ? effectiveArgs.jobId.trim() : "",
  };
}

function extractSingleJobSnapshotId(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  const trimmed = text.trim();
  if (/"jobs"\s*:\s*\[/.test(trimmed) && /"count"\s*:/.test(trimmed)) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (Array.isArray(parsed.jobs)) return null;
      if (typeof parsed.jobId === "string" && parsed.jobId.trim() && typeof parsed.status === "string") {
        return parsed.jobId.trim();
      }
    }
  } catch {
    const objStart = trimmed.indexOf("{");
    const objEnd = trimmed.lastIndexOf("}");
    if (objStart >= 0 && objEnd > objStart) {
      const slice = trimmed.slice(objStart, objEnd + 1);
      if (/"jobs"\s*:\s*\[/.test(slice)) return null;
      try {
        const parsed = JSON.parse(slice);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !Array.isArray(parsed.jobs)) {
          if (typeof parsed.jobId === "string" && parsed.jobId.trim() && typeof parsed.status === "string") {
            return parsed.jobId.trim();
          }
        }
      } catch {
        // Fall through to truncated-JSON regex fallback.
      }
    }
    // Truncated single-job snapshot fallback (e.g. >64KB output cut before closing `}`)
    if (!/"jobs"\s*:\s*\[/.test(trimmed) && /"status"\s*:\s*"[a-zA-Z_-]+"/.test(trimmed)) {
      const idM = trimmed.match(/"jobId"\s*:\s*"([a-zA-Z0-9_-]{3,64})"/);
      if (idM) return idM[1];
    }
  }
  return null;
}

function getOrCreateSessionStart(sessionId) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!safeSessionId) return null;

  const cachePath = join(tmpdir(), `claude-hud-session-${safeSessionId}.json`);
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
  const cachePath = join(tmpdir(), `claude-hud-git-${safeRepoKey}.json`);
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

function extractSkillFromPath(pathValue) {
  if (typeof pathValue !== "string" || !pathValue.trim()) return null;
  const match = pathValue.trim().match(/[/\\]skills[/\\]([^/\\]+)[/\\]SKILL\.md$/i);
  return match ? match[1] : null;
}

function normalizeSkillName(skillName) {
  if (typeof skillName !== "string" || !skillName.trim()) return null;
  const parts = skillName.trim().split(":");
  return parts[parts.length - 1] || skillName.trim();
}

function normalizePathForComparison(targetPath) {
  return process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
}

function resolveWorkspacePath(workspacePath) {
  if (typeof workspacePath !== "string" || !workspacePath.trim()) return null;

  try {
    const resolvedPath = realpathSync(workspacePath);
    const stat = statSync(resolvedPath);
    return stat.isDirectory() ? resolvedPath : null;
  } catch {
    return null;
  }
}

function readSessionState(workspacePath, sessionId, fileName) {
  const resolvedWorkspacePath = resolveWorkspacePath(workspacePath);
  if (!resolvedWorkspacePath) return null;

  const baseStateDir = join(resolvedWorkspacePath, ".omc", "state");
  const safeSessionId = sanitizeSessionId(sessionId);
  const candidates = [];

  if (safeSessionId) {
    candidates.push(join(baseStateDir, "sessions", safeSessionId, fileName));
  }

  candidates.push(join(baseStateDir, fileName));

  for (const candidate of candidates) {
    const state = readJson(candidate);
    if (state) return state;
  }

  return null;
}

function deriveSessionMeta(workspacePath) {
  const resolvedWorkspacePath = resolveWorkspacePath(workspacePath);
  if (!resolvedWorkspacePath) {
    return {
      sessionId: null,
      sessionStartTimestamp: null,
      stdinCache: null,
    };
  }

  const hudState = readJson(join(resolvedWorkspacePath, ".omc", "state", "hud-state.json"));
  const stdinCache = readJson(join(resolvedWorkspacePath, ".omc", "state", "hud-stdin-cache.json"));
  return {
    sessionId: sanitizeSessionId(hudState?.sessionId || stdinCache?.session_id || null),
    sessionStartTimestamp: hudState?.sessionStartTimestamp || null,
    stdinCache,
  };
}

function deriveActiveModeState(workspacePath, sessionId) {
  const modes = ["ralph", "autopilot", "ultrawork", "team", "ultraqa"];

  for (const mode of modes) {
    const state = readSessionState(workspacePath, sessionId, `${mode}-state.json`);
    if (state?.active) {
      return {
        mode,
        iteration: toFiniteNumber(state.iteration),
        maxIterations: toFiniteNumber(state.max_iterations ?? state.maxIterations),
      };
    }
  }

  return null;
}

function deriveSkillName(workspacePath, sessionId) {
  const state = readSessionState(workspacePath, sessionId, "skill-active-state.json");
  if (state?.active && typeof state.skill_name === "string" && state.skill_name.trim()) {
    return normalizeSkillName(state.skill_name);
  }

  return null;
}

function sanitizeProjectDir(projectDir) {
  if (typeof projectDir !== "string" || !projectDir.trim()) return null;
  return projectDir.replace(/[^a-zA-Z0-9]/g, "-");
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
    const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    const allowedRoot = realpathSync(join(configDir, "projects"));
    const stat = statSync(resolvedPath);
    if (!stat.isFile()) return null;
    return isPathInside(allowedRoot, resolvedPath) ? resolvedPath : null;
  } catch {
    return null;
  }
}

function deriveTranscriptPath(workspacePath, sessionId, stdinCache, data) {
  const canUseStdinCache = Boolean(sessionId)
    && typeof stdinCache?.session_id === "string"
    && stdinCache.session_id.trim() === sessionId;
  const directTranscriptPath = validateTranscriptPath(data?.transcript_path || data?.transcriptPath)
    || (canUseStdinCache ? validateTranscriptPath(stdinCache?.transcript_path) : null);
  if (directTranscriptPath) return directTranscriptPath;

  if (!sessionId) return null;

  const sanitizedProjectDir = sanitizeProjectDir(workspacePath);
  const safeSessionId = sanitizeSessionId(sessionId);
  if (!sanitizedProjectDir || !safeSessionId) return null;

  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  return validateTranscriptPath(
    join(
      configDir,
      "projects",
      sanitizedProjectDir,
      `${safeSessionId}.jsonl`,
    ),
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

      const start = size - MAX_TAIL_BYTES;
      const buffer = Buffer.alloc(MAX_TAIL_BYTES);
      readSync(fd, buffer, 0, MAX_TAIL_BYTES, start);

      const text = buffer.toString("utf8");
      const firstNewline = text.indexOf("\n");
      return {
        head: headBuf.toString("utf8"),
        tail: firstNewline === -1 ? text : text.slice(firstNewline + 1),
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { head: "", tail: null };
  }
}

function getModelTierColor(model) {
  if (!model) return ANSI.cyan;
  const tier = String(model).toLowerCase();
  if (tier.includes("opus") || tier.includes("fable")) return ANSI.magenta;
  if (tier.includes("sonnet")) return ANSI.yellow;
  if (tier.includes("haiku")) return ANSI.green;
  return ANSI.cyan;
}

function getDurationColor(durationMs) {
  const minutes = durationMs / 60000;
  if (minutes >= 5) return ANSI.red;
  if (minutes >= 2) return ANSI.yellow;
  return ANSI.green;
}

function getAgentCode(agentType, model) {
  const shortName = String(agentType || "unknown").split(":").pop() || "unknown";
  const codeMap = {
    explore: "e",
    analyst: "T",
    planner: "P",
    architect: "A",
    debugger: "g",
    executor: "x",
    verifier: "V",
    "style-reviewer": "y",
    "api-reviewer": "i",
    "security-reviewer": "K",
    "performance-reviewer": "o",
    "code-reviewer": "R",
    "dependency-expert": "l",
    "test-engineer": "t",
    "quality-strategist": "Qs",
    designer: "d",
    writer: "w",
    "qa-tester": "q",
    scientist: "s",
    "git-master": "m",
    "product-manager": "Pm",
    "ux-researcher": "u",
    "information-architect": "Ia",
    "product-analyst": "a",
    critic: "C",
    vision: "v",
    "document-specialist": "D",
    researcher: "r",
  };
  let code = codeMap[shortName] || shortName.charAt(0).toUpperCase();

  if (model) {
    const tier = String(model).toLowerCase();
    if (code.length === 1) {
      code = tier.includes("opus") ? code.toUpperCase() : code.toLowerCase();
    } else {
      const first = tier.includes("opus") ? code[0].toUpperCase() : code[0].toLowerCase();
      code = first + code.slice(1);
    }
  }

  return code;
}

function getShortAgentName(agentType) {
  const name = String(agentType || "unknown").split(":").pop() || "unknown";
  const abbrevs = {
    executor: "exec",
    "deep-executor": "exec",
    debugger: "debug",
    verifier: "verify",
    "style-reviewer": "style",
    "quality-reviewer": "review",
    "api-reviewer": "api-rev",
    "security-reviewer": "sec",
    "performance-reviewer": "perf",
    "code-reviewer": "review",
    "dependency-expert": "dep-exp",
    "document-specialist": "doc-spec",
    "test-engineer": "test-eng",
    "quality-strategist": "qs",
    "build-fixer": "debug",
    designer: "design",
    "qa-tester": "qa",
    scientist: "sci",
    "git-master": "git",
    "product-manager": "pm",
    "ux-researcher": "uxr",
    "information-architect": "ia",
    "product-analyst": "pa",
    researcher: "dep-exp",
  };
  return abbrevs[name] || name;
}

function formatDurationPadded(durationMs) {
  const seconds = Math.floor(durationMs / 1000);
  const minutes = Math.floor(seconds / 60);

  if (seconds < 10) return "    ";
  if (seconds < 60) return `${seconds}s`.padStart(4);
  return `${minutes}m`.padStart(4);
}

function truncateDescription(description, maxWidth = 45) {
  if (typeof description !== "string" || !description.trim()) return "...";
  const cleaned = description
    .replace(/[\r\n]+/g, " ")
    .replace(/\s*[·•|]\s*model\s*:\s*.*$/i, "")
    .trim();
  return (cleaned || "...").slice(0, maxWidth);
}

function extractTextContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => (typeof item?.text === "string" ? item.text : ""))
    .filter(Boolean)
    .join("\n");
}

function parseEventTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }

  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return numeric > 1e12 ? numeric : numeric * 1000;
    }

    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }

  return null;
}

function extractBackgroundAgentId(content) {
  const text = extractTextContent(content);
  const match = text.match(/agentId:\s*([a-zA-Z0-9_-]+)/);
  return match ? match[1] : null;
}

function parseTaskOutputResult(content) {
  const text = extractTextContent(content);
  const taskIdMatch = text.match(/<task_id>([^<]+)<\/task_id>/)
    || text.match(/["']task_id["']\s*[:=]\s*["']([^"']+)["']/)
    || text.match(/["']taskId["']\s*[:=]\s*["']([^"']+)["']/);
  const statusMatch = text.match(/<status>([^<]+)<\/status>/)
    || text.match(/["']status["']\s*[:=]\s*["']([^"']+)["']/);
  if (taskIdMatch && statusMatch) {
    return { taskId: taskIdMatch[1], status: statusMatch[1] };
  }
  return null;
}

function summarizeTodos(todos) {
  if (!Array.isArray(todos) || todos.length === 0) return null;
  let done = 0;
  let current = null;
  for (const t of todos) {
    if (!t || typeof t !== "object") continue;
    const st = String(t.status || "").toLowerCase();
    if (st === "completed") done += 1;
    else if (st === "in_progress" && !current) {
      current = String(t.activeForm || t.content || t.subject || "")
        .replace(/[\r\n]+/g, " ")
        .trim()
        .slice(0, 32);
    }
  }
  return { done, total: todos.length, current };
}

function renderAgentDetailLines(agents) {
  const now = Date.now();
  const running = [...agents]
    .filter((agent) => agent.status === "running" && now - agent.startTime < STALE_AGENT_MS)
    .sort((a, b) => b.startTime - a.startTime);

  if (running.length === 0) return [];

  const detailLines = [];
  const displayCount = Math.min(running.length, MAX_AGENT_DETAIL_LINES);

  running.slice(0, MAX_AGENT_DETAIL_LINES).forEach((agent, index) => {
    const isLast = index === displayCount - 1 && running.length <= MAX_AGENT_DETAIL_LINES;
    const prefix = isLast ? "└─" : "├─";
    const code = getAgentCode(agent.type, agent.model);
    const modelColor = getModelTierColor(agent.model);
    const shortName = getShortAgentName(agent.type).padEnd(12);
    const durationMs = now - agent.startTime;
    const duration = formatDurationPadded(durationMs);
    const durationColor = getDurationColor(durationMs);
    const description = truncateDescription(agent.description, 45);

    detailLines.push(
      `${ANSI.dim}${prefix}${ANSI.reset} ${modelColor}${code}${ANSI.reset} ${ANSI.dim}${shortName}${ANSI.reset}${durationColor}${duration}${ANSI.reset}  ${description}`,
    );
  });

  if (running.length > MAX_AGENT_DETAIL_LINES) {
    detailLines.push(`${ANSI.dim}└─ +${running.length - MAX_AGENT_DETAIL_LINES} more agents...${ANSI.reset}`);
  }

  return detailLines;
}

function isInterruptNoticeText(text) {
  return /^\[?Request interrupted by user\b/i.test(String(text || "").trim());
}

function isSyntheticClaudeText(text) {
  const t = String(text || "").trim();
  if (!t) return true;
  return (
    t.startsWith("<local-command-")
    || t.startsWith("<command-name>")
    || t.startsWith("<SYSTEM_MESSAGE>")
    || t.startsWith("<system-reminder>")
    || t.startsWith("<task-notification>")
    || t.startsWith("Stop hook blocked termination:")
    || t.startsWith("[Review Gate]")
    || t.startsWith("[Memorix Gate]")
    || isInterruptNoticeText(t)
  );
}

function isRealClaudeUserPrompt(entry) {
  if (!entry || entry.isMeta === true || entry.isSidechain === true || entry.isCompactSummary === true) return false;
  if (entry.type !== "user" && entry.message?.role !== "user") return false;
  const content = entry.message?.content ?? entry.content;
  if (typeof content === "string") {
    return !isSyntheticClaudeText(content);
  }
  if (Array.isArray(content)) {
    if (content.some((b) => b?.type === "tool_result")) return false;
    return content.some((b) => b && b.type === "text" && typeof b.text === "string" && !isSyntheticClaudeText(b.text));
  }
  return false;
}

function isInterruptNoticeEntry(entry) {
  if (!entry || entry.isSidechain === true) return false;
  if (entry.type !== "user" && entry.message?.role !== "user") return false;
  const content = entry.message?.content ?? entry.content;
  return isInterruptNoticeText(extractTextContent(content));
}

function isTurnContinuationUserEntry(entry) {
  if (!entry || entry.isSidechain === true) return false;
  if (entry.type !== "user" && entry.message?.role !== "user") return false;
  if (isRealClaudeUserPrompt(entry)) return false;
  const content = entry.message?.content ?? entry.content;
  if (Array.isArray(content) && content.some((b) => b?.type === "tool_result")) return true;
  const txt = extractTextContent(content).trim();
  return (
    txt.startsWith("Stop hook blocked termination:")
    || txt.startsWith("[Review Gate]")
    || txt.startsWith("[Memorix Gate]")
    || txt.startsWith("<task-notification>")
  );
}

function isExplicitClaudeContinuationEntry(entry) {
  if (!entry || entry.isSidechain === true) return false;
  if (entry.type !== "user" && entry.message?.role !== "user") return false;
  if (isRealClaudeUserPrompt(entry)) return false;
  const content = entry.message?.content ?? entry.content;
  if (Array.isArray(content) && content.some((b) => b?.type === "tool_result")) return false;
  const txt = extractTextContent(content).trim();
  return (
    txt.startsWith("Stop hook blocked termination:")
    || txt.startsWith("[Review Gate]")
    || txt.startsWith("[Memorix Gate]")
  );
}

function applyCachedRequestToSummary(summary, cachedReq) {
  if (!cachedReq) return;
  summary.requestStartTimestamp = cachedReq.startedAt;
  summary.requestLastTimestamp = cachedReq.lastTs ?? cachedReq.startedAt;
  summary.requestActive = Boolean(cachedReq.active);
  summary.requestCompletedDurationMs = Number.isFinite(cachedReq.completedDurationMs) ? cachedReq.completedDurationMs : null;
}

function parseTranscriptSummary(transcriptPath, sessionId) {
  const summary = {
    sessionStartTimestamp: null,
    requestStartTimestamp: null,
    requestLastTimestamp: null,
    requestActive: false,
    requestCompletedDurationMs: null,
    transcriptSpeed: null,
    toolCallCount: 0,
    agentCallCount: 0,
    skillCallCount: 0,
    runningAgentCount: 0,
    lastSkill: null,
    checklist: null,
    thinkingActive: false,
    agents: [],
    jobIds: new Set(),
    inFlightJobRuns: [],
    hasTranscript: false,
  };

  const cachedJobsInfo = readCachedJobs(sessionId);
  for (const id of cachedJobsInfo.jobIds) summary.jobIds.add(id);

  if (!transcriptPath || !existsSync(transcriptPath)) {
    applyCachedRequestToSummary(summary, readCachedRequest(sessionId));
    const cachedSpd = readCachedSpeed(sessionId);
    if (Number.isFinite(cachedSpd?.transcriptRate)) summary.transcriptSpeed = cachedSpd.transcriptRate;
    return summary;
  }

  const { head, tail } = readHeadAndTail(transcriptPath);
  if (!tail) {
    applyCachedRequestToSummary(summary, readCachedRequest(sessionId));
    const cachedSpd = readCachedSpeed(sessionId);
    if (Number.isFinite(cachedSpd?.transcriptRate)) summary.transcriptSpeed = cachedSpd.transcriptRate;
    return summary;
  }

  summary.hasTranscript = true;
  const tailJobIdsOrdered = [];
  const pendingJobToolsById = new Map();
  const inFlightJobRunsById = new Map();

  if (head) {
    for (const hLine of head.split(/\r?\n/)) {
      if (!hLine.trim()) continue;
      try {
        const ts = parseEventTimestamp(JSON.parse(hLine)?.timestamp);
        if (ts != null) {
          summary.sessionStartTimestamp = ts;
          break;
        }
      } catch {
        // Ignore malformed or partial boundary line.
      }
    }
  }

  const agentMap = new Map();
  const backgroundAgentMap = new Map();
  const taskMap = new Map();
  const pendingTaskCreates = new Map();
  let taskSeq = 0;
  let lastThinkingSeen = null;
  let reqStartTs = null;
  let reqLastTs = null;
  let lastEventTs = null;
  let reqActive = false;
  let reqCompletedMs = null;
  let reqInterrupted = false;
  let sawTurnCompleted = false;
  let sawTurnResumed = false;
  let turnCompletedTs = null;
  let stepStartTs = null;
  const assistantSamplesByMsgId = new Map();
  let anonSampleSeq = 0;

  const cachedReqAtStart = readCachedRequest(sessionId);

  for (const line of tail.split(/\r?\n/)) {
    if (!line.trim()) continue;

    try {
      const entry = JSON.parse(line);
      const isSidechain = entry?.isSidechain === true;
      const timestamp = parseEventTimestamp(entry?.timestamp);
      if (!summary.sessionStartTimestamp && timestamp != null) {
        summary.sessionStartTimestamp = timestamp;
      }
      if (!isSidechain && timestamp != null) {
        lastEventTs = timestamp;
        if (reqStartTs != null) reqLastTs = timestamp;
      }

      if (isRealClaudeUserPrompt(entry)) {
        if (timestamp != null) {
          reqStartTs = timestamp;
          reqLastTs = timestamp;
          reqActive = true;
          reqCompletedMs = null;
          reqInterrupted = false;
          sawTurnCompleted = false;
          sawTurnResumed = false;
          turnCompletedTs = null;
          stepStartTs = timestamp;
        }
      } else if (!isSidechain && entry?.type === "system" && entry?.subtype === "turn_duration") {
        reqActive = false;
        sawTurnCompleted = true;
        sawTurnResumed = false;
        if (timestamp != null) turnCompletedTs = timestamp;
        const durMs = toFiniteNumber(entry?.durationMs);
        if (durMs != null && durMs >= 0) reqCompletedMs = durMs;
      } else if (isInterruptNoticeEntry(entry)) {
        reqActive = false;
        reqInterrupted = true;
        sawTurnCompleted = true;
        sawTurnResumed = false;
        if (timestamp != null) {
          turnCompletedTs = timestamp;
          if (reqStartTs != null) reqCompletedMs = Math.max(0, timestamp - reqStartTs);
        }
      } else if (isTurnContinuationUserEntry(entry)) {
        if (!reqInterrupted || isExplicitClaudeContinuationEntry(entry)) {
          reqInterrupted = false;
          reqActive = true;
          sawTurnCompleted = false;
          sawTurnResumed = true;
          turnCompletedTs = null;
          reqCompletedMs = null;
          if (timestamp != null) {
            stepStartTs = timestamp;
          }
        }
      }

      const content = entry?.message?.content;
      if (!Array.isArray(content)) continue;

      if (!isSidechain && entry?.type === "assistant" && entry?.message?.role === "assistant") {
        if (entry?.message?.stop_reason !== "end_turn" && !reqInterrupted) {
          reqActive = true;
          sawTurnCompleted = false;
          sawTurnResumed = true;
          turnCompletedTs = null;
          reqCompletedMs = null;
        }
        const msgId = entry.message?.id || entry.uuid || null;
        const outTok = toFiniteNumber(entry.message?.usage?.output_tokens);
        if (outTok != null && outTok > 0 && timestamp != null && stepStartTs != null) {
          const sampleKey = msgId ? `id:${msgId}` : `anon:${++anonSampleSeq}`;
          const existing = assistantSamplesByMsgId.get(sampleKey);
          if (existing) {
            existing.endTs = Math.max(existing.endTs, timestamp);
            existing.tokens = Math.max(existing.tokens, outTok);
          } else {
            assistantSamplesByMsgId.set(sampleKey, { startTs: stepStartTs, endTs: timestamp, tokens: outTok });
          }
        }
      }

      for (const block of content) {
        if (THINKING_PART_TYPES.has(block?.type) && timestamp != null) {
          lastThinkingSeen = timestamp;
        }

        if (block?.type === "tool_use" && block.id && typeof block.name === "string") {
          summary.toolCallCount++;

          if (block.name === "TodoWrite") {
            if (Array.isArray(block?.input?.todos)) {
              summary.checklist = summarizeTodos(block.input.todos);
            }
          } else if (block.name === "TaskCreate") {
            pendingTaskCreates.set(block.id, {
              subject: block?.input?.subject || "",
              activeForm: block?.input?.activeForm || "",
              status: "pending",
            });
          } else if (block.name === "TaskUpdate") {
            const tid = String(block?.input?.taskId || "").trim();
            if (tid) {
              if (block?.input?.status === "deleted") {
                taskMap.delete(tid);
              } else {
                const existing = taskMap.get(tid) || { subject: "", activeForm: "", status: "pending" };
                if (block?.input?.status) existing.status = block.input.status;
                if (block?.input?.subject) existing.subject = block.input.subject;
                if (block?.input?.activeForm) existing.activeForm = block.input.activeForm;
                taskMap.set(tid, existing);
              }
              summary.checklist = summarizeTodos([...taskMap.values()]);
            }
          }

          if (AGENT_TOOL_NAMES.has(block.name)) {
            summary.agentCallCount++;
            agentMap.set(block.id, {
              id: block.id,
              type: block?.input?.subagent_type || "unknown",
              model: block?.input?.model,
              description: block?.input?.description,
              status: "running",
              startTime: timestamp ?? Date.now(),
            });
          }

          if (SKILL_TOOL_NAMES.has(block.name)) {
            summary.skillCallCount++;
            summary.lastSkill = normalizeSkillName(block?.input?.skill) || summary.lastSkill;
          } else if (block.name === "Read" || block.name === "read_file") {
            const skillFromPath = extractSkillFromPath(block?.input?.file_path || block?.input?.Path);
            if (skillFromPath) {
              summary.skillCallCount++;
              summary.lastSkill = skillFromPath;
            }
          }

          const jmTool = classifyJobMonitorTool(block.name, block.input);
          pendingJobToolsById.set(block.id, jmTool ? jmTool.kind : "other");
          if (jmTool) {
            if (jmTool.kind === "run") {
              if (jmTool.command) inFlightJobRunsById.set(block.id, { command: jmTool.command, cwd: jmTool.cwd, ts: timestamp ?? Date.now() });
            } else if (jmTool.kind === "track") {
              if (jmTool.jobId) tailJobIdsOrdered.push(jmTool.jobId);
            }
          }
        }

        if (block?.type === "tool_result" && block.tool_use_id) {
          const pendingJobKind = pendingJobToolsById.get(block.tool_use_id) || null;
          pendingJobToolsById.delete(block.tool_use_id);
          inFlightJobRunsById.delete(block.tool_use_id);
          if (pendingJobKind !== "list" && pendingJobKind !== "other") {
            const resText = extractTextContent(block.content);
            const snapJobId = extractSingleJobSnapshotId(resText);
            if (snapJobId) tailJobIdsOrdered.push(snapJobId);
          }

          const pendingTask = pendingTaskCreates.get(block.tool_use_id);
          if (pendingTask) {
            pendingTaskCreates.delete(block.tool_use_id);
            if (!block.is_error) {
              const resText = extractTextContent(block.content);
              const idMatch = resText.match(/Task\s*#([a-zA-Z0-9_-]+)/i)
                || resText.match(/["'](?:taskId|task_id|id)["']\s*[:=]\s*["']?([a-zA-Z0-9_-]+)/i);
              taskSeq += 1;
              const resolvedId = idMatch ? idMatch[1] : String(taskSeq);
              taskMap.set(resolvedId, pendingTask);
              summary.checklist = summarizeTodos([...taskMap.values()]);
            }
          }

          const agent = agentMap.get(block.tool_use_id);
          if (agent) {
            const blockText = extractTextContent(block.content);
            const isBackgroundLaunch = blockText.includes("Async agent launched");

            if (isBackgroundLaunch) {
              const backgroundAgentId = extractBackgroundAgentId(block.content);
              if (backgroundAgentId) {
                backgroundAgentMap.set(backgroundAgentId, block.tool_use_id);
              }
            } else {
              agent.status = "completed";
            }
          }

          const taskOutput = parseTaskOutputResult(block.content);
          if (taskOutput?.status === "completed") {
            const toolUseId = backgroundAgentMap.get(taskOutput.taskId);
            const backgroundAgent = toolUseId ? agentMap.get(toolUseId) : null;
            if (backgroundAgent) {
              backgroundAgent.status = "completed";
            }
          }
        }
      }
      if (!isSidechain && entry?.type === "assistant" && entry?.message?.stop_reason === "end_turn" && !reqInterrupted) {
        const refNow = timestamp ?? Date.now();
        const stillRunning = [...agentMap.values()].some((a) => a.status === "running" && refNow - a.startTime < STALE_AGENT_MS);
        if (!stillRunning) {
          reqActive = false;
          sawTurnCompleted = true;
          sawTurnResumed = false;
          if (timestamp != null) turnCompletedTs = timestamp;
          if (reqStartTs != null && timestamp != null) {
            reqCompletedMs = Math.max(0, timestamp - reqStartTs);
          }
        }
      }
    } catch {
      // Skip malformed lines.
    }
  }

  const now = Date.now();
  const runningAgents = [...agentMap.values()].filter(
    (agent) => agent.status === "running" && now - agent.startTime < STALE_AGENT_MS,
  );
  summary.runningAgentCount = runningAgents.length;
  summary.agents = runningAgents;
  if (lastThinkingSeen != null) {
    summary.thinkingActive = now - lastThinkingSeen <= THINKING_RECENCY_MS;
  }

  if (reqStartTs != null) {
    summary.requestStartTimestamp = reqStartTs;
    summary.requestLastTimestamp = reqLastTs ?? reqStartTs;
    summary.requestActive = reqActive;
    summary.requestCompletedDurationMs = reqCompletedMs;
    writeCachedRequest(sessionId, {
      startedAt: reqStartTs,
      lastTs: summary.requestLastTimestamp,
      active: reqActive,
      completedDurationMs: reqCompletedMs,
      completedTs: turnCompletedTs,
    });
  } else {
    const cachedReq = cachedReqAtStart;
    if (cachedReq) {
      const updatedLastTs = lastEventTs ?? cachedReq.lastTs ?? cachedReq.startedAt;
      const resolvedActive = sawTurnCompleted ? false : (sawTurnResumed ? true : Boolean(cachedReq.active));
      const frozenEndTs = sawTurnCompleted ? (turnCompletedTs ?? cachedReq.completedTs ?? updatedLastTs) : updatedLastTs;
      const sameCompletion = !cachedReq.active
        && Number.isFinite(cachedReq.completedDurationMs)
        && (turnCompletedTs == null || (Number.isFinite(cachedReq.completedTs) && turnCompletedTs === cachedReq.completedTs));
      const resolvedCompletedMs = sawTurnCompleted
        ? (reqCompletedMs ?? (sameCompletion
          ? cachedReq.completedDurationMs
          : Math.max(0, frozenEndTs - cachedReq.startedAt)))
        : (sawTurnResumed ? null : (Number.isFinite(cachedReq.completedDurationMs) ? cachedReq.completedDurationMs : null));
      const resolvedCompletedTs = sawTurnCompleted ? frozenEndTs : (sawTurnResumed ? null : (cachedReq.completedTs ?? null));
      summary.requestStartTimestamp = cachedReq.startedAt;
      summary.requestLastTimestamp = sawTurnCompleted ? frozenEndTs : updatedLastTs;
      summary.requestActive = resolvedActive;
      summary.requestCompletedDurationMs = resolvedCompletedMs;
      if (lastEventTs != null || sawTurnCompleted || sawTurnResumed) {
        writeCachedRequest(sessionId, {
          startedAt: cachedReq.startedAt,
          lastTs: summary.requestLastTimestamp,
          active: resolvedActive,
          completedDurationMs: resolvedCompletedMs,
          completedTs: resolvedCompletedTs,
        });
      }
    } else if (sawTurnCompleted && reqCompletedMs != null) {
      summary.requestActive = false;
      summary.requestCompletedDurationMs = reqCompletedMs;
      summary.requestLastTimestamp = turnCompletedTs ?? lastEventTs;
    }
  }

  const speedSamples = [];
  for (const s of assistantSamplesByMsgId.values()) {
    const dtSec = (s.endTs - s.startTs) / 1000;
    if (dtSec >= 0.5 && dtSec <= 600 && s.tokens > 0) {
      speedSamples.push({ tokens: s.tokens, seconds: dtSec });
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

  summary.inFlightJobRuns = [...inFlightJobRunsById.values()];
  if (tailJobIdsOrdered.length > 0) {
    const beforeList = [...summary.jobIds];
    for (const id of tailJobIdsOrdered) {
      summary.jobIds.delete(id);
      summary.jobIds.add(id);
    }
    const afterList = [...summary.jobIds];
    const orderOrContentChanged = beforeList.length !== afterList.length
      || beforeList.some((v, idx) => afterList[idx] !== v);
    const cacheStale = !Number.isFinite(cachedJobsInfo.updatedAt) || (Date.now() - cachedJobsInfo.updatedAt > 3_600_000);
    if (orderOrContentChanged || cacheStale) {
      writeCachedJobs(sessionId, afterList);
    }
  }

  return summary;
}

function formatCallCounts(summary) {
  return `🔧 ${summary.toolCallCount} 🤖 ${summary.agentCallCount} ⚡ ${summary.skillCallCount}`;
}

function formatCostAndLines(costObj) {
  if (!costObj || typeof costObj !== "object") return null;
  const parts = [];
  const usd = Number(costObj.total_cost_usd ?? costObj.total_usd);
  if (Number.isFinite(usd) && usd > 0) {
    parts.push(`${ANSI.green}${usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`}${ANSI.reset}`);
  }
  const added = Number(costObj.total_lines_added) || 0;
  const removed = Number(costObj.total_lines_removed) || 0;
  if (added > 0 || removed > 0) {
    parts.push(`${ANSI.green}+${added}${ANSI.reset}${ANSI.dim}/${ANSI.reset}${ANSI.red}-${removed}${ANSI.reset}`);
  }
  return parts.length > 0 ? parts.join(" ") : null;
}

function formatResetShort(val) {
  const sec = toFiniteNumber(val?.reset_in_seconds);
  const ts = sec !== null && sec > 0
    ? sec
    : (() => {
        const raw = val?.resets_at ?? val?.reset_time;
        const n = toFiniteNumber(raw);
        if (n !== null) {
          const ms = n > 1e12 ? n : n * 1000;
          return ms > Date.now() ? (ms - Date.now()) / 1000 : 0;
        }
        if (typeof raw === "string" && raw.trim()) {
          const parsed = Date.parse(raw);
          return Number.isFinite(parsed) && parsed > Date.now() ? (parsed - Date.now()) / 1000 : 0;
        }
        return 0;
      })();
  if (ts <= 0) return "";
  if (ts < 3600) return `/${Math.max(1, Math.round(ts / 60))}m`;
  if (ts < 86400) return `/${Math.round(ts / 3600)}h`;
  return `/${Math.round(ts / 86400)}d`;
}

function formatRateLimits(rateLimits, quota) {
  if (rateLimits && typeof rateLimits === "object") {
    const parts = [];
    for (const [label, bucket] of [["5h", rateLimits.five_hour], ["7d", rateLimits.seven_day]]) {
      if (!bucket || typeof bucket !== "object") continue;
      const used = toFiniteNumber(bucket.used_percentage);
      if (used === null) continue;
      const rem = Math.max(0, Math.min(100, Math.round(100 - used)));
      const color = rem >= 50 ? ANSI.green : rem >= 20 ? ANSI.yellow : ANSI.red;
      parts.push(`${color}${label}:${rem}%${formatResetShort(bucket)}${ANSI.reset}`);
    }
    if (parts.length > 0) return parts.join(" ");
  }
  if (quota && typeof quota === "object") {
    let fiveHour = null;
    let weekly = null;
    let lowest = null;
    for (const [key, val] of Object.entries(quota)) {
      if (!val || typeof val !== "object" || val.disabled) continue;
      const frac = toFiniteNumber(val.remaining_fraction);
      if (frac === null) continue;
      const pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
      const item = { pct, reset: formatResetShort(val) };
      if (!lowest || pct < lowest.pct) lowest = item;
      const win = typeof val.window === "string" ? val.window.toLowerCase() : "";
      if (win === "5h" || /5h|five[_-]?hour/i.test(key)) {
        if (!fiveHour || pct < fiveHour.pct) fiveHour = item;
      } else if (win === "weekly" || /weekly|7d|seven[_-]?day/i.test(key)) {
        if (!weekly || pct < weekly.pct) weekly = item;
      }
    }
    if (fiveHour || weekly) {
      const parts = [];
      for (const [label, item] of [["5h", fiveHour], ["7d", weekly]]) {
        if (!item) continue;
        const color = item.pct >= 50 ? ANSI.green : item.pct >= 20 ? ANSI.yellow : ANSI.red;
        parts.push(`${color}${label}:${item.pct}%${item.reset}${ANSI.reset}`);
      }
      return parts.join(" ");
    }
    if (lowest) {
      const color = lowest.pct >= 50 ? ANSI.green : lowest.pct >= 20 ? ANSI.yellow : ANSI.red;
      return `${color}Q:${lowest.pct}%${lowest.reset}${ANSI.reset}`;
    }
  }
  return null;
}

function formatPermissionMode(mode) {
  if (!mode) return null;
  const trimmed = String(mode).trim();
  const lower = trimmed.toLowerCase();
  if (!lower || lower === "default") return null;
  if (lower === "plan") return `${ANSI.magenta}plan${ANSI.reset}`;
  if (lower === "bypasspermissions" || lower === "dontask") return `${ANSI.yellow}${trimmed}${ANSI.reset}`;
  if (lower === "acceptedits") return `${ANSI.green}acceptEdits${ANSI.reset}`;
  return `${ANSI.cyan}${trimmed}${ANSI.reset}`;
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
  const raw = readJson(filePath);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const now = Date.now();
  const active = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === "object" && Number(v.blockedUntil) > now) active[k] = v;
  }
  return active;
}

function resolveHudSessionModel(data, stdinCache) {
  return String(
    data?.model?.id
      || data?.model?.display_name
      || stdinCache?.model?.id
      || stdinCache?.model?.display_name
      || ""
  ).trim();
}

function formatReviewGateBackendTag(backend) {
  const b = String(backend || "").trim().toLowerCase();
  if (!b) return "";
  if (b === "orca") return "[Orca]";
  if (b === "sub" || b === "subagent") return "[sub]";
  return `[${b.toUpperCase()}]`;
}

function resolveReviewGateMethodTag(cfg, pickedModel, rawModels) {
  const modelStr = String(pickedModel || "").trim();
  const isCrossAgent = /^(?:antigravity(?:-cli)?|agy|codex(?:-cli)?|omp|dsh|opencode):/i.test(modelStr);
  const validBackends = Array.isArray(cfg?.backends)
    ? cfg.backends.map((b) => String(b || "").trim().toLowerCase()).filter((b) => b === "acp" || b === "orca" || b === "cli")
    : [];
  const hasExplicitNonCli = validBackends.includes("acp") || validBackends.includes("orca");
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
  const lower = modelStr.toLowerCase();
  const isSubAlias = lower === "inherit" || lower === "haiku" || lower === "sonnet" || lower === "opus";
  if (isSubAlias && (!Array.isArray(rawModels) || rawModels.length <= 1)) return "[sub]";
  return "[CLI]";
}

function readReviewGateBadge(data = null, stdinCache = null) {
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const cfg = readJson(join(configDir, "review-gate.json"));
  if (!cfg || typeof cfg !== "object") return null;
  if (cfg.enabled === false) return `${ANSI.dim}RG:off${ANSI.reset}`;
  let rawModels = Array.isArray(cfg.models)
    ? cfg.models.filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim())
    : [];
  if (rawModels.length === 0 && typeof cfg.model === "string" && cfg.model.trim()) {
    rawModels = [cfg.model.trim()];
  }
  if (rawModels.length === 0) return null;
  const cooldowns = readReviewGateCooldowns("claude");
  const available = rawModels.filter((m) => !cooldowns[m]);
  const pickedModel = available.length > 0
    ? available[0]
    : [...rawModels].sort((a, b) => Number(cooldowns[a]?.blockedUntil || 0) - Number(cooldowns[b]?.blockedUntil || 0))[0];
  const lockedCount = rawModels.length - available.length;
  const activeModel = pickedModel === "inherit"
    ? (resolveHudSessionModel(data, stdinCache) || pickedModel)
    : pickedModel;
  const methodTag = resolveReviewGateMethodTag(cfg, pickedModel, rawModels);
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
    const data = readJson(livePath);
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

    const meta = readJson(filePath);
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
  const defaultConfigDir = join(homedir(), ".claude");
  const configDir = process.env.CLAUDE_CONFIG_DIR || defaultConfigDir;
  const isCustomConfigDir =
    normalizePathForComparison(resolve(configDir)) !== normalizePathForComparison(resolve(defaultConfigDir));
  const claudeSettings = readJson(join(configDir, "settings.json"));
  const settingsEnv = claudeSettings?.env && typeof claudeSettings.env === "object" ? claudeSettings.env : {};

  let account = firstNonEmptyString([
    data?.email,
    data?.account?.email,
    data?.user?.email,
  ]);
  let planTier = firstNonEmptyString([data?.plan_tier]);

  if (!account || !planTier) {
    const oauth = isCustomConfigDir
      ? readJson(join(configDir, ".claude.json"))?.oauthAccount
      : (readJson(join(homedir(), ".claude.json"))?.oauthAccount
        || readJson(join(configDir, ".claude.json"))?.oauthAccount);
    if (oauth && typeof oauth === "object") {
      if (!account) {
        account = firstNonEmptyString([
          oauth.emailAddress,
          oauth.email,
          oauth.displayName,
          oauth.organizationName,
        ]);
      }
      if (!planTier) {
        planTier = firstNonEmptyString([oauth.subscriptionType]);
      }
    }
  }

  let host = firstValidHost([
    data?.api_host,
    data?.base_url,
    data?.host,
    process.env.ANTHROPIC_BASE_URL,
    settingsEnv.ANTHROPIC_BASE_URL,
  ]);

  if (!host) {
    const useBedrock = process.env.CLAUDE_CODE_USE_BEDROCK === "1" || settingsEnv.CLAUDE_CODE_USE_BEDROCK === "1";
    const useVertex = process.env.CLAUDE_CODE_USE_VERTEX === "1" || settingsEnv.CLAUDE_CODE_USE_VERTEX === "1";
    if (useBedrock) {
      const region = firstNonEmptyString([process.env.AWS_REGION, settingsEnv.AWS_REGION]);
      host = region ? `bedrock:${region}` : "bedrock";
    } else if (useVertex) {
      const proj = firstNonEmptyString([
        process.env.ANTHROPIC_VERTEX_PROJECT_ID,
        settingsEnv.ANTHROPIC_VERTEX_PROJECT_ID,
        process.env.CLOUD_ML_REGION,
        settingsEnv.CLOUD_ML_REGION,
      ]);
      host = proj ? `vertex:${proj}` : "vertex";
    }
  }

  return { account, planTier, host };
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

function deriveDisplayModel(data, stdinCache) {
  return data?.model?.display_name
    || data?.model?.id
    || stdinCache?.model?.display_name
    || stdinCache?.model?.id
    || null;
}

function deriveWorkspacePath(data, stdinCache) {
  return data?.workspace?.current_dir
    || data?.cwd
    || stdinCache?.workspace?.current_dir
    || stdinCache?.cwd
    || null;
}

function parseFinitePercentage(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string" && !raw.trim()) return null;
  const numeric = Number(raw);
  return Number.isFinite(numeric) ? Math.max(0, Math.min(100, numeric)) : null;
}

function deriveRemainingPercentage(data, stdinCache) {
  const cw = data?.context_window || stdinCache?.context_window;
  if (!cw || typeof cw !== "object") return null;

  const directRemaining = parseFinitePercentage(cw.remaining_percentage);
  if (directRemaining != null) return directRemaining;

  const usedPct = parseFinitePercentage(cw.used_percentage);
  if (usedPct != null) return Math.max(0, Math.min(100, 100 - usedPct));

  const windowSize = Number(cw.context_window_size);
  const cu = cw.current_usage;
  if (Number.isFinite(windowSize) && windowSize > 0 && cu && typeof cu === "object") {
    const sum =
      (Number(cu.input_tokens) || 0) +
      (Number(cu.cache_creation_input_tokens) || 0) +
      (Number(cu.cache_read_input_tokens) || 0);
    if (sum > 0) {
      return Math.max(0, Math.min(100, 100 - (sum / windowSize) * 100));
    }
  }

  return null;
}

function deriveTokenSpeed(data, activeStdinCache, transcriptSummary, sessionId, isIdleOrStopped) {
  const direct = toFiniteNumber(
    data?.speed?.tokens_per_second
    ?? data?.tokens_per_second
    ?? data?.output_tokens_per_second
    ?? data?.context_window?.tokens_per_second
  );
  if (direct != null && direct > 0 && direct <= 5000) return direct;

  const cw = data?.context_window || activeStdinCache?.context_window;
  const cost = data?.cost || activeStdinCache?.cost;
  const totalOut = toFiniteNumber(cw?.total_output_tokens);
  const apiMs = toFiniteNumber(cost?.total_api_duration_ms);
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
  if (!data || typeof data !== "object") return null;

  const cfg = loadHudConfig();
  const directWorkspacePath = data?.workspace?.current_dir || data?.cwd || null;
  const sessionMeta = deriveSessionMeta(directWorkspacePath);
  const stdinCache = sessionMeta.stdinCache;
  const workspacePath = deriveWorkspacePath(data, stdinCache) || process.cwd();

  const resolvedSessionMeta = workspacePath === directWorkspacePath
    ? sessionMeta
    : deriveSessionMeta(workspacePath);
  const activeStdinCache = resolvedSessionMeta.stdinCache;
  const model = deriveDisplayModel(data, activeStdinCache);

  if (!model) {
    return null;
  }

  const remainingPercentage = deriveRemainingPercentage(data, activeStdinCache);
  const contextDetails = deriveContextDetails(data, activeStdinCache);
  const rawTranscriptForRg = String(data?.transcript_path || data?.transcriptPath || "").trim();
  const transcriptBaseForRg = rawTranscriptForRg ? basename(rawTranscriptForRg, extname(rawTranscriptForRg)).trim() : "";
  const isUuidTranscript = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(transcriptBaseForRg);
  const claudeProjectsRoot = normalizePathForCompare(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects"));
  const claudeProjectsPrefix = claudeProjectsRoot.endsWith(sep) ? claudeProjectsRoot : `${claudeProjectsRoot}${sep}`;
  const normRawTranscript = rawTranscriptForRg ? normalizePathForCompare(rawTranscriptForRg) : "";
  const isUnderClaudeProjects = Boolean(validateTranscriptPath(rawTranscriptForRg))
    || (Boolean(normRawTranscript)
      && isNormalizedPathWithin(normRawTranscript, claudeProjectsRoot, claudeProjectsPrefix)
      && /\.jsonl$/i.test(normRawTranscript));
  const isClaudeProjTranscript = isUnderClaudeProjects
    && /^[A-Za-z0-9_-]{4,128}$/.test(transcriptBaseForRg)
    && !["transcript", "conversation", "messages", "history", "session", "session_log", "events", "log", "logs", "rollout"].includes(transcriptBaseForRg.toLowerCase());
  const liveSessionId = String(
    data?.session_id || data?.sessionId || data?.conversation_id || data?.conversationId || (isUuidTranscript || isClaudeProjTranscript ? transcriptBaseForRg : "")
  ).trim() || null;
  const sessionId = liveSessionId || resolvedSessionMeta.sessionId;
  const transcriptSummary = parseTranscriptSummary(
    deriveTranscriptPath(workspacePath, sessionId, activeStdinCache, data),
    liveSessionId,
  );
  const sessionStart = resolvedSessionMeta.sessionStartTimestamp
    || transcriptSummary.sessionStartTimestamp
    || getOrCreateSessionStart(sessionId);
  const sessionDuration = formatSessionDuration(sessionStart);
  const gitInfo = getGitInfo(workspacePath, data);
  const activeMode = cfg.showMode ? deriveActiveModeState(workspacePath, sessionId) : null;
  const skillName = transcriptSummary.lastSkill || deriveSkillName(workspacePath, sessionId);
  const modeBadge = formatPermissionMode(data?.permission_mode) || formatPermissionMode(data?.cycle_mode);
  const costText = cfg.showCost ? formatCostAndLines(data?.cost) : null;
  const rateText = cfg.showQuota ? formatRateLimits(data?.rate_limits, data?.quota) : null;
  const agentStateLower = typeof data?.agent_state === "string" ? data.agent_state.toLowerCase() : "";
  const isIdleOrStopped =
    data?.tool_confirmation_pending === true ||
    agentStateLower === "idle" ||
    agentStateLower === "error" ||
    agentStateLower === "initializing" ||
    agentStateLower === "authenticating" ||
    (!transcriptSummary.requestActive && transcriptSummary.requestCompletedDurationMs != null);
  const speedVal = cfg.showSpeed ? deriveTokenSpeed(data, activeStdinCache, transcriptSummary, sessionId, isIdleOrStopped) : null;
  const speedStr = speedVal != null ? formatTokenSpeed(speedVal) : null;
  const rateWithSpeed = [rateText, speedStr ? `${ANSI.cyan}${speedStr}${ANSI.reset}` : null]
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
    if (payloadIsNewer || (transcriptSummary.requestActive && reqStart != null)) {
      const elapsedMs = Math.max(0, Date.now() - reqStart);
      const dur = formatRequestDuration(elapsedMs);
      const reqColor = elapsedMs >= 300_000 ? ANSI.red : elapsedMs >= 120_000 ? ANSI.yellow : ANSI.cyan;
      requestBadge = `${reqColor}req:${dur}${ANSI.reset}`;
    } else if (transcriptSummary.requestCompletedDurationMs != null) {
      requestBadge = `${ANSI.dim}req:${formatRequestDuration(transcriptSummary.requestCompletedDurationMs)}${ANSI.reset}`;
    } else if (reqStart != null) {
      const endTs = transcriptSummary.requestLastTimestamp ?? reqStart;
      requestBadge = `${ANSI.dim}req:${formatRequestDuration(Math.max(0, endTs - reqStart))}${ANSI.reset}`;
    }
  }
  const rgBadge = cfg.showReviewGate ? readReviewGateBadge(data, activeStdinCache) : null;
  const rgLiveRuns = cfg.showReviewGate ? readReviewGateLiveRuns(workspacePath, "claude-review-gate-live", liveSessionId) : [];
  const runningRgCount = rgLiveRuns.filter((r) => r.status === "running").length;
  const jobMonitorJobs = cfg.showJobs && liveSessionId
    ? readJobMonitorJobs(workspacePath, {
        sessionId: liveSessionId,
        jobIds: transcriptSummary.jobIds,
        inFlightJobRuns: transcriptSummary.inFlightJobRuns,
      })
    : [];
  const runningJobCount = jobMonitorJobs.filter((j) => j._liveStatus === "running").length;
  const stateBadge = formatAgentState(data, runningJobCount > 0 || transcriptSummary.runningAgentCount > 0 || runningRgCount > 0);

  const modelColor = getModelTierColor(model);
  const displayWorkspace = formatWorkspacePath(workspacePath, Number(data?.terminal_width));
  const gitBadge = gitInfo
    ? ` ${ANSI.cyan}(${gitInfo.branch}${gitInfo.dirty ? `${ANSI.yellow}*${ANSI.cyan}` : ""})${ANSI.reset}`
    : "";
  const accountBadges = cfg.showAccount ? formatAccountBadges(resolveAccountInfo(data)) : [];

  const activeModeBadge = activeMode
    ? (() => {
        const iterSuffix = activeMode.iteration != null
          ? ` #${activeMode.iteration}${activeMode.maxIterations != null ? `/${activeMode.maxIterations}` : ""}`
          : "";
        return `${ANSI.bold}${ANSI.magenta}🎯 ${activeMode.mode.toUpperCase()}${iterSuffix}${ANSI.reset}`;
      })()
    : null;

  // Line 1: Identity & Environment (state, model, agent, mode, style/sandbox/vim, account/host, workspace+git)
  const line1Parts = [];
  if (stateBadge) line1Parts.push(stateBadge);
  line1Parts.push(`${ANSI.bold}${modelColor}${model}${ANSI.reset}`);
  if (data?.agent?.name && data.agent.name !== "default") {
    line1Parts.push(`${ANSI.magenta}@${data.agent.name}${ANSI.reset}`);
  }
  if (modeBadge) line1Parts.push(modeBadge);
  if (data?.sandbox?.enabled === true) line1Parts.push(`${ANSI.green}🔒SBX${ANSI.reset}`);
  if (data?.output_style?.name && data.output_style.name !== "default") {
    line1Parts.push(`${ANSI.dim}style:${data.output_style.name}${ANSI.reset}`);
  }
  if (data?.vim?.mode) line1Parts.push(`${ANSI.blue}VIM:${data.vim.mode}${ANSI.reset}`);
  for (const badge of accountBadges) line1Parts.push(badge);
  line1Parts.push(`${ANSI.dim}${displayWorkspace}${ANSI.reset}${gitBadge}`);

  // Line 2: Resources & Timing (context bar, cost+diff, rate limits+speed, session, req)
  const line2Parts = [];
  if (remainingPercentage != null) {
    const used = calculateUsedContext(remainingPercentage);
    writeContextBridge(sessionId, remainingPercentage, used);
    line2Parts.push(formatContext(remainingPercentage, contextDetails));
  }
  if (costText) line2Parts.push(costText);
  if (rateWithSpeed) line2Parts.push(rateWithSpeed);
  if (sessionDuration) line2Parts.push(`${ANSI.cyan}session:${sessionDuration}${ANSI.reset}`);
  if (requestBadge) line2Parts.push(requestBadge);

  // Line 3: Workflow & Activity (OMC mode, review-gate, thinking, skill, checklist, tasks/artifacts/queue, agents, call counts)
  const line3Parts = [];
  if (activeModeBadge) line3Parts.push(activeModeBadge);
  if (rgBadge) line3Parts.push(rgBadge);
  if (transcriptSummary.thinkingActive && !isIdleOrStopped) line3Parts.push(`${ANSI.cyan}thinking${ANSI.reset}`);
  if (skillName) line3Parts.push(`${ANSI.cyan}skill:${skillName}${ANSI.reset}`);

  if (cfg.showChecklist && transcriptSummary.checklist) {
    const { done, total, current } = transcriptSummary.checklist;
    const curLabel = current ? `: ${current}` : "";
    line3Parts.push(`${ANSI.cyan}☑ ${done}/${total}${curLabel}${ANSI.reset}`);
  }

  if (Number(data?.task_count) > 0) line3Parts.push(`${ANSI.yellow}tasks:${data.task_count}${ANSI.reset}`);
  if (runningJobCount > 0) line3Parts.push(`${ANSI.cyan}jobs:${runningJobCount}${ANSI.reset}`);
  if (Number(data?.artifact_count) > 0) line3Parts.push(`${ANSI.dim}📄${data.artifact_count}${ANSI.reset}`);
  if (Number(data?.pending_input_count) > 0) line3Parts.push(`${ANSI.yellow}📥${data.pending_input_count}${ANSI.reset}`);

  if (transcriptSummary.runningAgentCount > 0) {
    line3Parts.push(`${ANSI.cyan}agents:${transcriptSummary.runningAgentCount}${ANSI.reset}`);
  }
  line3Parts.push(`${ANSI.dim}${formatCallCounts(transcriptSummary)}${ANSI.reset}`);

  const sepPipe = ` ${ANSI.dim}│${ANSI.reset} `;
  let header;
  if (cfg.layout === "compact") {
    header = [...line1Parts, ...line2Parts, ...line3Parts].join(sepPipe);
  } else if (cfg.layout === "two-line") {
    const legacyLine1 = [...line1Parts];
    if (activeModeBadge) legacyLine1.push(activeModeBadge);
    if (rgBadge) legacyLine1.push(rgBadge);
    const legacyLine2 = [
      ...line2Parts,
      ...line3Parts.filter((item) => item !== activeModeBadge && item !== rgBadge),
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
  const detailLines = [...renderAgentDetailLines(transcriptSummary.agents), ...jobLines, ...rgLiveLines];
  return detailLines.length > 0 ? `${header}\n${detailLines.join("\n")}` : header;
}

async function fallbackToOmnHud() {
  const home = homedir();
  let pluginCacheDir = null;

  if (process.env.OMC_DEV === "1") {
    const devPaths = [
      join(home, "Workspace/oh-my-claudecode/dist/hud/index.js"),
      join(home, "workspace/oh-my-claudecode/dist/hud/index.js"),
      join(home, "projects/oh-my-claudecode/dist/hud/index.js"),
    ];

    for (const devPath of devPaths) {
      if (existsSync(devPath)) {
        try {
          await import(pathToFileURL(devPath).href);
          return;
        } catch {}
      }
    }
  }

  const configDir = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const pluginCacheBase = join(configDir, "plugins", "cache", "omc", "oh-my-claudecode");

  if (existsSync(pluginCacheBase)) {
    try {
      const versions = readdirSync(pluginCacheBase);
      const builtVersions = versions.filter((version) =>
        existsSync(join(pluginCacheBase, version, "dist/hud/index.js")),
      );

      if (builtVersions.length > 0) {
        const latestVersion = builtVersions
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
          .reverse()[0];
        pluginCacheDir = join(pluginCacheBase, latestVersion);
        await import(pathToFileURL(join(pluginCacheDir, "dist/hud/index.js")).href);
        return;
      }
    } catch {}
  }

  try {
    await import("oh-my-claudecode/dist/hud/index.js");
    return;
  } catch {}

  if (pluginCacheDir && existsSync(pluginCacheDir)) {
    const distDir = join(pluginCacheDir, "dist");
    if (!existsSync(distDir)) {
      console.log(`[OMC HUD] Plugin installed but not built. Run: cd "${pluginCacheDir}" && npm install && npm run build`);
    } else {
      console.log(`[OMC HUD] Plugin dist/ exists but HUD not found. Run: cd "${pluginCacheDir}" && npm run build`);
    }
  } else if (existsSync(pluginCacheBase)) {
    console.log("[OMC HUD] Plugin cache found but no built versions. Run: /oh-my-claudecode:omc-setup");
  } else {
    console.log("[OMC HUD] Plugin not installed. Run: /oh-my-claudecode:omc-setup");
  }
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
      // Fall through to OMC HUD runtime.
    }
  }

  await fallbackToOmnHud();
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
