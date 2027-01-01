#!/usr/bin/env node
// PreToolUse + UserPromptSubmit gate: NEVER blocks edits. Tracks touched files/edits per session;
// once the direct-edit budget is crossed (maxFiles / maxEditsPerFile), injects ONE PreToolUse
// additionalContext telling the model to auto-dispatch the remaining work to the orchestrator
// (without asking the user) only if it truly needs it, otherwise keep editing directly.
// /direct and /orch slash commands emit ORCHESTRATOR_GATE_MODE=<mode> to override the session;
// only the explicit /orch mode still denies edits until dispatch.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const DISPATCH_TOOL = 'mcp__orchestrator__orchestrate_dispatch';
const MODE_RE = /ORCHESTRATOR_GATE_MODE=(direct|orch|auto)\b/i;
const DEFAULTS = { enabled: true, maxFiles: 1, maxEditsPerFile: 5 };
const LOCK_TIMEOUT_MS = 3000;
const STALE_LOCK_MS = 10_000;
const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function claudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function configPath() {
  if (process.env.ORCHESTRATOR_CONFIG) return path.resolve(process.env.ORCHESTRATOR_CONFIG);
  return path.join(claudeDir(), 'orchestrator', 'orchestrator.json');
}

function loadSettings() {
  let file = {};
  try {
    const data = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    if (data?.gate && typeof data.gate === 'object' && !Array.isArray(data.gate)) file = data.gate;
  } catch { /* defaults */ }
  const num = (value, fallback) => {
    if (value === null || value === undefined || value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  };
  return {
    enabled: typeof file.enabled === 'boolean' ? file.enabled : DEFAULTS.enabled,
    maxFiles: Math.max(1, Math.floor(num(file.maxFiles, DEFAULTS.maxFiles))),
    maxEditsPerFile: Math.max(1, Math.floor(num(file.maxEditsPerFile, DEFAULTS.maxEditsPerFile)))
  };
}

function cacheDir() {
  if (process.env.ORCHESTRATOR_CACHE_DIR) return path.resolve(process.env.ORCHESTRATOR_CACHE_DIR);
  const base = process.platform === 'win32'
    ? (process.env.LOCALAPPDATA || process.env.APPDATA || os.tmpdir())
    : (process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'));
  return path.join(base, 'agent-orchestrator');
}

function statePath(sessionId) {
  const hash = crypto.createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 16);
  return path.join(cacheDir(), 'route-state', `${hash}.json`);
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch { /* no SharedArrayBuffer */ }
}

function acquireLock(lockPath) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return false;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > STALE_LOCK_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch { /* lock just released */ }
      sleepSync(15);
    }
  }
  return false;
}

function releaseLock(lockPath) {
  try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
}

function readState(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return {
        sessionId: String(data.sessionId || ''),
        mode: ['auto', 'direct', 'orch'].includes(data.mode) ? data.mode : 'auto',
        files: data.files && typeof data.files === 'object' && !Array.isArray(data.files) ? data.files : {},
        dispatchedAt: typeof data.dispatchedAt === 'string' ? data.dispatchedAt : null,
        advisedAt: typeof data.advisedAt === 'string' ? data.advisedAt : null
      };
    }
  } catch { /* new state */ }
  return { sessionId: '', mode: 'auto', files: {}, dispatchedAt: null, advisedAt: null };
}

function sweepStates(dir, keepFile) {
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.lock')) continue;
      const target = path.join(dir, name);
      if (target === keepFile) continue;
      try {
        if (now - fs.statSync(target).mtimeMs > STATE_TTL_MS) fs.unlinkSync(target);
      } catch { /* raced with another sweep */ }
    }
  } catch { /* fail-open */ }
}

function writeState(file, state) {
  try {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }));
    sweepStates(dir, file);
  } catch { /* fail-open */ }
}

function withStateLock(file, fn) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); } catch { return; }
  const lockPath = `${file}.lock`;
  if (!acquireLock(lockPath)) return;
  try { fn(); } finally { releaseLock(lockPath); }
}

function normalizeFile(rawPath, cwd) {
  const raw = String(rawPath || '').trim();
  if (!raw) return '';
  let resolved = path.isAbsolute(raw) ? raw : path.resolve(cwd || process.cwd(), raw);
  try { resolved = fs.realpathSync.native(resolved); } catch { /* file may not exist yet */ }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function emit(out) {
  if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
}

function deny(reason) {
  emit({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason
    }
  });
}

function advise(context) {
  emit({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: context
    }
  });
}

function buildAdvice(files, fileCount, settings) {
  const touched = Object.keys(files).map((f) => `- ${f}`).join('\n') || '- (chưa có)';
  return `[Orchestrator Gate] Session đã sửa ${fileCount} file (vượt ngưỡng làm trực tiếp ${settings.maxFiles} file / ${settings.maxEditsPerFile} lần mỗi file). Gate KHÔNG chặn — các lượt sửa tiếp tục bình thường.\n`
    + `Nếu phần việc còn lại thực sự cần orchestrator (sửa nhiều file/nhiều bước), TỰ dispatch ngay trong lượt này, KHÔNG hỏi người dùng: gọi mcp__orchestrator__orchestrate_dispatch (role "implement") với goal hiện tại, phần việc còn lại và các file đã sửa:\n${touched}\n`
    + `kèm \`git diff\` hiện tại; rồi poll mcp__orchestrator__orchestrate_wait tới khi xong và tự kiểm chứng kết quả. Nếu phần việc còn lại nhỏ, không thực sự cần orchestrator, hoặc orchestrator không khả dụng thì cứ sửa trực tiếp như bình thường.`;
}

function handlePrompt(payload, file, sessionId) {
  const prompt = String(payload?.prompt || '');
  const match = prompt.match(MODE_RE);
  if (!match) return;
  const mode = match[1].toLowerCase();
  withStateLock(file, () => {
    const state = readState(file);
    if (!state.sessionId) state.sessionId = sessionId;
    state.mode = mode;
    writeState(file, state);
  });
  const info = mode === 'direct'
    ? '[Orchestrator Gate] Session mode = direct: sửa file trực tiếp trên session chính, không bắt dispatch.'
    : mode === 'orch'
      ? '[Orchestrator Gate] Session mode = orch: mọi Edit/Write bị chặn cho tới khi gọi mcp__orchestrator__orchestrate_dispatch (role implement).'
      : '[Orchestrator Gate] Session mode = auto: gate theo ngưỡng file/edit.';
  emit({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: info } });
}

function handlePreTool(payload, settings, file, sessionId) {
  const toolName = String(payload?.tool_name || payload?.toolName || '');
  if (!toolName) return;

  if (toolName === DISPATCH_TOOL) {
    withStateLock(file, () => {
      const state = readState(file);
      if (!state.sessionId) state.sessionId = sessionId;
      state.dispatchedAt = new Date().toISOString();
      writeState(file, state);
    });
    return;
  }
  if (!EDIT_TOOLS.has(toolName)) return;

  const input = payload?.tool_input || payload?.toolInput || {};
  const rawPath = input.file_path || input.notebook_path || input.path || '';
  const key = normalizeFile(rawPath, payload?.cwd) || `unknown:${toolName}`;

  withStateLock(file, () => {
    const state = readState(file);
    if (!state.sessionId) state.sessionId = sessionId;
    if (state.dispatchedAt || state.mode === 'direct') return;

    if (state.mode === 'orch') {
      deny('[Orchestrator Gate] Session đang ở chế độ orch: gọi mcp__orchestrator__orchestrate_dispatch (role implement) trước khi sửa file.');
      return;
    }

    const files = { ...state.files };
    const isNew = !Object.prototype.hasOwnProperty.call(files, key);
    const nextFileCount = Object.keys(files).length + (isNew ? 1 : 0);
    const edits = (files[key] || 0) + 1;
    files[key] = edits;
    state.files = files;

    let advice = '';
    if (!state.advisedAt && (nextFileCount > settings.maxFiles || edits > settings.maxEditsPerFile)) {
      state.advisedAt = new Date().toISOString();
      advice = buildAdvice(files, Object.keys(files).length, settings);
    }
    writeState(file, state);
    if (advice) advise(advice);
  });
}

function main() {
  if (process.env.ORCHESTRATOR_WORKER === '1') return;
  if (process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_SKIP === '1') return;
  if (process.env.ORCHESTRATOR_GATE_DISABLED === '1') return;

  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { return; }
  if (!raw.trim()) return;
  let payload;
  try { payload = JSON.parse(raw); } catch { return; }

  const eventName = String(payload?.hook_event_name || payload?.hookEventName || '').toLowerCase();
  const sessionId = String(payload?.session_id || payload?.sessionId || '').trim();
  if (!/^[A-Za-z0-9._:-]{1,200}$/.test(sessionId)) return;

  const settings = loadSettings();
  const file = statePath(sessionId);
  if (eventName === 'userpromptsubmit') {
    handlePrompt(payload, file, sessionId);
    return;
  }
  if (eventName === 'pretooluse') {
    if (!settings.enabled) return;
    handlePreTool(payload, settings, file, sessionId);
  }
}

main();
