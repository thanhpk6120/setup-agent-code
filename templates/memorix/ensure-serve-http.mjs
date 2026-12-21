import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const HOST = '127.0.0.1';
const rawPort = Number(process.env.MEMORIX_HTTP_PORT ?? 3211);
const PORT = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 3211;

function isPortListening(port, host) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ port, host });
    const done = (ok) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(300);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

function normalizeRootDir(p) {
  if (!p) return '';
  let resolved = path.resolve(p);
  if (fs.existsSync(resolved)) {
    try { resolved = fs.realpathSync(resolved); } catch {}
  }
  return resolved;
}

function dedupeRoots(list) {
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const dir = normalizeRootDir(raw);
    if (!dir) continue;
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

function envWithNodeBinFirst(nodeBin) {
  const binDir = path.dirname(nodeBin);
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const current = env[pathKey] || '';
  env[pathKey] = current ? `${binDir}${path.delimiter}${current}` : binDir;
  return env;
}

function getEsmNodeModulesRoots(pkgDir) {
  if (!pkgDir) return [];
  const roots = [];
  let cur = normalizeRootDir(pkgDir);
  while (cur) {
    const base = path.basename(cur);
    const isNm = process.platform === 'win32' ? base.toLowerCase() === 'node_modules' : base === 'node_modules';
    roots.push(isNm ? cur : path.join(cur, 'node_modules'));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dedupeRoots(roots);
}

function getCandidateNodeModulesRoots(nodeBin) {
  const candidates = [];
  const npmEnv = envWithNodeBinFirst(nodeBin);
  try {
    const res = process.platform === 'win32'
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd root -g'], { encoding: 'utf8', timeout: 5000, windowsHide: true, env: npmEnv })
      : spawnSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 5000, env: npmEnv });
    const out = (res.stdout || '').trim();
    if (res.status === 0 && out) candidates.push(out);
  } catch {}
  for (const bin of [nodeBin, process.execPath]) {
    const d = path.dirname(bin);
    candidates.push(path.join(d, 'node_modules'));
    candidates.push(path.resolve(d, '..', 'lib', 'node_modules'));
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'npm', 'node_modules'));
  } else {
    candidates.push('/opt/homebrew/lib/node_modules');
    candidates.push('/usr/local/lib/node_modules');
  }
  return dedupeRoots(candidates);
}

function locatePackageDir(pkgName, roots, markerRel = 'package.json') {
  for (const root of roots) {
    const dir = path.join(root, pkgName);
    if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, markerRel))) {
      return dir;
    }
  }
  return '';
}

async function autoHealRuntimePatches(memorixPkgDir, fastembedPkgDir) {
  // Fail-open auto-heal: re-applies idempotent hybrid/memory patches if npm upgraded memorix or fastembed.
  let patcher = null;
  try {
    patcher = await import(new URL('./patch-memorix.mjs', import.meta.url).href);
  } catch {
    return;
  }
  if (memorixPkgDir && typeof patcher.patchMemorixHybridSupport === 'function') {
    try { patcher.patchMemorixHybridSupport(memorixPkgDir); } catch {}
  }
  if (fastembedPkgDir && typeof patcher.patchFastembedMemory === 'function') {
    try { patcher.patchFastembedMemory(fastembedPkgDir); } catch {}
  }
}

function pathKeyOf(p) {
  const norm = normalizeRootDir(p);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function isSystemDir(dir) {
  const norm = normalizeRootDir(dir);
  if (!norm) return true;
  if (norm === path.parse(norm).root) return true;
  if (process.platform === 'win32') {
    const winRoot = normalizeRootDir(process.env.SystemRoot || 'C:\\Windows').toLowerCase();
    const low = norm.toLowerCase();
    if (low === winRoot || low.startsWith(`${winRoot}${path.sep}`)) return true;
  }
  return false;
}

function isUsableWorkDir(dir, homeKeys) {
  if (!dir) return false;
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  const key = pathKeyOf(dir);
  if (!key || homeKeys.has(key) || isSystemDir(dir)) return false;
  return true;
}

function resolveStartWorkDir(homeDir) {
  const homeKeys = new Set([homeDir, os.homedir()].map(pathKeyOf).filter(Boolean));

  const envRoot = (process.env.MEMORIX_PROJECT_ROOT || '').trim();
  if (isUsableWorkDir(envRoot, homeKeys)) return envRoot;

  try {
    const lastRootFile = path.join(homeDir, '.memorix', 'last-project-root');
    if (fs.existsSync(lastRootFile)) {
      const lastRoot = fs.readFileSync(lastRootFile, 'utf8').trim();
      if (isUsableWorkDir(lastRoot, homeKeys)) return lastRoot;
    }
  } catch {}

  try {
    const cur = process.cwd();
    if (isUsableWorkDir(cur, homeKeys)) return cur;
  } catch {}

  // Never pass $HOME itself (`memorix background start` rejects binding $HOME as project root).
  const memorixDir = path.join(homeDir, '.memorix');
  try { fs.mkdirSync(memorixDir, { recursive: true }); } catch {}
  return memorixDir;
}

async function main() {
  if (await isPortListening(PORT, HOST)) return;

  let nodeBin = process.execPath;
  try { nodeBin = fs.realpathSync(process.execPath); } catch {}
  const roots = getCandidateNodeModulesRoots(nodeBin);
  const memorixPkgDir = locatePackageDir('memorix', roots, path.join('dist', 'cli', 'index.js'));
  const cliJs = memorixPkgDir ? path.join(memorixPkgDir, 'dist', 'cli', 'index.js') : '';
  if (!cliJs || !fs.existsSync(cliJs)) {
    process.stderr.write('[memorix-autostart] Cannot locate memorix/dist/cli/index.js\n');
    process.exit(1);
  }

  // Follow Node ESM ancestor node_modules chain from realpath(memorixPkgDir) ONLY
  // so auto-heal patches the exact fastembed memorix imports and never leaks to unrelated prefixes.
  const fastembedRoots = getEsmNodeModulesRoots(memorixPkgDir);
  const fastembedPkgDir = locatePackageDir('fastembed', fastembedRoots);
  await autoHealRuntimePatches(memorixPkgDir, fastembedPkgDir);

  const homeDir = process.platform === 'win32'
    ? (process.env.USERPROFILE || process.env.HOME || os.homedir())
    : (process.env.HOME || os.homedir());
  const childEnv = {
    ...envWithNodeBinFirst(nodeBin),
    MEMORIX_ORAMA_HYDRATION_THRESHOLD: process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD || '1',
    MEMORIX_FASTEMBED_CACHE_DIR: process.env.MEMORIX_FASTEMBED_CACHE_DIR || path.join(homeDir, '.memorix', 'models'),
    MEMORIX_MAX_HTTP_SESSIONS: process.env.MEMORIX_MAX_HTTP_SESSIONS || '512'
  };
  const workDir = resolveStartWorkDir(homeDir);

  // Prefer managed `memorix background start` so background.json + background.log stay in sync
  // with `memorix background status|stop|restart`. Never spawn a duplicate serve-http when timed
  // out or when another start holds the lock; fall back to `serve-http` only for legacy CLIs.
  const bgRes = spawnSync(nodeBin, [cliJs, 'background', 'start', '--port', String(PORT)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    windowsHide: true,
    cwd: workDir,
    env: childEnv,
    timeout: 65_000
  });
  if (!bgRes.error && bgRes.status === 0) return;
  if (await isPortListening(PORT, HOST)) return;
  if (bgRes.error?.code === 'ETIMEDOUT' || bgRes.signal) return;
  const bgOutput = `${bgRes.stdout || ''}\n${bgRes.stderr || ''}`;
  if (/still in progress|already running|already serving|background\.lock|EADDRINUSE/i.test(bgOutput)) {
    return;
  }

  const child = spawn(nodeBin, [cliJs, 'serve-http', '--port', String(PORT)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: workDir,
    env: childEnv
  });
  child.unref();
}

main().catch(() => process.exit(1));
