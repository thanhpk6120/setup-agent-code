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

function locateMemorixCli(nodeBin) {
  const roots = new Set();
  for (const bin of [process.execPath, nodeBin]) {
    const d = path.dirname(bin);
    roots.add(path.join(d, 'node_modules'));
    roots.add(path.resolve(d, '..', 'lib', 'node_modules'));
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    roots.add(path.join(appData, 'npm', 'node_modules'));
  } else {
    roots.add('/opt/homebrew/lib/node_modules');
    roots.add('/usr/local/lib/node_modules');
  }
  for (const root of roots) {
    const candidate = path.join(root, 'memorix', 'dist', 'cli', 'index.js');
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    const res = process.platform === 'win32'
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd root -g'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
      : spawnSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 5000 });
    const out = (res.stdout || '').trim();
    if (res.status === 0 && out) {
      const candidate = path.join(out, 'memorix', 'dist', 'cli', 'index.js');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {}
  return '';
}

async function main() {
  if (await isPortListening(PORT, HOST)) return;

  let nodeBin = process.execPath;
  try { nodeBin = fs.realpathSync(process.execPath); } catch {}
  const cliJs = locateMemorixCli(nodeBin);
  if (!cliJs) {
    process.stderr.write('[memorix-autostart] Cannot locate memorix/dist/cli/index.js\n');
    process.exit(1);
  }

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
