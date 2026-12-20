// Shared helpers for the GitNexus MCP wrapper and auto-index gate.
// Installed next to both scripts under ~/mcp-servers/gitnexus/.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

export const DEFAULT_CONFIG = {
  enabled: true,
  roots: [],
  repos: [],
  maxDepth: 2,
  exclude: [
    '**/node_modules/**',
    '**/.git/**',
    '**/vendor/**',
    '**/dist/**',
    '**/build/**',
    '**/.venv/**',
    '**/target/**'
  ],
  logFile: '~/.gitnexus/auto-index.log'
};

export function expandHome(value, home = os.homedir()) {
  const text = String(value || '');
  if (text === '~') return home;
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(home, text.slice(2));
  return text;
}

export function resolveConfigPath(explicit) {
  if (explicit) return path.resolve(expandHome(explicit));
  return path.join(os.homedir(), '.gitnexus', 'auto-index.json');
}

export function loadConfig(explicit) {
  const file = resolveConfigPath(explicit);
  let user = {};
  if (fs.existsSync(file)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`Invalid GitNexus auto-index config (${file}): ${err.message}`);
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) user = parsed;
  }
  const config = { ...DEFAULT_CONFIG, ...user };
  config.enabled = config.enabled !== false;
  config.roots = Array.isArray(config.roots) ? config.roots.map((item) => path.resolve(expandHome(item))) : [];
  config.repos = Array.isArray(config.repos) ? config.repos.map((item) => path.resolve(expandHome(item))) : [];
  config.exclude = Array.isArray(config.exclude) ? config.exclude.map(String) : [...DEFAULT_CONFIG.exclude];
  const depth = Number(config.maxDepth);
  config.maxDepth = Number.isFinite(depth) && depth >= 0 ? Math.floor(depth) : DEFAULT_CONFIG.maxDepth;
  config.logFile = path.resolve(expandHome(config.logFile || DEFAULT_CONFIG.logFile));
  return { config, file, exists: fs.existsSync(file) };
}

/** Resolve the gitnexus launcher without relying on the caller's shell. */
export function resolveGitnexusBin(explicit) {
  const candidates = [];
  if (explicit) candidates.push(String(explicit));
  if (process.env.GITNEXUS_BIN) candidates.push(process.env.GITNEXUS_BIN);
  candidates.push('gitnexus');
  for (const raw of candidates) {
    const candidate = expandHome(raw);
    if (/[\\/]/.test(candidate) || path.isAbsolute(candidate)) {
      if (fs.existsSync(candidate)) return candidate;
      if (raw !== 'gitnexus') return candidate;
      continue;
    }
    const finder = process.platform === 'win32' ? 'where' : 'which';
    const found = spawnSync(finder, [candidate], { encoding: 'utf8', windowsHide: true });
    if (!found.error && found.status === 0) {
      const lines = (found.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (lines.length) {
        if (process.platform === 'win32') {
          return lines.find((line) => /\.(cmd|bat)$/i.test(line))
            || lines.find((line) => /\.exe$/i.test(line))
            || lines[0];
        }
        return lines[0];
      }
    }
    if (process.platform === 'win32') {
      const npmFallback = path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'gitnexus.cmd');
      if (fs.existsSync(npmFallback)) return npmFallback;
    }
  }
  return 'gitnexus';
}

/** cmd.exe cannot execute npm .cmd/.bat shims directly; wrap exactly like the installer. */
export function spawnAdapter(cmd, args, cwd) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)) {
    const exe = /[\\/]/.test(cmd)
      ? path.resolve(cwd || process.cwd(), cmd).split('/').join('\\')
      : cmd;
    const quoted = [exe, ...args].map((item) => {
      const text = String(item);
      return /[\s"]/.test(text) ? `"${text}"` : text;
    });
    return {
      file: process.env.ComSpec || 'cmd.exe',
      argv: ['/d', '/s', '/c', `"${quoted.join(' ')}"`],
      windowsVerbatimArguments: true
    };
  }
  return { file: cmd, argv: args };
}

export function runGitnexus(bin, args, { cwd, env = process.env, maxBuffer = 64 * 1024 * 1024 } = {}) {
  const resolved = resolveGitnexusBin(bin);
  const { file, argv, windowsVerbatimArguments } = spawnAdapter(resolved, args, cwd);
  const result = spawnSync(file, argv, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer,
    windowsHide: true,
    windowsVerbatimArguments,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return {
    bin: resolved,
    status: result.status ?? -1,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error || null
  };
}

/** Walk up from a directory to the nearest git working tree root. */
export function findGitRoot(startDir) {
  let dir = path.resolve(startDir || process.cwd());
  try {
    if (fs.statSync(dir).isFile()) dir = path.dirname(dir);
  } catch { /* keep dir */ }
  const stop = path.parse(dir).root;
  for (let i = 0; i < 64; i += 1) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (dir === stop) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Extract the JSON payload from `gitnexus status --json` (banner lines live on stderr). */
export function parseStatusPayload(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const payload = JSON.parse(lines[i]);
      if (payload && typeof payload === 'object' && payload.schemaVersion !== undefined) return payload;
    } catch { /* keep looking */ }
  }
  return null;
}

export function shortCommit(value) {
  const text = String(value || '');
  return text ? text.slice(0, 7) : '?';
}

/**
 * Gate: index only when status --json says not-indexed (or stale-kuzu-index),
 * or when the indexed commit differs from the current checkout HEAD.
 */
export function gateRepo({ bin, repo }) {
  const result = runGitnexus(bin, ['status', '--json'], { cwd: repo });
  const payload = parseStatusPayload(result.stdout) || parseStatusPayload(result.stderr);
  if (!payload) {
    const detail = (result.error?.message || result.stderr || result.stdout || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    return { action: 'skip', status: 'error', reason: `status-failed(exit=${result.status})${detail ? `: ${detail}` : ''}` };
  }
  if (payload.error) {
    if (payload.error === 'not-indexed' || payload.error === 'stale-kuzu-index') {
      return { action: 'index', status: 'missing', reason: payload.error, payload };
    }
    return { action: 'skip', status: 'error', reason: `status-error:${payload.error}`, payload };
  }
  if (payload.status === 'source-unavailable' || !payload.current) {
    return { action: 'skip', status: 'skip', reason: 'source-unavailable', payload };
  }
  const indexedCommit = payload.index?.commit || '';
  const currentCommit = payload.current?.commit || '';
  if (!indexedCommit) return { action: 'index', status: 'missing', reason: 'missing-index-commit', payload };
  if (!currentCommit) return { action: 'skip', status: 'skip', reason: 'source-unavailable', payload };
  if (indexedCommit !== currentCommit) {
    return {
      action: 'index',
      status: 'stale',
      reason: `head-changed:${shortCommit(indexedCommit)}->${shortCommit(currentCommit)}`,
      payload
    };
  }
  return { action: 'skip', status: 'ok', reason: 'up-to-date', payload };
}

export function globToRegExp(pattern, { windows = process.platform === 'win32' } = {}) {
  const text = String(pattern || '').replace(/\\/g, '/');
  let source = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '*') {
      if (text[i + 1] === '*') {
        i += 1;
        if (text[i + 1] === '/') {
          i += 1;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
    } else if (ch === '?') {
      source += '[^/]';
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`, windows ? 'i' : '');
}

export function isExcluded(targetPath, patterns, root) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const absolute = path.resolve(targetPath);
  const rel = root ? path.relative(root, absolute).split(path.sep).join('/') : '';
  const posix = absolute.split(path.sep).join('/');
  const base = path.basename(absolute);
  return patterns.some((pattern) => {
    const regex = globToRegExp(pattern);
    return (rel && (regex.test(rel) || regex.test(`${rel}/`)))
      || regex.test(posix)
      || regex.test(base);
  });
}
