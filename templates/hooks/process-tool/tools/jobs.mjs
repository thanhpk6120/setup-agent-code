// Yield-on-Tick background job tools for process-tool MCP:
// proc_run, proc_wait, proc_status, proc_list, proc_stop
// NEVER kills a running process on tick expiry.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  HARD_DELETE_BLOCK_MSG,
  hasUnsafeHardDelete,
  resolveShell,
  withNonInteractiveGitEnv
} from '../lib/exec-utils.mjs';
import { stripAnsi, truncateHeadTail } from '../lib/output-filter.mjs';

export const DEFAULT_RUN_CHECK_SEC = 45;
export const DEFAULT_WAIT_CHECK_SEC = 45;
export const MIN_CHECK_SEC = 1;
export const MAX_CHECK_SEC = 600;
export const DEFAULT_TAIL_LINES = 40;
const MAX_TAIL_READ_BYTES = 64 * 1024;
const MAX_TAIL_INLINE_BYTES = 7500;
const POLL_MS = 200;

const liveJobs = new Map(); // jobId -> { child, exitPromise, done }

export function getJobsDir() {
  return (process.env.PROCESS_TOOL_DIR || process.env.JOB_MONITOR_DIR || '').trim()
    || path.join(os.tmpdir(), 'agent-process-tool');
}

function ensureJobsDir() {
  fs.mkdirSync(getJobsDir(), { recursive: true });
}

function metaPath(jobId) {
  return path.join(getJobsDir(), `${jobId}.meta.json`);
}

function logPath(jobId) {
  return path.join(getJobsDir(), `${jobId}.log`);
}

function safeJobId(jobId) {
  const s = String(jobId || '').trim();
  if (!/^[a-zA-Z0-9_-]{3,64}$/.test(s)) {
    throw new Error(`Invalid jobId: ${JSON.stringify(jobId)}`);
  }
  return s;
}

function clampCheckSec(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(MIN_CHECK_SEC, Math.min(MAX_CHECK_SEC, Math.round(n)));
}

function clampTailLines(value, fallback = DEFAULT_TAIL_LINES) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.max(0, Math.min(300, Math.round(n)));
}

function writeMeta(meta) {
  ensureJobsDir();
  const target = metaPath(meta.jobId);
  const content = `${JSON.stringify(meta, null, 2)}\n`;
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, target);
  } catch {
    fs.writeFileSync(target, content, 'utf8');
  }
}

function readMeta(jobId) {
  const id = safeJobId(jobId);
  const p = metaPath(id);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isGroupAlive(pid) {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function statLog(jobId) {
  const p = logPath(jobId);
  try {
    const st = fs.statSync(p);
    return { exists: true, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { exists: false, size: 0, mtimeMs: 0 };
  }
}

function readLogTail(jobId, tailLines = DEFAULT_TAIL_LINES) {
  if (tailLines <= 0) return '';
  const p = logPath(jobId);
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const st = fs.fstatSync(fd);
    if (st.size === 0) return '';
    const readSize = Math.min(st.size, MAX_TAIL_READ_BYTES);
    const offset = st.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    const bytesRead = fs.readSync(fd, buf, 0, readSize, offset);
    const text = stripAnsi(buf.subarray(0, bytesRead).toString('utf8'));
    const lines = text.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const sliced = lines.slice(-tailLines).join('\n');
    return truncateHeadTail(sliced, MAX_TAIL_INLINE_BYTES).text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function buildSnapshot(meta, tailLines = DEFAULT_TAIL_LINES, extra = {}) {
  const log = statLog(meta.jobId);
  const now = Date.now();
  const live = liveJobs.get(meta.jobId);
  let status = meta.status;

  if (status === 'running') {
    const alive = live ? !live.done : isPidAlive(meta.pid);
    if (!alive) {
      status = meta.exitCode === 0 ? 'completed' : (meta.exitCode == null ? 'exited' : 'failed');
      meta.status = status;
      if (!meta.finishedAt) meta.finishedAt = now;
      writeMeta(meta);
    }
  }

  const endMs = status === 'running' ? now : (meta.finishedAt || now);
  const elapsedSec = Math.max(0, Math.round((endMs - meta.startedAt) / 100) / 10);
  const lastActivityMs = log.size > 0 && log.mtimeMs > meta.startedAt ? log.mtimeMs : meta.startedAt;
  const idleSec = status === 'running' ? Math.max(0, Math.round((now - lastActivityMs) / 100) / 10) : 0;

  const snap = {
    jobId: meta.jobId,
    pid: meta.pid,
    status,
    exitCode: meta.exitCode ?? null,
    signal: meta.signal ?? null,
    command: meta.command,
    cwd: meta.cwd,
    elapsedSec,
    idleSec,
    outputBytes: log.size,
    logFile: logPath(meta.jobId),
    tail: readLogTail(meta.jobId, tailLines),
    ...extra
  };

  if (status === 'running') {
    snap.nextAction = `Process is still running (NOT killed). Review tail & idleSec (${idleSec}s). Call proc_wait({ jobId: "${meta.jobId}", checkIntervalSec: ${DEFAULT_WAIT_CHECK_SEC} }) to check again, or proc_stop({ jobId: "${meta.jobId}" }) if hung.`;
  }
  return snap;
}

async function waitForTick(jobId, checkIntervalSec) {
  const deadline = Date.now() + checkIntervalSec * 1000;
  const live = liveJobs.get(jobId);

  if (live) {
    if (live.done) return;
    let timer;
    try {
      await Promise.race([
        live.exitPromise,
        new Promise((resolve) => { timer = setTimeout(resolve, checkIntervalSec * 1000); })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return;
  }

  while (Date.now() < deadline) {
    const meta = readMeta(jobId);
    if (!meta || meta.status !== 'running' || !isPidAlive(meta.pid)) return;
    const remain = deadline - Date.now();
    await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, Math.max(10, remain))));
  }
}

export async function handleProcRun(args = {}) {
  const command = String(args.command || '').trim();
  if (!command) throw new Error('Missing required parameter: command');
  if (hasUnsafeHardDelete(command)) {
    throw new Error(HARD_DELETE_BLOCK_MSG);
  }

  const cwd = args.cwd ? path.resolve(String(args.cwd)) : process.cwd();
  if (!fs.existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);

  const checkIntervalSec = clampCheckSec(args.checkIntervalSec, DEFAULT_RUN_CHECK_SEC);
  const tailLines = clampTailLines(args.tailLines, DEFAULT_TAIL_LINES);

  const env = {
    ...withNonInteractiveGitEnv(process.env),
    ...(args.env && typeof args.env === 'object' ? args.env : {})
  };
  if (process.platform === 'win32' && args.env && typeof args.env === 'object') {
    const customPathKey = Object.keys(args.env).find((k) => k.toLowerCase() === 'path');
    if (customPathKey) {
      for (const k of Object.keys(env)) {
        if (k.toLowerCase() === 'path' && k !== customPathKey) delete env[k];
      }
    }
  }
  const { file, argv, windowsVerbatimArguments } = resolveShell(args.shell, command, env);

  ensureJobsDir();
  const jobId = `job-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const outPath = logPath(jobId);
  const logFd = fs.openSync(outPath, 'a');

  let child;
  try {
    child = spawn(file, argv, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      windowsHide: true,
      windowsVerbatimArguments: Boolean(windowsVerbatimArguments),
      stdio: ['ignore', logFd, logFd]
    });
  } catch (err) {
    try { fs.closeSync(logFd); } catch {}
    throw new Error(`Failed to spawn command: ${err.message}`);
  }

  try { fs.closeSync(logFd); } catch {}

  const startedAt = Date.now();
  const meta = {
    jobId,
    pid: child.pid ?? null,
    command,
    cwd,
    shell: file,
    status: 'running',
    exitCode: null,
    signal: null,
    startedAt,
    finishedAt: null
  };
  writeMeta(meta);

  let resolveExit;
  const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
  const entry = { child, exitPromise, done: false };
  liveJobs.set(jobId, entry);

  child.on('exit', (code, signal) => {
    entry.done = true;
    const latest = readMeta(jobId) || meta;
    if (latest.status === 'running') {
      latest.status = code === 0 ? 'completed' : 'failed';
    }
    latest.exitCode = code ?? null;
    latest.signal = signal ?? null;
    latest.finishedAt = Date.now();
    writeMeta(latest);
    liveJobs.delete(jobId);
    resolveExit();
  });

  child.on('error', (err) => {
    entry.done = true;
    try { fs.appendFileSync(outPath, `\n[process-tool spawn error] ${err.message}\n`); } catch {}
    const latest = readMeta(jobId) || meta;
    latest.status = 'failed';
    latest.exitCode = -1;
    latest.finishedAt = Date.now();
    writeMeta(latest);
    liveJobs.delete(jobId);
    resolveExit();
  });

  child.unref();

  await waitForTick(jobId, checkIntervalSec);
  const current = readMeta(jobId) || meta;
  return buildSnapshot(current, tailLines, { checkedForSec: checkIntervalSec });
}

export async function handleProcWait(args = {}) {
  const jobId = safeJobId(args.jobId);
  const meta = readMeta(jobId);
  if (!meta) throw new Error(`Job not found: ${jobId}`);

  const checkIntervalSec = clampCheckSec(args.checkIntervalSec, DEFAULT_WAIT_CHECK_SEC);
  const tailLines = clampTailLines(args.tailLines, DEFAULT_TAIL_LINES);
  const bytesBefore = statLog(jobId).size;

  if (meta.status === 'running') {
    await waitForTick(jobId, checkIntervalSec);
  }

  const current = readMeta(jobId) || meta;
  const bytesAfter = statLog(jobId).size;
  return buildSnapshot(current, tailLines, {
    checkedForSec: checkIntervalSec,
    newOutputBytes: Math.max(0, bytesAfter - bytesBefore)
  });
}

export function handleProcStatus(args = {}) {
  const jobId = safeJobId(args.jobId);
  const meta = readMeta(jobId);
  if (!meta) throw new Error(`Job not found: ${jobId}`);
  const tailLines = clampTailLines(args.tailLines, DEFAULT_TAIL_LINES);
  return buildSnapshot(meta, tailLines);
}

export function handleProcList(args = {}) {
  ensureJobsDir();
  const onlyRunning = Boolean(args.onlyRunning);
  const files = fs.readdirSync(getJobsDir()).filter((f) => f.endsWith('.meta.json'));
  const jobs = [];
  for (const f of files) {
    const id = f.slice(0, -'.meta.json'.length);
    let meta;
    try {
      meta = readMeta(id);
    } catch {
      continue;
    }
    if (!meta) continue;
    const snap = buildSnapshot(meta, 0);
    if (onlyRunning && snap.status !== 'running') continue;
    jobs.push({
      jobId: snap.jobId,
      pid: snap.pid,
      status: snap.status,
      exitCode: snap.exitCode,
      elapsedSec: snap.elapsedSec,
      idleSec: snap.idleSec,
      outputBytes: snap.outputBytes,
      command: snap.command,
      cwd: snap.cwd
    });
  }
  jobs.sort((a, b) => (a.status === 'running' ? -1 : 1) - (b.status === 'running' ? -1 : 1) || b.elapsedSec - a.elapsedSec);
  return { count: jobs.length, jobs };
}

export async function handleProcStop(args = {}) {
  const jobId = safeJobId(args.jobId);
  const meta = readMeta(jobId);
  if (!meta) throw new Error(`Job not found: ${jobId}`);

  const liveEntry = liveJobs.get(jobId);
  if (meta.status !== 'running' || liveEntry?.done === true) {
    return {
      jobId,
      pid: meta.pid,
      status: meta.status,
      stopped: false,
      detail: 'already exited',
      tail: readLogTail(jobId, 20)
    };
  }

  const pid = meta.pid;
  const validPid = Number.isInteger(pid) && pid > 0;
  const wasAlive = validPid && (isPidAlive(pid) || isGroupAlive(pid));
  let sentGroupTerm = false;
  let stopped = false;
  let detail = 'already exited';

  const isTargetAlive = () => validPid && (
    (!(liveEntry?.done) && isPidAlive(pid)) ||
    (sentGroupTerm && isGroupAlive(pid))
  );

  if (wasAlive) {
    if (process.platform === 'win32') {
      const r = spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, encoding: 'utf8' });
      stopped = r.status === 0 || !isPidAlive(pid);
      detail = stopped ? 'terminated process tree via taskkill /T /F' : (r.stderr || r.stdout || 'taskkill failed').trim();
    } else {
      let sentTerm = false;
      try {
        process.kill(-pid, 'SIGTERM');
        sentTerm = true;
        sentGroupTerm = true;
        detail = 'sent SIGTERM to process group';
      } catch {
        try {
          process.kill(pid, 'SIGTERM');
          sentTerm = true;
          detail = 'sent SIGTERM to pid';
        } catch (err) {
          detail = err.message;
        }
      }
      if (sentTerm) {
        const graceDeadline = Date.now() + 400;
        while (Date.now() < graceDeadline && isTargetAlive()) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      if (isTargetAlive()) {
        try {
          process.kill(-pid, 'SIGKILL');
          detail = 'escalated to SIGKILL on process group after grace period';
        } catch {
          try {
            process.kill(pid, 'SIGKILL');
            detail = 'escalated to SIGKILL on pid after grace period';
          } catch (err) {
            detail = err.message;
          }
        }
        const reapDeadline = Date.now() + 400;
        while (Date.now() < reapDeadline && isTargetAlive()) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      stopped = !isTargetAlive();
    }
  }

  const latest = readMeta(jobId) || meta;
  const stillAlive = isTargetAlive();
  if (wasAlive && (stopped || !stillAlive)) {
    latest.status = 'stopped';
    latest.finishedAt = latest.finishedAt || Date.now();
    writeMeta(latest);
    liveJobs.delete(jobId);
  } else if (!wasAlive && latest.status === 'running') {
    latest.status = latest.exitCode === 0 ? 'completed' : (latest.exitCode == null ? 'exited' : 'failed');
    latest.finishedAt = latest.finishedAt || Date.now();
    writeMeta(latest);
    liveJobs.delete(jobId);
  }

  return {
    jobId,
    pid,
    status: latest.status,
    stopped,
    detail,
    tail: readLogTail(jobId, 20)
  };
}
