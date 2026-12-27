import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIG } from './config.mjs';

const READ_TOOLS = new Set(['read', 'read_file', 'view', 'glob', 'grep', 'grep_search', 'find_by_name', 'ls', 'list', 'list_dir', 'todowrite', 'tasklist']);
const WRITE_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'str_replace', 'create_file', 'write_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'write_to_file', 'str_replace_editor']);
const SHELL_TOOLS = new Set(['bash', 'powershell', 'shell', 'exec', 'terminal', 'run_command', 'shell_command', 'exec_command', 'pwsh', 'cmd']);
const DELETE_TOOLS = new Set(['delete', 'remove', 'rm', 'unlink', 'rmdir', 'move', 'rename']);
const DENY_TOOLS = new Set(['webfetch', 'websearch', 'read_url', 'execute_url', 'execute_javascript', 'fetch_mcp_resource', 'agent', 'task', 'skill', 'skills', 'mcp', 'mcp__*']);

function globToRegExp(glob) {
  const raw = String(glob || '').replace(/\\/g, '/');
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '*') {
      if (raw[i + 1] === '*') {
        if (raw[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`(?:^|/)${out}$`, 'i');
}

function compileRegexList(patterns) {
  return (Array.isArray(patterns) ? patterns : []).flatMap((pattern) => {
    try { return [new RegExp(String(pattern), 'i')]; } catch { return []; }
  });
}

export function extractPermissionTool(msg) {
  const params = msg?.params || {};
  const tc = params.toolCall || params.tool_call || {};
  const meta = tc._meta || params._meta || {};
  const ccMeta = meta.claudeCode || {};
  let name = ccMeta.toolName || meta.toolName || meta.tool_name || tc.name || tc.toolName || '';
  const title = String(tc.title || params.title || '').trim();
  const kind = String(tc.kind || params.kind || '').trim().toLowerCase();
  if (!name && title) {
    const head = title.split(/\s*[:\-]\s*/)[0].trim();
    if (/^(read|read_file|grep_search|find_by_name|list_dir|write|write_file|write_to_file|edit|edit_file|replace_file_content|multi_replace_file_content|str_replace_editor|multiedit|notebookedit|bash|powershell|run_command|shell_command|exec_command|glob|grep|ls|webfetch|websearch|read_url|execute_url|execute_javascript|todowrite|task|skill|mcp)$/i.test(head)) name = head;
  }
  let normalized = String(name || '').trim().toLowerCase();
  let effectiveKind = kind;
  let rawInput = tc.rawInput ?? tc.raw_input ?? params.rawInput ?? params.arguments ?? {};
  if (typeof rawInput === 'string') {
    try { rawInput = JSON.parse(rawInput); } catch { rawInput = { raw: rawInput }; }
  }
  if (!rawInput || typeof rawInput !== 'object') rawInput = {};
  else rawInput = { ...rawInput };
  const canonicalPath = [
    rawInput.file_path, rawInput.filePath, rawInput.FilePath, rawInput.path, rawInput.Path,
    rawInput.AbsolutePath, rawInput.absolutePath, rawInput.TargetFile, rawInput.targetFile, rawInput.target_file,
    rawInput.File, rawInput.NotebookPath, rawInput.notebook_path, rawInput.SearchPath, rawInput.DirectoryPath,
    rawInput.searchPath, rawInput.directoryPath, rawInput.directory, rawInput.Directory
  ].find((v) => typeof v === 'string' && v.trim()) || '';
  if (canonicalPath && typeof rawInput.path !== 'string') rawInput.path = canonicalPath;
  if (canonicalPath && typeof rawInput.file_path !== 'string' && (rawInput.AbsolutePath || rawInput.absolutePath || rawInput.TargetFile || rawInput.targetFile || rawInput.File || rawInput.FilePath || rawInput.filePath || rawInput.Path)) {
    rawInput.file_path = canonicalPath;
  }
  if (typeof rawInput.command !== 'string' && typeof rawInput.cmd !== 'string') {
    const command = rawInput.CommandLine ?? rawInput.Command ?? rawInput.commandLine;
    if (typeof command === 'string') rawInput.command = command;
  }
  if (!Object.prototype.hasOwnProperty.call(rawInput, 'content') && Object.prototype.hasOwnProperty.call(rawInput, 'Content')) {
    rawInput.content = rawInput.Content;
  }
  if (!normalized) {
    const locationPath = Array.isArray(tc.locations)
      ? tc.locations.map((loc) => (typeof loc?.path === 'string' ? loc.path : (typeof loc?.Path === 'string' ? loc.Path : ''))).find(Boolean) || ''
      : '';
    if (rawInput.command || rawInput.cmd) {
      normalized = 'bash';
      effectiveKind ||= 'execute';
    } else if (rawInput.path && Object.prototype.hasOwnProperty.call(rawInput, 'content')) {
      normalized = 'write';
      effectiveKind ||= 'edit';
    } else if (locationPath && typeof rawInput.input === 'string') {
      normalized = 'edit';
      effectiveKind ||= 'edit';
      rawInput = { ...rawInput, file_path: locationPath };
    } else if (rawInput.path && (rawInput.old_string || rawInput.new_string || rawInput.edits || rawInput.patch)) {
      normalized = 'edit';
      effectiveKind ||= 'edit';
    } else if (rawInput.path && (effectiveKind === 'read' || effectiveKind === 'search')) {
      normalized = effectiveKind === 'search' ? 'grep' : 'read';
    }
  }
  return { name: normalized, title, kind: effectiveKind, rawInput, meta };
}

function isPathInside(root, target) {
  const rel = path.relative(root, target);
  if (rel === '') return true;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return !rel.split(/[\\/]/).includes('..');
}

function resolveRealPath(target, depth = 0) {
  if (depth > 40) return target;
  let current = target;
  const tail = [];
  for (let i = 0; i < 40; i++) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      try {
        const st = fs.lstatSync(current);
        if (st.isSymbolicLink()) {
          const link = fs.readlinkSync(current);
          const linked = path.resolve(path.dirname(current), link);
          const resolved = resolveRealPath(linked, depth + 1);
          return tail.length ? path.join(resolved, ...tail.reverse()) : resolved;
        }
      } catch { /* missing component */ }
      const parent = path.dirname(current);
      if (parent === current) return target;
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return target;
}

function normalizeSegments(relPosix) {
  return String(relPosix || '')
    .split('/')
    .filter(Boolean)
    .map((seg) => seg.replace(/[\s.]+$/g, ''))
    .join('/');
}

function matchesDenyPath(denyPathRes, relPosix) {
  const candidates = [relPosix, normalizeSegments(relPosix), path.posix.basename(relPosix)];
  for (const candidate of candidates) {
    if (!candidate) continue;
    for (const re of denyPathRes) {
      if (re.test(candidate)) return true;
    }
  }
  return false;
}

function directoryDenyReason(dir, denyPathRes, realRoot) {
  const skipDirs = new Set(['node_modules', '.git', '.svn', 'dist', 'build', 'coverage', '.next', '.nuxt', '.cache', 'out', 'vendor', 'target']);
  let count = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return 'search directory could not be read'; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory() && skipDirs.has(entry.name)) continue;
      count += 1;
      if (count > 10000) return 'search directory is too large; specify a narrower path';
      const relFromRoot = path.relative(realRoot, full).replace(/\\/g, '/');
      const relFromSearch = path.relative(dir, full).replace(/\\/g, '/');
      if (matchesDenyPath(denyPathRes, relFromRoot) || matchesDenyPath(denyPathRes, relFromSearch)) return 'search directory contains sensitive paths';
      if (entry.isSymbolicLink()) {
        const target = resolveRealPath(full);
        const relReal = path.relative(realRoot, target).replace(/\\/g, '/');
        if (!isPathInside(realRoot, target) || matchesDenyPath(denyPathRes, relReal)) {
          return 'search directory contains an unsafe symlink';
        }
        continue;
      }
      if (entry.isDirectory()) stack.push(full);
    }
  }
  return '';
}

function normalizeCommand(rawInput) {
  const raw = rawInput.command ?? rawInput.cmd ?? rawInput.script ?? rawInput.CommandLine ?? rawInput.Command ?? rawInput.commandLine ?? '';
  if (Array.isArray(raw)) {
    if (raw.length === 0 || raw.some((part) => typeof part !== 'string')) return null;
    return raw.join(' ');
  }
  if (typeof raw !== 'string') return null;
  return raw.trim();
}

function checkPath(target, { root, realRoot, denyPathRes, tool }) {
  if (!target || typeof target !== 'string' && !Array.isArray(target)) return { allow: false, reason: 'missing path' };
  const paths = Array.isArray(target) ? target : [target];
  for (const inputPath of paths) {
    if (typeof inputPath !== 'string' || !inputPath.trim()) return { allow: false, reason: 'missing path' };
    if (process.platform === 'win32') {
      const withoutDrive = inputPath.trim().replace(/^[A-Za-z]:/, '');
      if (withoutDrive.includes(':')) return { allow: false, reason: `Windows alternate data stream paths are denied: ${inputPath}` };
    }
    const resolved = path.resolve(root, inputPath.trim());
    const realTarget = resolveRealPath(resolved);
    if (!isPathInside(root, resolved) || !isPathInside(realRoot, realTarget)) {
      return { allow: false, reason: `path outside workspace: ${inputPath}` };
    }
    const relLex = path.relative(root, resolved).replace(/\\/g, '/');
    const relReal = path.relative(realRoot, realTarget).replace(/\\/g, '/');
    if (matchesDenyPath(denyPathRes, relLex) || matchesDenyPath(denyPathRes, relReal)) {
      return { allow: false, reason: `denied path pattern: ${inputPath}` };
    }
    if (relLex === '.' && !inputPath.trim()) return { allow: false, reason: 'missing path' };
  }
  return { allow: true, reason: `workspace ${tool} allowed: ${paths.map((p) => String(p).trim()).join(', ')}` };
}

export function evaluateToolAccess(info, { workspaceRoot, permissionProfile = 'workspace-write', config = {} } = {}) {
  const root = path.resolve(workspaceRoot || process.cwd());
  const realRoot = resolveRealPath(root);
  const perms = config.permissions || {};
  const denyPaths = perms.denyPaths ?? DEFAULT_CONFIG.permissions.denyPaths;
  const denyShellPatterns = perms.denyShellPatterns ?? DEFAULT_CONFIG.permissions.denyShellPatterns;
  const shellAllowPatterns = perms.shellAllowPatterns ?? DEFAULT_CONFIG.permissions.shellAllowPatterns;
  const denyRes = (Array.isArray(denyPaths) ? denyPaths : []).flatMap((p) => {
    try {
      const re = globToRegExp(p);
      return [new RegExp(re.source, 'i')];
    } catch { return []; }
  });
  const shellDenyRes = compileRegexList(denyShellPatterns);
  const shellAllowRes = compileRegexList(shellAllowPatterns);
  const readonly = String(permissionProfile).toLowerCase() === 'readonly';
  const tool = String(info?.name || '').trim().toLowerCase();
  const kind = String(info?.kind || '').trim().toLowerCase();
  const rawInput = info?.rawInput && typeof info.rawInput === 'object' ? info.rawInput : {};

  if (DELETE_TOOLS.has(tool) || ['delete'].includes(kind)) {
    return { allow: false, reason: 'deletion is denied; move files to the Recycle Bin/Trash outside the worker or ask the host' };
  }
  if (DENY_TOOLS.has(tool) || tool.startsWith('mcp__')) {
    return { allow: false, reason: `tool not allowed for worker: ${tool || kind}` };
  }
  if (READ_TOOLS.has(tool) || (tool === '' && (kind === 'read' || kind === 'search'))) {
    if (kind === 'execute' || kind === 'terminal' || kind === 'shell') {
      return { allow: false, reason: `unexpected kind "${kind}" for read tool` };
    }
    if (tool === 'todowrite' || tool === 'tasklist') return { allow: true, reason: `planning tool: ${tool}` };
    if (tool === 'read' || tool === 'read_file' || tool === 'view') {
      const target = rawInput.file_path ?? rawInput.path ?? rawInput.target_file ?? rawInput.targetFile ?? rawInput.AbsolutePath ?? rawInput.absolutePath ?? rawInput.Path ?? rawInput.TargetFile ?? rawInput.File;
      if (!target) return { allow: false, reason: 'read tool requires a workspace path' };
      return checkPath(target, { root, realRoot, denyPathRes: denyRes, tool: tool || kind });
    }
    // Grep/Glob/LS: require an explicit non-root subdirectory and verify it has no denied/symlink paths.
    const searchPath = rawInput.path ?? rawInput.directory ?? rawInput.dir ?? rawInput.SearchPath ?? rawInput.DirectoryPath ?? rawInput.Path ?? rawInput.AbsolutePath ?? rawInput.absolutePath;
    if (!searchPath) return { allow: false, reason: `${tool || kind} requires an explicit workspace subdirectory path` };
    const checked = checkPath(searchPath, { root, realRoot, denyPathRes: denyRes, tool: tool || kind });
    if (!checked.allow) return checked;
    const resolvedDir = path.resolve(root, String(searchPath));
    const realDir = resolveRealPath(resolvedDir);
    if (resolvedDir === root || realDir === realRoot) {
      return { allow: false, reason: `${tool || kind} from the workspace root is denied; specify a safe subdirectory` };
    }
    const pattern = String(rawInput.pattern ?? rawInput.glob ?? rawInput.include ?? '');
    if (pattern && (path.isAbsolute(pattern) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(pattern) || /^[A-Za-z]:/.test(pattern) || pattern.includes('~') || matchesDenyPath(denyRes, pattern.replace(/\\/g, '/')))) {
      return { allow: false, reason: `unsafe search/glob pattern: ${pattern.slice(0, 120)}` };
    }
    const dirDeny = directoryDenyReason(realDir, denyRes, realRoot);
    if (dirDeny) {
      return { allow: false, reason: `${tool || kind} denied: ${dirDeny}` };
    }
    return checked;
  }
  if (WRITE_TOOLS.has(tool) || (tool === '' && ['edit', 'write'].includes(kind))) {
    if (kind === 'delete' || kind === 'move') {
      return { allow: false, reason: 'deletion/move is denied for worker; use Recycle Bin/Trash outside the worker' };
    }
    if (readonly) return { allow: false, reason: `readonly profile denies ${tool || kind}` };
    const target = rawInput.file_path ?? rawInput.path ?? rawInput.notebook_path ?? rawInput.target_file ?? rawInput.targetFile ?? rawInput.AbsolutePath ?? rawInput.absolutePath ?? rawInput.Path ?? rawInput.TargetFile ?? rawInput.NotebookPath ?? rawInput.File ?? '';
    const checked = checkPath(target, { root, realRoot, denyPathRes: denyRes, tool: tool || kind });
    return checked;
  }
  if (SHELL_TOOLS.has(tool) || (tool === '' && ['terminal', 'shell', 'execute'].includes(kind))) {
    if (readonly) return { allow: false, reason: 'readonly profile denies shell' };
    const command = normalizeCommand(rawInput);
    if (!command) return { allow: false, reason: 'shell command missing or invalid' };
    if (command.length > 2000) return { allow: false, reason: 'shell command too long' };
    for (const re of shellDenyRes) {
      if (re.test(command)) return { allow: false, reason: `denied shell pattern: ${command.slice(0, 160)}` };
    }
    if (!shellAllowRes.some((re) => re.test(command))) {
      return { allow: false, reason: `shell command not in allow-list: ${command.slice(0, 160)}` };
    }
    if (/[\u0000-\u001f]/.test(command)) return { allow: false, reason: 'shell command contains control characters' };
    if (/["'\\]/.test(command)) {
      return { allow: false, reason: 'shell quotes/backslash escapes are denied; use plain unquoted workspace-relative arguments' };
    }
    if (/[<>]/.test(command) || /[;&|`]/.test(command)) {
      return { allow: false, reason: 'shell redirection/operators/chaining are denied' };
    }
    if (/[{}[\]?*]/.test(command)) {
      return { allow: false, reason: 'shell glob/brace expansion metacharacters are denied' };
    }
    if (/(?:^|[\s"'=(])(?:[A-Za-z]:|~|\/|\\\\)/i.test(command) || /(?:^|[\s"'=(])\\[A-Za-z]/.test(command) || /(?:^|[\\/\s"'=(])\.\.(?:[\\/]|\s|$)/.test(command)) {
      return { allow: false, reason: 'shell absolute/outside-workspace paths are denied' };
    }
    if (/\$|%[A-Za-z_][A-Za-z0-9_]*%/.test(command)) {
      return { allow: false, reason: 'shell variable/command expansion is denied' };
    }
    if (/\b(?:node|python3?|ruby|perl|php)\b/i.test(command) && /(?:^|\s)(?:--(?:eval|print|require|import|loader|experimental-loader|check|env-file|env-file-if-exists)\b|-[A-Za-z]*(?:[ecpr]|import)[A-Za-z]*(?=[\s="'`]|$))/.test(command)) {
      return { allow: false, reason: 'inline code/preload/env-file flags are denied; run a workspace script file instead' };
    }
    if (/\b(?:rm|rmdir|del|erase|Remove-Item|ri|rd|unlink|unlinkSync|shutil\.rmtree)\b|fs\.(?:rm|rmSync|unlink|unlinkSync)/i.test(command)) {
      return { allow: false, reason: 'hard-delete shell commands are denied (Recycle Bin/Trash only)' };
    }
    const gitSub = command.match(/^\s*git\s+(status|diff|log|show|rev-parse|ls-files)\b/i)?.[1]?.toLowerCase() || '';
    if (gitSub) {
      const sensitive = /(?:^|[\s"'=:/])(?:[^\s"']*\.env(?:\.[^\s"']*)?|id_(?:rsa|ed25519)|[^\s"']*\.pem|[^\s"']*secrets[^\s"']*|[^\s"']*\.ssh(?:[\\/]|$)|[^\s"']*\.claude[\\/]settings[^\s"']*|[^\s"']*\.mcp\.json|[^\s"']*\.git(?:[\\/]|$))/i.test(command);
      const gitPatchFlag = /(?:^|\s)(?:-[A-Za-z]*p[A-Za-z]*|--patch|--raw|--full-diff|-U\d*|--unified(?:=\d+)?|-L\S*)(?=\s|$)/i.test(command);
      const unsafeOutput = gitPatchFlag
        || (gitSub === 'diff' && !/\s--(?:stat|name-only|numstat|shortstat|check|quiet)\b/i.test(command))
        || (gitSub === 'show' && !/\s(?:--stat|--name-only|--oneline|--no-patch|-s)\b/i.test(command));
      if (sensitive || unsafeOutput || /\b(?:--output|--no-index)\b/i.test(command)) {
        return { allow: false, reason: 'git inspection of sensitive paths or full patch/output flags is denied' };
      }
    }
    return { allow: true, reason: `shell allowed: ${command.slice(0, 160)}` };
  }
  if (tool === 'think' || tool === 'plan' || kind === 'think' || kind === 'plan') {
    return { allow: true, reason: 'planning tool allowed' };
  }
  return { allow: false, reason: `unrecognized tool denied (fail-closed): ${tool || kind || info?.title || 'unknown'}` };
}

export function createPermissionPolicy({ workspaceRoot, permissionProfile = 'workspace-write', config = {}, onDecision = null, log = null }) {
  return async function permissionPolicy(msg) {
    const info = extractPermissionTool(msg);
    let decision;
    try {
      const evaluated = evaluateToolAccess(info, { workspaceRoot, permissionProfile, config });
      decision = { ...info, ...evaluated };
    } catch (err) {
      decision = { ...info, allow: false, reason: `policy error: ${err?.message || String(err)}` };
    }
    try { await onDecision?.(decision); } catch { /* observer must not break policy */ }
    try { log?.(`[Orchestrator policy] ${decision.allow ? 'ALLOW' : 'DENY'} ${decision.name || decision.kind || '?'} — ${decision.reason}`); } catch { /* ignore */ }
    return { allow: Boolean(decision.allow), reason: decision.reason };
  };
}
