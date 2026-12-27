// Read-only JS/TS Code Mode runner (proc_code) for process-tool MCP:
// - Model writes one async program body with `tools` helpers (search/slice/outline/read)
// - Runs in a separate Node process under --permission (no fs read/write, no child_process/worker)
// - Helper calls go over stdio RPC to the trusted MCP host (existing handlers enforce cwd containment)
// - Output is bounded to <= 8.8 KB UTF-8 with spill file on overflow
// ponytail: Node --permission does not block network sockets (fetch/WebSocket globals removed,
// node:net/http imports still possible); use sandbox/QuickJS later if untrusted input matters.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { stripTypeScriptTypes } from 'node:module';
import { handleProcSearch } from './batch-search.mjs';
import { handleProcOutline } from './quick-outline.mjs';
import { handleProcSlice } from './read-slices.mjs';
import { DEFAULT_INLINE_MAX_BYTES, formatBoundedOutput, truncateHeadTail } from '../lib/output-filter.mjs';

const MAX_TIMEOUT_SEC = 60;
const DEFAULT_TIMEOUT_SEC = 20;
const MAX_CODE_CHARS = 60000;
const HELPER_TOOLS = new Set(['search', 'slice', 'outline', 'read']);

const RUNNER_SOURCE = `
import util from 'node:util';
import { Console } from 'node:console';
import { Writable } from 'node:stream';
const rawWrite = process.stdout.write.bind(process.stdout);
const send = (obj) => { rawWrite(JSON.stringify(obj) + '\\n'); };
const sendAndFlush = (obj) => new Promise((resolve) => { rawWrite(JSON.stringify(obj) + '\\n', () => resolve()); });
const pending = new Map();
let nextId = 1;
const MAX_LOGS = 120000;
let logChars = 0;
const logs = [];
const pushLog = (value) => {
  if (logChars >= MAX_LOGS) return;
  const str = String(value);
  const part = str.slice(0, MAX_LOGS - logChars);
  logs.push(part);
  logChars += part.length;
};
process.stdout.write = (chunk) => { pushLog(typeof chunk === 'string' ? chunk : String(chunk)); return true; };
const captureStream = new Writable({ write(chunk, _enc, cb) { pushLog(typeof chunk === 'string' ? chunk : String(chunk)); cb(); } });
const consoleObj = new Console({ stdout: captureStream, stderr: captureStream, colorMode: false });
globalThis.console = consoleObj;
try { delete globalThis.fetch; delete globalThis.WebSocket; } catch {}
const tools = {};
for (const name of ['search', 'slice', 'outline', 'read']) {
  tools[name] = (args) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ rpc: id, tool: name, args: args || {} });
  });
}
let buf = '';
let gotInput = false;
let resolveInput;
let rejectInput;
const inputPromise = new Promise((resolve, reject) => { resolveInput = resolve; rejectInput = reject; });
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (!gotInput) {
      gotInput = true;
      if (msg && typeof msg.code === 'string') resolveInput(msg.code);
      else rejectInput(new Error('Missing code payload'));
      continue;
    }
    if (msg && typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (!entry) continue;
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.text);
      else entry.reject(new Error(msg.error || 'Tool helper error'));
    }
  }
});
process.stdin.on('end', () => { if (!gotInput) rejectInput(new Error('stdin closed before code payload')); });
(async () => {
  try {
    const code = await inputPromise;
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction('tools', 'console', code);
    const result = await fn(tools, consoleObj);
    let suffix = '';
    if (result !== undefined) {
      try { suffix = typeof result === 'string' ? result : JSON.stringify(result); }
      catch { suffix = util.format(result); }
    }
    const out = logs.join('\\n') + (suffix ? (logs.length ? '\\n' : '') + suffix : '');
    await sendAndFlush({ done: true, output: out });
  } catch (err) {
    await sendAndFlush({ done: true, error: String(err && err.stack ? err.stack : err) });
  } finally {
    process.exit(0);
  }
})();
`;

function childEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(?:PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|COMSPEC|PATHEXT|OS|NUMBER_OF_PROCESSORS)$/i.test(key)) {
      env[key] = value;
    }
  }
  env.NO_COLOR = '1';
  return env;
}

function stripTsBody(code) {
  const wrapped = `async function __proc_code__() {\n${code}\n}`;
  const origEmit = process.emitWarning;
  process.emitWarning = () => {};
  let js;
  try {
    js = stripTypeScriptTypes(wrapped, { mode: 'strip' });
  } finally {
    process.emitWarning = origEmit;
  }
  const open = js.indexOf('{');
  const close = js.lastIndexOf('}');
  if (open < 0 || close <= open) throw new Error('Failed to strip TypeScript types');
  return js.slice(open + 1, close);
}

async function invokeHelper(tool, rawArgs, baseCwd) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { ...rawArgs } : {};
  delete args.cwd;
  if (tool === 'search') return (await handleProcSearch({ ...args, cwd: baseCwd })).text;
  if (tool === 'slice') return (await handleProcSlice({ ...args, cwd: baseCwd })).text;
  if (tool === 'outline') return (await handleProcOutline({ ...args, cwd: baseCwd })).text;
  if (tool === 'read') {
    const filePath = String(args.path || '').trim();
    if (!filePath) throw new Error('tools.read requires { path, startLine?, endLine? }');
    const slice = { path: filePath };
    if (args.startLine !== undefined) slice.startLine = args.startLine;
    if (args.endLine !== undefined) slice.endLine = args.endLine;
    const sliceArgs = { cwd: baseCwd, slices: [slice] };
    if (args.maxChars !== undefined) sliceArgs.maxChars = args.maxChars;
    return (await handleProcSlice(sliceArgs)).text;
  }
  throw new Error(`Unsupported proc_code helper: ${tool}`);
}

export async function handleProcCode(args = {}) {
  const rawCode = typeof args.code === 'string' ? args.code : '';
  if (!rawCode.trim()) throw new Error('Missing required parameter: code (JavaScript/TypeScript program body)');
  if (rawCode.length > MAX_CODE_CHARS) throw new Error(`code too large (${rawCode.length} > ${MAX_CODE_CHARS} chars)`);

  const baseCwd = args.cwd ? path.resolve(String(args.cwd)) : process.cwd();
  if (!fs.existsSync(baseCwd) || !fs.statSync(baseCwd).isDirectory()) {
    throw new Error(`Working directory does not exist: ${baseCwd}`);
  }

  const language = String(args.language || 'js').trim().toLowerCase();
  let code = rawCode;
  if (language === 'ts' || language === 'typescript') {
    try { code = stripTsBody(rawCode); } catch (err) { throw new Error(`Invalid TypeScript code: ${err.message}`); }
  } else if (language !== 'js' && language !== 'javascript') {
    throw new Error(`Unsupported language "${language}" (supported: js, ts)`);
  }

  const timeoutSec = Math.max(1, Math.min(MAX_TIMEOUT_SEC, Math.round(Number(args.timeoutSec) || DEFAULT_TIMEOUT_SEC)));
  const maxChars = Math.max(500, Math.min(DEFAULT_INLINE_MAX_BYTES, Math.round(Number(args.maxChars) || DEFAULT_INLINE_MAX_BYTES)));

  const child = spawn(
    process.execPath,
    ['--permission', '--no-warnings', '--input-type=module', '-e', RUNNER_SOURCE],
    { cwd: baseCwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
  );

  return await new Promise((resolve, reject) => {
    let settled = false;
    let outBuf = '';
    let errBuf = '';
    const finishError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGKILL'); } catch {}
      reject(err);
    };
    const finishResult = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => finishError(new Error(`proc_code timed out after ${timeoutSec}s`)), timeoutSec * 1000);

    const reply = (obj) => {
      if (settled) return;
      try { child.stdin.write(`${JSON.stringify(obj)}\n`); } catch {}
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      outBuf += chunk;
      let idx;
      while ((idx = outBuf.indexOf('\n')) !== -1) {
        const line = outBuf.slice(0, idx);
        outBuf = outBuf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (typeof msg.rpc === 'number' && typeof msg.tool === 'string') {
          if (!HELPER_TOOLS.has(msg.tool)) {
            reply({ id: msg.rpc, ok: false, error: `Unsupported helper: ${msg.tool}` });
            continue;
          }
          Promise.resolve()
            .then(() => invokeHelper(msg.tool, msg.args, baseCwd))
            .then((text) => reply({ id: msg.rpc, ok: true, text: String(text ?? '') }))
            .catch((err) => reply({ id: msg.rpc, ok: false, error: err?.message || String(err) }));
        } else if (msg.done === true) {
          if (msg.error) {
            finishResult({
              text: formatBoundedOutput(`Error: ${msg.error}`, { maxBytes: maxChars, spillPrefix: 'code' }).text,
              isError: true
            });
          } else {
            const bounded = formatBoundedOutput(String(msg.output || ''), { maxBytes: maxChars, spillPrefix: 'code' });
            finishResult({ text: bounded.text || '(no output)', isError: false });
          }
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { if (errBuf.length < 20000) errBuf += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', (err) => finishError(err));
    child.on('close', (exitCode) => {
      if (settled) return;
      if (exitCode === 0) {
        finishResult({ text: 'Error: proc_code runner exited without result', isError: true });
        return;
      }
      const rawDetail = errBuf.trim().split(/\r?\n/).slice(-8).join('\n');
      const detail = truncateHeadTail(rawDetail, 1500).text;
      finishError(new Error(`proc_code child exited with code ${exitCode}${detail ? `: ${detail}` : ''}`));
    });
    try { child.stdin.write(`${JSON.stringify({ code })}\n`); } catch (err) { finishError(err); }
  });
}
