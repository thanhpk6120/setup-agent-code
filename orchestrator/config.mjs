import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const _SELF_DIR = path.dirname(fileURLToPath(import.meta.url));

export const CONTRACT_VERSION = 1;
export const JOB_STATES = Object.freeze([
  'queued', 'starting', 'running', 'waiting_permission',
  'done', 'failed', 'cancelled', 'stalled', 'interrupted', 'expired'
]);
export const TERMINAL_STATES = new Set(['done', 'failed', 'cancelled', 'stalled', 'interrupted', 'expired']);

export const DEFAULT_CONFIG = Object.freeze({
  version: 1,
  enabled: true,
  agents: {
    claude: {
      enabled: true,
      acp: { bin: 'claude-agent-acp', args: [] },
      workerAgent: 'orchestrator-worker',
      permissionProfile: 'workspace-write',
      trustedAuto: false,
      model: '',
      effort: '',
      env: {},
      mcp: { mode: 'off', allowServers: [] }
    }
  },
  roles: {
    implement: { agent: 'orchestrator-worker', permissionProfile: 'workspace-write' },
    research: { agent: 'orchestrator-researcher', permissionProfile: 'readonly' },
    plan: { agent: 'orchestrator-researcher', permissionProfile: 'readonly' }
  },
  permissions: {
    workspaceOnly: true,
    denyPaths: ['.env', '.env.*', '**/*.pem', '**/id_rsa', '**/id_ed25519', '**/secrets*', '**/secrets/**', '**/.ssh/**', '**/.git/**', '.git/**', '**/.claude/settings*.json', '.claude/settings*.json', '**/.mcp.json', '.mcp.json'],
    denyShellPatterns: [
      'rm\\s+(?:-[A-Za-z]+\\s+)*-[A-Za-z]*[rf][A-Za-z]*',
      'Remove-Item\\s+.*-(?:Recurse|Force)',
      'del\\s+/[A-Za-z]*[sqf]',
      'rd\\s+/s',
      'git\\s+reset\\s+--hard',
      'git\\s+push\\s+.*--force',
      'git\\s+clean\\s+-[a-z]*f',
      '\\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|scp|ssh|nc|netcat)\\b',
      '\\bgit\\s+(?:push|commit|checkout|reset|clean|rebase|merge|branch\\s+-D)\\b'
    ],
    shellAllowPatterns: [
      '^\\s*node\\b',
      '^\\s*(?:npm|pnpm|yarn)\\s+(?:test|run|run-script|ls|list|--version|-v)\\b',
      '^\\s*(?:tsc|eslint|vitest|jest|pytest|python3?|cargo|go|dotnet|java|mvn|gradle)\\b',
      '^\\s*git\\s+(?:status|diff|log|show|rev-parse|ls-files)\\b'
    ]
  },
  timeouts: {
    initMs: 180_000,
    taskMs: 900_000,
    stallMs: 600_000,
    permissionMs: 30_000,
    waitMaxMs: 45_000,
    cancelGraceMs: 5_000
  },
  sessionReuse: {
    enabled: true,
    maxRounds: 20,
    idleTimeoutMinutes: 30,
    sticky: true
  },
  failover: {
    enabled: true,
    handoffEnabled: true,
    handoffMaxChars: 6000
  },
  warmCache: {
    enabled: false,
    maxWarmSessions: 1,
    maxConcurrentWarm: 1,
    minIntervalSeconds: 60,
    hostActiveMinutes: 120,
    agents: {
      claude: { enabled: true, ttlMinutes: 5, warmIntervalMinutes: 3.5, maxHours: 8, maxWarmRounds: 120 }
    }
  },
  gate: {
    enabled: true,
    maxFiles: 1,
    maxEditsPerFile: 5
  },
  router: {
    enabled: false,
    endpoint: '',
    model: 'oc/jev-1.13-free',
    threshold: 0.4,
    timeoutMs: 2500,
    minChars: 30,
    instructions: 'Should this user request be delegated to an isolated coding worker? Delegate only for substantial work: multi-file code edits, refactors, repo-wide research, long multi-step tasks. Answer low for greetings, simple questions/explanations, tiny single-file edits, or slash commands.'
  },
  health: {
    cooldownMinutes: 30,
    failureThreshold: 3
  },
  limit: {
    maxJobs: 50
  }
});

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function merge(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return override === undefined ? clone(base) : clone(override);
  }
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? clone(base) : {}) };
  for (const [k, v] of Object.entries(override)) {
    const prev = out[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && prev && typeof prev === 'object' && !Array.isArray(prev)) {
      out[k] = merge(prev, v);
    } else {
      out[k] = clone(v);
    }
  }
  return out;
}

export function defaultConfigPath() {
  if (process.env.ORCHESTRATOR_CONFIG) return path.resolve(process.env.ORCHESTRATOR_CONFIG);
  const local = path.join(_SELF_DIR, 'orchestrator.json');
  if (fs.existsSync(local)) return local;
  const hostLevel = path.join(_SELF_DIR, '..', 'orchestrator.json');
  if (fs.existsSync(hostLevel)) return hostLevel;
  return local;
}

export function loadConfig(explicitPath = '') {
  const cfgPath = explicitPath ? path.resolve(explicitPath) : defaultConfigPath();
  let fileCfg = {};
  if (cfgPath && fs.existsSync(cfgPath)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch (err) {
      throw new Error(`Invalid orchestrator config ${cfgPath}: ${err.message}`);
    }
  }
  const cfg = merge(DEFAULT_CONFIG, fileCfg);
  if (fileCfg && fileCfg.roleWorkers && typeof fileCfg.roleWorkers === 'object' && !Array.isArray(fileCfg.roleWorkers)) {
    cfg.roles = merge(cfg.roles || {}, fileCfg.roleWorkers);
  }
  if (process.env.ORCHESTRATOR_ENABLED === '0') cfg.enabled = false;
  for (const role of Object.keys(cfg.roles || {})) getRoleCandidates(cfg, role);
  return { config: cfg, configPath: cfgPath };
}

export function getCacheDir() {
  if (process.env.ORCHESTRATOR_CACHE_DIR) {
    const dir = path.resolve(process.env.ORCHESTRATOR_CACHE_DIR);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  let base;
  if (process.platform === 'win32') base = process.env.LOCALAPPDATA || process.env.APPDATA || os.tmpdir();
  else base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  const dir = path.join(base, 'agent-orchestrator');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function getDaemonStatePath() {
  return process.env.ORCHESTRATOR_DAEMON_STATE || path.join(getCacheDir(), 'daemon.json');
}

export function getJobsPath() {
  return path.join(getCacheDir(), 'jobs.json');
}

export function getStickyPath() {
  return path.join(getCacheDir(), 'sticky.json');
}

export function sha256(value, len = 16) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, len);
}

export function canonicalWorkspaceRoot(cwd) {
  const resolved = path.resolve(cwd || process.cwd());
  let root = resolved;
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: resolved, encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true
    }).trim();
    if (top) root = path.resolve(top);
  } catch { /* non-git: use resolved cwd */ }
  try {
    return fs.realpathSync.native(root);
  } catch {
    return root;
  }
}

export function canonicalSessionKey(parts) {
  const rootPath = path.resolve(String(parts.workspaceRoot || ''));
  const payload = {
    hostSessionToken: String(parts.hostSessionToken || ''),
    agent: String(parts.agent || ''),
    model: String(parts.model || ''),
    effort: String(parts.effort || ''),
    workerAgent: String(parts.workerAgent || ''),
    role: String(parts.role || ''),
    permissionProfile: String(parts.permissionProfile || ''),
    workspaceRoot: process.platform === 'win32' ? rootPath.toLowerCase() : rootPath,
    worktreeId: String(parts.worktreeId || ''),
    policyHash: String(parts.policyHash || ''),
    mcpHash: String(parts.mcpHash || ''),
    contractVersion: String(parts.contractVersion ?? CONTRACT_VERSION)
  };
  return sha256(JSON.stringify(payload), 24);
}

export function getRoles(config) {
  return config?.roles || config?.roleWorkers || {};
}

const AGENT_ALIASES = Object.freeze({
  agy: 'antigravity',
  'antigravity-cli': 'antigravity',
  'claude-code': 'claude',
  'codex-cli': 'codex'
});

export function agentFamily(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  return AGENT_ALIASES[lower] || lower;
}

export function resolveAgentKey(config, raw) {
  const name = String(raw || '').trim();
  if (!name) return '';
  if (config?.agents?.[name]) return name;
  const lower = name.toLowerCase();
  if (config?.agents?.[lower]) return lower;
  const family = agentFamily(lower);
  if (config?.agents?.[family]) return family;
  const keys = Object.keys(config?.agents || {});
  const match = keys.find((key) => key.toLowerCase() === family || agentFamily(key) === family);
  if (match) return match;
  return name;
}

export function resolveAgentMode(agentKey, agentCfg = {}, { readonly = false, workerAgent = '' } = {}) {
  const explicit = agentCfg?.mode || agentCfg?.sessionMode;
  const family = agentFamily(agentKey);
  if (family === 'codex') return readonly ? 'read-only' : (explicit || 'workspace-write');
  if (family === 'opencode') {
    if (readonly) return workerAgent || 'orchestrator-researcher';
    return explicit || workerAgent || 'build';
  }
  if (explicit) return String(explicit);
  return agentCfg?.trustedAuto === true ? 'acceptEdits' : 'default';
}

function replaceFlagValue(args, flag, value) {
  const next = [...args];
  let found = false;
  for (let i = 0; i < next.length; i += 1) {
    if (next[i] === flag) {
      if (i + 1 < next.length) next[i + 1] = value;
      else next.push(value);
      found = true;
    } else if (typeof next[i] === 'string' && next[i].startsWith(`${flag}=`)) {
      next[i] = `${flag}=${value}`;
      found = true;
    }
  }
  if (!found) next.push(flag, value);
  return next;
}

export function resolveRoleRuntime(roleInfo) {
  const agentKey = roleInfo.agent;
  const family = agentFamily(agentKey);
  const agentCfg = roleInfo.agentCfg || {};
  const readonly = String(roleInfo.permissionProfile || '').toLowerCase() === 'readonly';
  let args = Array.isArray(agentCfg.acp?.args) ? [...agentCfg.acp.args] : [];
  const env = { ...(agentCfg.env || {}) };
  if (family === 'omp') {
    args = replaceFlagValue(args, '--agent-name', roleInfo.workerAgent);
    if (readonly) args = replaceFlagValue(args, '--tools', 'read,grep,glob');
  } else if (family === 'antigravity') {
    args = replaceFlagValue(args, '--agent', roleInfo.workerAgent);
  } else if (family === 'codex') {
    const sandbox = readonly ? 'read-only' : 'workspace-write';
    let codexCfg = {};
    try { codexCfg = env.CODEX_CONFIG ? JSON.parse(env.CODEX_CONFIG) : {}; } catch { codexCfg = {}; }
    env.CODEX_CONFIG = JSON.stringify({ ...codexCfg, approval_policy: 'on-request', sandbox_mode: sandbox });
    env.INITIAL_AGENT_MODE = sandbox;
  }
  return {
    args,
    env,
    mode: resolveAgentMode(agentKey, agentCfg, { readonly, workerAgent: roleInfo.workerAgent })
  };
}

function defaultCandidateAgent(config) {
  return Object.keys(config.agents || {}).find((k) => config.agents[k]?.enabled !== false) || 'claude';
}

function normalizeCandidateModel(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('candidate model is required (use "inherit" for agent default)');
  }
  const trimmed = raw.trim();
  return trimmed.toLowerCase() === 'inherit' ? 'inherit' : trimmed;
}

function resolveCandidateAgent(config, raw, label) {
  const name = String(raw || '').trim();
  if (!name) throw new Error(`${label}: agent is required`);
  const agent = resolveAgentKey(config, name);
  if (!config.agents?.[agent]) throw new Error(`${label}: unknown agent "${name}"`);
  return agent;
}

export function getRoleCandidates(config, role) {
  const roles = getRoles(config);
  if (!Object.prototype.hasOwnProperty.call(roles, role)) {
    throw new Error(`Unsupported role "${role}" (configured: ${Object.keys(roles).join(', ') || 'none'})`);
  }
  const roleCfg = roles[role] || {};
  const hasCandidates = Object.prototype.hasOwnProperty.call(roleCfg, 'candidates');
  if (hasCandidates) {
    if (!Array.isArray(roleCfg.candidates)) throw new Error(`roles.${role}.candidates must be an array`);
    if (roleCfg.candidates.length === 0) throw new Error(`roles.${role}.candidates must contain at least one candidate`);
    const list = [];
    for (let i = 0; i < roleCfg.candidates.length; i += 1) {
      const c = roleCfg.candidates[i];
      const label = `roles.${role}.candidates[${i}]`;
      if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error(`${label} must be an object`);
      if (!Object.prototype.hasOwnProperty.call(c, 'model')) {
        throw new Error(`${label}: model is required (use "inherit" for agent default)`);
      }
      const agent = resolveCandidateAgent(config, c.agent, label);
      const model = normalizeCandidateModel(c.model);
      if (config.agents?.[agent]?.enabled === false) continue;
      list.push({ agent, model, effort: String(c.effort || '').trim() });
    }
    if (list.length === 0) throw new Error(`roles.${role} has no enabled candidates`);
    return list;
  }
  return [{ agent: defaultCandidateAgent(config), model: 'inherit', effort: '' }];
}

export function resolveRoleWorker(config, role, agentOverride = '') {
  const roles = getRoles(config);
  if (!Object.prototype.hasOwnProperty.call(roles, role)) {
    throw new Error(`Unsupported role "${role}" (configured: ${Object.keys(roles).join(', ') || 'none'})`);
  }
  const roleCfg = roles[role] || {};
  let candidate;
  if (typeof agentOverride === 'string' && agentOverride.trim()) {
    const agentKey = resolveAgentKey(config, agentOverride);
    if (!config.agents?.[agentKey]) throw new Error(`Agent "${agentOverride}" is not configured`);
    candidate = { agent: agentKey, model: 'inherit', effort: '' };
  } else if (agentOverride && typeof agentOverride === 'object') {
    const agentKey = agentOverride.agent
      ? resolveAgentKey(config, agentOverride.agent)
      : getRoleCandidates(config, role)[0].agent;
    if (!config.agents?.[agentKey]) throw new Error(`Agent "${agentOverride.agent}" is not configured`);
    candidate = {
      agent: agentKey,
      model: normalizeCandidateModel(agentOverride.model === undefined ? 'inherit' : agentOverride.model),
      effort: String(agentOverride.effort || '').trim()
    };
  } else {
    [candidate] = getRoleCandidates(config, role);
  }
  const agentKey = candidate.agent;
  const agentCfg = config.agents?.[agentKey] || {};
  if (agentCfg.enabled === false) throw new Error(`Agent "${agentKey}" is disabled`);
  const modelSpec = candidate.model;
  const model = modelSpec === 'inherit' ? String(agentCfg.model || '') : modelSpec;
  return {
    agent: agentKey,
    agentCfg,
    model,
    effort: candidate.effort || String(agentCfg.effort || ''),
    workerAgent: roleCfg.workerAgent || roleCfg.agent || agentCfg.workerAgent || 'orchestrator-worker',
    permissionProfile: roleCfg.permissionProfile || agentCfg.permissionProfile || 'workspace-write'
  };
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function policyHash(config) {
  return sha256(stableStringify(config.permissions || {}), 16);
}

export function mcpHash(agentCfg) {
  return sha256(stableStringify(agentCfg?.mcp || {}), 16);
}
