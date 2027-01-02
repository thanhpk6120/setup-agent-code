// @opencode-plugin: review-gate
// OpenCode v2 plugin: enforces runtime read-only locking for advisor-readonly/REVIEW_GATE_READONLY
// and prompts for a thorough strictly read-only independent subagent review before going idle.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Plugin } from '@opencode/plugin';

const _PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
// Installed plugins live under plugins/../hooks while templates live under hooks/opencode/../common;
// tests also load a standalone copy beside the shared helper.
const _BACKENDS_CANDIDATES = [
  path.join(_PLUGIN_DIR, 'review-gate-backends.mjs'),
  path.join(_PLUGIN_DIR, '..', 'hooks', 'review-gate-backends.mjs'),
  path.join(_PLUGIN_DIR, '..', 'common', 'review-gate-backends.mjs')
];
let _backendsMod = null;
for (const candidate of _BACKENDS_CANDIDATES) {
  if (!fs.existsSync(candidate)) continue;
  const mod = await import(pathToFileURL(candidate).href);
  if (typeof mod.normalizeModelKey === 'function') {
    _backendsMod = mod;
    break;
  }
}
const normalizeModelKey = typeof _backendsMod?.normalizeModelKey === 'function'
  ? _backendsMod.normalizeModelKey
  : (rawModel) => String(rawModel || '').trim().toLowerCase();
let _accelMod = null;
async function getAccel() {
  if (_accelMod) return _accelMod;
  for (const rel of ['../hooks/review-gate-accel.mjs', '../common/review-gate-accel.mjs']) {
    const cand = path.join(_PLUGIN_DIR, rel);
    if (fs.existsSync(cand)) {
      _accelMod = await import(pathToFileURL(cand).href);
      return _accelMod;
    }
  }
  return null;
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
const RESERVED_WORDS = new Set(['on', 'off', 'enable', 'disable', 'status', 'help', 'unlock', 'parallel', 'mcp', 'sessions']);
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/[\]#-]{0,127}$/;
const EDIT_TOOLS = new Set(['write', 'edit', 'multiedit', 'patch', 'apply_patch']);
const REVIEW_TOOLS = new Set(['task', 'agent', 'subagent']);
const READONLY_SUBAGENT_TYPES = new Set(['explore', 'explorer', 'plan', 'research', 'advisor-readonly']);
const DOC_ONLY_EXTS = new Set(['.md', '.txt', '.mdx']);
const READONLY_ACTIONS = new Set(['read', 'grep', 'glob', 'list', 'ls', 'view', 'find', 'external_directory']);
const READONLY_TOOLS = new Set(['read', 'grep', 'glob', 'list', 'ls', 'view', 'find']);
const SHELL_TOOLS = new Set(['bash', 'shell', 'run_command', 'powershell']);
const NODE_BINS = new Set(['node', 'node.exe']);
const NODE_ALLOWED_EXEC_FLAGS = new Set(['--no-warnings', '--no-deprecation', '--experimental-vm-modules']);
const UNSAFE_CLI_ENV_NAMES = 'NODE_OPTIONS|NODE_EXTRA_CA_CERTS|COMSPEC|PATHEXT|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|XDG_CACHE_HOME|XDG_CONFIG_HOME|TMPDIR|TEMP|TMP|OPENCODE_CONFIG_CONTENT|OPENCODE_CONFIG|OPENCODE_CONFIG_DIR|REVIEW_GATE_OPENCODE_BIN|REVIEW_GATE_AGENT|OPENCODE_REVIEW_GATE_CONFIG|REVIEW_GATE_CONFIG|REVIEW_GATE_READONLY|REVIEW_GATE_TIMEOUT_MS|REVIEW_GATE_STALL_TIMEOUT_MS|REVIEW_GATE_PROGRESS_STALL_MS|REVIEW_GATE_TTFT_TIMEOUT_MS|REVIEW_GATE_TOOL_GRACE_MS|REVIEW_GATE_TOOL_LOOP_REPEAT|REVIEW_GATE_TOOL_LOOP_WINDOW_MS|REVIEW_GATE_WARNING_THRESHOLD_PCT|REVIEW_GATE_ATTEMPT_TIMEOUT_MS|REVIEW_GATE_SHARD_ATTEMPT_TIMEOUT_MS|REVIEW_GATE_FALLBACK_RESERVE_RATIO|REVIEW_GATE_FALLBACK_RESERVE_FLOOR_MS|REVIEW_GATE_MAX_BATCHES_PER_RUN|REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS|REVIEW_GATE_SHARD_MAX_CHARS|REVIEW_GATE_OBSERVED_TOK_PER_SEC|REVIEW_GATE_PROMPT_FILE|REVIEW_GATE_PACKET_DIR|REVIEW_GATE_TASK|REVIEW_GATE_CHECKPOINT_DIR|REVIEW_GATE_KEEP_MCP|REVIEW_GATE_MCP|REVIEW_GATE_SESSION_PERSISTENCE|REVIEW_GATE_ARCHIVE_SESSIONS|REVIEW_GATE_KEEP_SESSIONS|REVIEW_GATE_WORKER|REVIEW_GATE_ACP_BIN_[A-Z0-9_]+|REVIEW_GATE_ACP_BROKER_STATE|REVIEW_GATE_ORCA_SESSIONS|ORCA_CLI_COMMAND|ORCA_DEV_REPO_ROOT';
const PACKET_DIR_PREFIX = 'opencode-review-gate-pkt-';
const UNSAFE_CLI_INLINE_ENV_NAMES = `${UNSAFE_CLI_ENV_NAMES}|PATH`;
const UNSAFE_CLI_ENV_VAR_RE = new RegExp(`\\b(?:${UNSAFE_CLI_ENV_NAMES})\\b`, 'i');
const UNSAFE_CLI_INLINE_ENV_RE = new RegExp(`(?:\\$\\{?env:|(?:env:|environment::)[\\\\/]*)(?:${UNSAFE_CLI_INLINE_ENV_NAMES})\\b|\\b(?:${UNSAFE_CLI_INLINE_ENV_NAMES})\\s*=`, 'i');
const SET_ENV_API_RE = /\bSetEnvironmentVariable\b|\[(?:System\.)?Environment\]::/i;
const SET_ENV_CALL_RE = /(?:::)\s*SetEnvironmentVariable\b|\.\s*SetEnvironmentVariable\s*\(|\[(?:System\.)?Environment\]::/i;
const READONLY_DENY_REASON = '[Review Gate Read-Only] Advisor/Independent Reviewer (CHỈ ĐỌC) chỉ được phép đọc file (`read`/`list`/`grep`/`glob`) hoặc gọi MCP tool chỉ đọc (khi được bật) để phân tích, đánh giá, nhận xét và review; TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, chạy shell, gọi MCP ghi/web hay tạo subagent.';

function extractAgentName(agent) {
  if (!agent) return '';
  if (typeof agent === 'object') return String(agent.id || agent.name || '').trim();
  return String(agent).trim();
}

function isAdvisorReadOnlyAgent(agent) {
  return extractAgentName(agent).toLowerCase() === 'advisor-readonly';
}

function getConfigModels(config) {
  if (Array.isArray(config?.models) && config.models.length > 0) return config.models;
  const m = typeof config?.model === 'string' ? config.model.trim() : '';
  return m ? [m] : [DEFAULT_CONFIG.model];
}

function stripSameAgentPrefix(rawModel) {
  return String(rawModel || '').trim().replace(/^opencode:/i, '');
}
function isInheritWithEffortOpenCode(rawModel) {
  return /^inherit[:\#](?:low|medium|high|xhigh|max)$/i.test(stripSameAgentPrefix(rawModel));
}
function getAllowedModelKeys(config) {
  const list = getConfigModels(config);
  if (list.some((m) => stripSameAgentPrefix(m).toLowerCase() === 'inherit')) return null;
  return new Set(list.map((m) => normalizeModelKey(stripSameAgentPrefix(m) || m, 'opencode')).filter(Boolean));
}

function isReadOnlyReviewSubagent(input, config = DEFAULT_CONFIG) {
  const kind = String(
    input?.subagent_type || input?.agent_type || input?.type || extractAgentName(input?.agent) || ''
  ).trim().toLowerCase();
  if (!READONLY_SUBAGENT_TYPES.has(kind)) return false;
  const allowedKeys = getAllowedModelKeys(config);
  if (!allowedKeys) return true;
  const subModel = String(input?.model || '').trim();
  return allowedKeys.has(normalizeModelKey(subModel, 'opencode'));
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
    if (tokens.length > 0) { statements.push(tokens); tokens = []; }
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
    if (ch === '"' || ch === "'") { if (!hasToken) startsQuoted = true; hasToken = true; prevUnquotedChar = ''; prevDquoteChar = ''; quoteChar = ch; }
    else if (ch === '#' && !hasToken) { prevUnquotedChar = ''; while (i + 1 < raw.length && raw[i + 1] !== '\n' && !(mode === 'powershell' && raw[i + 1] === '\r')) i += 1; }
    else if (mode === 'powershell' && ch === '<' && next === '#') {
      const endIdx = raw.indexOf('#>', i + 2);
      if (endIdx === -1) {
        if (strictQuotes) return [];
        i = raw.length;
      } else {
        flushToken();
        i = endIdx + 1;
      }
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '\n' || (mode === 'powershell' && ch === '\r') || ch === '{' || ch === '}') flushStmt();
    else if (/\s/.test(ch)) flushToken();
    else {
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

function isValidConfiguredModel(rawModel) {
  const val = String(rawModel || '').trim();
  if (!val) return false;
  const lower = stripSameAgentPrefix(val).toLowerCase();
  if (lower === 'inherit') return true;
  return !RESERVED_WORDS.has(lower) && SAFE_MODEL_RE.test(val);
}

function stripIdentEscapes(str) {
  return String(str || '').replace(/`(?=[A-Za-z0-9_:\\/=.-])|\\(?=[A-Za-z0-9_-])/g, '');
}

function matchesWithUnescapedIdent(text, re) {
  return re.test(text) || re.test(stripIdentEscapes(text));
}

function isCliReviewRunCall(tool, input, config = DEFAULT_CONFIG) {
  if (!SHELL_TOOLS.has(tool)) return false;
  const cmd = String(input?.command || input?.cmd || input?.CommandLine || '').trim();
  if (!cmd) return false;
  const allowedKeys = getAllowedModelKeys(config);
  const hasUnsafeEnv = (st) => st.some((tok) =>
    matchesWithUnescapedIdent(tok.text, UNSAFE_CLI_ENV_VAR_RE) ||
    matchesWithUnescapedIdent(tok.text, UNSAFE_CLI_INLINE_ENV_RE) ||
    matchesWithUnescapedIdent(tok.text, /\bPATH\b/) ||
    matchesWithUnescapedIdent(tok.text, SET_ENV_API_RE)
  );
  const matchesInStatements = (stmts) => {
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
    const stmtHasUnsafeEnv = (st) => hasUnsafeEnv(st) || st.some((tok) =>
      (cmdMentionsEnvDrive || hasPathVerb(st)) && matchesWithUnescapedIdent(tok.text, /\bPATH\b/i)
    );
    const stmtHasInlineUnsafeEnv = (st) =>
      st.some((tok) =>
        matchesWithUnescapedIdent(tok.text, UNSAFE_CLI_INLINE_ENV_RE) ||
        ((!tok.startsQuoted || tok.hasSubexpr) && matchesWithUnescapedIdent(tok.text, SET_ENV_CALL_RE))
      ) ||
      (st.some((tok) => tok.hasSubexpr) && stmtHasUnsafeEnv(st));
    for (const stmt of stmts) {
      if (stmtHasInlineUnsafeEnv(stmt) || stmts.some((other) => other !== stmt && stmtHasUnsafeEnv(other))) continue;
      let idx = 0;
      while (idx < stmt.length && !stmt[idx].startsQuoted && (stmt[idx].text === 'env' || /^REVIEW_GATE_SKIP=(?:1|true|0|false)$/i.test(stmt[idx].text))) idx += 1;
      if (idx >= stmt.length || stmt[idx].text.includes('=')) continue;
      const bin = stmt[idx].text.split(/[/\\]/).pop().toLowerCase();
      if (!NODE_BINS.has(bin) || idx + 1 >= stmt.length) continue;
      let scriptIdx = -1;
      for (let j = idx + 1; j < stmt.length; j++) {
        if (stmt[j].text === '--') break;
        if (stmt[j].text.startsWith('-')) { if (NODE_ALLOWED_EXEC_FLAGS.has(stmt[j].text)) continue; break; }
        scriptIdx = j;
        break;
      }
      if (scriptIdx === -1) continue;
      if (stmt[scriptIdx].text.split(/[/\\]/).pop().toLowerCase() !== 'review-gate-run.mjs') continue;
      let hasRun = false;
      let hasDryRun = false;
      let hasUnknownFlag = false;
      let hasInvalidFlagValue = false;
      let hasModelFlag = false;
      let cliModel = '';
      const rawArgs = stmt.slice(scriptIdx + 1).map((t) => t.text);
      const isKnownRunFlag = (tok) => {
        const base = tok.split('=')[0];
        return base === '--run' || base === '--dry-run' || base === '--model' || base === '--cwd' || base === '--files' || base === '--max-inline-chars' || base === '--transcript' || base === '--session' || base === '--session-id' || base === '--task' || base === '--task-file' || base === '--packet' || base === '--full' || base === '--no-cache' || base === '--reset-checkpoint' || base === '--continue' || base === '--no-shard' || base === '--no-precheck' || base === '--';
      };
      const isEscapedFlagTok = (tok) => /^(?:\\|`)*-/.test(tok.split('=')[0]) && /[\\`]/.test(tok.split('=')[0]);
      for (let k = 0; k < rawArgs.length; k++) {
        const a = rawArgs[k];
        if (a === '--') break;
        if (a === '--run') hasRun = true;
        else if (a === '--dry-run') hasDryRun = true;
        else if (a === '--full' || a === '--no-cache' || a === '--reset-checkpoint' || a === '--continue' || a === '--no-shard' || a === '--no-precheck') {
          continue;
        } else if (a.startsWith('--model=')) { hasModelFlag = true; cliModel = a.slice('--model='.length).trim(); }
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
        } else if (a.startsWith('--cwd=') || a.startsWith('--transcript=') || a.startsWith('--session=') || a.startsWith('--session-id=') || a.startsWith('--task=') || a.startsWith('--max-inline-chars=')) {
          continue;
        } else if (a === '--files') {
          while (k + 1 < rawArgs.length && !isKnownRunFlag(rawArgs[k + 1]) && !/^(?:\\|`)*-/.test(rawArgs[k + 1])) k += 1;
        } else if (/^(?:\\|`)*-/.test(a)) {
          hasUnknownFlag = true;
        }
      }
      const modelOk = hasModelFlag
        ? (isValidConfiguredModel(cliModel) && (!allowedKeys || allowedKeys.has(normalizeModelKey(cliModel, 'opencode'))))
        : true;
      if (hasRun && !hasDryRun && !hasUnknownFlag && !hasInvalidFlagValue && modelOk) return true;
    }
    return false;
  };

  return ['posix', 'powershell'].every((mode) => matchesInStatements(splitShellStatements(cmd, mode, true)));
}

function isEnvReadOnly() {
  return process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true';
}

function getConfigPath() {
  if (process.env.OPENCODE_REVIEW_GATE_CONFIG) return process.env.OPENCODE_REVIEW_GATE_CONFIG;
  if (process.env.REVIEW_GATE_CONFIG) return process.env.REVIEW_GATE_CONFIG;
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'review-gate.json');
}

function getCliRunnerPath() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'review-gate-run.mjs').replace(/\\/g, '/');
}

function getPacketTempRoot() {
  const override = (process.env.REVIEW_GATE_PACKET_DIR || '').trim();
  if (override) {
    const dir = path.resolve(override);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  const cacheSub = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'opencode-review-gate', 'packets')
    : (process.platform !== 'win32'
      ? path.join(os.homedir(), '.cache', 'opencode-review-gate', 'packets')
      : path.join(os.tmpdir(), 'opencode-review-gate-packets'));
  try {
    fs.mkdirSync(cacheSub, { recursive: true, mode: 0o700 });
    return cacheSub;
  } catch {
    const fallback = path.join(os.tmpdir(), 'opencode-review-gate-packets');
    fs.mkdirSync(fallback, { recursive: true, mode: 0o700 });
    return fallback;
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

function writeReviewRequestPacket({ cwd = '', sessionId = '', files = [] } = {}) {
  try {
    const root = getPacketTempRoot();
    const dir = fs.mkdtempSync(path.join(root, PACKET_DIR_PREFIX));
    try {
      if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
    } catch {}
    const packetPath = path.join(dir, 'packet.json');
    const payload = {
      version: 1,
      createdAt: new Date().toISOString(),
      cwd: cwd || '',
      sessionId: typeof sessionId === 'string' ? sessionId.trim() : '',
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
        const val = typeof item === 'string' ? item.trim() : '';
        if (!val || !isValidConfiguredModel(val)) continue;
        const norm = stripSameAgentPrefix(val).toLowerCase() === 'inherit' ? 'inherit' : val;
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
    const sessionReuse = parsed.sessionReuse && typeof parsed.sessionReuse === 'object' && !Array.isArray(parsed.sessionReuse) ? parsed.sessionReuse : null;
    const allowUnenforcedOrca = parsed.allowUnenforcedOrca === true;
    const rawPartialBlocks = parsed.maxPartialStopBlocks;
    const partialNum = rawPartialBlocks === null || rawPartialBlocks === undefined || (typeof rawPartialBlocks === 'string' && rawPartialBlocks.trim() === '')
      ? NaN
      : Number(rawPartialBlocks);
    const maxPartialStopBlocks = Number.isInteger(partialNum) && partialNum >= 0 ? partialNum : 1;
    return { enabled, model: models[0], models, cooldownMinutes, parallel, mcp, sessionPersistence, backends, sessionReuse, allowUnenforcedOrca, maxPartialStopBlocks };
  } catch {
    return { ...DEFAULT_CONFIG, models: [...DEFAULT_CONFIG.models], parallel: { ...DEFAULT_PARALLEL_CONFIG }, mcp: null, sessionPersistence: 'none', backends: null, sessionReuse: null, allowUnenforcedOrca: false };
  }
}

const CROSS_AGENT_PREFIX_RE = /^(?:antigravity(?:-cli)?|agy|claude(?:-code)?|codex(?:-cli)?|opencode|omp|dsh):/i;
function configRequiresCliReview(config) {
  if (Array.isArray(config?.backends) && config.backends.some((b) => {
    const v = String(b || '').trim().toLowerCase();
    return v === 'acp' || v === 'orca';
  })) return true;
  const list = Array.isArray(config?.models) && config.models.length > 0 ? config.models : (config?.model ? [config.model] : []);
  return list.some((m) => isInheritWithEffortOpenCode(m) || CROSS_AGENT_PREFIX_RE.test(stripSameAgentPrefix(m)));
}

const RATE_LIMIT_429_RE = /(?:\b(?:[a-z0-9_]*error|http(?:\/[\d.]+)?(?:[ \t_-]?(?:status|code))?|(?:http[ \t_-]?)?status(?:[ \t_-]?code)?|(?:err(?:or)?[ \t_-]?)?code|err|returned|response|failed(?:[ \t]+with)?)\b(?:\\?["'])?[ \t]*(?:[:=#][ \t]*)?(?:[\(\[][ \t]*)?(?:\\?["'])?429\b|\b429[\]\)]?[ \t]*(?:[:\-][ \t]*)?(?:[\(\[][ \t]*)?(?:too many requests|resource[ \t_-]?exhausted|rate[ \t_-]?limit(?:[a-z0-9_-]*)|(?:insufficient[ \t_-]?)?quota(?:[a-z0-9_-]*)|error)\b|(?:^|[\r\n])[ \t]*\[?429\]?(?:[ \t]*(?:$|[\r\n])|[ \t]*[:\-][ \t]*(?!\d)|[ \t]*\{)|\\?["']429[ \t]*\{|\b429\b[^\r\n]{0,80}\b(?:too many requests|resource[ \t_-]?exhausted|rate[ \t_-]?limit(?:[a-z0-9_-]*)|(?:insufficient[ \t_-]?)?quota(?:[a-z0-9_-]*)|exceeded\b[^\r\n]{0,40}\b(?:quota|rate[ \t_-]?limit))\b|\b(?:too many requests|resource[ \t_-]?exhausted|rate[ \t_-]?limit(?:[a-z0-9_-]*)|insufficient[ \t_-]?quota|quota[ \t_-]?exceeded|exceeded\b[^\r\n]{0,40}\b(?:quota|rate[ \t_-]?limit))\b[^\r\n]{0,40}(?:\([ \t]*429[ \t]*\)|\[[ \t]*429[ \t]*\])|\btoo many requests\b)/i;

function getOpenCodeCooldownPath() {
  const override = (process.env.REVIEW_GATE_COOLDOWN_FILE || '').trim();
  if (override) return path.resolve(override);
  return path.join(
    process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'review-gate')
      : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'review-gate'),
    'model-cooldown-opencode.json'
  );
}

function readOpenCodeActiveCooldowns(now = Date.now()) {
  try {
    const filePath = getOpenCodeCooldownPath();
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const active = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v === 'object' && Number(v.blockedUntil) > now) active[k] = v;
    }
    return active;
  } catch {
    return {};
  }
}

function trashFileSafe(filePath) {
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
  for (const [cmd, args] of [['gio', ['trash', filePath]], ['trash-put', [filePath]]]) {
    try {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'ignore', 'ignore'] });
      if (r.status === 0) return;
    } catch {}
  }
  const xdgTrashFiles = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Trash', 'files');
  try {
    fs.mkdirSync(xdgTrashFiles, { recursive: true });
    fs.renameSync(filePath, path.join(xdgTrashFiles, `${path.basename(filePath)}.${Date.now()}`));
  } catch {}
}

function writeOpenCodeCooldownsAtomic(state) {
  const filePath = getOpenCodeCooldownPath();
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
      } catch (err) {
        if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < 2) {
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
      } catch (err) {
        if (err?.code === 'ENOENT') {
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

const SKIP_BODY_STATUSES = new Set(['timeout', 'timed_out', 'stalled', 'partial']);

function collectStructuredErrorParts(src, parts, seen = new Set()) {
  if (!src || typeof src !== 'object' || seen.has(src)) return;
  seen.add(src);
  if (Array.isArray(src)) {
    for (const item of src) {
      if (typeof item === 'string' && item.trim()) parts.push(item.trim());
      else if (item && typeof item === 'object') collectStructuredErrorParts(item, parts, seen);
    }
    return;
  }
  for (const key of ['status', 'statusCode', 'status_code', 'httpStatus', 'http_status', 'code', 'errorCode', 'error_code']) {
    const val = src[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      parts.push(`status ${val}`);
    } else if (typeof val === 'string' && val.trim()) {
      parts.push(`${key}: ${val.trim()}`);
    }
  }
  for (const key of ['message', 'stderr', 'responseBody']) {
    const val = src[key];
    if (typeof val === 'string' && val.trim()) parts.push(val.trim());
  }
  for (const key of ['data', 'error', 'cause', 'lastError', 'errors', 'response']) {
    const nested = src[key];
    if (typeof nested === 'string' && nested.trim()) parts.push(nested.trim());
    else if (nested && typeof nested === 'object') collectStructuredErrorParts(nested, parts, seen);
  }
}

function extractOpenCodeErrorDetail(event, fallbackStatus = '') {
  const parts = [];
  const err = event?.error;
  if (typeof err === 'string' && err.trim()) parts.push(err.trim());
  else if (err && typeof err === 'object') collectStructuredErrorParts(err, parts);
  const metaErr = event?.metadata?.error;
  if (typeof metaErr === 'string' && metaErr.trim()) parts.push(metaErr.trim());
  else if (metaErr && typeof metaErr === 'object') collectStructuredErrorParts(metaErr, parts);
  for (const key of ['statusCode', 'status_code', 'httpStatus', 'http_status', 'code', 'errorCode', 'error_code']) {
    const val = event?.[key];
    if (typeof val === 'number' && Number.isFinite(val)) parts.push(`status ${val}`);
    else if (typeof val === 'string' && val.trim()) parts.push(`${key}: ${val.trim()}`);
  }
  if (typeof event?.stderr === 'string' && event.stderr.trim()) parts.push(event.stderr.trim());
  if (typeof event?.metadata?.stderr === 'string' && event.metadata.stderr.trim()) parts.push(event.metadata.stderr.trim());
  const normStatus = String(fallbackStatus || '').trim().toLowerCase();
  if (parts.length === 0 && !SKIP_BODY_STATUSES.has(normStatus)) {
    const out = extractReviewOutputText(event?.output) || extractReviewOutputText(event?.result) || extractReviewOutputText(event?.metadata?.output);
    if (out) parts.push(out);
  }
  if (parts.length === 0 && fallbackStatus) parts.push(fallbackStatus);
  return parts.join('\n').trim();
}

function markOpenCodeModelCooldown(model, cooldownMinutes, detail = '') {
  const key = String(model || '').trim();
  if (!key || !Number.isFinite(cooldownMinutes) || cooldownMinutes <= 0) return;
  if (!RATE_LIMIT_429_RE.test(String(detail || ''))) return;
  const now = Date.now();
  const state = readOpenCodeActiveCooldowns(now);
  state[key] = {
    blockedUntil: now + Math.round(cooldownMinutes * 60_000),
    failedAt: now,
    reason: 'quota',
    detail: String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 300)
  };
  writeOpenCodeCooldownsAtomic(state);
}

function clearOpenCodeModelCooldown(model) {
  const key = String(model || '').trim();
  if (!key) return;
  const state = readOpenCodeActiveCooldowns();
  if (!(key in state)) return;
  delete state[key];
  writeOpenCodeCooldownsAtomic(state);
}

function canonicalOpenCodeModelForConfig(rawModel, cfg) {
  const raw = String(rawModel || '').trim();
  if (!raw) return '';
  if (stripSameAgentPrefix(raw).toLowerCase() === 'inherit') return 'inherit';
  const configured = getConfigModels(cfg);
  const targetKey = normalizeModelKey(raw, 'opencode');
  const match = configured.find((m) => normalizeModelKey(m, 'opencode') === targetKey);
  return match || raw;
}

function resolveOpenCodeTaskModel(input, cfg) {
  const raw = typeof input?.model === 'string' ? input.model.trim() : '';
  if (!raw) return 'inherit';
  if (stripSameAgentPrefix(raw).toLowerCase() === 'inherit') return 'inherit';
  return canonicalOpenCodeModelForConfig(raw, cfg);
}

function selectActiveOpenCodeModels(models, failedInBatch) {
  const list = Array.isArray(models) && models.length > 0 ? models : [DEFAULT_CONFIG.model];
  const active = readOpenCodeActiveCooldowns();
  const avail = list.filter((m) => !active[m]);
  if (avail.length > 0) {
    if (failedInBatch && failedInBatch.size > 0) {
      const fresh = avail.filter((m) => !failedInBatch.has(m.toLowerCase()));
      if (fresh.length > 0) return fresh;
    }
    return avail;
  }
  const sorted = [...list].sort((a, b) => Number(active[a]?.blockedUntil || 0) - Number(active[b]?.blockedUntil || 0));
  if (failedInBatch && failedInBatch.size > 0) {
    const fresh = sorted.filter((m) => !failedInBatch.has(m.toLowerCase()));
    if (fresh.length > 0) return fresh;
  }
  return sorted;
}

function extractPath(input) {
  if (!input || typeof input !== 'object') return '';
  return String(input.filePath || input.path || input.file || input.TargetFile || '');
}

function isExplicitReviewSubagent(input, hasPendingEdits = false) {
  const kind = String(
    input?.subagent_type || input?.agent_type || input?.type || extractAgentName(input?.agent) || ''
  ).trim().toLowerCase();
  if (kind === 'advisor-readonly') return true;
  if (hasPendingEdits && READONLY_SUBAGENT_TYPES.has(kind)) return true;
  const desc = `${String(input?.description || '')}\n${String(input?.prompt || '')}`;
  return /\b(?:independent reviewer|review-gate|advisor-readonly|ok\s*—\s*no issues)\b/i.test(desc);
}

function extractReviewOutputText(raw) {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map((x) => extractReviewOutputText(x)).filter((s) => s.trim()).join('\n');
  }
  if (raw && typeof raw === 'object') {
    for (const val of [raw.content, raw.output, raw.result, raw.text, raw.stdout]) {
      if (val !== undefined) {
        const txt = extractReviewOutputText(val);
        if (txt.trim()) return txt;
      }
    }
  }
  return '';
}

function summarizeReviewToast(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;
  if (/^`?OK\s*(?:—|--|-)\s*no issues`?[.!]?$/i.test(trimmed)) {
    return { message: '🔍 [Review Gate] OK — no issues', variant: 'info' };
  }
  const clipped = trimmed.length > 1500 ? `${trimmed.slice(0, 1500)}\n... [truncated]` : trimmed;
  return { message: `🔍 [Review Gate] Kết quả review:\n${clipped}`, variant: 'warning' };
}

let _memorixLedgerModPromise = null;
function loadMemorixLedgerMod() {
  if (!_memorixLedgerModPromise) {
    _memorixLedgerModPromise = (async () => {
      for (const rel of ['../hooks/memorix-recall.mjs', './memorix-recall.mjs', '../common/memorix-recall.mjs']) {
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

export default Plugin.define({
  id: 'review-gate',
  async setup(ctx) {
    const accel = await getAccel();
    const sessions = new Map();

    const getState = (sessionID) => {
      let st = sessions.get(sessionID);
      if (!st) {
        st = {
          files: new Set(),
          unknownEdit: false,
          blockedOnce: false,
          pendingFindings: false,
          pendingPartial: null,
          partialStopCount: 0,
          partialStopSignature: '',
          editSeq: 0,
          reviewRetries: 0,
          pendingReviewById: new Map(),
          pendingAnonReviews: [],
          failedReviewSeqs: new Set(),
          findingsInBatchSeqs: new Set(),
          partialInBatchSeqs: new Map(),
          retriedBatchSeqs: new Set(),
          failedModelsInBatch: new Set()
        };
        sessions.set(sessionID, st);
      }
      return st;
    };

    const clearDirty = (sessionID) => {
      const st = sessions.get(sessionID);
      if (!st) return;
      st.files.clear();
      st.unknownEdit = false;
      st.blockedOnce = false;
      st.pendingFindings = false;
      st.pendingPartial = null;
      st.reviewRetries = 0;
      st.failedReviewSeqs.clear();
      st.findingsInBatchSeqs.clear();
      st.partialInBatchSeqs.clear();
      st.retriedBatchSeqs.clear();
      st.failedModelsInBatch.clear();
      if (st.pendingReviewById.size === 0 && st.pendingAnonReviews.length === 0) {
        sessions.delete(sessionID);
      }
    };

    const isAllowedReadOnlyMcp = (rawName, rawInput = null) => {
      if (!accel || !rawName) return false;
      const cfg = loadConfig();
      const effMcp = accel.resolveEffectiveMcpConfig(cfg.mcp);
      return accel.isReadOnlyMcpTool(rawName, rawInput, effMcp);
    };

    const MAX_READONLY_TOOL_INPUTS = 256;
    const readonlyToolInputs = new Map();
    const extractToolCallId = (event) => String(event?.id || event?.callID || event?.callId || event?.toolCallId || '').trim();
    const rememberReadOnlyInput = (callId, input) => {
      if (!callId) return;
      if (readonlyToolInputs.has(callId)) readonlyToolInputs.delete(callId);
      else if (readonlyToolInputs.size >= MAX_READONLY_TOOL_INPUTS) {
        const oldestKey = readonlyToolInputs.keys().next().value;
        if (oldestKey !== undefined) readonlyToolInputs.delete(oldestKey);
      }
      readonlyToolInputs.set(callId, input ?? null);
    };

    if (ctx.permission && typeof ctx.permission.hook === 'function') {
      await ctx.permission.hook('evaluate', (event) => {
        if (!isEnvReadOnly() && !isAdvisorReadOnlyAgent(event?.agent)) return;
        const rawAction = String(event?.action || '').trim();
        const action = rawAction.toLowerCase();
        if (READONLY_ACTIONS.has(action)) return;
        const sourceId = event?.source?.type === 'tool' ? String(event?.source?.id || '').trim() : '';
        const cachedInput = sourceId && readonlyToolInputs.has(sourceId)
          ? readonlyToolInputs.get(sourceId)
          : undefined;
        const targetInput = event?.input ?? cachedInput ?? event?.metadata;
        if (action === 'mcp.use' && accel) {
          const cfg = loadConfig();
          const effMcp = accel.resolveEffectiveMcpConfig(cfg.mcp);
          if (effMcp.mode !== 'off') {
            const resources = Array.isArray(event?.resources)
              ? event.resources.map((r) => String(r || '').trim()).filter(Boolean)
              : (event?.resource ? [String(event.resource).trim()] : []);
            const isSafeMcpUseResource = (res) => {
              if (!res || /[*?]/.test(res)) return false;
              const parsed = typeof accel.parseMcpToolName === 'function'
                ? accel.parseMcpToolName(res, targetInput, effMcp)
                : null;
              if (parsed?.isMcp || /[:/]/.test(res)) {
                return accel.isReadOnlyMcpTool(res, targetInput, effMcp);
              }
              if (/^[A-Za-z0-9._-]+$/.test(res)) {
                return accel.isMcpServerAllowed(res, effMcp);
              }
              return false;
            };
            if (resources.length > 0 && resources.every(isSafeMcpUseResource)) {
              return;
            }
          }
        }
        if (isAllowedReadOnlyMcp(rawAction, targetInput)) return;
        event.effect = 'deny';
        event.message = READONLY_DENY_REASON;
      });
    }

    if (ctx.tool && typeof ctx.tool.hook === 'function') {
      await ctx.tool.hook('execute.before', (event) => {
        const rawTool = String(event?.tool || '').trim();
        const tool = rawTool.toLowerCase();
        if (isEnvReadOnly() || isAdvisorReadOnlyAgent(event?.agent)) {
          if (READONLY_TOOLS.has(tool)) return;
          if (isAllowedReadOnlyMcp(rawTool, event?.input)) {
            rememberReadOnlyInput(extractToolCallId(event), event?.input);
            return;
          }
          throw new Error(READONLY_DENY_REASON);
        }
        if (event?.sessionID) {
          const cfg = loadConfig();
          const requireCliOnly = configRequiresCliReview(cfg);
          const isSubagent = !requireCliOnly && REVIEW_TOOLS.has(tool) && isReadOnlyReviewSubagent(event.input, cfg);
          const isCli = isCliReviewRunCall(tool, event.input, cfg);
          if (isSubagent || isCli) {
            const st = getState(event.sessionID);
            const hasPendingEdits = st.files.size > 0 || st.unknownEdit;
            const callId = String(event?.callID || event?.callId || event?.toolCallId || event?.id || '').trim();
            const rec = {
              seq: st.editSeq,
              model: resolveOpenCodeTaskModel(event.input, cfg),
              isCli,
              isExplicit: isCli || isExplicitReviewSubagent(event.input, hasPendingEdits)
            };
            if (callId) st.pendingReviewById.set(callId, rec);
            else st.pendingAnonReviews.push(rec);
          }
        }
      });

      await ctx.tool.hook('execute.after', async (event) => {
        const finishedCallId = extractToolCallId(event);
        if (finishedCallId) readonlyToolInputs.delete(finishedCallId);
        if (isEnvReadOnly() || isAdvisorReadOnlyAgent(event?.agent)) return;
        const tool = String(event.tool || '').toLowerCase();
        const cfg = loadConfig();
        const st = event?.sessionID ? sessions.get(event.sessionID) : null;
        const callId = String(event?.callID || event?.callId || event?.toolCallId || event?.id || '').trim();
        let trackedRecord = null;
        if (st && callId && st.pendingReviewById.has(callId)) {
          trackedRecord = st.pendingReviewById.get(callId);
          st.pendingReviewById.delete(callId);
        }
        const isSubagentReview = !configRequiresCliReview(cfg) && REVIEW_TOOLS.has(tool) && isReadOnlyReviewSubagent(event.input, cfg);
        const isCliReview = isCliReviewRunCall(tool, event.input, cfg);
        if (trackedRecord || isSubagentReview || isCliReview) {
          let recorded = trackedRecord;
          if (!recorded && st) {
            if ((!callId || st.pendingReviewById.size === 0) && st.pendingAnonReviews.length > 0) {
              recorded = st.pendingAnonReviews.shift();
            } else {
              recorded = {
                seq: st.editSeq,
                model: resolveOpenCodeTaskModel(event.input, cfg),
                isCli: isCliReview,
                isExplicit: isCliReview || isExplicitReviewSubagent(event.input, st.files.size > 0 || st.unknownEdit)
              };
            }
          }
          const recSeq = recorded ? recorded.seq : 0;
          const recModel = canonicalOpenCodeModelForConfig(recorded?.model || resolveOpenCodeTaskModel(event.input, cfg), cfg);
          const recIsCli = recorded ? Boolean(recorded.isCli) : isCliReview;
          const recIsExplicit = recorded ? Boolean(recorded.isExplicit) : (isCliReview || isExplicitReviewSubagent(event.input, Boolean(st && (st.files.size > 0 || st.unknownEdit))));
          const hasSiblingPending = Boolean(st && (
            [...st.pendingReviewById.values()].some((p) => p.seq === recSeq)
            || st.pendingAnonReviews.some((p) => p.seq === recSeq)
          ));
          const hasPendingEdits = Boolean(st && (st.files.size > 0 || st.unknownEdit));
          const noPendingReviews = Boolean(!st || (st.pendingReviewById.size === 0 && st.pendingAnonReviews.length === 0));
          const statusStr = String(event.status || '').trim().toLowerCase();
          const exitCode = event?.metadata?.exitCode ?? event?.metadata?.exit ?? event?.exitCode;
          const failed = statusStr !== 'completed'
            || event?.isError === true
            || event?.error != null
            || event?.ok === false
            || (recIsCli && Number.isInteger(exitCode) && exitCode !== 0);
          if (failed) {
            const userCancelled = statusStr === 'cancelled' || statusStr === 'aborted';
            const isCurrentBatch = Boolean(st && recSeq === st.editSeq && hasPendingEdits);
            if (!recIsCli && !userCancelled && cfg.cooldownMinutes > 0 && (isCurrentBatch || recIsExplicit)) {
              const errDetail = extractOpenCodeErrorDetail(event, statusStr);
              markOpenCodeModelCooldown(recModel, cfg.cooldownMinutes, errDetail);
            }
            if (st) {
              if (isCurrentBatch) {
                st.failedReviewSeqs.add(recSeq);
                if (!recIsCli && !userCancelled && recModel) {
                  st.failedModelsInBatch.add(String(recModel).toLowerCase());
                }
              }
              if (!userCancelled && isCurrentBatch && st.blockedOnce) {
                const maxRetries = Math.max(1, getConfigModels(cfg).length - 1);
                if (!st.retriedBatchSeqs.has(recSeq) && st.reviewRetries < maxRetries) {
                  st.retriedBatchSeqs.add(recSeq);
                  st.reviewRetries += 1;
                  st.blockedOnce = false;
          st.pendingFindings = false;
                }
              }
              if (!hasSiblingPending) {
                st.failedReviewSeqs.delete(recSeq);
                st.findingsInBatchSeqs.delete(recSeq);
                st.partialInBatchSeqs.delete(recSeq);
                st.retriedBatchSeqs.delete(recSeq);
              }
              if (!hasPendingEdits && noPendingReviews && !st.pendingFindings && !st.pendingPartial) {
                sessions.delete(event.sessionID);
              }
            }
            return;
          }
          const shouldToast = recIsCli || recIsExplicit || isExplicitReviewSubagent(event.input, hasPendingEdits);
          const modelStillAllowed = recIsCli || isSubagentReview || (() => {
            const configured = getConfigModels(cfg);
            if (configured.some((m) => stripSameAgentPrefix(m).toLowerCase() === 'inherit')) return true;
            const recKey = normalizeModelKey(recModel || '', 'opencode');
            return configured.some((m) => normalizeModelKey(m, 'opencode') === recKey);
          })();
          const rawOut = extractReviewOutputText(event.output)
            || extractReviewOutputText(event.result)
            || extractReviewOutputText(event.metadata?.output);
          const cleanedOut = recIsCli
            ? String(rawOut || '').split(/\r?\n/).filter((line) => !line.trimStart().startsWith('[Review Gate]')).join('\n')
            : String(rawOut || '');
          const hasExplicitFindings = /\[(?:Critical|High|Medium)\]/i.test(cleanedOut);
          const partialCoverage = accel && typeof accel.parsePartialCoverage === 'function'
            ? accel.parsePartialCoverage(cleanedOut)
            : null;
          if (st && hasExplicitFindings && recSeq === st.editSeq && modelStillAllowed && (hasPendingEdits || recIsCli || recIsExplicit)) {
            st.findingsInBatchSeqs.add(recSeq);
          }
          if (st && partialCoverage && recSeq === st.editSeq && modelStillAllowed && (hasPendingEdits || recIsCli || recIsExplicit)) {
            st.partialInBatchSeqs.set(recSeq, partialCoverage);
          }
          if (!st || (!hasPendingEdits && noPendingReviews && !st.pendingFindings && !st.pendingPartial)) {
            sessions.delete(event.sessionID);
          } else if (modelStillAllowed && recSeq === st.editSeq && !hasSiblingPending && !st.failedReviewSeqs.has(recSeq)) {
            const hadBatchFindings = st.findingsInBatchSeqs.has(recSeq);
            const batchPartial = st.partialInBatchSeqs.get(recSeq) || null;
            if (!recIsCli && recModel) clearOpenCodeModelCooldown(recModel);
            if (!batchPartial && accel && typeof accel.clearPartialStopState === 'function') {
              accel.clearPartialStopState({ runner: 'opencode', sessionKey: String(event.sessionID || 'default') });
            }
            if (hasPendingEdits) {
              clearDirty(event.sessionID);
              const nextSt = getState(event.sessionID);
              if (hadBatchFindings) {
                nextSt.pendingFindings = true;
              } else if (batchPartial) {
                nextSt.pendingPartial = batchPartial;
              }
            } else if (st.pendingFindings && (recIsCli || recIsExplicit)) {
              st.findingsInBatchSeqs.delete(recSeq);
              st.pendingFindings = hadBatchFindings;
              if (!hadBatchFindings && batchPartial) st.pendingPartial = batchPartial;
              if (!hadBatchFindings && !batchPartial && noPendingReviews) {
                sessions.delete(event.sessionID);
              }
            } else if (!st.pendingFindings && (recIsCli || recIsExplicit)) {
              st.pendingFindings = hadBatchFindings;
              st.pendingPartial = hadBatchFindings ? null : batchPartial;
              if (!st.pendingPartial) {
                st.partialStopCount = 0;
                st.partialStopSignature = '';
              }
              if (!st.pendingFindings && !st.pendingPartial && noPendingReviews) {
                sessions.delete(event.sessionID);
              }
            }
          } else if (!hasSiblingPending && st.failedReviewSeqs.has(recSeq)) {
            st.failedReviewSeqs.delete(recSeq);
            st.findingsInBatchSeqs.delete(recSeq);
            st.partialInBatchSeqs.delete(recSeq);
            st.retriedBatchSeqs.delete(recSeq);
          }
          const toast = shouldToast ? summarizeReviewToast(rawOut) : null;
          if (toast) {
            try {
              if (typeof ctx?.tui?.showToast === 'function') {
                await ctx.tui.showToast(toast);
              } else if (typeof ctx?.client?.tui?.showToast === 'function') {
                await ctx.client.tui.showToast({ body: toast });
              } else if (typeof ctx?.ui?.notify === 'function') {
                await ctx.ui.notify(toast.message, toast.variant);
              }
            } catch {}
          }
          return;
        }
        if (event.status !== 'completed') return;
        if (EDIT_TOOLS.has(tool)) {
          const st = getState(event.sessionID);
          st.editSeq += 1;
          st.blockedOnce = false;
          st.pendingFindings = false;
          st.pendingPartial = null;
          st.partialStopCount = 0;
          st.partialStopSignature = '';
          st.reviewRetries = 0;
          st.failedReviewSeqs.clear();
          st.findingsInBatchSeqs.clear();
          st.partialInBatchSeqs.clear();
          st.retriedBatchSeqs.clear();
          st.failedModelsInBatch.clear();
          if (accel && typeof accel.clearPartialStopState === 'function') {
            accel.clearPartialStopState({ runner: 'opencode', sessionKey: String(event.sessionID || 'default') });
          }
          const p = extractPath(event.input);
          if (p) st.files.add(p);
          else st.unknownEdit = true;
        }
      });
    }

    await ctx.session.hook('experimental.idle', async (event) => {
      if (isEnvReadOnly() || isAdvisorReadOnlyAgent(event?.agent)) {
        clearDirty(event?.sessionID);
        return;
      }
      if (process.env.REVIEW_GATE_SKIP === '1' || process.env.REVIEW_GATE_SKIP === 'true') {
        clearDirty(event.sessionID);
        return;
      }
      const config = loadConfig();
      if (!config.enabled) {
        clearDirty(event.sessionID);
        return;
      }
      if (Array.isArray(event.background) && event.background.length > 0) return;

      // Yield to Memorix commitment-ledger enforcement: do not spend a reviewer run while mechanical ledger items are still open.
      try {
        const ledgerCwd = ctx?.location?.directory || ctx?.location?.project?.directory || event.cwd || process.cwd();
        if (event.sessionID && await hasOpenMechanicalLedgerForReview({ cwd: ledgerCwd, sessionId: String(event.sessionID), agent: 'opencode' })) return;
      } catch {}

      const st = sessions.get(event.sessionID);
      if (st && st.pendingFindings && st.files.size === 0 && !st.unknownEdit) {
        st.pendingFindings = false;
        if (st.pendingReviewById.size === 0 && st.pendingAnonReviews.length === 0) {
          sessions.delete(event.sessionID);
        }
        await ctx.session.synthetic({
          sessionID: event.sessionID,
          text: '[Review Gate] Kết quả review độc lập gần nhất vẫn còn lỗi/vấn đề (`[Critical]`/`[High]`/`[Medium]`) chưa được xử lý. Bạn PHẢI tự sửa NGAY toàn bộ các lỗi hợp lệ TRONG CÙNG LƯỢT với bản tóm tắt kết quả (TUYỆT ĐỐI KHÔNG dừng lại hỏi xác nhận như "vá đi?" hay "tiếp tục không?"), kiểm chứng rồi chạy review xác nhận lại cho tới khi sạch lỗi. Ở câu trả lời kết luận cuối cùng, PHẢI giữ trọng tâm trả lời đúng yêu cầu của phiên chính, chỉ nhắc ngắn gọn (1–3 ý) các vấn đề đã phát hiện và sửa qua các vòng Review Gate.'
        });
        return;
      }
      if (st && !st.pendingFindings && st.pendingPartial && st.files.size === 0 && !st.unknownEdit) {
        if (!accel || typeof accel.evaluatePartialStop !== 'function') {
          st.pendingPartial = null;
          return;
        }
        const partialBudget = accel.resolveRunnerBudgetConfig
          ? accel.resolveRunnerBudgetConfig({ cfg: config, defaultTimeoutMs: 1_810_000 })
          : null;
        const partialDecision = accel.evaluatePartialStop({
          text: st.pendingPartial.line || '',
          runner: 'opencode',
          sessionKey: String(event.sessionID || 'default'),
          maxBlocks: partialBudget?.maxPartialStopBlocks ?? config.maxPartialStopBlocks ?? 1
        });
        if (partialDecision.action === 'block') {
          await ctx.session.synthetic({
            sessionID: event.sessionID,
            text: partialDecision.reason
          });
          return;
        }
        if (partialDecision.action === 'failopen') {
          st.pendingPartial = null;
          if (st.pendingReviewById.size === 0 && st.pendingAnonReviews.length === 0) {
            sessions.delete(event.sessionID);
          }
          try {
            const toast = { message: partialDecision.reason, variant: 'warning' };
            if (typeof ctx?.tui?.showToast === 'function') {
              await ctx.tui.showToast(toast);
            } else if (typeof ctx?.client?.tui?.showToast === 'function') {
              await ctx.client.tui.showToast({ body: toast });
            } else if (typeof ctx?.ui?.notify === 'function') {
              await ctx.ui.notify(toast.message, toast.variant);
            }
          } catch {}
          return;
        }
        st.pendingPartial = null;
        return;
      }
      if (!st || (st.files.size === 0 && !st.unknownEdit)) return;
      if (st.blockedOnce) {
        clearDirty(event.sessionID);
        return;
      }

      const files = [...st.files];
      if (!st.unknownEdit && files.length === 1) {
        const ext = path.extname(files[0]).toLowerCase();
        if (DOC_ONLY_EXTS.has(ext)) {
          clearDirty(event.sessionID);
          return;
        }
      }

      st.blockedOnce = true;
      const targetHint = files.length ? ` (${files.map((f) => path.basename(f)).join(', ')})` : '';
      const orderedModels = selectActiveOpenCodeModels(getConfigModels(config), st.failedModelsInBatch);
      const activePrimary = orderedModels[0] || config.model;
      const fallbackNote = orderedModels.length > 1
        ? ` (fallback: ${orderedModels.slice(1).map((m) => `\`${m}\``).join(' → ')})`
        : '';
      const modelHint = stripSameAgentPrefix(activePrimary).toLowerCase() === 'inherit'
        ? `model mặc định (\`inherit\`)${fallbackNote}`
        : `model \`${activePrimary}\`${fallbackNote}`;
      const requireCliOnly = configRequiresCliReview(config);
      const packetPath = (!requireCliOnly && activePrimary === 'inherit' && orderedModels.length <= 1)
        ? null
        : writeReviewRequestPacket({ cwd: process.cwd(), sessionId: event.sessionID || '', files });
      const fileArgs = files.map((f) => formatShellFileArg(f)).join(' ');
      const sessionArg = event.sessionID ? ` --session ${formatShellFileArg(String(event.sessionID))}` : '';
      const cliRunHint = packetPath
        ? `node "${getCliRunnerPath()}" --run --packet ${formatShellFileArg(packetPath.replace(/\\/g, '/'))}`
        : (fileArgs
            ? `node "${getCliRunnerPath()}" --run${sessionArg} --files ${fileArgs}`
            : `node "${getCliRunnerPath()}" --run${sessionArg}`);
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
      let parallelTaskHint = '';
      if (effParallelEnabled && effMaxWorkers >= 2 && files.length >= effMinFiles) {
        if (effParallelMode === 'perspective') {
          const pw = Math.min(effMaxWorkers, 3);
          const angles = pw >= 3 ? 'Correctness & Spec, Security & Integration, Reliability & Edge Cases' : 'Correctness & Spec, Security & Integration';
          parallelTaskHint = ` (chế độ song song perspective đang bật: hãy gọi đồng thời ${pw} \`task\` subagents trong CÙNG 1 lượt theo các góc nhìn chuyên biệt [${angles}], rồi tổng hợp và loại trùng trước khi kết luận; dùng \`/advisor parallel off\` để tắt)`;
        } else {
          const sw = Math.min(effMaxWorkers, files.length);
          if (sw >= 2) {
            parallelTaskHint = ` (chế độ song song đang bật: hãy gọi đồng thời ${sw} \`task\` subagents trong CÙNG 1 lượt chia theo nhóm file/module, rồi đối chiếu cross-module trước khi kết luận; dùng \`/advisor parallel off\` để tắt)`;
          }
        }
      }
      const cfgMcpOff = accel
        ? accel.resolveEffectiveMcpConfig(config.mcp).mode === 'off'
        : (() => {
            const envMcp = String(process.env.REVIEW_GATE_MCP ?? '').trim().toLowerCase();
            if (['0', 'false', 'off', 'none', 'disabled'].includes(envMcp)) return true;
            if (['1', 'true', 'on', 'readonly', 'read-only'].includes(envMcp)) return false;
            if (process.env.REVIEW_GATE_KEEP_MCP === '1' || process.env.REVIEW_GATE_KEEP_MCP === 'true') return false;
            if (config.mcp === false || config.mcp?.enabled === false) return true;
            if (typeof config.mcp === 'string') return ['0', 'false', 'off', 'none', 'disabled'].includes(config.mcp.trim().toLowerCase());
            return ['off', 'none', 'disabled'].includes(String(config.mcp?.mode ?? '').trim().toLowerCase());
          })();
      const mcpStopRule = !cfgMcpOff
        ? '1) Advisor/Reviewer CHỈ ĐƯỢC đọc file, soi `git diff`, gọi MCP tool CHỈ ĐỌC (`gitnexus`, `context7`, `memorix` tra cứu chỉ đọc, Atlassian `get`/`search` nếu bật) và phân tích, đánh giá, nhận xét, review — TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, KHÔNG chạy test suite hay lệnh thay đổi trạng thái, KHÔNG gọi MCP ghi/xóa hay web/browser. Đọc không giới hạn số file liên quan theo dấu vết phụ thuộc (full file, caller, schema, config, test) và đối chiếu đúng/đủ với yêu cầu người dùng;'
        : '1) Advisor/Reviewer CHỈ ĐƯỢC đọc file, soi `git diff` và phân tích, đánh giá, nhận xét, review — TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, KHÔNG chạy test suite hay lệnh thay đổi trạng thái, KHÔNG gọi MCP/web/browser. Đọc không giới hạn số file liên quan theo dấu vết phụ thuộc (full file, caller, schema, config, test) và đối chiếu đúng/đủ với yêu cầu người dùng;';
      const dispatchInstruction = requireCliOnly
        ? `Hãy chạy \`${cliRunHint}\` (${modelHint}, có thể đổi qua \`/advisor\`, timeout 30 phút / \`1800s\`, stream thinking/heartbeat ra \`stderr\`) — với vai trò Independent Reviewer (CHỈ ĐỌC) để review thật kỹ và chuẩn:`
        : `Hãy gọi \`task\` (\`subagent_type: "advisor-readonly"\`, fallback \`"explore"\`, chế độ CHỈ ĐỌC, ${modelHint}, có thể đổi qua \`/advisor\`)${parallelTaskHint} — hoặc chạy \`${cliRunHint}\` (timeout 30 phút / \`1800s\`, stream thinking/heartbeat ra \`stderr\`) — với vai trò Independent Reviewer để review thật kỹ và chuẩn:`;
      await ctx.session.synthetic({
        sessionID: event.sessionID,
        text: [
          `[Review Gate] Bạn vừa sửa file${targetHint} nhưng chưa có review độc lập.`,
          dispatchInstruction,
          mcpStopRule,
          '2) Nếu ổn và đáp ứng đúng yêu cầu thì trả `OK — no issues`; nếu có lỗi/rủi ro/lệch yêu cầu thì liệt kê ĐẦY ĐỦ (không giới hạn số dòng) kèm mức `[Critical]`/`[High]`/`[Medium]`, `file:line`, nguyên nhân và hướng sửa;',
          '3) Chỉ agent chính mới sửa lại file nếu có lỗi thật — PHẢI tự sửa NGAY toàn bộ các lỗi hợp lệ, kiểm chứng và chạy review lại cho tới khi sạch lỗi trước khi dừng (TUYỆT ĐỐI KHÔNG dừng lại giữa chừng để hỏi người dùng xác nhận như "vá đi?" hay chờ lệnh tiếp, trừ khi gặp thao tác phá hủy hoặc ngoài workspace);',
          '4) Ngay sau khi có kết quả review, agent chính PHẢI hiển thị cho người dùng bằng ngôn ngữ tự nhiên TRONG CÙNG LƯỢT với lệnh gọi tool sửa file đầu tiên (không xuất text trần rồi kết thúc lượt) về kết quả review và các điểm sẽ sửa/bác bỏ rồi tiến hành sửa ngay, không âm thầm sửa mà không báo. Ở câu trả lời kết luận cuối cùng, PHẢI giữ trọng tâm trả lời đúng yêu cầu của phiên chính, chỉ nhắc ngắn gọn (1–3 ý) các vấn đề đã phát hiện và sửa qua các vòng Review Gate.'
        ].join(' ')
      });
    });
  }
});
