#!/usr/bin/env node
// Stop hook for Antigravity CLI: requires a fast independent subagent review
// whenever the current turn modified non-trivial code/config files.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';

const _SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const _ACCEL_LOCAL = path.join(_SELF_DIR, 'review-gate-accel.mjs');
const _ACCEL_COMMON = path.join(_SELF_DIR, '..', 'common', 'review-gate-accel.mjs');
const _BACKENDS_LOCAL = path.join(_SELF_DIR, 'review-gate-backends.mjs');
const _BACKENDS_COMMON = path.join(_SELF_DIR, '..', 'common', 'review-gate-backends.mjs');
let _accelPromise = null;
let _backendsPromise = null;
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
const SUBAGENT_TIERS = new Set(['flash_lite', 'flash', 'pro', 'inherit']);
const SUBAGENT_ONLY_TIERS = new Set(['flash_lite', 'flash', 'pro']);
const RESERVED_WORDS = new Set(['on', 'off', 'enable', 'disable', 'status', 'help', 'unlock', 'parallel', 'mcp', 'sessions']);
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/[\]#-]{0,127}$/;
const AGENT_PREFIX_RE = /^(?:antigravity(?:-cli)?|agy|claude(?:-code)?|codex(?:-cli)?|omp|dsh|opencode):/i;
const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/;
const AGY_BINS = new Set(['agy', 'agy.exe', 'agy.cmd', 'agy.ps1']);
const NODE_BINS = new Set(['node', 'node.exe']);
const AGY_NON_PRINT_SUBCOMMANDS = new Set([
  'acp', 'agent', 'agents', 'changelog', 'chat', 'help',
  'install', 'mcp', 'mic-serve', 'models', 'plugin', 'plugins',
  'remote-control', 'update'
]);
const AGY_ALLOWED_VALUE_FLAGS = new Set([
  '--add-dir', '--cwd', '--effort', '--input-format', '--json-schema',
  '--log-file', '--output-format', '--print-timeout', '--project'
]);
const AGY_ALLOWED_BOOL_FLAGS = new Set(['--disable-slash-commands', '--sandbox']);
const NODE_ALLOWED_EXEC_FLAGS = new Set(['--no-warnings', '--no-deprecation', '--experimental-vm-modules']);
const RUN_KNOWN_FLAGS = new Set([
  '--run', '--pre-tool', '--report', '--clear-cooldown', '--dry-run', '--model', '--cwd', '--files',
  '--max-inline-chars', '--print-timeout', '--transcript', '--session', '--session-id', '--task', '--task-file', '--packet',
  '--full', '--no-cache', '--reset-checkpoint', '--continue', '--no-shard', '--no-precheck', '--'
]);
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
const PACKET_DIR_PREFIX = 'agy-review-gate-pkt-';
const LIVE_STATUS_PREFIX = 'agy-review-gate-live';
const REPORT_FILE_PREFIX = 'agy-review-gate-report';
const SHOWN_REPORT_PREFIX = 'agy-review-gate-shown';
const REPORT_TTL_MS = 15 * 60_000;
const MAX_REPORT_TEXT_CHARS = 12_000;
const LIVE_TICK_MS = 2000;
const LIVE_STALE_MS = 60_000;
const LIVE_FINISHED_TTL_MS = 20_000;
const MAX_REPO_FILES = 2_000;
const MAX_INLINE_UNTRACKED_FILES = 50;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_THINK_POLL_MS = 1500;
const DEFAULT_READONLY_AGENT = 'advisor-readonly';
const DEFAULT_PRINT_TIMEOUT_SEC = 1800;
const MIN_PRINT_TIMEOUT_SEC = 10;
const MAX_PRINT_TIMEOUT_SEC = 14400;
const DEFAULT_TIMEOUT_MS = (DEFAULT_PRINT_TIMEOUT_SEC + 10) * 1000;

function parseDurationSec(raw) {
  const s = String(raw || '').trim().toLowerCase();
  const m = s.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/);
  if (!m) return 0;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return 0;
  const unit = m[2] || 's';
  let sec = val;
  if (unit === 'ms') sec = val / 1000;
  else if (unit === 'm') sec = val * 60;
  else if (unit === 'h') sec = val * 3600;
  const rounded = Math.round(sec);
  if (!Number.isFinite(rounded) || rounded <= 0) return 0;
  return Math.max(MIN_PRINT_TIMEOUT_SEC, Math.min(MAX_PRINT_TIMEOUT_SEC, rounded));
}
const DEFAULT_NOTIFICATION_TIMEOUT_SEC = 180;
const READONLY_AGY_SETTINGS = Object.freeze({
  agentMode: '',
  toolPermission: 'request-review',
  permissions: {
    allow: ['read_file(*)'],
    deny: [
      'write_file(*)',
      'command(*)',
      'unsandboxed(*)',
      'mcp(*)',
      'execute_url(*)',
      'read_url(*)'
    ]
  }
});
const READONLY_AGY_SETTINGS_MCP = Object.freeze({
  agentMode: '',
  toolPermission: 'request-review',
  permissions: {
    allow: ['read_file(*)', 'mcp(*)'],
    deny: [
      'write_file(*)',
      'command(*)',
      'unsandboxed(*)',
      'execute_url(*)',
      'read_url(*)'
    ]
  }
});
const READONLY_ALLOWED_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'grep_search',
  'find_by_name',
  'list_dir',
  'glob',
  'ls',
  'read',
  'grep',
  'finish'
]);
const READONLY_DENY_REASON = '[Review Gate Read-Only] Advisor/Independent Reviewer chỉ được phép đọc file (`read_file`/`view_file`/`grep_search`/`find_by_name`/`list_dir`) và gọi MCP tool chỉ đọc (khi được bật); TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, chạy lệnh shell/test, gọi MCP ghi/trình duyệt/web hay tạo subagent/workflow.';
const SELF_SCRIPT = fileURLToPath(import.meta.url);

function getConfigPath() {
  if (process.env.REVIEW_GATE_CONFIG) return process.env.REVIEW_GATE_CONFIG;
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'review-gate.json');
}

function normalizeConfiguredModel(rawModel) {
  const trimmed = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!trimmed) return '';
  const lower = stripSameAgentPrefix(trimmed).toLowerCase();
  const normalizedTier = lower === 'flash-lite' ? 'flash_lite' : lower;
  if (SUBAGENT_TIERS.has(normalizedTier)) return normalizedTier;
  if (!RESERVED_WORDS.has(lower) && SAFE_MODEL_RE.test(trimmed)) return trimmed;
  return '';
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

const EDIT_TOOLS = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'sed_file',
  'notebook_edit'
]);

const DOC_ONLY_EXTS = new Set(['.md', '.txt', '.mdx']);

const REVIEW_TOOLS = new Set([
  'invoke_subagent'
]);

const READONLY_SUBAGENT_TYPES = new Set([
  'research',
  'advisor-readonly',
  'explore'
]);

const SHELL_TOOLS = new Set([
  'run_command',
  'bash',
  'powershell'
]);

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

function isRealUserTurnStart(step) {
  if (!step) return false;
  const text = extractStepText(step).trimStart();
  if (
    text.startsWith('<SYSTEM_MESSAGE>') ||
    text.startsWith('Stop hook blocked termination:') ||
    text.startsWith('[Review Gate]') ||
    text.startsWith('[Memorix Gate]') ||
    text.startsWith('[CHECK-IN REQUIRED]')
  ) {
    return false;
  }
  if (step.source === 'USER_EXPLICIT') return true;
  if (step.type !== 'USER_INPUT') return false;
  if (step.source && step.source !== 'USER_EXPLICIT') return false;
  return true;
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

function extractStepText(step) {
  const raw = step?.content;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => (typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : '')))
      .filter(Boolean)
      .join('\n');
  }
  return '';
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

function unquoteArg(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // Fall through and treat as raw command string.
    }
  }
  return val;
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
      prevUnquotedChar = ch;
      hasToken = true;
      cur += ch;
    }
  }
  if (strictQuotes && quoteChar !== '') return [];
  flushStmt();
  return statements;
}

function getConfigModels(config) {
  if (Array.isArray(config?.models) && config.models.length > 0) return config.models;
  const model = typeof config?.model === 'string' ? config.model.trim() : '';
  return model ? [model] : [DEFAULT_CONFIG.model];
}

function normalizeTierName(rawModel) {
  const lower = stripSameAgentPrefix(rawModel).toLowerCase();
  return lower === 'flash-lite' ? 'flash_lite' : lower;
}

function getExactModelsFromConfig(config) {
  return getConfigModels(config).filter((m) => Boolean(m) && !SUBAGENT_TIERS.has(normalizeTierName(m)));
}

function hasExplicitNonCliBackends(config) {
  if (!Array.isArray(config?.backends)) return false;
  return config.backends.some((b) => {
    const s = String(b || '').trim().toLowerCase();
    return s === 'acp' || s === 'orca';
  });
}

function stripSameAgentPrefix(rawModel) {
  return String(rawModel || '').trim().replace(/^(?:antigravity(?:-cli)?|agy):/i, '');
}

function isExactModelConfig(config) {
  const models = getConfigModels(config);
  return models.length > 0 && models.every((m) => Boolean(m) && !SUBAGENT_TIERS.has(normalizeTierName(m)));
}

const ALLOWED_READONLY_TOOL_PERMISSIONS = new Set(['', 'request-review', 'strict']);
const ALLOWED_READONLY_AGENT_MODES = new Set(['', 'plan', 'read-only', 'readonly']);

function isValidExactModelId(raw) {
  const val = String(raw || '').trim();
  if (!val) return false;
  const lower = val.toLowerCase();
  const normalizedTier = normalizeTierName(val);
  return !SUBAGENT_TIERS.has(normalizedTier) && !RESERVED_WORDS.has(lower) && SAFE_MODEL_RE.test(val);
}

function parseSettingsArg(rawVal) {
  const val = String(rawVal || '').trim();
  if (!val) return null;
  let parsed = null;
  if (val.startsWith('{')) {
    try {
      parsed = JSON.parse(val);
    } catch {
      return null;
    }
  } else {
    try {
      if (fs.existsSync(val) && fs.statSync(val).isFile()) {
        parsed = JSON.parse(fs.readFileSync(val, 'utf8'));
      }
    } catch {
      return null;
    }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

function hasPermissiveSettingsOverride(rawVal) {
  if (!String(rawVal || '').trim()) return false;
  const parsed = parseSettingsArg(rawVal);
  if (!parsed) return true;
  if (parsed.agentMode !== undefined) {
    const am = String(parsed.agentMode).trim().toLowerCase();
    if (!ALLOWED_READONLY_AGENT_MODES.has(am)) return true;
  }
  if (parsed.toolPermission !== undefined) {
    const tp = String(parsed.toolPermission).trim().toLowerCase();
    if (!ALLOWED_READONLY_TOOL_PERMISSIONS.has(tp)) return true;
  }
  return false;
}

function hasReadOnlySettingsLock(rawVal) {
  const parsed = parseSettingsArg(rawVal);
  if (!parsed || hasPermissiveSettingsOverride(rawVal)) return false;
  const deny = parsed?.permissions?.deny;
  if (!Array.isArray(deny)) return false;
  const rules = deny.map((item) => String(item || '').trim().toLowerCase());
  const denies = (prefix) => rules.some((r) => new RegExp(`^${prefix}(?:\\(\\*\\))?$`).test(r));
  return denies('write_file') && denies('command') &&
    denies('unsandboxed') && denies('mcp') && denies('execute_url') && denies('read_url');
}

function parseReviewGateCliArgs(argv) {
  const out = {
    run: false,
    preTool: false,
    report: false,
    clearCooldown: false,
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
    printTimeoutSec: 0,
    hasPrintTimeoutFlag: false,
    hasInvalidPrintTimeoutFlag: false,
    transcript: '',
    sessionId: '',
    task: '',
    taskFile: '',
    packet: '',
    files: [],
    full: false,
    noCache: false,
    resetCheckpoint: false,
    cont: false,
    noShard: false,
    noPrecheck: false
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
    } else if (a === '--report') {
      out.report = true;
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
      out.hasPrintTimeoutFlag = true;
      const sec = parseDurationSec(a.slice('--print-timeout='.length));
      if (sec > 0) out.printTimeoutSec = sec;
      else out.hasInvalidPrintTimeoutFlag = true;
    } else if (a === '--print-timeout') {
      out.hasPrintTimeoutFlag = true;
      const { value, nextIdx } = consumeValue(i);
      const sec = value !== null ? parseDurationSec(value) : 0;
      if (sec > 0) out.printTimeoutSec = sec;
      else out.hasInvalidPrintTimeoutFlag = true;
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

const UNSAFE_CLI_ENV_NAMES = 'NODE_OPTIONS|NODE_EXTRA_CA_CERTS|COMSPEC|PATHEXT|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|XDG_CACHE_HOME|XDG_CONFIG_HOME|TMPDIR|TEMP|TMP|ANTIGRAVITY_CONVERSATION_ID|REVIEW_GATE_AGY_BIN|REVIEW_GATE_AGENT|REVIEW_GATE_CONFIG|REVIEW_GATE_READONLY|REVIEW_GATE_TIMEOUT_MS|REVIEW_GATE_STALL_TIMEOUT_MS|REVIEW_GATE_PROGRESS_STALL_MS|REVIEW_GATE_TTFT_TIMEOUT_MS|REVIEW_GATE_TOOL_GRACE_MS|REVIEW_GATE_TOOL_LOOP_REPEAT|REVIEW_GATE_TOOL_LOOP_WINDOW_MS|REVIEW_GATE_WARNING_THRESHOLD_PCT|REVIEW_GATE_ATTEMPT_TIMEOUT_MS|REVIEW_GATE_SHARD_ATTEMPT_TIMEOUT_MS|REVIEW_GATE_FALLBACK_RESERVE_RATIO|REVIEW_GATE_FALLBACK_RESERVE_FLOOR_MS|REVIEW_GATE_MAX_BATCHES_PER_RUN|REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS|REVIEW_GATE_SHARD_MAX_CHARS|REVIEW_GATE_OBSERVED_TOK_PER_SEC|REVIEW_GATE_PROMPT_FILE|REVIEW_GATE_PACKET_DIR|REVIEW_GATE_TASK|REVIEW_GATE_CHECKPOINT_DIR|REVIEW_GATE_KEEP_MCP|REVIEW_GATE_MCP|REVIEW_GATE_SESSION_PERSISTENCE|REVIEW_GATE_ARCHIVE_SESSIONS|REVIEW_GATE_KEEP_SESSIONS|REVIEW_GATE_CLEAN_SESSIONS|REVIEW_GATE_ORPHAN_LEDGER|REVIEW_GATE_WORKER|REVIEW_GATE_ACP_BIN_[A-Z0-9_]+|REVIEW_GATE_ACP_BROKER_STATE|REVIEW_GATE_ORCA_SESSIONS|ORCA_CLI_COMMAND|ORCA_DEV_REPO_ROOT';
const UNSAFE_CLI_INLINE_ENV_NAMES = `${UNSAFE_CLI_ENV_NAMES}|PATH`;
const UNSAFE_CLI_ENV_VAR_RE = new RegExp(`\\b(?:${UNSAFE_CLI_ENV_NAMES})\\b`, 'i');
const UNSAFE_CLI_INLINE_ENV_RE = new RegExp(`(?:\\$\\{?env:|(?:env:|environment::)[\\\\/]*)(?:${UNSAFE_CLI_INLINE_ENV_NAMES})\\b|\\b(?:${UNSAFE_CLI_INLINE_ENV_NAMES})\\s*=`, 'i');
const SAFE_CLI_ENV_PREFIX_RE = /^REVIEW_GATE_SKIP=(?:1|true|0|false)$/i;
const SET_ENV_API_RE = /\bSetEnvironmentVariable\b|\[(?:System\.)?Environment\]::/i;
const SET_ENV_CALL_RE = /(?:::)\s*SetEnvironmentVariable\b|\.\s*SetEnvironmentVariable\s*\(|\[(?:System\.)?Environment\]::/i;

function stripIdentEscapes(str) {
  return String(str || '').replace(/`(?=[A-Za-z0-9_:\\/=.-])|\\(?=[A-Za-z0-9_-])/g, '');
}

function matchesWithUnescapedIdent(text, re) {
  return re.test(text) || re.test(stripIdentEscapes(text));
}

function isCliReviewCall(call, expectedExactModel = null, { allowDirectAgyCli = true } = {}) {
  const name = String(call?.name || call?.toolName || '').toLowerCase();
  if (!SHELL_TOOLS.has(name)) return false;
  const args = call?.args || call?.arguments || {};
  const cmd = unquoteArg(String(args.CommandLine || args.command || args.cmd || '')).trim();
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
      if (tok === 'try' || tok === 'env' || SAFE_CLI_ENV_PREFIX_RE.test(tok)) {
        idx += 1;
        continue;
      }
      break;
    }
    if (idx >= stmt.length || stmt[idx].text.includes('=')) continue;
    const bin = stmt[idx].text.split(/[/\\]/).pop().toLowerCase();
    if (AGY_BINS.has(bin)) {
      let seenPositional = false;
      let hasPrint = false;
      let modelVal = null;
      let agentVal = '';
      let hasUnsafeBypass = false;
      let hasUnsafeMode = false;
      let hasUnsafeSettings = false;
      let hasReadOnlySettings = false;
      for (let j = idx + 1; j < stmt.length; j++) {
        const flag = stmt[j].text;
        if (flag === '--') break;
        if (
          flag === '--print' || flag === '-p' || flag === '--prompt' ||
          flag.startsWith('--print=') || flag.startsWith('-p=') || flag.startsWith('--prompt=')
        ) {
          hasPrint = true;
          if (!flag.includes('=') && j + 1 < stmt.length) {
            const nextText = stmt[j + 1].text.trim();
            const normNextSub = nextText.replace(/[\\`](?=[A-Za-z0-9_-])/g, '').toLowerCase();
            if (/^(?:\\|`)*-/.test(nextText) || AGY_NON_PRINT_SUBCOMMANDS.has(nextText.toLowerCase()) || AGY_NON_PRINT_SUBCOMMANDS.has(normNextSub)) {
              hasUnsafeBypass = true;
              break;
            }
            j += 1;
          }
          continue;
        }
        if (flag === '--model' || flag.startsWith('--model=')) {
          const mv = flag.includes('=')
            ? flag.slice('--model='.length).trim()
            : (j + 1 < stmt.length ? stmt[++j].text.trim() : '');
          if (!mv || mv.startsWith('-') || !isValidExactModelId(mv)) {
            hasUnsafeBypass = true;
            break;
          }
          modelVal = mv;
          continue;
        }
        if (flag === '--agent' || flag.startsWith('--agent=')) {
          const av = flag.includes('=')
            ? flag.slice('--agent='.length).trim()
            : (j + 1 < stmt.length ? stmt[++j].text.trim() : '');
          if (av !== DEFAULT_READONLY_AGENT) {
            hasUnsafeBypass = true;
            break;
          }
          agentVal = av;
          continue;
        }
        if (flag === '--mode') {
          if (j + 1 >= stmt.length) {
            hasUnsafeMode = true;
          } else {
            const mv = stmt[j + 1].text.trim().toLowerCase();
            if (!mv || !ALLOWED_READONLY_AGENT_MODES.has(mv)) hasUnsafeMode = true;
          }
          j += 1;
          continue;
        }
        if (flag.startsWith('--mode=')) {
          const mv = flag.slice('--mode='.length).trim().toLowerCase();
          if (!mv || !ALLOWED_READONLY_AGENT_MODES.has(mv)) hasUnsafeMode = true;
          continue;
        }
        if (flag === '--settings') {
          const sv = j + 1 < stmt.length ? stmt[j + 1].text.trim() : '';
          if (!sv || !hasReadOnlySettingsLock(sv)) hasUnsafeSettings = true;
          else hasReadOnlySettings = true;
          j += 1;
          continue;
        }
        if (flag.startsWith('--settings=')) {
          const sv = flag.slice('--settings='.length).trim();
          if (!sv || !hasReadOnlySettingsLock(sv)) hasUnsafeSettings = true;
          else hasReadOnlySettings = true;
          continue;
        }
        const eqIdx = flag.indexOf('=');
        const flagBase = eqIdx >= 0 ? flag.slice(0, eqIdx) : flag;
        if (AGY_ALLOWED_VALUE_FLAGS.has(flagBase)) {
          const val = eqIdx >= 0
            ? flag.slice(eqIdx + 1).trim()
            : (j + 1 < stmt.length ? stmt[++j].text.trim() : '');
          if (!val || /^(?:\\|`)*-/.test(val)) {
            hasUnsafeBypass = true;
            break;
          }
          if (flagBase === '--print-timeout' && parseDurationSec(val) < DEFAULT_PRINT_TIMEOUT_SEC) {
            hasUnsafeBypass = true;
            break;
          }
          continue;
        }
        if (AGY_ALLOWED_BOOL_FLAGS.has(flagBase)) {
          if (eqIdx >= 0) {
            const bVal = flag.slice(eqIdx + 1).trim().toLowerCase();
            if (!['true', 'false', '0', '1'].includes(bVal)) {
              hasUnsafeBypass = true;
              break;
            }
          }
          continue;
        }
        if (/^(?:\\|`)*-/.test(flag)) {
          hasUnsafeBypass = true;
          break;
        }
        if (!seenPositional) {
          seenPositional = true;
          const normSub = flag.replace(/[\\`](?=[A-Za-z0-9_-])/g, '').toLowerCase();
          if (AGY_NON_PRINT_SUBCOMMANDS.has(flag.toLowerCase()) || AGY_NON_PRINT_SUBCOMMANDS.has(normSub)) {
            hasPrint = false;
            break;
          }
        }
      }
      const hasReadOnlyLock = !hasUnsafeBypass && !hasUnsafeMode && !hasUnsafeSettings &&
        (agentVal === DEFAULT_READONLY_AGENT || hasReadOnlySettings);
      const expectedSet = expectedExactModel instanceof Set
        ? expectedExactModel
        : (Array.isArray(expectedExactModel)
          ? new Set(expectedExactModel.filter(Boolean))
          : (expectedExactModel ? new Set([expectedExactModel]) : null));
      const expectedKeys = expectedSet
        ? new Set([...expectedSet].map((m) => normalizeModelKey(m, 'antigravity')).filter(Boolean))
        : null;
      if (hasPrint && allowDirectAgyCli && !AGENT_PREFIX_RE.test(modelVal) && (!expectedKeys || expectedKeys.has(normalizeModelKey(modelVal, 'antigravity'))) && hasReadOnlyLock) {
        return true;
      }
    } else if (NODE_BINS.has(bin) && idx + 1 < stmt.length) {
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
      if (scriptIdx !== -1) {
        const scriptBase = stmt[scriptIdx].text.split(/[/\\]/).pop().toLowerCase();
        if (scriptBase === 'review-gate.mjs') {
          const cliParsed = parseReviewGateCliArgs(stmt.slice(scriptIdx + 1).map((t) => t.text));
          const expectedSet = expectedExactModel instanceof Set
            ? expectedExactModel
            : (Array.isArray(expectedExactModel)
              ? new Set(expectedExactModel.filter(Boolean))
              : (expectedExactModel ? new Set([expectedExactModel]) : null));
          const expectedKeys = expectedSet
            ? new Set([...expectedSet].map((m) => normalizeModelKey(m, 'antigravity')).filter(Boolean))
            : null;
          const modelMatches = expectedKeys && expectedKeys.size > 0
            ? (!cliParsed.hasModelFlag || expectedKeys.has(normalizeModelKey(cliParsed.model, 'antigravity')))
            : (cliParsed.hasModelFlag && isValidExactModelId(cliParsed.model));
          const packetOk = !cliParsed.hasPacketFlag || (!cliParsed.hasInvalidPacketFlag && Boolean(cliParsed.packet));
          const taskFileOk = !cliParsed.hasTaskFileFlag || (!cliParsed.hasInvalidTaskFileFlag && Boolean(cliParsed.taskFile));
          const printTimeoutOk = !cliParsed.hasPrintTimeoutFlag || (!cliParsed.hasInvalidPrintTimeoutFlag && cliParsed.printTimeoutSec >= DEFAULT_PRINT_TIMEOUT_SEC);
          if (cliParsed.run && !cliParsed.dryRun && !cliParsed.preTool && !cliParsed.report && !cliParsed.clearCooldown && !cliParsed.hasUnknownFlag && packetOk && taskFileOk && printTimeoutOk && modelMatches) {
            return true;
          }
        }
      }
    }
    }
    return false;
  };
  return ['posix', 'powershell'].every((mode) => checkStatements(splitShellStatements(cmd, mode, true)));
}

function isReviewCall(call, config = DEFAULT_CONFIG) {
  const configModels = getConfigModels(config);
  const exactModels = getExactModelsFromConfig(config);
  const exactOnly = hasExplicitNonCliBackends(config)
    ? (configModels.length > 0 && configModels.every((m) => Boolean(m) && !SUBAGENT_ONLY_TIERS.has(normalizeTierName(m))))
    : isExactModelConfig(config);
  if (!exactOnly) {
    const name = call?.name || call?.toolName || '';
    if (REVIEW_TOOLS.has(name)) {
      const args = call?.args || call?.arguments || {};
      const subType = unquoteArg(String(args.TypeName || args.type_name || args.type || '')).trim().toLowerCase();
      return READONLY_SUBAGENT_TYPES.has(subType);
    }
  }
  const allowDirectAgyCli = !hasExplicitNonCliBackends(config);
  const expectedCliModels = hasExplicitNonCliBackends(config)
    ? getConfigModels(config).filter((m) => !SUBAGENT_ONLY_TIERS.has(normalizeTierName(m)))
    : exactModels;
  return isCliReviewCall(call, expectedCliModels.length > 0 ? new Set(expectedCliModels) : null, { allowDirectAgyCli });
}

function extractEditedPath(call) {
  const args = call?.args || call?.arguments || {};
  return unquoteArg(String(
    args.Path || args.path || args.TargetFile || args.AbsolutePath || args.file || args.file_path || args.notebook_path || ''
  )).trim();
}

function analyzeTurn(steps, config = DEFAULT_CONFIG) {
  let lastEditSeq = -1;
  let lastReviewSeq = -1;
  let lastEditAtMs = null;
  let seq = 0;
  const editedPathsAfterReview = [];
  let hasUnreviewedUnknownEdit = false;

  for (const step of steps) {
    const calls = Array.isArray(step?.tool_calls) ? step.tool_calls : [];
    for (const call of calls) {
      seq += 1;
      const name = call?.name || call?.toolName || '';
      if (EDIT_TOOLS.has(name)) {
        lastEditSeq = seq;
        lastEditAtMs = null;
        const rawTs = step?.created_at ?? step?.timestamp;
        if (typeof rawTs === 'string' && rawTs.trim()) {
          const parsedTs = Date.parse(rawTs);
          if (Number.isFinite(parsedTs)) lastEditAtMs = parsedTs;
        } else if (typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0) {
          lastEditAtMs = rawTs > 1e12 ? rawTs : rawTs * 1000;
        }
        const p = extractEditedPath(call);
        if (p) editedPathsAfterReview.push({ seq, path: p });
        else hasUnreviewedUnknownEdit = true;
      }
      if (isReviewCall(call, config)) lastReviewSeq = seq;
    }
  }

  if (lastEditSeq === -1 || lastReviewSeq >= lastEditSeq) {
    return { needsReview: false, files: [], hadReviewAfterEdit: lastEditSeq !== -1 && lastReviewSeq >= lastEditSeq, lastEditAtMs };
  }

  const pendingPaths = editedPathsAfterReview
    .filter((item) => item.seq > lastReviewSeq)
    .map((item) => item.path);
  const uniqueFiles = [...new Set(pendingPaths)];

  // Skip review overhead when the turn only touched a single doc/text file.
  if (!hasUnreviewedUnknownEdit && uniqueFiles.length === 1) {
    const ext = path.extname(uniqueFiles[0]).toLowerCase();
    if (DOC_ONLY_EXTS.has(ext)) {
      return { needsReview: false, files: uniqueFiles };
    }
  }

  return { needsReview: true, files: uniqueFiles };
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

function findGitRoot(cwd) {
  const out = runGit(['rev-parse', '--show-toplevel'], cwd);
  return out ? path.resolve(out.trim()) : null;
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
  try {
    cur = fs.realpathSync(cur);
  } catch {
    // Keep resolved path if realpath fails.
  }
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
    const homeCache = path.join(os.homedir(), '.cache', 'agy-review-gate');
    try {
      fs.mkdirSync(homeCache, { recursive: true, mode: 0o700 });
      return homeCache;
    } catch {
      // Fallback to os.tmpdir() if home directory is read-only.
    }
  }
  return os.tmpdir();
}

function getPrivateCacheRoot() {
  if (process.platform === 'win32') {
    const localBase = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'agy-review-gate') : '';
    if (localBase) {
      try {
        fs.mkdirSync(localBase, { recursive: true });
        return localBase;
      } catch {
        // Fallback to getPatchTempRoot() if LOCALAPPDATA is not writable.
      }
    }
  }
  return getPatchTempRoot();
}

function createReadOnlySettingsArg(settingsObj = READONLY_AGY_SETTINGS) {
  const body = `${JSON.stringify(settingsObj)}\n`;
  const cacheRoot = getPrivateCacheRoot();
  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(cacheRoot, 'agy-review-gate-cfg-'));
    try {
      if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
    } catch {}
    const filePath = path.join(dir, 'readonly-settings.json');
    fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return { arg: filePath, tempDir: dir, error: null };
  } catch (err) {
    if (dir) {
      try { trashDirSafe(dir); } catch {}
    }
    return { arg: '', tempDir: null, error: err || new Error('Failed to create readonly settings file') };
  }
}

function writeRollingPatchFile(content) {
  const dir = fs.mkdtempSync(path.join(getPatchTempRoot(), 'agy-review-gate-'));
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
  const fallback = path.join(os.tmpdir(), 'agy-review-gate-packets');
  if (override) {
    const dir = path.resolve(override);
    if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  const cacheSub = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'agy-review-gate', 'packets')
    : (process.platform !== 'win32'
      ? path.join(os.homedir(), '.cache', 'agy-review-gate', 'packets')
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
      return actualRoot === norm(realPathOrResolve(path.join(os.tmpdir(), 'agy-review-gate-packets')));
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

function writeReviewRequestPacket({ cwd = '', transcriptPath = '', conversationId = '', files = [], userRequest = '', task = '' } = {}) {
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
      conversationId: conversationId || '',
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
        conversationId: typeof parsed.conversationId === 'string' ? parsed.conversationId.trim() : '',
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
  const root = findGitRoot(cur);
  const canonical = root ? realPathOrResolve(root) : null;
  cache.set(key, canonical);
  return canonical;
}

function resolveReadOnlyAgentName(cwd, gitRoot) {
  const override = (process.env.REVIEW_GATE_AGENT || '').trim();
  if (override) {
    const lower = override.toLowerCase();
    if (lower === 'none' || lower === 'off' || lower === '0' || lower === 'false') return '';
    return SAFE_MODEL_RE.test(override) ? override : '';
  }
  const candidates = [];
  const globalAgentsDir = path.join(os.homedir(), '.gemini', 'config', 'agents');
  candidates.push(globalAgentsDir);
  if (cwd) candidates.push(path.join(realPathOrResolve(cwd), '.agents', 'agents'));
  if (gitRoot && realPathOrResolve(gitRoot) !== realPathOrResolve(cwd || process.cwd())) {
    candidates.push(path.join(realPathOrResolve(gitRoot), '.agents', 'agents'));
  }
  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, DEFAULT_READONLY_AGENT, 'agent.md')) ||
      fs.existsSync(path.join(dir, `${DEFAULT_READONLY_AGENT}.md`))
    ) {
      return DEFAULT_READONLY_AGENT;
    }
  }
  return '';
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
  for (const canonicalGitRoot of repoGroups.keys()) {
    addExtraReadDir(canonicalGitRoot);
  }
  for (const abs of outsideFiles) {
    addExtraReadDir(path.dirname(abs));
  }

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
    ? [...allRepoFiles.slice(0, MAX_REPO_FILES), `... [and ${allRepoFiles.length - MAX_REPO_FILES} more files; use find_by_name/grep_search to inspect others]`].join('\n')
    : allRepoFiles.join('\n');

  const reportedGitRoot = repoGroups.size === 1
    ? [...repoGroups.keys()][0]
    : (findGitRootCached(baseDir, gitRootCache) || null);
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
    ? 'STRICT READ-ONLY MODE: You are ONLY permitted to inspect/read files (`read_file` / `view_file`, plus `grep_search` / `find_by_name` / `list_dir` and read-only MCP query tools such as `gitnexus`, `context7`, `memorix` search/detail, or Atlassian get/search when enabled) and perform analysis, evaluation, critique, feedback, and review. NEVER edit, create, write, or delete files, NEVER run shell commands or tests, NEVER call mutating/write MCP tools or web/browser tools, and NEVER spawn subagents/workflows/swarms — leave all fixes to the main agent.'
    : 'STRICT READ-ONLY MODE: You are ONLY permitted to inspect/read files (`read_file` / `view_file`, plus `grep_search` / `find_by_name` / `list_dir` when available) and perform analysis, evaluation, critique, feedback, and review. NEVER edit, create, write, or delete files, NEVER run shell commands or tests, NEVER call MCP/web/browser tools, and NEVER spawn subagents/workflows/swarms — leave all fixes to the main agent.';
  const depthRule = 'THOROUGH REVIEW: Read as many related files as needed to review thoroughly and accurately — inspect full files around diff hunks, trace callers/consumers, manifests, schemas, configs, and tests (batch `read_file` calls in parallel for speed; skip lockfiles, `node_modules`, and build artifacts; never call read/view tools on binary or media files — video, audio, images, archives, PDFs, e.g. `.mp4`, `.mov`, `.png`, `.jpg`, `.mp3`, `.zip` — read text/source/config files only and report any needed media inspection as a limitation). Verify BOTH technical correctness (bugs, logic flaws, edge cases, security/data-loss risks, concurrency/race conditions, broken contracts/configs, missing tests) AND spec compliance against the Original User Request (if provided).';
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
  if (changes.repoFiles) {
    contextBlocks.push('=== REPO FILES ===', changes.repoFiles, '');
  }
  if (changes.truncated && changes.patchPath) {
    return [
      'Independent Reviewer: The changes exceeded the inline budget, so a summary + prefix are shown below and the full diff is saved in the patch file.',
      `Read "${changes.patchPath}" (with StartLine/EndLine or ByteOffset) and any related source/config/test files needed using read-only file tools.`,
      readOnlyRule,
      ...criteriaBlock,
      '',
      ...contextBlocks,
      changes.text
    ].join('\n');
  }
  if (changes.partial) {
    return [
      'Independent Reviewer: Changes are shown below (some oversized/omitted files were truncated or no diff was found). Use read-only file tools (`read_file` / `view_file`) to inspect truncated/missing files and all related callers, schemas, configs, or tests.',
      readOnlyRule,
      ...criteriaBlock,
      '',
      ...contextBlocks,
      changes.text
    ].join('\n');
  }
  return [
    'Independent Reviewer: ALL diff changes to review are provided inline below (100% complete).',
    'Use read-only file tools (`read_file` / `view_file`, etc.) whenever helpful to inspect surrounding code, related callers, manifests, schemas, configs, or tests before concluding.',
    readOnlyRule,
    ...criteriaBlock,
    '',
    ...contextBlocks,
    changes.text
  ].join('\n');
}

function quoteCmdArg(arg) {
  if (arg === '') return '""';
  let out = arg;
  if (/[\s()^&|<>%"=,;]/.test(out)) {
    out = `"${out.replace(/"/g, '\\"')}"`;
  }
  return out.replace(/%/g, '"^%"');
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
    try {
      fs.renameSync(dirPath, path.join(trashDir, `${path.basename(dirPath)}.${Date.now()}`));
    } catch {}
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

function hasCommand(bin) {
  try {
    execFileSync('where.exe', [bin], {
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

function resolveAgyBinary(agyBin) {
  if (process.platform !== 'win32') {
    return { resolved: agyBin, isCmdShim: false, isPs1: false };
  }
  let resolved = agyBin;
  if (/[\\/]/.test(agyBin) && !/\.(?:exe|cmd|bat|ps1)$/i.test(agyBin)) {
    for (const ext of ['.exe', '.cmd', '.bat', '.ps1']) {
      if (fs.existsSync(`${agyBin}${ext}`)) {
        resolved = `${agyBin}${ext}`;
        break;
      }
    }
  } else if (!/[\\/]/.test(agyBin) && !/\.(?:exe|cmd|bat|ps1)$/i.test(agyBin)) {
    try {
      const out = execFileSync('where.exe', [agyBin], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true
      });
      const candidates = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const preferred = candidates.find((c) => /\.exe$/i.test(c))
        || candidates.find((c) => /\.(?:cmd|bat)$/i.test(c))
        || candidates.find((c) => /\.ps1$/i.test(c))
        || candidates[0];
      if (preferred) resolved = preferred;
    } catch {
      // Keep original binary name and let spawn report ENOENT if missing.
    }
  }
  return {
    resolved,
    isCmdShim: /\.(?:cmd|bat)$/i.test(resolved),
    isPs1: /\.ps1$/i.test(resolved)
  };
}

function buildAgyLaunch(target, args) {
  if (target.isPs1) {
    const psBin = hasCommand('pwsh') ? 'pwsh' : 'powershell.exe';
    return {
      cmd: psBin,
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', target.resolved, ...args],
      verbatim: false
    };
  }
  if (target.isCmdShim) {
    // Safe: args contain only static CLI flags + validated model/agent IDs + temp file paths; user diff goes over stdin.
    const cmdLine = [quoteCmdArg(target.resolved), ...args.map(quoteCmdArg)].join(' ');
    return {
      cmd: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      verbatim: true
    };
  }
  return { cmd: target.resolved, args, verbatim: false };
}

function killProcessTree(pid) {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        timeout: 3000,
        windowsHide: true
      });
    } catch {}
    return;
  }
  try { process.kill(-pid, 'SIGTERM'); } catch {}
  try { process.kill(-pid, 'SIGKILL'); } catch {}
}

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function summarizeToolTarget(params) {
  if (!params || typeof params !== 'object') return '';
  const raw = params.Path || params.TargetFile || params.DirectoryPath || params.SearchPath || params.Query || params.Pattern || params.file_path || params.path || '';
  if (!raw) return '';
  const str = String(raw).replace(/\s+/g, ' ').trim();
  if (str.length <= 72) return str;
  const base = str.includes('/') || str.includes('\\') ? path.basename(str) : '';
  if (base && base.length <= 64) return `.../${base}`;
  return `${str.slice(0, 69)}...`;
}

function toolTargetSignature(params) {
  if (!params || typeof params !== 'object') return '';
  const parts = [];
  for (const key of Object.keys(params).sort()) {
    if (/^(?:content|text|body|patch|raw)$/i.test(key)) continue;
    const value = params[key];
    if (value === undefined || value === null || value === '') continue;
    const str = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : JSON.stringify(value);
    if (!str) continue;
    parts.push(`${key}=${str.slice(0, 120)}`);
    if (parts.join(';').length > 280) break;
  }
  return parts.join(';').slice(0, 300);
}

function resolveHeartbeatMs() {
  const raw = process.env.REVIEW_GATE_HEARTBEAT_MS;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_HEARTBEAT_MS;
  const parsed = Number(String(raw).trim());
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_HEARTBEAT_MS;
  return Math.floor(parsed);
}

function resolveThinkPollMs() {
  const raw = process.env.REVIEW_GATE_THINK_POLL_MS;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_THINK_POLL_MS;
  const parsed = Number(String(raw).trim());
  if (!Number.isFinite(parsed)) return DEFAULT_THINK_POLL_MS;
  if (parsed <= 0) return 0;
  return Math.max(50, Math.floor(parsed));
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

function deriveConversationIdFromTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  const m = transcriptPath.replace(/\\/g, '/').match(/\/brain\/([A-Za-z0-9_-]{4,128})\/\.system_generated\/logs\//i);
  return m ? m[1] : '';
}

function resolveEnvConversationId() {
  const raw = String(process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  return SAFE_CONVERSATION_ID_RE.test(raw) ? raw : '';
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

function writePendingReviewReport({ cwd = '', gitRoot = '', conversationId = '', model = '', reads = 0, durationSec = 0, status = 'done', verdict = '', text = '' } = {}) {
  const now = Date.now();
  const rawTrimmed = String(text || '').trim();
  const entry = {
    id: crypto.randomUUID(),
    createdAt: now,
    pid: process.pid,
    conversationId: String(conversationId || '').trim(),
    cwd: cwd ? realPathOrResolve(cwd) : process.cwd(),
    model: model || 'unknown',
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
    const normConvId = String(conversationId || '').trim();
    const convSuffix = normConvId ? `-${crypto.createHash('sha1').update(normConvId).digest('hex').slice(0, 12)}` : '';
    const reportPath = path.join(os.tmpdir(), `${REPORT_FILE_PREFIX}-${key}${convSuffix}.json`);
    let reports = [];
    try {
      if (isOwnedRegularFile(reportPath)) {
        const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        if (parsed && Array.isArray(parsed.reports)) {
          reports = parsed.reports.filter((r) => r && typeof r === 'object' && r.id && Number.isFinite(r.createdAt) && now - r.createdAt <= REPORT_TTL_MS);
        }
      }
    } catch {}
    reports.push(entry);
    if (reports.length > 5) reports = reports.slice(-5);
    const res = writeLiveFileAtomic(reportPath, `${JSON.stringify({ version: 1, reports })}\n`);
    if (res.failedTmpPath) trashFileSafe(res.failedTmpPath);
  }
}

function formatReviewReportMarkdown(report) {
  const model = report.model || 'unknown';
  const dur = formatElapsed((Number(report.durationSec) || 0) * 1000);
  const reads = Number(report.reads) || 0;
  const metaParts = [`\`${model}\``, dur];
  if (reads > 0) metaParts.push(`${reads} reads`);
  const meta = metaParts.join(' · ');
  const verdict = String(report.verdict || '').trim() || 'Done';
  const isOk = report.status === 'done' && /^OK\s*(?:—|--|-)\s*no issues/i.test(verdict);
  if (isOk) {
    return `> **🔍 Review Gate** (${meta}) — **\`OK — no issues\`**`;
  }
  const body = String(report.text || '').trim();
  const isTruncated = Boolean(report.truncated) || body.length > MAX_REPORT_TEXT_CHARS;
  const clipped = body.length > MAX_REPORT_TEXT_CHARS ? body.slice(0, MAX_REPORT_TEXT_CHARS) : body;
  const bodyWithNotice = isTruncated ? `${clipped}\n\n... [truncated]` : clipped;
  const hasRealFindings = report.status === 'done'
    && (/^Issues found\b/i.test(verdict) || /\[(?:Critical|High|Medium)\]/i.test(body));
  const autoFixHint = hasRealFindings
    ? '\n> **[Bắt buộc tự xử lý ngay]** Tóm tắt kết quả + kế hoạch vá TRONG CÙNG LƯỢT với lệnh gọi tool sửa file đầu tiên và sửa toàn bộ lỗi hợp lệ, kiểm chứng rồi chạy review lại cho tới khi sạch lỗi — TUYỆT ĐỐI KHÔNG dừng lại hỏi xác nhận ("vá đi?", "tiếp tục không?"). Ở câu trả lời kết luận cuối cùng, PHẢI giữ trọng tâm trả lời đúng yêu cầu của phiên chính, chỉ nhắc ngắn gọn (1–3 ý) các vấn đề đã phát hiện và sửa qua các vòng Review Gate.'
    : '';
  return [
    `### 🔍 Kết quả Review Gate (${meta})`,
    `**Tổng quan:** \`${verdict}\``,
    bodyWithNotice ? `\n${bodyWithNotice}` : '',
    autoFixHint
  ].filter(Boolean).join('\n');
}

function extractSubagentSenderAndContent(rawContent) {
  const str = typeof rawContent === 'string' ? rawContent : '';
  if (!str) return null;
  const senderMatch = str.match(/\[Message\][^\r\n]*\bsender=([^\s\r\n]+)/i);
  if (!senderMatch) return null;
  const sender = senderMatch[1].trim();
  const searchFrom = senderMatch.index + senderMatch[0].length;
  const contentIdx = str.indexOf('content=', searchFrom);
  if (contentIdx === -1) return null;
  let body = str.slice(contentIdx + 'content='.length).trim();
  body = body.replace(/\n<\/SYSTEM_MESSAGE>\s*$/i, '').trim();
  if (!body || body.startsWith('[plan review due]')) return null;
  return { sender, body };
}

function isExplicitReviewSubagentCall(call) {
  const name = String(call?.name || call?.toolName || '').trim().toLowerCase();
  if (!REVIEW_TOOLS.has(name)) return false;
  const args = call?.args || call?.arguments || {};
  const subType = unquoteArg(String(args.TypeName || args.type_name || args.type || '')).trim().toLowerCase();
  if (subType === 'advisor-readonly') return true;
  if (!READONLY_SUBAGENT_TYPES.has(subType)) return false;
  const role = unquoteArg(String(args.Role || args.role || ''));
  const promptText = unquoteArg(String(args.Prompt || args.prompt || ''));
  return /\b(?:independent reviewer|review-gate|advisor-readonly|ok\s*—\s*no issues)\b/i.test(`${role}\n${promptText}`);
}

function collectSubagentTranscriptReports(transcriptPath, lastStepIdx = 0) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { reports: [], nextStepIdx: lastStepIdx, sessionFloorMs: null };
  }
  let lines;
  try {
    lines = fs.readFileSync(transcriptPath, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return { reports: [], nextStepIdx: lastStepIdx, sessionFloorMs: null };
  }
  const steps = [];
  for (const line of lines) {
    try { steps.push(JSON.parse(line)); } catch {}
  }

  let sessionFloorMs = null;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (isRealUserTurnStart(steps[i]) && steps[i].created_at) {
      const parsedTs = Date.parse(steps[i].created_at);
      if (Number.isFinite(parsedTs)) {
        sessionFloorMs = parsedTs - 10_000;
        break;
      }
    }
  }
  if (sessionFloorMs === null && steps[0]?.created_at) {
    const parsedTs = Date.parse(steps[0].created_at);
    if (Number.isFinite(parsedTs)) sessionFloorMs = parsedTs - 10_000;
  }

  const readonlySubagents = new Map();
  for (let i = 0; i < steps.length; i++) {
    const calls = Array.isArray(steps[i]?.tool_calls) ? steps[i].tool_calls : [];
    if (!calls.some((c) => isExplicitReviewSubagentCall(c))) continue;
    const subagentCalls = calls.filter((c) => REVIEW_TOOLS.has(String(c?.name || c?.toolName || '').trim().toLowerCase()));
    const genericSubagentIds = [];
    for (let j = i + 1; j < steps.length; j++) {
      const st = steps[j];
      if (!st) continue;
      if (st.type === 'PLANNER_RESPONSE' || st.type === 'USER_INPUT') break;
      if (st.type === 'GENERIC') {
        const idMatch = extractStepText(st).match(/(?:^Launched\b[^\r\n]{0,40}?|subagent\b[^\r\n]{0,80}?|conversation[_\s]?id["'\s:=]+)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
        if (idMatch) genericSubagentIds.push(idMatch[1]);
      }
    }
    for (let pos = 0; pos < subagentCalls.length; pos++) {
      const call = subagentCalls[pos];
      if (!isExplicitReviewSubagentCall(call)) continue;
      const subId = genericSubagentIds[pos];
      if (!subId) continue;
      const args = call?.args || call?.arguments || {};
      const subModel = unquoteArg(String(args.Model || args.model || '')).trim() || 'subagent';
      readonlySubagents.set(subId, { model: subModel });
    }
  }

  const reports = [];
  const startAt = Math.max(0, Math.min(Number(lastStepIdx) || 0, steps.length));
  for (let i = startAt; i < steps.length; i++) {
    const st = steps[i];
    if (!st || (st.source !== 'SYSTEM' && st.type !== 'SYSTEM_MESSAGE')) continue;
    const parsed = extractSubagentSenderAndContent(extractStepText(st));
    if (!parsed || !readonlySubagents.has(parsed.sender)) continue;
    const info = readonlySubagents.get(parsed.sender);
    const ts = st.created_at ? Date.parse(st.created_at) : Date.now();
    reports.push({
      id: `subagent:${parsed.sender}:${i}`,
      source: 'subagent',
      createdAt: Number.isFinite(ts) ? ts : Date.now(),
      model: info.model,
      reads: 0,
      durationSec: 0,
      status: 'done',
      verdict: summarizeReviewVerdict(parsed.body),
      text: parsed.body
    });
  }
  return { reports, nextStepIdx: steps.length, sessionFloorMs };
}

async function runReportHook() {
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

  const transcriptPath = payload.transcriptPath || payload.transcript_path || '';
  const payloadConvId = String(
    payload.conversationId || payload.session_id || payload.sessionId || payload.conversation_id || deriveConversationIdFromTranscript(transcriptPath) || resolveEnvConversationId()
  ).trim();
  const convKey = payloadConvId || String(transcriptPath || payload.cwd || 'default');
  const convHash = crypto.createHash('sha1').update(convKey).digest('hex').slice(0, 12);
  const shownPath = path.join(os.tmpdir(), `${SHOWN_REPORT_PREFIX}-${convHash}.json`);

  let shownState = { shownIds: [], lastTranscriptStep: 0 };
  try {
    if (isOwnedRegularFile(shownPath)) {
      const parsed = JSON.parse(fs.readFileSync(shownPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        shownState = {
          shownIds: Array.isArray(parsed.shownIds) ? parsed.shownIds.filter((x) => typeof x === 'string') : [],
          lastTranscriptStep: Number.isInteger(parsed.lastTranscriptStep) && parsed.lastTranscriptStep >= 0 ? parsed.lastTranscriptStep : 0
        };
      }
    }
  } catch {}
  const shownSet = new Set(shownState.shownIds);

  const subRes = collectSubagentTranscriptReports(transcriptPath, shownState.lastTranscriptStep);
  const now = Date.now();
  const sessionFloorMs = Number.isFinite(subRes.sessionFloorMs) ? subRes.sessionFloorMs : (now - REPORT_TTL_MS);

  const candidateDirs = [];
  if (payload.cwd) candidateDirs.push(payload.cwd);
  if (Array.isArray(payload.workspacePaths)) {
    for (const wp of payload.workspacePaths) {
      if (typeof wp === 'string' && wp.trim()) candidateDirs.push(wp.trim());
    }
  }
  if (candidateDirs.length === 0) candidateDirs.push(process.cwd());

  const gitRootCache = new Map();
  const seenKeys = new Set();
  const pendingReports = [];
  for (const dir of candidateDirs) {
    const roots = [dir];
    const gr = findGitRootCached(dir, gitRootCache);
    if (gr) roots.push(gr);
    for (const rDir of roots) {
      const key = computeLiveWorkspaceKey(rDir);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      const convSuffix = payloadConvId ? `-${crypto.createHash('sha1').update(payloadConvId).digest('hex').slice(0, 12)}` : '';
      const candidateReportPaths = payloadConvId
        ? [
            path.join(os.tmpdir(), `${REPORT_FILE_PREFIX}-${key}${convSuffix}.json`),
            path.join(os.tmpdir(), `${REPORT_FILE_PREFIX}-${key}.json`)
          ]
        : [path.join(os.tmpdir(), `${REPORT_FILE_PREFIX}-${key}.json`)];
      for (const reportPath of candidateReportPaths) {
        try {
          if (!isOwnedRegularFile(reportPath)) continue;
          const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
          if (!parsed || !Array.isArray(parsed.reports)) continue;
          for (const r of parsed.reports) {
            if (!r || typeof r !== 'object' || !r.id || !Number.isFinite(r.createdAt)) continue;
            if (now - r.createdAt > REPORT_TTL_MS || r.createdAt < sessionFloorMs) continue;
            if (r.conversationId && r.conversationId !== payloadConvId) continue;
            if (!shownSet.has(r.id)) pendingReports.push(r);
          }
        } catch {}
      }
    }
  }

  const freshSubReports = subRes.reports.filter((r) => (
    !shownSet.has(r.id) &&
    now - r.createdAt <= REPORT_TTL_MS &&
    r.createdAt >= sessionFloorMs
  ));
  const combined = [...pendingReports, ...freshSubReports];
  const deduped = [];
  const seenIds = new Set();
  for (const r of combined.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))) {
    if (seenIds.has(r.id)) continue;
    seenIds.add(r.id);
    deduped.push(r);
  }

  if (deduped.length === 0) {
    if (transcriptPath && subRes.nextStepIdx > shownState.lastTranscriptStep) {
      const res = writeLiveFileAtomic(shownPath, `${JSON.stringify({ version: 1, shownIds: shownState.shownIds, lastTranscriptStep: subRes.nextStepIdx })}\n`);
      if (res.failedTmpPath) trashFileSafe(res.failedTmpPath);
    }
    process.stdout.write('{}\n');
    return;
  }

  const nextShownIds = [...shownState.shownIds, ...deduped.map((r) => r.id)].slice(-50);
  const saveRes = writeLiveFileAtomic(shownPath, `${JSON.stringify({ version: 1, shownIds: nextShownIds, lastTranscriptStep: subRes.nextStepIdx })}\n`);
  if (saveRes.failedTmpPath) trashFileSafe(saveRes.failedTmpPath);

  const markdown = deduped.map(formatReviewReportMarkdown).join('\n\n---\n\n');
  const useLegacyUserMarkdown = process.env.REVIEW_GATE_AGY_USER_MARKDOWN === '1' || process.env.REVIEW_GATE_AGY_USER_MARKDOWN === 'true';
  const systemMessagePayload = useLegacyUserMarkdown
    ? { systemMessage: '', metadata: { user_markdown: markdown } }
    : { systemMessage: markdown };
  process.stdout.write(`${JSON.stringify({
    injectSteps: [{
      systemMessage: systemMessagePayload
    }]
  })}\n`);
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

const AGY_LS_ENV_KEYS = new Set(['ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN']);

function buildIsolatedAgyChildEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  // Strip parent session's Language Server bindings (case-insensitive for Windows) so spawned `agy`
  // picks up the latest active account/credentials instead of a stale LS process.
  for (const key of Object.keys(env)) {
    if (AGY_LS_ENV_KEYS.has(key.toUpperCase())) delete env[key];
  }
  return env;
}

function spawnAsyncReview(launch, { cwd, input, timeoutMs, stallTimeoutMs = 0, model = '', agentName = '', heartbeatMs = resolveHeartbeatMs(), quiet = false, liveTracker = null, resumeConvId = '', initialTranscriptOffset = 0, onConversationId = null, accel, budget = null, coverageReviewed = undefined, coverageTotal = undefined, deferredCount = undefined }) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stalled = false;
    let sawTerminalEvent = false;
    let sawJson = false;
    let finalResponse = null;
    let finalError = '';
    let lastAgentStepIdx = -1;
    let currentStepDeltas = [];
    let lastNonEmptyStepText = '';
    let rawFallback = '';
    let stderr = '';
    let lineBuf = '';
    let hardTimer = null;
    let resultKillTimer = null;
    let heartbeatTimer = null;
    let liveTickTimer = null;
    let thinkPollTimer = null;
    const delayedPollTimers = new Set();
    const maxStderrBytes = 1024 * 1024;
    const maxFallbackBytes = 256 * 1024;
    const startTime = Date.now();
    let readCount = 0;
    const activeToolSigs = new Map();
    let totalThinkingTokens = 0;
    let totalTranscriptThinkingChars = 0;
    let totalOutputTokens = 0;
    let lastActivity = 'initializing';
    let lastThinkEmitAt = 0;
    let thinkBuf = '';
    const seenToolSteps = new Set();
    const seenTranscriptThinkSteps = new Set();
    const sawStreamThinkingSteps = new Set();
    let childConvId = '';
    let childTranscriptPath = '';
    let childTranscriptOffset = 0;
    const childTranscriptDecoder = new StringDecoder('utf8');
    let childTranscriptLineBuf = '';
    let emittedInit = false;
    let emittedPromptSubmitted = false;

    const emitProgress = (msg) => {
      if (quiet) return;
      try {
        process.stderr.write(`[Review Gate] ${msg}\n`);
      } catch {}
    };

    const emitThinkingExcerpt = (text, stepLabel = '') => {
      const clean = String(text || '').replace(/\s+/g, ' ').trim();
      if (clean.length < 4) return;
      lastThinkEmitAt = Date.now();
      const prefix = stepLabel ? `Thinking (${stepLabel})` : 'Thinking';
      emitProgress(`[${formatElapsed(lastThinkEmitAt - startTime)}] ${prefix}: ${clean.length > 200 ? `${clean.slice(0, 197)}...` : clean}`);
      liveTracker?.update({
        lastActivity: 'thinking',
        lastThinking: clean.length > 220 ? `${clean.slice(0, 217)}...` : clean,
        thinkingStep: stepLabel,
        reads: readCount,
        thinkingTokens: totalThinkingTokens,
        thinkingChars: totalTranscriptThinkingChars,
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

    const pollChildTranscriptThinking = () => {
      if (!childTranscriptPath || settled) return;
      let fd = null;
      try {
        if (!fs.existsSync(childTranscriptPath)) return;
        fd = fs.openSync(childTranscriptPath, 'r');
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size <= childTranscriptOffset) return;
        const maxPerPoll = 8 * 1024 * 1024;
        const toRead = Math.min(stat.size - childTranscriptOffset, maxPerPoll);
        const chunkSize = 256 * 1024;
        let remaining = toRead;
        let decoded = '';
        while (remaining > 0) {
          const sliceLen = Math.min(chunkSize, remaining);
          const buf = Buffer.allocUnsafe(sliceLen);
          const bytesRead = fs.readSync(fd, buf, 0, sliceLen, childTranscriptOffset);
          if (bytesRead <= 0) break;
          childTranscriptOffset += bytesRead;
          remaining -= bytesRead;
          decoded += childTranscriptDecoder.write(buf.subarray(0, bytesRead));
        }
        if (!decoded) return;
        childTranscriptLineBuf += decoded;
        let nlIdx;
        while ((nlIdx = childTranscriptLineBuf.indexOf('\n')) !== -1) {
          const line = childTranscriptLineBuf.slice(0, nlIdx).trim();
          childTranscriptLineBuf = childTranscriptLineBuf.slice(nlIdx + 1);
          if (!line) continue;
          try {
            const entry = JSON.parse(line);
            if (!entry || entry.type !== 'PLANNER_RESPONSE' || typeof entry.thinking !== 'string' || !entry.thinking.trim()) {
              continue;
            }
            const stepIdx = entry.step_index;
            if (typeof stepIdx === 'number' && sawStreamThinkingSteps.has(stepIdx)) continue;
            const dedupKey = stepIdx != null
              ? `step:${stepIdx}`
              : `txt:${entry.thinking.trim().slice(0, 80)}`;
            if (seenTranscriptThinkSteps.has(dedupKey)) continue;
            seenTranscriptThinkSteps.add(dedupKey);
            totalTranscriptThinkingChars += entry.thinking.trim().length;
            lastActivity = 'thinking';
            noteProgress({ kind: 'thinking', thinkingChars: totalTranscriptThinkingChars, lastActivity });
            emitThinkingExcerpt(entry.thinking, stepIdx != null ? `step #${stepIdx}` : '');
          } catch {}
        }
      } catch {
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch {}
        }
      }
    };

    const scheduleDelayedTranscriptPoll = () => {
      if (!childTranscriptPath || settled) return;
      const t = setTimeout(() => {
        delayedPollTimers.delete(t);
        pollChildTranscriptThinking();
      }, 200);
      t.unref?.();
      delayedPollTimers.add(t);
    };

    const attachChildConversation = (rawConvId) => {
      const candidate = typeof rawConvId === 'string' ? rawConvId.trim() : '';
      if (!candidate || childConvId || !SAFE_CONVERSATION_ID_RE.test(candidate)) return;
      childConvId = candidate;
      try { onConversationId?.(candidate); } catch {}
      if (resumeConvId && candidate === resumeConvId && Number.isFinite(initialTranscriptOffset) && initialTranscriptOffset > 0) {
        childTranscriptOffset = initialTranscriptOffset;
      }
      childTranscriptPath = path.join(
        os.homedir(),
        '.gemini',
        'antigravity-cli',
        'brain',
        childConvId,
        '.system_generated',
        'logs',
        'transcript.jsonl'
      );
      const pollMs = resolveThinkPollMs();
      if (pollMs > 0) {
        thinkPollTimer = setInterval(pollChildTranscriptThinking, pollMs);
        thinkPollTimer.unref?.();
      }
      pollChildTranscriptThinking();
    };

    const stallInfo = stallTimeoutMs > 0 ? `, stall: ${Math.round(stallTimeoutMs / 1000)}s` : '';
    emitProgress(`Starting read-only review (model: ${model || 'unknown'}, agent: ${agentName || 'settings-only'}, timeout: ${Math.round(timeoutMs / 1000)}s${stallInfo})...`);
    liveTracker?.update({
      status: 'running',
      lastActivity: 'starting',
      reads: 0,
      thinkingTokens: 0,
      thinkingChars: 0,
      outputTokens: 0
    });

    const child = spawn(launch.cmd, launch.args, {
      cwd,
      env: buildIsolatedAgyChildEnv({
        REVIEW_GATE_SKIP: '1',
        REVIEW_GATE_READONLY: '1',
        MEMORIX_GATE_ENABLED: '0'
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: process.platform !== 'win32',
      windowsVerbatimArguments: launch.verbatim,
      windowsHide: true
    });

    const progressTracker = accel?.createProgressTracker ? accel.createProgressTracker({
      runner: 'antigravity',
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
    }) : null;
    const warningWatcher = accel?.createTimeoutWarningWatcher ? accel.createTimeoutWarningWatcher({
      runner: 'antigravity',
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
    }) : null;
    const noteProgress = (event) => { try { progressTracker?.note(event); } catch {} };

    if (liveTracker) {
      liveTickTimer = setInterval(() => {
        liveTracker.update({
          reads: readCount,
          thinkingTokens: totalThinkingTokens,
          thinkingChars: totalTranscriptThinkingChars,
          outputTokens: totalOutputTokens,
          lastActivity
        });
      }, LIVE_TICK_MS);
      liveTickTimer.unref?.();
    }

    if (heartbeatMs > 0) {
      heartbeatTimer = setInterval(() => {
        const thinkInfo = totalThinkingTokens > 0
          ? `${totalThinkingTokens} tok`
          : (totalTranscriptThinkingChars > 0 ? `${totalTranscriptThinkingChars} chars` : '0 tok');
        emitProgress(`[${formatElapsed(Date.now() - startTime)}] Still reviewing (model: ${model || 'unknown'}, reads: ${readCount}, thinking: ${thinkInfo}, last: ${lastActivity})...`);
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    }

    const finish = (status, error = null) => {
      if (settled) return;
      pollChildTranscriptThinking();
      settled = true;
      clearTimeout(hardTimer);
      clearTimeout(resultKillTimer);
      try { progressTracker?.stop(); } catch {}
      try { warningWatcher?.stop(); } catch {}
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (liveTickTimer) clearInterval(liveTickTimer);
      if (thinkPollTimer) clearInterval(thinkPollTimer);
      for (const t of delayedPollTimers) clearTimeout(t);
      delayedPollTimers.clear();
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      flushThinking(4);
      const elapsed = formatElapsed(Date.now() - startTime);
      const thinkInfo = totalThinkingTokens > 0
        ? `${totalThinkingTokens} tok`
        : (totalTranscriptThinkingChars > 0 ? `${totalTranscriptThinkingChars} chars` : '0 tok');
      if (stalled) {
        emitProgress(`[${elapsed}] Stalled (no progress for ${Math.round(stallTimeoutMs / 1000)}s; reads: ${readCount}, thinking: ${thinkInfo})`);
      } else if (timedOut) {
        emitProgress(`[${elapsed}] Timed out after ${Math.round(timeoutMs / 1000)}s (reads: ${readCount}, thinking: ${thinkInfo})`);
      } else {
        emitProgress(`[${elapsed}] Done (reads: ${readCount}, thinking: ${thinkInfo}, output: ${totalOutputTokens} tok)`);
      }
      const joinedDelta = currentStepDeltas.join('');
      const deltaText = joinedDelta.trim() ? joinedDelta : lastNonEmptyStepText;
      const parsedText = sawJson
        ? (finalResponse && finalResponse.trim() ? finalResponse : deltaText)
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
        sawTerminalEvent,
        reads: readCount,
        thinkingTokens: totalThinkingTokens,
        thinkingChars: totalTranscriptThinkingChars,
        outputTokens: totalOutputTokens,
        conversationId: childConvId || ''
      });
    };

    const inspectLine = (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      try {
        const obj = JSON.parse(trimmed);
        if (!obj || typeof obj !== 'object') return;
        sawJson = true;
        if (obj.event === 'init') {
          attachChildConversation(obj.conversation_id || obj.init?.conversation_id);
          lastActivity = 'connected';
          try { progressTracker?.markReady?.(); } catch {}
          noteProgress({ kind: 'step', lastActivity });
          const resolvedModel = obj.init?.model || model || 'unknown';
          liveTracker?.update({ model: resolvedModel, lastActivity });
          if (!emittedInit) {
            emittedInit = true;
            emitProgress(`[${formatElapsed(Date.now() - startTime)}] Connected (model: ${resolvedModel})`);
          }
        } else if (obj.event === 'result' && obj.result) {
          pollChildTranscriptThinking();
          flushThinking(4);
          if (typeof obj.result.response === 'string') finalResponse = obj.result.response;
          if (obj.result.usage) {
            if (Number(obj.result.usage.thinking_tokens) > totalThinkingTokens) {
              totalThinkingTokens = Number(obj.result.usage.thinking_tokens);
            }
            if (Number(obj.result.usage.output_tokens) > totalOutputTokens) {
              totalOutputTokens = Number(obj.result.usage.output_tokens);
            }
          }
          const resCode = accel.extractHttpStatusCode(obj.result) ?? accel.extractHttpStatusCode(obj);
          if (obj.result.error) {
            const errText = accel.formatStreamError([obj.result.error, obj.result.message], {
              envelopes: [obj.result, obj],
              fallback: finalError ? '' : 'agy returned result error'
            });
            finalError = accel.appendStreamError(finalError, errText, { priority: true });
          } else if (String(obj.result.status || '').toUpperCase() === 'ERROR' || (resCode !== null && resCode >= 400)) {
            const errText = accel.formatStreamError([obj.result.message, obj.result.response], {
              envelopes: [obj.result, obj],
              fallback: finalError ? '' : 'agy returned result status ERROR'
            });
            finalError = accel.appendStreamError(finalError, errText, { priority: true });
          }
          sawTerminalEvent = true;
          try { progressTracker?.stop(); warningWatcher?.stop(); } catch {}
          if (!resultKillTimer) {
            resultKillTimer = setTimeout(() => {
              killProcessTree(child.pid);
              finish(0);
            }, 1500);
            resultKillTimer.unref();
          }
        } else if (obj.event === 'error' || (!obj.event && obj.error)) {
          flushThinking(4);
          const errText = accel.formatStreamError([obj.error, obj.message], {
            envelopes: [obj],
            fallback: finalError ? '' : 'agy stream error'
          });
          finalError = accel.appendStreamError(finalError, errText, { priority: true });
          sawTerminalEvent = true;
          try { progressTracker?.stop(); warningWatcher?.stop(); } catch {}
          if (!resultKillTimer) {
            resultKillTimer = setTimeout(() => {
              killProcessTree(child.pid);
              finish(0);
            }, 1500);
            resultKillTimer.unref();
          }
        } else if (obj.event === 'step_update' && obj.step_update) {
          const su = obj.step_update;
          attachChildConversation(su.conversation_id);
          const idx = su.step_index;
          if (su.step_type === 'user_input' && su.state === 'DONE') {
            lastActivity = 'analyzing / thinking';
            noteProgress({ kind: 'step', lastActivity });
            liveTracker?.update({ lastActivity });
            if (!emittedPromptSubmitted) {
              emittedPromptSubmitted = true;
              emitProgress(`[${formatElapsed(Date.now() - startTime)}] Prompt submitted — model is analyzing...`);
            }
          }
          if (su.step_type === 'tool' && (su.state === 'ACTIVE' || su.state === 'DONE')) {
            pollChildTranscriptThinking();
            scheduleDelayedTranscriptPoll();
            const tName = su.tool_name || su.tool_info?.name || 'tool';
            const target = summarizeToolTarget(su.tool_info?.parameters);
            const dedupKey = su.tool_call_id ?? su.id ?? idx ?? `${tName}:${target}`;
            const sig = `${tName}:${toolTargetSignature(su.tool_info?.parameters) || target || ''}`;
            const startToolStep = () => {
              if (seenToolSteps.has(dedupKey)) return;
              flushThinking(4);
              seenToolSteps.add(dedupKey);
              readCount += 1;
              lastActivity = target ? `${tName} ${target}` : tName;
              activeToolSigs.set(dedupKey, sig);
              try { progressTracker?.toolStart(sig, { reads: readCount, lastActivity }); } catch {}
              emitProgress(`[${formatElapsed(Date.now() - startTime)}] ${lastActivity}`);
              liveTracker?.update({
                reads: readCount,
                lastActivity,
                thinkingTokens: totalThinkingTokens,
                thinkingChars: totalTranscriptThinkingChars,
                outputTokens: totalOutputTokens
              });
            };
            if (!seenToolSteps.has(dedupKey)) startToolStep();
            if (su.state === 'DONE') {
              const activeSig = activeToolSigs.get(dedupKey);
              if (activeSig) {
                activeToolSigs.delete(dedupKey);
                try { progressTracker?.toolEnd(activeSig); } catch {}
              }
            }
          }
          const rawThink = (typeof su.thinking_delta === 'string' && su.thinking_delta)
            ? su.thinking_delta
            : ((typeof su.thought_delta === 'string' && su.thought_delta)
              ? su.thought_delta
              : ((typeof su.thinking === 'string' && su.thinking)
                ? su.thinking
                : ((typeof su.thought === 'string' && su.thought)
                  ? su.thought
                  : (su.step_type === 'thinking' && typeof su.text_delta === 'string' && su.text_delta ? su.text_delta : ''))));
          if (rawThink) {
            if (typeof idx === 'number') {
              if (seenTranscriptThinkSteps.has(`step:${idx}`)) {
                // Already emitted from child transcript for this step.
              } else {
                if (rawThink.trim()) sawStreamThinkingSteps.add(idx);
                totalTranscriptThinkingChars += rawThink.length;
                noteProgress({ kind: 'thinking', thinkingChars: totalTranscriptThinkingChars, lastActivity: 'thinking' });
                pushThinking(rawThink);
              }
            } else {
              totalTranscriptThinkingChars += rawThink.length;
              noteProgress({ kind: 'thinking', thinkingChars: totalTranscriptThinkingChars, lastActivity: 'thinking' });
              pushThinking(rawThink);
            }
          }
          if (su.step_type === 'agent_response' && su.state === 'DONE') {
            pollChildTranscriptThinking();
            scheduleDelayedTranscriptPoll();
            flushThinking(4);
            if (su.usage) {
              totalThinkingTokens += Number(su.usage.thinking_tokens) || 0;
              totalOutputTokens += Number(su.usage.output_tokens) || 0;
            }
            lastActivity = `step #${idx ?? '?'} done`;
            noteProgress({ kind: 'text', thinkingTokens: totalThinkingTokens, outputTokens: totalOutputTokens, lastActivity });
            liveTracker?.update({
              reads: readCount,
              thinkingTokens: totalThinkingTokens,
              thinkingChars: totalTranscriptThinkingChars,
              outputTokens: totalOutputTokens,
              lastActivity
            });
            if (su.usage || typeof su.duration_seconds === 'number') {
              const dur = typeof su.duration_seconds === 'number' ? `, ${su.duration_seconds.toFixed(1)}s` : '';
              emitProgress(`[${formatElapsed(Date.now() - startTime)}] Step #${idx ?? '?'} done (thinking: ${su.usage?.thinking_tokens || 0} tok, output: ${su.usage?.output_tokens || 0} tok${dur})`);
            }
          }
          if (typeof su.text_delta === 'string' && su.step_type !== 'thinking') {
            flushThinking(4);
            if (typeof idx === 'number' && idx !== lastAgentStepIdx) {
              const prevText = currentStepDeltas.join('');
              if (prevText.trim()) lastNonEmptyStepText = prevText;
              currentStepDeltas = [];
              lastAgentStepIdx = idx;
            }
            currentStepDeltas.push(su.text_delta);
            lastActivity = 'writing review';
            noteProgress({ kind: 'text', outputTokens: totalOutputTokens, lastActivity });
            liveTracker?.updateThrottled({ lastActivity, outputTokens: totalOutputTokens });
          }
        }
      } catch {
        if (!sawJson && rawFallback.length < maxFallbackBytes) {
          rawFallback += `${rawLine}\n`;
        }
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
      if (stderr.length < maxStderrBytes) {
        stderr += chunk.slice(0, maxStderrBytes - stderr.length);
      }
    });

    child.on('error', (err) => finish(1, err));
    child.on('close', (code) => {
      if (lineBuf.trim()) inspectLine(lineBuf);
      finish(sawTerminalEvent && !timedOut ? 0 : (code ?? 1));
    });

    hardTimer = setTimeout(() => {
      timedOut = true;
      accel?.recordWatchdogTimeout?.('antigravity', {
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
  if (opts.hasPrintTimeoutFlag && opts.hasInvalidPrintTimeoutFlag) {
    process.stderr.write('[Review Gate] Invalid --print-timeout value\n');
    process.exitCode = 2;
    return;
  }
  const cfg = loadConfig();
  const accel = await getAccel();
  let candidateModels = [];
  let modelPlan = { candidates: [], skipped: [], allBlocked: false, activeCooldowns: {} };
  if (opts.hasModelFlag) {
    const explicit = (opts.model || '').trim();
    const explicitTier = normalizeTierName(explicit);
    const allowInherit = explicitTier === 'inherit' && hasExplicitNonCliBackends(cfg);
    if (!allowInherit && !isValidExactModelId(explicit)) {
      process.stderr.write(`[Review Gate] Invalid exact model for --run: "${explicit}"\n`);
      process.exitCode = 2;
      return;
    }
    candidateModels = [allowInherit ? explicitTier : explicit];
    modelPlan = accel.planModelCandidates(candidateModels, 'antigravity', { explicitModel: candidateModels[0] });
  } else {
    const exactModels = hasExplicitNonCliBackends(cfg)
      ? getConfigModels(cfg).filter((m) => !SUBAGENT_ONLY_TIERS.has(normalizeTierName(m)))
      : getExactModelsFromConfig(cfg);
    if (exactModels.length === 0) {
      process.stderr.write(`[Review Gate] Invalid exact model for --run: "${cfg.model || ''}"\n`);
      process.exitCode = 2;
      return;
    }
    modelPlan = accel.planModelCandidates(exactModels, 'antigravity');
    candidateModels = modelPlan.candidates;
  }
  const rawModel = candidateModels[0];
  const modelSpecMod = await getBackends();
  const backendsMod = process.env.REVIEW_GATE_WORKER !== '1' ? modelSpecMod : null;
  const backendCfg = backendsMod ? backendsMod.resolveBackendsConfig(cfg) : null;
  const candidateSpecs = candidateModels.map((m) => modelSpecMod.parseAgentModelSpec(m, 'antigravity'));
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
  let settingsInfo = { arg: '', tempDir: null };
  let liveTracker = null;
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
  const effectiveCfg = opts.printTimeoutSec > 0 ? { ...cfg, timeoutSec: undefined } : cfg;
  const antigravityDefaultTimeoutMs = opts.printTimeoutSec > 0 ? (opts.printTimeoutSec + 10) * 1000 : DEFAULT_TIMEOUT_MS;
  const budgetCfg = accel.resolveRunnerBudgetConfig({ cfg: effectiveCfg, defaultTimeoutMs: antigravityDefaultTimeoutMs });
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
  const parentSessionId = String(opts.sessionId || packetData?.conversationId || deriveConversationIdFromTranscript(effectiveTranscript) || resolveEnvConversationId()).trim() || 'default';
  const scopedConvId = parentSessionId === 'default' ? '' : parentSessionId;
  const ckptRunner = scopedConvId ? `antigravity:${scopedConvId}` : 'antigravity';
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
  const prevSessionId = (wantContinue && incrementalPlan.mode === 'incremental' && priorCkpt?.sessionId && SAFE_CONVERSATION_ID_RE.test(String(priorCkpt.sessionId)))
    ? String(priorCkpt.sessionId)
    : '';
  const effMcp = accel.resolveEffectiveMcpConfig(cfg.mcp);
  const effSessionPersistence = accel.resolveEffectiveSessionPersistence(cfg.sessionPersistence);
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
  const baseShardCoverage = accel.snapshotShardPlanCoverage(shardPlan); const prompt = accel.buildDeterministicReviewPrompt(changes, {
    userRequest,
    taskNotes,
    promptTemplate,
    prechecks,
    incrementalPlan,
    prepackedContext,
    mcpMode: effMcp.mode
  });

  const rawTimeout = Number(process.env.REVIEW_GATE_TIMEOUT_MS);
  const hasEnvTimeout = Number.isInteger(rawTimeout) && rawTimeout > 0;
  const effectiveTimeoutMsTop = budgetCfg.totalTimeoutMs;
  const configuredTimeoutSec = Number(cfg.timeoutSec);
  const effectivePrintTimeoutSec = hasEnvTimeout
    ? Math.max(MIN_PRINT_TIMEOUT_SEC, Math.min(MAX_PRINT_TIMEOUT_SEC, Math.round(rawTimeout / 1000)))
    : (opts.printTimeoutSec > 0
      ? Math.max(MIN_PRINT_TIMEOUT_SEC, Math.min(MAX_PRINT_TIMEOUT_SEC, opts.printTimeoutSec))
      : (Number.isFinite(configuredTimeoutSec) && configuredTimeoutSec >= 5
        ? Math.max(MIN_PRINT_TIMEOUT_SEC, Math.min(MAX_PRINT_TIMEOUT_SEC, Math.ceil(configuredTimeoutSec)))
        : DEFAULT_PRINT_TIMEOUT_SEC));

  if (opts.dryRun) {
    process.stdout.write(`${JSON.stringify({
      model: rawModel,
      models: candidateModels,
      skippedModels: modelPlan.skipped,
      cooldownMinutes: cfg.cooldownMinutes,
      parallel: cfg.parallel,
      mcp: { mode: effMcp.mode, allowServers: effMcp.allowServers, denyServers: effMcp.denyServers },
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
      printTimeoutSec: effectivePrintTimeoutSec,
      timeoutMs: effectiveTimeoutMsTop,
      promptChars: prompt.length,
      accel: {
        diffFlags: changes.diffFlags || '--unified=3',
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
        continueSessionId: prevSessionId || null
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

  const agyBin = process.env.REVIEW_GATE_AGY_BIN || 'agy';
  const runStartedAt = Date.now();

  {
    const target = resolveAgyBinary(agyBin);
    const activeSettings = effMcp.mode === 'off' ? READONLY_AGY_SETTINGS : READONLY_AGY_SETTINGS_MCP;
    settingsInfo = (target.isCmdShim || target.isPs1)
      ? createReadOnlySettingsArg(activeSettings)
      : { arg: JSON.stringify(activeSettings), tempDir: null, error: null };
    if (settingsInfo.error || !settingsInfo.arg) {
      process.stderr.write(`[Review Gate] Failed to prepare read-only settings for ${agyBin}: ${settingsInfo.error?.message || 'unknown error'}\n`);
      process.exitCode = 1;
      return;
    }
    const timeoutMs = effectiveTimeoutMsTop;
    const effectiveBudgetCfg = accel.resolveRunnerBudgetConfig({ cfg: effectiveCfg, defaultTimeoutMs: timeoutMs });
    const stallTimeoutMs = effectiveBudgetCfg.stallTimeoutMs > 0 ? Math.min(timeoutMs, effectiveBudgetCfg.stallTimeoutMs) : 0;
    const quiet = process.env.REVIEW_GATE_QUIET === '1' || process.env.REVIEW_GATE_QUIET === 'true';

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

    const isAgyResultFailed = (r) => Boolean(
      !r || r.timedOut || r.error || r.status !== 0 || r.parsedError || /\bAGY_ERROR:/m.test(r.stderr || '') || !r.parsedText || !r.parsedText.trim()
      || (typeof modelSpecMod?.isInvalidPayloadErrorResponse === 'function' && modelSpecMod.isInvalidPayloadErrorResponse(r.parsedText))
    );

    const overallDeadline = runStartedAt + effectiveBudgetCfg.executionDeadlineMs;
    const minFallbackBudgetMs = Math.min(5_000, Math.max(500, Math.floor(timeoutMs / 4)));
    const warmReuseEnabled = Boolean(cfg.sessionReuse && cfg.sessionReuse.enabled !== false);
    const warmIdleMinutes = Math.max(1, Number(cfg.sessionReuse?.idleTimeoutMinutes) || 20);
    const createdChildConvIds = new Set();
    const warmConvIds = new Set();
    const protectedConvIds = new Set(
      [
        process.env.ANTIGRAVITY_CONVERSATION_ID,
        prevSessionId,
        opts.sessionId,
        packetData?.conversationId,
        deriveConversationIdFromTranscript(effectiveTranscript)
      ]
        .map((id) => String(id || '').trim())
        .filter((id) => SAFE_CONVERSATION_ID_RE.test(id))
    );
    let activeModel = candidateModels[0];
    let res = null;
    let failed = true;
    let hasAgyStderrError = false;
    let emptyOutput = true;
    let totalAttempts = 0;

    try {
    let routeBackendIdx = 0;
    let attemptCandIdx = 0;
    let backendUnavailable = false;
    while (routeBackendIdx < routeBackends.length) {
      const routeBackend = routeBackends[routeBackendIdx];
      if (attemptCandIdx >= candidateModels.length) {
        if (!backendUnavailable) break;
        routeBackendIdx += 1;
        attemptCandIdx = 0;
        backendUnavailable = false;
        continue;
      }
      const candIdx = attemptCandIdx;
      attemptCandIdx += 1;
      const remainingMs = overallDeadline - Date.now();
      if (totalAttempts > 0 && remainingMs <= minFallbackBudgetMs) {
        process.stderr.write('[Review Gate] Overall timeout budget exhausted; skipping remaining fallback model(s)\n');
        break;
      }
      const hasFallbackAttempt = candidateSpecs.slice(candIdx + 1).some((s) => routeBackend !== 'cli' || !s.isCrossAgent) || accel.hasRunnableBackendAfter(routeBackends, routeBackendIdx, { candidateSpec: candidateSpecs[candIdx], allowUnenforcedOrca: cfg.allowUnenforcedOrca === true });
      const fallbackReserveMs = accel.computeFallbackReserveMs(Math.max(0, remainingMs), {
        hasFallback: hasFallbackAttempt,
        reserveRatio: effectiveBudgetCfg.reserveRatio,
        reserveFloorMs: effectiveBudgetCfg.reserveFloorMs,
        reserveCapRatio: effectiveBudgetCfg.reserveCapRatio
      });
      const attemptCapMs = (shardPlan.enabled && routeBackend === 'cli') ? effectiveBudgetCfg.shardAttemptTimeoutMs : effectiveBudgetCfg.attemptTimeoutMs;
      let passTimeoutMs = accel.computeAttemptTimeoutMs({
        remainingMs: overallDeadline - Date.now(),
        attemptCapMs,
        reserveMs: fallbackReserveMs,
        minMs: minFallbackBudgetMs
      });
      let passStallTimeoutMs = effectiveBudgetCfg.stallTimeoutMs > 0 ? Math.min(effectiveBudgetCfg.stallTimeoutMs, passTimeoutMs) : 0;
      const minShardBudgetMs = Math.min(5_000, Math.floor(passTimeoutMs / 2));
      const attemptDeadline = Math.min(overallDeadline, Date.now() + passTimeoutMs);
      const rawCandidateModel = candidateModels[candIdx];
      const spec = modelSpecMod.parseAgentModelSpec(rawCandidateModel, 'antigravity');
      activeModel = rawCandidateModel;
      totalAttempts += 1;

      // Non-CLI backends (ACP/Orca) run the backend chain; models are tried inner, backends outer.
      if (routeBackend !== 'cli' && backendsMod) {
        if (liveTracker) {
          if (!liveTracker.isFinished()) {
            liveTracker.finish({ status: 'error', verdict: 'Fallback' });
          }
          liveTracker.cleanup?.();
        }
        const runnableBackends = [routeBackend].filter((b) => {
          if (b === 'orca' && cfg.allowUnenforcedOrca !== true) return false;
          return true;
        });
        let activeBackend = runnableBackends[0] || '';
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
            effort: spec.effort,
            cwd: effectiveCwd,
            parentSessionId,
            prompt,
            timeoutMs: passTimeoutMs,
            stallTimeoutMs: passStallTimeoutMs,
            ttftTimeoutMs: effectiveBudgetCfg?.ttftTimeoutMs ?? accel.resolveTtftTimeoutMs(),
            toolLoopRepeat: effectiveBudgetCfg?.toolLoopRepeat ?? accel.resolveToolLoopRepeat(),
            toolGraceMs: effectiveBudgetCfg?.toolGraceMs,
            toolLoopWindowMs: effectiveBudgetCfg?.toolLoopWindowMs,
            coverageReviewed: Array.isArray(shardPlan.reviewedFiles) ? shardPlan.reviewedFiles.length : changes.changedFiles.length,
            coverageTotal: Number(shardPlan.totalFiles) || changes.changedFiles.length,
            deferredCount: Array.isArray(shardPlan.deferredFiles) ? shardPlan.deferredFiles.length : 0,
            agentName: spec.isCrossAgent ? undefined : agentName,
            mcpPolicy: effMcp,
            quiet,
            runner: 'antigravity',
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
          accel.clearModelCooldown('antigravity', activeModel);
          liveTracker?.finish({ status: 'done', backend: chainRes.backend || 'acp', verdict, reads: lastProgress.reads, thinkingTokens: 0, thinkingChars: 0, outputTokens: 0 });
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
            conversationId: parentSessionId === 'default' ? '' : parentSessionId,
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
        const backendFailure = backendsMod.classifyBackendFailure(chainRes);
        if (backendFailure.level === 'backend') {
          res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: `Backend ${routeBackend} unavailable (${detail})`, error: null, timedOut: false, stalled: false, reads: 0, thinkingTokens: 0, thinkingChars: 0, outputTokens: 0 };
          failed = true;
          hasAgyStderrError = false;
          emptyOutput = true;
          backendUnavailable = true;
          attemptCandIdx = candidateModels.length;
          if (!quiet) {
            process.stderr.write(`[Review Gate] Backend ${routeBackend} unavailable (${detail}); falling back to next backend...\n`);
          }
          continue;
        }
        const nextModel = candIdx + 1 < candidateModels.length ? candidateModels[candIdx + 1] : '';
        if (chainRes.rateLimited) {
          const reasonDetail = String(chainRes.rateLimitReason || detail).trim();
          res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: reasonDetail, error: null, timedOut: false, stalled: false, reads: 0, thinkingTokens: 0, thinkingChars: 0, outputTokens: 0 };
          failed = true;
          hasAgyStderrError = false;
          emptyOutput = true;
          if (cfg.cooldownMinutes > 0) {
            accel.markModelCooldown('antigravity', activeModel, { reason: 'quota', detail: reasonDetail, cooldownMinutes: cfg.cooldownMinutes });
          }
          if (!quiet) {
            const lockPart = cfg.cooldownMinutes > 0 ? `; locked for ${cfg.cooldownMinutes}m` : '';
            const fallbackPart = nextModel ? `. Falling back to ${nextModel} on same backend...` : '';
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
          hasAgyStderrError = false;
          emptyOutput = true;
          if (!quiet) {
            const backendLabel = String(chainRes.timedOutBackend || routeBackend || 'backend').toUpperCase();
            const fallbackPart = (nextModel && hasFallbackBudget) ? `. Falling back to ${nextModel} on same backend...` : '';
            process.stderr.write(`[Review Gate] Model ${activeModel} ${chainRes.stalled ? 'stalled' : 'timed out'} via ${backendLabel} (${reasonDetail})${fallbackPart}\n`);
          }
          if (!hasFallbackBudget) break;
          continue;
        }
        res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: `Review failed for ${activeModel} via ${routeBackend} (${detail})`, error: null, timedOut: overallDeadline - Date.now() <= 0, stalled: false, reads: 0, thinkingTokens: 0, thinkingChars: 0, outputTokens: 0 };
        failed = true;
        hasAgyStderrError = false;
        emptyOutput = true;
        const cls = accel.classifyModelFailure(res);
        if (cls.shouldCooldown && cfg.cooldownMinutes > 0) {
          accel.markModelCooldown('antigravity', activeModel, { reason: cls.reason, detail: cls.detail, cooldownMinutes: cfg.cooldownMinutes });
        }
        if (!quiet) {
          process.stderr.write(`[Review Gate] Model ${activeModel} failed via ${routeBackend} (${detail})${nextModel ? `; falling back to ${nextModel} on same backend...` : ''}\n`);
        }
        if (overallDeadline - Date.now() <= minFallbackBudgetMs) break;
        continue;
      }
      if (spec.isCrossAgent) {
        res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: `Cross-agent model ${activeModel} cannot run via CLI backend`, error: null, timedOut: false, stalled: false, reads: 0, thinkingTokens: 0, thinkingChars: 0, outputTokens: 0 };
        failed = true;
        hasAgyStderrError = false;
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
        sessionId: scopedConvId,
        backend: 'cli'
      });
      const warmKey = accel.buildWarmSessionKey({ cwd: effectiveCwd, parentSessionId, model: activeModel, effort: spec.effort || '', agentName });
      const warmEntry = warmReuseEnabled ? accel.getWarmSession('antigravity', warmKey, { idleTimeoutMinutes: warmIdleMinutes }) : null;
      const warmResumeId = String(warmEntry?.sessionId || '');
      if (warmResumeId) {
        warmConvIds.add(warmResumeId);
        recordPendingAgyConversation(warmResumeId, {
          warm: true,
          expiresAt: Date.now() + warmIdleMinutes * 60_000
        });
      }

      const runSingleAgyPass = async (passPrompt, { resumeId = '', passPatchPath = changes.patchPath, passExtraReadDirs = changes.extraReadDirs, passTracker = liveTracker, timeoutOverrideMs = 0 } = {}) => {
        let effectiveTimeoutMs = timeoutOverrideMs > 0 ? timeoutOverrideMs : passTimeoutMs;
        let effectiveStallTimeoutMs = timeoutOverrideMs > 0 ? (effectiveBudgetCfg.stallTimeoutMs > 0 ? Math.min(effectiveBudgetCfg.stallTimeoutMs, effectiveTimeoutMs) : 0) : passStallTimeoutMs;
        const execPass = async (convId) => {
          const agyArgs = [];
          const addDirs = new Set();
          if (passPatchPath) addDirs.add(path.dirname(passPatchPath));
          for (const d of passExtraReadDirs || []) addDirs.add(d);
          for (const d of addDirs) agyArgs.push('--add-dir', d);
          if (agentName) agyArgs.push('--agent', agentName);
          if (convId) agyArgs.push('--conversation', convId);
          const cliModel = spec.model ? stripSameAgentPrefix(spec.model) : '';
          if (cliModel && cliModel.toLowerCase() !== 'inherit' && !SUBAGENT_TIERS.has(cliModel.toLowerCase())) {
            agyArgs.push('--model', cliModel);
          } else if (!cliModel && spec.effort) {
            agyArgs.push('--effort', spec.effort);
          }
          agyArgs.push(
            '--disable-slash-commands',
            '--settings', settingsInfo.arg,
            '--print-timeout', `${effectivePrintTimeoutSec}s`,
          '--input-format', 'stream-json',
          '--output-format', 'stream-json',
          '--print='
        );
        const streamInput = `${JSON.stringify({ event: 'user', message: { content: passPrompt } })}\n`;
        let initialTranscriptOffset = 0;
        if (convId && SAFE_CONVERSATION_ID_RE.test(convId)) {
          try {
            const convLogPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
            if (fs.existsSync(convLogPath)) {
              const st = fs.statSync(convLogPath);
              if (st.isFile() && Number.isFinite(st.size) && st.size > 0) initialTranscriptOffset = st.size;
            }
          } catch {}
        }
        return spawnAsyncReview(buildAgyLaunch(target, agyArgs), {
          cwd: effectiveCwd,
          input: streamInput,
          timeoutMs: effectiveTimeoutMs,
          stallTimeoutMs: effectiveStallTimeoutMs,
          model: activeModel,
          agentName,
          heartbeatMs: resolveHeartbeatMs(),
          quiet,
          liveTracker: passTracker,
          resumeConvId: convId,
          initialTranscriptOffset,
          onConversationId: (cid) => {
            if (cid && SAFE_CONVERSATION_ID_RE.test(cid) && !(convId && cid === convId) && !protectedConvIds.has(cid)) {
              createdChildConvIds.add(cid);
              if (effSessionPersistence !== 'keep') recordPendingAgyConversation(cid);
            }
          },
          accel,
          budget: effectiveBudgetCfg,
          coverageReviewed: Array.isArray(shardPlan.reviewedFiles) ? shardPlan.reviewedFiles.length : changes.changedFiles.length,
          coverageTotal: Number(shardPlan.totalFiles) || changes.changedFiles.length,
          deferredCount: Array.isArray(shardPlan.deferredFiles) ? shardPlan.deferredFiles.length : 0
        });
      };
        const trackConv = (r, resumedFromId = '') => {
          const cid = String(r?.conversationId || '').trim();
          if (cid && SAFE_CONVERSATION_ID_RE.test(cid) && !(resumedFromId && cid === resumedFromId) && !protectedConvIds.has(cid)) {
            createdChildConvIds.add(cid);
            if (effSessionPersistence !== 'keep') recordPendingAgyConversation(cid);
          }
          return r;
        };
        const normalizePass = (r) => {
          if (r && !r.parsedError && typeof modelSpecMod?.isInvalidPayloadErrorResponse === 'function' && modelSpecMod.isInvalidPayloadErrorResponse(r.parsedText)) {
            r.parsedError = String(r.parsedText || '').trim().slice(0, 500);
          }
          return r;
        };
        let passRes = trackConv(normalizePass(await execPass(resumeId)), resumeId);
        if (resumeId && isAgyResultFailed(passRes)) {
          if (!quiet) process.stderr.write('[Review Gate] Session --continue failed; falling back to fresh review...\n');
          const retryRemainingMs = attemptDeadline - Date.now();
          if (retryRemainingMs > minFallbackBudgetMs) {
            effectiveTimeoutMs = Math.max(minFallbackBudgetMs, Math.min(effectiveTimeoutMs, retryRemainingMs));
            effectiveStallTimeoutMs = effectiveBudgetCfg.stallTimeoutMs > 0 ? Math.min(effectiveBudgetCfg.stallTimeoutMs, effectiveTimeoutMs) : 0;
            passRes = trackConv(normalizePass(await execPass('')));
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
          thinkingTokens: 0,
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
          agg.thinkingTokens += st.thinkingTokens || 0;
          agg.thinkingChars += st.thinkingChars || 0;
          agg.outputTokens += st.outputTokens || 0;
        }
        return agg;
      };
      const createPassTracker = (passKey) => ({
        update(patch = {}) {
          const prev = passStats.get(passKey) || { reads: 0, thinkingTokens: 0, thinkingChars: 0, outputTokens: 0, lastActivity: '' };
          liveTracker.update(buildAggPassStats(passKey, patch, prev));
        },
        updateThrottled(patch = {}, minIntervalMs = 1000) {
          const prev = passStats.get(passKey) || { reads: 0, thinkingTokens: 0, thinkingChars: 0, outputTokens: 0, lastActivity: '' };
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
            attemptCapMs: Math.min(effectiveBudgetCfg.shardAttemptTimeoutMs, passTimeoutMs),
            reserveMs: 0,
            minMs: minShardBudgetMs
          });
          const r = await runSingleAgyPass(shardPrompt, {
            passPatchPath: shardChanges.patchPath,
            passExtraReadDirs: shardChanges.extraReadDirs,
            passTracker: createPassTracker(shard.id),
            timeoutOverrideMs: shardTimeoutMs
          });
          shardOutputs[shardIdx] = {
            id: shard.id,
            label: shard.label,
            files: shard.files,
            failed: isAgyResultFailed(r),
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
          attemptCapMs: Math.min(effectiveBudgetCfg.shardAttemptTimeoutMs, passTimeoutMs),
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
          synthRes = await runSingleAgyPass(synthPrompt, {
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
      const synthFailed = synthRes ? isAgyResultFailed(synthRes) : false;
      const synthErr = synthRes
        ? (synthRes.parsedError || (synthRes.stalled ? 'Stalled (no progress)' : (synthRes.timedOut ? 'Timed out' : (synthRes.error?.message || (synthRes.status !== 0 ? `exit ${synthRes.status}` : '')))))
        : '';
      const merged = accel.mergeShardResults(
        shardOutputs,
        synthRes ? { failed: synthFailed, text: synthRes.parsedText, error: synthErr } : null
      );
      const totalReads = shardOutputs.reduce((sum, s) => sum + (s?.raw?.reads || 0), 0) + (synthRes?.reads || 0);
      const totalThinkTok = shardOutputs.reduce((sum, s) => sum + (s?.raw?.thinkingTokens || 0), 0) + (synthRes?.thinkingTokens || 0);
      const totalThinkChars = shardOutputs.reduce((sum, s) => sum + (s?.raw?.thinkingChars || 0), 0) + (synthRes?.thinkingChars || 0);
      const totalOutTok = shardOutputs.reduce((sum, s) => sum + (s?.raw?.outputTokens || 0), 0) + (synthRes?.outputTokens || 0);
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
        reads: totalReads,
        thinkingTokens: totalThinkTok,
        thinkingChars: totalThinkChars,
        outputTokens: totalOutTok,
        conversationId: ''
      };
    } else {
      res = await runSingleAgyPass(prompt, { resumeId: warmResumeId || (totalAttempts === 1 ? prevSessionId : '') });
    }

    hasAgyStderrError = /\bAGY_ERROR:/m.test(res.stderr || '');
    emptyOutput = !res.parsedText || !res.parsedText.trim();
    failed = res.timedOut || Boolean(res.error) || res.status !== 0 || Boolean(res.parsedError) || hasAgyStderrError || emptyOutput
      || (typeof modelSpecMod?.isInvalidPayloadErrorResponse === 'function' && modelSpecMod.isInvalidPayloadErrorResponse(res.parsedText));
    if (!failed) {
      accel.clearModelCooldown('antigravity', activeModel);
      if (warmReuseEnabled && !shardPlan.enabled && res.conversationId) {
        const saved = accel.saveWarmSession('antigravity', warmKey, {
          sessionId: res.conversationId,
          model: activeModel,
          effort: spec.effort || '',
          idleTimeoutMinutes: warmIdleMinutes
        });
        if (saved) {
          const warmSid = String(res.conversationId).trim();
          warmConvIds.add(warmSid);
          recordPendingAgyConversation(warmSid, {
            warm: true,
            expiresAt: Date.now() + warmIdleMinutes * 60_000
          });
        }
      }
      break;
    }
    const cls = Array.isArray(res.failedPasses) && res.failedPasses.length > 0
      ? accel.classifyModelFailures(res.failedPasses)
      : accel.classifyModelFailure(res);
    const locked = cls.shouldCooldown && cfg.cooldownMinutes > 0;
    if (locked) {
      accel.markModelCooldown('antigravity', activeModel, {
        cooldownMinutes: cfg.cooldownMinutes,
        reason: cls.reason,
        detail: cls.detail
      });
    }
    if (cls.shouldFallback === false) {
      backendUnavailable = true;
      attemptCandIdx = candidateModels.length;
      if (!quiet) {
        process.stderr.write(`[Review Gate] Backend cli unavailable (${cls.detail || cls.reason}); falling back to next backend...\n`);
      }
      continue;
    }
    if (candIdx + 1 < candidateModels.length) {
      const nextModel = candidateModels[candIdx + 1];
      const lockNote = locked ? `; locked for ${cfg.cooldownMinutes}m` : '';
      process.stderr.write(`[Review Gate] Model ${activeModel} failed (${cls.reason}${cls.detail ? `: ${cls.detail}` : ''})${lockNote}. Falling back to ${nextModel}...\n`);
    }
    }

    if (failed && !opts.hasModelFlag) {
      const fallbackTierSet = hasExplicitNonCliBackends(cfg) ? SUBAGENT_ONLY_TIERS : SUBAGENT_TIERS;
      const tierFallbackRaw = getConfigModels(cfg).find((m) => fallbackTierSet.has(normalizeTierName(m)));
      const tierFallback = tierFallbackRaw ? normalizeTierName(tierFallbackRaw) : '';
      if (tierFallback) {
        process.stderr.write(`[Review Gate] All exact model(s) failed; fallback tier "${tierFallback}" is configured — call invoke_subagent with TypeName: "research", Model: "${tierFallback}", Role: "Independent Reviewer".\n`);
      }
    }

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
            : (hasAgyStderrError
              ? 'AGY_ERROR'
              : (res.parsedError
                ? 'Review error'
                : (emptyOutput ? 'Empty output' : summarizeReviewVerdict(res.parsedText)))))));
    liveTracker?.finish({
      status: failed ? 'error' : 'done',
      verdict,
      reads: res.reads,
      thinkingTokens: res.thinkingTokens,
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
        sessionId: (failed || (!wantContinue && effSessionPersistence !== 'keep' && !warmReuseEnabled)) ? '' : (res.conversationId || ''),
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
    if (!failed && !shardPlan.enabled && res.conversationId && (warmConvIds.has(String(res.conversationId).trim()) || (wantContinue && useCache && !hasUnreadableSnapshot))) {
      const keptId = String(res.conversationId).trim();
      protectedConvIds.add(keptId);
      createdChildConvIds.delete(keptId);
      if (warmConvIds.has(keptId)) {
        recordPendingAgyConversation(keptId, {
          warm: true,
          expiresAt: Date.now() + warmIdleMinutes * 60_000
        });
      } else {
        clearPendingAgyConversations([keptId]);
      }
    }
    const fallbackErrText = [res.parsedError, hasAgyStderrError ? res.stderr : '', res.error?.message].filter(Boolean).join('\n').trim();
    writePendingReviewReport({
      cwd: effectiveCwd,
      gitRoot: changes.gitRoot,
      conversationId: scopedConvId,
      model: activeModel,
      reads: res.reads,
      durationSec: Math.round((Date.now() - runStartedAt) / 1000),
      status: failed ? 'error' : 'done',
      verdict,
      text: (res.parsedText && res.parsedText.trim()) ? res.parsedText : fallbackErrText
    });
    if (res.parsedText) {
      process.stdout.write(res.parsedText.endsWith('\n') ? res.parsedText : `${res.parsedText}\n`);
      if (!quiet && !res.parsedError && !hasAgyStderrError && res.status === 0 && res.parsedText.trim()) {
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
      process.stderr.write(`[Review Gate] Failed to launch ${agyBin}: ${res.error.message}\n`);
      process.exitCode = 1;
      return;
    }
    if (emptyOutput && res.status === 0 && !res.parsedError && !hasAgyStderrError) {
      process.stderr.write('[Review Gate] Reviewer returned empty output\n');
    }
    process.exitCode = res.status !== 0
      ? (res.status ?? 1)
      : ((failed || res.parsedError || hasAgyStderrError || emptyOutput) ? 1 : 0);
  } finally {
    const warmProtectedConvIds = warmReuseEnabled ? warmConvIds : new Set();
    const cleanupProtectedConvIds = new Set([...protectedConvIds, ...warmProtectedConvIds]);
    const orphanConvIds = effSessionPersistence !== 'keep'
      ? collectDeadOrphanAgyConversations(cleanupProtectedConvIds)
      : [];
    const allCleanupIds = [...new Set([...createdChildConvIds, ...orphanConvIds])]
      .filter((id) => !warmProtectedConvIds.has(id));
    const cleanedIds = await cleanupEphemeralAgyConversations(allCleanupIds, {
      mode: effSessionPersistence,
      target,
      protectedConvIds: cleanupProtectedConvIds,
      quiet
    });
    if (cleanedIds.length > 0) clearPendingAgyConversations(cleanedIds);
  }
  }
  } finally {
    if (liveTracker && !liveTracker.isFinished()) {
      liveTracker.finish({ status: 'error', verdict: 'Aborted' });
    }
    liveTracker?.cleanup?.();
    if (settingsInfo.tempDir) {
      try {
        trashDirSafe(settingsInfo.tempDir);
      } catch {
        // Best-effort soft cleanup.
      }
    }
    if (!opts.dryRun) {
      for (const pPath of [changes?.patchPath, ...extraTempPatchPaths]) {
        if (!pPath) continue;
        try {
          if (fs.existsSync(pPath)) {
            fs.writeFileSync(pPath, '', { encoding: 'utf8', mode: 0o600 });
          }
          trashDirSafe(path.dirname(pPath));
        } catch {
          // Best-effort soft cleanup.
        }
      }
    }
    if (!opts.dryRun && packetToCleanup) {
      try {
        if (fs.existsSync(packetToCleanup)) {
          fs.writeFileSync(packetToCleanup, '', { encoding: 'utf8', mode: 0o600 });
        }
        trashDirSafe(path.dirname(packetToCleanup));
      } catch {
        // Best-effort soft cleanup.
      }
    }
    if (!opts.dryRun) {
      pruneStalePackets(getPacketTempRoot({ create: false }));
      pruneStaleReports();
    }
  }
}

function formatShellFileArg(filePath) {
  if (/[$`]/.test(filePath)) {
    return process.platform === 'win32'
      ? `'${filePath.replace(/'/g, "''")}'`
      : `'${filePath.replace(/'/g, "'\\''")}'`;
  }
  return `"${filePath.replace(/"/g, '\\"')}"`;
}

const ORPHAN_LEDGER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ORPHAN_SWEEP_PER_RUN = 40;
const CLI_CLEANUP_BUDGET_MS = 25_000;

function getOrphanLedgerPath() {
  const override = String(process.env.REVIEW_GATE_ORPHAN_LEDGER || '').trim();
  if (override) return path.resolve(override);
  const uidSuffix = (process.platform !== 'win32' && typeof process.getuid === 'function')
    ? `-${process.getuid()}`
    : '';
  return path.join(os.tmpdir(), `agy-review-gate-orphans${uidSuffix}.json`);
}

function readOrphanLedger() {
  const ledgerPath = getOrphanLedgerPath();
  try {
    if (!isOwnedRegularFile(ledgerPath)) return {};
    const st = fs.lstatSync(ledgerPath);
    if (st.size > 512 * 1024) return {};
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

function writeOrphanLedger(entries) {
  const ledgerPath = getOrphanLedgerPath();
  try {
    const now = Date.now();
    const pruned = {};
    for (const [id, meta] of Object.entries(entries || {})) {
      if (!SAFE_CONVERSATION_ID_RE.test(id) || !meta || typeof meta !== 'object') continue;
      const createdAt = Number(meta.createdAt) || 0;
      if (createdAt > 0 && now - createdAt > ORPHAN_LEDGER_TTL_MS) continue;
      pruned[id] = { pid: Number(meta.pid) || 0, createdAt: createdAt || now };
      if (meta.warm === true) {
        pruned[id].warm = true;
        pruned[id].expiresAt = Number(meta.expiresAt) || 0;
      }
    }
    const res = writeLiveFileAtomic(ledgerPath, JSON.stringify(pruned));
    if (res?.failedTmpPath) trashFileSafe(res.failedTmpPath);
  } catch {
    // Best-effort ledger persistence.
  }
}

function recordPendingAgyConversation(convId, { warm = false, expiresAt = 0 } = {}) {
  const id = String(convId || '').trim();
  if (!SAFE_CONVERSATION_ID_RE.test(id)) return;
  const entries = readOrphanLedger();
  const previous = entries[id] && typeof entries[id] === 'object' ? entries[id] : {};
  entries[id] = { pid: process.pid, createdAt: Number(previous.createdAt) || Date.now() };
  if (warm) {
    entries[id].warm = true;
    entries[id].expiresAt = Number(expiresAt) || Date.now();
  } else if (previous.warm === true) {
    entries[id].warm = true;
    entries[id].expiresAt = Number(previous.expiresAt) || 0;
  }
  writeOrphanLedger(entries);
}

function collectDeadOrphanAgyConversations(protectedConvIds = new Set()) {
  const entries = readOrphanLedger();
  const dead = [];
  const now = Date.now();
  for (const [id, meta] of Object.entries(entries)) {
    if (!SAFE_CONVERSATION_ID_RE.test(id) || protectedConvIds.has(id)) continue;
    if (meta?.warm === true) {
      const expiresAt = Number(meta.expiresAt) || 0;
      if (expiresAt > now) continue;
      dead.push(id);
      if (dead.length >= MAX_ORPHAN_SWEEP_PER_RUN) break;
      continue;
    }
    const pid = Number(meta?.pid) || 0;
    if (pid === process.pid || !isPidAlive(pid)) {
      dead.push(id);
      if (dead.length >= MAX_ORPHAN_SWEEP_PER_RUN) break;
    }
  }
  return dead;
}

function clearPendingAgyConversations(convIds) {
  if (!Array.isArray(convIds) || convIds.length === 0) return;
  const toDrop = new Set(convIds.map((id) => String(id || '').trim()).filter(Boolean));
  if (toDrop.size === 0) return;
  const entries = readOrphanLedger();
  let changed = false;
  for (const id of toDrop) {
    if (Object.prototype.hasOwnProperty.call(entries, id)) {
      delete entries[id];
      changed = true;
    }
  }
  if (changed) writeOrphanLedger(entries);
}

async function cleanupEphemeralAgyConversations(convIds, { mode = 'none', target = null, protectedConvIds = new Set(), quiet = true } = {}) {
  if (mode === 'keep' || !Array.isArray(convIds) || convIds.length === 0) return [];
  const targets = [...new Set(convIds.map((id) => String(id || '').trim()).filter((id) => SAFE_CONVERSATION_ID_RE.test(id) && !protectedConvIds.has(id)))];
  if (targets.length === 0) return [];

  const lsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const remainingForCli = [];
  const cleaned = new Set();

  if (lsAddr && csrfToken && typeof fetch === 'function') {
    const lsBase = (/^https?:\/\//i.test(lsAddr) ? lsAddr : `http://${lsAddr}`).replace(/\/+$/, '');
    const endpoint = mode === 'archive'
      ? `${lsBase}/product.v1.ConversationService/UpdateConversation`
      : `${lsBase}/product.v1.ConversationService/DeleteConversation`;
    for (let i = 0; i < targets.length; i++) {
      const id = targets[i];
      try {
        const body = mode === 'archive'
          ? { conversationId: id, annotations: { archived: true } }
          : { conversationId: id };
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrfToken
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(3000)
        });
        if (resp.ok || (mode === 'archive' && resp.status === 404)) {
          cleaned.add(id);
        } else if (resp.status === 401 || resp.status === 403) {
          if (mode === 'none') remainingForCli.push(...targets.slice(i));
          break;
        } else if (mode === 'none') {
          remainingForCli.push(id);
        }
      } catch {
        if (mode === 'none') remainingForCli.push(...targets.slice(i));
        break;
      }
    }
  } else if (mode === 'none') {
    remainingForCli.push(...targets);
  }

  if (mode === 'none' && remainingForCli.length > 0 && target) {
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const forceClean = process.env.REVIEW_GATE_CLEAN_SESSIONS === '1' || process.env.REVIEW_GATE_CLEAN_SESSIONS === 'true';
    const brainRoot = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
    const cliTargets = [];
    for (const id of remainingForCli) {
      if (!UUID_RE.test(id) && !forceClean) {
        cleaned.add(id);
        continue;
      }
      let existsOnDisk = false;
      try { existsOnDisk = fs.existsSync(path.join(brainRoot, id)); } catch { existsOnDisk = false; }
      if (forceClean || lsAddr || existsOnDisk) {
        cliTargets.push(id);
      } else {
        // Already absent on disk; safe to drop from orphan ledger.
        cleaned.add(id);
      }
    }
    const runCleanBatch = (ids) => {
      const launch = buildAgyLaunch(target, ['conversations', 'clean', '--yes', ...ids]);
      execFileSync(launch.cmd, launch.args, {
        env: buildIsolatedAgyChildEnv(),
        encoding: 'utf8',
        timeout: 15_000,
        stdio: ['ignore', 'ignore', 'ignore'],
        windowsHide: true,
        windowsVerbatimArguments: launch.verbatim
      });
    };
    const BATCH_SIZE = 20;
    const cliDeadline = Date.now() + CLI_CLEANUP_BUDGET_MS;
    let abortCli = false;
    for (let i = 0; i < cliTargets.length && !abortCli; i += BATCH_SIZE) {
      if (Date.now() >= cliDeadline) break;
      const batch = cliTargets.slice(i, i + BATCH_SIZE);
      try {
        runCleanBatch(batch);
        for (const id of batch) cleaned.add(id);
      } catch (err) {
        const fatal = err?.code === 'ENOENT' || err?.code === 'ETIMEDOUT';
        if (fatal) {
          if (!quiet) process.stderr.write(`[Review Gate] Cleanup of ephemeral conversations skipped: ${err?.message || 'error'}\n`);
          break;
        }
        if (batch.length > 1) {
          let batchCleaned = 0;
          let consecutiveFailures = 0;
          for (const id of batch) {
            if (Date.now() >= cliDeadline) {
              abortCli = true;
              break;
            }
            try {
              runCleanBatch([id]);
              cleaned.add(id);
              batchCleaned += 1;
              consecutiveFailures = 0;
            } catch (singleErr) {
              consecutiveFailures += 1;
              if (!quiet) process.stderr.write(`[Review Gate] Cleanup of ephemeral conversation ${id} skipped: ${singleErr?.message || 'error'}\n`);
              if (
                singleErr?.code === 'ENOENT'
                || singleErr?.code === 'ETIMEDOUT'
                || (consecutiveFailures >= 5 && batchCleaned === 0)
              ) {
                abortCli = true;
                break;
              }
            }
          }
          if (batchCleaned === 0) abortCli = true;
        } else if (!quiet) {
          process.stderr.write(`[Review Gate] Cleanup of ephemeral conversations skipped: ${err?.message || 'error'}\n`);
        }
      }
    }
  }

  return [...cleaned];
}

async function runPreToolGuard() {
  const raw = await readStdin();
  // Neutral PreToolUse pass-through is empty stdout + exit 0; emitting `{}` without `decision` causes agy to deny.
  const envReadOnly = process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true';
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
  const rawToolName = payload?.toolCall?.name || payload?.tool_name || payload?.toolName || payload?.name || '';
  const toolName = String(rawToolName).trim().toLowerCase();
  if (toolName && READONLY_ALLOWED_TOOLS.has(toolName)) {
    return;
  }
  if (toolName) {
    try {
      const cfg = loadConfig();
      const accel = await getAccel();
      const effMcp = accel.resolveEffectiveMcpConfig(cfg.mcp);
      const rawArgs = payload?.toolCall?.arguments ?? payload?.toolCall?.args ?? payload?.tool_input ?? payload?.input ?? payload?.args ?? {};
      if (accel.isReadOnlyMcpTool(rawToolName, rawArgs, effMcp)) {
        return;
      }
    } catch {}
  }
  process.stdout.write(`${JSON.stringify({
    decision: 'deny',
    reason: READONLY_DENY_REASON
  })}\n`);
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
    if (mod?.shouldYieldReviewGateToLedger) return Boolean(mod.shouldYieldReviewGateToLedger({ cwd, sessionId, agent }));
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
  const argv = process.argv.slice(2);
  const cliOpts = parseReviewGateCliArgs(argv);
  if ((cliOpts.preTool ? 1 : 0) + (cliOpts.run ? 1 : 0) + (cliOpts.report ? 1 : 0) + (cliOpts.clearCooldown ? 1 : 0) > 1) {
    process.stderr.write('[Review Gate] --pre-tool, --run, --report, and --clear-cooldown cannot be combined\n');
    process.exitCode = 2;
    return;
  }
  if (cliOpts.clearCooldown) {
    const accel = await getAccel();
    const target = cliOpts.hasModelFlag && cliOpts.model ? cliOpts.model : '*';
    accel.clearModelCooldown('antigravity', target);
    process.stdout.write(`[Review Gate] Cleared cooldown for ${target === '*' ? 'all models' : target}\n`);
    return;
  }
  if (cliOpts.preTool) {
    await runPreToolGuard();
    return;
  }
  if (cliOpts.report) {
    await runReportHook();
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

  // Yield to Memorix commitment-ledger enforcement before continuation/stop gating.
  let ledgerBypass = false;
  try {
    const ledgerSessionId = String(payload.conversationId || payload.session_id || payload.sessionId || payload.conversation_id || '');
    if (ledgerSessionId) {
      const ledgerCtx = {
        cwd: payload.cwd || payload.workspace_root || payload.project_root || process.cwd(),
        sessionId: ledgerSessionId,
        agent: 'antigravity'
      };
      if (await hasOpenMechanicalLedgerForReview(ledgerCtx)) {
        process.stdout.write('{}\n');
        return;
      }
      ledgerBypass = await consumeMemorixLedgerBypassForReview(ledgerCtx);
    }
  } catch {}

  // Allow multi-round fix -> re-review (including /goal) up to executionNum <= 6,
  // and always stop at executionNum >= 7 or when continuationActive has no executionNum.
  const execNum = Number(payload.executionNum);
  const allowContinuationRecheck = payload.continuationActive === true && Number.isInteger(execNum) && execNum >= 1 && execNum <= 6;
  if ((payload.continuationActive === true && !allowContinuationRecheck && !ledgerBypass) || (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL')) {
    process.stdout.write('{}\n');
    return;
  }

  const config = loadConfig();
  if (!config.enabled) {
    process.stdout.write('{}\n');
    return;
  }

  try {
    const transcriptPath = payload.transcriptPath || payload.transcript_path;
    const steps = getCurrentTurnSteps(transcriptPath);
    await ensureBackendsForModelKeys();
    const analysis = analyzeTurn(steps, config);
    if (analysis.needsReview) {
      try {
        const clearAccel = await getAccel();
        const clearConvId = String(
          payload.conversationId || payload.session_id || payload.sessionId || payload.conversation_id || deriveConversationIdFromTranscript(transcriptPath) || resolveEnvConversationId()
        ).trim();
        clearAccel.clearPartialStopState({ runner: 'antigravity', sessionKey: clearConvId || String(transcriptPath || payload.cwd || 'default') });
      } catch {}
      const targetHint = analysis.files.length ? ` (${analysis.files.map((f) => path.basename(f)).join(', ')})` : '';
      const scriptPath = SELF_SCRIPT.split(path.sep).join('/');
      const packetConvId = String(
        payload.conversationId || payload.session_id || payload.sessionId || payload.conversation_id || deriveConversationIdFromTranscript(transcriptPath) || resolveEnvConversationId()
      ).trim();
      const packetCwd = (typeof payload.cwd === 'string' && payload.cwd.trim())
        || (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string' && payload.workspacePaths[0].trim())
        || process.cwd();
      const accel = await getAccel();
      const modelPlan = accel.planModelCandidates(getConfigModels(config), 'antigravity');
      const activePrimary = modelPlan.candidates[0] || config.model;
      const activePrimaryTier = normalizeTierName(activePrimary);
      const isTierPrimary = SUBAGENT_ONLY_TIERS.has(activePrimaryTier) || (activePrimaryTier === 'inherit' && !hasExplicitNonCliBackends(config));
      const packetPath = !isTierPrimary
        ? writeReviewRequestPacket({
            cwd: packetCwd,
            transcriptPath: transcriptPath || '',
            conversationId: packetConvId,
            files: analysis.files,
            userRequest: extractUserContext(transcriptPath)
          })
        : null;
      const fileArgs = analysis.files.map((f) => formatShellFileArg(f)).join(' ');
      const transcriptArg = transcriptPath ? ` --transcript ${formatShellFileArg(transcriptPath)}` : '';
      const sessionArg = packetConvId ? ` --session ${formatShellFileArg(packetConvId)}` : '';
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
          parallelTierHint = ` (chế độ song song perspective đang bật: hãy gọi đồng thời ${pw} \`invoke_subagent\` trong CÙNG 1 lượt theo các góc nhìn chuyên biệt [${angles}], rồi tổng hợp và loại trùng trước khi kết luận; dùng \`/advisor parallel off\` để tắt)`;
        } else {
          const sw = Math.min(effMaxWorkers, analysis.files.length);
          if (sw >= 2) {
            parallelTierHint = ` (chế độ song song đang bật: hãy gọi đồng thời ${sw} \`invoke_subagent\` trong CÙNG 1 lượt chia theo nhóm file/module, rồi tổng hợp đối chiếu cross-module trước khi kết luận; dùng \`/advisor parallel off\` để tắt)`;
          }
        }
      }
      const invokeHint = isTierPrimary
        ? `Hãy gọi \`invoke_subagent\` với \`TypeName: "research"\` (chỉ đọc), \`Model: "${activePrimary}"\` (dùng \`/advisor\` để đổi model hoặc tắt/bật), \`Role: "Independent Reviewer"\`${parallelTierHint} để review thật kỹ và chuẩn:`
        : `Hãy chạy review độc lập chế độ CHỈ ĐỌC (read-only) bằng đúng model \`${activePrimary}\`${fallbackNote} (tự đính kèm \`git diff\` hoặc nội dung file nếu không có git) qua \`run_command\` với lệnh \`${cliHint}\` (chạy đúng nguyên văn lệnh trên, không tự thêm flag ngoài; đặt \`NotificationTimeoutSeconds: ${DEFAULT_NOTIFICATION_TIMEOUT_SEC}\`; sau khi task chạy nền hoàn tất hãy đọc kết quả review, tự sửa mọi lỗi thật nếu có — nếu phải sửa code hãy chạy review xác nhận lại thêm 1 lượt — rồi mới trả lời kết luận cho người dùng; dùng \`/advisor\` để đổi model hoặc tắt/bật):`;
      const effMcpMode = accel.resolveEffectiveMcpConfig(config.mcp).mode;
      const mcpStopRule = effMcpMode !== 'off'
        ? '1) Advisor/Reviewer CHỈ ĐƯỢC đọc file, soi `git diff`, gọi MCP tool CHỈ ĐỌC (`gitnexus`, `context7`, `memorix` tra cứu chỉ đọc, Atlassian `get`/`search` nếu bật) và phân tích, đánh giá, nhận xét, review — TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, KHÔNG chạy test suite hay lệnh thay đổi trạng thái, KHÔNG gọi MCP ghi/xóa hay web/browser. Đọc không giới hạn số file liên quan theo dấu vết phụ thuộc (`read_file`/`view_file`, `grep_search`, `find_by_name`, `list_dir`) và đối chiếu đúng/đủ với yêu cầu người dùng;'
        : '1) Advisor/Reviewer CHỈ ĐƯỢC đọc file, soi `git diff` và phân tích, đánh giá, nhận xét, review — TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, KHÔNG chạy test suite hay lệnh thay đổi trạng thái, KHÔNG gọi MCP/web/browser. Đọc không giới hạn số file liên quan theo dấu vết phụ thuộc (`read_file`/`view_file`, `grep_search`, `find_by_name`, `list_dir`) và đối chiếu đúng/đủ với yêu cầu người dùng;';
      process.stdout.write(`${JSON.stringify({
        decision: 'continue',
        reason: [
          `[Review Gate] Bạn vừa sửa file${targetHint} nhưng chưa có review độc lập.`,
          invokeHint,
          mcpStopRule,
          '2) Nếu ổn và đáp ứng đúng yêu cầu thì trả `OK — no issues`; nếu có lỗi/rủi ro/lệch yêu cầu thì liệt kê ĐẦY ĐỦ (không giới hạn số dòng) kèm mức `[Critical]`/`[High]`/`[Medium]`, `file:line`, nguyên nhân và hướng sửa;',
          '3) Chỉ agent chính mới sửa lại file nếu có lỗi thật — PHẢI tự sửa NGAY toàn bộ các lỗi hợp lệ, kiểm chứng và chạy review lại cho tới khi sạch lỗi trước khi dừng (TUYỆT ĐỐI KHÔNG dừng lại giữa chừng để hỏi người dùng xác nhận như "vá đi?" hay chờ lệnh tiếp, trừ khi gặp thao tác phá hủy hoặc ngoài workspace);',
          '4) Ngay sau khi có kết quả review, agent chính PHẢI hiển thị cho người dùng bằng ngôn ngữ tự nhiên TRONG CÙNG LƯỢT với lệnh gọi tool sửa file đầu tiên (không xuất text trần rồi kết thúc lượt) về kết quả review và các điểm sẽ sửa/bác bỏ rồi tiến hành sửa ngay, không âm thầm sửa mà không báo. Ở câu trả lời kết luận cuối cùng, PHẢI giữ trọng tâm trả lời đúng yêu cầu của phiên chính, chỉ nhắc ngắn gọn (1–3 ý) các vấn đề đã phát hiện và sửa qua các vòng Review Gate.'
        ].join(' ')
      })}\n`);
      return;
    }
    if (analysis.hadReviewAfterEdit) {
      const payloadConvId = String(
        payload.conversationId || payload.session_id || payload.sessionId || payload.conversation_id || deriveConversationIdFromTranscript(transcriptPath) || resolveEnvConversationId()
      ).trim();
      const convKey = payloadConvId || String(transcriptPath || payload.cwd || 'default');
      const convHash = crypto.createHash('sha1').update(convKey).digest('hex').slice(0, 12);
      const nudgedPath = path.join(os.tmpdir(), `agy-review-gate-nudged-${convHash}.json`);
      let nudgedIds = [];
      try {
        if (isOwnedRegularFile(nudgedPath)) {
          const parsed = JSON.parse(fs.readFileSync(nudgedPath, 'utf8'));
          if (parsed && Array.isArray(parsed.nudgedIds)) {
            nudgedIds = parsed.nudgedIds.filter((x) => typeof x === 'string');
          }
        }
      } catch {}
      const nudgedSet = new Set(nudgedIds);

      const subRes = collectSubagentTranscriptReports(transcriptPath, 0);
      const now = Date.now();
      const sessionFloorMs = Number.isFinite(subRes.sessionFloorMs) ? subRes.sessionFloorMs : (now - REPORT_TTL_MS);
      const effectiveFloorMs = Number.isFinite(analysis.lastEditAtMs)
        ? Math.max(sessionFloorMs, analysis.lastEditAtMs)
        : sessionFloorMs;
      const candidateDirs = [];
      if (payload.cwd) candidateDirs.push(payload.cwd);
      if (Array.isArray(payload.workspacePaths)) {
        for (const wp of payload.workspacePaths) {
          if (typeof wp === 'string' && wp.trim()) candidateDirs.push(wp.trim());
        }
      }
      if (candidateDirs.length === 0) candidateDirs.push(process.cwd());
      const gitRootCache = new Map();
      const seenKeys = new Set();
      const seenReportIds = new Set();
      const allReports = [];
      for (const r of subRes.reports) {
        if (!r || !r.id || seenReportIds.has(r.id)) continue;
        if (now - r.createdAt > REPORT_TTL_MS || r.createdAt < effectiveFloorMs) continue;
        seenReportIds.add(r.id);
        allReports.push(r);
      }
      for (const dir of candidateDirs) {
        const roots = [dir];
        const gr = findGitRootCached(dir, gitRootCache);
        if (gr) roots.push(gr);
        for (const rDir of roots) {
          const key = computeLiveWorkspaceKey(rDir);
          if (!key || seenKeys.has(key)) continue;
          seenKeys.add(key);
          const convSuffix = payloadConvId ? `-${crypto.createHash('sha1').update(payloadConvId).digest('hex').slice(0, 12)}` : '';
          const candidateReportPaths = payloadConvId
            ? [
                path.join(os.tmpdir(), `${REPORT_FILE_PREFIX}-${key}${convSuffix}.json`),
                path.join(os.tmpdir(), `${REPORT_FILE_PREFIX}-${key}.json`)
              ]
            : [path.join(os.tmpdir(), `${REPORT_FILE_PREFIX}-${key}.json`)];
          for (const reportPath of candidateReportPaths) {
            try {
              if (!isOwnedRegularFile(reportPath)) continue;
              const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
              if (!parsed || !Array.isArray(parsed.reports)) continue;
              for (const r of parsed.reports) {
                if (!r || typeof r !== 'object' || !r.id || !Number.isFinite(r.createdAt) || seenReportIds.has(r.id)) continue;
                if (now - r.createdAt > REPORT_TTL_MS || r.createdAt < effectiveFloorMs) continue;
                if (r.conversationId && r.conversationId !== payloadConvId) continue;
                seenReportIds.add(r.id);
                allReports.push(r);
              }
            } catch {}
          }
        }
      }
      allReports.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
      // If a newer completed CLI report is `OK — no issues`, it supersedes older CLI reports before it
      // (never let parallel subagent workers in the same batch mask each other's findings).
      const isSubagentReport = (r) => Boolean(r && (r.source === 'subagent' || String(r.id || '').startsWith('subagent:')));
      let latestOkCliCreatedAt = -1;
      for (const r of allReports) {
        if (r && !isSubagentReport(r) && r.status === 'done' && /^OK\s*(?:—|--|-)\s*no issues/i.test(String(r.verdict || '').trim())) {
          if (Number(r.createdAt) > latestOkCliCreatedAt) latestOkCliCreatedAt = Number(r.createdAt);
        }
      }
      // Check all reports after the last edit (and after any newer OK CLI report); only nudge on completed reports
      // with real findings, never on runner errors or empty output.
      const isPartialReport = (r) => {
        const v = String(r?.verdict || '').trim();
        const t = String(r?.text || '');
        return /^PARTIAL\s*[—–-]\s*reviewed\s+\d+\/\d+;/i.test(v)
          || /\bPARTIAL\s*[—–-]\s*reviewed\s+\d+\/\d+;\s*deferred:/i.test(t);
      };
      const eligibleReports = allReports.filter((r) => {
        if (!r || r.status !== 'done' || !r.id) return false;
        if (!isSubagentReport(r) && latestOkCliCreatedAt > 0 && Number(r.createdAt) <= latestOkCliCreatedAt) return false;
        const v = String(r.verdict || '').trim();
        if (!v || /^Empty output$/i.test(v) || /^OK\s*(?:—|--|-)\s*no issues/i.test(v)) return false;
        return true;
      });
      const unresolvedReports = eligibleReports.filter((r) => {
        if (nudgedSet.has(r.id)) return false;
        if (isPartialReport(r) && !/\[(?:Critical|High|Medium)\]/i.test(String(r.text || ''))) return false;
        return /^Issues found\b/i.test(String(r.verdict || '').trim()) || /\[(?:Critical|High|Medium)\]/i.test(String(r.text || ''));
      });
      if (unresolvedReports.length > 0) {
        const nextNudged = [...nudgedIds, ...unresolvedReports.map((r) => r.id)].slice(-50);
        const saveRes = writeLiveFileAtomic(nudgedPath, `${JSON.stringify({ version: 1, nudgedIds: nextNudged })}\n`);
        if (saveRes.failedTmpPath) trashFileSafe(saveRes.failedTmpPath);
        const verdictSummary = unresolvedReports.map((r) => String(r.verdict || '').trim() || 'Issues found').join('; ');
        process.stdout.write(`${JSON.stringify({
          decision: 'continue',
          reason: `[Review Gate] Kết quả review độc lập gần nhất vẫn còn lỗi/vấn đề chưa được xử lý (\`${verdictSummary}\`). Bạn PHẢI tự sửa NGAY toàn bộ các lỗi hợp lệ TRONG CÙNG LƯỢT với bản tóm tắt kết quả (TUYỆT ĐỐI KHÔNG dừng lại hỏi xác nhận như "vá đi?" hay "tiếp tục không?"), kiểm chứng rồi chạy review xác nhận lại cho tới khi sạch lỗi. Chỉ được bỏ qua một mục nếu giải trình rõ lý do bác bỏ (false positive). Ở câu trả lời kết luận cuối cùng, PHẢI giữ trọng tâm trả lời đúng yêu cầu của phiên chính, chỉ nhắc ngắn gọn (1–3 ý) các vấn đề đã phát hiện và sửa qua các vòng Review Gate.`
        })}\n`);
        return;
      }
      const stopAccel = await getAccel();
      const latestEligible = eligibleReports[eligibleReports.length - 1] || null;
      if (latestEligible && isPartialReport(latestEligible)) {
        const partialBudget = stopAccel.resolveRunnerBudgetConfig({ cfg: config, defaultTimeoutMs: DEFAULT_TIMEOUT_MS });
        const partialDecision = stopAccel.evaluatePartialStop({
          text: `${String(latestEligible.verdict || '')}\n${String(latestEligible.text || '')}`,
          runner: 'antigravity',
          sessionKey: convKey,
          maxBlocks: partialBudget.maxPartialStopBlocks
        });
        if (partialDecision.action === 'block') {
          process.stdout.write(`${JSON.stringify({ decision: 'continue', reason: partialDecision.reason })}\n`);
          return;
        }
        if (partialDecision.action === 'failopen') {
          const useLegacyUserMarkdown = process.env.REVIEW_GATE_AGY_USER_MARKDOWN === '1' || process.env.REVIEW_GATE_AGY_USER_MARKDOWN === 'true';
          const systemMessagePayload = useLegacyUserMarkdown
            ? { systemMessage: '', metadata: { user_markdown: partialDecision.reason } }
            : { systemMessage: partialDecision.reason };
          process.stdout.write(`${JSON.stringify({ injectSteps: [{ systemMessage: systemMessagePayload }] })}\n`);
          return;
        }
      } else {
        stopAccel.clearPartialStopState({ runner: 'antigravity', sessionKey: convKey });
      }
    }
  } catch {
    // Fail-open so a hook error never locks the CLI session.
  }

  process.stdout.write('{}\n');
}

main();
