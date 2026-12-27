#!/usr/bin/env node
// Thin MCP stdio proxy for the Claude host. All state and worker sessions live in the daemon.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { canonicalWorkspaceRoot, getCacheDir, sha256 } from './config.mjs';
import { daemonRequest } from './daemon-client.mjs';

const HOST_ROOT = canonicalWorkspaceRoot(process.cwd());
const HOST_SESSION_ID = process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || '';

function pointerPath() {
  const key = process.platform === 'win32' ? HOST_ROOT.toLowerCase() : HOST_ROOT;
  return path.join(getCacheDir(), `host-pointer-${sha256(key, 16)}.json`);
}

function registerMcpHeartbeat() {
  if (!HOST_SESSION_ID) return;
  try {
    const file = pointerPath();
    let data = null;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* new pointer */ }
    const sessions = data?.schemaVersion === 2 && data?.sessions && typeof data.sessions === 'object' && !Array.isArray(data.sessions)
      ? { ...data.sessions }
      : {};
    const nowIso = new Date().toISOString();
    sessions[HOST_SESSION_ID] = { ts: nowIso, pid: process.pid };
    const payload = {
      schemaVersion: 2,
      workspaceRoot: HOST_ROOT,
      sessionId: HOST_SESSION_ID,
      sessions,
      updatedAt: nowIso
    };
    fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch { /* heartbeat is best-effort */ }
}

function sessionEntryInfo(entry) {
  if (entry && typeof entry === 'object') return { iso: entry.ts || '', pid: Number(entry.pid) || 0 };
  return { iso: entry || '', pid: 0 };
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code !== 'ESRCH'; }
}

function resolveHostSessionToken() {
  const envToken = String(process.env.ORCHESTRATOR_HOST_SESSION_TOKEN || HOST_SESSION_ID || '').trim();
  if (envToken) return envToken;
  try {
    const data = JSON.parse(fs.readFileSync(pointerPath(), 'utf8'));
    const sessionId = String(data?.sessionId || '').trim();
    const pointerRoot = canonicalWorkspaceRoot(String(data?.workspaceRoot || ''));
    const rootMatches = process.platform === 'win32' ? pointerRoot.toLowerCase() === HOST_ROOT.toLowerCase() : pointerRoot === HOST_ROOT;
    const updatedAt = Date.parse(String(data?.updatedAt || ''));
    const now = Date.now();
    const fresh = Number.isFinite(updatedAt) && now - updatedAt < 7 * 24 * 60 * 60 * 1000;
    if (!rootMatches || !fresh || !/^[A-Za-z0-9._:-]{4,200}$/.test(sessionId)) throw new Error('No active Claude host session token found.');
    // Fail closed when another session touched this workspace within the pointer TTL window; 5-minute recency misses long-running turns.
    const activeWindowMs = 24 * 60 * 60 * 1000;
    const active = new Set([sessionId]);
    if (data?.schemaVersion === 2 && data?.sessions && typeof data.sessions === 'object' && !Array.isArray(data.sessions)) {
      for (const [id, entry] of Object.entries(data.sessions)) {
        const info = sessionEntryInfo(entry);
        const ts = Date.parse(String(info.iso || ''));
        // Entries without a live long-lived pid (hooks/short-lived processes) must not poison ambiguity; only the current pointer session counts.
        if (typeof id === 'string' && id !== sessionId && info.pid > 0 && now - ts >= 0 && now - ts <= activeWindowMs && pidAlive(info.pid)) active.add(id);
      }
    }
    if (active.size > 1) {
      throw new Error(`AMBIGUOUS_HOST_SESSION: multiple Claude sessions are active in this workspace (${[...active].map((id) => id.slice(0, 12)).join(', ')}). Close other sessions or set ORCHESTRATOR_HOST_SESSION_TOKEN to the current Claude session_id (must match the Stop hook session_id, not an arbitrary token).`);
    }
    return sessionId;
  } catch (err) {
    if (String(err?.message || '').includes('AMBIGUOUS_HOST_SESSION')) throw err;
  }
  throw new Error('No active Claude host session token found. Start a prompt with the orchestrator UserPromptSubmit hook installed (or set ORCHESTRATOR_HOST_SESSION_TOKEN to the current Claude session_id).');
}

registerMcpHeartbeat();

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function okTool(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

function errorTool(message) {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(message || 'error') }) }] };
}

const TOOLS = [
  {
    name: 'orchestrate_dispatch',
    description: 'Delegate a task to an ACP worker session (async). Returns taskId immediately; poll with orchestrate_wait. Use only for non-trivial, token-saving, or independent work; simple tasks should be handled directly.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Clear task description and constraints.' },
        role: { type: 'string', description: 'Configured role name (defaults: implement = write-capable worker, research/plan = read-only researcher; custom roles allowed in orchestrator.json).' },
        cwd: { type: 'string', description: 'Workspace root (defaults to host working directory).' },
        acceptance: { type: 'string', description: 'Acceptance criteria / verification expected.' },
        context: { type: 'string', description: 'Extra context or file hints.' },
        hostSessionToken: { type: 'string', description: 'Must match the current Claude host session; auto-filled and validated when omitted.' },
        clientRequestId: { type: 'string', description: 'Idempotency key for safe retry.' },
        agent: { type: 'string', description: 'Optional configured agent name (claude, omp, antigravity/agy, codex, opencode).' },
        model: { type: 'string' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] }
      },
      required: ['task']
    }
  },
  {
    name: 'orchestrate_wait',
    description: 'Wait up to a bounded chunk (max 45s) for a job to reach a terminal state (done|failed|cancelled|stalled|interrupted|expired). Repeat if still running.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        waitMs: { type: 'number', description: 'Wait budget in ms (max 45000).' },
        hostSessionToken: { type: 'string', description: 'Must match the current Claude host session; auto-filled when omitted.' }
      },
      required: ['taskId']
    }
  },
  {
    name: 'orchestrate_status',
    description: 'Read job or worker-session status/result for the current host workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        sessionKey: { type: 'string' },
        hostSessionToken: { type: 'string', description: 'Must match the current Claude host session; auto-filled when omitted.' }
      }
    }
  },
  {
    name: 'orchestrate_cancel',
    description: 'Cancel a queued/running job and close its worker session safely.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        hostSessionToken: { type: 'string', description: 'Must match the current Claude host session; auto-filled when omitted.' }
      },
      required: ['taskId']
    }
  },
  {
    name: 'orchestrate_jobs',
    description: 'List recent orchestrator jobs for this host session/workspace (recovery after restart).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        state: { type: 'string' },
        limit: { type: 'number' },
        hostSessionToken: { type: 'string' }
      }
    }
  },
  {
    name: 'orchestrate_sessions',
    description: 'List live worker ACP sessions for this host session/workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        hostSessionToken: { type: 'string' }
      }
    }
  },
  {
    name: 'orchestrate_health',
    description: 'Check orchestrator daemon/agent health, or probe/reset agent cooldown/circuit state.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'probe', 'reset'] },
        agent: { type: 'string', description: 'Optional agent name to filter status/probe or reset a single agent.' }
      }
    }
  },
  {
    name: 'orchestrate_classify',
    description: 'Advisory heuristic: should this task stay direct or be delegated?',
    inputSchema: {
      type: 'object',
      properties: { task: { type: 'string' }, files: { type: 'array', items: { type: 'string' } } },
      required: ['task']
    }
  }
];

function classify(task, files = []) {
  const text = String(task || '');
  if (/\b(?:code\s+review|review\s+diff|review\s+changes)\b/i.test(text) && !/(implement|fix|refactor|edit|sửa)/i.test(text)) {
    return { recommendation: 'direct', reasons: ['code review is handled by the Review Gate, not worker delegation'], suggestedRole: 'research', suggestedAgent: 'claude' };
  }
  const heavy = /(refactor|implement|migrate|audit|investigate|research|test suite|multiple files|toàn bộ|nhiều file|kiến trúc|điều tra)/i.test(text)
    || text.length > 500 || (Array.isArray(files) && files.length > 2);
  if (!heavy) {
    return { recommendation: 'direct', reasons: ['task appears small/focused'], suggestedRole: 'implement', suggestedAgent: 'claude' };
  }
  const role = /(research|investigate|find|explain|audit|điều tra|tìm hiểu|nghiên cứu)/i.test(text) ? 'research' : 'implement';
  return { recommendation: 'delegate', reasons: ['task appears large or benefits from an isolated worker session'], suggestedRole: role, suggestedAgent: 'claude' };
}

function resolveHostCwd(rawCwd) {
  const requested = canonicalWorkspaceRoot(rawCwd ? String(rawCwd) : process.cwd());
  const rel = path.relative(HOST_ROOT, requested);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`cwd is outside the host workspace root: ${rawCwd}`);
  }
  return requested;
}

async function handleTool(name, args = {}) {
  if (name === 'orchestrate_classify') return okTool({ ok: true, ...classify(args.task, args.files) });
  if (name === 'orchestrate_health') {
    const body = { action: args.action || 'status' };
    if (typeof args.agent === 'string' && args.agent.trim()) body.agent = args.agent.trim();
    return okTool(await daemonRequest('/health', body));
  }
  const resolvedToken = resolveHostSessionToken();
  const hostSessionToken = String(args.hostSessionToken || resolvedToken);
  if (hostSessionToken !== resolvedToken) {
    throw new Error('hostSessionToken does not match the active Claude host session');
  }
  let cwd;
  if (['orchestrate_dispatch', 'orchestrate_jobs', 'orchestrate_sessions'].includes(name)) {
    cwd = resolveHostCwd(args.cwd);
  }
  if (name === 'orchestrate_dispatch') {
    const data = await daemonRequest('/dispatch', {
      task: args.task,
      role: args.role,
      cwd,
      hostWorkspaceRoot: HOST_ROOT,
      acceptance: args.acceptance,
      context: args.context,
      agent: args.agent,
      model: args.model,
      effort: args.effort,
      clientRequestId: args.clientRequestId,
      hostSessionToken: resolvedToken
    });
    return okTool(data);
  }
  if (name === 'orchestrate_wait') {
    const rawWaitMs = Number(args.waitMs);
    const waitMs = Math.max(0, Math.min(Number.isFinite(rawWaitMs) && rawWaitMs >= 0 ? rawWaitMs : 40_000, 45_000));
    return okTool(await daemonRequest('/wait', { taskId: args.taskId, waitMs, hostSessionToken }, { timeoutMs: waitMs + 10_000 }));
  }
  if (name === 'orchestrate_status') {
    return okTool(await daemonRequest('/status', {
      taskId: args.taskId,
      sessionKey: args.sessionKey,
      hostSessionToken
    }));
  }
  if (name === 'orchestrate_cancel') return okTool(await daemonRequest('/cancel', { taskId: args.taskId, hostSessionToken }));
  if (name === 'orchestrate_jobs') return okTool(await daemonRequest('/jobs', { hostSessionToken, cwd, state: args.state, limit: args.limit }));
  if (name === 'orchestrate_sessions') return okTool(await daemonRequest('/sessions', { hostSessionToken, cwd }));
  throw new Error(`Unknown tool: ${name}`);
}

async function handleMessage(msg) {
  if (!msg || msg.jsonrpc !== '2.0') return;
  const hasId = msg.id !== undefined && msg.id !== null;
  if (!hasId) return;
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  try {
    if (msg.method === 'initialize') {
      reply({
        protocolVersion: msg.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'orchestrator', version: '1.0.0' }
      });
      return;
    }
    if (msg.method === 'ping') { reply({}); return; }
    if (msg.method === 'tools/list') { reply({ tools: TOOLS }); return; }
    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      try {
        reply(await handleTool(name, msg.params?.arguments || {}));
      } catch (err) {
        reply(errorTool(err?.message || err));
      }
      return;
    }
    fail(-32601, `Method not found: ${msg.method}`);
  } catch (err) {
    fail(-32603, String(err?.message || err));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let inFlight = 0;
let inputClosed = false;
function maybeExit() {
  // Do not hard-exit: let buffered stdout writes drain before the empty event loop ends the process.
  if (inputClosed && inFlight === 0) process.exitCode = 0;
}
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  inFlight += 1;
  void Promise.resolve(handleMessage(msg)).catch(() => {}).finally(() => { inFlight -= 1; maybeExit(); });
});
rl.on('close', () => { inputClosed = true; maybeExit(); });
