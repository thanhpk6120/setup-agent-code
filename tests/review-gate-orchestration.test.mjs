import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as accel from '../templates/hooks/common/review-gate-accel.mjs';
import * as backends from '../templates/hooks/common/review-gate-backends.mjs';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('warm CLI session store reuses prior session ids per model/context and expires stale entries', () => {
  const dir = tmpDir('rg-warm-');
  const file = path.join(dir, 'warm-sessions.json');
  const prev = process.env.REVIEW_GATE_WARM_SESSION_FILE;
  process.env.REVIEW_GATE_WARM_SESSION_FILE = file;
  try {
    const t0 = 1_800_000_000_000;
    const keyA = accel.buildWarmSessionKey({ cwd: dir, parentSessionId: 'host-a', model: 'claude:claude-opus-5:high', effort: 'high', agentName: 'advisor-readonly' });
    const keyB = accel.buildWarmSessionKey({ cwd: dir, parentSessionId: 'host-b', model: 'claude:claude-opus-5:high', effort: 'high', agentName: 'advisor-readonly' });
    const keyC = accel.buildWarmSessionKey({ cwd: dir, parentSessionId: 'host-a', model: 'claude:claude-sonnet-5:high', effort: 'high', agentName: 'advisor-readonly' });
    assert.notEqual(keyA, keyB);
    assert.notEqual(keyA, keyC);
    accel.saveWarmSession('omp', keyA, { sessionId: 'sess-warm-0001', model: 'm1', effort: 'high', idleTimeoutMinutes: 5, now: t0 });
    assert.equal(accel.getWarmSession('omp', keyA, { idleTimeoutMinutes: 5, now: t0 + 1000 })?.sessionId, 'sess-warm-0001');
    assert.equal(accel.getWarmSession('omp', keyB, { idleTimeoutMinutes: 5, now: t0 + 1000 }), null);
    assert.equal(accel.getWarmSession('omp', keyA, { idleTimeoutMinutes: 5, now: t0 + 6 * 60_000 }), null);
    assert.equal(accel.clearWarmSession('omp', keyA, { now: t0 + 1000 }), true);
    assert.equal(accel.getWarmSession('omp', keyA, { idleTimeoutMinutes: 5, now: t0 + 1000 }), null);
  } finally {
    if (prev === undefined) delete process.env.REVIEW_GATE_WARM_SESSION_FILE;
    else process.env.REVIEW_GATE_WARM_SESSION_FILE = prev;
  }
});

test('watchdog kills a stalled review, writes diagnostics, and resets on activity', async () => {
  const dir = tmpDir('rg-watchdog-');
  const file = path.join(dir, 'watchdog.json');
  const prev = process.env.REVIEW_GATE_WATCHDOG_FILE;
  process.env.REVIEW_GATE_WATCHDOG_FILE = file;
  try {
    let killed = 0;
    const wd = accel.createReviewWatchdog({
      runner: 'test',
      pid: 4321,
      model: 'm1',
      backend: 'cli',
      // Generous windows: timers drift under parallel full-suite load
      stallTimeoutMs: 500,
      timeoutMs: 6000,
      quiet: true,
      kill: () => { killed += 1; }
    });
    // Touch at 400ms, check at 650ms (past original 500ms deadline, before reset deadline 900ms),
    // then check at 1150ms (past reset deadline). Sample inside timer callbacks so a starved
    // event loop cannot let the watchdog run before an awaited assertion continuation.
    await new Promise((r) => setTimeout(() => { wd.touch('progress'); r(); }, 400));
    let killedAtCheck = -1;
    await new Promise((r) => setTimeout(() => { killedAtCheck = killed; r(); }, 250));
    assert.equal(killedAtCheck, 0, 'activity must reset the watchdog timer');
    await new Promise((r) => setTimeout(() => { killedAtCheck = killed; r(); }, 500));
    assert.equal(killedAtCheck, 1);
    assert.equal(wd.fired, true);
    const diag = JSON.parse(fs.readFileSync(file, 'utf8'));
    const evt = diag.events.at(-1);
    assert.equal(evt.reason, 'stalled_no_progress');
    assert.equal(evt.pid, 4321);
    assert.equal(evt.model, 'm1');
    assert.equal(evt.backend, 'cli');
    assert.equal(evt.lastActivity, 'progress');
  } finally {
    if (prev === undefined) delete process.env.REVIEW_GATE_WATCHDOG_FILE;
    else process.env.REVIEW_GATE_WATCHDOG_FILE = prev;
  }
});

test('backend failure classifier separates backend launch/method errors from model errors', () => {
  assert.equal(backends.classifyBackendFailure({ attempts: [{ backend: 'acp', reason: 'No ACP binary found for agent "claude"' }] }).level, 'backend');
  assert.equal(backends.classifyBackendFailure({ attempts: [{ backend: 'acp', reason: 'Failed to start local ACP broker' }] }).level, 'backend');
  assert.equal(backends.classifyBackendFailure({ attempts: [{ backend: 'acp', reason: 'ACP RPC error (-32601): method not found' }] }).level, 'backend');
  assert.equal(backends.classifyBackendFailure({ timeoutReason: 'ACP request timeout after 30000ms: session/new' }).level, 'backend');
  assert.equal(backends.classifyBackendFailure({ attempts: [{ backend: 'orca', reason: 'Orca runtime is not ready' }] }).level, 'backend');
  assert.equal(backends.classifyBackendFailure({ attempts: [{ backend: 'orca', reason: 'Failed to write spec file: EPERM' }] }).level, 'backend');
  assert.equal(backends.classifyBackendFailure({ attempts: [{ backend: 'orca', reason: 'Orca cannot apply effort for target opencode without an explicit model' }] }).level, 'backend');

  assert.equal(backends.classifyBackendFailure({ rateLimited: true, rateLimitReason: 'HTTP 429 RESOURCE_EXHAUSTED' }).level, 'model');
  assert.equal(backends.classifyBackendFailure({ stalled: true, timeoutReason: 'ACP stalled (no activity for 60000ms)' }).level, 'model');
  assert.equal(backends.classifyBackendFailure({ timedOut: true, timeoutReason: 'ACP request timeout after 180000ms: session/prompt' }).level, 'model');
  assert.equal(backends.classifyBackendFailure({ attempts: [{ backend: 'acp', reason: 'ACP RPC error (-32000): overloaded' }] }).level, 'model');
  assert.equal(backends.classifyBackendFailure({ attempts: [{ backend: 'orca', reason: 'Orca worker ended with state=failed: quota' }] }).level, 'model');

  assert.equal(backends.resolveWarmParentId('default', '/repo/a'), backends.resolveWarmParentId('', '/repo/a'));
  assert.notEqual(backends.resolveWarmParentId('default', '/repo/a'), backends.resolveWarmParentId('default', '/repo/b'));
  assert.equal(backends.resolveWarmParentId('host-sess-1', '/repo/a'), 'host-sess-1');
});
