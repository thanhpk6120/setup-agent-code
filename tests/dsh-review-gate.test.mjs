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
  const ctx = {
    logger: { info() {}, warn() {} },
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
  return { ctx, emit, handlers };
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
