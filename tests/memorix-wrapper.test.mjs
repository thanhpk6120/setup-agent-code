import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as M from '../core/lib/manifest.mjs';
import * as U from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRAPPER = path.join(ROOT, 'templates', 'hooks', 'memorix-mcp-wrapper.mjs');

function cleanWrapperEnv(overrides = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith('MEMORIX_')) delete env[k];
  }
  return { ...env, ...overrides };
}

test('manifest builds memorix spec using memorix-mcp-wrapper.mjs', () => {
  const manifests = M.loadManifests(ROOT);
  const memorix = manifests.mcp.servers.find((s) => s.id === 'memorix');
  assert.ok(memorix);
  const spec = M.buildServerSpec(memorix, {
    bin: (name) => (name === 'memorix' ? '/usr/local/bin/memorix' : null),
    npmPath: () => null,
    cloakbrowser: '/tmp/cloak.mjs',
    memorixWrapper: '/tmp/memorix-mcp-wrapper.mjs'
  });
  assert.equal(spec.command, 'node');
  assert.deepEqual(spec.args, [
    '/tmp/memorix-mcp-wrapper.mjs',
    '--bin',
    '/usr/local/bin/memorix',
    'serve',
    '--mode',
    'lite'
  ]);
  const resolved = U.resolveStableBin('memorix');
  assert.doesNotMatch(resolved, /fnm_multishells/i);
  const npmP = U.resolveNpmPath('@upstash/context7-mcp/dist/index.js');
  if (npmP) assert.doesNotMatch(npmP, /fnm_multishells/i);
});

test('memorix-mcp-wrapper bridges stdio to HTTP when server is reachable (JSON, SSE, 202, 500)', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const msg = JSON.parse(body);
      seen.push({ method: msg.method, headers: req.headers });
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sid-1' });
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'memorix_store' }] } })}\n\n`);
        res.end();
        return;
      }
      if (msg.method === 'fail/empty') {
        res.writeHead(500);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sid-1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const child = spawn(process.execPath, [WRAPPER, 'serve', '--mode', 'lite'], {
      env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${port}/mcp` }),
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const lines = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout: ${out}`)); }, 5000);
      child.stdout.on('data', (d) => {
        out += d.toString();
        const parsed = out.split(/\r?\n/).filter(Boolean);
        if (parsed.length >= 3) {
          clearTimeout(timer);
          child.kill();
          resolve(parsed.map((l) => JSON.parse(l)));
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'fail/empty', params: {} }) + '\n');
    });

    const r1 = lines.find((l) => l.id === 1);
    const r2 = lines.find((l) => l.id === 2);
    const r3 = lines.find((l) => l.id === 3);
    assert.equal(r1?.result?.ok, true);
    assert.equal(r2?.result?.tools?.[0]?.name, 'memorix_store');
    assert.match(r3?.error?.message || '', /HTTP error 500/);
    assert.equal(seen[1].headers['mcp-session-id'], 'sid-1');
    assert.ok(seen[0].headers['mcp-project-root']);
  } finally {
    server.close();
  }
});

test('memorix-mcp-wrapper sends DELETE /mcp with Mcp-Session-Id on stdin close to release the HTTP session', async () => {
  const deletes = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.method === 'DELETE') {
        deletes.push({ sid: req.headers['mcp-session-id'], root: req.headers['mcp-project-root'] });
        res.writeHead(204);
        res.end();
        return;
      }
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sid-close' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
        return;
      }
      res.writeHead(202);
      res.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${srv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      const timer = setTimeout(() => { child.kill(); reject(new Error('wrapper hung after stdin close')); }, 5000);
      child.stdout.once('data', () => child.stdin.end());
      child.on('exit', (code) => { clearTimeout(timer); resolve(code); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    assert.equal(exitCode, 0);
    assert.equal(deletes.length, 1);
    assert.equal(deletes[0].sid, 'sid-close');
    assert.ok(deletes[0].root);
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('memorix-mcp-wrapper falls back to stdio binary when HTTP port is unreachable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memorix-fb-'));
  const fakeBin = path.join(dir, process.platform === 'win32' ? 'fake-memorix.cmd' : 'fake-memorix.sh');
  const script = path.join(dir, 'echo-mcp.mjs');
  fs.writeFileSync(script, 'process.stdin.once("data", (d) => { const m = JSON.parse(d.toString()); process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { fallback: process.argv.slice(2) } }) + "\\n"); });\n', 'utf8');
  if (process.platform === 'win32') {
    fs.writeFileSync(fakeBin, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 'utf8');
    fs.chmodSync(fakeBin, 0o755);
  }

  try {
    const child = spawn(process.execPath, [WRAPPER, '--bin', fakeBin, 'serve', '--mode', 'lite'], {
      env: cleanWrapperEnv({ MEMORIX_HTTP_URL: 'http://127.0.0.1:1/mcp' }),
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const res = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error('fallback timeout')); }, 5000);
      child.stdout.on('data', (d) => {
        out += d.toString();
        if (out.includes('\n')) {
          clearTimeout(timer);
          child.kill();
          resolve(JSON.parse(out.trim()));
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'initialize' }) + '\n');
    });
    assert.equal(res.id, 9);
    assert.deepEqual(res.result.fallback, ['serve', '--mode', 'lite']);
  } finally {
    U.trash(dir);
  }
});

test('memorix-mcp-wrapper gracefully falls back when --bin points to a stale/missing path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memorix-stale-'));
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const binName = process.platform === 'win32' ? 'fake-memorix.cmd' : 'fake-memorix';
  const pathBin = path.join(binDir, binName);
  const script = path.join(dir, 'echo-mcp.mjs');
  fs.writeFileSync(script, 'process.stdin.once("data", (d) => { const m = JSON.parse(d.toString()); process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { via: "path" } }) + "\\n"); });\n', 'utf8');
  if (process.platform === 'win32') {
    fs.writeFileSync(pathBin, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(pathBin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 'utf8');
    fs.chmodSync(pathBin, 0o755);
  }

  try {
    const stalePath = path.join(dir, 'fnm_multishells', '12345', binName);
    const child = spawn(process.execPath, [WRAPPER, '--bin', stalePath, 'serve', '--mode', 'lite'], {
      env: cleanWrapperEnv({ MEMORIX_HTTP_URL: 'http://127.0.0.1:1/mcp', PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}` }),
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const res = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error('stale fallback timeout')); }, 5000);
      child.stdout.on('data', (d) => {
        out += d.toString();
        if (out.includes('\n')) {
          clearTimeout(timer);
          child.kill();
          resolve(JSON.parse(out.trim()));
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize' }) + '\n');
    });
    assert.equal(res.id, 10);
    assert.equal(res.result.via, 'path');
  } finally {
    U.trash(dir);
  }
});

test('memorix-mcp-wrapper negotiates initialize protocolVersion back to client request', async () => {
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sid-ver' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', serverInfo: { name: 'memorix' } } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const res = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${port}/mcp`, MEMORIX_PREFER_HTTP: '1' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let out = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')); }, 8000);
      child.stdout.on('data', (d) => {
        out += d.toString();
        if (out.includes('\n')) {
          clearTimeout(timer);
          child.kill();
          resolve(JSON.parse(out.trim()));
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
    });
    assert.equal(res.id, 11);
    assert.equal(res.result.protocolVersion, '2025-03-26');
  } finally {
    srv.close();
  }
});

test('memorix-mcp-wrapper does not block subsequent requests behind an open SSE stream even after initialize', async () => {
  const openRes = new Set();
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sid-sse' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'subscriptions/listen') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sid-sse' });
        res.write('data: {"jsonrpc":"2.0","method":"notifications/subscriptions/acknowledged","params":{}}\n\n');
        openRes.add(res);
        req.on('close', () => openRes.delete(res));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const got = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${port}/mcp`, MEMORIX_PREFER_HTTP: '1' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const parsed = [];
      let sentListen = false;
      let sentTools = false;
      const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout, got=${parsed.length}`)); }, 5000);
      child.stdout.on('data', (d) => {
        try {
          buf += d.toString();
          const parts = buf.split(/\r?\n/);
          buf = parts.pop() || '';
          for (const l of parts) {
            if (l.trim()) parsed.push(JSON.parse(l));
          }
          if (!sentListen && parsed.some((m) => m.id === 0)) {
            sentListen = true;
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'subscriptions/listen' }) + '\n');
          }
          if (!sentTools && parsed.some((m) => m.method === 'notifications/subscriptions/acknowledged')) {
            sentTools = true;
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
          }
          if (parsed.some((m) => m.id === 2)) {
            clearTimeout(timer);
            child.kill();
            resolve(parsed);
          }
        } catch (err) {
          clearTimeout(timer);
          child.kill();
          reject(err);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    });
    assert.ok(got.some((m) => m.method === 'notifications/subscriptions/acknowledged'));
    assert.ok(got.some((m) => m.id === 2 && Array.isArray(m.result?.tools)));
  } finally {
    for (const r of openRes) r.end();
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('memorix-mcp-wrapper forwards Mcp-Method and Mcp-Name for 2026-07-28 tools/call', async () => {
  let seenHeaders = null;
  const srv = http.createServer((req, res) => {
    seenHeaders = req.headers;
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }] } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const res = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${port}/mcp`, MEMORIX_PREFER_HTTP: '1' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let out = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')); }, 5000);
      child.stdout.on('data', (d) => {
        out += d.toString();
        if (out.includes('\n')) {
          clearTimeout(timer);
          child.kill();
          resolve(JSON.parse(out.trim()));
        }
      });
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'memorix_project_context',
          arguments: { task: 'test' },
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }
        }
      }) + '\n');
    });
    assert.equal(res.id, 21);
    assert.equal(seenHeaders['mcp-protocol-version'], '2026-07-28');
    assert.equal(seenHeaders['mcp-method'], 'tools/call');
    assert.equal(seenHeaders['mcp-name'], 'memorix_project_context');
  } finally {
    srv.close();
  }
});

test('memorix-mcp-wrapper auto-reinits on 404/-32001, never emits id:null, and drops notification errors', async () => {
  let activeSid = '';
  let initCalls = 0;
  let initializedCalls = 0;
  let expiredOnce = false;
  let forceNonRetriableNullId = false;

  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      const reqSid = req.headers['mcp-session-id'] || '';
      if (msg.method === 'initialize') {
        initCalls += 1;
        activeSid = `sid-${initCalls}`;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': activeSid });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        initializedCalls += 1;
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'notifications/ping' && msg.id === undefined) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Ping notice' } }));
        return;
      }
      if (msg.method === 'tools/call' && msg.params?.name === 'trigger_404' && !expiredOnce) {
        expiredOnce = true;
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } }));
        return;
      }
      if (msg.method === 'tools/call' && msg.params?.name === 'trigger_32001' && reqSid === 'sid-2') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session expired' } }));
        return;
      }
      if (msg.method === 'tools/call' && msg.params?.name === 'null_id_err') {
        forceNonRetriableNullId = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32602, message: 'Invalid params' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': activeSid });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sid: reqSid } }));
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const outLines = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${port}/mcp`, MEMORIX_PREFER_HTTP: '1' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const parsed = [];
      let stage = 0;
      const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout: ${parsed.length}`)); }, 6000);
      child.stdout.on('data', (d) => {
        try {
          buf += d.toString();
          const parts = buf.split(/\r?\n/);
          buf = parts.pop() || '';
          for (const l of parts) {
            if (l.trim()) parsed.push(JSON.parse(l));
          }
          if (stage === 0 && parsed.some((m) => m.id === 1)) {
            stage = 1;
            // Notification error -> 0 stdout lines
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/ping' }) + '\n');
            // 404 -> triggers auto-reinit sid-2 and succeeds
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trigger_404' } }) + '\n');
          } else if (stage === 1 && parsed.some((m) => m.id === 2)) {
            stage = 2;
            // -32001 on sid-2 -> triggers auto-reinit sid-3 and succeeds
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'trigger_32001' } }) + '\n');
          } else if (stage === 2 && parsed.some((m) => m.id === 3)) {
            stage = 3;
            // Non-retriable error with id:null -> remapped to id:4
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'null_id_err' } }) + '\n');
          }
          if (parsed.length >= 4) {
            clearTimeout(timer);
            child.kill();
            resolve(parsed);
          }
        } catch (err) {
          clearTimeout(timer);
          child.kill();
          reject(err);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    });

    assert.equal(initCalls, 3);
    assert.equal(initializedCalls, 3);
    assert.ok(forceNonRetriableNullId);
    assert.ok(outLines.every((l) => l.id !== null && l.id !== undefined), 'stdout must never contain id:null');
    assert.equal(outLines.find((l) => l.id === 2)?.result?.sid, 'sid-2');
    assert.equal(outLines.find((l) => l.id === 3)?.result?.sid, 'sid-3');
    assert.equal(outLines.find((l) => l.id === 4)?.error?.code, -32602);
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('memorix-mcp-wrapper retries transient 503 and timeout with clean JSON-RPC error fallback', async () => {
  let calls503 = 0;
  let callsTimeout = 0;
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'transient/503') {
        calls503 += 1;
        if (calls503 === 1) {
          res.writeHead(503);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { recovered: true } }));
        return;
      }
      if (msg.method === 'slow/timeout') {
        callsTimeout += 1;
        // Intentionally never respond within 500ms
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const outLines = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({
          MEMORIX_HTTP_URL: `http://127.0.0.1:${port}/mcp`,
          MEMORIX_PREFER_HTTP: '1',
          MEMORIX_HTTP_TIMEOUT_MS: '500',
          MEMORIX_HTTP_MAX_RETRIES: '1'
        }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const lines = [];
      const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout: ${lines.length}`)); }, 6000);
      child.stdout.on('data', (d) => {
        try {
          buf += d.toString();
          const parts = buf.split(/\r?\n/);
          buf = parts.pop() || '';
          for (const l of parts) {
            if (l.trim()) lines.push(JSON.parse(l));
          }
          if (lines.length >= 2) {
            clearTimeout(timer);
            child.kill();
            resolve(lines);
          }
        } catch (err) {
          clearTimeout(timer);
          child.kill();
          reject(err);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'transient/503' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'slow/timeout' }) + '\n');
    });

    const r503 = outLines.find((l) => l.id === 10);
    const rTimeout = outLines.find((l) => l.id === 11);
    assert.equal(r503?.result?.recovered, true);
    assert.equal(calls503, 2);
    assert.equal(callsTimeout, 1);
    assert.match(rTimeout?.error?.message || '', /timeout/i);
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('memorix-mcp-wrapper handles HTTP 200 SSE -32001 reinit and SSE JSON-RPC batch arrays', async () => {
  let initCalls = 0;
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      const reqSid = req.headers['mcp-session-id'] || '';
      if (msg.method === 'initialize') {
        initCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': `sse-sid-${initCalls}` });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'tools/call' && msg.params?.name === 'sse_200_expired' && reqSid === 'sse-sid-1') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session expired' } })}\n\n`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify([{ jsonrpc: '2.0', id: msg.id, result: { sid: reqSid, batchOk: true } }])}\n\n`);
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const outLines = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${port}/mcp`, MEMORIX_PREFER_HTTP: '1' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const lines = [];
      let sentCall = false;
      const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout: ${lines.length}`)); }, 6000);
      child.stdout.on('data', (d) => {
        try {
          buf += d.toString();
          const parts = buf.split(/\r?\n/);
          buf = parts.pop() || '';
          for (const l of parts) {
            if (l.trim()) lines.push(JSON.parse(l));
          }
          if (!sentCall && lines.some((m) => m.id === 1)) {
            sentCall = true;
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'sse_200_expired' } }) + '\n');
          }
          if (lines.length >= 2) {
            clearTimeout(timer);
            child.kill();
            resolve(lines);
          }
        } catch (err) {
          clearTimeout(timer);
          child.kill();
          reject(err);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    });

    assert.equal(initCalls, 2);
    const batchItem = outLines.find((m) => m.id === 20);
    assert.equal(batchItem?.result?.sid, 'sse-sid-2');
    assert.equal(batchItem?.result?.batchOk, true);
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('memorix-mcp-wrapper emits -32000 error when 404 SSE reinit fails instead of hanging', async () => {
  let initCalls = 0;
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        initCalls += 1;
        if (initCalls === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sid-ok' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
        } else {
          res.writeHead(500);
          res.end('init failed');
        }
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"Session not found"}}\n\n');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const outLines = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_MAX_RETRIES: '0' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const lines = [];
      let sent = false;
      const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout: ${lines.length}`)); }, 5000);
      child.stdout.on('data', (d) => {
        try {
          buf += d.toString();
          const parts = buf.split(/\r?\n/);
          buf = parts.pop() || '';
          for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
          if (!sent && lines.some((m) => m.id === 1)) {
            sent = true;
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 30, method: 'tools/list' }) + '\n');
          }
          if (lines.some((m) => m.id === 30)) {
            clearTimeout(timer);
            child.kill();
            resolve(lines);
          }
        } catch (err) {
          clearTimeout(timer);
          child.kill();
          reject(err);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    const errResp = outLines.find((m) => m.id === 30);
    assert.equal(errResp?.error?.code, -32000);
    assert.equal(initCalls, 2);
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('memorix-mcp-wrapper aborts open SSE stream cleanly on stdin close and avoids concurrent 404 reinit race', async () => {
  // 1) Open SSE stream must abort cleanly when stdin closes (wrapper exits promptly)
  let openSseRes = null;
  const sseSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      JSON.parse(raw);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sse-hang' });
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`);
      openSseRes = res;
    });
  });
  await new Promise((r) => sseSrv.listen(0, '127.0.0.1', r));
  try {
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${sseSrv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_MAX_RETRIES: '0' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      const timer = setTimeout(() => { child.kill(); reject(new Error('wrapper hung on open SSE after stdin close')); }, 5000);
      child.stdout.once('data', () => {
        child.stdin.end();
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    assert.equal(exitCode, 0);
  } finally {
    openSseRes?.destroy?.();
    sseSrv.closeAllConnections?.();
    sseSrv.close();
  }

  // 2) Concurrent 404 responses for the same expired session trigger only 1 reinit and never wipe the new session
  let initCalls = 0;
  const raceSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        initCalls += 1;
        const sid = `sid-${initCalls}`;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      const reqSid = req.headers['mcp-session-id'];
      if (reqSid === 'sid-1') {
        const delay = msg.id === 12 ? 80 : 0;
        setTimeout(() => {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Session expired' } }));
        }, delay);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': reqSid });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sid: reqSid } }));
    });
  });
  await new Promise((r) => raceSrv.listen(0, '127.0.0.1', r));
  try {
    const outLines = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${raceSrv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_MAX_RETRIES: '0' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const lines = [];
      let sent = false;
      const timer = setTimeout(() => { child.kill(); reject(new Error(`race timeout: ${JSON.stringify(lines)}`)); }, 5000);
      child.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        try {
          for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
        } catch (err) {
          clearTimeout(timer);
          try { child.kill(); } catch {}
          reject(err);
          return;
        }
        if (!sent && lines.some((m) => m.id === 1)) {
          sent = true;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/list' }) + '\n');
        }
        if (lines.some((m) => m.id === 11) && lines.some((m) => m.id === 12)) {
          clearTimeout(timer);
          child.kill();
          resolve(lines);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    assert.equal(initCalls, 2);
    assert.equal(outLines.find((m) => m.id === 11)?.result?.sid, 'sid-2');
    assert.equal(outLines.find((m) => m.id === 12)?.result?.sid, 'sid-2');
  } finally {
    raceSrv.closeAllConnections?.();
    raceSrv.close();
  }
});

test('memorix-mcp-wrapper stops SSE reinit early, times out wedged SSE headers/body, recovers empty sessionId, and skips retries on non-idempotent tools', async () => {
  // #4a: SSE initialize sends result then leaves stream open; wrapper must not wait for EOF
  let initCount = 0;
  const openSseSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        initCount += 1;
        const sid = `sse-sid-${initCount}`;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': sid });
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } })}\n\n`);
        if (initCount === 1) res.end();
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (req.headers['mcp-session-id'] === 'sse-sid-1') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Session expired' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, sid: req.headers['mcp-session-id'] } }));
    });
  });
  await new Promise((r) => openSseSrv.listen(0, '127.0.0.1', r));
  try {
    const outLines = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${openSseSrv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_TIMEOUT_MS: '5000', MEMORIX_HTTP_MAX_RETRIES: '0' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const lines = [];
      let sent = false;
      const timer = setTimeout(() => { child.kill(); reject(new Error(`early-stop timeout: ${JSON.stringify(lines)}`)); }, 3000);
      child.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        try {
          for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
        } catch (err) {
          clearTimeout(timer);
          try { child.kill(); } catch {}
          reject(err);
          return;
        }
        if (!sent && lines.some((m) => m.id === 1)) {
          sent = true;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
        }
        if (lines.some((m) => m.id === 2)) {
          clearTimeout(timer);
          child.kill();
          resolve(lines);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    assert.equal(outLines.find((m) => m.id === 2)?.result?.sid, 'sse-sid-2');
  } finally {
    openSseSrv.closeAllConnections?.();
    openSseSrv.close();
  }

  // #4b + task-7104 High #3/#4/#5:
  // - Wedged SSE tool call (headers sent, body stalls) times out cleanly
  // - Failed reinit (500 on init #2) recovers automatically on subsequent call (init #3 succeeds) instead of getting stuck with sessionId === ''
  // - Non-idempotent tools/call (memorix_store) does NOT retry on 503
  let wedgeInitCount = 0;
  let storeCalls = 0;
  const wedgeSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        wedgeInitCount += 1;
        if (wedgeInitCount === 2) {
          res.writeHead(500);
          res.end('reinit temporarily down');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': `w-${wedgeInitCount}` });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'tools/call' && msg.params?.name === 'memorix_store') {
        storeCalls += 1;
        res.writeHead(503);
        res.end();
        return;
      }
      if (msg.method === 'test/sse-stall') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': keepalive\n\n');
        return;
      }
      if (req.headers['mcp-session-id'] === 'w-1') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Session expired' } }));
        return;
      }
      if (!req.headers['mcp-session-id']) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Bad Request: No valid session ID provided' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sid: req.headers['mcp-session-id'] } }));
    });
  });
  await new Promise((r) => wedgeSrv.listen(0, '127.0.0.1', r));
  try {
    const outLines = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${wedgeSrv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_TIMEOUT_MS: '500', MEMORIX_HTTP_MAX_RETRIES: '2' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const lines = [];
      let stage = 0;
      const timer = setTimeout(() => { child.kill(); reject(new Error(`wedge timeout: ${JSON.stringify(lines)}`)); }, 6000);
      child.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        try {
          for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
        } catch (err) {
          clearTimeout(timer);
          try { child.kill(); } catch {}
          reject(err);
          return;
        }
        if (stage === 0 && lines.some((m) => m.id === 1)) {
          stage = 1;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
        } else if (stage === 1 && lines.some((m) => m.id === 2)) {
          stage = 2;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) + '\n');
        } else if (stage === 2 && lines.some((m) => m.id === 3)) {
          stage = 3;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'test/sse-stall' }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'memorix_store', arguments: {} } }) + '\n');
        }
        if (lines.some((m) => m.id === 4) && lines.some((m) => m.id === 5)) {
          clearTimeout(timer);
          child.kill();
          resolve(lines);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    assert.ok(outLines.find((m) => m.id === 2)?.error?.code);
    assert.equal(outLines.find((m) => m.id === 3)?.result?.sid, 'w-3');
    assert.match(outLines.find((m) => m.id === 4)?.error?.message || '', /timeout/i);
    assert.equal(storeCalls, 1);
  } finally {
    wedgeSrv.closeAllConnections?.();
    wedgeSrv.close();
  }
});

test('memorix-mcp-wrapper handles null/primitive/batch stdin, empty MEMORIX_HTTP_MAX_RETRIES, id:null notifications, duplicate initialized, and stale Project-Handle', async () => {
  let reqIdx = 0;
  let initializedCalls = 0;
  let resolveSecondInit = null;
  const initializedDone = new Promise((r) => { resolveSecondInit = r; });
  const seenProjectHandles = [];
  let transientCalls = 0;
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      reqIdx += 1;
      if (msg.method === 'initialize') {
        const isFirst = reqIdx === 1;
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': isFirst ? 'sid-a' : 'sid-b',
          ...(isFirst ? { 'Mcp-Project-Handle': 'stale-handle' } : {})
        });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        initializedCalls += 1;
        seenProjectHandles.push(req.headers['mcp-project-handle'] || null);
        if (initializedCalls === 1) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session expired' } }));
          return;
        }
        res.writeHead(202);
        res.end();
        if (initializedCalls >= 2) resolveSecondInit?.();
        return;
      }
      if (msg.method === 'test/transient') {
        transientCalls += 1;
        if (transientCalls === 1) {
          res.writeHead(503);
          res.end();
          return;
        }
      }
      if (msg.method === 'test/sse-null-notif') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: null, method: 'notifications/progress', params: { progress: 1 } })}\n\n`);
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { done: true } })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { method: msg.method } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  let child = null;
  let timer = null;
  try {
    child = spawn(process.execPath, [WRAPPER], {
      env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${srv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_MAX_RETRIES: '' }),
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const stdoutLines = [];
    const stdoutDone = new Promise((resolve, reject) => {
      let buf = '';
      let sentRest = false;
      child.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        try {
          for (const l of parts) if (l.trim()) stdoutLines.push(JSON.parse(l));
        } catch (err) {
          reject(err);
          return;
        }
        if (!sentRest && stdoutLines.some((m) => m.id === 1)) {
          sentRest = true;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          child.stdin.write('null\n42\n');
          child.stdin.write(JSON.stringify([{ jsonrpc: '2.0', id: 101, method: 'test/batchA' }, { jsonrpc: '2.0', id: 102, method: 'test/batchB' }]) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 103, method: 'test/transient' }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 104, method: 'test/sse-null-notif' }) + '\n');
        }
        if (stdoutLines.some((m) => m.id === 101) && stdoutLines.some((m) => m.id === 102) && stdoutLines.some((m) => m.id === 103) && stdoutLines.some((m) => m.id === 104)) {
          resolve(stdoutLines);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`edge timeout: ${JSON.stringify(stdoutLines)}`)), 6000);
    });
    const [outLines] = await Promise.race([
      Promise.all([stdoutDone, initializedDone]),
      timeoutPromise
    ]);

    assert.equal(outLines.find((m) => m.id === 101)?.result?.method, 'test/batchA');
    assert.equal(outLines.find((m) => m.id === 102)?.result?.method, 'test/batchB');
    assert.equal(outLines.find((m) => m.id === 103)?.result?.method, 'test/transient');
    assert.equal(transientCalls, 2);
    const notif = outLines.find((m) => m.method === 'notifications/progress');
    assert.ok(notif && !('id' in notif), JSON.stringify(notif));
    assert.equal(initializedCalls, 2);
    assert.deepEqual(seenProjectHandles, ['stale-handle', null]);
  } finally {
    clearTimeout(timer);
    try { child?.kill(); } catch {}
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('memorix-mcp-wrapper works cleanly with stateless Streamable HTTP MCP servers (no Mcp-Session-Id)', async () => {
  let initCalls = 0;
  const statelessSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        initCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { statelessOk: true, method: msg.method } }));
    });
  });
  await new Promise((r) => statelessSrv.listen(0, '127.0.0.1', r));
  let child = null;
  let timer = null;
  try {
    child = spawn(process.execPath, [WRAPPER], {
      env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${statelessSrv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_MAX_RETRIES: '0' }),
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const outLines = await new Promise((resolve, reject) => {
      let buf = '';
      const lines = [];
      let sentRest = false;
      timer = setTimeout(() => reject(new Error(`stateless timeout: ${JSON.stringify(lines)}`)), 5000);
      child.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        try {
          for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
        } catch (err) {
          reject(err);
          return;
        }
        if (!sentRest && lines.some((m) => m.id === 1)) {
          sentRest = true;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
        }
        if (lines.some((m) => m.id === 2)) resolve(lines);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    assert.equal(initCalls, 1);
    assert.equal(outLines.find((m) => m.id === 2)?.result?.statelessOk, true);
  } finally {
    clearTimeout(timer);
    try { child?.kill(); } catch {}
    statelessSrv.closeAllConnections?.();
    statelessSrv.close();
  }
});

test('memorix-mcp-wrapper stops open SSE initialize early without 30s deadlock and keeps needsReinit=true when reinit gets JSON-RPC error', async () => {
  // #3: Initial open SSE stream on initialize must release initGate immediately
  const sseInitSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sse-open-1' });
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } })}\n\n`);
        // Deliberately leave SSE stream open
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { toolsOk: true } }));
    });
  });
  await new Promise((r) => sseInitSrv.listen(0, '127.0.0.1', r));
  let child1 = null;
  let timer1 = null;
  try {
    child1 = spawn(process.execPath, [WRAPPER], {
      env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${sseInitSrv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_TIMEOUT_MS: '5000', MEMORIX_HTTP_MAX_RETRIES: '0' }),
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const out = await new Promise((resolve, reject) => {
      let buf = '';
      const lines = [];
      let sentTools = false;
      timer1 = setTimeout(() => reject(new Error(`open SSE init deadlock: ${JSON.stringify(lines)}`)), 2500);
      child1.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        try {
          for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
        } catch (err) {
          reject(err);
          return;
        }
        if (!sentTools && lines.some((m) => m.id === 1)) {
          sentTools = true;
          child1.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          child1.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
        }
        if (lines.some((m) => m.id === 2)) resolve(lines);
      });
      child1.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    assert.equal(out.find((m) => m.id === 2)?.result?.toolsOk, true);
  } finally {
    clearTimeout(timer1);
    try { child1?.kill(); } catch {}
    sseInitSrv.closeAllConnections?.();
    sseInitSrv.close();
  }

  // #4: reinitializeSession receiving HTTP 200 + JSON-RPC error must fail and NOT send notifications/initialized
  let initAttempt = 0;
  let initializedAfterBadReinit = 0;
  const badReinitSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        initAttempt += 1;
        if (initAttempt === 2) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'starting up' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': `br-${initAttempt}` });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        if (initAttempt === 2) initializedAfterBadReinit += 1;
        res.writeHead(202);
        res.end();
        return;
      }
      if (req.headers['mcp-session-id'] === 'br-1') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Session expired' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sid: req.headers['mcp-session-id'] } }));
    });
  });
  await new Promise((r) => badReinitSrv.listen(0, '127.0.0.1', r));
  let child2 = null;
  let timer2 = null;
  try {
    child2 = spawn(process.execPath, [WRAPPER], {
      env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${badReinitSrv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_MAX_RETRIES: '0' }),
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const out = await new Promise((resolve, reject) => {
      let buf = '';
      const lines = [];
      let stage = 0;
      timer2 = setTimeout(() => reject(new Error(`bad reinit timeout: ${JSON.stringify(lines)}`)), 5000);
      child2.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        try {
          for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
        } catch (err) {
          reject(err);
          return;
        }
        if (stage === 0 && lines.some((m) => m.id === 1)) {
          stage = 1;
          child2.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          child2.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
        } else if (stage === 1 && lines.some((m) => m.id === 2)) {
          stage = 2;
          child2.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) + '\n');
        }
        if (lines.some((m) => m.id === 3)) resolve(lines);
      });
      child2.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    assert.equal(initializedAfterBadReinit, 0, 'Must NOT send notifications/initialized after failed JSON-RPC reinit');
    assert.ok(out.find((m) => m.id === 2)?.error);
    assert.equal(out.find((m) => m.id === 3)?.result?.sid, 'br-3');
  } finally {
    clearTimeout(timer2);
    try { child2?.kill(); } catch {}
    badReinitSrv.closeAllConnections?.();
    badReinitSrv.close();
  }
});

test('memorix-mcp-wrapper serializes stalled concurrent reinit, stops SSE id:null early, and errors on empty HTTP 200 SSE', async () => {
  // 1) Stalled reinit #1 holds reinitPromise while req B hits 404 on sid-1; req B must await notifications/initialized and send negotiatedProtocol + sid-2
  let initCalls = 0;
  let initializedFinished = false;
  let reqBSawProto = '';
  let reqBSawAfterInit = false;
  const raceSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      const reqSid = req.headers['mcp-session-id'] || '';
      if (msg.method === 'initialize') {
        initCalls += 1;
        const delay = initCalls === 2 ? 80 : 0;
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': `r-sid-${initCalls}` });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25' } }));
        }, delay);
        return;
      }
      if (msg.method === 'notifications/initialized') {
        setTimeout(() => {
          if (reqSid === 'r-sid-2') initializedFinished = true;
          res.writeHead(202);
          res.end();
        }, 40);
        return;
      }
      if (reqSid === 'r-sid-1') {
        const delay = msg.id === 12 ? 30 : 0;
        setTimeout(() => {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Session expired' } }));
        }, delay);
        return;
      }
      if (msg.id === 12) {
        reqBSawProto = req.headers['mcp-protocol-version'] || '';
        reqBSawAfterInit = initializedFinished;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sid: reqSid } }));
    });
  });
  await new Promise((r) => raceSrv.listen(0, '127.0.0.1', r));
  try {
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${raceSrv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_MAX_RETRIES: '0' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const lines = [];
      let sentCalls = false;
      const timer = setTimeout(() => { child.kill(); reject(new Error(`race timeout: ${JSON.stringify(lines)}`)); }, 6000);
      child.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
        if (!sentCalls && lines.some((m) => m.id === 1)) {
          sentCalls = true;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/list' }) + '\n');
        }
        if (lines.some((m) => m.id === 11) && lines.some((m) => m.id === 12)) {
          clearTimeout(timer);
          child.kill();
          resolve(lines);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    assert.equal(initCalls, 2);
    assert.equal(reqBSawAfterInit, true);
    assert.equal(reqBSawProto, '2025-11-25');
    assert.equal(out.find((m) => m.id === 12)?.result?.sid, 'r-sid-2');
  } finally {
    raceSrv.closeAllConnections?.();
    raceSrv.close();
  }

  // 2) Open SSE emitting id:null error stops early without duplicate timeout response, and empty 200 SSE emits -32000 error
  const openRefs = new Set();
  const sseEdgeSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'test/sse-null-open') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32602, message: 'Bad params' } })}\n\n`);
        openRefs.add(res);
        req.on('close', () => openRefs.delete(res));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end();
    });
  });
  await new Promise((r) => sseEdgeSrv.listen(0, '127.0.0.1', r));
  try {
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${sseEdgeSrv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_TIMEOUT_MS: '500', MEMORIX_HTTP_MAX_RETRIES: '0' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const lines = [];
      const timer = setTimeout(() => { child.kill(); reject(new Error(`sse-edge timeout: ${JSON.stringify(lines)}`)); }, 5000);
      child.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
        if (lines.some((m) => m.id === 21) && lines.some((m) => m.id === 22)) {
          setTimeout(() => {
            clearTimeout(timer);
            child.kill();
            resolve(lines);
          }, 700);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'test/sse-null-open' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'test/empty-sse' }) + '\n');
    });
    const r21 = out.filter((m) => m.id === 21);
    assert.equal(r21.length, 1, `id:null SSE error must not emit duplicate timeout response: ${JSON.stringify(r21)}`);
    assert.equal(r21[0]?.error?.code, -32602);
    const r22 = out.find((m) => m.id === 22);
    assert.equal(r22?.error?.code, -32000);
    assert.match(r22?.error?.message || '', /Incomplete SSE response/i);
  } finally {
    for (const r of openRefs) r.end();
    sseEdgeSrv.closeAllConnections?.();
    sseEdgeSrv.close();
  }

  // 3) SSE closing after notification without response, empty HTTP 200/202 for request id, and stale sid-1 response after reinit
  const emptySrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'test/sse-notif-eof') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`);
        res.end();
        return;
      }
      if (msg.method === 'test/empty-200') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end();
        return;
      }
      if (msg.method === 'test/empty-202') {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));
    });
  });
  await new Promise((r) => emptySrv.listen(0, '127.0.0.1', r));
  try {
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${emptySrv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_MAX_RETRIES: '0' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const lines = [];
      const timer = setTimeout(() => { child.kill(); reject(new Error(`emptySrv timeout: ${JSON.stringify(lines)}`)); }, 5000);
      child.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
        if (lines.some((m) => m.id === 31) && lines.some((m) => m.id === 32) && lines.some((m) => m.id === 33)) {
          clearTimeout(timer);
          child.kill();
          resolve(lines);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 31, method: 'test/sse-notif-eof' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 32, method: 'test/empty-200' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 33, method: 'test/empty-202' }) + '\n');
    });
    assert.equal(out.find((m) => m.id === 31)?.error?.code, -32000);
    assert.equal(out.find((m) => m.id === 32)?.error?.code, -32000);
    assert.equal(out.find((m) => m.id === 33)?.error?.code, -32000);
  } finally {
    emptySrv.closeAllConnections?.();
    emptySrv.close();
  }

  // 4) Non-JSON-RPC JSON payloads (null, [], string, notification-only batch, {message}, {ok:true} init)
  let initPass4 = 0;
  const badJsonSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        initPass4 += 1;
        if (initPass4 === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'fake-sid-1' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'real-sid-2' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'test/null') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('null'); return; }
      if (msg.method === 'test/empty-arr') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('[]'); return; }
      if (msg.method === 'test/str') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('"Internal Server Error"'); return; }
      if (msg.method === 'test/notif-batch') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([{ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } }]));
        return;
      }
      if (msg.method === 'test/http500-msg') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Unauthorized' }));
        return;
      }
      if (msg.method === 'test/http200-detail') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Bad Gateway' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sid: req.headers['mcp-session-id'] } }));
    });
  });
  await new Promise((r) => badJsonSrv.listen(0, '127.0.0.1', r));
  try {
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${badJsonSrv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_MAX_RETRIES: '0' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const lines = [];
      const timer = setTimeout(() => { child.kill(); reject(new Error(`badJson timeout: ${JSON.stringify(lines)}`)); }, 5000);
      child.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
        if (lines.some((m) => m.id === 41) && [42, 43, 44, 45, 46, 47, 48].every((id) => lines.some((m) => m.id === id))) {
          clearTimeout(timer);
          child.kill();
          resolve(lines);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 41, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/list' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 43, method: 'test/null' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 44, method: 'test/empty-arr' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 45, method: 'test/str' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 46, method: 'test/notif-batch' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 47, method: 'test/http500-msg' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 48, method: 'test/http200-detail' }) + '\n');
    });
    assert.equal(out.find((m) => m.id === 41)?.error?.code, -32000);
    assert.equal(initPass4, 2, 'Failed {ok:true} initialize must keep needsReinit=true so next call re-initializes');
    assert.equal(out.find((m) => m.id === 42)?.result?.sid, 'real-sid-2');
    for (const id of [43, 44, 45, 46, 47, 48]) {
      const r = out.find((m) => m.id === id);
      assert.equal(r?.error?.code, -32000, `Expected -32000 JSON-RPC error for id=${id}, got: ${JSON.stringify(r)}`);
      assert.equal(r?.message, undefined);
      assert.equal(r?.detail, undefined);
    }
  } finally {
    badJsonSrv.closeAllConnections?.();
    badJsonSrv.close();
  }

  // 5) Confirm Pass A2:
  // - MCP-Protocol-Version immediately after first initialize (JSON & SSE) uses server version, not mutated client version
  // - Strict JSON-RPC 2.0 validation rejects {method,detail}, {error:{type}}, {result:"Service Unavailable"}
  // - reinitializeSession SSE stops early on id:null error on open stream (< 500ms)
  // - Write tools (memorix_transfer, memorix_rules_sync, memorix_session_start) never retry on 503; read tool (memorix_search) retries
  for (const initTransport of ['json', 'sse']) {
    let seenProtoAfterInit = null;
    const protoSrv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') {
          if (initTransport === 'sse') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'p-sse' });
            res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25' } })}\n\n`);
            res.end();
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'p-json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25' } }));
          }
          return;
        }
        if (msg.method === 'tools/list') {
          seenProtoAfterInit = req.headers['mcp-protocol-version'] || null;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }));
          return;
        }
        res.writeHead(202);
        res.end();
      });
    });
    await new Promise((r) => protoSrv.listen(0, '127.0.0.1', r));
    try {
      const out = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [WRAPPER], {
          env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${protoSrv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_MAX_RETRIES: '0' }),
          stdio: ['pipe', 'pipe', 'pipe']
        });
        let buf = '';
        const lines = [];
        let sent = false;
        const timer = setTimeout(() => { child.kill(); reject(new Error(`protoSrv(${initTransport}) timeout`)); }, 4000);
        child.stdout.on('data', (d) => {
          buf += d.toString();
          const parts = buf.split(/\r?\n/);
          buf = parts.pop() || '';
          for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
          if (!sent && lines.some((m) => m.id === 1)) {
            sent = true;
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
          }
          if (lines.some((m) => m.id === 2)) {
            clearTimeout(timer);
            child.kill();
            resolve(lines);
          }
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
      });
      assert.equal(out.find((m) => m.id === 1)?.result?.protocolVersion, '2025-03-26');
      assert.equal(seenProtoAfterInit, '2025-11-25', `Expected server negotiatedProtocol 2025-11-25 for ${initTransport}`);
    } finally {
      protoSrv.closeAllConnections?.();
      protoSrv.close();
    }
  }

  let reinitCount5 = 0;
  const toolAttempts = new Map();
  const openReinitRefs = new Set();
  const strictSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        reinitCount5 += 1;
        if (reinitCount5 === 2) {
          // Open SSE stream returning id:null JSON-RPC error without closing
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'reinit err' } })}\n\n`);
          openReinitRefs.add(res);
          req.on('close', () => openReinitRefs.delete(res));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': `s5-${reinitCount5}` });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
        return;
      }
      if (msg.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
      if (msg.method === 'test/bad-method-obj') { res.writeHead(405, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ method: 'POST', detail: 'Method Not Allowed' })); return; }
      if (msg.method === 'test/bad-error-shape') { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { type: 'gateway_error' } })); return; }
      if (msg.method === 'test/missing-jsonrpc') { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ result: 'Service Unavailable' })); return; }
      if (msg.method === 'test/trigger-reinit') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'expired' } }));
        return;
      }
      if (msg.method === 'tools/call') {
        const name = msg.params?.name;
        const count = (toolAttempts.get(name) || 0) + 1;
        toolAttempts.set(name, count);
        if (name === 'memorix_search' && count === 1) {
          res.writeHead(503);
          res.end();
          return;
        }
        if (name === 'memorix_transfer' || name === 'memorix_rules_sync' || name === 'memorix_session_start') {
          res.writeHead(503);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, count } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));
    });
  });
  await new Promise((r) => strictSrv.listen(0, '127.0.0.1', r));
  try {
    const t0 = Date.now();
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${strictSrv.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_TIMEOUT_MS: '5000', MEMORIX_HTTP_MAX_RETRIES: '1' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const lines = [];
      let sent = false;
      const timer = setTimeout(() => { child.kill(); reject(new Error(`strictSrv timeout: ${JSON.stringify(lines)}`)); }, 4000);
      child.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
        if (!sent && lines.some((m) => m.id === 50)) {
          sent = true;
          for (const reqMsg of [
            { jsonrpc: '2.0', id: 51, method: 'test/bad-method-obj' },
            { jsonrpc: '2.0', id: 52, method: 'test/bad-error-shape' },
            { jsonrpc: '2.0', id: 53, method: 'test/missing-jsonrpc' },
            { jsonrpc: '2.0', id: 54, method: 'tools/call', params: { name: 'memorix_transfer', arguments: {} } },
            { jsonrpc: '2.0', id: 55, method: 'tools/call', params: { name: 'memorix_rules_sync', arguments: {} } },
            { jsonrpc: '2.0', id: 56, method: 'tools/call', params: { name: 'memorix_session_start', arguments: {} } },
            { jsonrpc: '2.0', id: 57, method: 'tools/call', params: { name: 'memorix_search', arguments: {} } },
            { jsonrpc: '2.0', id: 58, method: 'test/trigger-reinit' }
          ]) {
            child.stdin.write(JSON.stringify(reqMsg) + '\n');
          }
        }
        if ([51, 52, 53, 54, 55, 56, 57, 58].every((id) => lines.some((m) => m.id === id))) {
          clearTimeout(timer);
          child.kill();
          resolve(lines);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 50, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    assert.ok(Date.now() - t0 < 3500, 'Open SSE id:null during reinitializeSession must stop early without 5s timeout');
    for (const id of [51, 52, 53]) {
      const r = out.find((m) => m.id === id);
      assert.equal(r?.error?.code, -32000, `Expected strict -32000 error for id=${id}: ${JSON.stringify(r)}`);
      assert.equal(r?.method, undefined);
      assert.equal(r?.result, undefined);
    }
    assert.equal(toolAttempts.get('memorix_transfer'), 1);
    assert.equal(toolAttempts.get('memorix_rules_sync'), 1);
    assert.equal(toolAttempts.get('memorix_session_start'), 1);
    assert.equal(toolAttempts.get('memorix_search'), 2);
    assert.equal(out.find((m) => m.id === 57)?.result?.ok, true);
    assert.equal(out.find((m) => m.id === 58)?.error?.code, -32001);
  } finally {
    for (const r of openReinitRefs) r.end();
    strictSrv.closeAllConnections?.();
    strictSrv.close();
  }

  // 6) Confirm Pass A3:
  // - Client JSON-RPC response (id present, no method) getting HTTP 202 emits 0 stdout lines (no fake -32000 error)
  // - Long-lived subscriptions/listen SSE stream stays alive past MEMORIX_HTTP_TIMEOUT_MS once notifications flow
  // - reinitializeSession SSE ignores non-JSON-RPC {result:"warmup"} events until real JSON-RPC 2.0 initialize arrives
  let initPass6 = 0;
  let sawClientResp202 = false;
  const openSubRefs = new Set();
  const srv6 = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        initPass6 += 1;
        if (initPass6 === 2) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 's6-2' });
          res.write(`data: ${JSON.stringify({ result: 'warmup' })}\n\n`);
          res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } })}\n\n`);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': `s6-${initPass6}` });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
        return;
      }
      if (msg.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
      if (!msg.method && msg.id === 'srv-1' && msg.result) {
        sawClientResp202 = true;
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'subscriptions/listen') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tick', params: { n: 1 } })}\n\n`);
        openSubRefs.add(res);
        setTimeout(() => {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tick', params: { n: 2 } })}\n\n`);
            res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { done: true } })}\n\n`);
          }
        }, 750);
        req.on('close', () => openSubRefs.delete(res));
        return;
      }
      if (msg.method === 'test/reinit-s6') {
        if (req.headers['mcp-session-id'] === 's6-1') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'expired' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sid: req.headers['mcp-session-id'] } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));
    });
  });
  await new Promise((r) => srv6.listen(0, '127.0.0.1', r));
  try {
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${srv6.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_TIMEOUT_MS: '500', MEMORIX_HTTP_MAX_RETRIES: '0' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const lines = [];
      let stage = 0;
      const timer = setTimeout(() => { child.kill(); reject(new Error(`srv6 timeout: ${JSON.stringify(lines)}`)); }, 6000);
      child.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
        if (stage === 0 && lines.some((m) => m.id === 60)) {
          stage = 1;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 'srv-1', result: { roots: [] } }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 61, method: 'subscriptions/listen' }) + '\n');
        } else if (stage === 1 && lines.some((m) => m.id === 61)) {
          stage = 2;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 62, method: 'test/reinit-s6' }) + '\n');
        }
        if (lines.some((m) => m.id === 62)) {
          clearTimeout(timer);
          child.kill();
          resolve(lines);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 60, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    assert.equal(sawClientResp202, true);
    assert.equal(out.some((m) => m.id === 'srv-1'), false, 'Client response getting HTTP 202 must not emit stdout line');
    assert.equal(out.filter((m) => m.method === 'notifications/tick').length, 2);
    assert.equal(out.find((m) => m.id === 61)?.result?.done, true);
    assert.equal(out.find((m) => m.id === 62)?.result?.sid, 's6-2');
  } finally {
    for (const r of openSubRefs) r.end();
    srv6.closeAllConnections?.();
    srv6.close();
  }

  // 7) Confirm Pass A4: concurrent waiter on failed reinitPromise must NOT trigger a duplicate reinitializeSession
  let initPass7 = 0;
  let allowInit7 = true;
  const srv7 = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        initPass7 += 1;
        if (initPass7 === 2 && !allowInit7) {
          setTimeout(() => {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'reinit down' } }));
          }, 150);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': `s7-${initPass7}` });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
        return;
      }
      if (msg.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
      if (req.headers['mcp-session-id'] === 's7-1') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'expired' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sid: req.headers['mcp-session-id'] } }));
    });
  });
  await new Promise((r) => srv7.listen(0, '127.0.0.1', r));
  try {
    let initCountAfterFail = 0;
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({ MEMORIX_HTTP_URL: `http://127.0.0.1:${srv7.address().port}/mcp`, MEMORIX_PREFER_HTTP: '1', MEMORIX_HTTP_TIMEOUT_MS: '1500', MEMORIX_HTTP_MAX_RETRIES: '0' }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const lines = [];
      let stage = 0;
      const timer = setTimeout(() => { child.kill(); reject(new Error(`srv7 timeout: ${JSON.stringify(lines)}`)); }, 6000);
      child.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
        if (stage === 0 && lines.some((m) => m.id === 70)) {
          stage = 1;
          allowInit7 = false;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 71, method: 'tools/call', params: { name: 'a' } }) + '\n');
          setTimeout(() => {
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 72, method: 'tools/call', params: { name: 'b' } }) + '\n');
          }, 30);
        } else if (stage === 1 && lines.some((m) => m.id === 71) && lines.some((m) => m.id === 72)) {
          stage = 2;
          initCountAfterFail = initPass7;
          allowInit7 = true;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 73, method: 'tools/call', params: { name: 'c' } }) + '\n');
        }
        if (lines.some((m) => m.id === 73)) {
          clearTimeout(timer);
          child.kill();
          resolve(lines);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 70, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    assert.equal(initCountAfterFail, 2, 'Concurrent waiter must share failed reinitPromise instead of launching duplicate initialize');
    assert.equal(out.find((m) => m.id === 71)?.error?.code, -32001);
    assert.equal(out.find((m) => m.id === 72)?.error?.code, -32000);
    assert.equal(out.find((m) => m.id === 73)?.result?.sid, 's7-3');
    assert.equal(initPass7, 3);
  } finally {
    srv7.closeAllConnections?.();
    srv7.close();
  }
});

test('memorix-mcp-wrapper applies separate MEMORIX_HTTP_WRITE_TIMEOUT_MS (with upper bound) for non-idempotent writes and preserves 60s default on invalid MEMORIX_HTTP_TIMEOUT_MS', async () => {
  const pendingTimers = new Set();
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sid-wt' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
        return;
      }
      if (msg.method === 'tools/call') {
        // id=2 (read): 750ms > 500ms read timeout -> times out at 500ms
        // id=3 (write ok): 750ms < 1200ms write timeout -> succeeds
        // id=4 (write slow): 1700ms > 1200ms write timeout -> times out at 1200ms
        const delayMs = Number(msg.params?.arguments?.delayMs || 750);
        const t = setTimeout(() => {
          pendingTimers.delete(t);
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, tool: msg.params?.name } }));
        }, delayMs);
        pendingTimers.add(t);
        return;
      }
      res.writeHead(202).end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WRAPPER], {
        env: cleanWrapperEnv({
          MEMORIX_HTTP_URL: `http://127.0.0.1:${srv.address().port}/mcp`,
          MEMORIX_PREFER_HTTP: '1',
          MEMORIX_HTTP_TIMEOUT_MS: '500',
          MEMORIX_HTTP_WRITE_TIMEOUT_MS: '1200',
          MEMORIX_HTTP_MAX_RETRIES: '0'
        }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      const lines = [];
      let stage = 0;
      const timer = setTimeout(() => { child.kill(); reject(new Error(`write-timeout test hung: ${JSON.stringify(lines)}`)); }, 6000);
      child.stdout.on('data', (d) => {
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() || '';
        for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
        if (stage === 0 && lines.some((m) => m.id === 1)) {
          stage = 1;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memorix_search', arguments: { query: 'slow', delayMs: 750 } } }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memorix_store', arguments: { title: 'ok write', delayMs: 750 } } }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'memorix_store', arguments: { title: 'too slow write', delayMs: 1700 } } }) + '\n');
        }
        if (lines.some((m) => m.id === 2) && lines.some((m) => m.id === 3) && lines.some((m) => m.id === 4)) {
          clearTimeout(timer);
          child.kill();
          resolve(lines);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    const readResp = out.find((m) => m.id === 2);
    const writeOkResp = out.find((m) => m.id === 3);
    const writeSlowResp = out.find((m) => m.id === 4);
    assert.match(readResp?.error?.message || '', /Request timeout after 500ms/);
    assert.equal(writeOkResp?.result?.ok, true, `Write tool should succeed within 1200ms write timeout, got: ${JSON.stringify(writeOkResp)}`);
    assert.equal(writeOkResp?.result?.tool, 'memorix_store');
    assert.match(writeSlowResp?.error?.message || '', /Request timeout after 1200ms/, 'Write tool exceeding MEMORIX_HTTP_WRITE_TIMEOUT_MS must abort at write timeout');

    // Invalid MEMORIX_HTTP_TIMEOUT_MS (0 / NaN) must keep default 60s write timeout (verified via valid base check)
    const wrapperSrc = fs.readFileSync(WRAPPER, 'utf8');
    assert.match(wrapperSrc, /const hasExplicitBase = Number\.isFinite\(rawBase\) && rawBase > 0;/);
  } finally {
    for (const t of pendingTimers) clearTimeout(t);
    pendingTimers.clear();
    srv.closeAllConnections?.();
    srv.close();
  }
});
