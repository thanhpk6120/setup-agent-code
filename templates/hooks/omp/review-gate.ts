// @orca-managed-pi-extension
// Independent Reviewer (review-gate) extension for OMP (Oh My Pi):
// - tool_call: enforces runtime read-only tool lock when REVIEW_GATE_READONLY=1 or agent === 'advisor-readonly',
//   and tracks edited files until a read-only reviewer subagent runs.
// - agent_end: if non-trivial files were modified without a subsequent read-only review, sends one followUp reminder.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface PiContext {
  agent?: { name?: string };
  ui?: { notify?(message: string, level?: 'info' | 'warning' | 'error'): void };
}
interface PiInstance {
  on(event: string, handler: (event: unknown, ctx?: PiContext) => unknown): void;
  sendMessage?(message: { customType: string; content: string; display?: boolean }, options?: { triggerTurn?: boolean }): void | Promise<void>;
  sendUserMessage?(content: string, options?: { deliverAs?: 'steer' | 'followUp' }): void | Promise<void>;
}

interface ParallelConfig {
  enabled: boolean;
  mode: 'auto' | 'shard' | 'perspective';
  maxWorkers: number;
  minFiles: number;
  minBytes: number;
  synthesis: boolean;
}
interface McpConfig {
  mode: 'readonly' | 'off';
  allowServers: string[];
  denyServers: string[];
  keepAllServers?: boolean;
}
interface ReviewGateConfig {
  enabled: boolean;
  model: string;
  models: string[];
  cooldownMinutes: number;
  parallel: ParallelConfig;
  mcp?: McpConfig;
  sessionPersistence?: string;
  backends?: string[] | null;
  sessionReuse?: Record<string, unknown> | null;
  allowUnenforcedOrca?: boolean;
  maxPartialStopBlocks?: number;
}
interface PendingReview {
  seq: number;
  report: boolean;
  model: string;
  isCli: boolean;
}
interface CooldownEntry {
  blockedUntil: number;
  failedAt: number;
  reason: string;
  detail: string;
}

const DEFAULT_COOLDOWN_MINUTES = 30;
const RESERVED_WORDS = new Set(['on', 'off', 'enable', 'disable', 'status', 'help', 'unlock', 'parallel', 'mcp', 'sessions']);
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/[\]#-]{0,127}$/;
const CROSS_AGENT_PREFIX_RE = /^(?:antigravity(?:-cli)?|agy|claude(?:-code)?|codex(?:-cli)?|opencode|omp|dsh):/i;
const SHELL_TOOLS: Record<string, true> = Object.fromEntries(['bash', 'shell', 'powershell', 'run_command', 'exec_command', 'shell_command'].map((name) => [name, true as const]));
const NODE_BINS: Record<string, true> = Object.fromEntries(['node', 'node.exe'].map((name) => [name, true as const]));
const NODE_ALLOWED_EXEC_FLAGS: Record<string, true> = Object.fromEntries(['--no-warnings', '--no-deprecation', '--experimental-vm-modules'].map((name) => [name, true as const]));
const UNSAFE_CLI_ENV_NAMES = 'NODE_OPTIONS|NODE_EXTRA_CA_CERTS|COMSPEC|PATHEXT|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|XDG_CACHE_HOME|XDG_CONFIG_HOME|TMPDIR|TEMP|TMP|OMP_REVIEW_GATE_CONFIG|REVIEW_GATE_CONFIG|REVIEW_GATE_READONLY|REVIEW_GATE_SKIP|REVIEW_GATE_TIMEOUT_MS|REVIEW_GATE_STALL_TIMEOUT_MS|REVIEW_GATE_PROGRESS_STALL_MS|REVIEW_GATE_TTFT_TIMEOUT_MS|REVIEW_GATE_TOOL_GRACE_MS|REVIEW_GATE_TOOL_LOOP_REPEAT|REVIEW_GATE_TOOL_LOOP_WINDOW_MS|REVIEW_GATE_WARNING_THRESHOLD_PCT|REVIEW_GATE_ATTEMPT_TIMEOUT_MS|REVIEW_GATE_SHARD_ATTEMPT_TIMEOUT_MS|REVIEW_GATE_FALLBACK_RESERVE_RATIO|REVIEW_GATE_FALLBACK_RESERVE_FLOOR_MS|REVIEW_GATE_MAX_BATCHES_PER_RUN|REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS|REVIEW_GATE_SHARD_MAX_CHARS|REVIEW_GATE_OBSERVED_TOK_PER_SEC|REVIEW_GATE_PROMPT_FILE|REVIEW_GATE_PACKET_DIR|REVIEW_GATE_TASK|REVIEW_GATE_CHECKPOINT_DIR|REVIEW_GATE_KEEP_MCP|REVIEW_GATE_MCP|REVIEW_GATE_SESSION_PERSISTENCE|REVIEW_GATE_ARCHIVE_SESSIONS|REVIEW_GATE_KEEP_SESSIONS|REVIEW_GATE_WORKER|REVIEW_GATE_ACP_BIN_[A-Z0-9_]+|REVIEW_GATE_ACP_BROKER_STATE|REVIEW_GATE_ORCA_SESSIONS|ORCA_CLI_COMMAND|ORCA_DEV_REPO_ROOT|PATH';
const UNSAFE_CLI_ENV_RE = new RegExp(`(?<![\\\\/])\\b(?:${UNSAFE_CLI_ENV_NAMES})\\b(?![\\\\/])`, 'i');
const PACKET_DIR_PREFIX = 'omp-review-gate-pkt-';
const DEFAULT_MCP_DENY_SERVERS = ['cloakbrowser', 'agy-powertools_external'];
const canonicalServerKeyOmp = (name: string) => String(name || '').trim().toLowerCase().replace(/[-_]+/g, '-');
const READONLY_MCP_EXACT_TOOLS_BY_SERVER: Record<string, Set<string>> = {
  context7: new Set(['resolve-library-id', 'query-docs']),
  gitnexus: new Set([
    'list_repos', 'query', 'cypher', 'context', 'detect_changes', 'check',
    'impact', 'explain', 'pdg_query', 'route_map', 'tool_map',
    'shape_check', 'api_impact', 'group_list', 'trace'
  ]),
  memorix: new Set([
    'memorix_search', 'memorix_suggest_topic_key', 'memorix_graph_context',
    'memorix_project_context', 'memorix_codegraph_status', 'memorix_context_pack',
    'memorix_search_reasoning', 'memorix_timeline', 'memorix_detail',
    'memorix_session_context'
  ]),
  exa: new Set(['web_search_exa', 'get_code_context_exa']),
  'process-tool': new Set(['proc_search', 'proc_outline', 'proc_slice'])
};
const MEMORIX_KNOWLEDGE_READONLY_ACTIONS = new Set([
  'status', 'claim_list', 'lint', 'workflow_list', 'workflow_select', 'workflow_preview'
]);
const MEMORIX_CONTINUITY_READONLY_ACTIONS = new Set(['show', 'list']);
const MEMORIX_EVIDENCE_READONLY_ACTIONS = new Set(['list', 'get', 'events']);
const MUTATING_MCP_TOKENS = new Set([
  'create', 'write', 'edit', 'update', 'upsert', 'patch', 'delete', 'remove', 'drop', 'destroy',
  'truncate', 'purge', 'clean', 'prune', 'rename', 'move', 'copy', 'assign', 'transition',
  'add', 'append', 'reply', 'post', 'put', 'send', 'publish', 'submit', 'store', 'save',
  'resolve', 'feedback', 'retention', 'handoff', 'transfer', 'sync', 'exec', 'execute', 'run',
  'spawn', 'invoke', 'trigger', 'launch', 'start', 'stop', 'kill', 'cancel', 'restart',
  'click', 'type', 'fill', 'hover', 'drag', 'press', 'upload', 'download', 'navigate',
  'reload', 'solve', 'captcha', 'scrape', 'set', 'clear', 'login', 'eval', 'bash', 'shell',
  'command', 'apply', 'install', 'uninstall', 'enable', 'disable', 'lock', 'unlock', 'manage',
  'grant', 'revoke', 'merge', 'commit', 'push', 'fork', 'branch', 'screenshot', 'pdf',
  'media', 'bulk', 'intercept', 'profile', 'cookies', 'storage'
]);
const READONLY_MCP_TOKENS = new Set([
  'get', 'read', 'list', 'search', 'find', 'fetch', 'lookup', 'inspect',
  'describe', 'show', 'view', 'explain', 'trace', 'status', 'diff', 'history',
  'timeline', 'context', 'detail', 'schema', 'info', 'count', 'grep', 'glob', 'tree',
  'children'
]);
const KNOWN_MCP_PREFIXES = [
  'agy-powertools_external', 'agy_powertools_external', 'agy_powertools-external',
  'agy-powertools-external', 'company-atlassian', 'company_atlassian',
  'cloakbrowser', 'gitnexus', 'context7', 'memorix', 'exa', 'process-tool', 'process_tool'
];
const VALID_PARALLEL_MODES = new Set(['auto', 'shard', 'perspective']);
const DEFAULT_PARALLEL_CONFIG: ParallelConfig = {
  enabled: true,
  mode: 'auto',
  maxWorkers: 3,
  minFiles: 3,
  minBytes: 25_000,
  synthesis: true
};
const DEFAULT_CONFIG: ReviewGateConfig = {
  enabled: true,
  model: 'inherit',
  models: ['inherit'],
  cooldownMinutes: DEFAULT_COOLDOWN_MINUTES,
  parallel: { ...DEFAULT_PARALLEL_CONFIG }
};
const RATE_LIMIT_429_RE = /(?:\b(?:[a-z0-9_]*error|http(?:\/[\d.]+)?(?:[ \t_-]?(?:status|code))?|(?:http[ \t_-]?)?status(?:[ \t_-]?code)?|(?:err(?:or)?[ \t_-]?)?code|err|returned|response|failed(?:[ \t]+with)?)\b(?:\\?["'])?[ \t]*(?:[:=#][ \t]*)?(?:[\(\[][ \t]*)?(?:\\?["'])?429\b|\b429[\]\)]?[ \t]*(?:[:\-][ \t]*)?(?:[\(\[][ \t]*)?(?:too many requests|resource[ \t_-]?exhausted|rate[ \t_-]?limit(?:[a-z0-9_-]*)|(?:insufficient[ \t_-]?)?quota(?:[a-z0-9_-]*)|error)\b|(?:^|[\r\n])[ \t]*\[?429\]?(?:[ \t]*(?:$|[\r\n])|[ \t]*[:\-][ \t]*(?!\d)|[ \t]*\{)|\\?["']429[ \t]*\{|\b429\b[^\r\n]{0,80}\b(?:too many requests|resource[ \t_-]?exhausted|rate[ \t_-]?limit(?:[a-z0-9_-]*)|(?:insufficient[ \t_-]?)?quota(?:[a-z0-9_-]*)|exceeded\b[^\r\n]{0,40}\b(?:quota|rate[ \t_-]?limit))\b|\b(?:too many requests|resource[ \t_-]?exhausted|rate[ \t_-]?limit(?:[a-z0-9_-]*)|insufficient[ \t_-]?quota|quota[ \t_-]?exceeded|exceeded\b[^\r\n]{0,40}\b(?:quota|rate[ \t_-]?limit))\b[^\r\n]{0,40}(?:\([ \t]*429[ \t]*\)|\[[ \t]*429[ \t]*\])|\btoo many requests\b)/i;
const EDIT_TOOLS = new Set(['write', 'edit', 'multiedit', 'patch', 'apply_patch', 'write_file', 'edit_file', 'ast_edit']);
const DOC_ONLY_EXTS = new Set(['.md', '.txt', '.mdx']);
const READONLY_TOOLS = new Set([
  'read', 'find', 'grep', 'glob', 'ast_grep',
  'read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir', 'ls'
]);
const READONLY_AGENT_TYPES = new Set([
  'advisor-readonly', 'reviewer', 'security-reviewer', 'plan-reviewer'
]);
const READONLY_DENY_REASON = '[Review Gate Read-Only] Advisor/Independent Reviewer (CHỈ ĐỌC) chỉ được phép đọc file (`read`/`find`/`grep`/`glob`/`ast_grep`) hoặc gọi MCP tool chỉ đọc (khi được bật); TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, chạy `bash`/`eval`/`ast_edit`, gọi MCP ghi/trình duyệt hay tạo subagent.';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const KNOWN_AGENT_NAMES: Record<string, true> = {
  antigravity: true, claude: true, codex: true, omp: true, dsh: true, opencode: true
};
const AGENT_ALIASES: Record<string, string> = {
  agy: 'antigravity',
  'antigravity-cli': 'antigravity',
  'claude-code': 'claude',
  'codex-cli': 'codex'
};
const MODEL_EFFORT_SUFFIXES: Record<string, true> = {
  low: true, medium: true, high: true, xhigh: true, max: true
};
function normalizeAgentName(raw: string): string {
  const s = String(raw || '').trim().toLowerCase();
  return AGENT_ALIASES[s] || s;
}
function splitModelEffort(rawModel: string, opts: { allowDash?: boolean; allowHash?: boolean } = {}): { model: string; effort: string } {
  const raw = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!raw) return { model: '', effort: '' };
  const seps = [':'];
  if (opts.allowHash !== false) seps.push('#');
  if (opts.allowDash !== false) seps.push('-');
  for (const sep of seps) {
    const m = raw.match(new RegExp(`^(.*?)${sep}(low|medium|high|xhigh|max)$`, 'i'));
    if (!m || !m[1]) continue;
    const effort = m[2].toLowerCase();
    if (MODEL_EFFORT_SUFFIXES[effort]) return { model: m[1], effort };
  }
  return { model: raw, effort: '' };
}
// Keep sync with review-gate-backends.mjs normalizeModelKey (same-agent default: omp).
function normalizeModelKey(rawModel: string, defaultAgent = 'claude', forcedEffort = ''): string {
  const raw = String(rawModel || '').trim();
  if (!raw) return '';
  const normDefault = normalizeAgentName(defaultAgent);
  let agent = normDefault;
  let rest = raw;
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0) {
    const maybePrefix = normalizeAgentName(raw.slice(0, colonIdx));
    const afterColon = raw.slice(colonIdx + 1).trim();
    if (KNOWN_AGENT_NAMES[maybePrefix] && afterColon) {
      agent = maybePrefix;
      rest = afterColon;
    }
  }
  if (rest.toLowerCase() === 'inherit') {
    const inheritedEffort = forcedEffort ? String(forcedEffort).trim().toLowerCase() : '';
    return agent === 'codex' ? `${agent}:inherit` : `${agent}:inherit:${inheritedEffort}`;
  }
  const allowDash = agent === 'claude' || agent === 'antigravity';
  const { model, effort } = splitModelEffort(rest, { allowDash, allowHash: true });
  const base = String(model || rest).trim().toLowerCase();
  const eff = forcedEffort ? String(forcedEffort).trim().toLowerCase() : String(effort || '').trim().toLowerCase();
  return agent === 'codex' ? `${agent}:${base}` : `${agent}:${base}:${eff}`;
}

function getConfigPath(): string {
  if (process.env.OMP_REVIEW_GATE_CONFIG) return process.env.OMP_REVIEW_GATE_CONFIG;
  if (process.env.REVIEW_GATE_CONFIG) return process.env.REVIEW_GATE_CONFIG;
  const siblingAgentCfg = path.join(SELF_DIR, '..', 'agent', 'review-gate.json');
  if (fs.existsSync(siblingAgentCfg)) return siblingAgentCfg;
  const parentCfg = path.join(SELF_DIR, '..', 'review-gate.json');
  if (fs.existsSync(parentCfg)) return parentCfg;
  return path.join(os.homedir(), '.omp', 'agent', 'review-gate.json');
}

function getCooldownPath(): string {
  const override = (process.env.REVIEW_GATE_COOLDOWN_FILE || '').trim();
  if (override) return path.resolve(override);
  const baseDir = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'review-gate')
    : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'review-gate');
  return path.join(baseDir, 'model-cooldown-omp.json');
}

function readActiveCooldowns(now = Date.now()): Record<string, CooldownEntry> {
  const filePath = getCooldownPath();
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const active: Record<string, CooldownEntry> = {};
    for (const [model, rawEntry] of Object.entries(parsed)) {
      if (!rawEntry || typeof rawEntry !== 'object') continue;
      const e = rawEntry as Record<string, unknown>;
      const blockedUntil = Number(e.blockedUntil);
      if (!Number.isFinite(blockedUntil) || blockedUntil <= now) continue;
      active[model] = {
        blockedUntil,
        failedAt: Number.isFinite(Number(e.failedAt)) ? Number(e.failedAt) : now,
        reason: typeof e.reason === 'string' ? e.reason : 'error',
        detail: typeof e.detail === 'string' ? e.detail : ''
      };
    }
    return active;
  } catch {
    return {};
  }
}

const SUCCESS_STATUSES = new Set(['completed', 'complete', 'done', 'finished', 'ok', 'success', 'succeeded']);

function trashFileSafe(filePath: string): void {
  if (!filePath) return;
  try {
    if (!fs.lstatSync(filePath).isFile()) return;
  } catch {
    return;
  }
  if (process.platform === 'win32') {
    try {
      spawnSync('powershell', [
        '-NoProfile', '-NonInteractive', '-Command',
        'Add-Type -AssemblyName Microsoft.VisualBasic; if ($env:REVIEW_GATE_TRASH_FILE) { try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:REVIEW_GATE_TRASH_FILE, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin) } catch {} }'
      ], { encoding: 'utf8', timeout: 5000, env: { ...process.env, REVIEW_GATE_TRASH_FILE: filePath }, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    } catch {}
    return;
  }
  if (process.platform === 'darwin') {
    const trashDir = path.join(os.homedir(), '.Trash');
    try {
      fs.mkdirSync(trashDir, { recursive: true });
      fs.renameSync(filePath, path.join(trashDir, `${path.basename(filePath)}.${Date.now()}`));
    } catch {}
    return;
  }
  for (const [cmd, args] of [['gio', ['trash', filePath]], ['trash-put', [filePath]]] as const) {
    try {
      const r = spawnSync(cmd, [...args], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'ignore', 'ignore'] });
      if (r.status === 0) return;
    } catch {}
  }
  const xdgTrashFiles = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Trash', 'files');
  try {
    fs.mkdirSync(xdgTrashFiles, { recursive: true });
    fs.renameSync(filePath, path.join(xdgTrashFiles, `${path.basename(filePath)}.${Date.now()}`));
  } catch {}
}

function writeCooldownsAtomic(state: Record<string, CooldownEntry>): void {
  const filePath = getCooldownPath();
  let tmpPath = '';
  let renamed = false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const payload = `${JSON.stringify(state, null, 2)}\n`;
    tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        renamed = true;
        return;
      } catch (err: unknown) {
        const code = (err as { code?: string })?.code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY') && attempt < 2) {
          try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15); } catch {}
          continue;
        }
        break;
      }
    }
    if (process.platform === 'win32') {
      try {
        const st = fs.lstatSync(filePath);
        if (st.isFile() && !st.isSymbolicLink()) {
          fs.writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 });
        }
      } catch (err: unknown) {
        if ((err as { code?: string })?.code === 'ENOENT') {
          try {
            fs.writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
          } catch {}
        }
      }
    }
  } catch {
    // Best-effort cache write.
  } finally {
    if (tmpPath && !renamed) {
      try { fs.writeFileSync(tmpPath, '', { encoding: 'utf8', mode: 0o600 }); } catch {}
      trashFileSafe(tmpPath);
    }
  }
}

function markOmpModelCooldown(model: string, cooldownMinutes: number, detail = ''): void {
  const key = String(model || '').trim();
  if (!key || !Number.isFinite(cooldownMinutes) || cooldownMinutes <= 0) return;
  if (!RATE_LIMIT_429_RE.test(String(detail || ''))) return;
  const now = Date.now();
  const state = readActiveCooldowns(now);
  state[key] = {
    blockedUntil: now + Math.round(cooldownMinutes * 60_000),
    failedAt: now,
    reason: 'quota',
    detail: String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 300)
  };
  writeCooldownsAtomic(state);
}

function clearOmpModelCooldown(model: string): void {
  const key = String(model || '').trim();
  if (!key) return;
  const state = readActiveCooldowns();
  if (!(key in state)) return;
  delete state[key];
  writeCooldownsAtomic(state);
}

function selectActiveModels(models: string[], failedInBatch?: Set<string>): { candidates: string[]; allBlocked: boolean } {
  const list = Array.isArray(models) && models.length > 0 ? models : [DEFAULT_CONFIG.model];
  const active = readActiveCooldowns();
  const avail = list.filter((m) => !active[m]);
  if (avail.length > 0) {
    if (failedInBatch && failedInBatch.size > 0) {
      const fresh = avail.filter((m) => !failedInBatch.has(m.toLowerCase()));
      if (fresh.length > 0) return { candidates: fresh, allBlocked: false };
    }
    return { candidates: avail, allBlocked: false };
  }
  const sorted = [...list].sort((a, b) => Number(active[a]?.blockedUntil || 0) - Number(active[b]?.blockedUntil || 0));
  if (failedInBatch && failedInBatch.size > 0) {
    const fresh = sorted.filter((m) => !failedInBatch.has(m.toLowerCase()));
    if (fresh.length > 0) return { candidates: fresh, allBlocked: true };
  }
  return { candidates: sorted, allBlocked: true };
}

function normalizeParallelConfig(raw: unknown): ParallelConfig {
  if (raw === false) return { ...DEFAULT_PARALLEL_CONFIG, enabled: false };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_PARALLEL_CONFIG };
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_PARALLEL_CONFIG.enabled;
  const rawMode = typeof obj.mode === 'string' ? obj.mode.trim().toLowerCase() : '';
  const mode = VALID_PARALLEL_MODES.has(rawMode) ? (rawMode as ParallelConfig['mode']) : DEFAULT_PARALLEL_CONFIG.mode;
  const rawMax = Number(obj.maxWorkers);
  const maxWorkers = Number.isInteger(rawMax) && rawMax >= 1 ? Math.min(5, rawMax) : DEFAULT_PARALLEL_CONFIG.maxWorkers;
  const rawMinFiles = Number(obj.minFiles);
  const minFiles = Number.isInteger(rawMinFiles) && rawMinFiles >= 2 ? Math.min(50, rawMinFiles) : DEFAULT_PARALLEL_CONFIG.minFiles;
  const rawMinBytes = Number(obj.minBytes);
  const minBytes = Number.isFinite(rawMinBytes) && rawMinBytes >= 1000 ? Math.min(500_000, Math.round(rawMinBytes)) : DEFAULT_PARALLEL_CONFIG.minBytes;
  const synthesis = typeof obj.synthesis === 'boolean' ? obj.synthesis : DEFAULT_PARALLEL_CONFIG.synthesis;
  return { enabled, mode, maxWorkers, minFiles, minBytes, synthesis };
}

function normalizeMcpConfig(raw: unknown): McpConfig {
  const normList = (arr: unknown): string[] => {
    if (!Array.isArray(arr)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of arr) {
      if (typeof item !== 'string') continue;
      const v = item.trim().toLowerCase();
      if (!v || !/^[a-z0-9._-]+$/.test(v) || seen.has(v)) continue;
      seen.add(v);
      out.push(v);
    }
    return out;
  };
  let mode: 'readonly' | 'off' = 'readonly';
  let allowServers: string[] = [];
  let denyServers = [...DEFAULT_MCP_DENY_SERVERS];
  if (raw === false) {
    mode = 'off';
  } else if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    if (v === 'off' || v === 'false' || v === 'none' || v === 'disabled' || v === '0') mode = 'off';
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.enabled === false) mode = 'off';
    else if (typeof obj.mode === 'string') {
      const m = obj.mode.trim().toLowerCase();
      if (m === 'off' || m === 'none' || m === 'disabled') mode = 'off';
    }
    allowServers = normList(obj.allowServers);
    if (Array.isArray(obj.denyServers)) denyServers = normList(obj.denyServers);
  }
  const envMcp = String(process.env.REVIEW_GATE_MCP ?? '').trim().toLowerCase();
  if (envMcp === '0' || envMcp === 'false' || envMcp === 'off' || envMcp === 'none' || envMcp === 'disabled') {
    return { mode: 'off', allowServers, denyServers, keepAllServers: false };
  }
  const keepMcp = process.env.REVIEW_GATE_KEEP_MCP === '1' || process.env.REVIEW_GATE_KEEP_MCP === 'true';
  if (keepMcp) return { mode: 'readonly', allowServers: [], denyServers: [], keepAllServers: true };
  if (envMcp === '1' || envMcp === 'true' || envMcp === 'on' || envMcp === 'readonly' || envMcp === 'read-only') {
    mode = 'readonly';
  }
  return { mode, allowServers, denyServers, keepAllServers: false };
}

function parseOmpMcpArgs(rawArgs: unknown): Record<string, unknown> {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs as Record<string, unknown>;
  if (rawArgs !== undefined && rawArgs !== null && typeof rawArgs !== 'string') {
    return { _parseError: true };
  }
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {}
    return { _parseError: true };
  }
  return {};
}

function isConditionalReadOnlyMemorixToolOmp(tool: string, rawArgs: unknown): boolean {
  const args = parseOmpMcpArgs(rawArgs);
  if (args._parseError) return false;
  if (tool === 'memorix_knowledge') {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    return MEMORIX_KNOWLEDGE_READONLY_ACTIONS.has(action);
  }
  if (tool === 'memorix_continuity') {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    return MEMORIX_CONTINUITY_READONLY_ACTIONS.has(action);
  }
  if (tool === 'memorix_evidence') {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    return MEMORIX_EVIDENCE_READONLY_ACTIONS.has(action);
  }
  if (tool === 'memorix_poll') {
    if (args.markInboxRead === true) return false;
    if (String(args.markInboxRead ?? '').trim().toLowerCase() === 'true') return false;
    return true;
  }
  return false;
}

function collectOmpPrefixCandidates(mcpCfg: McpConfig): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const addVar = (s: string) => {
    const v = String(s || '').trim().toLowerCase();
    if (!v || seen.has(v)) return;
    seen.add(v);
    out.push(v);
  };
  for (const k of KNOWN_MCP_PREFIXES) addVar(k);
  for (const list of [mcpCfg.denyServers, mcpCfg.allowServers]) {
    for (const s of list) {
      const low = String(s || '').trim().toLowerCase();
      if (!low) continue;
      addVar(low);
      addVar(low.replace(/-/g, '_'));
      addVar(low.replace(/_/g, '-'));
      addVar(canonicalServerKeyOmp(low));
    }
  }
  out.sort((a, b) => b.length - a.length);
  return out;
}

function isReadOnlyMcpToolOmp(rawToolName: string, mcpCfg: McpConfig, rawArgs: unknown = null): boolean {
  if (mcpCfg.mode === 'off') return false;
  const rawStr = String(rawToolName || '').trim();
  const lower = rawStr.toLowerCase();
  if (!lower) return false;
  let server = '';
  let rawTool = '';
  const prefixes = collectOmpPrefixCandidates(mcpCfg);
  if (lower.startsWith('mcp__')) {
    const rawRest = rawStr.slice(5);
    const sep = rawRest.indexOf('__');
    if (sep > 0) { server = rawRest.slice(0, sep).toLowerCase(); rawTool = rawRest.slice(sep + 2); }
  } else if (lower.startsWith('mcp_')) {
    const rawRest = rawStr.slice(4);
    const lowerRest = rawRest.toLowerCase();
    for (const p of prefixes) {
      if (lowerRest.startsWith(`${p}_`)) {
        server = p;
        rawTool = rawRest.slice(p.length + 1);
        break;
      }
    }
    if (!server) {
      const sep = rawRest.indexOf('_');
      if (sep > 0) { server = rawRest.slice(0, sep).toLowerCase(); rawTool = rawRest.slice(sep + 1); }
    }
  } else if (lower.startsWith('mcp:')) {
    const rawRest = rawStr.slice(4);
    const sep = rawRest.indexOf(':');
    if (sep > 0) { server = rawRest.slice(0, sep).toLowerCase(); rawTool = rawRest.slice(sep + 1); }
  } else if (rawStr.includes(':')) {
    const sep = rawStr.indexOf(':');
    if (sep > 0) { server = rawStr.slice(0, sep).toLowerCase(); rawTool = rawStr.slice(sep + 1); }
  } else {
    for (const p of prefixes) {
      if (lower.startsWith(`${p}_`)) {
        server = p;
        rawTool = rawStr.slice(p.length + 1);
        break;
      }
    }
  }
  const canonServer = canonicalServerKeyOmp(server);
  const tool = rawTool.toLowerCase();
  if (!canonServer || !tool) return false;
  if (!mcpCfg.keepAllServers) {
    if (mcpCfg.denyServers.some((d) => canonicalServerKeyOmp(d) === canonServer)) return false;
    if (mcpCfg.allowServers.length > 0 && !mcpCfg.allowServers.some((a) => canonicalServerKeyOmp(a) === canonServer)) return false;
  }
  if (tool === 'list_resources' || tool === 'read_resource') return true;
  const serverExact = READONLY_MCP_EXACT_TOOLS_BY_SERVER[canonServer];
  if (canonServer === 'process-tool') {
    return Boolean(serverExact && serverExact.has(tool));
  }
  if (canonServer === 'memorix') {
    const memorixTool = tool.startsWith('memorix_') ? tool : `memorix_${tool}`;
    if (serverExact && serverExact.has(memorixTool)) return true;
    if (isConditionalReadOnlyMemorixToolOmp(memorixTool, rawArgs)) return true;
  } else if (serverExact && serverExact.has(tool)) {
    return true;
  }
  const tokens = rawTool.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (tokens.some((t) => MUTATING_MCP_TOKENS.has(t))) return false;
  return tokens.some((t) => READONLY_MCP_TOKENS.has(t));
}

function loadConfig(): ReviewGateConfig {
  try {
    const raw = fs.readFileSync(getConfigPath(), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_CONFIG, models: [...DEFAULT_CONFIG.models], parallel: { ...DEFAULT_PARALLEL_CONFIG }, mcp: normalizeMcpConfig(null) };
    const enabled = typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_CONFIG.enabled;
    const parallel = normalizeParallelConfig(parsed.parallel);
    const mcp = normalizeMcpConfig(parsed.mcp);
    let cooldownMinutes = DEFAULT_COOLDOWN_MINUTES;
    if (parsed.cooldownMinutes !== undefined && parsed.cooldownMinutes !== null && parsed.cooldownMinutes !== '') {
      const n = Number(parsed.cooldownMinutes);
      if (Number.isFinite(n) && n >= 0) cooldownMinutes = Math.min(24 * 60, Math.round(n * 100) / 100);
    }
    const collectValid = (items: unknown[]): string[] => {
      const out: string[] = [];
      const seen = new Set<string>();
      for (const item of items) {
        if (typeof item !== 'string') continue;
        const val = item.trim();
        if (!val || /\s/.test(val)) continue;
        const lower = stripSameAgentPrefixOmp(val).toLowerCase();
        if (RESERVED_WORDS.has(lower)) continue;
        const norm = lower === 'inherit' ? 'inherit' : val;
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
    const sessionPersistence = typeof parsed.sessionPersistence === 'string' ? parsed.sessionPersistence.trim().toLowerCase() : 'none';
    const backends = Array.isArray(parsed.backends) ? parsed.backends.filter((b): b is string => typeof b === 'string') : null;
    const sessionReuse = parsed.sessionReuse && typeof parsed.sessionReuse === 'object' && !Array.isArray(parsed.sessionReuse)
      ? parsed.sessionReuse as Record<string, unknown>
      : null;
    const allowUnenforcedOrca = parsed.allowUnenforcedOrca === true;
    const rawPartialBlocks = parsed.maxPartialStopBlocks;
    const partialNum = rawPartialBlocks === null || rawPartialBlocks === undefined || (typeof rawPartialBlocks === 'string' && rawPartialBlocks.trim() === '')
      ? NaN
      : Number(rawPartialBlocks);
    const maxPartialStopBlocks = Number.isInteger(partialNum) && partialNum >= 0 ? partialNum : 1;
    return { enabled, model: models[0], models, cooldownMinutes, parallel, mcp, sessionPersistence, backends, sessionReuse, allowUnenforcedOrca, maxPartialStopBlocks };
  } catch {
    return { ...DEFAULT_CONFIG, models: [...DEFAULT_CONFIG.models], parallel: { ...DEFAULT_PARALLEL_CONFIG }, mcp: normalizeMcpConfig(null) };
  }
}

function stripSameAgentPrefixOmp(rawModel: string): string {
  return String(rawModel || '').trim().replace(/^omp:/i, '');
}

function getConfigModelsOmp(config: ReviewGateConfig): string[] {
  if (Array.isArray(config.models) && config.models.length > 0) return config.models;
  return config.model ? [config.model] : [DEFAULT_CONFIG.model];
}

function isInheritWithEffortOmp(rawModel: string): boolean {
  const raw = stripSameAgentPrefixOmp(rawModel);
  const { model, effort } = splitModelEffort(raw, { allowDash: false, allowHash: true });
  return model.toLowerCase() === 'inherit' && Boolean(effort);
}
function configRequiresCliReview(config: ReviewGateConfig): boolean {
  if (Array.isArray(config.backends) && config.backends.some((b) => {
    const v = String(b || '').trim().toLowerCase();
    return v === 'acp' || v === 'orca';
  })) return true;
  return getConfigModelsOmp(config).some((m) => isInheritWithEffortOmp(m) || CROSS_AGENT_PREFIX_RE.test(stripSameAgentPrefixOmp(m)));
}

function getCliRunnerPath(): string {
  const installed = path.resolve(SELF_DIR, '..', 'agent', 'hooks', 'review-gate-run.mjs');
  const local = path.resolve(SELF_DIR, 'review-gate-run.mjs');
  return (fs.existsSync(installed) ? installed : local).replace(/\\/g, '/');
}

function formatShellFileArg(filePath: string): string {
  if (/[$`]/.test(filePath)) {
    return process.platform === 'win32'
      ? `'${filePath.replace(/'/g, "''")}'`
      : `'${filePath.replace(/'/g, "'\\''")}'`;
  }
  return `"${filePath.replace(/"/g, '\\"')}"`;
}

function getPacketTempRootOmp(): string {
  const override = (process.env.REVIEW_GATE_PACKET_DIR || '').trim();
  if (override) {
    const dir = path.resolve(override);
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch {}
    return dir;
  }
  const cacheSub = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'omp-review-gate', 'packets')
    : (process.platform !== 'win32'
      ? path.join(os.homedir(), '.cache', 'omp-review-gate', 'packets')
      : path.join(os.tmpdir(), 'omp-review-gate-packets'));
  try {
    fs.mkdirSync(cacheSub, { recursive: true, mode: 0o700 });
    return cacheSub;
  } catch {
    const fallback = path.join(os.tmpdir(), 'omp-review-gate-packets');
    try { fs.mkdirSync(fallback, { recursive: true, mode: 0o700 }); } catch {}
    return fallback;
  }
}

function currentOmpSessionId(event?: unknown, ctx?: PiContext): string {
  const ev = event && typeof event === 'object' ? event as Record<string, unknown> : {};
  const ctxRec = ctx as unknown as Record<string, unknown> | undefined;
  let fromMgr = '';
  try {
    fromMgr = String((ctxRec?.sessionManager as { getSessionId?: () => string } | undefined)?.getSessionId?.() || '').trim();
  } catch {}
  return String(
    fromMgr
    || process.env.PI_SESSION_ID
    || ctxRec?.sessionId
    || (ctxRec?.session as Record<string, unknown> | undefined)?.id
    || ev.sessionId
    || ev.session_id
    || ''
  ).trim();
}

function writeReviewRequestPacket({ cwd = '', files = [], sessionId = '' }: { cwd?: string; files?: string[]; sessionId?: string } = {}): string | null {
  try {
    const root = getPacketTempRootOmp();
    const dir = fs.mkdtempSync(path.join(root, PACKET_DIR_PREFIX));
    try { if (process.platform !== 'win32') fs.chmodSync(dir, 0o700); } catch {}
    const packetPath = path.join(dir, 'packet.json');
    const payload = {
      version: 1,
      createdAt: new Date().toISOString(),
      cwd: cwd || '',
      sessionId: sessionId || '',
      transcriptPath: '',
      files: Array.isArray(files) ? files : [],
      userRequest: '',
      task: '',
      autoCleanup: true
    };
    fs.writeFileSync(packetPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return packetPath;
  } catch {
    return null;
  }
}

function getShellCommandText(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const obj = input as Record<string, unknown>;
  for (const key of ['command', 'CommandLine', 'cmd', 'script', 'Script']) {
    if (typeof obj[key] === 'string' && (obj[key] as string).trim()) return obj[key] as string;
  }
  if (Array.isArray(obj.argv) && obj.argv.length > 0 && obj.argv.every((x) => typeof x === 'string')) {
    return (obj.argv as string[]).join(' ');
  }
  return '';
}

interface ShellToken {
  text: string;
  startsQuoted: boolean;
  hasSubexpr: boolean;
}

function splitShellStatements(raw: string, mode = 'posix', strictQuotes = true): ShellToken[][] {
  const src = String(raw || '');
  if (src.includes('\0')) return [];
  if (strictQuotes && mode !== 'powershell' && /\r(?!\n)/.test(src)) return [];
  const statements: ShellToken[][] = [];
  let tokens: ShellToken[] = [];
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
    if (tokens.length > 0) { statements.push(tokens); tokens = []; }
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (quoteChar) {
      if (quoteChar === "'") {
        if (mode === 'powershell' && ch === "'" && next === "'") { cur += "'"; i += 1; continue; }
      } else if (quoteChar === '"') {
        if (mode !== 'powershell' && ch === '\\' && (next === '\n' || (next === '\r' && src[i + 2] === '\n'))) { i += next === '\r' ? 2 : 1; continue; }
        if (mode === 'powershell' && ch === '`' && (next === '\n' || (next === '\r' && src[i + 2] === '\n'))) { i += next === '\r' ? 2 : 1; continue; }
        if (mode !== 'powershell' && ch === '\\' && (next === '\\' || next === '"' || next === '$' || next === '`')) { cur += next; prevDquoteChar = ''; i += 1; continue; }
        if (mode !== 'posix' && ch === '`' && (next === '`' || next === '"' || next === '$')) { cur += next; prevDquoteChar = ''; i += 1; continue; }
        if (mode === 'powershell' && ch === '"' && next === '"') { cur += '"'; prevDquoteChar = ''; i += 1; continue; }
      }
      if (ch === quoteChar) { quoteChar = ''; prevDquoteChar = ''; prevUnquotedChar = ''; }
      else {
        if (quoteChar === '"' && (ch === '$' || ch === '@') && next === '(') hasSubexpr = true;
        if (quoteChar === '"' && (prevDquoteChar === '$' || prevDquoteChar === '@') && ch === '(') hasSubexpr = true;
        if (quoteChar === '"' && mode !== 'powershell' && ch === '`') hasSubexpr = true;
        if (quoteChar === '"') prevDquoteChar = ch;
        cur += ch;
      }
      continue;
    }
    if (mode !== 'powershell' && ch === '\\' && (next === '\n' || (next === '\r' && src[i + 2] === '\n'))) { i += next === '\r' ? 2 : 1; continue; }
    if (mode === 'powershell' && ch === '`' && (next === '\n' || (next === '\r' && src[i + 2] === '\n'))) { flushToken(); i += next === '\r' ? 2 : 1; continue; }
    if ((prevUnquotedChar === '$' && ch === "'") || (ch === '$' && next === "'") || (prevUnquotedChar === '@' && (ch === "'" || ch === '"')) || (ch === '@' && (next === "'" || next === '"')) || (prevUnquotedChar === '<' && ch === '<') || (ch === '<' && next === '<')) {
      return [];
    }
    if (mode !== 'powershell' && ch === '\\' && next && ['"', "'", '\\', '`', ';', '&', '|', '(', ')', '{', '}', ' ', '\t', '#'].includes(next)) {
      hasToken = true; cur += next; prevUnquotedChar = ''; i += 1; continue;
    }
    if (mode !== 'posix' && ch === '`' && next && ['"', "'", '`', ';', '&', '|', '{', '}', '#', '(', ')', '<', '>', ' ', '\t'].includes(next)) {
      hasToken = true; cur += next; prevUnquotedChar = ''; i += 1; continue;
    }
    if (ch === '"' || ch === "'") { if (!hasToken) startsQuoted = true; hasToken = true; prevUnquotedChar = ''; prevDquoteChar = ''; quoteChar = ch; }
    else if (ch === '#' && !hasToken) { prevUnquotedChar = ''; while (i + 1 < src.length && src[i + 1] !== '\n' && !(mode === 'powershell' && src[i + 1] === '\r')) i += 1; }
    else if (mode === 'powershell' && ch === '<' && next === '#') {
      const endIdx = src.indexOf('#>', i + 2);
      if (endIdx === -1) {
        if (strictQuotes) return [];
        i = src.length;
      } else { flushToken(); i = endIdx + 1; }
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '\n' || (mode === 'powershell' && ch === '\r') || ch === '{' || ch === '}') flushStmt();
    else if (/\s/.test(ch)) flushToken();
    else {
      if (ch === '(' || ((ch === '$' || ch === '@') && next === '(') || ((prevUnquotedChar === '$' || prevUnquotedChar === '@') && ch === '(')) hasSubexpr = true;
      prevUnquotedChar = ch; hasToken = true; cur += ch;
    }
  }
  if (strictQuotes && quoteChar !== '') return [];
  flushStmt();
  return statements;
}

function stripIdentEscapesOmp(text: string): string {
  return String(text || '').replace(/`(?=[A-Za-z0-9_:\\/=.-])|\\(?=[A-Za-z0-9_-])/g, '');
}

function matchesWithUnescapedIdentOmp(text: string, re: RegExp): boolean {
  return re.test(text) || re.test(stripIdentEscapesOmp(text));
}

function parseCliReviewCall(tool: string, input: unknown, config: ReviewGateConfig): { matched: boolean; model: string } {
  if (!SHELL_TOOLS[tool]) return { matched: false, model: '' };
  const cmd = getShellCommandText(input).trim();
  if (!cmd) return { matched: false, model: '' };
  const configured = getConfigModelsOmp(config);
  const allowedKeys = configured.some((m) => stripSameAgentPrefixOmp(m).toLowerCase() === 'inherit')
    ? null
    : new Set(configured.map((m) => normalizeModelKey(m, 'omp')).filter(Boolean));
  let foundModel = '';
  const matchesInStatements = (stmts: ShellToken[][]): boolean => {
    if (stmts.length === 0) return false;
    for (const stmt of stmts) {
      if (stmt.some((tok) => matchesWithUnescapedIdentOmp(tok.text, UNSAFE_CLI_ENV_RE))) continue;
      let idx = 0;
      while (idx < stmt.length && !stmt[idx].startsQuoted && (stmt[idx].text === 'env' || /^REVIEW_GATE_SKIP=(?:1|true|0|false)$/i.test(stmt[idx].text))) idx += 1;
      if (idx >= stmt.length || stmt[idx].text.includes('=')) continue;
      const bin = stmt[idx].text.split(/[/\\]/).pop()!.toLowerCase();
      if (!NODE_BINS[bin] || idx + 1 >= stmt.length) continue;
      let scriptIdx = -1;
      for (let j = idx + 1; j < stmt.length; j++) {
        if (stmt[j].text === '--') break;
        if (stmt[j].text.startsWith('-')) {
          if (NODE_ALLOWED_EXEC_FLAGS[stmt[j].text]) continue;
          break;
        }
        scriptIdx = j;
        break;
      }
      if (scriptIdx === -1) continue;
      if (stmt[scriptIdx].text.split(/[/\\]/).pop()!.toLowerCase() !== 'review-gate-run.mjs') continue;
      let hasRun = false;
      let hasDryRun = false;
      let hasUnknownFlag = false;
      let hasInvalidFlagValue = false;
      let hasModelFlag = false;
      let cliModel = '';
      const rawArgs = stmt.slice(scriptIdx + 1).map((t) => t.text);
      const isKnownRunFlag = (tok: string): boolean => {
        const base = tok.split('=')[0];
        return base === '--run' || base === '--dry-run' || base === '--model' || base === '--cwd' || base === '--files' || base === '--max-inline-chars' || base === '--transcript' || base === '--session' || base === '--session-id' || base === '--task' || base === '--task-file' || base === '--packet' || base === '--full' || base === '--no-cache' || base === '--reset-checkpoint' || base === '--continue' || base === '--no-shard' || base === '--no-precheck' || base === '--';
      };
      const isEscapedFlagTok = (tok: string): boolean => /^(?:\\|`)*-/.test(tok.split('=')[0]) && /[\\`]/.test(tok.split('=')[0]);
      for (let k = 0; k < rawArgs.length; k++) {
        const a = rawArgs[k];
        if (a === '--') break;
        if (a === '--run') hasRun = true;
        else if (a === '--dry-run') hasDryRun = true;
        else if (a === '--full' || a === '--no-cache' || a === '--reset-checkpoint' || a === '--continue' || a === '--no-shard' || a === '--no-precheck') continue;
        else if (a.startsWith('--model=')) { hasModelFlag = true; cliModel = a.slice('--model='.length).trim(); }
        else if (a === '--model') {
          hasModelFlag = true;
          const nextA = k + 1 < rawArgs.length ? rawArgs[k + 1] : '';
          cliModel = nextA && !isKnownRunFlag(nextA) && !isEscapedFlagTok(nextA) ? rawArgs[++k].trim() : '';
        } else if (a === '--packet' || a === '--task-file') {
          const nextA = k + 1 < rawArgs.length ? rawArgs[k + 1] : '';
          if (nextA && !isKnownRunFlag(nextA) && !isEscapedFlagTok(nextA) && nextA.trim()) k += 1;
          else hasInvalidFlagValue = true;
        } else if (a.startsWith('--packet=') || a.startsWith('--task-file=')) {
          const eqIdx = a.indexOf('=');
          if (!a.slice(eqIdx + 1).trim()) hasInvalidFlagValue = true;
        } else if (a === '--cwd' || a === '--transcript' || a === '--session' || a === '--session-id' || a === '--task' || a === '--max-inline-chars') {
          const nextA = k + 1 < rawArgs.length ? rawArgs[k + 1] : '';
          if (nextA && !isKnownRunFlag(nextA) && !isEscapedFlagTok(nextA)) k += 1;
        } else if (a.startsWith('--cwd=') || a.startsWith('--transcript=') || a.startsWith('--session=') || a.startsWith('--session-id=') || a.startsWith('--task=') || a.startsWith('--max-inline-chars=')) continue;
        else if (a === '--files') {
          while (k + 1 < rawArgs.length && !isKnownRunFlag(rawArgs[k + 1]) && !/^(?:\\|`)*-/.test(rawArgs[k + 1])) k += 1;
        } else if (/^(?:\\|`)*-/.test(a)) hasUnknownFlag = true;
      }
      const modelOk = !hasModelFlag || (SAFE_MODEL_RE.test(cliModel) && (!allowedKeys || allowedKeys.has(normalizeModelKey(cliModel, 'omp'))));
      if (hasRun && !hasDryRun && !hasUnknownFlag && !hasInvalidFlagValue && modelOk) {
        foundModel = cliModel ? canonicalOmpModelForConfig(cliModel, config) : '';
        return true;
      }
    }
    return false;
  };
  const matched = ['posix', 'powershell'].every((mode) => matchesInStatements(splitShellStatements(cmd, mode, true)));
  return { matched, model: matched ? foundModel : '' };
}

function canonicalOmpModelForConfig(rawModel: string, config: ReviewGateConfig): string {
  const raw = String(rawModel || '').trim();
  if (!raw) return '';
  if (stripSameAgentPrefixOmp(raw).toLowerCase() === 'inherit') return 'inherit';
  const list = getConfigModelsOmp(config);
  const targetKey = normalizeModelKey(raw, 'omp');
  const match = list.find((m) => normalizeModelKey(m, 'omp') === targetKey);
  return match || raw;
}

function resolveOmpTaskModel(input: unknown, config: ReviewGateConfig): string {
  if (!input || typeof input !== 'object') return 'inherit';
  const obj = input as Record<string, unknown>;
  let raw = '';
  if (Array.isArray(obj.tasks) && obj.tasks.length > 0) {
    const first = obj.tasks[0] as Record<string, unknown> | null;
    if (first && typeof first === 'object' && typeof first.model === 'string') {
      raw = first.model.trim();
    }
  }
  if (!raw && typeof obj.model === 'string') {
    raw = obj.model.trim();
  }
  if (!raw) return 'inherit';
  if (stripSameAgentPrefixOmp(raw).toLowerCase() === 'inherit') return 'inherit';
  return canonicalOmpModelForConfig(raw, config);
}

const SKIP_BODY_STATUSES = new Set(['timeout', 'timed_out', 'stalled', 'partial']);

function collectStructuredErrorParts(src: unknown, parts: string[], seen = new Set<unknown>()): void {
  if (!src || typeof src !== 'object' || seen.has(src)) return;
  seen.add(src);
  if (Array.isArray(src)) {
    for (const item of src) {
      if (typeof item === 'string' && item.trim()) parts.push(item.trim());
      else if (item && typeof item === 'object') collectStructuredErrorParts(item, parts, seen);
    }
    return;
  }
  const o = src as Record<string, unknown>;
  for (const key of ['status', 'statusCode', 'status_code', 'httpStatus', 'http_status', 'code', 'errorCode', 'error_code']) {
    const val = o[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      parts.push(`status ${val}`);
    } else if (typeof val === 'string' && val.trim()) {
      parts.push(`${key}: ${val.trim()}`);
    }
  }
  for (const key of ['message', 'stderr', 'responseBody']) {
    const val = o[key];
    if (typeof val === 'string' && val.trim()) parts.push(val.trim());
  }
  for (const key of ['data', 'error', 'cause', 'lastError', 'errors', 'response']) {
    const nested = o[key];
    if (typeof nested === 'string' && nested.trim()) parts.push(nested.trim());
    else if (nested && typeof nested === 'object') collectStructuredErrorParts(nested, parts, seen);
  }
}

function extractErrorDetail(obj: Record<string, unknown>, statusStr = ''): string {
  const parts: string[] = [];
  const err = obj.error;
  if (typeof err === 'string' && err.trim()) parts.push(err.trim());
  else if (err && typeof err === 'object') collectStructuredErrorParts(err, parts);
  for (const key of ['statusCode', 'status_code', 'httpStatus', 'http_status', 'code', 'errorCode', 'error_code']) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) parts.push(`status ${val}`);
    else if (typeof val === 'string' && val.trim()) parts.push(`${key}: ${val.trim()}`);
  }
  if (typeof obj.stderr === 'string' && obj.stderr.trim()) parts.push(obj.stderr.trim());
  if (parts.length === 0 && !SKIP_BODY_STATUSES.has(statusStr)) {
    const body = extractReviewResultText(obj);
    if (body) parts.push(body);
  }
  return parts.join('\n').trim();
}

function isReadOnlyTaskCall(input: unknown, config: ReviewGateConfig): boolean {
  if (!input || typeof input !== 'object') return false;
  const obj = input as Record<string, unknown>;
  const list = Array.isArray(config.models) && config.models.length > 0 ? config.models : [config.model];
  const hasInherit = list.some((m) => stripSameAgentPrefixOmp(m).toLowerCase() === 'inherit');
  const allowedKeys = hasInherit ? null : new Set(list.map((m) => normalizeModelKey(m, 'omp')).filter(Boolean));
  const directKind = String(obj.agent || obj.subagent_type || obj.agent_type || obj.type || '').trim().toLowerCase();
  const parentModel = String(obj.model || '').trim();
  if (Array.isArray(obj.tasks)) {
    if (obj.tasks.length === 0) return false;
    return obj.tasks.every((item) => {
      if (!item || typeof item !== 'object') return false;
      const t = item as Record<string, unknown>;
      const kind = String(t.agent || t.subagent_type || t.agent_type || t.type || directKind || '').trim().toLowerCase();
      if (!READONLY_AGENT_TYPES.has(kind)) return false;
      if (!allowedKeys) return true;
      const itemModel = String(t.model || parentModel || '').trim();
      return allowedKeys.has(normalizeModelKey(itemModel, 'omp'));
    });
  }
  if (directKind) {
    if (!READONLY_AGENT_TYPES.has(directKind)) return false;
    if (!allowedKeys) return true;
    return allowedKeys.has(normalizeModelKey(parentModel, 'omp'));
  }
  return false;
}

function extractEditedPath(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const obj = input as Record<string, unknown>;
  return String(obj.file_path || obj.filePath || obj.path || obj.Path || obj.file || '');
}

function isIndependentReviewerTask(input: unknown): boolean {
  if (!input || typeof input !== 'object') return false;
  const obj = input as Record<string, unknown>;
  const directKind = String(obj.agent || obj.subagent_type || obj.agent_type || obj.type || '').trim().toLowerCase();
  if (directKind === 'advisor-readonly' || directKind === 'reviewer' || directKind === 'security-reviewer' || directKind === 'plan-reviewer') {
    return true;
  }
  if (Array.isArray(obj.tasks) && obj.tasks.length > 0) {
    return obj.tasks.some((item) => isIndependentReviewerTask(item));
  }
  const desc = `${String(obj.description || '')}\n${String(obj.prompt || '')}`;
  return /\b(?:independent reviewer|review-gate|advisor-readonly|ok\s*—\s*no issues)\b/i.test(desc);
}

function extractReviewResultText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    const joined = raw.map((item) => extractReviewResultText(item)).filter((s) => s.trim()).join('\n');
    return joined;
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    for (const val of [obj.content, obj.output, obj.result, obj.text, obj.stdout]) {
      if (val !== undefined) {
        const txt = extractReviewResultText(val);
        if (txt.trim()) return txt;
      }
    }
  }
  return '';
}

function formatReviewSummaryMessage(rawText: string): { message: string; hasIssues: boolean } | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const isOk = /^`?OK\s*(?:—|--|-)\s*no issues`?[.!]?$/i.test(trimmed);
  if (isOk) {
    return { message: '🔍 [Review Gate] OK — no issues', hasIssues: false };
  }
  const clipped = trimmed.length > 6000 ? `${trimmed.slice(0, 6000)}\n... [truncated]` : trimmed;
  return { message: `🔍 [Review Gate] Kết quả review:\n${clipped}`, hasIssues: true };
}

function parseOmpPartialCoverage(text: string): { reviewed: number; total: number; deferred: string[]; line: string } | null {
  const m = String(text || '').match(/\bPARTIAL\s*[—–-]\s*reviewed\s+(\d+)\/(\d+);\s*deferred:\s*([^\n]*)/i);
  if (!m) return null;
  const deferred = m[3].split(',').map((s) => s.trim()).filter(Boolean);
  return { reviewed: Number(m[1]), total: Number(m[2]), deferred, line: m[0].trim() };
}

function ompPartialStopLimit(cfg: ReviewGateConfig): number {
  const envRaw = process.env.REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS;
  const envLimit = envRaw === null || envRaw === undefined || String(envRaw).trim() === '' ? NaN : Number(envRaw);
  if (Number.isInteger(envLimit) && envLimit >= 0) return envLimit;
  const cfgRaw = cfg.maxPartialStopBlocks;
  const cfgLimit = cfgRaw === null || cfgRaw === undefined || (typeof cfgRaw === 'string' && String(cfgRaw).trim() === '') ? NaN : Number(cfgRaw);
  return Number.isInteger(cfgLimit) && cfgLimit >= 0 ? cfgLimit : 1;
}

function formatOmpPartialGuidance(cov: { reviewed: number; total: number; deferred: string[] }, incomplete = false): string {
  const deferredText = cov.deferred.join(', ') || 'unknown';
  const line = `reviewed ${cov.reviewed}/${cov.total} files; deferred: ${deferredText}`;
  if (incomplete) {
    return `[Review Gate] INCOMPLETE — ${line}. Review chưa phủ hết toàn bộ file thay đổi; main agent PHẢI báo rõ cho người dùng phần chưa được review (không được tuyên bố đã review xong toàn bộ).`;
  }
  return `[Review Gate] Review chưa phủ hết file thay đổi (PARTIAL — ${line}). Bạn PHẢI chạy review bổ sung cho các file deferred (${deferredText}) rồi mới dừng; KHÔNG được coi PARTIAL là \`OK — no issues\`.`;
}

// agent_end must stay synchronous for OMP, so read the ledger state file directly instead of importing
// memorix-recall.mjs (mirrors hasOpenMechanicalLedger: session key hash, cap 3, review_pass excluded).
function ledgerReviewDecisionSync(sessionId: string): 'yield' | 'proceed' {
  if (process.env.MEMORIX_LEDGER_ENABLED === '0') return 'proceed';
  const sid = String(sessionId || '').trim();
  if (!sid) return 'proceed';
  try {
    const dataDir = process.env.MEMORIX_DATA_DIR
      ? path.resolve(process.env.MEMORIX_DATA_DIR)
      : path.join(os.homedir(), '.memorix', 'data');
    const stateFile = path.join(
      dataDir,
      '.compaction-checkpoints',
      `sess-${crypto.createHash('sha1').update(`omp:${sid}`).digest('hex').slice(0, 16)}.json`
    );
    const rec = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!rec || !Array.isArray(rec.ledger)) return 'proceed';
    const count = Number(rec.stopBlockState?.count || 0);
    const openMechanical = rec.ledger.some((it: Record<string, unknown>) => it
      && it.status === 'open'
      && (String((it.verify as Record<string, unknown> | undefined)?.kind || 'manual_ack')) !== 'review_pass');
    if (openMechanical && count > 0 && count <= 3) return 'yield';
    if (rec.reviewBypass === true) {
      // Consume under the same wx lock used by memorix-gate and re-read inside it, so a concurrent
      // ledger write is merged rather than overwritten by this stale copy.
      const lockFile = `${stateFile}.lock`;
      let fd: number | null = null;
      try {
        for (let attempt = 0; attempt < 40; attempt++) {
          try {
            fd = fs.openSync(lockFile, 'wx', 0o600);
            break;
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') break;
            try {
              const st = fs.lstatSync(lockFile);
              if (Date.now() - st.mtimeMs > 3000) { try { fs.unlinkSync(lockFile); } catch {} continue; }
            } catch {}
            try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); } catch {}
          }
        }
        if (fd !== null) {
          const fresh = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
          if (fresh && fresh.reviewBypass === true) {
            fresh.reviewBypass = false;
            const tmpFile = `${stateFile}.${process.pid}.tmp`;
            fs.writeFileSync(tmpFile, JSON.stringify(fresh, null, 2), 'utf8');
            fs.renameSync(tmpFile, stateFile);
          }
        }
      } catch {
        // Lock contention: leave the flag in place; review still proceeds (worst case one extra review later).
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch {}
          try { fs.unlinkSync(lockFile); } catch {}
        }
      }
    }
    return 'proceed';
  } catch {
    return 'proceed';
  }
}

export default function (pi: PiInstance) {
  let editedFiles = new Set<string>();
  let unknownEdit = false;
  let blockedOnce = false;
  let pendingFindings = false;
  let pendingPartial: { reviewed: number; total: number; deferred: string[]; line: string } | null = null;
  let partialStopCount = 0;
  let partialStopSignature = '';
  let editSeq = 0;
  let fallbackRetries = 0;
  const pendingReviewById = new Map<string, PendingReview>();
  const pendingAnonymousReviewSeqs: PendingReview[] = [];
  const failedReviewSeqs = new Set<number>();
  const batchFindingsSeqs = new Set<number>();
  const batchPartialSeqs = new Map<number, { reviewed: number; total: number; deferred: string[]; line: string }>();
  const retriedBatchSeqs = new Set<number>();
  const failedModelsInBatch = new Set<string>();

  const resetDirty = (clearSession = false) => {
    editedFiles = new Set<string>();
    unknownEdit = false;
    blockedOnce = false;
    fallbackRetries = 0;
    failedReviewSeqs.clear();
    batchFindingsSeqs.clear();
    batchPartialSeqs.clear();
    retriedBatchSeqs.clear();
    failedModelsInBatch.clear();
    if (clearSession) {
      pendingFindings = false;
      pendingPartial = null;
      partialStopCount = 0;
      partialStopSignature = '';
      editSeq = 0;
      pendingReviewById.clear();
      pendingAnonymousReviewSeqs.length = 0;
    }
  };

  pi.on('session_start', () => {
    resetDirty(true);
  });

  pi.on('tool_call', (event: unknown, ctx?: PiContext) => {
    if (!event || typeof event !== 'object') return;
    const obj = event as Record<string, unknown>;
    const tool = String(obj.toolName || obj.name || '').trim().toLowerCase();
    if (!tool) return;

    const envReadOnly = process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true';
    const activeAgent = String(ctx?.agent?.name || obj.agent || '').trim().toLowerCase();
    if (envReadOnly || activeAgent === 'advisor-readonly') {
      if (READONLY_TOOLS.has(tool)) return;
      const mcpCfg = normalizeMcpConfig(loadConfig().mcp);
      if (isReadOnlyMcpToolOmp(String(obj.toolName || obj.name || ''), mcpCfg, obj.input ?? obj.args ?? null)) return;
      return { block: true, reason: READONLY_DENY_REASON };
    }

    const cfg = loadConfig();
    if (tool === 'task' && isReadOnlyTaskCall(obj.input, cfg)) {
      const callId = String(obj.toolCallId || obj.callId || obj.id || '').trim();
      const shouldReport = isIndependentReviewerTask(obj.input);
      const taskModel = resolveOmpTaskModel(obj.input, cfg);
      if (callId) pendingReviewById.set(callId, { seq: editSeq, report: shouldReport, model: taskModel, isCli: false });
      else pendingAnonymousReviewSeqs.push({ seq: editSeq, report: shouldReport, model: taskModel, isCli: false });
      return;
    }
    const cliCall = parseCliReviewCall(tool, obj.input ?? obj.args ?? obj, cfg);
    if (cliCall.matched) {
      const callId = String(obj.toolCallId || obj.callId || obj.id || '').trim();
      const cliModel = cliCall.model || getConfigModelsOmp(cfg)[0] || 'inherit';
      const rec: PendingReview = { seq: editSeq, report: true, model: cliModel, isCli: true };
      if (callId) pendingReviewById.set(callId, rec);
      else pendingAnonymousReviewSeqs.push(rec);
      return;
    }

    if (EDIT_TOOLS.has(tool)) {
      editSeq += 1;
      blockedOnce = false;
      pendingFindings = false;
      pendingPartial = null;
      partialStopCount = 0;
      partialStopSignature = '';
      fallbackRetries = 0;
      failedReviewSeqs.clear();
      batchFindingsSeqs.clear();
      batchPartialSeqs.clear();
      retriedBatchSeqs.clear();
      failedModelsInBatch.clear();
      const p = extractEditedPath(obj.input);
      if (p) editedFiles.add(p);
      else unknownEdit = true;
    }
  });

  pi.on('tool_result', (event: unknown, ctx?: PiContext) => {
    if (!event || typeof event !== 'object') return;
    const obj = event as Record<string, unknown>;
    const envReadOnly = process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true';
    const activeAgent = String(ctx?.agent?.name || obj.agent || '').trim().toLowerCase();
    if (envReadOnly || activeAgent === 'advisor-readonly') return;
    const tool = String(obj.toolName || obj.name || '').trim().toLowerCase();
    const callId = String(obj.toolCallId || obj.callId || obj.id || '').trim();
    let recorded: PendingReview | undefined;
    if (callId && pendingReviewById.has(callId)) {
      recorded = pendingReviewById.get(callId);
      pendingReviewById.delete(callId);
    } else if ((!callId || pendingReviewById.size === 0) && (!tool || tool === 'task' || SHELL_TOOLS[tool]) && pendingAnonymousReviewSeqs.length > 0) {
      recorded = pendingAnonymousReviewSeqs.shift();
    }
    if (recorded === undefined) return;
    const statusStr = String(obj.status || '').trim().toLowerCase();
    const userCancelled = statusStr === 'cancelled' || statusStr === 'aborted';
    const statusFailed = Boolean(statusStr && !SUCCESS_STATUSES.has(statusStr));
    const metadata = obj.metadata && typeof obj.metadata === 'object' ? obj.metadata as Record<string, unknown> : {};
    const details = obj.details && typeof obj.details === 'object' ? obj.details as Record<string, unknown> : {};
    const exitCode = obj.exitCode ?? obj.exit_code ?? metadata.exitCode ?? metadata.exit ?? details.exitCode;
    const cliExitFailed = recorded.isCli && Number.isInteger(exitCode) && exitCode !== 0;
    const failed = obj.isError === true
      || obj.error != null
      || obj.ok === false
      || statusFailed
      || userCancelled
      || cliExitFailed;
    const hasSiblingPending = [...pendingReviewById.values()].some((p) => p.seq === recorded!.seq)
      || pendingAnonymousReviewSeqs.some((p) => p.seq === recorded!.seq);
    if (!failed) {
      const rawReviewOutText = extractReviewResultText(obj);
      const reviewOutText = recorded.isCli
        ? rawReviewOutText.split(/\r?\n/).filter((line) => !line.trimStart().startsWith('[Review Gate]')).join('\n')
        : rawReviewOutText;
      if (recorded.seq === editSeq && /\[(?:Critical|High|Medium)\]/i.test(reviewOutText)) {
        batchFindingsSeqs.add(recorded.seq);
      }
      const partialCoverage = parseOmpPartialCoverage(reviewOutText);
      if (recorded.seq === editSeq && partialCoverage) {
        batchPartialSeqs.set(recorded.seq, partialCoverage);
      }
      if (recorded.seq === editSeq && !hasSiblingPending) {
        if (!failedReviewSeqs.has(recorded.seq)) {
          const hasPendingEdits = editedFiles.size > 0 || unknownEdit;
          const hadBatchFindings = batchFindingsSeqs.has(recorded.seq);
          const batchPartial = batchPartialSeqs.get(recorded.seq) || null;
          if (recorded.model) clearOmpModelCooldown(canonicalOmpModelForConfig(recorded.model, loadConfig()));
          resetDirty();
          if (hasPendingEdits) {
            pendingFindings = hadBatchFindings;
            pendingPartial = hadBatchFindings ? null : batchPartial;
            if (!pendingPartial) {
              partialStopCount = 0;
              partialStopSignature = '';
            }
          } else if (recorded.report) {
            pendingFindings = hadBatchFindings;
            pendingPartial = hadBatchFindings ? null : batchPartial;
            if (!pendingPartial) {
              partialStopCount = 0;
              partialStopSignature = '';
            }
          }
        } else {
          // Batch finished with at least one sibling failure: preserve cooldown & dirty files for retry
          failedReviewSeqs.delete(recorded.seq);
          batchFindingsSeqs.delete(recorded.seq);
          batchPartialSeqs.delete(recorded.seq);
          retriedBatchSeqs.delete(recorded.seq);
        }
      }
    } else {
      const hasPendingEdits = editedFiles.size > 0 || unknownEdit;
      const isCurrentBatch = recorded.seq === editSeq && hasPendingEdits;
      if (isCurrentBatch) {
        failedReviewSeqs.add(recorded.seq);
      }
      if (!userCancelled) {
        const cfg = loadConfig();
        if (!recorded.isCli && recorded.model) {
          const recordedModelKey = canonicalOmpModelForConfig(recorded.model, cfg);
          if (isCurrentBatch) failedModelsInBatch.add(recordedModelKey.toLowerCase());
          const errDetail = extractErrorDetail(obj, statusStr);
          if (cfg.cooldownMinutes > 0) markOmpModelCooldown(recordedModelKey, cfg.cooldownMinutes, errDetail);
        }
        const maxRetries = Math.max(1, getConfigModelsOmp(cfg).length - 1);
        if (isCurrentBatch && blockedOnce && !retriedBatchSeqs.has(recorded.seq) && fallbackRetries < maxRetries) {
          retriedBatchSeqs.add(recorded.seq);
          fallbackRetries += 1;
          blockedOnce = false;
          pendingFindings = false;
        }
      }
      if (!hasSiblingPending) {
        failedReviewSeqs.delete(recorded.seq);
        batchFindingsSeqs.delete(recorded.seq);
        batchPartialSeqs.delete(recorded.seq);
        retriedBatchSeqs.delete(recorded.seq);
      }
    }
    if (!failed && recorded.report) {
      const formatted = formatReviewSummaryMessage(extractReviewResultText(obj));
      if (formatted) {
        if (typeof pi.sendMessage === 'function') {
          void Promise.resolve()
            .then(() => pi.sendMessage!({ customType: 'review-gate', content: formatted.message, display: true }, { triggerTurn: false }))
            .catch(() => {
              try { ctx?.ui?.notify?.(formatted.message, formatted.hasIssues ? 'warning' : 'info'); } catch {}
            });
        } else {
          try { ctx?.ui?.notify?.(formatted.message, formatted.hasIssues ? 'warning' : 'info'); } catch {}
        }
      }
    }
  });

  pi.on('agent_end', (event: unknown, ctx?: PiContext) => {
    const hostSessionId = currentOmpSessionId(event, ctx);
    if (process.env.REVIEW_GATE_SKIP === '1' || process.env.REVIEW_GATE_SKIP === 'true') return;
    const envReadOnly = process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true';
    const activeAgent = String(ctx?.agent?.name || (event && typeof event === 'object' ? (event as Record<string, unknown>).agent : '') || '').trim().toLowerCase();
    if (envReadOnly || activeAgent === 'advisor-readonly') return;
    if (event && typeof event === 'object' && (event as Record<string, unknown>).willContinue === true) return;
    // Yield to Memorix commitment-ledger enforcement: do not spend a reviewer run while mechanical ledger items are still open.
    if (hostSessionId && ledgerReviewDecisionSync(hostSessionId) === 'yield') return;
    if (pendingFindings && editedFiles.size === 0 && !unknownEdit) {
      pendingFindings = false;
      const cfg = loadConfig();
      if (cfg.enabled && typeof pi.sendUserMessage === 'function') {
        return pi.sendUserMessage(
          '[Review Gate] Kết quả review độc lập gần nhất vẫn còn lỗi/vấn đề (`[Critical]`/`[High]`/`[Medium]`) chưa được xử lý. Bạn PHẢI tự sửa NGAY toàn bộ các lỗi hợp lệ TRONG CÙNG LƯỢT với bản tóm tắt kết quả (TUYỆT ĐỐI KHÔNG dừng lại hỏi xác nhận như "vá đi?" hay "tiếp tục không?"), kiểm chứng rồi chạy review xác nhận lại cho tới khi sạch lỗi. Ở câu trả lời kết luận cuối cùng, PHẢI giữ trọng tâm trả lời đúng yêu cầu của phiên chính, chỉ nhắc ngắn gọn (1–3 ý) các vấn đề đã phát hiện và sửa qua các vòng Review Gate.',
          { deliverAs: 'followUp' }
        );
      }
      return;
    }
    if (!pendingFindings && pendingPartial && editedFiles.size === 0 && !unknownEdit) {
      const cfg = loadConfig();
      const partialCov = pendingPartial;
      if (!cfg.enabled) {
        pendingPartial = null;
        return;
      }
      if (partialStopSignature !== partialCov.line) {
        partialStopSignature = partialCov.line;
      }
      const limit = ompPartialStopLimit(cfg);
      if (partialStopCount < limit) {
        partialStopCount += 1;
        if (typeof pi.sendUserMessage === 'function') {
          return pi.sendUserMessage(formatOmpPartialGuidance(partialCov, false), { deliverAs: 'followUp' });
        }
        return;
      }
      pendingPartial = null;
      const incompleteMsg = formatOmpPartialGuidance(partialCov, true);
      try {
        if (typeof pi.sendMessage === 'function') {
          void Promise.resolve()
            .then(() => pi.sendMessage!({ customType: 'review-gate', content: incompleteMsg, display: true }, { triggerTurn: false }))
            .catch(() => {
              try { ctx?.ui?.notify?.(incompleteMsg, 'warning'); } catch {}
            });
        } else {
          ctx?.ui?.notify?.(incompleteMsg, 'warning');
        }
      } catch {}
      return;
    }
    if (editedFiles.size === 0 && !unknownEdit) return;

    const config = loadConfig();
    if (!config.enabled) {
      resetDirty();
      return;
    }

    const files = [...editedFiles];
    if (!unknownEdit && files.length === 1 && DOC_ONLY_EXTS.has(path.extname(files[0]).toLowerCase())) {
      resetDirty();
      return;
    }

    if (blockedOnce) {
      resetDirty();
      return;
    }
    blockedOnce = true;

    const targetHint = files.length ? ` (${files.map((f) => path.basename(f)).join(', ')})` : '';
    const plan = selectActiveModels(config.models, failedModelsInBatch);
    const activePrimary = plan.candidates[0] || config.model;
    const fallbackNote = plan.candidates.length > 1
      ? ` (fallback: ${plan.candidates.slice(1).map((m) => `\`${m}\``).join(' → ')})`
      : '';
    const modelHint = activePrimary === 'inherit'
      ? `model mặc định (\`inherit\`)${fallbackNote}`
      : `model \`${activePrimary}\`${fallbackNote}`;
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
    let parallelHint = '';
    if (effParallelEnabled && effMaxWorkers >= 2 && files.length >= effMinFiles) {
      if (effParallelMode === 'perspective') {
        const pw = Math.min(effMaxWorkers, 3);
        const angles = pw >= 3 ? 'Correctness & Spec, Security & Integration, Reliability & Edge Cases' : 'Correctness & Spec, Security & Integration';
        parallelHint = ` (chế độ song song perspective đang bật: hãy gọi \`task\` với mảng song song ${pw} subagents \`advisor-readonly\` theo các góc nhìn chuyên biệt [${angles}], rồi tổng hợp và loại trùng trước khi kết luận; dùng \`/advisor parallel off\` để tắt)`;
      } else {
        const sw = Math.min(effMaxWorkers, files.length);
        if (sw >= 2) {
          parallelHint = ` (chế độ song song đang bật: hãy gọi \`task\` với mảng song song ${sw} subagents \`advisor-readonly\` chia theo nhóm file/module, rồi đối chiếu cross-module trước khi kết luận; dùng \`/advisor parallel off\` để tắt)`;
        }
      }
    }
    if (configRequiresCliReview(config)) {
      const runnerPath = getCliRunnerPath();
      const fileArgs = files.map((f) => formatShellFileArg(f)).join(' ');
      const packetPath = writeReviewRequestPacket({ cwd: process.cwd(), files, sessionId: hostSessionId });
      const sessionHint = (!packetPath && hostSessionId) ? ` --session ${formatShellFileArg(hostSessionId)}` : '';
      const cliHint = packetPath
        ? `node "${runnerPath}" --run --packet ${formatShellFileArg(packetPath.replace(/\\/g, '/'))}`
        : (fileArgs
          ? `node "${runnerPath}" --run --files ${fileArgs}${sessionHint}`
          : `node "${runnerPath}" --run${sessionHint}`);
      if (typeof pi.sendUserMessage === 'function') {
        return pi.sendUserMessage(
          [
            `[Review Gate] Bạn vừa sửa file${targetHint} nhưng chưa có review độc lập.`,
            `Hãy chạy review độc lập chế độ CHỈ ĐỌC (ACP → Orca → CLI) bằng đúng model ${modelHint} qua \`bash\` với lệnh \`${cliHint}\` (chạy đúng nguyên văn lệnh trên, không tự thêm flag ngoài; timeout 30 phút; dùng \`/advisor\` để đổi model hoặc tắt/bật) để review thật kỹ và chuẩn:`,
            '1) Runner tự chạy reviewer ở chế độ chỉ đọc (`read`/`find`/`grep`/`glob`/`ast_grep`), tự soi `git diff` và đọc không giới hạn file liên quan — TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, KHÔNG chạy test suite, KHÔNG gọi MCP ghi;',
            '2) Nếu ổn và đáp ứng đúng yêu cầu thì trả `OK — no issues`; nếu có lỗi/rủi ro/lệch yêu cầu thì liệt kê ĐẦY ĐỦ (không giới hạn số dòng) kèm mức `[Critical]`/`[High]`/`[Medium]`, `file:line`, nguyên nhân và hướng sửa;',
            '3) Chỉ agent chính mới sửa lại file nếu có lỗi thật — PHẢI tự sửa NGAY toàn bộ các lỗi hợp lệ, kiểm chứng và chạy review lại cho tới khi sạch lỗi trước khi dừng (TUYỆT ĐỐI KHÔNG dừng lại giữa chừng để hỏi người dùng xác nhận như "vá đi?" hay chờ lệnh tiếp, trừ khi gặp thao tác phá hủy hoặc ngoài workspace);',
            '4) Ngay sau khi có kết quả review, agent chính PHẢI hiển thị cho người dùng bằng ngôn ngữ tự nhiên TRONG CÙNG LƯỢT với lệnh gọi tool sửa file đầu tiên (không xuất text trần rồi kết thúc lượt) về kết quả review và các điểm sẽ sửa/bác bỏ rồi tiến hành sửa ngay, không âm thầm sửa mà không báo. Ở câu trả lời kết luận cuối cùng, PHẢI giữ trọng tâm trả lời đúng yêu cầu của phiên chính, chỉ nhắc ngắn gọn (1–3 ý) các vấn đề đã phát hiện và sửa qua các vòng Review Gate.'
          ].join(' '),
          { deliverAs: 'followUp' }
        );
      }
      return;
    }
    if (typeof pi.sendUserMessage === 'function') {
      return pi.sendUserMessage(
        [
          `[Review Gate] Bạn vừa sửa file${targetHint} nhưng chưa có review độc lập.`,
          `Hãy gọi \`task\` (\`agent: "advisor-readonly"\`, fallback \`"reviewer"\` ở chế độ CHỈ ĐỌC, ${modelHint}, tham chiếu tiêu chí tại \`~/.omp/agent/review-prompt.md\`, có thể đổi qua \`/advisor\`)${parallelHint} để review thật kỹ và chuẩn (timeout 30 phút):`,
          '1) Advisor/Reviewer CHỈ ĐƯỢC đọc file (`read`/`find`/`grep`/`glob`/`ast_grep`) hoặc dùng MCP tool chỉ đọc (khi được bật), soi `git diff` và phân tích, đánh giá, nhận xét, review — TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, KHÔNG chạy `bash`/`eval`/`ast_edit`/test suite, KHÔNG gọi MCP ghi/trình duyệt. Đọc không giới hạn số file liên quan theo dấu vết phụ thuộc và đối chiếu đúng/đủ với yêu cầu người dùng;',
          '2) Nếu ổn và đáp ứng đúng yêu cầu thì trả `OK — no issues`; nếu có lỗi/rủi ro/lệch yêu cầu thì liệt kê ĐẦY ĐỦ (không giới hạn số dòng) kèm mức `[Critical]`/`[High]`/`[Medium]`, `file:line`, nguyên nhân và hướng sửa;',
          '3) Chỉ agent chính mới sửa lại file nếu có lỗi thật — PHẢI tự sửa NGAY toàn bộ các lỗi hợp lệ, kiểm chứng và chạy review lại cho tới khi sạch lỗi trước khi dừng (TUYỆT ĐỐI KHÔNG dừng lại giữa chừng để hỏi người dùng xác nhận như "vá đi?" hay chờ lệnh tiếp, trừ khi gặp thao tác phá hủy hoặc ngoài workspace);',
          '4) Ngay sau khi có kết quả review, agent chính PHẢI hiển thị cho người dùng bằng ngôn ngữ tự nhiên TRONG CÙNG LƯỢT với lệnh gọi tool sửa file đầu tiên (không xuất text trần rồi kết thúc lượt) về kết quả review và các điểm sẽ sửa/bác bỏ rồi tiến hành sửa ngay, không âm thầm sửa mà không báo. Ở câu trả lời kết luận cuối cùng, PHẢI giữ trọng tâm trả lời đúng yêu cầu của phiên chính, chỉ nhắc ngắn gọn (1–3 ý) các vấn đề đã phát hiện và sửa qua các vòng Review Gate.'
        ].join(' '),
        { deliverAs: 'followUp' }
      );
    }
  });
}
