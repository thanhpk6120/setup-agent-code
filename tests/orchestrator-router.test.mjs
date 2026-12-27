import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import * as U from '../core/lib/util.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(ROOT, 'templates', 'hooks', 'claude', 'orchestrator-router.mjs');

let server;
let requests = [];
let baseUrl;

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      const state = String(parsed?.state || '');
      requests.push({ url: req.url, auth: req.headers.authorization, body: parsed });
      if (state.includes('HANG')) return;
      if (state.includes('HTTP500')) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('upstream exploded');
        return;
      }
      if (state.includes('BADJSON')) {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>not json</html>');
        return;
      }
      if (state.includes('UNEXPECTED')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ answers: { other: { noul: 0.5 } } }));
        return;
      }
      if (state.includes('MIDSCORE')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: 'jev-test', answers: { delegate: { type: 'noul', noul: 0.49 } } }));
        return;
      }
      const score = state.includes('COMPLEX') ? 0.92 : 0.05;
      const answers = state.includes('STRSCORE')
        ? { delegate: { type: 'noul', value: '0.88' } }
        : { delegate: { type: 'noul', noul: score } };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'jev-test', answers }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/v1/systemone`;
});

after(() => {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
});

function runHook(payload, extraEnv = {}, setup) {
  return new Promise((resolve) => {
    const tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-router-test-'));
    const env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: tmpConfig,
      ORCHESTRATOR_CACHE_DIR: path.join(tmpConfig, 'cache'),
      ORCHESTRATOR_ROUTER_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: 'test-token',
      ORCHESTRATOR_WORKER: '0',
      REVIEW_GATE_READONLY: '0',
      REVIEW_GATE_SKIP: '0',
      ORCHESTRATOR_ROUTER_DISABLED: '0',
      ...extraEnv
    };
    for (const [key, value] of Object.entries(env)) {
      if (value === null) delete env[key];
    }
    if (setup) setup(tmpConfig);
    const child = spawn(process.execPath, [HOOK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => {
      let log = '';
      try { log = fs.readFileSync(path.join(tmpConfig, 'cache', 'orchestrator-router.log'), 'utf8'); } catch { /* no log */ }
      U.trash(tmpConfig);
      resolve({ code, stdout, stderr, log });
    });
    child.stdin.end(JSON.stringify({ prompt: payload, cwd: ROOT, session_id: 'test' }));
  });
}

test('skips greetings without calling classifier', async () => {
  const before = requests.length;
  const r = await runHook('hi');
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '');
  assert.equal(requests.length, before);
});

test('asks classifier and injects orchestrator guidance on high score', async () => {
  const before = requests.length;
  const r = await runHook('COMPLEX refactor auth middleware across 6 files and add tests');
  assert.equal(r.code, 0);
  assert.equal(requests.length, before + 1);
  const req = requests.at(-1);
  assert.equal(req.url, '/v1/systemone');
  assert.equal(req.auth, 'Bearer test-token');
  assert.equal(req.body.model, 'oc/jev-1.13-free');
  assert.equal(req.body.questions.delegate.type, 'noul');
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(out.hookSpecificOutput.additionalContext, /orchestrate_dispatch/);
});

test('stays silent on low score', async () => {
  const r = await runHook('please explain what this function does in the repo');
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '');
});

test('skips when running inside an orchestrator worker or reviewer', async () => {
  const before = requests.length;
  for (const env of [{ ORCHESTRATOR_WORKER: '1' }, { REVIEW_GATE_READONLY: '1' }, { REVIEW_GATE_SKIP: '1' }, { ORCHESTRATOR_ROUTER_DISABLED: '1' }]) {
    const r = await runHook('COMPLEX refactor auth middleware across 6 files', env);
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), '');
  }
  assert.equal(requests.length, before);
});

test('skips slash commands, system notifications and explicit orchestrator instructions', async () => {
  const before = requests.length;
  for (const prompt of [
    '/orchestrate refactor the auth middleware across six files',
    'dùng orchestrator để refactor auth middleware across six files',
    '<task-notification>\n<task-id>abc</task-id>\n</task-notification>'
  ]) {
    assert.equal((await runHook(prompt)).stdout.trim(), '');
  }
  assert.equal(requests.length, before);
  // Mentioning orchestrator as the work subject/file must still be classified.
  const r = await runHook('COMPLEX fix the tests in orchestrator.test.mjs and clean up flaky timing');
  assert.match(r.stdout, /orchestrate_dispatch/);
  assert.equal(requests.length, before + 1);
});

test('default threshold is 0.4: mid score 0.49 delegates, blank env falls back', async () => {
  const mid = await runHook('MIDSCORE refactor the auth middleware across six files');
  assert.match(mid.stdout, /orchestrate_dispatch/);
  const blank = await runHook('please explain what this function does in the repo', {
    ORCHESTRATOR_ROUTER_THRESHOLD: '',
    ORCHESTRATOR_ROUTER_TIMEOUT_MS: '',
    ORCHESTRATOR_ROUTER_MIN_CHARS: ''
  });
  assert.equal(blank.code, 0);
  assert.equal(blank.stdout.trim(), '');
  assert.match(blank.log, /"threshold":0\.4,"delegate":false,"cwd".*"prompt":"please explain/);
});

test('honors threshold override and tolerant score shape', async () => {
  const low = await runHook('please explain what this function does in the repo', { ORCHESTRATOR_ROUTER_THRESHOLD: '0.01' });
  assert.match(low.stdout, /orchestrate_dispatch/);
  const str = await runHook('STRSCORE refactor the auth middleware across six files');
  assert.match(str.stdout, /orchestrate_dispatch/);
});


test('fails open when classifier endpoint is unreachable', async () => {
  const r = await runHook('COMPLEX refactor auth middleware across 6 files', { ORCHESTRATOR_ROUTER_URL: 'http://127.0.0.1:1/v1/systemone', ORCHESTRATOR_ROUTER_TIMEOUT_MS: '500' });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '');
  assert.match(r.log, /"error":"fetch|"error":"TypeError/);
});

test('fails open on HTTP 500 and logs the status', async () => {
  const r = await runHook('HTTP500 refactor the auth middleware across six files');
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '');
  assert.match(r.log, /"status":500/);
  assert.match(r.log, /upstream exploded/);
});

test('fails open on invalid JSON response', async () => {
  const r = await runHook('BADJSON refactor the auth middleware across six files');
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '');
  assert.match(r.log, /"error":"invalid JSON response"/);
});

test('fails open on unexpected answer shape and logs keys', async () => {
  const r = await runHook('UNEXPECTED refactor the auth middleware across six files');
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '');
  assert.match(r.log, /"error":"unrecognized score shape"/);
  assert.match(r.log, /"keys":\["other"\]/);
});

test('aborts a hanging classifier at the configured timeout', async () => {
  const started = Date.now();
  const r = await runHook('HANG refactor the auth middleware across six files', { ORCHESTRATOR_ROUTER_TIMEOUT_MS: '300' });
  const elapsed = Date.now() - started;
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '');
  assert.ok(elapsed < 4000, `hook should abort quickly, took ${elapsed}ms`);
  assert.match(r.log, /"score":null/);
});

test('reads full router config from orchestrator.json', async () => {
  const before = requests.length;
  const r = await runHook('COMPLEX refactor auth middleware across six files', {
    ORCHESTRATOR_ROUTER_URL: null,
    ORCHESTRATOR_ROUTER_MODEL: null,
    ORCHESTRATOR_ROUTER_THRESHOLD: null
  }, (dir) => {
    fs.mkdirSync(path.join(dir, 'orchestrator'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'orchestrator', 'orchestrator.json'), JSON.stringify({
      version: 1,
      router: { enabled: true, endpoint: baseUrl, model: 'oc/custom-jev', threshold: 0.75, timeoutMs: 1200, minChars: 10, instructions: 'CUSTOM QUESTION' }
    }));
  });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /orchestrate_dispatch/);
  assert.equal(requests.length, before + 1);
  const req = requests.at(-1);
  assert.equal(req.body.model, 'oc/custom-jev');
  assert.equal(req.body.questions.delegate.instructions, 'CUSTOM QUESTION');
  assert.match(r.log, /"threshold":0\.75/);
});

test('router.enabled=false in orchestrator.json disables the hook', async () => {
  const before = requests.length;
  const r = await runHook('COMPLEX refactor auth middleware across six files', { ORCHESTRATOR_ROUTER_URL: null }, (dir) => {
    fs.mkdirSync(path.join(dir, 'orchestrator'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'orchestrator', 'orchestrator.json'), JSON.stringify({ version: 1, router: { enabled: false, endpoint: baseUrl } }));
  });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '');
  assert.equal(requests.length, before);
});

test('does nothing when the classifier is not configured', async () => {
  const before = requests.length;
  const r = await runHook('COMPLEX refactor auth middleware across 6 files', {
    ORCHESTRATOR_ROUTER_URL: null,
    ANTHROPIC_BASE_URL: null,
    ANTHROPIC_AUTH_TOKEN: null,
    ANTHROPIC_API_KEY: null
  });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '');
  assert.equal(requests.length, before);
});

test('does not derive systemone from the official Anthropic API base URL', async () => {
  const before = requests.length;
  const r = await runHook('COMPLEX refactor auth middleware across 6 files', {
    ORCHESTRATOR_ROUTER_URL: null,
    ANTHROPIC_BASE_URL: 'https://api.anthropic.com'
  });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), '');
  assert.equal(requests.length, before);
});

test('fails open with missing token and corrupt settings', async () => {
  const r = await runHook('COMPLEX refactor auth middleware across 6 files', { ANTHROPIC_AUTH_TOKEN: null, ANTHROPIC_API_KEY: null }, (dir) => {
    fs.writeFileSync(path.join(dir, 'settings.json'), '{ broken json', 'utf8');
  });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /orchestrate_dispatch/);
});

test('exits cleanly on invalid hook stdin', () => {
  const tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-router-test-'));
  const res = spawnSync(process.execPath, [HOOK], {
    input: 'not json',
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, CLAUDE_CONFIG_DIR: tmpConfig, ORCHESTRATOR_ROUTER_URL: baseUrl }
  });
  U.trash(tmpConfig);
  assert.equal(res.status, 0);
  assert.equal((res.stdout || '').trim(), '');
});
