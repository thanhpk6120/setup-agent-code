// core/lib/util.mjs - shared plumbing for the setup engine.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';

export const isWin = process.platform === 'win32';
export const isMac = process.platform === 'darwin';
export const osKey = isWin ? 'win' : 'unix';

const COLORS = {
  reset: '\u001b[0m', red: '\u001b[31m', green: '\u001b[32m', yellow: '\u001b[33m',
  cyan: '\u001b[36m', gray: '\u001b[90m', bold: '\u001b[1m'
};

export const log = {
  quiet: false,
  verbose: false,
  info(msg) { if (!log.quiet) console.log(msg); },
  phase(id, title) { if (!log.quiet) console.log(`\n${COLORS.cyan}== [${id}] ${title}${COLORS.reset}`); },
  ok(msg) { if (!log.quiet) console.log(`  ${COLORS.green}-> ${msg}${COLORS.reset}`); },
  skip(msg) { if (!log.quiet) console.log(`  ${COLORS.gray}-> [Skip] ${msg}${COLORS.reset}`); },
  warn(msg) { (log.quiet ? console.error : console.log)(`  ${COLORS.yellow}[!] ${msg}${COLORS.reset}`); },
  error(msg) { console.error(`  ${COLORS.red}[X] ${msg}${COLORS.reset}`); },
  debug(msg) { if (log.verbose && !log.quiet) console.log(`  ${COLORS.gray}... ${msg}${COLORS.reset}`); }
};

/** Expand %VAR% (Windows), ~ and environment variables in a manifest path. */
export function expand(rawPath, env = process.env) {
  if (!rawPath) return '';
  let out = String(rawPath);
  out = out.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, name) => env[name] ?? '');
  out = out.replace(/^~(?=$|[\\/])/, os.homedir());
  return path.normalize(out);
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function writeFileAtomic(file, content) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, file);
}

export function exists(p) {
  try { fs.accessSync(p); return true; } catch { return false; }
}

/** Timestamp used for .bak files: YYYYMMDD-HHmmss */
export function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Copy target to <target>.bak.<stamp> before overwriting. Returns backup path or null. */
export function backupFile(target, dryRun = false) {
  if (!exists(target)) return null;
  const bak = `${target}.bak.${stamp()}`;
  if (dryRun) { log.debug(`[dry-run] backup ${target} -> ${bak}`); return bak; }
  fs.copyFileSync(target, bak);
  log.debug(`backup: ${bak}`);
  return bak;
}

/** Move a file or directory to the OS trash. Never permanently deletes. */
export function trash(target, dryRun = false) {
  if (!exists(target)) return true;
  if (dryRun) { log.debug(`[dry-run] trash ${target}`); return true; }
  if (isWin) {
    const isDir = fs.statSync(target).isDirectory();
    const method = isDir ? 'DeleteDirectory' : 'DeleteFile';
    const script = [
      'Add-Type -AssemblyName Microsoft.VisualBasic',
      `[Microsoft.VisualBasic.FileIO.FileSystem]::${method}($env:SAC_TRASH_TARGET,` +
      `[Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,` +
      `[Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)`
    ].join('; ');
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      env: { ...process.env, SAC_TRASH_TARGET: target },
      windowsHide: true
    });
    if (r.status !== 0) {
      log.warn(`Khong chuyen duoc vao Recycle Bin: ${target} (${(r.stderr || '').trim()}); dung thu muc ~/.Trash`);
    } else {
      log.debug(`trash: ${target}`);
      return true;
    }
  }
  const trashDir = path.join(os.homedir(), '.Trash');
  ensureDir(trashDir);
  const dest = path.join(trashDir, `${path.basename(target)}.${Date.now()}`);
  try {
    fs.renameSync(target, dest);
    log.debug(`trash: ${target} -> ${dest}`);
    return true;
  } catch (err) {
    if (err?.code !== 'EXDEV') {
      log.warn(`Khong chuyen duoc vao Trash: ${target} (${err?.message || err})`);
      return false;
    }
    for (const [cmd, args] of [['gio', ['trash', '--', target]], ['trash-put', ['--', target]]]) {
      const r = spawnSync(cmd, args, { encoding: 'utf8' });
      if (r.status === 0) {
        log.debug(`trash (${cmd}): ${target}`);
        return true;
      }
    }
    const canonicalDir = (p) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    const tmpBase = canonicalDir(os.tmpdir());
    const resolvedTargetParent = canonicalDir(path.dirname(target));
    const resolvedTarget = path.join(resolvedTargetParent, path.basename(path.resolve(target)));
    const uidSuffix = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
    const sameFsTrash = path.join(tmpBase, `.setup-agent-code-trash-${uidSuffix}`);
    const isInsideTmp = resolvedTarget.startsWith(`${tmpBase}${path.sep}`);
    const isInsideSameFsTrash = resolvedTarget === sameFsTrash || resolvedTarget.startsWith(`${sameFsTrash}${path.sep}`);
    if (isInsideTmp && !isInsideSameFsTrash) {
      try {
        fs.mkdirSync(sameFsTrash, { recursive: true, mode: 0o700 });
        const st = fs.lstatSync(sameFsTrash);
        const ownerOk = typeof process.getuid !== 'function' || st.uid === process.getuid();
        if (!st.isDirectory() || st.isSymbolicLink() || !ownerOk) {
          throw new Error(`Unsafe EXDEV trash dir: ${sameFsTrash}`);
        }
        const tmpDest = path.join(sameFsTrash, `${path.basename(target)}.${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
        fs.renameSync(resolvedTarget, tmpDest);
        log.debug(`trash (same-fs tmp): ${target} -> ${tmpDest}`);
        return true;
      } catch (tmpErr) {
        log.warn(`Khong chuyen duoc vao Trash (EXDEV fallback): ${target} (${tmpErr?.message || tmpErr})`);
        return false;
      }
    }
    log.warn(`Khong chuyen duoc vao Trash (EXDEV): ${target}`);
    return false;
  }
}

export function which(cmd) {
  const finder = isWin ? 'where' : 'which';
  const r = spawnSync(finder, [cmd], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const results = (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!results.length) return null;
  if (isWin) {
    const prefer = ['.exe', '.cmd', '.bat', '.ps1'];
    for (const ext of prefer) {
      const match = results.find((item) => item.toLowerCase().endsWith(ext));
      if (match) return match;
    }
  }
  return results[0];
}

/** Rewrite an fnm versioned installation path to `<fnm>/aliases/default/...` when default points to it. */
export function preferFnmDefaultAlias(resolvedPath) {
  if (!resolvedPath) return resolvedPath;
  const text = String(resolvedPath);
  const match = text.match(/^(.*[/\\]fnm)[/\\]node-versions[/\\][^/\\]+[/\\]installation((?:[/\\].*)?)$/i);
  if (!match) return resolvedPath;
  const fnmRoot = match[1];
  const suffix = match[2] || '';
  const versionDir = text.slice(0, text.length - suffix.length);
  const defaultAlias = path.join(fnmRoot, 'aliases', 'default');
  if (!exists(defaultAlias)) return resolvedPath;
  try {
    const aliasReal = path.resolve(fs.realpathSync(defaultAlias));
    const versionReal = path.resolve(fs.realpathSync(versionDir));
    const same = isWin
      ? aliasReal.toLowerCase() === versionReal.toLowerCase()
      : aliasReal === versionReal;
    if (!same) return resolvedPath;
    const rel = suffix.replace(/^[/\\]+/, '');
    const candidate = rel ? path.join(defaultAlias, rel) : defaultAlias;
    return exists(candidate) ? candidate : resolvedPath;
  } catch {
    return resolvedPath;
  }
}

export function autostartNodeExe(
  execPath = process.execPath,
  { existsFn = fs.existsSync, realpathFn = fs.realpathSync, preferFnmFn = preferFnmDefaultAlias } = {}
) {
  // Preserve stable version-manager symlinks (e.g. C:\nvm4w\nodejs\node.exe, fnm/aliases/default)
  // so OS autostart survives future Node upgrades; never persist ephemeral fnm_multishells paths.
  const candidate = execPath || process.execPath;
  const isEphemeral = /[\\/]fnm_multishells[\\/]/i.test(String(candidate || ''));
  if (candidate && !isEphemeral && existsFn(candidate)) {
    return preferFnmFn(candidate);
  }
  try {
    return preferFnmFn(realpathFn(candidate));
  } catch {
    return preferFnmFn(candidate);
  }
}

export function resolveStableBin(cmd) {
  const found = which(cmd);
  if (found && /[/\\]fnm_multishells[/\\]/i.test(found)) {
    let realDir = path.dirname(process.execPath);
    try { realDir = path.dirname(fs.realpathSync(process.execPath)); } catch {}
    const sibling = path.join(realDir, isWin ? `${cmd}.cmd` : cmd);
    if (exists(sibling) && !/[/\\]fnm_multishells[/\\]/i.test(sibling)) return preferFnmDefaultAlias(sibling);
    return cmd;
  }
  return found ? preferFnmDefaultAlias(found) : cmd;
}

export function versionOf(cmd, args = ['--version'], timeout = 15000) {
  try {
    const bin = which(cmd) || cmd;
    const { file, argv, windowsVerbatimArguments } = spawnAdapter(bin, args);
    const r = spawnSync(file, argv, { encoding: 'utf8', timeout, windowsHide: true, windowsVerbatimArguments });
    if (r.error || r.status !== 0) return '';
    const out = `${r.stdout || ''} ${r.stderr || ''}`.trim();
    const m = out.match(/\d+\.\d+\.\d+/);
    return m ? m[0] : (out ? out.split(/\r?\n/)[0].slice(0, 60) : '');
  } catch { return ''; }
}

/** Windows cannot execute .cmd/.bat without cmd.exe; wrap explicitly instead of shell:true. */
export function spawnAdapter(cmd, args, cwd) {
  if (isWin && /\.(cmd|bat)$/i.test(cmd)) {
    // cmd.exe reads a forward slash as a switch, and a relative path is
    // resolved against its own cwd: hand it one absolute backslash path.
    const exe = /[\\/]/.test(cmd)
      ? path.resolve(cwd || process.cwd(), cmd).split('/').join('\\')
      : cmd;
    const quoted = [exe, ...args].map((item) => {
      const text = String(item);
      // Quotes must reach cmd.exe literally; backslash-escaping them makes the
      // backslash part of the path (C:\Program Files\nodejs\npm.cmd fails).
      return /[\s"]/.test(text) ? '"' + text + '"' : text;
    });
    // cmd.exe reads one command string, so node must not re-quote it: verbatim.
    // `/s /c` strips the first and last quote, so the whole command is wrapped
    // once more; without that, "C:\Program Files\..." is read as "C:\Program".
    return {
      file: process.env.ComSpec || 'cmd.exe',
      argv: ['/d', '/s', '/c', '"' + quoted.join(' ') + '"'],
      windowsVerbatimArguments: true
    };
  }
  return { file: cmd, argv: args };
}

export function run(cmd, args = [], opts = {}) {
  const { timeout = 600000, allowFail = false, capture = true, env = process.env, cwd } = opts;
  // Bare names must be resolved first: on Windows spawnSync cannot execute `npm`/`npx`
  // (they are .cmd shims), and it fails with ENOENT instead of finding them on PATH.
  const resolved = /[\\/]/.test(cmd) ? cmd : (which(cmd) || cmd);
  log.debug(`run: ${resolved} ${args.join(' ')}`);
  const { file, argv, windowsVerbatimArguments } = spawnAdapter(resolved, args, cwd);
  const r = spawnSync(file, argv, {
    encoding: 'utf8',
    timeout,
    cwd,
    env,
    windowsHide: true,
    windowsVerbatimArguments,
    stdio: capture ? 'pipe' : 'inherit'
  });
  if (r.error) {
    if (!allowFail) log.debug(`spawn error: ${r.error.message}`);
    return { ok: false, status: -1, stdout: '', stderr: r.error.message };
  }
  const ok = r.status === 0;
  if (!ok && !allowFail) log.debug(`exit ${r.status}: ${(r.stderr || '').slice(0, 400)}`);
  return { ok, status: r.status ?? -1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

export function npmGlobalRoot() {
  const r = run('npm', ['root', '-g'], { allowFail: true, timeout: 20000 });
  return r.ok ? r.stdout.trim() : '';
}

export function resolveNpmPath(relative) {
  let root = npmGlobalRoot();
  if (!root) return '';
  if (/[/\\]fnm_multishells[/\\]/i.test(root)) {
    try { root = fs.realpathSync(root); } catch {}
  }
  return preferFnmDefaultAlias(path.join(root, ...relative.split('/')));
}

/** Version compare for x.y.z strings. Returns true when a >= b. */
export function versionGte(a, b) {
  const pa = String(a).match(/\d+\.\d+\.\d+/);
  const pb = String(b).match(/\d+\.\d+\.\d+/);
  if (!pa || !pb) return false;
  const A = pa[0].split('.').map(Number);
  const B = pb[0].split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (A[i] > B[i]) return true;
    if (A[i] < B[i]) return false;
  }
  return true;
}

export function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

export function listDirs(dir) {
  if (!exists(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
}

export function copyDir(src, dest, { filter } = {}) {
  ensureDir(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (filter && !filter(entry.name, from)) continue;
    if (entry.isDirectory()) copyDir(from, to, { filter });
    else { ensureDir(path.dirname(to)); fs.copyFileSync(from, to); }
  }
}

export function parseEnvFile(file) {
  const vars = {};
  if (!exists(file)) return vars;
  for (const raw of readText(file).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    // Strip an inline comment only when the value is not quoted.
    if (!/^["']/.test(value)) value = value.replace(/\s+#.*$/, '');
    value = value.replace(/^["'](.*)["']$/, '$1');
    if (key) vars[key] = value;
  }
  return vars;
}

export function saveEnvValue(file, key, value) {
  ensureDir(path.dirname(file));
  const current = exists(file) ? readText(file) : '';
  const lines = current ? current.split(/\r?\n/).filter((l) => l && !l.startsWith(`${key}=`)) : [];
  lines.push(`${key}=${value}`);
  writeFileAtomic(file, `${lines.join('\n')}\n`);
}

export function tty() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export function createPrompt(options) {
  const rl = tty() ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
  async function ask(question) {
    if (!rl) return '';
    return new Promise((resolve) => rl.question(question, (answer) => resolve(answer)));
  }
  function close() { if (rl) rl.close(); }
  return { ask, close, interactive: Boolean(rl) && !options.yes };
}

export function mask(value) {
  return value ? '***' : '';
}
