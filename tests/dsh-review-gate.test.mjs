import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test, { after } from 'node:test';
import * as U from '../core/lib/util.mjs';
import { apply, __testing } from '../templates/dsh/local-plugins/review-gate.js';

const TMP_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rg-plugin-')));

after(() => {
  try {
    if (fs.existsSync(TMP_ROOT)) U.trash(TMP_ROOT);
  } catch { /* best-effort soft delete */ }
});

function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'repo-'));
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export const value = 1;\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

function withEnv(overrides, fn) {
  const keys = Object.keys(overrides);
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) {
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

function makeHarness(repoDir, runBackendChain) {
  const handlers = new Map();
  const logs = [];
  const ctx = {
    logger: { info(m) { logs.push(String(m)); }, warn(m) { logs.push(String(m)); } },
    get(name) {
      if (name === 'workingDirectory') return { get: () => repoDir };
      return undefined;
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    }
  };
  apply(ctx, { runBackendChain });
  const emit = async (event, ...args) => {
    for (const handler of handlers.get(event) || []) await handler(...args);
  };
  return { ctx, emit, handlers, logs };
}

function makeAgent(id = 'session-1') {
  const steered = [];
  const agent = {
    session: { id },
    status: 'running',
    steer(message) { steered.push(message); }
  };
  return { agent, steered };
}

function writeConfig(dir, config) {
  const file = path.join(dir, 'review-gate.json');
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  return file;
}

async function startTurn(harness, agent, turn, task) {
  const messages = [{
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: task }]
  }];
  let decision = null;
  await harness.emit('agent/pre-step', { agent, messages, turn, step: 1 }, async () => {
    decision = { kind: 'enter', messages };
    return decision;
  });
  assert.equal(decision?.kind, 'enter');
}

test('dsh review-gate plugin steers findings, then clears after OK and resets per turn', async () => {
  const repo = makeRepo();
  const configPath = writeConfig(repo, { enabled: true, models: ['dsh:inherit'], maxAttempts: 3, timeoutSec: 30, backends: ['acp'] });
  const calls = [];
  let reviewText = '[High] src/app.js:1 value is wrong — fix it';
  const harness = makeHarness(repo, async (opts) => {
    calls.push(opts);
    return { handled: true, backend: 'acp', text: reviewText };
  });
  const { agent, steered } = makeAgent();

  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, 'cooldown.json'),
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'change the value to 2');
    fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export const value = 2;\n');
    await harness.emit('tools/result', { agent, name: 'edit', arguments: { file_path: 'src/app.js' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });

    assert.equal(calls.length, 1, 'first stop runs the reviewer');
    assert.equal(calls[0].targetAgent, 'dsh');
    assert.equal(calls[0].model, '');
    assert.match(calls[0].prompt, /export const value = 2/);
    assert.match(calls[0].prompt, /change the value to 2/);
    assert.equal(steered.length, 1, 'findings steer the main agent');
    assert.equal(steered[0].role, 'user');
    assert.equal(steered[0].source.kind, 'review-gate');
    assert.match(steered[0].content[0].text, /\[High\]/);
    assert.match(steered[0].content[0].text, /src\/app\.js/);

    reviewText = 'OK — no issues';
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(calls.length, 2, 'second stop re-runs reviewer after fixes');
    assert.equal(steered.length, 1, 'OK does not steer');

    await startTurn(harness, agent, 2, 'new turn no edits');
    await harness.emit('agent/turn-stopping', { agent, turn: 2, signal: new AbortController().signal });
    assert.equal(calls.length, 2, 'unchanged pre-existing dirty file is not re-reviewed in a new turn');
  });
});

test('dsh review-gate plugin skips disabled config, unchanged turns, and single doc-only files', async () => {
  const repo = makeRepo();
  const calls = [];
  const harness = makeHarness(repo, async (opts) => {
    calls.push(opts);
    return { handled: true, backend: 'acp', text: 'OK — no issues' };
  });
  const { agent } = makeAgent('session-skip');
  const disabledConfig = writeConfig(repo, { enabled: false, models: ['dsh:inherit'] });

  await withEnv({
    REVIEW_GATE_CONFIG: disabledConfig,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, 'cooldown.json'),
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit app');
    fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export const value = 3;\n');
    await harness.emit('tools/result', { agent, name: 'write', arguments: { file_path: 'src/app.js' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(calls.length, 0, 'disabled config skips review');

    const enabledConfig = writeConfig(repo, { enabled: true, models: ['dsh:inherit'], maxAttempts: 2, timeoutSec: 30 });
    process.env.REVIEW_GATE_CONFIG = enabledConfig;
    await startTurn(harness, agent, 2, 'edit readme only');
    fs.writeFileSync(path.join(repo, 'README.md'), '# updated\n');
    await harness.emit('tools/result', { agent, name: 'edit', arguments: { file_path: 'README.md' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 2, signal: new AbortController().signal });
    assert.equal(calls.length, 0, 'single docs-only file skips review');

    await startTurn(harness, agent, 3, 'no changes');
    await harness.emit('agent/turn-stopping', { agent, turn: 3, signal: new AbortController().signal });
    assert.equal(calls.length, 0, 'no changes skip review');
  });
});

test('dsh review-gate plugin exposes patch/path/verdict helpers', () => {
  assert.deepEqual(
    __testing.extractPatchPaths('*** Begin Patch\n*** Update File: a.js\n@@\n*** Add File: b.js\n+hi\n*** Delete File: c.js\n*** Move to: d.js\n*** End Patch'),
    ['a.js', 'b.js', 'c.js', 'd.js']
  );
  assert.deepEqual(
    __testing.extractToolPaths({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/x.js\n*** End Patch' } }),
    ['src/x.js']
  );
  assert.deepEqual(__testing.extractToolPaths({ name: 'read', arguments: { file_path: 'src/x.js' } }), []);
  assert.equal(__testing.isReviewOk('OK — no issues'), true);
  assert.equal(__testing.isReviewOk('`OK — no issues`'), true);
  assert.equal(__testing.isReviewOk('**Reviewer**\nOK — no issues\n\nSome noisy footer'), true);
  assert.equal(__testing.isReviewOk('Kết luận.OK — no issues'), true);
  assert.equal(__testing.isReviewOk('OK — no issues. Extra notes'), false);
  assert.equal(__testing.isReviewOk('Not OK — no issues'), false);
  assert.equal(__testing.isReviewOk("isn't OK — no issues"), false);
  assert.equal(__testing.isReviewOk('[High] bug'), false);
  assert.equal(__testing.isIgnoredChangedFile('package-lock.json'), true);
  assert.equal(__testing.isIgnoredChangedFile('node_modules/x/index.js'), true);
  assert.equal(__testing.isIgnoredChangedFile('assets/logo.png'), true);
  assert.equal(__testing.isIgnoredChangedFile('src/app.js'), false);
});

test('dsh review-gate plugin uses git root for subdirectory sessions and shell dirty tracking', async () => {
  const repo = makeRepo();
  const subDir = path.join(repo, 'src');
  const configDir = fs.mkdtempSync(path.join(TMP_ROOT, 'config-'));
  const configPath = writeConfig(configDir, { enabled: true, models: ['dsh:inherit'], maxAttempts: 2, timeoutSec: 30, backends: ['acp'] });
  const calls = [];
  const harness = makeHarness(subDir, async (opts) => {
    calls.push(opts);
    return { handled: true, backend: 'acp', text: 'OK — no issues' };
  });
  const { agent } = makeAgent('session-subdir');

  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(configDir, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(configDir, 'cooldown.json'),
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit app.js from subdir');
    fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export const value = 5;\n');
    await harness.emit('tools/result', { agent, name: 'edit', arguments: { file_path: 'app.js' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(calls.length, 1);
    assert.equal(path.resolve(calls[0].cwd).toLowerCase(), repo.toLowerCase(), 'reviewer runs from git root so diff pathspecs resolve');
    assert.match(calls[0].prompt, /export const value = 5/);
    assert.match(calls[0].prompt, /diff --git a\/src\/app\.js/);

    // Pre-existing dirty file modified by a shell tool in the next turn.
    fs.appendFileSync(path.join(repo, 'src', 'app.js'), '// dirty before turn\n');
    await startTurn(harness, agent, 2, 'shell edit existing dirty file');
    fs.appendFileSync(path.join(repo, 'src', 'app.js'), '// shell change\n');
    await harness.emit('tools/result', { agent, name: 'pwsh', arguments: { command: 'Add-Content src/app.js "// shell change"' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 2, signal: new AbortController().signal });
    assert.equal(calls.length, 2, 'shell mutation of a pre-existing dirty file is reviewed');
    assert.match(calls[1].prompt, /shell change/);
  });
});

test('dsh review-gate changes reader bounds large files and skips binary content', () => {
  const repo = makeRepo();
  const large = path.join(repo, 'large.js');
  fs.writeFileSync(large, `// ${'x'.repeat(140_000)}\n`);
  const binary = path.join(repo, 'blob.dat');
  fs.writeFileSync(binary, Buffer.from([0, 1, 2, 3, 0, 4]));
  const changes = __testing.buildChanges({ cwd: repo, gitRoot: repo, files: [large, binary] });
  assert.equal(changes.partial, true);
  assert.match(changes.text, /file content truncated/);
  assert.match(changes.text, /BINARY FILE SKIPPED: blob\.dat/);
  assert.ok(changes.text.length < 200_000, 'bounded file content does not read the whole file');
});

test('dsh review-gate tries all models per backend and only falls back backend on backend-level failure', async () => {
  const runScenario = async (sessionId, backends, chainHandler) => {
    const repo = makeRepo();
    const configPath = writeConfig(repo, { enabled: true, models: ['dsh:model-a', 'dsh:model-b'], maxAttempts: 2, timeoutSec: 30, backends });
    const calls = [];
    const harness = makeHarness(repo, async (opts) => {
      const backend = Array.isArray(opts.config?.backends) ? opts.config.backends[0] : 'acp';
      const key = `${backend}:${opts.model}`;
      calls.push(key);
      return chainHandler(key, backend, opts);
    });
    const { agent, steered } = makeAgent(sessionId);
    await withEnv({
      REVIEW_GATE_CONFIG: configPath,
      REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
      REVIEW_GATE_COOLDOWN_FILE: path.join(repo, `${sessionId}-cooldown.json`),
      REVIEW_GATE_WORKER: undefined,
      REVIEW_GATE_SKIP: undefined,
      REVIEW_GATE_READONLY: undefined,
      REVIEW_GATE_TIMEOUT_MS: undefined
    }, async () => {
      await startTurn(harness, agent, 1, 'edit app');
      fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export const value = 9;\n');
      await harness.emit('tools/result', { agent, name: 'write', arguments: { file_path: 'src/app.js' } }, { isError: false });
      await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    });
    return { calls, steered };
  };

  const quotaThenOk = await runScenario('dsh-quota-then-ok', ['acp', 'orca'], (key) => {
    if (key === 'acp:model-a') return { handled: false, rateLimited: true, rateLimitReason: 'HTTP 429 RESOURCE_EXHAUSTED', attempts: [{ backend: 'acp', ok: false, reason: 'HTTP 429' }] };
    if (key === 'acp:model-b') return { handled: true, backend: 'acp', text: 'OK — no issues' };
    throw new Error(`unexpected backend/model after model-level failure: ${key}`);
  });
  assert.deepEqual(quotaThenOk.calls, ['acp:model-a', 'acp:model-b']);
  assert.equal(quotaThenOk.steered.length, 0);

  const backendThenModels = await runScenario('dsh-backend-then-models', ['acp', 'orca'], (key) => {
    if (key === 'acp:model-a') return { handled: false, attempts: [{ backend: 'acp', ok: false, reason: 'No ACP binary found for agent "dsh"' }] };
    if (key === 'orca:model-a') return { handled: false, attempts: [{ backend: 'orca', ok: false, reason: 'ACP RPC error (-32000): overloaded' }] };
    if (key === 'orca:model-b') return { handled: true, backend: 'orca', text: 'OK — no issues' };
    throw new Error(`unexpected call: ${key}`);
  });
  assert.deepEqual(backendThenModels.calls, ['acp:model-a', 'orca:model-a', 'orca:model-b']);
  assert.equal(backendThenModels.steered.length, 0);
});

test('dsh review-gate reserves fallback budget for the next runnable backend with a single model', async () => {
  const repo = makeRepo();
  const configPath = writeConfig(repo, {
    enabled: true,
    models: ['dsh:model-a'],
    maxAttempts: 2,
    timeoutSec: 30,
    backends: ['acp', 'orca'],
    allowUnenforcedOrca: true
  });
  const timeouts = [];
  const harness = makeHarness(repo, async (opts) => {
    const backend = Array.isArray(opts.config?.backends) ? opts.config.backends[0] : 'acp';
    timeouts.push({ backend, timeoutMs: opts.timeoutMs });
    if (backend === 'acp') return { handled: false, attempts: [{ backend: 'acp', ok: false, reason: 'No ACP binary found for agent "dsh"' }] };
    return { handled: true, backend: 'orca', text: 'OK — no issues' };
  });
  const { agent, steered } = makeAgent('dsh-backend-reserve');
  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, 'dsh-backend-reserve-cooldown.json'),
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit app');
    fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export const value = 12;\n');
    await harness.emit('tools/result', { agent, name: 'write', arguments: { file_path: 'src/app.js' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
  });
  assert.deepEqual(timeouts.map((t) => t.backend), ['acp', 'orca']);
  assert.ok(timeouts[0].timeoutMs < 30_000, `first backend attempt must reserve next-backend budget, got ${timeouts[0].timeoutMs}`);
  assert.ok(timeouts[1].timeoutMs > timeouts[0].timeoutMs, 'fallback backend attempt gets the reserved remaining budget');
  assert.equal(steered.length, 0);
});

test('dsh review-gate does not reserve fallback budget for an unrunnable orca backend', async () => {
  const repo = makeRepo();
  const configPath = writeConfig(repo, {
    enabled: true,
    models: ['dsh:model-a'],
    maxAttempts: 2,
    timeoutSec: 30,
    backends: ['acp', 'orca']
  });
  const timeouts = [];
  const harness = makeHarness(repo, async (opts) => {
    const backend = Array.isArray(opts.config?.backends) ? opts.config.backends[0] : 'acp';
    timeouts.push({ backend, timeoutMs: opts.timeoutMs });
    return { handled: false, attempts: [{ backend, ok: false, reason: 'offline' }] };
  });
  const { agent } = makeAgent('dsh-orca-gate');
  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, 'dsh-orca-gate-cooldown.json'),
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit app');
    fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export const value = 15;\n');
    await harness.emit('tools/result', { agent, name: 'write', arguments: { file_path: 'src/app.js' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
  });
  assert.ok(timeouts.length >= 1);
  assert.equal(timeouts[0].backend, 'acp');
  assert.ok(timeouts[0].timeoutMs > 25_000, `disabled orca fallback must not reserve budget, got ${timeouts[0].timeoutMs}`);
});

test('dsh review-gate plugin fail-opens when reviewer is unavailable', async () => {
  const repo = makeRepo();
  const configPath = writeConfig(repo, { enabled: true, models: ['dsh:inherit'], maxAttempts: 2, timeoutSec: 30 });
  const harness = makeHarness(repo, async () => ({ handled: false, attempts: [{ backend: 'acp', ok: false, reason: 'offline' }] }));
  const { agent, steered } = makeAgent('session-fail');
  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, 'cooldown.json'),
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit app');
    fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export const value = 4;\n');
    await harness.emit('tools/result', { agent, name: 'write', arguments: { file_path: 'src/app.js' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(steered.length, 0, 'reviewer failure does not trap the turn');
  });
});

test('dsh review-gate adaptive partial scope downgrades OK to PARTIAL and steers with deferred files', async () => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'core'), { recursive: true });
  for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(repo, 'core', `f${i}.txt`), 'base\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'base files']);
  const configPath = writeConfig(repo, { enabled: true, models: ['dsh:inherit'], maxAttempts: 3, timeoutSec: 30, backends: ['acp'] });
  const calls = [];
  const harness = makeHarness(repo, async (opts) => {
    calls.push(opts);
    return { handled: true, backend: 'acp', text: 'OK — no issues\n- extra note: inspect edge case' };
  });
  const { agent, steered } = makeAgent('session-partial');
  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, 'cooldown.json'),
    REVIEW_GATE_SHARD_MAX_CHARS: '8000',
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit core files');
    for (let i = 1; i <= 3; i++) {
      fs.writeFileSync(path.join(repo, 'core', `f${i}.txt`), `base\n${'x'.repeat(9000)}\n`);
      await harness.emit('tools/result', { agent, name: 'edit', arguments: { file_path: `core/f${i}.txt` } }, { isError: false });
    }
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(calls.length, 1, 'reviewer runs once');
    assert.match(calls[0].prompt, /COVERAGE \/ PARTIAL SCOPE/);
    assert.equal(steered.length, 1, 'partial coverage must not be treated as OK / must steer');
    assert.match(steered[0].content[0].text, /PARTIAL — reviewed 0\/3; deferred: core\/f\d\.txt/);
    assert.match(steered[0].content[0].text, /extra note: inspect edge case/, 'partial-only steer must preserve unlabeled reviewer notes');

    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(calls.length, 2, 'partial coverage is re-reviewed within maxAttempts');
    assert.equal(steered.length, 2, 'partial coverage without findings steers again while attempts remain');
    assert.match(steered[1].content[0].text, /PARTIAL — reviewed/);
    assert.doesNotMatch(steered[1].content[0].text, /INCOMPLETE/);
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(calls.length, 3, 'maxAttempts 3 allows three shard review rounds');
    assert.equal(steered.length, 3, 'INCOMPLETE must be surfaced to the agent instead of only logged');
    assert.match(steered[2].content[0].text, /INCOMPLETE — reviewed \d+\/3 files; deferred:/);
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(steered.length, 3, 'INCOMPLETE notice must be sent only once before allowing stop');
    assert.equal(calls.length, 3, 'fail-open INCOMPLETE must not start another review round');
    const deferredLine = (steered[0].content[0].text.match(/deferred: ([^\n]+)/) || [])[1] || '';
    const deferredFiles = deferredLine.split(',').map((s) => s.trim()).filter(Boolean);
    assert.ok(deferredFiles.some((f) => calls[1].prompt.includes(f)), `round 2 must cover a deferred file from ${deferredLine}`);
    assert.ok(harness.logs.some((line) => /INCOMPLETE — reviewed \d+\/3 files; deferred:/.test(line)), harness.logs.join('\n'));
  });
});

test('dsh review-gate honors explicit maxPartialStopBlocks=0 by failing open INCOMPLETE immediately', async () => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'core'), { recursive: true });
  for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(repo, 'core', `f${i}.txt`), 'base\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'base files']);
  const configPath = writeConfig(repo, { enabled: true, models: ['dsh:inherit'], maxAttempts: 3, timeoutSec: 30, backends: ['acp'], maxPartialStopBlocks: 0 });
  const calls = [];
  const harness = makeHarness(repo, async (opts) => {
    calls.push(opts);
    return { handled: true, backend: 'acp', text: 'OK — no issues' };
  });
  const { agent, steered } = makeAgent('session-partial-zero');
  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, 'cooldown-zero.json'),
    REVIEW_GATE_SHARD_MAX_CHARS: '8000',
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit core files');
    for (let i = 1; i <= 3; i++) {
      fs.writeFileSync(path.join(repo, 'core', `f${i}.txt`), `base\n${'x'.repeat(9000)}\n`);
      await harness.emit('tools/result', { agent, name: 'edit', arguments: { file_path: `core/f${i}.txt` } }, { isError: false });
    }
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
  });
  assert.equal(calls.length, 1, 'explicit 0 must not steer a partial review round');
  assert.equal(steered.length, 1, 'INCOMPLETE notice is surfaced once');
  assert.match(steered[0].content[0].text, /INCOMPLETE — reviewed \d+\/3 files; deferred:/);
});

test('dsh review-gate adaptive coverage weights per-file diff lengths and prioritizes deferred files', async () => {
  const repo = makeRepo();
  for (const rel of ['src/huge.txt', 'src/small1.txt', 'src/small2.txt']) {
    fs.writeFileSync(path.join(repo, rel), 'base\n');
  }
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'base files']);
  const configPath = writeConfig(repo, { enabled: true, models: ['dsh:inherit'], maxAttempts: 2, timeoutSec: 30, backends: ['acp'] });
  const calls = [];
  const harness = makeHarness(repo, async (opts) => {
    calls.push(opts);
    return { handled: true, backend: 'acp', text: 'OK — no issues' };
  });
  const { agent, steered } = makeAgent('session-weighted');
  const edits = [
    ['src/huge.txt', `HUGE_DIFF_MARKER\n${'x'.repeat(12_000)}\n`],
    ['src/small1.txt', 'SMALL_ONE\n'],
    ['src/small2.txt', 'SMALL_TWO\n']
  ];
  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, 'cooldown.json'),
    REVIEW_GATE_SHARD_MAX_CHARS: '8000',
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit files');
    for (const [rel, content] of edits) {
      fs.writeFileSync(path.join(repo, rel), content);
      await harness.emit('tools/result', { agent, name: 'edit', arguments: { file_path: rel } }, { isError: false });
    }
    const files = edits.map(([rel]) => path.join(repo, rel));
    const changes = __testing.buildChanges({ cwd: repo, gitRoot: repo, files });
    const weights = __testing.computeFileWeightsFromChangesText(
      changes.rawText,
      ['src/huge.txt', 'src/small1.txt', 'src/small2.txt']
    );
    assert.ok(weights['src/huge.txt'] > weights['src/small1.txt'] * 10, `huge diff must outweigh small files: ${JSON.stringify(weights)}`);
    assert.ok(weights['src/huge.txt'] > weights['src/small2.txt'] * 10, `huge diff must outweigh small files: ${JSON.stringify(weights)}`);

    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(calls.length, 1, 'reviewer runs once');
    assert.equal(steered.length, 1, 'partial coverage steers');
    assert.match(steered[0].content[0].text, /PARTIAL — reviewed 0\/3; deferred: src\/huge\.txt, src\/small1\.txt, src\/small2\.txt/);
    assert.ok(calls[0].prompt.includes('HUGE_DIFF_MARKER'), 'huge-diff file is reviewed first');
    assert.ok((calls[0].prompt.match(/x/g) || []).length < 10_500, 'huge diff is split/restricted to the shard budget instead of inlined whole');
    assert.ok(!calls[0].prompt.includes('SMALL_ONE'), 'small files are deferred behind the huge diff');
    assert.ok(!calls[0].prompt.includes('SMALL_TWO'), 'small files are deferred behind the huge diff');

    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(calls.length, 2, 'deferred files are reviewed in the next round');
    assert.equal(steered.length, 2, 'INCOMPLETE is surfaced once for remaining deferred files');
    assert.match(steered[1].content[0].text, /INCOMPLETE — reviewed 2\/3 files; deferred: src\/huge\.txt/);
    assert.ok(calls[1].prompt.includes('SMALL_ONE'), 'deferred small file is prioritized in round 2');
    assert.ok(calls[1].prompt.includes('SMALL_TWO'), 'deferred small file is prioritized in round 2');
    assert.match(calls[1].prompt, /deferred: src\/huge\.txt/, 'huge file becomes deferred once small files are prioritized');
    assert.ok(harness.logs.some((line) => /INCOMPLETE — reviewed 2\/3 files; deferred: src\/huge\.txt/.test(line)), harness.logs.join('\n'));
  });
});

test('dsh review-gate runReview forwards budget, stall, and TTFT settings with fallback reserve', async () => {
  const repo = makeRepo();
  const configPath = writeConfig(repo, {
    enabled: true,
    models: ['dsh:model-a', 'dsh:model-b'],
    maxAttempts: 2,
    timeoutSec: 30,
    backends: ['acp']
  });
  const calls = [];
  const harness = makeHarness(repo, async (opts) => {
    calls.push(opts);
    if (calls.length === 1) {
      return { handled: false, attempts: [{ backend: 'acp', ok: false, reason: 'model quota exceeded' }] };
    }
    return { handled: true, backend: 'acp', text: 'OK — no issues' };
  });
  const { agent } = makeAgent('session-budget-opts');
  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, 'cooldown-budget-opts.json'),
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit app');
    fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export const value = 11;\n');
    await harness.emit('tools/result', { agent, name: 'write', arguments: { file_path: 'src/app.js' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
  });
  assert.equal(calls.length, 2, 'both candidate models are attempted');
  assert.equal(calls[0].runner, 'dsh');
  assert.ok(calls[0].timeoutMs > 0 && calls[0].timeoutMs < 30_000, `first attempt must reserve fallback budget: ${calls[0].timeoutMs}`);
  assert.ok(calls[0].stallTimeoutMs > 0, 'stall timeout is forwarded');
  assert.ok(calls[0].ttftTimeoutMs > 0, 'TTFT timeout is forwarded');
  assert.ok(calls[1].timeoutMs > 0 && calls[1].timeoutMs <= 30_000, `fallback attempt stays within total budget: ${calls[1].timeoutMs}`);
});

test('dsh review-gate stops starting attempts after overall timeout budget is exhausted', async () => {
  const repo = makeRepo();
  const configPath = writeConfig(repo, {
    enabled: true,
    models: ['dsh:model-a', 'dsh:model-b'],
    maxAttempts: 2,
    timeoutSec: 30,
    backends: ['acp']
  });
  const calls = [];
  const harness = makeHarness(repo, async (opts) => {
    calls.push(opts);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    return { handled: false, attempts: [{ backend: 'acp', ok: false, reason: 'slow model failure' }] };
  });
  const { agent, steered } = makeAgent('session-budget-deadline');
  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, 'cooldown-budget-deadline.json'),
    REVIEW_GATE_TIMEOUT_MS: '1500',
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit app');
    fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export const value = 12;\n');
    await harness.emit('tools/result', { agent, name: 'write', arguments: { file_path: 'src/app.js' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
  });
  assert.equal(calls.length, 1, 'no second attempt is started once the overall deadline is exhausted');
  assert.equal(steered.length, 0, 'budget exhaustion fail-opens without trapping the turn');
  assert.ok(harness.logs.some((line) => /timeout budget exhausted|reviewer unavailable/.test(line)), harness.logs.join('\n'));
});

test('dsh review-gate advances to the next split part of a single oversized file', async () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'src', 'huge.mjs'), 'base\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'base huge']);
  const configDir = fs.mkdtempSync(path.join(TMP_ROOT, 'cfg-'));
  const configPath = writeConfig(configDir, { enabled: true, models: ['dsh:inherit'], maxAttempts: 3, timeoutSec: 30, shardAttemptTimeoutSec: 20, backends: ['acp'] });
  const calls = [];
  const harness = makeHarness(repo, async (opts) => {
    calls.push(opts);
    return { handled: true, backend: 'acp', text: 'OK — no issues' };
  });
  const { agent, steered } = makeAgent('session-split-part');
  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, 'cooldown-split-part.json'),
    REVIEW_GATE_SHARD_MAX_CHARS: '8000',
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit huge file');
    fs.writeFileSync(path.join(repo, 'src', 'huge.mjs'), `HUGE_DIFF_MARKER\n${'x'.repeat(12_000)}\n`);
    await harness.emit('tools/result', { agent, name: 'edit', arguments: { file_path: 'src/huge.mjs' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].timeoutMs <= 20_000, `shardAttemptTimeoutSec must cap shard attempts, got ${calls[0].timeoutMs}`);
    assert.ok(calls[0].prompt.includes('HUGE_DIFF_MARKER'), 'round 1 reviews the first part');
    assert.equal(steered.length, 1, 'partial part coverage steers once');

    await harness.emit('tools/result', { agent, name: 'bash', arguments: { command: 'git diff' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(calls.length, 2, 'round 2 reviews the remaining part');
    assert.notEqual(calls[1].prompt, calls[0].prompt, 'next part must have different content');
    assert.ok(!calls[1].prompt.includes('HUGE_DIFF_MARKER'), 'round 2 skips the already reviewed first part');
    assert.equal(steered.length, 1, 'complete coverage accepts OK');
  });
});

test('dsh legacy timeoutSec 300 template value migrates to the 30-minute budget', async () => {
  const repo = makeRepo();
  const configPath = writeConfig(repo, {
    enabled: true,
    models: ['dsh:inherit'],
    maxAttempts: 2,
    timeoutSec: 300,
    backends: ['acp']
  });
  const calls = [];
  const harness = makeHarness(repo, async (opts) => {
    calls.push(opts);
    return { handled: true, backend: 'acp', text: 'OK — no issues' };
  });
  const { agent } = makeAgent('session-legacy-timeout');
  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, 'cooldown-legacy-timeout.json'),
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit app');
    fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export const value = 13;\n');
    await harness.emit('tools/result', { agent, name: 'write', arguments: { file_path: 'src/app.js' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
  });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].timeoutMs > 300_000, `legacy 300s config must use the 30m budget, got ${calls[0].timeoutMs}`);
  assert.ok(calls[0].timeoutMs <= 1_800_000);
});

test('dsh explicit timeoutSec 300 alongside new budget keys is not migrated', async () => {
  const repo = makeRepo();
  const configPath = writeConfig(repo, {
    enabled: true,
    models: ['dsh:inherit'],
    maxAttempts: 2,
    timeoutSec: 300,
    progressStallSec: 120,
    backends: ['acp']
  });
  const calls = [];
  const harness = makeHarness(repo, async (opts) => {
    calls.push(opts);
    return { handled: true, backend: 'acp', text: 'OK — no issues' };
  });
  const { agent } = makeAgent('session-explicit-300');
  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, 'cooldown-explicit-300.json'),
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit app');
    fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export const value = 14;\n');
    await harness.emit('tools/result', { agent, name: 'write', arguments: { file_path: 'src/app.js' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
  });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].timeoutMs <= 300_000, `explicit 300s config must stay 300s, got ${calls[0].timeoutMs}`);
});

test('dsh partial rounds with concrete findings do not consume the partial stop allowance', async () => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'core'), { recursive: true });
  for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(repo, 'core', `f${i}.txt`), 'base\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'base core']);
  const configPath = writeConfig(repo, { enabled: true, models: ['dsh:inherit'], maxAttempts: 3, timeoutSec: 30, backends: ['acp'] });
  let callNo = 0;
  const harness = makeHarness(repo, async () => {
    callNo += 1;
    if (callNo === 1) {
      return { handled: true, backend: 'acp', text: '[Medium] fix the reported bug\nPARTIAL — reviewed 0/3; deferred: core/f2.txt, core/f3.txt' };
    }
    return { handled: true, backend: 'acp', text: 'OK — no issues' };
  });
  const { agent, steered } = makeAgent('session-partial-findings');
  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, 'cooldown-partial-findings.json'),
    REVIEW_GATE_SHARD_MAX_CHARS: '8000',
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit core files');
    for (let i = 1; i <= 3; i++) {
      fs.writeFileSync(path.join(repo, 'core', `f${i}.txt`), `base\n${'y'.repeat(9000)}\n`);
      await harness.emit('tools/result', { agent, name: 'edit', arguments: { file_path: `core/f${i}.txt` } }, { isError: false });
    }
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(steered.length, 1, 'findings steer in round 1');
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(steered.length, 2, 'partial coverage without findings still consumes the extension steer');
  });
});

async function runPartialShardCase(tag, afterInitialRound) {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'core'), { recursive: true });
  for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(repo, 'core', `f${i}.txt`), 'base\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'base core']);
  const configPath = writeConfig(repo, { enabled: true, models: ['dsh:inherit'], maxAttempts: 5, timeoutSec: 30, backends: ['acp'] });
  const calls = [];
  const harness = makeHarness(repo, async (opts) => {
    calls.push(opts);
    return { handled: true, backend: 'acp', text: 'OK — no issues' };
  });
  const { agent, steered } = makeAgent(`session-${tag}`);
  const markers = [1, 2, 3].map((i) => `MARKER_F${i}`);
  await withEnv({
    REVIEW_GATE_CONFIG: configPath,
    REVIEW_GATE_PROMPT_FILE: path.join(repo, 'missing-prompt.md'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(repo, `cooldown-${tag}.json`),
    REVIEW_GATE_SHARD_MAX_CHARS: '8000',
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_TIMEOUT_MS: undefined
  }, async () => {
    await startTurn(harness, agent, 1, 'edit core files');
    for (let i = 1; i <= 3; i++) {
      fs.writeFileSync(path.join(repo, 'core', `f${i}.txt`), `MARKER_F${i}\n${'x'.repeat(9000)}\n`);
      await harness.emit('tools/result', { agent, name: 'edit', arguments: { file_path: `core/f${i}.txt` } }, { isError: false });
    }
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(calls.length, 1, 'initial partial shard review runs');
    assert.equal(steered.length, 1, 'initial partial shard review steers');
    const reviewedIndex = markers.findIndex((m) => calls[0].prompt.includes(m));
    assert.ok(reviewedIndex >= 0, `round 1 must review one of ${markers.join(', ')}`);
    await afterInitialRound({
      repo, calls, harness, agent, markers, reviewedIndex,
      rel: `core/f${reviewedIndex + 1}.txt`, marker: markers[reviewedIndex]
    });
  });
}

test('dsh errored edit invalidates reviewed partial coverage so the file is reviewed again', async () => {
  await runPartialShardCase('err-edit', async ({ repo, calls, harness, agent, reviewedIndex, rel, marker }) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.writeFileSync(path.join(repo, rel), `${marker}\nREVIEWED_AGAIN_MARKER\n${'z'.repeat(8978)}\n`);
    await harness.emit('tools/result', { agent, name: 'edit', arguments: { file_path: rel } }, { isError: true });
    for (let i = 0; i < 3; i += 1) {
      await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    }
    assert.ok(calls.slice(1).length > 0, 'next rounds run after errored edit');
    assert.ok(calls.slice(1).some((c) => c.prompt.includes('REVIEWED_AGAIN_MARKER')), `errored edit on ${rel} (file ${reviewedIndex + 1}) must require re-review`);
  });
});

test('dsh shell result with isError still invalidates reviewed coverage when file fingerprint changes', async () => {
  await runPartialShardCase('err-shell', async ({ repo, calls, harness, agent, reviewedIndex, rel, marker }) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.writeFileSync(path.join(repo, rel), `${marker}\nSHELL_ERROR_CHANGE\n${'z'.repeat(8980)}\n`);
    await harness.emit('tools/result', { agent, name: 'bash', arguments: { command: 'node -e "process.exit(1)"' } }, { isError: true });
    for (let i = 0; i < 3; i += 1) {
      await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    }
    assert.ok(calls.slice(1).length > 0, 'next rounds run after errored shell');
    assert.ok(calls.slice(1).some((c) => c.prompt.includes('SHELL_ERROR_CHANGE')), `errored shell changing ${rel} (file ${reviewedIndex + 1}) must require re-review`);
  });
});

test('dsh shell result without file changes keeps reviewed partial coverage and reviews the next shard', async () => {
  await runPartialShardCase('clean-shell', async ({ calls, harness, agent, markers, reviewedIndex }) => {
    await harness.emit('tools/result', { agent, name: 'bash', arguments: { command: 'git diff' } }, { isError: false });
    await harness.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(calls.length, 2, 'next shard review runs after no-op shell');
    assert.ok(!calls[1].prompt.includes(markers[reviewedIndex]), 'already reviewed shard must not be reviewed again after a no-op shell');
    assert.ok(markers.some((m, idx) => idx !== reviewedIndex && calls[1].prompt.includes(m)), 'round 2 must still review a deferred shard');
  });
});
