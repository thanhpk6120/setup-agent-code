#!/usr/bin/env node
// UserPromptSubmit hook: publish the current Claude host session_id for the orchestrator MCP proxy.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

function readCacheDir() {
  if (process.env.ORCHESTRATOR_CACHE_DIR) {
    const dir = path.resolve(process.env.ORCHESTRATOR_CACHE_DIR);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  const base = process.platform === 'win32'
    ? (process.env.LOCALAPPDATA || process.env.APPDATA || os.tmpdir())
    : (process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'));
  const dir = path.join(base, 'agent-orchestrator');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function canonicalRoot(cwd) {
  const resolved = path.resolve(cwd || process.cwd());
  let root = resolved;
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: resolved, encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true
    }).trim();
    if (top) root = path.resolve(top);
  } catch { /* non-git */ }
  try { return fs.realpathSync.native(root); } catch { return root; }
}

function pointerPath(root) {
  const key = process.platform === 'win32' ? root.toLowerCase() : root;
  const digest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  return path.join(readCacheDir(), `host-pointer-${digest}.json`);
}

function entryTimestamp(entry) {
  return Date.parse(String(entry && typeof entry === 'object' ? (entry.ts || '') : (entry || '')));
}

function entryPidAlive(entry) {
  const pid = Number(entry && typeof entry === 'object' ? entry.pid : 0);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code !== 'ESRCH'; }
}

function pruneSessions(sessions, nowMs) {
  for (const [id, entry] of Object.entries(sessions)) {
    const parsed = entryTimestamp(entry);
    if (!id || !Number.isFinite(parsed) || nowMs - parsed > 24 * 60 * 60 * 1000 || !entryPidAlive(entry)) delete sessions[id];
  }
}

function main() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { return; }
  if (!raw.trim()) return;
  let payload;
  try { payload = JSON.parse(raw); } catch { return; }
  const sessionId = String(payload?.session_id || payload?.sessionId || '').trim();
  if (!/^[A-Za-z0-9._:-]{4,200}$/.test(sessionId)) return;
  const root = canonicalRoot(payload?.cwd || process.cwd());
  const target = pointerPath(root);
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const eventName = String(payload?.hook_event_name || payload?.hookEventName || '').toLowerCase();
  let existing = {};
  try { existing = JSON.parse(fs.readFileSync(target, 'utf8')); } catch { /* new pointer */ }
  const existingSessions = existing?.schemaVersion === 2 && existing?.sessions && typeof existing.sessions === 'object' && !Array.isArray(existing.sessions)
    ? { ...existing.sessions }
    : {};
  pruneSessions(existingSessions, nowMs);
  if (eventName === 'sessionend') {
    if (!Object.prototype.hasOwnProperty.call(existingSessions, sessionId)) return;
    delete existingSessions[sessionId];
    const latest = existing?.sessionId && existingSessions[existing.sessionId]
      ? String(existing.sessionId)
      : (Object.entries(existingSessions)
          .sort((a, b) => entryTimestamp(b[1]) - entryTimestamp(a[1]))[0]?.[0] || '');
    const data = {
      schemaVersion: 2,
      workspaceRoot: root,
      sessionId: latest,
      sessions: existingSessions,
      updatedAt: nowIso
    };
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      try { fs.renameSync(tmp, target); } catch { fs.writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 }); }
    } catch { /* fail-open */ }
    return;
  }
  const sessions = existingSessions;
  const priorEntry = sessions[sessionId];
  const priorPid = Number(priorEntry && typeof priorEntry === 'object' ? priorEntry.pid : 0);
  sessions[sessionId] = { ts: nowIso, ...(Number.isInteger(priorPid) && priorPid > 0 ? { pid: priorPid } : {}) };
  pruneSessions(sessions, nowMs);
  const data = {
    schemaVersion: 2,
    workspaceRoot: root,
    sessionId,
    sessions,
    updatedAt: nowIso
  };
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try { fs.renameSync(tmp, target); } catch { fs.writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 }); }
  } catch { /* fail-open: hook errors must not block the host */ }
}

try { main(); } catch { /* ignore */ }
