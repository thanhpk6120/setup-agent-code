// Zero-dependency lightweight workspace snapshot helper (<=1.5 KB, <80ms, fail-open).
// Shared across Antigravity, Claude Code, Codex CLI, OMP, and OpenCode.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const DEFAULT_MAX_BYTES = 1500;
const MAX_STDIN_BYTES = 256 * 1024;
const MAX_TREE_ENTRIES = 32;
const MAX_STATUS_LINES = 12;

const IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'target', '.next', '.nuxt',
  'coverage', '__pycache__', '.venv', 'venv', 'bin', 'obj', '.idea', '.vs', '.cache'
]);

const PROJECT_MARKERS = [
  '.git', 'package.json', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  'Cargo.toml', 'pyproject.toml', 'go.mod', 'Makefile', 'composer.json', 'CMakeLists.txt'
];

function sliceUtf8(str, maxBytes) {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const buf = Buffer.from(str, 'utf8');
  let end = Math.max(0, maxBytes - 4);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return `${buf.subarray(0, end).toString('utf8').replace(/\s+$/, '')}\n...`;
}

function isLikelyProjectDir(cwd) {
  if (!cwd) return false;
  const home = os.homedir();
  const normCwd = path.resolve(cwd);
  const cmp = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (cmp(normCwd) === cmp(path.resolve(home)) || cmp(normCwd) === cmp(path.parse(normCwd).root)) {
    return false;
  }
  for (const marker of PROJECT_MARKERS) {
    try {
      if (fs.existsSync(path.join(normCwd, marker))) return true;
    } catch {}
  }
  try {
    const entries = fs.readdirSync(normCwd);
    if (entries.some((e) => /\.(?:sln|csproj|fsproj|vbproj)$/i.test(e))) return true;
  } catch {}
  return false;
}

function getGitSummary(cwd) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GCM_INTERACTIVE: 'never' };
  const res = spawnSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-b'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 800,
    windowsHide: true
  });
  if (res.status !== 0 || res.error || res.signal) return null;
  const lines = String(res.stdout || '').replace(/\r\n/g, '\n').split('\n').filter(Boolean);
  if (lines.length === 0) return null;
  let branch = 'HEAD';
  let startIdx = 0;
  if (lines[0].startsWith('## ')) {
    startIdx = 1;
    const rawHead = lines[0].slice(3).trim();
    const unborn = rawHead.match(/^No commits yet on (.+)$/i);
    if (unborn) {
      branch = `${unborn[1].trim()} (unborn)`;
    } else {
      branch = rawHead.split('...')[0].trim() || 'HEAD';
    }
  }
  const statusLines = lines.slice(startIdx);
  const shown = statusLines.slice(0, MAX_STATUS_LINES);
  const extra = statusLines.length > MAX_STATUS_LINES ? ` (+${statusLines.length - MAX_STATUS_LINES} more)` : '';
  return { branch, dirtyCount: statusLines.length, shown, extra };
}

function buildShallowTree(cwd) {
  let topEntries;
  try {
    topEntries = fs.readdirSync(cwd, { withFileTypes: true })
      .filter((e) => !IGNORE_DIRS.has(e.name))
      .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : (a.isDirectory() ? -1 : 1)));
  } catch {
    return [];
  }

  const lines = [];
  for (const ent of topEntries) {
    if (lines.length >= MAX_TREE_ENTRIES) {
      lines.push(`... (+${topEntries.length - lines.length} more)`);
      break;
    }
    if (ent.isDirectory()) {
      let subNames = [];
      try {
        subNames = fs.readdirSync(path.join(cwd, ent.name), { withFileTypes: true })
          .filter((s) => !IGNORE_DIRS.has(s.name))
          .slice(0, 6)
          .map((s) => (s.isDirectory() ? `${s.name}/` : s.name));
      } catch {}
      const preview = subNames.length ? ` (${subNames.join(', ')})` : '';
      lines.push(`${ent.name}/${preview}`);
    } else {
      lines.push(ent.name);
    }
  }
  return lines;
}

function getScriptsSummary(cwd) {
  const pkgPath = path.join(cwd, 'package.json');
  try {
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const keys = Object.keys(pkg?.scripts || {});
      if (keys.length > 0) {
        return `npm scripts: ${keys.slice(0, 12).join(', ')}${keys.length > 12 ? ` (+${keys.length - 12})` : ''}`;
      }
    }
  } catch {}
  return '';
}

export function buildWorkspaceSnapshot(cwd, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  try {
    if (!cwd || !fs.existsSync(cwd)) return '';
    if (!isLikelyProjectDir(cwd)) return '';

    const parts = [`[Workspace Snapshot] ${path.basename(cwd)} (${cwd.replace(/\\/g, '/')})`];

    const git = getGitSummary(cwd);
    if (git) {
      if (git.dirtyCount === 0) {
        parts.push(`git: ${git.branch} (clean)`);
      } else {
        parts.push(`git: ${git.branch} (${git.dirtyCount} changed${git.extra})\n${git.shown.map((l) => `  ${l}`).join('\n')}`);
      }
    }

    const scripts = getScriptsSummary(cwd);
    if (scripts) parts.push(scripts);

    const tree = buildShallowTree(cwd);
    if (tree.length > 0) {
      parts.push(`layout: ${tree.join(', ')}`);
    }

    return sliceUtf8(parts.join('\n'), maxBytes);
  } catch {
    return '';
  }
}

function readStdinFailOpen(timeoutMs = 1200) {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('close', onEnd);
      process.stdin.off('error', onEnd);
      process.stdin.on('error', () => {});
      process.stdin.pause();
      if (typeof process.stdin.unref === 'function') process.stdin.unref();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const hasCompleteJson = () => {
      const txt = Buffer.concat(chunks).toString('utf8').trim();
      if (!txt.startsWith('{') || !txt.endsWith('}')) return false;
      try {
        const p = JSON.parse(txt);
        return p !== null && typeof p === 'object' && !Array.isArray(p);
      } catch {
        return false;
      }
    };

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remain = MAX_STDIN_BYTES - total;
      if (remain <= 0) { finish(); return; }
      chunks.push(buf.length > remain ? buf.subarray(0, remain) : buf);
      total += Math.min(buf.length, remain);
      if (total >= MAX_STDIN_BYTES || hasCompleteJson()) finish();
    };
    const onEnd = () => finish();

    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('close', onEnd);
    process.stdin.on('error', onEnd);
  });
}

function writeAndExit(text) {
  let exited = false;
  const done = () => {
    if (exited) return;
    exited = true;
    process.exit(0);
  };
  const failsafe = setTimeout(done, 150);
  failsafe.unref();
  process.stdout.on('error', done);
  try {
    process.stdout.write(text, done);
  } catch {
    done();
  }
}

function isReadOnlyPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const candidates = [
    payload.agent_type,
    payload.agentType,
    payload.agent_name,
    payload.agentName,
    payload.subagent_type,
    payload.subagentType,
    typeof payload.agent === 'object' && payload.agent ? (payload.agent.id || payload.agent.name) : payload.agent
  ];
  return candidates.some((c) => String(c || '').trim().toLowerCase() === 'advisor-readonly');
}

function getSessionKey(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const raw = payload.conversationId
    || payload.conversation_id
    || payload.session_id
    || payload.sessionId
    || payload.transcriptPath
    || payload.transcript_path
    || '';
  return String(raw).trim();
}

function defaultStateDir() {
  const uidSuffix = typeof process.getuid === 'function' ? `-${process.getuid()}` : '';
  return path.join(os.tmpdir(), `agent-workspace-snapshot${uidSuffix}`);
}

function markSessionOnce(sessionKey) {
  if (!sessionKey || process.env.WORKSPACE_SNAPSHOT_FORCE === '1') return true;
  try {
    const dir = process.env.WORKSPACE_SNAPSHOT_STATE_DIR || defaultStateDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const hash = crypto.createHash('sha256').update(sessionKey).digest('hex').slice(0, 24);
    const marker = path.join(dir, `${hash}.seen`);
    if (fs.existsSync(marker)) return false;
    fs.writeFileSync(marker, `${Date.now()}\n`, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

export async function runSessionStartHook({ mode = 'antigravity' } = {}) {
  try {
    if (
      process.env.WORKSPACE_SNAPSHOT_ENABLED === '0'
      || process.env.REVIEW_GATE_READONLY === '1'
      || process.env.REVIEW_GATE_READONLY === 'true'
    ) {
      writeAndExit('{}\n');
      return;
    }
    const raw = (await readStdinFailOpen()).trim();
    let payload = {};
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          writeAndExit('{}\n');
          return;
        }
        payload = parsed;
      } catch {
        // Fail-open safely on malformed or truncated stdin JSON (never bypass readonly/dedup guards)
        writeAndExit('{}\n');
        return;
      }
    }
    if (isReadOnlyPayload(payload)) {
      writeAndExit('{}\n');
      return;
    }
    if (mode === 'antigravity') {
      const sk = getSessionKey(payload);
      if (sk && !markSessionOnce(sk)) {
        writeAndExit('{}\n');
        return;
      }
    }
    const cwd = payload?.cwd
      || payload?.workspacePaths?.[0]
      || payload?.workspace_paths?.[0]
      || payload?.workspaceRoots?.[0]
      || payload?.workspace_roots?.[0]
      || process.cwd();
    const snap = buildWorkspaceSnapshot(cwd);
    if (!snap) {
      writeAndExit('{}\n');
      return;
    }
    const out = mode === 'claude'
      ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: snap } }
      : { injectSteps: [{ systemMessage: { systemMessage: snap } }] };
    writeAndExit(`${JSON.stringify(out)}\n`);
  } catch {
    writeAndExit('{}\n');
  }
}
