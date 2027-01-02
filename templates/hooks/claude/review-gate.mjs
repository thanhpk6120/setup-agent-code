#!/usr/bin/env node
// Stop hook, PreToolUse read-only guard, and `--run` CLI runner for Claude Code:
// requires a thorough strictly read-only independent review whenever the current turn modified code/config files.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const _SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const _ACCEL_LOCAL = path.join(_SELF_DIR, 'review-gate-accel.mjs');
const _ACCEL_COMMON = path.join(_SELF_DIR, '..', 'common', 'review-gate-accel.mjs');
const _BACKENDS_LOCAL = path.join(_SELF_DIR, 'review-gate-backends.mjs');
const _BACKENDS_COMMON = path.join(_SELF_DIR, '..', 'common', 'review-gate-backends.mjs');
const _DELEGATED_LOCAL = path.join(_SELF_DIR, 'review-gate-delegated.mjs');
const _DELEGATED_COMMON = path.join(_SELF_DIR, '..', 'common', 'review-gate-delegated.mjs');
let _accelPromise = null;
let _backendsPromise = null;
let _delegatedPromise = null;
async function getAccel() {
  if (!_accelPromise) {
    _accelPromise = import(pathToFileURL(fs.existsSync(_ACCEL_LOCAL) ? _ACCEL_LOCAL : _ACCEL_COMMON).href);
  }
  return _accelPromise;
}
async function getBackends() {
  if (!_backendsPromise) {
    _backendsPromise = import(pathToFileURL(fs.existsSync(_BACKENDS_LOCAL) ? _BACKENDS_LOCAL : _BACKENDS_COMMON).href);
  }
  return _backendsPromise;
}
async function getDelegated() {
  if (!_delegatedPromise) {
    _delegatedPromise = import(pathToFileURL(fs.existsSync(_DELEGATED_LOCAL) ? _DELEGATED_LOCAL : _DELEGATED_COMMON).href);
  }
  return _delegatedPromise;
}
const FALLBACK_AGENT_ALIASES = { agy: 'antigravity', 'antigravity-cli': 'antigravity', 'claude-code': 'claude', 'codex-cli': 'codex' };
const FALLBACK_KNOWN_AGENTS = { antigravity: true, claude: true, codex: true, omp: true, dsh: true, opencode: true };
function fallbackNormalizeModelKey(rawModel, defaultAgent = 'claude', forcedEffort = '') {
  const raw = String(rawModel || '').trim();
  if (!raw) return '';
  const normAgent = (v) => { const s = String(v || '').trim().toLowerCase(); return FALLBACK_AGENT_ALIASES[s] || s; };
  let agent = normAgent(defaultAgent);
  let rest = raw;
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0) {
    const maybePrefix = normAgent(raw.slice(0, colonIdx));
    const after = raw.slice(colonIdx + 1).trim();
    if (FALLBACK_KNOWN_AGENTS[maybePrefix] && after) { agent = maybePrefix; rest = after; }
  }
  const forced = forcedEffort ? String(forcedEffort).trim().toLowerCase() : '';
  if (rest.toLowerCase() === 'inherit') return agent === 'codex' ? `${agent}:inherit` : `${agent}:inherit:${forced}`;
  const allowDash = agent === 'claude' || agent === 'antigravity';
  const m = rest.match(allowDash ? /^(.*?)(?:[:\-#])(low|medium|high|xhigh|max)$/i : /^(.*?)(?:[:\#])(low|medium|high|xhigh|max)$/i);
  const base = m && m[1] ? m[1] : rest;
  const effort = m ? m[2].toLowerCase() : '';
  const lowerBase = String(base || rest).trim().toLowerCase();
  const eff = forced || effort;
  return agent === 'codex' ? `${agent}:${lowerBase}` : `${agent}:${lowerBase}:${eff}`;
}
let normalizeModelKey = fallbackNormalizeModelKey;
let _backendsTried = false;
async function ensureBackendsForModelKeys() {
  if (_backendsTried) return normalizeModelKey;
  _backendsTried = true;
  try {
    const fn = (await getBackends()).normalizeModelKey;
    if (typeof fn === 'function') normalizeModelKey = fn;
  } catch (err) {
    process.stderr.write(`[Review Gate] Optional backends module unavailable; using fallback model-key normalization (${err?.message || err})\n`);
  }
  return normalizeModelKey;
}

const DEFAULT_PARALLEL_CONFIG = Object.freeze({
  enabled: true,
  mode: 'auto',
  maxWorkers: 3,
  minFiles: 3,
  minBytes: 25_000,
  synthesis: true
});
const VALID_PARALLEL_MODES = new Set(['auto', 'shard', 'perspective']);
const DEFAULT_CONFIG = {
  enabled: true,
  model: 'inherit',
  models: ['inherit'],
  cooldownMinutes: 30,
  parallel: { ...DEFAULT_PARALLEL_CONFIG }
};
const DEFAULT_COOLDOWN_MINUTES = 30;
const VALID_TIERS = new Set(['inherit', 'haiku', 'sonnet', 'opus']);
const EFFORT_SUFFIXES = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const RESERVED_WORDS = new Set(['on', 'off', 'enable', 'disable', 'status', 'help', 'unlock', 'parallel', 'mcp', 'sessions']);

function splitModelEffort(rawModel) {
  const raw = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!raw) return { model: '', effort: '' };
  const m = raw.match(/^(.*?)(?:[-:#])(low|medium|high|xhigh|max)$/i);
  if (!m || !m[1]) return { model: raw, effort: '' };
  const effort = m[2].toLowerCase();
  return { model: m[1], effort: EFFORT_SUFFIXES.has(effort) ? effort : '' };
}

function modelRequiresCli(rawModel) {
  const spec = splitModelEffort(stripSameAgentPrefix(rawModel));
  return !VALID_TIERS.has(spec.model.toLowerCase()) || Boolean(spec.effort);
}

function hasExplicitNonCliBackends(config) {
  if (!Array.isArray(config?.backends)) return false;
  return config.backends.some((b) => {
    const s = String(b || '').trim().toLowerCase();
    return s === 'acp' || s === 'orca';
  });
}

function stripSameAgentPrefix(rawModel) {
  return String(rawModel || '').trim().replace(/^(?:claude(?:-code)?):/i, '');
}

function configRequiresCliReview(models, config = null) {
  if (hasExplicitNonCliBackends(config)) return true;
  const list = Array.isArray(models) ? models : [];
  return list.length > 1 || list.some(modelRequiresCli);
}
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/[\]#-]{0,127}$/;
const GENERATED_FILE_RE = /(?:^|[/\\])(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.lock|Cargo\.lock|poetry\.lock|Gemfile\.lock|go\.sum)$|\.(?:min\.(?:js|css)|map|snap|svg)$/i;
const GENERATED_DIFF_EXCLUDES = [
  ':(exclude)*package-lock.json', ':(exclude)*pnpm-lock.yaml', ':(exclude)*yarn.lock',
  ':(exclude)*bun.lock', ':(exclude)*bun.lockb', ':(exclude)*composer.lock',
  ':(exclude)*Cargo.lock', ':(exclude)*poetry.lock', ':(exclude)*Gemfile.lock',
  ':(exclude)*go.sum', ':(exclude)*.min.js', ':(exclude)*.min.css',
  ':(exclude)*.map', ':(exclude)*.snap', ':(exclude)*.svg'
];
const MAX_INLINE_CHARS = 250_000;
const MAX_FILE_CHARS = 120_000;
const MAX_PATCH_CHARS = 10_000_000;
const MAX_USER_REQUEST_CHARS = 16_000;
const MAX_PROMPT_TEMPLATE_CHARS = 32_000;
const MAX_PACKET_BYTES = 2 * 1024 * 1024;
const PACKET_STALE_MS = 24 * 60 * 60 * 1000;
const PACKET_DIR_PREFIX = 'claude-review-gate-pkt-';
const LIVE_STATUS_PREFIX = 'claude-review-gate-live';
const REPORT_FILE_PREFIX = 'claude-review-gate-report';
const REPORT_TTL_MS = 2 * 60_000;
const MAX_REPORT_TEXT_CHARS = 6_000;
const LIVE_TICK_MS = 2000;
const LIVE_STALE_MS = 60_000;
const LIVE_FINISHED_TTL_MS = 20_000;
const MAX_REPO_FILES = 2_000;
const MAX_INLINE_UNTRACKED_FILES = 50;
const DEFAULT_TIMEOUT_SEC = 1800;
const DEFAULT_TIMEOUT_MS = (DEFAULT_TIMEOUT_SEC + 10) * 1000;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_READONLY_AGENT = 'advisor-readonly';
const SELF_SCRIPT = fileURLToPath(import.meta.url);
const ACTIVE_REVIEW_CHILDREN = new Set();
process.on('exit', () => {
  for (const pid of ACTIVE_REVIEW_CHILDREN) killProcessTree(pid);
  ACTIVE_REVIEW_CHILDREN.clear();
});
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  process.once(sig, () => {
    for (const pid of ACTIVE_REVIEW_CHILDREN) killProcessTree(pid);
    ACTIVE_REVIEW_CHILDREN.clear();
    process.exit(code);
  });
}
const RUN_KNOWN_FLAGS = new Set([
  '--run', '--pre-tool', '--force-readonly', '--post-tool', '--clear-cooldown', '--dry-run', '--model', '--effort', '--cwd', '--files',
  '--max-inline-chars', '--print-timeout', '--transcript', '--session', '--session-id', '--task', '--task-file', '--packet',
  '--full', '--no-cache', '--reset-checkpoint', '--continue', '--no-shard', '--no-precheck', '--'
]);

const READONLY_ALLOWED_TOOLS = new Set([
  'read',
  'grep',
  'glob',
  'ls',
  'view',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'grep_search',
  'find_by_name',
  'list_dir',
  'skill'
]);
const READONLY_DENY_REASON = '[Review Gate Read-Only] Advisor/Independent Reviewer chỉ được phép đọc file (`Read`/`Grep`/`Glob`), gọi `Skill`, và gọi MCP tool chỉ đọc trên các MCP server được phép (khi được bật); TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, chạy lệnh shell/PowerShell/test, gọi MCP ghi/xóa hay WebFetch/WebSearch, hoặc tạo subagent.';

const EDIT_TOOLS = new Set([
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'edit_file',
  'write_file'
]);

const DOC_ONLY_EXTS = new Set(['.md', '.txt', '.mdx']);

const REVIEW_TOOLS = new Set([
  'Agent',
  'Task'
]);

const READONLY_SUBAGENT_TYPES = new Set([
  'explore',
  'plan',
  'advisor-readonly',
  'research'
]);

const SHELL_TOOLS = new Set([
  'Bash',
  'PowerShell',
  'bash',
  'powershell',
  'run_command'
]);

const NODE_BINS = new Set(['node', 'node.exe']);
const NODE_ALLOWED_EXEC_FLAGS = new Set(['--no-warnings', '--no-deprecation', '--experimental-vm-modules']);
const UNSAFE_CLI_ENV_NAMES = 'NODE_OPTIONS|NODE_EXTRA_CA_CERTS|COMSPEC|PATHEXT|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|XDG_CACHE_HOME|XDG_CONFIG_HOME|TMPDIR|TEMP|TMP|CLAUDE_CONFIG_DIR|REVIEW_GATE_CLAUDE_BIN|REVIEW_GATE_AGENT|REVIEW_GATE_CONFIG|REVIEW_GATE_READONLY|REVIEW_GATE_TIMEOUT_MS|REVIEW_GATE_STALL_TIMEOUT_MS|REVIEW_GATE_PROGRESS_STALL_MS|REVIEW_GATE_TTFT_TIMEOUT_MS|REVIEW_GATE_TOOL_GRACE_MS|REVIEW_GATE_TOOL_LOOP_REPEAT|REVIEW_GATE_TOOL_LOOP_WINDOW_MS|REVIEW_GATE_WARNING_THRESHOLD_PCT|REVIEW_GATE_ATTEMPT_TIMEOUT_MS|REVIEW_GATE_SHARD_ATTEMPT_TIMEOUT_MS|REVIEW_GATE_FALLBACK_RESERVE_RATIO|REVIEW_GATE_FALLBACK_RESERVE_FLOOR_MS|REVIEW_GATE_MAX_BATCHES_PER_RUN|REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS|REVIEW_GATE_SHARD_MAX_CHARS|REVIEW_GATE_OBSERVED_TOK_PER_SEC|REVIEW_GATE_PROMPT_FILE|REVIEW_GATE_PACKET_DIR|REVIEW_GATE_TASK|REVIEW_GATE_CHECKPOINT_DIR|REVIEW_GATE_KEEP_MCP|REVIEW_GATE_MCP|REVIEW_GATE_SESSION_PERSISTENCE|REVIEW_GATE_ARCHIVE_SESSIONS|REVIEW_GATE_KEEP_SESSIONS|REVIEW_GATE_WORKER|REVIEW_GATE_ACP_BIN_[A-Z0-9_]+|REVIEW_GATE_ACP_BROKER_STATE|REVIEW_GATE_ORCA_SESSIONS|ORCA_CLI_COMMAND|ORCA_DEV_REPO_ROOT';
const UNSAFE_CLI_INLINE_ENV_NAMES = `${UNSAFE_CLI_ENV_NAMES}|PATH`;
const UNSAFE_CLI_ENV_VAR_RE = new RegExp(`\\b(?:${UNSAFE_CLI_ENV_NAMES})\\b`, 'i');
const UNSAFE_CLI_INLINE_ENV_RE = new RegExp(`(?:\\$\\{?env:|(?:env:|environment::)[\\\\/]*)(?:${UNSAFE_CLI_INLINE_ENV_NAMES})\\b|\\b(?:${UNSAFE_CLI_INLINE_ENV_NAMES})\\s*=`, 'i');
const SET_ENV_API_RE = /\bSetEnvironmentVariable\b|\[(?:System\.)?Environment\]::/i;
const SET_ENV_CALL_RE = /(?:::)\s*SetEnvironmentVariable\b|\.\s*SetEnvironmentVariable\s*\(|\[(?:System\.)?Environment\]::/i;

function getConfigPath() {
  if (process.env.REVIEW_GATE_CONFIG) return process.env.REVIEW_GATE_CONFIG;
  return path.join(path.dirname(SELF_SCRIPT), '..', 'review-gate.json');
}

function isValidEffort(raw) {
  return EFFORT_SUFFIXES.has(String(raw || '').trim().toLowerCase());
}

const CROSS_AGENT_PREFIX_RE = /^(?:antigravity(?:-cli)?|agy|codex(?:-cli)?|omp|dsh|opencode):/i;
const ANY_AGENT_PREFIX_RE = /^(?:antigravity(?:-cli)?|agy|claude(?:-code)?|codex(?:-cli)?|omp|dsh|opencode):/i;

function withEffortOverride(rawModel, effort) {
  const val = String(rawModel || '').trim();
  if (!effort || CROSS_AGENT_PREFIX_RE.test(val)) return rawModel;
  const spec = splitModelEffort(val);
  return `${spec.model}-${effort}`;
}

function isValidConfiguredModel(rawModel) {
  const val = String(rawModel || '').trim();
  if (!val) return false;
  const lower = val.toLowerCase();
  const spec = splitModelEffort(val);
  const baseLower = spec.model.toLowerCase();
  if (VALID_TIERS.has(baseLower)) return true;
  if (RESERVED_WORDS.has(lower) || RESERVED_WORDS.has(baseLower)) return false;
  return SAFE_MODEL_RE.test(val);
}

function normalizeConfiguredModel(rawModel) {
  const val = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!val) return '';
  const sameAgent = stripSameAgentPrefix(val);
  const lower = sameAgent.toLowerCase();
  if (VALID_TIERS.has(lower)) return lower;
  if (!isValidConfiguredModel(val)) return '';
  if (ANY_AGENT_PREFIX_RE.test(val)) return val;
  const spec = splitModelEffort(sameAgent);
  return spec.effort ? `${spec.model}-${spec.effort}` : sameAgent;
}

function getConfigModels(config) {
  if (Array.isArray(config?.models) && config.models.length > 0) return config.models;
  const m = typeof config?.model === 'string' ? config.model.trim() : '';
  return m ? [m] : [DEFAULT_CONFIG.model];
}

function normalizeParallelConfigLocal(raw) {
  if (raw === false) return { ...DEFAULT_PARALLEL_CONFIG, enabled: false };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_PARALLEL_CONFIG };
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_PARALLEL_CONFIG.enabled;
  const rawMode = typeof raw.mode === 'string' ? raw.mode.trim().toLowerCase() : '';
  const mode = VALID_PARALLEL_MODES.has(rawMode) ? rawMode : DEFAULT_PARALLEL_CONFIG.mode;
  const rawMax = Number(raw.maxWorkers);
  const maxWorkers = Number.isInteger(rawMax) && rawMax >= 1 ? Math.min(5, rawMax) : DEFAULT_PARALLEL_CONFIG.maxWorkers;
  const rawMinFiles = Number(raw.minFiles);
  const minFiles = Number.isInteger(rawMinFiles) && rawMinFiles >= 2 ? Math.min(50, rawMinFiles) : DEFAULT_PARALLEL_CONFIG.minFiles;
  const rawMinBytes = Number(raw.minBytes);
  const minBytes = Number.isFinite(rawMinBytes) && rawMinBytes >= 1000 ? Math.min(500_000, Math.round(rawMinBytes)) : DEFAULT_PARALLEL_CONFIG.minBytes;
  const synthesis = typeof raw.synthesis === 'boolean' ? raw.synthesis : DEFAULT_PARALLEL_CONFIG.synthesis;
  return { enabled, mode, maxWorkers, minFiles, minBytes, synthesis };
}

function loadConfig() {
  try {
    const raw = fs.readFileSync(getConfigPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_CONFIG, models: [...DEFAULT_CONFIG.models], parallel: { ...DEFAULT_PARALLEL_CONFIG }, mcp: null, sessionPersistence: 'none', backends: null, sessionReuse: null, allowUnenforcedOrca: false };
    const enabled = typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_CONFIG.enabled;
    const parallel = normalizeParallelConfigLocal(parsed.parallel);
    let cooldownMinutes = DEFAULT_COOLDOWN_MINUTES;
    if (parsed.cooldownMinutes !== undefined && parsed.cooldownMinutes !== null && parsed.cooldownMinutes !== '') {
      const n = Number(parsed.cooldownMinutes);
      if (Number.isFinite(n) && n >= 0) cooldownMinutes = Math.min(24 * 60, Math.round(n * 100) / 100);
    }
    const collectValid = (items) => {
      const out = [];
      const seen = new Set();
      for (const item of items) {
        const norm = normalizeConfiguredModel(item);
        if (!norm) continue;
        const key = norm.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(norm);
        if (out.length >= 16) break;
      }
      return out;
    };
    let models = Array.isArray(parsed.models) ? collectValid(parsed.models) : [];
    if (models.length === 0 && typeof parsed.model === 'string') {
      models = collectValid([parsed.model]);
    }
    if (models.length === 0) models.push(DEFAULT_CONFIG.model);
    const mcp = parsed.mcp !== undefined ? parsed.mcp : null;
    const sessionPersistence = parsed.sessionPersistence !== undefined ? parsed.sessionPersistence : 'none';
    const backends = Array.isArray(parsed.backends) ? parsed.backends : null;
    const sessionReuse = parsed.sessionReuse && typeof parsed.sessionReuse === 'object' ? parsed.sessionReuse : null;
    const allowUnenforcedOrca = parsed.allowUnenforcedOrca === true;
    const rawPartialBlocks = parsed.maxPartialStopBlocks;
    const partialNum = rawPartialBlocks === null || rawPartialBlocks === undefined || (typeof rawPartialBlocks === 'string' && rawPartialBlocks.trim() === '')
      ? NaN
      : Number(rawPartialBlocks);
    const maxPartialStopBlocks = Number.isInteger(partialNum) && partialNum >= 0 ? partialNum : 1;
    return { ...parsed, enabled, model: models[0], models, cooldownMinutes, parallel, mcp, sessionPersistence, backends, sessionReuse, allowUnenforcedOrca, maxPartialStopBlocks };
  } catch {
    return { ...DEFAULT_CONFIG, models: [...DEFAULT_CONFIG.models], parallel: { ...DEFAULT_PARALLEL_CONFIG }, mcp: null, sessionPersistence: 'none', backends: null, sessionReuse: null, allowUnenforcedOrca: false };
  }
}

function readStdin() {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

function extractStepText(step) {
  const raw = step?.message?.content ?? step?.content;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => (typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : '')))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function isSyntheticClaudeText(text) {
  const t = String(text || '').trimStart();
  if (!t) return true;
  return (
    t.startsWith('<local-command-')
    || t.startsWith('<command-name>')
    || t.startsWith('<SYSTEM_MESSAGE>')
    || t.startsWith('<system-reminder>')
    || t.startsWith('<task-notification>')
    || t.startsWith('Stop hook blocked termination:')
    || t.startsWith('[Review Gate]')
    || t.startsWith('[Memorix Gate]')
    || t.startsWith('[CHECK-IN REQUIRED]')
    || /^[A-Za-z0-9_.:-]+\s+hook\s+additional\s+context:/i.test(t)
    || /^The following system message was injected by a [^\n]*hook:/i.test(t)
  );
}

function isRealUserTurnStart(step) {
  if (!step || step.isMeta === true || step.isSidechain === true) return false;
  const isUserLike = step.source === 'USER_EXPLICIT' || step.type === 'user' || step.message?.role === 'user';
  if (!isUserLike) return false;
  const content = step.message?.content ?? step.content;
  if (typeof content === 'string') {
    return !isSyntheticClaudeText(content);
  }
  if (Array.isArray(content)) {
    if (content.some((c) => c && c.type === 'tool_result')) return false;
    return content.some((c) => {
      if (typeof c === 'string') return !isSyntheticClaudeText(c);
      return Boolean(c && typeof c.text === 'string' && (!c.type || c.type === 'text') && !isSyntheticClaudeText(c.text));
    });
  }
  return step.source === 'USER_EXPLICIT' && content == null;
}

function getCurrentTurnSteps(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const steps = [];
  for (const line of lines) {
    try {
      steps.push(JSON.parse(line));
    } catch {
      // Ignore partial/malformed trailing lines.
    }
  }
  let lastUserIdx = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (isRealUserTurnStart(steps[i])) {
      lastUserIdx = i;
      break;
    }
  }
  return lastUserIdx >= 0 ? steps.slice(lastUserIdx + 1) : steps;
}

function extractUserContext(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return '';
  try {
    const raw = fs.readFileSync(transcriptPath, 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const msgs = [];
    for (const line of lines) {
      let step;
      try {
        step = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRealUserTurnStart(step)) continue;
      let text = extractStepText(step).trim();
      if (!text) continue;
      const wrapped = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
      if (wrapped && wrapped[1]) text = wrapped[1].trim();
      if (!text) continue;
      if (msgs.length === 0 || msgs[msgs.length - 1] !== text) msgs.push(text);
    }
    if (msgs.length === 0) return '';
    if (msgs.length === 1) {
      return msgs[0].length > MAX_USER_REQUEST_CHARS
        ? `${msgs[0].slice(0, MAX_USER_REQUEST_CHARS)}\n... [user request truncated]`
        : msgs[0];
    }
    const pickedIdx = new Set([0]);
    for (let i = Math.max(1, msgs.length - 4); i < msgs.length; i++) pickedIdx.add(i);
    const ordered = [...pickedIdx].sort((a, b) => a - b);
    const sections = ordered.map((idx, pos) => {
      const label = idx === 0
        ? '[Initial Request]'
        : (pos === ordered.length - 1 ? '[Latest Request]' : '[Prior Clarification]');
      return `${label}\n${msgs[idx]}`;
    });
    const full = sections.join('\n\n');
    if (full.length <= MAX_USER_REQUEST_CHARS) return full;

    const latestRaw = sections[sections.length - 1];
    const latestCap = Math.min(latestRaw.length, Math.max(4000, Math.floor(MAX_USER_REQUEST_CHARS / 2)));
    const latestPart = latestRaw.length > latestCap
      ? `${latestRaw.slice(0, latestCap)}\n... [truncated]`
      : latestRaw;
    let remaining = Math.max(0, MAX_USER_REQUEST_CHARS - latestPart.length - 2);
    const headParts = [];
    for (let i = 0; i < sections.length - 1; i++) {
      if (remaining <= 40) break;
      const sec = sections[i];
      if (sec.length + 2 <= remaining) {
        headParts.push(sec);
        remaining -= (sec.length + 2);
      } else {
        headParts.push(`${sec.slice(0, Math.max(0, remaining - 20))}\n... [truncated]`);
        remaining = 0;
        break;
      }
    }
    return [...headParts, latestPart].join('\n\n');
  } catch {
    // Ignore transcript read errors.
  }
  return '';
}

function extractToolCalls(step) {
  const out = [];
  if (Array.isArray(step?.tool_calls)) {
    for (const c of step.tool_calls) {
      out.push({ id: c?.id || c?.toolCallId || '', name: c?.name || c?.toolName || '', input: c?.args || c?.arguments || c?.input || {} });
    }
  }
  const content = step?.message?.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (item && item.type === 'tool_use') {
        out.push({ id: item.id || '', name: item.name || '', input: item.input || {} });
      }
    }
  }
  return out;
}

function extractToolResultText(item) {
  const raw = item?.content;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => (typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : '')))
      .filter(Boolean)
      .join('\n');
  }
  if (raw && typeof raw === 'object' && typeof raw.text === 'string') return raw.text;
  return '';
}

function extractToolResults(step) {
  const out = [];
  const content = step?.message?.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (item && item.type === 'tool_result') {
        out.push({ toolUseId: item.tool_use_id || item.toolUseId || '', text: extractToolResultText(item) });
      }
    }
  }
  return out;
}

function extractEditedPath(input) {
  return String(input?.file_path || input?.notebook_path || input?.path || input?.Path || '');
}

function splitShellStatements(cmd, mode = 'posix', strictQuotes = true) {
  const raw = String(cmd || '');
  if (raw.includes('\0')) return [];
  if (strictQuotes && mode !== 'powershell' && /\r(?!\n)/.test(raw)) return [];
  const statements = [];
  let tokens = [];
  let cur = '';
  let startsQuoted = false;
  let hasToken = false;
  let hasSubexpr = false;
  let hasVarExpansion = false;
  let quoteChar = '';
  let prevUnquotedChar = '';
  let prevDquoteChar = '';

  const flushToken = () => {
    prevUnquotedChar = '';
    if (hasToken) {
      tokens.push({ text: cur, startsQuoted, hasSubexpr, hasVarExpansion });
      cur = '';
      startsQuoted = false;
      hasToken = false;
      hasSubexpr = false;
      hasVarExpansion = false;
    }
  };
  const flushStmt = () => {
    flushToken();
    if (tokens.length > 0) {
      statements.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (quoteChar) {
      if (quoteChar === '"' && (ch === '$' || ch === '%')) hasVarExpansion = true;
      if (quoteChar === "'") {
        if (mode === 'powershell' && ch === "'" && next === "'") {
          cur += "'";
          i += 1;
          continue;
        }
      } else if (quoteChar === '"') {
        if (mode !== 'powershell' && ch === '\\' && (next === '\n' || (next === '\r' && raw[i + 2] === '\n'))) {
          i += next === '\r' ? 2 : 1;
          continue;
        }
        if (mode === 'powershell' && ch === '`' && (next === '\n' || (next === '\r' && raw[i + 2] === '\n'))) {
          i += next === '\r' ? 2 : 1;
          continue;
        }
        if (mode !== 'powershell' && ch === '\\' && (next === '\\' || next === '"' || next === '$' || next === '`')) {
          cur += next;
          prevDquoteChar = '';
          i += 1;
          continue;
        }
        if (mode !== 'posix' && ch === '`' && (next === '`' || next === '"' || next === '$')) {
          cur += next;
          prevDquoteChar = '';
          i += 1;
          continue;
        }
        if (mode === 'powershell' && ch === '"' && next === '"') {
          cur += '"';
          prevDquoteChar = '';
          i += 1;
          continue;
        }
      }
      if (ch === quoteChar) {
        quoteChar = '';
        prevDquoteChar = '';
        prevUnquotedChar = '';
      } else {
        if (quoteChar === '"' && (ch === '$' || ch === '@') && next === '(') hasSubexpr = true;
        if (quoteChar === '"' && (prevDquoteChar === '$' || prevDquoteChar === '@') && ch === '(') hasSubexpr = true;
        if (quoteChar === '"' && mode !== 'powershell' && ch === '`') hasSubexpr = true;
        if (quoteChar === '"') prevDquoteChar = ch;
        cur += ch;
      }
      continue;
    }
    if (mode !== 'powershell' && ch === '\\' && (next === '\n' || (next === '\r' && raw[i + 2] === '\n'))) {
      i += next === '\r' ? 2 : 1;
      continue;
    }
    if (mode === 'powershell' && ch === '`' && (next === '\n' || (next === '\r' && raw[i + 2] === '\n'))) {
      flushToken();
      i += next === '\r' ? 2 : 1;
      continue;
    }
    if (
      (prevUnquotedChar === '$' && ch === "'") ||
      (ch === '$' && next === "'") ||
      (prevUnquotedChar === '@' && (ch === "'" || ch === '"')) ||
      (ch === '@' && (next === "'" || next === '"')) ||
      (prevUnquotedChar === '<' && ch === '<') ||
      (ch === '<' && next === '<')
    ) {
      return [];
    }
    if (mode !== 'powershell' && ch === '\\' && next && ['"', "'", '\\', '`', ';', '&', '|', '(', ')', '{', '}', ' ', '\t', '#'].includes(next)) {
      hasToken = true;
      cur += next;
      prevUnquotedChar = '';
      i += 1;
      continue;
    }
    if (mode !== 'posix' && ch === '`' && next && ['"', "'", '`', ';', '&', '|', '{', '}', '#', '(', ')', '<', '>', ' ', '\t'].includes(next)) {
      hasToken = true;
      cur += next;
      prevUnquotedChar = '';
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (!hasToken) startsQuoted = true;
      hasToken = true;
      prevUnquotedChar = '';
      prevDquoteChar = '';
      quoteChar = ch;
    } else if (ch === '#' && !hasToken) {
      prevUnquotedChar = '';
      while (i + 1 < raw.length && raw[i + 1] !== '\n' && !(mode === 'powershell' && raw[i + 1] === '\r')) i += 1;
    } else if (mode === 'powershell' && ch === '<' && next === '#') {
      const endIdx = raw.indexOf('#>', i + 2);
      if (endIdx === -1) {
        if (strictQuotes) return [];
        i = raw.length;
      } else {
        flushToken();
        i = endIdx + 1;
      }
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '\n' || (mode === 'powershell' && ch === '\r') || ch === '{' || ch === '}') {
      flushStmt();
    } else if (/\s/.test(ch)) {
      flushToken();
    } else {
      if (ch === '(' || ((ch === '$' || ch === '@') && next === '(') || ((prevUnquotedChar === '$' || prevUnquotedChar === '@') && ch === '(')) hasSubexpr = true;
      if (ch === '$' || ch === '%') hasVarExpansion = true;
      prevUnquotedChar = ch;
      hasToken = true;
      cur += ch;
    }
  }
  if (strictQuotes && quoteChar !== '') return [];
  flushStmt();
  return statements;
}

function stripIdentEscapes(str) {
  return String(str || '').replace(/`(?=[A-Za-z0-9_:\\/=.-])|\\(?=[A-Za-z0-9_-])/g, '');
}

function matchesWithUnescapedIdent(text, re) {
  return re.test(text) || re.test(stripIdentEscapes(text));
}

function parseReviewGateCliArgs(argv) {
  const out = {
    run: false,
    preTool: false,
    forceReadOnly: false,
    postTool: false,
    dryRun: false,
    hasUnknownFlag: false,
    hasModelFlag: false,
    hasEffortFlag: false,
    hasCwdFlag: false,
    hasPacketFlag: false,
    hasInvalidPacketFlag: false,
    hasTaskFileFlag: false,
    hasInvalidTaskFileFlag: false,
    model: '',
    effort: '',
    cwd: process.cwd(),
    maxInlineChars: 0,
    transcript: '',
    task: '',
    taskFile: '',
    packet: '',
    files: []
  };
  const isFlagLikeTok = (tok) => /^(?:\\|`)*-/.test(tok);
  const consumeValue = (idx) => {
    if (idx + 1 >= argv.length) return { value: null, nextIdx: idx };
    const candidate = argv[idx + 1];
    if (RUN_KNOWN_FLAGS.has(candidate.split('=')[0]) || (isFlagLikeTok(candidate) && /[\\`]/.test(candidate.split('=')[0]))) {
      return { value: null, nextIdx: idx };
    }
    return { value: candidate, nextIdx: idx + 1 };
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') break;
    if (a === '--run') {
      out.run = true;
    } else if (a === '--pre-tool') {
      out.preTool = true;
    } else if (a === '--force-readonly') {
      out.forceReadOnly = true;
    } else if (a === '--post-tool') {
      out.postTool = true;
    } else if (a === '--clear-cooldown') {
      out.clearCooldown = true;
    } else if (a === '--dry-run') {
      out.dryRun = true;
    } else if (a.startsWith('--model=')) {
      out.hasModelFlag = true;
      out.model = a.slice('--model='.length).trim();
    } else if (a === '--model') {
      out.hasModelFlag = true;
      const { value, nextIdx } = consumeValue(i);
      out.model = value !== null ? value.trim() : '';
      i = nextIdx;
    } else if (a.startsWith('--effort=')) {
      out.hasEffortFlag = true;
      out.effort = a.slice('--effort='.length).trim().toLowerCase();
    } else if (a === '--effort') {
      out.hasEffortFlag = true;
      const { value, nextIdx } = consumeValue(i);
      out.effort = value !== null ? value.trim().toLowerCase() : '';
      i = nextIdx;
    } else if (a.startsWith('--cwd=')) {
      const v = a.slice('--cwd='.length).trim();
      if (v) {
        out.hasCwdFlag = true;
        out.cwd = v;
      }
    } else if (a === '--cwd') {
      const { value, nextIdx } = consumeValue(i);
      if (value !== null && value.trim()) {
        out.hasCwdFlag = true;
        out.cwd = value.trim();
      }
      i = nextIdx;
    } else if (a.startsWith('--transcript=')) {
      out.transcript = a.slice('--transcript='.length);
    } else if (a === '--transcript') {
      const { value, nextIdx } = consumeValue(i);
      if (value !== null) out.transcript = value;
      i = nextIdx;
    } else if (a.startsWith('--session=')) {
      out.sessionId = a.slice('--session='.length).trim();
    } else if (a.startsWith('--session-id=')) {
      out.sessionId = a.slice('--session-id='.length).trim();
    } else if (a === '--session' || a === '--session-id') {
      const { value, nextIdx } = consumeValue(i);
      if (value !== null) out.sessionId = value.trim();
      i = nextIdx;
    } else if (a.startsWith('--task=')) {
      out.task = a.slice('--task='.length);
    } else if (a === '--task') {
      const { value, nextIdx } = consumeValue(i);
      if (value !== null) out.task = value;
      i = nextIdx;
    } else if (a.startsWith('--task-file=')) {
      out.hasTaskFileFlag = true;
      const v = a.slice('--task-file='.length).trim();
      out.taskFile = v;
      if (!v) out.hasInvalidTaskFileFlag = true;
    } else if (a === '--task-file') {
      out.hasTaskFileFlag = true;
      const { value, nextIdx } = consumeValue(i);
      const v = value !== null ? value.trim() : '';
      out.taskFile = v;
      if (!v) out.hasInvalidTaskFileFlag = true;
      i = nextIdx;
    } else if (a.startsWith('--packet=')) {
      out.hasPacketFlag = true;
      const v = a.slice('--packet='.length).trim();
      out.packet = v;
      if (!v) out.hasInvalidPacketFlag = true;
    } else if (a === '--packet') {
      out.hasPacketFlag = true;
      const { value, nextIdx } = consumeValue(i);
      const v = value !== null ? value.trim() : '';
      out.packet = v;
      if (!v) out.hasInvalidPacketFlag = true;
      i = nextIdx;
    } else if (a.startsWith('--max-inline-chars=')) {
      const n = Number(a.slice('--max-inline-chars='.length));
      if (Number.isInteger(n) && n > 0) out.maxInlineChars = n;
    } else if (a === '--max-inline-chars') {
      const { value, nextIdx } = consumeValue(i);
      if (value !== null) {
        const n = Number(value);
        if (Number.isInteger(n) && n > 0) out.maxInlineChars = n;
      }
      i = nextIdx;
    } else if (a.startsWith('--print-timeout=')) {
      // Accepted so Stop hook recognizes commands where agy's --print-timeout is passed.
    } else if (a === '--print-timeout') {
      const { nextIdx } = consumeValue(i);
      i = nextIdx;
    } else if (a === '--files') {
      while (i + 1 < argv.length && !RUN_KNOWN_FLAGS.has(argv[i + 1].split('=')[0]) && !isFlagLikeTok(argv[i + 1])) {
        out.files.push(argv[++i]);
      }
    } else if (a === '--full') {
      out.full = true;
    } else if (a === '--no-cache') {
      out.noCache = true;
    } else if (a === '--reset-checkpoint') {
      out.resetCheckpoint = true;
    } else if (a === '--continue') {
      out.cont = true;
    } else if (a === '--no-shard') {
      out.noShard = true;
    } else if (a === '--no-precheck') {
      out.noPrecheck = true;
    } else if (isFlagLikeTok(a)) {
      out.hasUnknownFlag = true;
    }
  }
  return out;
}

function isCliReviewCall(call, expectedModel = null) {
  const name = String(call?.name || call?.toolName || '');
  if (!SHELL_TOOLS.has(name)) return false;
  const input = call?.input || {};
  const cmd = String(input.command || input.CommandLine || input.cmd || '').trim();
  if (!cmd) return false;
  const statementHasUnsafeEnv = (st) => st.some((tok) =>
    matchesWithUnescapedIdent(tok.text, UNSAFE_CLI_ENV_VAR_RE) ||
    matchesWithUnescapedIdent(tok.text, UNSAFE_CLI_INLINE_ENV_RE) ||
    matchesWithUnescapedIdent(tok.text, /\bPATH\b/) ||
    matchesWithUnescapedIdent(tok.text, SET_ENV_API_RE)
  );
  const statementHasShellSubexpr = (st) => st.some((tok) => tok.hasSubexpr);
  const checkStatements = (stmts) => {
    if (stmts.length === 0) return false;
    const cmdMentionsEnvDrive = stmts.some((st) =>
      st.some((t) => matchesWithUnescapedIdent(t.text, /(?:^|[^\w/\\])env:|environment::/i) || matchesWithUnescapedIdent(t.text, SET_ENV_CALL_RE))
    );
    const hasPathVerb = (st) => {
      const rawVerb = st[0]?.text || '';
      return [rawVerb, rawVerb.split('\\').pop()].some((v) =>
        /^(?:export|set|setx|Set-Item|New-Item|Set-Variable|si|ni|sv)$/i.test(stripIdentEscapes(v))
      );
    };
    const stmtHasUnsafeEnv = (st) => statementHasUnsafeEnv(st) || st.some((tok) =>
      (cmdMentionsEnvDrive || hasPathVerb(st)) && matchesWithUnescapedIdent(tok.text, /\bPATH\b/i)
    );
    const stmtHasInlineUnsafeEnv = (st) =>
      st.some((tok) =>
        matchesWithUnescapedIdent(tok.text, UNSAFE_CLI_INLINE_ENV_RE) ||
        ((!tok.startsQuoted || tok.hasSubexpr) && matchesWithUnescapedIdent(tok.text, SET_ENV_CALL_RE))
      ) ||
      (statementHasShellSubexpr(st) && stmtHasUnsafeEnv(st));
    for (const stmt of stmts) {
      if (stmtHasInlineUnsafeEnv(stmt) || stmts.some((other) => other !== stmt && stmtHasUnsafeEnv(other))) continue;
      let idx = 0;
      while (idx < stmt.length && !stmt[idx].startsQuoted) {
        const tok = stmt[idx].text;
        if (tok === 'env' || /^REVIEW_GATE_SKIP=(?:1|true|0|false)$/i.test(tok)) {
          idx += 1;
          continue;
        }
        break;
      }
      if (idx >= stmt.length || stmt[idx].text.includes('=')) continue;
      const bin = stmt[idx].text.split(/[/\\]/).pop().toLowerCase();
      if (!NODE_BINS.has(bin) || idx + 1 >= stmt.length) continue;
      let scriptIdx = -1;
      for (let j = idx + 1; j < stmt.length; j++) {
        const tok = stmt[j];
        if (tok.text === '--') break;
        if (tok.text.startsWith('-')) {
          if (NODE_ALLOWED_EXEC_FLAGS.has(tok.text)) continue;
          break;
        }
        scriptIdx = j;
        break;
      }
      if (scriptIdx === -1) continue;
      const scriptBase = stmt[scriptIdx].text.split(/[/\\]/).pop().toLowerCase();
      if (scriptBase !== 'review-gate.mjs') continue;
      const cliParsed = parseReviewGateCliArgs(stmt.slice(scriptIdx + 1).map((t) => t.text));
      const allowedLower = expectedModel instanceof Set
        ? expectedModel
        : (Array.isArray(expectedModel)
          ? new Set(expectedModel.filter(Boolean).map((m) => String(m).toLowerCase()))
          : (expectedModel ? new Set([String(expectedModel).toLowerCase()]) : null));
      const allowedKeys = allowedLower
        ? new Set([...allowedLower].map((m) => normalizeModelKey(m, 'claude')).filter(Boolean))
        : null;
      const effortOk = !cliParsed.hasEffortFlag || isValidEffort(cliParsed.effort);
      const effectiveCliModel = cliParsed.hasModelFlag
        ? withEffortOverride(cliParsed.model, cliParsed.hasEffortFlag ? cliParsed.effort : '')
        : '';
      let modelOk;
      if (cliParsed.hasModelFlag) {
        const isCrossModel = CROSS_AGENT_PREFIX_RE.test(String(cliParsed.model || '').trim());
        const effectiveKey = allowedKeys ? normalizeModelKey(effectiveCliModel, 'claude') : '';
        modelOk = isValidConfiguredModel(effectiveCliModel) && (!cliParsed.hasEffortFlag || (!isCrossModel && effortOk)) && (!allowedKeys || allowedKeys.has(effectiveKey));
      } else if (cliParsed.hasEffortFlag) {
        const hasCrossAllowed = Boolean(allowedLower && [...allowedLower].some((m) => CROSS_AGENT_PREFIX_RE.test(m)));
        modelOk = effortOk && !hasCrossAllowed && (!allowedLower || [...allowedLower].every((m) => normalizeModelKey(m, 'claude') === normalizeModelKey(m, 'claude', cliParsed.effort)));
      } else {
        modelOk = true;
      }
      const packetOk = !cliParsed.hasPacketFlag || (!cliParsed.hasInvalidPacketFlag && Boolean(cliParsed.packet));
      const taskFileOk = !cliParsed.hasTaskFileFlag || (!cliParsed.hasInvalidTaskFileFlag && Boolean(cliParsed.taskFile));
      if (cliParsed.run && !cliParsed.dryRun && !cliParsed.preTool && !cliParsed.postTool && !cliParsed.clearCooldown && !cliParsed.hasUnknownFlag && packetOk && taskFileOk && modelOk) {
        return true;
      }
    }
    return false;
  };
  return ['posix', 'powershell'].every((mode) => checkStatements(splitShellStatements(cmd, mode, true)));
}

const SHELL_WRITE_POSIX_CMDS = new Set(['cp', 'mv', 'rm', 'rmdir', 'truncate', 'touch', 'tee', 'patch', 'install']);
const SHELL_WRITE_PS_CMDS = new Set([
  'set-content', 'add-content', 'out-file', 'set-item', 'clear-content', 'new-item',
  'copy-item', 'move-item', 'rename-item', 'remove-item', 'export-csv', 'export-clixml', 'tee-object'
]);
const SHELL_WRITE_PS_SWITCHES = new Set([
  'force', 'recurse', 'confirm', 'whatif', 'nonewline', 'append', 'passthru', 'verbose', 'debug',
  'wait', 'noqualifier', 'noclobber', 'asbytestream', 'usetransaction', 'asjob', 'compress'
]);
const SHELL_WRITE_PS_TARGET_PARAMS = new Set(['path', 'literalpath', 'destination', 'filepath', 'outfile', 'file', 'pspath', 'name']);
const SHELL_WRITE_PS_FIRST_POSITIONAL_ONLY = new Set(['set-content', 'add-content', 'out-file', 'clear-content']);
const SHELL_WRITE_SINK_RE = /^(?:\/dev\/(?:null|zero|stdout|stderr|tty|fd\/\d+)|nul|\\\\\.\\nul|\$null|con)$/i;
const SHELL_WRITE_UNKNOWN = '__RG_UNKNOWN_WRITE__';
const SHELL_WRITE_UNRESOLVED_VAR_RE = /\$(?:[A-Za-z0-9_?$!@*#-]|\{|\()|%[^%\s]+%/i;
const SHELL_WRITE_PS_OTHER_PARAMS = new Set([
  'value', 'encoding', 'itemtype', 'inputobject', 'input', 'stream', 'delimiter', 'width',
  'variable', 'filter', 'include', 'exclude', 'credential', 'erroraction', 'warningaction',
  'informationaction', 'errorvariable', 'warningvariable', 'outvariable', 'pipelinevariable',
  'argumentlist', 'computername', 'session'
]);
const SHELL_WRITE_NODE_RE = /\b(?:writeFileSync|writeFile|appendFileSync|createWriteStream|copyFileSync|renameSync|rmSync|rmdirSync|unlinkSync|mkdirSync|mkdtempSync|mkdtemp|openSync|truncateSync|ftruncateSync)\b/;
const SHELL_WRITE_PY_RE = /\bopen\s*\([^)]*,\s*(?:mode\s*=\s*)?['"][rbtu]*[wax+][rbtu+]*['"]|\.write_text\s*\(|\.write_bytes\s*\(|\bshutil\.(?:copy2?|copyfile|move)\s*\(/;
const SHELL_INLINE_LITERAL_WORDS = new Set(['true', 'false', 'null', 'undefined', 'None', 'True', 'False']);
const SHELL_INLINE_NODE_OBJECTS = new Set(['path', 'os', 'fs', 'process', 'require', 'String', 'Number', 'Boolean']);
const SHELL_INLINE_NODE_FUNCS = new Set(['require', 'join', 'resolve', 'normalize', 'tmpdir', 'mkdtempSync', 'mkdtemp']);
const SHELL_INLINE_NODE_PROPS = new Set(['join', 'resolve', 'normalize', 'dirname', 'basename', 'sep', 'delimiter', 'tmpdir', 'mkdtempSync', 'mkdtemp', 'promises', 'env', 'TMPDIR', 'TEMP', 'TMP']);
const SHELL_INLINE_PY_OBJECTS = new Set(['os', 'tempfile', 'shutil', 'pathlib', 'path', 'environ', 'ntpath', 'posixpath']);
const SHELL_INLINE_PY_FUNCS = new Set(['gettempdir', 'mkdtemp', 'mkdtempdir', 'TemporaryDirectory', 'join', 'Path', 'str', 'fspath', 'getenv']);
const SHELL_INLINE_PY_PROPS = new Set(['path', 'join', 'sep', 'gettempdir', 'mkdtemp', 'mkdtempdir', 'TemporaryDirectory', 'environ', 'get', 'getenv', 'copy', 'copy2', 'copyfile', 'move', 'rmtree', 'remove', 'unlink', 'rename', 'replace', 'mkdir', 'makedirs', 'rmdir', 'removedirs', 'write_text', 'write_bytes', 'resolve', 'absolute', 'parent', 'name']);
const SHELL_INLINE_JS_WRITE_RE = /\b(writeFileSync|writeFile|writeSync|write|writevSync|writev|appendFileSync|appendFile|createWriteStream|copyFileSync|copyFile|cpSync|cp|renameSync|rename|rmSync|rm|rmdirSync|rmdir|unlinkSync|unlink|mkdirSync|mkdir|mkdtempSync|mkdtemp|openSync|open|truncateSync|truncate|ftruncateSync|chmodSync|chmod|chownSync|chown|lchownSync|lchown|utimesSync|utimes|linkSync|link|symlinkSync|symlink)\s*\(/g;
const SHELL_INLINE_NODE_REQUIRE_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'os', 'node:os', 'path', 'node:path']);

function shellInlineStripComments(code, lang) {
  const s = String(code || '');
  let out = '';
  let quote = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < s.length) { out += s[i + 1]; i += 2; continue; }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; out += ch; i += 1; continue; }
    if (ch === '/' && next === '/' && lang === 'node') {
      while (i < s.length && s[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*' && lang === 'node') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '#' && lang === 'python') {
      while (i < s.length && s[i] !== '\n') i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function shellInlineSplitTopLevel(text, breakChars) {
  const s = String(text || '');
  const parts = [];
  let cur = '';
  let depth = 0;
  let quote = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < s.length) { cur += s[i + 1]; i += 2; continue; }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cur += ch; i += 1; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; cur += ch; i += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); cur += ch; i += 1; continue; }
    if (depth === 0 && breakChars.includes(ch)) { parts.push(cur); cur = ''; i += 1; continue; }
    cur += ch;
    i += 1;
  }
  parts.push(cur);
  return parts;
}

function shellInlineFindClosingBrace(s, openIdx) {
  let depth = 0;
  let quote = '';
  for (let i = openIdx; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

function shellInlineStripStrings(expr, lang) {
  const s = String(expr || '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch !== "'" && ch !== '"' && ch !== '`') { out += ch; i += 1; continue; }
    const q = ch;
    const isTemplate = lang === 'node' && q === '`';
    const isPyF = lang === 'python' && i > 0 && (s[i - 1] === 'f' || s[i - 1] === 'F');
    if (isPyF && out.endsWith(s[i - 1])) out = out.slice(0, -1);
    out += ' ';
    i += 1;
    while (i < s.length) {
      const c = s[i];
      if (c === '\\' && i + 1 < s.length) { i += 2; continue; }
      if (c === q) { i += 1; break; }
      if (isTemplate && c === '$' && s[i + 1] === '{') {
        const end = shellInlineFindClosingBrace(s, i + 1);
        if (end < 0) { i = s.length; break; }
        out += ` ${shellInlineStripStrings(s.slice(i + 2, end), lang)} `;
        i = end + 1;
        continue;
      }
      if (isPyF && c === '{') {
        const end = shellInlineFindClosingBrace(s, i);
        if (end < 0) { i = s.length; break; }
        out += ` ${shellInlineStripStrings(s.slice(i + 1, end), lang)} `;
        i = end + 1;
        continue;
      }
      i += 1;
    }
  }
  return out;
}

function shellInlineExtractStringLiterals(expr) {
  const s = String(expr || '');
  const out = [];
  let i = 0;
  while (i < s.length) {
    const q = s[i];
    if (q !== "'" && q !== '"' && q !== '`') { i += 1; continue; }
    let buf = '';
    i += 1;
    while (i < s.length) {
      const c = s[i];
      if (c === '\\' && i + 1 < s.length) { buf += s[i + 1]; i += 2; continue; }
      if (c === q) { i += 1; break; }
      buf += c;
      i += 1;
    }
    out.push(buf);
  }
  return out;
}

function shellInlineHasTempAnchor(expr, lang) {
  const raw = String(expr || '');
  if (/(?:^|['"`])\s*\/tmp(?:\/|['"`]|$)/.test(raw)) return true;
  if (lang === 'node') {
    if (/\b(?:os\.tmpdir|tmpdir)\s*\(/.test(raw)) return true;
    if (/\bprocess\.env\s*(?:\.\s*(?:TMPDIR|TEMP|TMP)\b|\[\s*['"](?:TMPDIR|TEMP|TMP)['"]\s*\])/i.test(raw)) return true;
    if (/\$env:(?:TMPDIR|TEMP|TMP)\b|%(?:TMPDIR|TEMP|TMP)%/i.test(raw)) return true;
    return false;
  }
  if (/\b(?:tempfile\.)?(?:gettempdir|mkdtemp|mkdtempdir|TemporaryDirectory)\s*\(/.test(raw)) return true;
  if (/\b(?:os\.(?:environ|getenv)|environ)\s*(?:\.\s*get\s*)?(?:\(\s*|\[\s*)['"](?:TMPDIR|TEMP|TMP)['"]/i.test(raw)) return true;
  if (/\$env:(?:TMPDIR|TEMP|TMP)\b|%(?:TMPDIR|TEMP|TMP)%/i.test(raw)) return true;
  return false;
}

function shellInlineExprIdentifiers(text) {
  const source = String(text || '');
  const re = /[A-Za-z_$][A-Za-z0-9_$]*/g;
  const out = [];
  let m;
  while ((m = re.exec(source))) {
    const tok = m[0];
    const before = source.slice(0, m.index).trimEnd();
    const after = source.slice(m.index + tok.length).trimStart();
    out.push({ tok, isProp: before.endsWith('.'), isCall: after.startsWith('('), isObject: after.startsWith('.') });
  }
  return out;
}

function shellInlineIsTempSafeExpr(rawExpr, tempVars, lang) {
  const expr = String(rawExpr || '').trim();
  if (!expr || expr.includes('..')) return false;
  for (const lit of shellInlineExtractStringLiterals(expr)) {
    const t = lit.trim();
    if (!t) continue;
    if (/^(?:\/|\\\\|[A-Za-z]:[\\/])/.test(t) && !/^\/tmp(?:\/|$)/i.test(t)) return false;
  }
  const stripped = shellInlineStripStrings(expr, lang);
  const ids = shellInlineExprIdentifiers(stripped);
  const objects = lang === 'node' ? SHELL_INLINE_NODE_OBJECTS : SHELL_INLINE_PY_OBJECTS;
  const funcs = lang === 'node' ? SHELL_INLINE_NODE_FUNCS : SHELL_INLINE_PY_FUNCS;
  const props = lang === 'node' ? SHELL_INLINE_NODE_PROPS : SHELL_INLINE_PY_PROPS;
  let hasTempVar = false;
  for (const { tok, isProp, isCall, isObject } of ids) {
    if (tempVars.has(tok)) { hasTempVar = true; continue; }
    if (isProp && props.has(tok)) continue;
    if (isCall && funcs.has(tok)) continue;
    if (isObject && objects.has(tok)) continue;
    if (SHELL_INLINE_LITERAL_WORDS.has(tok)) continue;
    return false;
  }
  return hasTempVar || shellInlineHasTempAnchor(expr, lang);
}

function shellInlineBindings(code, lang) {
  const bindings = [];
  for (const rawStmt of shellInlineSplitTopLevel(code, ';\n')) {
    const stmt = rawStmt.trim();
    if (!stmt) continue;
    if (lang === 'node') {
      const decl = stmt.match(/^(?:const|let|var)\s+([\s\S]+)$/);
      if (decl) {
        for (const part of shellInlineSplitTopLevel(decl[1], ',')) {
          const m = part.trim().match(/^([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/);
          if (m) bindings.push([m[1], m[2]]);
        }
        continue;
      }
      const assign = stmt.match(/^([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/);
      if (assign) bindings.push([assign[1], assign[2]]);
    } else {
      const assign = stmt.match(/^([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/);
      if (assign) bindings.push([assign[1], assign[2]]);
      const asMatch = stmt.match(/\bas\s+([A-Za-z_]\w*)/);
      if (asMatch && /TemporaryDirectory\s*\(/.test(stmt)) bindings.push([asMatch[1], 'tempfile.TemporaryDirectory()']);
    }
  }
  return bindings;
}

function shellInlineParseCallArgs(code, openIdx) {
  const args = [];
  let cur = '';
  let depth = 0;
  let quote = '';
  for (let i = openIdx + 1; i < code.length; i++) {
    const ch = code[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < code.length) { cur += code[i + 1]; i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; cur += ch; continue; }
    if (ch === ')') {
      if (depth === 0) {
        if (cur.trim() || args.length > 0) args.push(cur.trim());
        return { args, end: i };
      }
      depth -= 1;
      cur += ch;
      continue;
    }
    if (ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); cur += ch; continue; }
    if (ch === ',' && depth === 0) { args.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  return null;
}

function shellInlineCollectCalls(code, re, nameGroup = 1) {
  const out = [];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(code))) {
    const open = m.index + m[0].length - 1;
    if (code[open] !== '(') return null;
    const parsed = shellInlineParseCallArgs(code, open);
    if (!parsed) return null;
    out.push({
      name: String(m[nameGroup] || '').toLowerCase(),
      receiver: nameGroup === 1 ? '' : String(m[1] || '').trim(),
      args: parsed.args
    });
    re.lastIndex = m.index + m[0].length;
  }
  return out;
}

function shellInlineStringLiteralValue(arg) {
  const m = String(arg || '').trim().match(/^(['"])([\s\S]*)\1$/);
  return m ? m[2] : null;
}

function shellInlineScriptWritesTempOnly(rawCode, lang) {
  const code = shellInlineStripComments(rawCode, lang);
  if (lang === 'node') {
    if (/\b(?:eval|Function|child_process|execSync|execFileSync|spawnSync|execFile|spawn|fork|cluster|worker_threads)\b/.test(code)) return false;
    if (/\bimport\s*\(/.test(code)) return false;
    const requireCalls = shellInlineCollectCalls(code, /\brequire\s*\(/g);
    if (!requireCalls) return false;
    for (const call of requireCalls) {
      const mod = shellInlineStringLiteralValue(call.args[0] || '');
      if (!mod || !SHELL_INLINE_NODE_REQUIRE_MODULES.has(mod)) return false;
    }
  } else if (/\b(?:subprocess|ctypes|socket|__import__|exec|eval)\b/.test(code) || /\bos\.(?:system|popen|spawn\w*)\s*\(/.test(code)) {
    return false;
  }
  const bindings = shellInlineBindings(code, lang);
  const tempVars = new Set();
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    for (const [name, expr] of bindings) {
      if (tempVars.has(name)) continue;
      if (shellInlineIsTempSafeExpr(expr, tempVars, lang)) {
        tempVars.add(name);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const targetIsTemp = (expr) => shellInlineIsTempSafeExpr(expr, tempVars, lang);
  if (lang === 'node') {
    const calls = shellInlineCollectCalls(code, new RegExp(SHELL_INLINE_JS_WRITE_RE.source, 'g'));
    if (!calls || calls.length === 0) return false;
    const twoPathArgs = new Set(['copyfilesync', 'copyfile', 'cpsync', 'cp', 'renamesync', 'rename', 'linksync', 'link', 'symlinksync', 'symlink']);
    for (const call of calls) {
      const idxs = twoPathArgs.has(call.name) ? [0, 1] : [0];
      for (const idx of idxs) {
        if (!call.args[idx] || !targetIsTemp(call.args[idx])) return false;
      }
    }
    return true;
  }
  let sawWrite = false;
  const openCalls = shellInlineCollectCalls(code, /\bopen\s*\(/g);
  if (!openCalls) return false;
  for (const call of openCalls) {
    if (call.args.length < 2) continue;
    const modeArg = call.args[1].trim().replace(/^mode\s*=\s*/, '');
    const modeLiteral = shellInlineStringLiteralValue(modeArg);
    if (modeLiteral === null) return false;
    if (!/[wax+]/.test(modeLiteral)) continue;
    sawWrite = true;
    if (!call.args[0] || !targetIsTemp(call.args[0])) return false;
  }
  const shutilCalls = shellInlineCollectCalls(code, /\bshutil\s*\.\s*(copy2|copy|copyfile|move|rmtree)\s*\(/g);
  if (!shutilCalls) return false;
  for (const call of shutilCalls) {
    sawWrite = true;
    const idxs = call.name === 'rmtree' ? [0] : [0, 1];
    for (const idx of idxs) {
      if (!call.args[idx] || !targetIsTemp(call.args[idx])) return false;
    }
  }
  const osMutCalls = shellInlineCollectCalls(code, /\bos\s*\.\s*(remove|unlink|rename|replace|mkdir|makedirs|rmdir|removedirs|truncate|chmod|chown|link|symlink)\s*\(/g);
  if (!osMutCalls) return false;
  for (const call of osMutCalls) {
    sawWrite = true;
    const idxs = (call.name === 'rename' || call.name === 'replace' || call.name === 'link' || call.name === 'symlink') ? [0, 1] : [0];
    for (const idx of idxs) {
      if (!call.args[idx] || !targetIsTemp(call.args[idx])) return false;
    }
  }
  const methodCalls = shellInlineCollectCalls(code, /([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)\s*\.\s*(write_text|write_bytes|mkdir|unlink|rmdir)\s*\(/g, 2);
  if (!methodCalls) return false;
  for (const call of methodCalls) {
    sawWrite = true;
    if (!call.receiver || !targetIsTemp(call.receiver)) return false;
  }
  const pathMethodCalls = shellInlineCollectCalls(code, /\bPath\s*\(([^)]*)\)\s*\.\s*(write_text|write_bytes|mkdir|unlink|rmdir)\s*\(/g, 2);
  if (!pathMethodCalls) return false;
  for (const call of pathMethodCalls) {
    sawWrite = true;
    if (!call.receiver || !targetIsTemp(call.receiver)) return false;
  }
  return sawWrite;
}

function stripShellHeredocBodies(s, mode = 'posix') {
  const isPs = mode === 'powershell';
  let out = '';
  let i = 0;
  const n = s.length;
  let quote = '';
  const pending = [];
  while (i < n) {
    const ch = s[i];
    if (quote) {
      out += ch;
      if (!isPs && quote === '"' && ch === '\\' && i + 1 < n) { out += s[i + 1]; i += 2; continue; }
      if (isPs && quote === '"' && ch === '`' && i + 1 < n) { out += s[i + 1]; i += 2; continue; }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (!isPs && ch === '\\' && i + 1 < n) { out += ch + s[i + 1]; i += 2; continue; }
    if (isPs && ch === '`' && i + 1 < n) { out += ch + s[i + 1]; i += 2; continue; }
    if (ch === '#' && (i === 0 || /[\s;|&]/.test(s[i - 1]))) {
      while (i < n && s[i] !== '\n') { out += s[i]; i += 1; }
      continue;
    }
    if (ch === '$' && s[i + 1] === '(' && s[i + 2] === '(') {
      let arithDepth = 0;
      let j = i + 3;
      while (j < n) {
        if (s[j] === '(') arithDepth += 1;
        else if (s[j] === ')') {
          if (arithDepth === 0 && s[j + 1] === ')') { j += 2; break; }
          if (arithDepth > 0) arithDepth -= 1;
        }
        j += 1;
      }
      out += s.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '<' && s[i + 1] === '<' && s[i + 2] === '<') {
      out += ' __RG_HERESTRING__ ';
      i += 3;
      continue;
    }
    if (ch === '(' && s[i + 1] === '(') {
      let arithDepth = 0;
      let j = i + 2;
      while (j < n) {
        if (s[j] === '(') arithDepth += 1;
        else if (s[j] === ')') {
          if (arithDepth === 0 && s[j + 1] === ')') { j += 2; break; }
          if (arithDepth > 0) arithDepth -= 1;
        }
        j += 1;
      }
      out += s.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '@' && (s[i + 1] === "'" || s[i + 1] === '"')) {
      const q = s[i + 1];
      const end = s.indexOf(`${q}@`, i + 2);
      if (end !== -1) {
        out += ' __RG_HERESTRING__ ';
        i = end + 2;
        continue;
      }
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; i += 1; continue; }
    if (ch === '<' && s[i + 1] === '<' && s[i + 2] !== '<') {
      let j = i + 2;
      let stripTabs = false;
      if (s[j] === '-') { stripTabs = true; j += 1; }
      while (j < n && (s[j] === ' ' || s[j] === '\t')) j += 1;
      let delim = '';
      while (j < n && !/[\s;|&<>()]/.test(s[j])) {
        const c = s[j];
        if (c === "'" || c === '"') {
          const q = c;
          j += 1;
          while (j < n && s[j] !== q) {
            if (q === '"' && s[j] === '\\' && j + 1 < n) { delim += s[j + 1]; j += 2; continue; }
            delim += s[j];
            j += 1;
          }
          if (j < n) j += 1;
          continue;
        }
        if (c === '$' && s[j + 1] === "'") {
          j += 2;
          while (j < n && s[j] !== "'") {
            if (s[j] === '\\' && j + 1 < n) { delim += s[j + 1]; j += 2; continue; }
            delim += s[j];
            j += 1;
          }
          if (j < n) j += 1;
          continue;
        }
        if (c === '\\' && j + 1 < n) { delim += s[j + 1]; j += 2; continue; }
        delim += c;
        j += 1;
      }
      if (delim) pending.push({ delim, stripTabs });
      out += ' __RG_HERESTRING__ ';
      i = j;
      continue;
    }
    if (ch === '\n') {
      out += '\n';
      i += 1;
      while (pending.length) {
        const { delim, stripTabs } = pending.shift();
        while (i < n) {
          let eol = s.indexOf('\n', i);
          if (eol === -1) eol = n;
          let line = s.slice(i, eol);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          i = eol < n ? eol + 1 : n;
          const cmp = stripTabs ? line.replace(/^\t+/, '') : line;
          if (cmp === delim) break;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function normalizeAnsiCQuotes(s) {
  let out = '';
  let i = 0;
  const n = s.length;
  let quote = '';
  while (i < n) {
    const c = s[i];
    if (quote) {
      out += c;
      if (c === '\\' && quote !== "'" && i + 1 < n) { out += s[i + 1]; i += 2; continue; }
      if (c === quote) quote = '';
      i += 1;
      continue;
    }
    if (c === '\\' && i + 1 < n) { out += c + s[i + 1]; i += 2; continue; }
    if (c === '"' || c === "'") { quote = c; out += c; i += 1; continue; }
    if (c === '$' && s[i + 1] === "'") {
      let j = i + 2;
      let content = '';
      while (j < n && s[j] !== "'") {
        if (s[j] === '\\' && j + 1 < n) { content += s[j + 1]; j += 2; continue; }
        content += s[j];
        j += 1;
      }
      if (j < n) j += 1;
      out += `"${content.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      i = j;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

function prepareShellForWriteScan(rawCmd, mode = 'posix') {
  // Remove fd duplications (2>&1, >&2, >&-) before splitting on '&'.
  const s = normalizeAnsiCQuotes(String(rawCmd || '')).replace(/\r(?!\n)/g, '\n').replace(/(?:[0-9*]+)?>&(?:[0-9]+|-)/g, ' ');
  return stripShellHeredocBodies(s, mode);
}

function shellRedirectWriteTargets(raw, mode = 'posix') {
  const isPs = mode === 'powershell';
  const targets = [];
  let i = 0;
  const n = raw.length;
  let quote = '';
  const isWordBreak = (c) => /[\s;|&()<>]/.test(c);
  while (i < n) {
    const ch = raw[i];
    if (quote) {
      if (isPs) {
        if (quote === '"' && ch === '`' && i + 1 < n) { i += 2; continue; }
      } else if (quote === '"' && ch === '\\' && i + 1 < n) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (!isPs && ch === '\\' && i + 1 < n) { i += 2; continue; }
    if (isPs && ch === '`' && i + 1 < n) { i += 2; continue; }
    if (ch === '"' || ch === "'") { quote = ch; i += 1; continue; }
    if (ch === '#' && (i === 0 || /[\s;|&]/.test(raw[i - 1]))) {
      while (i < n && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '$' && raw[i + 1] === '(' && raw[i + 2] === '(') {
      let arithDepth = 0;
      let j = i + 3;
      while (j < n) {
        if (raw[j] === '(') arithDepth += 1;
        else if (raw[j] === ')') {
          if (arithDepth === 0 && raw[j + 1] === ')') { j += 2; break; }
          if (arithDepth > 0) arithDepth -= 1;
        }
        j += 1;
      }
      i = j;
      continue;
    }
    if (ch === '[' && raw[i + 1] === '[') {
      const end = raw.indexOf(']]', i + 2);
      if (end !== -1) { i = end + 2; continue; }
      i += 2;
      continue;
    }
    if (ch === '(' && raw[i + 1] === '(') {
      let arithDepth = 0;
      let j = i + 2;
      while (j < n) {
        if (raw[j] === '(') arithDepth += 1;
        else if (raw[j] === ')') {
          if (arithDepth === 0 && raw[j + 1] === ')') { j += 2; break; }
          if (arithDepth > 0) arithDepth -= 1;
        }
        j += 1;
      }
      i = j;
      continue;
    }
    if (ch !== '>') { i += 1; continue; }
    let j = i + 1;
    if (raw[j] === '>') j += 1;
    const after = raw[j];
    if (after === '(') {
      targets.push({ target: '', quoted: false, force: true });
      i = j + 1;
      continue;
    }
    if (after === '|') {
      j += 1;
    } else if (after === '&') {
      let k = j + 1;
      while (k < n && (raw[k] === ' ' || raw[k] === '\t')) k += 1;
      if (k < n && /[0-9-]/.test(raw[k])) {
        while (k < n && /[0-9-]/.test(raw[k])) k += 1;
        i = k;
        continue;
      }
      j += 1;
    }
    while (j < n && (raw[j] === ' ' || raw[j] === '\t')) j += 1;
    let word = '';
    let q2 = '';
    let quoted = false;
    let hasVarExpansion = false;
    let percentVar = false;
    while (j < n) {
      const c = raw[j];
      if (q2) {
        if (q2 === '"' && (c === '$' || c === '%')) hasVarExpansion = true;
        if (isPs) {
          if (q2 === '"' && c === '`' && j + 1 < n) { word += raw[j + 1]; j += 2; continue; }
          if (q2 === "'" && c === "'" && raw[j + 1] === "'") { word += "'"; j += 2; continue; }
        } else if (q2 === '"' && c === '\\' && j + 1 < n) {
          const nxt = raw[j + 1];
          if (nxt === '"' || nxt === '\\' || nxt === '$' || nxt === '`' || nxt === '\n') word += nxt;
          else word += `\\${nxt}`;
          j += 2;
          continue;
        }
        if (c === q2) { q2 = ''; j += 1; continue; }
        word += c;
        j += 1;
        continue;
      }
      if (percentVar) {
        word += c;
        if (c === '%') percentVar = false;
        j += 1;
        continue;
      }
      if (c === '%') {
        let k = j + 1;
        while (k < n && raw[k] !== '%' && !/\s/.test(raw[k])) k += 1;
        if (k < n && raw[k] === '%') {
          percentVar = true;
          hasVarExpansion = true;
          word += c;
          j += 1;
          continue;
        }
      }
      if (c === '"' || c === "'") { q2 = c; quoted = true; j += 1; continue; }
      if (isPs) {
        if (c === '`' && j + 1 < n) { word += raw[j + 1]; quoted = true; j += 2; continue; }
      } else if (c === '\\' && j + 1 < n) {
        const nxt = raw[j + 1];
        if (isWordBreak(nxt) || nxt === '"' || nxt === "'" || nxt === '\\' || nxt === '$' || nxt === '`') {
          word += nxt;
          quoted = true;
        } else {
          word += `\\${nxt}`;
        }
        j += 2;
        continue;
      }
      if (c === '$') hasVarExpansion = true;
      if (isWordBreak(c)) break;
      word += c;
      j += 1;
    }
    targets.push({ target: word, quoted, hasVarExpansion, force: false });
    i = j;
  }
  return targets;
}

function shellInlineEvalCode(args, flags) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (flags.includes(a)) return args.slice(i + 1).join(' ');
    for (const f of flags) {
      if (a.startsWith(`${f}=`)) return a.slice(f.length + 1);
    }
  }
  return '';
}

function shellWriteTargetsFromStatement(stmt, depth, shellMode = '') {
  const found = [];
  let sawWrite = false;
  const addTarget = (raw, quoted = false, hasVarExpansion = false) => {
    const t = String(raw || '').trim().replace(/^['"]+|['"]+$/g, '');
    if (!t || t === '__RG_HERESTRING__' || t === SHELL_WRITE_UNKNOWN) return false;
    if (!quoted && SHELL_WRITE_SINK_RE.test(t)) return false;
    if (hasVarExpansion && SHELL_WRITE_UNRESOLVED_VAR_RE.test(t)) {
      found.push(SHELL_WRITE_UNKNOWN);
      return true;
    }
    found.push(t);
    return true;
  };
  const addToken = (tok) => addTarget(tok?.text, Boolean(tok?.startsQuoted), Boolean(tok?.hasVarExpansion));
  const addAll = (list) => {
    let hit = false;
    for (const a of list) if (addTarget(a, false)) hit = true;
    return hit;
  };
  const addTokens = (tokens) => {
    let hit = false;
    for (const tok of tokens) if (addToken(tok)) hit = true;
    return hit;
  };
  const absorbNested = (nested) => {
    if (nested === null) return false;
    let hit = false;
    if (nested.length === 0 || nested.includes(SHELL_WRITE_UNKNOWN)) {
      found.push(SHELL_WRITE_UNKNOWN);
      hit = true;
    }
    for (const t of nested) {
      if (t !== SHELL_WRITE_UNKNOWN && addTarget(t, true)) hit = true;
    }
    return hit;
  };
  let idx = 0;
  while (idx < stmt.length && !stmt[idx].startsQuoted) {
    const txt = stmt[idx].text;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(txt)) { idx += 1; continue; }
    if (/^(?:env|command|exec|nohup|time|sudo)$/i.test(txt)) { idx += 1; continue; }
    if (txt === '!') { idx += 1; continue; }
    break;
  }
  if (idx >= stmt.length) return null;
  const rawName = stmt[idx].text;
  if (!rawName || rawName.startsWith('-')) return null;
  const bin = rawName.split(/[/\\]/).pop().toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
  const argTokens = stmt.slice(idx + 1);
  const args = argTokens.map((t) => t.text);
  const flaglessTokens = argTokens.filter((t) => t.text && !t.text.startsWith('-') && t.text !== '-' && !t.text.startsWith('<') && t.text !== '>' && t.text !== '>>');

  if (bin === 'powershell' || bin === 'pwsh' || bin === 'cmd') {
    const lower = args.map((a) => a.toLowerCase());
    const ci = lower.findIndex((a) => a === '-command' || a === '-c' || a === '--command' || a === '/c' || a === '/k');
    const hasHereString = args.includes('__RG_HERESTRING__');
    if (ci !== -1 && args[ci + 1]) {
      let script = args.slice(ci + 1).join(' ');
      if (bin !== 'cmd') script = script.replace(/`(.)/gs, '$1');
      const nested = shellWriteTargets(script, depth + 1, bin === 'cmd' ? '' : 'powershell');
      if (absorbNested(nested)) { sawWrite = true; return found; }
    }
    if (hasHereString) { sawWrite = true; found.push(SHELL_WRITE_UNKNOWN); return found; }
    return null;
  }
  if (bin === 'bash' || bin === 'sh' || bin === 'zsh' || bin === 'dash' || bin === 'ksh') {
    const ci = args.findIndex((a) => a === '-c' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
    const hasHereString = args.includes('__RG_HERESTRING__');
    if (ci !== -1 && args[ci + 1]) {
      const nested = shellWriteTargets(args[ci + 1], depth + 1, 'posix');
      if (absorbNested(nested)) { sawWrite = true; return found; }
    }
    if (hasHereString) { sawWrite = true; found.push(SHELL_WRITE_UNKNOWN); return found; }
    return null;
  }

  if (SHELL_WRITE_PS_CMDS.has(bin)) {
    const envDrive = stmt.some((t) =>
      /(?:^|\\)(?:env|environment|function|variable|alias):/i.test(stripIdentEscapes(t.text))
    );
    if (envDrive) return null;
    const positional = [];
    const allKnownPsParams = [...SHELL_WRITE_PS_TARGET_PARAMS, ...SHELL_WRITE_PS_SWITCHES, ...SHELL_WRITE_PS_OTHER_PARAMS];
    for (let j = idx + 1; j < stmt.length; j++) {
      const tok = stmt[j];
      const t = tok.text;
      const nextTok = stmt[j + 1];
      if ((t.startsWith('-') && !t.startsWith('--')) || t.startsWith('--')) {
        const longForm = t.startsWith('--');
        const dashless = t.replace(/^-+/, '');
        const sepIdx = dashless.indexOf(longForm ? '=' : ':');
        const param = (sepIdx === -1 ? dashless : dashless.slice(0, sepIdx)).toLowerCase();
        const inlineVal = sepIdx === -1 ? null : dashless.slice(sepIdx + 1);
        let kind = SHELL_WRITE_PS_TARGET_PARAMS.has(param)
          ? 'target'
          : (SHELL_WRITE_PS_SWITCHES.has(param) || SHELL_WRITE_PS_OTHER_PARAMS.has(param) ? 'other' : '');
        if (!kind) {
          const tp = [...SHELL_WRITE_PS_TARGET_PARAMS].some((n) => n.startsWith(param));
          const op = [...SHELL_WRITE_PS_SWITCHES, ...SHELL_WRITE_PS_OTHER_PARAMS].some((n) => n.startsWith(param));
          if (tp && !op) kind = 'target';
          else if (op && !tp) kind = 'other';
          else {
            positional.push({ text: SHELL_WRITE_UNKNOWN, startsQuoted: false });
            continue;
          }
        }
        if (kind === 'target') {
          if (inlineVal !== null && inlineVal !== '') positional.push({ text: inlineVal, startsQuoted: tok.startsQuoted, hasVarExpansion: tok.hasVarExpansion });
          else if (nextTok && !nextTok.text.startsWith('-')) { positional.push(nextTok); j += 1; }
        } else if (inlineVal === null) {
          const exactSwitch = SHELL_WRITE_PS_SWITCHES.has(param);
          const prefSwitch = !exactSwitch && !SHELL_WRITE_PS_OTHER_PARAMS.has(param)
            && [...SHELL_WRITE_PS_SWITCHES].some((n) => n.startsWith(param));
          if (!exactSwitch && !prefSwitch && nextTok && !nextTok.text.startsWith('-')) j += 1;
        }
        continue;
      }
      positional.push(tok);
    }
    const targets = SHELL_WRITE_PS_FIRST_POSITIONAL_ONLY.has(bin) ? positional.slice(0, 1) : positional;
    const hasUnknownParam = positional.some((t) => t.text === SHELL_WRITE_UNKNOWN)
      || stmt.slice(idx + 1).some((t) => t.text === SHELL_WRITE_UNKNOWN);
    const hit = addTokens(targets.filter((t) => t.text !== SHELL_WRITE_UNKNOWN));
    if (hasUnknownParam) found.push(SHELL_WRITE_UNKNOWN);
    if (hit || hasUnknownParam) {
      sawWrite = true;
      return found;
    }
    return null;
  }

  if (SHELL_WRITE_POSIX_CMDS.has(bin)) {
    if (bin === 'patch') {
      if (args.includes('--dry-run') || args.includes('--help') || args.includes('-h') || args.includes('--version')) return null;
      sawWrite = true;
      return [SHELL_WRITE_UNKNOWN];
    }
    if (addTokens(flaglessTokens)) {
      sawWrite = true;
      return found;
    }
    return null;
  }
  if (bin === 'sed' || bin === 'perl') {
    const inPlace = args.some((a) =>
      a === '--in-place' || a.startsWith('--in-place=') || /^-i(?:\S*)$/.test(a) || /^-[a-zA-Z]*i[a-zA-Z]*$/.test(a)
    );
    if (!inPlace) return null;
    if (addTokens(flaglessTokens.slice(1))) {
      sawWrite = true;
      return found;
    }
    return null;
  }
  if (bin === 'git') {
    let j = 0;
    while (j < args.length && args[j].startsWith('-')) {
      if (['-c', '-C', '--git-dir', '--work-tree', '--namespace'].includes(args[j])) j += 1;
      j += 1;
    }
    const sub = (args[j] || '').toLowerCase();
    if (sub === 'apply') {
      const rest = args.slice(j + 1);
      const ddIdx = rest.indexOf('--');
      const optPart = ddIdx === -1 ? rest : rest.slice(0, ddIdx);
      const readOnlyFlags = new Set(['--check', '--stat', '--numstat', '--summary', '-h', '--help']);
      if (optPart.some((a) => readOnlyFlags.has(a))) return null;
      // `git apply` writes the files named inside the patch, not the patch file itself -> unknown write.
      return [SHELL_WRITE_UNKNOWN];
    }
    return null;
  }
  if (bin === 'dd') {
    const outs = argTokens.filter((t) => /^of=/i.test(t.text));
    let hit = false;
    for (const tok of outs) if (addTarget(tok.text.slice(3), tok.startsQuoted, tok.hasVarExpansion)) hit = true;
    if (hit) {
      sawWrite = true;
      return found;
    }
    return null;
  }
  if (bin === 'ln') {
    if (args.some((a) => a === '-s' || a === '--symbolic' || /^-[a-zA-Z]*s[a-zA-Z]*$/.test(a)) && addTokens(flaglessTokens)) {
      sawWrite = true;
      return found;
    }
    return null;
  }
  if (NODE_BINS.has(bin) || bin === 'nodejs') {
    const code = shellInlineEvalCode(args, ['-e', '--eval']);
    if (code && SHELL_WRITE_NODE_RE.test(code)) {
      if (shellInlineScriptWritesTempOnly(code, 'node')) return null;
      return [SHELL_WRITE_UNKNOWN];
    }
    return null;
  }
  if (/^(?:python(?:\d+(?:\.\d+)?)?|py)$/.test(bin)) {
    const code = shellInlineEvalCode(args, ['-c']);
    if (code && SHELL_WRITE_PY_RE.test(code)) {
      if (shellInlineScriptWritesTempOnly(code, 'python')) return null;
      return [SHELL_WRITE_UNKNOWN];
    }
    return null;
  }
  return null;
}

function shellWriteTargets(rawCmd, depth = 0, shellMode = '') {
  if (depth > 2) return [SHELL_WRITE_UNKNOWN];
  const modes = shellMode ? [shellMode] : ['posix', 'powershell'];
  const seen = new Set();
  let sawAny = false;
  for (const mode of modes) {
    const prepared = prepareShellForWriteScan(rawCmd, mode);
    if (!prepared || !prepared.trim()) continue;
    if (prepared.includes('__RG_HERESTRING__') && /\|\s*(?:bash|sh|zsh|dash|pwsh|powershell|cmd|node|python\d*|py)\b/i.test(prepared)) {
      sawAny = true;
      seen.add(SHELL_WRITE_UNKNOWN);
    }
    for (const red of shellRedirectWriteTargets(prepared, mode)) {
      if (red.force) { sawAny = true; seen.add(SHELL_WRITE_UNKNOWN); continue; }
      const t = String(red.target || '').trim().replace(/^['"]+|['"]+$/g, '');
      if (!t) continue;
      if (!red.quoted && SHELL_WRITE_SINK_RE.test(t)) continue;
      sawAny = true;
      if (red.hasVarExpansion && SHELL_WRITE_UNRESOLVED_VAR_RE.test(t)) {
        seen.add(SHELL_WRITE_UNKNOWN);
        continue;
      }
      seen.add(t);
    }
    let stmts = [];
    try {
      stmts = splitShellStatements(prepared, mode, true);
    } catch {
      stmts = [];
    }
    if (!Array.isArray(stmts) || stmts.length === 0) continue;
    for (const stmt of stmts) {
      const res = shellWriteTargetsFromStatement(stmt, depth, mode);
      if (res !== null) {
        sawAny = true;
        for (const t of res) seen.add(t);
      }
    }
  }
  return sawAny ? [...seen] : null;
}

function isUsableSessionModel(raw) {
  const val = String(raw || '').trim();
  if (!val || val.startsWith('<') || val.includes('/')) return false;
  if (!SAFE_MODEL_RE.test(val)) return false;
  return VALID_TIERS.has(val.toLowerCase()) || /^claude-/i.test(val);
}

function detectActiveSessionModel(transcriptPath) {
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    try {
      const lines = fs.readFileSync(transcriptPath, 'utf8').split(/\r?\n/).filter(Boolean);
      const steps = [];
      for (const line of lines) {
        try { steps.push(JSON.parse(line)); } catch {}
      }
      let start = 0;
      for (let i = steps.length - 1; i >= 0; i--) {
        if (isRealUserTurnStart(steps[i])) { start = i; break; }
      }
      for (let i = steps.length - 1; i >= start; i--) {
        const step = steps[i];
        if (step?.isSidechain === true) continue;
        const m = step?.message?.model || step?.model;
        if (isUsableSessionModel(m)) return String(m).trim();
      }
    } catch {}
  }
  const envModel = String(process.env.ANTHROPIC_MODEL || process.env.CLAUDE_MODEL || '').trim();
  return isUsableSessionModel(envModel) ? envModel : '';
}

function modelAliasFor(modelLabel) {
  const s = String(modelLabel || '').toLowerCase();
  if (!s || s === 'inherit') return '';
  if (s.includes('opus')) return 'opus';
  if (s.includes('sonnet')) return 'sonnet';
  if (s.includes('haiku')) return 'haiku';
  if (s.includes('fable')) return 'fable';
  return '';
}

function analyzeTurn(steps, config = DEFAULT_CONFIG) {
  let lastEditSeq = -1;
  let lastReviewSeq = -1;
  let seq = 0;
  const editedPathsAfterReview = [];
  let lastUnknownEditSeq = -1;
  let lastCliReviewText = '';
  let hadCliReviewCall = false;
  let reviewCwd = '';
  let reviewStartedAt = 0;
  let reviewKey = '';
  const cliReviewCallIds = new Set();
  const configModels = getConfigModels(config);
  const hasInherit = configModels.some((m) => stripSameAgentPrefix(m).toLowerCase() === 'inherit');
  const expectedModelsLower = hasInherit
    ? null
    : new Set(configModels.map((m) => stripSameAgentPrefix(m).toLowerCase()));
  const expectedCliModelsLower = new Set(configModels.map((m) => m.toLowerCase()));
  const requiresCliReview = configRequiresCliReview(configModels, config);

  for (const step of steps) {
    if (step?.isSidechain === true) continue;
    for (const res of extractToolResults(step)) {
      if (res.toolUseId && cliReviewCallIds.has(res.toolUseId)) {
        lastCliReviewText = res.text || '';
      }
    }
    for (const call of extractToolCalls(step)) {
      seq += 1;
      const isReviewTool = REVIEW_TOOLS.has(call.name);
      const isCliReview = !isReviewTool && isCliReviewCall(call, expectedCliModelsLower);
      if (isCliReview) hadCliReviewCall = true;
      let shellWriteHandled = false;
      if (EDIT_TOOLS.has(call.name)) {
        lastEditSeq = seq;
        const p = extractEditedPath(call.input);
        if (p) editedPathsAfterReview.push({ seq, path: p });
        else lastUnknownEditSeq = seq;
      } else if (SHELL_TOOLS.has(call.name)) {
        const cmd = String(call.input?.command || call.input?.CommandLine || call.input?.cmd || '');
        const nameLower = String(call.name || '').toLowerCase();
        const shellMode = nameLower.includes('powershell') || nameLower.includes('pwsh')
          ? 'powershell'
          : (nameLower.includes('bash') || nameLower === 'sh' || nameLower.includes('zsh') ? 'posix' : '');
        const targets = shellWriteTargets(cmd, 0, shellMode);
        if (targets !== null) {
          shellWriteHandled = true;
          lastEditSeq = seq;
          const unknown = targets.includes(SHELL_WRITE_UNKNOWN);
          const paths = targets.filter((p) => p !== SHELL_WRITE_UNKNOWN);
          if (paths.length) {
            for (const p of paths) editedPathsAfterReview.push({ seq, path: p });
          }
          if (unknown || paths.length === 0) lastUnknownEditSeq = seq;
        }
      }
      if (isReviewTool) {
        const subType = String(call.input?.subagent_type || '').trim().toLowerCase();
        const subModel = String(call.input?.model || '').trim().toLowerCase();
        const modelMatches = !expectedModelsLower || expectedModelsLower.has(subModel);
        if (!requiresCliReview && READONLY_SUBAGENT_TYPES.has(subType) && modelMatches) {
          lastReviewSeq = seq;
          lastCliReviewText = '';
        }
      } else if (isCliReview && !shellWriteHandled) {
        lastReviewSeq = seq;
        lastCliReviewText = '';
        cliReviewCallIds.clear();
        reviewStartedAt = Date.parse(step.timestamp) || 0;
        reviewKey = call.id || String(reviewStartedAt);
        reviewCwd = reviewCommandCwd(call.input);
        if (call.id) cliReviewCallIds.add(call.id);
      }
    }
  }

  if (lastEditSeq === -1 || lastReviewSeq >= lastEditSeq) {
    return { needsReview: false, files: [], lastCliReviewText, hadCliReviewCall, reviewCwd, reviewStartedAt, reviewKey };
  }

  const pendingPaths = editedPathsAfterReview
    .filter((item) => item.seq > lastReviewSeq)
    .map((item) => item.path);
  const uniqueFiles = [...new Set(pendingPaths)];

  if (lastUnknownEditSeq <= lastReviewSeq && uniqueFiles.length === 1) {
    const ext = path.extname(uniqueFiles[0]).toLowerCase();
    if (DOC_ONLY_EXTS.has(ext)) {
      return { needsReview: false, files: uniqueFiles, lastCliReviewText, hadCliReviewCall, reviewCwd, reviewStartedAt, reviewKey };
    }
  }

  return { needsReview: true, files: uniqueFiles, lastCliReviewText, hadCliReviewCall, reviewCwd, reviewStartedAt, reviewKey };
}

function runGit(args, cwd) {
  try {
    return execFileSync('git', ['--no-optional-locks', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    });
  } catch {
    return null;
  }
}

function realPathOrResolve(targetPath) {
  let cur = path.resolve(targetPath);
  const tail = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(targetPath);
    tail.push(path.basename(cur));
    cur = parent;
  }
  try { cur = fs.realpathSync(cur); } catch {}
  return tail.length > 0 ? path.join(cur, ...tail.reverse()) : cur;
}

function isSubPath(parentDir, targetPath) {
  const rawParent = realPathOrResolve(parentDir);
  const rawTarget = realPathOrResolve(targetPath);
  const normParent = process.platform === 'win32' ? rawParent.toLowerCase() : rawParent;
  const normTarget = process.platform === 'win32' ? rawTarget.toLowerCase() : rawTarget;
  const rel = path.relative(normParent, normTarget);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function findGitRootCached(dirPath, cache) {
  const existingDir = realPathOrResolve(dirPath);
  let cur = existingDir;
  while (!fs.existsSync(cur) || !fs.statSync(cur).isDirectory()) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const key = process.platform === 'win32' ? cur.toLowerCase() : cur;
  if (cache.has(key)) return cache.get(key);
  const out = runGit(['rev-parse', '--show-toplevel'], cur);
  const canonical = out ? realPathOrResolve(path.resolve(out.trim())) : null;
  cache.set(key, canonical);
  return canonical;
}

function readTextFileSafe(filePath, maxChars = MAX_FILE_CHARS) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { text: '[not a regular file]', truncated: false };
    const maxBytes = maxChars * 4 + 64;
    const toRead = Math.min(stat.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = toRead > 0 ? fs.readSync(fd, buf, 0, toRead, 0) : 0;
    const probeLen = Math.min(bytesRead, 1024);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) return { text: '[binary file omitted]', truncated: false };
    }
    const text = buf.subarray(0, bytesRead).toString('utf8');
    if (text.length <= maxChars && stat.size <= bytesRead) return { text, truncated: false };
    return {
      text: `${text.slice(0, maxChars)}\n... [truncated; file size ${stat.size} bytes]`,
      truncated: true
    };
  } catch (err) {
    return { text: `[unable to read: ${err?.message || 'error'}]`, truncated: false, unreadable: true };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function getPatchTempRoot() {
  if (process.platform !== 'win32') {
    const homeCache = path.join(os.homedir(), '.cache', 'claude-review-gate');
    try {
      fs.mkdirSync(homeCache, { recursive: true, mode: 0o700 });
      return homeCache;
    } catch {}
  }
  return os.tmpdir();
}

function writeRollingPatchFile(content) {
  const dir = fs.mkdtempSync(path.join(getPatchTempRoot(), 'claude-review-gate-'));
  const patchPath = path.join(dir, 'changes.patch');
  const capped = content.length > MAX_PATCH_CHARS;
  const body = capped
    ? `${content.slice(0, MAX_PATCH_CHARS)}\n\n... [patch truncated at ${MAX_PATCH_CHARS} chars; original ${content.length} chars]`
    : content;
  fs.writeFileSync(patchPath, body, { encoding: 'utf8', mode: 0o600 });
  return { patchPath, patchCapped: capped };
}

function getPacketTempRoot({ create = true } = {}) {
  const override = (process.env.REVIEW_GATE_PACKET_DIR || '').trim();
  const fallback = path.join(os.tmpdir(), 'claude-review-gate-packets');
  if (override) {
    const dir = path.resolve(override);
    if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  const cacheSub = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'claude-review-gate', 'packets')
    : (process.platform !== 'win32'
      ? path.join(os.homedir(), '.cache', 'claude-review-gate', 'packets')
      : fallback);
  if (!create) return cacheSub;
  try {
    fs.mkdirSync(cacheSub, { recursive: true, mode: 0o700 });
    return cacheSub;
  } catch {
    fs.mkdirSync(fallback, { recursive: true, mode: 0o700 });
    return fallback;
  }
}

function isManagedPacketFile(filePath) {
  if (!filePath) return false;
  try {
    const resolved = realPathOrResolve(filePath);
    if (path.basename(resolved).toLowerCase() !== 'packet.json') return false;
    const parentDir = path.dirname(resolved);
    if (!path.basename(parentDir).startsWith(PACKET_DIR_PREFIX)) return false;
    const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const actualRoot = norm(realPathOrResolve(path.dirname(parentDir)));
    if (actualRoot === norm(realPathOrResolve(getPacketTempRoot({ create: false })))) return true;
    if (!(process.env.REVIEW_GATE_PACKET_DIR || '').trim()) {
      return actualRoot === norm(realPathOrResolve(path.join(os.tmpdir(), 'claude-review-gate-packets')));
    }
    return false;
  } catch {
    return false;
  }
}

const WIN_TRASH_DIR_PS = [
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  'foreach ($p in @($env:REVIEW_GATE_TRASH_PATHS | ConvertFrom-Json)) {',
  '  if ($p) { try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin) } catch {} }',
  '}'
].join('; ');

const WIN_TRASH_FILE_PS = [
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  'foreach ($p in @($env:REVIEW_GATE_TRASH_PATHS | ConvertFrom-Json)) {',
  '  if ($p) { try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin) } catch {} }',
  '}'
].join('; ');

function runWindowsRecycleBin(kind, paths, timeoutMs = 10_000) {
  const list = (paths || []).filter(Boolean);
  if (list.length === 0) return;
  const script = kind === 'dir' ? WIN_TRASH_DIR_PS : WIN_TRASH_FILE_PS;
  for (let i = 0; i < list.length; i += 20) {
    const batch = list.slice(i, i + 20);
    try {
      spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        timeout: timeoutMs,
        env: { ...process.env, REVIEW_GATE_TRASH_PATHS: JSON.stringify(batch) },
        stdio: ['ignore', 'ignore', 'ignore'],
        windowsHide: true
      });
    } catch {}
  }
}

function trashDirsSafe(dirPaths) {
  const dirs = (dirPaths || []).filter((d) => d && fs.existsSync(d));
  if (dirs.length === 0) return;
  if (process.platform === 'win32') {
    runWindowsRecycleBin('dir', dirs, 10_000);
    return;
  }
  if (process.platform === 'darwin') {
    for (const d of dirs) trashDirSafe(d);
    return;
  }
  for (const [cmd, args] of [['gio', ['trash', ...dirs]], ['trash-put', [...dirs]]]) {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'ignore', 'ignore'] });
    if (r.status === 0) return;
  }
  for (const d of dirs) trashDirSafe(d);
}

function pruneStalePackets(rootDir, maxCount = 20) {
  try {
    if (!rootDir || !fs.existsSync(rootDir)) return;
    const now = Date.now();
    const staleDirs = [];
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const isPacketDir = entry.name.startsWith(PACKET_DIR_PREFIX);
      const isMcpTempDir = entry.name.startsWith('claude-mcp-');
      if (!isPacketDir && !isMcpTempDir) continue;
      const full = path.join(rootDir, entry.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > PACKET_STALE_MS) {
          const sensitiveFile = path.join(full, isMcpTempDir ? 'mcp-config.json' : 'packet.json');
          if (fs.existsSync(sensitiveFile)) {
            try { fs.writeFileSync(sensitiveFile, '', { encoding: 'utf8', mode: 0o600 }); } catch {}
          }
          staleDirs.push(full);
          if (staleDirs.length >= maxCount) break;
        }
      } catch {}
    }
    if (staleDirs.length > 0) trashDirsSafe(staleDirs);
  } catch {}
}

function writeReviewRequestPacket({ cwd = '', transcriptPath = '', sessionId = '', files = [], userRequest = '', task = '' } = {}) {
  try {
    const root = getPacketTempRoot({ create: true });
    const dir = fs.mkdtempSync(path.join(root, PACKET_DIR_PREFIX));
    try {
      if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
    } catch {}
    const packetPath = path.join(dir, 'packet.json');
    const payload = {
      version: 1,
      createdAt: new Date().toISOString(),
      cwd: cwd || '',
      transcriptPath: transcriptPath || '',
      sessionId: String(sessionId || '').trim(),
      files: Array.isArray(files) ? files : [],
      userRequest: userRequest || '',
      task: task || '',
      autoCleanup: true
    };
    fs.writeFileSync(packetPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return packetPath;
  } catch {
    return null;
  }
}

function loadReviewPacket(packetPath) {
  if (!packetPath || !String(packetPath).trim()) {
    return { ok: false, error: 'Missing --packet path' };
  }
  const resolved = realPathOrResolve(packetPath);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return { ok: false, error: `Packet is not a regular file: ${packetPath}` };
    if (stat.size > MAX_PACKET_BYTES) return { ok: false, error: `Packet exceeds ${MAX_PACKET_BYTES} bytes: ${packetPath}` };
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: `Packet must be a JSON object: ${packetPath}` };
    }
    return {
      ok: true,
      resolvedPath: resolved,
      data: {
        cwd: typeof parsed.cwd === 'string' ? parsed.cwd.trim() : '',
        transcriptPath: typeof parsed.transcriptPath === 'string' ? parsed.transcriptPath.trim() : '',
        sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId.trim() : '',
        files: Array.isArray(parsed.files) ? parsed.files.filter((f) => typeof f === 'string' && f.trim()) : [],
        userRequest: typeof parsed.userRequest === 'string' ? parsed.userRequest : '',
        task: typeof parsed.task === 'string' ? parsed.task : '',
        autoCleanup: parsed.autoCleanup === true
      }
    };
  } catch (err) {
    return { ok: false, error: `Failed to read --packet "${packetPath}": ${err?.message || 'invalid JSON'}` };
  }
}

function loadTaskFile(taskFilePath, baseDir) {
  if (!taskFilePath || !String(taskFilePath).trim()) {
    return { ok: false, error: 'Missing --task-file path' };
  }
  const resolved = realPathOrResolve(path.resolve(baseDir || process.cwd(), taskFilePath));
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return { ok: false, error: `Task file is not a regular file: ${taskFilePath}` };
    const res = readTextFileSafe(resolved, MAX_USER_REQUEST_CHARS);
    if (res.text === '[binary file omitted]' || res.text.startsWith('[unable to read:') || res.text === '[not a regular file]') {
      return { ok: false, error: `Unreadable --task-file "${taskFilePath}": ${res.text}` };
    }
    return { ok: true, resolvedPath: resolved, text: res.text.trim() };
  } catch (err) {
    return { ok: false, error: `Failed to read --task-file "${taskFilePath}": ${err?.message || 'error'}` };
  }
}

function loadReviewPromptTemplate() {
  const candidates = [];
  const envPrompt = (process.env.REVIEW_GATE_PROMPT_FILE || '').trim();
  if (envPrompt) candidates.push(path.resolve(envPrompt));
  candidates.push(path.join(path.dirname(SELF_SCRIPT), '..', 'review-prompt.md'));
  for (const candidate of candidates) {
    try {
      if (!candidate || !fs.existsSync(candidate)) continue;
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      const res = readTextFileSafe(candidate, MAX_PROMPT_TEMPLATE_CHARS);
      if (res.text && res.text !== '[binary file omitted]' && !res.text.startsWith('[unable to read:') && res.text.trim()) {
        return { path: realPathOrResolve(candidate), text: res.text.trim() };
      }
    } catch {}
  }
  return { path: null, text: '' };
}

function trashDirSafe(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  if (process.platform === 'win32') {
    runWindowsRecycleBin('dir', [dirPath], 5000);
    return;
  }
  if (process.platform === 'darwin') {
    const trashDir = path.join(os.homedir(), '.Trash');
    fs.mkdirSync(trashDir, { recursive: true });
    try { fs.renameSync(dirPath, path.join(trashDir, `${path.basename(dirPath)}.${Date.now()}`)); } catch {}
    return;
  }
  for (const [cmd, args] of [['gio', ['trash', dirPath]], ['trash-put', [dirPath]]]) {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'ignore', 'ignore'] });
    if (r.status === 0) return;
  }
  const xdgTrashFiles = path.join(
    process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
    'Trash',
    'files'
  );
  try {
    fs.mkdirSync(xdgTrashFiles, { recursive: true });
    fs.renameSync(dirPath, path.join(xdgTrashFiles, `${path.basename(dirPath)}.${Date.now()}`));
  } catch {
    // Ignore EXDEV across tmpfs/home filesystems; patch content was already zeroed out.
  }
}

function collectChanges({ cwd, files, maxInlineChars = MAX_INLINE_CHARS, accel = null }) {
  const baseDir = realPathOrResolve(cwd || process.cwd());
  const seen = new Set();
  const resolvedFiles = [];
  for (const f of files || []) {
    if (!f || typeof f !== 'string') continue;
    const abs = realPathOrResolve(path.resolve(baseDir, f));
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (!seen.has(key)) {
      seen.add(key);
      resolvedFiles.push(abs);
    }
  }

  const gitRootCache = new Map();
  const repoGroups = new Map();
  const outsideFiles = [];
  if (resolvedFiles.length === 0) {
    const root = findGitRootCached(baseDir, gitRootCache);
    if (root) repoGroups.set(root, []);
  } else {
    for (const abs of resolvedFiles) {
      const root = findGitRootCached(path.dirname(abs), gitRootCache);
      if (root && isSubPath(root, abs)) {
        if (!repoGroups.has(root)) repoGroups.set(root, []);
        repoGroups.get(root).push(abs);
      } else {
        outsideFiles.push(abs);
      }
    }
  }

  const sections = [];
  let hasPartialContent = false;
  const multiRepo = repoGroups.size > 1;
  const changedFiles = [];
  const changedFileMap = {};
  const seenChangedFiles = new Set();
  const addChangedFile = (p, meta = null) => {
    if (!p) return;
    const norm = String(p).replace(/\\/g, '/');
    if (!seenChangedFiles.has(norm)) {
      seenChangedFiles.add(norm);
      changedFiles.push(norm);
    }
    if (meta && !changedFileMap[norm]) {
      changedFileMap[norm] = meta;
    }
  };
  const rawDiffChunks = [];
  let diffFlagsUsed = ['--unified=3'];
  const inlineFullRelSet = new Set();
  const unreadableFiles = [];
  const seenUnreadable = new Set();
  const recordUnreadable = (name) => {
    const norm = String(name || '').replace(/\\/g, '/');
    if (norm && !seenUnreadable.has(norm)) {
      seenUnreadable.add(norm);
      unreadableFiles.push(norm);
    }
  };

  const repoLabels = new Map();
  if (multiRepo) {
    const baseCounts = new Map();
    for (const root of repoGroups.keys()) {
      const base = path.basename(root) || 'repo';
      baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
    }
    for (const root of repoGroups.keys()) {
      const base = path.basename(root) || 'repo';
      if ((baseCounts.get(base) || 0) <= 1) {
        repoLabels.set(root, base);
      } else {
        const normRoot = process.platform === 'win32' ? root.toLowerCase() : root;
        const hash = crypto.createHash('sha1').update(normRoot).digest('hex').slice(0, 6);
        repoLabels.set(root, `${base}#${hash}`);
      }
    }
  }

  for (const [canonicalGitRoot, inRepoFiles] of repoGroups.entries()) {
    const isWholeRepo = inRepoFiles.length === 0;
    const repoLabel = repoLabels.get(canonicalGitRoot) || path.basename(canonicalGitRoot);
    const repoPrefix = multiRepo ? `${repoLabel}/` : '';
    const repoSuffix = multiRepo ? ` (${repoLabel})` : '';
    const relTargets = inRepoFiles.map((abs) => path.relative(canonicalGitRoot, abs));
    const codeRelTargets = [];
    const codeAbsTargets = [];
    const generatedTargets = [];
    for (let i = 0; i < relTargets.length; i++) {
      if (GENERATED_FILE_RE.test(relTargets[i])) generatedTargets.push(relTargets[i]);
      else {
        codeRelTargets.push(relTargets[i]);
        codeAbsTargets.push(inRepoFiles[i]);
        addChangedFile(`${repoPrefix}${relTargets[i]}`, {
          abs: inRepoFiles[i],
          gitRoot: canonicalGitRoot,
          rel: String(relTargets[i]).replace(/\\/g, '/')
        });
      }
    }

    const hasHead = runGit(['rev-parse', '--verify', 'HEAD'], canonicalGitRoot) !== null;
    const allStatArgs = relTargets.length > 0 ? ['--', ...relTargets] : [];
    const statOut = hasHead
      ? runGit(['diff', 'HEAD', '--stat', ...allStatArgs], canonicalGitRoot)
      : [runGit(['diff', '--cached', '--stat', ...allStatArgs], canonicalGitRoot), runGit(['diff', '--stat', ...allStatArgs], canonicalGitRoot)]
          .filter(Boolean)
          .join('\n');
    if (statOut && statOut.trim()) {
      sections.push(`=== GIT DIFF STAT${repoSuffix} ===\n${statOut.trim()}`);
    }

    const runDiffForCode = isWholeRepo || codeRelTargets.length > 0;
    const diffPathArgs = codeRelTargets.length > 0 ? ['--', ...codeRelTargets] : ['--', '.', ...GENERATED_DIFF_EXCLUDES];
    const fallbackIncluded = new Set();
    let diffText = '';
    if (runDiffForCode) {
      const expanded = accel.collectExpandedDiff({
        runGit,
        canonicalGitRoot,
        hasHead,
        diffPathArgs,
        maxInlineChars
      });
      diffText = expanded.diffText;
      if (expanded.partial) hasPartialContent = true;
      if (expanded.diffFlags) diffFlagsUsed = expanded.diffFlags;
      if (diffText && diffText.trim()) {
        rawDiffChunks.push(multiRepo ? `=== GIT DIFF${repoSuffix} ===\n${diffText.trim()}` : diffText.trim());
        sections.push(`=== GIT DIFF${repoSuffix} ===\n${diffText.trim()}`);
        if (isWholeRepo) {
          const nameOut = hasHead
            ? runGit(['diff', 'HEAD', '--name-only', '-z', ...diffPathArgs], canonicalGitRoot)
            : [runGit(['diff', '--cached', '--name-only', '-z', ...diffPathArgs], canonicalGitRoot), runGit(['diff', '--name-only', '-z', ...diffPathArgs], canonicalGitRoot)].filter(Boolean).join('\0');
          for (const f of String(nameOut || '').split('\0')) {
            if (f && !GENERATED_FILE_RE.test(f)) {
              addChangedFile(`${repoPrefix}${f}`, {
                abs: path.resolve(canonicalGitRoot, f),
                gitRoot: canonicalGitRoot,
                rel: f.replace(/\\/g, '/')
              });
            }
          }
        }
      } else if (diffText === null) {
        hasPartialContent = true;
        if (codeAbsTargets.length > 0) {
          for (let i = 0; i < codeRelTargets.length; i++) {
            if (fs.existsSync(codeAbsTargets[i])) {
              const r = readTextFileSafe(codeAbsTargets[i]);
              if (r.unreadable) { hasPartialContent = true; recordUnreadable(`${repoPrefix}${codeRelTargets[i]}`); }
              else if (r.truncated) hasPartialContent = true;
              fallbackIncluded.add(codeAbsTargets[i]);
              sections.push(`=== FILE (diff fallback): ${codeRelTargets[i]} ===\n${r.text}`);
            }
          }
        } else {
          sections.push(`[Warning${repoSuffix}: git diff failed or timed out; inspect working tree changes carefully]`);
        }
      }
    }

    if (generatedTargets.length > 0) {
      sections.push(`[Skipped inline diff for generated/lockfile(s): ${generatedTargets.join(', ')}]`);
    }

    if (!isWholeRepo) {
      for (let i = 0; i < codeRelTargets.length; i++) {
        const rel = codeRelTargets[i];
        const abs = codeAbsTargets[i];
        if (fallbackIncluded.has(abs)) continue;
        const isTracked = runGit(['ls-files', '--error-unmatch', '--', rel], canonicalGitRoot) !== null;
        if (!isTracked && fs.existsSync(abs)) {
          const r = readTextFileSafe(abs);
          if (r.unreadable) { hasPartialContent = true; recordUnreadable(`${repoPrefix}${rel}`); }
          else if (r.truncated) hasPartialContent = true;
          else inlineFullRelSet.add(`${repoPrefix}${rel.replace(/\\/g, '/')}`);
          sections.push(`=== NEW FILE (untracked): ${rel} ===\n${r.text}`);
        }
      }
    } else {
      const statusOut = runGit(['status', '--porcelain', '-z', '-uall'], canonicalGitRoot) || '';
      const allUntracked = statusOut
        .split('\0')
        .filter((entry) => entry.startsWith('?? '))
        .map((entry) => entry.slice(3))
        .filter((entry) => entry && !GENERATED_FILE_RE.test(entry));
      const untracked = allUntracked.slice(0, MAX_INLINE_UNTRACKED_FILES);
      if (allUntracked.length > untracked.length) {
        hasPartialContent = true;
        sections.push(`[Note: ${allUntracked.length - untracked.length} additional untracked file(s) omitted: ${allUntracked.slice(untracked.length).join(', ')}]`);
      }
      for (const rel of untracked) {
        const abs = path.resolve(canonicalGitRoot, rel);
        addChangedFile(`${repoPrefix}${rel}`, {
          abs,
          gitRoot: canonicalGitRoot,
          rel: rel.replace(/\\/g, '/')
        });
        if (fs.existsSync(abs)) {
          const r = readTextFileSafe(abs);
          if (r.unreadable) { hasPartialContent = true; recordUnreadable(`${repoPrefix}${rel}`); }
          else if (r.truncated) hasPartialContent = true;
          else inlineFullRelSet.add(`${repoPrefix}${rel.replace(/\\/g, '/')}`);
          sections.push(`=== NEW FILE (untracked): ${rel} ===\n${r.text}`);
        }
      }
    }
  }

  for (const abs of outsideFiles) {
    const rel = path.relative(baseDir, abs);
    const display = rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel : abs;
    if (GENERATED_FILE_RE.test(display)) {
      sections.push(`[Skipped generated/lockfile (no git diff): ${display}]`);
    } else if (fs.existsSync(abs)) {
      const displayNorm = display.replace(/\\/g, '/');
      addChangedFile(displayNorm, {
        abs,
        gitRoot: null,
        rel: displayNorm
      });
      const r = readTextFileSafe(abs);
      if (r.unreadable) { hasPartialContent = true; recordUnreadable(displayNorm); }
      else if (r.truncated) hasPartialContent = true;
      else inlineFullRelSet.add(displayNorm);
      sections.push(`=== FILE (no git diff): ${display} ===\n${r.text}`);
    } else {
      sections.push(`=== FILE (deleted/missing): ${display} ===`);
    }
  }

  const normKey = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const coveredRoots = [realPathOrResolve(baseDir)];
  const isAlreadyCovered = (dirPath) => coveredRoots.some((root) => (
    normKey(dirPath) === normKey(root) || isSubPath(root, dirPath)
  ));
  const extraReadDirs = [];
  const seenExtraDirs = new Set();
  const addExtraReadDir = (rawDir) => {
    if (!rawDir || !fs.existsSync(rawDir)) return;
    const candidate = realPathOrResolve(rawDir);
    if (isAlreadyCovered(candidate)) return;
    const k = normKey(candidate);
    if (!seenExtraDirs.has(k)) {
      seenExtraDirs.add(k);
      coveredRoots.push(candidate);
      extraReadDirs.push(candidate);
    }
  };
  for (const canonicalGitRoot of repoGroups.keys()) addExtraReadDir(canonicalGitRoot);
  for (const abs of outsideFiles) addExtraReadDir(path.dirname(abs));

  const editedDirs = new Set();
  for (const [canonicalGitRoot, inRepoFiles] of repoGroups.entries()) {
    const repoLabel = repoLabels.get(canonicalGitRoot) || path.basename(canonicalGitRoot);
    const repoPrefix = multiRepo ? `${repoLabel}/` : '';
    for (const abs of inRepoFiles) {
      const rel = path.relative(canonicalGitRoot, abs).replace(/\\/g, '/');
      const slash = rel.lastIndexOf('/');
      editedDirs.add(`${repoPrefix}${slash >= 0 ? rel.slice(0, slash) : ''}`);
    }
  }
  const prioritizedRepoFiles = [];
  const otherRepoFiles = [];
  const seenRepoFiles = new Set();
  for (const canonicalGitRoot of repoGroups.keys()) {
    const repoLabel = repoLabels.get(canonicalGitRoot) || path.basename(canonicalGitRoot);
    const repoPrefix = multiRepo ? `${repoLabel}/` : '';
    const lsOut = runGit(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], canonicalGitRoot);
    if (!lsOut) continue;
    for (const rel of lsOut.split('\0')) {
      if (!rel || GENERATED_FILE_RE.test(rel) || /(?:^|[/\\])node_modules[/\\]/.test(rel)) continue;
      const item = `${repoPrefix}${rel.replace(/\\/g, '/')}`;
      if (!seenRepoFiles.has(item)) {
        seenRepoFiles.add(item);
        const slash = item.lastIndexOf('/');
        const dirKey = slash >= 0 ? item.slice(0, slash) : '';
        if (editedDirs.has(dirKey)) prioritizedRepoFiles.push(item);
        else otherRepoFiles.push(item);
      }
    }
  }
  const allRepoFiles = [...prioritizedRepoFiles, ...otherRepoFiles];
  const repoFiles = allRepoFiles.length > MAX_REPO_FILES
    ? [...allRepoFiles.slice(0, MAX_REPO_FILES), `... [and ${allRepoFiles.length - MAX_REPO_FILES} more files; use Glob/Grep to inspect others]`].join('\n')
    : allRepoFiles.join('\n');

  const reportedGitRoot = repoGroups.size === 1
    ? [...repoGroups.keys()][0]
    : findGitRootCached(baseDir, gitRootCache);
  const headCommit = multiRepo
    ? [...repoGroups.keys()].sort().map((r) => `${repoLabels.get(r) || path.basename(r)}:${runGit(['rev-parse', 'HEAD'], r)?.trim() || ''}`).join('|')
    : (reportedGitRoot ? (runGit(['rev-parse', 'HEAD'], reportedGitRoot)?.trim() || '') : '');
  const rawDiffText = rawDiffChunks.join('\n\n');
  if (sections.length === 0) hasPartialContent = true;
  const fullText = sections.join('\n\n').trim() || 'No diff or edited file content found.';
  if (fullText.length <= maxInlineChars) {
    return {
      gitRoot: reportedGitRoot,
      multiRepo,
      truncated: false,
      partial: hasPartialContent,
      patchPath: null,
      patchCapped: false,
      text: fullText,
      repoFiles,
      extraReadDirs,
      changedFiles,
      changedFileMap,
      allRepoFiles,
      headCommit,
      rawDiffText,
      diffFlags: diffFlagsUsed,
      inlineFullFiles: [...inlineFullRelSet],
      unreadableFiles
    };
  }

  const { patchPath, patchCapped } = writeRollingPatchFile(fullText);
  const label = patchCapped ? `diff up to ${MAX_PATCH_CHARS} chars saved at` : 'FULL diff saved at';
  const headText = `${fullText.slice(0, maxInlineChars)}\n\n... [truncated ${fullText.length - maxInlineChars} chars; ${label}: ${patchPath}]`;
  return {
    gitRoot: reportedGitRoot,
    multiRepo,
    truncated: true,
    partial: hasPartialContent,
    patchPath,
    patchCapped,
    text: headText,
    repoFiles,
    extraReadDirs,
    changedFiles,
    changedFileMap,
    allRepoFiles,
    headCommit,
    rawDiffText,
    diffFlags: diffFlagsUsed,
    inlineFullFiles: [...inlineFullRelSet],
    unreadableFiles
  };
}

function buildInlineReviewPrompt(changes, { userRequest = '', taskNotes = '', promptTemplate = null, mcpMode = 'readonly' } = {}) {
  const readOnlyRule = mcpMode !== 'off'
    ? 'STRICT READ-ONLY MODE: You are ONLY permitted to inspect/read files (`Read`, `Grep`, `Glob`), use `Skill`, plus read-only MCP query tools from all MCP servers allowed by policy (e.g. `gitnexus`, `context7`, `memorix` search/detail, Atlassian get/search, read-only browser tools when enabled) and perform analysis, evaluation, critique, feedback, and review. NEVER edit, create, write, or delete files, NEVER run shell/PowerShell commands or tests, NEVER call mutating/write MCP tools or native WebFetch/WebSearch, and NEVER spawn subagents — leave all fixes to the main agent.'
    : 'STRICT READ-ONLY MODE: You are ONLY permitted to inspect/read files (`Read`, `Grep`, `Glob`) and perform analysis, evaluation, critique, feedback, and review. NEVER edit, create, write, or delete files, NEVER run shell/PowerShell commands or tests, NEVER call MCP or native WebFetch/WebSearch, and NEVER spawn subagents — leave all fixes to the main agent.';
  const depthRule = 'THOROUGH REVIEW: Read as many related files as needed to review thoroughly and accurately — inspect full files around diff hunks, trace callers/consumers, manifests, schemas, configs, and tests (batch `Read` calls in parallel for speed; skip lockfiles, `node_modules`, and build artifacts; never call read/view tools on binary or media files — video, audio, images, archives, PDFs, e.g. `.mp4`, `.mov`, `.png`, `.jpg`, `.mp3`, `.zip` — read text/source/config files only and report any needed media inspection as a limitation). Verify BOTH technical correctness (bugs, logic flaws, edge cases, security/data-loss risks, concurrency/race conditions, broken contracts/configs, missing tests) AND spec compliance against the Original User Request (if provided).';
  const outputRule = 'OUTPUT FORMAT: If no concrete issue exists and the change fully satisfies the user request, reply with exactly `OK — no issues`. Otherwise report EVERY concrete issue found (no line-count cap; skip minor cosmetic nitpicks) labeled `[Critical]`, `[High]`, or `[Medium]`, including exact `file:line`, root cause, impact, and a concise fix direction.';
  const criteriaBlock = promptTemplate?.text
    ? [
        '=== REVIEW CRITERIA (review-prompt.md) ===',
        promptTemplate.text,
        ...(/OK\s*—\s*no issues/i.test(promptTemplate.text) ? [] : ['', outputRule])
      ]
    : [depthRule, outputRule];
  const contextBlocks = [];
  if (taskNotes && userRequest) {
    contextBlocks.push('=== REVIEW SCOPE / TASK NOTES ===', taskNotes, '', '=== ORIGINAL USER REQUEST ===', userRequest, '');
  } else if (taskNotes || userRequest) {
    contextBlocks.push('=== ORIGINAL USER REQUEST ===', taskNotes || userRequest, '');
  }
  if (changes.repoFiles) contextBlocks.push('=== REPO FILES ===', changes.repoFiles, '');
  if (changes.truncated && changes.patchPath) {
    return [
      'Independent Reviewer: The changes exceeded the inline budget, so a summary + prefix are shown below and the full diff is saved in the patch file.',
      `Read "${changes.patchPath}" and any related source/config/test files needed using Read/Grep/Glob.`,
      readOnlyRule,
      ...criteriaBlock,
      '',
      ...contextBlocks,
      changes.text
    ].join('\n');
  }
  if (changes.partial) {
    return [
      'Independent Reviewer: Changes are shown below (some oversized/omitted files were truncated or no diff was found). Use `Read`/`Grep`/`Glob` to inspect truncated/missing files and all related callers, schemas, configs, or tests.',
      readOnlyRule,
      ...criteriaBlock,
      '',
      ...contextBlocks,
      changes.text
    ].join('\n');
  }
  return [
    'Independent Reviewer: ALL diff changes to review are provided inline below (100% complete).',
    'Use `Read`/`Grep`/`Glob` whenever helpful to inspect surrounding code, related callers, manifests, schemas, configs, or tests before concluding.',
    readOnlyRule,
    ...criteriaBlock,
    '',
    ...contextBlocks,
    changes.text
  ].join('\n');
}

function resolveReadOnlyAgentName(cwd, gitRoot) {
  const override = (process.env.REVIEW_GATE_AGENT || '').trim();
  if (override) {
    const lower = override.toLowerCase();
    if (lower === 'none' || lower === 'off' || lower === '0' || lower === 'false') return '';
    return SAFE_MODEL_RE.test(override) ? override : '';
  }
  const claudeConfigDir = (process.env.CLAUDE_CONFIG_DIR || '').trim() || path.join(os.homedir(), '.claude');
  const candidates = [path.join(claudeConfigDir, 'agents')];
  if (cwd) candidates.push(path.join(realPathOrResolve(cwd), '.claude', 'agents'));
  if (gitRoot && realPathOrResolve(gitRoot) !== realPathOrResolve(cwd || process.cwd())) {
    candidates.push(path.join(realPathOrResolve(gitRoot), '.claude', 'agents'));
  }
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, `${DEFAULT_READONLY_AGENT}.md`))) {
      return DEFAULT_READONLY_AGENT;
    }
  }
  return '';
}

function quoteCmdArg(arg) {
  if (arg === '') return '""';
  let out = arg;
  if (/[\s()^&|<>%"=,;]/.test(out)) out = `"${out.replace(/"/g, '\\"')}"`;
  return out.replace(/%/g, '"^%"');
}

function hasCommand(bin) {
  try {
    execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', [bin], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'ignore', 'ignore'],
      windowsHide: true
    });
    return true;
  } catch {
    return false;
  }
}

function resolveCliBinary(bin) {
  if (process.platform !== 'win32') return { resolved: bin, isCmdShim: false, isPs1: false };
  let resolved = bin;
  if (/[\\/]/.test(bin) && !/\.(?:exe|cmd|bat|ps1)$/i.test(bin)) {
    for (const ext of ['.exe', '.cmd', '.bat', '.ps1']) {
      if (fs.existsSync(`${bin}${ext}`)) { resolved = `${bin}${ext}`; break; }
    }
  } else if (!/[\\/]/.test(bin) && !/\.(?:exe|cmd|bat|ps1)$/i.test(bin)) {
    try {
      const out = execFileSync('where.exe', [bin], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      const candidates = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const preferred = candidates.find((c) => /\.exe$/i.test(c))
        || candidates.find((c) => /\.(?:cmd|bat)$/i.test(c))
        || candidates.find((c) => /\.ps1$/i.test(c))
        || candidates[0];
      if (preferred) resolved = preferred;
    } catch {}
  }
  return { resolved, isCmdShim: /\.(?:cmd|bat)$/i.test(resolved), isPs1: /\.ps1$/i.test(resolved) };
}

function buildCliLaunch(target, args) {
  if (target.isPs1) {
    const psBin = hasCommand('pwsh') ? 'pwsh' : 'powershell.exe';
    return { cmd: psBin, args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', target.resolved, ...args], verbatim: false };
  }
  if (target.isCmdShim) {
    const cmdLine = [quoteCmdArg(target.resolved), ...args.map(quoteCmdArg)].join(' ');
    return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${cmdLine}"`], verbatim: true };
  }
  return { cmd: target.resolved, args, verbatim: false };
}

function killProcessTree(pid) {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', timeout: 3000, windowsHide: true }); } catch {}
    return;
  }
  try { process.kill(-pid, 'SIGTERM'); } catch {}
  try { process.kill(-pid, 'SIGKILL'); } catch {}
}

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
}

function summarizeTarget(input) {
  if (!input || typeof input !== 'object') return '';
  const raw = input.file_path || input.path || input.Path || input.pattern || input.glob || '';
  if (!raw) return '';
  const str = String(raw).replace(/\s+/g, ' ').trim();
  return str.length <= 72 ? str : `${str.slice(0, 69)}...`;
}

function toolSignature(name, input) {
  if (!input || typeof input !== 'object') return `${name}:`;
  const parts = [];
  for (const key of Object.keys(input).sort()) {
    if (/^(?:content|text|body|patch|raw)$/i.test(key)) continue;
    const value = input[key];
    if (value === undefined || value === null || value === '') continue;
    const str = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : JSON.stringify(value);
    if (!str) continue;
    parts.push(`${key}=${str.slice(0, 120)}`);
    if (parts.join(';').length > 280) break;
  }
  return `${name}:${parts.join(';').slice(0, 300)}`;
}

function resolveHeartbeatMs() {
  const raw = process.env.REVIEW_GATE_HEARTBEAT_MS;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_HEARTBEAT_MS;
  const parsed = Number(String(raw).trim());
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_HEARTBEAT_MS;
  return Math.floor(parsed);
}

function computeLiveWorkspaceKey(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return '';
  const resolved = realPathOrResolve(dirPath);
  const norm = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 12);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function trashFilesSafe(filePaths) {
  const files = (filePaths || []).filter((p) => {
    if (!p) return false;
    try { return fs.lstatSync(p).isFile(); } catch { return false; }
  });
  if (files.length === 0) return;
  if (process.platform === 'win32') {
    runWindowsRecycleBin('file', files, 5000);
    return;
  }
  if (process.platform === 'darwin') {
    const trashDir = path.join(os.homedir(), '.Trash');
    try { fs.mkdirSync(trashDir, { recursive: true }); } catch {}
    for (const f of files) {
      try { fs.renameSync(f, path.join(trashDir, `${path.basename(f)}.${Date.now()}`)); } catch {}
    }
    return;
  }
  for (const [cmd, args] of [['gio', ['trash', ...files]], ['trash-put', [...files]]]) {
    try {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'ignore', 'ignore'] });
      if (r.status === 0) return;
    } catch {}
  }
  const xdgTrashFiles = path.join(
    process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
    'Trash',
    'files'
  );
  try { fs.mkdirSync(xdgTrashFiles, { recursive: true }); } catch {}
  for (const f of files) {
    try { fs.renameSync(f, path.join(xdgTrashFiles, `${path.basename(f)}.${Date.now()}`)); } catch {}
  }
}

function trashFileSafe(filePath) {
  if (!filePath) return;
  trashFilesSafe([filePath]);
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

function writeLiveFileAtomic(filePath, body) {
  let existingUnsafe = false;
  try {
    fs.lstatSync(filePath);
    if (!isOwnedRegularFile(filePath)) existingUnsafe = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') existingUnsafe = true;
  }
  if (existingUnsafe) {
    return { ok: false, permanentError: true, failedTmpPath: '' };
  }
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch {
    return { ok: false, permanentError: false, failedTmpPath: '' };
  }
  let renamed = false;
  let lastRenameErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      renamed = true;
      break;
    } catch (err) {
      lastRenameErr = err;
      if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < 2) {
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15); } catch {}
        continue;
      }
      break;
    }
  }
  if (renamed) return { ok: true, permanentError: false, failedTmpPath: '' };

  try { fs.writeFileSync(tmpPath, '', { encoding: 'utf8', mode: 0o600 }); } catch {}
  let directOk = false;
  let permanentError = ['EISDIR', 'ENOTDIR', 'EACCES', 'EROFS'].includes(lastRenameErr?.code);
  if (process.platform === 'win32' && (lastRenameErr?.code === 'EPERM' || lastRenameErr?.code === 'EBUSY')) {
    try {
      const st = fs.lstatSync(filePath);
      if (st.isFile()) {
        fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o600 });
        directOk = true;
      } else {
        permanentError = true;
      }
    } catch (lstatErr) {
      if (lstatErr?.code === 'ENOENT') {
        try {
          fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
          directOk = true;
        } catch {}
      }
    }
  } else if (!permanentError) {
    try {
      if (!fs.lstatSync(filePath).isFile()) permanentError = true;
    } catch {}
  }
  return { ok: directOk, permanentError, failedTmpPath: tmpPath };
}

const GENERIC_TRANSCRIPT_BASENAMES = new Set([
  'transcript', 'conversation', 'messages', 'history', 'session', 'session_log', 'events', 'log', 'logs', 'rollout'
]);
const UUID_BASENAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function deriveSessionIdFromTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  const base = path.basename(transcriptPath, path.extname(transcriptPath)).trim();
  if (!base) return '';
  if (UUID_BASENAME_RE.test(base)) return base;
  const norm = transcriptPath.replace(/\\/g, '/');
  if (/\/\.claude\/projects\/[^/]+\/[^/]+\.jsonl$/i.test(norm) && !GENERIC_TRANSCRIPT_BASENAMES.has(base.toLowerCase()) && /^[A-Za-z0-9_-]{4,128}$/.test(base)) {
    return base;
  }
  return '';
}

function resolvePayloadSessionId(payload, transcriptPath = '') {
  const direct = String(
    payload?.session_id || payload?.sessionId || payload?.conversation_id || payload?.conversationId || ''
  ).trim();
  if (direct) return direct;
  return deriveSessionIdFromTranscript(transcriptPath || payload?.transcript_path || payload?.transcriptPath || '');
}

function createLiveStatusTracker({ prefix = LIVE_STATUS_PREFIX, cwd = '', gitRoot = '', model = '', sessionId = '', backend = '' } = {}) {
  const targetFiles = [];
  const seenKeys = new Set();
  for (const dir of [cwd, gitRoot]) {
    const key = computeLiveWorkspaceKey(dir);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    targetFiles.push(path.join(os.tmpdir(), `${prefix}-${key}.json`));
  }
  let finished = false;
  let lastThrottledAt = 0;
  const disabledTargets = new Set();
  const pendingTrashTmpFiles = [];
  const state = {
    pid: process.pid,
    sessionId: String(sessionId || '').trim(),
    cwd: cwd ? realPathOrResolve(cwd) : process.cwd(),
    model: model || 'unknown',
    backend: String(backend || '').trim().toLowerCase(),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    reads: 0,
    thinkingTokens: 0,
    thinkingChars: 0,
    outputTokens: 0,
    lastActivity: 'starting',
    lastThinking: '',
    lastMessage: '',
    thinkingStep: '',
    status: 'running',
    finishedAt: null,
    verdict: ''
  };

  const cleanup = () => {
    if (pendingTrashTmpFiles.length === 0) return;
    trashFilesSafe(pendingTrashTmpFiles.splice(0));
  };

  const writeSnapshot = (patch = {}) => {
    if (targetFiles.length === 0) return;
    const now = Date.now();
    Object.assign(state, patch, { updatedAt: now });
    const selfKey = String(process.pid);
    for (const filePath of targetFiles) {
      if (disabledTargets.has(filePath)) continue;
      let runs = {};
      try {
        const st = fs.lstatSync(filePath);
        const ownerOk = process.platform === 'win32' || typeof process.getuid !== 'function' || st.uid === process.getuid();
        if (!st.isFile() || st.isSymbolicLink() || !ownerOk) {
          disabledTargets.add(filePath);
          continue;
        }
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed && parsed.runs && typeof parsed.runs === 'object' && !Array.isArray(parsed.runs)) {
          for (const [k, entry] of Object.entries(parsed.runs)) {
            if (!entry || typeof entry !== 'object' || k === selfKey) continue;
            const pidNum = Number(entry.pid ?? k);
            const isRun = entry.status === 'running';
            const keepRunning = isRun && Number.isFinite(entry.updatedAt) && now - entry.updatedAt < LIVE_STALE_MS && isPidAlive(pidNum);
            const keepDone = !isRun && (entry.status === 'done' || entry.status === 'error') && Number.isFinite(entry.finishedAt) && now - entry.finishedAt <= LIVE_FINISHED_TTL_MS;
            if (keepRunning || keepDone) runs[k] = entry;
          }
        }
      } catch {
        runs = {};
      }
      runs[selfKey] = { ...state };
      const res = writeLiveFileAtomic(filePath, `${JSON.stringify({ version: 1, runs })}\n`);
      if (res.failedTmpPath) pendingTrashTmpFiles.push(res.failedTmpPath);
      if (res.permanentError) disabledTargets.add(filePath);
    }
  };

  return {
    update(patch = {}) {
      if (finished) return;
      writeSnapshot(patch);
    },
    updateThrottled(patch = {}, minIntervalMs = 1000) {
      if (finished) return;
      const now = Date.now();
      if (now - lastThrottledAt < minIntervalMs) return;
      lastThrottledAt = now;
      writeSnapshot(patch);
    },
    finish({ status = 'done', verdict = '', ...rest } = {}) {
      if (finished) return;
      finished = true;
      writeSnapshot({ ...rest, status, finishedAt: Date.now(), verdict });
      cleanup();
    },
    cleanup,
    isFinished() {
      return finished;
    }
  };
}

function summarizeReviewVerdict(parsedText) {
  const trimmed = String(parsedText || '').trim();
  if (!trimmed) return 'Empty output';
  const proseForCounts = trimmed.replace(/`[^`\n]*`/g, ' ');
  const countTag = (tag) => (proseForCounts.match(new RegExp(`\\[${tag}\\]`, 'gi')) || []).length;
  const critical = countTag('Critical');
  const high = countTag('High');
  const medium = countTag('Medium');
  if (critical + high + medium > 0) {
    return `Issues found (Critical: ${critical}, High: ${high}, Medium: ${medium})`;
  }
  const partialLine = trimmed.split(/\r?\n/).find((line) => /^\s*`?PARTIAL\s*[—–-]\s*reviewed\s+\d+\/\d+;\s*deferred:/i.test(line));
  if (partialLine) return partialLine.trim().slice(0, 240);
  if (/^`?OK\s*(?:—|--|-)\s*no issues`?[.!]?$/i.test(trimmed)) return 'OK — no issues';
  return 'Review feedback returned';
}

function spawnClaudeReview(launch, { cwd, input, timeoutMs, stallTimeoutMs = 0, model, agentName, heartbeatMs, quiet, liveTracker = null, accel, budget = null, coverageReviewed = undefined, coverageTotal = undefined, deferredCount = undefined }) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stalled = false;
    let sawTerminal = false;
    let sawJson = false;
    let finalResponse = null;
    let finalError = '';
    const assistantTextByMsgId = new Map();
    let lastAssistantText = '';
    let lastNonEmptyStreamDelta = '';
    let streamDeltaTextBlocks = [];
    let textUpdateSeq = 0;
    let lastAssistantTextSeq = 0;
    let lastStreamDeltaSeq = 0;
    let rawFallback = '';
    let stderr = '';
    let lineBuf = '';
    let hardTimer = null;
    let resultKillTimer = null;
    let heartbeatTimer = null;
    let liveTickTimer = null;
    const startTime = Date.now();
    let readCount = 0;
    let activeToolSig = '';
    let totalThinkingChars = 0;
    let totalOutputTokens = 0;
    const outputTokensByMsgId = new Map();
    let anonymousOutputTokens = 0;
    let resultOutputTokens = 0;
    const recomputeOutputTokens = () => {
      if (resultOutputTokens > 0) {
        totalOutputTokens = resultOutputTokens;
        return;
      }
      let sum = anonymousOutputTokens;
      for (const v of outputTokensByMsgId.values()) sum += v;
      totalOutputTokens = sum;
    };
    let lastActivity = 'initializing';
    let lastThinkEmitAt = 0;
    let thinkBuf = '';
    let emittedInit = false;
    let currentStreamMsgId = '';
    let streamedThinkingInMsg = false;
    const streamedThinkingMsgIds = new Set();
    const seenToolUseIds = new Set();

    const emitProgress = (msg) => {
      if (quiet) return;
      try { process.stderr.write(`[Review Gate] ${msg}\n`); } catch {}
    };

    const emitThinkingExcerpt = (text) => {
      const clean = String(text || '').replace(/\s+/g, ' ').trim();
      if (clean.length < 4) return;
      lastThinkEmitAt = Date.now();
      emitProgress(`[${formatElapsed(lastThinkEmitAt - startTime)}] Thinking: ${clean.length > 200 ? `${clean.slice(0, 197)}...` : clean}`);
      liveTracker?.update({
        lastActivity: 'thinking',
        lastThinking: clean.length > 220 ? `${clean.slice(0, 217)}...` : clean,
        reads: readCount,
        thinkingChars: totalThinkingChars,
        outputTokens: totalOutputTokens
      });
    };

    const flushThinking = (minLen = 4) => {
      const clean = thinkBuf.replace(/\s+/g, ' ').trim();
      if (clean.length < minLen) return;
      thinkBuf = '';
      emitThinkingExcerpt(clean);
    };

    const pushThinking = (chunk) => {
      if (typeof chunk !== 'string' || !chunk) return;
      lastActivity = 'thinking';
      thinkBuf += chunk;
      if (thinkBuf.length > 1024) thinkBuf = thinkBuf.slice(-1024);
      const clean = thinkBuf.replace(/\s+/g, ' ').trim();
      const now = Date.now();
      const shouldFlush = (lastThinkEmitAt === 0 && (clean.length >= 40 || (thinkBuf.includes('\n') && clean.length >= 12)))
        || (lastThinkEmitAt > 0 && now - lastThinkEmitAt >= 3000 && clean.length >= 12);
      if (shouldFlush) flushThinking(12);
    };

    const stallInfo = stallTimeoutMs > 0 ? `, stall: ${Math.round(stallTimeoutMs / 1000)}s` : '';
    emitProgress(`Starting Claude read-only review (model: ${model}, agent: ${agentName || 'plan'}, timeout: ${Math.round(timeoutMs / 1000)}s${stallInfo})...`);
    liveTracker?.update({
      status: 'running',
      lastActivity: 'starting',
      reads: 0,
      thinkingChars: 0,
      outputTokens: 0
    });

    const child = spawn(launch.cmd, launch.args, {
      cwd,
      env: {
        ...process.env,
        CLAUDE_CODE_THINKING_DISPLAY: process.env.CLAUDE_CODE_THINKING_DISPLAY || 'summarized',
        REVIEW_GATE_SKIP: '1',
        REVIEW_GATE_READONLY: '1',
        MEMORIX_GATE_ENABLED: '0'
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: process.platform !== 'win32',
      windowsVerbatimArguments: launch.verbatim,
      windowsHide: true
    });
    if (child.pid) ACTIVE_REVIEW_CHILDREN.add(child.pid);

    const progressTracker = accel.createProgressTracker({
      runner: 'claude',
      pid: child.pid || 0,
      model,
      backend: 'cli',
      timeoutMs,
      stallTimeoutMs,
      ttftTimeoutMs: budget?.ttftTimeoutMs ?? accel.resolveTtftTimeoutMs(),
      toolGraceMs: budget?.toolGraceMs ?? accel.resolveToolGraceMs(stallTimeoutMs),
      toolLoopRepeat: budget?.toolLoopRepeat ?? accel.resolveToolLoopRepeat(),
      toolLoopWindowMs: budget?.toolLoopWindowMs ?? accel.resolveToolLoopWindowMs(),
      kill: () => { stalled = true; timedOut = true; try { killProcessTree(child.pid); } catch {} },
      onStall: () => { try { finish(1); } catch {} },
      quiet,
      waitForReady: true
    });
    const warningWatcher = accel.createTimeoutWarningWatcher({
      runner: 'claude',
      timeoutMs,
      thresholdPct: budget?.warningThresholdPct ?? accel.resolveWarningThresholdPct(),
      pid: child.pid || 0,
      model,
      backend: 'cli',
      phase: 'cli-pass',
      coverageReviewed,
      coverageTotal,
      deferredCount,
      quiet,
      onWarning: () => { try { liveTracker?.update({ warning: 'approaching timeout' }); } catch {} }
    });

    if (liveTracker) {
      liveTickTimer = setInterval(() => {
        liveTracker.update({
          reads: readCount,
          thinkingChars: totalThinkingChars,
          outputTokens: totalOutputTokens,
          lastActivity
        });
      }, LIVE_TICK_MS);
      liveTickTimer.unref?.();
    }

    if (heartbeatMs > 0) {
      heartbeatTimer = setInterval(() => {
        const thinkSuffix = totalThinkingChars > 0 ? `, thinking: ${totalThinkingChars} chars` : '';
        emitProgress(`[${formatElapsed(Date.now() - startTime)}] Still reviewing (model: ${model}, reads: ${readCount}${thinkSuffix}, last: ${lastActivity})...`);
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    }

    const finish = (status, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      clearTimeout(resultKillTimer);
      try { progressTracker.stop(); } catch {}
      try { warningWatcher.stop(); } catch {}
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (liveTickTimer) clearInterval(liveTickTimer);
      try { child.stdin?.destroy(); } catch {}
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      if (child.pid) ACTIVE_REVIEW_CHILDREN.delete(child.pid);
      flushThinking(4);
      const elapsed = formatElapsed(Date.now() - startTime);
      emitProgress(
        stalled
          ? `[${elapsed}] Stalled (no progress for ${Math.round(stallTimeoutMs / 1000)}s; reads: ${readCount})`
          : (timedOut
            ? `[${elapsed}] Timed out after ${Math.round(timeoutMs / 1000)}s (reads: ${readCount})`
            : `[${elapsed}] Done (reads: ${readCount}, output: ${totalOutputTokens} tok, thinking: ${totalThinkingChars} chars)`)
      );
      const aText = lastAssistantText.trim() ? lastAssistantText : '';
      const curDelta = streamDeltaTextBlocks.join('');
      const dText = curDelta.trim() ? curDelta : lastNonEmptyStreamDelta;
      const streamedText = (dText && (!aText || lastStreamDeltaSeq > lastAssistantTextSeq))
        ? dText
        : (aText || dText);
      const parsedText = sawJson
        ? (finalResponse && finalResponse.trim() ? finalResponse : streamedText)
        : rawFallback;
      resolve({
        status,
        parsedText,
        parsedError: finalError,
        stdout: sawJson ? '' : rawFallback,
        stderr,
        error,
        timedOut,
        stalled,
        reads: readCount,
        thinkingChars: totalThinkingChars,
        outputTokens: totalOutputTokens,
        sessionId
      });
    };

    let sessionId = '';
    const inspectLine = (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      try {
        const obj = JSON.parse(trimmed);
        if (!obj || typeof obj !== 'object') return;
        sawJson = true;
        if (!sessionId && (typeof obj.session_id === 'string' || typeof obj.sessionId === 'string')) {
          const cand = String(obj.session_id || obj.sessionId || '').trim();
          if (cand) sessionId = cand;
        }
        if (obj.type === 'system' && obj.subtype === 'init') {
          lastActivity = 'analyzing / thinking';
          try { progressTracker.markReady?.(); } catch {}
          try { progressTracker.note({ kind: 'step', lastActivity }); } catch {}
          const resolvedModel = obj.model || model || 'unknown';
          liveTracker?.update({ model: resolvedModel, lastActivity });
          if (!emittedInit) {
            emittedInit = true;
            emitProgress(`[${formatElapsed(Date.now() - startTime)}] Connected (model: ${resolvedModel}) — model is analyzing...`);
          }
        } else if (obj.type === 'assistant') {
          const msgId = obj.message?.id || obj.uuid || '';
          const alreadyStreamed = msgId ? streamedThinkingMsgIds.has(msgId) : streamedThinkingInMsg;
          const blocks = obj.message?.content || obj.content;
          if (Array.isArray(blocks)) {
            const msgTexts = [];
            for (const block of blocks) {
              if (!block || typeof block !== 'object') continue;
              if (block.type === 'thinking' || block.type === 'reasoning') {
                const thinkText = typeof block.thinking === 'string'
                  ? block.thinking
                  : (typeof block.text === 'string' ? block.text : '');
                if (thinkText && !alreadyStreamed) {
                  if (msgId) streamedThinkingMsgIds.add(msgId);
                  if (activeToolSig) {
                    try { progressTracker.toolEnd(activeToolSig); } catch {}
                    activeToolSig = '';
                  }
                  totalThinkingChars += thinkText.length;
                  lastActivity = 'thinking';
                  try { progressTracker.note({ kind: 'thinking', thinkingChars: totalThinkingChars, lastActivity }); } catch {}
                  emitThinkingExcerpt(thinkText);
                }
              } else if (block.type === 'tool_use') {
                const toolId = block.id || '';
                if (!toolId || !seenToolUseIds.has(toolId)) {
                  if (toolId) seenToolUseIds.add(toolId);
                  flushThinking(4);
                  readCount += 1;
                  const target = summarizeTarget(block.input);
                  lastActivity = target ? `${block.name || 'tool'} ${target}` : (block.name || 'tool');
                  const sig = toolSignature(block.name || 'tool', block.input);
                  if (activeToolSig) {
                    try { progressTracker.toolEnd(activeToolSig); } catch {}
                  }
                  activeToolSig = sig;
                  try { progressTracker.toolStart(sig, { reads: readCount, lastActivity }); } catch {}
                  emitProgress(`[${formatElapsed(Date.now() - startTime)}] ${lastActivity}`);
                  liveTracker?.update({
                    reads: readCount,
                    lastActivity,
                    thinkingChars: totalThinkingChars,
                    outputTokens: totalOutputTokens
                  });
                }
              } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
                flushThinking(4);
                if (activeToolSig) {
                  try { progressTracker.toolEnd(activeToolSig); } catch {}
                  activeToolSig = '';
                }
                msgTexts.push(block.text);
                lastActivity = 'writing review';
                try { progressTracker.note({ kind: 'text', outputTokens: totalOutputTokens, lastActivity }); } catch {}
                liveTracker?.updateThrottled({ lastActivity, outputTokens: totalOutputTokens });
              }
            }
            if (msgTexts.length > 0) {
              const joinedMsg = msgTexts.join('');
              if (joinedMsg.trim()) {
                if (msgId) {
                  const prev = assistantTextByMsgId.get(msgId) || '';
                  const merged = !prev
                    ? joinedMsg
                    : (joinedMsg.startsWith(prev)
                      ? joinedMsg
                      : (prev.endsWith(joinedMsg) ? prev : `${prev}${joinedMsg}`));
                  assistantTextByMsgId.set(msgId, merged);
                  lastAssistantText = merged;
                  lastAssistantTextSeq = ++textUpdateSeq;
                } else {
                  lastAssistantText = joinedMsg;
                  lastAssistantTextSeq = ++textUpdateSeq;
                }
              }
            }
          }
          if (!msgId) streamedThinkingInMsg = false;
          if (obj.message?.usage?.output_tokens) {
            const outTok = Number(obj.message.usage.output_tokens) || 0;
            if (outTok > 0) {
              if (msgId) {
                outputTokensByMsgId.set(msgId, Math.max(outputTokensByMsgId.get(msgId) || 0, outTok));
              } else {
                anonymousOutputTokens += outTok;
              }
              recomputeOutputTokens();
            }
          }
        } else if (obj.type === 'stream_event') {
          const ev = obj.event || {};
          if (ev.type === 'message_start') {
            if (streamDeltaTextBlocks.length > 0) {
              const flushedDelta = streamDeltaTextBlocks.join('');
              if (flushedDelta.trim()) lastNonEmptyStreamDelta = flushedDelta;
              streamDeltaTextBlocks = [];
            }
            currentStreamMsgId = ev.message?.id || '';
            streamedThinkingInMsg = false;
          } else if (ev.type === 'content_block_start') {
            const cbType = ev.content_block?.type;
            if (cbType === 'thinking' || cbType === 'redacted_thinking') {
              lastActivity = 'thinking';
            }
          } else if (ev.type === 'content_block_delta') {
            const delta = ev.delta || {};
            if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
              if (currentStreamMsgId) streamedThinkingMsgIds.add(currentStreamMsgId);
              streamedThinkingInMsg = true;
              if (activeToolSig) {
                try { progressTracker.toolEnd(activeToolSig); } catch {}
                activeToolSig = '';
              }
              totalThinkingChars += delta.thinking.length;
              try { progressTracker.note({ kind: 'thinking', thinkingChars: totalThinkingChars, lastActivity: 'thinking' }); } catch {}
              pushThinking(delta.thinking);
            } else if (delta.type === 'text_delta' && typeof delta.text === 'string') {
              flushThinking(4);
              if (activeToolSig) {
                try { progressTracker.toolEnd(activeToolSig); } catch {}
                activeToolSig = '';
              }
              streamDeltaTextBlocks.push(delta.text);
              if (delta.text.trim()) lastStreamDeltaSeq = ++textUpdateSeq;
              lastActivity = 'writing review';
              try { progressTracker.note({ kind: 'text', outputTokens: totalOutputTokens, lastActivity }); } catch {}
              liveTracker?.updateThrottled({ lastActivity, outputTokens: totalOutputTokens });
            }
          } else if (ev.type === 'content_block_stop') {
            flushThinking(4);
          }
        } else if (obj.type === 'user') {
          const content = obj.message?.content ?? obj.content;
          if (Array.isArray(content) && content.some((c) => c && c.type === 'tool_result') && activeToolSig) {
            try { progressTracker.toolEnd(activeToolSig); } catch {}
            activeToolSig = '';
          }
        } else if (obj.type === 'result') {
          flushThinking(4);
          if (obj.usage?.output_tokens) {
            resultOutputTokens = Number(obj.usage.output_tokens) || 0;
            recomputeOutputTokens();
          }
          if (obj.is_error || obj.error) {
            const errText = accel.formatStreamError([obj.error, obj.errors, obj.result], {
              envelopes: [obj],
              fallback: finalError ? '' : 'claude returned error result'
            });
            finalError = accel.appendStreamError(finalError, errText, { priority: true });
          } else if (typeof obj.result === 'string') {
            finalResponse = obj.result;
          }
          sawTerminal = true;
          try { progressTracker.stop(); warningWatcher.stop(); } catch {}
          if (!resultKillTimer) {
            resultKillTimer = setTimeout(() => { killProcessTree(child.pid); finish(0); }, 1500);
            resultKillTimer.unref();
          }
        } else if (obj.type === 'error' || (!obj.type && obj.error)) {
          flushThinking(4);
          const errText = accel.formatStreamError([obj.error, obj.message], {
            envelopes: [obj],
            fallback: finalError ? '' : 'claude stream error'
          });
          finalError = accel.appendStreamError(finalError, errText, { priority: true });
          sawTerminal = true;
          try { progressTracker.stop(); warningWatcher.stop(); } catch {}
          if (!resultKillTimer) {
            resultKillTimer = setTimeout(() => { killProcessTree(child.pid); finish(0); }, 1500);
            resultKillTimer.unref();
          }
        }
      } catch {
        if (!sawJson && rawFallback.length < 256 * 1024) rawFallback += `${rawLine}\n`;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      lineBuf += chunk;
      let nlIdx;
      while ((nlIdx = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, nlIdx);
        lineBuf = lineBuf.slice(nlIdx + 1);
        inspectLine(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 1024 * 1024) stderr += chunk.slice(0, 1024 * 1024 - stderr.length);
    });

    child.on('error', (err) => finish(1, err));
    child.on('close', (code) => {
      if (lineBuf.trim()) inspectLine(lineBuf);
      finish(sawTerminal && !timedOut ? 0 : (code ?? 1));
    });

    hardTimer = setTimeout(() => {
      timedOut = true;
      accel.recordWatchdogTimeout('claude', {
        reason: 'hard_timeout', pid: child.pid, model, backend: 'cli',
        timeoutMs, elapsedMs: Date.now() - startTime, lastActivity,
        stderrTail: stderr.slice(-500)
      }, { quiet });
      killProcessTree(child.pid);
      finish(1);
    }, timeoutMs);
    hardTimer.unref();

    try {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    } catch {}
  });
}

async function runCliReview(opts) {
  if (opts.hasUnknownFlag) {
    process.stderr.write('[Review Gate] Unknown flag for --run\n');
    process.exitCode = 2;
    return;
  }
  const cfg = loadConfig();
  const accel = await getAccel();
  const cliEffort = opts.hasEffortFlag ? String(opts.effort || '').trim().toLowerCase() : '';
  if (opts.hasEffortFlag && !isValidEffort(cliEffort)) {
    process.stderr.write(`[Review Gate] Invalid effort for --run: "${opts.effort || ''}"\n`);
    process.exitCode = 2;
    return;
  }
  let candidateModels = [];
  let modelPlan = { candidates: [], skipped: [], allBlocked: false, activeCooldowns: {} };
  if (opts.hasModelFlag) {
    const explicit = withEffortOverride((opts.model || '').trim(), cliEffort);
    if (!isValidConfiguredModel(explicit)) {
      process.stderr.write(`[Review Gate] Invalid model for --run: "${opts.model || ''}"\n`);
      process.exitCode = 2;
      return;
    }
    candidateModels = [explicit];
    modelPlan = accel.planModelCandidates([explicit], 'claude', { explicitModel: explicit });
  } else {
    const configModels = getConfigModels(cfg)
      .filter((m) => isValidConfiguredModel(m))
      .map((m) => withEffortOverride(m, cliEffort));
    if (configModels.length === 0) {
      process.stderr.write(`[Review Gate] Invalid model for --run: "${cfg.model || ''}"\n`);
      process.exitCode = 2;
      return;
    }
    modelPlan = accel.planModelCandidates(configModels, 'claude');
    candidateModels = modelPlan.candidates;
  }
  const rawModel = candidateModels[0];
  const modelSpecMod = await getBackends();
  const backendsMod = process.env.REVIEW_GATE_WORKER !== '1' ? modelSpecMod : null;
  const backendCfg = backendsMod ? backendsMod.resolveBackendsConfig(cfg) : null;
  const candidateSpecs = candidateModels.map((m) => modelSpecMod.parseAgentModelSpec(m, 'claude'));
  const anyCrossAgent = candidateSpecs.some((s) => s.isCrossAgent);
  const routeBackendsRaw = backendsMod && backendCfg && (anyCrossAgent || (backendCfg.explicitBackends && backendCfg.hasNonCliBackend))
    ? backendCfg.backends
    : ['cli'];
  const routeBackends = routeBackendsRaw;
  let packetData = null;
  let resolvedPacketPath = null;
  let packetToCleanup = null;
  if (opts.hasPacketFlag) {
    if (opts.hasInvalidPacketFlag || !opts.packet) {
      process.stderr.write('[Review Gate] Missing --packet path\n');
      process.exitCode = 2;
      return;
    }
    const loadedPkt = loadReviewPacket(opts.packet);
    if (!loadedPkt.ok) {
      process.stderr.write(`[Review Gate] ${loadedPkt.error}\n`);
      process.exitCode = 2;
      return;
    }
    packetData = loadedPkt.data;
    resolvedPacketPath = loadedPkt.resolvedPath;
    if (packetData.autoCleanup && isManagedPacketFile(resolvedPacketPath)) {
      packetToCleanup = resolvedPacketPath;
    }
  }

  let changes = null;
  let liveTracker = null;
  let mcpConfigTempDir = null;
  let mcpConfigPath = '';
  const extraTempPatchPaths = [];

  try {
    const effectiveCwd = opts.hasCwdFlag ? opts.cwd : (packetData?.cwd || opts.cwd);
    const effectiveTranscript = opts.transcript || packetData?.transcriptPath || '';
    const packetBaseDir = packetData?.cwd || effectiveCwd;
    const resolvedPacketFiles = (packetData?.files || []).map((f) => (
      path.isAbsolute(f) ? f : path.resolve(packetBaseDir, f)
    ));
    const effectiveFiles = [...resolvedPacketFiles, ...(opts.files || [])];

    let taskFileText = '';
    let resolvedTaskFilePath = null;
    if (opts.hasTaskFileFlag) {
      if (opts.hasInvalidTaskFileFlag || !opts.taskFile) {
        process.stderr.write('[Review Gate] Missing --task-file path\n');
        process.exitCode = 2;
        return;
      }
      const loadedTask = loadTaskFile(opts.taskFile, effectiveCwd);
      if (!loadedTask.ok) {
        process.stderr.write(`[Review Gate] ${loadedTask.error}\n`);
        process.exitCode = 2;
        return;
      }
      taskFileText = loadedTask.text;
      resolvedTaskFilePath = loadedTask.resolvedPath;
    }

    changes = collectChanges({
      cwd: effectiveCwd,
      files: effectiveFiles,
      maxInlineChars: opts.maxInlineChars || MAX_INLINE_CHARS,
      accel
    });
  const transcriptUserRequest = (packetData?.userRequest || extractUserContext(effectiveTranscript) || '').trim();
  const explicitNotes = [opts.task, taskFileText, packetData?.task, (process.env.REVIEW_GATE_TASK || '').trim()]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join('\n\n')
    .trim();
  const useSeparateTaskNotes = Boolean(explicitNotes && transcriptUserRequest);
  const userRequest = useSeparateTaskNotes
    ? transcriptUserRequest
    : (explicitNotes || transcriptUserRequest || '').trim();
  let taskNotes = useSeparateTaskNotes ? explicitNotes : '';
  const promptTemplate = loadReviewPromptTemplate();
  const budgetCfg = accel.resolveRunnerBudgetConfig({ cfg, defaultTimeoutMs: DEFAULT_TIMEOUT_MS });
  const fixedPromptOverheadChars = (promptTemplate?.text?.length || 0) + 4000;
  const adaptiveReserveMs = accel.computeFallbackReserveMs(budgetCfg.totalTimeoutMs, {
    hasFallback: candidateSpecs.slice(1).some((s) => routeBackends[0] !== 'cli' || !s.isCrossAgent) || accel.hasRunnableBackendAfter(routeBackends, 0, { candidateSpec: candidateSpecs[0], allowUnenforcedOrca: cfg.allowUnenforcedOrca === true }),
    reserveRatio: budgetCfg.reserveRatio,
    reserveFloorMs: budgetCfg.reserveFloorMs,
    reserveCapRatio: budgetCfg.reserveCapRatio
  });
  const adaptiveAttemptBudgetMs = Math.max(30_000, Math.min(budgetCfg.shardAttemptTimeoutMs, budgetCfg.totalTimeoutMs - budgetCfg.safetyMarginMs - adaptiveReserveMs));
  const adaptivePrepackBudget = accel.computeAdaptivePrepackBudget({ attemptBudgetMs: adaptiveAttemptBudgetMs, fixedOverheadChars: fixedPromptOverheadChars });
  const agentName = resolveReadOnlyAgentName(effectiveCwd, changes.gitRoot);
  const runPrechecks = !opts.noPrecheck && process.env.REVIEW_GATE_NO_PRECHECK !== '1' && process.env.REVIEW_GATE_NO_PRECHECK !== 'true';
  const prechecks = runPrechecks
    ? accel.runLocalStaticPrechecks({
        cwd: effectiveCwd,
        gitRoot: changes.gitRoot,
        files: changes.changedFiles,
        fileMap: changes.changedFileMap,
        diffText: changes.rawDiffText
      })
    : null;
  const parentSessionId = String(opts.sessionId || packetData?.sessionId || deriveSessionIdFromTranscript(effectiveTranscript) || '').trim() || 'default';
  const scopedSessionId = parentSessionId === 'default' ? '' : parentSessionId;
  const ckptRunner = scopedSessionId ? `claude:${scopedSessionId}` : 'claude';
  const scopeKey = accel.normalizeScopeKey(effectiveFiles, effectiveCwd);
  const ckptPath = accel.getCheckpointPath({ cwd: effectiveCwd, gitRoot: changes.gitRoot, scopeKey, runner: ckptRunner });
  const useCache = !opts.noCache && process.env.REVIEW_GATE_NO_CACHE !== '1' && process.env.REVIEW_GATE_NO_CACHE !== 'true';
  const forceFull = opts.full || process.env.REVIEW_GATE_FULL === '1' || process.env.REVIEW_GATE_FULL === 'true';
  const resetCkpt = opts.resetCheckpoint || process.env.REVIEW_GATE_RESET_CHECKPOINT === '1' || process.env.REVIEW_GATE_RESET_CHECKPOINT === 'true';
  const priorCkpt = accel.resolvePriorCheckpoint({
    cwd: effectiveCwd,
    gitRoot: changes.gitRoot,
    runner: ckptRunner,
    scopeKey,
    currentFiles: changes.changedFiles,
    useCache,
    resetCheckpoint: resetCkpt
  });
  const priorPartialBlock = accel.buildPriorPartialFindingsBlock(priorCkpt);
  if (priorPartialBlock) {
    taskNotes = [taskNotes, priorPartialBlock].filter(Boolean).join('\n\n');
  }
  const currentSnapshots = accel.buildFileSnapshots({
    cwd: effectiveCwd,
    gitRoot: changes.gitRoot,
    files: changes.changedFiles,
    fileMap: changes.changedFileMap
  });
  const rawDiffTrim = String(changes.rawDiffText || '').trim();
  const totalDiffLines = rawDiffTrim
    ? rawDiffTrim.split(/\r?\n/).length
    : Object.values(currentSnapshots).reduce((sum, s) => sum + (s?.lines || 0), 0);
  const incrementalPlan = accel.evaluateIncrementalPlan({
    checkpoint: priorCkpt,
    headCommit: changes.headCommit,
    model: rawModel,
    currentSnapshots,
    totalDiffLines,
    forceFull: forceFull || (Array.isArray(priorCkpt?.coverage?.deferredFiles) && priorCkpt.coverage.deferredFiles.length > 0),
    resetCheckpoint: resetCkpt,
    multiRepo: Boolean(changes.multiRepo)
  });
  const prepackedTargets = (incrementalPlan.mode === 'incremental' && incrementalPlan.changedSincePrev.length > 0)
    ? incrementalPlan.changedSincePrev
    : changes.changedFiles;
  const prepackedContext = accel.collectPrepackedContext({
    cwd: effectiveCwd,
    gitRoot: changes.gitRoot,
    changedFiles: prepackedTargets,
    fileMap: changes.changedFileMap,
    repoFilesList: changes.allRepoFiles,
    skipRelSet: new Set(changes.inlineFullFiles || []),
    maxBundleChars: adaptivePrepackBudget
  });
  const wantContinue = opts.cont || process.env.REVIEW_GATE_CONTINUE === '1' || process.env.REVIEW_GATE_CONTINUE === 'true';
  const prevSessionId = (wantContinue && incrementalPlan.mode === 'incremental' && priorCkpt?.sessionId && /^[A-Za-z0-9_-]{4,128}$/.test(String(priorCkpt.sessionId)))
    ? String(priorCkpt.sessionId)
    : '';
  const fileDiffs = accel.extractFileDiffMap(changes.rawDiffText || '');
  const shardPlan = accel.planReviewShards({
    changedFiles: changes.changedFiles,
    diffLength: (changes.text || '').length,
    fileWeights: accel.buildFileWeightsFromSnapshots(currentSnapshots),
    forceNoShard: opts.noShard || process.env.REVIEW_GATE_NO_SHARD === '1' || process.env.REVIEW_GATE_NO_SHARD === 'true',
    isContinue: Boolean(prevSessionId),
    isIncremental: incrementalPlan.mode === 'incremental',
    parallelConfig: cfg.parallel,
    shardAttemptTimeoutMs: budgetCfg.shardAttemptTimeoutMs,
    fileDiffs,
    adaptive: {
      attemptBudgetMs: adaptiveAttemptBudgetMs,
      fixedOverheadChars: fixedPromptOverheadChars,
      prepackChars: (prepackedContext?.text || '').length,
      snapshots: currentSnapshots,
      userRequest,
      taskNotes,
      maxWorkers: cfg.parallel?.maxWorkers,
      maxBatchesPerRun: budgetCfg.maxBatchesPerRun,
      enabled: accel.adaptiveShardingEnabled({ cfg, routeBackends }),
      priorDeferredFiles: Array.isArray(priorCkpt?.coverage?.deferredFiles) ? priorCkpt.coverage.deferredFiles : [],
      priorReviewedFiles: accel.resolvePriorReviewedFiles(priorCkpt, currentSnapshots),
      priorReviewedParts: accel.resolvePriorReviewedParts(priorCkpt, currentSnapshots)
    }
  });
  const effMcp = accel.resolveEffectiveMcpConfig(cfg.mcp);
  const effSessionPersistence = accel.resolveEffectiveSessionPersistence(cfg.sessionPersistence);
  const filteredMcpServers = (!effMcp.keepAllServers && effMcp.mode !== 'off')
    ? accel.getFilteredClaudeMcpServers(effMcp, effectiveCwd)
    : {};
  const filteredMcpNames = Object.keys(filteredMcpServers);
  const baseShardCoverage = accel.snapshotShardPlanCoverage(shardPlan); const prompt = accel.buildDeterministicReviewPrompt(changes, {
    userRequest,
    taskNotes,
    promptTemplate,
    prechecks,
    incrementalPlan,
    prepackedContext,
    mcpMode: effMcp.mode
  });

  if (opts.dryRun) {
    const dryBackends = await getBackends();
    const rawSpec = dryBackends.parseAgentModelSpec(rawModel, 'claude');
    process.stdout.write(`${JSON.stringify({
      model: rawModel,
      targetAgent: rawSpec.targetAgent,
      isCrossAgent: rawSpec.isCrossAgent,
      resolvedModel: rawSpec.model || 'inherit',
      effort: rawSpec.isCrossAgent ? rawSpec.effort : (rawSpec.effort || cliEffort),
      models: candidateModels,
      skippedModels: modelPlan.skipped,
      cooldownMinutes: cfg.cooldownMinutes,
      parallel: cfg.parallel,
      mcp: {
        mode: effMcp.mode,
        keepAllServers: Boolean(effMcp.keepAllServers),
        allowServers: effMcp.allowServers,
        denyServers: effMcp.denyServers,
        enabledServers: effMcp.keepAllServers ? ['*'] : filteredMcpNames
      },
      sessionPersistence: effSessionPersistence,
      agent: agentName || null,
      cwd: path.resolve(effectiveCwd),
      gitRoot: changes.gitRoot,
      truncated: changes.truncated,
      patchPath: changes.patchPath,
      packetPath: resolvedPacketPath,
      taskFilePath: resolvedTaskFilePath,
      promptTemplatePath: promptTemplate.path,
      extraReadDirs: changes.extraReadDirs,
      hasUserRequest: Boolean(userRequest),
      hasTaskNotes: Boolean(taskNotes),
      readOnly: true,
      timeoutSec: accel.resolveDisplayTimeoutSec({ cfg, defaultTimeoutSec: DEFAULT_TIMEOUT_SEC }),
      promptChars: prompt.length,
      accel: {
        diffFlags: changes.diffFlags || ['--unified=3'],
        prepackedFiles: prepackedContext.prepackedFiles,
        prepackedOmitted: prepackedContext.omittedCount,
        mode: incrementalPlan.mode,
        round: incrementalPlan.round,
        fallbackReason: incrementalPlan.fallbackReason || null,
        precheckWarnings: prechecks?.warnings?.length || 0,
        precheckFailures: prechecks?.failures?.length || 0,
        sharded: shardPlan.enabled,
        strategy: shardPlan.strategy || 'single',
        shardCount: shardPlan.shards.length,
        synthesis: shardPlan.synthesis !== false,
        continueSessionId: prevSessionId || null,
        strictMcpConfig: !effMcp.keepAllServers
      },
      prompt
    })}\n`);
    return;
  }

  if (!opts.dryRun && changes.unreadableFiles?.length > 0 && !rawDiffTrim && (changes.changedFiles.length === 0 || changes.unreadableFiles.length >= changes.changedFiles.length)) {
    process.stderr.write(`[Review Gate] Cannot run review: all target file(s) unreadable (${changes.unreadableFiles.join(', ')})\n`);
    process.exitCode = 1;
    return;
  }

  const claudeBin = process.env.REVIEW_GATE_CLAUDE_BIN || 'claude';
  const target = resolveCliBinary(claudeBin);
  const timeoutMs = budgetCfg.totalTimeoutMs;
  const stallTimeoutMs = budgetCfg.stallTimeoutMs;
  const quiet = process.env.REVIEW_GATE_QUIET === '1' || process.env.REVIEW_GATE_QUIET === 'true';
  const runStartedAt = Date.now();
  if (!quiet && modelPlan.skipped.length > 0) {
    const skippedSummary = modelPlan.skipped
      .map((s) => `${s.model} (${s.reason}, ${accel.formatCooldownRemaining(s.remainingMs)} left)`)
      .join(', ');
    if (modelPlan.allBlocked) {
      process.stderr.write(`[Review Gate] All configured models are in cooldown (${skippedSummary}); retrying earliest-expiring model ${candidateModels[0]}\n`);
    } else {
      process.stderr.write(`[Review Gate] Skipping cooled-down model(s): ${skippedSummary}; starting with ${candidateModels[0]}\n`);
    }
  }

  const isClaudeResultFailed = (r) => Boolean(
    !r || r.timedOut || r.error || r.status !== 0 || r.parsedError || !r.parsedText || !r.parsedText.trim()
  );

  const overallDeadline = runStartedAt + budgetCfg.executionDeadlineMs;
  if (!effMcp.keepAllServers && effMcp.mode !== 'off' && filteredMcpNames.length > 0) {
    try {
      mcpConfigTempDir = fs.mkdtempSync(path.join(getPacketTempRoot({ create: true }), 'claude-mcp-'));
      mcpConfigPath = path.join(mcpConfigTempDir, 'mcp-config.json');
      fs.writeFileSync(mcpConfigPath, `${JSON.stringify({ mcpServers: filteredMcpServers })}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      mcpConfigPath = '';
    }
  }
  const warmReuseEnabled = Boolean(cfg.sessionReuse && cfg.sessionReuse.enabled !== false);
  const warmIdleMinutes = Math.max(1, Number(cfg.sessionReuse?.idleTimeoutMinutes) || 20);
  let totalAttempts = 0;
  let activeModel = candidateModels[0];
  let res = null;
  let emptyOutput = true;
  let failed = true;

  const minFallbackBudgetMs = Math.min(5_000, Math.max(500, Math.floor(timeoutMs / 4)));
  for (const routeBackend of routeBackends) {
    let backendUnavailable = false;
    let finalSuccess = false;
    if (routeBackend === 'orca' && cfg.allowUnenforcedOrca !== true) {
      res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: 'Backend orca unavailable (set allowUnenforcedOrca: true to opt in)', error: null, timedOut: false, stalled: false, reads: 0, thinkingChars: 0, outputTokens: 0 };
      failed = true;
      emptyOutput = true;
      backendUnavailable = true;
      if (!quiet) process.stderr.write('[Review Gate] Backend orca unavailable (set allowUnenforcedOrca: true to opt in); falling back to next backend...\n');
      continue;
    }
    for (let candIdx = 0; candIdx < candidateModels.length; candIdx++) {
    const remainingMs = overallDeadline - Date.now();
    if (totalAttempts > 0 && remainingMs <= minFallbackBudgetMs) {
      process.stderr.write('[Review Gate] Overall timeout budget exhausted; skipping remaining fallback model(s)\n');
      backendUnavailable = false;
      break;
    }
    const hasFallbackAttempt = candidateSpecs.slice(candIdx + 1).some((s) => routeBackend !== 'cli' || !s.isCrossAgent) || accel.hasRunnableBackendAfter(routeBackends, routeBackends.indexOf(routeBackend), { candidateSpec: candidateSpecs[candIdx], allowUnenforcedOrca: cfg.allowUnenforcedOrca === true });
    const fallbackReserveMs = accel.computeFallbackReserveMs(Math.max(0, remainingMs), {
      hasFallback: hasFallbackAttempt,
      reserveRatio: budgetCfg.reserveRatio,
      reserveFloorMs: budgetCfg.reserveFloorMs,
      reserveCapRatio: budgetCfg.reserveCapRatio
    });
    const attemptCapMs = (shardPlan.enabled && routeBackend === 'cli') ? budgetCfg.shardAttemptTimeoutMs : budgetCfg.attemptTimeoutMs;
    let passTimeoutMs = accel.computeAttemptTimeoutMs({
      remainingMs: overallDeadline - Date.now(),
      attemptCapMs,
      reserveMs: fallbackReserveMs,
      minMs: minFallbackBudgetMs
    });
    let passStallTimeoutMs = budgetCfg.stallTimeoutMs > 0 ? Math.min(budgetCfg.stallTimeoutMs, passTimeoutMs) : 0;
    const minShardBudgetMs = Math.min(5_000, Math.floor(passTimeoutMs / 2));
    const attemptDeadline = Math.min(overallDeadline, Date.now() + passTimeoutMs);
    const rawCandidateModel = candidateModels[candIdx];
    const spec = candidateSpecs[candIdx];
    activeModel = rawCandidateModel;
    totalAttempts += 1;

    // Multi-backend routing: configured backends outer, candidate models inner.
    if (routeBackend !== 'cli') {
      if (liveTracker) {
        if (!liveTracker.isFinished()) {
          liveTracker.finish({ status: 'error', verdict: 'Fallback' });
        }
        liveTracker.cleanup?.();
      }
      let activeBackend = routeBackend;
      const lastProgress = {
        reads: 0,
        lastActivity: `reviewing via ${spec.targetAgent}`,
        lastThinking: '',
        lastMessage: '',
        thinkingStep: ''
      };
      liveTracker = createLiveStatusTracker({
        prefix: LIVE_STATUS_PREFIX,
        cwd: effectiveCwd,
        gitRoot: changes.gitRoot,
        model: activeModel,
        sessionId: parentSessionId === 'default' ? '' : parentSessionId,
        backend: activeBackend
      });
      liveTracker.update({ status: 'running', backend: activeBackend, ...lastProgress });
      const liveTick = setInterval(() => {
        liveTracker?.update({ status: 'running', backend: activeBackend, ...lastProgress });
      }, LIVE_TICK_MS);
      liveTick.unref?.();
      const hbMs = resolveHeartbeatMs();
      const hbTimer = (!quiet && hbMs > 0) ? setInterval(() => {
        const elapsed = Math.floor((Date.now() - runStartedAt) / 1000);
        const mm = String(Math.floor(elapsed / 60)).padStart(2, '0');
        const ss = String(elapsed % 60).padStart(2, '0');
        process.stderr.write(`[Review Gate] [${mm}:${ss}] Still reviewing via backend (${spec.targetAgent})...\n`);
      }, hbMs) : null;
      hbTimer?.unref?.();
      let chainRes;
      try {
        chainRes = await backendsMod.runBackendChain({
          config: { ...cfg, backends: [routeBackend] },
          targetAgent: spec.targetAgent,
          isCrossAgent: spec.isCrossAgent,
          model: spec.model,
          effort: spec.isCrossAgent ? spec.effort : (spec.effort || cliEffort),
          cwd: effectiveCwd,
          parentSessionId,
          prompt,
          timeoutMs: passTimeoutMs,
          stallTimeoutMs: passStallTimeoutMs,
          ttftTimeoutMs: budgetCfg?.ttftTimeoutMs ?? accel.resolveTtftTimeoutMs(),
          toolLoopRepeat: budgetCfg?.toolLoopRepeat ?? accel.resolveToolLoopRepeat(),
          toolGraceMs: budgetCfg?.toolGraceMs,
          toolLoopWindowMs: budgetCfg?.toolLoopWindowMs,
          coverageReviewed: Array.isArray(shardPlan.reviewedFiles) ? shardPlan.reviewedFiles.length : changes.changedFiles.length,
          coverageTotal: Number(shardPlan.totalFiles) || changes.changedFiles.length,
          deferredCount: Array.isArray(shardPlan.deferredFiles) ? shardPlan.deferredFiles.length : 0,
          agentName: spec.isCrossAgent ? undefined : agentName,
          mcpPolicy: effMcp,
          quiet,
          runner: 'claude',
          onBackendStart: (b) => {
            activeBackend = String(b || '').trim().toLowerCase() || activeBackend;
            lastProgress.reads = 0;
            lastProgress.lastActivity = `reviewing via ${spec.targetAgent}`;
            lastProgress.lastThinking = '';
            lastProgress.lastMessage = '';
            lastProgress.thinkingStep = '';
            liveTracker?.update({ status: 'running', backend: activeBackend, ...lastProgress });
          },
          onProgress: (evt) => {
            if (Number.isFinite(evt?.reads)) lastProgress.reads = evt.reads;
            if (typeof evt?.lastActivity === 'string' && evt.lastActivity.trim()) lastProgress.lastActivity = evt.lastActivity.trim();
            if (typeof evt?.lastThinking === 'string') lastProgress.lastThinking = evt.lastThinking;
            if (typeof evt?.lastMessage === 'string') lastProgress.lastMessage = evt.lastMessage;
            if (typeof evt?.thinkingStep === 'string') lastProgress.thinkingStep = evt.thinkingStep;
            liveTracker?.update({ status: 'running', backend: activeBackend, ...lastProgress });
          }
        });
      } finally {
        clearInterval(liveTick);
        if (hbTimer) clearInterval(hbTimer);
      }
      if (chainRes.handled && String(chainRes.text || '').trim()) {
        const outText = String(chainRes.text).trim();
        const verdict = summarizeReviewVerdict(outText);
        accel.clearModelCooldown('claude', activeModel);
        liveTracker?.finish({ status: 'done', backend: chainRes.backend || 'acp', verdict, reads: lastProgress.reads, thinkingChars: 0, outputTokens: 0 });
        const hasUnreadableSnapshot = changes.unreadableFiles?.length > 0 || Object.values(currentSnapshots || {}).some((s) => s?.unreadable);
        if (useCache && !hasUnreadableSnapshot) {
          accel.saveCheckpoint(ckptPath, {
            status: 'done',
            headCommit: changes.headCommit,
            model: activeModel,
            round: incrementalPlan.round,
            verdict,
            findings: outText.slice(0, 12_000),
            sessionId: '',
            backend: chainRes.backend,
            backendSessionId: chainRes.sessionId || chainRes.dispatchId || '',
            files: currentSnapshots
          });
        }
        writePendingReviewReport({
          cwd: effectiveCwd,
          gitRoot: changes.gitRoot,
          sessionId: parentSessionId === 'default' ? '' : parentSessionId,
          model: activeModel,
          reads: lastProgress.reads,
          durationSec: Math.round((Date.now() - runStartedAt) / 1000),
          status: 'done',
          verdict,
          text: outText
        });
        process.stdout.write(`${outText}\n`);
        if (!quiet) {
          process.stderr.write(`[Review Gate] Completed via ${chainRes.backend} backend (agent=${spec.targetAgent}, reused=${Boolean(chainRes.reused)})\n`);
          process.stderr.write(`[Review Gate] Summary: ${verdict}\n`);
        }
        process.exitCode = 0;
        return;
      }
      const detail = (chainRes.attempts || []).map((a) => `${a.backend}:${a.reason || 'failed'}`).join(', ');
      if (chainRes.rateLimited) {
        const reasonDetail = String(chainRes.rateLimitReason || detail).trim();
        res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: reasonDetail, error: null, timedOut: false, stalled: false, reads: 0, thinkingTokens: 0, thinkingChars: 0, outputTokens: 0 };
        failed = true;
        emptyOutput = true;
        if (cfg.cooldownMinutes > 0) {
          accel.markModelCooldown('claude', activeModel, { reason: 'quota', detail: reasonDetail, cooldownMinutes: cfg.cooldownMinutes });
        }
        if (!quiet) {
          const lockPart = cfg.cooldownMinutes > 0 ? `; locked for ${cfg.cooldownMinutes}m` : '';
          const nextModel = candIdx + 1 < candidateModels.length ? candidateModels[candIdx + 1] : '';
          const fallbackPart = nextModel ? `. Falling back to ${nextModel}...` : '';
          process.stderr.write(`[Review Gate] Model ${activeModel} failed (quota: ${reasonDetail})${lockPart}${fallbackPart}\n`);
        }
        if (overallDeadline - Date.now() <= minFallbackBudgetMs) break;
        continue;
      }
      if (chainRes.timedOut || chainRes.stalled) {
        const reasonDetail = String(chainRes.timeoutReason || detail).trim();
        const hasFallbackBudget = overallDeadline - Date.now() > minFallbackBudgetMs;
        res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: reasonDetail, error: null, timedOut: Boolean(chainRes.timedOut), stalled: Boolean(chainRes.stalled), reads: lastProgress.reads, thinkingTokens: 0, thinkingChars: 0, outputTokens: 0 };
        failed = true;
        emptyOutput = true;
        if (!quiet) {
          const backendLabel = String(chainRes.timedOutBackend || 'backend').toUpperCase();
          const nextModel = candIdx + 1 < candidateModels.length ? candidateModels[candIdx + 1] : '';
          const fallbackPart = (nextModel && hasFallbackBudget) ? `. Falling back to ${nextModel}...` : '';
          process.stderr.write(`[Review Gate] Model ${activeModel} ${chainRes.stalled ? 'stalled' : 'timed out'} via ${backendLabel} (${reasonDetail})${fallbackPart}\n`);
        }
        if (!hasFallbackBudget) break;
        continue;
      }
      const backendFailure = backendsMod.classifyBackendFailure(chainRes);
      if (backendFailure.level === 'backend') {
        res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: `Backend ${routeBackend} unavailable (${detail})`, error: null, timedOut: false, stalled: false, reads: 0, thinkingChars: 0, outputTokens: 0 };
        failed = true;
        emptyOutput = true;
        backendUnavailable = true;
        if (!quiet) {
          process.stderr.write(`[Review Gate] Backend ${routeBackend} unavailable (${detail}); falling back to next backend...\n`);
        }
        break;
      }
      const isTimedOut = Boolean(chainRes.timedOut) || (overallDeadline - Date.now() <= 0);
      res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: `Review failed for ${activeModel} via ${routeBackend} (${detail})`, error: null, timedOut: isTimedOut, stalled: false, reads: 0, thinkingChars: 0, outputTokens: 0 };
      failed = true;
      emptyOutput = true;
      const cls = accel.classifyModelFailure(res);
      if (cls.shouldCooldown && cfg.cooldownMinutes > 0) {
        accel.markModelCooldown('claude', activeModel, { reason: cls.reason, detail: cls.detail, cooldownMinutes: cfg.cooldownMinutes });
      }
      if (!quiet) {
        const nextModel = candIdx + 1 < candidateModels.length ? candidateModels[candIdx + 1] : '';
        const fallbackPart = nextModel ? `. Falling back to ${nextModel} on same backend...` : '';
        process.stderr.write(`[Review Gate] Model ${activeModel} failed via ${routeBackend} (${detail})${fallbackPart}\n`);
      }
      if (overallDeadline - Date.now() <= minFallbackBudgetMs) break;
      continue;
    }
    if (spec.isCrossAgent) {
      res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: `Cross-agent model ${activeModel} cannot run via CLI backend`, error: null, timedOut: false, stalled: false, reads: 0, thinkingChars: 0, outputTokens: 0 };
      failed = true;
      emptyOutput = true;
      if (!quiet) process.stderr.write(`[Review Gate] Model ${activeModel} skipped on CLI backend (cross-agent)\n`);
      continue;
    }
    if (liveTracker) {
      if (!liveTracker.isFinished()) {
        liveTracker.finish({ status: 'error', verdict: 'Fallback' });
      }
      liveTracker.cleanup?.();
    }
    liveTracker = createLiveStatusTracker({
      prefix: LIVE_STATUS_PREFIX,
      cwd: effectiveCwd,
      gitRoot: changes.gitRoot,
      model: activeModel,
      sessionId: String(opts.sessionId || packetData?.sessionId || deriveSessionIdFromTranscript(effectiveTranscript) || '').trim(),
      backend: 'cli'
    });

    const warmKey = accel.buildWarmSessionKey({ cwd: effectiveCwd, parentSessionId, model: activeModel, effort: spec.effort || '', agentName });
    const warmEntry = warmReuseEnabled ? accel.getWarmSession('claude', warmKey, { idleTimeoutMinutes: warmIdleMinutes }) : null;
    const warmResumeId = String(warmEntry?.sessionId || '');

    const runSingleClaudePass = async (passPrompt, { resumeId = '', passPatchPath = changes.patchPath, passExtraReadDirs = changes.extraReadDirs, passTracker = liveTracker, timeoutOverrideMs = 0 } = {}) => {
      let effectiveTimeoutMs = timeoutOverrideMs > 0 ? timeoutOverrideMs : passTimeoutMs;
      let effectiveStallTimeoutMs = timeoutOverrideMs > 0 ? (budgetCfg.stallTimeoutMs > 0 ? Math.min(budgetCfg.stallTimeoutMs, effectiveTimeoutMs) : 0) : passStallTimeoutMs;
      const execPass = async (sid) => {
        const enableClaudeMcpTools = effMcp.mode !== 'off' && (effMcp.keepAllServers || filteredMcpNames.length > 0);
        const claudeArgs = [
          '--print',
          '--tools', enableClaudeMcpTools ? 'Read,Grep,Glob,Skill,ToolSearch,ListMcpResourcesTool,ReadMcpResourceTool' : 'Read,Grep,Glob,Skill',
          '--disallowedTools', 'Edit,Write,MultiEdit,NotebookEdit,Bash,PowerShell,WebFetch,WebSearch,Agent,Task,TodoWrite,EnterPlanMode,ExitPlanMode,AskUserQuestion,CronCreate,CronDelete,ScheduleWakeup',
          '--permission-mode', 'plan',
          '--output-format', 'stream-json',
          '--include-partial-messages',
          '--verbose'
        ];
        if (enableClaudeMcpTools) {
          const allowedTools = ['Read', 'Grep', 'Glob', 'Skill', 'ToolSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool'];
          if (effMcp.keepAllServers) {
            allowedTools.push('mcp__*');
            for (const id of Object.keys(accel.getFilteredClaudeMcpServers({ mode: 'readonly', keepAllServers: true }, effectiveCwd))) {
              allowedTools.push(`mcp__${id}__*`);
              const norm = id.replace(/[^A-Za-z0-9_]/g, '_');
              if (norm !== id) allowedTools.push(`mcp__${norm}__*`);
            }
          } else {
            for (const id of filteredMcpNames) {
              allowedTools.push(`mcp__${id}__*`);
              const norm = id.replace(/[^A-Za-z0-9_]/g, '_');
              if (norm !== id) allowedTools.push(`mcp__${norm}__*`);
            }
          }
          claudeArgs.push('--allowedTools', [...new Set(allowedTools)].join(','));
        }
        if (!effMcp.keepAllServers) {
          claudeArgs.push('--strict-mcp-config');
          if (mcpConfigPath) claudeArgs.push('--mcp-config', mcpConfigPath);
        }
        if (sid) claudeArgs.push('--resume', sid);
        else if (!warmReuseEnabled && effSessionPersistence !== 'keep' && !(wantContinue && useCache && !shardPlan.enabled)) claudeArgs.push('--no-session-persistence');
        if (agentName) claudeArgs.push('--agent', agentName);
        const addDirs = new Set();
        if (passPatchPath) addDirs.add(path.dirname(passPatchPath));
        for (const d of passExtraReadDirs || []) addDirs.add(d);
        if (addDirs.size > 0) claudeArgs.push('--add-dir', ...addDirs);
        const modelSpec = splitModelEffort(stripSameAgentPrefix(activeModel));
        if (modelSpec.model && modelSpec.model.toLowerCase() !== 'inherit' && !modelSpec.model.startsWith('<') && SAFE_MODEL_RE.test(modelSpec.model)) claudeArgs.push('--model', modelSpec.model);
        if (modelSpec.effort) claudeArgs.push('--effort', modelSpec.effort);
        return spawnClaudeReview(buildCliLaunch(target, claudeArgs), {
          cwd: effectiveCwd,
          input: passPrompt,
          timeoutMs: effectiveTimeoutMs,
          stallTimeoutMs: effectiveStallTimeoutMs,
          model: activeModel,
          agentName,
          heartbeatMs: resolveHeartbeatMs(),
          quiet,
          liveTracker: passTracker,
          accel,
          budget: budgetCfg,
          coverageReviewed: Array.isArray(shardPlan.reviewedFiles) ? shardPlan.reviewedFiles.length : changes.changedFiles.length,
          coverageTotal: Number(shardPlan.totalFiles) || changes.changedFiles.length,
          deferredCount: Array.isArray(shardPlan.deferredFiles) ? shardPlan.deferredFiles.length : 0
        });
      };
      let passRes = await execPass(resumeId);
      if (resumeId && isClaudeResultFailed(passRes)) {
        if (!quiet) process.stderr.write('[Review Gate] Claude session --continue failed; falling back to fresh review...\n');
        const retryRemainingMs = attemptDeadline - Date.now();
        if (retryRemainingMs > minFallbackBudgetMs) {
          effectiveTimeoutMs = Math.max(minFallbackBudgetMs, Math.min(effectiveTimeoutMs, retryRemainingMs));
          effectiveStallTimeoutMs = budgetCfg.stallTimeoutMs > 0 ? Math.min(budgetCfg.stallTimeoutMs, effectiveTimeoutMs) : 0;
          passRes = await execPass('');
        }
      }
      return passRes;
    };

    if (shardPlan.enabled) { accel.restoreShardPlanCoverage(shardPlan, baseShardCoverage);
      const shardQueue = [...shardPlan.shards];
      const shardOutputs = new Array(shardPlan.shards.length);
      const concurrency = Math.min(shardPlan.maxWorkers || cfg.parallel?.maxWorkers || 3, shardQueue.length);
      if (!quiet) {
        process.stderr.write(`[Review Gate] Parallel review (${shardPlan.strategy || 'shard'}, ${shardPlan.shards.length} workers, concurrency=${concurrency})...\n`);
      }
      const passStats = new Map();
      const buildAggPassStats = (passKey, patch = {}, prev = {}) => {
        const next = { ...prev, ...patch };
        passStats.set(passKey, next);
        const agg = {
          reads: 0,
          thinkingChars: 0,
          outputTokens: 0,
          lastActivity: next.lastActivity || prev.lastActivity
        };
        if (next.lastThinking !== undefined) agg.lastThinking = next.lastThinking;
        if (next.warning !== undefined) agg.warning = next.warning;
        if (next.thinkingStep !== undefined) agg.thinkingStep = next.thinkingStep;
        if (next.model !== undefined) agg.model = next.model;
        for (const st of passStats.values()) {
          agg.reads += st.reads || 0;
          agg.thinkingChars += st.thinkingChars || 0;
          agg.outputTokens += st.outputTokens || 0;
        }
        return agg;
      };
      const createPassTracker = (passKey) => ({
        update(patch = {}) {
          const prev = passStats.get(passKey) || { reads: 0, thinkingChars: 0, outputTokens: 0, lastActivity: '' };
          liveTracker.update(buildAggPassStats(passKey, patch, prev));
        },
        updateThrottled(patch = {}, minIntervalMs = 1000) {
          const prev = passStats.get(passKey) || { reads: 0, thinkingChars: 0, outputTokens: 0, lastActivity: '' };
          liveTracker.updateThrottled(buildAggPassStats(passKey, patch, prev), minIntervalMs);
        },
        finish() {}
      });
      const workers = Array.from({ length: concurrency }, async () => {
        while (shardQueue.length > 0) {
          const shard = shardQueue.shift();
          if (!shard) break;
          const shardIdx = shardPlan.shards.indexOf(shard);
          const remainingMs = attemptDeadline - Date.now();
          if (remainingMs <= minShardBudgetMs) {
            shardOutputs[shardIdx] = {
              id: shard.id,
              label: shard.label,
              files: shard.files,
              failed: false, deferred: true, shard,
              text: '',
              error: 'Review budget exhausted',
              raw: null
            };
            continue;
          }
          const isPerspective = shardPlan.strategy === 'perspective' || Boolean(shard.focus);
          let shardChanges = changes;
          let shardPrepacked = prepackedContext;
          let shardPrechecks = prechecks;
          if (!isPerspective) {
            const shardRealFiles = shard.files.map((f) => changes.changedFileMap?.[f]?.abs || f);
            shardChanges = collectChanges({
              cwd: effectiveCwd,
              files: shardRealFiles,
              maxInlineChars: opts.maxInlineChars || MAX_INLINE_CHARS,
              accel
            });
            if (shardChanges.patchPath) extraTempPatchPaths.push(shardChanges.patchPath);
            shardChanges = accel.restrictChangesToShard(shardChanges, shard);
            shardPrepacked = accel.collectPrepackedContext({
              cwd: effectiveCwd,
              gitRoot: shardChanges.gitRoot,
              changedFiles: shardChanges.changedFiles,
              fileMap: shardChanges.changedFileMap,
              repoFilesList: shardChanges.allRepoFiles,
              skipRelSet: new Set(shardChanges.inlineFullFiles || []),
              maxBundleChars: adaptivePrepackBudget
            });
            shardPrechecks = runPrechecks
              ? accel.runLocalStaticPrechecks({
                  cwd: effectiveCwd,
                  gitRoot: shardChanges.gitRoot,
                  files: shardChanges.changedFiles,
                  fileMap: shardChanges.changedFileMap,
                  diffText: shardChanges.rawDiffText
                })
              : null;
          }
          const workerScopeNote = accel.buildShardScopeNote(shard, changes.changedFiles, { deferredFiles: shardPlan.deferredFiles || [] });
          const shardPrompt = accel.buildDeterministicReviewPrompt(shardChanges, {
            userRequest,
            taskNotes: `${taskNotes ? `${taskNotes}\n\n` : ''}${workerScopeNote}`,
            promptTemplate,
            prechecks: shardPrechecks,
            incrementalPlan,
            prepackedContext: shardPrepacked,
            mcpMode: effMcp.mode,
            coverage: (shardPlan?.deferredFiles || []).length
              ? { partial: true, reviewedFiles: shardPlan.reviewedFiles || shard.files, deferredFiles: shardPlan.deferredFiles, totalFiles: shardPlan.totalFiles || changes.changedFiles.length }
              : null
          });
          if (shardChanges.incompleteRange || attemptDeadline - Date.now() <= minShardBudgetMs) {
            shardOutputs[shardIdx] = {
              id: shard.id,
              label: shard.label,
              files: shard.files,
              failed: false, deferred: true, shard,
              text: '',
              error: 'Review budget exhausted',
              raw: null
            };
            continue;
          }
          const shardRemainingMs = attemptDeadline - Date.now();
          const shardTimeoutMs = accel.computeAttemptTimeoutMs({
            remainingMs: shardRemainingMs,
            attemptCapMs: Math.min(budgetCfg.shardAttemptTimeoutMs, passTimeoutMs),
            reserveMs: 0,
            minMs: minShardBudgetMs
          });
          const r = await runSingleClaudePass(shardPrompt, {
            passPatchPath: shardChanges.patchPath,
            passExtraReadDirs: shardChanges.extraReadDirs,
            passTracker: createPassTracker(shard.id),
            timeoutOverrideMs: shardTimeoutMs
          });
          shardOutputs[shardIdx] = {
            id: shard.id,
            label: shard.label,
            files: shard.files,
            failed: isClaudeResultFailed(r),
            text: r.parsedText,
            error: r.parsedError || (r.stalled ? 'Stalled (no progress)' : (r.timedOut ? 'Timed out' : (r.error?.message || ''))),
            raw: r
          };
        }
      });
      await Promise.all(workers);

      const { deferredShards, completedOutputs } = accel.reconcileShardCoverage(shardPlan, shardOutputs); shardOutputs.splice(0, shardOutputs.length, ...completedOutputs); const okShards = shardOutputs.filter((s) => s && !s.failed);
      let synthRes = null;
      if (deferredShards.length === 0 && shardPlan.synthesis !== false && okShards.length === shardOutputs.length && okShards.length > 1) {
        const synthRemainingMs = attemptDeadline - Date.now();
        const synthTimeoutMs = accel.computeAttemptTimeoutMs({
          remainingMs: synthRemainingMs,
          attemptCapMs: Math.min(budgetCfg.shardAttemptTimeoutMs, passTimeoutMs),
          reserveMs: 0,
          minMs: 1000
        });
        if (synthTimeoutMs >= 5_000) {
          const synthPrompt = accel.buildSynthesisPrompt({
            allChangedFiles: changes.changedFiles,
            shardReports: okShards,
            userRequest,
            taskNotes,
            prechecks,
            promptTemplate,
            strategy: shardPlan.strategy || 'shard',
            mcpMode: effMcp.mode,
            coverage: shardPlan.coverage || null
          });
          synthRes = await runSingleClaudePass(synthPrompt, {
            passPatchPath: null,
            passTracker: createPassTracker('synthesis'),
            timeoutOverrideMs: synthTimeoutMs
          });
        } else {
          if (!quiet) {
            process.stderr.write('[Review Gate] Overall timeout budget exhausted before synthesis pass; failing closed.\n');
          }
          synthRes = {
            timedOut: true,
            status: 1,
            parsedText: '',
            parsedError: 'Overall timeout budget exhausted before synthesis pass',
            stderr: '',
            error: null
          };
        }
      }
      const synthFailed = synthRes ? isClaudeResultFailed(synthRes) : false;
      const synthErr = synthRes
        ? (synthRes.parsedError || (synthRes.stalled ? 'Stalled (no progress)' : (synthRes.timedOut ? 'Timed out' : (synthRes.error?.message || (synthRes.status !== 0 ? `exit ${synthRes.status}` : '')))))
        : '';
      const merged = accel.mergeShardResults(
        shardOutputs,
        synthRes ? { failed: synthFailed, text: synthRes.parsedText, error: synthErr } : null
      );
      const failedRawPasses = [
        ...shardOutputs.filter((s) => s?.failed).map((s) => s?.raw),
        ...(synthFailed ? [synthRes] : [])
      ].filter(Boolean);
      const firstFail = failedRawPasses[0] || null;
      const failedParsedErrors = failedRawPasses
        .map((r) => r?.parsedError)
        .filter((s) => typeof s === 'string' && s.trim());
      const failedStderr = failedRawPasses.map((r) => r?.stderr || '').filter(Boolean).join('\n');
      res = {
        status: merged.failed ? (firstFail?.status || 1) : 0,
        parsedText: merged.text,
        parsedError: merged.failed ? (failedParsedErrors.join('\n') || synthErr || 'One or more review shards failed') : '',
        stderr: failedStderr,
        error: merged.failed ? (firstFail?.error || null) : null,
        timedOut: failedRawPasses.some((r) => r?.timedOut),
        stalled: failedRawPasses.some((r) => r?.stalled),
        failedPasses: failedRawPasses,
        reads: shardOutputs.reduce((sum, s) => sum + (s?.raw?.reads || 0), 0) + (synthRes?.reads || 0),
        thinkingChars: shardOutputs.reduce((sum, s) => sum + (s?.raw?.thinkingChars || 0), 0) + (synthRes?.thinkingChars || 0),
        outputTokens: shardOutputs.reduce((sum, s) => sum + (s?.raw?.outputTokens || 0), 0) + (synthRes?.outputTokens || 0),
        sessionId: ''
      };
    } else {
      res = await runSingleClaudePass(prompt, { resumeId: warmResumeId || (totalAttempts === 1 ? prevSessionId : '') });
    }
    emptyOutput = !res.parsedText || !res.parsedText.trim();
    failed = res.timedOut || Boolean(res.error) || res.status !== 0 || Boolean(res.parsedError) || emptyOutput;
    if (!failed) {
      accel.clearModelCooldown('claude', activeModel);
      if (warmReuseEnabled && !shardPlan.enabled && res.sessionId) {
        accel.saveWarmSession('claude', warmKey, { sessionId: res.sessionId, model: activeModel, effort: spec.effort || '', idleTimeoutMinutes: warmIdleMinutes });
      }
      finalSuccess = true;
      break;
    }
    const cls = Array.isArray(res.failedPasses) && res.failedPasses.length > 0
      ? accel.classifyModelFailures(res.failedPasses)
      : accel.classifyModelFailure(res);
    const locked = cls.shouldCooldown && cfg.cooldownMinutes > 0;
    if (locked) {
      accel.markModelCooldown('claude', activeModel, {
        cooldownMinutes: cfg.cooldownMinutes,
        reason: cls.reason,
        detail: cls.detail
      });
    }
    if (cls.shouldFallback === false) {
      backendUnavailable = true;
      if (!quiet) process.stderr.write(`[Review Gate] Backend cli unavailable (${cls.detail || cls.reason}); falling back to next backend...\n`);
      break;
    }
    if (candIdx + 1 < candidateModels.length) {
      const nextModel = candidateModels[candIdx + 1];
      const lockNote = locked ? `; locked for ${cfg.cooldownMinutes}m` : '';
      process.stderr.write(`[Review Gate] Model ${activeModel} failed (${cls.reason}${cls.detail ? `: ${cls.detail}` : ''})${lockNote}. Falling back to ${nextModel} on same backend...\n`);
    }
    }
    if (finalSuccess || !backendUnavailable) break;
  }
  {
    if (!failed && !res?.stalled && !res?.timedOut && shardPlan?.deferredFiles?.length && res?.parsedText) {
      try { res.parsedText = accel.applyCoverageToVerdict(res.parsedText, shardPlan).text; } catch {}
    }
    const verdict = res.stalled
      ? 'Stalled'
      : (res.timedOut
        ? 'Timed out'
        : (res.error
          ? 'Launch failed'
          : (res.status !== 0
            ? `Error (exit ${res.status ?? 1})`
            : (res.parsedError
              ? 'Review error'
              : (emptyOutput ? 'Empty output' : summarizeReviewVerdict(res.parsedText))))));
    liveTracker?.finish({
      status: failed ? 'error' : 'done',
      verdict,
      reads: res.reads,
      thinkingChars: res.thinkingChars,
      outputTokens: res.outputTokens
    });
    const hasUnreadableSnapshot = changes.unreadableFiles?.length > 0 || Object.values(currentSnapshots || {}).some((s) => s?.unreadable);
    if (useCache && !hasUnreadableSnapshot) {
      accel.saveCheckpoint(ckptPath, {
        status: failed ? 'error' : 'done',
        headCommit: changes.headCommit,
        model: activeModel,
        round: incrementalPlan.round,
        verdict,
        findings: failed ? '' : String(res.parsedText || '').slice(0, 12_000),
        sessionId: (!failed && (wantContinue || effSessionPersistence === 'keep' || warmReuseEnabled)) ? (res.sessionId || '') : '',
        files: currentSnapshots,
        ...(!failed && shardPlan?.deferredFiles?.length
          ? {
              coverage: {
                reviewedFiles: shardPlan.reviewedFiles || [],
                reviewedParts: shardPlan.reviewedParts || [],
                deferredFiles: shardPlan.deferredFiles,
                totalFiles: shardPlan.totalFiles || changes.changedFiles.length,
                round: (Number(priorCkpt?.coverage?.round) || 0) + 1
              }
            }
          : {})
      });
    }
    const fallbackErrText = [res.parsedError, res.error?.message].filter(Boolean).join('\n').trim();
    writePendingReviewReport({
      cwd: effectiveCwd,
      gitRoot: changes.gitRoot,
      sessionId: String(opts.sessionId || packetData?.sessionId || deriveSessionIdFromTranscript(effectiveTranscript) || '').trim(),
      model: activeModel,
      reads: res.reads,
      durationSec: Math.round((Date.now() - runStartedAt) / 1000),
      status: failed ? 'error' : 'done',
      verdict,
      text: (res.parsedText && res.parsedText.trim()) ? res.parsedText : fallbackErrText
    });
    if (res.parsedText) {
      process.stdout.write(res.parsedText.endsWith('\n') ? res.parsedText : `${res.parsedText}\n`);
      if (!quiet && !res.timedOut && !res.parsedError && !res.error && res.status === 0 && res.parsedText.trim()) {
        process.stderr.write(`[Review Gate] Summary: ${summarizeReviewVerdict(res.parsedText)}\n`);
      }
    }
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.parsedError) process.stderr.write(`${res.parsedError}\n`);
    if (res.stalled) {
      process.stderr.write(`[Review Gate] Stalled: no progress for ${stallTimeoutMs}ms\n`);
      process.exitCode = 1;
      return;
    }
    if (res.timedOut) {
      process.stderr.write(`[Review Gate] Timed out after ${timeoutMs}ms\n`);
      process.exitCode = 1;
      return;
    }
    if (res.error) {
      process.stderr.write(`[Review Gate] Failed to launch ${claudeBin}: ${res.error.message}\n`);
      process.exitCode = 1;
      return;
    }
    if (emptyOutput && res.status === 0 && !res.parsedError) {
      process.stderr.write('[Review Gate] Reviewer returned empty output\n');
    }
    process.exitCode = res.status !== 0 ? (res.status ?? 1) : ((res.parsedError || emptyOutput) ? 1 : 0);
  }
  } finally {
    if (liveTracker && !liveTracker.isFinished()) {
      liveTracker.finish({ status: 'error', verdict: 'Aborted' });
    }
    liveTracker?.cleanup?.();
    if (!opts.dryRun) {
      for (const pPath of [changes?.patchPath, ...extraTempPatchPaths]) {
        if (!pPath) continue;
        try {
          if (fs.existsSync(pPath)) fs.writeFileSync(pPath, '', { encoding: 'utf8', mode: 0o600 });
          trashDirSafe(path.dirname(pPath));
        } catch {}
      }
    }
    if (!opts.dryRun && packetToCleanup) {
      try {
        if (fs.existsSync(packetToCleanup)) fs.writeFileSync(packetToCleanup, '', { encoding: 'utf8', mode: 0o600 });
        trashDirSafe(path.dirname(packetToCleanup));
      } catch {}
    }
    if (!opts.dryRun && mcpConfigTempDir) {
      try {
        if (mcpConfigPath && fs.existsSync(mcpConfigPath)) fs.writeFileSync(mcpConfigPath, '', { encoding: 'utf8', mode: 0o600 });
        trashDirSafe(mcpConfigTempDir);
      } catch {}
    }
    if (!opts.dryRun) {
      pruneStalePackets(getPacketTempRoot({ create: false }));
      pruneStaleReports();
    }
  }
}

function pruneStaleReports() {
  try {
    const tmpDir = os.tmpdir();
    const re = new RegExp(`^${REPORT_FILE_PREFIX}-[0-9a-f]{12}-[0-9a-f]{12}\\.json$`);
    const now = Date.now();
    const pruneAgeMs = Math.max(REPORT_TTL_MS * 4, 60 * 60_000);
    const stale = [];
    for (const name of fs.readdirSync(tmpDir)) {
      if (!re.test(name)) continue;
      const fullPath = path.join(tmpDir, name);
      try {
        if (!isOwnedRegularFile(fullPath)) continue;
        const st = fs.lstatSync(fullPath);
        if (!st.isFile() || now - st.mtimeMs <= pruneAgeMs) continue;
        const retiredPath = `${fullPath}.retired.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
        fs.renameSync(fullPath, retiredPath);
        try { fs.writeFileSync(retiredPath, '', { encoding: 'utf8', mode: 0o600 }); } catch {}
        stale.push(retiredPath);
        if (stale.length >= 20) break;
      } catch {}
    }
    if (stale.length > 0) trashFilesSafe(stale);
  } catch {}
}

function writePendingReviewReport({ cwd = '', gitRoot = '', sessionId = '', model = '', reads = 0, durationSec = 0, status = 'done', verdict = '', text = '' } = {}) {
  const now = Date.now();
  const rawTrimmed = String(text || '').trim();
  const entry = {
    id: crypto.randomUUID(),
    createdAt: now,
    sessionId: String(sessionId || '').trim(),
    cwd: cwd ? realPathOrResolve(cwd) : process.cwd(),
    model: model || 'inherit',
    reads: Number(reads) || 0,
    durationSec: Number(durationSec) || 0,
    status: status === 'error' ? 'error' : 'done',
    verdict: String(verdict || '').trim() || 'Done',
    truncated: rawTrimmed.length > MAX_REPORT_TEXT_CHARS,
    text: rawTrimmed.slice(0, MAX_REPORT_TEXT_CHARS)
  };
  const seenKeys = new Set();
  for (const dir of [cwd, gitRoot]) {
    const key = computeLiveWorkspaceKey(dir);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const normSid = String(sessionId || '').trim();
    const sidSuffix = normSid ? `-${crypto.createHash('sha1').update(normSid).digest('hex').slice(0, 12)}` : '';
    const reportPath = path.join(os.tmpdir(), `${REPORT_FILE_PREFIX}-${key}${sidSuffix}.json`);
    let reports = [];
    try {
      if (isOwnedRegularFile(reportPath)) {
        const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        const existingList = Array.isArray(parsed?.reports) ? parsed.reports : (parsed?.report ? [parsed.report] : []);
        reports = existingList.filter((r) => r && typeof r === 'object' && r.id && Number.isFinite(r.createdAt) && now - r.createdAt <= REPORT_TTL_MS);
      }
    } catch {}
    reports.push(entry);
    if (reports.length > 5) reports = reports.slice(-5);
    const res = writeLiveFileAtomic(reportPath, `${JSON.stringify({ version: 1, reports })}\n`);
    if (res.failedTmpPath) trashFileSafe(res.failedTmpPath);
  }
}

function consumeRecentPendingReviewReport(dirsInput = [], { sessionId = '', matchText = '', consume = true, since = null } = {}) {
  const dirs = [];
  const cache = new Map();
  for (const d of dirsInput) {
    if (!d) continue;
    dirs.push(d);
    const gr = findGitRootCached(d, cache);
    if (gr) dirs.push(gr);
  }
  const now = Date.now();
  const normSession = String(sessionId || '').trim();
  const normMatch = String(matchText || '').trim();
  let chosen = null;
  let chosenScore = -1;
  const candidateFiles = [];
  const seenKeys = new Set();
  for (const dir of dirs) {
    const key = computeLiveWorkspaceKey(dir);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const sidSuffix = normSession ? `-${crypto.createHash('sha1').update(normSession).digest('hex').slice(0, 12)}` : '';
    const perKeyPaths = normSession
      ? [
          path.join(os.tmpdir(), `${REPORT_FILE_PREFIX}-${key}${sidSuffix}.json`),
          path.join(os.tmpdir(), `${REPORT_FILE_PREFIX}-${key}.json`)
        ]
      : [path.join(os.tmpdir(), `${REPORT_FILE_PREFIX}-${key}.json`)];
    for (const reportPath of perKeyPaths) {
      candidateFiles.push(reportPath);
      try {
        if (!isOwnedRegularFile(reportPath)) continue;
        const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        const list = Array.isArray(parsed?.reports) ? parsed.reports : (parsed?.report ? [parsed.report] : []);
        for (const r of list) {
          if (!r || !Number.isFinite(r.createdAt) || now - r.createdAt > REPORT_TTL_MS) continue;
          if (since === null ? r.consumed === true : r.createdAt < since) continue;
          if (since !== null && (!r.cwd || computeLiveWorkspaceKey(r.cwd) !== computeLiveWorkspaceKey(dirsInput[0]))) continue;
          const rSid = String(r.sessionId || '').trim();
          if (rSid && rSid !== normSession) continue;
          const exactSession = Boolean(normSession && rSid && rSid === normSession);
          if (normMatch && !exactSession) {
            if (rSid) continue;
            const rText = String(r.text || '').trim();
            const clippedMatch = normMatch.slice(0, MAX_REPORT_TEXT_CHARS);
            if (!rText || (rText !== clippedMatch && !normMatch.startsWith(rText))) continue;
          }
          const score = exactSession ? 2 : (rSid ? 0 : 1);
          if (!chosen || score > chosenScore || (score === chosenScore && r.createdAt > chosen.createdAt)) {
            chosen = r;
            chosenScore = score;
          }
        }
      } catch {}
    }
  }
  if (chosen && since !== null && chosen.consumed) return null;
  if (chosen && consume) {
    for (const reportPath of candidateFiles) {
      try {
        if (!isOwnedRegularFile(reportPath)) continue;
        const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        const list = Array.isArray(parsed?.reports) ? parsed.reports : (parsed?.report ? [parsed.report] : []);
        let changed = false;
        for (const r of list) {
          if (r && r.id === chosen.id && r.consumed !== true) {
            r.consumed = true;
            changed = true;
          }
        }
        if (changed) {
          const res = writeLiveFileAtomic(reportPath, `${JSON.stringify({ version: 1, reports: list })}\n`);
          if (res.failedTmpPath) trashFileSafe(res.failedTmpPath);
        }
      } catch {}
    }
  }
  return chosen;
}

function extractToolResponseText(resp, { includeStderr = true } = {}) {
  if (typeof resp === 'string') return resp;
  if (Array.isArray(resp)) {
    return resp.map((x) => extractToolResponseText(x, { includeStderr })).filter((s) => s.trim()).join('\n');
  }
  if (resp && typeof resp === 'object') {
    const keys = includeStderr
      ? [resp.stdout, resp.content, resp.output, resp.result, resp.text, resp.stderr]
      : [resp.stdout, resp.content, resp.output, resp.result, resp.text];
    for (const val of keys) {
      if (val !== undefined) {
        const txt = extractToolResponseText(val, { includeStderr });
        if (txt.trim()) return txt;
      }
    }
  }
  return '';
}

function isExplicitReviewSubagent(toolInput) {
  const subType = String(toolInput?.subagent_type || '').trim().toLowerCase();
  if (subType === 'advisor-readonly') return true;
  if (!READONLY_SUBAGENT_TYPES.has(subType)) return false;
  const desc = `${String(toolInput?.description || '')}\n${String(toolInput?.prompt || '')}`;
  return /\b(?:independent reviewer|review-gate|advisor-readonly|ok\s*—\s*no issues)\b/i.test(desc);
}

function formatPostToolReviewMessage(rawText, pendingReport = null) {
  const trimmedRaw = String(rawText || '').trim();
  const pendingText = String(pendingReport?.text || '').trim();
  const pendingIsError = pendingReport?.status === 'error'
    && (!trimmedRaw || !pendingText || pendingText === trimmedRaw.slice(0, MAX_REPORT_TEXT_CHARS) || trimmedRaw.startsWith(pendingText) || Boolean(pendingReport?.sessionId));
  const bodyText = trimmedRaw || pendingText;
  const verdict = pendingIsError
    ? (pendingReport.verdict || 'Review error')
    : (trimmedRaw
        ? (bodyText ? summarizeReviewVerdict(bodyText) : '')
        : (pendingReport?.verdict || (bodyText ? summarizeReviewVerdict(bodyText) : '')));
  if (!bodyText && !verdict) return '';
  if (!pendingIsError && verdict && /^OK\s*(?:—|--|-)\s*no issues/i.test(verdict) && /^`?OK\s*(?:—|--|-)\s*no issues`?[.!]?$/i.test(bodyText || verdict)) {
    return '🔍 [Review Gate] OK — no issues';
  }
  const isTruncated = (!trimmedRaw && Boolean(pendingReport?.truncated)) || bodyText.length > MAX_REPORT_TEXT_CHARS;
  const clipped = bodyText.length > MAX_REPORT_TEXT_CHARS
    ? bodyText.slice(0, MAX_REPORT_TEXT_CHARS)
    : bodyText;
  const bodyWithNotice = isTruncated ? `${clipped}\n... [truncated]` : clipped;
  return [
    `🔍 [Review Gate] ${verdict || 'Review result'}`,
    bodyWithNotice
  ].filter(Boolean).join('\n\n');
}

function extractCliCwdFromStatements(stmts) {
  for (const stmt of stmts || []) {
    let idx = 0;
    while (idx < stmt.length && !stmt[idx].startsQuoted) {
      const tok = stmt[idx].text;
      if (tok === 'env' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        idx += 1;
        continue;
      }
      break;
    }
    if (idx >= stmt.length) continue;
    const bin = stmt[idx].text.split(/[/\\]/).pop().toLowerCase();
    if (!NODE_BINS.has(bin) || idx + 1 >= stmt.length) continue;
    let scriptIdx = -1;
    for (let j = idx + 1; j < stmt.length; j++) {
      const tok = stmt[j];
      if (tok.text === '--') break;
      if (tok.text.startsWith('-')) {
        if (NODE_ALLOWED_EXEC_FLAGS.has(tok.text)) continue;
        break;
      }
      scriptIdx = j;
      break;
    }
    if (scriptIdx === -1) continue;
    const scriptBase = stmt[scriptIdx].text.split(/[/\\]/).pop().toLowerCase();
    if (scriptBase !== 'review-gate.mjs') continue;
    const cliParsed = parseReviewGateCliArgs(stmt.slice(scriptIdx + 1).map((t) => t.text));
    if (cliParsed.run && cliParsed.hasCwdFlag && cliParsed.cwd) return cliParsed.cwd;
  }
  return '';
}

function reviewCommandCwd(toolInput) {
  const cmd = toolInput.command ?? toolInput.CommandLine ?? toolInput.cmd ?? '';
  if (Array.isArray(cmd)) {
    const argv = cmd.map(String);
    return extractCliCwdFromStatements([argv.map((text, i) => ({ text, startsQuoted: i > 0, hasSubexpr: false }))]);
  }
  for (const mode of ['posix', 'powershell']) {
    const cwd = extractCliCwdFromStatements(splitShellStatements(String(cmd), mode, true));
    if (cwd) return cwd;
  }
  const match = String(cmd).match(/--cwd(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/);
  return match ? (match[1] || match[2] || match[3]) : '';
}

async function runPostToolReport() {
  const raw = await readStdin();
  if (
    process.env.REVIEW_GATE_READONLY === '1' ||
    process.env.REVIEW_GATE_READONLY === 'true' ||
    process.env.REVIEW_GATE_SKIP === '1' ||
    process.env.REVIEW_GATE_SKIP === 'true'
  ) {
    process.stdout.write('{}\n');
    return;
  }
  let payload = {};
  try {
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    process.stdout.write('{}\n');
    return;
  }
  const toolName = String(payload.tool_name || payload.toolName || payload.name || '').trim();
  const toolInput = payload.tool_input ?? payload.toolInput ?? payload.input ?? {};
  const isCliReview = SHELL_TOOLS.has(toolName) && isCliReviewCall({ name: toolName, input: toolInput }, null);
  const isSubagentReview = REVIEW_TOOLS.has(toolName) && isExplicitReviewSubagent(toolInput);
  if (!isCliReview && !isSubagentReview) {
    process.stdout.write('{}\n');
    return;
  }
  const primaryText = extractToolResponseText(payload.tool_response, { includeStderr: !isCliReview })
    || extractToolResponseText(payload.toolResponse, { includeStderr: !isCliReview })
    || extractToolResponseText(payload.output, { includeStderr: !isCliReview });
  const cmdCwd = reviewCommandCwd(toolInput);
  const baseCwd = payload.cwd || process.cwd();
  const resolvedCmdCwd = cmdCwd ? path.resolve(baseCwd, cmdCwd) : '';
  const payloadSessionId = resolvePayloadSessionId(payload);
  const pending = isCliReview && !toolInput?.run_in_background && ![payload.tool_response, payload.toolResponse, payload.output].some((r) => r?.status === 'async_launched')
    ? consumeRecentPendingReviewReport([resolvedCmdCwd, baseCwd], { sessionId: payloadSessionId, matchText: primaryText.trim() })
    : null;
  let respText = primaryText;
  const usedCliStderrFallback = Boolean(isCliReview && !respText.trim() && !pending);
  if (usedCliStderrFallback) {
    respText = extractToolResponseText(payload.tool_response, { includeStderr: true })
      || extractToolResponseText(payload.toolResponse, { includeStderr: true })
      || extractToolResponseText(payload.output, { includeStderr: true });
  }
  const formatted = formatPostToolReviewMessage(respText, pending);
  if (!formatted) {
    process.stdout.write('{}\n');
    return;
  }
  const respObj = [payload.tool_response, payload.toolResponse, payload.output].find((v) => v && typeof v === 'object') || null;
  const isOkMsg = formatted === '🔍 [Review Gate] OK — no issues';
  const isErrMsg = usedCliStderrFallback
    || Boolean(pending && pending.status === 'error')
    || payload.is_error === true
    || payload.isError === true
    || respObj?.is_error === true
    || respObj?.isError === true
    || respObj?.interrupted === true
    || (Number.isInteger(respObj?.exit_code) && respObj.exit_code !== 0)
    || (Number.isInteger(respObj?.exitCode) && respObj.exitCode !== 0);
  const isAsyncLaunch = Boolean(toolInput?.run_in_background === true)
    || respObj?.status === 'async_launched'
    || (/^\s*\{\s*"agent_id"\s*:/.test(String(respText || '').trim()) && !/\[(?:Critical|High|Medium)\]/i.test(String(respText || '')));
  const effectiveBodyText = String(respText || '').trim() || String(pending?.text || '').trim();
  const hasFindings = formatted.startsWith('🔍 [Review Gate] Issues found')
    || /\[(?:Critical|High|Medium)\]/i.test(effectiveBodyText);
  const out = { systemMessage: formatted };
  if (!isOkMsg && !isErrMsg && !isAsyncLaunch && hasFindings && loadConfig().enabled) {
    out.hookSpecificOutput = {
      hookEventName: 'PostToolUse',
      additionalContext: '[Review Gate] [Bắt buộc tự xử lý ngay] Tóm tắt kết quả + kế hoạch vá TRONG CÙNG LƯỢT với lệnh gọi tool sửa file đầu tiên và sửa toàn bộ lỗi hợp lệ, kiểm chứng rồi chạy review lại cho tới khi sạch lỗi — TUYỆT ĐỐI KHÔNG dừng lại hỏi xác nhận ("vá đi?", "tiếp tục không?"). Ở câu trả lời kết luận cuối cùng, PHẢI giữ trọng tâm trả lời đúng yêu cầu của phiên chính, chỉ nhắc ngắn gọn (1–3 ý) các vấn đề đã phát hiện và sửa qua các vòng Review Gate.'
    };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

async function runPreToolGuard(cliOpts = {}) {
  const raw = await readStdin();
  // Neutral PreToolUse pass-through is empty stdout + exit 0 (matches templates/hooks/claude/pre-tool.mjs).
  const envReadOnly = process.env.REVIEW_GATE_READONLY === '1'
    || process.env.REVIEW_GATE_READONLY === 'true'
    || cliOpts.forceReadOnly === true;
  if (!envReadOnly && !/advisor-readonly/i.test(raw)) {
    return;
  }
  let payload = null;
  try {
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    payload = null;
  }
  const agentName = String(
    payload?.agent_type || payload?.agent_name || payload?.subagent_type || payload?.agent || ''
  ).trim().toLowerCase();
  if (!envReadOnly && agentName !== 'advisor-readonly') {
    return;
  }
  const rawToolName = payload?.tool_name || payload?.toolCall?.name || payload?.toolName || payload?.name || '';
  const toolName = String(rawToolName).trim().toLowerCase();
  if (toolName && READONLY_ALLOWED_TOOLS.has(toolName)) {
    return;
  }
  if (toolName) {
    try {
      const cfg = loadConfig();
      const accel = await getAccel();
      const effMcp = accel.resolveEffectiveMcpConfig(cfg.mcp);
      if (toolName === 'toolsearch' || toolName === 'mcpsearch') {
        if (effMcp.mode !== 'off') return;
      } else {
        const rawArgs = payload?.tool_input ?? payload?.toolCall?.arguments ?? payload?.toolCall?.args ?? payload?.input ?? {};
        if (accel.isReadOnlyMcpTool(rawToolName, rawArgs, effMcp)) {
          return;
        }
      }
    } catch {}
  }
  process.stdout.write(`${JSON.stringify({ decision: 'block', reason: READONLY_DENY_REASON })}\n`);
  process.stderr.write(`${READONLY_DENY_REASON}\n`);
  process.exitCode = 2;
}

function formatShellFileArg(filePath) {
  if (/[$`]/.test(filePath)) {
    return process.platform === 'win32'
      ? `'${filePath.replace(/'/g, "''")}'`
      : `'${filePath.replace(/'/g, "'\\''")}'`;
  }
  return `"${filePath.replace(/"/g, '\\"')}"`;
}

async function evaluatePartialStopOutput({ accel, analysis, payload, transcriptPath, config }) {
  const runner = 'claude';
  const sessionKey = `${resolvePayloadSessionId(payload, transcriptPath) || ''}|${transcriptPath || ''}`;
  let text = String(analysis?.lastCliReviewText || '');
  const trimmedText = text.trim();
  const isAsyncLaunchText = /^Command running in background\b/i.test(trimmedText) || /"status"\s*:\s*"async_launched"/i.test(trimmedText);
  let resolvedFromReport = false;
  if (!analysis?.needsReview && analysis?.hadCliReviewCall === true && isAsyncLaunchText && !accel.parsePartialCoverage(text)) {
    try {
      const pending = consumeRecentPendingReviewReport(
        [path.resolve(payload?.cwd || process.cwd(), analysis.reviewCwd || '.')],
        { sessionId: resolvePayloadSessionId(payload, transcriptPath) || '', since: analysis.reviewStartedAt }
      );
      if (pending?.text) {
        text = String(pending.text);
        resolvedFromReport = true;
      }
    } catch {}
  }
  if (!analysis?.needsReview && analysis?.hadCliReviewCall === true && isAsyncLaunchText && !resolvedFromReport && !accel.parsePartialCoverage(text)) {
    const stored = typeof accel.getStoredPartialStopText === 'function'
      ? accel.getStoredPartialStopText({ runner, sessionKey, reviewKey: analysis.reviewKey })
      : '';
    if (stored && accel.parsePartialCoverage(stored)) text = stored;
  }
  if (analysis?.needsReview) {
    accel.clearPartialStopState({ runner, sessionKey });
    return null;
  }
  const partial = accel.parsePartialCoverage(text);
  if (!partial) {
    accel.clearPartialStopState({ runner, sessionKey });
    return null;
  }
  const budget = accel.resolveRunnerBudgetConfig({ cfg: config, defaultTimeoutMs: DEFAULT_TIMEOUT_MS });
  const decision = accel.evaluatePartialStop({
    text,
    runner,
    sessionKey,
    maxBlocks: budget.maxPartialStopBlocks,
    reviewKey: analysis.reviewKey
  });
  if (decision.action === 'block') return { decision: 'block', reason: decision.reason };
  if (decision.action === 'failopen') return { systemMessage: decision.reason };
  return null;
}

let _memorixLedgerModPromise = null;
function loadMemorixLedgerMod() {
  if (!_memorixLedgerModPromise) {
    _memorixLedgerModPromise = (async () => {
      for (const rel of ['./memorix-recall.mjs', '../hooks/memorix-recall.mjs', '../common/memorix-recall.mjs']) {
        try {
          return await import(new URL(rel, import.meta.url).href);
        } catch {}
      }
      return null;
    })();
  }
  return _memorixLedgerModPromise;
}

async function hasOpenMechanicalLedgerForReview({ cwd, sessionId, agent }) {
  if (process.env.MEMORIX_LEDGER_ENABLED === '0') return false;
  try {
    const mod = await loadMemorixLedgerMod();
    if (mod.shouldYieldReviewGateToLedger) return Boolean(mod.shouldYieldReviewGateToLedger({ cwd, sessionId, agent }));
    if (!mod?.hasOpenMechanicalLedger) return false;
    return Boolean(mod.hasOpenMechanicalLedger({ cwd, sessionId, agent }));
  } catch {
    return false;
  }
}

async function consumeMemorixLedgerBypassForReview({ cwd, sessionId, agent }) {
  if (process.env.MEMORIX_LEDGER_ENABLED === '0') return false;
  try {
    const mod = await loadMemorixLedgerMod();
    if (!mod?.consumeReviewGateBypassStopActive) return false;
    return Boolean(mod.consumeReviewGateBypassStopActive({ cwd, sessionId, agent }));
  } catch {
    return false;
  }
}

async function main() {
  const cliOpts = parseReviewGateCliArgs(process.argv.slice(2));
  if ((cliOpts.preTool ? 1 : 0) + (cliOpts.run ? 1 : 0) + (cliOpts.postTool ? 1 : 0) + (cliOpts.clearCooldown ? 1 : 0) > 1) {
    process.stderr.write('[Review Gate] --pre-tool, --post-tool, --run, and --clear-cooldown cannot be combined\n');
    process.exitCode = 2;
    return;
  }
  if (cliOpts.clearCooldown) {
    const accel = await getAccel();
    const target = cliOpts.hasModelFlag && cliOpts.model ? cliOpts.model : '*';
    accel.clearModelCooldown('claude', target);
    process.stdout.write(`[Review Gate] Cleared cooldown for ${target === '*' ? 'all models' : target}\n`);
    return;
  }
  if (cliOpts.preTool) {
    await runPreToolGuard(cliOpts);
    return;
  }
  if (cliOpts.postTool) {
    await runPostToolReport();
    return;
  }
  if (cliOpts.run) {
    let runError = null;
    try {
      await runCliReview(cliOpts);
    } catch (err) {
      runError = err;
      process.stderr.write(`[Review Gate] CLI review failed: ${err?.stack || err?.message || err}\n`);
      if (typeof process.exitCode !== 'number' || process.exitCode === 0) process.exitCode = 1;
    } finally {
      for (const pid of ACTIVE_REVIEW_CHILDREN) killProcessTree(pid);
      ACTIVE_REVIEW_CHILDREN.clear();
      await new Promise((resolve) => {
        if (process.stdout.writableLength === 0 && process.stderr.writableLength === 0) {
          resolve();
          return;
        }
        let pending = 2;
        const done = () => {
          pending -= 1;
          if (pending <= 0) resolve();
        };
        try { process.stdout.write('', done); } catch { done(); }
        try { process.stderr.write('', done); } catch { done(); }
      });
      process.exit(typeof process.exitCode === 'number' ? process.exitCode : (runError ? 1 : 0));
    }
    return;
  }

  if (process.env.REVIEW_GATE_SKIP === '1' || process.env.REVIEW_GATE_SKIP === 'true') {
    process.stdout.write('{}\n');
    return;
  }

  let payload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  const config = loadConfig();
  if (!config.enabled) {
    process.stdout.write('{}\n');
    return;
  }

  const ledgerCtx = {
    cwd: payload.cwd || payload.workspace_root || payload.project_root || process.cwd(),
    sessionId: String(payload.session_id || payload.sessionId || ''),
    agent: 'claude'
  };
  // Yield to Memorix commitment-ledger enforcement: do not spend a reviewer run while mechanical ledger items are still open.
  if (await hasOpenMechanicalLedgerForReview(ledgerCtx)) {
    process.stdout.write('{}\n');
    return;
  }
  // A ledger block cycle that just released (verified or capped) must still get a review run even though the
  // host marks this Stop as stop_hook_active.
  const ledgerBypassStopActive = payload.stop_hook_active === true
    && await consumeMemorixLedgerBypassForReview(ledgerCtx);

  if (payload.stop_hook_active === true && !ledgerBypassStopActive) {
    try {
      const transcriptPath = payload.transcript_path || payload.transcriptPath;
      const steps = getCurrentTurnSteps(transcriptPath);
      const analysis = analyzeTurn(steps, config);
      const accel = await getAccel();
      const partialOut = await evaluatePartialStopOutput({ accel, analysis, payload, transcriptPath, config });
      if (partialOut) {
        process.stdout.write(`${JSON.stringify(partialOut)}\n`);
        return;
      }
    } catch {}
    process.stdout.write('{}\n');
    return;
  }

  try {
    const transcriptPath = payload.transcript_path || payload.transcriptPath;
    const steps = getCurrentTurnSteps(transcriptPath);
    await ensureBackendsForModelKeys();
    const accel = await getAccel();
    const analysis = analyzeTurn(steps, config);
    const markerCwd = (typeof payload.cwd === 'string' && payload.cwd.trim()) || process.cwd();
    let delegatedContext = '';
    try {
      const delegated = await getDelegated();
      const hostSessionToken = String(payload.session_id || payload.sessionId || '').trim();
      const pendingMarkers = delegated.findPendingMarkers(markerCwd, { hostSessionToken });
      if (pendingMarkers.length > 0) {
        const markerRoot = typeof delegated.canonicalWorkspaceRoot === 'function'
          ? delegated.canonicalWorkspaceRoot(markerCwd)
          : markerCwd;
        const markerFiles = [...new Set(
          pendingMarkers
            .flatMap((m) => delegated.markerFiles(m))
            .map((f) => path.resolve(markerRoot, f))
        )];
        const incompleteMarkers = pendingMarkers.filter((m) => m.incomplete === true);
        if (markerFiles.length > 0 || incompleteMarkers.length > 0) {
          analysis.needsReview = true;
          analysis.files = [...new Set([...(analysis.files || []), ...markerFiles])];
          analysis.fromDelegatedMarkers = pendingMarkers;
          delegatedContext = pendingMarkers.map((m, idx) => {
            const parts = [`Delegated worker task #${idx + 1}: ${String(m.taskPrompt || '').slice(0, 2000)}`];
            if (m.acceptanceCriteria) parts.push(`Acceptance: ${String(m.acceptanceCriteria).slice(0, 1500)}`);
            if (m.workerSummary) parts.push(`Worker summary: ${String(m.workerSummary).slice(0, 1500)}`);
            const changed = Array.isArray(m.changedFiles) ? m.changedFiles : [];
            const deleted = Array.isArray(m.deletedFiles) ? m.deletedFiles : [];
            if (changed.length || deleted.length) parts.push(`Worker delta: changed=[${changed.join(', ')}] deleted=[${deleted.join(', ')}]`);
            if (m.incomplete) parts.push(`Worker snapshot incomplete (${String(m.incompleteReason || 'unknown').slice(0, 300)}): inspect full workspace git diff; unlisted edits may exist`);
            if (m.baseline?.head) parts.push(`Baseline head: ${String(m.baseline.head).slice(0, 80)} (pre-existing dirty files: ${Number(m.baseline.dirtyCount) || 0})`);
            return parts.join(' | ');
          }).join('\n');
        }
      }
    } catch {
      // Marker read failure must not lock the host session.
    }
    if (analysis.needsReview) {
      accel.clearPartialStopState({
        runner: 'claude',
        sessionKey: `${resolvePayloadSessionId(payload, transcriptPath) || ''}|${transcriptPath || ''}`
      });
      const targetHint = analysis.files.length ? ` (${analysis.files.join(', ')})` : '';
      const delegatedHint = delegatedContext ? `\n\n[Delegated context] ${delegatedContext.slice(0, 4000)}` : '';
      const scriptPath = SELF_SCRIPT.split(path.sep).join('/');
      const modelPlan = accel.planModelCandidates(getConfigModels(config), 'claude');
      const activePrimary = modelPlan.candidates[0] || config.model;
      const useCliMultiModel = modelPlan.candidates.length > 1 || configRequiresCliReview(getConfigModels(config), config);
      const stopSessionId = resolvePayloadSessionId(payload, transcriptPath);
      const packetPath = useCliMultiModel
        ? writeReviewRequestPacket({
            cwd: (typeof payload.cwd === 'string' && payload.cwd.trim()) || process.cwd(),
            transcriptPath: transcriptPath || '',
            sessionId: stopSessionId,
            files: analysis.files,
            userRequest: [extractUserContext(transcriptPath), delegatedContext].filter(Boolean).join('\n\n')
          })
        : null;
      const fileArgs = analysis.files.map((f) => formatShellFileArg(f)).join(' ');
      const transcriptArg = transcriptPath ? ` --transcript ${formatShellFileArg(transcriptPath)}` : '';
      const sessionArg = stopSessionId ? ` --session ${formatShellFileArg(stopSessionId)}` : '';
      const cliHint = packetPath
        ? `node ${formatShellFileArg(scriptPath)} --run --packet ${formatShellFileArg(packetPath.split(path.sep).join('/'))}`
        : (fileArgs
            ? `node ${formatShellFileArg(scriptPath)} --run${sessionArg}${transcriptArg} --files ${fileArgs}`
            : `node ${formatShellFileArg(scriptPath)} --run${sessionArg}${transcriptArg}`);
      const fallbackNote = modelPlan.candidates.length > 1
        ? ` (fallback: ${modelPlan.candidates.slice(1).map((m) => `\`${m}\``).join(' → ')})`
        : '';
      const baseParallel = config.parallel || DEFAULT_PARALLEL_CONFIG;
      const envParallel = String(process.env.REVIEW_GATE_PARALLEL ?? '').trim().toLowerCase();
      const envNoShard = String(process.env.REVIEW_GATE_NO_SHARD ?? '').trim().toLowerCase();
      const envDisabled = process.env.REVIEW_GATE_SHARD === '0' || envNoShard === '1' || envNoShard === 'true' || envParallel === '0' || envParallel === 'false';
      const envEnabled = envParallel === '1' || envParallel === 'true';
      const effParallelEnabled = envDisabled ? false : (envEnabled ? true : baseParallel.enabled);
      const envMode = String(process.env.REVIEW_GATE_PARALLEL_MODE ?? '').trim().toLowerCase();
      const effParallelMode = VALID_PARALLEL_MODES.has(envMode) ? envMode : baseParallel.mode;
      const envMaxW = Number(process.env.REVIEW_GATE_MAX_WORKERS);
      const effMaxWorkers = Number.isInteger(envMaxW) && envMaxW >= 1 ? Math.min(5, envMaxW) : baseParallel.maxWorkers;
      const envMinF = Number(process.env.REVIEW_GATE_SHARD_MIN_FILES);
      const effMinFiles = Number.isInteger(envMinF) && envMinF >= 1 ? Math.min(50, envMinF) : baseParallel.minFiles;
      let parallelTierHint = '';
      if (effParallelEnabled && effMaxWorkers >= 2 && analysis.files.length >= effMinFiles) {
        if (effParallelMode === 'perspective') {
          const pw = Math.min(effMaxWorkers, 3);
          const angles = pw >= 3 ? 'Correctness & Spec, Security & Integration, Reliability & Edge Cases' : 'Correctness & Spec, Security & Integration';
          parallelTierHint = ` (chế độ song song perspective đang bật: hãy gọi đồng thời ${pw} \`Agent\` subagents trong CÙNG 1 lượt theo các góc nhìn chuyên biệt [${angles}], rồi tổng hợp và loại trùng trước khi kết luận; dùng \`/advisor parallel off\` để tắt)`;
        } else {
          const sw = Math.min(effMaxWorkers, analysis.files.length);
          if (sw >= 2) {
            parallelTierHint = ` (chế độ song song đang bật: hãy gọi đồng thời ${sw} \`Agent\` subagents trong CÙNG 1 lượt chia theo nhóm file/module, rồi tổng hợp đối chiếu cross-module trước khi kết luận; dùng \`/advisor parallel off\` để tắt)`;
          }
        }
      }
      const detectedModel = activePrimary === 'inherit'
        ? (detectActiveSessionModel(transcriptPath) || 'inherit')
        : activePrimary;
      const detectedAlias = activePrimary === 'inherit' ? modelAliasFor(detectedModel) : '';
      const agentModelHint = activePrimary === 'inherit'
        ? `model đang dùng: \`${detectedModel}\` (cấu hình \`inherit\` → kế thừa model phiên hiện tại${detectedAlias ? `; truyền \`model: "${detectedAlias}"\`` : ''})`
        : `\`model: "${activePrimary}"\``;
      const invokeHint = !useCliMultiModel
        ? `Hãy gọi \`Agent\` tool (\`subagent_type: "advisor-readonly"\`, fallback \`Explore\`, ${agentModelHint}, có thể đổi qua \`/advisor\`)${parallelTierHint} — hoặc chạy \`${cliHint}\` — với vai trò Independent Reviewer (CHỈ ĐỌC) để review thật kỹ và chuẩn:`
        : `BẮT BUỘC chạy review độc lập chế độ CHỈ ĐỌC bằng đúng model \`${activePrimary}\`${fallbackNote} bằng đúng lệnh CLI \`${cliHint}\` (KHÔNG dùng Agent/advisor-readonly cho trường hợp này vì Agent chỉ nhận alias và không truyền được model/effort chính xác; timeout 30 phút / \`1800s\`, stream heartbeat + tiến độ đọc/thinking ra \`stderr\`; có thể đổi qua \`/advisor\`):`;
      const effMcpMode = accel.resolveEffectiveMcpConfig(config.mcp).mode;
      const mcpStopRule = effMcpMode !== 'off'
        ? '1) Advisor/Reviewer CHỈ ĐƯỢC đọc file (`Read`/`Grep`/`Glob`), soi `git diff`, gọi MCP tool CHỈ ĐỌC trên TẤT CẢ MCP server đã cấu hình (`gitnexus`, `context7`, `memorix` tra cứu chỉ đọc, Atlassian `get`/`search`, browser tool chỉ đọc, ... bất kỳ tool chỉ đọc nào) và phân tích, đánh giá, nhận xét, review — TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, KHÔNG chạy test suite hay lệnh shell/PowerShell thay đổi trạng thái, KHÔNG gọi MCP ghi/xóa hay WebFetch/WebSearch. Đọc không giới hạn số file liên quan theo dấu vết phụ thuộc (full file, caller, schema, config, test) và đối chiếu đúng/đủ với yêu cầu người dùng;'
        : '1) Advisor/Reviewer CHỈ ĐƯỢC đọc file (`Read`/`Grep`/`Glob`), soi `git diff` và phân tích, đánh giá, nhận xét, review — TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, KHÔNG chạy test suite hay lệnh shell/PowerShell thay đổi trạng thái, KHÔNG gọi MCP/WebFetch/WebSearch. Đọc không giới hạn số file liên quan theo dấu vết phụ thuộc (full file, caller, schema, config, test) và đối chiếu đúng/đủ với yêu cầu người dùng;';
      process.stdout.write(`${JSON.stringify({
        decision: 'block',
        reason: [
          `[Review Gate] Bạn vừa sửa file${targetHint} nhưng chưa có review độc lập.${delegatedHint}`,
          invokeHint,
          mcpStopRule,
          '2) Nếu ổn và đáp ứng đúng yêu cầu thì trả `OK — no issues`; nếu có lỗi/rủi ro/lệch yêu cầu thì liệt kê ĐẦY ĐỦ (không giới hạn số dòng) kèm mức `[Critical]`/`[High]`/`[Medium]`, `file:line`, nguyên nhân và hướng sửa;',
          '3) Chỉ agent chính mới sửa lại file nếu có lỗi thật — PHẢI tự sửa NGAY toàn bộ các lỗi hợp lệ, kiểm chứng và chạy review lại cho tới khi sạch lỗi trước khi dừng (TUYỆT ĐỐI KHÔNG dừng lại giữa chừng để hỏi người dùng xác nhận như "vá đi?" hay chờ lệnh tiếp, trừ khi gặp thao tác phá hủy hoặc ngoài workspace);',
          '4) Ngay sau khi có kết quả review, agent chính PHẢI hiển thị cho người dùng bằng ngôn ngữ tự nhiên TRONG CÙNG LƯỢT với lệnh gọi tool sửa file đầu tiên (không xuất text trần rồi kết thúc lượt) về kết quả review và các điểm sẽ sửa/bác bỏ rồi tiến hành sửa ngay, không âm thầm sửa mà không báo. Ở câu trả lời kết luận cuối cùng, PHẢI giữ trọng tâm trả lời đúng yêu cầu của phiên chính, chỉ nhắc ngắn gọn (1–3 ý) các vấn đề đã phát hiện và sửa qua các vòng Review Gate.'
        ].join(' ')
      })}\n`);
      if (analysis.fromDelegatedMarkers?.length) {
        try {
          const delegated = await getDelegated();
          delegated.markReviewRequested(markerCwd, analysis.fromDelegatedMarkers);
        } catch {
          // Marker bookkeeping failure must not undo the review request.
        }
      }
      return;
    }
    const partialOut = await evaluatePartialStopOutput({ accel, analysis, payload, transcriptPath, config });
    if (partialOut) {
      process.stdout.write(`${JSON.stringify(partialOut)}\n`);
      return;
    }
  } catch {
    // Fail-open so a hook error never locks the CLI session.
  }

  process.stdout.write('{}\n');
}

main();
