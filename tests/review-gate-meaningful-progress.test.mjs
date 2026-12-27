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
const TMP_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rg-meaningful-progress-')));

after(() => {
  try { if (fs.existsSync(TMP_ROOT)) U.trash(TMP_ROOT); } catch { /* best-effort */ }
});

function makeRepo({ files = { 'a.js': 'export const a = 1;\n' } } = {}) {
  const repo = fs.mkdtempSync(path.join(TMP_ROOT, 'repo-'));
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

function prepareHookHarness(agent, runnerFile) {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, `${agent}-hooks-`));
  const dest = path.join(dir, path.basename(runnerFile));
  fs.copyFileSync(runnerFile, dest);
  for (const name of ['review-gate-accel.mjs', 'review-gate-acp-broker.mjs', 'review-gate-backends.mjs', 'review-gate-delegated.mjs']) {
    const src = path.join(COMMON, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, name));
  }
  return dest;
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

function runClaudeCase(dir, repo, stubBody, extraEnv = {}, files = ['a.js'], cfgOverrides = {}) {
  const runner = prepareHookHarness('claude', path.join(ROOT, 'templates', 'hooks', 'claude', 'review-gate.mjs'));
  const cfgPath = path.join(dir, 'review-gate.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    enabled: true,
    models: ['model-a'],
    backends: ['cli'],
    sessionReuse: { enabled: false, maxRounds: 20, idleTimeoutMinutes: 20 },
    cooldownMinutes: 0,
    ...cfgOverrides
  }), 'utf8');
  const shim = makeCliShim(dir, 'claude-stub', stubBody);
  const watchdogFile = path.join(dir, 'watchdog.json');
  const env = {
    ...process.env,
    REVIEW_GATE_CONFIG: cfgPath,
    REVIEW_GATE_PROMPT_FILE: path.join(dir, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(dir, 'cooldown.json'),
    REVIEW_GATE_WARM_SESSION_FILE: path.join(dir, 'warm-sessions.json'),
    REVIEW_GATE_CHECKPOINT_DIR: path.join(dir, 'checkpoints'),
    REVIEW_GATE_PACKET_DIR: path.join(dir, 'packets'),
    REVIEW_GATE_CLAUDE_BIN: shim,
    REVIEW_GATE_HEARTBEAT_MS: '0',
    REVIEW_GATE_QUIET: '1',
    REVIEW_GATE_NO_CACHE: '1',
    REVIEW_GATE_WATCHDOG_FILE: watchdogFile,
    ...extraEnv
  };
  const res = spawnSync(process.execPath, [runner, '--run', '--no-cache', '--cwd', repo, '--files', ...files], {
    encoding: 'utf8', timeout: 30_000, env
  });
  let diag = null;
  if (fs.existsSync(watchdogFile)) {
    try { diag = JSON.parse(fs.readFileSync(watchdogFile, 'utf8')); } catch {}
  }
  return { res, diag };
}

test('Claude runner: raw stdout chatter does NOT reset the meaningful-progress plateau', () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 2;\n');
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'chatty-'));
  const stub = [
    'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-chatty", model: "m" }));',
    'setInterval(() => { console.log(JSON.stringify({ type: "heartbeat_like", data: "noise" })); }, 40);'
  ].join('\n');
  const { res, diag } = runClaudeCase(dir, repo, stub, {
    REVIEW_GATE_TIMEOUT_MS: '10000',
    REVIEW_GATE_STALL_TIMEOUT_MS: '400'
  });
  assert.notEqual(res.status, 0, 'chatty but non-progressing reviewer must be killed');
  assert.match(res.stderr, /Stalled: no progress for 400ms/);
  const events = diag?.events || [];
  assert.ok(events.some((e) => e.reason === 'no_first_progress' || e.reason === 'no_meaningful_progress'), JSON.stringify(diag));
});

test('Claude runner: TTFT timeout kills a reviewer that emits no first event', () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 2;\n');
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'ttft-'));
  const stub = [
    'setInterval(() => {}, 5000);'
  ].join('\n');
  const { res, diag } = runClaudeCase(dir, repo, stub, {
    REVIEW_GATE_TIMEOUT_MS: '10000',
    REVIEW_GATE_STALL_TIMEOUT_MS: '5000',
    REVIEW_GATE_TTFT_TIMEOUT_MS: '300'
  });
  assert.notEqual(res.status, 0, 'reviewer with no first event must be killed by TTFT timeout');
  const events = diag?.events || [];
  assert.ok(events.some((e) => e.reason === 'no_first_progress'), JSON.stringify(diag));
});

test('Claude runner: repeated identical tool call signature is killed early as repeated_tool_loop', () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 2;\n');
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'tool-loop-'));
  const line = (id) => `console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "${id}", name: "Read", input: { file_path: "a.js" } }] } }));`;
  const stub = [
    line('t1'), line('t2'), line('t3'), line('t4'),
    'setInterval(() => {}, 5000);'
  ].join('\n');
  const { res, diag } = runClaudeCase(dir, repo, stub, {
    REVIEW_GATE_TIMEOUT_MS: '10000',
    REVIEW_GATE_STALL_TIMEOUT_MS: '5000'
  });
  assert.notEqual(res.status, 0, 'tool loop must be killed before stall/hard timeout');
  const events = diag?.events || [];
  assert.ok(events.some((e) => e.reason === 'repeated_tool_loop'), JSON.stringify(diag));
});

test('Claude runner: warns once at warning threshold of attempt budget and still returns OK', () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 2;\n');
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'warn-'));
  const stub = [
    'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-warn", model: "m" }));',
    'setTimeout(() => {',
    '  console.log(JSON.stringify({ type: "result", result: "OK — no issues" }));',
    '  process.exit(0);',
    '}, 1800);'
  ].join('\n');
  // Use 10% threshold with the repo-standard 10s timeout so warning fires around 950ms before the 1800ms stub exits,
  // while startup/spawn still has ample headroom under parallel load; the default 70% threshold itself is covered
  // by the unit test in review-gate-budget-watchdog.test.mjs.
  const { res, diag } = runClaudeCase(dir, repo, stub, {
    REVIEW_GATE_TIMEOUT_MS: '10000',
    REVIEW_GATE_STALL_TIMEOUT_MS: '0',
    REVIEW_GATE_WARNING_THRESHOLD_PCT: '10',
    REVIEW_GATE_QUIET: '0'
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'OK — no issues');
  assert.match(res.stderr, /\[Review Gate\] Warning: approaching timeout \(10%\)/);
  const events = diag?.events || [];
  assert.equal(events.filter((e) => e.reason === 'warning_10').length, 1);
  assert.equal(events.at(-1).action, 'warning');
});

test('Claude runner: adaptive scope shards by budget and downgrades OK to fail-closed PARTIAL', () => {
  const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`core/file-${i + 1}.txt`, 'base\n']));
  const repo = makeRepo({ files });
  for (const rel of Object.keys(files)) {
    fs.writeFileSync(path.join(repo, rel), `base\n${'x'.repeat(9000)}\n`);
  }
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'partial-'));
  const stub = [
    'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-part", model: "m" }));',
    'console.log(JSON.stringify({ type: "result", result: "OK — no issues" }));',
    'process.exit(0);'
  ].join('\n');
  const { res } = runClaudeCase(dir, repo, stub, {
    REVIEW_GATE_TIMEOUT_MS: '60000',
    REVIEW_GATE_STALL_TIMEOUT_MS: '0',
    REVIEW_GATE_SHARD_MAX_CHARS: '8000',
    REVIEW_GATE_MAX_BATCHES_PER_RUN: '1',
    REVIEW_GATE_MAX_WORKERS: '3',
    REVIEW_GATE_PARALLEL: '1',
    REVIEW_GATE_PARALLEL_SYNTHESIS: '0'
  }, Object.keys(files));
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^PARTIAL — reviewed 1\/5; deferred: core\/file-2\.txt, core\/file-3\.txt, core\/file-4\.txt, core\/file-5\.txt/);
  assert.doesNotMatch(res.stdout, /^OK — no issues\s*$/m);
});

test('Claude runner: shard attempt deadline preserves fallback reserve so the next model still runs', () => {
  const files = Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`core/file-${i + 1}.txt`, 'base\n']));
  const repo = makeRepo({ files });
  for (const rel of Object.keys(files)) {
    fs.writeFileSync(path.join(repo, rel), `base\n${'x'.repeat(5000)}\n`);
  }
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'shard-reserve-'));
  const stub = [
    'process.stdin.resume();',
    'const args = process.argv.slice(2);',
    'const model = args.includes("--model") ? args[args.indexOf("--model") + 1] : "";',
    'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: `s-${model}`, model: model || "m" }));',
    'if (model === "model-a") { setInterval(() => {}, 5000); }',
    'else {',
    '  console.log(JSON.stringify({ type: "result", result: "OK — no issues" }));',
    '  process.exit(0);',
    '}'
  ].join('\n');
  const { res } = runClaudeCase(dir, repo, stub, {
    REVIEW_GATE_TIMEOUT_MS: '16000',
    REVIEW_GATE_STALL_TIMEOUT_MS: '0',
    REVIEW_GATE_SHARD_MAX_CHARS: '4000',
    REVIEW_GATE_MAX_BATCHES_PER_RUN: '2',
    REVIEW_GATE_MAX_WORKERS: '2',
    REVIEW_GATE_PARALLEL: '1',
    REVIEW_GATE_PARALLEL_SYNTHESIS: '0',
    REVIEW_GATE_QUIET: '0'
  }, Object.keys(files), { models: ['model-a', 'model-b'] });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^(?:OK — no issues|PARTIAL — reviewed \d+\/3; deferred: core\/file-\d\.txt)/, res.stderr);
  assert.match(res.stderr, /Falling back to model-b/);
});

test('Claude runner: PARTIAL verdict is recognized after a preamble line', () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 2;\n');
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'partial-preamble-'));
  const stub = [
    'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-preamble", model: "m" }));',
    'console.log(JSON.stringify({ type: "result", result: "Review summary:\\nPARTIAL — reviewed 1/2; deferred: b.js" }));',
    'process.exit(0);'
  ].join('\n');
  const { res } = runClaudeCase(dir, repo, stub, {
    REVIEW_GATE_TIMEOUT_MS: '10000',
    REVIEW_GATE_STALL_TIMEOUT_MS: '0',
    REVIEW_GATE_QUIET: '0'
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /Summary: PARTIAL — reviewed 1\/2; deferred: b\.js/);
});

test('Claude runner: Summary ignores severity tags mentioned inside inline code', () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 2;\n');
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'summary-code-'));
  const stub = [
    'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-code", model: "m" }));',
    'console.log(JSON.stringify({ type: "result", result: "Không có `[Critical]`/`[High]`; còn [Medium] bug." }));',
    'process.exit(0);'
  ].join('\n');
  const { res } = runClaudeCase(dir, repo, stub, {
    REVIEW_GATE_TIMEOUT_MS: '10000',
    REVIEW_GATE_STALL_TIMEOUT_MS: '0',
    REVIEW_GATE_QUIET: '0'
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /Summary: Issues found \(Critical: 0, High: 0, Medium: 1\)/);
});
