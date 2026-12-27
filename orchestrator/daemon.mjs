#!/usr/bin/env node
// Orchestrator daemon: owns ACP worker sessions, async jobs, permissions and health state.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  CONTRACT_VERSION,
  TERMINAL_STATES,
  agentFamily,
  canonicalSessionKey,
  getCacheDir,
  getDaemonStatePath,
  getJobsPath,
  getRoleCandidates,
  getRoles,
  getStickyPath,
  loadConfig,
  mcpHash,
  policyHash,
  resolveAgentKey,
  resolveAgentMode,
  resolveRoleRuntime,
  resolveRoleWorker,
  sha256
} from './config.mjs';
import { OrchestratorAcpClient, ensureWorkerClaudeConfigDir } from './acp-client.mjs';
import { createPermissionPolicy } from './permission-policy.mjs';
import { WORKER_CONTRACT, buildHandoff, buildWorkerPrompt } from './prompts.mjs';

const brokerMod = await import(new URL('./review-gate-acp-broker.mjs', import.meta.url))
  .catch(() => import('../templates/hooks/common/review-gate-acp-broker.mjs'));
const markersMod = await import(new URL('./review-gate-delegated.mjs', import.meta.url))
  .catch(() => import('../templates/hooks/common/review-gate-delegated.mjs'));
const { resolveBinary, tryAcquireFileLock, writeFileAtomic } = brokerMod;

const DAEMON_VERSION = 1;
const TERMINAL = TERMINAL_STATES;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function nowIso() { return new Date().toISOString(); }

function agentSupportsSessionAgent(agentKey, agentCfg) {
  if (agentCfg?.sessionAgentConfig === true) return true;
  if (agentCfg?.sessionAgentConfig === false) return false;
  return agentFamily(agentKey) === 'claude';
}

function workerDefinitionCandidates(agentKey, worker) {
  const home = os.homedir();
  const family = agentFamily(agentKey);
  if (family === 'omp') {
    const roots = [];
    if (process.env.OMP_HOME) roots.push(path.join(process.env.OMP_HOME, 'agent', 'agents'));
    if (process.env.OMP_PROFILE) roots.push(path.join(home, '.omp', 'profiles', process.env.OMP_PROFILE, 'agent', 'agents'));
    roots.push(path.join(home, '.omp', 'agent', 'agents'));
    return roots.map((root) => path.join(root, `${worker}.md`));
  }
  if (family === 'opencode') {
    const roots = [];
    if (process.env.OPENCODE_CONFIG_DIR) roots.push(path.join(process.env.OPENCODE_CONFIG_DIR, 'agents'));
    roots.push(path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode', 'agents'));
    return roots.map((root) => path.join(root, `${worker}.md`));
  }
  if (family === 'antigravity') {
    const roots = [];
    if (process.env.GEMINI_CONFIG_DIR) roots.push(path.join(process.env.GEMINI_CONFIG_DIR, 'agents'));
    if (process.env.ANTIGRAVITY_CONFIG_DIR) roots.push(path.join(process.env.ANTIGRAVITY_CONFIG_DIR, 'agents'));
    roots.push(path.join(home, '.gemini', 'config', 'agents'));
    return roots.map((root) => path.join(root, worker, 'agent.md'));
  }
  if (family === 'codex') {
    const root = process.env.CODEX_HOME || path.join(home, '.codex');
    return [path.join(root, 'agents', `${worker}.toml`)];
  }
  return [];
}

function agentWorkerDefinitionsAvailable(agentKey, workers) {
  const family = agentFamily(agentKey);
  const list = Array.isArray(workers) ? workers : [];
  if (list.length === 0) return true;
  if (family === 'claude') {
    try {
      const dir = ensureWorkerClaudeConfigDir();
      return list.every((w) => fs.existsSync(path.join(dir, 'agents', `${w}.md`)));
    } catch { return false; }
  }
  for (const worker of list) {
    const candidates = workerDefinitionCandidates(agentKey, worker);
    if (candidates.length === 0) return false;
    if (!candidates.some((candidate) => fs.existsSync(candidate))) return false;
  }
  return true;
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve(stdout);
    });
  });
}

const canonicalRootCache = new Map();
const CANONICAL_ROOT_TTL_MS = 60_000;

async function canonicalWorkspaceRootCached(cwd) {
  const resolved = path.resolve(cwd || process.cwd());
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const cached = canonicalRootCache.get(key);
  if (cached && Date.now() - cached.at < CANONICAL_ROOT_TTL_MS) return cached.root;
  let root = resolved;
  try {
    const top = (await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: resolved, encoding: 'utf8', timeout: 5_000, windowsHide: true
    })).trim();
    if (top) root = path.resolve(top);
  } catch { /* non-git: use resolved cwd */ }
  try { root = await fs.promises.realpath(root); } catch { /* keep resolved path */ }
  canonicalRootCache.set(key, { root, at: Date.now() });
  return root;
}

function publicJob(job) {
  return {
    taskId: job.taskId,
    clientRequestId: job.clientRequestId,
    state: job.state,
    role: job.role,
    agent: job.agent,
    workerAgent: job.workerAgent,
    model: job.model || '',
    effort: job.effort || '',
    cwd: job.cwd,
    workspaceRoot: job.workspaceRoot,
    hostSessionToken: job.hostSessionToken,
    parentSessionId: job.parentSessionId || undefined,
    sessionKey: job.sessionKey || undefined,
    createdAt: job.createdAt,
    startedAt: job.startedAt || undefined,
    finishedAt: job.finishedAt || undefined,
    heartbeatAt: job.heartbeatAt || undefined,
    durationMs: job.startedAt ? (job.finishedAt ? Date.parse(job.finishedAt) - Date.parse(job.startedAt) : Date.now() - Date.parse(job.startedAt)) : undefined,
    changedFiles: job.changedFiles || [],
    deletedFiles: job.deletedFiles || [],
    attempts: job.attempts || [],
    permissionDecisions: job.permissionDecisions || [],
    result: job.result || undefined,
    error: job.error || undefined,
    warnings: job.warnings || []
  };
}

function updateText(update) {
  const content = update?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('');
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  if (typeof update?.delta === 'string') return update.delta;
  return typeof update?.text === 'string' ? update.text : '';
}

function updateToolLabel(update) {
  const type = String(update?.sessionUpdate || update?.type || '').toLowerCase();
  if (!type.includes('tool_call')) return '';
  const title = String(update?.title || update?.name || update?.tool || update?.kind || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return title;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code !== 'ESRCH'; }
}

function classifyFailure(message, stopReason = '') {
  let text = String(message || '');
  // Non-complete stop errors embed up to 400 chars of worker text; only the ACP-generated prefix may trigger agent-level cooldown.
  if (/^ACP stopped with non-complete reason:/i.test(text)) {
    const reason = String(stopReason || '').trim();
    text = reason && text.startsWith(`ACP stopped with non-complete reason: ${reason}`)
      ? `ACP stopped with non-complete reason: ${reason}`
      : (text.match(/^(ACP stopped with non-complete reason:\s*[^:\r\n]+)/i)?.[1] || 'ACP stopped with non-complete reason');
  }
  if (/(?:HTTP\s*429\b|\(code\s*429\)|\bE429\b|(?:status|code|statusCode|httpStatus|http_status|errorCode|error_code)\s*[:=]\s*["']?429\b|\bRESOURCE_EXHAUSTED\b|\binsufficient[_\s-]+quota\b|\bquota(?:\s+has\s+been)?\s+exceeded\b|\bexceeded\s+your\s+(?:current\s+)?quota\b|\btoo many requests\b|\brate[_\s-]?limit(?:ed|[_\s-]+(?:exceeded|error))\b)/i.test(text)) {
    return { code: 'AGENT_QUOTA', retryable: true, hint: 'Agent đang hết quota/rate-limit; thử lại sau cooldown hoặc xử lý trực tiếp.' };
  }
  if (/(?:HTTP\s*40[13]\b|\(code\s*40[13]\)|\bE40[13]\b|(?:status|code|statusCode|httpStatus|http_status|errorCode|error_code)\s*[:=]\s*["']?40[13]\b|\bunauthorized\b|\bauthentication required\b|\binvalid[ _-]?api[ _-]?key\b|\bnot logged in\b|\blogin required\b|\bcredentials?\s+(?:expired|invalid|missing)\b|\btoken\s+expired\b|\bexpired\s+token\b)/i.test(text)) {
    return { code: 'AGENT_AUTH_REQUIRED', retryable: true, hint: 'Agent cần đăng nhập/refresh credentials; đăng nhập lại rồi chạy orchestrate_health action=reset agent=<name>.' };
  }
  if (/\bstalled\b/i.test(text)) {
    return { code: 'ACP_STALLED', retryable: true, hint: 'Worker không có tiến triển; xem partial diff và thử lại với task nhỏ hơn.' };
  }
  if (/timeout/i.test(text)) {
    return { code: 'ACP_TIMEOUT', retryable: true, hint: 'Worker vượt quá thời gian cho phép; tăng timeouts.taskMs hoặc chia nhỏ task.' };
  }
  if (/session\/new|initialize|RPC error/i.test(text)) {
    return { code: 'ACP_PROTOCOL_ERROR', retryable: false, hint: 'Lỗi giao thức ACP; kiểm tra log/adapter và worker agent definition.' };
  }
  if (/ENOENT|cannot launch|spawn|not installed|ACP process exited/i.test(text)) {
    return { code: 'ACP_SPAWN_ERROR', retryable: false, hint: 'Không khởi chạy được ACP binary; chạy orchestrate_health để kiểm tra.' };
  }
  if (/not found/i.test(text)) {
    return { code: 'ACP_SPAWN_ERROR', retryable: false, hint: 'Không khởi chạy được ACP binary; chạy orchestrate_health để kiểm tra.' };
  }
  return { code: 'ACP_ERROR', retryable: false, hint: 'Worker thất bại; đọc error.message để biết chi tiết.' };
}

const SNAPSHOT_SKIP_DIRS = new Set([
  'node_modules', '.git', '.venv', 'venv', 'target', 'vendor',
  'dist', 'build', 'coverage', '.next', '.cache', 'out'
]);

async function snapshotWorkspace(root, { maxFiles = 5000 } = {}) {
  const result = Object.create(null);
  const deletedResult = new Set();
  const mainBudget = { count: 0 };
  const ignoredBudget = { count: 0 };
  const walk = async (dir, relBase, prefix = '', budget = mainBudget) => {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (SNAPSHOT_SKIP_DIRS.has(entry.name)) continue;
      if (budget.count >= maxFiles) { budget.truncated = true; return; }
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, rel, prefix, budget);
      } else if (entry.isFile()) {
        budget.count += 1;
        try {
          const st = await fs.promises.stat(full);
          result[rel] = `${prefix}${Math.floor(st.mtimeMs)}:${st.size}`;
        } catch { /* ignore */ }
      }
    }
  };
  try {
    const out = await execFileAsync('git', ['--no-optional-locks', '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching'], {
      cwd: root, encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true
    });
    const tokens = out.split('\0').filter(Boolean);
    const ignoredDirs = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.length < 4) continue;
      const xy = token.slice(0, 2);
      const rel = token.slice(3).replace(/\\/g, '/');
      const isUntrackedOrIgnored = xy === '??' || xy === '!!';
      if (isUntrackedOrIgnored && rel.split('/').slice(0, -1).some((seg) => SNAPSHOT_SKIP_DIRS.has(seg))) continue;
      if (xy === '!!' && rel.endsWith('/')) {
        ignoredDirs.push(rel.replace(/\/+$/, ''));
        continue;
      }
      if (xy[0] === 'R' || xy[0] === 'C') {
        const oldRel = String(tokens[i + 1] || '').replace(/\\/g, '/');
        if (xy[0] === 'R' && oldRel && !fs.existsSync(path.join(root, oldRel))) deletedResult.add(oldRel);
        i += 1;
      }
      if (xy.includes('D')) { deletedResult.add(rel); continue; }
      if (mainBudget.count >= maxFiles) { mainBudget.truncated = true; break; }
      let meta = '';
      try {
        const st = fs.statSync(path.join(root, rel));
        meta = `${Math.floor(st.mtimeMs)}:${st.size}`;
      } catch { deletedResult.add(rel); continue; }
      result[rel] = `${xy === '!!' ? '!!' : (xy.trim() || '?')}:${meta}`;
      mainBudget.count += 1;
    }
    for (const ignoredRel of ignoredDirs) {
      const baseName = ignoredRel.split('/').pop() || '';
      if (SNAPSHOT_SKIP_DIRS.has(baseName)) continue;
      const fullDir = path.join(root, ignoredRel);
      try {
        const st = await fs.promises.stat(fullDir);
        if (st.isDirectory()) await walk(fullDir, ignoredRel, '!!:', ignoredBudget);
      } catch { /* ignore vanished ignored dir */ }
    }
    return {
      kind: 'git',
      files: result,
      deleted: [...deletedResult].sort(),
      ...(mainBudget.truncated ? { truncated: true, reason: `file count exceeded ${maxFiles}` } : {}),
      ...(ignoredBudget.truncated ? { ignoredTruncated: true, ignoredReason: `ignored directory file count exceeded ${maxFiles}` } : {})
    };
  } catch (err) {
    const overflow = err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    const timedOut = Boolean(err?.killed) || err?.code === 'ETIMEDOUT';
    if (overflow || timedOut) {
      return {
        kind: 'git',
        files: result,
        deleted: [...deletedResult].sort(),
        truncated: true,
        reason: overflow ? 'git status output exceeded maxBuffer' : 'git status timed out'
      };
    }
    /* non-git fallback */
  }
  await walk(root, '');
  return {
    kind: 'fs',
    files: result,
    ...(mainBudget.truncated ? { truncated: true, reason: `file count exceeded ${maxFiles}` } : {})
  };
}

function diffSnapshots(before, after, root = '') {
  if (before?.kind && after?.kind && before.kind !== after.kind) {
    return {
      changedFiles: [],
      deletedFiles: [],
      unknown: true,
      reason: `snapshot kind changed (${before.kind} -> ${after.kind})`
    };
  }
  if (before?.truncated || after?.truncated) {
    const reason = before?.truncated ? (before.reason || 'snapshot truncated') : (after.reason || 'snapshot truncated');
    return { changedFiles: [], deletedFiles: [], unknown: true, reason };
  }
  const prev = before?.files || Object.create(null);
  const next = after?.files || Object.create(null);
  const changed = [];
  const deletedSet = new Set();
  for (const [rel, sig] of Object.entries(next)) {
    if (!Object.hasOwn(prev, rel) || prev[rel] !== sig) changed.push(rel);
  }
  for (const rel of Object.keys(prev)) {
    if (Object.hasOwn(next, rel)) continue;
    if (root && fs.existsSync(path.join(root, rel))) changed.push(rel);
    else deletedSet.add(rel);
  }
  const beforeDeleted = new Set(before?.deleted || []);
  for (const rel of before?.deleted || []) {
    if ((after?.deleted || []).includes(rel) || Object.hasOwn(next, rel)) continue;
    if (root && fs.existsSync(path.join(root, rel)) && !changed.includes(rel)) changed.push(rel);
  }
  for (const rel of after?.deleted || []) {
    if (beforeDeleted.has(rel)) continue;
    if (root && fs.existsSync(path.join(root, rel))) {
      if (!Object.hasOwn(next, rel) && !changed.includes(rel)) changed.push(rel);
      continue;
    }
    if (Object.hasOwn(next, rel)) continue;
    deletedSet.add(rel);
  }
  return { changedFiles: changed.sort(), deletedFiles: [...deletedSet].sort() };
}

async function buildBaselineMeta(root, snapshot, ts) {
  let head = '';
  try {
    head = (await execFileAsync('git', ['--no-optional-locks', 'rev-parse', 'HEAD'], {
      cwd: root, encoding: 'utf8', timeout: 5_000, windowsHide: true
    })).trim();
  } catch { /* non-git */ }
  const files = snapshot?.files || {};
  const dirtyFiles = Object.keys(files).filter((rel) => !String(files[rel]).startsWith('!!:')).sort();
  return {
    kind: snapshot?.kind || 'fs',
    ts,
    head,
    dirtyCount: dirtyFiles.length,
    dirtyHash: sha256(JSON.stringify(dirtyFiles), 16),
    untracked: dirtyFiles.filter((rel) => String(files[rel]).startsWith('??'))
  };
}

async function main() {
  const { config, configPath } = loadConfig();
  if (!config.enabled) {
    console.error('[Orchestrator] disabled by config');
    process.exit(0);
  }
  const statePath = getDaemonStatePath();
  const jobsPath = getJobsPath();
  const stickyPath = getStickyPath();
  const lock = tryAcquireFileLock(`${statePath}.lock`, { staleMs: 10_000 });
  if (!lock) {
    console.error('[Orchestrator] another daemon is active');
    process.exit(0);
  }
  const token = crypto.randomBytes(24).toString('hex');
  const jobs = new Map();
  const sessions = new Map();
  const activeWorkspaces = new Map();
  const sticky = new Map();
  const agentHealth = {};
  for (const [name, agentCfg] of Object.entries(config.agents || {})) {
    agentHealth[name] = {
      status: agentCfg?.enabled === false ? 'disabled' : 'ok',
      consecutiveFailures: 0,
      cooldownUntil: 0,
      lastError: null,
      lastSuccessAt: null,
      lastProbeAt: null
    };
  }
  let lastActivityAt = Date.now();
  let shuttingDown = false;
  let persistTimer = null;

  function persistJobs() {
    try {
      const maxJobs = Math.max(1, Number(config.limit?.maxJobs) || 50);
      const list = [...jobs.values()].slice(-maxJobs).map(publicJob);
      writeFileAtomic(jobsPath, `${JSON.stringify({ version: 1, jobs: list }, null, 2)}\n`, 0o600);
    } catch { /* persistence must not crash daemon */ }
  }
  function persistJobsSoon() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => { persistTimer = null; persistJobs(); }, 50);
    persistTimer.unref?.();
  }

  function roleFingerprint(role) {
    const roles = getRoles(config);
    return sha256(JSON.stringify({ roleCfg: roles[role] || {}, policyHash: policyHash(config) }), 16);
  }
  function stickyKey(hostSessionToken, role, workspaceRoot) {
    const root = String(workspaceRoot || '');
    const norm = process.platform === 'win32' ? root.toLowerCase() : root;
    return `${hostSessionToken}::${role}::${norm}`;
  }
  function getSticky(hostSessionToken, role, workspaceRoot) {
    if (config.sessionReuse?.sticky === false || config.failover?.enabled === false) return null;
    const entry = sticky.get(stickyKey(hostSessionToken, role, workspaceRoot));
    if (!entry) return null;
    if (entry.roleFingerprint !== roleFingerprint(role)) return null;
    return entry;
  }
  function setSticky(job, candidate) {
    if (config.sessionReuse?.sticky === false || config.failover?.enabled === false) return;
    const key = stickyKey(job.hostSessionToken, job.role, job.workspaceRoot);
    sticky.set(key, {
      agent: candidate.agent,
      model: candidate.model,
      effort: candidate.effort || '',
      roleFingerprint: roleFingerprint(job.role),
      updatedAt: nowIso(),
      lastTaskId: job.taskId
    });
    while (sticky.size > 500) {
      const first = sticky.keys().next().value;
      sticky.delete(first);
    }
    persistSticky();
  }
  function persistSticky() {
    try {
      const entries = Object.fromEntries(sticky);
      writeFileAtomic(stickyPath, `${JSON.stringify({ version: 1, sticky: entries }, null, 2)}\n`, 0o600);
    } catch { /* persistence must not crash daemon */ }
  }
  try {
    const savedSticky = JSON.parse(fs.readFileSync(stickyPath, 'utf8'));
    for (const [key, value] of Object.entries(savedSticky?.sticky || {})) {
      if (typeof key === 'string' && value && typeof value === 'object' && value.agent) sticky.set(key, value);
    }
  } catch { /* no prior sticky state */ }

  try {
    const saved = JSON.parse(fs.readFileSync(jobsPath, 'utf8'));
    for (const item of Array.isArray(saved?.jobs) ? saved.jobs : []) {
      if (!item?.taskId) continue;
      const restored = { ...item };
      if (!TERMINAL.has(restored.state)) {
        restored.state = 'interrupted';
        restored.error = { code: 'DAEMON_RESTART', message: 'Daemon restarted while job was active', retryable: true, hint: 'Thử lại task; partial diff/artifact có thể còn trong workspace.' };
      }
      jobs.set(restored.taskId, restored);
    }
  } catch { /* no prior jobs */ }

  function updateAgentSuccess(agent) {
    const h = agentHealth[agent];
    if (!h) return;
    h.status = 'ok';
    h.consecutiveFailures = 0;
    h.lastError = null;
    h.lastSuccessAt = nowIso();
    h.lastProbeAt = nowIso();
  }
  function updateAgentFailure(agent, message, cooldownMs = 0) {
    const h = agentHealth[agent];
    if (!h) return;
    h.consecutiveFailures += 1;
    h.lastError = String(message || '').slice(0, 500);
    h.lastProbeAt = nowIso();
    if (cooldownMs > 0) {
      h.status = 'cooldown';
      h.cooldownUntil = Date.now() + cooldownMs;
    } else if (h.consecutiveFailures >= Math.max(1, Number(config.health?.failureThreshold) || 3)) {
      h.status = 'error';
    }
  }
  function recordAgentTaskFailure(agent, message) {
    const h = agentHealth[agent];
    if (!h) return;
    h.lastError = String(message || '').slice(0, 500);
    h.lastProbeAt = nowIso();
  }
  function recordJobFailure(agent, failure, message) {
    const code = String(failure?.code || '');
    if (code === 'AGENT_QUOTA') {
      updateAgentFailure(agent, message, Math.max(1, Number(config.health?.cooldownMinutes) || 30) * 60_000);
      return;
    }
    if (code === 'AGENT_AUTH_REQUIRED') {
      updateAgentFailure(agent, message, Math.max(1, Number(config.health?.authCooldownMinutes) || 120) * 60_000);
      return;
    }
    if (code === 'ACP_SPAWN_ERROR' || code === 'ACP_PROTOCOL_ERROR') {
      updateAgentFailure(agent, message);
      return;
    }
    recordAgentTaskFailure(agent, message);
  }

  function getAgentBinary(agentCfg) {
    const bin = agentCfg?.acp?.bin || 'claude-agent-acp';
    return resolveBinary(bin) || (fs.existsSync(bin) ? bin : null);
  }

  function buildAgentHealthSummary() {
    const now = Date.now();
    const threshold = Math.max(1, Number(config.health?.failureThreshold) || 3);
    const agents = {};
    for (const [name, agentCfg] of Object.entries(config.agents || {})) {
      const binary = getAgentBinary(agentCfg);
      const h = agentHealth[name] || {};
      const cooldownActive = Number(h.cooldownUntil) > now;
      const enabled = agentCfg?.enabled !== false;
      const effectiveStatus = !enabled
        ? 'disabled'
        : (cooldownActive ? 'cooldown' : (Number(h.consecutiveFailures) >= threshold ? 'error' : 'ok'));
      const warnings = [
        ...(agentCfg?.trustedAuto === true ? ['trustedAuto=true relies on worker guard + post-diff audit'] : []),
        'permission policy is a tripwire, not an OS sandbox: allow-listed shell/test commands can execute workspace code and bypass path/delete checks; use worktree/container + post-diff audit for untrusted tasks',
        'post-diff snapshot excludes untracked/ignored files in common dependency/build directories (node_modules, .venv, target, vendor, dist, build, coverage, .next, .cache, out); tracked files there are still reviewed'
      ];
      let hint = '';
      if (!enabled) hint = `Agent bị tắt trong orchestrator.json; đặt agents.${name}.enabled=true rồi chạy orchestrate_health action=reset agent=${name}.`;
      else if (!binary) hint = `Không tìm thấy ACP binary "${agentCfg?.acp?.bin || 'claude-agent-acp'}"; cài adapter hoặc sửa agents.${name}.acp.bin.`;
      else if (cooldownActive) hint = `Agent đang cooldown tới ${new Date(h.cooldownUntil).toISOString()}; chờ hết hoặc chạy orchestrate_health action=reset agent=${name} sau khi khắc phục.`;
      else if (effectiveStatus === 'error') hint = `Circuit đang mở sau ${Number(h.consecutiveFailures) || 0} lỗi agent-level; kiểm tra lastError rồi chạy orchestrate_health action=reset agent=${name}.`;
      agents[name] = {
        ...h,
        status: effectiveStatus,
        cooldownUntil: cooldownActive ? h.cooldownUntil : 0,
        enabled,
        binary,
        available: Boolean(binary),
        workerAgent: agentCfg?.workerAgent || 'orchestrator-worker',
        permissionProfile: agentCfg?.permissionProfile || 'workspace-write',
        mode: resolveAgentMode(name, agentCfg),
        trustedAuto: agentCfg?.trustedAuto === true,
        warnings,
        hint,
        mcp: agentCfg?.mcp || { mode: 'off' }
      };
    }
    return agents;
  }

  function getOrCreateSession(job, roleInfo) {
    const key = canonicalSessionKey({
      hostSessionToken: job.hostSessionToken,
      agent: roleInfo.agent,
      model: job.model || '',
      effort: job.effort || '',
      workerAgent: roleInfo.workerAgent,
      role: job.role,
      permissionProfile: roleInfo.permissionProfile,
      workspaceRoot: job.workspaceRoot,
      worktreeId: '',
      policyHash: policyHash(config),
      mcpHash: mcpHash(roleInfo.agentCfg),
      contractVersion: CONTRACT_VERSION
    });
    job.sessionKey = key;
    const existing = sessions.get(key);
    const maxRounds = Math.max(1, Number(config.sessionReuse?.maxRounds) || 20);
    if (existing && config.sessionReuse?.enabled !== false && !existing.client.closed && existing.client.rounds < maxRounds) {
      existing.lastUsedAt = Date.now();
      return { entry: existing, reused: true };
    }
    if (existing) {
      try { existing.client.close(); } catch { /* ignore */ }
      sessions.delete(key);
    }
    const binary = getAgentBinary(roleInfo.agentCfg);
    if (!binary) throw new Error(`ACP binary not found for agent "${roleInfo.agent}" (${roleInfo.agentCfg?.acp?.bin || 'claude-agent-acp'})`);
    const policyContext = { job: null };
    const permissionPolicy = createPermissionPolicy({
      workspaceRoot: job.workspaceRoot,
      permissionProfile: roleInfo.permissionProfile,
      config,
      onDecision: (decision) => {
        const activeJob = policyContext.job;
        if (!activeJob) return;
        activeJob.lastPermission = { allow: decision.allow, tool: decision.name || decision.kind, reason: decision.reason, at: nowIso() };
        activeJob.permissionDecisions = [...(activeJob.permissionDecisions || []), activeJob.lastPermission].slice(-20);
        persistJobsSoon();
      },
      log: (line) => { if (process.env.ORCHESTRATOR_DEBUG === '1') console.error(line); }
    });
    const runtime = resolveRoleRuntime(roleInfo);
    const expectedMode = runtime.mode;
    const useSessionAgent = agentSupportsSessionAgent(roleInfo.agent, roleInfo.agentCfg);
    const client = new OrchestratorAcpClient({
      command: binary,
      args: runtime.args,
      cwd: job.workspaceRoot,
      initTimeoutMs: Math.max(5_000, Number(config.timeouts?.initMs) || 180_000),
      env: runtime.env,
      permissionPolicy,
      permissionProfile: roleInfo.permissionProfile,
      expectedMode,
      expectedAgent: useSessionAgent ? roleInfo.workerAgent : '',
      sessionConfig: useSessionAgent
        ? [
            { configId: 'mode', value: expectedMode },
            { configId: 'agent', value: roleInfo.workerAgent }
          ]
        : [],
      systemPrompt: WORKER_CONTRACT,
      isolateClaudeConfig: agentFamily(roleInfo.agent) === 'claude'
    });
    const entry = {
      key,
      client,
      policyContext,
      agent: roleInfo.agent,
      workerAgent: roleInfo.workerAgent,
      role: job.role,
      permissionProfile: roleInfo.permissionProfile,
      workspaceRoot: job.workspaceRoot,
      hostSessionToken: job.hostSessionToken,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      sessionId: null
    };
    sessions.set(key, entry);
    return { entry, reused: false };
  }

  function candidateSignature(candidate) {
    const agentCfg = config.agents?.[candidate.agent] || {};
    const model = candidate.model === 'inherit' ? String(agentCfg.model || '') : String(candidate.model || '');
    return `${candidate.agent}|${model}|${candidate.effort || ''}`;
  }

  function buildCandidateList(job) {
    const roleCandidates = getRoleCandidates(config, job.role);
    let ordered = [...roleCandidates];
    const stickyEntry = getSticky(job.hostSessionToken, job.role, job.workspaceRoot);
    if (stickyEntry) {
      const stickySpec = {
        agent: resolveAgentKey(config, stickyEntry.agent),
        model: stickyEntry.model || 'inherit',
        effort: stickyEntry.effort || ''
      };
      const sig = candidateSignature(stickySpec);
      const idx = ordered.findIndex((c) => candidateSignature(c) === sig);
      if (idx > 0) ordered = [...ordered.slice(idx), ...ordered.slice(0, idx)];
    }
    if (job.agent) {
      const agent = resolveAgentKey(config, job.agent);
      if (!config.agents?.[agent]) throw new Error(`Agent "${job.agent}" is not configured`);
      if (config.agents[agent].enabled === false) throw new Error(`Agent "${agent}" is disabled`);
      const matching = roleCandidates.find((c) => c.agent === agent);
      const override = {
        agent,
        model: job.model || (matching ? matching.model : 'inherit'),
        effort: job.effort || (matching ? matching.effort : '')
      };
      ordered = [override, ...ordered.filter((c) => candidateSignature(c) !== candidateSignature(override))];
    } else if (job.model || job.effort) {
      const start = ordered[0] || roleCandidates[0];
      const override = {
        agent: start.agent,
        model: job.model || start.model || 'inherit',
        effort: job.effort || start.effort || ''
      };
      ordered = [override, ...ordered.filter((c) => candidateSignature(c) !== candidateSignature(override))];
    }
    const seen = new Set();
    const unique = [];
    for (const c of ordered) {
      const sig = candidateSignature(c);
      if (seen.has(sig)) continue;
      seen.add(sig);
      unique.push(c);
    }
    return config.failover?.enabled === false ? unique.slice(0, 1) : unique;
  }

  async function runJob(job) {
    let candidates;
    try {
      candidates = buildCandidateList(job);
    } catch (err) {
      job.state = 'failed';
      job.finishedAt = nowIso();
      job.error = { code: 'ROLE_CONFIG', message: String(err?.message || err), retryable: false, hint: 'Kiểm tra roles/agents trong orchestrator.json.' };
      persistJobs();
      return;
    }
    if (!Array.isArray(job.attempts)) job.attempts = [];
    const hadOverride = Boolean(job.agent || job.model || job.effort);
    const handoffEnabled = config.failover?.handoffEnabled !== false;
    const handoffMaxChars = Math.max(500, Number(config.failover?.handoffMaxChars) || 6000);
    const snapshotMaxFiles = Math.max(1, Number(config.limit?.snapshotMaxFiles) || 5000);
    job.state = 'starting';
    job.startedAt = job.startedAt || nowIso();
    job.heartbeatAt = nowIso();
    persistJobs();
    const baseline = await snapshotWorkspace(job.workspaceRoot, { maxFiles: snapshotMaxFiles });
    const baselineMeta = await buildBaselineMeta(job.workspaceRoot, baseline, job.startedAt);

    let finalFailure = null;
    let fatalConfigError = false;
    let cancelled = false;
    let succeeded = false;
    let lastAttempt = null;
    let handoffChanged = job.changedFiles || [];
    let handoffDeleted = job.deletedFiles || [];

    for (const candidate of candidates) {
      if (job.cancelRequested) { cancelled = true; break; }
      let roleInfo;
      try {
        roleInfo = resolveRoleWorker(config, job.role, candidate);
      } catch (err) {
        const message = String(err?.message || err);
        job.attempts.push({ agent: candidate.agent, model: candidate.model || 'inherit', code: 'ROLE_CONFIG', message: message.slice(0, 500) });
        finalFailure = { code: 'ROLE_CONFIG', message, retryable: false, hint: 'Kiểm tra roles/agents trong orchestrator.json.' };
        fatalConfigError = true;
        persistJobs();
        break;
      }
      const attemptLabel = { agent: roleInfo.agent, model: roleInfo.model || '', effort: roleInfo.effort || '' };
      const readonly = String(roleInfo.permissionProfile || '').toLowerCase() === 'readonly';
      if (readonly && !agentWorkerDefinitionsAvailable(roleInfo.agent, [roleInfo.workerAgent])) {
        const message = `Worker agent "${roleInfo.workerAgent}" is not available for agent "${roleInfo.agent}"`;
        job.attempts.push({ ...attemptLabel, code: 'ROLE_CONFIG', message });
        finalFailure = { code: 'ROLE_CONFIG', message, retryable: false, hint: 'Đồng bộ worker agent definitions cho agent này hoặc sửa role candidates.' };
        persistJobs();
        continue;
      }
      const health = agentHealth[roleInfo.agent];
      if (health) {
        if (health.cooldownUntil && health.cooldownUntil <= Date.now()) {
          health.cooldownUntil = 0;
          health.status = 'ok';
          health.consecutiveFailures = 0;
        }
        const threshold = Math.max(1, Number(config.health?.failureThreshold) || 3);
        if (health.cooldownUntil > Date.now() || health.consecutiveFailures >= threshold) {
          const message = health.cooldownUntil > Date.now()
            ? `Agent ${roleInfo.agent} đang cooldown tới ${new Date(health.cooldownUntil).toISOString()}`
            : `Agent ${roleInfo.agent} circuit open sau ${health.consecutiveFailures} lỗi liên tiếp`;
          job.attempts.push({ ...attemptLabel, code: 'AGENT_UNAVAILABLE', message });
          finalFailure = {
            code: 'AGENT_UNAVAILABLE',
            message,
            retryable: true,
            hint: 'Dùng orchestrate_health action=reset sau khi khắc phục quota/auth, hoặc tự xử lý trực tiếp.'
          };
          persistJobs();
          continue;
        }
      }
      if (job.cancelRequested) { cancelled = true; break; }
      job.agent = roleInfo.agent;
      job.workerAgent = roleInfo.workerAgent;
      job.permissionProfile = roleInfo.permissionProfile;
      job.model = roleInfo.model || '';
      job.effort = roleInfo.effort || '';
      if (roleInfo.agentCfg?.trustedAuto === true && !(job.warnings || []).some((w) => /trustedAuto=true/.test(w))) {
        job.warnings = [...(job.warnings || []), 'trustedAuto=true: Claude Edit/Write auto-approved; relying on worker guard hook + post-diff audit'];
      }
      job.heartbeatAt = nowIso();
      persistJobs();
      let entry = null;
      let partialText = '';
      const lastTools = [];
      const handoff = job.attempts.length > 0 && handoffEnabled
        ? buildHandoff({
            attempts: job.attempts,
            changedFiles: handoffChanged,
            deletedFiles: handoffDeleted,
            partialText: lastAttempt?.partialText || '',
            lastTools: lastAttempt?.tools || [],
            snapshotIncomplete: job.snapshotIncomplete === true,
            maxChars: handoffMaxChars
          })
        : '';
      try {
        if (roleInfo.agentCfg?.enabled === false) throw new Error(`Agent "${roleInfo.agent}" is disabled`);
        if (job.cancelRequested) { cancelled = true; break; }
        const sessionInfo = getOrCreateSession(job, roleInfo);
        entry = sessionInfo.entry;
        entry.policyContext.job = job;
        if (job.cancelRequested) {
          try { entry.client.close(); } catch { /* ignore */ }
          sessions.delete(entry.key);
          job.attempts.push({ ...attemptLabel, code: 'CANCELLED', message: 'Cancelled before prompt' });
          cancelled = true;
          break;
        }
        job.state = 'running';
        job.heartbeatAt = nowIso();
        persistJobs();
        const timeoutMs = Math.max(30_000, Number(job.timeoutMs) || Number(config.timeouts?.taskMs) || 900_000);
        const stallMs = Math.max(15_000, Number(job.stallMs) || Number(config.timeouts?.stallMs) || 600_000);
        const promptText = buildWorkerPrompt({
          role: job.role,
          task: job.task,
          acceptance: job.acceptance,
          context: job.context,
          handoff,
          permissionProfile: roleInfo.permissionProfile
        });
        const res = await entry.client.prompt({
          text: promptText,
          cwd: job.workspaceRoot,
          mcpServers: [],
          model: job.model,
          effort: job.effort,
          timeoutMs,
          stallTimeoutMs: stallMs,
          nudgeTimeoutMs: -1,
          onUpdate: (update) => {
            job.heartbeatAt = nowIso();
            lastActivityAt = Date.now();
            const chunk = updateText(update);
            if (chunk) partialText = (partialText + chunk).slice(-4000);
            const label = updateToolLabel(update);
            if (label && lastTools[lastTools.length - 1] !== label) {
              lastTools.push(label);
              if (lastTools.length > 20) lastTools.shift();
            }
          }
        });
        lastAttempt = { partialText, tools: [...lastTools] };
        const after = await snapshotWorkspace(job.workspaceRoot, { maxFiles: snapshotMaxFiles });
        const diff = diffSnapshots(baseline, after, job.workspaceRoot);
        noteSnapshotUncertainty(job, diff, baseline, after);
        handoffChanged = diff.changedFiles;
        handoffDeleted = diff.deletedFiles;
        job.changedFiles = diff.changedFiles;
        job.deletedFiles = diff.deletedFiles;
        entry.sessionId = res.sessionId || entry.client.sessionId;
        if (job.cancelRequested) {
          job.attempts.push({ ...attemptLabel, code: 'CANCELLED', message: String(res.text || '').slice(0, 200) });
          cancelled = true;
          break;
        } else if (res.ok) {
          succeeded = true;
          job.state = 'done';
          job.finishedAt = nowIso();
          job.result = {
            summary: String(res.text || '').slice(0, Number(config.limit?.maxSummaryChars) || 8000),
            changedFiles: diff.changedFiles,
            deletedFiles: diff.deletedFiles,
            sessionId: entry.sessionId,
            sessionKey: job.sessionKey,
            reused: Boolean(res.reused),
            rounds: res.rounds || entry.client.rounds,
            deniedTools: res.deniedTools || [],
            tests: job.tests || []
          };
          job.attempts.push({ ...attemptLabel, code: 'DONE', message: '' });
          updateAgentSuccess(roleInfo.agent);
          if (!hadOverride) setSticky(job, candidate);
          break;
        } else {
          const failure = classifyFailure(res.error || '', res.stopReason);
          const message = String(res.error || 'Worker failed');
          job.attempts.push({ ...attemptLabel, code: failure.code, message: message.slice(0, 500) });
          recordJobFailure(roleInfo.agent, failure, message);
          finalFailure = { ...failure, message };
          job.heartbeatAt = nowIso();
        }
      } catch (err) {
        if (job.cancelRequested) {
          job.attempts.push({ ...attemptLabel, code: 'CANCELLED', message: 'Cancelled by host' });
          cancelled = true;
        } else {
          const message = String(err?.message || err);
          const failure = classifyFailure(message);
          job.attempts.push({ ...attemptLabel, code: failure.code, message: message.slice(0, 500) });
          recordJobFailure(roleInfo.agent, failure, message);
          finalFailure = { ...failure, message: message.slice(0, 2000) };
        }
        lastAttempt = { partialText, tools: [...lastTools] };
        try {
          const after = await snapshotWorkspace(job.workspaceRoot, { maxFiles: snapshotMaxFiles });
          const diff = diffSnapshots(baseline, after, job.workspaceRoot);
          noteSnapshotUncertainty(job, diff, baseline, after);
          handoffChanged = diff.changedFiles;
          handoffDeleted = diff.deletedFiles;
          job.changedFiles = diff.changedFiles;
          job.deletedFiles = diff.deletedFiles;
        } catch { /* snapshot is best-effort on failure */ }
      } finally {
        if (entry) {
          entry.lastUsedAt = Date.now();
          entry.lastRealUsedAt = entry.lastUsedAt;
          entry.policyContext.job = null;
          if (!entry.sessionId) entry.sessionId = entry.client.sessionId;
          if (job.cancelRequested || cancelled) {
            try { entry.client.close(); } catch { /* ignore */ }
            sessions.delete(entry.key);
          } else if (entry.client.closed) {
            sessions.delete(entry.key);
          } else {
            const maxRounds = Math.max(1, Number(config.sessionReuse?.maxRounds) || 20);
            if (config.sessionReuse?.enabled === false || entry.client.rounds >= maxRounds) {
              try { entry.client.close(); } catch { /* ignore */ }
              sessions.delete(entry.key);
            }
          }
        }
        lastActivityAt = Date.now();
      }
      if (job.cancelRequested) { cancelled = true; break; }
    }

    if (cancelled) {
      job.state = 'cancelled';
      job.finishedAt = nowIso();
      job.result = {
        summary: 'Cancelled by host',
        changedFiles: job.changedFiles || handoffChanged || [],
        deletedFiles: job.deletedFiles || handoffDeleted || []
      };
    } else if (!succeeded) {
      job.finishedAt = nowIso();
      const failure = finalFailure || { code: 'ACP_ERROR', message: 'Worker failed', retryable: false, hint: 'Worker thất bại; đọc error.message để biết chi tiết.' };
      if (fatalConfigError) {
        job.state = 'failed';
        job.error = { ...failure, code: 'ROLE_CONFIG' };
      } else if (job.attempts.length > 1) {
        job.state = 'failed';
        job.error = {
          code: 'ALL_AGENTS_FAILED',
          message: `All candidate agents failed for role ${job.role}`,
          retryable: false,
          hint: 'Kiểm tra health/cooldown từng agent, chạy orchestrate_health action=reset sau khi khắc phục.',
          attempts: job.attempts,
          cause: failure
        };
      } else {
        job.state = /stalled|timeout/i.test(String(failure.code || '')) ? 'stalled' : 'failed';
        job.error = { ...failure };
      }
      job.result = undefined;
    }
    if (job.cancelTimer) {
      clearTimeout(job.cancelTimer);
      job.cancelTimer = null;
    }
    try {
      if ((job.changedFiles?.length || 0) > 0 || (job.deletedFiles?.length || 0) > 0 || job.snapshotIncomplete) {
        markersMod.writeMarker(job.workspaceRoot, job.hostSessionToken, {
          taskId: job.taskId,
          clientRequestId: job.clientRequestId,
          cwd: job.cwd,
          baseline: baselineMeta,
          changedFiles: job.changedFiles || [],
          deletedFiles: job.deletedFiles || [],
          renamed: [],
          incomplete: job.snapshotIncomplete === true,
          incompleteReason: job.snapshotIncomplete ? String(job.snapshotIncompleteReason || '') : '',
          diffStat: { files: job.changedFiles.length },
          role: job.role,
          taskPrompt: String(job.task || '').slice(0, 8000),
          acceptanceCriteria: String(job.acceptance || '').slice(0, 4000),
          workerSummary: String(job.result?.summary || job.error?.message || '').slice(0, 4000),
          contractVersion: CONTRACT_VERSION,
          createdAt: nowIso()
        });
      }
    } catch (err) {
      job.warnings = [...(job.warnings || []), `marker write failed: ${err?.message || err}`];
    }
    persistJobs();
    armWarmTimer();
  }

  let scheduling = false;
  function schedule() {
    if (scheduling || shuttingDown) return;
    scheduling = true;
    try {
      if (warmRunning && currentWarmEntry?.client) {
        try { void currentWarmEntry.client.cancel(); } catch { /* warm yields to real jobs */ }
      }
      for (const job of jobs.values()) {
        if (job.state !== 'queued') continue;
        if (activeWorkspaces.has(job.workspaceRoot)) continue;
        activeWorkspaces.set(job.workspaceRoot, job.taskId);
        lastActivityAt = Date.now();
        setImmediate(() => {
          void runJob(job)
            .catch((err) => {
              job.state = 'failed';
              job.finishedAt = nowIso();
              job.error = { code: 'INTERNAL', message: String(err?.message || err), retryable: true, hint: 'Lỗi nội bộ daemon; xem log/stderr.' };
              persistJobs();
            })
            .finally(() => {
              activeWorkspaces.delete(job.workspaceRoot);
              schedule();
            });
        });
      }
    } finally {
      scheduling = false;
    }
  }

  const WARM_PROMPT = 'Warm-up check: reply with OK only.';
  let warmTimer = null;
  let warmInFlight = 0;
  let warmRunning = false;
  let currentWarmEntry = null;

  function warmProfileFor(agent) {
    const wc = config.warmCache || {};
    if (wc.enabled === false) return null;
    const profiles = wc.agents && typeof wc.agents === 'object' ? wc.agents : {};
    const profile = profiles[agent] || profiles[agentFamily(agent)];
    if (!profile || profile.enabled !== true) return null;
    const agentCfg = config.agents?.[agent];
    if (!agentCfg || agentCfg.enabled === false) return null;
    return profile;
  }
  function hostPointerFresh(workspaceRoot, hostSessionToken) {
    const wc = config.warmCache || {};
    const activeMinutes = Math.max(1, Number(wc.hostActiveMinutes) || 120);
    try {
      const key = process.platform === 'win32' ? String(workspaceRoot).toLowerCase() : String(workspaceRoot);
      const pointerPath = path.join(getCacheDir(), `host-pointer-${sha256(key, 16)}.json`);
      const data = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
      const sessionsData = data?.schemaVersion === 2 && data?.sessions && typeof data.sessions === 'object' && !Array.isArray(data.sessions)
        ? data.sessions
        : null;
      if (!sessionsData) return false;
      const info = sessionsData[hostSessionToken];
      if (!info || typeof info !== 'object') return false;
      const ts = Date.parse(String(info.ts || ''));
      if (!Number.isFinite(ts) || Date.now() - ts > activeMinutes * 60_000) return false;
      const pid = Number(info.pid) || 0;
      if (pid > 0 && !pidAlive(pid)) return false;
      return true;
    } catch { return false; }
  }
  function warmIntervalMsFor(profile) {
    const wc = config.warmCache || {};
    const minMs = Math.max(1, Number(wc.minIntervalSeconds) || 60) * 1000;
    const ttlMin = Math.max(0.01, Number(profile.ttlMinutes) || 5);
    const intervalMin = Math.max(0.01, Number(profile.warmIntervalMinutes) || ttlMin * 0.7);
    return Math.max(minMs, Math.round(intervalMin * 60_000));
  }
  function warmSessionEligible(entry, now) {
    const profile = warmProfileFor(entry.agent);
    if (!profile) return null;
    if (!entry.client || entry.client.closed) return null;
    const h = agentHealth[entry.agent];
    if (h) {
      if (h.cooldownUntil && h.cooldownUntil > now) return null;
      const threshold = Math.max(1, Number(config.health?.failureThreshold) || 3);
      if (Number(h.consecutiveFailures) >= threshold) return null;
    }
    if (!hostPointerFresh(entry.workspaceRoot, entry.hostSessionToken)) return null;
    const maxHours = Math.max(0.01, Number(profile.maxHours) || 8);
    const lastReal = Number(entry.lastRealUsedAt || entry.createdAt || 0);
    if (now - lastReal > maxHours * 60 * 60_000) return null;
    const maxWarmRounds = Math.max(0, Number(profile.maxWarmRounds ?? 120));
    if (Number(entry.warmRounds || 0) >= maxWarmRounds) return null;
    return profile;
  }
  function nextWarmDue(entry, profile, now) {
    const interval = warmIntervalMsFor(profile);
    const base = Number(entry.lastWarmAt || 0) > 0 ? Number(entry.lastWarmAt) : Number(entry.lastRealUsedAt || entry.createdAt || now);
    return Math.max(0, base + interval, Number(entry.warmBackoffUntil || 0));
  }
  function activeJobForSession(entry) {
    return [...jobs.values()].some((j) => j.sessionKey === entry.key && ['starting', 'running', 'waiting_permission'].includes(j.state));
  }
  function anyActiveJob() {
    return [...jobs.values()].some((j) => !TERMINAL.has(j.state));
  }
  function warmCandidates(now) {
    const wc = config.warmCache || {};
    const maxSessions = Math.max(1, Number(wc.maxWarmSessions) || 1);
    const out = [];
    for (const entry of sessions.values()) {
      const profile = warmSessionEligible(entry, now);
      if (!profile) continue;
      if (activeJobForSession(entry)) continue;
      out.push({ entry, profile, due: nextWarmDue(entry, profile, now) });
    }
    out.sort((a, b) => Number(b.entry.lastRealUsedAt || 0) - Number(a.entry.lastRealUsedAt || 0) || a.due - b.due);
    return out.slice(0, maxSessions);
  }
  function warmBlockedNow() {
    const wc = config.warmCache || {};
    const maxConcurrent = Math.max(1, Number(wc.maxConcurrentWarm) || 1);
    if (warmRunning || warmInFlight >= maxConcurrent) return true;
    if (anyActiveJob()) return true;
    const minFreeMemMB = Number(wc.minFreeMemMB) || 0;
    if (minFreeMemMB > 0) {
      try {
        if (os.freemem() / (1024 * 1024) < minFreeMemMB) return true;
      } catch { /* ignore platform metric errors */ }
    }
    return false;
  }
  function armWarmTimer() {
    if (shuttingDown) return;
    if (warmTimer) { clearTimeout(warmTimer); warmTimer = null; }
    const wc = config.warmCache || {};
    if (wc.enabled === false) return;
    const now = Date.now();
    const candidates = warmCandidates(now);
    const minMs = Math.max(1, Number(wc.minIntervalSeconds) || 60) * 1000;
    if (candidates.length === 0) {
      if (sessions.size > 0) {
        warmTimer = setTimeout(() => { warmTimer = null; void runWarmTick(); }, Math.min(minMs, 5 * 60_000));
        warmTimer.unref?.();
      }
      return;
    }
    let next = Infinity;
    for (const c of candidates) if (c.due < next) next = c.due;
    const delayMs = warmBlockedNow() ? minMs : Math.max(50, Math.min(next - now, 5 * 60_000));
    warmTimer = setTimeout(() => { warmTimer = null; void runWarmTick(); }, delayMs);
    warmTimer.unref?.();
  }
  function noteWarmFailure(entry, profile, message, res = null) {
    const failure = classifyFailure(message, res?.stopReason || '');
    recordJobFailure(entry.agent, failure, message);
    entry.warmFailures = Number(entry.warmFailures || 0) + 1;
    const interval = warmIntervalMsFor(profile);
    entry.warmBackoffUntil = Date.now() + Math.min(interval * 4, interval * Math.pow(2, entry.warmFailures));
  }
  async function runWarmTick() {
    if (shuttingDown) return;
    const wc = config.warmCache || {};
    if (wc.enabled === false) return;
    if (warmBlockedNow()) { armWarmTimer(); return; }
    const now = Date.now();
    const due = warmCandidates(now).filter((c) => c.due <= now);
    if (due.length === 0) { armWarmTimer(); return; }
    const { entry, profile } = due[0];
    warmRunning = true;
    warmInFlight += 1;
    currentWarmEntry = entry;
    const beforeRounds = entry.client.rounds;
    const timeoutMs = Math.max(15_000, Math.min(30_000, Math.round(warmIntervalMsFor(profile) * 0.8)));
    try {
      const res = await entry.client.prompt({
        text: WARM_PROMPT,
        cwd: entry.workspaceRoot,
        mcpServers: [],
        model: '',
        effort: '',
        timeoutMs,
        stallTimeoutMs: Math.max(10_000, Math.floor(timeoutMs * 0.7)),
        nudgeTimeoutMs: -1
      });
      if (res && res.ok) {
        entry.warmRounds = Number(entry.warmRounds || 0) + 1;
        entry.lastWarmAt = Date.now();
        entry.lastUsedAt = entry.lastWarmAt;
        entry.warmFailures = 0;
        entry.warmBackoffUntil = 0;
      } else {
        noteWarmFailure(entry, profile, String(res?.error || 'Warm-up failed'), res);
      }
    } catch (err) {
      noteWarmFailure(entry, profile, String(err?.message || err));
    } finally {
      try { entry.client.rounds = beforeRounds; } catch { /* ignore */ }
      currentWarmEntry = null;
      if (entry.client?.closed && sessions.get(entry.key) === entry) sessions.delete(entry.key);
      warmInFlight = Math.max(0, warmInFlight - 1);
      warmRunning = false;
      armWarmTimer();
    }
  }

  function noteSnapshotUncertainty(job, diff, baseline = null, after = null) {
    if (diff?.unknown) {
      job.snapshotIncomplete = true;
      job.snapshotIncompleteReason = diff.reason || 'unknown';
      job.warnings = [...(job.warnings || []), `Workspace snapshot incomplete or uncertain (${diff.reason || 'unknown'}); changedFiles/deletedFiles skipped to avoid false positives; marker is flagged incomplete so Review Gate still runs.`];
      return;
    }
    const ignoredSnap = after?.ignoredTruncated ? after : (baseline?.ignoredTruncated ? baseline : null);
    if (ignoredSnap) {
      job.snapshotIncomplete = true;
      job.snapshotIncompleteReason = ignoredSnap.ignoredReason || 'ignored directory snapshot truncated';
      job.warnings = [...(job.warnings || []), `Workspace ignored-directory snapshot incomplete (${job.snapshotIncompleteReason}); marker is flagged incomplete so Review Gate still runs.`];
    }
  }

  function hostTokenMatches(jobToken, requestToken) {
    const req = String(requestToken || '');
    return Boolean(req) && String(jobToken || '') === req;
  }

  function findDuplicateJob(hostSessionToken, clientRequestId) {
    if (!clientRequestId) return null;
    for (const job of jobs.values()) {
      if (job.clientRequestId === clientRequestId && job.hostSessionToken === hostSessionToken) return job;
    }
    return null;
  }

  async function dispatchJob(body) {
    if (!body || typeof body.task !== 'string' || !body.task.trim()) {
      return { status: 400, data: { ok: false, error: 'task is required' } };
    }
    const hostSessionToken = String(body.hostSessionToken || '').trim();
    if (!hostSessionToken) return { status: 400, data: { ok: false, error: 'hostSessionToken is required' } };
    const dup = findDuplicateJob(hostSessionToken, body.clientRequestId);
    if (dup) return { status: 200, data: { ok: true, taskId: dup.taskId, state: dup.state, deduped: true } };
    const cwd = path.resolve(String(body.cwd || process.cwd()));
    let workspaceRoot;
    try { workspaceRoot = await canonicalWorkspaceRootCached(cwd); } catch { workspaceRoot = cwd; }
    if (body.hostWorkspaceRoot) {
      const hostRoot = await canonicalWorkspaceRootCached(String(body.hostWorkspaceRoot));
      const rel = path.relative(hostRoot, workspaceRoot);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return { status: 403, data: { ok: false, error: 'cwd is outside the host workspace root', code: 'CWD_OUTSIDE_WORKSPACE' } };
      }
    }
    const role = String(body.role || 'implement').trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(getRoles(config), role)) {
      return { status: 400, data: { ok: false, error: `unsupported role: ${role}` } };
    }
    const agentOverride = body.agent ? resolveAgentKey(config, body.agent) : '';
    if (agentOverride && !config.agents?.[agentOverride]) {
      return { status: 400, data: { ok: false, error: `unknown agent: ${body.agent}` } };
    }
    const dupAfterAwaits = findDuplicateJob(hostSessionToken, body.clientRequestId);
    if (dupAfterAwaits) return { status: 200, data: { ok: true, taskId: dupAfterAwaits.taskId, state: dupAfterAwaits.state, deduped: true } };
    const job = {
      taskId: `job-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      clientRequestId: String(body.clientRequestId || '').trim() || undefined,
      hostSessionToken,
      parentSessionId: body.parentSessionId ? String(body.parentSessionId) : undefined,
      task: body.task,
      acceptance: body.acceptance || '',
      context: body.context || '',
      role,
      agent: agentOverride || undefined,
      model: body.model ? String(body.model) : '',
      effort: body.effort ? String(body.effort) : '',
      cwd,
      workspaceRoot,
      state: 'queued',
      createdAt: nowIso(),
      changedFiles: [],
      permissionDecisions: [],
      warnings: []
    };
    jobs.set(job.taskId, job);
    const maxJobs = Math.max(1, Number(config.limit?.maxJobs) || 50);
    if (jobs.size > maxJobs) {
      for (const [id, old] of jobs) {
        if (jobs.size <= maxJobs) break;
        if (TERMINAL.has(old.state)) jobs.delete(id);
      }
    }
    persistJobs();
    schedule();
    return { status: 200, data: { ok: true, taskId: job.taskId, state: job.state } };
  }

  async function handleHttp(req, res) {
    const send = (status, data) => {
      const text = `${JSON.stringify(data)}\n`;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/health' && !req.headers.authorization) {
      send(200, { ok: true, pid: process.pid, version: DAEMON_VERSION });
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      send(401, { ok: false, error: 'unauthorized' });
      return;
    }
    if (urlPath === '/health' && req.method === 'GET') {
      const agents = buildAgentHealthSummary();
      send(200, {
        ok: true,
        pid: process.pid,
        version: DAEMON_VERSION,
        configPath,
        agents,
        sessions: [...sessions.values()].map((s) => ({
          key: s.key, agent: s.agent, workerAgent: s.workerAgent, role: s.role,
          workspaceRoot: s.workspaceRoot, sessionId: s.sessionId, rounds: s.client.rounds,
          warmRounds: s.warmRounds || 0, lastWarmAt: s.lastWarmAt || null, lastUsedAt: s.lastUsedAt
        })),
        jobs: {
          total: jobs.size,
          queued: [...jobs.values()].filter((j) => j.state === 'queued').length,
          running: [...jobs.values()].filter((j) => ['starting', 'running', 'waiting_permission'].includes(j.state)).length
        },
        timeouts: config.timeouts,
        mcpServer: 'orchestrator'
      });
      return;
    }
    if (req.method !== 'POST') {
      send(405, { ok: false, error: 'method not allowed' });
      return;
    }
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 2_000_000) {
        send(413, { ok: false, error: 'request too large' });
        return;
      }
    }
    let body = {};
    try { body = raw.trim() ? JSON.parse(raw) : {}; } catch { send(400, { ok: false, error: 'invalid JSON' }); return; }
    if (urlPath === '/health') {
      const action = String(body.action || 'status').toLowerCase();
      const requestedAgent = typeof body.agent === 'string' && body.agent.trim() ? resolveAgentKey(config, body.agent) : '';
      if (action === 'reset') {
        const resetOne = (name) => {
          const h = agentHealth[name];
          if (!h) return false;
          h.status = config.agents?.[name]?.enabled === false ? 'disabled' : 'ok';
          h.consecutiveFailures = 0;
          h.cooldownUntil = 0;
          h.lastError = null;
          h.lastProbeAt = nowIso();
          return true;
        };
        if (requestedAgent) {
          if (!resetOne(requestedAgent)) {
            send(404, { ok: false, error: `unknown agent: ${requestedAgent}` });
            return;
          }
          send(200, { ok: true, action: 'reset', agent: requestedAgent, agents: buildAgentHealthSummary() });
          return;
        }
        for (const name of Object.keys(agentHealth)) resetOne(name);
        send(200, { ok: true, action: 'reset', agents: buildAgentHealthSummary() });
        return;
      }
      if (action === 'probe') {
        if (requestedAgent && !config.agents?.[requestedAgent]) {
          send(404, { ok: false, error: `unknown agent: ${requestedAgent}` });
          return;
        }
        const probeAgents = {};
        for (const [name, agentCfg] of Object.entries(config.agents || {})) {
          if (requestedAgent && name !== requestedAgent) continue;
          const binary = getAgentBinary(agentCfg);
          const requiredWorkers = new Set([agentCfg?.workerAgent || 'orchestrator-worker']);
          for (const roleCfg of Object.values(getRoles(config))) {
            if (roleCfg?.workerAgent) requiredWorkers.add(roleCfg.workerAgent);
            if (roleCfg?.agent) requiredWorkers.add(roleCfg.agent);
          }
          const workerAgentsAvailable = agentWorkerDefinitionsAvailable(name, [...requiredWorkers]);
          agentHealth[name] = { ...(agentHealth[name] || {}), lastProbeAt: nowIso() };
          probeAgents[name] = {
            available: Boolean(binary),
            binary,
            enabled: agentCfg?.enabled !== false,
            workerAgentsAvailable,
            requiredWorkers: [...requiredWorkers],
            modeDefault: resolveAgentMode(name, agentCfg)
          };
        }
        const summary = buildAgentHealthSummary();
        const agents = {};
        for (const [name, probeInfo] of Object.entries(probeAgents)) {
          agents[name] = { ...(summary[name] || {}), ...probeInfo };
        }
        send(200, { ok: true, action: 'probe', agents });
        return;
      }
      const summary = buildAgentHealthSummary();
      if (requestedAgent) {
        if (!summary[requestedAgent]) {
          send(404, { ok: false, error: `unknown agent: ${requestedAgent}` });
          return;
        }
        send(200, { ok: true, action: 'status', agents: { [requestedAgent]: summary[requestedAgent] } });
        return;
      }
      send(200, { ok: true, action: 'status', agents: summary });
      return;
    }
    if (urlPath === '/dispatch') {
      const out = await dispatchJob(body);
      send(out.status, out.data);
      return;
    }
    if (urlPath === '/wait') {
      const job = jobs.get(String(body.taskId || ''));
      if (!job || !hostTokenMatches(job.hostSessionToken, body.hostSessionToken)) { send(404, { ok: false, error: 'unknown taskId' }); return; }
      const rawWaitMs = Number(body.waitMs);
      const waitMs = Math.max(0, Math.min(Number.isFinite(rawWaitMs) && rawWaitMs >= 0 ? rawWaitMs : 40_000, Number(config.timeouts?.waitMaxMs) || 45_000));
      const deadline = Date.now() + waitMs;
      while (!TERMINAL.has(job.state) && Date.now() < deadline && !shuttingDown) {
        await delay(100);
      }
      send(200, { ok: true, ...publicJob(job) });
      return;
    }
    if (urlPath === '/status') {
      const cwdFilter = body.cwd ? await canonicalWorkspaceRootCached(body.cwd) : '';
      if (body.taskId) {
        const job = jobs.get(String(body.taskId));
        if (!job || !hostTokenMatches(job.hostSessionToken, body.hostSessionToken) || (cwdFilter && job.workspaceRoot !== cwdFilter)) { send(404, { ok: false, error: 'unknown taskId' }); return; }
        send(200, { ok: true, ...publicJob(job) });
        return;
      }
      if (body.sessionKey) {
        const entry = sessions.get(String(body.sessionKey));
        if (!entry || !hostTokenMatches(entry.hostSessionToken, body.hostSessionToken) || (cwdFilter && entry.workspaceRoot !== cwdFilter)) { send(404, { ok: false, error: 'unknown sessionKey' }); return; }
        send(200, { ok: true, sessionKey: entry.key, sessionId: entry.sessionId, rounds: entry.client.rounds, workerAgent: entry.workerAgent, role: entry.role, lastUsedAt: entry.lastUsedAt });
        return;
      }
      send(200, {
        ok: true,
        broker: { pid: process.pid, version: DAEMON_VERSION },
        jobs: [...jobs.values()].filter((j) => hostTokenMatches(j.hostSessionToken, body.hostSessionToken) && (!cwdFilter || j.workspaceRoot === cwdFilter)).map(publicJob),
        sessions: [...sessions.values()].filter((s) => hostTokenMatches(s.hostSessionToken, body.hostSessionToken) && (!cwdFilter || s.workspaceRoot === cwdFilter)).map((s) => ({ key: s.key, sessionId: s.sessionId, workerAgent: s.workerAgent, role: s.role, rounds: s.client.rounds }))
      });
      return;
    }
    if (urlPath === '/cancel') {
      const job = jobs.get(String(body.taskId || ''));
      if (!job || !hostTokenMatches(job.hostSessionToken, body.hostSessionToken)) { send(404, { ok: false, error: 'unknown taskId' }); return; }
      if (TERMINAL.has(job.state)) { send(200, { ok: true, state: job.state, taskId: job.taskId }); return; }
      job.cancelRequested = true;
      if (job.state === 'queued') {
        job.state = 'cancelled';
        job.finishedAt = nowIso();
        job.result = { summary: 'Cancelled before start', changedFiles: [], deletedFiles: [] };
        persistJobs();
        send(200, { ok: true, state: job.state, taskId: job.taskId });
        return;
      }
      const entry = job.sessionKey ? sessions.get(job.sessionKey) : null;
      if (entry?.client) {
        void entry.client.cancel();
        const graceMs = Math.max(500, Number(config.timeouts?.cancelGraceMs) || 5_000);
        if (job.cancelTimer) clearTimeout(job.cancelTimer);
        job.cancelTimer = setTimeout(() => {
          job.cancelTimer = null;
          if (TERMINAL.has(job.state)) return;
          if (job.sessionKey !== entry.key) return;
          if (activeWorkspaces.get(job.workspaceRoot) !== job.taskId) return;
          try { entry.client.close(); } catch { /* ignore */ }
          sessions.delete(entry.key);
        }, graceMs);
        job.cancelTimer.unref?.();
      }
      send(202, { ok: true, state: job.state, taskId: job.taskId, cancelling: true });
      return;
    }
    if (urlPath === '/jobs') {
      const limit = Math.max(1, Math.min(200, Number(body.limit) || 20));
      const cwdFilter = body.cwd ? await canonicalWorkspaceRootCached(body.cwd) : '';
      const list = [...jobs.values()]
        .filter((j) => hostTokenMatches(j.hostSessionToken, body.hostSessionToken))
        .filter((j) => (!cwdFilter || j.workspaceRoot === cwdFilter))
        .filter((j) => (!body.state || j.state === body.state))
        .slice(-limit)
        .map(publicJob);
      send(200, { ok: true, jobs: list });
      return;
    }
    if (urlPath === '/sessions') {
      const cwdFilter = body.cwd ? await canonicalWorkspaceRootCached(body.cwd) : '';
      const list = [...sessions.values()]
        .filter((s) => hostTokenMatches(s.hostSessionToken, body.hostSessionToken))
        .filter((s) => (!cwdFilter || s.workspaceRoot === cwdFilter))
        .map((s) => ({ key: s.key, agent: s.agent, workerAgent: s.workerAgent, role: s.role, workspaceRoot: s.workspaceRoot, sessionId: s.sessionId, rounds: s.client.rounds, warmRounds: s.warmRounds || 0, lastWarmAt: s.lastWarmAt || null, lastUsedAt: s.lastUsedAt }));
      send(200, { ok: true, sessions: list });
      return;
    }
    if (urlPath === '/shutdown') {
      send(200, { ok: true, stopping: true });
      setTimeout(() => shutdown('api'), 20).unref?.();
      return;
    }
    send(404, { ok: false, error: 'unknown endpoint' });
  }

  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch((err) => {
      try {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(`${JSON.stringify({ ok: false, error: String(err?.message || err) })}\n`);
      } catch { /* ignore */ }
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  writeFileAtomic(statePath, `${JSON.stringify({ pid: process.pid, port, token, version: DAEMON_VERSION, startedAt: nowIso() }, null, 2)}\n`, 0o600);

  function cleanupAndExit() {
    try { server.close(); } catch { /* ignore */ }
    for (const entry of sessions.values()) {
      try { entry.client.close(); } catch { /* ignore */ }
    }
    sessions.clear();
    try { lock.release(); } catch { /* ignore */ }
    try { writeFileAtomic(statePath, `${JSON.stringify({ stopped: true, pid: process.pid, stoppedAt: nowIso() })}\n`, 0o600); } catch { /* ignore */ }
  }
  let closed = false;
  function shutdown(reason) {
    if (closed) return;
    closed = true;
    shuttingDown = true;
    cleanupAndExit();
    if (reason) process.stderr.write(`[Orchestrator] daemon stopping (${reason})\n`);
    process.exit(0);
  }
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('exit', () => { if (!closed) cleanupAndExit(); });

  const idleExitMs = Number(process.env.ORCHESTRATOR_IDLE_EXIT_MS ?? 30 * 60_000);
  const timers = [];
  if (idleExitMs > 0) {
    const t = setInterval(() => {
      if (shuttingDown) return;
      const activeJobs = [...jobs.values()].some((j) => !TERMINAL.has(j.state));
      if (!activeJobs && sessions.size === 0 && Date.now() - lastActivityAt > idleExitMs) shutdown('idle');
    }, Math.min(60_000, Math.max(1_000, idleExitMs)));
    t.unref?.();
    timers.push(t);
  }
  const idleSessionMs = Math.max(60_000, (Number(config.sessionReuse?.idleTimeoutMinutes) || 30) * 60_000);
  const sessionTimer = setInterval(() => {
    if (shuttingDown) return;
    const now = Date.now();
    for (const [key, entry] of sessions) {
      const busy = [...jobs.values()].some((j) => j.sessionKey === key && ['starting', 'running', 'waiting_permission'].includes(j.state));
      if (!busy && now - entry.lastUsedAt > idleSessionMs) {
        try { entry.client.close(); } catch { /* ignore */ }
        sessions.delete(key);
      }
    }
  }, 60_000);
  sessionTimer.unref?.();
  timers.push(sessionTimer);

  process.stderr.write(`[Orchestrator] daemon listening on 127.0.0.1:${port} pid=${process.pid}\n`);
  await new Promise(() => {});
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
