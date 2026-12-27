#!/usr/bin/env node
// Zero-dependency MCP server & direct CLI: process-tool
// Combines Yield-on-Tick background job monitoring (proc_run/wait/status/list/stop),
// concurrent short check execution (proc_checks), batched read-only search (proc_search),
// multi-language symbol outlines (proc_outline), batched line-range reader (proc_slice),
// and read-only JS/TS code-mode program runner (proc_code)
// with <=8.8 KB UTF-8 output hygiene. Direct CLI mode: `--cli <search|outline|slice|check|code>`.

import process from 'node:process';
import {
  DEFAULT_RUN_CHECK_SEC,
  DEFAULT_TAIL_LINES,
  DEFAULT_WAIT_CHECK_SEC,
  MAX_CHECK_SEC,
  MIN_CHECK_SEC,
  handleProcList,
  handleProcRun,
  handleProcStatus,
  handleProcStop,
  handleProcWait
} from './tools/jobs.mjs';
import { handleProcChecks } from './tools/run-checks.mjs';
import { handleProcSearch } from './tools/batch-search.mjs';
import { handleProcOutline } from './tools/quick-outline.mjs';
import { handleProcSlice } from './tools/read-slices.mjs';
import { handleProcCode } from './tools/code-mode.mjs';

const SERVER_NAME = 'process-tool';
const SERVER_VERSION = '2.0.0';
const PROTOCOL_VERSION = '2025-06-18';

// ---------- MCP Tool Definitions ----------

const TOOLS = [
  {
    name: 'proc_run',
    description:
      'Run a shell command detached and wait only up to checkIntervalSec (Yield-on-Tick). NEVER kills the process on tick expiry: if still running, returns status="running", idleSec, and ANSI-stripped log tail so you can call proc_wait for the next check-in or proc_stop if hung.',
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
    name: 'proc_wait',
    description:
      'Continue monitoring a running job for up to checkIntervalSec seconds without killing it. Returns immediately if the job exits earlier; otherwise yields back with updated elapsedSec, idleSec, newOutputBytes, and log tail.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job ID returned by proc_run.' },
        checkIntervalSec: { type: 'number', description: `Seconds to wait before yielding back for the next check-in (default ${DEFAULT_WAIT_CHECK_SEC}, range ${MIN_CHECK_SEC}-${MAX_CHECK_SEC}). Does NOT kill the process.` },
        tailLines: { type: 'number', description: `Number of trailing log lines to return (default ${DEFAULT_TAIL_LINES}).` }
      },
      required: ['jobId']
    }
  },
  {
    name: 'proc_status',
    description: 'Inspect a job immediately without waiting: status, elapsedSec, idleSec, outputBytes, and recent log tail.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job ID returned by proc_run.' },
        tailLines: { type: 'number', description: `Number of trailing log lines to return (default ${DEFAULT_TAIL_LINES}).` }
      },
      required: ['jobId']
    }
  },
  {
    name: 'proc_list',
    description: 'List tracked background jobs (all or only currently running). Use this to verify no background job is forgotten.',
    inputSchema: {
      type: 'object',
      properties: {
        onlyRunning: { type: 'boolean', description: 'If true, return only jobs that are still running.' }
      }
    }
  },
  {
    name: 'proc_stop',
    description: 'Explicitly terminate a running job (and its process tree). Only call this when you have verified the job is hung, failed, or no longer needed.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job ID to stop.' }
      },
      required: ['jobId']
    }
  },
  {
    name: 'proc_checks',
    description:
      'Run 1-12 short, independent build/lint/typecheck/test commands concurrently with compact 1-line PASS summaries, Head-Tail FAIL folding (<=8.8 KB UTF-8), built-in hard-delete guard, and spill file on overflow. For long-running builds (>45s), use proc_run instead.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Default working directory for commands.' },
        commands: {
          type: 'array',
          description: 'Array of command strings or { name?, command, cwd?, timeoutSec? } objects (1-12).',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  command: { type: 'string' },
                  cwd: { type: 'string' },
                  timeoutSec: { type: 'number' }
                },
                required: ['command']
              }
            ]
          }
        },
        concurrency: { type: 'number', description: 'Parallel workers (1-8, default 4).' },
        timeoutSec: { type: 'number', description: 'Per-command timeout in seconds (1-150, default 45).' },
        outputMode: { type: 'string', enum: ['compact', 'full'], description: 'compact (default) collapses passing commands to 1 line; full preserves stdout.' },
        maxChars: { type: 'number', description: 'Max inline UTF-8 bytes (500-8800, default 8800).' }
      },
      required: ['commands']
    }
  },
  {
    name: 'proc_search',
    description:
      'Run 1-20 mixed read-only queries (text, regex, glob, fuzzy, read-only git) concurrently in one call. Uses ripgrep (rg) with automatic Node.js fallback and enforces <=8.8 KB UTF-8 inline cap.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Base working directory.' },
        queries: {
          type: 'array',
          description: 'Array of 1-20 query objects.',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['text', 'regex', 'glob', 'fuzzy', 'git'], description: 'Query type.' },
              pattern: { type: 'string', description: 'Search text/regex, glob/fuzzy path query, or read-only git subcommand + args.' },
              path: { type: 'string', description: 'Optional subdirectory relative to cwd.' },
              glob: { type: 'string', description: 'Optional file glob filter for text/regex queries.' },
              outputMode: { type: 'string', enum: ['content', 'files_with_matches', 'count'], description: 'Output mode for text/regex queries.' },
              sortBy: { type: 'string', enum: ['path', 'mtime'], description: 'Sort order for glob queries.' },
              caseSensitive: { type: 'boolean', description: 'Case-sensitive match for text/regex (default false).' },
              maxResults: { type: 'number', description: 'Max matches per query (1-200, default 50).' }
            },
            required: ['type', 'pattern']
          }
        },
        maxChars: { type: 'number', description: 'Max inline UTF-8 bytes (500-8800, default 8800).' }
      },
      required: ['queries']
    }
  },
  {
    name: 'proc_outline',
    description:
      'Extract fast [startLine, endLine] symbol/section outlines for 1-40 files (TS/JS, Python, Java, C#, Go, Rust, HTML/Vue/CSS, JSON/YAML, Markdown, Shell) in one call within <=8.8 KB UTF-8.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Base working directory.' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Relative or in-cwd file paths (1-40).' },
        maxChars: { type: 'number', description: 'Max inline UTF-8 bytes (500-8800, default 8800).' }
      },
      required: ['paths']
    }
  },
  {
    name: 'proc_slice',
    description:
      'Read 1-20 targeted [startLine, endLine] line ranges across one or more files in a single call with line numbers, strict cwd containment, and <=8.8 KB UTF-8 Water-Fill budgeting.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Base working directory.' },
        slices: {
          type: 'array',
          description: 'Array of 1-20 slice requests ({ path, startLine?, endLine? }).',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'File path relative to cwd.' },
              startLine: { type: 'number', description: '1-based start line (default 1).' },
              endLine: { type: 'number', description: '1-based inclusive end line (default startLine + 79, max 200 lines per slice).' }
            },
            required: ['path']
          }
        },
        maxChars: { type: 'number', description: 'Max inline UTF-8 bytes (500-8800, default 8800).' }
      },
      required: ['slices']
    }
  },
  {
    name: 'proc_code',
    description:
      'Run one read-only JavaScript/TypeScript program body (async function) that orchestrates batched helpers: await tools.search({queries}), await tools.slice({slices}), await tools.outline({paths}), await tools.read({path,startLine?,endLine?}). Use console.log(...) or return only the final filtered summary; output is capped at <=8.8 KB. Runs in a separate Node process under --permission (no fs read/write, no child_process/worker); helper calls stay in cwd. Prefer this over many serial Read/Grep calls when scanning/filtering >=3 files.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Base working directory (defaults to current working directory).' },
        code: { type: 'string', description: 'Async function body receiving (tools, console); JS or TS (erasable types only).' },
        language: { type: 'string', enum: ['js', 'ts'], description: 'Program language (default js).' },
        timeoutSec: { type: 'number', description: 'Wall-clock timeout in seconds (1-60, default 20).' },
        maxChars: { type: 'number', description: 'Max inline UTF-8 bytes (500-8800, default 8800).' }
      },
      required: ['code']
    }
  }
];

async function dispatchTool(name, args) {
  switch (name) {
    case 'proc_run': return { json: await handleProcRun(args) };
    case 'proc_wait': return { json: await handleProcWait(args) };
    case 'proc_status': return { json: handleProcStatus(args) };
    case 'proc_list': return { json: handleProcList(args) };
    case 'proc_stop': return { json: await handleProcStop(args) };
    case 'proc_checks': return await handleProcChecks(args);
    case 'proc_search': return await handleProcSearch(args);
    case 'proc_outline': return handleProcOutline(args);
    case 'proc_slice': return handleProcSlice(args);
    case 'proc_code': return await handleProcCode(args);
    default: throw new Error(`Unknown tool: ${name}`);
  }
}

// ---------- Zero-Dependency JSON-RPC 2.0 Stdio Transport ----------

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
        const out = await dispatchTool(toolName, toolArgs);
        const text = out.text !== undefined ? out.text : JSON.stringify(out.json, null, 2);
        return sendResult(id, {
          content: [{ type: 'text', text }],
          isError: Boolean(out.isError)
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
    let start = 0;
    while (start < rawBuffer.length && (rawBuffer[start] === 0x0a || rawBuffer[start] === 0x0d || rawBuffer[start] === 0x20 || rawBuffer[start] === 0x09)) {
      start += 1;
    }
    if (start > 0) rawBuffer = rawBuffer.subarray(start);
    if (rawBuffer.length === 0) return;

    const headPreview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 32)).toString('ascii');
    if (/^Content-Length:/i.test(headPreview)) {
      useContentLength = true;
      const sepIdx = rawBuffer.indexOf('\r\n\r\n');
      if (sepIdx === -1) return;
      const header = rawBuffer.subarray(0, sepIdx).toString('ascii');
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        rawBuffer = rawBuffer.subarray(sepIdx + 4);
        continue;
      }
      const len = parseInt(m[1], 10);
      const bodyStart = sepIdx + 4;
      if (rawBuffer.length < bodyStart + len) return;
      const bodyStr = rawBuffer.subarray(bodyStart, bodyStart + len).toString('utf8');
      rawBuffer = rawBuffer.subarray(bodyStart + len);
      try {
        const msg = JSON.parse(bodyStr);
        void handleRpc(msg);
      } catch {}
      continue;
    }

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

// ---------- Direct CLI Mode (--cli <search|outline|slice|check>) ----------

const CLI_TOOL_MAP = {
  search: 'proc_search',
  outline: 'proc_outline',
  slice: 'proc_slice',
  check: 'proc_checks',
  checks: 'proc_checks',
  code: 'proc_code'
};

const CLI_USAGE_TEXT = [
  'Usage: node mcp-server.mjs --cli <search|outline|slice|check|code> [options | json]',
  '',
  'Examples:',
  '  --cli search --cwd . --type fuzzy --pattern "mcp server"',
  '  --cli search --json \'{"queries":[{"type":"text","pattern":"TODO"}]}\'',
  '  --cli outline --cwd . src/a.ts src/b.py',
  '  --cli slice --cwd . src/a.ts:1-40 src/b.py:10-30',
  '  --cli check --cwd . "npm run validate" "npm test"',
  '  --cli code --json \'{"cwd":".","code":"return await tools.search({queries:[{type:\\"glob\\",pattern:\\"*.md\\"}]})"}\'',
  '  --cli search --stdin   (read JSON arguments from stdin)',
  ''
].join('\n');

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function writeAndExit(stream, text, code) {
  const payload = String(text ?? '');
  stream.write(payload, () => {
    process.exit(code);
  });
}

function readStdinAll() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

function parseSliceSpec(spec) {
  const s = String(spec || '').trim();
  const m = s.match(/^(.*):(\d+)(?:-(\d+))?$/);
  if (m && m[1]) {
    const startLine = Number(m[2]);
    const endLine = m[3] ? Number(m[3]) : undefined;
    return { path: m[1], startLine, ...(endLine !== undefined ? { endLine } : {}) };
  }
  return { path: s };
}

const CLI_VALUE_FLAGS = new Set([
  '--cwd', '--max-chars', '--json', '--type', '--pattern',
  '--path', '--glob', '--output-mode', '--max-results'
]);

async function runCliMode(argv) {
  const cliIdx = argv.indexOf('--cli');
  const rest = argv.slice(cliIdx + 1);
  const sub = rest[0];
  if (!sub || sub === '--help' || sub === '-h') {
    return writeAndExit(process.stdout, CLI_USAGE_TEXT, 0);
  }
  const toolName = CLI_TOOL_MAP[sub.toLowerCase()];
  if (!toolName) {
    return writeAndExit(process.stderr, `Unknown --cli subcommand: ${sub}\n${CLI_USAGE_TEXT}`, 2);
  }

  let cwd;
  let maxChars;
  let jsonArg = null;
  let useStdin = false;
  let hasSearchFlags = false;
  let qType = 'text';
  let qPattern = '';
  let qPath = '';
  let qGlob = '';
  let qOutputMode = '';
  let qMaxResults;
  let qCaseSensitive = false;
  let afterDoubleDash = false;
  const positional = [];

  for (let i = 1; i < rest.length; i += 1) {
    const a = rest[i];
    if (afterDoubleDash) {
      positional.push(a);
      continue;
    }
    if (a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (a === '--help' || a === '-h') {
      return writeAndExit(process.stdout, CLI_USAGE_TEXT, 0);
    }
    if (CLI_VALUE_FLAGS.has(a)) {
      if (i + 1 >= rest.length) {
        return writeAndExit(process.stderr, `Missing value for ${a}\n`, 2);
      }
      const val = rest[++i];
      if (a === '--cwd') cwd = val;
      else if (a === '--max-chars') maxChars = Number(val);
      else if (a === '--json') jsonArg = val;
      else if (a === '--type') { qType = val; hasSearchFlags = true; }
      else if (a === '--pattern') { qPattern = val; hasSearchFlags = true; }
      else if (a === '--path') { qPath = val; hasSearchFlags = true; }
      else if (a === '--glob') { qGlob = val; hasSearchFlags = true; }
      else if (a === '--output-mode') { qOutputMode = val; if (toolName === 'proc_search') hasSearchFlags = true; }
      else if (a === '--max-results') { qMaxResults = Number(val); hasSearchFlags = true; }
      continue;
    }
    if (a === '--stdin') {
      useStdin = true;
    } else if (a === '--case-sensitive') {
      qCaseSensitive = true;
      hasSearchFlags = true;
    } else {
      positional.push(a);
    }
  }

  let args = null;
  if (useStdin) {
    const raw = (await readStdinAll()).trim();
    if (!raw) {
      args = {};
    } else {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        return writeAndExit(process.stderr, `Invalid JSON on stdin: ${err.message}\n`, 2);
      }
      if (!isPlainObject(parsed)) {
        return writeAndExit(process.stderr, 'CLI --stdin JSON must be a plain object\n', 2);
      }
      args = parsed;
    }
  } else if (jsonArg !== null) {
    let parsed;
    try {
      parsed = JSON.parse(jsonArg);
    } catch (err) {
      return writeAndExit(process.stderr, `Invalid JSON for --json: ${err.message}\n`, 2);
    }
    if (!isPlainObject(parsed)) {
      return writeAndExit(process.stderr, 'CLI --json must be a plain object\n', 2);
    }
    args = parsed;
  } else if (!afterDoubleDash && !hasSearchFlags && positional.length === 1 && positional[0].trim().startsWith('{')) {
    const reqKey = {
      proc_search: 'queries',
      proc_outline: 'paths',
      proc_slice: 'slices',
      proc_checks: 'commands',
      proc_code: 'code'
    }[toolName];
    try {
      const parsed = JSON.parse(positional[0]);
      if (isPlainObject(parsed) && reqKey && Object.prototype.hasOwnProperty.call(parsed, reqKey)) {
        args = parsed;
      }
    } catch {
      // Not a matching tool JSON payload (e.g. glob "{*.ts,*.py}" or literal "{}"): fall through to positional handling
    }
  }

  if (args === null) {
    if (toolName === 'proc_search') {
      const pat = qPattern || positional.join(' ');
      const query = {
        type: qType,
        pattern: pat,
        ...(qPath ? { path: qPath } : {}),
        ...(qGlob ? { glob: qGlob } : {}),
        ...(qOutputMode ? { outputMode: qOutputMode } : {}),
        ...(qMaxResults !== undefined ? { maxResults: qMaxResults } : {}),
        ...(qCaseSensitive ? { caseSensitive: true } : {})
      };
      args = { queries: [query] };
    } else if (toolName === 'proc_outline') {
      args = { paths: positional };
    } else if (toolName === 'proc_slice') {
      args = { slices: positional.map(parseSliceSpec) };
    } else if (toolName === 'proc_checks') {
      args = { commands: positional };
    }
  }

  if (args === null) {
    if (toolName === 'proc_code') {
      return writeAndExit(process.stderr, `Missing proc_code JSON payload (use --json '<json>' or positional JSON with code)\n${CLI_USAGE_TEXT}`, 2);
    }
    return writeAndExit(process.stderr, `Missing arguments for ${sub}\n${CLI_USAGE_TEXT}`, 2);
  }

  if (cwd && !args.cwd) args.cwd = cwd;
  if (maxChars !== undefined && Number.isFinite(maxChars) && args.maxChars === undefined) {
    args.maxChars = maxChars;
  }
  if (toolName === 'proc_checks' && qOutputMode && args.outputMode === undefined) {
    args.outputMode = qOutputMode;
  }

  try {
    const out = await dispatchTool(toolName, args);
    const text = out.text !== undefined ? out.text : JSON.stringify(out.json, null, 2);
    return writeAndExit(process.stdout, text.endsWith('\n') ? text : `${text}\n`, out.isError ? 1 : 0);
  } catch (err) {
    return writeAndExit(process.stderr, `Error: ${err?.message || String(err)}\n`, 1);
  }
}

if (process.argv.includes('--cli')) {
  runCliMode(process.argv).catch((err) => {
    writeAndExit(process.stderr, `Error: ${err?.message || String(err)}\n`, 1);
  });
} else {
  process.stdin.on('data', (chunk) => {
    rawBuffer = Buffer.concat([rawBuffer, chunk]);
    drainBuffer();
  });

  process.stdin.on('end', () => {
    process.exit(0);
  });
}
