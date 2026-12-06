#!/usr/bin/env node
// Zero-dependency MCP server: process-tool
// Combines Yield-on-Tick background job monitoring (proc_run/wait/status/list/stop),
// concurrent short check execution (proc_checks), batched read-only search (proc_search),
// and fast multi-language symbol outlines (proc_outline) with <=8.8 KB UTF-8 output hygiene.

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
      'Run 1-20 mixed read-only queries (text, regex, glob, read-only git) concurrently in one call. Uses ripgrep (rg) with automatic Node.js fallback and enforces <=8.8 KB UTF-8 inline cap.',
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
              type: { type: 'string', enum: ['text', 'regex', 'glob', 'git'], description: 'Query type.' },
              pattern: { type: 'string', description: 'Search text/regex, glob pattern, or read-only git subcommand + args.' },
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

process.stdin.on('data', (chunk) => {
  rawBuffer = Buffer.concat([rawBuffer, chunk]);
  drainBuffer();
});

process.stdin.on('end', () => {
  process.exit(0);
});
