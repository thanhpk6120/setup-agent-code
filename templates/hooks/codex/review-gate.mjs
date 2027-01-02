#!/usr/bin/env node
// Stop hook, PreToolUse read-only guard, and `--run` CLI runner for OpenAI Codex CLI:
// requires a thorough strictly read-only independent review whenever code/config files were modified.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const _SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const _ACCEL_LOCAL = path.join(_SELF_DIR, 'review-gate-accel.mjs');
const _ACCEL_COMMON = path.join(_SELF_DIR, '..', 'common', 'review-gate-accel.mjs');
let _accelPromise = null;
async function getAccel() {
  if (!_accelPromise) {
    _accelPromise = import(pathToFileURL(fs.existsSync(_ACCEL_LOCAL) ? _ACCEL_LOCAL : _ACCEL_COMMON).href);
  }
  return _accelPromise;
}

const _BACKENDS_LOCAL = path.join(_SELF_DIR, 'review-gate-backends.mjs');
const _BACKENDS_COMMON = path.join(_SELF_DIR, '..', 'common', 'review-gate-backends.mjs');
let _backendsPromise = null;
async function getBackends() {
  if (!_backendsPromise) {
    _backendsPromise = import(pathToFileURL(fs.existsSync(_BACKENDS_LOCAL) ? _BACKENDS_LOCAL : _BACKENDS_COMMON).href);
  }
  return _backendsPromise;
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
const RESERVED_WORDS = new Set(['on', 'off', 'enable', 'disable', 'status', 'help', 'unlock', 'parallel', 'mcp', 'sessions']);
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
const PACKET_DIR_PREFIX = 'codex-review-gate-pkt-';
const REPORT_FILE_PREFIX = 'codex-review-gate-report';
const REPORT_TTL_MS = 2 * 60_000;
const MAX_REPORT_TEXT_CHARS = 6_000;
const MAX_REPO_FILES = 2_000;
const MAX_INLINE_UNTRACKED_FILES = 50;
const DEFAULT_TIMEOUT_SEC = 1800;
const DEFAULT_TIMEOUT_MS = (DEFAULT_TIMEOUT_SEC + 10) * 1000;
const DEFAULT_HEARTBEAT_MS = 15_000;
const SELF_SCRIPT = fileURLToPath(import.meta.url);
const RUN_KNOWN_FLAGS = new Set([
  '--run', '--pre-tool', '--force-readonly', '--post-tool', '--clear-cooldown', '--dry-run', '--model', '--cwd', '--files',
  '--max-inline-chars', '--print-timeout', '--transcript', '--session', '--session-id', '--task', '--task-file', '--packet',
  '--full', '--no-cache', '--reset-checkpoint', '--continue', '--no-shard', '--no-precheck', '--'
]);

const READONLY_ALLOWED_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'grep_search',
  'find_by_name',
  'list_dir',
  'read',
  'grep',
  'glob',
  'ls',
  'find'
]);
const READONLY_DENY_REASON = '[Review Gate Read-Only] Advisor/Independent Reviewer (CHỈ ĐỌC) chỉ được phép đọc file, dùng lệnh shell chỉ đọc (`rg`, `cat`, `sed -n`, `git diff`, ...) hoặc gọi MCP tool chỉ đọc (khi được bật); TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file (`apply_patch`), chuyển hướng ghi (`>`), gọi MCP ghi/trình duyệt hay tạo subagent.';

const EDIT_TOOLS = new Set([
  'apply_patch',
  'write_file',
  'edit_file',
  'create_file',
  'replace_file_content'
]);

const DOC_ONLY_EXTS = new Set(['.md', '.txt', '.mdx']);

const REVIEW_TOOLS = new Set([
  'spawn_agent',
  'Agent',
  'Task',
  'invoke_subagent'
]);

const READONLY_AGENT_TYPES = new Set([
  'explorer',
  'explore',
  'read_only',
  'readonly',
  'advisor-readonly',
  'research'
]);

const SHELL_TOOLS = new Set([
  'Bash',
  'PowerShell',
  'bash',
  'powershell',
  'shell',
  'shell_command',
  'exec_command',
  'run_command'
]);
const SHELL_TOOL_NAMES_LOWER = new Set([...SHELL_TOOLS].map((t) => t.toLowerCase()));

const READONLY_SHELL_CMDS = new Set([
  'grep', 'egrep', 'fgrep', 'cat', 'nl', 'head', 'tail', 'wc',
  'ls', 'dir', 'stat', 'file', 'pwd', 'realpath', 'readlink',
  'dirname', 'basename', 'cut', 'tr', 'diff', 'cmp', 'comm',
  'column', 'jq', 'which', 'where', 'where.exe', 'type',
  'echo', 'test', '[', 'true', 'false',
  'get-content', 'gc', 'get-childitem', 'gci', 'select-string', 'sls',
  'get-item', 'gi', 'test-path', 'resolve-path', 'split-path',
  'measure-object', 'select-object', 'where-object', 'format-table',
  'format-list', 'out-string', 'select'
]);
const SHELL_WRAPPERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ash', 'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe']);
const FIND_UNSAFE_FLAGS = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']);
const GIT_READONLY_SUBCMDS = new Set([
  'status', 'diff', 'log', 'show', 'ls-files', 'rev-parse', 'blame', 'grep',
  'cat-file', 'ls-tree', 'merge-base', 'rev-list', 'describe', 'shortlog',
  'name-rev', 'check-ignore'
]);
const GIT_BRANCH_MUTATING_FLAGS = new Set([
  '-d', '-m', '-c', '-u', '--delete', '--move', '--copy', '--set-upstream-to',
  '--unset-upstream', '--edit-description', '-f', '--force', '--create-reflog', '-t', '--track'
]);
const GIT_TAG_MUTATING_FLAGS = new Set([
  '-d', '-a', '-s', '-u', '-f', '-m',
  '--delete', '--annotate', '--sign', '--force', '--message', '--file',
  '--local-user', '--cleanup', '--edit', '--create-reflog'
]);
const SAFE_READONLY_ENV_PREFIX_RE = /^(?:LANG|LC_ALL|LC_CTYPE|NO_COLOR|TERM|TZ)=[^$\x60]*$/;

const NODE_BINS = new Set(['node', 'node.exe']);
const NODE_ALLOWED_EXEC_FLAGS = new Set(['--no-warnings', '--no-deprecation', '--experimental-vm-modules']);
const UNSAFE_CLI_ENV_NAMES = 'NODE_OPTIONS|NODE_EXTRA_CA_CERTS|COMSPEC|PATHEXT|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|XDG_CACHE_HOME|XDG_CONFIG_HOME|TMPDIR|TEMP|TMP|CODEX_HOME|REVIEW_GATE_CODEX_BIN|REVIEW_GATE_CONFIG|REVIEW_GATE_READONLY|REVIEW_GATE_TIMEOUT_MS|REVIEW_GATE_STALL_TIMEOUT_MS|REVIEW_GATE_PROGRESS_STALL_MS|REVIEW_GATE_TTFT_TIMEOUT_MS|REVIEW_GATE_TOOL_GRACE_MS|REVIEW_GATE_TOOL_LOOP_REPEAT|REVIEW_GATE_TOOL_LOOP_WINDOW_MS|REVIEW_GATE_WARNING_THRESHOLD_PCT|REVIEW_GATE_ATTEMPT_TIMEOUT_MS|REVIEW_GATE_SHARD_ATTEMPT_TIMEOUT_MS|REVIEW_GATE_FALLBACK_RESERVE_RATIO|REVIEW_GATE_FALLBACK_RESERVE_FLOOR_MS|REVIEW_GATE_MAX_BATCHES_PER_RUN|REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS|REVIEW_GATE_SHARD_MAX_CHARS|REVIEW_GATE_OBSERVED_TOK_PER_SEC|REVIEW_GATE_PROMPT_FILE|REVIEW_GATE_PACKET_DIR|REVIEW_GATE_TASK|REVIEW_GATE_CHECKPOINT_DIR|REVIEW_GATE_KEEP_MCP|REVIEW_GATE_MCP|REVIEW_GATE_SESSION_PERSISTENCE|REVIEW_GATE_ARCHIVE_SESSIONS|REVIEW_GATE_KEEP_SESSIONS|REVIEW_GATE_WORKER|REVIEW_GATE_ACP_BIN_[A-Z0-9_]+|REVIEW_GATE_ACP_BROKER_STATE|REVIEW_GATE_ORCA_SESSIONS|ORCA_CLI_COMMAND|ORCA_DEV_REPO_ROOT';
const UNSAFE_CLI_INLINE_ENV_NAMES = `${UNSAFE_CLI_ENV_NAMES}|PATH`;
const UNSAFE_CLI_ENV_VAR_RE = new RegExp(`\\b(?:${UNSAFE_CLI_ENV_NAMES})\\b`, 'i');
const UNSAFE_CLI_INLINE_ENV_RE = new RegExp(`(?:\\$\\{?env:|(?:env:|environment::)[\\\\/]*)(?:${UNSAFE_CLI_INLINE_ENV_NAMES})\\b|\\b(?:${UNSAFE_CLI_INLINE_ENV_NAMES})\\s*=`, 'i');
const SET_ENV_API_RE = /\bSetEnvironmentVariable\b|\[(?:System\.)?Environment\]::/i;
const SET_ENV_CALL_RE = /(?:::)\s*SetEnvironmentVariable\b|\.\s*SetEnvironmentVariable\s*\(|\[(?:System\.)?Environment\]::/i;

function getConfigPath() {
  if (process.env.REVIEW_GATE_CONFIG) return process.env.REVIEW_GATE_CONFIG;
  return path.join(path.dirname(SELF_SCRIPT), '..', 'review-gate.json');
}

function isValidConfiguredModel(rawModel) {
  const val = String(rawModel || '').trim();
  if (!val) return false;
  const lower = val.toLowerCase();
  if (lower === 'inherit') return true;
  return !RESERVED_WORDS.has(lower) && SAFE_MODEL_RE.test(val);
}

function normalizeConfiguredModel(rawModel) {
  const val = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!val || !isValidConfiguredModel(val)) return '';
  return stripSameAgentPrefix(val).toLowerCase() === 'inherit' ? 'inherit' : val;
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
    const sessionReuse = parsed.sessionReuse && typeof parsed.sessionReuse === 'object' && !Array.isArray(parsed.sessionReuse) ? parsed.sessionReuse : null;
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
  const raw = step?.payload?.message ?? step?.payload?.content ?? step?.content;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => (typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : '')))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function isRealUserTurnStart(step) {
  if (!step || step.isMeta === true || step.payload?.isMeta === true) return false;
  const text = extractStepText(step).trimStart();
  if (
    text.startsWith('<SYSTEM_MESSAGE>') ||
    text.startsWith('<system-reminder>') ||
    text.startsWith('Stop hook blocked termination:') ||
    text.startsWith('[Review Gate]') ||
    text.startsWith('[Memorix Gate]') ||
    text.startsWith('[CHECK-IN REQUIRED]') ||
    /^[A-Za-z0-9_.:-]+\s+hook\s+additional\s+context:/i.test(text) ||
    /^The following system message was injected by a [^\n]*hook:/i.test(text)
  ) {
    return false;
  }
  if (step.source === 'USER_EXPLICIT') return true;
  if (step.type === 'event_msg' && step.payload?.type === 'user_message') return true;
  if (step.type === 'response_item' && step.payload?.type === 'message' && step.payload?.role === 'user') return true;
  return false;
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
      try { step = JSON.parse(line); } catch { continue; }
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
  } catch {}
  return '';
}

function parseJsonSafe(val) {
  if (val && typeof val === 'object') return val;
  if (typeof val !== 'string') return {};
  try { return JSON.parse(val); } catch { return { raw: val }; }
}

function extractToolCalls(step) {
  const out = [];
  if (Array.isArray(step?.tool_calls)) {
    for (const c of step.tool_calls) {
      out.push({ id: c?.id || c?.toolCallId || c?.call_id || '', name: c?.name || c?.toolName || '', input: parseJsonSafe(c?.args || c?.arguments || c?.input) });
    }
  }
  if (step?.type === 'response_item' && (step.payload?.type === 'function_call' || step.payload?.type === 'custom_tool_call')) {
    out.push({ id: step.payload.call_id || step.payload.id || '', name: step.payload.name || '', input: parseJsonSafe(step.payload.arguments ?? step.payload.input) });
  }
  if (step?.type === 'function_call' || step?.type === 'custom_tool_call') {
    out.push({ id: step.call_id || step.id || '', name: step.name || '', input: parseJsonSafe(step.arguments ?? step.input) });
  }
  return out;
}

function extractToolResultText(item) {
  const raw = item?.content ?? item?.output;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const nested = extractToolResponseText(JSON.parse(trimmed), { includeStderr: false });
        if (nested) return nested;
      } catch {}
    }
    return raw;
  }
  return extractToolResponseText(raw, { includeStderr: false });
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
  const payload = step?.payload;
  if (step?.type === 'response_item' && payload && typeof payload === 'object') {
    const pType = String(payload.type || '');
    if (pType === 'function_call_output' || pType === 'custom_tool_call_output' || pType === 'tool_call_output') {
      out.push({ toolUseId: payload.call_id || payload.tool_use_id || payload.id || '', text: extractToolResultText({ output: payload.output }) });
    }
  }
  if (step?.type === 'function_call_output' || step?.type === 'custom_tool_call_output') {
    out.push({ toolUseId: step.call_id || step.tool_use_id || step.id || '', text: extractToolResultText({ output: step.output }) });
  }
  return out;
}

function extractEditedPaths(name, input) {
  if (input?.path || input?.Path || input?.file_path || input?.file) {
    return [String(input.path || input.Path || input.file_path || input.file)];
  }
  const patchText = typeof input?.patch === 'string' ? input.patch : (typeof input?.raw === 'string' ? input.raw : '');
  if (name === 'apply_patch' && patchText) {
    const paths = [];
    for (const m of patchText.matchAll(/^\*\*\* (?:(?:Update|Add|Delete) File|Move to):\s*(.+)$/gm)) {
      if (m[1]) paths.push(m[1].trim());
    }
    return paths;
  }
  return [];
}

function splitShellStatements(cmd, mode = 'posix', strictQuotes = false, readOnly = false) {
  const raw = String(cmd || '');
  if (raw.includes('\0')) return [];
  if (readOnly && /(?:\\|`)\r?\n/.test(raw)) return [];
  if ((strictQuotes || readOnly) && mode !== 'powershell' && /\r(?!\n)/.test(raw)) return [];
  const statements = [];
  let tokens = [];
  let cur = '';
  let startsQuoted = false;
  let hasToken = false;
  let hasSubexpr = false;
  let quoteChar = '';
  let prevUnquotedChar = '';
  let prevDquoteChar = '';

  const flushToken = () => {
    prevUnquotedChar = '';
    if (hasToken) {
      tokens.push({ text: cur, startsQuoted, hasSubexpr });
      cur = '';
      startsQuoted = false;
      hasToken = false;
      hasSubexpr = false;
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
      if (quoteChar === "'") {
        if (mode === 'powershell' && ch === "'" && next === "'") {
          cur += "'";
          i += 1;
          continue;
        }
      } else if (quoteChar === '"') {
        if (!readOnly && mode !== 'powershell' && ch === '\\' && (next === '\n' || (next === '\r' && raw[i + 2] === '\n'))) {
          i += next === '\r' ? 2 : 1;
          continue;
        }
        if (!readOnly && mode === 'powershell' && ch === '`' && (next === '\n' || (next === '\r' && raw[i + 2] === '\n'))) {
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
        if (readOnly && (ch === '`' || ((ch === '$' || (mode !== 'posix' && ch === '@')) && next === '('))) {
          return [];
        }
      }
      if (ch === quoteChar) {
        quoteChar = '';
        prevDquoteChar = '';
        prevUnquotedChar = '';
      } else {
        if (quoteChar === '"' && ((ch === '$' || ch === '@') && next === '(')) hasSubexpr = true;
        if (quoteChar === '"' && (prevDquoteChar === '$' || prevDquoteChar === '@') && ch === '(') {
          if (readOnly && (prevDquoteChar === '$' || mode !== 'posix')) return [];
          hasSubexpr = true;
        }
        if (quoteChar === '"' && mode !== 'powershell' && ch === '`') {
          if (readOnly) return [];
          hasSubexpr = true;
        }
        if (quoteChar === '"') prevDquoteChar = ch;
        cur += ch;
      }
      continue;
    }
    if (!readOnly && mode !== 'powershell' && ch === '\\' && (next === '\n' || (next === '\r' && raw[i + 2] === '\n'))) {
      i += next === '\r' ? 2 : 1;
      continue;
    }
    if (!readOnly && mode === 'powershell' && ch === '`' && (next === '\n' || (next === '\r' && raw[i + 2] === '\n'))) {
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
        if (strictQuotes || readOnly) return [];
        i = raw.length;
      } else {
        flushToken();
        i = endIdx + 1;
      }
    } else if (readOnly && !hasToken && (ch === '1' || ch === '2') && (() => {
      const allowDevNull = mode !== 'powershell';
      const allowWinNul = process.platform === 'win32';
      const benignRe = allowDevNull && allowWinNul
        ? /^(?:2>\s*(?:\/dev\/null|[Nn][Uu][Ll])|2>&1|1>&2)(?=$|[\s;|&])/
        : (allowDevNull
          ? /^(?:2>\s*\/dev\/null|2>&1|1>&2)(?=$|[\s;|&])/
          : (allowWinNul
            ? /^(?:2>\s*[Nn][Uu][Ll]|2>&1|1>&2)(?=$|[\s;|&])/
            : /^(?:2>&1|1>&2)(?=$|[\s;|&])/));
      const benign = raw.slice(i).match(benignRe);
      if (!benign) return false;
      prevUnquotedChar = '';
      i += benign[0].length - 1;
      return true;
    })()) {
      continue;
    } else if (readOnly && (ch === '>' || ch === '<' || ch === '`' || ((ch === '$' || ch === '@') && next === '(') || ((prevUnquotedChar === '$' || prevUnquotedChar === '@') && ch === '('))) {
      return [];
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '\n' || (mode === 'powershell' && ch === '\r') || ch === '{' || ch === '}') {
      flushStmt();
    } else if (/\s/.test(ch)) {
      flushToken();
    } else {
      if (ch === '(' || ((ch === '$' || ch === '@') && next === '(') || ((prevUnquotedChar === '$' || prevUnquotedChar === '@') && ch === '(')) hasSubexpr = true;
      prevUnquotedChar = ch;
      hasToken = true;
      cur += ch;
    }
  }
  if ((strictQuotes || readOnly) && quoteChar !== '') return [];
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
    hasCwdFlag: false,
    hasPacketFlag: false,
    hasInvalidPacketFlag: false,
    hasTaskFileFlag: false,
    hasInvalidTaskFileFlag: false,
    model: '',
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
    if (a === '--run') out.run = true;
    else if (a === '--pre-tool') out.preTool = true;
    else if (a === '--force-readonly') out.forceReadOnly = true;
    else if (a === '--post-tool') out.postTool = true;
    else if (a === '--clear-cooldown') out.clearCooldown = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a.startsWith('--model=')) { out.hasModelFlag = true; out.model = a.slice('--model='.length).trim(); }
    else if (a === '--model') {
      out.hasModelFlag = true;
      const { value, nextIdx } = consumeValue(i);
      out.model = value !== null ? value.trim() : '';
      i = nextIdx;
    } else if (a.startsWith('--cwd=')) { const v = a.slice('--cwd='.length).trim(); if (v) { out.hasCwdFlag = true; out.cwd = v; } }
    else if (a === '--cwd') { const { value, nextIdx } = consumeValue(i); if (value !== null && value.trim()) { out.hasCwdFlag = true; out.cwd = value.trim(); } i = nextIdx; }
    else if (a.startsWith('--transcript=')) out.transcript = a.slice('--transcript='.length);
    else if (a === '--transcript') { const { value, nextIdx } = consumeValue(i); if (value !== null) out.transcript = value; i = nextIdx; }
    else if (a.startsWith('--session=')) out.sessionId = a.slice('--session='.length).trim();
    else if (a.startsWith('--session-id=')) out.sessionId = a.slice('--session-id='.length).trim();
    else if (a === '--session' || a === '--session-id') { const { value, nextIdx } = consumeValue(i); if (value !== null) out.sessionId = value.trim(); i = nextIdx; }
    else if (a.startsWith('--task=')) out.task = a.slice('--task='.length);
    else if (a === '--task') { const { value, nextIdx } = consumeValue(i); if (value !== null) out.task = value; i = nextIdx; }
    else if (a.startsWith('--task-file=')) {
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
    }
    else if (a.startsWith('--max-inline-chars=')) {
      const n = Number(a.slice('--max-inline-chars='.length));
      if (Number.isInteger(n) && n > 0) out.maxInlineChars = n;
    } else if (a === '--max-inline-chars') {
      const { value, nextIdx } = consumeValue(i);
      if (value !== null) { const n = Number(value); if (Number.isInteger(n) && n > 0) out.maxInlineChars = n; }
      i = nextIdx;
    } else if (a.startsWith('--print-timeout=')) {
      // Accepted so Stop hook recognizes commands where agy's --print-timeout is passed.
    } else if (a === '--print-timeout') {
      const { nextIdx } = consumeValue(i);
      i = nextIdx;
    } else if (a === '--files') {
      while (i + 1 < argv.length && !RUN_KNOWN_FLAGS.has(argv[i + 1].split('=')[0]) && !isFlagLikeTok(argv[i + 1])) out.files.push(argv[++i]);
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

function isTrustedReadOnlyExePath(exeText) {
  if (!exeText || exeText.includes('=') || exeText.includes('..')) return false;
  if (!exeText.includes('/') && !exeText.includes('\\')) return true;
  const norm = exeText.replace(/\\/g, '/');
  return /^(?:\/(?:usr\/(?:local\/)?)?bin\/|\/opt\/homebrew\/bin\/|[a-z]:\/(?:windows\/system32\/(?:windowspowershell\/v1\.0\/)?|program files\/(?:git\/(?:usr\/)?bin\/|powershell\/[0-9a-z._-]+\/)))[^/]+$/i.test(norm);
}

function extractShellWrapperScript(stmt, allowAnyEnvPrefix = false) {
  let idx = 0;
  while (idx < stmt.length && !stmt[idx].startsQuoted) {
    const tok = stmt[idx].text;
    const isPrefix = allowAnyEnvPrefix
      ? (tok === 'env' || /^REVIEW_GATE_SKIP=(?:1|true|0|false)$/i.test(tok))
      : (tok === 'command' || SAFE_READONLY_ENV_PREFIX_RE.test(tok));
    if (isPrefix) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= stmt.length || !isTrustedReadOnlyExePath(stmt[idx].text)) return null;
  const rawExe = stmt[idx].text.split(/[/\\]/).pop().toLowerCase();
  const exe = rawExe === 'where.exe' ? 'where.exe' : rawExe.replace(/\.exe$/, '');
  if (!SHELL_WRAPPERS.has(rawExe) && !SHELL_WRAPPERS.has(exe)) return null;
  const args = stmt.slice(idx + 1).map((t) => t.text);
  let scriptIdx = -1;
  for (let k = 0; k < args.length; k++) {
    const a = args[k].toLowerCase();
    if (a === '-c' || a === '-lc' || a === '-command') {
      scriptIdx = k + 1;
      break;
    }
    if (a === '-noprofile' || a === '-noninteractive' || a === '-l') continue;
    if (a === '-executionpolicy' && k + 1 < args.length) { k += 1; continue; }
    return null;
  }
  if (scriptIdx === -1 || scriptIdx !== args.length - 1) return null;
  const shellMode = (exe === 'pwsh' || exe === 'powershell') ? 'powershell' : 'posix';
  return { script: args[scriptIdx], shellMode };
}

function isCliReviewCall(call, expectedModel = null) {
  const name = String(call?.name || call?.toolName || '');
  if (!SHELL_TOOLS.has(name)) return false;
  const input = call?.input || {};
  const rawCmd = input.command ?? input.cmd ?? input.CommandLine ?? '';
  const statementHasShellSubexpr = (st) => st.some((tok) => tok.hasSubexpr);

  const checkStatements = (stmts, depth = 0) => {
    if (depth > 2 || stmts.length === 0) return false;
    const cmdMentionsEnvDrive = stmts.some((st) =>
      st.some((t) => matchesWithUnescapedIdent(t.text, /(?:^|[^\w/\\])env:|environment::/i) || matchesWithUnescapedIdent(t.text, SET_ENV_CALL_RE))
    );
    const hasPathVerb = (st) => {
      const rawVerb = st[0]?.text || '';
      return [rawVerb, rawVerb.split('\\').pop()].some((v) =>
        /^(?:export|set|setx|Set-Item|New-Item|Set-Variable|si|ni|sv)$/i.test(stripIdentEscapes(v))
      );
    };
    const hasUnsafeEnv = (st) => st.some((tok) =>
      matchesWithUnescapedIdent(tok.text, UNSAFE_CLI_ENV_VAR_RE) ||
      matchesWithUnescapedIdent(tok.text, UNSAFE_CLI_INLINE_ENV_RE) ||
      matchesWithUnescapedIdent(tok.text, /\bPATH\b/) ||
      ((cmdMentionsEnvDrive || hasPathVerb(st)) && matchesWithUnescapedIdent(tok.text, /\bPATH\b/i)) ||
      matchesWithUnescapedIdent(tok.text, SET_ENV_API_RE)
    );
    const hasInlineEnv = (st) =>
      st.some((tok) =>
        matchesWithUnescapedIdent(tok.text, UNSAFE_CLI_INLINE_ENV_RE) ||
        ((!tok.startsQuoted || tok.hasSubexpr) && matchesWithUnescapedIdent(tok.text, SET_ENV_CALL_RE))
      ) ||
      (statementHasShellSubexpr(st) && hasUnsafeEnv(st));
    for (const stmt of stmts) {
      if (hasInlineEnv(stmt) || stmts.some((other) => other !== stmt && hasUnsafeEnv(other))) continue;
      if (depth < 2) {
        const wrapped = extractShellWrapperScript(stmt, true);
        if (wrapped && checkStatements(splitShellStatements(wrapped.script, wrapped.shellMode, true), depth + 1)) {
          return true;
        }
      }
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
      const allowedKeys = expectedModel instanceof Set
        ? new Set([...expectedModel].map((m) => normalizeModelKey(m, 'codex')).filter(Boolean))
        : (Array.isArray(expectedModel)
          ? new Set(expectedModel.filter(Boolean).map((m) => normalizeModelKey(m, 'codex')).filter(Boolean))
          : (expectedModel ? new Set([normalizeModelKey(expectedModel, 'codex')].filter(Boolean)) : null));
      const modelOk = cliParsed.hasModelFlag
        ? (isValidConfiguredModel(cliParsed.model) && (!allowedKeys || allowedKeys.has(normalizeModelKey(cliParsed.model, 'codex'))))
        : true;
      const packetOk = !cliParsed.hasPacketFlag || (!cliParsed.hasInvalidPacketFlag && Boolean(cliParsed.packet));
      const taskFileOk = !cliParsed.hasTaskFileFlag || (!cliParsed.hasInvalidTaskFileFlag && Boolean(cliParsed.taskFile));
      if (cliParsed.run && !cliParsed.dryRun && !cliParsed.preTool && !cliParsed.postTool && !cliParsed.clearCooldown && !cliParsed.hasUnknownFlag && packetOk && taskFileOk && modelOk) return true;
    }
    return false;
  };

  if (Array.isArray(rawCmd)) {
    if (rawCmd.length === 0 || rawCmd.some((x) => typeof x !== 'string')) return false;
    const stmt = rawCmd.map((text, i) => ({ text, startsQuoted: i > 0, hasSubexpr: false }));
    return checkStatements([stmt], 0);
  }
  if (typeof rawCmd !== 'string') return false;
  const cmdStr = rawCmd.trim();
  if (!cmdStr) return false;
  return ['posix', 'powershell'].every((mode) => checkStatements(splitShellStatements(cmdStr, mode, true), 0));
}

const CROSS_AGENT_PREFIX_RE = /^(?:antigravity(?:-cli)?|agy|claude(?:-code)?|codex(?:-cli)?|omp|dsh|opencode):/i;
function stripSameAgentPrefix(rawModel) {
  return String(rawModel || '').trim().replace(/^(?:codex(?:-cli)?):/i, '');
}
function splitConfiguredModelEffort(rawModel) {
  const raw = stripSameAgentPrefix(rawModel);
  const m = raw.match(/^(.*?)(?:[:\#])(low|medium|high|xhigh|max)$/i);
  return m ? { model: m[1], effort: m[2].toLowerCase() } : { model: raw, effort: '' };
}
function isInheritWithEffort(rawModel) {
  const spec = splitConfiguredModelEffort(rawModel);
  return spec.model.toLowerCase() === 'inherit' && Boolean(spec.effort);
}
function hasExplicitNonCliBackends(config) {
  if (!Array.isArray(config?.backends)) return false;
  return config.backends.some((b) => {
    const v = String(b || '').trim().toLowerCase();
    return v === 'acp' || v === 'orca';
  });
}
function configRequiresCliReview(models, config = null) {
  if (hasExplicitNonCliBackends(config)) return true;
  const list = Array.isArray(models) ? models : [];
  return list.some((m) => isInheritWithEffort(m) || CROSS_AGENT_PREFIX_RE.test(stripSameAgentPrefix(m)));
}

function analyzeTurn(steps, config = DEFAULT_CONFIG) {
  let lastEditSeq = -1;
  let lastReviewSeq = -1;
  let seq = 0;
  const editedPathsAfterReview = [];
  let hasUnreviewedUnknownEdit = false;
  let lastCliReviewText = '';
  const cliReviewCallIds = new Set();
  const configModels = getConfigModels(config);
  const requireCliOnly = configRequiresCliReview(configModels, config);
  const hasInherit = configModels.some((m) => stripSameAgentPrefix(m).toLowerCase() === 'inherit');
  const expectedModelsKeys = hasInherit
    ? null
    : new Set(configModels.map((m) => normalizeModelKey(m, 'codex')).filter(Boolean));

  for (const step of steps) {
    for (const res of extractToolResults(step)) {
      if (res.toolUseId && cliReviewCallIds.has(res.toolUseId)) {
        lastCliReviewText = res.text || '';
      }
    }
    for (const call of extractToolCalls(step)) {
      seq += 1;
      if (EDIT_TOOLS.has(call.name)) {
        lastEditSeq = seq;
        const paths = extractEditedPaths(call.name, call.input);
        if (paths.length) {
          for (const p of paths) editedPathsAfterReview.push({ seq, path: p });
        } else {
          hasUnreviewedUnknownEdit = true;
        }
      }
      if (!requireCliOnly && REVIEW_TOOLS.has(call.name)) {
        const agentType = String(
          call.input?.agent_type || call.input?.subagent_type || call.input?.TypeName || ''
        ).trim().toLowerCase();
        const subModel = String(call.input?.model || '').trim();
        const modelMatches = !expectedModelsKeys || expectedModelsKeys.has(normalizeModelKey(subModel, 'codex'));
        if (READONLY_AGENT_TYPES.has(agentType) && modelMatches) {
          lastReviewSeq = seq;
          lastCliReviewText = '';
        }
      } else if (isCliReviewCall(call, expectedModelsKeys)) {
        lastReviewSeq = seq;
        lastCliReviewText = '';
        if (call.id) cliReviewCallIds.add(call.id);
      }
    }
  }

  if (lastEditSeq === -1 || lastReviewSeq >= lastEditSeq) {
    return { needsReview: false, files: [], lastCliReviewText };
  }

  const pendingPaths = editedPathsAfterReview
    .filter((item) => item.seq > lastReviewSeq)
    .map((item) => item.path);
  const uniqueFiles = [...new Set(pendingPaths)];

  if (!hasUnreviewedUnknownEdit && uniqueFiles.length === 1) {
    const ext = path.extname(uniqueFiles[0]).toLowerCase();
    if (DOC_ONLY_EXTS.has(ext)) {
      return { needsReview: false, files: uniqueFiles, lastCliReviewText };
    }
  }

  return { needsReview: true, files: uniqueFiles, lastCliReviewText };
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
    const homeCache = path.join(os.homedir(), '.cache', 'codex-review-gate');
    try {
      fs.mkdirSync(homeCache, { recursive: true, mode: 0o700 });
      return homeCache;
    } catch {}
  }
  return os.tmpdir();
}

function writeRollingPatchFile(content) {
  const dir = fs.mkdtempSync(path.join(getPatchTempRoot(), 'codex-review-gate-'));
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
  const fallback = path.join(os.tmpdir(), 'codex-review-gate-packets');
  if (override) {
    const dir = path.resolve(override);
    if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  const cacheSub = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'codex-review-gate', 'packets')
    : (process.platform !== 'win32'
      ? path.join(os.homedir(), '.cache', 'codex-review-gate', 'packets')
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
      return actualRoot === norm(realPathOrResolve(path.join(os.tmpdir(), 'codex-review-gate-packets')));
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

function runWindowsRecycleBinDir(paths, timeoutMs = 10_000) {
  const list = (paths || []).filter(Boolean);
  if (list.length === 0) return;
  for (let i = 0; i < list.length; i += 20) {
    const batch = list.slice(i, i + 20);
    try {
      spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_TRASH_DIR_PS], {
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
    runWindowsRecycleBinDir(dirs, 10_000);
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
      if (!entry.isDirectory() || !entry.name.startsWith(PACKET_DIR_PREFIX)) continue;
      const full = path.join(rootDir, entry.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > PACKET_STALE_MS) {
          const pktFile = path.join(full, 'packet.json');
          if (fs.existsSync(pktFile)) {
            try { fs.writeFileSync(pktFile, '', { encoding: 'utf8', mode: 0o600 }); } catch {}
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
    runWindowsRecycleBinDir([dirPath], 5000);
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
    if (statOut && statOut.trim()) sections.push(`=== GIT DIFF STAT${repoSuffix} ===\n${statOut.trim()}`);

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

    if (generatedTargets.length > 0) sections.push(`[Skipped inline diff for generated/lockfile(s): ${generatedTargets.join(', ')}]`);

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
    ? [...allRepoFiles.slice(0, MAX_REPO_FILES), `... [and ${allRepoFiles.length - MAX_REPO_FILES} more files]`].join('\n')
    : allRepoFiles.join('\n');

  const reportedGitRoot = repoGroups.size === 1 ? [...repoGroups.keys()][0] : findGitRootCached(baseDir, gitRootCache);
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
    ? 'STRICT READ-ONLY MODE: You are ONLY permitted to read/inspect files (plus read-only MCP query tools such as `gitnexus`, `context7`, `memorix` search/detail, or Atlassian get/search when enabled) and perform analysis, evaluation, critique, feedback, and review. NEVER edit, create, write, or delete files, NEVER run mutating commands or tests, NEVER call mutating/write MCP or web/browser tools, and NEVER spawn subagents — leave all fixes to the main agent.'
    : 'STRICT READ-ONLY MODE: You are ONLY permitted to read/inspect files and perform analysis, evaluation, critique, feedback, and review. NEVER edit, create, write, or delete files, NEVER run mutating commands or tests, NEVER call MCP or web/browser tools, and NEVER spawn subagents — leave all fixes to the main agent.';
  const depthRule = 'THOROUGH REVIEW: Read as many related files as needed to review thoroughly and accurately — inspect full files around diff hunks, trace callers/consumers, manifests, schemas, configs, and tests (skip lockfiles, `node_modules`, and build artifacts; never call read/view tools on binary or media files — video, audio, images, archives, PDFs, e.g. `.mp4`, `.mov`, `.png`, `.jpg`, `.mp3`, `.zip` — read text/source/config files only and report any needed media inspection as a limitation). Verify BOTH technical correctness (bugs, logic flaws, edge cases, security/data-loss risks, concurrency/race conditions, broken contracts/configs, missing tests) AND spec compliance against the Original User Request (if provided).';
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
      `Read "${changes.patchPath}" and any related source/config/test files needed in read-only mode.`,
      readOnlyRule, ...criteriaBlock, '', ...contextBlocks, changes.text
    ].join('\n');
  }
  return [
    `Independent Reviewer: ${changes.partial ? 'Changes are shown below (some oversized/omitted files were truncated or partial).' : 'ALL diff changes to review are provided inline below (100% complete).'}`,
    readOnlyRule, ...criteriaBlock, '', ...contextBlocks, changes.text
  ].join('\n');
}

function quoteCmdArg(arg) {
  let out = String(arg).replace(/[\r\n\0]/g, ' ');
  if (out === '') return '""';
  if (/[\s()^&|<>%"=,;]/.test(out)) out = `"${out.replace(/"/g, '\\"')}"`;
  return out.replace(/%/g, '"^%"');
}

function hasCommand(bin) {
  try {
    execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', [bin], {
      encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true
    });
    return true;
  } catch { return false; }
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

function resolveHeartbeatMs() {
  const raw = process.env.REVIEW_GATE_HEARTBEAT_MS;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_HEARTBEAT_MS;
  const parsed = Number(String(raw).trim());
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_HEARTBEAT_MS;
  return Math.floor(parsed);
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

function extractCodexReasoningText(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.text === 'string' && item.text.trim()) return item.text;
  if (typeof item.summary_text === 'string' && item.summary_text.trim()) return item.summary_text;
  if (Array.isArray(item.summary_text)) {
    const joined = item.summary_text.map((s) => (typeof s === 'string' ? s : s?.text || '')).filter(Boolean).join(' ');
    if (joined.trim()) return joined;
  }
  if (Array.isArray(item.summary)) {
    const joined = item.summary.map((s) => (typeof s === 'string' ? s : s?.text || '')).filter(Boolean).join(' ');
    if (joined.trim()) return joined;
  }
  if (typeof item.content === 'string' && item.content.trim()) return item.content;
  if (Array.isArray(item.content)) {
    const joined = item.content.map((c) => (typeof c === 'string' ? c : c?.text || '')).filter(Boolean).join(' ');
    if (joined.trim()) return joined;
  }
  return '';
}

function spawnCodexReview(launch, { cwd, input, timeoutMs, stallTimeoutMs = 0, model, heartbeatMs, quiet, accel, budget = null, coverageReviewed = undefined, coverageTotal = undefined, deferredCount = undefined }) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stalled = false;
    let sawTerminal = false;
    let sawJson = false;
    let finalResponse = null;
    let finalError = '';
    const agentMessages = [];
    let rawFallback = '';
    let stderr = '';
    let lineBuf = '';
    let hardTimer = null;
    let resultKillTimer = null;
    let heartbeatTimer = null;
    const startTime = Date.now();
    let itemCount = 0;
    const activeToolSigs = new Map();
    const endAllActiveToolSigs = () => {
      for (const sig of activeToolSigs.values()) {
        try { progressTracker.toolEnd(sig); } catch {}
      }
      activeToolSigs.clear();
    };
    let totalThinkingChars = 0;
    let lastActivity = 'initializing';
    let lastThinkEmitAt = 0;
    let thinkBuf = '';
    let emittedTurnStarted = false;
    const seenReasoningLenById = new Map();

    const emitProgress = (msg) => {
      if (quiet) return;
      try { process.stderr.write(`[Review Gate] ${msg}\n`); } catch {}
    };

    const flushThinking = (minLen = 4) => {
      const clean = thinkBuf.replace(/\s+/g, ' ').trim();
      if (clean.length < minLen) return;
      thinkBuf = '';
      lastThinkEmitAt = Date.now();
      emitProgress(`[${formatElapsed(lastThinkEmitAt - startTime)}] Thinking: ${clean.length > 200 ? `${clean.slice(0, 197)}...` : clean}`);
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

    const handleReasoning = (id, rawText, isCompleted) => {
      const text = String(rawText || '');
      if (!text.trim()) return;
      let delta = text;
      if (id) {
        const prevLen = seenReasoningLenById.get(id) || 0;
        if (text.length <= prevLen) {
          if (isCompleted) flushThinking(4);
          return;
        }
        delta = text.slice(prevLen);
        seenReasoningLenById.set(id, text.length);
      }
      totalThinkingChars += delta.length;
      try { progressTracker.note({ kind: 'thinking', thinkingChars: totalThinkingChars, lastActivity: 'thinking' }); } catch {}
      pushThinking(delta);
      if (isCompleted) flushThinking(4);
    };

    const stallInfo = stallTimeoutMs > 0 ? `, stall: ${Math.round(stallTimeoutMs / 1000)}s` : '';
    emitProgress(`Starting Codex read-only review (model: ${model}, sandbox: read-only, timeout: ${Math.round(timeoutMs / 1000)}s${stallInfo})...`);

    const child = spawn(launch.cmd, launch.args, {
      cwd,
      env: {
        ...process.env,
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

    const progressTracker = accel.createProgressTracker({
      runner: 'codex',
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
      runner: 'codex',
      timeoutMs,
      thresholdPct: budget?.warningThresholdPct ?? accel.resolveWarningThresholdPct(),
      pid: child.pid || 0,
      model,
      backend: 'cli',
      phase: 'cli-pass',
      coverageReviewed,
      coverageTotal,
      deferredCount,
      quiet
    });

    if (heartbeatMs > 0) {
      heartbeatTimer = setInterval(() => {
        const thinkSuffix = totalThinkingChars > 0 ? `, thinking: ${totalThinkingChars} chars` : '';
        emitProgress(`[${formatElapsed(Date.now() - startTime)}] Still reviewing (model: ${model}, items: ${itemCount}${thinkSuffix}, last: ${lastActivity})...`);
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
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      flushThinking(4);
      const elapsed = formatElapsed(Date.now() - startTime);
      const thinkSuffix = totalThinkingChars > 0 ? `, thinking: ${totalThinkingChars} chars` : '';
      emitProgress(
        stalled
          ? `[${elapsed}] Stalled (no progress for ${Math.round(stallTimeoutMs / 1000)}s; items: ${itemCount}${thinkSuffix})`
          : (timedOut
            ? `[${elapsed}] Timed out after ${Math.round(timeoutMs / 1000)}s (items: ${itemCount}${thinkSuffix})`
            : `[${elapsed}] Done (items: ${itemCount}${thinkSuffix})`)
      );
      const lastMsg = agentMessages.length > 0 ? agentMessages[agentMessages.length - 1] : '';
      const parsedText = sawJson
        ? (finalResponse && finalResponse.trim() ? finalResponse : lastMsg)
        : rawFallback;
      resolve({ status, parsedText, parsedError: finalError, stdout: sawJson ? '' : rawFallback, stderr, error, timedOut, stalled, threadId });
    };

    let threadId = '';
    const inspectLine = (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      try {
        const obj = JSON.parse(trimmed);
        if (!obj || typeof obj !== 'object') return;
        sawJson = true;
        if (obj.type === 'thread.started' || obj.type === 'session.created') {
          try { progressTracker.markReady?.(); } catch {}
        }
        if (!threadId && typeof obj.thread_id === 'string' && obj.thread_id.trim()) {
          threadId = obj.thread_id.trim();
        }
        if (obj.type === 'event_msg' && obj.payload?.type === 'agent_reasoning') {
          const rText = extractCodexReasoningText(obj.payload);
          if (rText) handleReasoning(obj.payload.id || '', rText, true);
          return;
        }
        const item = obj.item
          || (obj.type === 'event_msg' ? obj.payload?.item : null)
          || (obj.type === 'response_item' && String(obj.payload?.type || '').toLowerCase() === 'reasoning' ? obj.payload : null);
        if (item && typeof item === 'object') {
          const itemType = String(item.type || '').toLowerCase();
          const isCompleted = obj.type === 'item.completed' || obj.payload?.type === 'item_completed' || obj.type === 'response_item';
          if (obj.type === 'item.started') {
            itemCount += 1;
            if (itemType === 'reasoning') {
              endAllActiveToolSigs();
              lastActivity = 'thinking';
              try { progressTracker.note({ kind: 'step', lastActivity }); } catch {}
            } else {
              const displayLabel = item.command || item.path || item.tool || item.name || item.type || 'step';
              lastActivity = `${item.type || 'item'} ${String(displayLabel).replace(/\s+/g, ' ').trim().slice(0, 72)}`;
              const sigParts = [
                item.command, item.path, item.tool, item.name, item.query, item.pattern, item.type,
                item.offset, item.start_line, item.startLine, item.line, item.limit
              ]
                .filter((v) => v !== undefined && v !== null && v !== '')
                .map((v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : JSON.stringify(v)));
              for (const [k, v] of Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) {
                if (/^(?:id|item_id|call_id|status|exit_?code|aggregated_output|content|text|body|patch|raw|output)$/i.test(k) || v === undefined || v === null || v === '') continue;
                const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : JSON.stringify(v);
                if (!s) continue;
                sigParts.push(`${k}=${s.slice(0, 120)}`);
                if (sigParts.join('|').length > 280) break;
              }
              const sig = `${item.type || 'item'}:${sigParts.join('|')}`;
              const itemKey = String(item.id || item.item_id || item.call_id || sig).slice(0, 160);
              if (itemType === 'agent_message') {
                endAllActiveToolSigs();
              } else {
                if (activeToolSigs.has(itemKey)) {
                  try { progressTracker.toolEnd(activeToolSigs.get(itemKey)); } catch {}
                }
                activeToolSigs.set(itemKey, sig);
                try { progressTracker.toolStart(sig, { reads: itemCount, lastActivity }); } catch {}
              }
              if (itemType !== 'agent_message') {
                flushThinking(4);
                emitProgress(`[${formatElapsed(Date.now() - startTime)}] ${lastActivity}`);
              }
            }
          }
          if (isCompleted && itemType !== 'reasoning' && itemType !== 'agent_message') {
            const completedKey = String(item.id || item.item_id || item.call_id || '').slice(0, 160);
            if (completedKey && activeToolSigs.has(completedKey)) {
              try { progressTracker.toolEnd(activeToolSigs.get(completedKey)); } catch {}
              activeToolSigs.delete(completedKey);
            } else if (!completedKey && activeToolSigs.size === 1) {
              endAllActiveToolSigs();
            }
          }
          if (itemType === 'reasoning') {
            const rText = extractCodexReasoningText(item);
            if (rText) handleReasoning(item.id || '', rText, isCompleted);
          } else if (itemType === 'agent_message' && isCompleted && typeof item.text === 'string' && item.text.trim()) {
            flushThinking(4);
            agentMessages.push(item.text);
            lastActivity = 'review message';
            try { progressTracker.note({ kind: 'text', lastActivity }); } catch {}
          }
        } else if (obj.type === 'turn.started') {
          lastActivity = 'analyzing / thinking';
          try { progressTracker.markReady?.(); } catch {}
          try { progressTracker.note({ kind: 'step', lastActivity }); } catch {}
          if (!emittedTurnStarted) {
            emittedTurnStarted = true;
            emitProgress(`[${formatElapsed(Date.now() - startTime)}] Turn started — model is analyzing...`);
          }
        } else if (obj.type === 'turn.completed') {
          finalError = '';
          if (typeof obj.last_assistant_message === 'string' && obj.last_assistant_message.trim()) {
            finalResponse = obj.last_assistant_message;
          }
          sawTerminal = true;
          try { progressTracker.stop(); warningWatcher.stop(); } catch {}
          if (!resultKillTimer) {
            resultKillTimer = setTimeout(() => { killProcessTree(child.pid); finish(0); }, 1500);
            resultKillTimer.unref();
          }
        } else if (obj.type === 'turn.failed') {
          const errText = accel.formatStreamError([obj.error, obj.message], {
            envelopes: [obj],
            fallback: finalError ? '' : 'codex turn failed'
          });
          finalError = accel.appendStreamError(finalError, errText, { priority: true });
          sawTerminal = true;
          try { progressTracker.stop(); warningWatcher.stop(); } catch {}
          if (!resultKillTimer) {
            resultKillTimer = setTimeout(() => { killProcessTree(child.pid); finish(0); }, 1500);
            resultKillTimer.unref();
          }
        } else if (obj.type === 'error' || (!obj.type && obj.error)) {
          const errText = accel.formatStreamError([obj.error, obj.message], {
            envelopes: [obj],
            fallback: finalError ? '' : 'codex stream notice'
          });
          finalError = accel.appendStreamError(finalError, errText, { priority: false });
          lastActivity = 'reconnecting/error';
          emitProgress(`[${formatElapsed(Date.now() - startTime)}] Notice: ${errText.slice(0, 120)}`);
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
      accel.recordWatchdogTimeout('codex', {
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
  const cfg = loadConfig();
  const accel = await getAccel();
  let candidateModels = [];
  let modelPlan = { candidates: [], skipped: [], allBlocked: false, activeCooldowns: {} };
  if (opts.hasModelFlag) {
    const explicit = (opts.model || '').trim();
    if (!isValidConfiguredModel(explicit)) {
      process.stderr.write(`[Review Gate] Invalid model for --run: "${explicit}"\n`);
      process.exitCode = 2;
      return;
    }
    candidateModels = [explicit];
    modelPlan = accel.planModelCandidates([explicit], 'codex', { explicitModel: explicit });
  } else {
    const configModels = getConfigModels(cfg).filter((m) => isValidConfiguredModel(m));
    if (configModels.length === 0) {
      process.stderr.write(`[Review Gate] Invalid model for --run: "${cfg.model || ''}"\n`);
      process.exitCode = 2;
      return;
    }
    modelPlan = accel.planModelCandidates(configModels, 'codex');
    candidateModels = modelPlan.candidates;
  }
  const rawModel = candidateModels[0];
  const modelSpecMod = await getBackends();
  const backendsMod = process.env.REVIEW_GATE_WORKER !== '1' ? modelSpecMod : null;
  const backendCfg = backendsMod ? backendsMod.resolveBackendsConfig(cfg) : null;
  const candidateSpecs = candidateModels.map((m) => modelSpecMod.parseAgentModelSpec(m, 'codex'));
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
  const scopeKey = accel.normalizeScopeKey(effectiveFiles, effectiveCwd);
  const parentSessionId = String(opts.sessionId || packetData?.sessionId || deriveSessionIdFromTranscript(effectiveTranscript) || 'default').trim() || 'default';
  const ckptRunner = parentSessionId !== 'default' ? `codex:${parentSessionId}` : 'codex';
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
  const mcpDisableArgs = accel.getCodexDisableMcpArgs(effMcp);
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
    process.stdout.write(`${JSON.stringify({
      model: rawModel,
      models: candidateModels,
      skippedModels: modelPlan.skipped,
      cooldownMinutes: cfg.cooldownMinutes,
      parallel: cfg.parallel,
      mcp: { mode: effMcp.mode, allowServers: effMcp.allowServers, denyServers: effMcp.denyServers },
      sessionPersistence: effSessionPersistence,
      sandbox: 'read-only',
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
        mcpDisableArgsCount: mcpDisableArgs.length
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

  const codexBin = process.env.REVIEW_GATE_CODEX_BIN || 'codex';
  const target = resolveCliBinary(codexBin);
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

  const isCodexResultFailed = (r) => Boolean(
    !r || r.timedOut || r.error || r.status !== 0 || r.parsedError || !r.parsedText || !r.parsedText.trim()
  );

  const overallDeadline = runStartedAt + budgetCfg.executionDeadlineMs;
  const minFallbackBudgetMs = Math.min(5_000, Math.max(500, Math.floor(timeoutMs / 4)));
  const warmReuseEnabled = Boolean(cfg.sessionReuse && cfg.sessionReuse.enabled !== false);
  const warmIdleMinutes = Math.max(1, Number(cfg.sessionReuse?.idleTimeoutMinutes) || 20);
  let totalAttempts = 0;
  let activeModel = candidateModels[0];
  let res = null;
  let emptyOutput = true;
  let failed = true;

  for (const routeBackend of routeBackends) {
    let backendUnavailable = false;
    let finalSuccess = false;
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
      const spec = modelSpecMod.parseAgentModelSpec(rawCandidateModel, 'codex');
      activeModel = rawCandidateModel;
      totalAttempts += 1;

      if (routeBackend !== 'cli' && backendsMod) {
        const chainRes = await backendsMod.runBackendChain({
          config: { ...cfg, backends: [routeBackend] },
          targetAgent: spec.targetAgent,
          isCrossAgent: spec.isCrossAgent,
          model: spec.model,
          effort: spec.effort || '',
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
          mcpPolicy: effMcp,
          quiet,
          runner: 'codex'
        });
        if (chainRes.handled && String(chainRes.text || '').trim()) {
          const outText = String(chainRes.text).trim();
          const verdict = summarizeReviewVerdict(outText);
          accel.clearModelCooldown('codex', activeModel);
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
          res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: reasonDetail, error: null, timedOut: false, stalled: false };
          failed = true;
          emptyOutput = true;
          if (cfg.cooldownMinutes > 0) {
            accel.markModelCooldown('codex', activeModel, { reason: 'quota', detail: reasonDetail, cooldownMinutes: cfg.cooldownMinutes });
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
          res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: reasonDetail, error: null, timedOut: Boolean(chainRes.timedOut), stalled: Boolean(chainRes.stalled) };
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
          res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: `Backend ${routeBackend} unavailable (${detail})`, error: null, timedOut: false, stalled: false };
          failed = true;
          emptyOutput = true;
          backendUnavailable = true;
          if (!quiet) process.stderr.write(`[Review Gate] Backend ${routeBackend} unavailable (${detail}); falling back to next backend...\n`);
          break;
        }
        const isTimedOut = Boolean(chainRes.timedOut) || (overallDeadline - Date.now() <= 0);
        res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: `Review failed for ${activeModel} via ${routeBackend} (${detail})`, error: null, timedOut: isTimedOut, stalled: false };
        failed = true;
        emptyOutput = true;
        const cls = accel.classifyModelFailure(res);
        if (cls.shouldCooldown && cfg.cooldownMinutes > 0) {
          accel.markModelCooldown('codex', activeModel, { reason: cls.reason, detail: cls.detail, cooldownMinutes: cfg.cooldownMinutes });
        }
        if (!quiet) {
          const nextModel = candIdx + 1 < candidateModels.length ? candidateModels[candIdx + 1] : '';
          process.stderr.write(`[Review Gate] Model ${activeModel} failed via ${routeBackend} (${detail})${nextModel ? `; trying ${nextModel} on same backend...` : ''}\n`);
        }
        if (overallDeadline - Date.now() <= minFallbackBudgetMs) break;
        continue;
      }
      if (spec.isCrossAgent) {
        res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: `Cross-agent model ${activeModel} cannot run via CLI backend`, error: null, timedOut: false, stalled: false };
        failed = true;
        emptyOutput = true;
        if (!quiet) process.stderr.write(`[Review Gate] Model ${activeModel} skipped on CLI backend (cross-agent)\n`);
        continue;
      }
      const warmKey = accel.buildWarmSessionKey({
        cwd: effectiveCwd,
        parentSessionId,
        model: activeModel,
        effort: spec.effort || '',
        agentName: 'codex'
      });
      const warmEntry = warmReuseEnabled ? accel.getWarmSession('codex', warmKey, { idleTimeoutMinutes: warmIdleMinutes }) : null;
      const warmResumeId = String(warmEntry?.sessionId || '');

      const runSingleCodexPass = async (passPrompt, { resumeId = '', passPatchPath = changes.patchPath, passExtraReadDirs = changes.extraReadDirs, timeoutOverrideMs = 0 } = {}) => {
        let effectiveTimeoutMs = timeoutOverrideMs > 0 ? timeoutOverrideMs : passTimeoutMs;
        let effectiveStallTimeoutMs = timeoutOverrideMs > 0 ? (budgetCfg.stallTimeoutMs > 0 ? Math.min(budgetCfg.stallTimeoutMs, effectiveTimeoutMs) : 0) : passStallTimeoutMs;
        const execPass = async (tid) => {
          let codexArgs;
          if (tid) {
            codexArgs = [
              'exec', 'resume', tid,
              '--json',
              '--skip-git-repo-check',
              '-c', 'sandbox_mode="read-only"',
              '-c', 'approval_policy="never"',
              ...mcpDisableArgs
            ];
            if (passPatchPath || (passExtraReadDirs && passExtraReadDirs.length > 0)) {
              codexArgs.push('-c', 'sandbox_permissions=["disk-full-read-access"]');
            }
            const cliModel = String(spec.model || '').trim();
            if (cliModel && cliModel.toLowerCase() !== 'inherit') codexArgs.push('--model', cliModel);
            if (spec.effort) codexArgs.push('-c', `model_reasoning_effort="${spec.effort}"`);
            codexArgs.push('-');
          } else {
            codexArgs = [
              'exec',
              '--sandbox', 'read-only',
              ...((!warmReuseEnabled && effSessionPersistence !== 'keep' && !(wantContinue && useCache && !shardPlan.enabled)) ? ['--ephemeral'] : []),
              '--json',
              '--skip-git-repo-check',
              '-c', 'approval_policy="never"',
              '-C', path.resolve(effectiveCwd),
              ...mcpDisableArgs
            ];
            if (passPatchPath || (passExtraReadDirs && passExtraReadDirs.length > 0)) {
              codexArgs.push('-c', 'sandbox_permissions=["disk-full-read-access"]');
            }
            const cliModel = String(spec.model || '').trim();
            if (cliModel && cliModel.toLowerCase() !== 'inherit') codexArgs.push('--model', cliModel);
            if (spec.effort) codexArgs.push('-c', `model_reasoning_effort="${spec.effort}"`);
            codexArgs.push('-');
          }
          return spawnCodexReview(buildCliLaunch(target, codexArgs), {
            cwd: effectiveCwd,
            input: passPrompt,
            timeoutMs: effectiveTimeoutMs,
            stallTimeoutMs: effectiveStallTimeoutMs,
            model: activeModel,
            heartbeatMs: resolveHeartbeatMs(),
            quiet,
            accel,
            budget: budgetCfg,
            coverageReviewed: Array.isArray(shardPlan.reviewedFiles) ? shardPlan.reviewedFiles.length : changes.changedFiles.length,
            coverageTotal: Number(shardPlan.totalFiles) || changes.changedFiles.length,
            deferredCount: Array.isArray(shardPlan.deferredFiles) ? shardPlan.deferredFiles.length : 0
          });
        };
        let passRes = await execPass(resumeId);
        if (resumeId && isCodexResultFailed(passRes)) {
          if (!quiet) process.stderr.write('[Review Gate] Codex session --continue failed; falling back to fresh review...\n');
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
                ? {
                    partial: true,
                    reviewedFiles: shardPlan.reviewedFiles || shard.files,
                    deferredFiles: shardPlan.deferredFiles,
                    totalFiles: shardPlan.totalFiles || changes.changedFiles.length
                  }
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
            const r = await runSingleCodexPass(shardPrompt, {
              passPatchPath: shardChanges.patchPath,
              passExtraReadDirs: shardChanges.extraReadDirs,
              timeoutOverrideMs: shardTimeoutMs
            });
            shardOutputs[shardIdx] = {
              id: shard.id,
              label: shard.label,
              files: shard.files,
              failed: isCodexResultFailed(r),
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
            synthRes = await runSingleCodexPass(synthPrompt, {
              passPatchPath: null,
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
        const synthFailed = synthRes ? isCodexResultFailed(synthRes) : false;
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
          threadId: ''
        };
      } else {
        res = await runSingleCodexPass(prompt, { resumeId: warmResumeId || (totalAttempts === 1 ? prevSessionId : '') });
      }
      emptyOutput = !res.parsedText || !res.parsedText.trim();
      failed = res.timedOut || Boolean(res.error) || res.status !== 0 || Boolean(res.parsedError) || emptyOutput;
      if (!failed) {
        accel.clearModelCooldown('codex', activeModel);
        if (!shardPlan.enabled && warmReuseEnabled && res.threadId) {
          accel.saveWarmSession('codex', warmKey, { sessionId: res.threadId, model: activeModel, effort: spec.effort || '', idleTimeoutMinutes: warmIdleMinutes });
        }
        finalSuccess = true;
        break;
      }
      const cls = Array.isArray(res.failedPasses) && res.failedPasses.length > 0
        ? accel.classifyModelFailures(res.failedPasses)
        : accel.classifyModelFailure(res);
      const locked = cls.shouldCooldown && cfg.cooldownMinutes > 0;
      if (locked) {
        accel.markModelCooldown('codex', activeModel, {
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
    const hasUnreadableSnapshot = changes.unreadableFiles?.length > 0 || Object.values(currentSnapshots || {}).some((s) => s?.unreadable);
    if (useCache && !hasUnreadableSnapshot) {
      accel.saveCheckpoint(ckptPath, {
        status: failed ? 'error' : 'done',
        headCommit: changes.headCommit,
        model: activeModel,
        round: incrementalPlan.round,
        verdict,
        findings: failed ? '' : String(res.parsedText || '').slice(0, 12_000),
        sessionId: (!failed && (wantContinue || effSessionPersistence === 'keep' || warmReuseEnabled)) ? (res.threadId || '') : '',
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
      durationSec: Math.round((Date.now() - runStartedAt) / 1000),
      status: failed ? 'error' : 'done',
      verdict,
      text: !emptyOutput ? res.parsedText : fallbackErrText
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
      process.stderr.write(`[Review Gate] Failed to launch ${codexBin}: ${res.error.message}\n`);
      process.exitCode = 1;
      return;
    }
    if (emptyOutput && res.status === 0 && !res.parsedError) {
      process.stderr.write('[Review Gate] Reviewer returned empty output\n');
    }
    process.exitCode = res.status !== 0 ? (res.status ?? 1) : ((res.parsedError || emptyOutput) ? 1 : 0);
  }
  } finally {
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

const SAFE_SED_LINE_RANGE_RE = /^\s*\d+(?:\s*,\s*(?:\d+|\$))?\s*p(?:\s*;\s*\d+\s*q)?\s*$/;

function isSafeSedCommand(args) {
  const scripts = [];
  let explicitScripts = false;
  let endOfOpts = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!endOfOpts && a === '--') {
      endOfOpts = true;
      continue;
    }
    if (!endOfOpts && a.startsWith('-') && a.length > 1) {
      if (a === '-e' || a === '--expression') {
        if (i + 1 >= args.length) return false;
        explicitScripts = true;
        scripts.push(args[++i]);
        continue;
      }
      if (a.startsWith('--expression=')) {
        explicitScripts = true;
        scripts.push(a.slice('--expression='.length));
        continue;
      }
      if (/^-(?!-)[nu]+e$/.test(a)) {
        if (i + 1 >= args.length) return false;
        explicitScripts = true;
        scripts.push(args[++i]);
        continue;
      }
      if (/^-(?!-)[nu]+$/.test(a) || a === '--quiet' || a === '--silent' || a === '--unbuffered') {
        continue;
      }
      return false;
    }
    if (!explicitScripts && scripts.length === 0) {
      scripts.push(a);
    }
  }
  return scripts.length > 0 && scripts.every((s) => SAFE_SED_LINE_RANGE_RE.test(s));
}

function isSafeUniqCommand(args) {
  let positional = 0;
  let endOfOpts = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!endOfOpts && a === '--') {
      endOfOpts = true;
      continue;
    }
    if (!endOfOpts && a.startsWith('-') && a.length > 1) {
      if (a === '-f' || a === '-s' || a === '-w' || a === '--skip-fields' || a === '--skip-chars' || a === '--check-chars') {
        if (i + 1 >= args.length) return false;
        i += 1;
      }
      continue;
    }
    positional += 1;
    if (positional > 1) return false;
  }
  return true;
}

function isSafeGitCommand(args) {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '--') { i += 1; break; }
    if (a === '-C' || a === '--git-dir' || a === '--work-tree') {
      if (i + 1 >= args.length) return false;
      i += 2;
      continue;
    }
    if (a.startsWith('--git-dir=') || a.startsWith('--work-tree=') || a === '--no-pager' || a === '--no-optional-locks' || a === '--literal-pathspecs') {
      i += 1;
      continue;
    }
    if (a === '-c' || a.startsWith('--config-env') || a.startsWith('--exec-path') || a.startsWith('--upload-pack') || a.startsWith('--receive-pack')) {
      return false;
    }
    if (a.startsWith('-')) return false;
    break;
  }
  if (i >= args.length) return false;
  const sub = args[i].toLowerCase();
  const rest = args.slice(i + 1);
  if (rest.some((a) =>
    /^--(?:out|ext(?!ended)|op|edit)/i.test(a)
  )) {
    return false;
  }
  if (sub === 'grep') {
    if (rest.some((a) => a === '-O' || /^-(?!-)[A-Za-z0-9]*O/.test(a))) return false;
    return true;
  }
  if (GIT_READONLY_SUBCMDS.has(sub)) return true;
  if (sub === 'branch') {
    let hasListFlag = false;
    let positional = 0;
    let skipVal = false;
    let skipValOptional = false;
    let endOfOpts = false;
    for (const a of rest) {
      if (skipVal) {
        const wasOptional = skipValOptional;
        skipVal = false;
        skipValOptional = false;
        if (!wasOptional || !a.startsWith('-')) continue;
      }
      if (!endOfOpts && a === '--') { endOfOpts = true; continue; }
      if (endOfOpts) { positional += 1; continue; }
      const lower = a.toLowerCase();
      if (
        GIT_BRANCH_MUTATING_FLAGS.has(lower) ||
        /^-(?!-)[A-Za-z0-9]*[dmcfut]/i.test(a) ||
        /^--(?:d|mo|cop|forc|se|u|e|cr|t)/i.test(lower) ||
        /^--no-(?:l|sh)/i.test(lower)
      ) {
        return false;
      }
      if (lower === '--contains' || lower === '--no-contains' || lower === '--merged' || lower === '--no-merged') {
        hasListFlag = true;
        skipVal = true;
        skipValOptional = true;
        continue;
      }
      if (lower === '--points-at') {
        skipVal = true;
        skipValOptional = true;
        continue;
      }
      if (lower === '--sort' || lower === '--format') {
        skipVal = true;
        skipValOptional = false;
        continue;
      }
      if (lower === '-l' || lower === '--list' || lower === '--show-current' || lower.startsWith('--contains=') || lower.startsWith('--no-contains=') || lower.startsWith('--merged=') || lower.startsWith('--no-merged=')) {
        hasListFlag = true;
        continue;
      }
      if (lower.startsWith('--points-at=') || lower.startsWith('--sort=') || lower.startsWith('--format=')) {
        continue;
      }
      if (!a.startsWith('-')) positional += 1;
    }
    return hasListFlag || positional === 0;
  }
  if (sub === 'tag') {
    let hasReadFlag = false;
    let positional = 0;
    let skipVal = false;
    let skipValOptional = false;
    let endOfOpts = false;
    for (const a of rest) {
      if (skipVal) {
        const wasOptional = skipValOptional;
        skipVal = false;
        skipValOptional = false;
        if (!wasOptional || !a.startsWith('-')) continue;
      }
      if (!endOfOpts && a === '--') { endOfOpts = true; continue; }
      if (endOfOpts) { positional += 1; continue; }
      const lower = a.toLowerCase();
      if (
        GIT_TAG_MUTATING_FLAGS.has(lower) ||
        /^-(?!-)[A-Za-z0-9]*[dasufme]/i.test(a) ||
        /^--(?:a|d|e|fi|forc|lo|mes|si|cl|cr)/i.test(lower) ||
        /^--no-(?:l|v)/i.test(lower)
      ) {
        return false;
      }
      if (lower === '--contains' || lower === '--no-contains' || lower === '--merged' || lower === '--no-merged' || lower === '--points-at' || lower === '-n') {
        hasReadFlag = true;
        skipVal = true;
        skipValOptional = true;
        continue;
      }
      if (lower === '--sort' || lower === '--format') {
        skipVal = true;
        skipValOptional = false;
        continue;
      }
      if (
        lower === '-l' ||
        lower === '--list' ||
        lower === '-v' ||
        lower === '--verify' ||
        /^-n\d+$/i.test(lower) ||
        lower.startsWith('--contains=') ||
        lower.startsWith('--no-contains=') ||
        lower.startsWith('--merged=') ||
        lower.startsWith('--no-merged=') ||
        lower.startsWith('--points-at=')
      ) {
        hasReadFlag = true;
        continue;
      }
      if (lower.startsWith('--sort=') || lower.startsWith('--format=')) {
        continue;
      }
      if (!a.startsWith('-')) positional += 1;
    }
    return hasReadFlag || positional === 0;
  }
  return false;
}

function isEscapedFlagToken(tok) {
  const head = String(tok || '').split('=')[0];
  return /^(?:\\|`)+-/.test(head) || (/^-/.test(head) && /[\\`]/.test(head));
}

function isSafeSortCommand(args, rawExe = '') {
  const allowSlashOutput = process.platform === 'win32' || String(rawExe || '').toLowerCase().endsWith('.exe');
  let endOfOpts = false;
  for (const a of args) {
    if (allowSlashOutput && /^\/o/i.test(a)) {
      return false;
    }
    if (!endOfOpts && a === '--') {
      endOfOpts = true;
      continue;
    }
    if (endOfOpts) continue;
    if (a === '-o' || /^-(?!-)[A-Za-z0-9]*o/.test(a) || /^--(?:o|co|fil)/i.test(a)) {
      return false;
    }
  }
  return true;
}

function isSafeBatCommand(args) {
  let endOfOpts = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!endOfOpts && a === '--') {
      endOfOpts = true;
      continue;
    }
    if (!endOfOpts && a.startsWith('-') && a.length > 1) {
      const lower = a.toLowerCase();
      if (
        lower === '--pager' || lower.startsWith('--pager=') ||
        lower === '--config-file' || lower.startsWith('--config-file=') ||
        lower === '--lessopen' || lower.startsWith('--lessopen=')
      ) {
        return false;
      }
      continue;
    }
    if (!endOfOpts && stripIdentEscapes(a).toLowerCase() === 'cache') {
      return false;
    }
  }
  return true;
}

function isReadOnlyStatement(stmt, depth) {
  let idx = 0;
  while (idx < stmt.length) {
    const tok = stmt[idx];
    if (tok.hasSubexpr) return false;
    if (!tok.startsQuoted && (tok.text === 'command' || SAFE_READONLY_ENV_PREFIX_RE.test(tok.text))) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= stmt.length) return false;
  for (let j = idx; j < stmt.length; j++) {
    if (stmt[j].hasSubexpr) return false;
    if (!stmt[j].startsQuoted && /^(?:Invoke-Expression|iex|Start-Process|Invoke-Command|Set-Content|Out-File|Add-Content|New-Item|Remove-Item|Copy-Item|Move-Item|Rename-Item|Clear-Content|Set-Item|Tee-Object|Set-Variable)$/i.test(stmt[j].text)) {
      return false;
    }
    if (!stmt[j].startsQuoted && /\bSetEnvironmentVariable\b/i.test(stmt[j].text)) return false;
  }

  if (!isTrustedReadOnlyExePath(stmt[idx].text)) return false;
  const rawExe = stmt[idx].text.split(/[/\\]/).pop().toLowerCase();
  const exe = rawExe === 'where.exe' ? 'where.exe' : rawExe.replace(/\.exe$/, '');
  const args = stmt.slice(idx + 1).map((t) => t.text);

  if (SHELL_WRAPPERS.has(rawExe) || SHELL_WRAPPERS.has(exe)) {
    let scriptIdx = -1;
    for (let k = 0; k < args.length; k++) {
      const a = args[k].toLowerCase();
      if (a === '-c' || a === '-lc' || a === '-command') {
        scriptIdx = k + 1;
        break;
      }
      if (a === '-noprofile' || a === '-noninteractive' || a === '-l') continue;
      if (a === '-executionpolicy' && k + 1 < args.length) { k += 1; continue; }
      return false;
    }
    if (scriptIdx === -1 || scriptIdx !== args.length - 1) return false;
    const innerToolMode = (exe === 'pwsh' || exe === 'powershell') ? 'powershell' : 'bash';
    return isReadOnlyShellCommand(args[scriptIdx], depth + 1, innerToolMode);
  }

  if (READONLY_SHELL_CMDS.has(rawExe) || READONLY_SHELL_CMDS.has(exe)) return true;
  if (args.some((a) => isEscapedFlagToken(a))) return false;
  if (exe === 'rg') return !args.some((a) => a === '--pre' || a.startsWith('--pre='));
  if (exe === 'fd') return !args.some((a) => a === '--exec' || a.startsWith('--exec=') || a === '--exec-batch' || a.startsWith('--exec-batch=') || /^-(?!-)[A-Za-z0-9]*[xX]/.test(a));
  if (exe === 'tree') return !args.some((a) => a === '--output' || a.startsWith('--output=') || /^-(?!-)[A-Za-z0-9]*o/.test(a));
  if (exe === 'bat') return isSafeBatCommand(args);
  if (exe === 'uniq') return isSafeUniqCommand(args);
  if (exe === 'sort') return isSafeSortCommand(args, rawExe);
  if (exe === 'sed') return isSafeSedCommand(args);
  if (exe === 'find') return !args.some((a) => FIND_UNSAFE_FLAGS.has(a.toLowerCase()) || a.toLowerCase().startsWith('-fprint'));
  if (exe === 'git') return isSafeGitCommand(args);
  return false;
}

function isReadOnlyShellCommand(rawCmd, depth = 0, toolName = '') {
  if (depth > 2) return false;
  if (Array.isArray(rawCmd)) {
    if (rawCmd.length === 0 || rawCmd.some((x) => typeof x !== 'string')) return false;
    const tokens = rawCmd.map((text, i) => ({ text, startsQuoted: i > 0, hasSubexpr: false }));
    return isReadOnlyStatement(tokens, depth);
  }
  if (typeof rawCmd !== 'string') return false;
  const cmd = rawCmd.trim();
  if (!cmd || cmd.includes('\0')) return false;
  const normTool = String(toolName || '').trim().toLowerCase();
  const modes = (normTool === 'bash' || normTool === 'sh' || normTool === 'zsh')
    ? ['posix']
    : ((normTool === 'powershell' || normTool === 'pwsh') ? ['powershell'] : ['posix', 'powershell']);
  for (const mode of modes) {
    const stmts = splitShellStatements(cmd, mode, true, true);
    if (stmts.length === 0 || !stmts.every((stmt) => isReadOnlyStatement(stmt, depth))) {
      return false;
    }
  }
  return true;
}

function computeLiveWorkspaceKey(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return '';
  const resolved = realPathOrResolve(dirPath);
  const norm = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 12);
}

const WIN_TRASH_FILE_PS = [
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  'foreach ($p in @($env:REVIEW_GATE_TRASH_PATHS | ConvertFrom-Json)) {',
  '  if ($p) { try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin) } catch {} }',
  '}'
].join('; ');

function trashFilesSafe(filePaths) {
  const existing = (Array.isArray(filePaths) ? filePaths : []).filter((p) => {
    if (!p) return false;
    try { return fs.lstatSync(p).isFile(); } catch { return false; }
  });
  if (existing.length === 0) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_TRASH_FILE_PS], {
        encoding: 'utf8',
        timeout: 15_000,
        env: { ...process.env, REVIEW_GATE_TRASH_PATHS: JSON.stringify(existing) },
        stdio: ['ignore', 'ignore', 'ignore'],
        windowsHide: true
      });
    } catch {}
    return;
  }
  if (process.platform === 'darwin') {
    const trashDir = path.join(os.homedir(), '.Trash');
    try { fs.mkdirSync(trashDir, { recursive: true }); } catch {}
    for (const fp of existing) {
      try { fs.renameSync(fp, path.join(trashDir, `${path.basename(fp)}.${Date.now()}`)); } catch {}
    }
    return;
  }
  for (const [cmd, args] of [['gio', ['trash', ...existing]], ['trash-put', existing]]) {
    try {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'ignore', 'ignore'] });
      if (r.status === 0) return;
    } catch {}
  }
  const xdgTrashFiles = path.join(
    process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
    'Trash',
    'files'
  );
  try { fs.mkdirSync(xdgTrashFiles, { recursive: true }); } catch {}
  for (const fp of existing) {
    try { fs.renameSync(fp, path.join(xdgTrashFiles, `${path.basename(fp)}.${Date.now()}`)); } catch {}
  }
}

function trashFileSafe(filePath) {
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

function writeReportFileAtomic(filePath, body) {
  let existingUnsafe = false;
  try {
    fs.lstatSync(filePath);
    if (!isOwnedRegularFile(filePath)) existingUnsafe = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') existingUnsafe = true;
  }
  if (existingUnsafe) return false;
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch {
    return false;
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
  if (renamed) return true;

  try { fs.writeFileSync(tmpPath, '', { encoding: 'utf8', mode: 0o600 }); } catch {}
  let directOk = false;
  const permanentError = ['EISDIR', 'ENOTDIR', 'EACCES', 'EROFS'].includes(lastRenameErr?.code);
  if (!permanentError && process.platform === 'win32' && (lastRenameErr?.code === 'EPERM' || lastRenameErr?.code === 'EBUSY')) {
    try {
      const st = fs.lstatSync(filePath);
      if (st.isFile()) {
        fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o600 });
        directOk = true;
      }
    } catch (lstatErr) {
      if (lstatErr?.code === 'ENOENT') {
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

function deriveSessionIdFromTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  const base = path.basename(transcriptPath, path.extname(transcriptPath)).trim();
  const uuidMatch = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return uuidMatch ? uuidMatch[1] : '';
}

function resolvePayloadSessionId(payload, transcriptPath = '') {
  const direct = String(
    payload?.session_id || payload?.sessionId || payload?.conversation_id || payload?.conversationId || ''
  ).trim();
  if (direct) return direct;
  return deriveSessionIdFromTranscript(transcriptPath || payload?.transcript_path || payload?.transcriptPath || '');
}

function writePendingReviewReport({ cwd = '', gitRoot = '', sessionId = '', model = '', durationSec = 0, status = 'done', verdict = '', text = '' } = {}) {
  const now = Date.now();
  const rawTrimmed = String(text || '').trim();
  const entry = {
    id: crypto.randomUUID(),
    createdAt: now,
    sessionId: String(sessionId || '').trim(),
    model: model || 'inherit',
    durationSec: Number(durationSec) || 0,
    status: status === 'error' ? 'error' : 'done',
    verdict: String(verdict || '').trim() || 'Done',
    truncated: rawTrimmed.length > MAX_REPORT_TEXT_CHARS,
    text: rawTrimmed.slice(0, MAX_REPORT_TEXT_CHARS)
  };
  const seenKeys = new Set();
  const sidTrim = String(sessionId || '').trim();
  const sidSuffix = sidTrim ? `-${crypto.createHash('sha1').update(sidTrim).digest('hex').slice(0, 12)}` : '';
  for (const dir of [cwd, gitRoot]) {
    const key = computeLiveWorkspaceKey(dir);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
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
    writeReportFileAtomic(reportPath, `${JSON.stringify({ version: 1, reports })}\n`);
  }
}

function consumeRecentPendingReviewReport(dirsInput = [], { sessionId = '', matchText = '' } = {}) {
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
  const sidSuffix = normSession ? `-${crypto.createHash('sha1').update(normSession).digest('hex').slice(0, 12)}` : '';
  for (const dir of dirs) {
    const key = computeLiveWorkspaceKey(dir);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const pathsToRead = sidSuffix
      ? [path.join(os.tmpdir(), `${REPORT_FILE_PREFIX}-${key}${sidSuffix}.json`), path.join(os.tmpdir(), `${REPORT_FILE_PREFIX}-${key}.json`)]
      : [path.join(os.tmpdir(), `${REPORT_FILE_PREFIX}-${key}.json`)];
    for (const reportPath of pathsToRead) {
    candidateFiles.push(reportPath);
    try {
      if (!isOwnedRegularFile(reportPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      const list = Array.isArray(parsed?.reports) ? parsed.reports : (parsed?.report ? [parsed.report] : []);
      for (const r of list) {
        if (!r || r.consumed === true || !Number.isFinite(r.createdAt) || now - r.createdAt > REPORT_TTL_MS) continue;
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
  if (chosen) {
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
          writeReportFileAtomic(reportPath, `${JSON.stringify({ version: 1, reports: list })}\n`);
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
  const agentType = String(toolInput?.agent_type || toolInput?.subagent_type || toolInput?.TypeName || '').trim().toLowerCase();
  if (agentType === 'advisor-readonly') return true;
  if (!READONLY_AGENT_TYPES.has(agentType)) return false;
  const desc = `${String(toolInput?.description || '')}\n${String(toolInput?.prompt || '')}\n${String(toolInput?.message || '')}`;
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

function extractCliCwdFromStatements(stmts, depth = 0) {
  for (const stmt of stmts || []) {
    if (depth < 2) {
      const wrapped = extractShellWrapperScript(stmt, true);
      if (wrapped) {
        const innerCwd = extractCliCwdFromStatements(splitShellStatements(wrapped.script, wrapped.shellMode, true), depth + 1);
        if (innerCwd) return innerCwd;
      }
    }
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
  const toolInput = parseJsonSafe(payload.tool_input ?? payload.toolInput ?? payload.input ?? {});
  const isCliReview = SHELL_TOOLS.has(toolName) && isCliReviewCall({ name: toolName, input: toolInput }, null);
  const isSubagentReview = REVIEW_TOOLS.has(toolName) && isExplicitReviewSubagent(toolInput);
  if (!isCliReview && !isSubagentReview) {
    process.stdout.write('{}\n');
    return;
  }
  const primaryText = extractToolResponseText(payload.tool_response, { includeStderr: !isCliReview })
    || extractToolResponseText(payload.toolResponse, { includeStderr: !isCliReview })
    || extractToolResponseText(payload.output, { includeStderr: !isCliReview });
  const rawCmd = toolInput.command ?? toolInput.CommandLine ?? toolInput.cmd ?? '';
  let cmdCwd = '';
  if (Array.isArray(rawCmd)) {
    const argv = rawCmd.map((x) => String(x || ''));
    for (let i = 0; i < argv.length; i += 1) {
      if (argv[i] === '--cwd' && i + 1 < argv.length) { cmdCwd = argv[i + 1]; break; }
      if (argv[i].startsWith('--cwd=')) { cmdCwd = argv[i].slice('--cwd='.length); break; }
    }
    if (!cmdCwd && argv.length > 0) {
      const stmt = argv.map((text, i) => ({ text, startsQuoted: i > 0, hasSubexpr: false }));
      cmdCwd = extractCliCwdFromStatements([stmt], 0);
    }
  } else {
    const cmdStr = String(rawCmd);
    for (const mode of ['posix', 'powershell']) {
      cmdCwd = extractCliCwdFromStatements(splitShellStatements(cmdStr, mode, true), 0);
      if (cmdCwd) break;
    }
    if (!cmdCwd) {
      const cwdMatch = cmdStr.match(/--cwd(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/);
      cmdCwd = cwdMatch ? (cwdMatch[1] || cwdMatch[2] || cwdMatch[3]) : '';
    }
  }
  const baseCwd = payload.cwd || process.cwd();
  const resolvedCmdCwd = cmdCwd ? path.resolve(baseCwd, cmdCwd) : '';
  const payloadSessionId = resolvePayloadSessionId(payload);
  const pending = isCliReview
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
  // Neutral PreToolUse pass-through is empty stdout + exit 0.
  const envReadOnly = process.env.REVIEW_GATE_READONLY === '1'
    || process.env.REVIEW_GATE_READONLY === 'true'
    || cliOpts.forceReadOnly === true;
  if (!envReadOnly && !/advisor-readonly/i.test(raw)) {
    return;
  }
  let payload = null;
  try { if (raw.trim()) payload = JSON.parse(raw); } catch { payload = null; }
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
  if (toolName && SHELL_TOOL_NAMES_LOWER.has(toolName)) {
    const rawInput = payload?.tool_input ?? payload?.toolCall?.arguments ?? payload?.toolCall?.args ?? payload?.input ?? {};
    const input = parseJsonSafe(rawInput);
    const cmd = input?.command ?? input?.cmd ?? input?.CommandLine ?? input?.raw;
    if (isReadOnlyShellCommand(cmd, 0, toolName)) {
      return;
    }
  }
  if (toolName) {
    try {
      const cfg = loadConfig();
      const accel = await getAccel();
      const effMcp = accel.resolveEffectiveMcpConfig(cfg.mcp);
      const rawInput = payload?.tool_input ?? payload?.toolCall?.arguments ?? payload?.toolCall?.args ?? payload?.input ?? {};
      if (accel.isReadOnlyMcpTool(rawToolName, rawInput, effMcp)) {
        return;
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
  const runner = 'codex';
  const sessionKey = `${resolvePayloadSessionId(payload, transcriptPath) || ''}|${transcriptPath || ''}`;
  const text = String(analysis?.lastCliReviewText || '');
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
    maxBlocks: budget.maxPartialStopBlocks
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
    accel.clearModelCooldown('codex', target);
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
    await runCliReview(cliOpts);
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
    sessionId: String(payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || ''),
    agent: 'codex'
  };
  // Yield to Memorix commitment-ledger enforcement: do not spend a reviewer run while mechanical ledger items are still open.
  if (await hasOpenMechanicalLedgerForReview(ledgerCtx)) {
    process.stdout.write('{}\n');
    return;
  }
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
    if (analysis.needsReview) {
      accel.clearPartialStopState({
        runner: 'codex',
        sessionKey: `${resolvePayloadSessionId(payload, transcriptPath) || ''}|${transcriptPath || ''}`
      });
      const targetHint = analysis.files.length ? ` (${analysis.files.map((f) => path.basename(f)).join(', ')})` : '';
      const scriptPath = SELF_SCRIPT.split(path.sep).join('/');
      const modelPlan = accel.planModelCandidates(getConfigModels(config), 'codex');
      const activePrimary = modelPlan.candidates[0] || config.model;
      const requireCliOnly = configRequiresCliReview(getConfigModels(config), config);
      const useCliPacket = requireCliOnly || activePrimary !== 'inherit' || modelPlan.candidates.length > 1;
      const stopSessionId = resolvePayloadSessionId(payload, transcriptPath);
      const packetPath = !useCliPacket
        ? null
        : writeReviewRequestPacket({
            cwd: (typeof payload.cwd === 'string' && payload.cwd.trim()) || process.cwd(),
            transcriptPath: transcriptPath || '',
            sessionId: stopSessionId,
            files: analysis.files,
            userRequest: extractUserContext(transcriptPath)
          });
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
      const modelHint = activePrimary === 'inherit' ? 'model mặc định (`inherit`)' : `\`model: "${activePrimary}"\`${fallbackNote}`;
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
      let parallelSpawnHint = '';
      if (effParallelEnabled && effMaxWorkers >= 2 && analysis.files.length >= effMinFiles) {
        if (effParallelMode === 'perspective') {
          const pw = Math.min(effMaxWorkers, 3);
          const angles = pw >= 3 ? 'Correctness & Spec, Security & Integration, Reliability & Edge Cases' : 'Correctness & Spec, Security & Integration';
          parallelSpawnHint = ` (chế độ song song perspective đang bật: hãy gọi đồng thời ${pw} \`spawn_agent\` trong CÙNG 1 lượt theo các góc nhìn chuyên biệt [${angles}], rồi tổng hợp và loại trùng trước khi kết luận; dùng \`/advisor parallel off\` để tắt)`;
        } else {
          const sw = Math.min(effMaxWorkers, analysis.files.length);
          if (sw >= 2) {
            parallelSpawnHint = ` (chế độ song song đang bật: hãy gọi đồng thời ${sw} \`spawn_agent\` trong CÙNG 1 lượt chia theo nhóm file/module, rồi tổng hợp đối chiếu cross-module trước khi kết luận; dùng \`/advisor parallel off\` để tắt)`;
          }
        }
      }
      const effMcpMode = accel.resolveEffectiveMcpConfig(config.mcp).mode;
      const mcpStopRule = effMcpMode !== 'off'
        ? '1) Advisor/Reviewer CHỈ ĐƯỢC đọc file, soi `git diff`, gọi MCP tool CHỈ ĐỌC (`gitnexus`, `context7`, `memorix` tra cứu chỉ đọc, Atlassian `get`/`search` nếu bật) và phân tích, đánh giá, nhận xét, review — TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, KHÔNG chạy test suite hay lệnh thay đổi trạng thái, KHÔNG gọi MCP ghi/xóa hay web/browser. Đọc không giới hạn số file liên quan theo dấu vết phụ thuộc (full file, caller, schema, config, test) và đối chiếu đúng/đủ với yêu cầu người dùng;'
        : '1) Advisor/Reviewer CHỈ ĐƯỢC đọc file, soi `git diff` và phân tích, đánh giá, nhận xét, review — TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, KHÔNG chạy test suite hay lệnh thay đổi trạng thái, KHÔNG gọi MCP/web/browser. Đọc không giới hạn số file liên quan theo dấu vết phụ thuộc (full file, caller, schema, config, test) và đối chiếu đúng/đủ với yêu cầu người dùng;';
      const dispatchInstruction = requireCliOnly
        ? `Hãy chạy \`${cliHint}\` (${modelHint}, có thể đổi qua \`/advisor\`, timeout 30 phút / \`1800s\`, stream heartbeat/thinking ra \`stderr\`) — với vai trò Independent Reviewer (CHỈ ĐỌC) để review thật kỹ và chuẩn:`
        : `Hãy gọi \`spawn_agent\` (chế độ chỉ đọc \`advisor-readonly\` hoặc \`explorer\`, ${modelHint}, có thể đổi qua \`/advisor\`)${parallelSpawnHint} — hoặc chạy \`${cliHint}\` (timeout 30 phút / \`1800s\`, stream heartbeat/thinking ra \`stderr\`) — với vai trò Independent Reviewer (CHỈ ĐỌC) để review thật kỹ và chuẩn:`;
      process.stdout.write(`${JSON.stringify({
        decision: 'block',
        reason: [
          `[Review Gate] Bạn vừa sửa file${targetHint} nhưng chưa có review độc lập.`,
          dispatchInstruction,
          mcpStopRule,
          '2) Nếu ổn và đáp ứng đúng yêu cầu thì trả `OK — no issues`; nếu có lỗi/rủi ro/lệch yêu cầu thì liệt kê ĐẦY ĐỦ (không giới hạn số dòng) kèm mức `[Critical]`/`[High]`/`[Medium]`, `file:line`, nguyên nhân và hướng sửa;',
          '3) Chỉ agent chính mới sửa lại file nếu có lỗi thật — PHẢI tự sửa NGAY toàn bộ các lỗi hợp lệ, kiểm chứng và chạy review lại cho tới khi sạch lỗi trước khi dừng (TUYỆT ĐỐI KHÔNG dừng lại giữa chừng để hỏi người dùng xác nhận như "vá đi?" hay chờ lệnh tiếp, trừ khi gặp thao tác phá hủy hoặc ngoài workspace);',
          '4) Ngay sau khi có kết quả review, agent chính PHẢI hiển thị cho người dùng bằng ngôn ngữ tự nhiên TRONG CÙNG LƯỢT với lệnh gọi tool sửa file đầu tiên (không xuất text trần rồi kết thúc lượt) về kết quả review và các điểm sẽ sửa/bác bỏ rồi tiến hành sửa ngay, không âm thầm sửa mà không báo. Ở câu trả lời kết luận cuối cùng, PHẢI giữ trọng tâm trả lời đúng yêu cầu của phiên chính, chỉ nhắc ngắn gọn (1–3 ý) các vấn đề đã phát hiện và sửa qua các vòng Review Gate.'
        ].join(' ')
      })}\n`);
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
