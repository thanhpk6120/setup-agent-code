import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { getDaemonStatePath, loadConfig } from './config.mjs';

const DAEMON_SCRIPT = fileURLToPath(new URL('./daemon.mjs', import.meta.url));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function readDaemonState() {
  try {
    const state = JSON.parse(fs.readFileSync(getDaemonStatePath(), 'utf8'));
    if (!state || state.stopped || !state.port || !state.token) return null;
    return state;
  } catch {
    return null;
  }
}

export function httpJson({ port, token, method = 'GET', urlPath, body = null, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {})
      },
      timeout: timeoutMs
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let data = null;
        try { data = raw ? JSON.parse(raw) : {}; } catch { data = { ok: false, error: `invalid JSON response: ${raw.slice(0, 200)}` }; }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`daemon request timeout: ${urlPath}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export async function isDaemonHealthy(state = readDaemonState()) {
  if (!state) return false;
  try {
    const res = await httpJson({ port: state.port, token: state.token, method: 'GET', urlPath: '/health', timeoutMs: 2500 });
    return res.status === 200 && res.data?.ok === true && res.data?.version === 1;
  } catch {
    return false;
  }
}

export async function ensureDaemon({ startTimeoutMs = 20_000 } = {}) {
  const current = readDaemonState();
  if (await isDaemonHealthy(current)) return current;
  const cfg = getConfigSafe();
  if (cfg && cfg.enabled === false) throw new Error('Orchestrator is disabled by config (enabled=false)');
  spawn(process.execPath, [DAEMON_SCRIPT, '--serve'], {
    cwd: process.cwd(),
    env: { ...process.env },
    stdio: 'ignore',
    detached: true,
    windowsHide: true
  }).unref();
  const deadline = Date.now() + startTimeoutMs;
  while (Date.now() < deadline) {
    await delay(150);
    const state = readDaemonState();
    if (await isDaemonHealthy(state)) return state;
  }
  throw new Error('Orchestrator daemon failed to start');
}

export async function daemonRequest(urlPath, body = null, { method = 'POST', timeoutMs } = {}) {
  const state = await ensureDaemon();
  const res = await httpJson({
    port: state.port,
    token: state.token,
    method,
    urlPath,
    body,
    timeoutMs: timeoutMs || (urlPath === '/wait' ? Math.max(10_000, Number(body?.waitMs) || 40_000) + 10_000 : 20_000)
  });
  if (res.status >= 400) {
    const err = new Error(res.data?.error || `daemon HTTP ${res.status}`);
    err.status = res.status;
    err.data = res.data;
    throw err;
  }
  return res.data;
}

export function getConfigSafe() {
  try { return loadConfig().config; } catch { return null; }
}
