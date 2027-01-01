#!/usr/bin/env node
// Headless CLI review runner for OpenCode (`--run`): enforces strictly read-only
// `advisor-readonly` + `REVIEW_GATE_READONLY=1`, 30m timeout, raised context budgets,
// and live `stderr` thinking/tool/heartbeat telemetry.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const _SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const _ACCEL_LOCAL = path.join(_SELF_DIR, 'review-gate-accel.mjs');
const _ACCEL_COMMON = path.join(_SELF_DIR, '..', 'common', 'review-gate-accel.mjs');
const accel = await import(pathToFileURL(fs.existsSync(_ACCEL_LOCAL) ? _ACCEL_LOCAL : _ACCEL_COMMON).href);
const _BACKENDS_LOCAL = path.join(_SELF_DIR, 'review-gate-backends.mjs');
const _BACKENDS_COMMON = path.join(_SELF_DIR, '..', 'common', 'review-gate-backends.mjs');
let _backendsPromise = null;
async function getBackends() {
  if (!_backendsPromise) {
    _backendsPromise = import(pathToFileURL(fs.existsSync(_BACKENDS_LOCAL) ? _BACKENDS_LOCAL : _BACKENDS_COMMON).href);
  }
  return _backendsPromise;
}

const DEFAULT_CONFIG = {
  enabled: true,
  model: 'inherit',
  models: ['inherit'],
  cooldownMinutes: 30,
  parallel: { ...accel.DEFAULT_PARALLEL_CONFIG }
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
const PACKET_DIR_PREFIX = 'opencode-review-gate-pkt-';
const MAX_REPO_FILES = 2_000;
const MAX_INLINE_UNTRACKED_FILES = 50;
const DEFAULT_TIMEOUT_SEC = 1800;
const DEFAULT_TIMEOUT_MS = (DEFAULT_TIMEOUT_SEC + 10) * 1000;
const DEFAULT_HEARTBEAT_MS = 15_000;
const SELF_SCRIPT = fileURLToPath(import.meta.url);
const RUN_KNOWN_FLAGS = new Set([
  '--run', '--clear-cooldown', '--dry-run', '--model', '--cwd', '--files', '--max-inline-chars',
  '--transcript', '--session', '--session-id', '--task', '--task-file', '--packet',
  '--full', '--no-cache', '--reset-checkpoint', '--continue', '--no-shard', '--no-precheck', '--'
]);

const LIVE_STATUS_PREFIX = 'opencode-review-gate-live';
const LIVE_STALE_MS = 60_000;
const LIVE_FINISHED_TTL_MS = 20_000;
const LIVE_TICK_MS = 2000;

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
  if (existingUnsafe) return { ok: false, permanentError: true, failedTmpPath: '' };
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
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

function computeLiveWorkspaceKey(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return '';
  let resolved = path.resolve(dirPath);
  try { resolved = fs.realpathSync(resolved); } catch {}
  const norm = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return createHash('sha1').update(norm).digest('hex').slice(0, 12);
}

function isLivePidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

// Writes live progress for the OpenCode TUI HUD (`plugins/hud-activity/tui.tsx`), which polls
// `<tmp>/opencode-review-gate-live-<workspaceHash>.json` and renders the elapsed timer.
function createLiveStatusTracker({ cwd = '', gitRoot = '', model = '', sessionId = '', backend = '' } = {}) {
  const targetFiles = [];
  const seenKeys = new Set();
  for (const dir of [cwd, gitRoot]) {
    const key = computeLiveWorkspaceKey(dir);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    targetFiles.push(path.join(os.tmpdir(), `${LIVE_STATUS_PREFIX}-${key}.json`));
  }
  let finished = false;
  let lastThrottledAt = 0;
  const disabledTargets = new Set();
  const pendingTrashTmpFiles = [];
  const flushPendingTrashTmpFiles = () => {
    while (pendingTrashTmpFiles.length > 0) {
      const p = pendingTrashTmpFiles.shift();
      try { trashFileSafe(p); } catch {}
    }
  };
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
            const keepRunning = entry.status === 'running' && Number.isFinite(entry.updatedAt) && now - entry.updatedAt < LIVE_STALE_MS && isLivePidAlive(pidNum);
            const keepDone = entry.status !== 'running' && (entry.status === 'done' || entry.status === 'error') && Number.isFinite(entry.finishedAt) && now - entry.finishedAt <= LIVE_FINISHED_TTL_MS;
            if (keepRunning || keepDone) runs[k] = entry;
          }
        }
      } catch {
        runs = {};
      }
      runs[selfKey] = { ...state };
      // Best-effort HUD telemetry: atomic write + ownership guard; never fail the review because of it.
      const res = writeLiveFileAtomic(filePath, `${JSON.stringify({ version: 1, runs })}\n`);
      if (res.failedTmpPath) {
        pendingTrashTmpFiles.push(res.failedTmpPath);
        if (pendingTrashTmpFiles.length >= 64) flushPendingTrashTmpFiles();
      }
      if (res.permanentError) disabledTargets.add(filePath);
    }
  };
  return {
    update(patch = {}) {
      if (finished) return;
      writeSnapshot(patch);
    },
    updateThrottled(patch = {}, minIntervalMs = 400) {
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
      flushPendingTrashTmpFiles();
    }
  };
}

function getConfigPath() {
  if (process.env.OPENCODE_REVIEW_GATE_CONFIG) return process.env.OPENCODE_REVIEW_GATE_CONFIG;
  if (process.env.REVIEW_GATE_CONFIG) return process.env.REVIEW_GATE_CONFIG;
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'review-gate.json');
}

function isInheritWithEffortOpenCode(rawModel) {
  const val = String(rawModel || '').trim().replace(/^opencode:/i, '');
  return /^inherit[:\#](?:low|medium|high|xhigh|max)$/i.test(val);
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
  return val.toLowerCase() === 'inherit' ? 'inherit' : val;
}

async function canonicalizeConfiguredModelForRunner(rawModel, runner, configModels) {
  const raw = String(rawModel || '').trim();
  if (!raw) return '';
  const list = Array.isArray(configModels) ? configModels.filter((m) => typeof m === 'string' && m.trim()) : [];
  if (list.length === 0) return raw;
  try {
    const backends = await getBackends();
    if (typeof backends?.normalizeModelKey === 'function') {
      const targetKey = backends.normalizeModelKey(raw, runner);
      const match = list.find((m) => backends.normalizeModelKey(m, runner) === targetKey);
      if (match) return match;
    }
  } catch {}
  const lower = raw.toLowerCase();
  const match = list.find((m) => m.toLowerCase() === lower);
  return match || raw;
}

function getConfigModels(config) {
  if (Array.isArray(config?.models) && config.models.length > 0) return config.models;
  const m = typeof config?.model === 'string' ? config.model.trim() : '';
  return m ? [m] : [DEFAULT_CONFIG.model];
}

function loadConfig() {
  try {
    const raw = fs.readFileSync(getConfigPath(), 'utf8');
    const parsed = JSON.parse(raw);
    return accel.normalizeReviewGateConfig(parsed, {
      defaultModel: DEFAULT_CONFIG.model,
      validateModel: isValidConfiguredModel,
      normalizeModel: normalizeConfiguredModel
    });
  } catch {
    return { ...DEFAULT_CONFIG, models: [...DEFAULT_CONFIG.models], parallel: { ...accel.DEFAULT_PARALLEL_CONFIG } };
  }
}

function parseCliArgs(argv) {
  const out = {
    run: false,
    clearCooldown: false,
    dryRun: false,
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
    sessionId: '',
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
    else if (a === '--session') { const { value, nextIdx } = consumeValue(i); if (value !== null) out.sessionId = value.trim(); i = nextIdx; }
    else if (a.startsWith('--session-id=')) out.sessionId = a.slice('--session-id='.length).trim();
    else if (a === '--session-id') { const { value, nextIdx } = consumeValue(i); if (value !== null) out.sessionId = value.trim(); i = nextIdx; }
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
    }
  }
  return out;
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
    const homeCache = path.join(os.homedir(), '.cache', 'opencode-review-gate');
    try {
      fs.mkdirSync(homeCache, { recursive: true, mode: 0o700 });
      return homeCache;
    } catch {}
  }
  return os.tmpdir();
}

function writeRollingPatchFile(content) {
  const dir = fs.mkdtempSync(path.join(getPatchTempRoot(), 'opencode-review-gate-'));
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
  const fallback = path.join(os.tmpdir(), 'opencode-review-gate-packets');
  if (override) {
    const dir = path.resolve(override);
    if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  const cacheSub = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'opencode-review-gate', 'packets')
    : (process.platform !== 'win32'
      ? path.join(os.homedir(), '.cache', 'opencode-review-gate', 'packets')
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
      return actualRoot === norm(realPathOrResolve(path.join(os.tmpdir(), 'opencode-review-gate-packets')));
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

const WIN_TRASH_FILE_PS = [
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  'foreach ($p in @($env:REVIEW_GATE_TRASH_PATHS | ConvertFrom-Json)) {',
  '  if ($p) { try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin) } catch {} }',
  '}'
].join('; ');

function trashFileSafe(filePath) {
  if (!filePath) return;
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return;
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
      return;
    } catch {}
  }
  for (const [cmd, args] of [['gio', ['trash', filePath]], ['trash-put', [filePath]]]) {
    try {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'ignore', 'ignore'] });
      if (r.status === 0) return;
    } catch {}
  }
  const xdgDataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  const xdgTrashFiles = path.join(xdgDataHome, 'Trash', 'files');
  const xdgTrashInfo = path.join(xdgDataHome, 'Trash', 'info');
  try {
    fs.mkdirSync(xdgTrashFiles, { recursive: true });
    fs.mkdirSync(xdgTrashInfo, { recursive: true });
    const name = `${path.basename(filePath)}.${Date.now()}`;
    const info = `[Trash Info]\nPath=${encodeURI(filePath)}\nDeletionDate=${new Date().toISOString().slice(0, 19)}\n`;
    fs.writeFileSync(path.join(xdgTrashInfo, `${name}.trashinfo`), info, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(filePath, path.join(xdgTrashFiles, name));
    return;
  } catch {
    // Ignore EXDEV across tmpfs/home filesystems; content was already zeroed.
  }
  // Content was already zeroed by writeLiveFileAtomic; leave the empty temp for OS cleanup if soft-delete is unavailable.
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

function extractStepTextValue(step) {
  const raw = step?.message?.content ?? step?.content ?? step?.parts ?? step?.text;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        if (part.type && part.type !== 'text' && part.type !== 'input_text') return '';
        return typeof part.text === 'string' ? part.text : '';
      })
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
      try { step = JSON.parse(line); } catch { continue; }
      if (!step || step.isMeta === true) continue;
      const isUser = step.source === 'USER_EXPLICIT'
        || step.role === 'user'
        || step.type === 'user'
        || step.message?.role === 'user';
      if (!isUser) continue;
      const rawContent = step.message?.content ?? step.content ?? step.parts;
      if (Array.isArray(rawContent) && rawContent.length > 0 && rawContent.every((c) => c && c.type === 'tool_result')) {
        continue;
      }
      let text = extractStepTextValue(step).trim();
      if (!text) continue;
      if (
        text.startsWith('<SYSTEM_MESSAGE>') ||
        text.startsWith('Stop hook blocked termination:') ||
        text.startsWith('[Review Gate]') ||
        text.startsWith('[Memorix Gate]') ||
        text.startsWith('[CHECK-IN REQUIRED]')
      ) {
        continue;
      }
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

function collectChanges({ cwd, files, maxInlineChars = MAX_INLINE_CHARS }) {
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
  const repoLabels = new Map();
  for (const root of repoGroups.keys()) {
    const base = path.basename(root);
    const duplicate = [...repoGroups.keys()].some((other) => other !== root && path.basename(other) === base);
    repoLabels.set(root, duplicate ? `${base}#${createHash('sha1').update(root).digest('hex').slice(0, 6)}` : base);
  }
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

  for (const [canonicalGitRoot, inRepoFiles] of repoGroups.entries()) {
    const isWholeRepo = inRepoFiles.length === 0;
    const repoPrefix = multiRepo ? `${repoLabels.get(canonicalGitRoot)}/` : '';
    const repoSuffix = multiRepo ? ` (${repoLabels.get(canonicalGitRoot)})` : '';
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
    if (GENERATED_FILE_RE.test(display)) sections.push(`[Skipped generated/lockfile (no git diff): ${display}]`);
    else if (fs.existsSync(abs)) {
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
    } else sections.push(`=== FILE (deleted/missing): ${display} ===`);
  }

  const editedDirs = new Set();
  for (const [canonicalGitRoot, inRepoFiles] of repoGroups.entries()) {
    const repoPrefix = multiRepo ? `${repoLabels.get(canonicalGitRoot)}/` : '';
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
    const repoPrefix = multiRepo ? `${repoLabels.get(canonicalGitRoot)}/` : '';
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
    ? [...repoGroups.keys()].sort().map((r) => `${path.basename(r)}:${runGit(['rev-parse', 'HEAD'], r)?.trim() || ''}`).join('|')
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

function buildInlineReviewPrompt(changes, { userRequest = '', taskNotes = '', promptTemplate = null } = {}) {
  const readOnlyRule = 'STRICT READ-ONLY MODE: You are ONLY permitted to inspect/read files (`read`, `grep`, `glob`) and perform analysis, evaluation, critique, feedback, and review. NEVER edit, create, write, or delete files, NEVER execute shell commands or tests, NEVER browse the web, and NEVER spawn subagents — leave all fixes to the main agent.';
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
      `Read "${changes.patchPath}" and any related source/config/test files needed using read/grep/glob.`,
      readOnlyRule, ...criteriaBlock, '', ...contextBlocks, changes.text
    ].join('\n');
  }
  return [
    `Independent Reviewer: ${changes.partial ? 'Changes are shown below (some oversized/omitted files were truncated or partial).' : 'ALL diff changes to review are provided inline below (100% complete).'}`,
    readOnlyRule, ...criteriaBlock, '', ...contextBlocks, changes.text
  ].join('\n');
}

function resolveReadOnlyAgentName(cwd, gitRoot) {
  const override = (process.env.REVIEW_GATE_AGENT || '').trim();
  if (override) {
    const lower = override.toLowerCase();
    if (lower === 'none' || lower === 'off' || lower === '0' || lower === 'false') return '';
    return SAFE_MODEL_RE.test(override) ? override : '';
  }
  const candidates = [path.join(os.homedir(), '.config', 'opencode', 'agents')];
  if (cwd) candidates.push(path.join(realPathOrResolve(cwd), '.opencode', 'agents'));
  if (gitRoot && realPathOrResolve(gitRoot) !== realPathOrResolve(cwd || process.cwd())) {
    candidates.push(path.join(realPathOrResolve(gitRoot), '.opencode', 'agents'));
  }
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'advisor-readonly.md'))) return 'advisor-readonly';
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

function spawnOpenCodeReview(launch, { cwd, input, timeoutMs, stallTimeoutMs = 0, model, agentName, heartbeatMs, quiet, extraEnv = {}, liveTracker = null, budget = null, coverageReviewed = undefined, coverageTotal = undefined, deferredCount = undefined }) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stalled = false;
    let sawJson = false;
    let currentMsgId = null;
    let currentTextParts = [];
    let lastNonEmptyText = '';
    let finalError = '';
    let rawFallback = '';
    let stderr = '';
    let lineBuf = '';
    let hardTimer = null;
    let heartbeatTimer = null;
    const startTime = Date.now();
    let toolCount = 0;
    const activeToolSigs = new Map();
    let totalThinkingChars = 0;
    let totalReasoningTokens = 0;
    let totalOutputTokens = 0;
    let lastActivity = 'initializing';
    let lastThinkEmitAt = 0;
    let thinkBuf = '';
    const seenToolCalls = new Set();
    const seenReasoningLenByPartId = new Map();
    const seenTextLenByPartId = new Map();
    let emittedStepStart = false;
    let inThinkTag = false;
    let thinkTagBuf = '';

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
      noteProgress({ kind: 'thinking', thinkingChars: totalThinkingChars, reads: toolCount, lastActivity: 'thinking' });
      liveTracker?.updateThrottled({ lastActivity: 'thinking', lastThinking: clean.slice(-200), thinkingChars: totalThinkingChars, reads: toolCount });
      const shouldFlush = (lastThinkEmitAt === 0 && (clean.length >= 40 || (thinkBuf.includes('\n') && clean.length >= 12)))
        || (lastThinkEmitAt > 0 && now - lastThinkEmitAt >= 3000 && clean.length >= 12);
      if (shouldFlush) flushThinking(12);
    };

    const routeInlineThinkText = (rawChunk) => {
      let remaining = thinkTagBuf + String(rawChunk || '');
      thinkTagBuf = '';
      const outParts = [];
      while (remaining) {
        if (inThinkTag) {
          const closeMatch = remaining.match(/<\/think>/i);
          if (closeMatch && closeMatch.index !== undefined) {
            const closeIdx = closeMatch.index;
            const inner = remaining.slice(0, closeIdx);
            if (inner) {
              totalThinkingChars += inner.length;
              pushThinking(inner);
            }
            flushThinking(4);
            inThinkTag = false;
            remaining = remaining.slice(closeIdx + closeMatch[0].length);
          } else {
            const partialClose = remaining.match(/<(?:\/(?:t(?:h(?:i(?:n(?:k)?)?)?)?)?)?$/i);
            if (partialClose) {
              const inner = remaining.slice(0, partialClose.index);
              if (inner) {
                totalThinkingChars += inner.length;
                pushThinking(inner);
              }
              thinkTagBuf = partialClose[0];
            } else {
              totalThinkingChars += remaining.length;
              pushThinking(remaining);
            }
            remaining = '';
          }
        } else {
          const openMatch = remaining.match(/<think>/i);
          if (openMatch && openMatch.index !== undefined) {
            const openIdx = openMatch.index;
            const before = remaining.slice(0, openIdx);
            if (before) outParts.push(before);
            inThinkTag = true;
            remaining = remaining.slice(openIdx + openMatch[0].length);
          } else {
            const partialOpen = remaining.match(/<(?:t(?:h(?:i(?:n(?:k)?)?)?)?)?$/i);
            if (partialOpen) {
              const before = remaining.slice(0, partialOpen.index);
              if (before) outParts.push(before);
              thinkTagBuf = partialOpen[0];
            } else {
              outParts.push(remaining);
            }
            remaining = '';
          }
        }
      }
      return outParts.join('');
    };

    const commitStepText = () => {
      if (thinkTagBuf && !inThinkTag) {
        currentTextParts.push(thinkTagBuf);
      } else if (thinkTagBuf && inThinkTag) {
        totalThinkingChars += thinkTagBuf.length;
        pushThinking(thinkTagBuf);
      }
      thinkTagBuf = '';
      inThinkTag = false;
      const joined = currentTextParts.join('');
      if (joined.trim()) lastNonEmptyText = joined;
      if (lastNonEmptyText.trim()) liveTracker?.updateThrottled({ lastMessage: lastNonEmptyText.replace(/\s+/g, ' ').trim().slice(-200) });
      currentTextParts = [];
    };

    const stallInfo = stallTimeoutMs > 0 ? `, stall: ${Math.round(stallTimeoutMs / 1000)}s` : '';
    emitProgress(`Starting OpenCode read-only review (model: ${model}, agent: ${agentName || 'explore'}, timeout: ${Math.round(timeoutMs / 1000)}s${stallInfo})...`);

    const child = spawn(launch.cmd, launch.args, {
      cwd,
      env: {
        ...process.env,
        ...extraEnv,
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
      runner: 'opencode',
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
      runner: 'opencode',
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
    const noteProgress = (event) => { try { progressTracker.note(event); } catch {} };

    if (heartbeatMs > 0) {
      heartbeatTimer = setInterval(() => {
        const thinkMeta = totalReasoningTokens > 0
          ? `, reasoning: ${totalReasoningTokens} tok`
          : (totalThinkingChars > 0 ? `, thinking: ${totalThinkingChars} chars` : '');
        liveTracker?.update({ lastActivity, reads: toolCount, thinkingChars: totalThinkingChars, thinkingTokens: totalReasoningTokens });
        emitProgress(`[${formatElapsed(Date.now() - startTime)}] Still reviewing (model: ${model}, tools: ${toolCount}${thinkMeta}, last: ${lastActivity})...`);
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    }

    const finish = (status, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      try { progressTracker.stop(); } catch {}
      try { warningWatcher.stop(); } catch {}
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      if (thinkTagBuf && !inThinkTag) currentTextParts.push(thinkTagBuf);
      else if (thinkTagBuf && inThinkTag) {
        totalThinkingChars += thinkTagBuf.length;
        pushThinking(thinkTagBuf);
      }
      thinkTagBuf = '';
      inThinkTag = false;
      flushThinking(4);
      const elapsed = formatElapsed(Date.now() - startTime);
      const thinkMeta = totalReasoningTokens > 0
        ? `, reasoning: ${totalReasoningTokens} tok`
        : (totalThinkingChars > 0 ? `, thinking: ${totalThinkingChars} chars` : '');
      emitProgress(
        stalled
          ? `[${elapsed}] Stalled (no progress for ${Math.round(stallTimeoutMs / 1000)}s; tools: ${toolCount}${thinkMeta})`
          : (timedOut
            ? `[${elapsed}] Timed out after ${Math.round(timeoutMs / 1000)}s (tools: ${toolCount}${thinkMeta})`
            : `[${elapsed}] Done (tools: ${toolCount}${thinkMeta})`)
      );
      const curText = currentTextParts.join('');
      const bestText = curText.trim() ? curText : lastNonEmptyText;
      const parsedText = sawJson ? bestText : rawFallback;
      resolve({ status, parsedText, parsedError: finalError, stdout: sawJson ? '' : rawFallback, stderr, error, timedOut, stalled, sessionId });
    };

    let sessionId = '';
    const inspectLine = (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      try {
        const obj = JSON.parse(trimmed);
        if (!obj || typeof obj !== 'object') return;
        sawJson = true;
        const candSid = obj.sessionID || obj.session_id || obj.part?.sessionID || obj.properties?.sessionID;
        if (!sessionId && typeof candSid === 'string' && candSid.trim()) {
          sessionId = candSid.trim();
        }
        const part = obj.part || obj.properties?.part;
        const delta = typeof obj.delta === 'string'
          ? obj.delta
          : (typeof obj.properties?.delta === 'string'
            ? obj.properties.delta
            : (typeof part?.delta === 'string' ? part.delta : ''));
        const msgId = obj.messageID || part?.messageID || null;
        if (obj.type === 'error' || obj.type === 'session.error' || (!obj.type && (obj.error || obj.properties?.error))) {
          flushThinking(4);
          const errText = accel.formatStreamError([obj.error, obj.properties?.error, obj.message, obj.properties?.message, obj.text], {
            envelopes: [obj, obj.properties],
            fallback: finalError ? '' : 'opencode stream error'
          });
          finalError = accel.appendStreamError(finalError, errText, { priority: true });
        } else if (obj.type === 'step_start' || part?.type === 'step-start') {
          commitStepText();
          if (msgId) currentMsgId = msgId;
          lastActivity = 'analyzing / thinking';
          try { progressTracker.markReady?.(); } catch {}
          noteProgress({ kind: 'step', thinkingChars: totalThinkingChars, thinkingTokens: totalReasoningTokens, reads: toolCount, lastActivity });
          liveTracker?.update({ lastActivity, reads: toolCount, thinkingChars: totalThinkingChars });
          if (!emittedStepStart) {
            emittedStepStart = true;
            emitProgress(`[${formatElapsed(Date.now() - startTime)}] Step started — model is analyzing...`);
          }
        } else if (obj.type === 'step_finish' || part?.type === 'step-finish') {
          flushThinking(4);
          const rTok = Number(part?.tokens?.reasoning) || 0;
          const oTok = Number(part?.tokens?.output) || 0;
          totalReasoningTokens += rTok;
          totalOutputTokens += oTok;
          noteProgress({ kind: 'text', thinkingTokens: totalReasoningTokens, outputTokens: totalOutputTokens, lastActivity });
          if (rTok > 0 || oTok > 0) {
            emitProgress(`[${formatElapsed(Date.now() - startTime)}] Step done (reasoning: ${rTok} tok, output: ${oTok} tok)`);
          }
        } else if (obj.type === 'reasoning' || part?.type === 'reasoning' || part?.type === 'thinking') {
          const partId = part?.id || obj.partID || '';
          const fullText = String(part?.text || obj.text || '');
          let chunk = delta;
          if (chunk) {
            if (partId) {
              const prevLen = seenReasoningLenByPartId.get(partId) || 0;
              seenReasoningLenByPartId.set(partId, Math.max(prevLen, fullText.length || (prevLen + chunk.length)));
            }
          } else if (partId) {
            const prevLen = seenReasoningLenByPartId.get(partId) || 0;
            if (fullText.length > prevLen) {
              chunk = fullText.slice(prevLen);
              seenReasoningLenByPartId.set(partId, fullText.length);
            }
          } else {
            chunk = fullText;
          }
          if (chunk) {
            totalThinkingChars += chunk.length;
            noteProgress({ kind: 'thinking', thinkingChars: totalThinkingChars, reads: toolCount, lastActivity: 'thinking' });
            pushThinking(chunk);
          }
          if (part?.time?.end) {
            flushThinking(4);
          }
        } else if (obj.type === 'tool_use' || part?.type === 'tool') {
          const tName = part?.tool || obj.tool || 'tool';
          const toolState = part?.state || obj.state || {};
          const toolStatus = String(toolState.status || '').toLowerCase();
          const toolInput = toolState.input || {};
          const hasToolInput = Boolean(toolInput && typeof toolInput === 'object' && Object.keys(toolInput).length > 0);
          const target = toolInput.filePath || toolInput.path || toolInput.pattern || toolInput.command || '';
          const callKey = part?.callID || part?.id || obj.callID || obj.id || `${tName}:${target}`;
          const toolSig = () => {
            const sigParts = [toolInput.filePath, toolInput.path, toolInput.pattern, toolInput.query, toolInput.command, toolInput.offset, toolInput.startLine, toolInput.start_line, toolInput.line, toolInput.limit]
              .filter((v) => v !== undefined && v !== null && v !== '')
              .map((v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : JSON.stringify(v)));
            for (const [k, v] of Object.entries(toolInput).sort(([a], [b]) => a.localeCompare(b))) {
              if (/^(?:content|text|body|patch|raw)$/i.test(k) || v === undefined || v === null || v === '') continue;
              sigParts.push(`${k}=${(typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : JSON.stringify(v)).slice(0, 100)}`);
              if (sigParts.join('|').length > 280) break;
            }
            return `${tName}:${sigParts.join('|')}`;
          };
          const registerTool = (terminal) => {
            flushThinking(4);
            seenToolCalls.add(callKey);
            toolCount += 1;
            lastActivity = target ? `${tName} ${String(target).slice(0, 64)}` : String(tName);
            const sig = toolSig();
            if (terminal) {
              try { progressTracker.toolStart(sig, { reads: toolCount, thinkingChars: totalThinkingChars, lastActivity }); } catch {}
              try { progressTracker.toolEnd(sig); } catch {}
            } else {
              activeToolSigs.set(callKey, sig);
              try { progressTracker.toolStart(sig, { reads: toolCount, thinkingChars: totalThinkingChars, lastActivity }); } catch {}
            }
            liveTracker?.update({ lastActivity, reads: toolCount, thinkingChars: totalThinkingChars });
            emitProgress(`[${formatElapsed(Date.now() - startTime)}] ${lastActivity}`);
          };
          if (toolStatus === 'completed' || toolStatus === 'error' || toolStatus === 'failed') {
            const activeSig = activeToolSigs.get(callKey);
            if (activeSig) {
              activeToolSigs.delete(callKey);
              try { progressTracker.toolEnd(activeSig); } catch {}
            } else if (!seenToolCalls.has(callKey)) {
              registerTool(true);
            }
          } else if (toolStatus === 'pending' && !hasToolInput) {
            // Wait for the running/completed event that carries the real tool input.
          } else if (!seenToolCalls.has(callKey)) {
            registerTool(false);
          } else if (hasToolInput && activeToolSigs.has(callKey)) {
            const prevSig = activeToolSigs.get(callKey);
            const nextSig = toolSig();
            if (nextSig !== prevSig && nextSig !== `${tName}:`) {
              activeToolSigs.set(callKey, nextSig);
              try { progressTracker.toolEnd(prevSig); } catch {}
              try { progressTracker.toolStart(nextSig, { reads: toolCount, thinkingChars: totalThinkingChars, lastActivity }); } catch {}
            }
          }
        } else if (
          (obj.type === 'text' && typeof (delta || part?.text) === 'string')
          || (obj.type === 'message.part.updated' && part?.type === 'text' && typeof (delta || part?.text) === 'string')
          || (typeof obj.text === 'string' && !obj.type?.includes('reasoning'))
        ) {
          for (const activeSig of activeToolSigs.values()) {
            try { progressTracker.toolEnd(activeSig); } catch {}
          }
          activeToolSigs.clear();
          if (msgId && currentMsgId && msgId !== currentMsgId) {
            commitStepText();
          }
          if (msgId) currentMsgId = msgId;
          const partId = part?.id || obj.partID || '';
          const fullText = typeof part?.text === 'string' ? part.text : (typeof obj.text === 'string' ? obj.text : '');
          let rawChunk = delta;
          if (rawChunk) {
            if (partId) {
              const prevLen = seenTextLenByPartId.get(partId) || 0;
              seenTextLenByPartId.set(partId, Math.max(prevLen, fullText.length || (prevLen + rawChunk.length)));
            }
          } else if (partId) {
            const prevLen = seenTextLenByPartId.get(partId) || 0;
            if (fullText.length > prevLen) {
              rawChunk = fullText.slice(prevLen);
              seenTextLenByPartId.set(partId, fullText.length);
            } else {
              rawChunk = '';
            }
          } else {
            rawChunk = fullText;
          }
          const cleanChunk = rawChunk ? routeInlineThinkText(rawChunk) : '';
          if (cleanChunk) {
            flushThinking(4);
            currentTextParts.push(cleanChunk);
            lastActivity = 'writing review';
            noteProgress({ kind: 'text', lastActivity });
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
      finish(code ?? 1);
    });

    hardTimer = setTimeout(() => {
      timedOut = true;
      accel.recordWatchdogTimeout('opencode', {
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
  let candidateModels = [];
  let modelPlan = { candidates: [], skipped: [], allBlocked: false, activeCooldowns: {} };
  if (opts.hasModelFlag) {
    const requestedModel = (opts.model || '').trim();
    if (!isValidConfiguredModel(requestedModel)) {
      process.stderr.write(`[Review Gate] Invalid model for --run: "${requestedModel}"\n`);
      process.exitCode = 2;
      return;
    }
    const configuredModels = getConfigModels(cfg).filter((m) => isValidConfiguredModel(m));
    const explicit = await canonicalizeConfiguredModelForRunner(requestedModel, 'opencode', configuredModels);
    candidateModels = [explicit];
    modelPlan = accel.planModelCandidates([explicit], 'opencode', { explicitModel: explicit });
  } else {
    const configModels = getConfigModels(cfg).filter((m) => isValidConfiguredModel(m));
    if (configModels.length === 0) {
      process.stderr.write(`[Review Gate] Invalid model for --run: "${cfg.model || ''}"\n`);
      process.exitCode = 2;
      return;
    }
    modelPlan = accel.planModelCandidates(configModels, 'opencode');
    candidateModels = modelPlan.candidates;
  }
  const rawModel = candidateModels[0];
  const modelSpecMod = await getBackends();
  const backendsMod = process.env.REVIEW_GATE_WORKER !== '1' ? modelSpecMod : null;
  const backendCfg = backendsMod ? backendsMod.resolveBackendsConfig(cfg) : null;
  const candidateSpecs = candidateModels.map((m) => modelSpecMod.parseAgentModelSpec(m, 'opencode'));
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
  let liveVerdict = '';
  let liveFailed = false;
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
      maxInlineChars: opts.maxInlineChars || MAX_INLINE_CHARS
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
  const scopeKey = accel.normalizeScopeKey(effectiveFiles, effectiveCwd);
  const parentSessionId = String(opts.sessionId || packetData?.sessionId || 'default').trim() || 'default';
  const ckptRunner = parentSessionId !== 'default' ? `opencode:${parentSessionId}` : 'opencode';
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
function stripJsonCommentsAndTrailingCommas(input) {
  const src = String(input || '').replace(/^\uFEFF/, '');
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1] || '';
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 1;
      while (i + 1 < src.length && src[i + 1] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 1;
      while (i + 1 < src.length && !(src[i + 1] === '*' && src[i + 2] === '/')) i += 1;
      if (i + 2 < src.length) i += 2;
      continue;
    }
    out += ch;
  }
  // Remove trailing commas outside string literals cleanly.
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

function parseOpenCodeConfigFile(cfgPath) {
  if (!cfgPath || !fs.existsSync(cfgPath)) return null;
  const raw = fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '');
  try {
    return JSON.parse(raw);
  } catch {
    return JSON.parse(stripJsonCommentsAndTrailingCommas(raw));
  }
}

function buildOpenCodeDisableMcpEnv(mcpPolicy = null, cwd = '', gitRoot = '') {
  if (mcpPolicy && mcpPolicy.keepAllServers) return {};
  let existingContent = {};
  if (process.env.OPENCODE_CONFIG_CONTENT) {
    try {
      const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(process.env.OPENCODE_CONFIG_CONTENT));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existingContent = parsed;
    } catch {}
  }
  const topLevelDefs = new Map();
  const serverDefs = new Map();
  const resolvedCwd = cwd ? realPathOrResolve(cwd) : '';
  const resolvedGitRoot = gitRoot ? realPathOrResolve(gitRoot) : '';
  const pathBase = resolvedCwd || process.cwd();
  const defaultGlobalDir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'opencode');
  const candidatePaths = [
    path.join(defaultGlobalDir, 'opencode.json'),
    path.join(defaultGlobalDir, 'opencode.jsonc')
  ];
  if (process.env.OPENCODE_CONFIG_DIR) {
    const extraConfigDir = path.resolve(pathBase, process.env.OPENCODE_CONFIG_DIR);
    candidatePaths.push(
      path.join(extraConfigDir, 'opencode.json'),
      path.join(extraConfigDir, 'opencode.jsonc')
    );
  }
  if (process.env.OPENCODE_CONFIG) {
    candidatePaths.push(path.resolve(pathBase, process.env.OPENCODE_CONFIG));
  }
  const projectDirs = [];
  const seenDirs = new Set();
  const dirKey = (d) => (process.platform === 'win32' ? d.toLowerCase() : d);
  const addProjectDir = (d) => {
    const resolved = d ? realPathOrResolve(d) : '';
    if (!resolved) return;
    const key = dirKey(resolved);
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    projectDirs.push(resolved);
  };
  const cwdGitRoot = resolvedCwd ? (findGitRootCached(resolvedCwd, new Map()) || '') : '';
  const walkUpTo = (stopRoot) => {
    if (!stopRoot || !resolvedCwd || !isSubPath(stopRoot, resolvedCwd)) return;
    const stopKey = dirKey(stopRoot);
    let cur = resolvedCwd;
    while (dirKey(cur) !== stopKey) {
      const parent = realPathOrResolve(path.dirname(cur));
      if (!parent || dirKey(parent) === dirKey(cur)) break;
      addProjectDir(parent);
      cur = parent;
    }
  };
  if (resolvedCwd) {
    addProjectDir(resolvedCwd);
    walkUpTo(cwdGitRoot);
    walkUpTo(resolvedGitRoot);
  }
  if (cwdGitRoot) addProjectDir(cwdGitRoot);
  if (resolvedGitRoot) addProjectDir(resolvedGitRoot);
  // Traverse from lowest precedence (root/ancestors) to highest precedence (cwd) so inner overrides win cleanly.
  for (const dir of [...projectDirs].reverse()) {
    candidatePaths.push(
      path.join(dir, 'opencode.json'),
      path.join(dir, 'opencode.jsonc'),
      path.join(dir, '.opencode', 'opencode.json'),
      path.join(dir, '.opencode', 'opencode.jsonc')
    );
  }
  const orderedPaths = [];
  const seenPathKeys = new Set();
  for (const rawPath of candidatePaths) {
    const resolved = path.resolve(rawPath);
    const key = dirKey(resolved);
    if (seenPathKeys.has(key)) continue;
    seenPathKeys.add(key);
    orderedPaths.push(resolved);
  }
  const mergeDefMap = (map, key, rawVal) => {
    const next = (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) ? rawVal : {};
    const prev = map.get(key);
    map.set(key, prev ? { ...prev, ...next } : { ...next });
  };
  const collectMcpConfig = (cfg) => {
    const mcp = cfg?.mcp;
    if (!mcp || typeof mcp !== 'object' || Array.isArray(mcp)) return;
    for (const [k, v] of Object.entries(mcp)) {
      if (k === 'servers' || k === 'timeout') continue;
      mergeDefMap(topLevelDefs, k, v);
    }
    if (mcp.servers && typeof mcp.servers === 'object' && !Array.isArray(mcp.servers)) {
      for (const [k, v] of Object.entries(mcp.servers)) {
        mergeDefMap(serverDefs, k, v);
      }
    }
  };
  for (const cfgPath of orderedPaths) {
    try {
      const cfg = parseOpenCodeConfigFile(cfgPath);
      if (cfg && typeof cfg === 'object') collectMcpConfig(cfg);
    } catch {}
  }
  collectMcpConfig(existingContent);

  const disabledTop = {};
  const deniedIds = [];
  for (const [id, def] of topLevelDefs.entries()) {
    if (mcpPolicy && accel.isMcpServerAllowed(id, mcpPolicy)) continue;
    deniedIds.push(id);
    disabledTop[id] = { ...def, enabled: false };
  }
  const disabledServers = {};
  for (const [id, def] of serverDefs.entries()) {
    if (mcpPolicy && accel.isMcpServerAllowed(id, mcpPolicy)) continue;
    deniedIds.push(id);
    const entry = { ...def, disabled: true };
    delete entry.enabled;
    disabledServers[id] = entry;
  }
  const existingMcp = (existingContent.mcp && typeof existingContent.mcp === 'object' && !Array.isArray(existingContent.mcp))
    ? existingContent.mcp
    : {};
  const mergedMcp = {
    ...existingMcp,
    ...disabledTop
  };
  if (Object.keys(disabledServers).length > 0 || (existingMcp.servers && typeof existingMcp.servers === 'object' && !Array.isArray(existingMcp.servers))) {
    mergedMcp.servers = {
      ...(existingMcp.servers && typeof existingMcp.servers === 'object' && !Array.isArray(existingMcp.servers) ? existingMcp.servers : {}),
      ...disabledServers
    };
  }
  const nextContent = { ...existingContent, mcp: mergedMcp };
  const addedPolicies = [];
  if (mcpPolicy && mcpPolicy.mode === 'off') {
    addedPolicies.push({ action: 'mcp.use', resource: '*', effect: 'deny' });
  } else {
    for (const id of [...new Set(deniedIds)]) {
      addedPolicies.push({ action: 'mcp.use', resource: id, effect: 'deny' });
    }
  }
  if (addedPolicies.length > 0) {
    const deniedSet = new Set(deniedIds);
    const existingPolicies = Array.isArray(existingContent.policies) ? existingContent.policies : [];
    const preserved = existingPolicies.filter((p) => {
      if (!p || p.action !== 'mcp.use') return true;
      if (mcpPolicy && mcpPolicy.mode === 'off') return false;
      return !deniedSet.has(p.resource);
    });
    nextContent.policies = [...preserved, ...addedPolicies];
  }
  return {
    OPENCODE_CONFIG_CONTENT: JSON.stringify(nextContent)
  };
}

  const effMcp = accel.resolveEffectiveMcpConfig(cfg.mcp);
  const effSessionPersistence = accel.resolveEffectiveSessionPersistence(cfg.sessionPersistence);
  const childExtraEnv = {
    ...buildOpenCodeDisableMcpEnv(effMcp, effectiveCwd, changes.gitRoot),
    ...((process.env.OPENCODE_REVIEW_GATE_CONFIG || process.env.REVIEW_GATE_CONFIG)
      ? { OPENCODE_REVIEW_GATE_CONFIG: path.resolve(getConfigPath()) }
      : {})
  };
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
      agent: agentName || 'explore',
      cwd: path.resolve(effectiveCwd),
      gitRoot: changes.gitRoot,
      truncated: changes.truncated,
      patchPath: changes.patchPath,
      packetPath: resolvedPacketPath,
      taskFilePath: resolvedTaskFilePath,
      promptTemplatePath: promptTemplate.path,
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
        mcpDisabledEnv: !effMcp.keepAllServers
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

  const ocBin = process.env.REVIEW_GATE_OPENCODE_BIN || 'opencode';
  const target = resolveCliBinary(ocBin);
  const timeoutMs = budgetCfg.totalTimeoutMs;
  const stallTimeoutMs = budgetCfg.stallTimeoutMs;
  const quiet = process.env.REVIEW_GATE_QUIET === '1' || process.env.REVIEW_GATE_QUIET === 'true';
  liveTracker = createLiveStatusTracker({
    cwd: effectiveCwd,
    gitRoot: changes.gitRoot,
    model: rawModel,
    sessionId: parentSessionId !== 'default' ? parentSessionId : '',
    backend: (Array.isArray(cfg.backends) && cfg.backends[0]) || 'cli'
  });
  liveTracker.update({ message: 'preparing review...' });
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

  const isOpenCodeResultFailed = (r) => Boolean(
    !r || r.timedOut || r.error || r.status !== 0 || r.parsedError || !r.parsedText || !r.parsedText.trim()
  );

  const overallDeadline = Date.now() + budgetCfg.executionDeadlineMs;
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
      const spec = modelSpecMod.parseAgentModelSpec(rawCandidateModel, 'opencode');
      activeModel = rawCandidateModel;
      totalAttempts += 1;
      liveTracker.update({ model: activeModel, backend: routeBackend, message: `starting ${routeBackend} review...` });

      if (routeBackend !== 'cli' && backendsMod) {
        let activeBackend = routeBackend;
        const lastProgress = {
          reads: 0,
          lastActivity: `reviewing via ${spec.targetAgent}`,
          lastThinking: '',
          lastMessage: '',
          thinkingStep: ''
        };
        liveTracker.update({ status: 'running', backend: activeBackend, ...lastProgress });
        // Keep live HUD fresh while ACP/Orca runs (no CLI stream events in this path).
        const liveTick = setInterval(() => {
          liveTracker.update({ status: 'running', backend: activeBackend, ...lastProgress });
        }, LIVE_TICK_MS);
        liveTick.unref?.();
        let chainRes;
        try {
          chainRes = await backendsMod.runBackendChain({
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
            agentName: spec.isCrossAgent ? undefined : agentName,
            mcpPolicy: effMcp,
            quiet,
            runner: 'opencode',
            onBackendStart: (b) => {
              activeBackend = String(b || '').trim().toLowerCase() || activeBackend;
              lastProgress.reads = 0;
              lastProgress.lastActivity = `reviewing via ${spec.targetAgent}`;
              lastProgress.lastThinking = '';
              lastProgress.lastMessage = '';
              lastProgress.thinkingStep = '';
              liveTracker.update({ status: 'running', backend: activeBackend, ...lastProgress });
            },
            onProgress: (evt) => {
              if (Number.isFinite(evt?.reads)) lastProgress.reads = evt.reads;
              if (typeof evt?.lastActivity === 'string' && evt.lastActivity.trim()) lastProgress.lastActivity = evt.lastActivity.trim();
              if (typeof evt?.lastThinking === 'string') lastProgress.lastThinking = evt.lastThinking;
              if (typeof evt?.lastMessage === 'string') lastProgress.lastMessage = evt.lastMessage;
              if (typeof evt?.thinkingStep === 'string') lastProgress.thinkingStep = evt.thinkingStep;
              liveTracker.update({ status: 'running', backend: activeBackend, ...lastProgress });
            }
          });
        } finally {
          clearInterval(liveTick);
        }
        if (chainRes.handled && String(chainRes.text || '').trim()) {
          const outText = String(chainRes.text).trim();
          const verdict = summarizeReviewVerdict(outText);
          liveVerdict = verdict;
          accel.clearModelCooldown('opencode', activeModel);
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
            accel.markModelCooldown('opencode', activeModel, { reason: 'quota', detail: reasonDetail, cooldownMinutes: cfg.cooldownMinutes });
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
          accel.markModelCooldown('opencode', activeModel, { reason: cls.reason, detail: cls.detail, cooldownMinutes: cfg.cooldownMinutes });
        }
        if (!quiet) {
          const nextModel = candIdx + 1 < candidateModels.length ? candidateModels[candIdx + 1] : '';
          process.stderr.write(`[Review Gate] Model ${activeModel} failed via ${routeBackend} (${detail})${nextModel ? `; trying ${nextModel} on same backend...` : ''}\n`);
        }
        if (overallDeadline - Date.now() <= minFallbackBudgetMs) break;
        continue;
      }

      if (isInheritWithEffortOpenCode(rawCandidateModel)) {
        const detail = `Model "${activeModel}": effort is not supported for inherit on OpenCode CLI`;
        res = { status: 1, stdout: '', stderr: detail, parsedText: '', parsedError: detail, error: null, timedOut: false, stalled: false };
        failed = true;
        emptyOutput = true;
        if (!quiet) process.stderr.write(`[Review Gate] ${detail}\n`);
        continue;
      }
      if (spec.isCrossAgent) {
        res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: `Cross-agent model ${activeModel} cannot run via CLI backend`, error: null, timedOut: false, stalled: false };
        failed = true;
        emptyOutput = true;
        if (!quiet) process.stderr.write(`[Review Gate] Model ${activeModel} skipped on CLI backend (cross-agent)\n`);
        continue;
      }
      const warmKey = accel.buildWarmSessionKey({ cwd: effectiveCwd, parentSessionId, model: activeModel, effort: spec.effort || '', agentName: agentName || 'explore' });
      const warmEntry = warmReuseEnabled ? accel.getWarmSession('opencode', warmKey, { idleTimeoutMinutes: warmIdleMinutes }) : null;
      const warmResumeId = String(warmEntry?.sessionId || '');
      const runSingleOpenCodePass = async (passPrompt, { resumeId = '', timeoutOverrideMs = 0 } = {}) => {
        let effectiveTimeoutMs = timeoutOverrideMs > 0 ? timeoutOverrideMs : passTimeoutMs;
        let effectiveStallTimeoutMs = timeoutOverrideMs > 0 ? (budgetCfg.stallTimeoutMs > 0 ? Math.min(budgetCfg.stallTimeoutMs, effectiveTimeoutMs) : 0) : passStallTimeoutMs;
        const execPass = async (sid) => {
          const ocArgs = [
            'run',
            '--agent', agentName || 'explore',
            '--format', 'json',
            '--thinking'
          ];
          if (sid) ocArgs.push('--session', sid);
          else if (!warmReuseEnabled && effSessionPersistence !== 'keep' && !(wantContinue && useCache && !shardPlan.enabled)) ocArgs.push('--archived');
          const cliModel = String(spec.model || '').trim();
          if (cliModel && cliModel.toLowerCase() !== 'inherit') ocArgs.push('--model', cliModel);
          return spawnOpenCodeReview(buildCliLaunch(target, ocArgs), {
            cwd: effectiveCwd,
            input: passPrompt,
            timeoutMs: effectiveTimeoutMs,
            stallTimeoutMs: effectiveStallTimeoutMs,
            model: activeModel,
            agentName: agentName || 'explore',
            heartbeatMs: resolveHeartbeatMs(),
            quiet,
            extraEnv: childExtraEnv,
            liveTracker,
            budget: budgetCfg,
            coverageReviewed: Array.isArray(shardPlan.reviewedFiles) ? shardPlan.reviewedFiles.length : changes.changedFiles.length,
            coverageTotal: Number(shardPlan.totalFiles) || changes.changedFiles.length,
            deferredCount: Array.isArray(shardPlan.deferredFiles) ? shardPlan.deferredFiles.length : 0
          });
        };
        let passRes = await execPass(resumeId);
        if (resumeId && isOpenCodeResultFailed(passRes)) {
          if (!quiet) process.stderr.write('[Review Gate] OpenCode session --continue failed; falling back to fresh review...\n');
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
                maxInlineChars: opts.maxInlineChars || MAX_INLINE_CHARS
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
            const r = await runSingleOpenCodePass(shardPrompt, { timeoutOverrideMs: shardTimeoutMs });
            shardOutputs[shardIdx] = {
              id: shard.id,
              label: shard.label,
              files: shard.files,
              failed: isOpenCodeResultFailed(r),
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
            synthRes = await runSingleOpenCodePass(synthPrompt, {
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
        const synthFailed = synthRes ? isOpenCodeResultFailed(synthRes) : false;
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
          sessionId: ''
        };
      } else {
        res = await runSingleOpenCodePass(prompt, { resumeId: warmResumeId || (totalAttempts === 1 ? prevSessionId : '') });
      }
      emptyOutput = !res.parsedText || !res.parsedText.trim();
      failed = res.timedOut || Boolean(res.error) || res.status !== 0 || Boolean(res.parsedError) || emptyOutput;
      if (!failed) {
        accel.clearModelCooldown('opencode', activeModel);
        if (warmReuseEnabled && res.sessionId) {
          accel.saveWarmSession('opencode', warmKey, { sessionId: res.sessionId, model: activeModel, effort: spec.effort || '', idleTimeoutMinutes: warmIdleMinutes });
        }
        finalSuccess = true;
        break;
      }
      const cls = Array.isArray(res.failedPasses) && res.failedPasses.length > 0
        ? accel.classifyModelFailures(res.failedPasses)
        : accel.classifyModelFailure(res);
      const locked = cls.shouldCooldown && cfg.cooldownMinutes > 0;
      if (locked) {
        accel.markModelCooldown('opencode', activeModel, {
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
        process.stderr.write(`[Review Gate] Model ${activeModel} failed (${cls.reason}${cls.detail ? `: ${cls.detail}` : ''})${lockNote}. Falling back to ${nextModel}...\n`);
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
    liveVerdict = verdict;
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
      process.stderr.write(`[Review Gate] Failed to launch ${ocBin}: ${res.error.message}\n`);
      process.exitCode = 1;
      return;
    }
    if (emptyOutput && res.status === 0 && !res.parsedError) {
      process.stderr.write('[Review Gate] Reviewer returned empty output\n');
    }
    process.exitCode = res.status !== 0 ? (res.status ?? 1) : ((res.parsedError || emptyOutput) ? 1 : 0);
  }
  } catch (err) {
    liveFailed = true;
    throw err;
  } finally {
    try {
      liveTracker?.finish({
        status: liveFailed || (process.exitCode && process.exitCode !== 0) ? 'error' : 'done',
        verdict: liveVerdict
      });
    } catch {
      // Live HUD telemetry is best-effort only.
    }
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
    }
  }
}

const cliOpts = parseCliArgs(process.argv.slice(2));
if (cliOpts.clearCooldown && !cliOpts.run) {
  const requestedTarget = cliOpts.hasModelFlag && cliOpts.model ? cliOpts.model : '*';
  let target = requestedTarget;
  if (requestedTarget !== '*') {
    const configuredModels = getConfigModels(loadConfig()).filter((m) => isValidConfiguredModel(m));
    target = await canonicalizeConfiguredModelForRunner(requestedTarget, 'opencode', configuredModels);
  }
  accel.clearModelCooldown('opencode', target);
  process.stdout.write(`[Review Gate] Cleared cooldown for ${target === '*' ? 'all models' : target}\n`);
} else if (cliOpts.run && !cliOpts.clearCooldown) {
  await runCliReview(cliOpts);
} else {
  process.stderr.write('Usage: node review-gate-run.mjs --run [--dry-run] [--model <provider/model>] [--cwd <dir>] [--files ...] | --clear-cooldown [--model <id>]\n');
  process.exitCode = 2;
}
