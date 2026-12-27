import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as U from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMMON = path.join(ROOT, 'templates', 'hooks', 'common');
const TMP_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rg-backend-loop-')));

after(() => {
  try { if (fs.existsSync(TMP_ROOT)) U.trash(TMP_ROOT); } catch { /* best-effort */ }
});

function makeRepo() {
  const repo = fs.mkdtempSync(path.join(TMP_ROOT, 'repo-'));
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 2;\n');
  return repo;
}

function makeStubBackends(dir) {
  const file = path.join(dir, 'review-gate-backends.mjs');
  fs.writeFileSync(file, [
    'import fs from "node:fs";',
    'export function parseAgentModelSpec(raw, defaultAgent = "claude") {',
    '  const model = String(raw || "inherit").trim();',
    '  return { targetAgent: defaultAgent, model, effort: "", isCrossAgent: false };',
    '}',
    'export function resolveBackendsConfig(cfg) {',
    '  const backends = Array.isArray(cfg?.backends) ? cfg.backends.filter((b) => ["acp", "orca", "cli"].includes(b)) : ["acp", "cli"];',
    '  return {',
    '    backends: backends.length ? backends : ["acp", "cli"],',
    '    explicitBackends: Array.isArray(cfg?.backends),',
    '    hasNonCliBackend: backends.some((b) => b !== "cli"),',
    '    sessionReuse: { enabled: cfg?.sessionReuse?.enabled !== false, maxRounds: 20, idleTimeoutMinutes: 20 }',
    '  };',
    '}',
    'export function classifyBackendFailure(outcome) {',
    '  const reason = String(outcome?.fallbackReason || outcome?.timeoutReason || (Array.isArray(outcome?.attempts) ? outcome.attempts.map((a) => a?.reason || "").join("; ") : "") || "");',
    '  if (outcome?.rateLimited || outcome?.stalled || outcome?.timedOut) return { level: "model", reason };',
    '  if (/No ACP binary|Failed to start|ENOENT|method not found/i.test(reason)) return { level: "backend", reason };',
    '  return { level: "model", reason };',
    '}',
    'export async function runBackendChain(opts) {',
    '  const backend = opts.config?.backends?.[0] || "acp";',
    '  const key = `${backend}:${opts.model}`;',
    '  if (process.env.BACKEND_LOG) fs.appendFileSync(process.env.BACKEND_LOG, `${key}\\n`);',
    '  const behavior = JSON.parse(process.env.BACKEND_BEHAVIOR || "{}")[key] || "ok";',
    '  if (behavior === "backendFail") return { handled: false, attempts: [{ backend, ok: false, reason: "No ACP binary found for agent stub" }] };',
    '  if (behavior === "methodFail") return { handled: false, attempts: [{ backend, ok: false, reason: "ACP RPC error (-32601): method not found" }] };',
    '  if (behavior === "quota") return { handled: false, rateLimited: true, rateLimitReason: "HTTP 429 RESOURCE_EXHAUSTED", attempts: [{ backend, ok: false, reason: "HTTP 429" }] };',
    '  if (behavior === "modelFail") return { handled: false, attempts: [{ backend, ok: false, reason: "ACP RPC error (-32000): overloaded" }] };',
    '  return { handled: true, backend, text: "OK — no issues", sessionId: `sess-${backend}-${opts.model}` };',
    '}'
  ].join('\n'), 'utf8');
}

function prepareHookHarness(agent, runnerFile) {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, `${agent}-hooks-`));
  const dest = path.join(dir, path.basename(runnerFile));
  fs.copyFileSync(runnerFile, dest);
  for (const name of ['review-gate-accel.mjs', 'review-gate-acp-broker.mjs', 'review-gate-delegated.mjs']) {
    const src = path.join(COMMON, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, name));
  }
  makeStubBackends(dir);
  return dest;
}

function baseEnv(dir, repo, extra = {}) {
  return {
    ...process.env,
    REVIEW_GATE_CONFIG: path.join(dir, 'review-gate.json'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(dir, 'cooldown.json'),
    REVIEW_GATE_WARM_SESSION_FILE: path.join(dir, 'warm-sessions.json'),
    REVIEW_GATE_CHECKPOINT_DIR: path.join(dir, 'checkpoints'),
    REVIEW_GATE_HEARTBEAT_MS: '0',
    REVIEW_GATE_QUIET: '1',
    BACKEND_LOG: path.join(dir, 'backend.log'),
    BACKEND_BEHAVIOR: JSON.stringify({ 'acp:model-a': 'quota' }),
    ...extra
  };
}

function makeCliShim(dir, baseName, body) {
  const js = path.join(dir, `${baseName}.mjs`);
  fs.writeFileSync(js, body, 'utf8');
  if (process.platform === 'win32') {
    const cmd = path.join(dir, `${baseName}.cmd`);
    fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = path.join(dir, `${baseName}.sh`);
  fs.writeFileSync(sh, `#!/usr/bin/env sh\nexec "${process.execPath}" "${js}" "$@"\n`, 'utf8');
  fs.chmodSync(sh, 0o755);
  return sh;
}

test('all embedded hooks/runners try every model per backend before any backend fallback', () => {
  const repo = makeRepo();
  const cases = [
    { agent: 'claude', runner: path.join(ROOT, 'templates', 'hooks', 'claude', 'review-gate.mjs') },
    { agent: 'codex', runner: path.join(ROOT, 'templates', 'hooks', 'codex', 'review-gate.mjs') },
    { agent: 'antigravity', runner: path.join(ROOT, 'templates', 'hooks', 'antigravity', 'review-gate.mjs') },
    { agent: 'omp', runner: path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate-run.mjs') },
    { agent: 'opencode', runner: path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate-run.mjs') }
  ];
  for (const c of cases) {
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, `${c.agent}-order-`));
    const runner = prepareHookHarness(c.agent, c.runner);
    fs.writeFileSync(path.join(dir, 'review-gate.json'), JSON.stringify({
      enabled: true,
      models: ['model-a', 'model-b'],
      backends: ['acp', 'orca', 'cli'],
      sessionReuse: { enabled: true, maxRounds: 20, idleTimeoutMinutes: 20 },
      cooldownMinutes: 30
    }), 'utf8');
    const env = baseEnv(dir, repo, { OMP_REVIEW_GATE_CONFIG: path.join(dir, 'review-gate.json'), OPENCODE_REVIEW_GATE_CONFIG: path.join(dir, 'review-gate.json') });
    const res = spawnSync(process.execPath, [runner, '--run', '--no-cache', '--cwd', repo, '--files', 'a.js'], {
      encoding: 'utf8', timeout: 30_000, env
    });
    assert.equal(res.status, 0, `${c.agent} failed: ${res.stderr}`);
    assert.match(res.stdout, /OK — no issues/, `${c.agent} stdout`);
    const calls = fs.readFileSync(env.BACKEND_LOG, 'utf8').trim().split(/\r?\n/);
    assert.deepEqual(calls, ['acp:model-a', 'acp:model-b'], `${c.agent} must try next model on same backend after model quota error`);
  }
});

test('OpenCode inherit+effort is not rejected before non-CLI backend routing', () => {
  const repo = makeRepo();
  const c = { agent: 'opencode', runner: path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate-run.mjs') };
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, `${c.agent}-inherit-effort-`));
  const runner = prepareHookHarness(c.agent, c.runner);
  fs.writeFileSync(path.join(dir, 'review-gate.json'), JSON.stringify({
    enabled: true,
    models: ['opencode:inherit:high'],
    backends: ['acp'],
    allowUnenforcedOrca: true,
    sessionReuse: { enabled: true, maxRounds: 20, idleTimeoutMinutes: 20 }
  }), 'utf8');
  const env = baseEnv(dir, repo, {
    OPENCODE_REVIEW_GATE_CONFIG: path.join(dir, 'review-gate.json'),
    BACKEND_BEHAVIOR: '{}'
  });
  const res = spawnSync(process.execPath, [runner, '--run', '--no-cache', '--cwd', repo, '--files', 'a.js'], {
    encoding: 'utf8', timeout: 30_000, env
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /OK — no issues/);
});

test('backend launch/method failure falls back to the next backend and restarts from model 0', () => {
  const repo = makeRepo();
  const cases = [
    { agent: 'claude', runner: path.join(ROOT, 'templates', 'hooks', 'claude', 'review-gate.mjs') },
    { agent: 'codex', runner: path.join(ROOT, 'templates', 'hooks', 'codex', 'review-gate.mjs') },
    { agent: 'antigravity', runner: path.join(ROOT, 'templates', 'hooks', 'antigravity', 'review-gate.mjs') },
    { agent: 'omp', runner: path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate-run.mjs') },
    { agent: 'opencode', runner: path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate-run.mjs') }
  ];
  const behavior = { 'acp:model-a': 'backendFail', 'orca:model-a': 'modelFail' };
  for (const c of cases) {
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, `${c.agent}-backend-`));
    const runner = prepareHookHarness(c.agent, c.runner);
    fs.writeFileSync(path.join(dir, 'review-gate.json'), JSON.stringify({
      enabled: true,
      models: ['model-a', 'model-b'],
      backends: ['acp', 'orca', 'cli'],
      allowUnenforcedOrca: true,
      sessionReuse: { enabled: true, maxRounds: 20, idleTimeoutMinutes: 20 },
      cooldownMinutes: 30
    }), 'utf8');
    const env = baseEnv(dir, repo, {
      OMP_REVIEW_GATE_CONFIG: path.join(dir, 'review-gate.json'),
      OPENCODE_REVIEW_GATE_CONFIG: path.join(dir, 'review-gate.json'),
      BACKEND_BEHAVIOR: JSON.stringify(behavior)
    });
    const res = spawnSync(process.execPath, [runner, '--run', '--no-cache', '--cwd', repo, '--files', 'a.js'], {
      encoding: 'utf8', timeout: 30_000, env
    });
    assert.equal(res.status, 0, `${c.agent} failed: ${res.stderr}`);
    assert.match(res.stdout, /OK — no issues/, `${c.agent} stdout`);
    const calls = fs.readFileSync(env.BACKEND_LOG, 'utf8').trim().split(/\r?\n/);
    assert.deepEqual(calls, ['acp:model-a', 'orca:model-a', 'orca:model-b'], `${c.agent} backend fallback order`);
  }
});

test('all CLI backends reuse the warm session id across Review Gate runs', () => {
  const repo = makeRepo();
  const cases = [
    {
      agent: 'omp',
      runner: path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate-run.mjs'),
      binEnv: 'REVIEW_GATE_OMP_BIN',
      sessionId: 'sess-warm-omp-0001',
      freshFlag: '--no-session',
      resumeFlag: '--session',
      body: [
        'import fs from "node:fs";',
        'const args = process.argv.slice(2);',
        'fs.appendFileSync(process.env.CLI_LOG, JSON.stringify(args) + "\\n");',
        'console.log(JSON.stringify({ type: "session", id: "sess-warm-omp-0001" }));',
        'console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "OK — no issues" } }));',
        'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK — no issues" }] } }));',
        'console.log(JSON.stringify({ type: "agent_end", messages: [] }));'
      ].join('\n')
    },
    {
      agent: 'opencode',
      runner: path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate-run.mjs'),
      binEnv: 'REVIEW_GATE_OPENCODE_BIN',
      sessionId: 'ses_warm_opencode_0001',
      freshFlag: '--archived',
      resumeFlag: '--session',
      body: [
        'import fs from "node:fs";',
        'const args = process.argv.slice(2);',
        'fs.appendFileSync(process.env.CLI_LOG, JSON.stringify(args) + "\\n");',
        'console.log(JSON.stringify({ type: "text", sessionID: "ses_warm_opencode_0001", part: { text: "OK — no issues" } }));'
      ].join('\n')
    },
    {
      agent: 'claude',
      runner: path.join(ROOT, 'templates', 'hooks', 'claude', 'review-gate.mjs'),
      binEnv: 'REVIEW_GATE_CLAUDE_BIN',
      sessionId: 'sess_warm_claude_0001',
      freshFlag: '--no-session-persistence',
      resumeFlag: '--resume',
      body: [
        'import fs from "node:fs";',
        'const args = process.argv.slice(2);',
        'fs.appendFileSync(process.env.CLI_LOG, JSON.stringify(args) + "\\n");',
        'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_warm_claude_0001" }));',
        'console.log(JSON.stringify({ type: "result", session_id: "sess_warm_claude_0001", result: "OK — no issues" }));'
      ].join('\n')
    },
    {
      agent: 'codex',
      runner: path.join(ROOT, 'templates', 'hooks', 'codex', 'review-gate.mjs'),
      binEnv: 'REVIEW_GATE_CODEX_BIN',
      sessionId: 'codex_thread_warm_1',
      freshFlag: '--ephemeral',
      resumeFlag: 'resume',
      body: [
        'import fs from "node:fs";',
        'const args = process.argv.slice(2);',
        'fs.appendFileSync(process.env.CLI_LOG, JSON.stringify(args) + "\\n");',
        'console.log(JSON.stringify({ type: "thread.started", thread_id: "codex_thread_warm_1" }));',
        'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "OK — no issues" } }));',
        'console.log(JSON.stringify({ type: "turn.completed" }));'
      ].join('\n')
    },
    {
      agent: 'antigravity',
      runner: path.join(ROOT, 'templates', 'hooks', 'antigravity', 'review-gate.mjs'),
      binEnv: 'REVIEW_GATE_AGY_BIN',
      sessionId: '11111111-1111-4111-8111-111111111111',
      freshFlag: '',
      resumeFlag: '--conversation',
      body: [
        'import fs from "node:fs";',
        'const args = process.argv.slice(2);',
        'fs.appendFileSync(process.env.CLI_LOG, JSON.stringify(args) + "\\n");',
        'console.log(JSON.stringify({ event: "init", conversation_id: "11111111-1111-4111-8111-111111111111", init: { model: "model-a" } }));',
        'console.log(JSON.stringify({ event: "result", result: { response: "OK — no issues", status: "DONE" } }));'
      ].join('\n')
    }
  ];
  for (const c of cases) {
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, `${c.agent}-warm-`));
    const runner = prepareHookHarness(c.agent, c.runner);
    const cfgPath = path.join(dir, 'review-gate.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      enabled: true,
      models: ['model-a'],
      backends: ['acp', 'cli'],
      allowUnenforcedOrca: false,
      sessionReuse: { enabled: true, maxRounds: 20, idleTimeoutMinutes: 20 },
      cooldownMinutes: 30
    }), 'utf8');
    const cliLog = path.join(dir, 'cli.log');
    const shim = makeCliShim(dir, `${c.agent}-warm-stub`, c.body);
    const env = baseEnv(dir, repo, {
      OMP_REVIEW_GATE_CONFIG: cfgPath,
      OPENCODE_REVIEW_GATE_CONFIG: cfgPath,
      [c.binEnv]: shim,
      CLI_LOG: cliLog,
      BACKEND_BEHAVIOR: JSON.stringify({ 'acp:model-a': 'backendFail' })
    });
    for (let run = 1; run <= 2; run++) {
      const res = spawnSync(process.execPath, [runner, '--run', '--no-cache', '--cwd', repo, '--files', 'a.js'], {
        encoding: 'utf8', timeout: 30_000, env
      });
      assert.equal(res.status, 0, `${c.agent} warm run ${run} failed: ${res.stderr}`);
      assert.match(res.stdout, /OK — no issues/);
    }
    const argsList = fs.readFileSync(cliLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(argsList.length, 2, `${c.agent} CLI must run twice`);
    assert.equal(argsList[0].includes(c.resumeFlag), false, `${c.agent} first run starts a fresh session`);
    if (c.freshFlag) assert.equal(argsList[0].includes(c.freshFlag), false, `${c.agent} warm session must not be discarded (${c.freshFlag})`);
    assert.ok(argsList[1].includes(c.resumeFlag), `${c.agent} second run must resume the warm session`);
    assert.ok(argsList[1].includes(c.sessionId), `${c.agent} second run must use the saved session id`);
  }
});

test('hard CLI timeouts write watchdog diagnostics for all 5 runners', () => {
  const repo = makeRepo();
  const cases = [
    { agent: 'claude', runner: path.join(ROOT, 'templates', 'hooks', 'claude', 'review-gate.mjs'), binEnv: 'REVIEW_GATE_CLAUDE_BIN' },
    { agent: 'codex', runner: path.join(ROOT, 'templates', 'hooks', 'codex', 'review-gate.mjs'), binEnv: 'REVIEW_GATE_CODEX_BIN' },
    { agent: 'antigravity', runner: path.join(ROOT, 'templates', 'hooks', 'antigravity', 'review-gate.mjs'), binEnv: 'REVIEW_GATE_AGY_BIN' },
    { agent: 'omp', runner: path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate-run.mjs'), binEnv: 'REVIEW_GATE_OMP_BIN' },
    { agent: 'opencode', runner: path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate-run.mjs'), binEnv: 'REVIEW_GATE_OPENCODE_BIN' }
  ];
  for (const c of cases) {
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, `${c.agent}-hard-timeout-`));
    const runner = prepareHookHarness(c.agent, c.runner);
    const cfgPath = path.join(dir, 'review-gate.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      enabled: true,
      models: ['model-a'],
      backends: ['cli'],
      sessionReuse: { enabled: false, maxRounds: 20, idleTimeoutMinutes: 20 },
      cooldownMinutes: 0
    }), 'utf8');
    const shim = makeCliShim(dir, `${c.agent}-hang-stub`, 'setInterval(() => {}, 1000);\n');
    const watchdogFile = path.join(dir, 'watchdog.json');
    const env = baseEnv(dir, repo, {
      OMP_REVIEW_GATE_CONFIG: cfgPath,
      OPENCODE_REVIEW_GATE_CONFIG: cfgPath,
      [c.binEnv]: shim,
      REVIEW_GATE_TIMEOUT_MS: '700',
      REVIEW_GATE_STALL_TIMEOUT_MS: '0',
      REVIEW_GATE_WATCHDOG_FILE: watchdogFile
    });
    const res = spawnSync(process.execPath, [runner, '--run', '--no-cache', '--cwd', repo, '--files', 'a.js'], {
      encoding: 'utf8', timeout: 30_000, env
    });
    assert.notEqual(res.status, 0, `${c.agent} should fail on hard timeout`);
    assert.ok(fs.existsSync(watchdogFile), `${c.agent} must write watchdog diagnostics on hard timeout`);
    const diag = JSON.parse(fs.readFileSync(watchdogFile, 'utf8'));
    const events = Array.isArray(diag.events) ? diag.events : [];
    assert.ok(events.some((e) => e.reason === 'hard_timeout' && e.runner === c.agent), `${c.agent} watchdog event missing hard_timeout: ${JSON.stringify(diag)}`);
  }
});
