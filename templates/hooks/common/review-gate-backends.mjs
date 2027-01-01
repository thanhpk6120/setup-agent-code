// Three-tier cross-agent Review Gate backend router: ACP Adapter (persistent broker) -> Orca Orchestration -> CLI Runner.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import {
  acquireFileLockWait,
  buildSpawnSpec,
  getBrokerStatePath,
  getPrivateCacheDir,
  isInvalidPayloadErrorResponse,
  isQuotaErrorResponse,
  normalizeAgentName,
  resolveAcpCommand,
  resolveBinary,
  trashFileSafe,
  tryAcquireFileLock,
  writeFileAtomic
} from './review-gate-acp-broker.mjs';
import os from 'node:os';

export { isInvalidPayloadErrorResponse } from './review-gate-acp-broker.mjs';

function backendWatchdogPath(runner = 'default') {
  const override = String(process.env.REVIEW_GATE_WATCHDOG_FILE || '').trim();
  if (override) return path.resolve(override);
  const safe = String(runner || 'default').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_') || 'default';
  const cacheDir = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'review-gate')
    : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'review-gate');
  return path.join(cacheDir, `watchdog-${safe}.json`);
}

function recordBackendWatchdog(runner = 'default', diagnosis = {}) {
  const filePath = backendWatchdogPath(runner);
  const safeRunner = String(runner || 'default').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_') || 'default';
  const event = {
    ts: new Date().toISOString(),
    runner: safeRunner,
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
    ...(diagnosis.coverageReviewed !== undefined && Number.isFinite(Number(diagnosis.coverageReviewed)) ? { coverageReviewed: Number(diagnosis.coverageReviewed) } : {}),
    ...(diagnosis.coverageTotal !== undefined && Number.isFinite(Number(diagnosis.coverageTotal)) ? { coverageTotal: Number(diagnosis.coverageTotal) } : {}),
    ...(diagnosis.deferredCount !== undefined && Number.isFinite(Number(diagnosis.deferredCount)) ? { deferredCount: Number(diagnosis.deferredCount) } : {})
  };
  try {
    let prev = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed)) prev = parsed;
      else if (Array.isArray(parsed?.events)) prev = parsed.events;
    } catch { /* new diagnostics */ }
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const payload = `${JSON.stringify({ version: 1, runner: safeRunner, updatedAt: new Date().toISOString(), events: [...prev, event].slice(-20) }, null, 2)}\n`;
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      try { fs.writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 }); } catch {}
    }
  } catch { /* diagnostics are best-effort */ }
  return event;
}

function backendWarningThresholdPct() {
  const raw = process.env.REVIEW_GATE_WARNING_THRESHOLD_PCT;
  if (raw !== undefined && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isFinite(n) && n > 0 && n < 100) return n;
  }
  return 70;
}

function backendTtftTimeoutMs() {
  const raw = process.env.REVIEW_GATE_TTFT_TIMEOUT_MS;
  if (raw !== undefined && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isInteger(n) && n > 0) return n;
  }
  return 120_000;
}

function createChainWarningWatcher({ runner = 'backend', timeoutMs = 0, thresholdPct = 70, model = '', backend = '', phase = 'backend-chain', quiet = false, onWarning = null, coverageReviewed = undefined, coverageTotal = undefined, deferredCount = undefined } = {}) {
  const total = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
  const pct = Number.isFinite(Number(thresholdPct)) && Number(thresholdPct) > 0 && Number(thresholdPct) < 100 ? Number(thresholdPct) : 70;
  const warningMs = total > 0 ? Math.max(1, Math.floor(total * pct / 100)) : 0;
  let stopped = false;
  let fired = false;
  let timer = null;
  const startedAt = Date.now();
  const fire = () => {
    if (stopped || fired) return null;
    fired = true;
    const elapsedMs = Date.now() - startedAt;
    const event = recordBackendWatchdog(runner, {
      reason: `warning_${pct}`,
      action: 'warning',
      warningPct: pct,
      phase,
      model,
      backend,
      timeoutMs: total,
      elapsedMs,
      lastActivity: `approaching timeout (${pct}%)`,
      ...(coverageReviewed !== undefined ? { coverageReviewed } : {}),
      ...(coverageTotal !== undefined ? { coverageTotal } : {}),
      ...(deferredCount !== undefined ? { deferredCount } : {})
    });
    if (!quiet) {
      try { process.stderr.write(`[Review Gate] Warning: approaching timeout (${pct}%) after ${Math.round(elapsedMs / 1000)}s of ${Math.round(total / 1000)}s (model=${model || 'inherit'}) — continuing review\n`); } catch {}
    }
    try { if (typeof onWarning === 'function') onWarning(event); } catch { /* ignore observer error */ }
    return event;
  };
  if (warningMs > 0) {
    timer = setTimeout(fire, warningMs);
    timer.unref?.();
  }
  return {
    fire,
    stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    }
  };
}

const _SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const BROKER_SCRIPT = path.join(_SELF_DIR, 'review-gate-acp-broker.mjs');

export const KNOWN_AGENTS = Object.freeze(['antigravity', 'claude', 'codex', 'omp', 'dsh', 'opencode']);
const VALID_BACKENDS = new Set(['acp', 'orca', 'cli']);
const EFFORT_SUFFIXES = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

const DEFAULT_SESSION_REUSE = Object.freeze({
  enabled: true,
  idleTimeoutMinutes: 20,
  maxRounds: 20
});

function splitModelEffort(rawModel, { allowDash = true, allowHash = true } = {}) {
  const raw = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!raw) return { model: '', effort: '' };
  const seps = [':'];
  if (allowHash) seps.push('#');
  if (allowDash) seps.push('-');
  for (const sep of seps) {
    const esc = sep === ':' ? ':' : sep === '#' ? '#' : '-';
    const m = raw.match(new RegExp(`^(.*?)${esc}(low|medium|high|xhigh|max)$`, 'i'));
    if (!m || !m[1]) continue;
    const effort = m[2].toLowerCase();
    if (EFFORT_SUFFIXES.has(effort)) return { model: m[1], effort };
  }
  return { model: raw, effort: '' };
}

// Canonical config syntax: `<agent>:<model>[:<effort>]` (agent prefix optional for same-agent).
// Each target agent receives its native model/effort form.
function toNativeModel(targetAgent, baseModel, effort) {
  if (!baseModel) return '';
  if (!effort) return baseModel;
  if (targetAgent === 'antigravity') {
    return /-(low|medium|high|xhigh|max)$/i.test(baseModel) ? baseModel : `${baseModel}-${effort}`;
  }
  if (targetAgent === 'omp') {
    return /:(low|medium|high|xhigh|max)$/i.test(baseModel) ? baseModel : `${baseModel}:${effort}`;
  }
  if (targetAgent === 'opencode') {
    return /#(low|medium|high|xhigh|max)$/i.test(baseModel) ? baseModel : `${baseModel}#${effort}`;
  }
  return baseModel;
}

export function normalizeModelKey(rawModel, defaultAgent = 'claude', forcedEffort = '') {
  const raw = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!raw) return '';
  const normDefault = normalizeAgentName(defaultAgent);
  let agent = normDefault;
  let rest = raw;
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0) {
    const maybePrefix = normalizeAgentName(raw.slice(0, colonIdx));
    const afterColon = raw.slice(colonIdx + 1).trim();
    if (KNOWN_AGENTS.includes(maybePrefix) && afterColon) {
      agent = maybePrefix;
      rest = afterColon;
    }
  }
  if (rest.toLowerCase() === 'inherit') {
    const inheritedEffort = forcedEffort ? String(forcedEffort).trim().toLowerCase() : '';
    return agent === 'codex' ? `${agent}:inherit` : `${agent}:inherit:${inheritedEffort}`;
  }
  // Codex carries reasoning effort separately (`-c model_reasoning_effort`), so its
  // `--model` form is the base model id; other agents embed effort in native model specs.
  const allowDash = agent === 'claude' || agent === 'antigravity';
  const { model, effort } = splitModelEffort(rest, { allowDash, allowHash: true });
  const base = String(model || rest).trim().toLowerCase();
  const eff = forcedEffort ? String(forcedEffort).trim().toLowerCase() : String(effort || '').trim().toLowerCase();
  return agent === 'codex' ? `${agent}:${base}` : `${agent}:${base}:${eff}`;
}

export function parseAgentModelSpec(rawSpec, defaultAgent = 'claude') {
  const raw = typeof rawSpec === 'string' ? rawSpec.trim() : '';
  const normDefault = normalizeAgentName(defaultAgent);
  let targetAgent = normDefault;
  let rest = raw;
  let isCrossAgent = false;
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0) {
    const maybePrefix = normalizeAgentName(raw.slice(0, colonIdx));
    const afterColon = raw.slice(colonIdx + 1).trim();
    if (KNOWN_AGENTS.includes(maybePrefix) && afterColon) {
      targetAgent = maybePrefix;
      rest = afterColon;
      isCrossAgent = maybePrefix !== normDefault;
    }
  }
  if (rest.toLowerCase() === 'inherit') {
    return {
      raw,
      targetAgent,
      model: '',
      baseModel: '',
      effort: '',
      isCrossAgent
    };
  }
  // Canonical: optional trailing :<effort> (or legacy #<effort>).
  // Legacy -<effort> suffix is kept for Claude and Antigravity model ids.
  const allowDash = targetAgent === 'claude' || targetAgent === 'antigravity';
  const { model: baseModel, effort } = splitModelEffort(rest, { allowDash, allowHash: true });
  if (baseModel.toLowerCase() === 'inherit') {
    return {
      raw,
      targetAgent,
      model: '',
      baseModel: '',
      effort,
      isCrossAgent
    };
  }
  return {
    raw,
    targetAgent,
    model: toNativeModel(targetAgent, baseModel || rest, effort),
    baseModel: baseModel || rest,
    effort,
    isCrossAgent
  };
}

export function resolveWarmParentId(parentSessionId, cwd = process.cwd()) {
  const raw = String(parentSessionId || '').trim();
  if (raw && raw !== 'default' && /^[A-Za-z0-9._:-]{1,200}$/.test(raw)) return raw;
  const root = path.resolve(String(cwd || process.cwd()));
  const norm = process.platform === 'win32' ? root.toLowerCase() : root;
  const seed = raw && raw !== 'default' ? `${raw}::${norm}` : norm;
  return `warm-${crypto.createHash('sha1').update(seed).digest('hex').slice(0, 20)}`;
}

export function resolveBackendsConfig(cfg) {
  const rawBackends = Array.isArray(cfg?.backends) ? cfg.backends : null;
  const backends = rawBackends
    ? rawBackends.map((b) => String(b || '').trim().toLowerCase()).filter((b) => VALID_BACKENDS.has(b))
    : ['acp', 'cli'];
  const effectiveBackends = backends.length > 0 ? [...new Set(backends)] : ['acp', 'cli'];

  const rawReuse = cfg?.sessionReuse && typeof cfg.sessionReuse === 'object' ? cfg.sessionReuse : {};
  const sessionReuse = {
    enabled: rawReuse.enabled !== false,
    idleTimeoutMinutes: Math.max(1, Number(rawReuse.idleTimeoutMinutes) || DEFAULT_SESSION_REUSE.idleTimeoutMinutes),
    maxRounds: Math.max(1, Number(rawReuse.maxRounds) || DEFAULT_SESSION_REUSE.maxRounds)
  };
  return {
    backends: effectiveBackends,
    explicitBackends: Boolean(rawBackends && backends.length > 0),
    hasNonCliBackend: effectiveBackends.some((b) => b === 'acp' || b === 'orca'),
    sessionReuse
  };
}

function httpRequestJson({ port, token, method, urlPath, body, timeoutMs = 15_000, onNdjsonLine = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      timeout: timeoutMs,
      headers: {
        'X-Broker-Token': token,
        ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {})
      }
    }, (res) => {
      const contentType = String(res.headers['content-type'] || '').toLowerCase();
      const isNdjson = Boolean(onNdjsonLine && contentType.includes('application/x-ndjson'));
      const decoder = isNdjson ? new StringDecoder('utf8') : null;
      const chunks = [];
      let lineBuf = '';
      let finalResult = null;
      const processLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line) return;
        try {
          const obj = JSON.parse(line);
          if (obj?.type === 'result') finalResult = obj;
          else if (onNdjsonLine) onNdjsonLine(obj);
        } catch {
          // ignore malformed progress line
        }
      };
      res.on('error', reject);
      res.on('close', () => {
        if (!res.complete) {
          const truncErr = new Error('Broker HTTP response truncated');
          truncErr.code = 'ECONNRESET';
          reject(truncErr);
        }
      });
      res.on('data', (c) => {
        if (!isNdjson) {
          chunks.push(c);
          return;
        }
        lineBuf += decoder.write(c);
        let idx = lineBuf.indexOf('\n');
        while (idx !== -1) {
          processLine(lineBuf.slice(0, idx));
          lineBuf = lineBuf.slice(idx + 1);
          idx = lineBuf.indexOf('\n');
        }
      });
      res.on('end', () => {
        if (isNdjson) {
          lineBuf += decoder.end();
          if (lineBuf.trim()) processLine(lineBuf);
          resolve({ status: finalResult?.ok ? 200 : (res.statusCode && res.statusCode !== 200 ? res.statusCode : 502), data: finalResult || { ok: false, error: 'ACP stream ended without result' } });
          return;
        }
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: res.statusCode || 0, data: text ? JSON.parse(text) : {} });
        } catch {
          resolve({ status: res.statusCode || 0, data: { ok: false, error: text.slice(0, 500) } });
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`Broker HTTP timeout after ${timeoutMs}ms`)));
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function readBrokerState() {
  try {
    const raw = fs.readFileSync(getBrokerStatePath(), 'utf8');
    const state = JSON.parse(raw);
    if (state && !state.stopped && Number.isInteger(state.port) && state.token) return state;
  } catch {
    // not running
  }
  return null;
}

export async function probeBrokerStatus(state) {
  if (!state) return 'down';
  try {
    const res = await httpRequestJson({ port: state.port, token: state.token, method: 'GET', urlPath: '/health', timeoutMs: 2_000 });
    if (res.status === 200 && res.data?.ok === true) {
      if (
        Number(res.data?.protocolVersion) >= 9
        && res.data?.capabilities?.quotaDetect === true
        && res.data?.capabilities?.invalidPayloadDetect === true
        && res.data?.capabilities?.stallTimeout === true
        && res.data?.capabilities?.noHttpRequestTimeout === true
        && res.data?.capabilities?.emptyTurnNudge === true
        && res.data?.capabilities?.quotaStderrFailFast === true
        && res.data?.capabilities?.messageStream === true
        && res.data?.capabilities?.mcpExecuteReadonly === true
        && res.data?.capabilities?.progressTrackerConfig === true
      ) {
        return 'healthy';
      }
      return 'outdated';
    }
    return 'down';
  } catch {
    return 'down';
  }
}

async function isBrokerHealthy(state) {
  return (await probeBrokerStatus(state)) === 'healthy';
}

const SAFE_ARG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/[\]#-]{0,127}$/;

function buildSanitizedChildEnv({ forBroker = false } = {}) {
  const hasCustomBrokerState = Boolean(String(process.env.REVIEW_GATE_ACP_BROKER_STATE || '').trim());
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    const lower = k.toLowerCase();
    if (
      lower === 'node_options' ||
      lower === 'node_extra_ca_certs' ||
      lower === 'claude_config_dir' ||
      lower === 'codex_home' ||
      lower.startsWith('opencode_config') ||
      lower === 'antigravity_ls_address' ||
      lower === 'antigravity_csrf_token' ||
      lower === 'antigravity_conversation_id' ||
      lower === 'omp_review_gate_config' ||
      lower === 'opencode_review_gate_config'
    ) {
      continue;
    }
    if (lower.startsWith('review_gate_')) {
      if (forBroker && lower === 'review_gate_acp_broker_state') {
        out[k] = v;
      } else if (forBroker && hasCustomBrokerState && lower.startsWith('review_gate_acp_bin_')) {
        out[k] = v;
      }
      continue;
    }
    out[k] = v;
  }
  return out;
}

function pruneStaleOrcaSpecs(maxAgeMs = 60 * 60_000) {
  try {
    const dir = getPrivateCacheDir();
    const now = Date.now();
    let count = 0;
    for (const name of fs.readdirSync(dir)) {
      if (!/^orca-spec-[A-Za-z0-9._-]+\.md$/.test(name)) continue;
      const fullPath = path.join(dir, name);
      try {
        const st = fs.lstatSync(fullPath);
        if (!st.isFile() || now - st.mtimeMs <= maxAgeMs) continue;
        const retiredPath = `${fullPath}.retired.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
        fs.renameSync(fullPath, retiredPath);
        try { fs.writeFileSync(retiredPath, '', { encoding: 'utf8', mode: 0o600 }); } catch { /* ignore */ }
        trashFileSafe(retiredPath);
        count += 1;
        if (count >= 10) break;
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

async function ensureBroker({ idleTimeoutMinutes = 20 } = {}) {
  const existing = readBrokerState();
  const existingStatus = await probeBrokerStatus(existing);
  if (existingStatus === 'healthy') return existing;
  if (existingStatus === 'down' && existing && isPidAlive(existing.pid)) {
    const waitExistingDeadline = Date.now() + 2_000;
    while (Date.now() < waitExistingDeadline) {
      await new Promise((r) => setTimeout(r, 150));
      const cur = readBrokerState();
      if (await isBrokerHealthy(cur)) return cur;
      if (!cur || !isPidAlive(cur.pid)) break;
    }
  }

  const brokerEnv = buildSanitizedChildEnv({ forBroker: true });
  let child;
  try {
    child = spawn(process.execPath, [BROKER_SCRIPT, '--serve', '--idle-minutes', String(idleTimeoutMinutes)], {
      cwd: getPrivateCacheDir(),
      detached: true,
      stdio: 'ignore',
      env: brokerEnv,
      windowsHide: true
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    return null;
  }

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    const state = readBrokerState();
    if (await isBrokerHealthy(state)) return state;
  }
  return null;
}

export async function runViaAcp(opts) {
  const targetAgent = normalizeAgentName(opts.targetAgent);
  const isolatedBroker = Boolean(opts.brokerState || process.env.REVIEW_GATE_ACP_BROKER_STATE);
  const cmdSpec = resolveAcpCommand(targetAgent, {
    bin: isolatedBroker ? opts.acpBin : undefined,
    ignoreEnvBin: !isolatedBroker,
    customCommand: opts.customCommand,
    agentName: opts.agentName,
    model: opts.model
  });
  if (!cmdSpec) {
    return { ok: false, backend: 'acp', fallbackReason: `No ACP binary found for agent "${targetAgent}"` };
  }

  const reuseCfg = opts.sessionReuse || DEFAULT_SESSION_REUSE;
  const effectiveReuse = Boolean(reuseCfg.enabled !== false);
  const effectiveParent = resolveWarmParentId(opts.parentSessionId, opts.cwd);
  const broker = opts.brokerState || await ensureBroker({ idleTimeoutMinutes: reuseCfg.idleTimeoutMinutes });
  if (!broker) {
    return { ok: false, backend: 'acp', fallbackReason: 'Failed to start local ACP broker' };
  }

  const timeoutMs = Math.max(5_000, Number(opts.timeoutMs) || 180_000);
  const deadline = Date.now() + timeoutMs;
  const canRetryBroker = !opts.brokerState;
  const forceNoReuse = opts._forceNoReuse === true;
  let activeBroker = broker;
  for (let attempt = 0; attempt < (canRetryBroker ? 2 : 1); attempt++) {
    const remainingMs = deadline - Date.now();
    if (attempt > 0 && remainingMs < 5_000) {
      return { ok: false, backend: 'acp', fallbackReason: 'ACP timeout budget exhausted before retry' };
    }
    const attemptTimeoutMs = attempt === 0 ? timeoutMs : Math.max(5_000, remainingMs);
    try {
      const hasProgressCb = typeof opts.onProgress === 'function';
      const nudgeRaw = Number(opts.nudgeTimeoutMs || process.env.REVIEW_GATE_ACP_NUDGE_TIMEOUT_MS);
      const nudgeTimeoutMs = Number.isFinite(nudgeRaw) && (nudgeRaw < 0 || nudgeRaw >= 15_000) ? nudgeRaw : 0;
      const budgetSources = [opts, opts.budgetCfg, opts.budget].filter((b) => b && typeof b === 'object');
      const cfgObj = opts.config && typeof opts.config === 'object' ? opts.config : {};
      const pickNum = (keys) => {
        for (const src of [...budgetSources, cfgObj]) {
          for (const key of keys) {
            const raw = src?.[key];
            if (raw === undefined || raw === null || raw === '') continue;
            const n = Number(raw);
            if (Number.isFinite(n)) return n;
          }
        }
        return undefined;
      };
      const pickSecMs = (secKey) => {
        const secRaw = cfgObj?.[secKey];
        if (secRaw === undefined || secRaw === null || secRaw === '') return undefined;
        const n = Number(secRaw);
        return Number.isFinite(n) && n >= 0 ? Math.floor(n * 1000) : undefined;
      };
      const progressStallMs = Number(opts.stallTimeoutMs) > 0
        ? Number(opts.stallTimeoutMs)
        : (pickNum(['progressStallMs', 'stallTimeoutMs']) || 0);
      const ttftTimeoutMs = pickNum(['ttftTimeoutMs']) ?? pickSecMs('ttftSec') ?? 0;
      const pickEnvInt = (name) => {
        const raw = process.env[name];
        if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
        const n = Number(String(raw).trim());
        return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
      };
      const toolGraceMs = pickNum(['toolGraceMs']) ?? pickSecMs('toolGraceSec') ?? pickEnvInt('REVIEW_GATE_TOOL_GRACE_MS');
      const toolLoopRepeat = pickNum(['toolLoopRepeat']);
      const toolLoopWindowMs = pickNum(['toolLoopWindowMs']) ?? pickSecMs('toolLoopWindowSec') ?? pickEnvInt('REVIEW_GATE_TOOL_LOOP_WINDOW_MS') ?? 0;
      const res = await httpRequestJson({
        port: activeBroker.port,
        token: activeBroker.token,
        method: 'POST',
        urlPath: '/prompt',
        timeoutMs: attemptTimeoutMs + 10_000,
        onNdjsonLine: hasProgressCb ? (evt) => {
          if (evt?.type === 'progress') {
            try { opts.onProgress(evt); } catch { /* ignore */ }
          }
        } : null,
        body: {
          targetAgent,
          cwd: path.resolve(opts.cwd || process.cwd()),
          parentSessionId: effectiveParent,
          prompt: opts.prompt || '',
          model: opts.model || '',
          effort: opts.effort || '',
          reuse: effectiveReuse && !forceNoReuse,
          maxRounds: reuseCfg.maxRounds,
          timeoutMs: attemptTimeoutMs,
          stallTimeoutMs: progressStallMs,
          progressStallMs,
          ttftTimeoutMs,
          ...(toolGraceMs !== undefined ? { toolGraceMs } : {}),
          ...(toolLoopRepeat !== undefined && toolLoopRepeat >= 2 ? { toolLoopRepeat: Math.floor(toolLoopRepeat) } : {}),
          ...(toolLoopRepeat === 0 ? { toolLoopDisabled: true } : {}),
          toolLoopWindowMs,
          nudgeTimeoutMs,
          initTimeoutMs: Number(opts.initTimeoutMs || process.env.REVIEW_GATE_ACP_INIT_TIMEOUT_MS) >= 5_000
            ? Number(opts.initTimeoutMs || process.env.REVIEW_GATE_ACP_INIT_TIMEOUT_MS)
            : 0,
          readOnly: true,
          streamProgress: hasProgressCb,
          mcpPolicy: opts.mcpPolicy || null,
          acpBin: isolatedBroker ? (opts.acpBin || (!opts.customCommand ? cmdSpec.resolvedPath : undefined)) : undefined,
          customCommand: opts.customCommand,
          agentName: opts.agentName,
          mcpServers: opts.mcpServers || []
        }
      });
      if (res.status === 503 && canRetryBroker && attempt === 0) {
        const nextBroker = await ensureBroker({ idleTimeoutMinutes: reuseCfg.idleTimeoutMinutes });
        if (nextBroker) { activeBroker = nextBroker; continue; }
      }
      const text = String(res.data?.text || '').trim();
      if (res.status === 200 && res.data?.ok && text) {
        return {
          ok: true,
          backend: 'acp',
          text,
          sessionId: res.data.sessionId || null,
          reused: Boolean(res.data.reused),
          rounds: res.data.rounds || 1,
          deniedTools: res.data.deniedTools || []
        };
      }
      const payloadErrText = String(res.data?.error || '');
      if (
        res.data?.reused === true
        && isInvalidPayloadErrorResponse(payloadErrText)
        && opts._payloadFreshRetried !== true
        && deadline - Date.now() > 5_000
      ) {
        const retryTimeoutMs = deadline - Date.now();
        const retryOpts = { ...opts, _payloadFreshRetried: true, _forceNoReuse: true, timeoutMs: retryTimeoutMs };
        if (Number(opts.stallTimeoutMs) > 0) retryOpts.stallTimeoutMs = Math.min(Number(opts.stallTimeoutMs), retryTimeoutMs);
        return runViaAcp(retryOpts);
      }
      return {
        ok: false,
        backend: 'acp',
        fallbackReason: res.data?.error || (!text ? 'ACP returned empty output' : `ACP HTTP ${res.status}`)
      };
    } catch (err) {
      const code = err?.code || '';
      if (canRetryBroker && attempt === 0 && (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPIPE' || /response truncated/i.test(err?.message || ''))) {
        const nextBroker = await ensureBroker({ idleTimeoutMinutes: reuseCfg.idleTimeoutMinutes });
        if (nextBroker) { activeBroker = nextBroker; continue; }
      }
      return { ok: false, backend: 'acp', fallbackReason: err?.message || String(err) };
    }
  }
  return { ok: false, backend: 'acp', fallbackReason: 'ACP broker unavailable after retry' };
}

function getOrcaSessionsPath() {
  return process.env.REVIEW_GATE_ORCA_SESSIONS || path.join(getPrivateCacheDir(), 'orca-sessions');
}

function isSingleOrcaSessionsFile(targetPath) {
  return String(targetPath || '').toLowerCase().endsWith('.json');
}

function orcaSessionFilePath(dirPath, sessionKey) {
  const hash = crypto.createHash('sha1').update(String(sessionKey)).digest('hex');
  return path.join(dirPath, `${hash}.json`);
}

function orcaSessionLockPath(target, sessionKey) {
  const hash = crypto.createHash('sha1').update(String(sessionKey)).digest('hex');
  const dir = isSingleOrcaSessionsFile(target) ? path.dirname(target) : target;
  return path.join(dir, `${hash}.lock`);
}

function readOrcaSessions({ pruneTombstoneMs = 60 * 60_000, maxPrune = 5, deadlineMs = 0 } = {}) {
  const target = getOrcaSessionsPath();
  if (isSingleOrcaSessionsFile(target)) {
    try {
      return JSON.parse(fs.readFileSync(target, 'utf8')) || {};
    } catch {
      return {};
    }
  }
  const map = {};
  let entries;
  try {
    entries = fs.readdirSync(target);
  } catch {
    return map;
  }
  const now = Date.now();
  let pruned = 0;
  const retiredPaths = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const fullPath = path.join(target, name);
    try {
      const data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      if (!data || data.stopped || !data.dispatchId) {
        const withinPruneBudget = pruned < maxPrune && (!deadlineMs || Date.now() < deadlineMs);
        if (withinPruneBudget && data?.stopped && data.sessionKey && pruneTombstoneMs > 0 && now - (Number(data.updatedAt) || 0) > pruneTombstoneMs) {
          const pruneLock = tryAcquireFileLock(orcaSessionLockPath(target, data.sessionKey), { staleMs: 15_000 });
          if (pruneLock) {
            try {
              const latest = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
              if (latest?.stopped) {
                const retiredPath = `${fullPath}.retired.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
                fs.renameSync(fullPath, retiredPath);
                retiredPaths.push(retiredPath);
                pruned += 1;
              }
            } catch { /* ignore */ } finally {
              pruneLock.release();
            }
          }
        }
        continue;
      }
      const key = data.sessionKey || name.slice(0, -5);
      map[key] = data;
    } catch {
      // ignore corrupt or in-flight shard
    }
  }
  for (const retiredPath of retiredPaths) {
    if (deadlineMs && Date.now() >= deadlineMs) break;
    trashFileSafe(retiredPath);
  }
  return map;
}

function readOrcaSessionEntry(sessionKey) {
  const target = getOrcaSessionsPath();
  if (isSingleOrcaSessionsFile(target)) {
    return readOrcaSessions()[sessionKey] || null;
  }
  try {
    const data = JSON.parse(fs.readFileSync(orcaSessionFilePath(target, sessionKey), 'utf8'));
    if (!data || data.stopped || !data.dispatchId) return null;
    return data;
  } catch {
    return null;
  }
}

function writeOrcaSessions(map) {
  try {
    writeFileAtomic(getOrcaSessionsPath(), JSON.stringify(map, null, 2), 0o600);
  } catch {
    // ignore
  }
}

function updateOrcaSession(sessionKey, updater) {
  const target = getOrcaSessionsPath();
  if (isSingleOrcaSessionsFile(target)) {
    const fileLockPath = `${target}.lock`;
    let lock = null;
    const deadline = Date.now() + 2_000;
    while (!lock && Date.now() < deadline) {
      lock = tryAcquireFileLock(fileLockPath, { staleMs: 10_000 });
      if (!lock) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    if (!lock) return {};
    try {
      const map = readOrcaSessions();
      const next = updater(map[sessionKey] || null);
      if (next === null || next === undefined) {
        delete map[sessionKey];
      } else {
        map[sessionKey] = next;
      }
      writeOrcaSessions(map);
      return map;
    } finally {
      lock.release();
    }
  }
  const cur = readOrcaSessionEntry(sessionKey);
  const next = updater(cur);
  if (next === cur) return cur ? { [sessionKey]: cur } : {};
  const filePath = orcaSessionFilePath(target, sessionKey);
  try {
    if (next === null || next === undefined) {
      writeFileAtomic(filePath, JSON.stringify({ stopped: true, sessionKey, updatedAt: Date.now() }), 0o600);
    } else {
      writeFileAtomic(filePath, JSON.stringify({ ...next, sessionKey }), 0o600);
    }
  } catch {
    // ignore
  }
  return next ? { [sessionKey]: next } : {};
}

function resolveOrcaBin(overrideBin) {
  const candidate = overrideBin || process.env.ORCA_CLI_COMMAND || (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : (process.platform === 'linux' ? 'orca-ide' : 'orca'));
  return resolveBinary(candidate);
}

function execOrca(args, timeoutMs = 30_000, overrideBin = null, cwd = undefined) {
  const bin = resolveOrcaBin(overrideBin);
  if (!bin) {
    return { status: 127, stdout: '', stderr: 'orca binary not found' };
  }
  const spec = buildSpawnSpec(bin, args);
  return spawnSync(spec.cmd, spec.args, {
    cwd,
    encoding: 'utf8',
    shell: spec.shell,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    windowsHide: true,
    timeout: timeoutMs,
    env: {
      ...buildSanitizedChildEnv({ forBroker: false }),
      REVIEW_GATE_WORKER: '1',
      REVIEW_GATE_SKIP: '1',
      REVIEW_GATE_READONLY: '1'
    }
  });
}

function isOrcaReady(overrideBin = null, execFn = null, cwd = undefined, timeoutMs = 8_000) {
  try {
    const tm = Math.min(8_000, Math.max(1_000, Number(timeoutMs) || 8_000));
    const res = execFn
      ? execFn(['status', '--json'], tm)
      : execOrca(['status', '--json'], tm, overrideBin, cwd);
    if (res.status !== 0 || !res.stdout) return false;
    const data = JSON.parse(res.stdout);
    return data?.ok === true && data?.result?.runtime?.state === 'ready';
  } catch {
    return false;
  }
}

function parseDispatchReceipt(stdout) {
  const text = String(stdout || '');
  const dMatch = text.match(/dispatchId=([^\s]+)/);
  const tMatch = text.match(/taskId=([^\s]+)/);
  const rMatch = text.match(/runId=([^\s]+)/);
  const safeIdRe = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
  const rawD = dMatch ? dMatch[1] : '';
  const rawT = tMatch ? tMatch[1] : '';
  const rawR = rMatch ? rMatch[1] : '';
  return {
    dispatchId: safeIdRe.test(rawD) ? rawD : null,
    taskId: safeIdRe.test(rawT) ? rawT : null,
    runId: safeIdRe.test(rawR) ? rawR : null
  };
}

function extractWorkerVerdict(workerShowData) {
  if (workerShowData?.ok === false) {
    return { ok: false, status: '', reportText: '', errorText: '', signature: '', runId: '', taskId: '', terminal: '' };
  }
  const result = workerShowData?.result || workerShowData || {};
  const status = String(result.state || result.status || result.outcome || '').toLowerCase();
  const reportText = String(
    result.report || result.summary || result.message || result.output || ''
  ).trim();
  let rawErr = '';
  if (typeof result.error === 'string') {
    rawErr = result.error;
  } else if (result.error && typeof result.error === 'object') {
    try {
      rawErr = JSON.stringify(result.error);
    } catch {
      rawErr = typeof result.error.message === 'string' ? result.error.message : '';
    }
  }
  const errorText = String(
    rawErr || result.errorMessage || result.reason || result.message || reportText || ''
  ).trim();
  const updatedAt = result.updatedAt || result.updated_at || result.completedAt || result.completed_at || result.finishedAt || result.finished_at || result.lastMessageAt || result.turnCount || '';
  let resultHash = '';
  try {
    resultHash = crypto.createHash('sha1').update(JSON.stringify(result)).digest('hex').slice(0, 12);
  } catch { /* ignore */ }
  const signature = status ? `${status}|${updatedAt}|${resultHash}|${reportText}` : '';
  return {
    ok: true,
    status,
    reportText,
    errorText,
    signature,
    runId: String(result.runId || result.run_id || '').trim(),
    taskId: String(result.taskId || result.task_id || '').trim(),
    terminal: String(result.terminal || result.terminalId || result.terminal_id || '').trim()
  };
}

function extractInboxWorkerDoneText(stdout, { dispatchId = '', taskId = '', terminal = '' } = {}) {
  let parsed = null;
  try { parsed = JSON.parse(String(stdout || '')); } catch { return ''; }
  if (!parsed || typeof parsed !== 'object') return '';
  const messages = Array.isArray(parsed?.result?.messages)
    ? parsed.result.messages
    : (Array.isArray(parsed.messages) ? parsed.messages : []);
  let best = null;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (String(msg.type || '').toLowerCase() !== 'worker_done') continue;
    let payload = {};
    if (typeof msg.payload === 'string' && msg.payload.trim()) {
      try { payload = JSON.parse(msg.payload); } catch { payload = {}; }
    } else if (msg.payload && typeof msg.payload === 'object') {
      payload = msg.payload;
    }
    const matches = (dispatchId && String(payload.dispatchId || '') === dispatchId)
      || (taskId && String(payload.taskId || '') === taskId)
      || (terminal && String(msg.from_handle || '') === terminal);
    if (!matches) continue;
    const seq = Number(msg.sequence) || 0;
    const createdAt = String(msg.created_at || msg.createdAt || '');
    if (!best || seq > best.seq || (seq === best.seq && createdAt > best.createdAt)) {
      best = { seq, createdAt, msg };
    }
  }
  if (!best) return '';
  return String(best.msg.body || best.msg.subject || '').trim();
}

function extractOrcaTranscriptText(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw);
    const messages = Array.isArray(parsed?.result?.transcript?.messages)
      ? parsed.result.transcript.messages
      : (Array.isArray(parsed?.result?.messages)
        ? parsed.result.messages
        : (Array.isArray(parsed?.messages) ? parsed.messages : []));
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (!msg || String(msg.role || '').toLowerCase() !== 'assistant') continue;
      const blocks = Array.isArray(msg.blocks) ? msg.blocks : (Array.isArray(msg.content) ? msg.content : []);
      const text = blocks
        .filter((b) => b && (b.type === 'text' || b.type === 'output_text' || b.type === 'input_text') && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
        .trim();
      if (text) return text;
    }
    return '';
  } catch {
    // Plain transcript fallback: take the last assistant text line.
    const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i].match(/^\[assistant\]\s+(.*)$/i);
      if (!m) continue;
      const text = m[1].trim();
      if (text && !text.startsWith('[tool')) return text;
    }
    return '';
  }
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

async function waitForOrcaVerdict({
  dispatchId,
  timeoutMs,
  pollMs = 2_000,
  execFn,
  previousSignature = '',
  progressStallMs = 0,
  ttftTimeoutMs = null,
  runner = 'orca',
  model = '',
  onProgress = null
}) {
  const numericTimeout = Number(timeoutMs) || 0;
  if (numericTimeout <= 0) {
    return { ok: false, error: 'Orca worker timed out (budget exhausted)' };
  }
  const startAt = Date.now();
  const deadline = startAt + Math.max(1_000, numericTimeout);
  const stallMs = Number(progressStallMs) > 0 ? Number(progressStallMs) : 0;
  const ttftMs = stallMs <= 0
    ? 0
    : (ttftTimeoutMs === null || ttftTimeoutMs === undefined || ttftTimeoutMs === ''
      ? stallMs
      : Math.max(0, Number(ttftTimeoutMs) || 0));
  let lastProgressAt = startAt;
  let firstProgressAt = null;
  let lastSignatureSeen = previousSignature || '';
  let lastActivity = 'orca worker starting';
  let sawTransition = !previousSignature;
  let consecutiveErrors = 0;
  const stopStalledWorker = (reason, stalledAfterMs) => {
    try { execFn(['orchestration', 'worker-stop', '--dispatch', dispatchId], 10_000); } catch { /* ignore */ }
    const ms = Math.max(1, Number(stalledAfterMs) || 1);
    recordBackendWatchdog(runner, {
      reason,
      pid: process.pid,
      model,
      backend: 'orca',
      stalledAfterMs: ms,
      timeoutMs: numericTimeout,
      elapsedMs: Date.now() - startAt,
      lastActivity,
      action: 'stopped'
    }, { quiet: true });
    return {
      ok: false,
      error: `Orca worker stalled (no progress for ${ms}ms)`,
      stalled: true,
      stalls: [reason]
    };
  };
  while (Date.now() < deadline) {
    const now = Date.now();
    const sinceProgress = now - lastProgressAt;
    if (stallMs > 0 && firstProgressAt == null && ttftMs > 0 && sinceProgress >= ttftMs) {
      return stopStalledWorker('orca_no_first_progress', ttftMs);
    }
    if (stallMs > 0 && sinceProgress >= stallMs) {
      return stopStalledWorker('orca_no_progress', stallMs);
    }
    const showTimeout = Math.min(15_000, Math.max(1_000, deadline - Date.now()));
    const show = execFn(['orchestration', 'worker-show', '--dispatch', dispatchId, '--json'], showTimeout);
    if (show.status === 0 && show.stdout) {
      let parsed = null;
      try {
        parsed = JSON.parse(show.stdout);
      } catch {
        parsed = null;
      }
      if (parsed && parsed.ok !== false) {
        consecutiveErrors = 0;
        const { status, reportText, errorText, signature, runId, taskId, terminal } = extractWorkerVerdict(parsed);
        if (previousSignature && signature && signature !== previousSignature) {
          sawTransition = true;
        }
        const rawResult = parsed?.result || parsed?.worker || parsed || {};
        const outputText = typeof rawResult?.output === 'string' ? rawResult.output : (typeof reportText === 'string' ? reportText : '');
        const updatedAt = String(
          rawResult?.updatedAt ?? rawResult?.updated_at ?? rawResult?.completedAt ?? rawResult?.completed_at
          ?? rawResult?.finishedAt ?? rawResult?.finished_at ?? rawResult?.lastMessageAt ?? ''
        );
        const progressCounters = [
          rawResult?.turns, rawResult?.turnCount, rawResult?.rounds, rawResult?.step,
          rawResult?.progress, rawResult?.reads,
          Array.isArray(rawResult?.messages) ? rawResult.messages.length : undefined,
          Array.isArray(rawResult?.transcript?.messages) ? rawResult.transcript.messages.length : undefined,
          Array.isArray(rawResult?.toolCalls) ? rawResult.toolCalls.length : undefined
        ].filter((v) => v !== undefined && v !== null && v !== '').join(',');
        const progressSig = `${status || ''}|${outputText.length}|${String(errorText || '').length}|${terminal ? 1 : 0}|${updatedAt}|${progressCounters}`;
        if (progressSig !== lastSignatureSeen) {
          lastSignatureSeen = progressSig;
          lastProgressAt = Date.now();
          if (firstProgressAt == null) firstProgressAt = lastProgressAt;
          lastActivity = `orca ${status || 'running'}`;
          try {
            if (typeof onProgress === 'function') {
              onProgress({ status, signature, lastActivity, terminal: Boolean(terminal) });
            }
          } catch { /* observer error ignored */ }
        }
        if (['succeeded', 'completed', 'done'].includes(status)) {
          if (!sawTransition) {
            const wait = Math.min(pollMs, Math.max(50, deadline - Date.now()));
            await new Promise((r) => setTimeout(r, wait));
            continue;
          }
          if (reportText) {
            if (isQuotaErrorResponse(reportText) || isInvalidPayloadErrorResponse(reportText)) return { ok: false, error: reportText };
            return { ok: true, text: reportText };
          }
          const readTimeout = Math.min(15_000, Math.max(1_000, deadline - Date.now()));
          if (runId) {
            const inbox = execFn(['orchestration', 'inbox', '--run', runId, '--full', '--json'], readTimeout);
            if (inbox.status === 0 && inbox.stdout) {
              const inboxText = extractInboxWorkerDoneText(inbox.stdout, { dispatchId, taskId, terminal });
              if (inboxText) {
                if (isQuotaErrorResponse(inboxText) || isInvalidPayloadErrorResponse(inboxText)) return { ok: false, error: inboxText };
                return { ok: true, text: inboxText };
              }
            }
          }
          const read = execFn(['orchestration', 'worker-read', '--dispatch', dispatchId, '--json'], readTimeout);
          if (read.status === 0) {
            const readText = extractOrcaTranscriptText(read.stdout);
            if (readText) {
              if (isQuotaErrorResponse(readText) || isInvalidPayloadErrorResponse(readText)) return { ok: false, error: readText };
              return { ok: true, text: readText };
            }
          }
          return { ok: false, error: 'Orca worker succeeded with empty output' };
        }
        if (['failed', 'lost', 'exited', 'stopped', 'cancelled'].includes(status)) {
          const detail = errorText ? `: ${errorText.slice(0, 400)}` : '';
          return { ok: false, error: `Orca worker ended with state=${status}${detail}` };
        }
      } else {
        consecutiveErrors += 1;
        if (consecutiveErrors >= 5) {
          return { ok: false, error: `Orca worker-show returned invalid/error response ${consecutiveErrors} times` };
        }
      }
    } else {
      consecutiveErrors += 1;
      if (consecutiveErrors >= 5) {
        return { ok: false, error: `Orca worker-show failed ${consecutiveErrors} consecutive times` };
      }
    }
    const wait = Math.min(pollMs, Math.max(50, deadline - Date.now()));
    await new Promise((r) => setTimeout(r, wait));
  }
  return { ok: false, error: `Orca worker timed out after ${timeoutMs}ms` };
}

export async function runViaOrca(opts) {
  if (opts.allowUnenforcedOrca !== true) {
    return {
      ok: false,
      backend: 'orca',
      fallbackReason: 'Orca backend cannot enforce runtime read-only/mcpPolicy on --worktree current (set allowUnenforcedOrca: true to opt in)'
    };
  }
  const orcaBin = opts.orcaBin || null;
  const cwd = path.resolve(opts.cwd || process.cwd());
  const execFn = opts.execOrcaFn || ((args, tm) => execOrca(args, tm, orcaBin, cwd));
  const orcaBudgetMs = Math.max(1_000, Number(opts.timeoutMs) || 180_000);
  const orcaDeadline = Date.now() + orcaBudgetMs;
  const remMs = (cap) => {
    const rem = orcaDeadline - Date.now();
    return rem <= 0 ? 0 : Math.min(cap, Math.max(1_000, rem));
  };

  if (opts.checkReady !== false && !isOrcaReady(orcaBin, execFn, cwd, remMs(8_000))) {
    return { ok: false, backend: 'orca', fallbackReason: 'Orca runtime is not ready' };
  }

  const targetAgent = normalizeAgentName(opts.targetAgent);
  const model = String(opts.model || '').trim();
  const effort = String(opts.effort || '').trim();
  if (!KNOWN_AGENTS.includes(targetAgent)) {
    return { ok: false, backend: 'orca', fallbackReason: `Unsupported Orca target agent: "${targetAgent}"` };
  }
  if (model && !SAFE_ARG_RE.test(model)) {
    return { ok: false, backend: 'orca', fallbackReason: `Unsafe model identifier rejected for Orca: "${model.slice(0, 64)}"` };
  }
  if (effort && !EFFORT_SUFFIXES.has(effort.toLowerCase())) {
    return { ok: false, backend: 'orca', fallbackReason: `Invalid effort value rejected for Orca: "${effort.slice(0, 32)}"` };
  }
  if (effort && !model && !['claude', 'codex', 'omp', 'antigravity'].includes(targetAgent)) {
    return { ok: false, backend: 'orca', fallbackReason: `Orca cannot apply effort for target ${targetAgent} without an explicit model` };
  }
  const reuseCfg = opts.sessionReuse || DEFAULT_SESSION_REUSE;
  const effectiveReuse = Boolean(reuseCfg.enabled !== false);
  const effectiveParent = resolveWarmParentId(opts.parentSessionId, cwd);
  const idleMs = Math.max(1, Number(reuseCfg.idleTimeoutMinutes) || DEFAULT_SESSION_REUSE.idleTimeoutMinutes) * 60_000;
  const minCleanupReserveMs = Math.min(5_000, Math.max(500, Math.floor(orcaBudgetMs / 4)));
  pruneStaleOrcaSpecs(Math.max(idleMs, 60 * 60_000));
  const normCwd = process.platform === 'win32' ? cwd.toLowerCase() : cwd;
  const mcpHash = crypto.createHash('sha1').update(JSON.stringify(opts.mcpPolicy || {})).digest('hex').slice(0, 8);
  const sessionKey = `${targetAgent}::${normCwd}::${effectiveParent}::${model}::${effort}::${mcpHash}`;
  const sessionsTarget = getOrcaSessionsPath();
  const sessions = readOrcaSessions({ deadlineMs: orcaDeadline - minCleanupReserveMs });
  const now = Date.now();
  let cleanupCount = 0;
  for (const [k, entry] of Object.entries(sessions)) {
    if (cleanupCount >= 5 || orcaDeadline - Date.now() < minCleanupReserveMs) break;
    if (!entry || !entry.dispatchId) continue;
    const orphaned = Boolean(entry.inFlight && !isPidAlive(entry.ownerPid));
    if (entry.inFlight && !orphaned) continue;
    const entryIdleMs = entry.idleMs || idleMs;
    const entryMaxRounds = entry.maxRounds || reuseCfg.maxRounds;
    const expired = now - (entry.updatedAt || 0) > entryIdleMs;
    const maxed = (entry.rounds || 0) >= entryMaxRounds;
    if (orphaned || expired || maxed || (!effectiveReuse && k === sessionKey)) {
      cleanupCount += 1;
      const cleanupLock = tryAcquireFileLock(orcaSessionLockPath(sessionsTarget, k), { staleMs: 60_000 });
      if (!cleanupLock) continue; // Another process holds lease for this sessionKey
      try {
        const latest = readOrcaSessionEntry(k);
        if (!latest || latest.dispatchId !== entry.dispatchId) continue;
        if (latest.inFlight && isPidAlive(latest.ownerPid)) continue;
        const latestNow = Date.now();
        const latestOrphaned = Boolean(latest.inFlight && !isPidAlive(latest.ownerPid));
        const latestExpired = latestNow - (latest.updatedAt || 0) > (latest.idleMs || idleMs);
        const latestMaxed = (latest.rounds || 0) >= (latest.maxRounds || reuseCfg.maxRounds);
        if (!(latestOrphaned || latestExpired || latestMaxed || (!effectiveReuse && k === sessionKey))) continue;
        if (latest.async === true) {
          let confirmedSafeToStop = false;
          try {
            const snap = execFn(['orchestration', 'worker-show', '--dispatch', latest.dispatchId, '--json'], remMs(8_000) || 1_000);
            if (snap.status === 0 && snap.stdout) {
              const parsed = extractWorkerVerdict(JSON.parse(snap.stdout));
              const safeStates = new Set(['succeeded', 'completed', 'done', 'idle', 'failed', 'lost', 'exited', 'stopped', 'cancelled']);
              const stillPreTransition = Boolean(latest.sentFromSignature && parsed.signature === latest.sentFromSignature);
              if (parsed.ok && !stillPreTransition && safeStates.has(parsed.status)) confirmedSafeToStop = true;
            }
          } catch { /* fail-safe: keep running async worker */ }
          if (!confirmedSafeToStop) continue;
        }
        try { execFn(['orchestration', 'worker-stop', '--dispatch', latest.dispatchId], 10_000); } catch { /* ignore */ }
        updateOrcaSession(k, (cur) => (cur?.dispatchId === latest.dispatchId ? null : cur));
        delete sessions[k];
      } finally {
        cleanupLock.release();
      }
    }
  }

  let sessionLock = null;
  if (effectiveReuse) {
    sessionLock = tryAcquireFileLock(orcaSessionLockPath(sessionsTarget, sessionKey), { staleMs: 60_000 });
  }
  const rawPrev = effectiveReuse ? readOrcaSessionEntry(sessionKey) : null;
  const hasActiveInFlight = Boolean(
    effectiveReuse && (!sessionLock || (rawPrev?.dispatchId && rawPrev.inFlight && isPidAlive(rawPrev.ownerPid)))
  );
  let shouldPersistSession = Boolean(effectiveReuse && sessionLock && !hasActiveInFlight);
  let keepOpen = Boolean(shouldPersistSession && reuseCfg.maxRounds > 1);
  if (!shouldPersistSession && sessionLock) {
    sessionLock.release();
    sessionLock = null;
  }
  let prev = rawPrev && rawPrev.dispatchId && shouldPersistSession ? rawPrev : null;
  if (prev) {
    const effIdleMs = Math.min(prev.idleMs || idleMs, idleMs);
    const effMaxRounds = Math.min(prev.maxRounds || reuseCfg.maxRounds, reuseCfg.maxRounds);
    const prevOrphaned = Boolean(prev.inFlight && !isPidAlive(prev.ownerPid));
    const prevExpired = Date.now() - (prev.updatedAt || 0) > effIdleMs;
    const prevMaxed = (prev.rounds || 0) >= effMaxRounds;
    if (prevOrphaned || prevExpired || prevMaxed) {
      let safeToStop = true;
      if (!prevOrphaned && prev.async === true) {
        safeToStop = false;
        try {
          const snap = execFn(['orchestration', 'worker-show', '--dispatch', prev.dispatchId, '--json'], remMs(8_000) || 1_000);
          if (snap.status === 0 && snap.stdout) {
            const parsed = extractWorkerVerdict(JSON.parse(snap.stdout));
            const safeStates = new Set(['succeeded', 'completed', 'done', 'idle', 'failed', 'lost', 'exited', 'stopped', 'cancelled']);
            const stillPreTransition = Boolean(prev.sentFromSignature && parsed.signature === prev.sentFromSignature);
            if (parsed.ok && !stillPreTransition && safeStates.has(parsed.status)) safeToStop = true;
          }
        } catch { /* fail-safe: isolate new worker */ }
      }
      if (safeToStop) {
        try { execFn(['orchestration', 'worker-stop', '--dispatch', prev.dispatchId], 10_000); } catch { /* ignore */ }
        updateOrcaSession(sessionKey, (cur) => (cur?.dispatchId === prev.dispatchId ? null : cur));
      } else {
        shouldPersistSession = false;
        keepOpen = false;
        sessionLock?.release();
        sessionLock = null;
      }
      prev = null;
    }
  }

  const specHash = crypto.createHash('sha1').update(sessionKey).digest('hex').slice(0, 12);
  const specFile = path.join(getPrivateCacheDir(), `orca-spec-${specHash}-${process.pid}-${crypto.randomBytes(4).toString('hex')}.md`);
  const header = '[STRICT READ-ONLY REVIEWER — DO NOT EDIT, CREATE, OR DELETE ANY FILES. Return your review verdict ("OK — no issues" or full findings) via worker_done.]\n\n';
  try {
    writeFileAtomic(specFile, `${header}${opts.prompt || ''}`, 0o600);
  } catch (err) {
    sessionLock?.release();
    return { ok: false, backend: 'orca', fallbackReason: `Failed to write spec file: ${err?.message || err}` };
  }

  const clearSpec = () => {
    try { fs.writeFileSync(specFile, '', { encoding: 'utf8', mode: 0o600 }); } catch { /* ignore */ }
    trashFileSafe(specFile);
  };

  let keepSpecForAsync = false;
  try {
  let res;
  let reused = false;
  let dispatchId = null;
  let previousSignature = '';
  if (prev) {
    let canReuse = false;
    let prevBusy = false;
    let prevStatus = '';
    const activeStates = new Set(['running', 'queued', 'starting', 'working', 'busy', 'pending']);
    try {
      const snap = execFn(['orchestration', 'worker-show', '--dispatch', prev.dispatchId, '--json'], remMs(8_000) || 1_000);
      if (snap.status === 0 && snap.stdout) {
        const parsed = extractWorkerVerdict(JSON.parse(snap.stdout));
        prevStatus = parsed.status || '';
        const idleStates = prev.async
          ? new Set(['succeeded', 'completed', 'done', 'idle'])
          : new Set(['succeeded', 'completed', 'done', 'idle', 'ready']);
        const stillPreTransition = Boolean(prev.async && prev.sentFromSignature && parsed.signature === prev.sentFromSignature);
        if (prev.async && (!parsed.ok || !parsed.status)) {
          prevBusy = true;
        } else if (parsed.ok && parsed.status && (stillPreTransition || activeStates.has(parsed.status) || (prev.async && !idleStates.has(parsed.status) && !['failed', 'lost', 'exited', 'stopped', 'cancelled'].includes(parsed.status)))) {
          prevBusy = true;
        } else if (parsed.ok && parsed.status && parsed.signature && idleStates.has(parsed.status)) {
          previousSignature = parsed.signature;
          canReuse = true;
        }
      } else if (prev.async) {
        prevBusy = true;
      }
    } catch {
      if (prev.async) prevBusy = true;
      canReuse = false;
    }
    if (prevBusy) {
      // Existing worker (e.g. async) is still running — spawn an isolated non-persistent worker instead of stopping it.
      shouldPersistSession = false;
      keepOpen = false;
      sessionLock?.release();
      sessionLock = null;
    } else if (!canReuse) {
      const terminated = new Set(['failed', 'lost', 'exited', 'stopped', 'cancelled']);
      if (!terminated.has(prevStatus)) {
        try { execFn(['orchestration', 'worker-stop', '--dispatch', prev.dispatchId], 10_000); } catch { /* ignore */ }
      }
      updateOrcaSession(sessionKey, (cur) => (cur?.dispatchId === prev.dispatchId ? null : cur));
    } else {
      const sendTimeout = remMs(30_000);
      if (sendTimeout <= 0) {
        return { ok: false, backend: 'orca', fallbackReason: 'Orca budget exhausted before send' };
      }
      // Mark inFlight: true BEFORE calling send so no concurrent reader mistakes this worker for idle.
      updateOrcaSession(sessionKey, (cur) => (cur?.dispatchId === prev.dispatchId ? { ...cur, inFlight: true, async: false, ownerPid: process.pid, idleMs, maxRounds: reuseCfg.maxRounds, rounds: (prev.rounds || 1) + 1, updatedAt: Date.now() } : cur));
      try {
        res = execFn([
          'orchestration', 'send',
          '--to', `dispatch:${prev.dispatchId}`,
          '--subject', `Re-review round ${(prev.rounds || 1) + 1}`,
          '--body-file', specFile
        ], sendTimeout);
      } catch (err) {
        res = { status: 1, stdout: '', stderr: err?.message || String(err) };
      }
      if (res.status === 0) {
        reused = true;
        dispatchId = prev.dispatchId;
      } else {
        try { execFn(['orchestration', 'worker-stop', '--dispatch', prev.dispatchId], 10_000); } catch { /* ignore */ }
        updateOrcaSession(sessionKey, (cur) => (cur?.dispatchId === prev.dispatchId ? null : cur));
      }
    }
  }

  if (!reused) {
    previousSignature = '';
    const startArgs = [
      'orchestration', 'worker-start',
      '--environment', 'local',
      '--worktree', 'current',
      '--agent', targetAgent,
      ...(keepOpen ? ['--keep-open'] : []),
      '--spec-file', specFile
    ];
    if (model && targetAgent !== 'dsh') {
      startArgs.push('--model', model);
    }
    if (effort && ['claude', 'codex', 'omp', 'antigravity'].includes(targetAgent)) {
      startArgs.push('--effort', effort);
    }
    const startTimeout = remMs(60_000);
    if (startTimeout <= 0) {
      return { ok: false, backend: 'orca', fallbackReason: 'Orca budget exhausted before worker-start' };
    }
    res = execFn(startArgs, startTimeout);
    if (res.status !== 0) {
      return {
        ok: false,
        backend: 'orca',
        fallbackReason: (res.stderr || res.stdout || `orca exit ${res.status}`).trim().slice(0, 400)
      };
    }
    const receipt = parseDispatchReceipt(res.stdout);
    dispatchId = receipt.dispatchId;
    if (dispatchId && shouldPersistSession && !(opts.asyncOrca === true && !keepOpen)) {
      updateOrcaSession(sessionKey, (cur) => ((!cur || !cur.dispatchId) ? {
        dispatchId,
        taskId: receipt.taskId,
        runId: receipt.runId,
        inFlight: true,
        ownerPid: process.pid,
        idleMs,
        maxRounds: reuseCfg.maxRounds,
        rounds: 1,
        updatedAt: Date.now()
      } : cur));
    }
  }

  if (!dispatchId) {
    return { ok: false, backend: 'orca', fallbackReason: 'Orca worker-start did not return dispatchId' };
  }

  if (opts.asyncOrca === true) {
    keepSpecForAsync = true;
    if (shouldPersistSession && keepOpen) {
      updateOrcaSession(sessionKey, (cur) => (cur?.dispatchId === dispatchId ? { ...cur, inFlight: false, async: true, sentFromSignature: reused ? previousSignature : '', updatedAt: Date.now() } : cur));
    }
    return {
      ok: true,
      backend: 'orca',
      dispatched: true,
      dispatchId,
      reused,
      text: `[Review Gate · Orca] ${reused ? 'Re-review sent to existing' : 'Started'} ${targetAgent} worker (dispatchId=${dispatchId}). Orca will notify when worker_done arrives.`
    };
  }

  // Release short-lived lock BEFORE blocking on waitForOrcaVerdict; inFlight + ownerPid protects the active worker.
  sessionLock?.release();
  sessionLock = null;

  const waitBudgetMs = orcaDeadline - Date.now();
  if (waitBudgetMs <= 0) {
    try { execFn(['orchestration', 'worker-stop', '--dispatch', dispatchId], 10_000); } catch { /* ignore */ }
    if (shouldPersistSession || reused) {
      const errLock = await acquireFileLockWait(orcaSessionLockPath(sessionsTarget, sessionKey), { waitMs: 5_000, staleMs: 15_000 });
      if (errLock) {
        try {
          updateOrcaSession(sessionKey, (cur) => (cur?.dispatchId === dispatchId ? null : cur));
        } finally {
          errLock.release();
        }
      }
    }
    return { ok: false, backend: 'orca', dispatchId, fallbackReason: 'Orca budget exhausted before waiting for verdict' };
  }
  let waited;
  try {
    waited = await waitForOrcaVerdict({
      dispatchId,
      timeoutMs: waitBudgetMs,
      pollMs: Number(opts.pollMs) || 2_000,
      execFn,
      previousSignature,
      progressStallMs: Number(opts.progressStallMs ?? opts.stallTimeoutMs) > 0
        ? Number(opts.progressStallMs ?? opts.stallTimeoutMs)
        : 0,
      ttftTimeoutMs: opts.ttftTimeoutMs !== undefined && opts.ttftTimeoutMs !== null ? Number(opts.ttftTimeoutMs) : backendTtftTimeoutMs(),
      runner: String(opts.runner || 'orca'),
      model,
      onProgress: typeof opts.onProgress === 'function' ? opts.onProgress : null
    });
  } catch (err) {
    try { execFn(['orchestration', 'worker-stop', '--dispatch', dispatchId], 10_000); } catch { /* ignore */ }
    if (shouldPersistSession || reused) {
      const errLock = await acquireFileLockWait(orcaSessionLockPath(sessionsTarget, sessionKey), { waitMs: 5_000, staleMs: 15_000 });
      if (errLock) {
        try {
          updateOrcaSession(sessionKey, (cur) => (cur?.dispatchId === dispatchId ? null : cur));
        } finally {
          errLock.release();
        }
      }
    }
    return { ok: false, backend: 'orca', dispatchId, fallbackReason: err?.message || String(err) };
  }
  if (!shouldPersistSession && !reused) {
    if (!waited.ok) {
      try { execFn(['orchestration', 'worker-stop', '--dispatch', dispatchId], 10_000); } catch { /* ignore */ }
      return { ok: false, backend: 'orca', dispatchId, fallbackReason: waited.error, stalled: Boolean(waited.stalled), timeoutReason: waited.stalled ? waited.error : '' };
    }
    return {
      ok: true,
      backend: 'orca',
      dispatched: false,
      dispatchId,
      reused: false,
      text: waited.text
    };
  }
  const finalizeLock = effectiveReuse
    ? await acquireFileLockWait(orcaSessionLockPath(sessionsTarget, sessionKey), { waitMs: 15_000, staleMs: 15_000 })
    : null;
  if (effectiveReuse && !finalizeLock) {
    if (keepOpen || reused || !waited.ok) {
      try { execFn(['orchestration', 'worker-stop', '--dispatch', dispatchId], 10_000); } catch { /* ignore */ }
    }
    if (!waited.ok) {
      return { ok: false, backend: 'orca', dispatchId, fallbackReason: waited.error, stalled: Boolean(waited.stalled), timeoutReason: waited.stalled ? waited.error : '' };
    }
    return {
      ok: true,
      backend: 'orca',
      dispatched: false,
      dispatchId,
      reused,
      text: waited.text
    };
  }
  try {
    if (!waited.ok) {
      try { execFn(['orchestration', 'worker-stop', '--dispatch', dispatchId], 10_000); } catch { /* ignore */ }
      updateOrcaSession(sessionKey, (cur) => (cur?.dispatchId === dispatchId ? null : cur));
      return { ok: false, backend: 'orca', dispatchId, fallbackReason: waited.error, stalled: Boolean(waited.stalled), timeoutReason: waited.stalled ? waited.error : '' };
    }
    const currentEntry = readOrcaSessionEntry(sessionKey);
    if (currentEntry?.dispatchId === dispatchId && (currentEntry.rounds || 0) >= reuseCfg.maxRounds) {
      try { execFn(['orchestration', 'worker-stop', '--dispatch', dispatchId], 10_000); } catch { /* ignore */ }
      updateOrcaSession(sessionKey, (cur) => (cur?.dispatchId === dispatchId ? null : cur));
    } else if (currentEntry?.dispatchId === dispatchId) {
      updateOrcaSession(sessionKey, (cur) => (cur?.dispatchId === dispatchId ? { ...cur, inFlight: false, updatedAt: Date.now() } : cur));
    } else if (keepOpen || reused) {
      try { execFn(['orchestration', 'worker-stop', '--dispatch', dispatchId], 10_000); } catch { /* ignore */ }
    }
  } finally {
    finalizeLock?.release();
  }
  return {
    ok: true,
    backend: 'orca',
    dispatched: false,
    dispatchId,
    reused,
    text: waited.text
  };
  } finally {
    sessionLock?.release();
    if (!keepSpecForAsync) clearSpec();
  }
}

/**
 * Executes the configured backend fallback chain (`acp` -> `orca` -> `cli`).
 * Returns `{ handled: true, ... }` when ACP or Orca succeeded with a real verdict,
 * or `{ handled: false, attempts }` when execution should continue with the host's native CLI runner.
 */
const RATE_LIMIT_QUOTA_RE = /^(?:⚠\s*)?429\b|ACP\s+quota\/429\s+fail-fast|\b(?:RESOURCE_EXHAUSTED|insufficient[_\s-]+quota|quota(?:\s+has\s+been)?\s+exceeded|exceeded\s+your\s+(?:current\s+)?quota|rate[_\s.-]?limit(?:ed|[_\s-]+(?:exceeded|error))?|too many requests)\b|\b(?:HTTP\s+\[?429\]?|[A-Za-z0-9_]*(?:API\s+)?(?:Error|Failed)\s*:\s*(?:HTTP\s+)?\[?\s*429\s*\]?)\b|\[\s*429\s*\]|"(?:type|code|status)"\s*:\s*(?:429\b|"(?:RESOURCE_EXHAUSTED|rate_limit_error|rate_limit_exceeded|insufficient_quota|429)")|"(?:statusCode|httpStatus|http_status|errorCode|error_code)"\s*:\s*429\b|\b(?:code|status)\s*[:=]?\s*429\b|\(\s*code\s+429\s*\)|ACP\s+RPC\s+error\s*\(\s*429\s*\)/i;

const BACKEND_ERROR_WRAPPER_PREFIX_RE = /^(?:ACP\s+(?:quota\/429\s+fail-fast|RPC\s+error\s*\([^)]*\)|process\s+exited\s*\([^)]*\)|returned\s+empty\s+output(?:\s*\(nudge\s+failed:\s*|\s*:)|stopped\s+with\s+non-complete\s+reason:\s*[^:]+)|Orca\s+worker\s+ended\s+with\s+state=[a-z0-9_-]+)\s*:?\s*/i;

function isRateLimitQuotaError(reason) {
  const s = String(reason || '').trim();
  if (!s) return false;
  if (RATE_LIMIT_QUOTA_RE.test(s) || isQuotaErrorResponse(s)) return true;
  const unwrapped = s.replace(BACKEND_ERROR_WRAPPER_PREFIX_RE, '').trim();
  if (unwrapped && unwrapped !== s) {
    return RATE_LIMIT_QUOTA_RE.test(unwrapped) || isQuotaErrorResponse(unwrapped);
  }
  return false;
}

const ACP_TIMEOUT_OR_STALL_RE = /ACP stalled|ACP request timeout[^:]*:\s*session\/prompt|Broker HTTP timeout|ACP timeout budget exhausted/i;

const BACKEND_LEVEL_FAILURE_RE = /(?:No ACP binary found|Failed to start local ACP broker|ACP broker unavailable|Failed to start .*broker|ACP process exited|method not found|Method not found|not allowed in read-only review broker|unsupported (?:Orca )?target agent|Orca runtime is not ready|Failed to write spec file|Orca worker-start (?:failed|did not return dispatchId)|Orca cannot apply effort|Invalid effort value rejected|ACP request timeout[^:]*:\s*(?:initialize|session\/new)|ENOENT|EACCES|not installed|cannot launch|could not launch|spawn .*failed)/i;

export function classifyBackendFailure(outcomeOrReason) {
  const outcome = outcomeOrReason && typeof outcomeOrReason === 'object' ? outcomeOrReason : { fallbackReason: outcomeOrReason };
  const reason = String(
    outcome.fallbackReason
    || outcome.reason
    || outcome.timeoutReason
    || outcome.rateLimitReason
    || (Array.isArray(outcome.attempts) ? outcome.attempts.map((a) => a?.reason || '').filter(Boolean).join('; ') : '')
    || ''
  ).trim();
  if (outcome.rateLimited) return { level: 'model', reason };
  if (outcome.stalled || outcome.timedOut) {
    if (/ACP request timeout[^:]*:\s*(?:initialize|session\/new)/i.test(reason)) return { level: 'backend', reason };
    return { level: 'model', reason };
  }
  if (outcome.backendLevel === true) return { level: 'backend', reason };
  if (BACKEND_LEVEL_FAILURE_RE.test(reason)) return { level: 'backend', reason };
  return { level: 'model', reason };
}

export function isBackendLevelFailure(outcomeOrReason) {
  return classifyBackendFailure(outcomeOrReason).level === 'backend';
}

export async function runBackendChain(opts) {
  const { backends, sessionReuse } = resolveBackendsConfig(opts.config);
  const attempts = [];
  const acpRunner = opts.acpRunner || runViaAcp;
  const orcaRunner = opts.orcaRunner || runViaOrca;

  const overallTimeoutMs = Number(opts.timeoutMs) || 180_000;
  const deadline = Date.now() + overallTimeoutMs;
  let ranCount = 0;
  let lastBackend = '';
  let lastStalled = '';

  const isQuiet = opts.quiet ?? (process.env.REVIEW_GATE_QUIET === '1' || process.env.REVIEW_GATE_QUIET === 'true');
  const allowOrcaGlobal = Boolean(opts.allowUnenforcedOrca || opts.config?.allowUnenforcedOrca);
  const logBackendFailure = (failedBackend, reason) => {
    if (isQuiet) return;
    const reasonSnippet = String(reason || 'unknown error').replace(/\s+/g, ' ').trim().slice(0, 240);
    const nextBackend = backends
      .slice(backends.indexOf(failedBackend) + 1)
      .find((b) => !(b === 'orca' && !allowOrcaGlobal) && !(b === 'cli' && opts.isCrossAgent));
    const hasNext = Boolean(nextBackend) && deadline - Date.now() > 0;
    const suffix = hasNext ? `; falling back to ${nextBackend}...` : '';
    process.stderr.write(`[Review Gate] Backend ${failedBackend} failed (${reasonSnippet})${suffix}\n`);
  };
  const cfgWarnPct = Number(opts.warningThresholdPct ?? opts.config?.warningThresholdPct);
  const chainWarner = createChainWarningWatcher({
    runner: String(opts.runner || 'backend'),
    timeoutMs: overallTimeoutMs,
    thresholdPct: Number.isFinite(cfgWarnPct) && cfgWarnPct > 0 && cfgWarnPct < 100 ? cfgWarnPct : backendWarningThresholdPct(),
    model: String(opts.model || ''),
    backend: backends[0] || '',
    phase: 'backend-chain',
    quiet: isQuiet,
    coverageReviewed: opts.coverageReviewed,
    coverageTotal: opts.coverageTotal,
    deferredCount: opts.deferredCount,
    onWarning: typeof opts.onWarning === 'function' ? opts.onWarning : null
  });
  try {
  for (const backend of backends) {
    const remainingMs = deadline - Date.now();
    if (ranCount > 0 && remainingMs <= 0) {
      attempts.push({ backend, ok: false, reason: 'timeout-budget-exhausted' });
      return { handled: false, timedOut: true, timedOutBackend: lastBackend || backend, attempts };
    }
    if (backend === 'cli') {
      if (opts.isCrossAgent) {
        attempts.push({ backend: 'cli', ok: false, reason: 'skipped-for-cross-agent' });
        continue;
      }
      attempts.push({ backend: 'cli', ok: false, reason: 'delegated-to-cli' });
      return {
        handled: false,
        timedOut: Boolean(lastStalled) || Boolean(ranCount > 0 && deadline - Date.now() <= 0),
        ...(lastStalled ? { stalled: true, timedOutBackend: 'orca', timeoutReason: lastStalled } : {}),
        attempts
      };
    }
    const passTimeoutMs = ranCount === 0 ? overallTimeoutMs : Math.max(5_000, remainingMs);
    const allowOrca = Boolean(opts.allowUnenforcedOrca || opts.config?.allowUnenforcedOrca);
    if (backend === 'orca' && !allowOrca) {
      attempts.push({ backend: 'orca', ok: false, reason: 'Orca backend cannot enforce runtime read-only/mcpPolicy on --worktree current (set allowUnenforcedOrca: true to opt in)' });
      continue;
    }
    ranCount += 1;
    lastBackend = backend;
    if (typeof opts.onBackendStart === 'function') {
      try { opts.onBackendStart(backend); } catch { /* ignore observer error */ }
    }
    if (backend === 'acp') {
      const r = await acpRunner({ ...opts, timeoutMs: passTimeoutMs, stallTimeoutMs: opts.stallTimeoutMs || 0, sessionReuse });
      attempts.push({ backend: 'acp', ok: r.ok, reason: r.fallbackReason || null });
      if (r.ok) return { handled: true, ...r, attempts };
      if (isRateLimitQuotaError(r.fallbackReason)) {
        return { handled: false, rateLimited: true, rateLimitReason: r.fallbackReason, attempts };
      }
      if (ACP_TIMEOUT_OR_STALL_RE.test(String(r.fallbackReason || ''))) {
        return {
          handled: false,
          timedOut: true,
          timedOutBackend: 'acp',
          stalled: /ACP stalled/i.test(String(r.fallbackReason || '')),
          timeoutReason: r.fallbackReason,
          attempts
        };
      }
      logBackendFailure('acp', r.fallbackReason);
      continue;
    }
    if (backend === 'orca') {
      const r = await orcaRunner({
        ...opts,
        allowUnenforcedOrca: allowOrca,
        timeoutMs: passTimeoutMs,
        stallTimeoutMs: opts.stallTimeoutMs || 0,
        progressStallMs: opts.stallTimeoutMs || 0,
        runner: String(opts.runner || 'backend'),
        sessionReuse
      });
      attempts.push({ backend: 'orca', ok: r.ok, reason: r.fallbackReason || null });
      if (r.ok) return { handled: true, ...r, attempts };
      if (isRateLimitQuotaError(r.fallbackReason)) {
        return { handled: false, rateLimited: true, rateLimitReason: r.fallbackReason, attempts };
      }
      if (r.stalled) lastStalled = r.timeoutReason || r.fallbackReason || 'Orca worker stalled';
      logBackendFailure('orca', r.fallbackReason);
      continue;
    }
  }
  const timedOutFinal = Boolean(ranCount > 0 && deadline - Date.now() <= 0);
  return {
    handled: false,
    timedOut: timedOutFinal || Boolean(lastStalled),
    ...(lastStalled
      ? { stalled: true, timedOutBackend: 'orca', timeoutReason: lastStalled }
      : (timedOutFinal && lastBackend ? { timedOutBackend: lastBackend } : {})),
    attempts
  };
  } finally {
    chainWarner.stop();
  }
}
