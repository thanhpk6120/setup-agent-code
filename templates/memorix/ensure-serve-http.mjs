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
    ...process.env,
    MEMORIX_ORAMA_HYDRATION_THRESHOLD: process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD || '1',
    MEMORIX_FASTEMBED_CACHE_DIR: process.env.MEMORIX_FASTEMBED_CACHE_DIR || path.join(homeDir, '.memorix', 'models')
  };
  const child = spawn(nodeBin, [cliJs, 'serve-http', '--port', String(PORT)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: homeDir || path.dirname(nodeBin),
    env: childEnv
  });
  child.unref();
}

main().catch(() => process.exit(1));
