#!/usr/bin/env node
// Headless CLI review runner for OMP (`--run`): enforces strictly read-only
// reviewer execution (read/find/grep/glob/ast_grep only), supports shared
// ACP -> Orca -> CLI backend routing, and streams live progress to stderr.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const _SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const _ACCEL_LOCAL = path.join(_SELF_DIR, 'review-gate-accel.mjs');
const _ACCEL_COMMON = path.join(_SELF_DIR, '..', 'common', 'review-gate-accel.mjs');
const accel = await import(pathToFileURL(fs.existsSync(_ACCEL_LOCAL) ? _ACCEL_LOCAL : _ACCEL_COMMON).href);
const _BROKER_LOCAL = path.join(_SELF_DIR, 'review-gate-acp-broker.mjs');
const _BROKER_COMMON = path.join(_SELF_DIR, '..', 'common', 'review-gate-acp-broker.mjs');
const { trashFileSafe } = await import(pathToFileURL(fs.existsSync(_BROKER_LOCAL) ? _BROKER_LOCAL : _BROKER_COMMON).href);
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
const MAX_REPO_FILES = 2_000;
const MAX_INLINE_UNTRACKED_FILES = 50;
const PACKET_DIR_PREFIX = 'omp-review-gate-pkt-';
const PACKET_STALE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_SEC = 1800;
const DEFAULT_TIMEOUT_MS = (DEFAULT_TIMEOUT_SEC + 10) * 1000;
const DEFAULT_HEARTBEAT_MS = 15_000;
const SELF_SCRIPT = fileURLToPath(import.meta.url);
const RUN_KNOWN_FLAGS = new Set([
  '--run', '--clear-cooldown', '--dry-run', '--model', '--cwd', '--files', '--max-inline-chars',
  '--transcript', '--session', '--session-id', '--task', '--task-file', '--packet',
  '--full', '--no-cache', '--reset-checkpoint', '--continue', '--no-shard', '--no-precheck', '--'
]);

function isValidConfiguredModel(rawModel) {
  const val = String(rawModel || '').trim();
  if (!val) return false;
  const lower = val.toLowerCase();
  if (lower === 'inherit') return true;
  return !RESERVED_WORDS.has(lower) && SAFE_MODEL_RE.test(val);
}

function stripSameAgentPrefixOmpRunner(rawModel) {
  return String(rawModel || '').trim().replace(/^omp:/i, '');
}

function normalizeConfiguredModel(rawModel) {
  const val = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!val || !isValidConfiguredModel(val)) return '';
  return stripSameAgentPrefixOmpRunner(val).toLowerCase() === 'inherit' ? 'inherit' : val;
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

function getConfigPath() {
  if (process.env.OMP_REVIEW_GATE_CONFIG) return process.env.OMP_REVIEW_GATE_CONFIG;
  if (process.env.REVIEW_GATE_CONFIG) return process.env.REVIEW_GATE_CONFIG;
  const sibling = path.join(_SELF_DIR, '..', 'review-gate.json');
  if (fs.existsSync(sibling)) return sibling;
  return path.join(os.homedir(), '.omp', 'agent', 'review-gate.json');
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
    return { ...DEFAULT_CONFIG, models: [...DEFAULT_CONFIG.models], parallel: { ...accel.DEFAULT_PARALLEL_CONFIG }, mcp: null, sessionPersistence: 'none', backends: null, sessionReuse: null, allowUnenforcedOrca: false };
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
    } else if (a.startsWith('--max-inline-chars=')) {
      const n = Number(a.slice('--max-inline-chars='.length));
      if (Number.isInteger(n) && n > 0) out.maxInlineChars = n;
    } else if (a === '--max-inline-chars') {
      const { value, nextIdx } = consumeValue(i);
      if (value !== null) { const n = Number(value); if (Number.isInteger(n) && n > 0) out.maxInlineChars = n; }
      i = nextIdx;
    } else if (a === '--files') {
      while (i + 1 < argv.length && !RUN_KNOWN_FLAGS.has(argv[i + 1].split('=')[0]) && !isFlagLikeTok(argv[i + 1])) out.files.push(argv[++i]);
    } else if (a === '--full') out.full = true;
    else if (a === '--no-cache') out.noCache = true;
    else if (a === '--reset-checkpoint') out.resetCheckpoint = true;
    else if (a === '--continue') out.cont = true;
    else if (a === '--no-shard') out.noShard = true;
    else if (a === '--no-precheck') out.noPrecheck = true;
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
    const homeCache = path.join(os.homedir(), '.cache', 'omp-review-gate');
    try {
      fs.mkdirSync(homeCache, { recursive: true, mode: 0o700 });
      return homeCache;
    } catch {}
  }
  return os.tmpdir();
}

function writeRollingPatchFile(content) {
  const dir = fs.mkdtempSync(path.join(getPatchTempRoot(), 'omp-review-gate-'));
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
  const fallback = path.join(os.tmpdir(), 'omp-review-gate-packets');
  if (override) {
    const dir = path.resolve(override);
    if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  const cacheSub = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'omp-review-gate', 'packets')
    : (process.platform !== 'win32'
      ? path.join(os.homedir(), '.cache', 'omp-review-gate', 'packets')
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

const LIVE_STATE_PREFIX = 'live-';
const LIVE_STATE_STALE_MS = 24 * 60 * 60 * 1000;
let liveStateFile = null;
let liveState = null;

function getLiveStateDir() {
  const override = (process.env.REVIEW_GATE_PACKET_DIR || '').trim();
  const base = override
    ? path.dirname(path.resolve(override))
    : (process.platform === 'win32' && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'omp-review-gate')
      : (process.platform !== 'win32'
        ? path.join(os.homedir(), '.cache', 'omp-review-gate')
        : path.join(os.tmpdir(), 'omp-review-gate')));
  return path.join(base, 'live');
}

function retireLiveFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return;
    fs.writeFileSync(filePath, '', { encoding: 'utf8', mode: 0o600 });
    trashFileSafe(filePath);
  } catch {}
}

function livePidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function pruneStaleLiveFiles(dir) {
  try {
    const now = Date.now();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.startsWith(LIVE_STATE_PREFIX) || !entry.name.endsWith('.json')) continue;
      const full = path.join(dir, entry.name);
      if (liveStateFile && full === liveStateFile) continue;
      try {
        const st = fs.statSync(full);
        const age = now - st.mtimeMs;
        if (age > LIVE_STATE_STALE_MS) {
          retireLiveFile(full);
          continue;
        }
        if (age <= 5 * 60 * 1000) continue;
        let rec = null;
        try { rec = JSON.parse(fs.readFileSync(full, 'utf8')); } catch {}
        const dead = !livePidAlive(Number(rec?.pid) || 0);
        if (dead || !rec || rec.status !== 'running') {
          // Scrub review text in place (cheap, no PowerShell spawn); old files are trashed above.
          try { fs.writeFileSync(full, '', { encoding: 'utf8', mode: 0o600 }); } catch {}
        }
      } catch {}
    }
  } catch {}
}

function writeLiveState(patch = {}) {
  try {
    const dir = getLiveStateDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!liveStateFile) {
      liveStateFile = path.join(dir, `${LIVE_STATE_PREFIX}${process.pid}.json`);
      pruneStaleLiveFiles(dir);
    }
    const now = Date.now();
    liveState = {
      version: 1,
      pid: process.pid,
      startedAt: liveState?.startedAt || now,
      cwd: liveState?.cwd || process.cwd(),
      sessionId: liveState?.sessionId || String(process.env.PI_SESSION_ID || '').trim(),
      model: '',
      backend: '',
      status: 'running',
      reads: 0,
      thinkingChars: 0,
      thinkingTokens: 0,
      outputTokens: 0,
      lastActivity: 'starting',
      lastThinking: '',
      lastMessage: '',
      thinkingStep: '',
      message: '',
      ...(liveState || {}),
      ...patch,
      updatedAt: now
    };
    fs.writeFileSync(liveStateFile, JSON.stringify(liveState), { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

// Called on process exit/finally: scrub review text, then retire the live record
// (idempotent; second call is a no-op once liveStateFile is cleared).
function clearLiveState() {
  try {
    if (!liveStateFile) return;
    const target = liveStateFile;
    liveStateFile = null;
    if (!fs.existsSync(target)) return;
    fs.writeFileSync(target, '', { encoding: 'utf8', mode: 0o600 });
    trashFileSafe(target);
  } catch {}
}

process.on('exit', clearLiveState);

function trashDirSafe(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('powershell', [
        '-NoProfile', '-NonInteractive', '-Command',
        'Add-Type -AssemblyName Microsoft.VisualBasic; if ($env:REVIEW_GATE_TRASH_DIR) { try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:REVIEW_GATE_TRASH_DIR, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin) } catch {} }'
      ], {
        encoding: 'utf8', timeout: 8000,
        env: { ...process.env, REVIEW_GATE_TRASH_DIR: dirPath },
        stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true
      });
    } catch {}
    return;
  }
  if (process.platform === 'darwin') {
    const trashDir = path.join(os.homedir(), '.Trash');
    try { fs.mkdirSync(trashDir, { recursive: true }); fs.renameSync(dirPath, path.join(trashDir, `${path.basename(dirPath)}.${Date.now()}`)); } catch {}
    return;
  }
  for (const [cmd, args] of [['gio', ['trash', dirPath]], ['trash-put', [dirPath]]]) {
    try {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'ignore', 'ignore'] });
      if (r.status === 0) return;
    } catch {}
  }
  const xdgTrashFiles = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Trash', 'files');
  try { fs.mkdirSync(xdgTrashFiles, { recursive: true }); fs.renameSync(dirPath, path.join(xdgTrashFiles, `${path.basename(dirPath)}.${Date.now()}`)); } catch {}
}

function pruneStalePackets(rootDir, maxCount = 20) {
  try {
    if (!rootDir || !fs.existsSync(rootDir)) return;
    const now = Date.now();
    let pruned = 0;
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (pruned >= maxCount) break;
      if (!entry.isDirectory() || !entry.name.startsWith(PACKET_DIR_PREFIX)) continue;
      const full = path.join(rootDir, entry.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs <= PACKET_STALE_MS) continue;
        const pktFile = path.join(full, 'packet.json');
        if (fs.existsSync(pktFile)) {
          try { fs.writeFileSync(pktFile, '', { encoding: 'utf8', mode: 0o600 }); } catch {}
        }
        trashDirSafe(full);
        pruned += 1;
      } catch {}
    }
  } catch {}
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
      return actualRoot === norm(realPathOrResolve(path.join(os.tmpdir(), 'omp-review-gate-packets')));
    }
    return false;
  } catch {
    return false;
  }
}

function loadReviewPacket(packetPath) {
  if (!packetPath || !String(packetPath).trim()) return { ok: false, error: 'Missing --packet path' };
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
  if (!taskFilePath || !String(taskFilePath).trim()) return { ok: false, error: 'Missing --task-file path' };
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
  candidates.push(path.join(_SELF_DIR, '..', 'review-prompt.md'));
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

function extractStepTextValue(step) {
  const raw = step?.message?.content ?? step?.content ?? step?.parts ?? step?.text;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (part.type && part.type !== 'text' && part.type !== 'input_text') return '';
      return typeof part.text === 'string' ? part.text : '';
    }).filter(Boolean).join('\n');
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
      const isUser = step.source === 'USER_EXPLICIT' || step.role === 'user' || step.type === 'user' || step.message?.role === 'user';
      if (!isUser) continue;
      const rawContent = step.message?.content ?? step.content ?? step.parts;
      if (Array.isArray(rawContent) && rawContent.length > 0 && rawContent.every((c) => c && c.type === 'tool_result')) continue;
      let text = extractStepTextValue(step).trim();
      if (!text) continue;
      if (text.startsWith('<SYSTEM_MESSAGE>') || text.startsWith('Stop hook blocked termination:') || text.startsWith('[Review Gate]') || text.startsWith('[Memorix Gate]') || text.startsWith('[CHECK-IN REQUIRED]')) continue;
      const wrapped = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
      if (wrapped && wrapped[1]) text = wrapped[1].trim();
      if (!text) continue;
      if (msgs.length === 0 || msgs[msgs.length - 1] !== text) msgs.push(text);
    }
    if (msgs.length === 0) return '';
    if (msgs.length === 1) {
      return msgs[0].length > MAX_USER_REQUEST_CHARS ? `${msgs[0].slice(0, MAX_USER_REQUEST_CHARS)}\n... [user request truncated]` : msgs[0];
    }
    const pickedIdx = new Set([0]);
    for (let i = Math.max(1, msgs.length - 4); i < msgs.length; i++) pickedIdx.add(i);
    const ordered = [...pickedIdx].sort((a, b) => a - b);
    const sections = ordered.map((idx, pos) => {
      const label = idx === 0 ? '[Initial Request]' : (pos === ordered.length - 1 ? '[Latest Request]' : '[Prior Clarification]');
      return `${label}\n${msgs[idx]}`;
    });
    const full = sections.join('\n\n');
    if (full.length <= MAX_USER_REQUEST_CHARS) return full;
    const latestRaw = sections[sections.length - 1];
    const latestCap = Math.min(latestRaw.length, Math.max(4000, Math.floor(MAX_USER_REQUEST_CHARS / 2)));
    const latestPart = latestRaw.length > latestCap ? `${latestRaw.slice(0, latestCap)}\n... [truncated]` : latestRaw;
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
  const rawDiffChunks = [];
  const changedFiles = [];
  const changedFileMap = {};
  const seenChangedFiles = new Set();
  const inlineFullFiles = new Set();
  const unreadableFiles = [];
  let hasPartialContent = false;
  const multiRepo = repoGroups.size > 1;
  const repoLabels = new Map();
  for (const root of repoGroups.keys()) {
    const base = path.basename(root);
    const duplicate = [...repoGroups.keys()].some((other) => other !== root && path.basename(other) === base);
    repoLabels.set(root, duplicate ? `${base}#${crypto.createHash('sha1').update(root).digest('hex').slice(0, 6)}` : base);
  }
  const addChangedFile = (p, meta = null) => {
    if (!p) return;
    const norm = String(p).replace(/\\/g, '/');
    if (!seenChangedFiles.has(norm)) {
      seenChangedFiles.add(norm);
      changedFiles.push(norm);
    }
    if (meta && !changedFileMap[norm]) changedFileMap[norm] = meta;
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
      : [runGit(['diff', '--cached', '--stat', ...allStatArgs], canonicalGitRoot), runGit(['diff', '--stat', ...allStatArgs], canonicalGitRoot)].filter(Boolean).join('\n');
    if (statOut && statOut.trim()) sections.push(`=== GIT DIFF STAT${repoSuffix} ===\n${statOut.trim()}`);

    const runDiffForCode = isWholeRepo || codeRelTargets.length > 0;
    const diffPathArgs = codeRelTargets.length > 0 ? ['--', ...codeRelTargets] : ['--', '.', ...GENERATED_DIFF_EXCLUDES];
    const fallbackIncluded = new Set();
    if (runDiffForCode) {
      const expanded = accel.collectExpandedDiff({ runGit, canonicalGitRoot, hasHead, diffPathArgs, maxInlineChars });
      if (expanded.partial) hasPartialContent = true;
      const diffText = expanded.diffText;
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
        for (let i = 0; i < codeRelTargets.length; i++) {
          if (fs.existsSync(codeAbsTargets[i])) {
            const r = readTextFileSafe(codeAbsTargets[i]);
            if (r.unreadable) { hasPartialContent = true; unreadableFiles.push(`${repoPrefix}${codeRelTargets[i]}`); }
            else if (r.truncated) hasPartialContent = true;
            fallbackIncluded.add(codeAbsTargets[i]);
            sections.push(`=== FILE (diff fallback): ${codeRelTargets[i]} ===\n${r.text}`);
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
          if (r.unreadable) { hasPartialContent = true; unreadableFiles.push(`${repoPrefix}${rel}`); }
          else if (r.truncated) hasPartialContent = true;
          else inlineFullFiles.add(`${repoPrefix}${rel.replace(/\\/g, '/')}`);
          sections.push(`=== NEW FILE (untracked): ${rel} ===\n${r.text}`);
        }
      }
    } else {
      const statusOut = runGit(['status', '--porcelain', '-z', '-uall'], canonicalGitRoot) || '';
      const allUntracked = statusOut.split('\0').filter((entry) => entry.startsWith('?? ')).map((entry) => entry.slice(3)).filter((entry) => entry && !GENERATED_FILE_RE.test(entry));
      const untracked = allUntracked.slice(0, MAX_INLINE_UNTRACKED_FILES);
      if (allUntracked.length > untracked.length) {
        hasPartialContent = true;
        sections.push(`[Note: ${allUntracked.length - untracked.length} additional untracked file(s) omitted: ${allUntracked.slice(untracked.length).join(', ')}]`);
      }
      for (const rel of untracked) {
        const abs = path.resolve(canonicalGitRoot, rel);
        addChangedFile(`${repoPrefix}${rel}`, { abs, gitRoot: canonicalGitRoot, rel: rel.replace(/\\/g, '/') });
        if (fs.existsSync(abs)) {
          const r = readTextFileSafe(abs);
          if (r.unreadable) { hasPartialContent = true; unreadableFiles.push(`${repoPrefix}${rel}`); }
          else if (r.truncated) hasPartialContent = true;
          else inlineFullFiles.add(`${repoPrefix}${rel.replace(/\\/g, '/')}`);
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
      addChangedFile(displayNorm, { abs, gitRoot: null, rel: displayNorm });
      const r = readTextFileSafe(abs);
      if (r.unreadable) { hasPartialContent = true; unreadableFiles.push(displayNorm); }
      else if (r.truncated) hasPartialContent = true;
      else inlineFullFiles.add(displayNorm);
      sections.push(`=== FILE (no git diff): ${display} ===\n${r.text}`);
    } else sections.push(`=== FILE (deleted/missing): ${display} ===`);
  }

  const allRepoFiles = [];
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
        allRepoFiles.push(item);
      }
    }
  }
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
      gitRoot: reportedGitRoot, multiRepo, truncated: false, partial: hasPartialContent, patchPath: null,
      text: fullText, repoFiles, changedFiles, changedFileMap, allRepoFiles, headCommit,
      rawDiffText, diffFlags: ['--unified=3'], inlineFullFiles: [...inlineFullFiles], unreadableFiles
    };
  }
  const { patchPath, patchCapped } = writeRollingPatchFile(fullText);
  const label = patchCapped ? `diff up to ${MAX_PATCH_CHARS} chars saved at` : 'FULL diff saved at';
  const headText = `${fullText.slice(0, maxInlineChars)}\n\n... [truncated ${fullText.length - maxInlineChars} chars; ${label}: ${patchPath}]`;
  return {
    gitRoot: reportedGitRoot, multiRepo, truncated: true, partial: hasPartialContent, patchPath,
    text: headText, repoFiles, changedFiles, changedFileMap, allRepoFiles, headCommit,
    rawDiffText, diffFlags: ['--unified=3'], inlineFullFiles: [...inlineFullFiles], unreadableFiles
  };
}

function resolveReadOnlyAgentName() {
  const override = (process.env.REVIEW_GATE_AGENT || '').trim();
  if (override) {
    const lower = override.toLowerCase();
    if (lower === 'none' || lower === 'off' || lower === '0' || lower === 'false') return '';
    return SAFE_MODEL_RE.test(override) ? override : '';
  }
  const candidates = [path.join(os.homedir(), '.omp', 'agent', 'agents', 'advisor-readonly.md')];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return 'advisor-readonly';
    } catch {}
  }
  return '';
}

function quoteCmdArg(arg) {
  const s = String(arg ?? '').replace(/[\r\n\0]/g, ' ');
  if (!s) return '""';
  if (!/[\s"&|<>^(),;=%!]/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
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
    let pwshBin = 'powershell.exe';
    try {
      const out = execFileSync('where.exe', ['pwsh'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first) pwshBin = first;
    } catch {}
    return { cmd: pwshBin, args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', target.resolved, ...args], verbatim: false };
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
  if (critical + high + medium > 0) return `Issues found (Critical: ${critical}, High: ${high}, Medium: ${medium})`;
  const partialLine = trimmed.split(/\r?\n/).find((line) => /^\s*`?PARTIAL\s*[—–-]\s*reviewed\s+\d+\/\d+;\s*deferred:/i.test(line));
  if (partialLine) return partialLine.trim().slice(0, 240);
  if (/^`?OK\s*(?:—|--|-)\s*no issues`?[.!]?$/i.test(trimmed)) return 'OK — no issues';
  return 'Review feedback returned';
}

function extractOmpMessageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('');
}

function spawnOmpReview(launch, { cwd, input, timeoutMs, stallTimeoutMs = 0, model, agentName, heartbeatMs, quiet, extraEnv = {}, budget = null, coverageReviewed = undefined, coverageTotal = undefined, deferredCount = undefined }) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stalled = false;
    let sawJson = false;
    let currentTextParts = [];
    let lastAssistantText = '';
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
    let lastActivity = 'initializing';
    let lastThinkEmitAt = 0;
    let lastLiveWriteAt = 0;
    let liveThinking = '';
    let thinkBuf = '';
    const seenToolCalls = new Set();
    const seenToolCallEnds = new Set();
    let sessionId = '';
    let emittedStepStart = false;

    const liveSummaryText = () => {
      const text = currentTextParts.join('').replace(/\s+/g, ' ').trim();
      return text.length > 200 ? text.slice(-200) : text;
    };
    const writeLivePatch = (patch, { force = false } = {}) => {
      const now = Date.now();
      if (!force && now - lastLiveWriteAt < 350) return;
      lastLiveWriteAt = now;
      writeLiveState({ backend: 'cli', model: model || 'inherit', status: 'running', ...patch });
    };
    const emitProgress = (msg) => {
      writeLiveState({ backend: 'cli', model: model || 'inherit', message: msg });
      if (quiet) return;
      try { process.stderr.write(`[Review Gate] ${msg}\n`); } catch {}
    };
    const flushThinking = (minLen = 4) => {
      const clean = thinkBuf.replace(/\s+/g, ' ').trim();
      if (clean.length < minLen) return;
      thinkBuf = '';
      lastThinkEmitAt = Date.now();
      if (clean.length > 4 || !liveThinking) {
        liveThinking = clean.length > 200 ? clean.slice(-200) : clean;
        writeLivePatch({ lastActivity: 'thinking', lastThinking: liveThinking, thinkingChars: totalThinkingChars }, { force: true });
      }
      emitProgress(`[${formatElapsed(lastThinkEmitAt - startTime)}] Thinking: ${clean.length > 200 ? `${clean.slice(0, 197)}...` : clean}`);
    };
    const pushThinking = (chunk) => {
      if (typeof chunk !== 'string' || !chunk) return;
      lastActivity = 'thinking';
      totalThinkingChars += chunk.length;
      noteProgress({ kind: 'thinking', thinkingChars: totalThinkingChars, lastActivity });
      thinkBuf += chunk;
      if (thinkBuf.length > 1024) thinkBuf = thinkBuf.slice(-1024);
      const clean = thinkBuf.replace(/\s+/g, ' ').trim();
      if (clean) {
        liveThinking = clean.length > 200 ? clean.slice(-200) : clean;
        writeLivePatch({ lastActivity: 'thinking', lastThinking: liveThinking, thinkingChars: totalThinkingChars });
      }
      const now = Date.now();
      const shouldFlush = (lastThinkEmitAt === 0 && (clean.length >= 40 || (thinkBuf.includes('\n') && clean.length >= 12)))
        || (lastThinkEmitAt > 0 && now - lastThinkEmitAt >= 3000 && clean.length >= 12);
      if (shouldFlush) flushThinking(12);
    };
    const markStepStart = () => {
      if (emittedStepStart) return;
      emittedStepStart = true;
      try { progressTracker.note({ kind: 'step', lastActivity }); } catch {}
      emitProgress(`[${formatElapsed(Date.now() - startTime)}] Prompt submitted — model is analyzing...`);
    };

    const stallInfo = stallTimeoutMs > 0 ? `, stall: ${Math.round(stallTimeoutMs / 1000)}s` : '';
    emitProgress(`Starting OMP read-only review (model: ${model || 'inherit'}, agent: ${agentName || 'advisor-readonly'}, timeout: ${Math.round(timeoutMs / 1000)}s${stallInfo})...`);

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
      runner: 'omp',
      pid: child.pid || 0,
      model,
      backend: 'cli',
      timeoutMs,
      stallTimeoutMs,
      ttftTimeoutMs: budget?.ttftTimeoutMs ?? accel.resolveTtftTimeoutMs(),
      toolGraceMs: budget?.toolGraceMs ?? accel.resolveToolGraceMs(stallTimeoutMs),
      toolLoopRepeat: budget?.toolLoopRepeat ?? accel.resolveToolLoopRepeat(),
      toolLoopWindowMs: budget?.toolLoopWindowMs ?? accel.resolveToolLoopWindowMs(),
      kill: () => {
        if (settled) return;
        stalled = true;
        timedOut = true;
        killProcessTree(child.pid);
      },
      onStall: () => { finish(1); },
      quiet,
      waitForReady: true
    });
    const warningWatcher = accel.createTimeoutWarningWatcher({
      runner: 'omp',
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
      onWarning: () => { try { writeLiveState({ warning: 'approaching timeout' }); } catch {} }
    });
    const noteProgress = (event) => { try { progressTracker.note(event); } catch {} };

    if (heartbeatMs > 0) {
      heartbeatTimer = setInterval(() => {
        const thinkMeta = totalThinkingChars > 0 ? `, thinking: ${totalThinkingChars} chars` : '';
        emitProgress(`[${formatElapsed(Date.now() - startTime)}] Still reviewing (model: ${model || 'inherit'}, tools: ${toolCount}${thinkMeta}, last: ${lastActivity})...`);
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    }

    const finish = (status, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      try { progressTracker.stop(); } catch {}
      try { warningWatcher.stop(); } catch {}
      clearInterval(heartbeatTimer);
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      flushThinking(4);
      const elapsed = formatElapsed(Date.now() - startTime);
      const thinkMeta = totalThinkingChars > 0 ? `, thinking: ${totalThinkingChars} chars` : '';
      emitProgress(
        stalled
          ? `[${elapsed}] Stalled (no progress for ${Math.round(stallTimeoutMs / 1000)}s; tools: ${toolCount}${thinkMeta})`
          : (timedOut
            ? `[${elapsed}] Timed out after ${Math.round(timeoutMs / 1000)}s (tools: ${toolCount}${thinkMeta})`
            : `[${elapsed}] Done (tools: ${toolCount}${thinkMeta})`)
      );
      const streamedText = currentTextParts.join('');
      const finalText = (lastAssistantText || '').trim()
        || (streamedText.trim() ? streamedText : '')
        || lastNonEmptyText;
      const parsedText = sawJson ? finalText : rawFallback;
      resolve({ status, parsedText, parsedError: finalError, stdout: sawJson ? '' : rawFallback, stderr, error, timedOut, stalled, sessionId });
    };

    const inspectLine = (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        if (!sawJson && rawFallback.length < 256 * 1024) rawFallback += `${rawLine}\n`;
        return;
      }
      if (!obj || typeof obj !== 'object') return;
      sawJson = true;
      if (obj.type === 'session' && typeof obj.id === 'string' && obj.id.trim() && !sessionId) {
        sessionId = obj.id.trim();
      }
      if (obj.type === 'session' || obj.type === 'agent_start') {
        try { progressTracker.markReady?.(); } catch {}
      }
      if (obj.type === 'error' || obj.error) {
        flushThinking(4);
        const errText = accel.formatStreamError([obj.error, obj.message, obj.text], {
          envelopes: [obj],
          fallback: finalError ? '' : 'omp stream error'
        });
        finalError = accel.appendStreamError(finalError, errText, { priority: true });
        return;
      }
      if (obj.type === 'message_start') {
        try { progressTracker.markReady?.(); } catch {}
        const role = String(obj.message?.role || '').toLowerCase();
        if (role === 'assistant') {
          const prev = currentTextParts.join('');
          if (prev.trim()) lastNonEmptyText = prev;
          currentTextParts = [];
          markStepStart();
        }
        return;
      }
      if (obj.type === 'message_update') {
        const ev = obj.assistantMessageEvent || {};
        const evType = String(ev.type || '');
        if (evType === 'thinking_delta') {
          markStepStart();
          pushThinking(ev.delta);
        } else if (evType === 'thinking_end') {
          flushThinking(4);
        } else if (evType === 'text_delta') {
          markStepStart();
          flushThinking(4);
          if (typeof ev.delta === 'string') currentTextParts.push(ev.delta);
          lastActivity = 'writing review';
          noteProgress({ kind: 'text', lastActivity });
          writeLivePatch({ lastActivity, lastMessage: liveSummaryText() });
        } else if (evType === 'text_end') {
          if (currentTextParts.length === 0 && typeof ev.content === 'string' && ev.content.trim()) {
            currentTextParts.push(ev.content);
          }
          lastActivity = 'writing review';
          noteProgress({ kind: 'text', lastActivity });
          writeLivePatch({ lastActivity, lastMessage: liveSummaryText() }, { force: true });
        } else if (evType === 'toolcall_end') {
          const tc = ev.toolCall || {};
          const name = String(tc.name || 'tool');
          const callId = String(tc.id || '');
          if (callId && seenToolCallEnds.has(callId)) return;
          if (callId) seenToolCallEnds.add(callId);
          flushThinking(4);
          const args = tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {};
          const target = args.path || args.file_path || args.filePath || args.pattern || args.command || '';
          lastActivity = target ? `${name} ${String(target).slice(0, 64)}` : name;
          writeLivePatch({ lastActivity, lastMessage: liveSummaryText() }, { force: true });
          emitProgress(`[${formatElapsed(Date.now() - startTime)}] ${lastActivity}`);
        }
        return;
      }
      if (obj.type === 'tool_execution_start') {
        const name = String(obj.toolName || 'tool');
        const callId = String(obj.toolCallId || '');
        if (callId && seenToolCalls.has(callId)) return;
        if (callId) seenToolCalls.add(callId);
        flushThinking(4);
        toolCount += 1;
        const args = obj.args && typeof obj.args === 'object' ? obj.args : {};
        const target = args.path || args.file_path || args.filePath || args.pattern || args.command || '';
        lastActivity = target ? `${name} ${String(target).slice(0, 64)}` : name;
        const sigParts = [args.path, args.file_path, args.filePath, args.pattern, args.query, args.command, args.offset, args.start_line, args.startLine, args.line, args.limit]
          .filter((v) => v !== undefined && v !== null && v !== '')
          .map((v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : JSON.stringify(v)));
        for (const [k, v] of Object.entries(args).sort(([a], [b]) => a.localeCompare(b))) {
          if (/^(?:content|text|body|patch|raw)$/i.test(k) || v === undefined || v === null || v === '') continue;
          sigParts.push(`${k}=${(typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : JSON.stringify(v)).slice(0, 100)}`);
          if (sigParts.join('|').length > 280) break;
        }
        const sig = `${name}:${sigParts.join('|')}`;
        if (callId) activeToolSigs.set(callId, sig);
        try { progressTracker.toolStart(sig, { reads: toolCount, lastActivity }); } catch {}
        writeLivePatch({ reads: toolCount, lastActivity, lastMessage: liveSummaryText() }, { force: true });
        emitProgress(`[${formatElapsed(Date.now() - startTime)}] ${lastActivity}`);
        return;
      }
      if (obj.type === 'tool_execution_end') {
        const callId = String(obj.toolCallId || '');
        const activeSig = callId ? activeToolSigs.get(callId) : '';
        if (activeSig) {
          activeToolSigs.delete(callId);
          try { progressTracker.toolEnd(activeSig); } catch {}
        }
        return;
      }
      if (obj.type === 'message_end') {
        const msg = obj.message;
        if (msg && String(msg.role || '').toLowerCase() === 'assistant') {
          const text = extractOmpMessageText(msg);
          if (text.trim()) lastAssistantText = text;
          if (msg.error || msg.stopReason === 'error') {
            flushThinking(4);
            const errText = accel.formatStreamError([msg.error, msg], { envelopes: [msg], fallback: finalError ? '' : 'omp assistant error' });
            finalError = accel.appendStreamError(finalError, errText, { priority: true });
          }
        }
        return;
      }
      if (obj.type === 'agent_end') {
        const messages = Array.isArray(obj.messages) ? obj.messages : [];
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const msg = messages[i];
          if (!msg || String(msg.role || '').toLowerCase() !== 'assistant') continue;
          const text = extractOmpMessageText(msg);
          if (text.trim()) {
            lastAssistantText = text;
            break;
          }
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
      if (stderr.length < 1024 * 1024) stderr += chunk.slice(0, 1024 * 1024 - stderr.length);
    });

    child.on('error', (err) => finish(1, err));
    child.on('close', (code) => {
      if (lineBuf.trim()) inspectLine(lineBuf);
      finish(code ?? 1);
    });

    hardTimer = setTimeout(() => {
      timedOut = true;
      accel.recordWatchdogTimeout('omp', {
        reason: 'hard_timeout', pid: child.pid, model, backend: 'cli',
        stalledAfterMs: 0, timeoutMs, elapsedMs: Date.now() - startTime, lastActivity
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
    const explicit = await canonicalizeConfiguredModelForRunner(requestedModel, 'omp', configuredModels);
    candidateModels = [explicit];
    modelPlan = accel.planModelCandidates([explicit], 'omp', { explicitModel: explicit });
  } else {
    const configModels = getConfigModels(cfg).filter((m) => isValidConfiguredModel(m));
    if (configModels.length === 0) {
      process.stderr.write(`[Review Gate] Invalid model for --run: "${cfg.model || ''}"\n`);
      process.exitCode = 2;
      return;
    }
    modelPlan = accel.planModelCandidates(configModels, 'omp');
    candidateModels = modelPlan.candidates;
  }
  const rawModel = candidateModels[0];
  const modelSpecMod = await getBackends();
  const backendsMod = process.env.REVIEW_GATE_WORKER !== '1' ? modelSpecMod : null;
  const backendCfg = backendsMod ? backendsMod.resolveBackendsConfig(cfg) : null;
  const candidateSpecs = candidateModels.map((m) => modelSpecMod.parseAgentModelSpec(m, 'omp'));
  const anyCrossAgent = candidateSpecs.some((s) => s.isCrossAgent);
  const routeBackendsRaw = backendsMod && backendCfg && (anyCrossAgent || (backendCfg.explicitBackends && backendCfg.hasNonCliBackend))
    ? backendCfg.backends
    : ['cli'];
  const routeBackends = routeBackendsRaw;
  const defaultBackend = Array.isArray(cfg.backends) && cfg.backends.length > 0 ? String(cfg.backends[0]) : 'acp';
  let configuredBackend = defaultBackend;
  const liveSessionId = String(opts.sessionId || '').trim() || String(process.env.PI_SESSION_ID || '').trim();
  writeLiveState({ model: rawModel, backend: configuredBackend, sessionId: liveSessionId, message: 'preparing review...' });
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
    if (packetData.autoCleanup && isManagedPacketFile(resolvedPacketPath)) packetToCleanup = resolvedPacketPath;
  }

  const extraTempPatchPaths = [];
  let changes = null;
  try {
    const effectiveCwd = opts.hasCwdFlag ? opts.cwd : (packetData?.cwd || opts.cwd);
    const effectiveTranscript = opts.transcript || packetData?.transcriptPath || '';
    const packetBaseDir = packetData?.cwd || effectiveCwd;
    const resolvedPacketFiles = (packetData?.files || []).map((f) => (path.isAbsolute(f) ? f : path.resolve(packetBaseDir, f)));
    const effectiveFiles = [...resolvedPacketFiles, ...(opts.files || [])];

    let taskFileText = '';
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
    }

    changes = collectChanges({ cwd: effectiveCwd, files: effectiveFiles, maxInlineChars: opts.maxInlineChars || MAX_INLINE_CHARS });
    const transcriptUserRequest = (packetData?.userRequest || extractUserContext(effectiveTranscript) || '').trim();
    const explicitNotes = [opts.task, taskFileText, packetData?.task, (process.env.REVIEW_GATE_TASK || '').trim()]
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .join('\n\n')
      .trim();
    const useSeparateTaskNotes = Boolean(explicitNotes && transcriptUserRequest);
    const userRequest = useSeparateTaskNotes ? transcriptUserRequest : (explicitNotes || transcriptUserRequest || '').trim();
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
    const agentName = resolveReadOnlyAgentName();
    const runPrechecks = !opts.noPrecheck && process.env.REVIEW_GATE_NO_PRECHECK !== '1' && process.env.REVIEW_GATE_NO_PRECHECK !== 'true';
    const prechecks = runPrechecks
      ? accel.runLocalStaticPrechecks({ cwd: effectiveCwd, gitRoot: changes.gitRoot, files: changes.changedFiles, fileMap: changes.changedFileMap, diffText: changes.rawDiffText })
      : null;
    const scopeKey = accel.normalizeScopeKey(effectiveFiles, effectiveCwd);
    const parentSessionId = String(opts.sessionId || packetData?.sessionId || 'default').trim() || 'default';
    if (parentSessionId !== 'default') writeLiveState({ sessionId: parentSessionId });
    const ckptRunner = parentSessionId !== 'default' ? `omp:${parentSessionId}` : 'omp';
    const ckptPath = accel.getCheckpointPath({ cwd: effectiveCwd, gitRoot: changes.gitRoot, scopeKey, runner: ckptRunner });
    const useCache = !opts.noCache && process.env.REVIEW_GATE_NO_CACHE !== '1' && process.env.REVIEW_GATE_NO_CACHE !== 'true';
    const forceFull = opts.full || process.env.REVIEW_GATE_FULL === '1' || process.env.REVIEW_GATE_FULL === 'true';
    const resetCkpt = opts.resetCheckpoint || process.env.REVIEW_GATE_RESET_CHECKPOINT === '1' || process.env.REVIEW_GATE_RESET_CHECKPOINT === 'true';
    const priorCkpt = accel.resolvePriorCheckpoint({
      cwd: effectiveCwd, gitRoot: changes.gitRoot, runner: ckptRunner, scopeKey,
      currentFiles: changes.changedFiles, useCache, resetCheckpoint: resetCkpt
    });
    const priorPartialBlock = accel.buildPriorPartialFindingsBlock(priorCkpt);
    if (priorPartialBlock) {
      taskNotes = [taskNotes, priorPartialBlock].filter(Boolean).join('\n\n');
    }
    const currentSnapshots = accel.buildFileSnapshots({ cwd: effectiveCwd, gitRoot: changes.gitRoot, files: changes.changedFiles, fileMap: changes.changedFileMap });
    const rawDiffTrim = String(changes.rawDiffText || '').trim();
    const totalDiffLines = rawDiffTrim ? rawDiffTrim.split(/\r?\n/).length : Object.values(currentSnapshots).reduce((sum, s) => sum + (s?.lines || 0), 0);
    const incrementalPlan = accel.evaluateIncrementalPlan({
      checkpoint: priorCkpt, headCommit: changes.headCommit, model: rawModel, currentSnapshots, totalDiffLines, forceFull: forceFull || (Array.isArray(priorCkpt?.coverage?.deferredFiles) && priorCkpt.coverage.deferredFiles.length > 0), resetCheckpoint: resetCkpt, multiRepo: Boolean(changes.multiRepo)
    });
    const prepackedTargets = (incrementalPlan.mode === 'incremental' && incrementalPlan.changedSincePrev.length > 0) ? incrementalPlan.changedSincePrev : changes.changedFiles;
    const prepackedContext = accel.collectPrepackedContext({
      cwd: effectiveCwd, gitRoot: changes.gitRoot, changedFiles: prepackedTargets, fileMap: changes.changedFileMap,
      repoFilesList: changes.allRepoFiles, skipRelSet: new Set(changes.inlineFullFiles || []),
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
    const baseShardCoverage = accel.snapshotShardPlanCoverage(shardPlan); const prompt = accel.buildDeterministicReviewPrompt(changes, {
      userRequest, taskNotes, promptTemplate, prechecks, incrementalPlan, prepackedContext, mcpMode: effMcp.mode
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
        backends: cfg.backends,
        allowUnenforcedOrca: cfg.allowUnenforcedOrca,
        agent: agentName || 'advisor-readonly',
        cwd: path.resolve(effectiveCwd),
        gitRoot: changes.gitRoot,
        truncated: changes.truncated,
        patchPath: changes.patchPath,
        packetPath: resolvedPacketPath,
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
          continueSessionId: prevSessionId || null
        },
        prompt
      })}\n`);
      return;
    }

    if (changes.unreadableFiles?.length > 0 && !rawDiffTrim && (changes.changedFiles.length === 0 || changes.unreadableFiles.length >= changes.changedFiles.length)) {
      process.stderr.write(`[Review Gate] Cannot run review: all target file(s) unreadable (${changes.unreadableFiles.join(', ')})\n`);
      process.exitCode = 1;
      return;
    }

    const ompBin = process.env.REVIEW_GATE_OMP_BIN || 'omp';
    const ompTarget = resolveCliBinary(ompBin);
    const timeoutMs = budgetCfg.totalTimeoutMs;
    const stallTimeoutMs = budgetCfg.stallTimeoutMs;
    const quiet = process.env.REVIEW_GATE_QUIET === '1' || process.env.REVIEW_GATE_QUIET === 'true';
    const isOmpResultFailed = (r) => Boolean(!r || r.timedOut || r.error || r.status !== 0 || r.parsedError || !r.parsedText || !r.parsedText.trim());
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
      const spec = modelSpecMod.parseAgentModelSpec(rawCandidateModel, 'omp');
      activeModel = rawCandidateModel;
      totalAttempts += 1;
      writeLiveState({ model: activeModel });

      if (routeBackend !== 'cli' && backendsMod) {
        configuredBackend = routeBackend;
        writeLiveState({ model: activeModel, backend: configuredBackend, message: `starting ${configuredBackend} review...` });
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
          agentName: spec.isCrossAgent ? undefined : agentName,
          mcpPolicy: effMcp,
          quiet,
          runner: 'omp',
          onBackendStart: (backend) => {
            configuredBackend = backend;
            writeLiveState({ model: activeModel, backend, message: `starting ${backend} review...` });
          },
          onProgress: (evt) => {
            const patch = { model: activeModel, backend: configuredBackend, status: 'running' };
            if (Number.isFinite(evt?.reads)) patch.reads = evt.reads;
            if (typeof evt?.lastActivity === 'string' && evt.lastActivity.trim()) patch.lastActivity = evt.lastActivity.trim();
            if (typeof evt?.lastThinking === 'string') patch.lastThinking = evt.lastThinking;
            if (typeof evt?.lastMessage === 'string') patch.lastMessage = evt.lastMessage;
            if (typeof evt?.thinkingStep === 'string') patch.thinkingStep = evt.thinkingStep;
            if (Number.isFinite(evt?.thinkingTokens)) patch.thinkingTokens = evt.thinkingTokens;
            if (Number.isFinite(evt?.outputTokens)) patch.outputTokens = evt.outputTokens;
            const bits = [];
            if (patch.reads > 0) bits.push(`${patch.reads} reads`);
            const act = String(patch.thinkingStep || patch.lastActivity || patch.lastMessage || '').replace(/\s+/g, ' ').trim();
            if (act) bits.push(act.slice(0, 140));
            patch.message = bits.join(' · ') || 'reviewing...';
            writeLiveState(patch);
          }
        });
        if (chainRes.handled && String(chainRes.text || '').trim()) {
          const outText = String(chainRes.text).trim();
          const verdict = summarizeReviewVerdict(outText);
          accel.clearModelCooldown('omp', activeModel);
          const hasUnreadableSnapshot = changes.unreadableFiles?.length > 0 || Object.values(currentSnapshots || {}).some((s) => s?.unreadable);
          if (useCache && !hasUnreadableSnapshot) {
            accel.saveCheckpoint(ckptPath, {
              status: 'done', headCommit: changes.headCommit, model: activeModel, round: incrementalPlan.round,
              verdict, findings: outText.slice(0, 12_000), sessionId: '', backend: chainRes.backend,
              backendSessionId: chainRes.sessionId || chainRes.dispatchId || '', files: currentSnapshots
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
          if (cfg.cooldownMinutes > 0) accel.markModelCooldown('omp', activeModel, { reason: 'quota', detail: reasonDetail, cooldownMinutes: cfg.cooldownMinutes });
          if (!quiet) process.stderr.write(`[Review Gate] Model ${activeModel} failed (quota: ${reasonDetail})\n`);
          if (overallDeadline - Date.now() <= minFallbackBudgetMs) break;
          continue;
        }
        if (chainRes.timedOut || chainRes.stalled) {
          const reasonDetail = String(chainRes.timeoutReason || detail).trim();
          res = { status: 1, stdout: '', stderr: '', parsedText: '', parsedError: reasonDetail, error: null, timedOut: Boolean(chainRes.timedOut), stalled: Boolean(chainRes.stalled) };
          failed = true;
          emptyOutput = true;
          if (!quiet) process.stderr.write(`[Review Gate] Model ${activeModel} ${chainRes.stalled ? 'stalled' : 'timed out'} (${reasonDetail})\n`);
          if (overallDeadline - Date.now() <= minFallbackBudgetMs) break;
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
        if (cls.shouldCooldown && cfg.cooldownMinutes > 0) accel.markModelCooldown('omp', activeModel, { reason: cls.reason, detail: cls.detail, cooldownMinutes: cfg.cooldownMinutes });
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
      const cliModel = spec.isCrossAgent ? '' : String(spec.model || '').trim();
      const ompArgs = [
        '-p', '--mode', 'json',
        '--no-tools', '--tools', 'read,grep,glob',
        '--agent-name', agentName || 'advisor-readonly',
        '--no-skills', '--no-context-files', '--no-rules', '--no-lsp'
      ];
      if (effSessionPersistence === 'none' && !warmReuseEnabled) ompArgs.push('--no-session');
      ompArgs.push('--cwd', effectiveCwd);
      if (cliModel && cliModel.toLowerCase() !== 'inherit') ompArgs.push('--model', cliModel);
      // Verified against `omp --help`: --thinking=<value> accepts off/minimal/low/medium/high/xhigh/max/persistent/auto.
      else if (!cliModel && spec.effort) ompArgs.push(`--thinking=${spec.effort}`);
      const warmKey = accel.buildWarmSessionKey({ cwd: effectiveCwd, parentSessionId, model: activeModel, effort: spec.effort || '', agentName: agentName || 'advisor-readonly' });
      const warmEntry = warmReuseEnabled ? accel.getWarmSession('omp', warmKey, { idleTimeoutMinutes: warmIdleMinutes }) : null;
      const warmResumeId = String(warmEntry?.sessionId || '');
      const runSingleOmpPass = async (passPrompt, { resumeId = '', timeoutOverrideMs = 0 } = {}) => {
        let effectiveTimeoutMs = timeoutOverrideMs > 0 ? timeoutOverrideMs : passTimeoutMs;
        let effectiveStallTimeoutMs = timeoutOverrideMs > 0 ? (budgetCfg.stallTimeoutMs > 0 ? Math.min(budgetCfg.stallTimeoutMs, effectiveTimeoutMs) : 0) : passStallTimeoutMs;
        const execPass = async (sid) => {
          const args = [...ompArgs];
          if (sid) args.push('--session', sid);
          return spawnOmpReview(buildCliLaunch(ompTarget, args), {
            cwd: effectiveCwd, input: passPrompt, timeoutMs: effectiveTimeoutMs, stallTimeoutMs: effectiveStallTimeoutMs,
            model: activeModel, agentName: agentName || 'advisor-readonly', heartbeatMs: resolveHeartbeatMs(), quiet,
            budget: budgetCfg,
            coverageReviewed: Array.isArray(shardPlan.reviewedFiles) ? shardPlan.reviewedFiles.length : changes.changedFiles.length,
            coverageTotal: Number(shardPlan.totalFiles) || changes.changedFiles.length,
            deferredCount: Array.isArray(shardPlan.deferredFiles) ? shardPlan.deferredFiles.length : 0
          });
        };
        let passRes = await execPass(resumeId);
        if (resumeId && isOmpResultFailed(passRes)) {
          if (!quiet) process.stderr.write('[Review Gate] OMP session --continue failed; falling back to fresh review...\n');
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
        writeLiveState({ model: activeModel, backend: 'cli', message: `parallel review (${shardPlan.shards.length} workers)...` });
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
                cwd: effectiveCwd, files: shardRealFiles, maxInlineChars: opts.maxInlineChars || MAX_INLINE_CHARS
              });
              if (shardChanges.patchPath) extraTempPatchPaths.push(shardChanges.patchPath);
              shardChanges = accel.restrictChangesToShard(shardChanges, shard);
              shardPrepacked = accel.collectPrepackedContext({
                cwd: effectiveCwd, gitRoot: shardChanges.gitRoot, changedFiles: shardChanges.changedFiles,
                fileMap: shardChanges.changedFileMap, repoFilesList: shardChanges.allRepoFiles,
                skipRelSet: new Set(shardChanges.inlineFullFiles || []),
                maxBundleChars: adaptivePrepackBudget
              });
              shardPrechecks = runPrechecks
                ? accel.runLocalStaticPrechecks({ cwd: effectiveCwd, gitRoot: shardChanges.gitRoot, files: shardChanges.changedFiles, fileMap: shardChanges.changedFileMap, diffText: shardChanges.rawDiffText })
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
            const r = await runSingleOmpPass(shardPrompt, { timeoutOverrideMs: shardTimeoutMs });
            shardOutputs[shardIdx] = {
              id: shard.id,
              label: shard.label,
              files: shard.files,
              failed: isOmpResultFailed(r),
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
            synthRes = await runSingleOmpPass(synthPrompt, {
              timeoutOverrideMs: synthTimeoutMs
            });
          } else {
            if (!quiet) process.stderr.write('[Review Gate] Overall timeout budget exhausted before synthesis pass; failing closed.\n');
            synthRes = { timedOut: true, status: 1, parsedText: '', parsedError: 'Overall timeout budget exhausted before synthesis pass', stderr: '', error: null };
          }
        }
        const synthFailed = synthRes ? isOmpResultFailed(synthRes) : false;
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
        const failedParsedErrors = failedRawPasses.map((r) => r?.parsedError).filter((s) => typeof s === 'string' && s.trim());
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
        res = await runSingleOmpPass(prompt, { resumeId: warmResumeId || (totalAttempts === 1 ? prevSessionId : '') });
      }
      emptyOutput = !res.parsedText || !res.parsedText.trim();
      failed = res.timedOut || Boolean(res.error) || res.status !== 0 || Boolean(res.parsedError) || emptyOutput;
      if (!failed) {
        accel.clearModelCooldown('omp', activeModel);
        if (warmReuseEnabled && res.sessionId) {
          accel.saveWarmSession('omp', warmKey, { sessionId: res.sessionId, model: activeModel, effort: spec.effort || '', idleTimeoutMinutes: warmIdleMinutes });
        }
        finalSuccess = true;
        break;
      }
      const cls = Array.isArray(res.failedPasses) && res.failedPasses.length > 0
        ? accel.classifyModelFailures(res.failedPasses)
        : accel.classifyModelFailure(res);
      const locked = cls.shouldCooldown && cfg.cooldownMinutes > 0;
      if (locked) accel.markModelCooldown('omp', activeModel, { cooldownMinutes: cfg.cooldownMinutes, reason: cls.reason, detail: cls.detail });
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

    if (!failed && !res?.stalled && !res?.timedOut && shardPlan?.deferredFiles?.length && res?.parsedText) {
      try { res.parsedText = accel.applyCoverageToVerdict(res.parsedText, shardPlan).text; } catch {}
    }
    const verdict = res.stalled
      ? 'Stalled'
      : (res.timedOut ? 'Timed out' : (res.error ? 'Launch failed' : (res.status !== 0 ? `Error (exit ${res.status ?? 1})` : (res.parsedError ? 'Review error' : (emptyOutput ? 'Empty output' : summarizeReviewVerdict(res.parsedText))))));
    const hasUnreadableSnapshot = changes.unreadableFiles?.length > 0 || Object.values(currentSnapshots || {}).some((s) => s?.unreadable);
    if (useCache && !hasUnreadableSnapshot) {
      accel.saveCheckpoint(ckptPath, {
        status: failed ? 'error' : 'done', headCommit: changes.headCommit, model: activeModel, round: incrementalPlan.round,
        verdict, findings: failed ? '' : String(res.parsedText || '').slice(0, 12_000),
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
    if (res.stalled) { process.stderr.write(`[Review Gate] Stalled: no progress for ${stallTimeoutMs}ms\n`); process.exitCode = 1; return; }
    if (res.timedOut) { process.stderr.write(`[Review Gate] Timed out after ${timeoutMs}ms\n`); process.exitCode = 1; return; }
    if (res.error) { process.stderr.write(`[Review Gate] Failed to launch ${ompTarget.resolved}: ${res.error.message}\n`); process.exitCode = 1; return; }
    if (emptyOutput && res.status === 0 && !res.parsedError) process.stderr.write('[Review Gate] Reviewer returned empty output\n');
    process.exitCode = res.status !== 0 ? (res.status ?? 1) : ((res.parsedError || emptyOutput) ? 1 : 0);
  } finally {
    if (!opts.dryRun) {
      for (const pPath of [changes?.patchPath, ...extraTempPatchPaths]) {
        if (!pPath) continue;
        try {
          if (fs.existsSync(pPath)) fs.writeFileSync(pPath, '', { encoding: 'utf8', mode: 0o600 });
          trashDirSafe(path.dirname(pPath));
        } catch {}
      }
      if (packetToCleanup) {
        try {
          if (fs.existsSync(packetToCleanup)) fs.writeFileSync(packetToCleanup, '', { encoding: 'utf8', mode: 0o600 });
          trashDirSafe(path.dirname(packetToCleanup));
        } catch {}
      }
      pruneStalePackets(getPacketTempRoot({ create: false }));
    }
    clearLiveState();
  }
}

const cliOpts = parseCliArgs(process.argv.slice(2));
if (cliOpts.clearCooldown && !cliOpts.run) {
  const requestedTarget = cliOpts.hasModelFlag && cliOpts.model ? cliOpts.model : '*';
  let target = requestedTarget;
  if (requestedTarget !== '*') {
    const configuredModels = getConfigModels(loadConfig()).filter((m) => isValidConfiguredModel(m));
    target = await canonicalizeConfiguredModelForRunner(requestedTarget, 'omp', configuredModels);
  }
  accel.clearModelCooldown('omp', target);
  process.stdout.write(`[Review Gate] Cleared cooldown for ${target === '*' ? 'all models' : target}\n`);
} else if (cliOpts.run && !cliOpts.clearCooldown) {
  await runCliReview(cliOpts);
} else {
  process.stderr.write('Usage: node review-gate-run.mjs --run [--dry-run] [--model <model>] [--cwd <dir>] [--files ...] | --clear-cooldown [--model <id>]\n');
  process.exitCode = 2;
}
