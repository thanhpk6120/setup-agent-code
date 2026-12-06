// Zero-dependency execution & safety helpers for process-tool MCP:
// - Soft-delete / hard-delete guard (shared by proc_run & proc_checks)
// - Shell resolution & Windows PowerShell wrapper unwrapping for fast allowlisted binaries
// - Non-interactive git env & bounded binary runner

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const SAFE_DELETE_STMT_RE = /^(?:trash(?:-put)?|gio\s+trash|recycle(?:-item)?|move-item\s+.*-destination\s+\$?env:temp)\b/i;
const LEADING_CTRL_RE = /^(?:(?:then|do|else|elif)\b\s*|[({&]\s*)+/i;
const HARD_DELETE_HEAD_RE = /^(?:(?:sudo|env|command|builtin|nohup|time|nice|ionice|exec|call|start|xargs(?:\s+-[^\s]+(?:\s+[^-\s][^\s]*)?)*)\s+)*(?:"(?:[^"\r\n]*[/\\])?(?:rm|rmdir|del|erase|rd|ri|remove-item|unlink|shred)(?:\.exe)?"|'(?:[^'\r\n]*[/\\])?(?:rm|rmdir|del|erase|rd|ri|remove-item|unlink|shred)(?:\.exe)?'|(?:[^\s"';|&`(){}=<>]*[/\\])?(?:rm|rmdir|del|erase|rd|ri|remove-item|unlink|shred)(?:\.exe)?)(?:(?:\s+|\/[pfqsa])|$)/i;
const HARD_DELETE_INLINE_RE = /\b(?:find\b[^\r\n;&|]*(?:\s-delete\b|\s-exec(?:dir)?\b[^\r\n;&|]*\b(?:rm|rmdir|unlink|shred|del)\b)|xargs\b[^\r\n;&|]*\b(?:rm|rmdir|unlink|shred|del)\b|git\s+clean\b[^\r\n;&|]*-[a-z]*f|remove-item\b|(?:bash|sh|zsh|dash|pwsh|powershell|cmd)(?:\.exe)?\b[^\r\n;&|]*(?:-[a-z]*c\b|\/[ck]\b|-command\b)[^\r\n;&|]*\b(?:rm|rmdir|del|erase|rd|ri|remove-item|unlink|shred)\b|(?:fs(?:\.promises)?|fsp)\.(?:rm|rmdir|unlink)(?:sync)?\s*\(|os\.(?:remove|unlink)\s*\(|shutil\.rmtree\s*\(|file\.delete\s*\(|directory\.delete\s*\()|\{\s*(?:rm|rmdir|del|erase|rd|ri|remove-item|unlink|shred)\b/i;

export const HARD_DELETE_BLOCK_MSG =
  '[LOI NGHIEM TRONG] Thao tac xoa cung bi chan trong process-tool! ' +
  'QUY TAC TIEN QUYET: TUYET DOI KHONG xoa cung/xoa vinh vien file hoac thu muc. ' +
  'BAT BUOC chuyen vao Thung rac (Trash / Recycle Bin), vd: trash <duong_dan>.';

export function splitShellSegmentsQuoteAware(src, { winQuoting = false } = {}) {
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (winQuoting) {
        if (ch === '`' && i + 1 < src.length) {
          cur += src[++i];
        } else if (ch === '"') {
          quote = '';
        }
      } else if (ch === '\\' && i + 1 < src.length) {
        cur += src[++i];
      } else if (ch === '"') {
        quote = '';
      }
      continue;
    }
    if (!winQuoting && ch === '\\' && i + 1 < src.length) {
      cur += ch + src[++i];
      continue;
    }
    if (winQuoting && ch === '`' && i + 1 < src.length) {
      cur += ch + src[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '\r' || ch === '\n') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === '|') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      if (src[i + 1] === '|') i += 1;
      continue;
    }
    if (ch === '&') {
      const prev = i > 0 ? src[i - 1] : '';
      const next = i + 1 < src.length ? src[i + 1] : '';
      if (next === '&') {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
        i += 1;
        continue;
      }
      if (prev !== '>' && prev !== '<' && next !== '>') {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const ENV_ASSIGN_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WRAPPER_VALUE_FLAGS = {
  sudo: new Set(['-u', '--user', '-g', '--group', '-C', '--close-from', '-D', '--chdir', '-h', '--host', '-p', '--prompt', '-r', '--role', '-t', '--type', '-T', '--command-timeout']),
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  nice: new Set(['-n', '--adjustment']),
  ionice: new Set(['-c', '--class', '-n', '--classdata', '-p', '-P', '-u']),
  timeout: new Set(['-s', '--signal', '-k', '--kill-after']),
  exec: new Set(['-a']),
  command: new Set(),
  builtin: new Set(),
  nohup: new Set(),
  time: new Set()
};

function stripLeadingEnvAndWrappers(seg) {
  const tokens = tokenizeSimpleArgs(seg);
  if (!tokens || tokens.length === 0) return seg;
  let i = 0;
  for (let round = 0; round < 10 && i < tokens.length; round += 1) {
    if (ENV_ASSIGN_TOKEN_RE.test(tokens[i])) {
      i += 1;
      continue;
    }
    const cmd = tokens[i].toLowerCase().replace(/^.*[/\\]/, '').replace(/\.exe$/, '');
    if (!Object.prototype.hasOwnProperty.call(WRAPPER_VALUE_FLAGS, cmd)) break;
    const valFlags = WRAPPER_VALUE_FLAGS[cmd];
    i += 1;
    while (i < tokens.length && tokens[i].startsWith('-')) {
      const flag = tokens[i];
      i += 1;
      if (flag === '--') break;
      const hasEq = flag.includes('=');
      if (!hasEq && valFlags.has(flag) && i < tokens.length) {
        i += 1;
      }
    }
    if (cmd === 'timeout' && i < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[i])) {
      i += 1;
      if (i < tokens.length && tokens[i] === '--') i += 1;
    }
  }
  return tokens.slice(i).join(' ').trim();
}

function checkSegmentsForHardDelete(segments) {
  for (const rawSeg of segments) {
    const seg = rawSeg.replace(LEADING_CTRL_RE, '').trim();
    if (!seg) continue;
    if (SAFE_DELETE_STMT_RE.test(seg)) continue;
    if (HARD_DELETE_HEAD_RE.test(seg)) return true;
    if (HARD_DELETE_INLINE_RE.test(seg)) return true;
    const stripped = stripLeadingEnvAndWrappers(seg);
    if (stripped && stripped !== seg) {
      if (SAFE_DELETE_STMT_RE.test(stripped)) continue;
      if (HARD_DELETE_HEAD_RE.test(stripped)) return true;
    }
  }
  return false;
}

export function hasUnsafeHardDelete(command) {
  const src = String(command || '');
  if (!src.trim()) return false;
  if (checkSegmentsForHardDelete(splitShellSegmentsQuoteAware(src, { winQuoting: false }))) return true;
  if (checkSegmentsForHardDelete(splitShellSegmentsQuoteAware(src, { winQuoting: true }))) return true;
  return false;
}

export function isInsideCwdLexical(baseCwd, targetPath) {
  const rel = path.relative(baseCwd, targetPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function assertInsideCwd(baseCwd, targetPath, rawLabel = targetPath) {
  if (process.env.PROCESS_TOOL_ALLOW_OUTSIDE_CWD === '1') return;
  if (!isInsideCwdLexical(baseCwd, targetPath)) {
    throw new Error(`Path escapes cwd: ${rawLabel}`);
  }
  if (fs.existsSync(targetPath)) {
    const realBase = fs.realpathSync(baseCwd);
    const realTarget = fs.realpathSync(targetPath);
    if (!isInsideCwdLexical(realBase, realTarget)) {
      throw new Error(`Path escapes cwd via symlink: ${rawLabel}`);
    }
  }
}

function getPathDirs(env = process.env) {
  let pathEnv = '';
  if (process.platform === 'win32') {
    for (const [k, v] of Object.entries(env || {})) {
      if (k.toLowerCase() === 'path' && typeof v === 'string' && v) {
        pathEnv = v;
        break;
      }
    }
  } else {
    pathEnv = (env && typeof env.PATH === 'string') ? env.PATH : '';
  }
  return pathEnv
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}

function isExecutableFile(full) {
  try {
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(full, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function whichQuick(bin, env = process.env) {
  for (const dir of getPathDirs(env)) {
    const full = path.join(dir, bin);
    if (isExecutableFile(full)) return full;
  }
  return null;
}

function resolveDirectWinExe(head, env = process.env) {
  // Respect PATH order and Windows shim precedence: if .com/.bat/.cmd/.ps1 appears
  // in an earlier (or same) PATH directory before .exe, fall back to PowerShell.
  const shimExts = ['.com', '.bat', '.cmd', '.ps1'];
  for (const dir of getPathDirs(env)) {
    for (const ext of shimExts) {
      if (isExecutableFile(path.join(dir, `${head}${ext}`))) return null;
    }
    const exePath = path.join(dir, `${head}.exe`);
    if (isExecutableFile(exePath)) return exePath;
  }
  return null;
}

export function tokenizeSimpleArgs(input) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length && input[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (quote) return null; // unbalanced quote
  if (hasToken) tokens.push(cur);
  return tokens;
}

// Allowlisted direct binaries that can bypass PowerShell cold-start on Windows when invoked cleanly
const DIRECT_WIN_BINARIES = new Set([
  'git', 'node', 'rg', 'python', 'python3', 'pytest', 'cargo', 'go', 'dotnet', 'java', 'javac'
]);
const SHELL_META_RE = /[|&;<>`$()*\r\n~#?[\]%@{}]/;
const PWSH_WRAPPER_RE = /^(?:pwsh|powershell)(?:\.exe)?\s+(?:-(?:NoLogo|NoProfile|NonInteractive)\s+)*-(?:Command|c)\s+(.+)$/i;

function unwrapOuterQuotesOnly(body) {
  if (body.length < 2) return body;
  const q = body[0];
  if ((q !== '"' && q !== "'") || body[body.length - 1] !== q) return body;
  // Ensure the opening quote matches the very last character (no earlier unescaped closing quote)
  for (let i = 1; i < body.length - 1; i += 1) {
    if (body[i] === q && body[i - 1] !== '\\') return body;
  }
  return body.slice(1, -1).trim();
}

export function tryUnwrapSimpleCommand(command, env = process.env) {
  if (process.platform !== 'win32') return null;
  let inner = String(command || '').trim();
  const wrapMatch = inner.match(PWSH_WRAPPER_RE);
  if (wrapMatch) {
    inner = unwrapOuterQuotesOnly(wrapMatch[1].trim());
  }
  if (!inner || SHELL_META_RE.test(inner)) return null;
  // Preserve PowerShell doubled-quote escapes ('' / "") and Windows backslash quoting
  if (/''|""/.test(inner) || /"[^"]*\\[^"]*"/.test(inner)) return null;
  const tokens = tokenizeSimpleArgs(inner);
  if (!tokens || tokens.length === 0) return null;
  const head = tokens[0].toLowerCase().replace(/\.exe$/, '');
  if (!DIRECT_WIN_BINARIES.has(head)) return null;
  const resolved = resolveDirectWinExe(head, env);
  if (!resolved) return null;
  return { file: resolved, argv: tokens.slice(1), windowsVerbatimArguments: false };
}

export function resolveShell(shellOpt = 'auto', command = '', env = process.env) {
  const kind = String(shellOpt || 'auto').toLowerCase();
  const isWin = process.platform === 'win32';
  if (kind === 'auto' && isWin) {
    const direct = tryUnwrapSimpleCommand(command, env);
    if (direct) return direct;
  }
  const pwshArgs = (cmd) => [
    '-NoLogo', '-NoProfile', '-NonInteractive',
    '-EncodedCommand', Buffer.from(cmd, 'utf16le').toString('base64')
  ];
  if (kind === 'cmd') {
    if (isWin) {
      return {
        file: env.ComSpec || process.env.ComSpec || 'cmd.exe',
        argv: ['/d', '/s', '/c', `"${command}"`],
        windowsVerbatimArguments: true
      };
    }
    return { file: env.ComSpec || process.env.ComSpec || 'cmd.exe', argv: ['/d', '/s', '/c', command], windowsVerbatimArguments: false };
  }
  if (kind === 'bash') return { file: 'bash', argv: ['-lc', command], windowsVerbatimArguments: false };
  if (kind === 'sh') return { file: 'sh', argv: ['-c', command], windowsVerbatimArguments: false };
  if (kind === 'pwsh') {
    const pwsh = isWin ? (whichQuick('pwsh.exe', env) || whichQuick('powershell.exe', env) || 'powershell.exe') : (whichQuick('pwsh', env) || 'pwsh');
    return { file: pwsh, argv: pwshArgs(command), windowsVerbatimArguments: false };
  }
  if (isWin) {
    const pwsh = whichQuick('pwsh.exe', env) || whichQuick('powershell.exe', env) || 'powershell.exe';
    return { file: pwsh, argv: pwshArgs(command), windowsVerbatimArguments: false };
  }
  const bash = whichQuick('bash', env);
  if (bash) return { file: bash, argv: ['-lc', command], windowsVerbatimArguments: false };
  return { file: '/bin/sh', argv: ['-c', command], windowsVerbatimArguments: false };
}

export function withNonInteractiveGitEnv(baseEnv = process.env) {
  return {
    ...baseEnv,
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GCM_INTERACTIVE: 'never'
  };
}

let cachedRgPath;
export function findRipgrep() {
  if (cachedRgPath !== undefined) return cachedRgPath;
  cachedRgPath = process.platform === 'win32'
    ? whichQuick('rg.exe')
    : whichQuick('rg');
  return cachedRgPath;
}

export function execBinaryAsync(file, argv, { cwd = process.cwd(), timeoutMs = 30_000, env = process.env, maxOutputBytes = 2 * 1024 * 1024, windowsVerbatimArguments = false } = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdoutBufs = [];
    let stderrBufs = [];
    let totalBytes = 0;
    let capped = false;
    let timedOut = false;
    let settled = false;
    let timer;

    let child;
    try {
      child = spawn(file, argv, {
        cwd,
        env,
        detached: process.platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: Boolean(windowsVerbatimArguments),
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      resolve({
        exitCode: -1,
        stdout: '',
        stderr: '',
        error: err.message,
        timedOut: false,
        durationMs: Date.now() - startedAt
      });
      return;
    }

    let killTimer;
    let failsafeTimer;
    const finish = (exitCode, error = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (failsafeTimer) clearTimeout(failsafeTimer);
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutBufs).toString('utf8'),
        stderr: Buffer.concat(stderrBufs).toString('utf8'),
        error,
        timedOut,
        capped,
        durationMs: Date.now() - startedAt
      });
    };

    const append = (target, chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (totalBytes >= maxOutputBytes) {
        capped = true;
        return;
      }
      const remain = maxOutputBytes - totalBytes;
      if (buf.length > remain) {
        target.push(buf.subarray(0, remain));
        totalBytes += remain;
        capped = true;
      } else {
        target.push(buf);
        totalBytes += buf.length;
      }
    };

    child.stdout?.on('data', (c) => append(stdoutBufs, c));
    child.stderr?.on('data', (c) => append(stderrBufs, c));
    child.on('error', (err) => finish(-1, err.message));
    child.on('close', (code) => finish(code ?? -1, null));

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        const forceFinish = () => {
          try { child.stdout?.destroy(); } catch {}
          try { child.stderr?.destroy(); } catch {}
          finish(-1, 'timed out');
        };
        try {
          if (process.platform === 'win32' && child.pid) {
            const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' });
            killer.on('error', () => {});
            failsafeTimer = setTimeout(forceFinish, 1000);
            failsafeTimer.unref();
          } else if (child.pid) {
            try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
            killTimer = setTimeout(() => {
              if (settled) return;
              try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
              failsafeTimer = setTimeout(forceFinish, 300);
              failsafeTimer.unref();
            }, 300);
            killTimer.unref();
          } else {
            try { child.kill('SIGTERM'); } catch {}
            failsafeTimer = setTimeout(forceFinish, 300);
            failsafeTimer.unref();
          }
        } catch {
          forceFinish();
        }
      }, timeoutMs);
      timer.unref();
    }
  });
}
