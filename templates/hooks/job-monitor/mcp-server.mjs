#!/usr/bin/env node
// Zero-dependency MCP server: job-monitor
// Triet ly "Yield-on-Tick": KHONG BAO GIO kill tien trinh vi timeout.
// Moi lenh chay detached + ghi log ra file, chi doi theo chu ky checkIntervalSec
// roi tra quyen lai cho agent kem trang thai, idleSec va log tail de agent tu quyet dinh
// (doi tiep qua job_wait hoac chu dong dung qua job_stop).

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const SERVER_NAME = 'job-monitor';
const SERVER_VERSION = '1.0.0';
const PROTOCOL_VERSION = '2025-06-18';

const JOBS_DIR = process.env.JOB_MONITOR_DIR || path.join(os.tmpdir(), 'agent-job-monitor');
const DEFAULT_RUN_CHECK_SEC = 45;
const DEFAULT_WAIT_CHECK_SEC = 45;
const MIN_CHECK_SEC = 1;
const MAX_CHECK_SEC = 600;
const DEFAULT_TAIL_LINES = 40;
const MAX_TAIL_BYTES = 64 * 1024;
const POLL_MS = 200;

// In-memory map of live child handles spawned by this server instance
const liveJobs = new Map(); // jobId -> { child, exitPromise, done }

function ensureJobsDir() {
  fs.mkdirSync(JOBS_DIR, { recursive: true });
}

function metaPath(jobId) {
  return path.join(JOBS_DIR, `${jobId}.meta.json`);
}

function logPath(jobId) {
  return path.join(JOBS_DIR, `${jobId}.log`);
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

const SAFE_DELETE_STMT_RE = /^(?:trash(?:-put)?|gio\s+trash|recycle(?:-item)?|move-item\s+.*-destination\s+\$?env:temp)\b/i;
const LEADING_CTRL_RE = /^(?:(?:then|do|else|elif)\b\s*|[({&]\s*)+/i;
const HARD_DELETE_HEAD_RE = /^(?:(?:sudo|env|command|builtin|nohup|time|nice|ionice|exec|call|start|xargs(?:\s+-[^\s]+(?:\s+[^-\s][^\s]*)?)*)\s+)*(?:"(?:[^"\r\n]*[/\\])?(?:rm|rmdir|del|erase|rd|ri|remove-item|unlink|shred)(?:\.exe)?"|'(?:[^'\r\n]*[/\\])?(?:rm|rmdir|del|erase|rd|ri|remove-item|unlink|shred)(?:\.exe)?'|(?:[^\s"';|&`(){}=<>]*[/\\])?(?:rm|rmdir|del|erase|rd|ri|remove-item|unlink|shred)(?:\.exe)?)(?:(?:\s+|\/[pfqsa])|$)/i;
const HARD_DELETE_INLINE_RE = /\b(?:find\b[^\r\n;&|]*(?:\s-delete\b|\s-exec(?:dir)?\b[^\r\n;&|]*\b(?:rm|rmdir|unlink|shred|del)\b)|xargs\b[^\r\n;&|]*\b(?:rm|rmdir|unlink|shred|del)\b|git\s+clean\b[^\r\n;&|]*-[a-z]*f|remove-item\b|(?:bash|sh|zsh|dash|pwsh|powershell|cmd)(?:\.exe)?\b[^\r\n;&|]*(?:-[a-z]*c\b|\/[ck]\b|-command\b)[^\r\n;&|]*\b(?:rm|rmdir|del|erase|rd|ri|remove-item|unlink|shred)\b|(?:fs(?:\.promises)?|fsp)\.(?:rm|rmdir|unlink)(?:sync)?\s*\(|os\.(?:remove|unlink)\s*\(|shutil\.rmtree\s*\(|file\.delete\s*\(|directory\.delete\s*\()|\{\s*(?:rm|rmdir|del|erase|rd|ri|remove-item|unlink|shred)\b/i;
const HARD_DELETE_BLOCK_MSG =
  '[LOI NGHIEM TRONG] Thao tac xoa cung bi chan trong job_run! ' +
  'QUY TAC TIEN QUYET: TUYET DOI KHONG xoa cung/xoa vinh vien file hoac thu muc. ' +
  'BAT BUOC chuyen vao Thung rac (Trash / Recycle Bin), vd: trash <duong_dan>.';

function splitShellSegmentsQuoteAware(src) {
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '\\' && i + 1 < src.length) {
        cur += src[++i];
      } else if (ch === '"') {
        quote = '';
      }
      continue;
    }
    if (ch === '\\' && i + 1 < src.length) {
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

function hasUnsafeHardDelete(command) {
  const src = String(command || '');
  if (!src.trim()) return false;
  const segments = splitShellSegmentsQuoteAware(src);
  for (const rawSeg of segments) {
    const seg = rawSeg.replace(LEADING_CTRL_RE, '').trim();
    if (!seg) continue;
    if (SAFE_DELETE_STMT_RE.test(seg)) continue;
    if (HARD_DELETE_HEAD_RE.test(seg)) return true;
    if (HARD_DELETE_INLINE_RE.test(seg)) return true;
  }
  return false;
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
    // Fallback without hard-deleting tmp (Soft Delete Only)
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
    const readSize = Math.min(st.size, MAX_TAIL_BYTES);
    const offset = st.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    const bytesRead = fs.readSync(fd, buf, 0, readSize, offset);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    // Drop single trailing empty line caused by trailing newline
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const sliced = lines.slice(-tailLines);
    return sliced.join('\n');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function resolveShell(shellOpt = 'auto', command = '') {
  const kind = String(shellOpt || 'auto').toLowerCase();
  const isWin = process.platform === 'win32';
  const pwshArgs = (cmd) => [
    '-NoLogo', '-NoProfile', '-NonInteractive',
    '-EncodedCommand', Buffer.from(cmd, 'utf16le').toString('base64')
  ];
  if (kind === 'cmd') {
    if (isWin) {
      return {
        file: process.env.ComSpec || 'cmd.exe',
        argv: ['/d', '/s', '/c', `"${command}"`],
        windowsVerbatimArguments: true
      };
    }
    return { file: process.env.ComSpec || 'cmd.exe', argv: ['/d', '/s', '/c', command], windowsVerbatimArguments: false };
  }
  if (kind === 'bash') return { file: 'bash', argv: ['-lc', command], windowsVerbatimArguments: false };
  if (kind === 'sh') return { file: 'sh', argv: ['-c', command], windowsVerbatimArguments: false };
  if (kind === 'pwsh') {
    const pwsh = isWin ? (whichQuick('pwsh.exe') || whichQuick('powershell.exe') || 'powershell.exe') : (whichQuick('pwsh') || 'pwsh');
    return { file: pwsh, argv: pwshArgs(command), windowsVerbatimArguments: false };
  }
  if (isWin) {
    const pwsh = whichQuick('pwsh.exe') || whichQuick('powershell.exe') || 'powershell.exe';
    return { file: pwsh, argv: pwshArgs(command), windowsVerbatimArguments: false };
  }
  const bash = whichQuick('bash');
  if (bash) return { file: bash, argv: ['-lc', command], windowsVerbatimArguments: false };
  return { file: '/bin/sh', argv: ['-c', command], windowsVerbatimArguments: false };
}

function whichQuick(bin) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, bin);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    } catch {}
  }
  return null;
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
    snap.nextAction = `Process is still running (NOT killed). Review tail & idleSec (${idleSec}s). Call job_wait({ jobId: "${meta.jobId}", checkIntervalSec: ${DEFAULT_WAIT_CHECK_SEC} }) to check again, or job_stop({ jobId: "${meta.jobId}" }) if hung.`;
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

  // Fallback for jobs spawned before an MCP server restart: poll PID without killing
  while (Date.now() < deadline) {
    const meta = readMeta(jobId);
    if (!meta || meta.status !== 'running' || !isPidAlive(meta.pid)) return;
    const remain = deadline - Date.now();
    await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, Math.max(10, remain))));
  }
}

async function handleJobRun(args = {}) {
  const command = String(args.command || '').trim();
  if (!command) throw new Error('Missing required parameter: command');
  if (hasUnsafeHardDelete(command)) {
    throw new Error(HARD_DELETE_BLOCK_MSG);
  }

  const cwd = args.cwd ? path.resolve(String(args.cwd)) : process.cwd();
  if (!fs.existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);

  const checkIntervalSec = clampCheckSec(args.checkIntervalSec, DEFAULT_RUN_CHECK_SEC);
  const tailLines = clampTailLines(args.tailLines, DEFAULT_TAIL_LINES);
  const { file, argv, windowsVerbatimArguments } = resolveShell(args.shell, command);

  ensureJobsDir();
  const jobId = `job-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const outPath = logPath(jobId);
  const logFd = fs.openSync(outPath, 'a');

  const env = {
    ...process.env,
    // Prevent common interactive pager hangs while never killing the process
    GIT_PAGER: process.env.GIT_PAGER || 'cat',
    PAGER: process.env.PAGER || 'cat',
    ...(args.env && typeof args.env === 'object' ? args.env : {})
  };

  let child;
  try {
    child = spawn(file, argv, {
      cwd,
      env,
      // On Unix, detached creates a process group for clean tree termination.
      // On Windows, detached: true breaks pwsh.exe stdout/stderr fd inheritance;
      // windowsHide + taskkill /T /F handles background execution and tree stop cleanly.
      detached: process.platform !== 'win32',
      windowsHide: true,
      windowsVerbatimArguments: Boolean(windowsVerbatimArguments),
      stdio: ['ignore', logFd, logFd]
    });
  } catch (err) {
    try { fs.closeSync(logFd); } catch {}
    throw new Error(`Failed to spawn command: ${err.message}`);
  }

  // Parent no longer needs logFd once child inherits it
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
    try { fs.appendFileSync(outPath, `\n[job-monitor spawn error] ${err.message}\n`); } catch {}
    const latest = readMeta(jobId) || meta;
    latest.status = 'failed';
    latest.exitCode = -1;
    latest.finishedAt = Date.now();
    writeMeta(latest);
    liveJobs.delete(jobId);
    resolveExit();
  });

  // Do not prevent the MCP server itself from exiting cleanly if the host closes stdio
  child.unref();

  await waitForTick(jobId, checkIntervalSec);
  const current = readMeta(jobId) || meta;
  return buildSnapshot(current, tailLines, { checkedForSec: checkIntervalSec });
}

async function handleJobWait(args = {}) {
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

function handleJobStatus(args = {}) {
  const jobId = safeJobId(args.jobId);
  const meta = readMeta(jobId);
  if (!meta) throw new Error(`Job not found: ${jobId}`);
  const tailLines = clampTailLines(args.tailLines, DEFAULT_TAIL_LINES);
  return buildSnapshot(meta, tailLines);
}

function handleJobList(args = {}) {
  ensureJobsDir();
  const onlyRunning = Boolean(args.onlyRunning);
  const files = fs.readdirSync(JOBS_DIR).filter((f) => f.endsWith('.meta.json'));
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

async function handleJobStop(args = {}) {
  const jobId = safeJobId(args.jobId);
  const meta = readMeta(jobId);
  if (!meta) throw new Error(`Job not found: ${jobId}`);

  const liveEntry = liveJobs.get(jobId);
  // Never signal a PID belonging to a job that already finished (prevents killing reused OS PIDs).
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
        // Grace period before escalating to SIGKILL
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
        // Allow kernel/libuv a brief window to reap leader and descendants
        const reapDeadline = Date.now() + 400;
        while (Date.now() < reapDeadline && isTargetAlive()) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      stopped = !isTargetAlive();
    }
  }

  // Re-read metadata to avoid clobbering exitCode/signal written by child.on('exit') during grace wait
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

// ---------- MCP Tool Definitions ----------

const TOOLS = [
  {
    name: 'job_run',
    description:
      'Run a shell command detached and wait only up to checkIntervalSec (Yield-on-Tick). NEVER kills the process on tick expiry: if still running, returns status="running", idleSec, and recent log tail so you can call job_wait for the next check-in or job_stop if hung.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute.' },
        cwd: { type: 'string', description: 'Working directory (defaults to current working directory).' },
        shell: { type: 'string', enum: ['auto', 'pwsh', 'bash', 'sh', 'cmd'], description: 'Shell to use (default: auto).' },
        checkIntervalSec: { type: 'number', description: `Seconds to wait before yielding control back for a check-in (default ${DEFAULT_RUN_CHECK_SEC}, range ${MIN_CHECK_SEC}-${MAX_CHECK_SEC}; values >= 55 may hit 60s default MCP client timeouts). Does NOT kill the process.` },
        tailLines: { type: 'number', description: `Number of trailing log lines to return (default ${DEFAULT_TAIL_LINES}).` },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra environment variables.' }
      },
      required: ['command']
    }
  },
  {
    name: 'job_wait',
    description:
      'Continue monitoring a running job for up to checkIntervalSec seconds without killing it. Returns immediately if the job exits earlier; otherwise yields back with updated elapsedSec, idleSec, newOutputBytes, and log tail.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job ID returned by job_run.' },
        checkIntervalSec: { type: 'number', description: `Seconds to wait before yielding back for the next check-in (default ${DEFAULT_WAIT_CHECK_SEC}, range ${MIN_CHECK_SEC}-${MAX_CHECK_SEC}; values >= 55 may hit 60s default MCP client timeouts). Does NOT kill the process.` },
        tailLines: { type: 'number', description: `Number of trailing log lines to return (default ${DEFAULT_TAIL_LINES}).` }
      },
      required: ['jobId']
    }
  },
  {
    name: 'job_status',
    description: 'Inspect a job immediately without waiting: status, elapsedSec, idleSec, outputBytes, and recent log tail.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job ID returned by job_run.' },
        tailLines: { type: 'number', description: `Number of trailing log lines to return (default ${DEFAULT_TAIL_LINES}).` }
      },
      required: ['jobId']
    }
  },
  {
    name: 'job_list',
    description: 'List tracked jobs (all or only currently running). Use this to verify no background job is forgotten.',
    inputSchema: {
      type: 'object',
      properties: {
        onlyRunning: { type: 'boolean', description: 'If true, return only jobs that are still running.' }
      }
    }
  },
  {
    name: 'job_stop',
    description: 'Explicitly terminate a running job (and its process tree). Only call this when you have verified the job is hung, failed, or no longer needed.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job ID to stop.' }
      },
      required: ['jobId']
    }
  }
];

async function dispatchTool(name, args) {
  switch (name) {
    case 'job_run': return await handleJobRun(args);
    case 'job_wait': return await handleJobWait(args);
    case 'job_status': return handleJobStatus(args);
    case 'job_list': return handleJobList(args);
    case 'job_stop': return await handleJobStop(args);
    default: throw new Error(`Unknown tool: ${name}`);
  }
}

// ---------- Zero-Dependency JSON-RPC 2.0 Stdio Transport ----------
// Supports both newline-delimited JSON (MCP 2025-06-18 standard) and Content-Length framing.

let useContentLength = false;
let rawBuffer = Buffer.alloc(0);

function sendMessage(msg) {
  const json = JSON.stringify(msg);
  if (useContentLength) {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  sendMessage({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleRpc(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  // Notifications have no id
  const isNotification = id === undefined || id === null;

  try {
    if (method === 'initialize') {
      const clientProto = params?.protocolVersion || PROTOCOL_VERSION;
      return sendResult(id, {
        protocolVersion: clientProto,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }
      });
    }
    if (method === 'notifications/initialized' || method === 'initialized') {
      return;
    }
    if (method === 'ping') {
      if (!isNotification) sendResult(id, {});
      return;
    }
    if (method === 'tools/list') {
      return sendResult(id, { tools: TOOLS });
    }
    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const result = await dispatchTool(toolName, toolArgs);
        return sendResult(id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: false
        });
      } catch (err) {
        return sendResult(id, {
          content: [{ type: 'text', text: `Error: ${err.message}` }],
          isError: true
        });
      }
    }
    if (!isNotification) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (!isNotification) {
      sendError(id, -32603, err?.message || 'Internal error');
    }
  }
}

function drainBuffer() {
  while (rawBuffer.length > 0) {
    // Trim leading whitespace/newlines before checking framing
    let start = 0;
    while (start < rawBuffer.length && (rawBuffer[start] === 0x0a || rawBuffer[start] === 0x0d || rawBuffer[start] === 0x20 || rawBuffer[start] === 0x09)) {
      start += 1;
    }
    if (start > 0) rawBuffer = rawBuffer.subarray(start);
    if (rawBuffer.length === 0) return;

    // Check Content-Length framing
    const headPreview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 32)).toString('ascii');
    if (/^Content-Length:/i.test(headPreview)) {
      useContentLength = true;
      const sepIdx = rawBuffer.indexOf('\r\n\r\n');
      if (sepIdx === -1) return; // need more bytes
      const header = rawBuffer.subarray(0, sepIdx).toString('ascii');
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        rawBuffer = rawBuffer.subarray(sepIdx + 4);
        continue;
      }
      const len = parseInt(m[1], 10);
      const bodyStart = sepIdx + 4;
      if (rawBuffer.length < bodyStart + len) return; // wait for full body
      const bodyStr = rawBuffer.subarray(bodyStart, bodyStart + len).toString('utf8');
      rawBuffer = rawBuffer.subarray(bodyStart + len);
      try {
        const msg = JSON.parse(bodyStr);
        void handleRpc(msg);
      } catch {}
      continue;
    }

    // Newline-delimited JSON
    const nlIdx = rawBuffer.indexOf(0x0a);
    if (nlIdx === -1) return;
    const line = rawBuffer.subarray(0, nlIdx).toString('utf8').trim();
    rawBuffer = rawBuffer.subarray(nlIdx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      void handleRpc(msg);
    } catch {}
  }
}

process.stdin.on('data', (chunk) => {
  rawBuffer = Buffer.concat([rawBuffer, chunk]);
  drainBuffer();
});

process.stdin.on('end', () => {
  process.exit(0);
});
