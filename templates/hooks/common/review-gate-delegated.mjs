// Shared delegated-edit marker helper used by the Orchestrator daemon and Review Gate hooks.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { trashFileSafe, tryAcquireFileLock, writeFileAtomic } from './review-gate-acp-broker.mjs';

export const MARKER_SCHEMA_VERSION = 1;
const DEFAULT_MARKER_TTL_MS = 2 * 60 * 60 * 1000;

function cacheDir() {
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

function hash(value, len = 24) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, len);
}

export function canonicalWorkspaceRoot(cwd) {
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

function markerTtlMs() {
  const raw = Number(process.env.ORCHESTRATOR_MARKER_TTL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MARKER_TTL_MS;
}

function workspaceMarkerDir(root) {
  return path.join(cacheDir(), 'markers', hash(process.platform === 'win32' ? root.toLowerCase() : root));
}

function isMarkerExpired(data, now = Date.now(), ttl = markerTtlMs()) {
  const created = Date.parse(data?.createdAt || '');
  return Number.isFinite(created) && now - created > ttl;
}

function withMarkerLock(target, fn, { waitMs = 5_000, staleMs = 5_000 } = {}) {
  const lockPath = `${target}.lock`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const lock = tryAcquireFileLock(lockPath, { staleMs, liveStaleMs: 5_000 });
    if (lock) {
      try { return fn(); } finally { try { lock.release(); } catch { /* ignore */ } }
    }
    if (Date.now() >= deadline) throw new Error(`Timed out acquiring marker lock: ${path.basename(lockPath)}`);
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); } catch { /* ignore */ }
  }
}

function pruneExpiredMarkersInDir(dir, { max = 1 } = {}) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return 0; }
  const now = Date.now();
  const ttl = markerTtlMs();
  let pruned = 0;
  for (const name of names) {
    if (pruned >= max) break;
    const full = path.join(dir, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (isMarkerExpired(parsed, now, ttl)) {
        trashFileSafe(full);
        pruned += 1;
      }
    } catch {
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > ttl) {
          trashFileSafe(full);
          pruned += 1;
        }
      } catch { /* ignore */ }
    }
  }
  return pruned;
}

export function markerDir(workspaceRoot) {
  return workspaceMarkerDir(canonicalWorkspaceRoot(workspaceRoot));
}

export function markerPath(workspaceRoot, hostSessionToken) {
  return path.join(markerDir(workspaceRoot), `${hash(hostSessionToken || 'default')}.json`);
}

export function writeMarker(workspaceRoot, hostSessionToken, marker) {
  const root = canonicalWorkspaceRoot(workspaceRoot);
  const dir = workspaceMarkerDir(root);
  pruneExpiredMarkersInDir(dir);
  const target = path.join(dir, `${hash(hostSessionToken || 'default')}.json`);
  const payload = {
    schemaVersion: MARKER_SCHEMA_VERSION,
    contractVersion: 1,
    ...marker,
    changedFiles: Array.isArray(marker.changedFiles) ? marker.changedFiles : [],
    deletedFiles: Array.isArray(marker.deletedFiles) ? marker.deletedFiles : [],
    renamed: Array.isArray(marker.renamed) ? marker.renamed : [],
    hostSessionToken: String(hostSessionToken || ''),
    workspaceRoot: root,
    createdAt: marker.createdAt || new Date().toISOString()
  };
  withMarkerLock(target, () => {
    let existing = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (isMarkerValid(parsed, payload.workspaceRoot) && !parsed.reviewRequestedAt) {
        const age = Date.now() - Date.parse(parsed.createdAt);
        const ttl = markerTtlMs();
        if (age >= 0 && age <= ttl) existing = parsed;
      }
    } catch { /* no existing pending marker */ }
    let merged = payload;
    if (existing) {
      const mergeList = (a, b) => [...new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])].filter((v) => typeof v === 'string' && v.trim()))];
      const mergeText = (a, b, limit) => {
        const parts = [...new Set([a, b].map((v) => String(v || '').trim()).filter(Boolean))];
        return parts.join('\n---\n').slice(0, limit);
      };
      const changedFiles = mergeList(existing.changedFiles, payload.changedFiles);
      const deletedFiles = mergeList(existing.deletedFiles, payload.deletedFiles);
      const taskIds = mergeList([...(Array.isArray(existing.taskIds) ? existing.taskIds : []), existing.taskId], payload.taskId ? [payload.taskId] : []);
      merged = {
        ...payload,
        baseline: existing.baseline || payload.baseline,
        changedFiles,
        deletedFiles,
        renamed: mergeList(existing.renamed, payload.renamed),
        incomplete: Boolean(existing.incomplete || payload.incomplete),
        incompleteReason: mergeText(existing.incompleteReason, payload.incompleteReason, 500),
        diffStat: { ...(payload.diffStat || {}), files: changedFiles.length + deletedFiles.length },
        taskIds,
        taskPrompt: mergeText(existing.taskPrompt, payload.taskPrompt, 8000),
        acceptanceCriteria: mergeText(existing.acceptanceCriteria, payload.acceptanceCriteria, 4000),
        workerSummary: mergeText(existing.workerSummary, payload.workerSummary, 4000),
        firstCreatedAt: existing.firstCreatedAt || existing.createdAt || payload.createdAt,
        createdAt: payload.createdAt
      };
    }
    writeFileAtomic(target, `${JSON.stringify(merged, null, 2)}\n`, 0o600);
  });
  return target;
}

function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || !rel.trim()) return false;
  if (/[\u0000-\u001f]/.test(rel)) return false;
  if (rel === '.') return false;
  if (process.platform === 'win32' && rel.includes(':')) return false;
  if (rel === '~' || rel.startsWith('~/') || rel.startsWith('~\\')) return false;
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || /^[\\/]{2}/.test(rel)) return false;
  const parts = rel.replace(/\\/g, '/').split('/');
  return !parts.some((part) => part === '..');
}

function sanitizePathList(list) {
  return Array.isArray(list) ? list.filter(isSafeRelativePath) : [];
}

function workspaceRootsMatch(a, b) {
  const left = path.resolve(String(a || ''));
  const right = path.resolve(String(b || ''));
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function decorateMarker(data, fullPath) {
  return {
    ...data,
    changedFiles: sanitizePathList(data.changedFiles),
    deletedFiles: sanitizePathList(data.deletedFiles),
    renamed: sanitizePathList(data.renamed),
    _path: fullPath
  };
}

function isMarkerValid(data, root) {
  if (!data || data.schemaVersion !== MARKER_SCHEMA_VERSION) return false;
  if (typeof data.contractVersion !== 'number') return false;
  if (typeof data.hostSessionToken !== 'string' || !data.hostSessionToken.trim()) return false;
  if (typeof data.workspaceRoot !== 'string' || !data.workspaceRoot.trim()) return false;
  if (!workspaceRootsMatch(data.workspaceRoot, root)) return false;
  if (data.changedFiles !== undefined && (!Array.isArray(data.changedFiles) || data.changedFiles.some((f) => typeof f !== 'string'))) return false;
  if (data.deletedFiles !== undefined && (!Array.isArray(data.deletedFiles) || data.deletedFiles.some((f) => typeof f !== 'string'))) return false;
  if (data.renamed !== undefined && (!Array.isArray(data.renamed) || data.renamed.some((f) => typeof f !== 'string'))) return false;
  if (typeof data.createdAt !== 'string' || Number.isNaN(Date.parse(data.createdAt))) return false;
  return true;
}

export function markerFiles(marker) {
  const changed = Array.isArray(marker?.changedFiles) ? marker.changedFiles : [];
  const deleted = Array.isArray(marker?.deletedFiles) ? marker.deletedFiles : [];
  return [...new Set([...changed, ...deleted].filter((f) => typeof f === 'string' && f.trim()))];
}

export function readMarkers(workspaceRoot) {
  const root = canonicalWorkspaceRoot(workspaceRoot);
  const dir = workspaceMarkerDir(root);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = [];
  const now = Date.now();
  const ttl = markerTtlMs();
  for (const name of names) {
    const full = path.join(dir, name);
    try {
      const data = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (isMarkerExpired(data, now, ttl)) continue;
      if (!isMarkerValid(data, root)) continue;
      out.push(decorateMarker(data, full));
    } catch { /* ignore corrupt marker */ }
  }
  return out.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
}

function markerSnapshotSignature(marker) {
  const listKey = (list) => sanitizePathList(list).slice().sort();
  return JSON.stringify({
    createdAt: String(marker?.createdAt || ''),
    taskIds: Array.isArray(marker?.taskIds) ? marker.taskIds.length : (marker?.taskId ? 1 : 0),
    incomplete: marker?.incomplete === true,
    files: hash(JSON.stringify({
      changed: listKey(marker?.changedFiles),
      deleted: listKey(marker?.deletedFiles),
      renamed: listKey(marker?.renamed)
    }), 16)
  });
}

export function findPendingMarkers(workspaceRoot, { hostSessionToken = '', maxAgeMs = Number(process.env.ORCHESTRATOR_MARKER_TTL_MS) || 2 * 60 * 60 * 1000 } = {}) {
  const tokenFilter = String(hostSessionToken || '').trim();
  if (!tokenFilter) return [];
  const root = canonicalWorkspaceRoot(workspaceRoot);
  const dir = workspaceMarkerDir(root);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = [];
  const now = Date.now();
  const ttl = markerTtlMs();
  for (const name of names) {
    const full = path.join(dir, name);
    try {
      const data = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (isMarkerExpired(data, now, ttl)) continue;
      if (String(data?.hostSessionToken || '') !== tokenFilter) continue;
      if (data.reviewRequestedAt) continue;
      const created = Date.parse(data?.createdAt || '');
      if (Number.isFinite(created) && maxAgeMs > 0 && now - created > maxAgeMs) continue;
      if (!isMarkerValid(data, root)) continue;
      const marker = decorateMarker(data, full);
      if (markerFiles(marker).length === 0 && marker.incomplete !== true) continue;
      out.push(marker);
    } catch { /* ignore corrupt marker */ }
  }
  return out.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
}

export function markReviewRequested(workspaceRoot, markers = null) {
  const root = canonicalWorkspaceRoot(workspaceRoot);
  const dir = workspaceMarkerDir(root);
  pruneExpiredMarkersInDir(dir);
  const list = Array.isArray(markers) ? markers : findPendingMarkers(root);
  const now = new Date().toISOString();
  const nowMs = Date.now();
  let marked = 0;
  for (const marker of list) {
    if (isMarkerExpired(marker, nowMs)) continue;
    const filePath = marker._path || path.join(dir, `${hash(marker.hostSessionToken || 'default')}.json`);
    const didMark = withMarkerLock(filePath, () => {
      let current = marker;
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (isMarkerValid(parsed, root)) current = decorateMarker(parsed, filePath);
      } catch { /* use caller snapshot if marker disappeared */ }
      if (isMarkerExpired(current, nowMs)) return false;
      // A concurrent writeMarker merge added files after the block reason/files snapshot; leave it pending so the next Stop hook reviews the full delta.
      if (markerSnapshotSignature(current) !== markerSnapshotSignature(marker)) return false;
      const { _path, ...clean } = current;
      const updated = { ...clean, reviewRequestedAt: now, reviewSeq: (Number(clean.reviewSeq) || 0) + 1 };
      writeFileAtomic(filePath, `${JSON.stringify(updated, null, 2)}\n`, 0o600);
      return true;
    });
    if (didMark) marked += 1;
  }
  return marked;
}
