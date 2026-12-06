#!/usr/bin/env node
// Check-in guard for Codex CLI (PreToolUse + PostToolUse + Stop).
// Never kills processes; blocks pure sleep-polling (string or argv array) and reminds agent
// before stopping if a process-tool running job has not finished or been stopped.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const STATE_DIR = process.env.CHECKIN_GUARD_STATE_DIR || path.join(os.tmpdir(), 'agent-checkin-guard');
const PURE_SLEEP_RE = /^\s*(?:sleep\s+\d+(?:\.\d+)?[smhd]?|start-sleep(?:\s+-(?:s|seconds|m|milliseconds))?\s+\d+|timeout\s+\/t\s+\d+(?:\s+\/nobreak)?)\s*$/i;
const SHELL_TOOL_RE = /^(?:bash|powershell|shell|shell_command|exec_command|run_command)$/i;
const JOB_RUN_RE = /(?:^|[_:])(?:proc|job)_run$/i;
const JOB_CHECK_RE = /(?:^|[_:])(?:proc|job)_(?:wait|status)$/i;
const JOB_STOP_RE = /(?:^|[_:])(?:proc|job)_stop$/i;
const JOB_LIST_RE = /(?:^|[_:])(?:proc|job)_list$/i;
const NOT_FOUND_RE = /job not found/i;

const SLEEP_POLL_REASON = [
  '[CHECK-IN REQUIRED] Khong dung lenh sleep de cho/poll tien trinh!',
  'Hay dung MCP process-tool (proc_run / proc_wait) de kiem tra theo chu ky ma khong treo turn.'
].join('\n');

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function blockPreTool(reason) {
  process.stdout.write(`${JSON.stringify({ decision: 'block', reason })}\n`);
  process.stderr.write(`${reason}\n`);
  process.exit(2);
}

function stopAllow() {
  process.stdout.write('{}\n');
  process.exit(0);
}

function stopBlock(reason) {
  process.stdout.write(`${JSON.stringify({ decision: 'block', reason })}\n`);
  process.exit(0);
}

function isReadOnlyContext(payload) {
  if (process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true') return true;
  const candidates = [payload?.agent_type, payload?.agent_name, payload?.subagent_type, payload?.agent];
  for (const c of candidates) {
    if (!c) continue;
    if (typeof c === 'string' && c.trim().toLowerCase() === 'advisor-readonly') return true;
    if (typeof c === 'object') {
      const id = String(c.id || c.name || '').trim().toLowerCase();
      if (id === 'advisor-readonly') return true;
    }
  }
  return false;
}

function stateFileFor(sessionId) {
  const key = crypto.createHash('sha256').update(String(sessionId || 'default')).digest('hex').slice(0, 16);
  return path.join(STATE_DIR, `codex-${key}.json`);
}

function loadState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      pendingJobs: Array.isArray(parsed?.pendingJobs) ? parsed.pendingJobs : []
    };
  } catch {
    return { pendingJobs: [] };
  }
}

function saveState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const content = `${JSON.stringify(state)}\n`;
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, content, 'utf8');
      fs.renameSync(tmp, file);
    } catch {
      fs.writeFileSync(file, content, 'utf8');
    }
  } catch {
    // Fail-open on state persistence errors
  }
}

function normalizeToolInput(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try { return JSON.parse(trimmed); } catch {}
    }
    return {};
  }
  return raw && typeof raw === 'object' ? raw : {};
}

function extractFromArgv(arr) {
  const parts = arr.map((x) => String(x ?? '')).filter(Boolean);
  if (parts.length === 0) return '';
  const head = path.basename(parts[0]).toLowerCase();
  if (/^(?:bash|sh|zsh|dash)(?:\.exe)?$/.test(head)) {
    const idx = parts.findIndex((p, i) => i > 0 && /^-[a-z]*c[a-z]*$/i.test(p));
    if (idx !== -1 && idx + 1 < parts.length) return parts[idx + 1];
  } else if (/^(?:pwsh|powershell)(?:\.exe)?$/.test(head)) {
    const idx = parts.findIndex((p, i) => i > 0 && /^[/-](?:c|command)$/i.test(p));
    if (idx !== -1 && idx + 1 < parts.length) return parts.slice(idx + 1).join(' ');
  } else if (/^cmd(?:\.exe)?$/.test(head)) {
    const idx = parts.findIndex((p, i) => i > 0 && /^\/[ck]$/i.test(p));
    if (idx !== -1 && idx + 1 < parts.length) return parts.slice(idx + 1).join(' ');
  }
  return parts.join(' ');
}

function getCommandText(input) {
  if (!input || typeof input !== 'object') return '';
  for (const k of ['command', 'CommandLine', 'cmd', 'script', 'Script']) {
    const val = input[k];
    if (typeof val === 'string' && val.trim()) return val;
    if (Array.isArray(val) && val.length > 0) {
      const extracted = extractFromArgv(val);
      if (extracted.trim()) return extracted;
    }
  }
  return '';
}

function extractTextValue(val, depth = 0) {
  if (val == null || depth > 5) return '';
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) {
    return val.map((item) => extractTextValue(item, depth + 1)).filter(Boolean).join('\n');
  }
  if (typeof val === 'object') {
    if (typeof val.text === 'string') return val.text;
    if (typeof val.content === 'string') return val.content;
    if (Array.isArray(val.content)) return extractTextValue(val.content, depth + 1);
    if (val.output != null) return extractTextValue(val.output, depth + 1);
    if (val.result != null) return extractTextValue(val.result, depth + 1);
    try { return JSON.stringify(val); } catch { return ''; }
  }
  return '';
}

function extractResponseText(payload) {
  const resp = payload?.tool_response ?? payload?.toolResponse ?? payload?.response ?? payload?.output;
  return extractTextValue(resp);
}

function isToolError(payload, text) {
  const resp = payload?.tool_response ?? payload?.toolResponse ?? payload?.response ?? payload?.output;
  if (payload?.isError === true || payload?.error != null || payload?.ok === false) return true;
  if (resp && typeof resp === 'object' && (resp.isError === true || resp.error != null)) return true;
  return /^Error:/i.test(String(text || '').trim());
}

function parseJsonObject(text) {
  if (!text) return null;
  const trimmed = text.trim();
  try {
    const obj = JSON.parse(trimmed);
    if (obj && typeof obj === 'object') return obj;
  } catch {}
  const m = trimmed.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const obj = JSON.parse(m[0]);
      if (obj && typeof obj === 'object') return obj;
    } catch {}
  }
  return null;
}

function parseJobPayload(text) {
  const obj = parseJsonObject(text);
  return obj && obj.jobId ? obj : null;
}

function parseJobListPayload(text) {
  const obj = parseJsonObject(text);
  return obj && Array.isArray(obj.jobs) ? obj : null;
}

const raw = await readStdin();
if (!raw.trim()) process.exit(0);

let payload;
try { payload = JSON.parse(raw); } catch { process.exit(0); }

const eventName = String(payload?.hook_event_name ?? payload?.event ?? '').trim();
const toolName = String(payload?.tool_name ?? payload?.toolName ?? '').trim();
const sessionId = payload?.session_id || payload?.sessionId || payload?.conversation_id || payload?.conversationId || payload?.transcript_path || payload?.transcriptPath || 'default';
const toolInput = normalizeToolInput(payload?.tool_input ?? payload?.input ?? payload?.arguments);
const statePath = stateFileFor(sessionId);

if (eventName === 'PreToolUse' || (!eventName && toolName)) {
  const cmd = getCommandText(toolInput);
  if (SHELL_TOOL_RE.test(toolName) && cmd && PURE_SLEEP_RE.test(cmd)) {
    blockPreTool(SLEEP_POLL_REASON);
  }
  process.exit(0);
}

if (eventName === 'PostToolUse') {
  if (isReadOnlyContext(payload)) process.exit(0);
  const state = loadState(statePath);
  let dirty = false;

  if (JOB_RUN_RE.test(toolName)) {
    const text = extractResponseText(payload);
    if (!isToolError(payload, text)) {
      const job = parseJobPayload(text);
      if (job?.jobId && job.status === 'running' && !state.pendingJobs.includes(job.jobId)) {
        state.pendingJobs.push(job.jobId);
        dirty = true;
      }
    }
  } else if (JOB_CHECK_RE.test(toolName)) {
    const text = extractResponseText(payload);
    const err = isToolError(payload, text);
    const job = err ? null : parseJobPayload(text);
    const jid = job?.jobId || toolInput?.jobId;
    if (jid) {
      if ((err || job === null) && NOT_FOUND_RE.test(text)) {
        if (state.pendingJobs.includes(jid)) {
          state.pendingJobs = state.pendingJobs.filter((id) => id !== jid);
          dirty = true;
        }
      } else if (!err && job !== null && typeof job.status === 'string') {
        if (job.status === 'running') {
          if (!state.pendingJobs.includes(jid)) {
            state.pendingJobs.push(jid);
            dirty = true;
          }
        } else if (state.pendingJobs.includes(jid)) {
          state.pendingJobs = state.pendingJobs.filter((id) => id !== jid);
          dirty = true;
        }
      }
    }
  } else if (JOB_STOP_RE.test(toolName)) {
    const text = extractResponseText(payload);
    const err = isToolError(payload, text);
    const job = err ? null : parseJobPayload(text);
    const jid = job?.jobId || toolInput?.jobId;
    if (jid && state.pendingJobs.includes(jid)) {
      const stillRunning = job?.status === 'running' && job?.stopped === false;
      if (((err || job === null) && NOT_FOUND_RE.test(text)) || (!err && job !== null && !stillRunning)) {
        state.pendingJobs = state.pendingJobs.filter((id) => id !== jid);
        dirty = true;
      }
    }
  } else if (JOB_LIST_RE.test(toolName)) {
    const text = extractResponseText(payload);
    if (!isToolError(payload, text)) {
      const listObj = parseJobListPayload(text);
      if (listObj && state.pendingJobs.length > 0) {
        const runningIds = new Set(listObj.jobs.filter((j) => j?.status === 'running' && j?.jobId).map((j) => j.jobId));
        const next = state.pendingJobs.filter((id) => runningIds.has(id));
        if (next.length !== state.pendingJobs.length) {
          state.pendingJobs = next;
          dirty = true;
        }
      }
    }
  }

  if (dirty) saveState(statePath, state);
  process.exit(0);
}

if (eventName === 'Stop') {
  if (isReadOnlyContext(payload) || payload?.stop_hook_active === true) stopAllow();
  const state = loadState(statePath);
  if (state.pendingJobs.length > 0) {
    const list = state.pendingJobs.join(', ');
    state.pendingJobs = [];
    saveState(statePath, state);
    stopBlock(
      `[CHECK-IN REQUIRED] Con process-tool dang chay chua kiem tra (${list}). ` +
      'Khong kill tien trinh, nhung hay goi proc_wait / proc_status de kiem tra truoc khi ket thuc turn.'
    );
  }
  stopAllow();
}

process.exit(0);
