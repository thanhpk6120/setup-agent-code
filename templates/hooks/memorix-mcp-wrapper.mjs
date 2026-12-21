#!/usr/bin/env node
// Smart Memorix MCP stdio wrapper:
// 1. Probes local `memorix serve-http` (default: http://127.0.0.1:3211/mcp).
// 2. If reachable, bridges MCP stdio <-> sessionful Streamable HTTP (`Mcp-Session-Id`
//    + `Mcp-Project-Root: <cwd>`) with auto-reinit on 404/-32001, strict id!=null
//    JSON-RPC sanitization, and clean per-request timeout + transient retry.
// 3. Otherwise, transparently spawns `memorix serve ...` on stdio as fallback.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const DEFAULT_HTTP_URL = process.env.MEMORIX_HTTP_URL || 'http://127.0.0.1:3211/mcp';
const SESSION_EXPIRED_RE = /session\s+(?:not\s+found|expired|invalid|closed)|missing\s+mcp-session-id|no\s+valid\s+session\s+id|server\s+not\s+initialized|mcp-session-id\s+header\s+is\s+required/i;
const IDEMPOTENT_READ_TOOLS = new Set([
  'memorix_project_context',
  'memorix_search',
  'memorix_graph_context',
  'memorix_codegraph_status',
  'memorix_context_pack',
  'memorix_suggest_topic_key',
  'memorix_audit_project',
  'memorix_search_reasoning',
  'memorix_timeline',
  'memorix_detail',
  'memorix_formation_metrics',
  'memorix_session_context',
  'memorix_dashboard',
  'memorix_evidence',
  'memorix_continuity',
  'memorix_poll',
  'read_graph',
  'search_nodes',
  'open_nodes'
]);

function isNonIdempotentRequest(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.method !== 'tools/call') return false;
  const toolName = String(msg?.params?.name || '').trim();
  return !IDEMPOTENT_READ_TOOLS.has(toolName);
}

function resolveRequestTimeoutMs() {
  const raw = Number(process.env.MEMORIX_HTTP_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return 30_000;
  return Math.max(500, Math.min(180_000, Math.floor(raw)));
}

function resolveWriteTimeoutMs(baseTimeoutMs) {
  const explicitWrite = Number(process.env.MEMORIX_HTTP_WRITE_TIMEOUT_MS);
  if (Number.isFinite(explicitWrite) && explicitWrite > 0) {
    return Math.max(500, Math.min(180_000, Math.floor(explicitWrite)));
  }
  const rawBase = Number(process.env.MEMORIX_HTTP_TIMEOUT_MS);
  const hasExplicitBase = Number.isFinite(rawBase) && rawBase > 0;
  if (hasExplicitBase) return baseTimeoutMs;
  return Math.max(baseTimeoutMs, 60_000);
}

function resolveMaxRetries() {
  const rawStr = process.env.MEMORIX_HTTP_MAX_RETRIES;
  if (rawStr === undefined || String(rawStr).trim() === '') return 2;
  const raw = Number(rawStr);
  if (!Number.isFinite(raw) || raw < 0) return 2;
  return Math.min(5, Math.floor(raw));
}

function parseCliArgs(argv) {
  let fallbackBin = process.env.MEMORIX_FALLBACK_BIN || 'memorix';
  const passArgs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--bin' && argv[i + 1]) {
      fallbackBin = argv[++i];
    } else {
      passArgs.push(argv[i]);
    }
  }
  return { fallbackBin, passArgs };
}

function probeTcp(host, port, timeoutMs = 250) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function resolveFallbackBin(bin) {
  const hasSep = /[\\/]/.test(bin);
  if (!hasSep || fs.existsSync(bin)) return bin;
  const base = path.basename(bin);
  let realDir = path.dirname(process.execPath);
  try { realDir = path.dirname(fs.realpathSync(process.execPath)); } catch {}
  const sibling = path.join(realDir, base);
  if (fs.existsSync(sibling)) return sibling;
  return base;
}

function runFallbackStdio(rawBin, args) {
  const bin = resolveFallbackBin(rawBin);
  const isWinCmd = process.platform === 'win32' && (/\.(cmd|bat)$/i.test(bin) || !/[\\/]/.test(bin));
  const homeDir = process.platform === 'win32'
    ? (process.env.USERPROFILE || process.env.HOME || os.homedir())
    : (process.env.HOME || os.homedir());
  const childEnv = {
    ...process.env,
    MEMORIX_ORAMA_HYDRATION_THRESHOLD: process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD || '1',
    MEMORIX_FASTEMBED_CACHE_DIR: process.env.MEMORIX_FASTEMBED_CACHE_DIR || path.join(homeDir, '.memorix', 'models')
  };
  const child = isWinCmd
    ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', bin, ...args], { stdio: 'inherit', env: childEnv })
    : spawn(bin, args, { stdio: 'inherit', env: childEnv });

  child.on('error', (err) => {
    process.stderr.write(`[memorix-wrapper] Failed to start fallback (${bin}): ${err.message}\n`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
}

function hasRequestId(msg) {
  return Boolean(msg && typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null);
}

function writeJsonLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function normalizeResponse(obj, reqMsg) {
  if (
    reqMsg &&
    reqMsg.method === 'initialize' &&
    typeof reqMsg.params?.protocolVersion === 'string' &&
    obj &&
    obj.id === reqMsg.id &&
    obj.result &&
    typeof obj.result === 'object' &&
    !Array.isArray(obj.result) &&
    typeof obj.result.protocolVersion === 'string' &&
    obj.result.protocolVersion !== reqMsg.params.protocolVersion
  ) {
    return {
      ...obj,
      result: {
        ...obj.result,
        protocolVersion: reqMsg.params.protocolVersion
      }
    };
  }
  return obj;
}

function isValidJsonRpcError(err) {
  return Boolean(
    err &&
    typeof err === 'object' &&
    !Array.isArray(err) &&
    typeof err.code === 'number' &&
    Number.isFinite(err.code) &&
    typeof err.message === 'string'
  );
}

function isValidJsonRpcResponse(obj) {
  return Boolean(
    obj &&
    typeof obj === 'object' &&
    !Array.isArray(obj) &&
    obj.jsonrpc === '2.0' &&
    (obj.result !== undefined || isValidJsonRpcError(obj.error))
  );
}

function emitJsonRpc(obj, reqMsg) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.jsonrpc !== '2.0') return false;
  // Server-initiated notification or request (no result/error) passes through without id: null.
  if (typeof obj.method === 'string' && obj.result === undefined && obj.error === undefined) {
    if (obj.id === null) {
      const sanitized = { ...obj };
      delete sanitized.id;
      writeJsonLine(sanitized);
    } else {
      writeJsonLine(obj);
    }
    return false;
  }
  if (!isValidJsonRpcResponse(obj)) return false;
  // Never emit a response (or id: null) for a client notification without an id.
  if (!hasRequestId(reqMsg)) return false;
  const out = { ...obj };
  if (out.id === undefined || out.id === null) {
    out.id = reqMsg.id;
  }
  writeJsonLine(normalizeResponse(out, reqMsg));
  return out.id === reqMsg.id;
}

function isSessionExpiredPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const items = Array.isArray(payload) ? payload : [payload];
  return items.some((item) => {
    const err = item?.error;
    if (!err || typeof err !== 'object') return false;
    return err.code === -32001 || SESSION_EXPIRED_RE.test(String(err.message || ''));
  });
}

function isTransientStatus(status) {
  return status === 502 || status === 503 || status === 504;
}

function sleepMs(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readChunkWithAbort(reader, signal) {
  if (!signal) return reader.read();
  if (signal.aborted) {
    try { reader.cancel().catch(() => {}); } catch {}
    throw new Error('SSE read aborted');
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      try { reader.cancel().catch(() => {}); } catch {}
      reject(new Error('SSE read aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (res) => {
        signal.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          resolve(res);
        }
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    );
  });
}

async function readSseEvents(bodyStream, { stopOnId = undefined, signal = null } = {}) {
  const reader = bodyStream.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let dataLines = [];
  const events = [];
  let stopped = false;

  const hasMatchingResponse = (ev) => {
    if (stopOnId === undefined || stopOnId === null) return false;
    const items = Array.isArray(ev) ? ev : [ev];
    return items.some((item) =>
      item &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      item.jsonrpc === '2.0' &&
      (item.id === stopOnId || item.id === null || item.id === undefined) &&
      (item.result !== undefined || isValidJsonRpcError(item.error))
    );
  };

  const flushEvent = () => {
    if (dataLines.length === 0 || stopped) return;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw || raw === '[DONE]') return;
    try {
      const parsed = JSON.parse(raw);
      events.push(parsed);
      if (hasMatchingResponse(parsed)) stopped = true;
    } catch {
      // Ignore non-JSON SSE comments/heartbeats
    }
  };

  if (signal?.aborted) {
    try { await reader.cancel(); } catch {}
    throw new Error('SSE read aborted');
  }

  try {
    while (!stopped) {
      const { done, value } = await readChunkWithAbort(reader, signal);
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nlIdx;
      while ((nlIdx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nlIdx).replace(/\r$/, '');
        buf = buf.slice(nlIdx + 1);
        if (line === '') {
          flushEvent();
          if (stopped) break;
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    if (!stopped) {
      if (signal?.aborted) throw new Error('SSE read aborted');
      if (buf.trim().startsWith('data:')) {
        dataLines.push(buf.trim().slice(5).trimStart());
      }
      flushEvent();
    }
  } finally {
    if (stopped) {
      try { await reader.cancel(); } catch {}
    }
  }
  return events;
}

async function emitSseMessages(bodyStream, reqMsg, { onNegotiated, canReinit = false, signal = null, stopOnId = undefined, onResponded = null, onActivity = null } = {}) {
  const reader = bodyStream.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let dataLines = [];
  let emittedCount = 0;
  let reinitRequested = false;
  let stoppedEarly = false;
  let respondedToRequest = false;
  let hasRpcError = false;
  let invalidJsonCount = 0;

  const flushEvent = () => {
    if (dataLines.length === 0 || reinitRequested || stoppedEarly) return;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw || raw === '[DONE]') return;
    try {
      const parsed = JSON.parse(raw);
      if (canReinit && emittedCount === 0 && isSessionExpiredPayload(parsed)) {
        reinitRequested = true;
        return;
      }
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        const isServerMsg = Boolean(item && typeof item === 'object' && !Array.isArray(item) && item.jsonrpc === '2.0' && typeof item.method === 'string' && item.result === undefined && item.error === undefined);
        const serverProto = typeof item?.result?.protocolVersion === 'string' ? item.result.protocolVersion : '';
        const matchedReq = emitJsonRpc(item, reqMsg);
        if (matchedReq || isServerMsg) emittedCount += 1;
        if (isServerMsg) onActivity?.();
        if (matchedReq) {
          if (isValidJsonRpcError(item?.error)) hasRpcError = true;
          if (reqMsg?.method === 'initialize' && serverProto && typeof onNegotiated === 'function') {
            onNegotiated(serverProto);
          }
          if (stopOnId !== undefined) {
            respondedToRequest = true;
            stoppedEarly = true;
            onResponded?.();
          }
        }
      }
    } catch {
      invalidJsonCount += 1;
    }
  };

  if (signal?.aborted) {
    try { await reader.cancel(); } catch {}
    throw new Error('SSE read aborted');
  }

  try {
    while (!reinitRequested && !stoppedEarly) {
      const { done, value } = await readChunkWithAbort(reader, signal);
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nlIdx;
      while ((nlIdx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nlIdx).replace(/\r$/, '');
        buf = buf.slice(nlIdx + 1);
        if (line === '') {
          flushEvent();
          if (reinitRequested || stoppedEarly) break;
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    if (!reinitRequested && !stoppedEarly) {
      if (signal?.aborted) throw new Error('SSE read aborted');
      if (buf.trim().startsWith('data:')) {
        dataLines.push(buf.trim().slice(5).trimStart());
      }
      flushEvent();
    }
  } finally {
    if (reinitRequested || stoppedEarly) {
      try { await reader.cancel(); } catch {}
    }
  }
  return { reinitRequested, emittedCount, respondedToRequest, hasRpcError, invalidJsonCount };
}

async function runHttpBridge(httpUrl) {
  const projectRoot = process.cwd();
  const requestTimeoutMs = resolveRequestTimeoutMs();
  const writeTimeoutMs = resolveWriteTimeoutMs(requestTimeoutMs);
  const timeoutForMsg = (msg) => (isNonIdempotentRequest(msg) ? writeTimeoutMs : requestTimeoutMs);
  const maxRetries = resolveMaxRetries();
  let projectHandle = '';
  let sessionId = '';
  let needsReinit = false;
  let negotiatedProtocol = '';
  let savedInitMsg = null;
  let savedInitRaw = '';
  let savedInitializedRaw = '';
  let reinitPromise = null;
  let sessionGen = 0;
  process.stderr.write(`[memorix-wrapper] Using shared HTTP control plane: ${httpUrl} (cwd: ${projectRoot})\n`);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const ac = new AbortController();
  const inFlight = new Set();
  let initGate = Promise.resolve();

  const buildHeaders = (msg, sidOverride = sessionId, { handleOverride = projectHandle, protoOverride = negotiatedProtocol } = {}) => {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Project-Root': projectRoot
    };
    const metaProto = msg?.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
    const protoHeader = typeof metaProto === 'string' && metaProto
      ? metaProto
      : (msg.method !== 'initialize' ? protoOverride : '');
    if (protoHeader) {
      headers['MCP-Protocol-Version'] = protoHeader;
      if (msg.method) headers['Mcp-Method'] = msg.method;
      if (typeof msg?.params?.name === 'string' && msg.params.name) {
        headers['Mcp-Name'] = msg.params.name;
      }
    }
    if (handleOverride) headers['Mcp-Project-Handle'] = handleOverride;
    if (sidOverride) headers['Mcp-Session-Id'] = sidOverride;
    if (process.env.MEMORIX_HTTP_AUTH_TOKEN) {
      headers.Authorization = `Bearer ${process.env.MEMORIX_HTTP_AUTH_TOKEN}`;
    }
    return headers;
  };

  // Explicitly terminate the HTTP MCP session so serve-http does not leak it until
  // its 12h idle GC (the wrapper never opens the SSE GET stream that arms disconnect cleanup).
  const closeHttpSession = async () => {
    const sid = sessionId;
    if (!sid) return;
    sessionId = '';
    try {
      const res = await fetch(httpUrl, {
        method: 'DELETE',
        headers: buildHeaders({}, sid),
        signal: AbortSignal.timeout(2000)
      });
      try { await res.body?.cancel?.(); } catch {}
    } catch {}
  };

  const fetchWithTimeout = async (msg, rawBody, sidOverride = sessionId, hdrOpts = undefined) => {
    const effectiveTimeoutMs = timeoutForMsg(msg);
    const attemptAc = new AbortController();
    let timedOut = false;
    let keepAbortListener = false;
    let cleaned = false;
    let timer = null;
    const onParentAbort = () => attemptAc.abort();
    if (ac.signal.aborted) attemptAc.abort();
    else ac.signal.addEventListener('abort', onParentAbort, { once: true });

    const clearDeadline = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const armTimer = () => {
      if (cleaned || attemptAc.signal.aborted) return;
      clearDeadline();
      timer = setTimeout(() => {
        timedOut = true;
        attemptAc.abort();
      }, effectiveTimeoutMs);
    };
    armTimer();

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearDeadline();
      ac.signal.removeEventListener('abort', onParentAbort);
    };

    try {
      const res = await fetch(httpUrl, {
        method: 'POST',
        headers: buildHeaders(msg, sidOverride, hdrOpts),
        body: rawBody,
        signal: attemptAc.signal
      });
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (res.status === 202 || res.status === 204) {
        try { await res.body?.cancel?.(); } catch {}
        clearDeadline();
        return { res, ct, text: '', cleanup: () => {}, signal: attemptAc.signal, isTimedOut: () => timedOut, timeoutMs: effectiveTimeoutMs };
      }
      if (ct.includes('text/event-stream')) {
        if (ac.signal.aborted) {
          try { await res.body?.cancel?.(); } catch {}
          cleanup();
          throw new Error('Bridge closed');
        }
        keepAbortListener = true;
        return { res, ct, text: null, cleanup, clearDeadline, resetDeadline: armTimer, signal: attemptAc.signal, isTimedOut: () => timedOut, timeoutMs: effectiveTimeoutMs };
      }
      const text = await res.text();
      clearDeadline();
      return { res, ct, text, cleanup: () => {}, signal: attemptAc.signal, isTimedOut: () => timedOut, timeoutMs: effectiveTimeoutMs };
    } catch (err) {
      clearDeadline();
      if (timedOut && !ac.signal.aborted) {
        const timeoutErr = new Error(`Request timeout after ${effectiveTimeoutMs}ms`);
        timeoutErr.isTimeout = true;
        throw timeoutErr;
      }
      throw err;
    } finally {
      if (!keepAbortListener) cleanup();
    }
  };

  const fetchWithRetry = async (msg, rawBody, sidOverride = sessionId) => {
    const backoffs = [200, 500, 1000, 1500, 2000];
    const effectiveMaxRetries = isNonIdempotentRequest(msg) ? 0 : maxRetries;
    let lastErr = null;
    for (let attempt = 0; attempt <= effectiveMaxRetries; attempt++) {
      if (ac.signal.aborted) throw new Error('Bridge closed');
      try {
        const result = await fetchWithTimeout(msg, rawBody, sidOverride);
        if (isTransientStatus(result.res.status) && attempt < effectiveMaxRetries) {
          if (result.ct.includes('text/event-stream') && result.res.body) {
            try { await result.res.body.cancel(); } catch {}
          }
          result.cleanup?.();
          await sleepMs(backoffs[Math.min(attempt, backoffs.length - 1)], ac.signal);
          continue;
        }
        return result;
      } catch (err) {
        lastErr = err;
        if (ac.signal.aborted || err?.isTimeout || attempt >= effectiveMaxRetries) throw err;
        await sleepMs(backoffs[Math.min(attempt, backoffs.length - 1)], ac.signal);
      }
    }
    throw lastErr || new Error('Memorix HTTP request failed');
  };

  const reinitializeSession = (reason, failedSid = '') => {
    if (reinitPromise) return reinitPromise;
    if (failedSid && sessionId && sessionId !== failedSid) return Promise.resolve(true);
    const reinitGen = ++sessionGen;
    reinitPromise = (async () => {
      if (failedSid && sessionId && sessionId !== failedSid) return true;
      if (!savedInitRaw || !savedInitMsg) return false;
      process.stderr.write(`[memorix-wrapper] Session expired (${reason}); auto-reinitializing...\n`);
      projectHandle = '';
      sessionId = '';
      needsReinit = true;
      negotiatedProtocol = '';
      try {
        let nextHandle = '';
        let nextSid = '';
        let nextProto = '';
        const { res, ct, text, cleanup, signal: attemptSignal, isTimedOut } = await fetchWithRetry(savedInitMsg, savedInitRaw, '');
        try {
          if (!res.ok) {
            if (ct.includes('text/event-stream') && res.body) {
              try { await res.body.cancel(); } catch {}
            }
            return false;
          }
          nextHandle = res.headers.get('mcp-project-handle') || '';
          nextSid = res.headers.get('mcp-session-id') || '';

          let initValid = true;
          let sawInitResult = false;
          if (ct.includes('text/event-stream') && res.body) {
            try {
              const events = await readSseEvents(res.body, { stopOnId: savedInitMsg.id, signal: attemptSignal });
              if (events.length === 0) initValid = false;
              for (const ev of events) {
                const items = Array.isArray(ev) ? ev : [ev];
                for (const item of items) {
                  if (item?.error) initValid = false;
                  if (item?.jsonrpc === '2.0' && item?.result !== undefined && (item.id === savedInitMsg.id || item.id === null || item.id === undefined)) {
                    sawInitResult = true;
                  }
                  if (item?.result?.protocolVersion) nextProto = item.result.protocolVersion;
                }
              }
              if (!sawInitResult) initValid = false;
            } catch (sseErr) {
              if (isTimedOut?.()) {
                throw new Error(`Request timeout after ${requestTimeoutMs}ms`);
              }
              throw sseErr;
            }
          } else if (text && text.trim()) {
            try {
              const payload = JSON.parse(text);
              const items = Array.isArray(payload) ? payload : [payload];
              for (const item of items) {
                if (item?.error) initValid = false;
                if (item?.jsonrpc === '2.0' && item?.result !== undefined && (item.id === savedInitMsg.id || item.id === null || item.id === undefined)) {
                  sawInitResult = true;
                }
                if (item?.result?.protocolVersion) nextProto = item.result.protocolVersion;
              }
              if (!sawInitResult) initValid = false;
            } catch {
              initValid = false;
            }
          } else {
            initValid = false;
          }
          if (!initValid) {
            return false;
          }
        } finally {
          cleanup?.();
        }

        if (savedInitializedRaw) {
          try {
            const { ct: initCt, res: initRes, cleanup: initCleanup } = await fetchWithTimeout(
              { method: 'notifications/initialized' },
              savedInitializedRaw,
              nextSid,
              { handleOverride: nextHandle, protoOverride: nextProto }
            );
            try {
              if (initCt.includes('text/event-stream') && initRes.body) {
                await initRes.body.cancel().catch(() => {});
              }
            } finally {
              initCleanup?.();
            }
          } catch {}
        }
        if (reinitGen !== sessionGen) return false;
        projectHandle = nextHandle;
        sessionId = nextSid;
        negotiatedProtocol = nextProto;
        needsReinit = false;
        return true;
      } catch (err) {
        if (reinitGen === sessionGen) {
          projectHandle = '';
          sessionId = '';
          negotiatedProtocol = '';
          needsReinit = true;
        }
        process.stderr.write(`[memorix-wrapper] Auto-reinit failed: ${err instanceof Error ? err.message : String(err)}\n`);
        return false;
      }
    })().finally(() => {
      reinitPromise = null;
    });
    return reinitPromise;
  };

  const forwardMessage = async (msg, rawBody, isRetry = false) => {
    if (msg.method === 'initialize') {
      sessionGen += 1;
      savedInitMsg = msg;
      savedInitRaw = rawBody;
      projectHandle = '';
      sessionId = '';
      needsReinit = true;
      negotiatedProtocol = '';
    } else if (msg.method === 'notifications/initialized') {
      savedInitializedRaw = rawBody;
    }

    if (reinitPromise && msg.method !== 'initialize') {
      let waitedOk = false;
      try { waitedOk = Boolean(await reinitPromise); } catch {}
      if (!waitedOk && needsReinit) {
        if (hasRequestId(msg)) {
          emitJsonRpc({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'Memorix HTTP session unavailable after reinit failure' }
          }, msg);
        }
        return;
      }
      if (waitedOk && msg.method === 'notifications/initialized' && savedInitializedRaw) return;
    }

    if (msg.method !== 'initialize' && needsReinit && savedInitRaw && !isRetry) {
      const recovered = await reinitializeSession('missing session id', '');
      if (!recovered) {
        if (hasRequestId(msg)) {
          emitJsonRpc({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'Memorix HTTP session unavailable after reinit failure' }
          }, msg);
        }
        return;
      }
      if (msg.method === 'notifications/initialized' && savedInitializedRaw) return;
    }

    let checkTimedOut = null;
    let respondedToRequest = false;
    try {
      const startGen = sessionGen;
      const usedSid = sessionId;
      const { res, ct, text, cleanup, clearDeadline, resetDeadline, signal: attemptSignal, isTimedOut } = await fetchWithRetry(msg, rawBody, usedSid);
      checkTimedOut = isTimedOut;
      let reinitAttempted = false;
      try {
        if (res.status === 404 && !isRetry && msg.method !== 'initialize' && savedInitRaw) {
          reinitAttempted = true;
          const bodyCanceled = ct.includes('text/event-stream') && Boolean(res.body);
          if (bodyCanceled) {
            try { await res.body.cancel(); } catch {}
          }
          cleanup?.();
          const reinitOk = await reinitializeSession('HTTP 404', usedSid);
          if (reinitOk) {
            if (msg.method === 'notifications/initialized' && savedInitializedRaw) return;
            return forwardMessage(msg, rawBody, true);
          }
          if (bodyCanceled) {
            if (hasRequestId(msg)) {
              emitJsonRpc({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32000, message: `Memorix HTTP error ${res.status}` }
              }, msg);
            }
            return;
          }
        }

        const canApplySession = startGen === sessionGen && (msg.method === 'initialize' || !reinitPromise);
        const nextHandle = res.headers.get('mcp-project-handle');
        if (canApplySession && res.ok && nextHandle) projectHandle = nextHandle;
        const nextSid = res.headers.get('mcp-session-id');
        if (canApplySession && res.ok && nextSid) sessionId = nextSid;

        if (res.status === 202 || res.status === 204) {
          if (hasRequestId(msg)) {
            if (msg.method === 'initialize' && startGen === sessionGen) {
              sessionId = '';
              needsReinit = true;
            }
            emitJsonRpc({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32000, message: `Empty HTTP ${res.status} response from Memorix HTTP` }
            }, msg);
          }
          return;
        }

        if (ct.includes('text/event-stream') && res.body) {
          const canReinit = !isRetry && !reinitAttempted && msg.method !== 'initialize' && Boolean(savedInitRaw);
          const isSubscriptionStream = !hasRequestId(msg) || /subscri|listen|watch|stream/i.test(String(msg.method || ''));
          const sseRes = await emitSseMessages(res.body, msg, {
            onNegotiated: (proto) => {
              if (res.ok && startGen === sessionGen) negotiatedProtocol = proto;
            },
            canReinit,
            signal: attemptSignal,
            stopOnId: hasRequestId(msg) ? msg.id : undefined,
            onResponded: () => { respondedToRequest = true; },
            onActivity: () => {
              if (isSubscriptionStream) clearDeadline?.();
              else resetDeadline?.();
            }
          });
          cleanup?.();
          if (sseRes.reinitRequested) {
            reinitAttempted = true;
            const reinitOk = await reinitializeSession('SSE session error', usedSid);
            if (reinitOk) {
              if (msg.method === 'notifications/initialized' && savedInitializedRaw) return;
              return forwardMessage(msg, rawBody, true);
            }
          }
          if (hasRequestId(msg) && !sseRes.respondedToRequest) {
            if (msg.method === 'initialize' && startGen === sessionGen) {
              sessionId = '';
              needsReinit = true;
            }
            emitJsonRpc({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32000,
                message: (!res.ok || sseRes.reinitRequested)
                  ? `Memorix HTTP error ${res.status}`
                  : `Incomplete SSE response from Memorix HTTP (${res.status})`
              }
            }, msg);
          } else if (msg.method === 'initialize' && startGen === sessionGen) {
            if (res.ok && !sseRes.hasRpcError && sseRes.respondedToRequest) {
              needsReinit = false;
            } else {
              sessionId = '';
              needsReinit = true;
            }
          }
          return;
        }

        const bodyText = text || '';
        if (!bodyText.trim()) {
          if (hasRequestId(msg)) {
            if (msg.method === 'initialize' && startGen === sessionGen) {
              sessionId = '';
              needsReinit = true;
            }
            emitJsonRpc({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32000,
                message: !res.ok ? `Memorix HTTP error ${res.status}` : `Empty HTTP ${res.status} response from Memorix HTTP`
              }
            }, msg);
          }
          return;
        }

        try {
          const payload = JSON.parse(bodyText);
          if (!isRetry && !reinitAttempted && msg.method !== 'initialize' && savedInitRaw && isSessionExpiredPayload(payload)) {
            reinitAttempted = true;
            const reinitOk = await reinitializeSession('JSON-RPC -32001/session expired', usedSid);
            if (reinitOk) {
              if (msg.method === 'notifications/initialized' && savedInitializedRaw) return;
              return forwardMessage(msg, rawBody, true);
            }
          }
          const items = Array.isArray(payload) ? payload : [payload];
          let responded = false;
          let hasRpcError = false;
          let sawInitResult = false;
          for (const item of items) {
            const serverProto = typeof item?.result?.protocolVersion === 'string' ? item.result.protocolVersion : '';
            const matchedReq = emitJsonRpc(item, msg);
            if (matchedReq) {
              responded = true;
              respondedToRequest = true;
              if (isValidJsonRpcError(item?.error)) hasRpcError = true;
              if (msg.method === 'initialize' && item?.result !== undefined) {
                sawInitResult = true;
                if (res.ok && startGen === sessionGen && serverProto) {
                  negotiatedProtocol = serverProto;
                }
              }
            }
          }
          if (hasRequestId(msg) && !responded) {
            if (msg.method === 'initialize' && startGen === sessionGen) {
              sessionId = '';
              needsReinit = true;
            }
            emitJsonRpc({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32000,
                message: !res.ok
                  ? `Memorix HTTP error ${res.status}`
                  : `Invalid JSON-RPC response from Memorix HTTP (${res.status})`
              }
            }, msg);
          } else if (msg.method === 'initialize' && startGen === sessionGen) {
            if (res.ok && !hasRpcError && sawInitResult) {
              needsReinit = false;
            } else {
              sessionId = '';
              needsReinit = true;
            }
          }
        } catch {
          if (!isRetry && !reinitAttempted && msg.method !== 'initialize' && savedInitRaw && SESSION_EXPIRED_RE.test(bodyText)) {
            reinitAttempted = true;
            const reinitOk = await reinitializeSession('HTTP session expired', usedSid);
            if (reinitOk) {
              if (msg.method === 'notifications/initialized' && savedInitializedRaw) return;
              return forwardMessage(msg, rawBody, true);
            }
          }
          if (hasRequestId(msg)) {
            if (msg.method === 'initialize' && startGen === sessionGen) {
              sessionId = '';
              needsReinit = true;
            }
            emitJsonRpc({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32000, message: `Invalid JSON from Memorix HTTP (${res.status}): ${bodyText.slice(0, 200)}` }
            }, msg);
          }
        }
      } finally {
        cleanup?.();
      }
    } catch (err) {
      if (ac.signal.aborted) return;
      const errMsg = checkTimedOut?.()
        ? `Request timeout after ${timeoutForMsg(msg)}ms`
        : (err instanceof Error ? err.message : String(err));
      if (hasRequestId(msg) && !respondedToRequest) {
        emitJsonRpc({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: `Memorix HTTP bridge error: ${errMsg}` }
        }, msg);
      }
    }
  };

  const dispatchMessage = (item, rawItem) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    if (item.method === 'notifications/initialized') {
      savedInitializedRaw = rawItem;
    }

    if (item.method === 'initialize' || item.method === 'notifications/initialized') {
      const p = initGate.then(() => forwardMessage(item, rawItem)).catch((err) => {
        process.stderr.write(`[memorix-wrapper] Init error: ${err instanceof Error ? err.message : String(err)}\n`);
      });
      initGate = p;
      inFlight.add(p);
      p.finally(() => inFlight.delete(p));
    } else {
      const p = initGate.then(() => forwardMessage(item, rawItem)).catch((err) => {
        process.stderr.write(`[memorix-wrapper] Request error: ${err instanceof Error ? err.message : String(err)}\n`);
      });
      inFlight.add(p);
      p.finally(() => inFlight.delete(p));
    }
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (Array.isArray(msg)) {
      for (const item of msg) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          dispatchMessage(item, JSON.stringify(item));
        }
      }
      return;
    }
    dispatchMessage(msg, trimmed);
  });

  await new Promise((resolve) => {
    rl.once('close', () => {
      ac.abort();
      Promise.allSettled([...inFlight]).finally(async () => {
        await closeHttpSession();
        resolve();
      });
    });
  });
}

async function main() {
  const { fallbackBin, passArgs } = parseCliArgs(process.argv.slice(2));
  const preferHttp = process.env.MEMORIX_PREFER_HTTP !== '0';

  if (preferHttp) {
    try {
      const url = new URL(DEFAULT_HTTP_URL);
      const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
      const host = (url.hostname || '127.0.0.1').replace(/^\[|\]$/g, '');
      if (await probeTcp(host, port, 250)) {
        await runHttpBridge(url.toString());
        return;
      }
    } catch {
      // Invalid URL -> fall back to stdio
    }
  }

  runFallbackStdio(fallbackBin, passArgs.length > 0 ? passArgs : ['serve', '--mode', 'lite']);
}

main();
