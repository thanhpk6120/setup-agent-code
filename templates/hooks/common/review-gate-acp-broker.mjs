#!/usr/bin/env node
// Lightweight ACP (Agent Client Protocol) stdio client + optional idle-timeout local broker
// for Review Gate cross-agent persistent sessions with protocol-level read-only enforcement.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const DEFAULT_IDLE_TIMEOUT_MINUTES = 20;
const DEFAULT_MAX_ROUNDS = 20;
const DEFAULT_PROMPT_TIMEOUT_MS = 180_000;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;

export function resolveAdaptiveInitTimeoutMs({ totalMemBytes = os.totalmem(), cpuCount = (os.cpus() || []).length, env = process.env } = {}) {
  const envMs = Number(env?.REVIEW_GATE_ACP_INIT_TIMEOUT_MS);
  if (Number.isFinite(envMs) && envMs >= 5_000) return Math.min(300_000, Math.floor(envMs));
  const memGb = Number(totalMemBytes) / (1024 ** 3);
  const cores = Math.max(1, Number(cpuCount) || 1);
  if (memGb <= 8 || cores <= 4) return 90_000;
  if (memGb >= 24 && cores >= 8) return 30_000;
  return 60_000;
}

const AGENT_ALIASES = new Map([
  ['agy', 'antigravity'],
  ['antigravity-cli', 'antigravity'],
  ['claude-code', 'claude'],
  ['codex-cli', 'codex']
]);

const DEFAULT_ACP_SPECS = Object.freeze({
  antigravity: { bin: 'agy', args: ['acp', '--stdio', '--agent', 'advisor-readonly'] },
  omp: { bin: 'omp', args: ['--mode', 'acp', '--tools', 'read,grep,glob'] },
  dsh: { bin: 'dsh', args: ['--profile', 'acp'] },
  opencode: { bin: 'opencode', args: ['acp'] },
  claude: { bin: 'claude-agent-acp', args: [] },
  codex: { bin: 'codex-acp', args: [] }
});

const READONLY_TOOL_EXACT = new Set([
  'read', 'read_file', 'view', 'view_file', 'view_file_outline', 'view_code_item',
  'grep', 'grep_search', 'glob', 'find', 'find_by_name', 'ls', 'list', 'list_dir',
  'search', 'ast_grep', 'recall', 'reflect'
]);

const DEFAULT_DENY_MCP_SERVERS = new Set(['cloakbrowser', 'agy-powertools_external']);

const WRITE_OR_EXEC_TOOL_RE = /(?:^|[_.:/-])(?:write|edit|multiedit|multi_edit|replace|patch|delete|remove|unlink|rm|mkdir|mv|move|rename|copy|cp|chmod|chown|bash|shell|powershell|pwsh|cmd|exec|execute|run|run_command|eval|terminal|notebookedit|commit|push|create|update|set|clear|add|assign|transition|kill|stop|start|apply|insert|upsert|drop|store|save|send|post|put|click|type|fill|navigate|upload|download|resolve|dashboard|session_start|session_end|handoff|transfer|retention|feedback|evidence|cookies|local_storage|storage|screenshot|purge|prune|clean|truncate|modify|login|scrape|spawn|sync|intercept|fetch|webfetch|websearch|web_search|web_fetch|read_url_content|invoke_subagent|subagent|agent|task|swarm|run_workflow|schedule|manage_task|manage_subagents)(?:$|[_.:/-])/i;

const READONLY_MCP_VERB_RE = /^(?:get|list|read|search|find|query|inspect|context|impact|outline|slice|status|diff|history|comments|trace|explain|detect_changes|route_map|shape_check|tool_map|api_impact|pdg_query|resolve-library-id|query-docs)(?:$|[_-])/i;
const READONLY_MCP_SUFFIX_RE = /(?:^|_)(?:get|list|read|search|find|query|inspect|context|impact|outline|slice|status|detail|timeline)$/i;
const GITNEXUS_READONLY_TOOLS = new Set(['check', 'cypher', 'detect_changes', 'route_map', 'shape_check', 'tool_map', 'api_impact', 'pdg_query', 'context', 'impact', 'query', 'trace', 'explain', 'list_repos']);

const ACP_BROKER_PROTOCOL_VERSION = 9;
const STDERR_QUOTA_FAILFAST_RE = /\b(?:RESOURCE_EXHAUSTED|insufficient[_\s-]+quota|quota(?:\s+has\s+been)?\s+exceeded|exceeded\s+your\s+(?:current\s+)?quota|rate[_\s-]+limit(?:ed|[_\s-]+(?:exceeded|error|reached|hit))|too many requests|HTTP(?:\/[\d.]+)?\s+\[?429\]?)\b|\(\s*code\s+429\s*\)|"(?:code|status|statusCode|httpStatus|http_status|errorCode|error_code)"\s*:\s*429\b|\b(?:code|status)\s*[:=]\s*429\b/i;

export function isQuotaErrorResponse(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 2500) return false;
  if (
    /\bOK\s*(?:—|--|-)\s*no issues\b/i.test(trimmed)
    || /^\s*(?:Overview|Tổng quan)\s*:/im.test(trimmed)
    || /^\s*(?:[-*•]|\d+\.|#{1,4})?\s*\*{0,2}\[(?:Critical|High|Medium|Low)\]\*{0,2}/im.test(trimmed)
  ) {
    return false;
  }
  const looksLikeJsonErrorPayload = /^(?:⚠\s*)?(?:[A-Za-z0-9_]*(?:API\s+)?(?:Error|Failed)\s*:\s*|HTTP\s+429\b[^[{]{0,80})?[[{]/i.test(trimmed);
  return (
    /^(?:⚠\s*)?(?:[A-Za-z0-9_]*(?:API\s+)?(?:Error|Failed)\s*:\s*(?:\[\s*429\s*\]\s*)?|HTTP\s+429\b\s*[:-]?\s*)?(?:RESOURCE_EXHAUSTED|(?:insufficient[_\s-]+)?quota(?:\s+has\s+been)?\s+exceeded|exceeded\s+your\s+(?:current\s+)?quota|insufficient[_\s-]+quota|rate[_\s.-]?limit(?:ed|[_\s-]+(?:exceeded|error))?|too many requests)\b/i.test(trimmed)
    || /^(?:⚠\s*)?(?:[A-Za-z0-9_]*(?:API\s+)?(?:Error|Failed)\s*:\s*)?(?:HTTP\s+)?\[?\s*429\s*\]?\b/i.test(trimmed)
    || /\bexceeded\s+your\s+(?:current\s+)?quota\b/i.test(trimmed)
    || /^(?:⚠\s*)?[^\r\n]{0,120}\(\s*code\s+429\s*\)/i.test(trimmed)
    || (looksLikeJsonErrorPayload && (
      /"(?:type|code|status)"\s*:\s*"(?:RESOURCE_EXHAUSTED|rate_limit_error|rate_limit_exceeded|insufficient_quota|429)"/i.test(trimmed)
      || /"(?:code|status|statusCode|httpStatus|http_status|errorCode|error_code)"\s*:\s*429\b/i.test(trimmed)
    ))
  );
}

export function isInvalidPayloadErrorResponse(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 4000) return false;
  if (
    /\bOK\s*(?:—|--|-)\s*no issues\b/i.test(trimmed)
    || /^\s*(?:Overview|Tổng quan)\s*:/im.test(trimmed)
    || /^\s*PARTIAL\s*(?:—|--|-)/im.test(trimmed)
    || /^\s*(?:[-*•]|\d+\.|#{1,4})?\s*\*{0,2}\[(?:Critical|High|Medium|Low)\]\*{0,2}/im.test(trimmed)
  ) {
    return false;
  }
  if (
    trimmed.startsWith('{')
    && /"(?:code|statusCode)"\s*:\s*400\b/.test(trimmed)
    && /"status"\s*:\s*"INVALID_ARGUMENT"/i.test(trimmed)
  ) {
    return true;
  }
  const prefix = '(?:(?:[A-Za-z][A-Za-z0-9 _.-]{0,48}|HTTP\\s+400)\\s*:\\s*|HTTP\\s+400\\s+)?';
  return (
    new RegExp(`^(?:⚠\\s*)?${prefix}INVALID_ARGUMENT\\s*\\(\\s*code\\s+400\\s*\\)`, 'i').test(trimmed)
    || new RegExp(`^(?:⚠\\s*)?${prefix}Invalid JSON payload received\\b`, 'i').test(trimmed)
  );
}

export function normalizeAgentName(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return AGENT_ALIASES.get(s) || s;
}

export function getPrivateCacheDir() {
  let base;
  if (process.platform === 'win32') {
    base = process.env.LOCALAPPDATA || process.env.APPDATA || os.tmpdir();
  } else {
    base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  }
  const dir = path.join(base, 'review-gate-cache');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // ignore mkdir race
  }
  return dir;
}

export function getBrokerStatePath() {
  return process.env.REVIEW_GATE_ACP_BROKER_STATE || path.join(getPrivateCacheDir(), 'acp-broker.json');
}

function recordAcpWatchdogDiagnostic(diagnosis = {}, { quiet = false } = {}) {
  const event = {
    ts: new Date().toISOString(),
    runner: 'acp',
    reason: String(diagnosis.reason || 'stalled_no_progress').slice(0, 120),
    pid: Number.isFinite(Number(diagnosis.pid)) ? Number(diagnosis.pid) : 0,
    model: String(diagnosis.model || '').slice(0, 200),
    backend: 'acp',
    stalledAfterMs: Number.isFinite(Number(diagnosis.stalledAfterMs)) ? Number(diagnosis.stalledAfterMs) : 0,
    timeoutMs: Number.isFinite(Number(diagnosis.timeoutMs)) ? Number(diagnosis.timeoutMs) : 0,
    elapsedMs: Number.isFinite(Number(diagnosis.elapsedMs)) ? Number(diagnosis.elapsedMs) : 0,
    lastActivity: String(diagnosis.lastActivity || '').slice(0, 500),
    stderrTail: String(diagnosis.stderrTail || '').replace(/\s+/g, ' ').trim().slice(0, 500),
    action: 'killed'
  };
  try {
    const override = (process.env.REVIEW_GATE_WATCHDOG_FILE || '').trim();
    const baseDir = process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'review-gate')
      : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'review-gate');
    const filePath = override ? path.resolve(override) : path.join(baseDir, 'watchdog-acp.json');
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    let prev = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed?.events)) prev = parsed.events;
    } catch { /* new diagnostics */ }
    fs.writeFileSync(filePath, `${JSON.stringify({ version: 1, runner: 'acp', updatedAt: event.ts, events: [...prev, event].slice(-20) }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch { /* diagnostics are best-effort */ }
  if (!quiet) {
    process.stderr.write(`[Review Gate] Watchdog: acp review stalled for ${event.stalledAfterMs || '?'}ms backend=acp${event.pid > 0 ? ` pid=${event.pid}` : ''} (model=${event.model || 'inherit'}); killed and diagnosed (${event.reason})\n`);
  }
  return event;
}

function assertSafeTargetFile(filePath) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing to overwrite non-regular file or symlink: ${filePath}`);
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`Refusing to overwrite file owned by another user: ${filePath}`);
  }
  return true;
}

export function writeFileAtomic(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSafeTargetFile(filePath);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode, flag: 'wx' });
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      assertSafeTargetFile(filePath);
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
  try {
    if (process.platform === 'win32' && (lastErr?.code === 'EPERM' || lastErr?.code === 'EBUSY')) {
      const exists = assertSafeTargetFile(filePath);
      fs.writeFileSync(filePath, content, exists ? { encoding: 'utf8', mode } : { encoding: 'utf8', mode, flag: 'wx' });
      return;
    }
    throw lastErr || new Error(`Failed to atomically write ${filePath}`);
  } finally {
    try { fs.writeFileSync(tmpPath, '', { encoding: 'utf8', mode }); } catch { /* ignore */ }
    trashFileSafe(tmpPath);
  }
}

function softClearStateFile(statePath, expectedPid, expectedToken) {
  const lock = tryAcquireFileLock(`${statePath}.lock`, { staleMs: 10_000 });
  if (!lock) return; // Replacement broker holds startup lock; do not overwrite.
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const cur = JSON.parse(raw);
    if (cur.pid !== expectedPid || cur.token !== expectedToken) return;
    writeFileAtomic(statePath, JSON.stringify({ stopped: true, pid: expectedPid, stoppedAt: Date.now() }));
  } catch {
    // already missing or replaced
  } finally {
    lock.release();
  }
}

function extractToolInfo(req) {
  const params = req?.params || req || {};
  const tc = params.toolCall || params.tool_call || {};
  const directCandidates = [tc.name, tc.toolName, params.toolName, params.name];
  for (const c of directCandidates) {
    if (typeof c === 'string' && c.trim()) return { name: c.trim(), fromTitle: false };
  }
  const titleCandidates = [tc.title, params.title];
  for (const c of titleCandidates) {
    if (typeof c === 'string' && c.trim()) return { name: c.trim(), fromTitle: true };
  }
  return { name: '', fromTitle: false };
}

function extractToolName(req) {
  return extractToolInfo(req).name;
}

function extractToolKind(req) {
  const params = req?.params || req || {};
  const tc = params.toolCall || params.tool_call || {};
  const kind = tc.kind || params.kind || '';
  return typeof kind === 'string' ? kind.trim().toLowerCase() : '';
}

const VALID_COLON_MCP_RE = /^[a-z0-9._-]+:[a-z0-9._-]+$/;
const SAFE_MCP_EXACT = new Set(['resolve-library-id', 'query-docs']);

const KNOWN_MCP_PREFIXES = [
  'agy_powertools_external',
  'agy-powertools_external',
  'company_atlassian',
  'company-atlassian',
  'process_tool',
  'process-tool',
  'cloakbrowser',
  'gitnexus',
  'context7',
  'memorix'
];

function parseMcpToolRef(lowerName, mcpPolicy = null) {
  if (lowerName === 'call_mcp_tool' || lowerName === 'list_resources' || lowerName === 'read_resource') {
    return { server: '__generic__', tool: lowerName };
  }
  const parenMatch = lowerName.match(/^mcp\(\s*([a-z0-9._-]+)\s*\/\s*([a-z0-9._:-]+)\s*\)$/);
  if (parenMatch) {
    return { server: parenMatch[1], tool: parenMatch[2] };
  }
  if (lowerName.startsWith('mcp__')) {
    const parts = lowerName.slice(5).split('__');
    if (parts.length >= 2) {
      return { server: parts[0], tool: parts.slice(1).join('__') };
    }
  }
  if (lowerName.startsWith('mcp:')) {
    const parts = lowerName.slice(4).split(':');
    if (parts.length >= 2 && parts[0] && parts[1]) {
      return { server: parts[0], tool: parts.slice(1).join(':') };
    }
  }
  if (lowerName.startsWith('mcp_') && !lowerName.startsWith('mcp__')) {
    const rest = lowerName.slice(4);
    const dynamicPrefixes = [
      ...(Array.isArray(mcpPolicy?.allowServers) ? mcpPolicy.allowServers : []),
      ...(Array.isArray(mcpPolicy?.denyServers) ? mcpPolicy.denyServers : [])
    ]
      .flatMap((s) => {
        const raw = String(s || '').trim().toLowerCase();
        if (!raw) return [];
        return [raw, raw.replace(/-/g, '_'), raw.replace(/_/g, '-'), raw.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')];
      })
      .filter(Boolean);
    const allPrefixes = [...new Set([...dynamicPrefixes, ...KNOWN_MCP_PREFIXES])].sort((a, b) => b.length - a.length);
    for (const prefix of allPrefixes) {
      if (rest.startsWith(`${prefix}_`) && rest.length > prefix.length + 1) {
        return { server: prefix, tool: rest.slice(prefix.length + 1) };
      }
    }
    const parts = rest.split('_');
    if (parts.length >= 2) {
      return { server: parts[0], tool: parts.slice(1).join('_') };
    }
  }
  if (VALID_COLON_MCP_RE.test(lowerName)) {
    const colonIdx = lowerName.indexOf(':');
    return { server: lowerName.slice(0, colonIdx), tool: lowerName.slice(colonIdx + 1) };
  }
  return null;
}

/**
 * Returns true if an ACP session/request_permission payload should be denied
 * under strict read-only review mode (fail-closed for unknown/fetch tools and disallowed MCP servers).
 */
function canonicalMcpServerKey(s) {
  return String(s || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

const DEFAULT_DENY_MCP_CANON = new Set([...DEFAULT_DENY_MCP_SERVERS].map(canonicalMcpServerKey));

export function isWritePermissionRequest(req, mcpPolicy = null) {
  const kind = extractToolKind(req);
  if (kind && ['edit', 'delete', 'move', 'write', 'terminal', 'shell', 'fetch'].includes(kind)) {
    return true;
  }

  const { name, fromTitle } = extractToolInfo(req);
  if (!name) return true; // Fail-closed when tool cannot be identified

  // Only allow explicit tool names (not free-text titles) to bypass kind="execute" into MCP policy checks.
  if (kind === 'execute' && fromTitle) {
    return true;
  }

  const lower = name.toLowerCase();
  const titleHead = fromTitle ? ((lower.split(/\s+/)[0] || '').replace(/:+$/, '')) : lower;
  const mcpRef = parseMcpToolRef(fromTitle ? titleHead : lower, mcpPolicy);
  if (mcpRef) {
    const mode = String(mcpPolicy?.mode || 'readonly').trim().toLowerCase();
    if (mode === 'off') return true;
    const params = req?.params || req || {};
    let rawArgs = params.toolCall?.rawInput || params.tool_call?.rawInput || params.arguments || {};
    if (typeof rawArgs === 'string') {
      try { rawArgs = JSON.parse(rawArgs); } catch { return true; }
    }
    if (!rawArgs || typeof rawArgs !== 'object') rawArgs = {};
    let resolvedServer = mcpRef.server;
    let resolvedTool = mcpRef.tool;
    if (mcpRef.tool === 'call_mcp_tool') {
      resolvedServer = String(rawArgs.ServerName || rawArgs.serverName || rawArgs.server || '').trim().toLowerCase();
      resolvedTool = String(rawArgs.ToolName || rawArgs.toolName || rawArgs.tool || '').trim().toLowerCase();
      if (!resolvedServer || !resolvedTool) return true; // Fail-closed on malformed call_mcp_tool args
    }
    const serverName = resolvedServer === '__generic__'
      ? String(rawArgs.ServerName || rawArgs.serverName || rawArgs.server || '').trim()
      : resolvedServer;
    const serverCanon = canonicalMcpServerKey(serverName);
    const keepAll = Boolean(mcpPolicy?.keepAllServers);
    const allowList = Array.isArray(mcpPolicy?.allowServers) ? mcpPolicy.allowServers.map(canonicalMcpServerKey).filter(Boolean) : [];
    const hasExplicitDeny = Array.isArray(mcpPolicy?.denyServers);
    const denyList = hasExplicitDeny ? mcpPolicy.denyServers.map(canonicalMcpServerKey).filter(Boolean) : [];
    if (!keepAll) {
      if (resolvedServer === '__generic__' && !serverCanon && (allowList.length > 0 || denyList.length > 0 || !hasExplicitDeny)) {
        return true;
      }
      if (serverCanon && denyList.includes(serverCanon)) return true;
      if (allowList.length > 0 && !allowList.includes(serverCanon)) return true;
      if (allowList.length === 0 && !hasExplicitDeny && serverCanon && DEFAULT_DENY_MCP_CANON.has(serverCanon)) return true;
    }
    if (resolvedTool === 'list_resources' || resolvedTool === 'read_resource') return false;
    if (SAFE_MCP_EXACT.has(resolvedTool)) return false;
    if (serverCanon === 'gitnexus' && GITNEXUS_READONLY_TOOLS.has(resolvedTool)) return false;
    if (serverCanon === 'processtool') {
      return !['proc_search', 'proc_outline', 'proc_slice'].includes(resolvedTool);
    }
    if (/^byom_(?:status|stats|routes|models)$/.test(resolvedTool)) return false;
    if (WRITE_OR_EXEC_TOOL_RE.test(resolvedTool)) return true;
    const strippedTool = resolvedTool.replace(/^(?:jira|confluence|memorix)_/, '');
    if (READONLY_MCP_VERB_RE.test(resolvedTool) || READONLY_MCP_VERB_RE.test(strippedTool) || READONLY_MCP_SUFFIX_RE.test(resolvedTool)) return false;
    return true;
  }

  if (kind === 'execute') {
    return true;
  }

  const checkToken = fromTitle ? titleHead : lower;
  if (fromTitle) {
    const rest = lower.slice(lower.indexOf(titleHead) + titleHead.length).replace(/^:+/, '');
    if (/https?:\/\//i.test(rest) || /^\s*(?:web|url)\b/i.test(rest)) return true;
    if (/^\s*(?:and|&|\/|\+)\s*(?:replace|edit|write|delete|remove|patch|update|modify|exec|run)\b/i.test(rest)) return true;
    if (kind !== 'read' && kind !== 'search') return true;
  }
  if (READONLY_TOOL_EXACT.has(checkToken)) return false;
  if (WRITE_OR_EXEC_TOOL_RE.test(checkToken)) return true;

  // Fail-closed for unknown tools regardless of server-reported kind.
  return true;
}

export function resolveBinary(binName) {
  if (!binName) return null;
  if (path.isAbsolute(binName) || /[\\/]/.test(binName)) {
    const abs = path.resolve(binName);
    const candidates = (process.platform === 'win32' && !/\.(exe|cmd|bat|ps1)$/i.test(abs))
      ? [`${abs}.exe`, `${abs}.cmd`, `${abs}.bat`, `${abs}.ps1`, abs]
      : [abs];
    for (const c of candidates) {
      try {
        if (fs.statSync(c).isFile()) return c;
      } catch { /* try next */ }
    }
    return null;
  }
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const res = spawnSync(cmd, [binName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 5_000
    });
    if (res.status !== 0 || !res.stdout) return null;
    const lines = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (process.platform === 'win32') {
      const exe = lines.find((l) => /\.exe$/i.test(l));
      if (exe) return exe;
      const cmdFile = lines.find((l) => /\.(cmd|bat)$/i.test(l));
      if (cmdFile) return cmdFile;
      const ps1 = lines.find((l) => /\.ps1$/i.test(l));
      if (ps1) return ps1;
    }
    return lines[0] || null;
  } catch {
    return null;
  }
}

function quoteCmdArg(arg) {
  const s = String(arg ?? '').replace(/[\r\n\0]/g, ' ');
  if (!s) return '""';
  if (!/[\s"&|<>^(),;=%!]/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

export function buildSpawnSpec(command, args = []) {
  if (process.platform === 'win32') {
    if (/\.(cmd|bat)$/i.test(command)) {
      const inner = [quoteCmdArg(command), ...args.map(quoteCmdArg)].join(' ');
      return {
        cmd: process.env.COMSPEC || 'cmd.exe',
        args: ['/d', '/s', '/c', `"${inner}"`],
        shell: false,
        windowsVerbatimArguments: true
      };
    }
    if (/\.ps1$/i.test(command)) {
      const pwshBin = resolveBinary('pwsh') || resolveBinary('powershell.exe') || 'powershell.exe';
      return {
        cmd: pwshBin,
        args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', command, ...args],
        shell: false,
        windowsVerbatimArguments: false
      };
    }
  }
  return { cmd: command, args, shell: false, windowsVerbatimArguments: false };
}

export function resolveAcpCommand(agent, opts = {}) {
  const normalized = normalizeAgentName(agent);
  if (opts.customCommand && Array.isArray(opts.customCommand) && opts.customCommand.length > 0) {
    const [command, ...args] = opts.customCommand;
    return { agent: normalized, command, args, resolvedPath: command };
  }
  const spec = DEFAULT_ACP_SPECS[normalized];
  if (!spec) return null;

  const envKey = `REVIEW_GATE_ACP_BIN_${normalized.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const binOverride = (opts.bin || (!opts.ignoreEnvBin ? process.env[envKey] : '') || '').trim();
  const binName = binOverride || spec.bin;
  const resolved = resolveBinary(binName);
  if (!resolved) return null;

  const args = [...spec.args];
  if (normalized === 'antigravity' && opts.agentName) {
    const idx = args.indexOf('--agent');
    if (idx >= 0 && idx + 1 < args.length) args[idx + 1] = opts.agentName;
  }
  if (normalized === 'omp' && opts.model) {
    args.push('--model', String(opts.model));
  }

  return { agent: normalized, command: resolved, args, resolvedPath: resolved };
}

export function extractTextFromUpdate(params) {
  const update = params?.update || params || {};
  const parts = [];
  const type = update.sessionUpdate || update.type || '';
  if (type === 'agent_message_chunk' || type === 'message_chunk' || type === 'assistant_message' || type === 'agent_message' || type === 'text_delta') {
    const content = update.content;
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const item of content) {
        if (item?.type === 'text' && typeof item.text === 'string') parts.push(item.text);
      }
    } else if (content && typeof content === 'object') {
      if (content.type === 'text' && typeof content.text === 'string') parts.push(content.text);
    }
    if (parts.length === 0 && typeof update.delta === 'string') parts.push(update.delta);
    if (parts.length === 0 && typeof update.text === 'string') parts.push(update.text);
  } else if (typeof update.text === 'string' && !type) {
    parts.push(update.text);
  }
  return parts.join('');
}

export function pickPermissionOption(params, allow) {
  const options = Array.isArray(params?.options) ? params.options : [];
  if (allow) {
    const once = options.find((o) => /\ballow_once\b/i.test(String(o.kind || o.optionId || o.id || '')));
    if (once) return { outcome: { outcome: 'selected', optionId: once.optionId || once.id } };
    const safeAllow = options.find((o) => !/always/i.test(String(o.kind || o.optionId || o.id || '')) && /\ballow\b/i.test(String(o.kind || o.optionId || o.id || '')));
    if (safeAllow) return { outcome: { outcome: 'selected', optionId: safeAllow.optionId || safeAllow.id } };
    return { outcome: { outcome: 'cancelled' } };
  }
  const rejectOnce = options.find((o) => /\breject_once\b/i.test(String(o.kind || o.optionId || o.id || '')));
  if (rejectOnce) return { outcome: { outcome: 'selected', optionId: rejectOnce.optionId || rejectOnce.id } };
  const rejectOpt = options.find((o) => /reject|deny|cancel/i.test(String(o.kind || o.optionId || o.id || '')));
  if (rejectOpt) return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId || rejectOpt.id } };
  return { outcome: { outcome: 'cancelled' } };
}

function killProcessTree(proc) {
  if (!proc || !proc.pid) return;
  if (process.platform === 'win32') {
    try {
      const tk = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      });
      tk.on('error', () => {
        try { proc.kill('SIGTERM'); } catch { /* already gone */ }
      });
      tk.unref?.();
      return;
    } catch {
      // fall through
    }
  }
  try {
    if (process.platform !== 'win32') {
      process.kill(-proc.pid, 'SIGTERM');
      const t = setTimeout(() => {
        try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* already gone */ }
      }, 2_000);
      t.unref?.();
      return;
    }
    proc.kill('SIGTERM');
  } catch {
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
  }
}

export class AcpStdioClient {
  constructor({
    command,
    args = [],
    cwd = process.cwd(),
    env = {},
    initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
    readOnly = true,
    mcpPolicy = null,
    permissionPolicy = null,
    stripEnvKeys = [],
    envAllowlist = null
  }) {
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.initTimeoutMs = initTimeoutMs;
    this.readOnly = readOnly;
    this.mcpPolicy = mcpPolicy;
    this.permissionPolicy = typeof permissionPolicy === 'function' ? permissionPolicy : null;
    this.stripEnvKeys = Array.isArray(stripEnvKeys) ? stripEnvKeys.map((k) => String(k).toLowerCase()).filter(Boolean) : [];
    this.envAllowlist = Array.isArray(envAllowlist)
      ? {
          exact: new Set(envAllowlist.filter((k) => !String(k).endsWith('*')).map((k) => String(k).toLowerCase())),
          prefixes: envAllowlist.filter((k) => String(k).endsWith('*')).map((k) => String(k).slice(0, -1).toLowerCase())
        }
      : null;
    this.lastActivityAt = Date.now();
    this.modelAppliedViaCli = args.includes('--model');
    this.lastModel = '';
    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stderrChunks = [];
    this.activeTextChunks = null;
    this.activeFullMessage = '';
    this.sessionId = null;
    this.rounds = 0;
    this.closed = false;
    this.deniedTools = [];
    this.lastUsedAt = Date.now();
    this.inFlight = 0;
    this._queue = Promise.resolve();
    this._stallState = null;
    this._progress = null;
  }

  _touchActivity() {
    this.lastUsedAt = Date.now();
  }

  _resetProgress(graceMs = 0, { ttftTimeoutMs = 0, toolLoopRepeat = 4, toolLoopWindowMs = 120_000 } = {}) {
    const rawLoopRepeat = Number(toolLoopRepeat);
    this._progress = {
      activeTools: new Map(),
      signatureTimes: new Map(),
      signatureTotals: new Map(),
      thinkingChars: 0,
      outputChars: 0,
      firstProgressAt: 0,
      lastProgressAt: Date.now(),
      graceMs: Math.max(0, Number(graceMs) || 0),
      ttftTimeoutMs: Number(ttftTimeoutMs) > 0 ? Math.floor(Number(ttftTimeoutMs)) : 0,
      loopWindowMs: Number(toolLoopWindowMs) > 0 ? Math.floor(Number(toolLoopWindowMs)) : 120_000,
      loopRepeat: rawLoopRepeat === 0 ? 0 : (rawLoopRepeat >= 2 ? Math.floor(rawLoopRepeat) : 4)
    };
  }

  _probeAdapterAlive(timeoutMs = 5000) {
    if (this.closed || !this.proc) return Promise.resolve(false);
    const waitMs = Math.max(200, Math.min(5000, Math.floor(Number(timeoutMs) || 5000)));
    return new Promise((resolve) => {
      let ping;
      try {
        ping = this.request('$/ping', {}, waitMs);
      } catch {
        resolve(false);
        return;
      }
      ping.then(
        () => resolve(true),
        (err) => resolve(/^ACP RPC error\b/i.test(String(err?.message || '')))
      );
    });
  }

  _armStall(delayOverride = 0) {
    const st = this._stallState;
    if (!st || st.done) return;
    if (st.timer) clearTimeout(st.timer);
    st.timer = null;
    const prog = this._progress;
    const delay = Number(delayOverride) > 0
      ? Number(delayOverride)
      : (prog && prog.activeTools.size > 0 && prog.graceMs > 0 ? prog.graceMs : st.timeoutMs);
    st.generation = (st.generation || 0) + 1;
    const gen = st.generation;
    st.timer = setTimeout(() => {
      st.timer = null;
      if (st.done || st.generation !== gen) return;
      if (st.forceReason) {
        st.done = true;
        st.onStall(st.forceReason);
        return;
      }
      const reason = !prog || !prog.firstProgressAt ? 'no_first_progress' : 'no_meaningful_progress';
      const probeBase = Math.min(st.timeoutMs, delay || st.timeoutMs);
      const probeBudget = Math.min(5000, Math.max(200, Math.floor(probeBase / 2)));
      this._probeAdapterAlive(probeBudget).then((alive) => {
        if (st.done || st.generation !== gen) return;
        if (!alive) {
          st.done = true;
          st.onStall(reason);
          return;
        }
        st.aliveExtensions = (st.aliveExtensions || 0) + 1;
        this._armStall(0);
      });
    }, delay);
    st.timer.unref?.();
  }

  _markProgress(reason = 'progress') {
    const now = Date.now();
    this.lastUsedAt = now;
    this.lastActivityAt = now;
    const prog = this._progress;
    if (prog) {
      if (!prog.firstProgressAt) prog.firstProgressAt = now;
      prog.lastProgressAt = now;
      this._armStall(prog.activeTools.size > 0 ? prog.graceMs : 0);
    }
  }

  _noteToolSignature(signature) {
    const prog = this._progress;
    if (!prog) return;
    const now = Date.now();
    const sig = String(signature || '').slice(0, 300);
    const total = (prog.signatureTotals.get(sig) || 0) + 1;
    prog.signatureTotals.set(sig, total);
    const arr = (prog.signatureTimes.get(sig) || []).filter((ts) => now - ts <= prog.loopWindowMs);
    arr.push(now);
    prog.signatureTimes.set(sig, arr);
    if (prog.loopRepeat > 0 && arr.length >= prog.loopRepeat) {
      this._lastLoopSig = sig;
      const st = this._stallState;
      if (st && !st.done) {
        st.forceReason = 'repeated_tool_loop';
        st.done = true;
        if (st.timer) clearTimeout(st.timer);
        st.timer = null;
        st.onStall('repeated_tool_loop');
      }
      return;
    }
    if (total === 1) this._markProgress('tool_start');
    else this._armStall(prog.activeTools.size > 0 ? prog.graceMs : 0);
  }

  _handleSessionUpdate(update) {
    const prog = this._progress;
    if (!prog) return;
    const updType = String(update?.sessionUpdate || update?.type || '').toLowerCase();
    const contentText = (() => {
      const content = update?.content;
      if (typeof content === 'string') return content;
      if (Array.isArray(content)) return content.map((c) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('');
      if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
      if (typeof update?.delta === 'string') return update.delta;
      return typeof update?.text === 'string' ? update.text : '';
    })();
    if (updType === 'tool_call' || updType === 'tool_call_update') {
      const key = String(update?.toolCallId || update?.id || update?.title || update?.kind || '').trim();
      const status = String(update?.status || '').toLowerCase();
      if (status === 'completed' || status === 'failed' || status === 'error') {
        if (key) prog.activeTools.delete(key);
        this._armStall(prog.activeTools.size > 0 ? prog.graceMs : 0);
        return;
      }
      if (key) {
        const rawInput = update?.rawInput || update?.input || {};
        const sigParts = [];
        for (const k of ['file_path', 'filePath', 'path', 'pattern', 'query', 'command', 'offset', 'start_line', 'startLine', 'line', 'limit']) {
          if (rawInput && rawInput[k] !== undefined && rawInput[k] !== null && rawInput[k] !== '') sigParts.push(String(rawInput[k]).replace(/\s+/g, ' ').trim());
        }
        let inputFingerprint = sigParts.join('|');
        if (!inputFingerprint && rawInput && typeof rawInput === 'object' && Object.keys(rawInput).length > 0) {
          try { inputFingerprint = JSON.stringify(rawInput).slice(0, 300); } catch {}
        }
        const toolTitle = String(update?.title || update?.name || update?.tool || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        if (!inputFingerprint && !toolTitle) return;
        const sig = `tool:${update?.kind || ''}:${toolTitle}:${inputFingerprint}`;
        const prev = prog.activeTools.get(key);
        if (prev === sig) return;
        prog.activeTools.set(key, sig);
        if (inputFingerprint) {
          this._noteToolSignature(sig);
        } else {
          const total = (prog.signatureTotals.get(sig) || 0) + 1;
          prog.signatureTotals.set(sig, total);
          if (total === 1) this._markProgress('tool_start');
          else this._armStall(prog.activeTools.size > 0 ? prog.graceMs : 0);
        }
      }
      return;
    }
    if (updType.includes('thought') || updType.includes('thinking') || updType.includes('reasoning')) {
      if (contentText) {
        prog.thinkingChars += contentText.length;
        this._markProgress('thinking');
      }
      return;
    }
    if (updType.includes('message') || updType.includes('text') || updType.includes('delta')) {
      if (contentText) {
        prog.outputChars += contentText.length;
        this._markProgress('text');
      }
      return;
    }
    if (updType.includes('plan') || updType.includes('step') || updType.includes('mode') || updType.includes('config')) {
      this._markProgress('step');
    }
  }

  _clearStallTimer() {
    const st = this._stallState;
    if (!st) return;
    st.done = true;
    if (st.timer) clearTimeout(st.timer);
    st.timer = null;
    this._stallState = null;
    this._progress = null;
  }

  async start(deadline = null) {
    if (this.closed) throw new Error('ACP client is closed');
    if (this.proc) return;
    const initTimeout = deadline ? Math.min(this.initTimeoutMs, deadline - Date.now()) : this.initTimeoutMs;
    if (initTimeout <= 0) throw new Error('ACP request timeout before start');
    const spec = buildSpawnSpec(this.command, this.args);
    const STRIP_ENV_KEYS = new Set([
      'review_gate_config',
      'omp_review_gate_config',
      'opencode_review_gate_config',
      'antigravity_ls_address',
      'antigravity_csrf_token',
      'antigravity_conversation_id'
    ]);
    const childEnv = {};
    const stripKeys = new Set(this.stripEnvKeys);
    for (const [k, v] of Object.entries(process.env)) {
      const lower = k.toLowerCase();
      if (this.envAllowlist) {
        const allowed = this.envAllowlist.exact.has(lower) || this.envAllowlist.prefixes.some((p) => lower.startsWith(p));
        if (!allowed) continue;
      }
      if (STRIP_ENV_KEYS.has(lower) || stripKeys.has(lower)) continue;
      childEnv[k] = v;
    }
    Object.assign(childEnv, this.env, {
      REVIEW_GATE_WORKER: '1',
      REVIEW_GATE_SKIP: '1',
      REVIEW_GATE_MCP: String(this.mcpPolicy?.mode || 'readonly').trim().toLowerCase(),
      REVIEW_GATE_KEEP_MCP: this.mcpPolicy?.keepAllServers ? '1' : '0'
    });
    if (!Object.keys(childEnv).some((k) => k.toLowerCase() === 'claude_code_thinking_display')) {
      childEnv.CLAUDE_CODE_THINKING_DISPLAY = 'summarized';
    }
    if (this.readOnly) {
      childEnv.REVIEW_GATE_READONLY = '1';
    } else {
      for (const key of Object.keys(childEnv)) {
        if (key.toLowerCase() === 'review_gate_readonly') delete childEnv[key];
      }
    }
    this.proc = spawn(spec.cmd, spec.args, {
      cwd: this.cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: spec.shell,
      detached: process.platform !== 'win32',
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      windowsHide: true
    });
    this.proc.stdin.on('error', () => {});

    this.proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      this.stderrChunks.push(text);
      if (this.stderrChunks.length > 50) this.stderrChunks.shift();
      this._stderrLineBuf = (this._stderrLineBuf || '') + text;
      const lines = this._stderrLineBuf.split(/\r?\n/);
      this._stderrLineBuf = lines.pop() || '';
      const checkLine = (rawLine) => {
        if (this.pending.size === 0) return false;
        const normalized = String(rawLine || '').replace(/\s+/g, ' ').trim();
        if (!normalized || /\btransient\b/i.test(normalized)) return false;
        const match = STDERR_QUOTA_FAILFAST_RE.exec(normalized);
        if (!match) return false;
        const start = Math.max(0, match.index - 60);
        const snippet = normalized.slice(start, start + 300);
        this._rejectAllPending(new Error(`ACP quota/429 fail-fast: ${snippet}`));
        this.close();
        return true;
      };
      for (const line of lines) {
        if (checkLine(line)) return;
      }
      if (this._stderrLineBuf && checkLine(this._stderrLineBuf)) {
        this._stderrLineBuf = '';
        return;
      }
      this.lastUsedAt = Date.now();
    });

    this.proc.on('close', (code, signal) => {
      this.closed = true;
      this.proc = null;
      const err = new Error(`ACP process exited (code=${code}, signal=${signal})${this.stderrTail()}`);
      this._rejectAllPending(err);
    });

    this.proc.on('error', (err) => {
      this.closed = true;
      this._rejectAllPending(err);
    });

    this.rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => this._handleLine(line));

    try {
      await this.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'review-gate-acp-broker', version: '1.0.0' }
      }, initTimeout);
    } catch (err) {
      this.close();
      throw err;
    }
  }

  _rejectAllPending(err) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  stderrTail() {
    const tail = this.stderrChunks.join('').trim();
    return tail ? `: ${tail.slice(-600)}` : '';
  }

  _send(msg) {
    if (!this.proc || !this.proc.stdin || this.closed) {
      throw new Error('ACP client is closed');
    }
    this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  _handleLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed || !trimmed.startsWith('{')) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && !msg.method) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        let dataDetail = '';
        if (msg.error.data !== undefined) {
          try {
            const raw = typeof msg.error.data === 'string' ? msg.error.data : JSON.stringify(msg.error.data);
            if (raw) dataDetail = ` | data=${raw.slice(0, 600)}`;
          } catch { /* ignore */ }
        }
        entry.reject(new Error(`ACP RPC error (${msg.error.code}): ${msg.error.message || JSON.stringify(msg.error)}${dataDetail}${this.stderrTail()}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.method && !hasId) {
      if (msg.method === 'session/update' && this.activeTextChunks) {
        const updType = String(msg.params?.update?.sessionUpdate || msg.params?.update?.type || msg.params?.sessionUpdate || '');
        this._handleSessionUpdate(msg.params?.update || msg.params);
        const text = extractTextFromUpdate(msg.params);
        if (text) {
          if (updType === 'agent_message' || updType === 'assistant_message') {
            this.activeFullMessage = text;
          } else {
            this.activeTextChunks.push(text);
          }
        }
        if (typeof this.activeOnUpdate === 'function') {
          try { this.activeOnUpdate(msg.params?.update || msg.params); } catch { /* ignore observer error */ }
        }
      }
      return;
    }

    if (msg.method && hasId) {
      if (msg.method === 'session/request_permission') {
        this._markProgress('permission');
        if (this.permissionPolicy) {
          Promise.resolve()
            .then(() => this.permissionPolicy(msg))
            .then((decision) => {
              const allow = typeof decision === 'boolean' ? decision : Boolean(decision?.allow);
              if (!allow) {
                this.deniedTools.push(extractToolName(msg) || extractToolKind(msg) || 'unknown');
              }
              this._send({ jsonrpc: '2.0', id: msg.id, result: pickPermissionOption(msg.params, allow) });
            })
            .catch(() => {
              this.deniedTools.push(extractToolName(msg) || extractToolKind(msg) || 'unknown');
              try {
                this._send({ jsonrpc: '2.0', id: msg.id, result: pickPermissionOption(msg.params, false) });
              } catch { /* ignore write error on closing pipe */ }
            });
          return;
        }
        const deny = this.readOnly ? isWritePermissionRequest(msg, this.mcpPolicy) : false;
        if (deny) {
          this.deniedTools.push(extractToolName(msg) || extractToolKind(msg) || 'unknown');
        }
        try {
          this._send({ jsonrpc: '2.0', id: msg.id, result: pickPermissionOption(msg.params, !deny) });
        } catch {
          // ignore write error on closing pipe
        }
        return;
      }
      try {
        this._send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not allowed in read-only review broker: ${msg.method}` }
        });
      } catch {
        // ignore
      }
    }
  }

  request(method, params = {}, timeoutMs = DEFAULT_PROMPT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error('ACP client is closed'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request timeout after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async ensureSession({ cwd, mcpServers = [], model = '', effort = '', deadline = null } = {}) {
    this.lastModel = String(model || this.lastModel || '');
    if (this.sessionId) return { sessionId: this.sessionId, reused: true };
    const stepCap = (cap) => {
      if (!deadline) return cap;
      const rem = deadline - Date.now();
      if (rem <= 0) throw new Error('ACP request timeout during ensureSession');
      return Math.min(cap, rem);
    };
    const result = await this.request('session/new', {
      cwd: cwd || this.cwd,
      mcpServers: Array.isArray(mcpServers) ? mcpServers : []
    }, stepCap(this.initTimeoutMs));
    const newSessionId = result?.sessionId || result?.session_id || '';
    if (!newSessionId) {
      throw new Error(`ACP session/new did not return sessionId: ${JSON.stringify(result)}`);
    }
    if (model && !this.modelAppliedViaCli) {
      const currentModelId = result?.models?.currentModelId || result?.modelId || '';
      if (currentModelId !== model) {
        try {
          await this.request('session/set_model', { sessionId: newSessionId, modelId: model }, stepCap(this.initTimeoutMs));
        } catch (err) {
          const isMethodNotFound = /\(-32601\)|method not found/i.test(err?.message || '');
          if (isMethodNotFound) {
            await this.request('session/set_config_option', { sessionId: newSessionId, configId: 'model', value: model }, stepCap(this.initTimeoutMs));
          } else {
            throw err;
          }
        }
      }
    }
    if (effort) {
      try {
        await this.request('session/set_config_option', { sessionId: newSessionId, configId: 'effort', value: effort }, stepCap(this.initTimeoutMs));
      } catch (err) {
        if (this.closed || /ACP quota\/429 fail-fast/i.test(err?.message || '')) {
          throw err;
        }
        // Optional config option
      }
    }
    this.sessionId = newSessionId;
    return { sessionId: this.sessionId, reused: false };
  }

  prompt(opts) {
    this.inFlight += 1;
    const run = async () => {
      try {
        return await this._runPrompt(opts);
      } finally {
        this.inFlight = Math.max(0, this.inFlight - 1);
        this.lastUsedAt = Date.now();
      }
    };
    const next = this._queue.then(run, run);
    this._queue = next.catch(() => {});
    return next;
  }

  async _runPrompt({ text, cwd, mcpServers = [], mcpPolicy, model = '', effort = '', timeoutMs = DEFAULT_PROMPT_TIMEOUT_MS, stallTimeoutMs = 0, nudgeTimeoutMs = 0, ttftTimeoutMs = 0, toolGraceMs = undefined, toolLoopRepeat = 4, toolLoopWindowMs = 0, onUpdate = null }) {
    if (mcpPolicy !== undefined) this.mcpPolicy = mcpPolicy;
    this.activeTextChunks = [];
    this.activeFullMessage = '';
    this.activeOnUpdate = typeof onUpdate === 'function' ? onUpdate : null;
    this.deniedTools = [];
    this.stderrChunks = [];
    this._stderrLineBuf = '';
    this._lastLoopSig = '';
    this.lastUsedAt = Date.now();
    const deadline = Date.now() + Math.max(1_000, timeoutMs);
    try {
      await this.start(deadline);
      const { sessionId, reused } = await this.ensureSession({ cwd, mcpServers, model, effort, deadline });
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw new Error(`ACP request timeout after ${timeoutMs}ms: ensureSession`);
      const effectiveStallMs = Number(stallTimeoutMs) > 0 ? Math.max(200, Math.floor(Number(stallTimeoutMs))) : 0;
      const effectiveTtftMs = Number(ttftTimeoutMs) > 0 ? Math.max(200, Math.floor(Number(ttftTimeoutMs))) : 0;
      const effectiveToolGraceMs = (toolGraceMs !== undefined && toolGraceMs !== null && Number.isFinite(Number(toolGraceMs)) && Number(toolGraceMs) >= 0)
        ? Math.floor(Number(toolGraceMs))
        : undefined;
      const rawLoopRepeat = Number(toolLoopRepeat);
      const effectiveLoopRepeat = rawLoopRepeat === 0 ? 0 : (rawLoopRepeat >= 2 ? Math.floor(rawLoopRepeat) : 4);
      const effectiveLoopWindowMs = Number(toolLoopWindowMs) > 0 ? Math.floor(Number(toolLoopWindowMs)) : 120_000;
      const promptStartedAt = Date.now();
      const sendPromptOnce = async (promptText, reqTimeoutMs) => {
        const useStall = effectiveStallMs > 0 && effectiveStallMs < reqTimeoutMs;
        const promptPromise = this.request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: String(promptText || '') }]
        }, reqTimeoutMs);
        if (useStall) {
          let stallReject = null;
          const stallPromise = new Promise((_, reject) => {
            stallReject = reject;
          });
          this._stallState = {
            timeoutMs: effectiveStallMs,
            done: false,
            timer: null,
            forceReason: '',
            onStall: (stallReason = 'no_activity') => {
              const loopDetail = stallReason === 'repeated_tool_loop' && this._lastLoopSig ? ` sig=${this._lastLoopSig}` : '';
              const err = new Error(`ACP stalled (${stallReason}${loopDetail} after ${effectiveStallMs}ms)${this.stderrTail()}`);
              try {
                recordAcpWatchdogDiagnostic({
                  reason: 'stalled_no_progress',
                  pid: this.proc?.pid || 0,
                  model: this.lastModel,
                  stalledAfterMs: effectiveStallMs,
                  timeoutMs: reqTimeoutMs,
                  elapsedMs: Date.now() - promptStartedAt,
                  lastActivity: `${stallReason}${this.lastActivityAt ? ` @ ${new Date(this.lastActivityAt).toISOString()}` : ''}`,
                  stderrTail: this.stderrTail().replace(/^:\s*/, '')
                }, { quiet: process.env.REVIEW_GATE_QUIET === '1' || process.env.REVIEW_GATE_QUIET === 'true' });
              } catch { /* diagnostics are best-effort */ }
              stallReject(err);
              this.close();
            }
          };
          const trackerGraceMs = effectiveToolGraceMs !== undefined ? effectiveToolGraceMs : effectiveStallMs * 2;
          this._resetProgress(trackerGraceMs, {
            ttftTimeoutMs: effectiveTtftMs,
            toolLoopRepeat: effectiveLoopRepeat,
            toolLoopWindowMs: effectiveLoopWindowMs
          });
          this._armStall(effectiveTtftMs > 0 ? effectiveTtftMs : effectiveStallMs);
          try {
            return await Promise.race([promptPromise, stallPromise]);
          } finally {
            this._clearStallTimer();
            promptPromise.catch(() => {});
          }
        }
        return await promptPromise;
      };
      const extractResultText = (resObj) => {
        const chunked = this.activeTextChunks.join('').trim();
        const fullMsg = String(this.activeFullMessage || '').trim();
        let out = chunked || fullMsg;
        if (fullMsg && chunked && fullMsg.length > chunked.length && fullMsg.includes(chunked)) {
          out = fullMsg;
        }
        if (!out && typeof resObj?.text === 'string') out = resObj.text.trim();
        if (!out && Array.isArray(resObj?.content)) {
          out = resObj.content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('').trim();
        }
        return out;
      };
      let result = await sendPromptOnce(text, remainingMs);
      this.rounds += 1;
      this.lastUsedAt = Date.now();
      let combined = extractResultText(result);
      let stopReason = result?.stopReason || null;
      let isOkStop = !stopReason || /^(?:end_turn|stop|complete|completed)$/i.test(String(stopReason));
      if (!combined && isOkStop && !this.closed && Number(nudgeTimeoutMs) >= 0) {
        const remainingAfterTurn = deadline - Date.now();
        const optNudgeMs = Number(nudgeTimeoutMs);
        const envNudgeMs = Number(process.env.REVIEW_GATE_ACP_NUDGE_TIMEOUT_MS);
        const explicitNudgeMs = Number.isFinite(optNudgeMs) && optNudgeMs >= 15_000
          ? optNudgeMs
          : (Number.isFinite(envNudgeMs) && envNudgeMs >= 15_000 ? envNudgeMs : 0);
        const nudgeCap = explicitNudgeMs > 0
          ? Math.floor(explicitNudgeMs)
          : Math.min(300_000, Math.max(90_000, Math.floor(remainingAfterTurn * 0.25)));
        const nudgeBudgetMs = Math.min(nudgeCap, remainingAfterTurn);
        if (nudgeBudgetMs >= 15_000) {
          this.activeTextChunks = [];
          this.activeFullMessage = '';
          try {
            const nudgeResult = await sendPromptOnce(
              'You ended the previous turn without outputting your final review verdict. Output your complete review verdict now (either exact `OK — no issues` or the full findings list).',
              nudgeBudgetMs
            );
            this.rounds += 1;
            this.lastUsedAt = Date.now();
            combined = extractResultText(nudgeResult);
            stopReason = nudgeResult?.stopReason || null;
            isOkStop = !stopReason || /^(?:end_turn|stop|complete|completed)$/i.test(String(stopReason));
          } catch (nudgeErr) {
            this.close();
            const nudgeMsg = String(nudgeErr?.message || nudgeErr);
            const unwrappedNudge = nudgeMsg.replace(/^ACP\s+(?:RPC\s+error\s*\([^)]*\)|process\s+exited\s*\([^)]*\))\s*:\s*/i, '').trim();
            const isNudgeQuota = (
              isQuotaErrorResponse(nudgeMsg)
              || isQuotaErrorResponse(unwrappedNudge)
              || /ACP\s+quota\/429\s+fail-fast|ACP\s+RPC\s+error\s*\(\s*429\s*\)|\(\s*code\s+429\s*\)|"(?:code|status|statusCode)"\s*:\s*429\b|\b(?:RESOURCE_EXHAUSTED|insufficient[_\s-]+quota|quota(?:\s+has\s+been)?\s+exceeded|rate[_\s.-]?limit(?:ed|[_\s-]+(?:exceeded|error))?|too many requests)\b/i.test(nudgeMsg)
            );
            if (isNudgeQuota || deadline - Date.now() <= 0) {
              throw nudgeErr;
            }
            const safeReason = nudgeMsg
              .replace(/request timeout/gi, 'budget elapsed')
              .replace(/ACP stalled/gi, 'ACP no-activity')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 240);
            return {
              ok: false,
              error: `ACP returned empty output (nudge failed: ${safeReason})${this.stderrTail()}`,
              sessionId,
              reused,
              rounds: this.rounds,
              stopReason,
              deniedTools: [...this.deniedTools]
            };
          }
        }
      }
      if (!combined || !isOkStop) {
        const snippet = combined ? `: ${combined.slice(0, 400)}` : '';
        const baseMsg = !combined ? 'ACP returned empty output' : `ACP stopped with non-complete reason: ${stopReason}`;
        return {
          ok: false,
          error: `${baseMsg}${snippet}${this.stderrTail()}`,
          sessionId,
          reused,
          rounds: this.rounds,
          stopReason,
          deniedTools: [...this.deniedTools]
        };
      }
      if (isQuotaErrorResponse(combined)) {
        return {
          ok: false,
          error: combined,
          sessionId,
          reused,
          rounds: this.rounds,
          stopReason,
          deniedTools: [...this.deniedTools]
        };
      }
      if (isInvalidPayloadErrorResponse(combined)) {
        this.close();
        return {
          ok: false,
          error: combined,
          sessionId,
          reused,
          rounds: this.rounds,
          stopReason,
          deniedTools: [...this.deniedTools]
        };
      }
      return {
        ok: true,
        text: combined,
        sessionId,
        reused,
        rounds: this.rounds,
        stopReason,
        deniedTools: [...this.deniedTools]
      };
    } catch (err) {
      // Close the child on timeout/error so delayed session/update chunks cannot bleed into the next round.
      this.close();
      throw err;
    } finally {
      this.activeTextChunks = null;
    this.activeFullMessage = '';
      this.activeOnUpdate = null;
    }
  }

  close() {
    this.closed = true;
    this._clearStallTimer();
    this._rejectAllPending(new Error('ACP client closed'));
    try { this.rl?.close(); } catch { /* ignore */ }
    const proc = this.proc;
    this.proc = null;
    if (proc && !proc.killed && proc.exitCode === null && proc.signalCode === null) {
      killProcessTree(proc);
    }
  }
}

export function makeSessionKey({ targetAgent, cwd, parentSessionId, model, effort, binKey = '', agentName = '', readOnly = true, mcpPolicy = null, mcpServers = [] }) {
  const normAgent = normalizeAgentName(targetAgent);
  const absCwd = path.resolve(cwd || process.cwd());
  const normCwd = process.platform === 'win32' ? absCwd.toLowerCase() : absCwd;
  const normParent = String(parentSessionId || 'default').trim();
  const normModel = String(model || '').trim();
  const normEffort = String(effort || '').trim();
  const rawBin = String(binKey || '').trim();
  const normBin = process.platform === 'win32' ? rawBin.toLowerCase() : rawBin;
  const normName = String(agentName || '').trim().toLowerCase();
  const mcpHash = crypto.createHash('sha1').update(JSON.stringify({ policy: mcpPolicy || null, servers: mcpServers || [] })).digest('hex').slice(0, 12);
  return `${normAgent}::${normCwd}::${normParent}::${normModel}::${normEffort}::${normBin}::${normName}::${readOnly ? 'ro' : 'rw'}::${mcpHash}`;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readStateFileSafe(statePath) {
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const state = JSON.parse(raw);
    if (state && !state.stopped && Number.isInteger(state.port) && state.token) return state;
  } catch {
    // missing or unreadable
  }
  return null;
}

const WIN_TRASH_FILE_PS = [
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  'foreach ($p in @($env:REVIEW_GATE_TRASH_PATHS | ConvertFrom-Json)) {',
  '  if ($p) { try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin) } catch {} }',
  '}'
].join('; ');

export function trashFileSafe(filePath) {
  if (!filePath) return;
  try {
    if (!fs.lstatSync(filePath).isFile()) return;
  } catch {
    return;
  }
  if (process.platform === 'win32') {
    try {
      spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_TRASH_FILE_PS], {
        encoding: 'utf8',
        timeout: 5_000,
        env: { ...process.env, REVIEW_GATE_TRASH_PATHS: JSON.stringify([filePath]) },
        stdio: ['ignore', 'ignore', 'ignore'],
        windowsHide: true
      });
    } catch { /* ignore */ }
    return;
  }
  if (process.platform === 'darwin') {
    const trashDir = path.join(os.homedir(), '.Trash');
    try {
      fs.mkdirSync(trashDir, { recursive: true });
      fs.renameSync(filePath, path.join(trashDir, `${path.basename(filePath)}.${Date.now()}`));
    } catch { /* ignore */ }
    return;
  }
  for (const [cmd, args] of [['gio', ['trash', filePath]], ['trash-put', [filePath]]]) {
    try {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'ignore', 'ignore'] });
      if (r.status === 0) return;
    } catch { /* ignore */ }
  }
  const xdgTrashFiles = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Trash', 'files');
  try {
    fs.mkdirSync(xdgTrashFiles, { recursive: true });
    fs.renameSync(filePath, path.join(xdgTrashFiles, `${path.basename(filePath)}.${Date.now()}`));
  } catch { /* ignore */ }
}

function isPidAliveLocal(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function trashFileAsync(filePath) {
  if (!filePath) return;
  try {
    if (!fs.lstatSync(filePath).isFile()) return;
  } catch {
    return;
  }
  if (process.platform === 'win32') {
    try {
      const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_TRASH_FILE_PS], {
        detached: true,
        env: { ...process.env, REVIEW_GATE_TRASH_PATHS: JSON.stringify([filePath]) },
        stdio: 'ignore',
        windowsHide: true
      });
      child.on('error', () => {});
      child.unref();
    } catch { /* ignore */ }
    return;
  }
  if (process.platform === 'darwin') {
    const trashDir = path.join(os.homedir(), '.Trash');
    try {
      fs.mkdirSync(trashDir, { recursive: true });
      fs.renameSync(filePath, path.join(trashDir, `${path.basename(filePath)}.${Date.now()}`));
    } catch { /* ignore */ }
    return;
  }
  const xdgTrashFiles = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Trash', 'files');
  try {
    fs.mkdirSync(xdgTrashFiles, { recursive: true });
    fs.renameSync(filePath, path.join(xdgTrashFiles, `${path.basename(filePath)}.${Date.now()}`));
    return;
  } catch { /* fallback to gio on EXDEV */ }
  try {
    const child = spawn('gio', ['trash', filePath], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch { /* ignore */ }
}

function retireLockFile(lockPath) {
  const retiredPath = `${lockPath}.retired.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(lockPath, retiredPath);
      trashFileAsync(retiredPath);
      return true;
    } catch (err) {
      if (err?.code === 'ENOENT') return true;
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') return false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
    }
  }
  return false;
}

function isLockStaleOrDead(lockPath, staleMs, liveStaleMs) {
  try {
    const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const age = Date.now() - (Number(cur?.createdAt) || 0);
    const alive = isPidAliveLocal(cur?.pid);
    const staleLive = alive && liveStaleMs > 0 && age > liveStaleMs;
    return Boolean(cur?.released || !alive || staleLive);
  } catch {
    try {
      const st = fs.statSync(lockPath);
      return Date.now() - st.mtimeMs > Math.min(staleMs, 2_000);
    } catch {
      return false;
    }
  }
}

export function tryAcquireFileLock(lockPath, { staleMs = 15_000, liveStaleMs = 0, token = crypto.randomBytes(8).toString('hex') } = {}) {
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch { /* ignore */ }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return {
        lockPath,
        token,
        release() {
          try {
            const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            if (cur?.pid !== process.pid || cur?.token !== token) return;
            if (!retireLockFile(lockPath)) {
              try {
                writeFileAtomic(lockPath, JSON.stringify({ pid: process.pid, token, released: true, releasedAt: Date.now() }), 0o600);
              } catch { /* ignore */ }
            }
          } catch { /* already gone */ }
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') return null;
      if (!isLockStaleOrDead(lockPath, staleMs, liveStaleMs)) return null;
      // Guard stale/dead reaping so two processes never retire a freshly acquired live lock.
      const reapPath = `${lockPath}.reap`;
      let reapFd = null;
      try {
        reapFd = fs.openSync(reapPath, 'wx', 0o600);
        try { fs.writeFileSync(reapFd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8'); } catch { /* ignore */ }
        if (isLockStaleOrDead(lockPath, staleMs, liveStaleMs)) {
          if (retireLockFile(lockPath)) {
            continue;
          }
        }
      } catch (reapErr) {
        if (reapErr?.code === 'EEXIST') {
          try {
            const st = fs.statSync(reapPath);
            if (Date.now() - st.mtimeMs > 5_000 && retireLockFile(reapPath)) {
              continue;
            }
          } catch { /* ignore */ }
        }
      } finally {
        if (reapFd !== null) {
          try { fs.closeSync(reapFd); } catch { /* ignore */ }
          retireLockFile(reapPath);
        }
      }
      return null;
    }
  }
  return null;
}

export async function acquireFileLockWait(lockPath, { waitMs = 6_000, pollMs = 80, staleMs = 15_000, liveStaleMs = 0 } = {}) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const lock = tryAcquireFileLock(lockPath, { staleMs, liveStaleMs });
    if (lock) return lock;
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(20, deadline - Date.now()))));
  }
  return null;
}

function probeBrokerHealth(state, timeoutMs = 1_500) {
  if (!state || !Number.isInteger(state.port) || !state.token) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(ok);
    };
    const req = http.request({
      host: '127.0.0.1',
      port: state.port,
      path: '/health',
      method: 'GET',
      headers: { 'X-Broker-Token': state.token },
      timeout: timeoutMs
    }, (res) => {
      const chunks = [];
      res.on('error', () => done(false));
      res.on('close', () => { if (!res.complete) done(false); });
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) { done(false); return; }
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          done(
            data?.ok === true
            && Number(data?.protocolVersion) >= ACP_BROKER_PROTOCOL_VERSION
            && data?.capabilities?.quotaDetect === true
            && data?.capabilities?.invalidPayloadDetect === true
            && data?.capabilities?.stallTimeout === true
            && data?.capabilities?.noHttpRequestTimeout === true
            && data?.capabilities?.emptyTurnNudge === true
            && data?.capabilities?.quotaStderrFailFast === true
            && data?.capabilities?.messageStream === true
            && data?.capabilities?.mcpExecuteReadonly === true
            && data?.capabilities?.progressTrackerConfig === true
          );
        } catch {
          done(false);
        }
      });
    });
    const hardTimer = setTimeout(() => {
      req.destroy();
      done(false);
    }, timeoutMs + 500);
    hardTimer.unref?.();
    req.on('timeout', () => { req.destroy(); done(false); });
    req.on('error', () => done(false));
    req.end();
  });
}

export async function startBrokerServer({
  statePath = getBrokerStatePath(),
  idleTimeoutMinutes = DEFAULT_IDLE_TIMEOUT_MINUTES,
  maxSessions = 8,
  port = 0,
  token = crypto.randomBytes(24).toString('hex'),
  handleSignals = false,
  exitOnIdle = false,
  forceReadOnly = false,
  allowCustomCommand = false
} = {}) {
  let startupLock = null;
  const releaseStartupLock = () => {
    if (!startupLock) return;
    const l = startupLock;
    startupLock = null;
    l.release();
  };
  if (exitOnIdle) {
    startupLock = await acquireFileLockWait(`${statePath}.lock`, { waitMs: 8_000, pollMs: 80, staleMs: 15_000 });
    let existing = null;
    let healthy = false;
    try {
      existing = readStateFileSafe(statePath);
      healthy = existing ? await probeBrokerHealth(existing) : false;
    } catch {
      releaseStartupLock();
      throw new Error('Failed during broker health check');
    }
    if (healthy) {
      releaseStartupLock();
      return { server: null, state: existing, alreadyRunning: true, stop: async () => {}, closeAll: () => {}, close: () => {} };
    }
    if (!startupLock) {
      return { server: null, state: existing || null, alreadyRunning: true, stop: async () => {}, closeAll: () => {}, close: () => {} };
    }
  }
  const sessions = new Map();
  const activeEntries = new Set();
  const sessionPoolCap = Math.max(1, Number(maxSessions) || 8);
  let isStopping = false;
  let isDraining = false;
  let lastActivityAt = Date.now();
  let brokerInFlight = 0;
  const idleMs = Math.max(1, Number(idleTimeoutMinutes) || DEFAULT_IDLE_TIMEOUT_MINUTES) * 60_000;

  const closeSession = (key, { includeActive = true } = {}) => {
    let closedAny = false;
    const entry = sessions.get(key);
    if (entry) {
      entry.invalidated = true;
      entry.client.close();
      sessions.delete(key);
      closedAny = true;
    }
    if (includeActive) {
      for (const active of activeEntries) {
        if (active.key === key) {
          active.invalidated = true;
          active.client.close();
          closedAny = true;
        }
      }
    }
    return closedAny;
  };

  const closeAllIdleSessions = () => {
    for (const [key, e] of [...sessions.entries()]) {
      if (e.client.inFlight === 0) closeSession(key, { includeActive: false });
    }
  };

  const closeAll = () => {
    for (const key of [...sessions.keys()]) closeSession(key);
    for (const entry of activeEntries) {
      entry.invalidated = true;
      entry.client.close();
    }
  };

  const server = http.createServer(async (req, res) => {
    const providedToken = req.headers['x-broker-token'];
    if (providedToken !== token) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return;
    }
    lastActivityAt = Date.now();

    try {
      if (req.method === 'GET' && req.url === '/health') {
        if (isStopping || isDraining) {
          sendJson(res, 503, { ok: false, draining: isDraining, stopping: isStopping, error: 'Broker is draining' });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          protocolVersion: ACP_BROKER_PROTOCOL_VERSION,
          capabilities: { streamProgress: true, messageStream: true, quotaDetect: true, invalidPayloadDetect: true, stallTimeout: true, noHttpRequestTimeout: true, emptyTurnNudge: true, quotaStderrFailFast: true, mcpExecuteReadonly: true, progressTrackerConfig: true },
          pid: process.pid,
          sessions: [...sessions.entries()].map(([key, e]) => ({
            key,
            sessionId: e.client.sessionId,
            rounds: e.client.rounds,
            lastUsedAt: e.client.lastUsedAt
          }))
        });
        return;
      }

      if (req.method === 'POST' && req.url === '/reset') {
        const body = await readJsonBody(req);
        if (body.key) {
          const closed = closeSession(body.key);
          sendJson(res, 200, { ok: true, closed });
        } else {
          const count = sessions.size;
          closeAll();
          sendJson(res, 200, { ok: true, closedCount: count });
        }
        return;
      }

      if (req.method === 'POST' && req.url === '/prompt') {
        if (isStopping || isDraining) {
          sendJson(res, 503, { ok: false, draining: isDraining, stopping: isStopping, error: 'Broker is draining' });
          return;
        }
        const body = await readJsonBody(req);
        if (isStopping || isDraining) {
          sendJson(res, 503, { ok: false, draining: isDraining, stopping: isStopping, error: 'Broker is draining' });
          return;
        }
        const targetAgent = normalizeAgentName(body.targetAgent);
        const rawCwd = body.cwd === undefined || body.cwd === null || body.cwd === '' ? '' : String(body.cwd);
        if (rawCwd && !path.isAbsolute(rawCwd)) {
          sendJson(res, 400, { ok: false, error: `Relative cwd rejected by ACP broker: ${rawCwd.slice(0, 128)}` });
          return;
        }
        const cwd = rawCwd || process.cwd();
        const maxRounds = Math.max(1, Number(body.maxRounds) || DEFAULT_MAX_ROUNDS);
        const timeoutMs = Math.max(5_000, Number(body.timeoutMs) || DEFAULT_PROMPT_TIMEOUT_MS);
        const stallTimeoutMs = Number(body.stallTimeoutMs) > 0
          ? Math.max(200, Number(body.stallTimeoutMs))
          : (Number(body.progressStallMs) > 0 ? Math.max(200, Number(body.progressStallMs)) : 0);
        const ttftTimeoutMs = Number(body.ttftTimeoutMs) > 0 ? Math.floor(Number(body.ttftTimeoutMs)) : 0;
        const toolGraceMs = (body.toolGraceMs !== undefined && body.toolGraceMs !== null && body.toolGraceMs !== ''
          && Number.isFinite(Number(body.toolGraceMs)) && Number(body.toolGraceMs) >= 0)
          ? Math.floor(Number(body.toolGraceMs))
          : undefined;
        const toolLoopDisabled = body.toolLoopDisabled === true;
        const rawLoopRepeat = Number(body.toolLoopRepeat);
        const toolLoopRepeat = toolLoopDisabled
          ? 0
          : (Number.isInteger(rawLoopRepeat) && rawLoopRepeat >= 2 ? rawLoopRepeat : 4);
        const toolLoopWindowMs = Number(body.toolLoopWindowMs) > 0 ? Math.floor(Number(body.toolLoopWindowMs)) : 0;
        const reuse = body.reuse !== false;
        const SAFE_ARG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/[\]#-]{0,127}$/;
        const rawModel = String(body.model || '').trim();
        const model = rawModel && SAFE_ARG_RE.test(rawModel) ? rawModel : '';
        if (rawModel && !model) {
          sendJson(res, 400, { ok: false, error: `Unsafe model identifier rejected: ${rawModel.slice(0, 64)}` });
          return;
        }
        const effort = String(body.effort || '').trim();
        const customCommand = allowCustomCommand ? body.customCommand : undefined;
        const effectiveAcpBin = allowCustomCommand ? body.acpBin : undefined;
        const rawAgentName = String(body.agentName || '').trim();
        if (rawAgentName && !SAFE_ARG_RE.test(rawAgentName)) {
          sendJson(res, 400, { ok: false, error: `Unsafe agentName rejected: ${rawAgentName.slice(0, 64)}` });
          return;
        }
        const effectiveAgentName = (forceReadOnly && targetAgent === 'antigravity')
          ? 'advisor-readonly'
          : (rawAgentName || undefined);
        const effectiveMcpServers = allowCustomCommand && Array.isArray(body.mcpServers) ? body.mcpServers : [];
        const binKey = customCommand ? customCommand.join(' ') : String(effectiveAcpBin || '');
        const readOnly = forceReadOnly ? true : (body.readOnly !== false);
        const key = makeSessionKey({
          targetAgent,
          cwd,
          parentSessionId: body.parentSessionId,
          model,
          effort,
          binKey,
          agentName: effectiveAgentName,
          readOnly,
          mcpPolicy: body.mcpPolicy,
          mcpServers: effectiveMcpServers
        });

        // Exclusive lease: checkout an idle session if available, otherwise spawn an isolated client.
        let entry = null;
        if (reuse) {
          const existing = sessions.get(key);
          if (existing) {
            sessions.delete(key);
            if (!existing.client.closed && existing.client.rounds < maxRounds && existing.client.inFlight === 0) {
              entry = existing;
            } else {
              existing.client.close();
            }
          }
        }

        if (!entry) {
          const cmdSpec = resolveAcpCommand(targetAgent, {
            bin: effectiveAcpBin,
            customCommand,
            agentName: effectiveAgentName,
            model
          });
          if (!cmdSpec) {
            sendJson(res, 404, { ok: false, error: `No ACP adapter binary available for agent: ${targetAgent}` });
            return;
          }
          const rawInitTimeout = Number(body.initTimeoutMs);
          const initTimeoutMs = Number.isFinite(rawInitTimeout) && rawInitTimeout >= 5_000
            ? Math.min(300_000, Math.floor(rawInitTimeout))
            : resolveAdaptiveInitTimeoutMs();
          const client = new AcpStdioClient({
            command: cmdSpec.command,
            args: cmdSpec.args,
            cwd,
            readOnly,
            initTimeoutMs,
            mcpPolicy: body.mcpPolicy || null
          });
          entry = { client, key };
        }

        if (res.destroyed || isStopping || isDraining) {
          if (!isStopping && !isDraining && reuse && !entry.client.closed && entry.client.rounds < maxRounds && !sessions.has(key)) {
            sessions.set(key, entry);
          } else {
            entry.client.close();
          }
          if (isStopping || isDraining) {
            sendJson(res, 503, { ok: false, draining: isDraining, stopping: isStopping, error: 'Broker is draining' });
          }
          return;
        }
        brokerInFlight += 1;
        entry.invalidated = false;
        activeEntries.add(entry);
        let resultOk = false;
        const onResClose = () => {
          if (!res.writableEnded) entry.client.close();
        };
        res.once('close', onResClose);
        const streamProgress = body.streamProgress === true;
        let ndjsonStarted = false;
        const writeNdjson = (obj) => {
          if (res.destroyed || res.writableEnded) return;
          if (!ndjsonStarted) {
            ndjsonStarted = true;
            res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache' });
          }
          try { res.write(`${JSON.stringify(obj)}\n`); } catch { /* ignore */ }
        };
        let reads = 0;
        const countedReadToolCalls = new Set();
        let lastActivity = `reviewing via ${targetAgent}`;
        let lastThinking = '';
        let lastMessage = '';
        let thinkingStep = '';
        let lastEmitAt = 0;
        const emitProgress = (force = false) => {
          if (!streamProgress) return;
          const now = Date.now();
          if (!force && now - lastEmitAt < 400) return;
          lastEmitAt = now;
          writeNdjson({ type: 'progress', reads, lastActivity, lastThinking: lastThinking.trim(), lastMessage: lastMessage.trim(), thinkingStep });
        };
        const onUpdate = streamProgress ? (update) => {
          if (!update || typeof update !== 'object') return;
          const kind = String(update.sessionUpdate || update.type || '').toLowerCase();
          if (kind === 'tool_call' || kind === 'tool_call_update') {
            const tcId = String(update.toolCallId || update.id || '').trim();
            const rawTitle = String(update.title || update.name || update.toolName || update.kind || '').replace(/[\r\n]+/g, ' ').trim();
            const matchesRead = /read|view|grep|search|glob|find|list|outline|slice|detail|inspect/i.test(`${rawTitle} ${String(update.kind || '')}`);
            let incremented = false;
            if (matchesRead) {
              if (tcId) {
                if (!countedReadToolCalls.has(tcId)) {
                  countedReadToolCalls.add(tcId);
                  reads += 1;
                  incremented = true;
                }
              } else if (kind === 'tool_call') {
                reads += 1;
                incremented = true;
              }
            }
            const prevActivity = lastActivity;
            if (rawTitle) lastActivity = rawTitle.slice(0, 48);
            emitProgress(incremented || lastActivity !== prevActivity);
            return;
          }
          if (kind === 'agent_thought_chunk') {
            const rawContent = update.content;
            let chunk = '';
            if (typeof rawContent === 'string') chunk = rawContent;
            else if (Array.isArray(rawContent)) chunk = rawContent.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('');
            else if (typeof rawContent?.text === 'string') chunk = rawContent.text;
            else if (typeof update.text === 'string') chunk = update.text;
            const hadThinking = Boolean(lastThinking.trim());
            if (chunk) {
              const merged = `${lastThinking}${chunk}`.replace(/\s+/g, ' ');
              lastThinking = merged.length > 200 ? merged.slice(-200) : merged;
            }
            const changedState = lastActivity !== 'thinking' || (!hadThinking && Boolean(lastThinking.trim()));
            lastActivity = 'thinking';
            emitProgress(changedState);
            return;
          }
          if (kind === 'agent_message_chunk' || kind === 'message_chunk' || kind === 'text_delta' || kind === 'agent_message' || kind === 'assistant_message') {
            const hadMessage = Boolean(lastMessage.trim());
            const chunk = extractTextFromUpdate({ update });
            if (chunk) {
              const merged = `${lastMessage}${chunk}`.replace(/\s+/g, ' ');
              lastMessage = merged.length > 200 ? merged.slice(-200) : merged;
            }
            const changedState = lastActivity !== 'writing review' || (!hadMessage && Boolean(lastMessage.trim()));
            lastActivity = 'writing review';
            emitProgress(changedState);
          }
        } : null;
        try {
          if (streamProgress) emitProgress(true);
          const result = await entry.client.prompt({
            text: body.prompt || '',
            cwd,
            mcpServers: effectiveMcpServers,
            mcpPolicy: body.mcpPolicy,
            model,
            effort,
            timeoutMs,
            stallTimeoutMs,
            ttftTimeoutMs,
            toolGraceMs,
            toolLoopRepeat,
            toolLoopWindowMs,
            nudgeTimeoutMs: Number.isFinite(Number(body.nudgeTimeoutMs)) ? Number(body.nudgeTimeoutMs) : 0,
            onUpdate
          });
          lastActivityAt = Date.now();
          resultOk = Boolean(result.ok);
          if (streamProgress) {
            writeNdjson({ type: 'result', ...result, key });
            if (!res.writableEnded) res.end();
            return;
          }
          if (!result.ok) {
            sendJson(res, 502, { ...result, key });
            return;
          }
          sendJson(res, 200, { ...result, key });
        } catch (err) {
          if (streamProgress && ndjsonStarted) {
            writeNdjson({ type: 'result', ok: false, error: err?.message || String(err), key });
            if (!res.writableEnded) res.end();
            return;
          }
          sendJson(res, 500, { ok: false, error: err?.message || String(err), key });
        } finally {
          res.off('close', onResClose);
          activeEntries.delete(entry);
          brokerInFlight = Math.max(0, brokerInFlight - 1);
          lastActivityAt = Date.now();
          if (!isStopping && !isDraining && !entry.invalidated && reuse && resultOk && !entry.client.closed && entry.client.rounds < maxRounds && !sessions.has(key)) {
            while (sessions.size >= sessionPoolCap) {
              let oldestKey = null;
              let oldestAt = Infinity;
              for (const [k, e] of sessions) {
                if (e.client.inFlight === 0 && e.client.lastUsedAt < oldestAt) {
                  oldestAt = e.client.lastUsedAt;
                  oldestKey = k;
                }
              }
              if (oldestKey === null) break;
              closeSession(oldestKey, { includeActive: false });
            }
            sessions.set(key, entry);
          } else {
            entry.client.close();
          }
          if (isDraining && brokerInFlight === 0 && activeEntries.size === 0) {
            stop().finally(() => {
              if (exitOnIdle) process.exit(0);
            });
          }
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  });
  // Disable Node.js default 5-minute requestTimeout so long ACP/BYOM reviews are governed solely by timeoutMs/stallTimeoutMs.
  server.requestTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = 65_000;

  let state;
  let serverListening = false;
  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', onError);
        serverListening = true;
        resolve();
      });
    });
    const addr = server.address();
    state = { pid: process.pid, port: addr.port, token, startedAt: Date.now() };
    writeFileAtomic(statePath, JSON.stringify(state), 0o600);
  } catch (err) {
    if (serverListening) {
      try { server.close(); } catch { /* ignore */ }
    }
    throw err;
  } finally {
    releaseStartupLock();
  }

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, e] of sessions) {
      if (e.client.inFlight === 0 && now - e.client.lastUsedAt > idleMs) closeSession(key, { includeActive: false });
    }
    if ((isDraining || (brokerInFlight === 0 && sessions.size === 0 && activeEntries.size === 0 && now - lastActivityAt > idleMs)) && brokerInFlight === 0 && activeEntries.size === 0) {
      stop().finally(() => {
        if (exitOnIdle) process.exit(0);
      });
    }
  }, Math.min(30_000, Math.max(5_000, Math.floor(idleMs / 4))));
  timer.unref?.();

  let stopping = null;
  const shutdown = () => {
    stop().finally(() => {
      if (exitOnIdle || handleSignals) process.exit(0);
    });
  };
  const stop = () => {
    if (stopping) return stopping;
    isStopping = true;
    clearInterval(timer);
    if (handleSignals) {
      process.off('SIGTERM', shutdown);
      process.off('SIGINT', shutdown);
    }
    softClearStateFile(statePath, process.pid, token);
    closeAll();
    server.closeAllConnections?.();
    stopping = new Promise((resolve) => server.close(() => resolve()));
    return stopping;
  };
  if (handleSignals) {
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  }

  if (exitOnIdle) {
    const cur = readStateFileSafe(statePath);
    if (cur && (cur.pid !== process.pid || cur.token !== token) && await probeBrokerHealth(cur)) {
      isDraining = true;
      closeAllIdleSessions();
      if (brokerInFlight === 0 && activeEntries.size === 0) {
        await stop();
        return { server: null, state: cur, alreadyRunning: true, stop: async () => {}, closeAll: () => {}, close: () => {} };
      }
    }
  }

  return { server, state, stop, closeAll, close: shutdown };
}

function normalizeRealPath(p) {
  let resolved;
  try { resolved = fs.realpathSync(p); } catch { resolved = path.resolve(p); }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const isMain = process.argv[1] && normalizeRealPath(process.argv[1]) === normalizeRealPath(fileURLToPath(import.meta.url));
if (isMain && process.argv.includes('--serve')) {
  const idleIdx = process.argv.indexOf('--idle-minutes');
  const idleTimeoutMinutes = idleIdx >= 0 ? Number(process.argv[idleIdx + 1]) || DEFAULT_IDLE_TIMEOUT_MINUTES : DEFAULT_IDLE_TIMEOUT_MINUTES;
  startBrokerServer({ idleTimeoutMinutes, handleSignals: true, exitOnIdle: true, forceReadOnly: true, allowCustomCommand: false })
    .then((res) => {
      if (res?.alreadyRunning) process.exit(0);
    })
    .catch((err) => {
      process.stderr.write(`[ACP Broker] Failed to start: ${err?.message || err}\n`);
      process.exit(1);
    });
}
