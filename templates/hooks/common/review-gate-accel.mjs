// Shared lossless acceleration primitives for Review Gate CLI runners:
// 1. Pre-packed context bundle + expanded function-level diffs (--unified=12 -W)
// 2. Round-aware incremental review checkpoints with strict full-review auto-fallback
// 3. Read-only child MCP disable helpers (e.g. Codex per-server enabled=false)
// 4. Deterministic Static -> Semi-Static -> Dynamic prompt layout for prefix caching
// 5. Parallel sharded review planning + cross-cutting synthesis & fail-closed merging
// 6. Sub-second local static pre-checks (syntax, JSON/TOML/YAML, hard-delete, manifests)

import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CHECKPOINT_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_SNAPSHOT_FILE_BYTES = 64 * 1024;
const MAX_TOTAL_SNAPSHOT_BYTES = 512 * 1024;
const MAX_HASH_FILE_BYTES = 16 * 1024 * 1024;
const MAX_PREPACK_FILE_BYTES = 16 * 1024;
const MAX_IMPORT_SCAN_BYTES = 128 * 1024;
const DEFAULT_MAX_BUNDLE_CHARS = 120_000;
const DEFAULT_SHARD_MIN_FILES = 3;
const DEFAULT_SHARD_MIN_BYTES = 25_000;
const DEFAULT_MAX_WORKERS = 3;
const MAX_PARALLEL_WORKERS = 5;
const VALID_PARALLEL_MODES = new Set(['auto', 'shard', 'perspective']);
export const DEFAULT_PARALLEL_CONFIG = Object.freeze({
  enabled: true,
  mode: 'auto',
  maxWorkers: DEFAULT_MAX_WORKERS,
  minFiles: DEFAULT_SHARD_MIN_FILES,
  minBytes: DEFAULT_SHARD_MIN_BYTES,
  synthesis: true
});
export const DEFAULT_MCP_DENY_SERVERS = Object.freeze([
  'cloakbrowser',
  'agy-powertools_external'
]);
export const DEFAULT_MCP_CONFIG = Object.freeze({
  mode: 'readonly',
  allowServers: Object.freeze([]),
  denyServers: DEFAULT_MCP_DENY_SERVERS
});
export const DEFAULT_SESSION_PERSISTENCE = 'none';
const VALID_MCP_MODES = new Set(['readonly', 'off']);
const VALID_SESSION_PERSISTENCE = new Set(['none', 'archive', 'keep']);
const PRECHECK_MAX_FILES = 50;
const PRECHECK_BUDGET_MS = 900;
export const DEFAULT_STALL_TIMEOUT_MS = 120_000;
export const DEFAULT_PROGRESS_STALL_MS = 120_000;
export const DEFAULT_TTFT_TIMEOUT_MS = 120_000;
export const DEFAULT_TOOL_GRACE_MS = 240_000;
export const DEFAULT_TOOL_LOOP_REPEAT = 4;
export const DEFAULT_TOOL_LOOP_WINDOW_MS = 120_000;
export const DEFAULT_WARNING_THRESHOLD_PCT = 70;
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 1_800_000;
export const DEFAULT_SHARD_ATTEMPT_TIMEOUT_MS = 1_800_000;
export const DEFAULT_FALLBACK_RESERVE_RATIO = 0.25;
export const DEFAULT_FALLBACK_RESERVE_FLOOR_MS = 180_000;
export const DEFAULT_FALLBACK_RESERVE_CAP_RATIO = 0.5;
export const MIN_DIFF_CHAR_BUDGET = 8_000;
export const MAX_DIFF_CHAR_BUDGET = 120_000;
export const DEFAULT_DIFF_CHAR_BUDGET = 60_000;
export const DEFAULT_ASSUMED_TOK_PER_SEC = 80;
const SAFE_CODEX_MCP_ID_RE = /^[A-Za-z0-9._-]+$/;

function canonicalizeMcpServerKey(serverName) {
  return String(serverName || '').trim().toLowerCase().replace(/[-_]+/g, '-');
}

const READONLY_MCP_EXACT_TOOLS_BY_SERVER = Object.freeze({
  context7: new Set(['resolve-library-id', 'query-docs']),
  gitnexus: new Set([
    'list_repos', 'query', 'cypher', 'context', 'detect_changes', 'check',
    'impact', 'explain', 'pdg_query', 'route_map', 'tool_map',
    'shape_check', 'api_impact', 'group_list', 'trace'
  ]),
  memorix: new Set([
    'memorix_search', 'memorix_suggest_topic_key', 'memorix_graph_context',
    'memorix_project_context', 'memorix_codegraph_status', 'memorix_context_pack',
    'memorix_search_reasoning', 'memorix_timeline', 'memorix_detail',
    'memorix_session_context'
  ]),
  exa: new Set(['web_search_exa', 'get_code_context_exa']),
  'process-tool': new Set(['proc_search', 'proc_outline', 'proc_slice'])
});

const MEMORIX_KNOWLEDGE_READONLY_ACTIONS = new Set([
  'status', 'claim_list', 'lint', 'workflow_list', 'workflow_select', 'workflow_preview'
]);
const MEMORIX_CONTINUITY_READONLY_ACTIONS = new Set(['show', 'list']);
const MEMORIX_EVIDENCE_READONLY_ACTIONS = new Set(['list', 'get', 'events']);

const MUTATING_MCP_TOKENS = new Set([
  'create', 'write', 'edit', 'update', 'upsert', 'patch', 'delete', 'remove', 'drop', 'destroy',
  'truncate', 'purge', 'clean', 'prune', 'rename', 'move', 'copy', 'assign', 'transition',
  'add', 'append', 'reply', 'post', 'put', 'send', 'publish', 'submit', 'store', 'save',
  'resolve', 'feedback', 'retention', 'handoff', 'transfer', 'sync', 'exec', 'execute', 'run',
  'spawn', 'invoke', 'trigger', 'launch', 'start', 'stop', 'kill', 'cancel', 'restart',
  'click', 'type', 'fill', 'hover', 'drag', 'press', 'upload', 'download', 'navigate',
  'reload', 'solve', 'captcha', 'scrape', 'set', 'clear', 'login', 'eval', 'bash', 'shell',
  'command', 'apply', 'install', 'uninstall', 'enable', 'disable', 'lock', 'unlock', 'manage',
  'grant', 'revoke', 'merge', 'commit', 'push', 'fork', 'branch', 'screenshot', 'pdf',
  'media', 'bulk', 'intercept', 'profile', 'cookies', 'storage'
]);

const READONLY_MCP_TOKENS = new Set([
  'get', 'read', 'list', 'search', 'find', 'fetch', 'lookup', 'inspect',
  'describe', 'show', 'view', 'explain', 'trace', 'status', 'diff', 'history',
  'timeline', 'context', 'detail', 'schema', 'info', 'count', 'grep', 'glob', 'tree',
  'children'
]);

const KNOWN_MCP_SERVERS_PREFIXES = [
  'agy-powertools_external',
  'agy_powertools_external',
  'agy_powertools-external',
  'agy-powertools-external',
  'company-atlassian',
  'company_atlassian',
  'cloakbrowser',
  'gitnexus',
  'context7',
  'memorix',
  'exa',
  'process-tool',
  'process_tool'
];

export function resolveStallTimeoutMs(hardTimeoutMs = 0, env = process.env) {
  for (const key of ['REVIEW_GATE_PROGRESS_STALL_MS', 'REVIEW_GATE_STALL_TIMEOUT_MS']) {
    const raw = env?.[key];
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      const n = Number(String(raw).trim());
      if (Number.isInteger(n) && n === 0) return 0;
      if (Number.isInteger(n) && n > 0) return n;
    }
  }
  if (hardTimeoutMs > 0 && hardTimeoutMs <= DEFAULT_PROGRESS_STALL_MS) {
    return Math.max(1, Math.floor(hardTimeoutMs / 2));
  }
  return DEFAULT_PROGRESS_STALL_MS;
}

export function resolveTtftTimeoutMs(env = process.env) {
  const raw = env?.REVIEW_GATE_TTFT_TIMEOUT_MS;
  if (raw !== undefined && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isInteger(n) && n === 0) return 0;
    if (Number.isInteger(n) && n > 0) return n;
  }
  return DEFAULT_TTFT_TIMEOUT_MS;
}

export function resolveToolGraceMs(stallTimeoutMs = DEFAULT_PROGRESS_STALL_MS, env = process.env) {
  const raw = env?.REVIEW_GATE_TOOL_GRACE_MS;
  if (raw !== undefined && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isInteger(n) && n >= 0) return n;
  }
  if (!(Number(stallTimeoutMs) > 0)) return 0;
  const stall = Number(stallTimeoutMs);
  return Math.max(1, stall * 2);
}

export function resolveToolLoopRepeat(env = process.env) {
  const raw = env?.REVIEW_GATE_TOOL_LOOP_REPEAT;
  if (raw !== undefined && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isInteger(n) && (n === 0 || n >= 2)) return n;
  }
  return DEFAULT_TOOL_LOOP_REPEAT;
}

export function resolveToolLoopWindowMs(env = process.env) {
  const raw = env?.REVIEW_GATE_TOOL_LOOP_WINDOW_MS;
  if (raw !== undefined && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isInteger(n) && n > 0) return n;
  }
  return DEFAULT_TOOL_LOOP_WINDOW_MS;
}

export function resolveWarningThresholdPct(env = process.env) {
  const raw = env?.REVIEW_GATE_WARNING_THRESHOLD_PCT;
  if (raw !== undefined && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isFinite(n) && n > 0 && n < 100) return n;
  }
  return DEFAULT_WARNING_THRESHOLD_PCT;
}

export function readFiniteNumber(raw) {
  if (raw === undefined || raw === null) return NaN;
  if (typeof raw === 'string' && raw.trim() === '') return NaN;
  if (typeof raw !== 'number' && typeof raw !== 'string') return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

export function resolveRunnerBudgetConfig({ cfg = {}, defaultTimeoutMs = 1_810_000, env = process.env } = {}) {
  const envTotal = readFiniteNumber(env?.REVIEW_GATE_TIMEOUT_MS);
  const cfgTimeoutSec = readFiniteNumber(cfg?.timeoutSec);
  const totalTimeoutMs = Number.isInteger(envTotal) && envTotal > 0
    ? envTotal
    : (Number.isFinite(cfgTimeoutSec) && cfgTimeoutSec >= 5 ? Math.floor(cfgTimeoutSec * 1000) : defaultTimeoutMs);
  const envAttempt = readFiniteNumber(env?.REVIEW_GATE_ATTEMPT_TIMEOUT_MS);
  const cfgAttemptSec = readFiniteNumber(cfg?.attemptTimeoutSec);
  const attemptTimeoutMs = Number.isInteger(envAttempt) && envAttempt > 0
    ? envAttempt
    : (Number.isFinite(cfgAttemptSec) && cfgAttemptSec >= 5 ? Math.floor(cfgAttemptSec * 1000) : DEFAULT_ATTEMPT_TIMEOUT_MS);
  const envShardAttempt = readFiniteNumber(env?.REVIEW_GATE_SHARD_ATTEMPT_TIMEOUT_MS);
  const cfgShardSec = readFiniteNumber(cfg?.shardAttemptTimeoutSec);
  const shardAttemptTimeoutMs = Number.isInteger(envShardAttempt) && envShardAttempt > 0
    ? envShardAttempt
    : (Number.isFinite(cfgShardSec) && cfgShardSec >= 5 ? Math.floor(cfgShardSec * 1000) : DEFAULT_SHARD_ATTEMPT_TIMEOUT_MS);
  const envReserve = readFiniteNumber(env?.REVIEW_GATE_FALLBACK_RESERVE_RATIO);
  const cfgReserve = readFiniteNumber(cfg?.fallbackReserveRatio);
  const reserveRatio = Number.isFinite(envReserve) && envReserve >= 0 && envReserve <= 1
    ? envReserve
    : (Number.isFinite(cfgReserve) && cfgReserve >= 0 && cfgReserve <= 1 ? cfgReserve : DEFAULT_FALLBACK_RESERVE_RATIO);
  const envFloor = readFiniteNumber(env?.REVIEW_GATE_FALLBACK_RESERVE_FLOOR_MS);
  const cfgFloor = readFiniteNumber(cfg?.fallbackReserveFloorMs);
  const reserveFloorMs = Number.isFinite(envFloor) && envFloor >= 0
    ? envFloor
    : (Number.isFinite(cfgFloor) && cfgFloor >= 0 ? cfgFloor : DEFAULT_FALLBACK_RESERVE_FLOOR_MS);
  const envMaxBatches = readFiniteNumber(env?.REVIEW_GATE_MAX_BATCHES_PER_RUN);
  const cfgMaxBatches = readFiniteNumber(cfg?.maxBatchesPerRun);
  const maxBatchesPerRun = Number.isInteger(envMaxBatches) && envMaxBatches >= 1
    ? envMaxBatches
    : (Number.isInteger(cfgMaxBatches) && cfgMaxBatches >= 1 ? cfgMaxBatches : 2);
  const envPartialBlocks = readFiniteNumber(env?.REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS);
  const cfgPartialBlocks = readFiniteNumber(cfg?.maxPartialStopBlocks);
  const maxPartialStopBlocks = Number.isInteger(envPartialBlocks) && envPartialBlocks >= 0
    ? envPartialBlocks
    : (Number.isInteger(cfgPartialBlocks) && cfgPartialBlocks >= 0 ? cfgPartialBlocks : 1);
  const envStallSet = [env?.REVIEW_GATE_PROGRESS_STALL_MS, env?.REVIEW_GATE_STALL_TIMEOUT_MS]
    .find((v) => v !== undefined && v !== null && String(v).trim() !== '');
  const cfgStallSec = readFiniteNumber(cfg?.progressStallSec);
  const stallTimeoutMs = envStallSet !== undefined && String(envStallSet).trim() !== ''
    ? resolveStallTimeoutMs(totalTimeoutMs, env)
    : (Number.isFinite(cfgStallSec) && cfgStallSec >= 0 ? Math.floor(cfgStallSec * 1000) : resolveStallTimeoutMs(totalTimeoutMs, env));
  const envTtftSet = env?.REVIEW_GATE_TTFT_TIMEOUT_MS;
  const cfgTtftSec = readFiniteNumber(cfg?.ttftSec);
  const ttftExplicit = (envTtftSet !== undefined && envTtftSet !== null && String(envTtftSet).trim() !== '') || Number.isFinite(cfgTtftSec);
  let ttftTimeoutMs = envTtftSet !== undefined && envTtftSet !== null && String(envTtftSet).trim() !== ''
    ? resolveTtftTimeoutMs(env)
    : (Number.isFinite(cfgTtftSec) && cfgTtftSec >= 0 ? Math.floor(cfgTtftSec * 1000) : resolveTtftTimeoutMs(env));
  if (!ttftExplicit && stallTimeoutMs > 0 && ttftTimeoutMs > stallTimeoutMs) {
    ttftTimeoutMs = stallTimeoutMs;
  }
  const envToolGraceSet = env?.REVIEW_GATE_TOOL_GRACE_MS;
  const cfgToolGraceSec = readFiniteNumber(cfg?.toolGraceSec);
  const toolGraceMs = envToolGraceSet !== undefined && String(envToolGraceSet).trim() !== ''
    ? resolveToolGraceMs(stallTimeoutMs, env)
    : (Number.isFinite(cfgToolGraceSec) && cfgToolGraceSec >= 0 ? Math.floor(cfgToolGraceSec * 1000) : resolveToolGraceMs(stallTimeoutMs, env));
  const envToolLoopSet = env?.REVIEW_GATE_TOOL_LOOP_REPEAT;
  const cfgToolLoopRepeat = readFiniteNumber(cfg?.toolLoopRepeat);
  const toolLoopRepeat = envToolLoopSet !== undefined && String(envToolLoopSet).trim() !== ''
    ? resolveToolLoopRepeat(env)
    : (Number.isInteger(cfgToolLoopRepeat) && (cfgToolLoopRepeat === 0 || cfgToolLoopRepeat >= 2) ? cfgToolLoopRepeat : resolveToolLoopRepeat(env));
  const envLoopWindowSet = env?.REVIEW_GATE_TOOL_LOOP_WINDOW_MS;
  const cfgLoopWindowMs = readFiniteNumber(cfg?.toolLoopWindowMs);
  const toolLoopWindowMs = envLoopWindowSet !== undefined && String(envLoopWindowSet).trim() !== ''
    ? resolveToolLoopWindowMs(env)
    : (Number.isFinite(cfgLoopWindowMs) && cfgLoopWindowMs > 0 ? Math.floor(cfgLoopWindowMs) : resolveToolLoopWindowMs(env));
  const envWarnPctSet = env?.REVIEW_GATE_WARNING_THRESHOLD_PCT;
  const cfgWarnPct = readFiniteNumber(cfg?.warningThresholdPct);
  const warningThresholdPct = envWarnPctSet !== undefined && String(envWarnPctSet).trim() !== ''
    ? resolveWarningThresholdPct(env)
    : (Number.isFinite(cfgWarnPct) && cfgWarnPct > 0 && cfgWarnPct < 100 ? cfgWarnPct : resolveWarningThresholdPct(env));
  const safetyMarginMs = totalTimeoutMs > 2000
    ? Math.min(30_000, Math.max(500, Math.floor(totalTimeoutMs * 0.02)))
    : 0;
  return {
    totalTimeoutMs,
    executionDeadlineMs: Math.max(1, Math.min(totalTimeoutMs, totalTimeoutMs - safetyMarginMs)),
    safetyMarginMs,
    attemptTimeoutMs,
    shardAttemptTimeoutMs,
    stallTimeoutMs,
    ttftTimeoutMs,
    toolGraceMs,
    toolLoopRepeat,
    toolLoopWindowMs,
    warningThresholdPct,
    reserveRatio,
    reserveFloorMs,
    reserveCapRatio: DEFAULT_FALLBACK_RESERVE_CAP_RATIO,
    maxBatchesPerRun,
    maxPartialStopBlocks
  };
}

export function computeFallbackReserveMs(totalBudgetMs = 0, {
  hasFallback = false,
  reserveRatio = DEFAULT_FALLBACK_RESERVE_RATIO,
  reserveFloorMs = DEFAULT_FALLBACK_RESERVE_FLOOR_MS,
  reserveCapRatio = DEFAULT_FALLBACK_RESERVE_CAP_RATIO
} = {}) {
  const total = Number(totalBudgetMs);
  if (!hasFallback || !Number.isFinite(total) || total <= 0) return 0;
  const ratio = Number.isFinite(Number(reserveRatio)) ? Math.max(0, Math.min(1, Number(reserveRatio))) : DEFAULT_FALLBACK_RESERVE_RATIO;
  const floor = Number.isFinite(Number(reserveFloorMs)) ? Math.max(0, Number(reserveFloorMs)) : DEFAULT_FALLBACK_RESERVE_FLOOR_MS;
  const capRatio = Number.isFinite(Number(reserveCapRatio)) ? Math.max(0, Math.min(1, Number(reserveCapRatio))) : DEFAULT_FALLBACK_RESERVE_CAP_RATIO;
  return Math.max(0, Math.min(Math.floor(total * capRatio), Math.max(floor, Math.floor(total * ratio))));
}

export function adaptiveShardingEnabled({ cfg = {}, routeBackends = [] } = {}) {
  if (cfg?.partialCoverage === false) return false;
  return (Array.isArray(routeBackends) ? routeBackends : [])
    .some((b) => String(b || '').trim().toLowerCase() === 'cli');
}

export function resolveDisplayTimeoutSec({ cfg = {}, defaultTimeoutSec = 1800, env = process.env } = {}) {
  const envTotalMs = readFiniteNumber(env?.REVIEW_GATE_TIMEOUT_MS);
  if (Number.isInteger(envTotalMs) && envTotalMs > 0) return Math.round(envTotalMs / 1000);
  const cfgTimeoutSec = readFiniteNumber(cfg?.timeoutSec);
  if (Number.isFinite(cfgTimeoutSec) && cfgTimeoutSec >= 5) return Math.round(cfgTimeoutSec);
  return defaultTimeoutSec;
}

export function hasRunnableBackendAfter(routeBackends = [], backendIdx = -1, { candidateSpec = null, allowUnenforcedOrca = false } = {}) {
  if (!Array.isArray(routeBackends)) return false;
  for (let i = backendIdx + 1; i < routeBackends.length; i++) {
    const backend = String(routeBackends[i] || '').trim().toLowerCase();
    if (!backend) continue;
    if (backend === 'orca' && allowUnenforcedOrca !== true) continue;
    if (backend === 'cli' && candidateSpec?.isCrossAgent) continue;
    return true;
  }
  return false;
}

export function computeAttemptTimeoutMs({
  remainingMs = 0,
  attemptCapMs = DEFAULT_ATTEMPT_TIMEOUT_MS,
  reserveMs = 0,
  minMs = 1000
} = {}) {
  const remaining = Number(remainingMs);
  const cap = Number(attemptCapMs) > 0 ? Number(attemptCapMs) : DEFAULT_ATTEMPT_TIMEOUT_MS;
  const reserve = Math.max(0, Number(reserveMs) || 0);
  const floor = Number(minMs) > 0 ? Number(minMs) : 1;
  const usable = Math.max(0, remaining - reserve);
  return Math.min(cap, Math.max(0, remaining), Math.max(floor, usable));
}

export function createProgressTracker({
  runner = 'default',
  pid = 0,
  model = '',
  backend = '',
  timeoutMs = 0,
  stallTimeoutMs = DEFAULT_PROGRESS_STALL_MS,
  ttftTimeoutMs = DEFAULT_TTFT_TIMEOUT_MS,
  toolGraceMs = -1,
  toolLoopRepeat = DEFAULT_TOOL_LOOP_REPEAT,
  toolLoopWindowMs = DEFAULT_TOOL_LOOP_WINDOW_MS,
  kill = null,
  onStall = null,
  diagnosticPath = '',
  quiet = false,
  waitForReady = false,
  startupGraceMs = undefined,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout
} = {}) {
  const startedAt = now();
  const stallMs = Number(stallTimeoutMs) > 0 ? Number(stallTimeoutMs) : 0;
  const ttftMs = stallMs > 0 && Number(ttftTimeoutMs) > 0 ? Number(ttftTimeoutMs) : 0;
  const graceMs = stallMs > 0
    ? (Number.isFinite(Number(toolGraceMs)) && Number(toolGraceMs) >= 0 ? Number(toolGraceMs) : stallMs * 2)
    : 0;
  const rawLoopRepeat = Number(toolLoopRepeat);
  const loopRepeat = rawLoopRepeat === 0 ? 0 : (rawLoopRepeat >= 2 ? rawLoopRepeat : DEFAULT_TOOL_LOOP_REPEAT);
  const loopWindowMs = Number(toolLoopWindowMs) > 0 ? Number(toolLoopWindowMs) : DEFAULT_TOOL_LOOP_WINDOW_MS;
  let plateauTimer = null;
  let ttftTimer = null;
  let stopped = false;
  let fired = false;
  let firstProgressAt = null;
  let lastProgressAt = startedAt;
  let lastActivity = 'starting';
  let ready = waitForReady !== true;
  const rawStartupGrace = Number(startupGraceMs);
  const startupGrace = Number.isFinite(rawStartupGrace) && rawStartupGrace >= 0
    ? rawStartupGrace
    : (ready || !(Number(timeoutMs) >= 60_000) ? 0 : Math.min(120_000, Math.floor(Number(timeoutMs) * 0.1)));
  const counters = { reads: 0, thinkingChars: 0, thinkingTokens: 0, outputTokens: 0 };
  const activeTools = new Map();
  const signatureTimes = new Map();

  const clearTimers = () => {
    if (plateauTimer !== null) clearTimer(plateauTimer);
    if (ttftTimer !== null) clearTimer(ttftTimer);
    plateauTimer = null;
    ttftTimer = null;
  };

  const fire = (reason, stalledAfterMs, extra = {}) => {
    if (stopped || fired) return;
    fired = true;
    stopped = true;
    clearTimers();
    const diagnosis = {
      reason,
      pid,
      model,
      backend,
      stalledAfterMs,
      timeoutMs,
      elapsedMs: now() - startedAt,
      lastActivity,
      action: 'killed',
      ...extra
    };
    try { if (typeof kill === 'function') kill(); } catch { /* ignore */ }
    recordWatchdogTimeout(runner, diagnosis, { quiet, diagnosticPath });
    try { if (typeof onStall === 'function') onStall(diagnosis); } catch { /* ignore */ }
  };

  const armPlateau = (ms) => {
    if (plateauTimer !== null) clearTimer(plateauTimer);
    plateauTimer = null;
    if (stallMs <= 0 || stopped || fired || !(ms > 0)) return;
    plateauTimer = setTimer(() => {
      if (stopped || fired) return;
      fire(firstProgressAt == null ? 'no_first_progress' : 'no_meaningful_progress', ms);
    }, ms);
    plateauTimer?.unref?.();
  };

  const armTtft = () => {
    if (ttftMs <= 0 || stopped || fired) return;
    ttftTimer = setTimer(() => {
      if (stopped || fired || firstProgressAt != null) return;
      fire('no_first_progress', ttftMs);
    }, ttftMs);
    ttftTimer?.unref?.();
  };

  const markReady = () => {
    if (ready || stopped || fired) return;
    ready = true;
    lastProgressAt = now();
    if (plateauTimer !== null) clearTimer(plateauTimer);
    plateauTimer = null;
    if (stallMs > 0) {
      armPlateau(ttftMs > 0 ? ttftMs : stallMs);
      armTtft();
    }
  };

  const note = (event = {}) => {
    if (stopped || fired) return false;
    if (!ready) markReady();
    const t = now();
    let changed = event.kind === 'text' || event.kind === 'step' || event.kind === 'step_finish';
    let repeatedSig = false;
    if (typeof event.lastActivity === 'string' && event.lastActivity.trim()) {
      lastActivity = event.lastActivity.trim();
    }
    if (event.signature) {
      const sig = String(event.signature).slice(0, 300);
      const colonIdx = sig.indexOf(':');
      const hasArgs = colonIdx >= 0 && sig.slice(colonIdx + 1).trim().length > 0;
      if (event.kind === 'tool_start') activeTools.set(sig, t);
      if (event.kind === 'tool_end') activeTools.delete(sig);
      if (hasArgs) {
        const total = (signatureTimes.get(sig) || []).filter((ts) => t - ts <= loopWindowMs).length + 1;
        const arr = (signatureTimes.get(sig) || []).filter((ts) => t - ts <= loopWindowMs);
        arr.push(t);
        signatureTimes.set(sig, arr);
        if (stallMs > 0 && loopRepeat > 0 && arr.length >= loopRepeat) {
          fire('repeated_tool_loop', t - startedAt, { signature: sig });
          return false;
        }
        if (total === 1) changed = true;
        repeatedSig = total > 1;
      }
    }
    for (const key of ['reads', 'thinkingChars', 'thinkingTokens', 'outputTokens']) {
      const value = Number(event[key]);
      if (Number.isFinite(value) && value > counters[key]) {
        counters[key] = value;
        if (!(key === 'reads' && repeatedSig)) changed = true;
      }
    }
    if (!changed) return false;
    if (firstProgressAt == null) firstProgressAt = t;
    lastProgressAt = t;
    armPlateau(activeTools.size > 0 ? (graceMs > 0 ? graceMs : stallMs) : stallMs);
    return true;
  };

  if (stallMs > 0) {
    if (ready) {
      armPlateau(ttftMs > 0 ? ttftMs : stallMs);
      armTtft();
    } else {
      armPlateau((ttftMs > 0 ? ttftMs : stallMs) + startupGrace);
    }
  }

  return {
    note,
    markReady,
    progress(kind, meta = {}) {
      return note({ ...meta, kind: kind || meta.kind || 'progress' });
    },
    toolStart(signature = '', meta = {}) {
      const sig = String(signature || '').slice(0, 300);
      if (sig) activeTools.set(sig, now());
      const progressed = note({ ...meta, kind: meta.kind || 'tool_start', signature: sig });
      if (!fired && !stopped && sig) armPlateau(graceMs > 0 ? graceMs : stallMs);
      return progressed;
    },
    toolEnd(signature = '') {
      const sig = String(signature || '').slice(0, 300);
      if (sig) activeTools.delete(sig);
      if (!stopped && !fired) armPlateau(activeTools.size > 0 ? (graceMs > 0 ? graceMs : stallMs) : stallMs);
    },
    stop() {
      stopped = true;
      clearTimers();
    },
    snapshot() {
      return {
        startedAt,
        firstProgressAt,
        lastProgressAt,
        lastActivity,
        elapsedMs: now() - startedAt,
        ...counters,
        activeTools: activeTools.size,
        stalledMs: stallMs,
        ttftMs,
        ready
      };
    },
    get fired() { return fired; },
    get ready() { return ready; },
    get firstProgressAt() { return firstProgressAt; },
    get lastProgressAt() { return lastProgressAt; }
  };
}

export function createTimeoutWarningWatcher({
  runner = 'default',
  timeoutMs = 0,
  thresholdPct = DEFAULT_WARNING_THRESHOLD_PCT,
  pid = 0,
  model = '',
  backend = '',
  phase = 'attempt',
  coverageReviewed = undefined,
  coverageTotal = undefined,
  deferredCount = undefined,
  diagnosticPath = '',
  quiet = false,
  onWarning = null,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout
} = {}) {
  const startedAt = now();
  const pct = Number.isFinite(Number(thresholdPct)) && Number(thresholdPct) > 0 && Number(thresholdPct) < 100
    ? Number(thresholdPct)
    : DEFAULT_WARNING_THRESHOLD_PCT;
  const total = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
  const warningMs = total > 0 ? Math.max(1, Math.floor(total * pct / 100)) : 0;
  let stopped = false;
  let fired = false;
  let timer = null;

  const fire = () => {
    if (stopped || fired) return null;
    fired = true;
    const diagnosis = {
      reason: `warning_${pct}`,
      action: 'warning',
      warningPct: pct,
      phase,
      pid,
      model,
      backend,
      timeoutMs: total,
      elapsedMs: now() - startedAt,
      lastActivity: `approaching timeout (${pct}%)`,
      ...(coverageReviewed !== undefined && Number.isFinite(Number(coverageReviewed)) ? { coverageReviewed: Number(coverageReviewed) } : {}),
      ...(coverageTotal !== undefined && Number.isFinite(Number(coverageTotal)) ? { coverageTotal: Number(coverageTotal) } : {}),
      ...(deferredCount !== undefined && Number.isFinite(Number(deferredCount)) ? { deferredCount: Number(deferredCount) } : {})
    };
    const event = recordWatchdogWarning(runner, diagnosis, { quiet, thresholdPct: pct, diagnosticPath });
    try { if (typeof onWarning === 'function') onWarning(event, diagnosis); } catch { /* ignore */ }
    return event;
  };

  if (warningMs > 0) {
    timer = setTimer(fire, warningMs);
    timer?.unref?.();
  }

  return {
    fire,
    stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
    get fired() { return fired; },
    get warningMs() { return warningMs; }
  };
}

function parsePositiveIntEnv(raw, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < min) return fallback;
  return Math.min(max, n);
}

export function rankChangedFilesByPriority({
  changedFiles = [],
  fileWeights = null,
  snapshots = null,
  userRequest = '',
  taskNotes = '',
  generatedFileRe = null,
  priorityFiles = []
} = {}) {
  const riskRe = /(?:^|\/)(?:core|manifest|templates\/hooks|scripts|\.github)(?:\/|$)|(?:auth|security|secret|permission|credential|token|config|policy|hook)/i;
  const goalText = `${userRequest || ''}\n${taskNotes || ''}`.toLowerCase();
  const goalTokens = [...new Set((goalText.match(/[a-z0-9_./-]{4,}/g) || []).filter((t) => !['this', 'that', 'with', 'from', 'have', 'will', 'should', 'when', 'then', 'true', 'false', 'null', 'undefined'].includes(t)))].slice(0, 80);
  const prioritySet = new Set((priorityFiles || []).map((f) => String(f).replace(/\\/g, '/')).filter(Boolean));
  const list = [...new Set((changedFiles || []).map((f) => String(f).replace(/\\/g, '/')).filter(Boolean))]
    .filter((f) => !(generatedFileRe && generatedFileRe.test(f)));
  const weightOf = (f) => {
    const w = fileWeights && typeof fileWeights === 'object' ? Number(fileWeights[f]) : 0;
    if (Number.isFinite(w) && w > 0) return w;
    const snap = snapshots && typeof snapshots === 'object' ? snapshots[f] : null;
    if (snap && typeof snap === 'object') {
      const sw = Number(snap.bytes) || Number(snap.size) || (Number(snap.lines) ? Number(snap.lines) * 40 : 0);
      if (sw > 0) return sw;
    }
    return 1;
  };
  const scored = list.map((file) => {
    const lower = file.toLowerCase();
    let score = prioritySet.has(file) ? 200 : 0;
    if (riskRe.test(lower)) score += 60;
    for (const tok of goalTokens) {
      if (lower.includes(tok)) score += 25;
    }
    score += Math.min(30, Math.log2(1 + weightOf(file)) * 3);
    return { file, weight: weightOf(file), score };
  });
  scored.sort((a, b) => (b.score - a.score) || a.file.localeCompare(b.file));
  return scored;
}

export function computeAdaptiveDiffCharBudget({
  attemptBudgetMs = DEFAULT_ATTEMPT_TIMEOUT_MS,
  shardAttemptTimeoutMs = 0,
  observedTokPerSec = 0,
  fixedOverheadChars = 0,
  prepackChars = 0,
  env = process.env
} = {}) {
  const override = Number(env?.REVIEW_GATE_SHARD_MAX_CHARS);
  const fixed = Math.max(0, Number(fixedOverheadChars) || 0) + Math.max(0, Number(prepackChars) || 0);
  const positiveBudgets = [Number(attemptBudgetMs), Number(shardAttemptTimeoutMs)]
    .filter((n) => Number.isFinite(n) && n > 0);
  const budgetMs = positiveBudgets.length > 0 ? Math.min(...positiveBudgets) : DEFAULT_ATTEMPT_TIMEOUT_MS;
  const envTok = Number(env?.REVIEW_GATE_OBSERVED_TOK_PER_SEC);
  const tokPerSec = Number(observedTokPerSec) > 0
    ? Number(observedTokPerSec)
    : (Number.isFinite(envTok) && envTok > 0 ? envTok : DEFAULT_ASSUMED_TOK_PER_SEC);
  const promptTokenBudget = Math.max(1000, (budgetMs / 1000) * 0.5 * tokPerSec);
  const computed = Math.floor(promptTokenBudget * 4 - fixed);
  const clamped = Math.max(MIN_DIFF_CHAR_BUDGET, Math.min(MAX_DIFF_CHAR_BUDGET, computed));
  if (Number.isInteger(override) && override >= MIN_DIFF_CHAR_BUDGET) {
    return Math.min(MAX_DIFF_CHAR_BUDGET * 4, override);
  }
  return clamped;
}

export function computeAdaptivePrepackBudget({
  attemptBudgetMs = DEFAULT_ATTEMPT_TIMEOUT_MS,
  fixedOverheadChars = 0,
  observedTokPerSec = 0,
  env = process.env
} = {}) {
  const diffBudget = computeAdaptiveDiffCharBudget({ attemptBudgetMs, observedTokPerSec, fixedOverheadChars, prepackChars: 0, env });
  return Math.max(4_000, Math.min(30_000, Math.floor(diffBudget * 0.25)));
}

function parseHunkRange(headerLine) {
  const m = String(headerLine || '').match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
  if (!m) return null;
  const start = Number(m[3]) || 1;
  const count = m[4] === undefined ? 1 : Number(m[4]);
  return { startLine: Math.max(1, start), endLine: Math.max(1, start + Math.max(0, count) - 1, start) };
}

function hunkSliceRange(headerLine, sliceLines, startNewLine = null) {
  const base = parseHunkRange(headerLine);
  let line = Number.isFinite(Number(startNewLine)) && Number(startNewLine) > 0
    ? Number(startNewLine)
    : (base ? base.startLine : 1);
  let first = null;
  let last = null;
  for (const l of sliceLines) {
    if (l.startsWith('@@')) continue;
    if (l.startsWith('+') || l.startsWith(' ')) {
      if (first === null) first = line;
      last = line;
      line += 1;
    } else if (l.startsWith('-')) {
      const anchor = base ? Math.min(line, base.endLine) : line;
      if (first === null) first = anchor;
      if (last === null) last = anchor;
    }
  }
  if (first === null) first = line;
  if (last === null) last = first;
  return { startLine: Math.max(1, first), endLine: Math.max(first, last) };
}

export function splitUnifiedDiffByHunks(diffText, maxChars = DEFAULT_DIFF_CHAR_BUDGET, { maxParts = 0 } = {}) {
  const text = String(diffText || '').replace(/\r\n/g, '\n');
  const limit = Math.max(2000, Number(maxChars) || DEFAULT_DIFF_CHAR_BUDGET);
  if (!text.trim()) return [];
  const lines = text.split('\n');
  const headerLines = [];
  const hunkBlocks = [];
  let current = null;
  for (const line of lines) {
    if (line.startsWith('@@')) {
      if (current) hunkBlocks.push(current);
      current = { header: line, lines: [line] };
      continue;
    }
    if (current) current.lines.push(line);
    else headerLines.push(line);
  }
  if (current) hunkBlocks.push(current);
  const headerChars = headerLines.length > 0 ? headerLines.join('\n').length + 1 : 0;
  const chunks = [];
  let group = null;
  const flush = () => {
    if (group && group.lines.length > 0) {
      chunks.push({ chars: headerChars + group.lines.join('\n').length + 1, ranges: group.ranges });
    }
    group = null;
  };
  const appendBlock = (block) => {
    const blockChars = block.lines.join('\n').length + 1;
    if (blockChars + headerChars <= limit) {
      if (!group) group = { lines: [], ranges: [] };
      if (group.lines.length > 0 && group.lines.join('\n').length + 1 + blockChars + headerChars > limit) flush();
      if (!group) group = { lines: [], ranges: [] };
      group.lines.push(...block.lines);
      const range = parseHunkRange(block.header) || hunkSliceRange('', block.lines.slice(1));
      group.ranges.push(range);
      return;
    }
    flush();
    const body = block.lines.slice(1);
    const baseRange = parseHunkRange(block.header);
    let newLineCursor = baseRange ? baseRange.startLine : 1;
    let idx = 0;
    while (idx < body.length) {
      const sliceStartNew = newLineCursor;
      const slice = [];
      let sliceChars = block.header.length + 1;
      while (idx < body.length) {
        const ln = body[idx];
        if (slice.length > 0 && headerChars + sliceChars + ln.length + 1 > limit) break;
        slice.push(ln);
        sliceChars += ln.length + 1;
        if (ln.startsWith('+') || ln.startsWith(' ')) newLineCursor += 1;
        idx += 1;
      }
      if (slice.length === 0) {
        slice.push(body[idx]);
        if (body[idx].startsWith('+') || body[idx].startsWith(' ')) newLineCursor += 1;
        idx += 1;
      }
      chunks.push({
        chars: headerChars + block.header.length + 1 + slice.join('\n').length + 1,
        ranges: [{ ...hunkSliceRange(block.header, slice, sliceStartNew), hunkIndex: hunkBlocks.indexOf(block), first: idx - slice.length, after: idx }]
      });
    }
  };
  if (hunkBlocks.length === 0) {
    if (text.trim()) chunks.push({ chars: text.length + 1, ranges: [] });
  } else {
    for (const b of hunkBlocks) appendBlock(b);
  }
  flush();
  const partsLimit = Number.isInteger(maxParts) && maxParts > 0 ? maxParts : 0;
  if (partsLimit > 0 && chunks.length > partsLimit) {
    const groups = [];
    let cur = { chars: 0, ranges: [] };
    for (const c of chunks) {
      const cChars = Math.max(0, Number(c.chars) || 0);
      if (cur.chars > 0 && cur.chars + cChars > limit) {
        groups.push(cur);
        cur = { chars: 0, ranges: [] };
      }
      cur.chars += cChars;
      cur.ranges.push(...(c.ranges || []));
    }
    if (cur.chars > 0 || cur.ranges.length > 0) groups.push(cur);
    return groups;
  }
  return chunks;
}

export function packFilesByAdaptiveBudget({
  rankedFiles = [],
  diffCharBudget = DEFAULT_DIFF_CHAR_BUDGET,
  maxWorkers = DEFAULT_MAX_WORKERS,
  fileDiffs = null,
  snapshots = null,
  maxParts = 8
} = {}) {
  const budget = Math.max(MIN_DIFF_CHAR_BUDGET, Number(diffCharBudget) || DEFAULT_DIFF_CHAR_BUDGET);
  const shards = [];
  let current = { files: [], weight: 0 };
  const flushCurrent = () => {
    if (current.files.length === 0) return;
    shards.push({
      id: `shard-${shards.length + 1}`,
      label: `budget shard ${shards.length + 1} (${current.files.length} files, ~${Math.round(current.weight)} chars)`,
      files: current.files,
      focus: null,
      weight: current.weight
    });
    current = { files: [], weight: 0 };
  };
  const pushSplitFile = (file, weight) => {
    const diffText = fileDiffs && typeof fileDiffs === 'object'
      ? (fileDiffs[file] ?? fileDiffs[file.replace(/\\/g, '/')])
      : '';
    const snap = snapshots && typeof snapshots === 'object'
      ? (snapshots[file] || snapshots[file.replace(/\\/g, '/')])
      : null;
    const snapLines = Number(snap?.lines) || 0;
    const partCap = Math.max(2, Number(maxParts) || 8);
    let chunks = typeof diffText === 'string' && diffText.trim()
      ? splitUnifiedDiffByHunks(diffText, budget, { maxParts: partCap })
      : [];
    if (chunks.length === 0) {
      const partCount = Math.min(partCap, Math.max(2, Math.ceil(weight / budget)));
      const per = weight / partCount;
      for (let i = 0; i < partCount; i++) {
        const range = snapLines > 0
          ? {
              startLine: Math.floor((snapLines * i) / partCount) + 1,
              endLine: Math.max(Math.floor((snapLines * i) / partCount) + 1, Math.floor((snapLines * (i + 1)) / partCount))
            }
          : null;
        chunks.push({ chars: per, ranges: range ? [range] : [] });
      }
    }
    const total = chunks.length;
    chunks.forEach((chunk, idx) => {
      const ranges = Array.isArray(chunk.ranges)
        ? chunk.ranges.filter((r) => r && Number.isFinite(Number(r.startLine)))
        : [];
      const rangeLabel = ranges.length === 1
        ? ` lines ${ranges[0].startLine}-${ranges[0].endLine}`
        : (ranges.length > 1 ? ` hunks ${ranges.map((r) => `${r.startLine}-${r.endLine}`).join(', ').slice(0, 80)}` : '');
      const partSuffix = total > 1 ? ` (part ${idx + 1}/${total}${rangeLabel})` : '';
      shards.push({
        id: `shard-${shards.length + 1}`,
        label: `${file}${partSuffix}`,
        files: [file],
        focus: null,
        weight: Math.max(1, Math.round(Number(chunk.chars) || 0)),
        ...(total > 1 ? { filePart: { file, part: idx + 1, total } } : {}),
        ...(ranges.length > 0 ? { hunkRanges: ranges.map((r) => ({ ...r, file })) } : {})
      });
    });
  };
  for (const entry of rankedFiles) {
    const file = typeof entry === 'string' ? entry : entry.file;
    const weight = typeof entry === 'object' ? Math.max(1, Number(entry.weight) || 1) : 1;
    if (!file) continue;
    if (weight > budget) {
      flushCurrent();
      pushSplitFile(file, weight);
      continue;
    }
    if (current.files.length > 0 && current.weight + weight > budget) flushCurrent();
    current.files.push(file);
    current.weight += weight;
  }
  flushCurrent();
  return shards;
}

function unquoteGitQuotedPath(raw) {
  const s = String(raw || '').trim();
  if (!s.startsWith('"')) return s;
  const chars = [...s];
  const bytes = [];
  const pushBytes = (text) => {
    for (const b of Buffer.from(text, 'utf8')) bytes.push(b);
  };
  for (let i = 1; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '"') return Buffer.from(bytes).toString('utf8');
    if (ch !== '\\') {
      pushBytes(ch);
      continue;
    }
    const next = chars[++i];
    if (next === undefined) break;
    if (next === 'n') bytes.push(10);
    else if (next === 't') bytes.push(9);
    else if (next === 'r') bytes.push(13);
    else if (next === '"' || next === '\\') bytes.push(next.charCodeAt(0));
    else if (/[0-7]/.test(next)) {
      let oct = next;
      for (let j = 0; j < 2 && i + 1 < chars.length && /[0-7]/.test(chars[i + 1]); j++) oct += chars[++i];
      bytes.push(parseInt(oct, 8));
    } else {
      pushBytes(next);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function normalizeDiffPath(raw) {
  let p = String(raw || '').trim();
  if (!p) return '';
  if (p.startsWith('"')) p = unquoteGitQuotedPath(p);
  p = p.replace(/\\/g, '/');
  p = p.replace(/^\.\//, '');
  return p;
}

function parseFileHeaderDiffPath(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (!s.startsWith('"')) {
    const tab = s.indexOf('\t');
    if (tab !== -1) s = s.slice(0, tab).trim();
  }
  let p = s.startsWith('"') ? unquoteGitQuotedPath(s) : s;
  p = p.replace(/\\/g, '/');
  if (p === '/dev/null') return '';
  if (p.startsWith('a/') || p.startsWith('b/')) p = p.slice(2);
  return p;
}

function parseDiffGitHeaderPaths(line) {
  const rest = String(line || '').replace(/^diff --git\s+/, '');
  const tokens = [];
  let i = 0;
  while (i < rest.length && tokens.length < 2) {
    while (i < rest.length && rest[i] === ' ') i += 1;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let j = i + 1;
      let escaped = false;
      for (; j < rest.length; j++) {
        if (escaped) { escaped = false; continue; }
        if (rest[j] === '\\') { escaped = true; continue; }
        if (rest[j] === '"') break;
      }
      tokens.push(unquoteGitQuotedPath(rest.slice(i, j + 1)));
      i = j + 1;
      continue;
    }
    if (tokens.length === 0) {
      const sep = rest.indexOf(' b/', i);
      if (sep !== -1) {
        tokens.push(rest.slice(i, sep));
        i = sep + 1;
        continue;
      }
    }
    const sp = rest.indexOf(' ', i);
    if (sp === -1) {
      tokens.push(rest.slice(i));
      i = rest.length;
    } else {
      tokens.push(rest.slice(i, sp));
      i = sp + 1;
    }
  }
  return tokens;
}

function extractDiffSectionPath(sectionLines) {
  let gitHeaderLine = '';
  let oldPath = '';
  let newPath = '';
  for (const line of sectionLines) {
    if (!gitHeaderLine && line.startsWith('diff --git ')) gitHeaderLine = line;
    if (line.startsWith('@@')) break;
    if (line.startsWith('+++ ')) {
      const p = parseFileHeaderDiffPath(line.slice(4));
      if (p) newPath = p;
    } else if (line.startsWith('--- ')) {
      const p = parseFileHeaderDiffPath(line.slice(4));
      if (p) oldPath = p;
    }
  }
  if (newPath) return newPath;
  if (oldPath) return oldPath;
  if (gitHeaderLine) {
    const tokens = parseDiffGitHeaderPaths(gitHeaderLine);
    return (tokens[1] || tokens[0] || '').replace(/^[ab]\//, '');
  }
  return '';
}

export function extractFileDiffMap(rawDiffText) {
  const text = String(rawDiffText || '').replace(/\r\n/g, '\n');
  if (!text.trim()) return {};
  const lines = text.split('\n');
  const starts = [];
  const labels = [];
  let label = '';
  for (let i = 0; i < lines.length; i++) {
    const repo = lines[i].match(/^=== GIT DIFF \((.+)\) ===$/);
    if (repo) label = repo[1];
    if (lines[i].startsWith('diff --git ')) {
      starts.push(i);
      labels.push(label);
    }
  }
  const map = Object.create(null);
  for (let idx = 0; idx < starts.length; idx++) {
    const start = starts[idx];
    const nextStart = idx + 1 < starts.length ? starts[idx + 1] : lines.length;
    const sectionLines = lines.slice(start, nextStart);
    let end = sectionLines.length;
    while (end > 0 && (sectionLines[end - 1] === '' || /^=== GIT DIFF \(.+\) ===$/.test(sectionLines[end - 1]))) end -= 1;
    const trimmedLines = sectionLines.slice(0, end);
    const rawPath = extractDiffSectionPath(trimmedLines);
    const rel = normalizeDiffPath(rawPath);
    if (!rel) continue;
    const normPath = labels[idx] ? `${labels[idx]}/${rel}` : rel;
    if (!normPath) continue;
    const sectionText = trimmedLines.join('\n');
    map[normPath] = map[normPath] ? `${map[normPath]}\n${sectionText}` : sectionText;
  }
  return map;
}

function diffPathsMatch(a, b) {
  const na = normalizeDiffPath(a);
  const nb = normalizeDiffPath(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  return na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`);
}

function findMatchingDiffKey(map, targetFile) {
  const keys = Object.keys(map || {});
  if (keys.length === 0) return null;
  const normTarget = normalizeDiffPath(targetFile);
  const exact = keys.find((k) => normalizeDiffPath(k) === normTarget);
  if (exact) return exact;
  const suffix = keys.find((k) => diffPathsMatch(k, normTarget));
  return suffix || null;
}

function parseUnifiedHunkHeader(line) {
  const m = String(line || '').match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
  if (!m) return null;
  return {
    oldStart: Number(m[1]),
    oldCount: m[2] === undefined ? 1 : Number(m[2]),
    newStart: Number(m[3]),
    newCount: m[4] === undefined ? 1 : Number(m[4])
  };
}

function filterUnifiedDiffSectionByRanges(sectionText, ranges) {
  const lines = String(sectionText || '').split(/\r?\n/);
  const normalizedRanges = (ranges || [])
    .map((r) => ({
      hunkIndex: r.hunkIndex, first: r.first, after: r.after,
      s: Math.min(Number(r.startLine), Number(r.endLine ?? r.startLine)),
      e: Math.max(Number(r.startLine), Number(r.endLine ?? r.startLine))
    }))
    .filter((r) => Number.isFinite(r.s) && Number.isFinite(r.e));
  let hunkIndex = -1;
  const inRanges = (n, offset) => normalizedRanges.some((r) => r.hunkIndex == null
    ? n >= r.s && n <= r.e
    : r.hunkIndex === hunkIndex && offset >= r.first && offset < r.after);
  const out = [];
  let matchedHunk = false;
  let sawHunk = false;
  let hunk = null;
  const flushHunk = () => {
    if (hunk && hunk.kept.length > 0) {
      const header = hunk.keptBodyLines < hunk.bodyLines
        ? `@@ -${hunk.oldStart ?? hunk.oldAnchor ?? hunk.parsed?.oldStart ?? 1},${hunk.oldCount} +${hunk.newStart ?? hunk.newAnchor ?? hunk.parsed?.newStart ?? 1},${hunk.newCount} @@`
        : hunk.header;
      out.push(header, ...hunk.kept);
      matchedHunk = true;
    }
    hunk = null;
  };
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flushHunk();
      hunk = null;
      out.push(line);
      continue;
    }
    if (line.startsWith('@@')) {
      flushHunk();
      sawHunk = true;
      hunkIndex += 1;
      const parsed = parseUnifiedHunkHeader(line);
      hunk = {
        header: line,
        parsed,
        kept: [],
        oldLine: parsed ? parsed.oldStart : 1,
        newLine: parsed ? parsed.newStart : 1,
        oldStart: null,
        oldCount: 0,
        newStart: null,
        newCount: 0,
        oldAnchor: null,
        newAnchor: null,
        bodyLines: 0,
        keptBodyLines: 0,
        lastKept: false
      };
      continue;
    }
    if (!hunk) {
      out.push(line);
      continue;
    }
    if (line.startsWith('\\')) {
      if (hunk.lastKept) hunk.kept.push(line);
      continue;
    }
    hunk.bodyLines += 1;
    // Ranges from splitUnifiedDiffByHunks are new-side coordinates; deleted lines
    // sit at the current new-side cursor position without advancing it.
    const isPlus = line.startsWith('+');
    const isMinus = line.startsWith('-');
    const end = hunk.parsed ? hunk.parsed.newStart + Math.max(0, hunk.parsed.newCount - 1) : hunk.newLine;
    const keep = inRanges(isMinus ? Math.max(1, Math.min(end, hunk.newLine)) : hunk.newLine, hunk.bodyLines - 1);
    if (keep) {
      hunk.keptBodyLines += 1;
      if (isPlus) {
        if (hunk.newStart == null) hunk.newStart = hunk.newLine;
        if (hunk.oldAnchor == null) hunk.oldAnchor = hunk.oldLine;
        hunk.newCount += 1;
      } else if (isMinus) {
        if (hunk.oldStart == null) hunk.oldStart = hunk.oldLine;
        if (hunk.newAnchor == null) hunk.newAnchor = hunk.newLine;
        hunk.oldCount += 1;
      } else {
        if (hunk.oldStart == null) hunk.oldStart = hunk.oldLine;
        if (hunk.newStart == null) hunk.newStart = hunk.newLine;
        hunk.oldCount += 1;
        hunk.newCount += 1;
      }
      hunk.kept.push(line);
    }
    hunk.lastKept = keep;
    if (isPlus) hunk.newLine += 1;
    else if (isMinus) hunk.oldLine += 1;
    else {
      hunk.oldLine += 1;
      hunk.newLine += 1;
    }
  }
  flushHunk();
  if (!sawHunk) {
    return { text: out.join('\n').trimEnd(), matchedHunk: true };
  }
  if (!matchedHunk) {
    return { text: '', matchedHunk: false };
  }
  return { text: out.join('\n').trimEnd(), matchedHunk };
}

function sliceContentLinesByRanges(text, ranges) {
  const lines = String(text || '').split(/\r?\n/);
  const wanted = new Set();
  for (const r of ranges || []) {
    const s = Math.max(1, Math.floor(Number(r.startLine) || 1));
    const e = Math.max(s, Math.floor(Number(r.endLine ?? r.startLine) || s));
    for (let i = s; i <= Math.min(lines.length, e); i++) wanted.add(i);
  }
  return [...wanted].sort((a, b) => a - b).map((n) => lines[n - 1]).join('\n');
}

const TEXT_SECTION_HEADER_RE = /^=== .* ===\s*$/;
function extractFileContentHeaderPath(headerLine) {
  const m = String(headerLine || '').match(/^=== (?:FILE(?: \(diff fallback\)| \(no git diff\))?|NEW FILE \(untracked\)): (.+?) ===$/);
  return m ? m[1].trim() : '';
}

function splitTopLevelTextBlocks(text) {
  const lines = String(text || '').split('\n');
  const blocks = [];
  let current = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const startsHeader = i > 0 && TEXT_SECTION_HEADER_RE.test(line) && lines[i - 1] === '';
    if (startsHeader && current.length > 0) {
      blocks.push(current);
      current = [];
    }
    current.push(line);
  }
  if (current.length > 0) blocks.push(current);
  return blocks.map((block) => {
    let headerIdx = -1;
    for (let i = 0; i < block.length; i++) {
      if (TEXT_SECTION_HEADER_RE.test(block[i])) { headerIdx = i; break; }
      if (block[i].trim() !== '') break;
    }
    if (headerIdx === -1) {
      return { hasHeader: false, rawLines: block, replacement: undefined };
    }
    const preamble = block.slice(0, headerIdx);
    const header = block[headerIdx];
    const rest = block.slice(headerIdx + 1);
    let end = rest.length;
    const trailing = [];
    while (end > 0 && rest[end - 1] === '') {
      trailing.unshift(rest[end - 1]);
      end -= 1;
    }
    return {
      hasHeader: true,
      preamble,
      header,
      bodyLines: rest.slice(0, end),
      trailing,
      replacement: undefined
    };
  });
}

function renderTextBlocks(blocks) {
  return blocks.map((block) => {
    if (!block.hasHeader) {
      if (block.replacement !== undefined) return String(block.replacement);
      return block.rawLines.join('\n');
    }
    const out = [...block.preamble, block.header];
    if (block.replacement !== undefined) {
      if (block.replacement !== '') out.push(...String(block.replacement).split('\n'));
    } else {
      out.push(...block.bodyLines);
    }
    out.push(...block.trailing);
    return out.join('\n');
  }).join('\n');
}

export function restrictChangesToShard(changes, shard) {
  if (!changes || typeof changes !== 'object') return changes;
  const hasPart = Boolean(shard && typeof shard === 'object' && (shard.filePart || (Array.isArray(shard.hunkRanges) && shard.hunkRanges.length > 0)));
  if (!hasPart) return changes;
  const shardFiles = Array.isArray(shard.files) ? shard.files.filter(Boolean) : [];
  const targetFile = normalizeDiffPath(shard.filePart?.file || shardFiles[0] || '');
  if (!targetFile) return changes;
  let ranges = (Array.isArray(shard.hunkRanges) ? shard.hunkRanges : [])
    .filter((r) => r && Number.isFinite(Number(r.startLine)) && (!r.file || diffPathsMatch(r.file, targetFile)))
    .map((r) => ({
      ...r,
      startLine: Math.min(Number(r.startLine), Number(r.endLine ?? r.startLine)),
      endLine: Math.max(Number(r.startLine), Number(r.endLine ?? r.startLine))
    }));
  if (ranges.length === 0 && shard.filePart) {
    const total = Number(shard.filePart.total) || 0;
    const part = Number(shard.filePart.part) || 0;
    const mapEntry = changes.changedFileMap && typeof changes.changedFileMap === 'object'
      ? (changes.changedFileMap[targetFile] || changes.changedFileMap[shardFiles[0]] || Object.entries(changes.changedFileMap).find(([k]) => diffPathsMatch(k, targetFile))?.[1])
      : null;
    if (total > 1 && part >= 1 && mapEntry?.abs) {
      try {
        const lineCount = fs.readFileSync(mapEntry.abs, 'utf8').split(/\r?\n/).length;
        const startLine = Math.floor((lineCount * (part - 1)) / total) + 1;
        const endLine = Math.max(startLine, Math.floor((lineCount * part) / total));
        ranges = [{ startLine, endLine }];
      } catch { /* no content fallback */ }
    }
  }
  const restrictedBase = {
    ...changes,
    partial: true,
    truncated: false,
    patchPath: null,
    patchCapped: false
  };
  if (ranges.length === 0) return restrictedBase;

  const oldRawDiffText = String(changes.rawDiffText || '');
  const multiRepo = changes.multiRepo === true;
  const targetRepoLabel = multiRepo && targetFile.includes('/') ? targetFile.slice(0, targetFile.indexOf('/')) : '';
  const targetBlockRel = targetRepoLabel ? targetFile.slice(targetRepoLabel.length + 1) : targetFile;
  const rawDiffMap = extractFileDiffMap(oldRawDiffText);
  const initialKey = multiRepo ? (Object.hasOwn(rawDiffMap, targetFile) ? targetFile : null) : findMatchingDiffKey(rawDiffMap, targetFile);
  const initialOldSection = initialKey ? rawDiffMap[initialKey] : null;
  const initialFiltered = initialOldSection
    ? filterUnifiedDiffSectionByRanges(initialOldSection, ranges)
    : null;
  let filteredDiffSection = initialFiltered?.matchedHunk ? initialFiltered.text : null;
  let rawDiffTextOut = filteredDiffSection || '';
  let matchedDiffAny = false;
  let contentReplaced = false;
  let contentFallbackNeeded = Boolean(initialOldSection && filteredDiffSection === null);

  const blocks = splitTopLevelTextBlocks(changes.text);
  for (const block of blocks) {
    if (!block.hasHeader) continue;
    const header = String(block.header || '');
    if (/^=== GIT DIFF\b/.test(header) && !/^=== GIT DIFF STAT/.test(header)) {
      const body = block.bodyLines.join('\n');
      if (!body.trim()) continue;
      if (targetRepoLabel) {
        const headerLabelMatch = header.match(/^=== GIT DIFF \(([^)]+)\) ===\s*$/);
        const headerLabel = headerLabelMatch ? headerLabelMatch[1].trim() : '';
        if (headerLabel !== targetRepoLabel) {
          block.replacement = '';
          continue;
        }
      }
      const blockHasTarget = (initialOldSection && body.includes(initialOldSection))
        || body.replace(/\\/g, '/').includes(multiRepo ? targetBlockRel : targetFile);
      if (!blockHasTarget) continue;
      let newBody;
      if (initialOldSection) {
        if (filteredDiffSection !== null) {
          newBody = body.includes(initialOldSection)
            ? body.replace(initialOldSection, () => filteredDiffSection)
            : filteredDiffSection;
          rawDiffTextOut = filteredDiffSection;
          matchedDiffAny = true;
        } else {
          newBody = '';
        }
      } else {
        const bodyMap = extractFileDiffMap(body);
        const bodyKey = findMatchingDiffKey(bodyMap, multiRepo ? targetBlockRel : targetFile);
        if (bodyKey) {
          const filtered = filterUnifiedDiffSectionByRanges(bodyMap[bodyKey], ranges);
          if (filtered.matchedHunk) {
            newBody = body.includes(bodyMap[bodyKey])
              ? body.replace(bodyMap[bodyKey], () => filtered.text)
              : filtered.text;
            filteredDiffSection = filtered.text;
            rawDiffTextOut = filtered.text;
            matchedDiffAny = true;
          } else {
            newBody = '';
          }
        }
      }
      if (newBody !== undefined) block.replacement = newBody;
      continue;
    }
    const contentTypePath = extractFileContentHeaderPath(header);
    if (contentTypePath && diffPathsMatch(contentTypePath, targetFile)) {
      const contentLines = block.bodyLines;
      const content = contentLines.join('\n');
      const contentTruncated = (changes.truncated && block === blocks.at(-1)) || contentLines.some((line) => /^\.\.\. \[(?:truncated; file size \d+ bytes|file content truncated; inspect the full file directly|diff truncated; read the full patch file for the complete diff)\]$/.test(String(line).trim()));
      if (contentTruncated) {
        contentFallbackNeeded = true;
        continue;
      }
      const sliced = sliceContentLinesByRanges(content, ranges);
      if (sliced) {
        const label = ranges.map((r) => `${r.startLine}-${r.endLine}`).join(', ');
        block.header = `=== FILE (shard lines ${label}): ${contentTypePath} ===`;
        block.replacement = sliced;
        contentReplaced = true;
      }
    }
  }

  let newText = renderTextBlocks(blocks);
  if (!matchedDiffAny && !contentReplaced) {
    if (filteredDiffSection !== null) {
      newText = filteredDiffSection;
      rawDiffTextOut = filteredDiffSection;
      matchedDiffAny = true;
    } else if (!initialOldSection && newText.trim().startsWith('diff --git')) {
      const textMap = extractFileDiffMap(newText);
      const textKey = findMatchingDiffKey(textMap, targetFile);
      if (textKey) {
        const filtered = filterUnifiedDiffSectionByRanges(textMap[textKey], ranges);
        if (filtered.matchedHunk) {
          newText = newText.replace(textMap[textKey], () => filtered.text);
          rawDiffTextOut = filtered.text;
          matchedDiffAny = true;
        }
      }
    } else if (changes.changedFiles && changes.changedFiles.length === 1 && !newText.includes('diff --git') && !newText.includes('\n=== ') && !newText.trimStart().startsWith('=== ')) {
      newText = sliceContentLinesByRanges(newText, ranges);
      contentReplaced = true;
    }
  }
  if (!matchedDiffAny && !contentReplaced) {
    const mapEntry = changes.changedFileMap && typeof changes.changedFileMap === 'object'
      ? (changes.changedFileMap[targetFile] || changes.changedFileMap[shardFiles[0]]
        || Object.entries(changes.changedFileMap).find(([k]) => diffPathsMatch(k, targetFile))?.[1])
      : null;
    if (!initialOldSection && mapEntry?.abs) {
      try {
        const fileText = fs.readFileSync(mapEntry.abs, 'utf8');
        const sliced = sliceContentLinesByRanges(fileText, ranges);
        const lineCount = fileText.split(/\r?\n/).length;
        if (sliced && ranges.every((r) => r.endLine <= lineCount)) {
          const label = ranges.map((r) => `${r.startLine}-${r.endLine}`).join(', ');
          newText = `=== FILE (shard lines ${label}) ===\n${sliced}`;
          contentReplaced = true;
        }
      } catch { /* no content fallback */ }
    }
  }

  return {
    ...restrictedBase,
    ...(contentFallbackNeeded && !contentReplaced && !matchedDiffAny ? { truncated: true, incompleteRange: true } : {}),
    rawDiffText: matchedDiffAny ? rawDiffTextOut : '',
    text: newText
  };
}

export function applyCoverageToVerdict(parsedText, { reviewedFiles = [], deferredFiles = [], totalFiles = 0 } = {}) {
  const deferred = [...new Set((deferredFiles || []).map((f) => String(f).replace(/\\/g, '/')).filter(Boolean))];
  if (deferred.length === 0) return { text: parsedText, partial: false, verdict: null };
  const reviewed = [...new Set((reviewedFiles || []).map((f) => String(f).replace(/\\/g, '/')).filter(Boolean))];
  const total = Number(totalFiles) > 0 ? Number(totalFiles) : Math.max(reviewed.length + deferred.length, 1);
  const line = `PARTIAL — reviewed ${reviewed.length}/${total}; deferred: ${deferred.join(', ')}`;
  const original = String(parsedText || '').trim();
  const existing = parsePartialCoverage(original);
  const remainder = original
    .split(/\r?\n/)
    .filter((l) => !/^`?OK\s*(?:—|--|-)\s*no issues`?[.!]?$/i.test(l.trim()))
    .filter((l) => !/\bPARTIAL\s*[—–-]\s*reviewed\s+\d+\/\d+;\s*deferred:/i.test(l))
    .join('\n')
    .trim();
  if (existing && existing.line === line) {
    return { text: original, partial: true, verdict: line };
  }
  return {
    text: remainder ? `${line}\n\n${remainder}` : line,
    partial: true,
    verdict: line
  };
}

export function isPartialCoverageVerdict(text) {
  return /\bPARTIAL\s*[—–-]\s*reviewed\s+\d+\/\d+;\s*deferred:/i.test(String(text || ''));
}

export function parsePartialCoverage(text) {
  const lines = String(text || '').split(/\r?\n/);
  let m = null;
  for (const line of lines) {
    const trimmed = line.trim().replace(/^`+|`+$/g, '');
    if (!trimmed) continue;
    const hit = trimmed.match(/^PARTIAL\s*[—–-]\s*reviewed\s+(\d+)\/(\d+);\s*deferred:\s*([^\n]*)/i);
    if (hit) m = hit;
  }
  if (!m) return null;
  const rawDeferred = m[3].split(',').map((s) => s.trim()).filter(Boolean);
  const deferred = rawDeferred.filter((s) => !/^(?:none|n\/a|-|—|null)$/i.test(s));
  if (deferred.length === 0) return null;
  return {
    reviewed: Number(m[1]),
    total: Number(m[2]),
    deferred,
    line: `PARTIAL — reviewed ${m[1]}/${m[2]}; deferred: ${deferred.join(', ')}`
  };
}

export function buildPriorPartialFindingsBlock(priorCkpt) {
  if (!Array.isArray(priorCkpt?.coverage?.deferredFiles) || priorCkpt.coverage.deferredFiles.length === 0) return '';
  const raw = String(priorCkpt?.findings || '').trim();
  const remainder = raw
    .split(/\r?\n/)
    .filter((line) => !/\bPARTIAL\s*[—–-]\s*reviewed\s+\d+\/\d+;\s*deferred:/i.test(line))
    .filter((line) => !/^`?OK\s*(?:—|--|-)\s*no issues`?[.!]?$/i.test(line.trim()))
    .join('\n')
    .trim();
  const deferred = [...new Set(priorCkpt.coverage.deferredFiles.map((f) => String(f).replace(/\\/g, '/')).filter(Boolean))];
  if (!remainder) {
    return deferred.length > 0 ? `Prior partial review deferred files: ${deferred.join(', ')}` : '';
  }
  const verdictLabel = String(priorCkpt?.verdict || 'unknown')
    .replace(/`?PARTIAL\s*[—–-]\s*reviewed\s+\d+\/\d+;\s*deferred:[^\n]*/ig, '')
    .replace(/`?OK\s*(?:—|--|-)\s*no issues`?[.!]?/ig, '')
    .trim() || 'partial';
  return [
    `=== PRIOR PARTIAL ROUND FINDINGS (verdict: ${verdictLabel.slice(0, 200)}) ===`,
    remainder,
    'Verify every prior finding above is resolved before returning `OK — no issues`.'
  ].join('\n');
}

export function buildPartialStopGuidance(coverage = {}, { incomplete = false } = {}) {
  const reviewed = Number(coverage.reviewed) || 0;
  const total = Number(coverage.total) || 0;
  const deferred = (Array.isArray(coverage.deferred) ? coverage.deferred : []).filter(Boolean);
  const deferredText = deferred.join(', ') || 'unknown';
  const line = `reviewed ${reviewed}/${total} files; deferred: ${deferredText}`;
  if (incomplete) {
    return `[Review Gate] INCOMPLETE — ${line}. Review chưa phủ hết toàn bộ file thay đổi; main agent PHẢI báo rõ cho người dùng phần chưa được review (không được tuyên bố đã review xong toàn bộ).`;
  }
  return `[Review Gate] Review chưa phủ hết file thay đổi (PARTIAL — ${line}). Bạn PHẢI chạy review bổ sung cho các file deferred (${deferredText}) rồi mới dừng; KHÔNG được coi PARTIAL là \`OK — no issues\`.`;
}

function partialStopStatePath({ runner = 'review-gate', sessionKey = '', stateDir = '' } = {}) {
  const key = crypto.createHash('sha1').update(`${runner}|${sessionKey || 'default'}`).digest('hex').slice(0, 16);
  const dir = stateDir ? stateDir : getReviewGateCacheDir();
  return path.join(dir, `review-gate-partial-stop-${key}.json`);
}

export function evaluatePartialStop({
  text = '',
  runner = 'review-gate',
  sessionKey = '',
  maxBlocks = 1,
  env = process.env,
  stateDir = '',
  reviewKey = ''
} = {}) {
  const coverage = parsePartialCoverage(text);
  if (!coverage) return { coverage: null, action: 'none' };
  const envLimit = readFiniteNumber(env?.REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS);
  const cfgLimit = readFiniteNumber(maxBlocks);
  const limit = Number.isInteger(envLimit) && envLimit >= 0
    ? envLimit
    : (Number.isInteger(cfgLimit) && cfgLimit >= 0 ? cfgLimit : 1);
  if (limit <= 0) {
    return { coverage, action: 'failopen', count: 0, limit, reason: buildPartialStopGuidance(coverage, { incomplete: true }) };
  }
  const statePath = partialStopStatePath({ runner, sessionKey, stateDir });
  let count = 0;
  try {
    if (isOwnedRegularFile(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (parsed && Number.isInteger(parsed.count) && parsed.count >= 0) count = parsed.count;
    }
  } catch {}
  const nextCount = count + 1;
  if (nextCount <= limit) {
    const wrote = writeModelCooldownsAtomic(statePath, {
      count: nextCount,
      runner,
      updatedAt: Date.now(),
      text: coverage.line,
      reviewKey
    });
    if (!wrote) {
      return { coverage, action: 'failopen', count: 0, limit, reason: buildPartialStopGuidance(coverage, { incomplete: true }) };
    }
    return { coverage, action: 'block', count: nextCount, limit, reason: buildPartialStopGuidance(coverage) };
  }
  return { coverage, action: 'failopen', count: limit, limit, reason: buildPartialStopGuidance(coverage, { incomplete: true }) };
}

export function getStoredPartialStopText({ runner = 'review-gate', sessionKey = '', stateDir = '', reviewKey = '' } = {}) {
  try {
    const statePath = partialStopStatePath({ runner, sessionKey, stateDir });
    if (!isOwnedRegularFile(statePath)) return '';
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!parsed || !Number.isInteger(parsed.count) || parsed.count <= 0 || (reviewKey && parsed.reviewKey !== reviewKey)) return '';
    return typeof parsed.text === 'string' ? parsed.text : '';
  } catch {
    return '';
  }
}

export function clearPartialStopState({ runner = 'review-gate', sessionKey = '', stateDir = '' } = {}) {
  const statePath = partialStopStatePath({ runner, sessionKey, stateDir });
  if (!fs.existsSync(statePath)) return;
  writeModelCooldownsAtomic(statePath, { count: 0, runner, updatedAt: Date.now(), text: '' });
}

const SHARED_CONTRACT_RE = /^(?:manifest\/|core\/lib\/|schema\/|templates\/common\/|package\.json|tsconfig.*\.json)/i;
const GENERATED_OR_LOCK_RE = /(?:^|[/\\])(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.lock|Cargo\.lock|poetry\.lock|Gemfile\.lock|go\.sum)$|\.(?:min\.(?:js|css)|map|snap|svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|pdf|zip|exe|dll|bin)$/i;
const SECRET_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.?credentials(?:\.[^/]*)?|[^/]*credentials[^/]*\.(?:json|ya?ml|toml|ini|txt|env)|[^/]*\.(?:pem|key|p12|pfx|kdbx)|\.npmrc|\.pypirc|\.netrc|id_(?:rsa|ed25519|ecdsa))$/i;
const HARD_DELETE_LINE_RE = /\b(?:fs\.(?:rmSync|unlinkSync|rmdirSync)|rmSync|unlinkSync|Remove-Item)\b|\brm\s+-[a-z]*[rf]/i;

const WIN_TRASH_FILE_PS = [
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  'foreach ($p in @($env:REVIEW_GATE_TRASH_PATHS | ConvertFrom-Json)) {',
  '  if ($p) { try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin) } catch {} }',
  '}'
].join('; ');

function trashFileSafe(filePath) {
  if (!filePath) return;
  try {
    if (!fs.lstatSync(filePath).isFile()) return;
  } catch {
    return;
  }
  if (process.platform === 'win32') {
    try {
      spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_TRASH_FILE_PS], {
        encoding: 'utf8',
        timeout: 5000,
        env: { ...process.env, REVIEW_GATE_TRASH_PATHS: JSON.stringify([filePath]) },
        stdio: ['ignore', 'ignore', 'ignore'],
        windowsHide: true
      });
    } catch {}
    return;
  }
  if (process.platform === 'darwin') {
    const trashDir = path.join(os.homedir(), '.Trash');
    try {
      fs.mkdirSync(trashDir, { recursive: true });
      fs.renameSync(filePath, path.join(trashDir, `${path.basename(filePath)}.${Date.now()}`));
    } catch {}
    return;
  }
  for (const [cmd, args] of [['gio', ['trash', filePath]], ['trash-put', [filePath]]]) {
    try {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'ignore', 'ignore'] });
      if (r.status === 0) return;
    } catch {}
  }
  const xdgTrashFiles = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Trash', 'files');
  try {
    fs.mkdirSync(xdgTrashFiles, { recursive: true });
    fs.renameSync(filePath, path.join(xdgTrashFiles, `${path.basename(filePath)}.${Date.now()}`));
  } catch {}
}

function trashFilesSafe(filePaths = []) {
  const valid = [];
  for (const fp of filePaths) {
    if (!fp) continue;
    try {
      if (fs.lstatSync(fp).isFile()) valid.push(fp);
    } catch {}
  }
  if (valid.length === 0) return;
  if (process.platform === 'win32') {
    for (let i = 0; i < valid.length; i += 20) {
      try {
        spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_TRASH_FILE_PS], {
          encoding: 'utf8',
          timeout: 5000,
          env: { ...process.env, REVIEW_GATE_TRASH_PATHS: JSON.stringify(valid.slice(i, i + 20)) },
          stdio: ['ignore', 'ignore', 'ignore'],
          windowsHide: true
        });
      } catch {}
    }
    return;
  }
  for (const fp of valid) trashFileSafe(fp);
}

function getDefaultCheckpointRoot() {
  if (process.platform === 'win32') {
    const base = (process.env.LOCALAPPDATA || '').trim() || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'review-gate', 'checkpoints');
  }
  const base = (process.env.XDG_CACHE_HOME || '').trim() || path.join(os.homedir(), '.cache');
  return path.join(base, 'review-gate', 'checkpoints');
}

function isOwnedDir(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

function isOwnedRegularFile(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

function ensurePrivateCheckpointDir(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }
  return isOwnedDir(dirPath);
}

function writeAtomicFile(filePath, body) {
  const dir = path.dirname(filePath);
  if (!ensurePrivateCheckpointDir(dir)) return false;
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch {
    return false;
  }
  let targetSafe = true;
  try {
    fs.lstatSync(filePath);
    targetSafe = isOwnedRegularFile(filePath);
  } catch (err) {
    if (err?.code !== 'ENOENT') targetSafe = false;
  }
  if (!targetSafe) {
    try { fs.writeFileSync(tmpPath, '', { encoding: 'utf8', mode: 0o600 }); } catch {}
    trashFileSafe(tmpPath);
    return false;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return true;
    } catch (err) {
      if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < 2) {
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15); } catch {}
        continue;
      }
      break;
    }
  }
  try { fs.writeFileSync(tmpPath, '', { encoding: 'utf8', mode: 0o600 }); } catch {}
  let directOk = false;
  if (process.platform === 'win32') {
    try {
      const st = fs.lstatSync(filePath);
      if (st.isFile() && !st.isSymbolicLink()) {
        fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o600 });
        directOk = true;
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        try {
          fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
          directOk = true;
        } catch {}
      }
    }
  }
  trashFileSafe(tmpPath);
  return directOk;
}

function normalizePathKey(p) {
  const resolved = path.resolve(String(p || '.'));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function readSmallTextFile(absPath, maxBytes = MAX_PREPACK_FILE_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(absPath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(st.size);
    const bytesRead = st.size > 0 ? fs.readSync(fd, buf, 0, st.size, 0) : 0;
    const probeLen = Math.min(bytesRead, 1024);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) return null;
    }
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function formatNumberedLines(text) {
  const lines = String(text || '').split(/\r?\n/);
  return lines.map((line, i) => `${i + 1}: ${line}`).join('\n');
}

// ---------------------------------------------------------------- Pillar 6: Local Static Pre-checks
function checkTomlBasic(text) {
  const seenTables = new Set();
  const lines = String(text || '').split(/\r?\n/);
  let inMultilineQuote = ''; // '"""' | "'''" | ''
  let arrayDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!inMultilineQuote && arrayDepth === 0) {
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('[')) {
        // Strip trailing inline comment outside quotes when checking header
        let headerPart = '';
        let quote = '';
        let escaped = false;
        for (let k = 0; k < trimmed.length; k++) {
          const ch = trimmed[k];
          if (quote) {
            headerPart += ch;
            if (escaped) {
              escaped = false;
            } else if (quote === '"' && ch === '\\') {
              escaped = true;
            } else if (ch === quote) {
              quote = '';
            }
          } else {
            if (ch === '#') break;
            if (ch === '"' || ch === "'") quote = ch;
            headerPart += ch;
          }
        }
        const cleanHeader = headerPart.trim();
        const m = cleanHeader.match(/^(\[\[?)([\s\S]+?)(\]\]?)$/);
        if (!m || m[1].length !== m[3].length) return `Line ${i + 1}: malformed TOML table header`;
        const normalizeTomlTableName = (raw) => {
          let out = '';
          let q = '';
          let esc = false;
          for (const ch of raw) {
            if (q) {
              out += ch;
              if (esc) esc = false;
              else if (q === '"' && ch === '\\') esc = true;
              else if (ch === q) q = '';
            } else if (ch === '"' || ch === "'") {
              q = ch;
              out += ch;
            } else if (!/\s/.test(ch)) {
              out += ch;
            }
          }
          return out;
        };
        const norm = normalizeTomlTableName(m[2]);
        if (m[1] === '[[') {
          const prefix = `${norm}.`;
          for (const tbl of [...seenTables]) {
            if (tbl.startsWith(prefix)) seenTables.delete(tbl);
          }
        } else {
          if (seenTables.has(norm)) return `Line ${i + 1}: duplicate TOML table [${norm}]`;
          seenTables.add(norm);
        }
        continue;
      }
    }

    // Scan characters to track multi-line strings and multi-line array depth
    let inSingleLineQuote = '';
    let escaped = false;
    for (let j = 0; j < rawLine.length; j++) {
      const ch = rawLine[j];
      if (inMultilineQuote) {
        if (inMultilineQuote === '"""') {
          if (escaped) {
            escaped = false;
            continue;
          }
          if (ch === '\\') {
            escaped = true;
            continue;
          }
          if (rawLine.startsWith('"""', j)) {
            inMultilineQuote = '';
            j += 2;
          }
        } else if (rawLine.startsWith("'''", j)) {
          inMultilineQuote = '';
          j += 2;
        }
        continue;
      }
      if (inSingleLineQuote) {
        if (escaped) {
          escaped = false;
        } else if (inSingleLineQuote === '"' && ch === '\\') {
          escaped = true;
        } else if (ch === inSingleLineQuote) {
          inSingleLineQuote = '';
        }
        continue;
      }
      if (ch === '#') break;
      if (rawLine.startsWith('"""', j)) {
        inMultilineQuote = '"""';
        j += 2;
        continue;
      }
      if (rawLine.startsWith("'''", j)) {
        inMultilineQuote = "'''";
        j += 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inSingleLineQuote = ch;
        continue;
      }
      if (ch === '[') arrayDepth += 1;
      else if (ch === ']' && arrayDepth > 0) arrayDepth -= 1;
    }
  }
  return null;
}

function checkYamlBasic(text) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/^\t/.test(lines[i])) return `Line ${i + 1}: leading hard tab in YAML`;
  }
  return null;
}

function checkManifestTemplatesExist(rootDir) {
  const agentsPath = path.join(rootDir, 'manifest', 'agents.json');
  if (!fs.existsSync(agentsPath)) return [];
  const missing = [];
  try {
    const agentsDoc = JSON.parse(fs.readFileSync(agentsPath, 'utf8'));
    for (const agent of agentsDoc.agents || []) {
      for (const cfg of agent.configs || []) {
        if (cfg.template && !fs.existsSync(path.join(rootDir, 'templates', cfg.template))) {
          missing.push(`${agent.id}: missing templates/${cfg.template}`);
        }
      }
      for (const hook of agent.hooks || []) {
        if (hook.template && !fs.existsSync(path.join(rootDir, 'templates', hook.template))) {
          missing.push(`${agent.id}: missing templates/${hook.template}`);
        }
      }
    }
  } catch {}
  return missing;
}

function resolveFileEntry(relOrAbs, baseDir, fileMap = null) {
  const key = String(relOrAbs || '').replace(/\\/g, '/');
  const mapped = fileMap?.[key] || fileMap?.[relOrAbs];
  if (mapped && mapped.abs) {
    return {
      abs: mapped.abs,
      rel: String(mapped.rel || key).replace(/\\/g, '/'),
      gitRoot: mapped.gitRoot || baseDir,
      display: key
    };
  }
  const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(baseDir, relOrAbs);
  const rel = path.relative(baseDir, abs).replace(/\\/g, '/');
  return { abs, rel, gitRoot: baseDir, display: key || rel };
}

export function runLocalStaticPrechecks({ cwd = process.cwd(), gitRoot = null, files = [], fileMap = null, diffText = '' } = {}) {
  const start = Date.now();
  const baseDir = gitRoot || cwd;
  const failures = [];
  const warnings = [];
  let checkedCount = 0;

  const inMemoryFirst = [];
  const spawnChecks = [];
  for (const relOrAbs of (files || []).slice(0, PRECHECK_MAX_FILES)) {
    const ext = path.extname(String(relOrAbs || '')).toLowerCase();
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') spawnChecks.push(relOrAbs);
    else inMemoryFirst.push(relOrAbs);
  }

  for (const relOrAbs of [...inMemoryFirst, ...spawnChecks]) {
    if (Date.now() - start > PRECHECK_BUDGET_MS) {
      warnings.push('Pre-check time budget reached; remaining files skipped');
      break;
    }
    const entry = resolveFileEntry(relOrAbs, baseDir, fileMap);
    const abs = entry.abs;
    const rel = entry.display || entry.rel;
    if (GENERATED_OR_LOCK_RE.test(rel) || !fs.existsSync(abs)) continue;
    try {
      if (!fs.statSync(abs).isFile()) continue;
    } catch {
      continue;
    }
    const ext = path.extname(abs).toLowerCase();
    checkedCount += 1;

    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      try {
        execFileSync(process.execPath, ['--check', abs], {
          encoding: 'utf8',
          timeout: 1500,
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true
        });
      } catch (err) {
        const msg = String(err?.stderr || err?.message || 'Syntax error').trim().split(/\r?\n/).slice(0, 3).join(' | ');
        failures.push(`${rel}: JS syntax check failed (${msg})`);
      }
    } else if (ext === '.json') {
      try {
        JSON.parse(fs.readFileSync(abs, 'utf8'));
      } catch (err) {
        failures.push(`${rel}: Invalid JSON (${err?.message || 'parse error'})`);
      }
    } else if (ext === '.toml') {
      const txt = readSmallTextFile(abs, 256 * 1024);
      if (txt !== null) {
        const err = checkTomlBasic(txt);
        if (err) failures.push(`${rel}: ${err}`);
      }
    } else if (ext === '.yml' || ext === '.yaml') {
      const txt = readSmallTextFile(abs, 256 * 1024);
      if (txt !== null) {
        const err = checkYamlBasic(txt);
        if (err) warnings.push(`${rel}: ${err}`);
      }
    }
  }

  if (diffText) {
    let curFile = '';
    for (const line of String(diffText).split(/\r?\n/)) {
      if (line.startsWith('+++ b/')) {
        curFile = line.slice(6).trim();
        continue;
      }
      if (!line.startsWith('+') || line.startsWith('+++')) continue;
      if (/(?:^|\/)tests?\//i.test(curFile)) continue;
      const body = line.slice(1).trim();
      if (!body || body.startsWith('//') || body.startsWith('#')) continue;
      if (HARD_DELETE_LINE_RE.test(body)) {
        warnings.push(`${curFile || 'diff'}: [PRE-CHECK WARN] Hard-delete pattern detected (${body.slice(0, 80)})`);
      }
    }
  }

  const touchedManifest = (files || []).some((f) => /(?:^|[/\\])manifest[/\\][^/\\]+\.json$/i.test(String(f)));
  if (touchedManifest) {
    for (const m of checkManifestTemplatesExist(baseDir)) {
      failures.push(`manifest/agents.json: ${m}`);
    }
  }

  const elapsedMs = Date.now() - start;
  const lines = [`Checked ${checkedCount} file(s) in ${elapsedMs}ms.`];
  if (failures.length === 0 && warnings.length === 0) {
    lines.push('All static pre-checks passed (0 syntax/JSON/manifest errors).');
  } else {
    for (const f of failures) lines.push(`- [FAIL] ${f}`);
    for (const w of warnings) lines.push(`- [WARN] ${w}`);
  }
  return {
    elapsedMs,
    checkedCount,
    failures,
    warnings,
    summaryText: lines.join('\n')
  };
}

// ---------------------------------------------------------------- Pillar 1: Pre-packed Context + Expanded Diff
export function collectExpandedDiff({ runGit, canonicalGitRoot, hasHead, diffPathArgs, maxInlineChars = 250_000 }) {
  const runDiffArgs = (extraFlags) => {
    if (hasHead) {
      return runGit(['diff', 'HEAD', ...extraFlags, ...diffPathArgs], canonicalGitRoot);
    }
    const staged = runGit(['diff', '--cached', ...extraFlags, ...diffPathArgs], canonicalGitRoot);
    const unstaged = runGit(['diff', ...extraFlags, ...diffPathArgs], canonicalGitRoot);
    const parts = [staged?.trim(), unstaged?.trim()].filter(Boolean);
    if (staged === null || unstaged === null) {
      return { partial: true, text: parts.length > 0 ? parts.join('\n') : null };
    }
    return { partial: false, text: parts.join('\n') };
  };

  let usedFlags = ['--unified=12', '-W'];
  let partial = false;
  let diffText = null;
  for (const flags of [['--unified=12', '-W'], ['--unified=12'], ['--unified=3']]) {
    const res = runDiffArgs(flags);
    const nextPartial = (typeof res === 'object' && res !== null) ? Boolean(res.partial) : false;
    const nextText = (typeof res === 'object' && res !== null) ? res.text : res;
    if (nextText !== null && !nextPartial) {
      usedFlags = flags;
      partial = false;
      diffText = nextText;
      break;
    }
    if (nextText !== null && diffText === null) {
      usedFlags = flags;
      partial = nextPartial;
      diffText = nextText;
    } else if (diffText === null) {
      partial = partial || nextPartial;
      usedFlags = flags;
    }
  }

  if (typeof diffText === 'string' && diffText.length > maxInlineChars) {
    const compactRes = runDiffArgs(['--unified=3']);
    const compactPartial = (typeof compactRes === 'object' && compactRes !== null) ? Boolean(compactRes.partial) : false;
    const compactText = (typeof compactRes === 'object' && compactRes !== null) ? compactRes.text : compactRes;
    if (typeof compactText === 'string' && compactText.length < diffText.length && (!compactPartial || partial)) {
      diffText = compactText;
      partial = partial || compactPartial;
      usedFlags = ['--unified=3'];
    }
  }

  return { diffText, partial, diffFlags: usedFlags };
}

const RUST_GENERIC_STEMS = new Set(['mod', 'lib', 'main']);

function getRustEffectiveStem(normRel) {
  const base = path.posix.basename(normRel, '.rs');
  if (base === 'mod') {
    const parent = path.posix.basename(path.posix.dirname(normRel));
    if (parent && parent !== '.' && parent !== 'src') return parent;
  }
  return base;
}

function findMatchingTests(relPath, repoFilesSet, prefix = '') {
  const norm = relPath.replace(/\\/g, '/');
  const ext = path.extname(norm);
  const stem = ext === '.rs' ? getRustEffectiveStem(norm) : path.basename(norm, ext);
  const dir = path.dirname(norm);
  const candidates = [
    `tests/${stem}.test${ext}`,
    `tests/${stem}.test.mjs`,
    `tests/${stem}.test.js`,
    `tests/${stem}.spec.ts`,
    dir && dir !== '.' ? `${dir}/${stem}.test${ext}` : `${stem}.test${ext}`
  ];
  if (ext === '.rs' && stem && !RUST_GENERIC_STEMS.has(stem)) {
    candidates.push(`tests/${stem}.rs`, `tests/${stem}_test.rs`);
    const parts = norm.split('/');
    const srcIdx = parts.lastIndexOf('src');
    if (srcIdx > 0) {
      const crateRoot = parts.slice(0, srcIdx).join('/');
      candidates.push(`${crateRoot}/tests/${stem}.rs`, `${crateRoot}/tests/${stem}_test.rs`);
    }
  }
  return [...new Set(candidates)]
    .map((c) => `${prefix}${c}`)
    .filter((c) => repoFilesSet.has(c) && c !== `${prefix}${norm}`);
}

function splitTopLevelCommas(expr) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '{') depth += 1;
    else if (ch === '}' && depth > 0) depth -= 1;
    else if (ch === ',' && depth === 0) {
      const piece = expr.slice(start, i).trim();
      if (piece) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = expr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function expandRustUseTree(expr) {
  const trimmed = String(expr || '').trim();
  if (!trimmed) return [];
  const braceIdx = trimmed.indexOf('{');
  if (braceIdx === -1) {
    const clean = trimmed.split(/\s+as\s+/)[0].trim();
    const segs = clean.split('::').map((s) => s.trim()).filter((s) => s && s !== '*');
    return segs.length > 0 ? [segs] : [];
  }
  const closeIdx = trimmed.lastIndexOf('}');
  if (closeIdx <= braceIdx) return [];
  const prefixRaw = trimmed.slice(0, braceIdx).replace(/::\s*$/, '').trim();
  const prefixSegs = prefixRaw
    ? prefixRaw.split('::').map((s) => s.trim()).filter((s) => s && s !== '*')
    : [];
  const inner = trimmed.slice(braceIdx + 1, closeIdx);
  const out = [];
  for (const item of splitTopLevelCommas(inner)) {
    const cleanItem = item.trim();
    if (!cleanItem || cleanItem === '*') continue;
    const itemNoAlias = cleanItem.split(/\s+as\s+/)[0].trim();
    if (itemNoAlias === 'self') {
      if (prefixSegs.length > 0) out.push([...prefixSegs]);
      continue;
    }
    for (const subSegs of expandRustUseTree(cleanItem)) {
      out.push([...prefixSegs, ...subSegs]);
    }
  }
  return out;
}

function resolveRustLocalImports(absFile, text, realBase, { repoSet = null, prefix = '' } = {}) {
  const found = [];
  const seenLocal = new Set();
  let realAbs;
  try {
    realAbs = fs.realpathSync(absFile);
  } catch {
    realAbs = path.resolve(absFile);
  }
  const dir = path.dirname(realAbs);
  const absKey = normalizePathKey(realAbs);
  const realBaseKey = normalizePathKey(realBase);

  const tryCandidate = (candidatePath) => {
    if (!fs.existsSync(candidatePath)) return false;
    try {
      if (!fs.statSync(candidatePath).isFile()) return false;
      const realCandidate = fs.realpathSync(candidatePath);
      if (normalizePathKey(realCandidate) === absKey) return true;
      const relFromBase = path.relative(realBase, realCandidate);
      if (!relFromBase || relFromBase === '..' || relFromBase.startsWith(`..${path.sep}`) || path.isAbsolute(relFromBase)) {
        return false;
      }
      const normRel = relFromBase.replace(/\\/g, '/');
      if (seenLocal.has(normRel)) return true;
      if (SECRET_FILE_RE.test(normRel) || GENERATED_OR_LOCK_RE.test(normRel)) return true;
      const repoKey = prefix ? `${prefix}${normRel}` : normRel;
      if (repoSet && repoSet.size > 0 && !repoSet.has(repoKey)) return false;
      seenLocal.add(normRel);
      found.push(normRel);
      return true;
    } catch {
      return false;
    }
  };

  const tryModulePath = (baseSearchDir, segments) => {
    const clean = segments.filter((seg) => seg && /^[A-Za-z_][A-Za-z0-9_]*$/.test(seg));
    for (let len = clean.length; len >= 1; len--) {
      const sub = clean.slice(0, len);
      const joined = path.resolve(baseSearchDir, ...sub);
      if (tryCandidate(`${joined}.rs`)) return true;
      if (tryCandidate(path.join(joined, 'mod.rs'))) return true;
    }
    return false;
  };

  // Find nearest src/ root for `use crate::...` without escaping realBase
  let crateSrcDir = null;
  let cur = dir;
  while (true) {
    if (path.basename(cur) === 'src') {
      crateSrcDir = cur;
      break;
    }
    if (normalizePathKey(cur) === realBaseKey) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  // `mod foo;` / `pub mod foo;` / `pub(crate) mod foo;`
  const modRe = /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/gm;
  let m;
  const baseName = path.basename(realAbs);
  const stem = path.basename(realAbs, '.rs');
  const isModEntry = baseName === 'mod.rs' || baseName === 'lib.rs' || baseName === 'main.rs';
  while ((m = modRe.exec(text)) !== null) {
    const name = m[1];
    if (isModEntry) {
      tryModulePath(dir, [name]);
    } else {
      if (!tryModulePath(path.join(dir, stem), [name])) {
        tryModulePath(dir, [name]);
      }
    }
  }

  // `use crate::...;` / `use super::...;` / `use self::...;` (including grouped `{...}` and chained `super::super::`)
  const useRe = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+(crate|super|self)::([^;]+);/gm;
  while ((m = useRe.exec(text)) !== null) {
    const kind = m[1];
    const expanded = expandRustUseTree(m[2]);
    for (const rawSegs of expanded) {
      if (rawSegs.length === 0) continue;
      if (kind === 'crate' && crateSrcDir) {
        tryModulePath(crateSrcDir, rawSegs);
      } else if (kind === 'super') {
        let superDir = isModEntry ? path.dirname(dir) : dir;
        let idx = 0;
        while (idx < rawSegs.length && rawSegs[idx] === 'super') {
          superDir = path.dirname(superDir);
          idx += 1;
        }
        const rem = rawSegs.slice(idx);
        if (rem.length > 0) tryModulePath(superDir, rem);
      } else if (kind === 'self') {
        const selfDir = isModEntry ? dir : path.join(dir, stem);
        tryModulePath(selfDir, rawSegs);
      }
    }
  }

  return found;
}

function resolveLocalImports(absFile, text, baseDir, { repoSet = null, prefix = '' } = {}) {
  const found = [];
  let realBase;
  try {
    realBase = fs.realpathSync(baseDir);
  } catch {
    realBase = path.resolve(baseDir);
  }
  if (/\.rs$/i.test(absFile)) {
    return resolveRustLocalImports(absFile, text, realBase, { repoSet, prefix });
  }
  const importRe = /(?:import\s+(?:(?:\{[^};]{0,300}\}|[^;\n]{0,200}?)\s*from\s+)?|require\s*\(\s*)['"](\.\.?\/[^'"\r\n]+)['"]/g;
  let m;
  while ((m = importRe.exec(text)) !== null) {
    const rawTarget = m[1];
    const dir = path.dirname(absFile);
    for (const suffix of ['', '.mjs', '.js', '.ts', '.json', '/index.mjs', '/index.js']) {
      const candidate = path.resolve(dir, `${rawTarget}${suffix}`);
      if (!fs.existsSync(candidate)) continue;
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        const realCandidate = fs.realpathSync(candidate);
        const relFromBase = path.relative(realBase, realCandidate);
        if (!relFromBase || relFromBase === '..' || relFromBase.startsWith(`..${path.sep}`) || path.isAbsolute(relFromBase)) {
          continue;
        }
        const normRel = relFromBase.replace(/\\/g, '/');
        if (SECRET_FILE_RE.test(normRel) || GENERATED_OR_LOCK_RE.test(normRel)) continue;
        const repoKey = prefix ? `${prefix}${normRel}` : normRel;
        if (repoSet && repoSet.size > 0 && !repoSet.has(repoKey)) continue;
        found.push(normRel);
        break;
      } catch {}
    }
  }
  return found;
}

function resolveSafeRealPath(absPath, { mustStayUnder = null, blockSecrets = true } = {}) {
  try {
    const realTarget = fs.realpathSync(absPath);
    const realNorm = realTarget.replace(/\\/g, '/');
    if (blockSecrets && SECRET_FILE_RE.test(realNorm)) {
      return { ok: false, reason: 'secret', realTarget };
    }
    if (mustStayUnder) {
      const realBase = fs.realpathSync(mustStayUnder);
      const rel = path.relative(realBase, realTarget);
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        return { ok: false, reason: 'outside', realTarget };
      }
    }
    return { ok: true, realTarget };
  } catch {
    return { ok: false, reason: 'unresolvable', realTarget: null };
  }
}

export function resolveAdaptivePrepackLimits({ totalMemBytes = os.totalmem(), cpuCount = (os.cpus() || []).length, env = process.env } = {}) {
  const memGb = Number(totalMemBytes) / (1024 ** 3);
  const cores = Math.max(1, Number(cpuCount) || 1);
  let defaults;
  if (memGb <= 8 || cores <= 4) {
    defaults = { maxRelated: 6, maxBundleChars: 80_000, maxFileBytes: 12_288 };
  } else if (memGb >= 24 && cores >= 8) {
    defaults = { maxRelated: 16, maxBundleChars: 240_000, maxFileBytes: 32_768 };
  } else {
    defaults = { maxRelated: 10, maxBundleChars: 150_000, maxFileBytes: 20_480 };
  }
  const parsePosInt = (raw, fallback, minVal, maxVal) => {
    const n = Number(raw);
    return Number.isInteger(n) && n >= minVal ? Math.min(maxVal, n) : fallback;
  };
  return {
    maxRelated: parsePosInt(env?.REVIEW_GATE_PREPACK_MAX_RELATED, defaults.maxRelated, 1, 64),
    maxBundleChars: parsePosInt(env?.REVIEW_GATE_PREPACK_MAX_BUNDLE_CHARS, defaults.maxBundleChars, 10_000, 1_000_000),
    maxFileBytes: parsePosInt(env?.REVIEW_GATE_PREPACK_MAX_FILE_BYTES, defaults.maxFileBytes, 4_096, 256 * 1024)
  };
}

export function collectPrepackedContext({
  cwd = process.cwd(),
  gitRoot = null,
  changedFiles = [],
  fileMap = null,
  repoFilesList = [],
  skipRelSet = new Set(),
  maxBundleChars = 0,
  maxRelated = 0,
  maxFileBytes = 0
} = {}) {
  const adaptive = resolveAdaptivePrepackLimits();
  const effMaxBundleChars = Number.isInteger(maxBundleChars) && maxBundleChars > 0 ? maxBundleChars : adaptive.maxBundleChars;
  const effMaxRelated = Number.isInteger(maxRelated) && maxRelated > 0 ? maxRelated : adaptive.maxRelated;
  const effMaxFileBytes = Number.isInteger(maxFileBytes) && maxFileBytes > 0 ? maxFileBytes : adaptive.maxFileBytes;
  const baseDir = gitRoot || cwd;
  const repoSet = new Set((repoFilesList || []).map((f) => f.replace(/\\/g, '/')));
  const normalizedSkipSet = new Set([...skipRelSet].map((s) => String(s || '').replace(/\\/g, '/')));
  const sections = [];
  const prepackedFiles = [];
  const seen = new Set();
  let usedChars = 0;
  let omittedCount = 0;

  const tryAddFile = (relPath, label, overrideEntry = null, { requireInsideRepo = false } = {}) => {
    const normRel = String(relPath || '').replace(/\\/g, '/');
    const entry = overrideEntry || resolveFileEntry(normRel, baseDir, fileMap);
    const entryRelNorm = String(entry.rel || '').replace(/\\/g, '/');
    const absNorm = String(entry.abs || '').replace(/\\/g, '/');
    if (
      !normRel ||
      seen.has(normRel) ||
      normalizedSkipSet.has(normRel) ||
      normalizedSkipSet.has(absNorm) ||
      GENERATED_OR_LOCK_RE.test(normRel) ||
      GENERATED_OR_LOCK_RE.test(entryRelNorm) ||
      SECRET_FILE_RE.test(normRel) ||
      SECRET_FILE_RE.test(entryRelNorm)
    ) {
      return null;
    }
    let isSymlink = false;
    try { isSymlink = fs.lstatSync(entry.abs).isSymbolicLink(); } catch {}
    const safe = resolveSafeRealPath(entry.abs, {
      mustStayUnder: (requireInsideRepo || isSymlink) ? (entry.gitRoot || baseDir) : null,
      blockSecrets: true
    });
    if (!safe.ok) {
      seen.add(normRel);
      return null;
    }
    seen.add(normRel);
    const raw = readSmallTextFile(entry.abs, effMaxFileBytes);
    if (raw === null) {
      omittedCount += 1;
      return null;
    }
    const block = `=== ${label}: ${normRel} ===\n${formatNumberedLines(raw)}`;
    if (usedChars + block.length > effMaxBundleChars) {
      omittedCount += 1;
      return null;
    }
    usedChars += block.length + 2;
    sections.push(block);
    prepackedFiles.push(normRel);
    return { abs: entry.abs, raw, normRel, gitRoot: entry.gitRoot || baseDir };
  };

  const editedInfos = [];
  const editedSeen = new Set();
  for (const f of changedFiles || []) {
    const rawStr = String(f || '').replace(/\\/g, '/');
    const entry = resolveFileEntry(f, baseDir, fileMap);
    const displayKey = fileMap?.[rawStr] || fileMap?.[f]
      ? rawStr
      : (path.isAbsolute(f) ? path.relative(baseDir, f).replace(/\\/g, '/') : rawStr);
    const info = tryAddFile(displayKey, 'EDITED FILE', entry);
    if (info) {
      editedInfos.push(info);
      editedSeen.add(info.normRel);
    } else if (
      displayKey &&
      !editedSeen.has(displayKey) &&
      !GENERATED_OR_LOCK_RE.test(displayKey) &&
      !SECRET_FILE_RE.test(displayKey) &&
      !SECRET_FILE_RE.test(String(entry.rel || '').replace(/\\/g, '/')) &&
      (() => {
        let sym = false;
        try { sym = fs.lstatSync(entry.abs).isSymbolicLink(); } catch {}
        return resolveSafeRealPath(entry.abs, { mustStayUnder: sym ? (entry.gitRoot || baseDir) : null, blockSecrets: true }).ok;
      })()
    ) {
      seen.add(displayKey);
      editedSeen.add(displayKey);
      const scanRaw = readSmallTextFile(entry.abs, MAX_IMPORT_SCAN_BYTES) || '';
      editedInfos.push({
        abs: entry.abs,
        raw: scanRaw,
        normRel: displayKey,
        gitRoot: entry.gitRoot || baseDir
      });
    }
  }

  const prefixRootMap = new Map();
  if (fileMap && typeof fileMap === 'object') {
    for (const [disp, meta] of Object.entries(fileMap)) {
      if (!meta || !meta.gitRoot || !meta.rel) continue;
      const dispNorm = String(disp).replace(/\\/g, '/');
      const relNorm = String(meta.rel).replace(/\\/g, '/');
      if (dispNorm.endsWith(relNorm) && dispNorm.length > relNorm.length) {
        const prefix = dispNorm.slice(0, dispNorm.length - relNorm.length);
        if (!prefixRootMap.has(prefix)) prefixRootMap.set(prefix, meta.gitRoot);
      }
    }
  }

  const resolveRepoEntry = (relPath) => {
    const norm = String(relPath || '').replace(/\\/g, '/');
    for (const [prefix, ownerRoot] of prefixRootMap.entries()) {
      if (norm.startsWith(prefix)) {
        const innerRel = norm.slice(prefix.length);
        return {
          abs: path.resolve(ownerRoot, innerRel),
          rel: innerRel,
          gitRoot: ownerRoot,
          display: norm
        };
      }
    }
    return resolveFileEntry(norm, baseDir, fileMap);
  };

  let relatedAdded = 0;
  const MAX_RELATED = effMaxRelated;
  for (const info of editedInfos) {
    if (relatedAdded >= MAX_RELATED) break;
    let infoPrefix = '';
    for (const [prefix, ownerRoot] of prefixRootMap.entries()) {
      if (ownerRoot === info.gitRoot && info.normRel.startsWith(prefix)) {
        infoPrefix = prefix;
        break;
      }
    }
    const innerRel = infoPrefix ? info.normRel.slice(infoPrefix.length) : info.normRel;
    for (const prefixedTest of findMatchingTests(innerRel, repoSet, infoPrefix)) {
      if (relatedAdded >= MAX_RELATED) break;
      if (tryAddFile(prefixedTest, 'RELATED TEST', resolveRepoEntry(prefixedTest), { requireInsideRepo: true })) relatedAdded += 1;
    }
    for (const impRel of resolveLocalImports(info.abs, info.raw, info.gitRoot || baseDir, { repoSet, prefix: infoPrefix })) {
      if (relatedAdded >= MAX_RELATED) break;
      const prefixedImp = infoPrefix ? `${infoPrefix}${impRel}` : impRel;
      if (tryAddFile(prefixedImp, 'RELATED IMPORT', resolveRepoEntry(prefixedImp), { requireInsideRepo: true })) relatedAdded += 1;
    }
  }

  if (relatedAdded < MAX_RELATED && repoFilesList.length > 0 && repoFilesList.length <= 300 && editedInfos.length > 0) {
    const editedStems = editedInfos
      .map((i) => {
        const ext = path.extname(i.normRel);
        if (ext === '.rs') {
          const stem = getRustEffectiveStem(i.normRel);
          return RUST_GENERIC_STEMS.has(stem) ? '' : stem;
        }
        return path.basename(i.normRel, ext);
      })
      .filter((s) => s.length >= 3);
    let reverseAdded = 0;
    for (const candidateRel of repoFilesList) {
      if (relatedAdded >= MAX_RELATED || reverseAdded >= 4) break;
      if (seen.has(candidateRel) || GENERATED_OR_LOCK_RE.test(candidateRel) || SECRET_FILE_RE.test(candidateRel)) continue;
      if (!/\.(?:m?js|cjs|ts|tsx|jsx|rs)$/i.test(candidateRel)) continue;
      const candEntry = resolveRepoEntry(candidateRel);
      if (!resolveSafeRealPath(candEntry.abs, { mustStayUnder: candEntry.gitRoot || baseDir, blockSecrets: true }).ok) continue;
      const raw = readSmallTextFile(candEntry.abs, effMaxFileBytes);
      if (!raw) continue;
      if (editedStems.some((stem) => raw.includes(stem))) {
        if (tryAddFile(candidateRel, 'RELATED CALLER', candEntry, { requireInsideRepo: true })) {
          relatedAdded += 1;
          reverseAdded += 1;
        }
      }
    }
  }

  return {
    text: sections.join('\n\n'),
    prepackedFiles,
    omittedCount
  };
}

// ---------------------------------------------------------------- Pillar 2: Round-Aware Incremental Checkpoints
export function normalizeScopeKey(files = [], baseDir = process.cwd()) {
  const list = (files || [])
    .map((f) => {
      const raw = String(f || '').trim();
      if (!raw) return '';
      if (path.isAbsolute(raw)) {
        const rel = path.relative(baseDir, raw);
        const usePath = rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel : raw;
        return usePath.replace(/\\/g, '/');
      }
      return raw.replace(/\\/g, '/').replace(/^\.\//, '');
    })
    .filter(Boolean);
  if (list.length === 0) return 'whole-repo';
  return [...new Set(list)].sort().join('|');
}

export function getCheckpointPath({ cwd = process.cwd(), gitRoot = null, scopeKey = '', runner = 'default' } = {}) {
  const rootDir = (process.env.REVIEW_GATE_CHECKPOINT_DIR || '').trim() || getDefaultCheckpointRoot();
  const norm = normalizePathKey(gitRoot || cwd);
  const hash = crypto.createHash('sha1').update(`${String(runner || 'default')}|${norm}|${String(scopeKey || '')}`).digest('hex').slice(0, 12);
  return path.join(rootDir, `ckpt-${hash}.json`);
}

function pruneStaleCheckpoints(dir, excludeBaseName = '') {
  if (!isOwnedDir(dir)) return;
  const now = Date.now();
  const stale = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name === excludeBaseName || !/^ckpt-[0-9a-f]{12}\.json$/.test(name)) continue;
      const p = path.join(dir, name);
      if (!isOwnedRegularFile(p)) continue;
      const st = fs.lstatSync(p);
      if (now - st.mtimeMs > CHECKPOINT_TTL_MS) {
        stale.push(p);
        if (stale.length >= 20) break;
      }
    }
  } catch {
    return;
  }
  for (const p of stale) {
    try { fs.writeFileSync(p, '', { encoding: 'utf8', mode: 0o600 }); } catch {}
  }
  if (stale.length > 0) trashFilesSafe(stale);
}

export function loadCheckpoint(ckptPath) {
  try {
    if (!ckptPath || !isOwnedDir(path.dirname(ckptPath)) || !isOwnedRegularFile(ckptPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(ckptPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return null;
    if (!Number.isFinite(parsed.createdAt) || Date.now() - parsed.createdAt > CHECKPOINT_TTL_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function resolvePriorCheckpoint({
  cwd = process.cwd(),
  gitRoot = null,
  runner = 'default',
  scopeKey = 'whole-repo',
  currentFiles = [],
  useCache = true,
  resetCheckpoint = false
} = {}) {
  if (!useCache || resetCheckpoint) return null;
  const exact = loadCheckpoint(getCheckpointPath({ cwd, gitRoot, scopeKey, runner }));
  if (exact) return exact;
  if (scopeKey !== 'whole-repo' && Array.isArray(currentFiles) && currentFiles.length > 0) {
    const whole = loadCheckpoint(getCheckpointPath({ cwd, gitRoot, scopeKey: 'whole-repo', runner }));
    if (whole && whole.files && typeof whole.files === 'object') {
      const normCurrent = currentFiles.map((f) => String(f || '').replace(/\\/g, '/'));
      const covered = normCurrent.every((f) => Boolean(whole.files[f]));
      if (covered) {
        const scopedFiles = {};
        for (const f of normCurrent) scopedFiles[f] = whole.files[f];
        return { ...whole, files: scopedFiles };
      }
    }
  }
  return null;
}

function checkpointHasOpenFindings(priorCkpt) {
  const verdict = String(priorCkpt?.verdict || '').trim();
  const findings = String(priorCkpt?.findings || '');
  return /^Issues found/i.test(verdict) || /\[(?:Critical|High|Medium)\]/i.test(`${verdict}\n${findings}`);
}

export function resolvePriorReviewedFiles(priorCkpt, currentSnapshots = null) {
  if (!priorCkpt || priorCkpt.status !== 'done' || checkpointHasOpenFindings(priorCkpt)) return [];
  const prevFiles = priorCkpt.files && typeof priorCkpt.files === 'object' ? priorCkpt.files : {};
  const reviewed = Array.isArray(priorCkpt?.coverage?.reviewedFiles) ? priorCkpt.coverage.reviewedFiles : [];
  const out = [];
  for (const raw of reviewed) {
    const file = String(raw || '').replace(/\\/g, '/');
    if (!file) continue;
    const prevHash = prevFiles[file]?.sha256;
    const curHash = currentSnapshots && typeof currentSnapshots === 'object' ? currentSnapshots[file]?.sha256 : null;
    if (!prevHash || !curHash || prevHash !== curHash) continue;
    out.push(file);
  }
  return out;
}

export function adaptiveShardCoverageKeys(shard) {
  if (!shard || typeof shard !== 'object') return [];
  if (shard.filePart) {
    const file = String(shard.filePart.file || '').replace(/\\/g, '/');
    return [`${file}#${shard.filePart.part}/${shard.filePart.total}:${JSON.stringify(shard.hunkRanges || [])}`];
  }
  return (shard.files || []).map((f) => `file:${String(f).replace(/\\/g, '/')}`);
}

export function snapshotShardPlanCoverage(shardPlan) {
  if (!shardPlan || typeof shardPlan !== 'object') return null;
  return {
    hasReviewedFiles: Array.isArray(shardPlan.reviewedFiles),
    reviewedFiles: Array.isArray(shardPlan.reviewedFiles) ? [...shardPlan.reviewedFiles] : undefined,
    hasReviewedParts: Array.isArray(shardPlan.reviewedParts),
    reviewedParts: Array.isArray(shardPlan.reviewedParts) ? [...shardPlan.reviewedParts] : undefined,
    hasDeferredFiles: Array.isArray(shardPlan.deferredFiles),
    deferredFiles: Array.isArray(shardPlan.deferredFiles) ? [...shardPlan.deferredFiles] : undefined,
    totalFiles: shardPlan.totalFiles,
    coverage: shardPlan.coverage && typeof shardPlan.coverage === 'object'
      ? {
          ...shardPlan.coverage,
          ...(Array.isArray(shardPlan.coverage.reviewedFiles) ? { reviewedFiles: [...shardPlan.coverage.reviewedFiles] } : {}),
          ...(Array.isArray(shardPlan.coverage.deferredFiles) ? { deferredFiles: [...shardPlan.coverage.deferredFiles] } : {})
        }
      : undefined
  };
}

export function restoreShardPlanCoverage(shardPlan, snapshot) {
  if (!shardPlan || !snapshot) return;
  if (!snapshot.hasReviewedFiles) delete shardPlan.reviewedFiles;
  else shardPlan.reviewedFiles = [...snapshot.reviewedFiles];
  if (!snapshot.hasReviewedParts) delete shardPlan.reviewedParts;
  else shardPlan.reviewedParts = [...snapshot.reviewedParts];
  if (!snapshot.hasDeferredFiles) delete shardPlan.deferredFiles;
  else shardPlan.deferredFiles = [...snapshot.deferredFiles];
  shardPlan.totalFiles = snapshot.totalFiles;
  if (snapshot.coverage === undefined) delete shardPlan.coverage;
  else shardPlan.coverage = {
    ...snapshot.coverage,
    ...(Array.isArray(snapshot.coverage.reviewedFiles) ? { reviewedFiles: [...snapshot.coverage.reviewedFiles] } : {}),
    ...(Array.isArray(snapshot.coverage.deferredFiles) ? { deferredFiles: [...snapshot.coverage.deferredFiles] } : {})
  };
}

export function reconcileShardCoverage(shardPlan, shardOutputs = []) {
  if (!shardPlan || !Array.isArray(shardOutputs)) return { deferredShards: [], completedOutputs: shardOutputs };
  const deferredShards = shardOutputs.filter((s) => s && s.deferred);
  if (deferredShards.length === 0) return { deferredShards, completedOutputs: shardOutputs };
  const adaptivePlan = Array.isArray(shardPlan.reviewedFiles) && Array.isArray(shardPlan.reviewedParts);
  const deferredKeys = new Set();
  const deferredFilesSet = new Set();
  for (const d of deferredShards) {
    for (const k of adaptiveShardCoverageKeys(d.shard || {})) deferredKeys.add(k);
    for (const f of d.files || []) deferredFilesSet.add(f);
  }
  const reviewedFilesSet = new Set();
  const reviewedPartsSet = new Set();
  if (adaptivePlan) {
    for (const f of shardPlan.reviewedFiles || []) {
      if (!deferredFilesSet.has(f)) reviewedFilesSet.add(f);
    }
    for (const k of shardPlan.reviewedParts || []) {
      if (!deferredKeys.has(k)) reviewedPartsSet.add(k);
    }
  } else {
    for (const out of shardOutputs) {
      if (!out || out.deferred || out.failed) continue;
      const shard = out.shard || (shardPlan.shards || []).find((s) => s.id === out.id) || {};
      for (const f of new Set([...(out.files || []), ...(shard.files || [])])) reviewedFilesSet.add(f);
      for (const k of adaptiveShardCoverageKeys(shard)) reviewedPartsSet.add(k);
    }
  }
  const reviewedFiles = [...reviewedFilesSet];
  const reviewedParts = [...reviewedPartsSet];
  const deferredCandidates = adaptivePlan
    ? [...(shardPlan.deferredFiles || []), ...deferredFilesSet]
    : [...deferredFilesSet];
  const deferredFiles = [...new Set(deferredCandidates)].filter((f) => !reviewedFiles.includes(f));
  const allPlanFiles = new Set([
    ...(shardPlan.reviewedFiles || []),
    ...(shardPlan.deferredFiles || []),
    ...reviewedFiles,
    ...deferredFiles,
    ...(shardPlan.shards || []).flatMap((s) => s.files || [])
  ]);
  shardPlan.reviewedFiles = reviewedFiles;
  shardPlan.reviewedParts = reviewedParts;
  shardPlan.deferredFiles = deferredFiles;
  shardPlan.totalFiles = shardPlan.totalFiles || allPlanFiles.size;
  shardPlan.coverage = {
    totalFiles: shardPlan.totalFiles,
    reviewedFiles,
    deferredFiles,
    partial: deferredFiles.length > 0
  };
  return { deferredShards, completedOutputs: shardOutputs.filter((s) => s && !s.deferred) };
}

export function resolvePriorReviewedParts(priorCkpt, currentSnapshots = null) {
  if (!priorCkpt || priorCkpt.status !== 'done' || checkpointHasOpenFindings(priorCkpt)) return [];
  const prevFiles = priorCkpt.files && typeof priorCkpt.files === 'object' ? priorCkpt.files : {};
  const reviewed = Array.isArray(priorCkpt?.coverage?.reviewedParts) ? priorCkpt.coverage.reviewedParts : [];
  const out = [];
  for (const raw of reviewed) {
    const key = String(raw || '');
    if (!key) continue;
    const file = (key.startsWith('file:') ? key.slice(5) : key.replace(/#\d+\/\d+:.*$/, '')).replace(/\\/g, '/');
    if (!file) continue;
    const prevHash = prevFiles[file]?.sha256;
    const curHash = currentSnapshots && typeof currentSnapshots === 'object' ? currentSnapshots[file]?.sha256 : null;
    if (!prevHash || !curHash || prevHash !== curHash) continue;
    out.push(key);
  }
  return out;
}

export function saveCheckpoint(ckptPath, data) {
  if (!ckptPath) return false;
  const ok = writeAtomicFile(ckptPath, `${JSON.stringify({ version: 1, createdAt: Date.now(), ...data })}\n`);
  if (ok) pruneStaleCheckpoints(path.dirname(ckptPath), path.basename(ckptPath));
  return ok;
}

export function buildFileSnapshots({ cwd = process.cwd(), gitRoot = null, files = [], fileMap = null } = {}) {
  const baseDir = gitRoot || cwd;
  const snapshots = {};
  let totalSnapshotBytes = 0;
  for (const f of files || []) {
    const entry = resolveFileEntry(f, baseDir, fileMap);
    const abs = entry.abs;
    const rel = (fileMap?.[f] || fileMap?.[entry.display]) ? entry.display : entry.rel;
    const normRel = String(rel || '').replace(/\\/g, '/');
    if (GENERATED_OR_LOCK_RE.test(normRel)) continue;
    let isSymlink = false;
    try { isSymlink = fs.lstatSync(abs).isSymbolicLink(); } catch {}
    const safeSnap = resolveSafeRealPath(abs, {
      mustStayUnder: isSymlink ? (entry.gitRoot || baseDir) : null,
      blockSecrets: true
    });
    const isSecret = SECRET_FILE_RE.test(normRel) || safeSnap.reason === 'secret';
    const omitContent = isSecret || (isSymlink && !safeSnap.ok);
    if (!fs.existsSync(abs)) {
      snapshots[rel] = { sha256: 'DELETED', lines: 0 };
      continue;
    }
    const content = readSmallTextFile(abs, MAX_SNAPSHOT_FILE_BYTES);
    if (content === null) {
      try {
        const st = fs.statSync(abs);
        if (!st.isFile() || st.size > MAX_HASH_FILE_BYTES) {
          snapshots[rel] = { sha256: st.isFile() ? 'OVERSIZED' : 'UNREADABLE', lines: 0, unreadable: true };
          continue;
        }
        const buf = fs.readFileSync(abs);
        const probeLen = Math.min(buf.length, 8192);
        let isBinary = false;
        for (let i = 0; i < probeLen; i++) {
          if (buf[i] === 0) { isBinary = true; break; }
        }
        let lineCount = 0;
        if (!isBinary) {
          lineCount = buf.length === 0 ? 0 : 1;
          for (let i = 0; i < buf.length; i++) {
            if (buf[i] === 0x0a) lineCount += 1;
          }
        }
        snapshots[rel] = { sha256: crypto.createHash('sha256').update(buf).digest('hex'), lines: lineCount };
      } catch {
        snapshots[rel] = { sha256: 'UNREADABLE', lines: 0, unreadable: true };
      }
      continue;
    }
    const entrySnap = {
      sha256: sha256Text(content),
      lines: content.split(/\r?\n/).length
    };
    if (!omitContent && totalSnapshotBytes + content.length <= MAX_TOTAL_SNAPSHOT_BYTES) {
      entrySnap.content = content;
      totalSnapshotBytes += content.length;
    }
    snapshots[rel] = entrySnap;
  }
  return snapshots;
}

function computeSimpleFileDeltaInfo(prevContent, curContent) {
  if (prevContent === curContent) return { text: '', totalDeltaLines: 0, truncated: false };
  if (typeof prevContent !== 'string' || typeof curContent !== 'string') {
    return { text: '[snapshot unavailable; inspect full file]', totalDeltaLines: 0, truncated: true };
  }
  const a = prevContent.split(/\r?\n/);
  const b = curContent.split(/\r?\n/);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const removed = a.slice(prefix, a.length - suffix);
  const added = b.slice(prefix, b.length - suffix);
  const ctxBefore = b.slice(Math.max(0, prefix - 2), prefix).map((l) => ` ${l}`);
  const ctxAfter = b.slice(b.length - suffix, b.length - suffix + 2).map((l) => ` ${l}`);
  const lines = [
    `@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@`,
    ...ctxBefore,
    ...removed.slice(0, 60).map((l) => `-${l}`),
    ...added.slice(0, 60).map((l) => `+${l}`),
    ...ctxAfter
  ];
  const truncated = removed.length > 60 || added.length > 60;
  if (truncated) {
    lines.push(`... [delta truncated; ${removed.length} removed, ${added.length} added lines]`);
  }
  return {
    text: lines.join('\n'),
    totalDeltaLines: removed.length + added.length,
    truncated
  };
}

export function computeSimpleFileDelta(prevContent, curContent) {
  return computeSimpleFileDeltaInfo(prevContent, curContent).text;
}

export function evaluateIncrementalPlan({
  checkpoint,
  headCommit = '',
  model = '',
  currentSnapshots = {},
  totalDiffLines = 0,
  forceFull = false,
  resetCheckpoint = false,
  multiRepo = false
} = {}) {
  const currentRelFiles = Object.keys(currentSnapshots);
  for (const snap of Object.values(currentSnapshots)) {
    if (snap?.unreadable) {
      return { mode: 'full', round: 1, fallbackReason: 'unreadable-file-snapshot' };
    }
  }
  if (forceFull || resetCheckpoint || process.env.REVIEW_GATE_FULL === '1') {
    return { mode: 'full', round: 1, fallbackReason: 'explicit-full' };
  }
  if (multiRepo) {
    return { mode: 'full', round: 1, fallbackReason: 'multi-repo-scope' };
  }
  if (!checkpoint) {
    return { mode: 'full', round: 1, fallbackReason: 'no-valid-checkpoint' };
  }
  if (checkpoint.status === 'error' || !checkpoint.verdict) {
    return { mode: 'full', round: 1, fallbackReason: 'previous-round-failed' };
  }
  if ((checkpoint.headCommit || '') !== (headCommit || '')) {
    return { mode: 'full', round: 1, fallbackReason: 'head-commit-changed' };
  }
  if (model && (checkpoint.model || '') !== String(model)) {
    return { mode: 'full', round: 1, fallbackReason: 'model-changed' };
  }

  const prevFiles = checkpoint.files || {};
  const newlyTouched = [];
  const changedSincePrev = [];
  const unchangedSincePrev = [];
  const deltaBlocks = [];
  let changedLinesEst = 0;

  for (const rel of currentRelFiles) {
    const cur = currentSnapshots[rel];
    const prev = prevFiles[rel];
    if (!prev) {
      newlyTouched.push(rel);
      changedSincePrev.push(rel);
      changedLinesEst += cur.lines || 20;
      if (SHARED_CONTRACT_RE.test(rel)) {
        return { mode: 'full', round: 1, fallbackReason: `shared-contract-added:${rel}` };
      }
      if (cur.content) {
        deltaBlocks.push(`=== NEW SINCE ROUND ${checkpoint.round}: ${rel} ===\n${formatNumberedLines(cur.content.slice(0, 8000))}`);
      }
    } else if (prev.sha256 !== cur.sha256) {
      changedSincePrev.push(rel);
      if (SHARED_CONTRACT_RE.test(rel)) {
        return { mode: 'full', round: 1, fallbackReason: `shared-contract-edited:${rel}` };
      }
      if (typeof prev.content !== 'string' || typeof cur.content !== 'string') {
        return { mode: 'full', round: 1, fallbackReason: `snapshot-content-unavailable:${rel}` };
      }
      const deltaInfo = computeSimpleFileDeltaInfo(prev.content, cur.content);
      if (deltaInfo.truncated) {
        return { mode: 'full', round: 1, fallbackReason: `delta-truncated:${rel}` };
      }
      changedLinesEst += deltaInfo.totalDeltaLines || (Math.abs((cur.lines || 0) - (prev.lines || 0)) + 1);
      deltaBlocks.push(`=== INTER-ROUND DELTA (${rel}) ===\n${deltaInfo.text}`);
    } else {
      unchangedSincePrev.push(rel);
    }
  }

  for (const prevRel of Object.keys(prevFiles)) {
    if (prevRel in currentSnapshots) continue;
    changedSincePrev.push(prevRel);
    changedLinesEst += prevFiles[prevRel]?.lines || 1;
    if (SHARED_CONTRACT_RE.test(prevRel)) {
      return { mode: 'full', round: 1, fallbackReason: `shared-contract-reverted:${prevRel}` };
    }
    deltaBlocks.push(`=== REVERTED / REMOVED SINCE ROUND ${checkpoint.round}: ${prevRel} ===`);
  }

  if (/^OK\s*(?:—|--|-)\s*no issues/i.test(String(checkpoint.verdict || '').trim()) && newlyTouched.length > 0) {
    return { mode: 'full', round: 1, fallbackReason: 'new-files-after-ok' };
  }
  if (currentRelFiles.length > 0 && newlyTouched.length / currentRelFiles.length > 0.4) {
    return { mode: 'full', round: 1, fallbackReason: 'churn-new-files-gt-40pct' };
  }
  if (totalDiffLines > 0 && changedLinesEst / totalDiffLines > 0.4) {
    return { mode: 'full', round: 1, fallbackReason: 'churn-diff-lines-gt-40pct' };
  }

  return {
    mode: 'incremental',
    round: (Number(checkpoint.round) || 1) + 1,
    priorVerdict: checkpoint.verdict || '',
    priorFindings: checkpoint.findings || '',
    changedSincePrev,
    unchangedSincePrev,
    deltaText: deltaBlocks.join('\n\n')
  };
}

// ---------------------------------------------------------------- Pillar 3: Read-Only MCP Policy & Child Config Helpers
function normalizeServerList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().toLowerCase();
    if (!trimmed || !SAFE_CODEX_MCP_ID_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 64) break;
  }
  return out;
}

export function normalizeMcpConfig(raw) {
  const defaultDeny = [...DEFAULT_MCP_DENY_SERVERS];
  if (raw === false) {
    return { mode: 'off', allowServers: [], denyServers: defaultDeny };
  }
  if (raw === true) {
    return { mode: 'readonly', allowServers: [], denyServers: defaultDeny };
  }
  if (typeof raw === 'string') {
    const val = raw.trim().toLowerCase();
    if (val === 'off' || val === 'false' || val === 'none' || val === 'disabled' || val === '0') {
      return { mode: 'off', allowServers: [], denyServers: defaultDeny };
    }
    if (val === 'readonly' || val === 'read-only' || val === 'on' || val === 'true' || val === '1') {
      return { mode: 'readonly', allowServers: [], denyServers: defaultDeny };
    }
    return { mode: 'readonly', allowServers: [], denyServers: defaultDeny };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { mode: DEFAULT_MCP_CONFIG.mode, allowServers: [], denyServers: defaultDeny };
  }
  let mode = DEFAULT_MCP_CONFIG.mode;
  if (raw.enabled === false) {
    mode = 'off';
  } else if (typeof raw.mode === 'string') {
    const m = raw.mode.trim().toLowerCase();
    const normM = m === 'read-only' ? 'readonly' : (m === 'none' || m === 'disabled' ? 'off' : m);
    if (VALID_MCP_MODES.has(normM)) mode = normM;
  }
  const allowServers = normalizeServerList(raw.allowServers);
  const denyServers = Array.isArray(raw.denyServers)
    ? normalizeServerList(raw.denyServers)
    : defaultDeny;
  return { mode, allowServers, denyServers };
}

export function resolveEffectiveMcpConfig(cfgMcp = null) {
  const norm = normalizeMcpConfig(cfgMcp);
  const rawEnv = String(process.env.REVIEW_GATE_MCP ?? '').trim().toLowerCase();
  if (rawEnv === '0' || rawEnv === 'false' || rawEnv === 'off' || rawEnv === 'none' || rawEnv === 'disabled') {
    return { ...norm, mode: 'off', keepAllServers: false };
  }
  const keepMcp = process.env.REVIEW_GATE_KEEP_MCP === '1' || process.env.REVIEW_GATE_KEEP_MCP === 'true';
  if (keepMcp) {
    return {
      mode: 'readonly',
      allowServers: [],
      denyServers: [],
      keepAllServers: true
    };
  }
  if (rawEnv === '1' || rawEnv === 'true' || rawEnv === 'on' || rawEnv === 'readonly' || rawEnv === 'read-only') {
    return { ...norm, mode: 'readonly', keepAllServers: false };
  }
  return { ...norm, keepAllServers: false };
}

export function normalizeSessionPersistence(raw) {
  if (raw === false) return 'none';
  if (raw === true) return 'keep';
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    if (v === 'ephemeral' || v === 'clean' || v === 'delete' || v === 'off') return 'none';
    if (VALID_SESSION_PERSISTENCE.has(v)) return v;
  }
  return DEFAULT_SESSION_PERSISTENCE;
}

export function resolveEffectiveSessionPersistence(cfgValue = DEFAULT_SESSION_PERSISTENCE) {
  const rawEnv = String(process.env.REVIEW_GATE_SESSION_PERSISTENCE ?? '').trim().toLowerCase();
  if (rawEnv) return normalizeSessionPersistence(rawEnv);
  if (process.env.REVIEW_GATE_KEEP_SESSIONS === '1' || process.env.REVIEW_GATE_KEEP_SESSIONS === 'true') {
    return 'keep';
  }
  if (process.env.REVIEW_GATE_ARCHIVE_SESSIONS === '1' || process.env.REVIEW_GATE_ARCHIVE_SESSIONS === 'true') {
    return 'archive';
  }
  return normalizeSessionPersistence(cfgValue);
}

export function isMcpServerAllowed(serverName, mcpPolicy = DEFAULT_MCP_CONFIG) {
  const policy = mcpPolicy && typeof mcpPolicy === 'object' ? mcpPolicy : DEFAULT_MCP_CONFIG;
  if (policy.mode === 'off') return false;
  if (policy.keepAllServers) return true;
  const canon = canonicalizeMcpServerKey(serverName);
  if (!canon) return false;
  const deny = Array.isArray(policy.denyServers) ? policy.denyServers : DEFAULT_MCP_DENY_SERVERS;
  if (deny.some((item) => canonicalizeMcpServerKey(item) === canon)) return false;
  const allow = Array.isArray(policy.allowServers) ? policy.allowServers : [];
  if (allow.length > 0) return allow.some((item) => canonicalizeMcpServerKey(item) === canon);
  return true;
}

function unquoteMcpArg(val) {
  const s = String(val || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function parseJsonObjectSafe(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    return { _parseError: true };
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
    return { _parseError: true };
  }
  return {};
}

function normalizeParsedMcpServer(rawServer) {
  const lower = String(rawServer || '').trim().toLowerCase();
  const canon = canonicalizeMcpServerKey(lower);
  if (canon === 'company-atlassian') return 'company-atlassian';
  if (canon === 'agy-powertools-external') return 'agy-powertools_external';
  return lower;
}

function collectMcpPrefixCandidates(mcpPolicy = null) {
  const candidates = [];
  const seen = new Set();
  const addVariant = (val) => {
    const v = String(val || '').trim().toLowerCase();
    if (!v || seen.has(v)) return;
    seen.add(v);
    candidates.push(v);
  };
  for (const k of KNOWN_MCP_SERVERS_PREFIXES) addVariant(k);
  const policy = mcpPolicy && typeof mcpPolicy === 'object' ? mcpPolicy : null;
  for (const list of [policy?.denyServers, policy?.allowServers]) {
    if (!Array.isArray(list)) continue;
    for (const s of list) {
      const low = String(s || '').trim().toLowerCase();
      if (!low) continue;
      addVariant(low);
      addVariant(low.replace(/-/g, '_'));
      addVariant(low.replace(/_/g, '-'));
      addVariant(canonicalizeMcpServerKey(low));
    }
  }
  candidates.sort((a, b) => b.length - a.length);
  return candidates;
}

export function parseMcpToolName(rawToolName, rawArgs = null, mcpPolicy = null) {
  const rawName = String(rawToolName || '').trim();
  const lower = rawName.toLowerCase();
  const args = parseJsonObjectSafe(rawArgs);

  if (lower === 'call_mcp_tool') {
    const server = args._parseError ? '' : normalizeParsedMcpServer(unquoteMcpArg(args.ServerName ?? args.serverName ?? args.server ?? ''));
    const rawTool = args._parseError ? '' : unquoteMcpArg(args.ToolName ?? args.toolName ?? args.tool ?? '');
    let toolArgs;
    if (args._parseError) {
      toolArgs = { _parseError: true };
    } else {
      const innerRaw = args.Arguments !== undefined
        ? args.Arguments
        : (args.arguments !== undefined
            ? args.arguments
            : (args.args !== undefined ? args.args : args.input));
      toolArgs = parseJsonObjectSafe(innerRaw);
    }
    return { isMcp: true, server, tool: rawTool.toLowerCase(), rawTool, toolArgs, isResourceRead: false };
  }
  if (lower === 'list_resources' || lower === 'read_resource' || lower === 'listmcpresourcestool' || lower === 'readmcpresourcestool') {
    const server = args._parseError ? '' : normalizeParsedMcpServer(unquoteMcpArg(args.ServerName ?? args.serverName ?? args.server ?? ''));
    return { isMcp: true, server, tool: lower, rawTool: rawName, toolArgs: args, isResourceRead: true };
  }
  if (lower.startsWith('mcp__')) {
    const rawRest = rawName.slice(5);
    const sep = rawRest.indexOf('__');
    if (sep <= 0) return { isMcp: true, server: '', tool: rawRest.toLowerCase(), rawTool: rawRest, toolArgs: args, isResourceRead: false };
    const server = normalizeParsedMcpServer(rawRest.slice(0, sep));
    const rawTool = rawRest.slice(sep + 2);
    const tool = rawTool.toLowerCase();
    return {
      isMcp: true,
      server,
      tool,
      rawTool,
      toolArgs: args,
      isResourceRead: tool === 'list_resources' || tool === 'read_resource'
    };
  }
  if (lower.startsWith('mcp_')) {
    const rawRest = rawName.slice(4);
    const lowerRest = rawRest.toLowerCase();
    const prefixes = collectMcpPrefixCandidates(mcpPolicy);
    for (const prefix of prefixes) {
      if (lowerRest.startsWith(`${prefix}_`)) {
        const rawTool = rawRest.slice(prefix.length + 1);
        const tool = rawTool.toLowerCase();
        return {
          isMcp: true,
          server: normalizeParsedMcpServer(prefix),
          tool,
          rawTool,
          toolArgs: args,
          isResourceRead: tool === 'list_resources' || tool === 'read_resource'
        };
      }
    }
    const sep = rawRest.indexOf('_');
    if (sep > 0) {
      const server = normalizeParsedMcpServer(rawRest.slice(0, sep));
      const rawTool = rawRest.slice(sep + 1);
      const tool = rawTool.toLowerCase();
      return {
        isMcp: true,
        server,
        tool,
        rawTool,
        toolArgs: args,
        isResourceRead: tool === 'list_resources' || tool === 'read_resource'
      };
    }
    return { isMcp: true, server: '', tool: lowerRest, rawTool: rawRest, toolArgs: args, isResourceRead: false };
  }
  if (lower.startsWith('mcp:')) {
    const rawRest = rawName.slice(4);
    const sep = rawRest.indexOf(':');
    if (sep <= 0) {
      return { isMcp: true, server: '', tool: rawRest.toLowerCase(), rawTool: rawRest, toolArgs: args, isResourceRead: false };
    }
    const server = normalizeParsedMcpServer(rawRest.slice(0, sep));
    const rawTool = rawRest.slice(sep + 1);
    const tool = rawTool.toLowerCase();
    return {
      isMcp: true,
      server,
      tool,
      rawTool,
      toolArgs: args,
      isResourceRead: tool === 'list_resources' || tool === 'read_resource'
    };
  }
  const colonIdx = rawName.indexOf(':');
  if (colonIdx > 0) {
    const server = normalizeParsedMcpServer(rawName.slice(0, colonIdx));
    const rawTool = rawName.slice(colonIdx + 1);
    const tool = rawTool.toLowerCase();
    return {
      isMcp: true,
      server,
      tool,
      rawTool,
      toolArgs: args,
      isResourceRead: tool === 'list_resources' || tool === 'read_resource'
    };
  }
  const barePrefixes = collectMcpPrefixCandidates(mcpPolicy);
  for (const prefix of barePrefixes) {
    if (lower.startsWith(`${prefix}_`)) {
      const rawTool = rawName.slice(prefix.length + 1);
      const tool = rawTool.toLowerCase();
      return {
        isMcp: true,
        server: normalizeParsedMcpServer(prefix),
        tool,
        rawTool,
        toolArgs: args,
        isResourceRead: tool === 'list_resources' || tool === 'read_resource'
      };
    }
  }
  return { isMcp: false, server: '', tool: lower, rawTool: rawName, toolArgs: args, isResourceRead: false };
}

function tokenizeToolName(toolName) {
  return String(toolName || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isConditionalReadOnlyMemorixTool(tool, rawArgs = null) {
  const args = parseJsonObjectSafe(rawArgs);
  if (args._parseError) return false;
  if (tool === 'memorix_knowledge') {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    return MEMORIX_KNOWLEDGE_READONLY_ACTIONS.has(action);
  }
  if (tool === 'memorix_continuity') {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    return MEMORIX_CONTINUITY_READONLY_ACTIONS.has(action);
  }
  if (tool === 'memorix_evidence') {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    return MEMORIX_EVIDENCE_READONLY_ACTIONS.has(action);
  }
  if (tool === 'memorix_poll') {
    if (args.markInboxRead === true) return false;
    if (String(args.markInboxRead ?? '').trim().toLowerCase() === 'true') return false;
    return true;
  }
  return false;
}

export function isReadOnlyMcpTool(rawToolName, rawArgs = null, mcpPolicy = DEFAULT_MCP_CONFIG) {
  const policy = mcpPolicy && typeof mcpPolicy === 'object' ? mcpPolicy : DEFAULT_MCP_CONFIG;
  if (policy.mode === 'off') return false;
  const parsed = parseMcpToolName(rawToolName, rawArgs, policy);
  if (!parsed.isMcp) return false;
  if (!parsed.server) return false;
  if (!isMcpServerAllowed(parsed.server, policy)) return false;
  if (parsed.isResourceRead) return true;
  const tool = parsed.tool;
  if (!tool) return false;
  const canonServer = canonicalizeMcpServerKey(parsed.server);
  const serverExact = READONLY_MCP_EXACT_TOOLS_BY_SERVER[canonServer];
  if (canonServer === 'process-tool') {
    return Boolean(serverExact && serverExact.has(tool));
  }
  if (/^byom_(?:status|stats|routes|models)$/.test(tool)) {
    return true;
  }
  if (canonServer === 'memorix') {
    const memorixTool = tool.startsWith('memorix_') ? tool : `memorix_${tool}`;
    if (serverExact && serverExact.has(memorixTool)) return true;
    if (isConditionalReadOnlyMemorixTool(memorixTool, parsed.toolArgs ?? rawArgs)) {
      return true;
    }
  } else if (serverExact && serverExact.has(tool)) {
    return true;
  }
  const tokens = tokenizeToolName(parsed.rawTool || tool);
  if (tokens.length === 0) return false;
  if (tokens.some((t) => MUTATING_MCP_TOKENS.has(t))) return false;
  return tokens.some((t) => READONLY_MCP_TOKENS.has(t));
}

export function getFilteredClaudeMcpServers(mcpPolicy = DEFAULT_MCP_CONFIG, _cwd = process.cwd()) {
  const policy = mcpPolicy && typeof mcpPolicy === 'object' ? mcpPolicy : DEFAULT_MCP_CONFIG;
  if (policy.mode === 'off') return {};
  const merged = {};
  const claudeConfigDir = (process.env.CLAUDE_CONFIG_DIR || '').trim();
  const candidates = claudeConfigDir
    ? [path.join(claudeConfigDir, '.claude.json'), path.join(claudeConfigDir, 'mcp.json')]
    : [path.join(os.homedir(), '.claude.json')];
  for (const cfgPath of candidates) {
    try {
      if (!fs.existsSync(cfgPath)) continue;
      const doc = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const servers = doc?.mcpServers;
      if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
      for (const [id, entry] of Object.entries(servers)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        merged[id] = entry;
      }
    } catch {}
  }
  const filtered = {};
  for (const [id, entry] of Object.entries(merged)) {
    if (entry.disabled === true) continue;
    if (isMcpServerAllowed(id, policy)) {
      filtered[id] = entry;
    }
  }
  return filtered;
}

export function getCodexDisableMcpArgs(mcpPolicy = null) {
  if (mcpPolicy && mcpPolicy.keepAllServers) return [];
  const codexHome = (process.env.CODEX_HOME || '').trim() || path.join(os.homedir(), '.codex');
  const cfgPath = path.join(codexHome, 'config.toml');
  try {
    if (!fs.existsSync(cfgPath)) return [];
    const text = fs.readFileSync(cfgPath, 'utf8');
    const seen = new Set();
    const args = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || !line.startsWith('[')) continue;
      // Match single-level [mcp_servers.<id>] with bare or quoted key and optional trailing comment.
      const m = line.match(/^\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\](?:\s*(?:#.*)?)?$/);
      if (!m) continue;
      const id = m[1] ?? m[2] ?? m[3];
      if (!id || !SAFE_CODEX_MCP_ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      if (mcpPolicy && isMcpServerAllowed(id, mcpPolicy)) continue;
      const keyPart = /^[A-Za-z0-9_-]+$/.test(id) ? id : JSON.stringify(id);
      args.push('-c', `mcp_servers.${keyPart}.enabled=false`);
    }
    return args;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- Pillar 4: Deterministic Static-First Prompt Builder
export function buildDeterministicReviewPrompt(changes, {
  userRequest = '',
  taskNotes = '',
  promptTemplate = null,
  prechecks = null,
  incrementalPlan = null,
  prepackedContext = null,
  mcpMode = 'readonly',
  coverage = null
} = {}) {
  const allowReadOnlyMcp = mcpMode !== 'off';
  const readOnlyRule = allowReadOnlyMcp
    ? 'STRICT READ-ONLY MODE: You are ONLY permitted to inspect/read files (plus read-only MCP tools from all MCP servers allowed by policy, e.g. `gitnexus`, `context7`, `memorix` search/detail, Atlassian get/search, read-only browser tools when enabled) and perform analysis, evaluation, critique, feedback, and review. NEVER edit, create, write, or delete files, NEVER run mutating shell commands or tests, NEVER call mutating/write MCP tools or native WebFetch/WebSearch, and NEVER spawn subagents/workflows/swarms — leave all fixes to the main agent.'
    : 'STRICT READ-ONLY MODE: You are ONLY permitted to inspect/read files and perform analysis, evaluation, critique, feedback, and review. NEVER edit, create, write, or delete files, NEVER run mutating shell commands or tests, NEVER call MCP or native WebFetch/WebSearch, and NEVER spawn subagents/workflows/swarms — leave all fixes to the main agent.';
  const depthRule = 'THOROUGH REVIEW: Pre-packed context is included below for speed, and you still have unlimited read-only access to files, callers, schemas, manifests, configs, tests, skills/rules, and allowed read-only MCP tools before concluding. BATCH INDEPENDENT READS: issue multiple independent read-only calls (`read_file` / `grep_search` / read-only MCP queries) in parallel within a single turn instead of reading one file per turn — adapting batch size to the task and available context — and conclude as soon as you have sufficient evidence for the changed code and its direct dependencies. SCOPE BOUNDARY: Restrict file reads to the current workspace/repo and the explicit target files listed in the diff (plus their direct dependencies/configs); do NOT wander into unrelated repositories or projects outside the review target. TEXT-ONLY READS: Never call read/view tools on binary or media files — video, audio, images, archives, PDFs, e.g. `.mp4`, `.mov`, `.png`, `.jpg`, `.mp3`, `.zip` — read text/source/config files only and report any needed media inspection as a limitation.';
  const convergenceRule = 'CONVERGENCE & PRACTICALITY: Focus on concrete bugs, spec gaps, and realistic security/safety defects — do NOT fail a review over contrived CTF/adversarial obfuscation or theoretical extremes outside the practical threat model. On Round 2+ confirmation passes, ONLY verify prior findings are resolved and check for regressions introduced by the new delta; do NOT expand scope onto untouched code.';
  const outputRule = 'OUTPUT FORMAT: If no concrete issue exists and the change fully satisfies the user request, reply with exactly `OK — no issues`. Otherwise report EVERY concrete issue found (no line-count cap; skip minor cosmetic nitpicks) labeled `[Critical]`, `[High]`, or `[Medium]`, including exact `file:line`, root cause, impact, and a concise fix direction.';

  // 1) STATIC PREFIX (identical byte-for-byte across rounds for high prompt-cache hit rate)
  const staticParts = [
    'Independent Reviewer: Perform a thorough, strictly read-only technical and spec-compliance review.',
    readOnlyRule,
    depthRule,
    convergenceRule,
    ...(promptTemplate?.text
      ? [
          '=== REVIEW CRITERIA (review-prompt.md) ===',
          promptTemplate.text,
          ...(/OK\s*—\s*no issues/i.test(promptTemplate.text) ? [] : ['', outputRule])
        ]
      : [outputRule])
  ];

  // 2) SEMI-STATIC SECTION (sorted repo file list + original user request)
  const semiStaticParts = [];
  if (changes.repoFiles) {
    const sortedRepoFiles = String(changes.repoFiles)
      .split(/\r?\n/)
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b))
      .join('\n');
    semiStaticParts.push('=== REPO FILES ===', sortedRepoFiles, '');
  }
  if (userRequest) {
    semiStaticParts.push('=== ORIGINAL USER REQUEST ===', userRequest, '');
  }

  // 3) DYNAMIC SECTION (pre-checks, incremental delta, diff, prepacked context, task notes)
  const dynamicParts = [];
  if (prechecks?.summaryText) {
    dynamicParts.push('=== LOCAL STATIC PRE-CHECKS ===', prechecks.summaryText, '');
  }
  if (incrementalPlan?.mode === 'incremental') {
    dynamicParts.push(
      `=== INCREMENTAL REVIEW CONTEXT (Round ${incrementalPlan.round}) ===`,
      `Previous round verdict: ${incrementalPlan.priorVerdict}`,
      `Files changed since Round ${incrementalPlan.round - 1}: ${incrementalPlan.changedSincePrev.join(', ') || '(none)'}`,
      `Files unchanged since Round ${incrementalPlan.round - 1}: ${incrementalPlan.unchangedSincePrev.join(', ') || '(none)'}`,
      incrementalPlan.priorFindings ? `Prior findings to verify:\n${incrementalPlan.priorFindings}` : '',
      incrementalPlan.deltaText ? `\n${incrementalPlan.deltaText}` : '',
      `CONVERGENCE RULE (Round ${incrementalPlan.round}): Verify every prior finding is fixed AND check ONLY for regressions introduced by the inter-round delta and its direct callers. Do NOT hunt for new speculative/adversarial edge cases on unchanged code; if all prior findings are resolved with no real regressions, reply with exactly \`OK — no issues\`.`,
      ''
    );
  }
  if (changes.truncated && changes.patchPath) {
    dynamicParts.push(
      `Notice: Changes exceeded inline budget; read "${changes.patchPath}" for the full diff.`,
      changes.text,
      ''
    );
  } else {
    dynamicParts.push(
      changes.partial
        ? '=== CHANGES (partial/truncated files may require read_file) ==='
        : '=== CHANGES (100% complete inline diff) ===',
      changes.text,
      ''
    );
  }
  if (prepackedContext?.text) {
    dynamicParts.push('=== PRE-PACKED RELATED CONTEXT (edited files, tests, imports, callers) ===', prepackedContext.text, '');
  }
  if (taskNotes) {
    dynamicParts.push('=== REVIEW SCOPE / TASK NOTES ===', taskNotes, '');
  }
  if (coverage && (coverage.partial || (Array.isArray(coverage.deferredFiles) && coverage.deferredFiles.length > 0))) {
    const reviewed = Array.isArray(coverage.reviewedFiles) ? coverage.reviewedFiles : [];
    const deferred = Array.isArray(coverage.deferredFiles) ? coverage.deferredFiles : [];
    const total = Number(coverage.totalFiles) > 0 ? Number(coverage.totalFiles) : Math.max(reviewed.length + deferred.length, 1);
    dynamicParts.push(
      '=== COVERAGE / PARTIAL SCOPE (FAIL-CLOSED) ===',
      `scope: partial — reviewed ${reviewed.length}/${total} files`,
      `reviewedFiles: ${reviewed.join(', ') || '(files in this shard)'}`,
      `deferredFiles: ${deferred.join(', ')}`,
      'PARTIAL RULE: Some changed files are deferred to another round. If you find no concrete issue in your reviewed scope, you MUST reply with exactly:',
      `PARTIAL — reviewed ${reviewed.length}/${total}; deferred: ${deferred.join(', ')}`,
      'You MUST NOT reply `OK — no issues` while coverage is partial.',
      ''
    );
  }

  return [...staticParts, '', ...semiStaticParts, ...dynamicParts].filter((s) => s !== undefined).join('\n');
}

// ---------------------------------------------------------------- Pillar 5: Parallel Multi-Worker Review (Shard + Perspective)
const REVIEW_PERSPECTIVES = Object.freeze([
  {
    id: 'perspective-1',
    label: 'Correctness & Spec',
    focus: 'Focus on business logic correctness, control/data flow bugs, edge cases, error handling, state transitions, and strict compliance with the ORIGINAL USER REQUEST. Still report any [Critical]/[High] security or integration issue you spot.'
  },
  {
    id: 'perspective-2',
    label: 'Security & Integration',
    focus: 'Focus on security/safety vulnerabilities (injection, path/symlink traversal, auth, secrets, hard deletes), caller/consumer contracts, shared schemas/manifests/configs, and cross-file regressions. Still report any [Critical]/[High] logic bug you spot.'
  },
  {
    id: 'perspective-3',
    label: 'Reliability & Edge Cases',
    focus: 'Focus on concurrency/race conditions, timeouts/stalls, resource cleanup, cross-platform (Windows/POSIX) compatibility, boundary inputs, and missing or broken test coverage. Still report any [Critical]/[High] bug you spot.'
  }
]);

export function normalizeParallelConfig(raw) {
  if (raw === false) {
    return { ...DEFAULT_PARALLEL_CONFIG, enabled: false };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_PARALLEL_CONFIG };
  }
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_PARALLEL_CONFIG.enabled;
  const rawMode = typeof raw.mode === 'string' ? raw.mode.trim().toLowerCase() : '';
  const mode = VALID_PARALLEL_MODES.has(rawMode) ? rawMode : DEFAULT_PARALLEL_CONFIG.mode;
  const rawMaxWorkers = Number(raw.maxWorkers);
  const maxWorkers = Number.isInteger(rawMaxWorkers) && rawMaxWorkers >= 1
    ? Math.min(MAX_PARALLEL_WORKERS, rawMaxWorkers)
    : DEFAULT_PARALLEL_CONFIG.maxWorkers;
  const rawMinFiles = Number(raw.minFiles);
  const minFiles = Number.isInteger(rawMinFiles) && rawMinFiles >= 2
    ? Math.min(50, rawMinFiles)
    : DEFAULT_PARALLEL_CONFIG.minFiles;
  const rawMinBytes = Number(raw.minBytes);
  const minBytes = Number.isFinite(rawMinBytes) && rawMinBytes >= 1000
    ? Math.min(500_000, Math.round(rawMinBytes))
    : DEFAULT_PARALLEL_CONFIG.minBytes;
  const synthesis = typeof raw.synthesis === 'boolean' ? raw.synthesis : DEFAULT_PARALLEL_CONFIG.synthesis;
  return { enabled, mode, maxWorkers, minFiles, minBytes, synthesis };
}

export function buildFileWeightsFromSnapshots(snapshots) {
  if (!snapshots || typeof snapshots !== 'object') return null;
  const weights = {};
  for (const [rel, snap] of Object.entries(snapshots)) {
    if (!rel || !snap || typeof snap !== 'object') continue;
    const w = Number(snap.bytes) || Number(snap.size) || (Number(snap.lines) ? Number(snap.lines) * 40 : 1);
    weights[rel] = Math.max(1, Math.round(w));
  }
  return Object.keys(weights).length > 0 ? weights : null;
}

function splitGroupByDepth(groupFiles, mode) {
  const out = new Map();
  for (const f of groupFiles) {
    let key;
    if (mode === 'subdir') {
      const parts = f.split('/').filter(Boolean);
      key = parts.length >= 3 ? `${parts[0]}/${parts[1]}` : (path.posix.dirname(f) || '(root)');
    } else {
      key = path.posix.dirname(f) || '(root)';
    }
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(f);
  }
  return out;
}

function groupFilesForSharding(files, maxWorkers = DEFAULT_MAX_WORKERS, getWeight = () => 1) {
  const targetGroups = Math.min(Math.max(2, maxWorkers), files.length);
  const grouped = new Map();
  for (const f of files) {
    let group;
    if (path.posix.isAbsolute(f) || /^[A-Za-z]:\//.test(f)) {
      group = path.posix.dirname(f) || '(root)';
    } else {
      const slash = f.indexOf('/');
      group = slash > 0 ? f.slice(0, slash) : '(root)';
    }
    if (!grouped.has(group)) grouped.set(group, []);
    grouped.get(group).push(f);
  }

  const groupWeight = (list) => list.reduce((sum, f) => sum + getWeight(f), 0);
  const totalWeight = groupWeight(files);
  const balanceThreshold = totalWeight / targetGroups;

  // Refine large/heavy groups down to 2-level subdir / full parent dir when either:
  // (a) we have fewer groups than workers, OR
  // (b) the heaviest multi-file group exceeds the balanced per-worker share (totalWeight / targetGroups)
  const triedRefine = new Set();
  const maxIterations = Math.max(16, files.length * 2);
  for (let iter = 0; iter < maxIterations; iter++) {
    const candidates = [...grouped.entries()]
      .filter(([k, list]) => list.length >= 2 && !triedRefine.has(k))
      .map(([k, list]) => ({ key: k, files: list, weight: groupWeight(list) }))
      .sort((a, b) => (b.weight - a.weight) || (b.files.length - a.files.length));
    if (candidates.length === 0) break;
    const heaviest = candidates[0];
    if (grouped.size >= targetGroups && heaviest.weight <= balanceThreshold) break;
    triedRefine.add(heaviest.key);

    let refined = splitGroupByDepth(heaviest.files, 'subdir');
    if (refined.size < 2) {
      refined = splitGroupByDepth(heaviest.files, 'fulldir');
    }
    if (refined.size >= 2) {
      grouped.delete(heaviest.key);
      for (const [subKey, subFiles] of refined.entries()) {
        if (!grouped.has(subKey)) grouped.set(subKey, []);
        grouped.get(subKey).push(...subFiles);
      }
    }
  }

  if (grouped.size >= 2) return grouped;

  // Fallback: all changed files live in the same directory -> key by full normalized path (never basename)
  const byFile = new Map();
  for (const f of files) {
    byFile.set(f, [f]);
  }
  return byFile;
}

function buildFileShards(files, maxWorkers, fileWeights = null) {
  const getWeight = (f) => {
    const w = fileWeights && typeof fileWeights === 'object' ? Number(fileWeights[f]) : 0;
    return Number.isFinite(w) && w > 0 ? w : 1;
  };
  const grouped = groupFilesForSharding(files, maxWorkers, getWeight);
  if (grouped.size < 2) return [];
  const bucketCount = Math.min(maxWorkers, grouped.size);
  const buckets = Array.from({ length: bucketCount }, () => ({
    groups: [],
    files: [],
    weight: 0
  }));
  const sortedGroups = [...grouped.entries()]
    .map(([group, groupFiles]) => ({
      group,
      files: groupFiles,
      weight: groupFiles.reduce((sum, f) => sum + getWeight(f), 0)
    }))
    .sort((a, b) => (b.weight - a.weight) || (b.files.length - a.files.length));

  for (const entry of sortedGroups) {
    buckets.sort((a, b) => (a.weight - b.weight) || (a.files.length - b.files.length));
    buckets[0].groups.push(entry.group);
    buckets[0].files.push(...entry.files);
    buckets[0].weight += entry.weight;
  }

  return buckets
    .filter((b) => b.files.length > 0)
    .map((b, idx) => ({
      id: `shard-${idx + 1}`,
      label: b.groups.length <= 3 ? b.groups.join(', ') : `${b.groups.slice(0, 2).join(', ')} +${b.groups.length - 2}`,
      files: b.files,
      focus: null
    }));
}

function buildPerspectiveShards(files, maxWorkers, diffLength, minBytes, forcedPerspective = false) {
  const desiredCount = forcedPerspective
    ? Math.min(maxWorkers, REVIEW_PERSPECTIVES.length)
    : (diffLength >= minBytes * 2 ? Math.min(maxWorkers, REVIEW_PERSPECTIVES.length) : Math.min(maxWorkers, 2));
  if (desiredCount < 2) return [];
  return REVIEW_PERSPECTIVES.slice(0, desiredCount).map((p) => ({
    id: p.id,
    label: p.label,
    files: [...files],
    focus: p.focus
  }));
}

function planAdaptiveScopeShards({ list = [], diffLength = 0, fileWeights = null, maxWorkers = DEFAULT_MAX_WORKERS, synthesis = true, adaptive = {} } = {}) {
  const attemptBudgetMs = Number(adaptive.attemptBudgetMs) > 0 ? Number(adaptive.attemptBudgetMs) : DEFAULT_ATTEMPT_TIMEOUT_MS;
  const shardAttemptTimeoutMs = Number(adaptive.shardAttemptTimeoutMs) > 0 ? Number(adaptive.shardAttemptTimeoutMs) : 0;
  const fixedOverheadChars = Math.max(0, Number(adaptive.fixedOverheadChars) || 0);
  const prepackChars = Math.max(0, Number(adaptive.prepackChars) || 0);
  const observedTokPerSec = Number(adaptive.observedTokPerSec) > 0 ? Number(adaptive.observedTokPerSec) : 0;
  const diffCharBudget = Number(adaptive.diffCharBudget) > 0
    ? Number(adaptive.diffCharBudget)
    : computeAdaptiveDiffCharBudget({ attemptBudgetMs, shardAttemptTimeoutMs, observedTokPerSec, fixedOverheadChars, prepackChars });
  const exceeds = Number(diffLength) > diffCharBudget;
  if (!exceeds && adaptive.forceOnExceed !== true) return null;
  const envMaxBatches = parsePositiveIntEnv(process.env.REVIEW_GATE_MAX_BATCHES_PER_RUN, 0, { min: 1, max: 10 });
  const configuredBatches = Number(adaptive.maxBatchesPerRun) >= 1 ? Number(adaptive.maxBatchesPerRun) : 0;
  const maxBatches = configuredBatches || envMaxBatches || 2;
  const batchLimit = Math.max(1, maxWorkers * maxBatches);
  const avgWeight = list.length > 0 ? Math.max(1, Math.round((Number(diffLength) || 0) / list.length)) : 1;
  const normalizedWeights = {};
  for (const file of list) {
    const direct = fileWeights && typeof fileWeights === 'object' ? Number(fileWeights[file]) : 0;
    const alt = fileWeights && typeof fileWeights === 'object' ? Number(fileWeights[file.replace(/\//g, '\\')]) : 0;
    const picked = Number.isFinite(direct) && direct > 0 ? direct : (Number.isFinite(alt) && alt > 0 ? alt : avgWeight);
    normalizedWeights[file] = picked;
  }
  const totalWeight = Object.values(normalizedWeights).reduce((sum, w) => sum + w, 0);
  if (totalWeight > 0 && Number(diffLength) > 0) {
    const scale = Number(diffLength) / totalWeight;
    if (scale < 0.8 || scale > 1.25) {
      for (const file of Object.keys(normalizedWeights)) {
        normalizedWeights[file] = Math.max(1, Math.round(normalizedWeights[file] * scale));
      }
    }
  }
  const ranked = rankChangedFilesByPriority({
    changedFiles: list,
    fileWeights: normalizedWeights,
    snapshots: adaptive.snapshots || null,
    userRequest: adaptive.userRequest || '',
    taskNotes: adaptive.taskNotes || '',
    priorityFiles: Array.isArray(adaptive.priorDeferredFiles) ? adaptive.priorDeferredFiles : []
  });
  if (ranked.length === 0) return null;
  const listSet = new Set(list);
  const priorReviewedSet = new Set((Array.isArray(adaptive.priorReviewedFiles) ? adaptive.priorReviewedFiles : [])
    .map((f) => String(f).replace(/\\/g, '/'))
    .filter((f) => listSet.has(f)));
  const pendingRanked = ranked.filter((r) => !priorReviewedSet.has(r.file));
  const fileDiffs = adaptive.fileDiffs || adaptive.diffByFile || null;
  const allShards = packFilesByAdaptiveBudget({
    rankedFiles: pendingRanked,
    diffCharBudget,
    maxWorkers,
    fileDiffs,
    snapshots: adaptive.snapshots || null,
    maxParts: batchLimit
  });
  if (allShards.length === 0) return null;
  const priorReviewedParts = new Set((Array.isArray(adaptive.priorReviewedParts) ? adaptive.priorReviewedParts : []).map(String).filter(Boolean));
  const pendingShards = allShards.filter((s) => !adaptiveShardCoverageKeys(s).some((k) => priorReviewedParts.has(k)));
  const selected = pendingShards.slice(0, batchLimit);
  if (selected.length === 0) return null;
  const selectedKeySet = new Set(selected.flatMap((s) => adaptiveShardCoverageKeys(s)));
  const totalPartsByFile = new Map();
  for (const s of allShards) {
    for (const f of new Set(s.files || [])) totalPartsByFile.set(f, (totalPartsByFile.get(f) || 0) + 1);
  }
  const selectedPartsByFile = new Map();
  for (const s of allShards) {
    const keys = adaptiveShardCoverageKeys(s);
    const covered = keys.length === 0 || keys.every((k) => priorReviewedParts.has(k) || selectedKeySet.has(k));
    if (!covered) continue;
    for (const f of new Set(s.files || [])) selectedPartsByFile.set(f, (selectedPartsByFile.get(f) || 0) + 1);
  }
  const fullySelected = (f) => (selectedPartsByFile.get(f) || 0) > 0
    && (selectedPartsByFile.get(f) || 0) >= (totalPartsByFile.get(f) || 0);
  const selectedFiles = list.filter((f) => fullySelected(f));
  const reviewedSet = new Set([...priorReviewedSet, ...selectedFiles]);
  const reviewedFiles = list.filter((f) => reviewedSet.has(f));
  const deferred = list.filter((f) => !reviewedSet.has(f));
  if (selected.length <= 1 && deferred.length === 0 && priorReviewedSet.size === 0 && priorReviewedParts.size === 0) return null;
  return {
    enabled: true,
    strategy: 'budget',
    maxWorkers: Math.max(1, Math.min(maxWorkers, Math.max(1, selected.length))),
    synthesis,
    shards: selected,
    deferredFiles: deferred,
    reviewedFiles,
    reviewedParts: [...new Set([...priorReviewedParts, ...selectedKeySet])],
    totalFiles: list.length,
    priorityFiles: ranked.map((r) => r.file),
    coverage: {
      totalFiles: list.length,
      reviewedFiles,
      deferredFiles: deferred,
      partial: deferred.length > 0
    },
    adaptive: {
      diffCharBudget,
      diffLength: Number(diffLength) || 0,
      batched: deferred.length > 0,
      observedTokPerSec,
      attemptBudgetMs,
      shardAttemptTimeoutMs
    }
  };
}

export function planReviewShards({
  changedFiles = [],
  diffLength = 0,
  fileWeights = null,
  forceNoShard = false,
  isContinue = false,
  isIncremental = false,
  parallelConfig = null,
  adaptive = null,
  shardAttemptTimeoutMs = 0,
  fileDiffs = null
} = {}) {
  const cfg = normalizeParallelConfig(parallelConfig);
  const envParallel = String(process.env.REVIEW_GATE_PARALLEL ?? '').trim().toLowerCase();
  const envNoShard = String(process.env.REVIEW_GATE_NO_SHARD ?? '').trim().toLowerCase();
  const envEnabledOverride = envParallel === '1' || envParallel === 'true';
  const envDisabled = process.env.REVIEW_GATE_SHARD === '0' || envNoShard === '1' || envNoShard === 'true' || envParallel === '0' || envParallel === 'false';
  const effectiveEnabled = envDisabled ? false : (envEnabledOverride ? true : cfg.enabled);
  const disabled = forceNoShard || isContinue || isIncremental || !effectiveEnabled;

  const envSynth = String(process.env.REVIEW_GATE_PARALLEL_SYNTHESIS ?? '').trim().toLowerCase();
  const synthesis = envSynth === '0' || envSynth === 'false'
    ? false
    : (envSynth === '1' || envSynth === 'true' ? true : cfg.synthesis);

  if (disabled) {
    return { enabled: false, strategy: 'single', maxWorkers: 1, synthesis, shards: [] };
  }

  const envMode = String(process.env.REVIEW_GATE_PARALLEL_MODE ?? '').trim().toLowerCase();
  const mode = VALID_PARALLEL_MODES.has(envMode) ? envMode : cfg.mode;

  const envMaxWorkers = Number(process.env.REVIEW_GATE_MAX_WORKERS);
  const maxWorkers = Number.isInteger(envMaxWorkers) && envMaxWorkers >= 1
    ? Math.min(MAX_PARALLEL_WORKERS, envMaxWorkers)
    : cfg.maxWorkers;
  if (maxWorkers < 2) {
    return { enabled: false, strategy: 'single', maxWorkers: 1, synthesis, shards: [] };
  }

  const envMinFiles = Number(process.env.REVIEW_GATE_SHARD_MIN_FILES);
  const minFiles = Number.isInteger(envMinFiles) && envMinFiles >= 1 ? Math.min(50, envMinFiles) : cfg.minFiles;
  const envMinBytes = Number(process.env.REVIEW_GATE_SHARD_MIN_BYTES);
  const minBytes = Number.isFinite(envMinBytes) && envMinBytes >= 1 ? Math.min(500_000, Math.round(envMinBytes)) : cfg.minBytes;

  const list = [...new Set((changedFiles || []).map((f) => String(f).replace(/\\/g, '/')).filter(Boolean))];
  if (list.length === 0) {
    return { enabled: false, strategy: 'single', maxWorkers: 1, synthesis, shards: [] };
  }

  if (adaptive && adaptive.enabled !== false) {
    const adaptiveInput = { ...adaptive };
    if (!(Number(adaptiveInput.shardAttemptTimeoutMs) > 0) && Number(shardAttemptTimeoutMs) > 0) {
      adaptiveInput.shardAttemptTimeoutMs = Number(shardAttemptTimeoutMs);
    }
    if (!adaptiveInput.fileDiffs && !adaptiveInput.diffByFile && fileDiffs) {
      adaptiveInput.fileDiffs = fileDiffs;
    }
    const adaptivePlan = planAdaptiveScopeShards({
      list, diffLength, fileWeights, maxWorkers, synthesis, adaptive: adaptiveInput
    });
    if (adaptivePlan) return adaptivePlan;
  }

  if (mode === 'perspective') {
    if (diffLength < minBytes && list.length < minFiles) {
      return { enabled: false, strategy: 'single', maxWorkers: 1, synthesis, shards: [] };
    }
    const shards = buildPerspectiveShards(list, maxWorkers, diffLength, minBytes, true);
    if (shards.length < 2) {
      return { enabled: false, strategy: 'single', maxWorkers: 1, synthesis, shards: [] };
    }
    return { enabled: true, strategy: 'perspective', maxWorkers, synthesis, shards };
  }

  if (mode === 'shard') {
    if (list.length < 2 || (list.length < minFiles && diffLength < minBytes)) {
      return { enabled: false, strategy: 'single', maxWorkers: 1, synthesis, shards: [] };
    }
    const shards = buildFileShards(list, maxWorkers, fileWeights);
    if (shards.length < 2) {
      return { enabled: false, strategy: 'single', maxWorkers: 1, synthesis, shards: [] };
    }
    return { enabled: true, strategy: 'shard', maxWorkers, synthesis, shards };
  }

  // mode === 'auto': prefer file/module sharding when multiple files qualify; use perspective splitting for 1-file large diffs
  if (list.length >= 2 && (list.length >= minFiles || diffLength >= minBytes)) {
    const shards = buildFileShards(list, maxWorkers, fileWeights);
    if (shards.length >= 2) {
      return { enabled: true, strategy: 'shard', maxWorkers, synthesis, shards };
    }
  }
  if (diffLength >= minBytes && list.length >= 1) {
    const shards = buildPerspectiveShards(list, maxWorkers, diffLength, minBytes, false);
    if (shards.length >= 2) {
      return { enabled: true, strategy: 'perspective', maxWorkers, synthesis, shards };
    }
  }
  return { enabled: false, strategy: 'single', maxWorkers: 1, synthesis, shards: [] };
}

export function buildShardScopeNote(shard, allChangedFiles = [], { deferredFiles = [] } = {}) {
  if (!shard || typeof shard !== 'object') return '';
  if (shard.focus) {
    return `[Perspective ${shard.id}: ${shard.label}]\n${shard.focus}`;
  }
  const assigned = Array.isArray(shard.files) ? shard.files.filter(Boolean) : [];
  const assignedSet = new Set(assigned);
  const deferredSet = new Set((deferredFiles || []).map((f) => String(f).replace(/\\/g, '/')).filter(Boolean));
  const siblings = [...new Set((allChangedFiles || []).map((f) => String(f).replace(/\\/g, '/')).filter(Boolean))]
    .filter((f) => !assignedSet.has(f) && !deferredSet.has(f));
  const lines = [`[Shard ${shard.id}: ${shard.label}]`];
  if (assigned.length > 0) {
    lines.push(`Assigned shard files (${assigned.length}): ${assigned.join(', ')}`);
  }
  if (Array.isArray(shard.hunkRanges) && shard.hunkRanges.length > 0) {
    const rangesText = shard.hunkRanges
      .filter((r) => r && r.file)
      .map((r) => `${r.file}:${r.startLine}-${r.endLine}`)
      .join(', ');
    const partText = shard.filePart ? `Part ${shard.filePart.part}/${shard.filePart.total} — ` : '';
    if (rangesText) lines.push(`${partText}Changed hunks/lines in scope for this shard: ${rangesText}`);
  } else if (shard.filePart) {
    lines.push(`Part ${shard.filePart.part}/${shard.filePart.total} of ${shard.filePart.file} (split by diff budget).`);
  }
  if (siblings.length > 0) {
    lines.push(`Other changed files reviewed concurrently by sibling shards (${siblings.length}): ${siblings.join(', ')}`);
    lines.push('Scope rule: Focus on concrete bugs, regressions, and spec compliance within your assigned shard files (still inspect related files/callers read-only as needed). Do NOT report missing deliverables handled by sibling shard files — Cross-Cutting Synthesis verifies cross-module completeness.');
  }
  if (deferredSet.size > 0) {
    lines.push(`Deferred files NOT reviewed in this run (will be reported as PARTIAL): ${[...deferredSet].join(', ')}`);
  }
  return lines.join('\n');
}

export function buildSynthesisPrompt({ allChangedFiles = [], shardReports = [], userRequest = '', taskNotes = '', prechecks = null, promptTemplate = null, strategy = 'shard', mcpMode = 'readonly', coverage = null } = {}) {
  const shardBlocks = shardReports.map((s) => `--- ${s.id} (${s.label}: ${s.files.join(', ')}) ---\n${s.text}`).join('\n\n');
  const strategyIntro = strategy === 'perspective'
    ? 'Multiple specialized review perspectives inspected the same change set in parallel below. Deduplicate overlapping findings, verify any conflicting claims read-only against the code if needed, and ensure 100% bug + spec coverage.'
    : 'Multiple module shards were reviewed in parallel below. Inspect cross-module contracts, shared schemas/types, and deduplicate findings.';
  const synthReadOnly = mcpMode !== 'off'
    ? 'STRICT READ-ONLY MODE: Inspect files or use read-only MCP query tools from servers allowed by policy if needed; NEVER edit/create/delete files, NEVER run commands, NEVER call mutating MCP or native WebFetch/WebSearch tools, NEVER spawn subagents.'
    : 'STRICT READ-ONLY MODE: Inspect files read-only if needed; NEVER edit/create/delete files, NEVER run commands, NEVER call MCP/web tools, NEVER spawn subagents.';
  return [
    'Independent Reviewer (Cross-Cutting Synthesis Pass):',
    synthReadOnly,
    strategyIntro,
    'If all workers are clean and no cross-cutting issue exists, reply with exactly `OK — no issues`. Otherwise output the consolidated `[Critical]`/`[High]`/`[Medium]` list with exact `file:line`.',
    promptTemplate?.text ? `=== REVIEW CRITERIA ===\n${promptTemplate.text}` : '',
    userRequest ? `=== ORIGINAL USER REQUEST ===\n${userRequest}` : '',
    taskNotes ? `=== REVIEW SCOPE / TASK NOTES ===\n${taskNotes}` : '',
    prechecks?.summaryText ? `=== LOCAL STATIC PRE-CHECKS ===\n${prechecks.summaryText}` : '',
    `=== ALL CHANGED FILES ===\n${allChangedFiles.join('\n')}`,
    (coverage && (coverage.partial || (coverage.deferredFiles || []).length > 0))
      ? `=== COVERAGE / PARTIAL SCOPE (FAIL-CLOSED) ===\nscope: partial — reviewed ${(coverage.reviewedFiles || []).length}/${coverage.totalFiles || allChangedFiles.length} files\ndeferredFiles: ${(coverage.deferredFiles || []).join(', ')}\nPARTIAL RULE: Reply with exactly \`PARTIAL — reviewed ${(coverage.reviewedFiles || []).length}/${coverage.totalFiles || allChangedFiles.length}; deferred: ${(coverage.deferredFiles || []).join(', ')}\` when no concrete issue is found in the reviewed scope; NEVER reply \`OK — no issues\` while coverage is partial.`
      : '',
    `=== WORKER REPORTS ===\n${shardBlocks}`
  ].filter(Boolean).join('\n\n');
}

export function mergeShardResults(shardResults = [], synthesisResult = null) {
  const isOkNoIssues = (t) => /^`?OK\s*(?:—|--|-)\s*no issues`?[.!]?$/i.test(String(t || '').trim());
  const failedShards = shardResults.filter((s) => s.failed);
  if (failedShards.length > 0) {
    const details = failedShards.map((s) => `${s.id} (${s.label}): ${s.error || 'failed'}`).join('; ');
    return {
      failed: true,
      text: `Sharded review incomplete (${details}).\n\n${shardResults.filter((s) => s.text).map((s) => `[${s.id}] ${s.text}`).join('\n\n')}`.trim()
    };
  }
  const issuesOnly = shardResults.filter((s) => !isOkNoIssues(s.text));
  if (synthesisResult) {
    const synthText = String(synthesisResult.text || '').trim();
    if (synthesisResult.failed || !synthText) {
      const reason = synthesisResult.error || 'empty or failed synthesis';
      return {
        failed: true,
        text: `Cross-cutting synthesis failed (${reason}).\n\n${shardResults.filter((s) => s.text).map((s) => `[${s.id}] ${s.text}`).join('\n\n')}`.trim()
      };
    }
    // Fail-closed: never allow synthesis to silently drop concrete findings reported by workers
    if (isOkNoIssues(synthText) && issuesOnly.length > 0) {
      return {
        failed: false,
        text: [
          '[Review Gate] Synthesis returned OK despite worker findings; preserving all worker findings below:',
          ...issuesOnly.map((s) => `### [${s.id}: ${s.label}]\n${String(s.text || '').trim()}`)
        ].join('\n\n')
      };
    }
    return { failed: false, text: synthText };
  }
  if (issuesOnly.length === 0) {
    return { failed: false, text: 'OK — no issues' };
  }
  return {
    failed: false,
    text: issuesOnly.map((s) => `### [${s.id}: ${s.label}]\n${String(s.text || '').trim()}`).join('\n\n')
  };
}

// ---------------------------------------------------------------------------
// 7. Multi-model fallback & per-model failure cooldown (circuit breaker)
// ---------------------------------------------------------------------------

export const DEFAULT_COOLDOWN_MINUTES = 30;
const MAX_COOLDOWN_MINUTES = 24 * 60;
const MAX_CONFIG_MODELS = 16;
const RATE_LIMIT_429_RE = /(?:\b(?:[a-z0-9_]*error|http(?:\/[\d.]+)?(?:[ \t_-]?(?:status|code))?|(?:http[ \t_-]?)?status(?:[ \t_-]?code)?|(?:err(?:or)?[ \t_-]?)?code|err|returned|response|failed(?:[ \t]+with)?)\b(?:\\?["'])?[ \t]*(?:[:=#][ \t]*)?(?:[\(\[][ \t]*)?(?:\\?["'])?429\b|\b429[\]\)]?[ \t]*(?:[:\-][ \t]*)?(?:[\(\[][ \t]*)?(?:too many requests|resource[ \t_-]?exhausted|rate[ \t_-]?limit(?:[a-z0-9_-]*)|(?:insufficient[ \t_-]?)?quota(?:[a-z0-9_-]*)|error)\b|(?:^|[\r\n])[ \t]*\[?429\]?(?:[ \t]*(?:$|[\r\n])|[ \t]*[:\-][ \t]*(?!\d)|[ \t]*\{)|\\?["']429[ \t]*\{|\b429\b[^\r\n]{0,80}\b(?:too many requests|resource[ \t_-]?exhausted|rate[ \t_-]?limit(?:[a-z0-9_-]*)|(?:insufficient[ \t_-]?)?quota(?:[a-z0-9_-]*)|exceeded\b[^\r\n]{0,40}\b(?:quota|rate[ \t_-]?limit))\b|\b(?:too many requests|resource[ \t_-]?exhausted|rate[ \t_-]?limit(?:[a-z0-9_-]*)|insufficient[ \t_-]?quota|quota[ \t_-]?exceeded|exceeded\b[^\r\n]{0,40}\b(?:quota|rate[ \t_-]?limit))\b[^\r\n]{0,40}(?:\([ \t]*429[ \t]*\)|\[[ \t]*429[ \t]*\])|\btoo many requests\b)/i;

export function extractHttpStatusCode(obj) {
  if (!obj || typeof obj !== 'object') return null;
  let firstCode = null;
  for (const key of ['statusCode', 'status_code', 'httpStatus', 'http_status', 'status', 'code', 'errorCode', 'error_code']) {
    const v = obj[key];
    let n = null;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 599) {
      n = v;
    } else if (typeof v === 'string') {
      const m = v.trim().match(/^(\d{3})$/);
      if (m) {
        const parsed = Number(m[1]);
        if (parsed >= 100 && parsed <= 599) n = parsed;
      }
    }
    if (n !== null) {
      if (n === 429) return 429;
      if (firstCode === null) firstCode = n;
    }
  }
  return firstCode;
}

function extractNestedHttpStatusCode(roots) {
  const seen = new Set();
  let firstCode = null;
  const visit = (val) => {
    if (!val || typeof val !== 'object' || seen.has(val)) return false;
    seen.add(val);
    if (Array.isArray(val)) {
      for (const item of val) {
        if (visit(item)) return true;
      }
      return false;
    }
    const direct = extractHttpStatusCode(val);
    if (direct !== null) {
      if (direct === 429) {
        firstCode = 429;
        return true;
      }
      if (firstCode === null) firstCode = direct;
    }
    for (const key of ['error', 'data', 'lastError', 'cause', 'response', 'errors']) {
      if (val[key] && typeof val[key] === 'object') {
        if (visit(val[key])) return true;
      }
    }
    return false;
  };
  for (const r of (Array.isArray(roots) ? roots : [roots])) {
    if (visit(r)) return 429;
  }
  return firstCode;
}

export function prefixHttpStatus(code, text) {
  const body = String(text || '').trim();
  if (code === null || code === undefined) return body;
  const prefix = `status ${code}:`;
  if (body.toLowerCase().startsWith(prefix)) return body;
  return body ? `${prefix} ${body}` : `status ${code}`;
}

export function formatStreamError(sources, { envelopes = [], fallback = '' } = {}) {
  const parts = [];
  const pushUnique = (val) => {
    const s = String(val || '').trim();
    if (s && !parts.includes(s)) parts.push(s);
  };
  const collectValue = (val, seen = new Set()) => {
    if (val === null || val === undefined || typeof val === 'boolean') return;
    if (typeof val === 'number') {
      if (Number.isFinite(val)) pushUnique(String(val));
      return;
    }
    if (typeof val === 'string') {
      pushUnique(val);
      return;
    }
    if (typeof val !== 'object' || seen.has(val)) return;
    seen.add(val);
    if (Array.isArray(val)) {
      if (val.length === 0) return;
      for (const item of val) collectValue(item, seen);
      return;
    }
    if (typeof val.message === 'string' && val.message.trim()) {
      pushUnique(val.message);
    }
    if (val.error && typeof val.error === 'object' && typeof val.error.message === 'string' && val.error.message.trim()) {
      pushUnique(val.error.message);
    }
    if (val.data && typeof val.data === 'object' && typeof val.data.message === 'string' && val.data.message.trim()) {
      pushUnique(val.data.message);
    }
    if (Object.keys(val).length === 0) return;
    try {
      const json = JSON.stringify(val);
      if (json && json !== '{}' && json !== '[]') pushUnique(json);
    } catch {}
  };

  const srcList = Array.isArray(sources) ? sources : [sources];
  const envList = Array.isArray(envelopes) ? envelopes : [envelopes];
  for (const src of srcList) {
    collectValue(src);
  }
  const code = extractNestedHttpStatusCode([...envList, ...srcList]);
  const body = parts.join('\n').trim();
  if (!body) {
    return code !== null
      ? prefixHttpStatus(code, fallback)
      : String(fallback || '').trim();
  }
  return prefixHttpStatus(code, body);
}

function extract429Snippet(text, budget) {
  const str = String(text || '').trim();
  if (!str || budget <= 0) return '';
  if (str.length <= budget) return str;
  const m = RATE_LIMIT_429_RE.exec(str);
  if (!m) return str.slice(0, budget);
  const start = Math.max(0, m.index - Math.floor(Math.max(0, budget - m[0].length) / 2));
  return str.slice(start, start + budget);
}

export function appendStreamError(prev, next, { maxChars = 4096, priority = false } = {}) {
  const prevStr = String(prev || '').trim();
  const rawNext = String(next || '').trim();
  const capPrev = () => (prevStr.length > maxChars && isRateLimit429(prevStr) ? extract429Snippet(prevStr, maxChars) : prevStr.slice(0, maxChars));
  if (!rawNext) return capPrev();
  const nextIs429 = isRateLimit429(rawNext);
  const singleCap = (priority || nextIs429) ? maxChars : Math.min(maxChars, 1536);
  const nextStr = rawNext.length > singleCap
    ? (nextIs429 ? extract429Snippet(rawNext, singleCap) : rawNext.slice(0, singleCap))
    : rawNext;
  if (!prevStr) return nextStr;
  if (prevStr.includes(nextStr)) return capPrev();
  const combined = `${prevStr}\n${nextStr}`;
  if (combined.length <= maxChars) return combined;
  const prevIs429 = isRateLimit429(prevStr);
  if (nextIs429) {
    const keepPrevLen = Math.max(0, maxChars - nextStr.length - 1);
    return keepPrevLen > 0 ? `${prevStr.slice(0, keepPrevLen)}\n${nextStr}` : extract429Snippet(nextStr, maxChars);
  }
  if (priority) {
    if (prevIs429) {
      const m = RATE_LIMIT_429_RE.exec(prevStr);
      const minKeep = Math.min(maxChars, Math.max(512, m ? m[0].length + 32 : 512));
      const keep429 = extract429Snippet(prevStr, Math.min(minKeep, Math.max(Math.floor(maxChars / 4), m ? m[0].length + 16 : 0)));
      const remForNext = Math.max(0, maxChars - keep429.length - 1);
      return remForNext > 0 ? `${keep429}\n${nextStr.slice(0, remForNext)}` : keep429.slice(0, maxChars);
    }
    const keepPrevLen = Math.max(0, maxChars - nextStr.length - 1);
    return keepPrevLen > 0 ? `${prevStr.slice(0, keepPrevLen)}\n${nextStr}` : nextStr.slice(0, maxChars);
  }
  return capPrev();
}

export function isRateLimit429(text) {
  return typeof text === 'string' && text.length > 0 && RATE_LIMIT_429_RE.test(text);
}

export function normalizeReviewGateConfig(parsed, { defaultModel = 'inherit', validateModel = null, normalizeModel = null } = {}) {
  const fallbackModel = String(defaultModel || 'inherit');
  if (!parsed || typeof parsed !== 'object') {
    return {
      enabled: true,
      model: fallbackModel,
      models: [fallbackModel],
      cooldownMinutes: DEFAULT_COOLDOWN_MINUTES,
      parallel: { ...DEFAULT_PARALLEL_CONFIG },
      mcp: normalizeMcpConfig(null),
      sessionPersistence: DEFAULT_SESSION_PERSISTENCE,
      backends: null,
      sessionReuse: null,
      allowUnenforcedOrca: false
    };
  }
  const enabled = typeof parsed.enabled === 'boolean' ? parsed.enabled : true;
  const parallel = normalizeParallelConfig(parsed.parallel);
  const mcp = normalizeMcpConfig(parsed.mcp);
  const sessionPersistence = normalizeSessionPersistence(parsed.sessionPersistence);
  const rawCooldown = parsed.cooldownMinutes;
  let cooldownMinutes = DEFAULT_COOLDOWN_MINUTES;
  if (rawCooldown !== undefined && rawCooldown !== null && rawCooldown !== '') {
    const n = Number(rawCooldown);
    if (Number.isFinite(n) && n >= 0) {
      cooldownMinutes = Math.min(MAX_COOLDOWN_MINUTES, Math.round(n * 100) / 100);
    }
  }

  const collectValid = (items) => {
    const out = [];
    const seen = new Set();
    for (const item of items) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (validateModel && !validateModel(trimmed)) continue;
      const normalized = normalizeModel ? normalizeModel(trimmed) : trimmed;
      if (!normalized) continue;
      const dedupeKey = normalized.toLowerCase();
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push(normalized);
      if (out.length >= MAX_CONFIG_MODELS) break;
    }
    return out;
  };

  let models = Array.isArray(parsed.models) ? collectValid(parsed.models) : [];
  if (models.length === 0 && typeof parsed.model === 'string') {
    models = collectValid([parsed.model]);
  }
  if (models.length === 0) {
    models.push(fallbackModel);
  }
  const backends = Array.isArray(parsed.backends) ? parsed.backends : null;
  const sessionReuse = parsed.sessionReuse && typeof parsed.sessionReuse === 'object' && !Array.isArray(parsed.sessionReuse) ? parsed.sessionReuse : null;
  const allowUnenforcedOrca = parsed.allowUnenforcedOrca === true;
  return { ...parsed, enabled, model: models[0], models, cooldownMinutes, parallel, mcp, sessionPersistence, backends, sessionReuse, allowUnenforcedOrca };
}

export function getModelCooldownPath(runner = 'default') {
  const override = (process.env.REVIEW_GATE_COOLDOWN_FILE || '').trim();
  if (override) return path.resolve(override);
  const safeRunner = String(runner || 'default').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_') || 'default';
  const baseDir = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'review-gate')
    : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'review-gate');
  return path.join(baseDir, `model-cooldown-${safeRunner}.json`);
}

export function readModelCooldowns(runner = 'default', { now = Date.now(), cooldownPath = '' } = {}) {
  const filePath = cooldownPath || getModelCooldownPath(runner);
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const active = {};
    for (const [model, entry] of Object.entries(parsed)) {
      if (!entry || typeof entry !== 'object') continue;
      const blockedUntil = Number(entry.blockedUntil);
      if (!Number.isFinite(blockedUntil) || blockedUntil <= now) continue;
      active[model] = {
        blockedUntil,
        failedAt: Number.isFinite(Number(entry.failedAt)) ? Number(entry.failedAt) : now,
        reason: typeof entry.reason === 'string' ? entry.reason : 'error',
        detail: typeof entry.detail === 'string' ? entry.detail : ''
      };
    }
    return active;
  } catch {
    return {};
  }
}

function writeModelCooldownsAtomic(filePath, state) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const payload = `${JSON.stringify(state, null, 2)}\n`;
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      try {
        fs.writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 });
      } finally {
        trashFileSafe(tmpPath);
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function markModelCooldown(runner = 'default', model, { cooldownMinutes = DEFAULT_COOLDOWN_MINUTES, reason = 'error', detail = '', now = Date.now(), cooldownPath = '' } = {}) {
  const key = String(model || '').trim();
  const mins = Number(cooldownMinutes);
  if (!key || !Number.isFinite(mins) || mins <= 0) return null;
  const filePath = cooldownPath || getModelCooldownPath(runner);
  const state = readModelCooldowns(runner, { now, cooldownPath: filePath });
  const entry = {
    blockedUntil: now + Math.round(mins * 60_000),
    failedAt: now,
    reason: String(reason || 'error').slice(0, 64),
    detail: String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 300)
  };
  state[key] = entry;
  writeModelCooldownsAtomic(filePath, state);
  return entry;
}

export function clearModelCooldown(runner = 'default', model = '*', { now = Date.now(), cooldownPath = '' } = {}) {
  const filePath = cooldownPath || getModelCooldownPath(runner);
  if (!model || model === '*') {
    writeModelCooldownsAtomic(filePath, {});
    return true;
  }
  const key = String(model).trim();
  const state = readModelCooldowns(runner, { now, cooldownPath: filePath });
  if (!(key in state)) return false;
  delete state[key];
  writeModelCooldownsAtomic(filePath, state);
  return true;
}

function getReviewGateCacheDir() {
  return process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'review-gate')
    : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'review-gate');
}

function safeRunnerName(runner) {
  return String(runner || 'default').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_') || 'default';
}

export function getWarmSessionPath(runner = 'default') {
  const override = (process.env.REVIEW_GATE_WARM_SESSION_FILE || '').trim();
  if (override) return path.resolve(override);
  return path.join(getReviewGateCacheDir(), `model-sessions-${safeRunnerName(runner)}.json`);
}

export function buildWarmSessionKey({ cwd = process.cwd(), parentSessionId = '', model = '', effort = '', agentName = '' } = {}) {
  const root = path.resolve(String(cwd || process.cwd()));
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const parent = String(parentSessionId || '').trim() || 'warm-default';
  return crypto.createHash('sha1').update(JSON.stringify({
    cwd: normRoot,
    parent,
    model: String(model || '').trim().toLowerCase(),
    effort: String(effort || '').trim().toLowerCase(),
    agentName: String(agentName || '').trim().toLowerCase()
  })).digest('hex');
}

export function readWarmSessions(runner = 'default', { now = Date.now(), idleTimeoutMinutes = 20, sessionPath = '' } = {}) {
  const filePath = sessionPath || getWarmSessionPath(runner);
  const idleMs = Math.max(1, Number(idleTimeoutMinutes) || 20) * 60_000;
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const map = parsed?.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions) ? parsed.sessions : {};
    const active = {};
    for (const [key, entry] of Object.entries(map)) {
      if (!entry || typeof entry !== 'object' || typeof entry.sessionId !== 'string' || !entry.sessionId.trim()) continue;
      const updatedAt = Number(entry.updatedAt);
      if (!Number.isFinite(updatedAt) || now - updatedAt > idleMs) continue;
      active[key] = {
        sessionId: entry.sessionId.trim(),
        model: typeof entry.model === 'string' ? entry.model : '',
        effort: typeof entry.effort === 'string' ? entry.effort : '',
        updatedAt
      };
    }
    return active;
  } catch {
    return {};
  }
}

export function getWarmSession(runner = 'default', key = '', opts = {}) {
  if (!key) return null;
  const map = readWarmSessions(runner, opts);
  const entry = map[key];
  return entry?.sessionId ? entry : null;
}

export function saveWarmSession(runner = 'default', key = '', { sessionId = '', model = '', effort = '', idleTimeoutMinutes = 20, now = Date.now(), sessionPath = '' } = {}) {
  const sid = String(sessionId || '').trim();
  if (!key || !sid || !/^[A-Za-z0-9._:-]{4,200}$/.test(sid)) return null;
  const filePath = sessionPath || getWarmSessionPath(runner);
  const current = readWarmSessions(runner, { now, idleTimeoutMinutes, sessionPath: filePath });
  current[key] = { sessionId: sid, model: String(model || ''), effort: String(effort || ''), updatedAt: now };
  const keys = Object.keys(current);
  const maxEntries = 64;
  if (keys.length > maxEntries) {
    keys.sort((a, b) => (current[a].updatedAt || 0) - (current[b].updatedAt || 0));
    for (const oldKey of keys.slice(0, keys.length - maxEntries)) delete current[oldKey];
  }
  writeModelCooldownsAtomic(filePath, { version: 1, runner: safeRunnerName(runner), sessions: current });
  return current[key];
}

export function clearWarmSession(runner = 'default', key = '', { now = Date.now(), sessionPath = '' } = {}) {
  const filePath = sessionPath || getWarmSessionPath(runner);
  const current = readWarmSessions(runner, { now, sessionPath: filePath });
  if (!key || !(key in current)) return false;
  delete current[key];
  writeModelCooldownsAtomic(filePath, { version: 1, runner: safeRunnerName(runner), sessions: current });
  return true;
}

export function getWatchdogDiagnosticsPath(runner = 'default') {
  const override = (process.env.REVIEW_GATE_WATCHDOG_FILE || '').trim();
  if (override) return path.resolve(override);
  return path.join(getReviewGateCacheDir(), `watchdog-${safeRunnerName(runner)}.json`);
}

export function writeWatchdogDiagnostic(runner = 'default', diagnosis = {}, { diagnosticPath = '' } = {}) {
  const filePath = diagnosticPath || getWatchdogDiagnosticsPath(runner);
  const event = {
    ts: new Date().toISOString(),
    runner: safeRunnerName(runner),
    reason: String(diagnosis.reason || 'stalled').slice(0, 120),
    pid: Number.isFinite(Number(diagnosis.pid)) ? Number(diagnosis.pid) : 0,
    model: String(diagnosis.model || '').slice(0, 200),
    backend: String(diagnosis.backend || '').slice(0, 40),
    stalledAfterMs: Number.isFinite(Number(diagnosis.stalledAfterMs)) ? Number(diagnosis.stalledAfterMs) : 0,
    timeoutMs: Number.isFinite(Number(diagnosis.timeoutMs)) ? Number(diagnosis.timeoutMs) : 0,
    elapsedMs: Number.isFinite(Number(diagnosis.elapsedMs)) ? Number(diagnosis.elapsedMs) : 0,
    lastActivity: String(diagnosis.lastActivity || '').replace(/\s+/g, ' ').trim().slice(0, 500),
    stderrTail: String(diagnosis.stderrTail || '').replace(/\s+/g, ' ').trim().slice(0, 500),
    action: String(diagnosis.action || 'killed').slice(0, 80),
    ...(Number.isFinite(Number(diagnosis.warningPct)) ? { warningPct: Number(diagnosis.warningPct) } : {}),
    ...(diagnosis.phase ? { phase: String(diagnosis.phase).slice(0, 80) } : {}),
    ...(Number.isFinite(Number(diagnosis.coverageReviewed)) ? { coverageReviewed: Number(diagnosis.coverageReviewed) } : {}),
    ...(Number.isFinite(Number(diagnosis.coverageTotal)) ? { coverageTotal: Number(diagnosis.coverageTotal) } : {}),
    ...(Number.isFinite(Number(diagnosis.deferredCount)) ? { deferredCount: Number(diagnosis.deferredCount) } : {}),
    ...(diagnosis.signature ? { signature: String(diagnosis.signature).slice(0, 300) } : {})
  };
  try {
    let prev = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed)) prev = parsed;
      else if (Array.isArray(parsed?.events)) prev = parsed.events;
    } catch { /* new diagnostics */ }
    const events = [...prev, event].slice(-20);
    writeModelCooldownsAtomic(filePath, { version: 1, runner: safeRunnerName(runner), updatedAt: new Date().toISOString(), events });
  } catch { /* diagnostics are best-effort */ }
  return event;
}

export function recordWatchdogTimeout(runner, diagnosis = {}, { quiet = false, diagnosticPath = '' } = {}) {
  const event = writeWatchdogDiagnostic(runner, diagnosis, { diagnosticPath });
  if (!quiet) {
    const target = event.pid > 0 ? ` pid=${event.pid}` : '';
    const backend = event.backend ? ` backend=${event.backend}` : '';
    process.stderr.write(`[Review Gate] Watchdog: ${event.runner} review stalled for ${event.stalledAfterMs || '?'}ms${backend}${target} (model=${event.model || 'inherit'}); killed and diagnosed (${event.reason})\n`);
  }
  return event;
}

export function recordWatchdogWarning(runner, diagnosis = {}, { quiet = false, thresholdPct = DEFAULT_WARNING_THRESHOLD_PCT, diagnosticPath = '' } = {}) {
  const pct = Number.isFinite(Number(diagnosis.warningPct))
    ? Number(diagnosis.warningPct)
    : (Number.isFinite(Number(thresholdPct)) ? Number(thresholdPct) : DEFAULT_WARNING_THRESHOLD_PCT);
  const event = writeWatchdogDiagnostic(runner, {
    ...diagnosis,
    warningPct: pct,
    action: diagnosis.action || 'warning'
  }, { diagnosticPath });
  if (!quiet) {
    const elapsedSec = Math.round((Number(event.elapsedMs) || 0) / 1000);
    const timeoutSec = Math.round((Number(event.timeoutMs) || 0) / 1000);
    process.stderr.write(`[Review Gate] Warning: approaching timeout (${pct}%) after ${elapsedSec}s of ${timeoutSec}s (model=${event.model || 'inherit'}) — continuing review\n`);
  }
  return event;
}

export function createReviewWatchdog({
  runner = 'default',
  pid = 0,
  model = '',
  backend = '',
  stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
  timeoutMs = 0,
  kill = null,
  onTimeout = null,
  diagnosticPath = '',
  quiet = false,
  now = Date.now
} = {}) {
  const startedAt = now();
  let lastActivityAt = startedAt;
  let lastActivity = '';
  let timer = null;
  let stopped = false;
  let fired = false;
  const ms = Number(stallTimeoutMs) > 0 ? Number(stallTimeoutMs) : 0;
  const arm = () => {
    if (stopped || ms <= 0) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (stopped || fired) return;
      fired = true;
      stopped = true;
      timer = null;
      const diagnosis = {
        reason: 'stalled_no_progress',
        pid,
        model,
        backend,
        stalledAfterMs: ms,
        timeoutMs,
        elapsedMs: now() - startedAt,
        lastActivity,
        action: 'killed'
      };
      try { if (typeof kill === 'function') kill(); } catch { /* ignore */ }
      recordWatchdogTimeout(runner, diagnosis, { quiet });
      try { if (typeof onTimeout === 'function') onTimeout(diagnosis); } catch { /* ignore */ }
    }, ms);
    timer.unref?.();
  };
  arm();
  return {
    touch(meta = '') {
      if (stopped) return;
      lastActivityAt = now();
      if (meta && typeof meta === 'string') lastActivity = meta.slice(0, 300);
      arm();
    },
    setActivity(meta = '') { this.touch(meta); },
    stop() {
      stopped = true;
      clearTimeout(timer);
      timer = null;
    },
    get fired() { return fired; },
    get lastActivityAt() { return lastActivityAt; }
  };
}

export function classifyModelFailure(result) {
  if (!result || typeof result !== 'object') {
    return { shouldCooldown: false, shouldFallback: true, reason: 'error', detail: 'missing result' };
  }
  const errCode = String(result.error?.code || '').toUpperCase();
  if (errCode === 'ENOENT' || errCode === 'EACCES') {
    return { shouldCooldown: false, shouldFallback: false, reason: 'launch_error', detail: result.error?.message || errCode };
  }
  const errorSources = [result.parsedError, result.stderr, result.error?.message]
    .filter((s) => typeof s === 'string' && s.trim());
  const stdoutText = typeof result.stdout === 'string' && result.stdout.trim() ? result.stdout : '';
  const combined = [...errorSources, ...(stdoutText ? [stdoutText] : [])].join('\n');
  const firstLine = combined.split(/\r?\n/).find((l) => l.trim()) || '';
  const rateLimitSources = (!result.timedOut && !result.stalled && stdoutText)
    ? [...errorSources, stdoutText]
    : errorSources;
  if (rateLimitSources.some((s) => isRateLimit429(s))) {
    return { shouldCooldown: true, shouldFallback: true, reason: 'quota', detail: firstLine || 'HTTP 429 rate limit' };
  }
  if (result.stalled) {
    return { shouldCooldown: false, shouldFallback: true, reason: 'stalled', detail: 'stalled without progress' };
  }
  if (result.timedOut) {
    return { shouldCooldown: false, shouldFallback: true, reason: 'timeout', detail: 'timed out' };
  }
  if (result.error) {
    return { shouldCooldown: false, shouldFallback: true, reason: 'error', detail: result.error.message || 'process error' };
  }
  return {
    shouldCooldown: false,
    shouldFallback: true,
    reason: 'error',
    detail: firstLine || (result.status !== 0 ? `exit ${result.status}` : 'empty output')
  };
}

export function classifyModelFailures(results) {
  const list = Array.isArray(results) ? results.filter(Boolean) : [];
  if (list.length === 0) return classifyModelFailure(null);
  const classified = list.map((r) => classifyModelFailure(r));
  const rateLimit = classified.find((c) => c.shouldCooldown);
  if (rateLimit) return rateLimit;
  const launchErr = classified.find((c) => c.shouldFallback === false);
  if (launchErr) return launchErr;
  return classified[0];
}

export function formatCooldownRemaining(ms) {
  const totalSec = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.ceil(totalSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h${remMins}m` : `${hrs}h`;
}

export function planModelCandidates(models, runner = 'default', { now = Date.now(), cooldownPath = '', explicitModel = '' } = {}) {
  const explicit = String(explicitModel || '').trim();
  const activeCooldowns = readModelCooldowns(runner, { now, cooldownPath });
  if (explicit) {
    return { candidates: [explicit], skipped: [], allBlocked: false, activeCooldowns };
  }
  const list = Array.isArray(models) && models.length > 0 ? models : ['inherit'];
  const available = [];
  const skipped = [];
  for (const m of list) {
    const entry = activeCooldowns[m];
    if (entry && entry.blockedUntil > now) {
      skipped.push({
        model: m,
        blockedUntil: entry.blockedUntil,
        remainingMs: entry.blockedUntil - now,
        reason: entry.reason || 'error'
      });
    } else {
      available.push(m);
    }
  }
  if (available.length > 0) {
    return { candidates: available, skipped, allBlocked: false, activeCooldowns };
  }
  // All configured models are in cooldown -> half-open fallback: try earliest-expiring first.
  const sorted = [...skipped].sort((a, b) => a.blockedUntil - b.blockedUntil);
  return {
    candidates: sorted.map((s) => s.model),
    skipped,
    allBlocked: true,
    activeCooldowns
  };
}

