import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as accel from '../templates/hooks/common/review-gate-accel.mjs';
import * as U from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rg-budget-watchdog-')));
process.on('exit', () => { try { U.trash(TMP_ROOT); } catch {} });

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(TMP_ROOT, prefix));
}

function fakeClock(start = 1_800_000_000_000) {
  let now = start;
  let seq = 0;
  const timers = [];
  return {
    now: () => now,
    setTimer(fn, ms) {
      const handle = { id: ++seq, at: now + Math.max(0, Number(ms) || 0), fn, cleared: false, unref() {} };
      timers.push(handle);
      return handle;
    },
    clearTimer(handle) {
      if (handle) handle.cleared = true;
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = timers
          .filter((t) => !t.cleared && t.at <= target)
          .sort((a, b) => (a.at - b.at) || (a.id - b.id))[0];
        if (!due) break;
        due.cleared = true;
        now = Math.max(now, due.at);
        due.fn();
      }
      now = target;
    }
  };
}

test('resolveStallTimeoutMs/Ttft/ToolGrace defaults and env overrides', () => {
  const env = {};
  assert.equal(accel.resolveStallTimeoutMs(1_810_000, env), 120_000);
  assert.equal(accel.resolveStallTimeoutMs(2_000, env), 1_000);
  assert.equal(accel.resolveStallTimeoutMs(1_810_000, { REVIEW_GATE_STALL_TIMEOUT_MS: '0' }), 0);
  assert.equal(accel.resolveStallTimeoutMs(1_810_000, { REVIEW_GATE_STALL_TIMEOUT_MS: '450' }), 450);
  assert.equal(accel.resolveStallTimeoutMs(1_810_000, { REVIEW_GATE_STALL_TIMEOUT_MS: 'bad' }), 120_000);
  assert.equal(accel.resolveStallTimeoutMs(1_810_000, { REVIEW_GATE_PROGRESS_STALL_MS: '900' }), 900);
  assert.equal(accel.resolveTtftTimeoutMs({}), 120_000);
  assert.equal(accel.resolveTtftTimeoutMs({ REVIEW_GATE_TTFT_TIMEOUT_MS: '50000' }), 50_000);
  assert.equal(accel.resolveToolGraceMs(120_000, {}), 240_000);
  assert.equal(accel.resolveWarningThresholdPct({}), 70);
});

test('resolveRunnerBudgetConfig + fallback reserve + attempt timeout math', () => {
  const defaults = accel.resolveRunnerBudgetConfig({ cfg: {}, defaultTimeoutMs: 1_810_000, env: {} });
  assert.equal(defaults.totalTimeoutMs, 1_810_000);
  assert.equal(defaults.attemptTimeoutMs, 1_800_000);
  assert.equal(defaults.shardAttemptTimeoutMs, 1_800_000);
  assert.equal(defaults.reserveRatio, 0.25);
  assert.equal(defaults.warningThresholdPct, 70);
  assert.equal(defaults.executionDeadlineMs, 1_780_000);
  assert.equal(
    accel.computeAttemptTimeoutMs({ remainingMs: 1_780_000, attemptCapMs: defaults.attemptTimeoutMs, reserveMs: accel.computeFallbackReserveMs(1_800_000, { hasFallback: true }) }),
    1_330_000,
    'default attempt must use the full 30m budget minus fallback reserve'
  );
  assert.equal(
    accel.computeAttemptTimeoutMs({ remainingMs: 450_000, attemptCapMs: defaults.attemptTimeoutMs, reserveMs: accel.computeFallbackReserveMs(1_800_000, { hasFallback: false }), minMs: 5_000 }),
    450_000,
    'last model candidate must receive the remaining reserve instead of the 5s minimum'
  );

  const cfg = accel.resolveRunnerBudgetConfig({ cfg: { timeoutSec: 900, attemptTimeoutSec: 300, shardAttemptTimeoutSec: 200, fallbackReserveRatio: 0.2, maxBatchesPerRun: 3 }, defaultTimeoutMs: 1_810_000, env: {} });
  assert.equal(cfg.totalTimeoutMs, 900_000);
  assert.equal(cfg.attemptTimeoutMs, 300_000);
  assert.equal(cfg.shardAttemptTimeoutMs, 200_000);
  assert.equal(cfg.reserveRatio, 0.2);
  assert.equal(cfg.maxBatchesPerRun, 3);

  assert.equal(accel.computeFallbackReserveMs(1_800_000, { hasFallback: true }), 450_000);
  assert.equal(accel.computeFallbackReserveMs(1_800_000, { hasFallback: false }), 0);
  assert.equal(accel.computeFallbackReserveMs(100_000, { hasFallback: true }), 50_000);

  assert.equal(accel.computeAttemptTimeoutMs({ remainingMs: 100_000, attemptCapMs: 2_000, minMs: 5_000 }), 2_000);
  assert.equal(accel.computeAttemptTimeoutMs({ remainingMs: 800, attemptCapMs: 2_000, minMs: 5_000 }), 800);
  assert.equal(accel.computeAttemptTimeoutMs({ remainingMs: 1_000_000, attemptCapMs: 600_000, reserveMs: 450_000 }), 550_000);
  assert.equal(accel.computeAttemptTimeoutMs({ remainingMs: 1_000_000, attemptCapMs: 420_000, reserveMs: 450_000 }), 420_000);
  assert.equal(accel.computeAttemptTimeoutMs({ remainingMs: 400_000, attemptCapMs: 600_000, reserveMs: 450_000, minMs: 1000 }), 1000);
});

test('progress tracker: raw chatter does not reset plateau, meaningful progress does, and watchdog is recorded', () => {
  const dir = tmpDir('tracker-');
  const diagPath = path.join(dir, 'watchdog.json');
  const clock = fakeClock();
  let kills = 0;
  const tracker = accel.createProgressTracker({
    runner: 'unit', pid: 4321, model: 'm1', backend: 'cli', timeoutMs: 600_000,
    stallTimeoutMs: 120_000, ttftTimeoutMs: 120_000, toolGraceMs: 240_000,
    kill: () => { kills += 1; },
    diagnosticPath: diagPath, quiet: true,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
  });
  clock.advance(119_000);
  assert.equal(kills, 0);
  // Meaningful progress resets plateau.
  assert.equal(tracker.note({ kind: 'thinking', thinkingChars: 50, lastActivity: 'thinking' }), true);
  clock.advance(119_000);
  assert.equal(kills, 0);
  // No meaningful event for 120s -> killed with no_meaningful_progress.
  clock.advance(2_000);
  assert.equal(kills, 1);
  const diag = JSON.parse(fs.readFileSync(diagPath, 'utf8'));
  const evt = diag.events.at(-1);
  assert.equal(evt.reason, 'no_meaningful_progress');
  assert.equal(evt.runner, 'unit');
  assert.equal(evt.stalledAfterMs, 120_000);
});

test('progress tracker: TTFT 120s without any first event fires no_first_progress', () => {
  const clock = fakeClock();
  let kills = 0;
  const tracker = accel.createProgressTracker({
    runner: 'unit', timeoutMs: 600_000, stallTimeoutMs: 120_000, ttftTimeoutMs: 120_000,
    kill: () => { kills += 1; }, quiet: true, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
  });
  clock.advance(119_999);
  assert.equal(kills, 0);
  clock.advance(1);
  assert.equal(kills, 1);
  assert.equal(tracker.fired, true);
});

test('progress tracker: waitForReady excludes CLI startup/handshake from TTFT and stall timers', () => {
  const clock = fakeClock();
  let kills = 0;
  const tracker = accel.createProgressTracker({
    runner: 'unit', timeoutMs: 600_000, stallTimeoutMs: 120_000, ttftTimeoutMs: 120_000,
    waitForReady: true,
    kill: () => { kills += 1; }, quiet: true, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
  });
  clock.advance(150_000);
  assert.equal(kills, 0, 'cold start before ready must not trigger no_first_progress');
  assert.equal(tracker.ready, false);
  assert.equal(tracker.fired, false);
  tracker.markReady();
  clock.advance(119_999);
  assert.equal(kills, 0);
  clock.advance(1);
  assert.equal(kills, 1, 'TTFT timeout starts only after ready');
});

test('progress tracker: active tool gets toolGrace (240s) before plateau kill', () => {
  const clock = fakeClock();
  let kills = 0;
  const tracker = accel.createProgressTracker({
    runner: 'unit', timeoutMs: 600_000, stallTimeoutMs: 120_000, toolGraceMs: 240_000,
    kill: () => { kills += 1; }, quiet: true, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
  });
  tracker.toolStart('read:src/app.js', { reads: 1, lastActivity: 'read app.js' });
  clock.advance(180_000);
  assert.equal(kills, 0, 'tool grace must extend past the 120s plateau');
  clock.advance(61_000);
  assert.equal(kills, 1, 'stalls after toolGraceMs without new progress');
});

test('progress tracker: repeated identical tool signature triggers repeated_tool_loop', () => {
  const dir = tmpDir('loop-');
  const diagPath = path.join(dir, 'watchdog.json');
  const clock = fakeClock();
  const tracker = accel.createProgressTracker({
    runner: 'unit', timeoutMs: 600_000, stallTimeoutMs: 120_000, toolLoopRepeat: 4, toolLoopWindowMs: 120_000,
    diagnosticPath: diagPath, quiet: true, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
  });
  for (let i = 0; i < 3; i++) {
    clock.advance(1000);
    tracker.note({ signature: 'read:src/app.js', reads: i + 1, lastActivity: 'read app.js' });
    assert.equal(tracker.fired, false);
  }
  clock.advance(1000);
  tracker.note({ signature: 'read:src/app.js', reads: 4, lastActivity: 'read app.js' });
  assert.equal(tracker.fired, true);
  const diag = JSON.parse(fs.readFileSync(diagPath, 'utf8'));
  assert.equal(diag.events.at(-1).reason, 'repeated_tool_loop');
});

test('progress tracker: repeated_tool_loop disabled by stallTimeoutMs=0 or toolLoopRepeat=0', () => {
  const clock = fakeClock();
  let kills = 0;
  const noStall = accel.createProgressTracker({
    runner: 'unit', timeoutMs: 600_000, stallTimeoutMs: 0, toolLoopRepeat: 4, toolLoopWindowMs: 120_000,
    kill: () => { kills += 1; }, quiet: true, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
  });
  for (let i = 0; i < 6; i++) {
    clock.advance(1000);
    noStall.note({ signature: 'read:src/app.js', reads: i + 1, lastActivity: 'read app.js' });
  }
  assert.equal(noStall.fired, false);
  assert.equal(kills, 0);

  const clock2 = fakeClock();
  let kills2 = 0;
  const noLoop = accel.createProgressTracker({
    runner: 'unit', timeoutMs: 600_000, stallTimeoutMs: 120_000, toolLoopRepeat: 0, toolLoopWindowMs: 120_000,
    kill: () => { kills2 += 1; }, quiet: true, now: clock2.now, setTimer: clock2.setTimer, clearTimer: clock2.clearTimer
  });
  for (let i = 0; i < 6; i++) {
    clock2.advance(1000);
    noLoop.note({ signature: 'read:src/app.js', reads: i + 1, lastActivity: 'read app.js' });
  }
  assert.equal(noLoop.fired, false);
  assert.equal(kills2, 0);
  assert.equal(accel.resolveToolLoopRepeat({ REVIEW_GATE_TOOL_LOOP_REPEAT: '0' }), 0);
  const cfg0 = accel.resolveRunnerBudgetConfig({ cfg: { timeoutSec: 60, toolLoopRepeat: 0 }, env: {} });
  assert.equal(cfg0.toolLoopRepeat, 0);
});

test('progress tracker: empty-argument tool signatures do not trigger repeated_tool_loop', () => {
  const tracker = accel.createProgressTracker({
    runner: 'unit', timeoutMs: 600_000, stallTimeoutMs: 120_000, toolLoopRepeat: 2, toolLoopWindowMs: 120_000,
    quiet: true
  });
  for (let i = 0; i < 6; i += 1) {
    tracker.toolStart('Read:', { reads: i + 1, lastActivity: 'Read' });
    tracker.toolEnd('Read:');
  }
  assert.equal(tracker.fired, false, 'missing tool input must not look like repeated identical calls');
});

test('timeout warning watcher fires once at 70% and writes watchdog warning event', () => {
  const dir = tmpDir('warning-');
  const diagPath = path.join(dir, 'watchdog.json');
  const clock = fakeClock();
  let count = 0;
  const watcher = accel.createTimeoutWarningWatcher({
    runner: 'unit', timeoutMs: 10_000, thresholdPct: 70, model: 'm1', backend: 'cli',
    coverageReviewed: 2, coverageTotal: 5, deferredCount: 3,
    diagnosticPath: diagPath, quiet: true, onWarning: () => { count += 1; },
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
  });
  assert.equal(watcher.warningMs, 7_000);
  clock.advance(6_999);
  assert.equal(count, 0);
  clock.advance(1);
  assert.equal(count, 1);
  watcher.fire();
  assert.equal(count, 1, 'warning must not duplicate');
  const diag = JSON.parse(fs.readFileSync(diagPath, 'utf8'));
  const evt = diag.events.at(-1);
  assert.equal(evt.reason, 'warning_70');
  assert.equal(evt.action, 'warning');
  assert.equal(evt.warningPct, 70);
  assert.equal(evt.coverageReviewed, 2);
  assert.equal(evt.coverageTotal, 5);
  assert.equal(evt.deferredCount, 3);
});

test('all CLI hooks block new budget/watchdog env overrides in UNSAFE_CLI_ENV_NAMES', () => {
  const files = [
    'templates/hooks/claude/review-gate.mjs',
    'templates/hooks/codex/review-gate.mjs',
    'templates/hooks/antigravity/review-gate.mjs',
    'templates/hooks/opencode/review-gate.js',
    'templates/hooks/omp/review-gate.ts'
  ];
  const required = [
    'REVIEW_GATE_PROGRESS_STALL_MS', 'REVIEW_GATE_TTFT_TIMEOUT_MS', 'REVIEW_GATE_TOOL_GRACE_MS',
    'REVIEW_GATE_TOOL_LOOP_REPEAT', 'REVIEW_GATE_TOOL_LOOP_WINDOW_MS', 'REVIEW_GATE_WARNING_THRESHOLD_PCT',
    'REVIEW_GATE_ATTEMPT_TIMEOUT_MS', 'REVIEW_GATE_SHARD_ATTEMPT_TIMEOUT_MS',
    'REVIEW_GATE_FALLBACK_RESERVE_RATIO', 'REVIEW_GATE_FALLBACK_RESERVE_FLOOR_MS',
    'REVIEW_GATE_MAX_BATCHES_PER_RUN', 'REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS',
    'REVIEW_GATE_SHARD_MAX_CHARS', 'REVIEW_GATE_OBSERVED_TOK_PER_SEC'
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const m = src.match(/const UNSAFE_CLI_ENV_NAMES = '([^']+)';/);
    assert.ok(m, `${rel} must declare UNSAFE_CLI_ENV_NAMES`);
    const names = new Set(m[1].split('|'));
    for (const name of required) assert.ok(names.has(name), `${rel} must block ${name}`);
  }
});

test('adaptive diff budget scales with observed throughput and clamps; env override works', () => {
  const fast = accel.computeAdaptiveDiffCharBudget({ attemptBudgetMs: 600_000, observedTokPerSec: 80, fixedOverheadChars: 30_000, prepackChars: 10_000, env: {} });
  assert.equal(fast, 56_000);
  const slow = accel.computeAdaptiveDiffCharBudget({ attemptBudgetMs: 600_000, observedTokPerSec: 20, fixedOverheadChars: 30_000, prepackChars: 10_000, env: {} });
  assert.equal(slow, 8_000);
  const capped = accel.computeAdaptiveDiffCharBudget({ attemptBudgetMs: 1_800_000, observedTokPerSec: 500, fixedOverheadChars: 0, prepackChars: 0, env: {} });
  assert.equal(capped, 120_000);
  const override = accel.computeAdaptiveDiffCharBudget({ attemptBudgetMs: 600_000, observedTokPerSec: 80, fixedOverheadChars: 30_000, prepackChars: 10_000, env: { REVIEW_GATE_SHARD_MAX_CHARS: '12000' } });
  assert.equal(override, 12_000);
  const shardBounded = accel.computeAdaptiveDiffCharBudget({ attemptBudgetMs: 1_800_000, shardAttemptTimeoutMs: 600_000, observedTokPerSec: 80, fixedOverheadChars: 30_000, prepackChars: 10_000, env: {} });
  assert.equal(shardBounded, 56_000, 'shard timeout must constrain adaptive sizing even when attempt budget is 30m');
  const pad = 'x'.repeat(1000);
  const splitHunks = accel.splitUnifiedDiffByHunks([
    '--- a/big.mjs',
    '+++ b/big.mjs',
    '@@ -1,3 +1,3 @@',
    ` a${pad}`,
    `-b${pad}`,
    `+c${pad}`,
    ` d${pad}`,
    '@@ -50,2 +50,2 @@',
    ` x${pad}`,
    `-y${pad}`,
    `+z${pad}`
  ].join('\n'), 5000);
  assert.equal(splitHunks.length, 2);
  assert.deepEqual(splitHunks.map((c) => c.ranges), [[{ startLine: 1, endLine: 3 }], [{ startLine: 50, endLine: 51 }]]);

  const edgeHunks = accel.splitUnifiedDiffByHunks([
    '--- a/big.mjs',
    '+++ b/big.mjs',
    '@@ -10,4 +10,4 @@',
    ` ctx-${'x'.repeat(900)}`,
    `---removed-looking-${'y'.repeat(900)}`,
    `+++added-looking-${'z'.repeat(900)}`,
    ` ctx2-${'w'.repeat(900)}`
  ].join('\n'), 2000);
  assert.deepEqual(edgeHunks.map((c) => c.ranges), [
    [{ startLine: 10, endLine: 10, hunkIndex: 0, first: 0, after: 2 }],
    [{ startLine: 11, endLine: 12, hunkIndex: 0, first: 2, after: 4 }]
  ]);

  const hunklessDiff = [
    'diff --git a/old.png b/new.png',
    'similarity index 100%',
    'rename from old.png',
    'rename to new.png'
  ].join('\n');
  const hunklessParts = accel.splitUnifiedDiffByHunks(hunklessDiff, 2000);
  assert.equal(hunklessParts.length, 1);
  assert.deepEqual(hunklessParts[0].ranges, [], 'hunk-less diff must not get a fake {1,1} range');
  const changesText = `=== GIT DIFF ===\n${hunklessDiff}`;
  const restricted = accel.restrictChangesToShard({
    text: changesText,
    rawText: changesText,
    rawDiffText: hunklessDiff,
    changedFiles: ['new.png'],
    changedFileMap: {}
  }, { files: ['new.png'], hunkRanges: [{ file: 'new.png', startLine: 1, endLine: 1 }] });
  assert.ok(restricted.text.includes('rename from old.png'), 'hunk-less diff metadata must be preserved');
});

test('priority ranking favors goal-matched and high-risk paths deterministically', () => {
  const files = ['docs/guide.md', 'core/auth/login.mjs', 'templates/hooks/random.mjs', 'random.js'];
  const ranked = accel.rankChangedFilesByPriority({
    changedFiles: files,
    userRequest: 'Fix templates/hooks/random.mjs review issue'
  });
  assert.equal(ranked[0].file, 'templates/hooks/random.mjs');
  assert.ok(ranked.findIndex((r) => r.file === 'core/auth/login.mjs') < ranked.findIndex((r) => r.file === 'docs/guide.md'));
  const again = accel.rankChangedFilesByPriority({ changedFiles: [...files].reverse(), userRequest: 'Fix templates/hooks/random.mjs review issue' });
  assert.deepEqual(again.map((r) => r.file), ranked.map((r) => r.file));
});

test('planReviewShards adaptive: packs by budget, prioritizes, and defers overflow batches', () => {
  const files = Array.from({ length: 7 }, (_, i) => `core/file-${i + 1}.mjs`);
  const weights = Object.fromEntries(files.map((f) => [f, 9_000]));
  const prevBatches = process.env.REVIEW_GATE_MAX_BATCHES_PER_RUN;
  delete process.env.REVIEW_GATE_MAX_BATCHES_PER_RUN;
  try {
    const plan = accel.planReviewShards({
      changedFiles: files,
      diffLength: 70_000,
      fileWeights: weights,
      parallelConfig: { enabled: true, mode: 'auto', maxWorkers: 3, minFiles: 3, minBytes: 25_000, synthesis: true },
      adaptive: {
        attemptBudgetMs: 600_000,
        diffCharBudget: 9_000,
        fixedOverheadChars: 0,
        prepackChars: 0,
        maxWorkers: 3,
        maxBatchesPerRun: 1,
        userRequest: 'fix file-7'
      }
    });
    assert.equal(plan.enabled, true);
    assert.equal(plan.strategy, 'budget');
    assert.equal(plan.shards.length, 3);
    assert.equal(plan.deferredFiles.length, 4);
    assert.equal(plan.coverage.partial, true);
    assert.equal(plan.reviewedFiles.length, 3);
    assert.equal(plan.priorityFiles[0], 'core/file-7.mjs');
    assert.ok(!plan.reviewedFiles.includes(plan.deferredFiles[0]) || plan.reviewedFiles.length + plan.deferredFiles.length === 7);
  } finally {
    if (prevBatches === undefined) delete process.env.REVIEW_GATE_MAX_BATCHES_PER_RUN;
    else process.env.REVIEW_GATE_MAX_BATCHES_PER_RUN = prevBatches;
  }
});

test('planReviewShards adaptive: shardAttemptTimeoutMs sizes shards and splits an oversized single file', () => {
  const prevBatches = process.env.REVIEW_GATE_MAX_BATCHES_PER_RUN;
  delete process.env.REVIEW_GATE_MAX_BATCHES_PER_RUN;
  try {
    const base = {
      changedFiles: ['core/big.mjs'],
      diffLength: 120_000,
      fileWeights: { 'core/big.mjs': 120_000 },
      parallelConfig: { enabled: true, mode: 'auto', maxWorkers: 2, minFiles: 3, minBytes: 25_000, synthesis: true },
      adaptive: {
        attemptBudgetMs: 1_800_000,
        shardAttemptTimeoutMs: 300_000,
        snapshots: { 'core/big.mjs': { lines: 300 } },
        maxWorkers: 2,
        maxBatchesPerRun: 3
      }
    };
    const plan = accel.planReviewShards(base);
    assert.equal(plan.enabled, true);
    assert.equal(plan.strategy, 'budget');
    assert.equal(plan.adaptive.diffCharBudget, 48_000);
    assert.equal(plan.adaptive.shardAttemptTimeoutMs, 300_000);
    assert.equal(plan.shards.length, 3);
    assert.ok(plan.shards.every((s) => s.files.length === 1 && s.files[0] === 'core/big.mjs'));
    assert.deepEqual(
      plan.shards.map((s) => s.hunkRanges[0].startLine),
      [1, 101, 201]
    );
    assert.equal(plan.coverage.partial, false);
    assert.deepEqual(plan.reviewedFiles, ['core/big.mjs']);

    const partial = accel.planReviewShards({
      ...base,
      changedFiles: ['core/big.mjs', 'core/other.mjs'],
      diffLength: 121_000,
      fileWeights: { 'core/big.mjs': 120_000, 'core/other.mjs': 1_000 },
      adaptive: {
        ...base.adaptive,
        maxBatchesPerRun: 1,
        snapshots: { 'core/big.mjs': { lines: 300 }, 'core/other.mjs': { lines: 10 } }
      }
    });
    assert.equal(partial.enabled, true);
    assert.equal(partial.shards.length, 2);
    assert.equal(partial.coverage.partial, true);
    assert.deepEqual(partial.deferredFiles, ['core/other.mjs']);
    assert.deepEqual(partial.reviewedFiles, ['core/big.mjs']);
  } finally {
    if (prevBatches === undefined) delete process.env.REVIEW_GATE_MAX_BATCHES_PER_RUN;
    else process.env.REVIEW_GATE_MAX_BATCHES_PER_RUN = prevBatches;
  }
});

test('planReviewShards bounds split chunks to the batch limit without exceeding diff budget', () => {
  const hunkStarts = [1, 100, 200, 300];
  const rawDiff = [
    'diff --git a/core/huge.mjs b/core/huge.mjs',
    '--- a/core/huge.mjs',
    '+++ b/core/huge.mjs',
    ...hunkStarts.flatMap((n) => [`@@ -${n},2 +${n},2 @@`, `+${'A'.repeat(5000)}`])
  ].join('\n');
  const plan = accel.planReviewShards({
    changedFiles: ['core/huge.mjs'],
    diffLength: rawDiff.length,
    fileWeights: { 'core/huge.mjs': rawDiff.length },
    parallelConfig: { enabled: true, mode: 'auto', maxWorkers: 2, minFiles: 3, minBytes: 25_000, synthesis: true },
    adaptive: {
      attemptBudgetMs: 1_800_000,
      diffCharBudget: 8_000,
      maxWorkers: 2,
      maxBatchesPerRun: 1,
      fileDiffs: { 'core/huge.mjs': rawDiff }
    }
  });
  assert.equal(plan.enabled, true);
  assert.ok(plan.shards.length <= 2, `batch limit must bound chunks, got ${plan.shards.length}`);
  assert.ok(plan.shards.every((s) => s.weight <= 8_000), 'each selected shard must respect diffCharBudget');
  const coveredHunks = new Set(plan.shards.flatMap((s) => (s.hunkRanges || []).map((r) => r.startLine)));
  assert.deepEqual([...coveredHunks].sort((a, b) => a - b), [1, 100], 'only budget-fitting hunks are selected in the first batch');
  assert.equal(plan.coverage.partial, true);
  assert.deepEqual(plan.deferredFiles, ['core/huge.mjs']);

  const allChunks = accel.splitUnifiedDiffByHunks(rawDiff, 12_000, { maxParts: 2 });
  assert.equal(allChunks.length, 2);
  assert.ok(allChunks.every((c) => c.chars <= 12_000), 'grouping extra chunks must respect maxChars');
  const groupedHunks = allChunks.flatMap((c) => c.ranges.map((r) => r.startLine));
  assert.deepEqual(groupedHunks, hunkStarts, 'grouping preserves all hunks when they fit the char budget');

  const basePlanInput = {
    changedFiles: ['core/huge.mjs'],
    diffLength: rawDiff.length,
    fileWeights: { 'core/huge.mjs': rawDiff.length },
    parallelConfig: { enabled: true, mode: 'auto', maxWorkers: 2, minFiles: 3, minBytes: 25_000, synthesis: true },
    adaptive: {
      attemptBudgetMs: 1_800_000,
      diffCharBudget: 8_000,
      maxWorkers: 2,
      maxBatchesPerRun: 1,
      fileDiffs: { 'core/huge.mjs': rawDiff }
    }
  };
  const firstReviewedParts = plan.reviewedParts || [];
  assert.deepEqual(
    firstReviewedParts.map((k) => JSON.parse(k.slice(k.indexOf('[')))[0].startLine),
    [1, 100],
    'checkpoint coverage records the reviewed hunk parts'
  );
  const snapshots = { 'core/huge.mjs': { sha256: 'sha-huge' } };
  const priorCkpt = {
    status: 'done',
    files: snapshots,
    coverage: { reviewedFiles: ['core/huge.mjs'], reviewedParts: firstReviewedParts, deferredFiles: ['core/huge.mjs'], totalFiles: 1 }
  };
  const resumed = accel.planReviewShards({
    ...basePlanInput,
    adaptive: {
      ...basePlanInput.adaptive,
      snapshots,
      priorReviewedParts: accel.resolvePriorReviewedParts(priorCkpt, snapshots),
      priorDeferredFiles: ['core/huge.mjs']
    }
  });
  assert.equal(resumed.enabled, true);
  assert.deepEqual(
    resumed.shards.map((s) => s.hunkRanges[0].startLine).sort((a, b) => a - b),
    [200, 300],
    'next batch reviews only parts not yet checkpointed'
  );
  assert.equal(resumed.coverage.partial, false, 'all parts covered after second batch');
  assert.deepEqual(resumed.deferredFiles, []);
  assert.deepEqual(resumed.reviewedFiles, ['core/huge.mjs']);
  assert.equal(accel.resolvePriorReviewedParts({ ...priorCkpt, files: { 'core/huge.mjs': { sha256: 'changed' } } }, snapshots).length, 0);

  const rawDiff3 = [
    'diff --git a/core/huge.mjs b/core/huge.mjs',
    '--- a/core/huge.mjs',
    '+++ b/core/huge.mjs',
    ...hunkStarts.slice(0, 3).flatMap((n) => [`@@ -${n},2 +${n},2 @@`, `+${'A'.repeat(5000)}`])
  ].join('\n');
  const base3 = {
    ...basePlanInput,
    diffLength: rawDiff3.length,
    fileWeights: { 'core/huge.mjs': rawDiff3.length },
    adaptive: { ...basePlanInput.adaptive, fileDiffs: { 'core/huge.mjs': rawDiff3 } }
  };
  const first3 = accel.planReviewShards(base3);
  const prior3 = {
    status: 'done',
    files: snapshots,
    coverage: { reviewedFiles: [], reviewedParts: first3.reviewedParts, deferredFiles: ['core/huge.mjs'], totalFiles: 1 }
  };
  const remaining = accel.planReviewShards({
    ...base3,
    adaptive: {
      ...base3.adaptive,
      snapshots,
      priorReviewedParts: accel.resolvePriorReviewedParts(prior3, snapshots),
      priorDeferredFiles: ['core/huge.mjs']
    }
  });
  assert.equal(remaining.enabled, true, 'final single part must keep the adaptive plan');
  assert.equal(remaining.shards.length, 1);
  assert.equal(remaining.shards[0].hunkRanges[0].startLine, 200);
  assert.deepEqual(remaining.reviewedFiles, ['core/huge.mjs']);
  assert.deepEqual(remaining.deferredFiles, []);
  assert.equal(remaining.coverage.partial, false);
});

test('reconcileShardCoverage converts budget-skipped shards to deferred/PARTIAL coverage', () => {
  const shard1 = { id: 'shard-1', files: ['core/a.mjs'], label: 'a' };
  const shard2 = { id: 'shard-2', files: ['core/b.mjs'], label: 'b' };
  const plan = {
    shards: [shard1, shard2],
    reviewedFiles: ['core/a.mjs', 'core/b.mjs'],
    reviewedParts: ['file:core/a.mjs', 'file:core/b.mjs'],
    deferredFiles: [],
    totalFiles: 2,
    coverage: { totalFiles: 2, reviewedFiles: ['core/a.mjs', 'core/b.mjs'], deferredFiles: [], partial: false }
  };
  const outputs = [
    { id: 'shard-1', files: ['core/a.mjs'], failed: false, text: 'OK — no issues' },
    { id: 'shard-2', files: ['core/b.mjs'], failed: false, deferred: true, shard: shard2, text: '', error: 'Review budget exhausted' }
  ];
  const { deferredShards, completedOutputs } = accel.reconcileShardCoverage(plan, outputs);
  assert.equal(deferredShards.length, 1);
  assert.equal(completedOutputs.length, 1);
  assert.deepEqual(plan.reviewedFiles, ['core/a.mjs']);
  assert.deepEqual(plan.reviewedParts, ['file:core/a.mjs']);
  assert.deepEqual(plan.deferredFiles, ['core/b.mjs']);
  assert.equal(plan.coverage.partial, true);
  assert.equal(plan.coverage.totalFiles, 2);

  const nonAdaptiveShard1 = { id: 'shard-1', files: ['core/a.mjs'], label: 'a' };
  const nonAdaptiveShard2 = { id: 'shard-2', files: ['core/b.mjs'], label: 'b' };
  const nonAdaptivePlan = { shards: [nonAdaptiveShard1, nonAdaptiveShard2], deferredFiles: [], reviewedFiles: undefined, reviewedParts: undefined, totalFiles: undefined };
  const nonAdaptiveOutputs = [
    { id: 'shard-1', files: ['core/a.mjs'], failed: false, text: 'OK — no issues' },
    { id: 'shard-2', files: ['core/b.mjs'], failed: false, deferred: true, shard: nonAdaptiveShard2, text: '' }
  ];
  accel.reconcileShardCoverage(nonAdaptivePlan, nonAdaptiveOutputs);
  assert.deepEqual(nonAdaptivePlan.reviewedFiles, ['core/a.mjs']);
  assert.deepEqual(nonAdaptivePlan.reviewedParts, ['file:core/a.mjs']);
  assert.deepEqual(nonAdaptivePlan.deferredFiles, ['core/b.mjs']);
  assert.equal(nonAdaptivePlan.totalFiles, 2);
  assert.equal(nonAdaptivePlan.coverage.partial, true);
});

test('reconcileShardCoverage keeps hunk-split files fail-closed and does not defer perspective files covered by another shard', () => {
  const part1 = {
    id: 'shard-1', files: ['core/big.mjs'], label: 'big part 1',
    filePart: { file: 'core/big.mjs', part: 1, total: 2 },
    hunkRanges: [{ file: 'core/big.mjs', startLine: 1, endLine: 2 }]
  };
  const part2 = {
    id: 'shard-2', files: ['core/big.mjs'], label: 'big part 2',
    filePart: { file: 'core/big.mjs', part: 2, total: 2 },
    hunkRanges: [{ file: 'core/big.mjs', startLine: 100, endLine: 101 }]
  };
  const partKeys = [part1, part2].flatMap((s) => accel.adaptiveShardCoverageKeys(s));
  const plan = {
    shards: [part1, part2],
    reviewedFiles: ['core/big.mjs'],
    reviewedParts: partKeys,
    deferredFiles: [],
    totalFiles: 1,
    coverage: { totalFiles: 1, reviewedFiles: ['core/big.mjs'], deferredFiles: [], partial: false }
  };
  accel.reconcileShardCoverage(plan, [
    { id: 'shard-1', files: ['core/big.mjs'], failed: false, text: 'OK — no issues', shard: part1 },
    { id: 'shard-2', files: ['core/big.mjs'], failed: false, deferred: true, shard: part2, text: '' }
  ]);
  assert.deepEqual(plan.reviewedParts, [partKeys[0]], 'only the completed part is checkpointed');
  assert.deepEqual(plan.reviewedFiles, [], 'a partially reviewed file must not be marked fully reviewed');
  assert.deepEqual(plan.deferredFiles, ['core/big.mjs']);
  assert.equal(plan.coverage.partial, true);
  assert.equal(plan.coverage.totalFiles, 1);

  const p1 = { id: 'p-1', files: ['core/a.mjs', 'core/b.mjs'], focus: 'security' };
  const p2 = { id: 'p-2', files: ['core/a.mjs', 'core/b.mjs'], focus: 'correctness' };
  const perspectivePlan = { shards: [p1, p2], deferredFiles: [], reviewedFiles: undefined, reviewedParts: undefined };
  accel.reconcileShardCoverage(perspectivePlan, [
    { id: 'p-1', files: ['core/a.mjs', 'core/b.mjs'], failed: false, text: 'OK — no issues', shard: p1 },
    { id: 'p-2', files: ['core/a.mjs', 'core/b.mjs'], failed: false, deferred: true, shard: p2, text: '' }
  ]);
  assert.deepEqual(perspectivePlan.reviewedFiles, ['core/a.mjs', 'core/b.mjs']);
  assert.deepEqual(perspectivePlan.deferredFiles, [], 'files covered by a completed perspective shard are not deferred');
  assert.equal(perspectivePlan.coverage.partial, false);

  const adaptiveSnapshot = accel.snapshotShardPlanCoverage(plan);
  plan.reviewedFiles = [];
  plan.reviewedParts = [];
  plan.deferredFiles = ['core/big.mjs'];
  plan.coverage = { totalFiles: 9, reviewedFiles: [], deferredFiles: ['core/big.mjs'], partial: true };
  accel.restoreShardPlanCoverage(plan, adaptiveSnapshot);
  assert.deepEqual(plan.reviewedParts, [partKeys[0]]);
  assert.deepEqual(plan.reviewedFiles, []);
  assert.equal(plan.coverage.totalFiles, 1);
  assert.deepEqual(plan.coverage.reviewedFiles, []);
  const plainPlan = { shards: [p1], deferredFiles: [] };
  const plainSnapshot = accel.snapshotShardPlanCoverage(plainPlan);
  accel.restoreShardPlanCoverage(plainPlan, plainSnapshot);
  assert.equal('reviewedFiles' in plainPlan, false);
  assert.equal('reviewedParts' in plainPlan, false);
});

test('buildPriorPartialFindingsBlock strips PARTIAL status lines and only injects real prior findings', () => {
  const base = { verdict: 'PARTIAL — reviewed 1/2; deferred: b.js', coverage: { deferredFiles: ['b.js'] } };
  assert.equal(
    accel.buildPriorPartialFindingsBlock({ ...base, findings: 'PARTIAL — reviewed 1/2; deferred: b.js' }),
    'Prior partial review deferred files: b.js',
    'status-only prior round must not re-inject the PARTIAL verdict line'
  );
  assert.equal(
    accel.buildPriorPartialFindingsBlock({ ...base, findings: 'OK — no issues\nPARTIAL — reviewed 1/2; deferred: b.js' }),
    'Prior partial review deferred files: b.js'
  );
  const block = accel.buildPriorPartialFindingsBlock({
    ...base,
    findings: '[High] src/a.js:12 fix race\n\nPARTIAL — reviewed 1/2; deferred: b.js'
  });
  assert.match(block, /^=== PRIOR PARTIAL ROUND FINDINGS/);
  assert.match(block, /\[High\] src\/a\.js:12 fix race/);
  assert.doesNotMatch(block, /\bPARTIAL\s*—\s*reviewed\s+1\/2/);
  assert.equal(accel.buildPriorPartialFindingsBlock({ ...base, coverage: { deferredFiles: [] }, findings: '[High] x' }), '');
});

test('resolvePriorReviewedFiles/Parts skip prior coverage when checkpoint still has open findings', () => {
  const snapshots = { 'core/a.mjs': { sha256: 'sha-a' }, 'core/b.mjs': { sha256: 'sha-b' } };
  const files = snapshots;
  const cleanCkpt = {
    status: 'done',
    verdict: 'PARTIAL — reviewed 1/2; deferred: core/b.mjs',
    findings: 'PARTIAL — reviewed 1/2; deferred: core/b.mjs',
    files,
    coverage: { reviewedFiles: ['core/a.mjs'], reviewedParts: ['file:core/a.mjs'], deferredFiles: ['core/b.mjs'] }
  };
  assert.deepEqual(accel.resolvePriorReviewedFiles(cleanCkpt, snapshots), ['core/a.mjs']);
  assert.deepEqual(accel.resolvePriorReviewedParts(cleanCkpt, snapshots), ['file:core/a.mjs']);
  const findingsCkpt = {
    ...cleanCkpt,
    verdict: 'Issues found (High: 1)',
    findings: '[High] core/a.mjs:1 fix bug'
  };
  assert.deepEqual(accel.resolvePriorReviewedFiles(findingsCkpt, snapshots), [], 'files with open findings must be re-reviewed');
  assert.deepEqual(accel.resolvePriorReviewedParts(findingsCkpt, snapshots), [], 'parts with open findings must be re-reviewed');
});

test('hasRunnableBackendAfter respects skipped orca/cli backends', () => {
  const nonCross = { isCrossAgent: false };
  const cross = { isCrossAgent: true };
  assert.equal(accel.hasRunnableBackendAfter(['cli', 'acp'], 0, { candidateSpec: nonCross, allowUnenforcedOrca: false }), true);
  assert.equal(accel.hasRunnableBackendAfter(['acp', 'orca'], 0, { candidateSpec: nonCross, allowUnenforcedOrca: false }), false);
  assert.equal(accel.hasRunnableBackendAfter(['acp', 'orca'], 0, { candidateSpec: nonCross, allowUnenforcedOrca: true }), true);
  assert.equal(accel.hasRunnableBackendAfter(['acp', 'cli'], 0, { candidateSpec: cross, allowUnenforcedOrca: false }), false);
});

test('adaptiveShardingEnabled stays enabled for default acp/orca/cli config and resolveDisplayTimeoutSec reflects cfg/env', () => {
  assert.equal(accel.adaptiveShardingEnabled({ cfg: {}, routeBackends: ['acp', 'orca', 'cli'] }), true);
  assert.equal(accel.adaptiveShardingEnabled({ cfg: {}, routeBackends: ['cli'] }), true);
  assert.equal(accel.adaptiveShardingEnabled({ cfg: {}, routeBackends: ['acp', 'orca'] }), false);
  assert.equal(accel.adaptiveShardingEnabled({ cfg: { partialCoverage: false }, routeBackends: ['cli'] }), false);
  assert.equal(accel.resolveDisplayTimeoutSec({ cfg: {}, defaultTimeoutSec: 1800, env: {} }), 1800);
  assert.equal(accel.resolveDisplayTimeoutSec({ cfg: { timeoutSec: 600 }, defaultTimeoutSec: 1800, env: {} }), 600);
  assert.equal(accel.resolveDisplayTimeoutSec({ cfg: { timeoutSec: 600 }, defaultTimeoutSec: 1800, env: { REVIEW_GATE_TIMEOUT_MS: '90000' } }), 90);
});

test('extractFileDiffMap and restrictChangesToShard filter split hunk shards without overlap', () => {
  const hunkStarts = [1, 100, 200, 300];
  const hunkHeaders = hunkStarts.map((n) => `@@ -${n},2 +${n},2 @@`);
  const rawDiff = [
    'diff --git a/core/big.mjs b/core/big.mjs',
    'index 1111111..2222222 100644',
    '--- a/core/big.mjs',
    '+++ b/core/big.mjs',
    ...hunkStarts.flatMap((n) => [`@@ -${n},2 +${n},2 @@`, `+${'A'.repeat(5000)}`])
  ].join('\n');

  const diffMap = accel.extractFileDiffMap(rawDiff);
  assert.deepEqual(Object.keys(diffMap), ['core/big.mjs']);
  assert.equal(diffMap['core/big.mjs'], rawDiff);

  const quotedMap = accel.extractFileDiffMap([
    'diff --git "a/dir with space/big file.mjs" "b/dir with space/big file.mjs"',
    '--- "a/dir with space/big file.mjs"',
    '+++ "b/dir with space/big file.mjs"',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    'diff --git a/core\\win.mjs b/core\\win.mjs',
    '--- a/core\\win.mjs',
    '+++ b/core\\win.mjs',
    '@@ -1 +1 @@',
    '-c',
    '+d',
    'diff --git "a/dir/ghi\\303\\251.md" "b/dir/ghi\\303\\251.md"',
    '--- "a/dir/ghi\\303\\251.md"',
    '+++ "b/dir/ghi\\303\\251.md"',
    '@@ -1 +1 @@',
    '-e',
    '+f'
  ].join('\n'));
  assert.ok(quotedMap['dir with space/big file.mjs']);
  assert.ok(quotedMap['core/win.mjs']);
  assert.ok(quotedMap['dir/ghié.md'], 'octal UTF-8 bytes in git-quoted paths must decode correctly');

  const plan = accel.planReviewShards({
    changedFiles: ['core/big.mjs'],
    diffLength: rawDiff.length,
    fileWeights: { 'core/big.mjs': rawDiff.length },
    parallelConfig: { enabled: true, mode: 'auto', maxWorkers: 3, minFiles: 3, minBytes: 25_000, synthesis: true },
    adaptive: {
      attemptBudgetMs: 1_800_000,
      shardAttemptTimeoutMs: 300_000,
      diffCharBudget: 9_000,
      maxWorkers: 3,
      maxBatchesPerRun: 2,
      fileDiffs: { 'core/big.mjs': rawDiff }
    }
  });
  assert.equal(plan.enabled, true);
  assert.equal(plan.shards.length, hunkHeaders.length);

  const changes = {
    rawDiffText: rawDiff,
    text: [
      '=== GIT DIFF ===',
      rawDiff,
      '',
      '=== GIT DIFF STAT ===',
      ' core/big.mjs | 2 ++',
      '',
      '=== NEW FILE (untracked): core/other.mjs ===',
      'other-content'
    ].join('\n'),
    changedFiles: ['core/big.mjs'],
    changedFileMap: { 'core/big.mjs': { rel: 'core/big.mjs' } },
    truncated: false,
    partial: false,
    patchPath: '/tmp/old.patch',
    patchCapped: true
  };

  const seenHeaders = new Set();
  for (const shard of plan.shards) {
    const restricted = accel.restrictChangesToShard(changes, shard);
    assert.equal(restricted.partial, true);
    assert.equal(restricted.truncated, false);
    assert.equal(restricted.patchPath, null);
    assert.equal(restricted.patchCapped, false);
    const ownHeader = restricted.rawDiffText.split('\n').find((l) => l.startsWith('@@ '));
    assert.ok(ownHeader, `shard ${shard.id} must keep exactly one hunk`);
    const rawHunks = restricted.rawDiffText.split('\n').filter((l) => l.startsWith('@@ '));
    assert.equal(rawHunks.length, 1, `rawDiffText must keep one hunk: ${JSON.stringify(rawHunks)}`);
    seenHeaders.add(ownHeader);
    assert.ok(restricted.text.includes(ownHeader));
    assert.ok(restricted.text.includes('=== GIT DIFF STAT ==='));
    assert.ok(restricted.text.includes('=== NEW FILE (untracked): core/other.mjs ==='));
    const prompt = accel.buildDeterministicReviewPrompt(restricted, {
      coverage: { partial: true, reviewedFiles: ['core/big.mjs'], deferredFiles: [], totalFiles: 1 }
    });
    assert.ok(prompt.includes(ownHeader));
    for (const other of hunkHeaders) {
      if (other === ownHeader) continue;
      assert.ok(!restricted.rawDiffText.includes(other), `${shard.id} leaked hunk ${other}`);
      assert.ok(!restricted.text.includes(other), `${shard.id} text leaked hunk ${other}`);
      assert.ok(!prompt.includes(other), `${shard.id} prompt leaked hunk ${other}`);
    }
  }
  assert.deepEqual([...seenHeaders].sort(), [...hunkHeaders].sort(), 'all hunks must be covered with no duplicates');

  const lines = Array.from({ length: 20 }, (_, i) => `L${i + 1}`);
  const untrackedChanges = {
    rawDiffText: '',
    text: [
      '=== NEW FILE (untracked): core/new.mjs ===',
      ...lines,
      '',
      '=== FILE (no git diff): core/unrelated.mjs ===',
      'keep-me'
    ].join('\n'),
    changedFiles: ['core/new.mjs'],
    changedFileMap: { 'core/new.mjs': { rel: 'core/new.mjs' } },
    truncated: false,
    partial: false,
    patchPath: null,
    patchCapped: false
  };
  const restrictedUntracked = accel.restrictChangesToShard(untrackedChanges, {
    files: ['core/new.mjs'],
    filePart: { file: 'core/new.mjs', part: 1, total: 4 },
    hunkRanges: [{ file: 'core/new.mjs', startLine: 5, endLine: 8 }]
  });
  assert.equal(restrictedUntracked.partial, true);
  assert.equal(restrictedUntracked.rawDiffText, '');
  assert.match(restrictedUntracked.text, /=== FILE \(shard lines 5-8\): core\/new\.mjs ===\nL5\nL6\nL7\nL8/);
  assert.ok(!/\nL1\n/.test(restrictedUntracked.text));
  assert.ok(restrictedUntracked.text.includes('=== FILE (no git diff): core/unrelated.mjs ===\nkeep-me'));
});

test('restrictChangesToShard keeps $-patterns, shifted old/new deletions, and deletion-only hunks', () => {
  const rawDiff = [
    'diff --git a/core/offset.mjs b/core/offset.mjs',
    '--- a/core/offset.mjs',
    '+++ b/core/offset.mjs',
    '@@ -100,3 +105,4 @@',
    '-old-one',
    '-old-two',
    '-old-three',
    '+new-one $& literal and $$ marker',
    '+new-two',
    '+new-three',
    '+new-four',
    '@@ -10,4 +10,0 @@',
    '-del-one',
    '-del-two',
    '-del-three',
    '-del-four'
  ].join('\n');
  const changes = {
    rawDiffText: rawDiff,
    text: rawDiff,
    changedFiles: ['core/offset.mjs'],
    changedFileMap: { 'core/offset.mjs': { rel: 'core/offset.mjs' } },
    truncated: false,
    partial: false,
    patchPath: null,
    patchCapped: false
  };
  const tailDiff = ['diff --git a/src/x.js b/src/x.js', '--- a/src/x.js', '+++ b/src/x.js', '@@ -1,3 +1 @@', ' context', '-deleted-one', '-deleted-two'].join('\n');
  const tail = accel.restrictChangesToShard({ rawDiffText: tailDiff, text: tailDiff.slice(0, tailDiff.indexOf('-deleted-one')), truncated: true, changedFiles: ['src/x.js'] }, {
    files: ['src/x.js'], filePart: { file: 'src/x.js', part: 1, total: 2 }, hunkRanges: [{ startLine: 1, endLine: 1 }]
  });
  assert.match(tail.text, /-deleted-one\n-deleted-two/);
  const shifted = accel.restrictChangesToShard(changes, {
    id: 'shard-1',
    files: ['core/offset.mjs'],
    filePart: { file: 'core/offset.mjs', part: 1, total: 2 },
    hunkRanges: [{ file: 'core/offset.mjs', startLine: 105, endLine: 108 }]
  });
  assert.ok(shifted.text.includes('new-one $& literal and $$ marker'), 'replacement must not expand $&/$$ in diff content');
  for (const removed of ['-old-one', '-old-two', '-old-three']) {
    assert.ok(shifted.text.includes(removed), `offset hunk must retain deleted line ${removed}`);
  }
  assert.ok(!shifted.text.includes('@@ -10,4 +10,0 @@'), 'unrelated deletion hunk must be dropped');

  const deletionOnly = accel.restrictChangesToShard(changes, {
    id: 'shard-2',
    files: ['core/offset.mjs'],
    filePart: { file: 'core/offset.mjs', part: 2, total: 2 },
    hunkRanges: [{ file: 'core/offset.mjs', startLine: 10, endLine: 10 }]
  });
  for (const removed of ['-del-one', '-del-two', '-del-three', '-del-four']) {
    assert.ok(deletionOnly.text.includes(removed), `deletion-only hunk must retain ${removed}`);
  }
  assert.ok(!deletionOnly.text.includes('+new-one'), 'additions from the other hunk must be dropped');

  const splitHunkDiff = [
    'diff --git a/core/split.mjs b/core/split.mjs',
    '--- a/core/split.mjs',
    '+++ b/core/split.mjs',
    '@@ -10,4 +10,4 @@',
    '-keep-old',
    '+keep-new',
    ' ctx-a',
    ' ctx-b',
    ' ctx-c'
  ].join('\n');
  const splitRestricted = accel.restrictChangesToShard({
    rawDiffText: splitHunkDiff,
    text: splitHunkDiff,
    changedFiles: ['core/split.mjs'],
    changedFileMap: { 'core/split.mjs': { rel: 'core/split.mjs' } },
    truncated: false,
    partial: false,
    patchPath: null,
    patchCapped: false
  }, {
    id: 'shard-split-hunk',
    files: ['core/split.mjs'],
    filePart: { file: 'core/split.mjs', part: 1, total: 2 },
    hunkRanges: [{ file: 'core/split.mjs', startLine: 11, endLine: 12 }]
  });
  assert.match(splitRestricted.text, /@@ -11,2 \+11,2 @@/, 'partially filtered hunk header must reflect kept line positions');
  assert.ok(splitRestricted.text.includes('ctx-a') && splitRestricted.text.includes('ctx-b'));
  assert.ok(!splitRestricted.text.includes('keep-new') && !splitRestricted.text.includes('ctx-c'));

  const noDiffDir = tmpDir('rg-no-diff-');
  const noDiffAbs = path.join(noDiffDir, 'big.mjs');
  fs.writeFileSync(noDiffAbs, Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join('\n'));
  const noDiffRestricted = accel.restrictChangesToShard({
    rawDiffText: '',
    text: '=== FILE (no git diff): core/big.mjs ===\nline-1',
    changedFiles: ['core/big.mjs'],
    changedFileMap: { 'core/big.mjs': { rel: 'core/big.mjs', abs: noDiffAbs } },
    truncated: true,
    partial: false,
    patchPath: null,
    patchCapped: false
  }, {
    id: 'shard-nodiff',
    files: ['core/big.mjs'],
    filePart: { file: 'core/big.mjs', part: 2, total: 3 },
    hunkRanges: [{ file: 'core/big.mjs', startLine: 5, endLine: 8 }]
  });
  assert.match(noDiffRestricted.text, /=== FILE \(shard lines 5-8\) ===/);
  assert.match(noDiffRestricted.text, /line-5/);
  assert.doesNotMatch(noDiffRestricted.text, /line-1/);
});

test('split deletion-only hunks keep each deleted line exactly once, including +0,0', () => {
  const removed = Array.from({ length: 150 }, (_, i) => `-removed-${i}-${'x'.repeat(50)}`);
  const rawDiffText = ['diff --git a/src/d.js b/src/d.js', '--- a/src/d.js', '+++ /dev/null', '@@ -1,150 +0,0 @@', ...removed].join('\n');
  const parts = accel.splitUnifiedDiffByHunks(rawDiffText, 2200);
  assert.ok(parts.length > 1);
  const lines = parts.flatMap(({ ranges }) => accel.restrictChangesToShard({ text: 'cut', rawDiffText }, {
    files: ['src/d.js'], hunkRanges: ranges
  }).text.split('\n').filter((line) => line.startsWith('-removed-')));
  assert.deepEqual(lines, removed);
  const key = 'repo#abcdef/src/d.js#1/2:[]';
  const files = { 'repo#abcdef/src/d.js': { sha256: 'same' } };
  assert.deepEqual(accel.resolvePriorReviewedParts({ status: 'done', files, coverage: { reviewedParts: [key] } }, files), [key]);
});

test('restrictChangesToShard uses full rawDiffText when changes.text is truncated', () => {
  const rawDiff = [
    'diff --git a/core/truncated.mjs b/core/truncated.mjs',
    '--- a/core/truncated.mjs',
    '+++ b/core/truncated.mjs',
    '@@ -1,2 +1,2 @@',
    '-first-old',
    '+FIRST_HUNK_MARKER',
    ' ctx-one',
    '@@ -200,2 +200,2 @@',
    '-last-old',
    '+LAST_HUNK_MARKER',
    ' ctx-two'
  ].join('\n');
  const truncatedText = [
    '=== GIT DIFF ===',
    'diff --git a/core/truncated.mjs b/core/truncated.mjs',
    '--- a/core/truncated.mjs',
    '+++ b/core/truncated.mjs',
    '@@ -1,2 +1,2 @@',
    '-first-old',
    '+FIRST_HUNK_MARKER',
    ' ctx-one',
    '... [truncated; read the full patch file]'
  ].join('\n');
  const restricted = accel.restrictChangesToShard({
    rawDiffText: rawDiff,
    text: truncatedText,
    changedFiles: ['core/truncated.mjs'],
    changedFileMap: { 'core/truncated.mjs': { rel: 'core/truncated.mjs' } },
    truncated: true,
    partial: false,
    patchPath: '/tmp/full.patch',
    patchCapped: false
  }, {
    id: 'shard-last',
    files: ['core/truncated.mjs'],
    filePart: { file: 'core/truncated.mjs', part: 2, total: 2 },
    hunkRanges: [{ file: 'core/truncated.mjs', startLine: 200, endLine: 201 }]
  });
  assert.ok(restricted.text.includes('LAST_HUNK_MARKER'), 'last hunk must be present even when changes.text was head-truncated');
  assert.ok(!restricted.text.includes('FIRST_HUNK_MARKER'), 'first hunk from truncated text must not leak into the last shard');
  assert.equal(restricted.truncated, false);
  assert.equal(restricted.patchPath, null);
});

test('restrictChangesToShard reads full file when inline content is truncated across the requested range', () => {
  const dir = tmpDir('rg-trunc-content-');
  const abs = path.join(dir, 'big.mjs');
  const allLines = Array.from({ length: 1200 }, (_, i) => `line-${i + 1}`);
  fs.writeFileSync(abs, allLines.join('\n'));
  const truncatedLines = allLines.slice(0, 1000);
  const changes = {
    rawDiffText: '',
    text: [
      '=== NEW FILE (untracked): core/big.mjs ===',
      ...truncatedLines,
      '... [truncated; file size 99999 bytes]'
    ].join('\n'),
    changedFiles: ['core/big.mjs'],
    changedFileMap: { 'core/big.mjs': { rel: 'core/big.mjs', abs } },
    truncated: true,
    partial: false,
    patchPath: null,
    patchCapped: false
  };
  const shard = {
    id: 'shard-trunc',
    files: ['core/big.mjs'],
    filePart: { file: 'core/big.mjs', part: 10, total: 12 },
    hunkRanges: [{ file: 'core/big.mjs', startLine: 995, endLine: 1010 }]
  };
  const restricted = accel.restrictChangesToShard(changes, shard);
  assert.equal(restricted.truncated, false);
  assert.match(restricted.text, /line-995/);
  assert.match(restricted.text, /line-1010/, 'range tail beyond the inline truncation must be read from disk');
  assert.doesNotMatch(restricted.text, /truncated; file size/);

  const inline = accel.restrictChangesToShard({
    ...changes,
    text: `=== FILE: core/big.mjs ===\n${truncatedLines.join('\n')}\n\n... [truncated 1234 chars; FULL diff saved at: patch]`
  }, shard);
  assert.match(inline.text, /line-1010/);
  assert.doesNotMatch(inline.text, /truncated 1234/);
  const dshRestricted = accel.restrictChangesToShard({
    ...changes,
    text: [
      '=== FILE: core/big.mjs ===',
      ...truncatedLines,
      '... [file content truncated; inspect the full file directly]'
    ].join('\n')
  }, shard);
  assert.match(dshRestricted.text, /line-1010/, 'DSH truncation marker must also fall back to the full file');
  assert.doesNotMatch(dshRestricted.text, /file content truncated/);

  const missingFileRestricted = accel.restrictChangesToShard({
    ...changes,
    changedFileMap: { 'core/big.mjs': { rel: 'core/big.mjs', abs: path.join(dir, 'missing.mjs') } }
  }, shard);
  assert.equal(missingFileRestricted.truncated, true, 'unreadable full-file fallback must stay fail-closed');
});

test('restrictChangesToShard filters multi-repo diff sections by repo label and strips same-path sections from other repos', () => {
  const diffA = [
    'diff --git a/src/x.js b/src/x.js',
    '--- a/src/x.js',
    '+++ b/src/x.js',
    '@@ -1,2 +1,2 @@',
    '-old-a',
    '+REPO_A_NEW',
    ' ctx-a'
  ].join('\n');
  const diffB = [
    'diff --git a/src/x.js b/src/x.js',
    '--- a/src/x.js',
    '+++ b/src/x.js',
    '@@ -1,2 +1,2 @@',
    '-old-b',
    '+REPO_B_NEW',
    ' ctx-b'
  ].join('\n');
  const labeled = accel.extractFileDiffMap(`=== GIT DIFF (a) ===\n${diffA}\n\n=== GIT DIFF (b) ===\n${diffB}`);
  assert.deepEqual(Object.keys(labeled), ['a/src/x.js', 'b/src/x.js']);
  assert.doesNotMatch(labeled['a/src/x.js'], /REPO_B_NEW/);
  assert.match(labeled['b/src/x.js'], /REPO_B_NEW/);
  const changes = {
    rawDiffText: `${diffA}\n\n${diffB}`,
    text: `=== GIT DIFF (repoA) ===\n${diffA}\n\n=== GIT DIFF (repoB) ===\n${diffB}`,
    changedFiles: ['repoA/src/x.js', 'repoB/src/x.js'],
    changedFileMap: {
      'repoA/src/x.js': { rel: 'src/x.js' },
      'repoB/src/x.js': { rel: 'src/x.js' }
    },
    multiRepo: true,
    truncated: false,
    partial: false,
    patchPath: null,
    patchCapped: false
  };
  const restricted = accel.restrictChangesToShard(changes, {
    id: 'shard-repo-a',
    files: ['repoA/src/x.js'],
    filePart: { file: 'repoA/src/x.js', part: 1, total: 2 },
    hunkRanges: [{ file: 'repoA/src/x.js', startLine: 1, endLine: 1 }]
  });
  assert.match(restricted.text, /REPO_A_NEW/);
  assert.match(restricted.rawDiffText, /REPO_A_NEW/);
  assert.doesNotMatch(restricted.text, /REPO_B_NEW/, 'other repo same-path diff must not leak into shard text');
  assert.doesNotMatch(restricted.rawDiffText, /REPO_B_NEW/, 'other repo same-path diff must not leak into shard rawDiffText');
  assert.doesNotMatch(restricted.text, /diff --git a\/src\/x\.js b\/src\/x\.js\n--- a\/src\/x\.js\n\+\+\+ b\/src\/x\.js\n@@ -1,2 \+1,2 @@\n-old-b/, 'repoB header must not be glued into repoA hunk body');

  const diffBOther = [
    'diff --git a/src/y.js b/src/y.js',
    '--- a/src/y.js',
    '+++ b/src/y.js',
    '@@ -1,2 +1,2 @@',
    '-old-y',
    '+REPO_B_OTHER_FILE',
    ' ctx-y'
  ].join('\n');
  const otherRepoRestricted = accel.restrictChangesToShard({
    ...changes,
    rawDiffText: `${diffA}\n\n${diffBOther}`,
    text: `=== GIT DIFF (repoA) ===\n${diffA}\n\n=== GIT DIFF (repoB) ===\n${diffBOther}`,
    changedFiles: ['repoA/src/x.js', 'repoB/src/y.js'],
    changedFileMap: {
      'repoA/src/x.js': { rel: 'src/x.js' },
      'repoB/src/y.js': { rel: 'src/y.js' }
    }
  }, {
    id: 'shard-repo-a-other',
    files: ['repoA/src/x.js'],
    filePart: { file: 'repoA/src/x.js', part: 1, total: 2 },
    hunkRanges: [{ file: 'repoA/src/x.js', startLine: 1, endLine: 1 }]
  });
  assert.match(otherRepoRestricted.text, /REPO_A_NEW/);
  assert.doesNotMatch(otherRepoRestricted.text, /REPO_B_OTHER_FILE/, 'other repo diff for a different path must not leak into shard text');
  assert.doesNotMatch(otherRepoRestricted.rawDiffText, /REPO_B_OTHER_FILE/, 'other repo diff for a different path must not leak into shard rawDiffText');
});

test('applyCoverageToVerdict downgrades OK to PARTIAL and preserves findings', () => {
  const plan = { reviewedFiles: ['a.js', 'b.js'], deferredFiles: ['c.js', 'd.js'], totalFiles: 4 };
  const ok = accel.applyCoverageToVerdict('OK — no issues', plan);
  assert.equal(ok.partial, true);
  assert.equal(ok.text, 'PARTIAL — reviewed 2/4; deferred: c.js, d.js');
  assert.equal(accel.isPartialCoverageVerdict(ok.text), true);
  const findings = accel.applyCoverageToVerdict('[High] a.js:1 bug', plan);
  assert.match(findings.text, /^PARTIAL — reviewed 2\/4; deferred: c\.js, d\.js\n\n\[High\] a\.js:1 bug$/);
  const full = accel.applyCoverageToVerdict('OK — no issues', { reviewedFiles: ['a.js'], deferredFiles: [], totalFiles: 1 });
  assert.equal(full.text, 'OK — no issues');
  assert.equal(full.partial, false);
});

test('Orca backend stall watchdog stops a no-progress worker and records diagnostics', async () => {
  const backends = await import('../templates/hooks/common/review-gate-backends.mjs');
  const dir = tmpDir('orca-stall-');
  const prevSessions = process.env.REVIEW_GATE_ORCA_SESSIONS;
  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_CACHE_HOME;
  const prevWatchdog = process.env.REVIEW_GATE_WATCHDOG_FILE;
  process.env.REVIEW_GATE_ORCA_SESSIONS = path.join(dir, 'orca-sessions.json');
  process.env.LOCALAPPDATA = path.join(dir, 'localappdata');
  process.env.XDG_CACHE_HOME = path.join(dir, 'cache');
  process.env.REVIEW_GATE_WATCHDOG_FILE = path.join(dir, 'watchdog.json');
  const calls = [];
  const execOrcaFn = (args) => {
    calls.push(args);
    if (args[1] === 'worker-start') {
      return { status: 0, stdout: 'dispatchId=ctx_stall taskId=task_stall runId=run_stall state=ready\n', stderr: '' };
    }
    if (args[1] === 'worker-show') {
      return { status: 0, stdout: JSON.stringify({ result: { dispatchId: 'ctx_stall', state: 'running', updatedAt: 'fixed', output: '' } }), stderr: '' };
    }
    if (args[1] === 'worker-stop') {
      return { status: 0, stdout: 'stopped\n', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
  try {
    const res = await backends.runViaOrca({
      targetAgent: 'claude',
      cwd: dir,
      parentSessionId: 'orca-stall-parent',
      model: 'claude-opus-5',
      prompt: 'review',
      checkReady: false,
      allowUnenforcedOrca: true,
      execOrcaFn,
      timeoutMs: 5_000,
      pollMs: 20,
      progressStallMs: 90,
      ttftTimeoutMs: 90,
      runner: 'unit-orca',
      sessionReuse: { enabled: false, maxRounds: 20, idleTimeoutMinutes: 20 }
    });
    assert.equal(res.ok, false);
    assert.match(res.fallbackReason || res.error || '', /stalled|no progress/i);
    assert.ok(calls.some((args) => args[1] === 'worker-stop'), 'must stop the stalled Orca worker');
    const diag = JSON.parse(fs.readFileSync(process.env.REVIEW_GATE_WATCHDOG_FILE, 'utf8'));
    const evt = diag.events.at(-1);
    assert.equal(evt.reason, 'orca_no_progress');
    assert.equal(evt.runner, 'unit-orca');
    assert.equal(evt.action, 'stopped');
  } finally {
    if (prevSessions === undefined) delete process.env.REVIEW_GATE_ORCA_SESSIONS;
    else process.env.REVIEW_GATE_ORCA_SESSIONS = prevSessions;
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevXdg;
    if (prevWatchdog === undefined) delete process.env.REVIEW_GATE_WATCHDOG_FILE;
    else process.env.REVIEW_GATE_WATCHDOG_FILE = prevWatchdog;
  }
});

test('review prompt and shared template include fail-closed partial-scope rule', () => {
  const tpl = fs.readFileSync(path.join(ROOT, 'templates', 'common', 'review-prompt.md'), 'utf8');
  assert.match(tpl, /Partial-scope rule/i);
  assert.match(tpl, /PARTIAL — reviewed X\/N; deferred:/);
  const prompt = accel.buildDeterministicReviewPrompt(
    { text: 'diff --git a/a.js b/a.js', truncated: false, partial: false },
    {
      coverage: { partial: true, reviewedFiles: ['a.js'], deferredFiles: ['b.js'], totalFiles: 2 },
      promptTemplate: { text: tpl }
    }
  );
  assert.match(prompt, /COVERAGE \/ PARTIAL SCOPE/);
  assert.match(prompt, /PARTIAL — reviewed 1\/2; deferred: b\.js/);
});

test('partial coverage parser and stop-block evaluator enforce maxPartialStopBlocks', () => {
  const text = 'PARTIAL — reviewed 2/5; deferred: a.js, b.js, c.js';
  const parsed = accel.parsePartialCoverage(text);
  assert.deepEqual(parsed, { reviewed: 2, total: 5, deferred: ['a.js', 'b.js', 'c.js'], line: text });
  assert.equal(accel.parsePartialCoverage('OK — no issues'), null);
  assert.equal(accel.parsePartialCoverage('PARTIAL — reviewed 2/2; deferred:'), null, 'empty deferred list is not a partial verdict');
  assert.equal(accel.parsePartialCoverage('PARTIAL — reviewed 2/2; deferred: none'), null, 'placeholder deferred token is not a partial verdict');
  const prefixed = `[Review Gate] starting review\nnoise line\n${text}\n[Review Gate] done`;
  assert.deepEqual(accel.parsePartialCoverage(prefixed), parsed, 'must scan all lines, not only the first');
  const stateDir = tmpDir('partial-stop-');
  const base = { text, runner: 'unit-partial', sessionKey: 'sess-1', stateDir, env: {} };
  const first = accel.evaluatePartialStop({ ...base, maxBlocks: 1 });
  assert.equal(first.action, 'block');
  assert.match(first.reason, /PARTIAL — reviewed 2\/5 files/);
  assert.match(first.reason, /a\.js, b\.js, c\.js/);
  const second = accel.evaluatePartialStop({ ...base, maxBlocks: 1 });
  assert.equal(second.action, 'failopen');
  assert.match(second.reason, /INCOMPLETE — reviewed 2\/5 files; deferred: a\.js, b\.js, c\.js/);
  accel.clearPartialStopState({ runner: 'unit-partial', sessionKey: 'sess-1', stateDir });
  assert.equal(accel.evaluatePartialStop({ ...base, maxBlocks: 1 }).action, 'block');
  assert.equal(accel.evaluatePartialStop({ ...base, maxBlocks: 0 }).action, 'failopen');
  assert.equal(accel.evaluatePartialStop({ ...base, maxBlocks: 1, env: { REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS: '2' } }).action, 'block');
  assert.equal(accel.evaluatePartialStop({ ...base, maxBlocks: 1, env: { REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS: '2' } }).action, 'failopen');
});

test('partial coverage strips OK lines, idempotent re-apply, and empty numeric env values are ignored', () => {
  const cov = { reviewedFiles: ['a.js'], deferredFiles: ['b.js'], totalFiles: 2 };
  const stripped = accel.applyCoverageToVerdict('OK — no issues\nNote: looks clean to me', cov);
  assert.match(stripped.text, /^PARTIAL — reviewed 1\/2; deferred: b\.js/);
  assert.doesNotMatch(stripped.text, /OK — no issues/);
  const twice = accel.applyCoverageToVerdict(stripped.text, cov);
  assert.equal(twice.text, stripped.text, 're-applying coverage must be idempotent');
  const budget = accel.resolveRunnerBudgetConfig({
    cfg: { fallbackReserveRatio: '', fallbackReserveFloorMs: null, maxPartialStopBlocks: '' },
    env: { REVIEW_GATE_FALLBACK_RESERVE_RATIO: '', REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS: '' }
  });
  assert.equal(budget.reserveRatio, 0.25);
  assert.equal(budget.reserveFloorMs, 180_000);
  assert.equal(budget.maxPartialStopBlocks, 1);
});

test('budget config keys survive normalizeReviewGateConfig and disable stall cleanly with toolStart', () => {
  const normalized = accel.normalizeReviewGateConfig({
    enabled: true,
    model: 'inherit',
    timeoutSec: 1200,
    attemptTimeoutSec: 300,
    shardAttemptTimeoutSec: 240,
    fallbackReserveRatio: 0.3,
    fallbackReserveFloorMs: 90_000,
    progressStallSec: 45,
    ttftSec: 30,
    toolGraceSec: 90,
    toolLoopRepeat: 3,
    toolLoopWindowMs: 60_000,
    warningThresholdPct: 60,
    maxBatchesPerRun: 4,
    maxPartialStopBlocks: 2,
    partialCoverage: false
  });
  const budget = accel.resolveRunnerBudgetConfig({ cfg: normalized, env: {} });
  assert.equal(budget.totalTimeoutMs, 1_200_000);
  assert.equal(budget.attemptTimeoutMs, 300_000);
  assert.equal(budget.shardAttemptTimeoutMs, 240_000);
  assert.equal(budget.reserveRatio, 0.3);
  assert.equal(budget.reserveFloorMs, 90_000);
  assert.equal(budget.stallTimeoutMs, 45_000);
  assert.equal(budget.ttftTimeoutMs, 30_000);
  assert.equal(budget.toolGraceMs, 90_000);
  assert.equal(budget.toolLoopRepeat, 3);
  assert.equal(budget.toolLoopWindowMs, 60_000);
  assert.equal(budget.warningThresholdPct, 60);
  assert.equal(budget.maxBatchesPerRun, 4);
  assert.equal(budget.maxPartialStopBlocks, 2);
  assert.equal(normalized.partialCoverage, false);

  const clock = fakeClock();
  let kills = 0;
  const tracker = accel.createProgressTracker({
    runner: 'unit-disabled', timeoutMs: 600_000, stallTimeoutMs: 0,
    kill: () => { kills += 1; }, quiet: true, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
  });
  tracker.toolStart('read:src/app.js', { reads: 1, lastActivity: 'read app.js' });
  clock.advance(500_000);
  assert.equal(kills, 0, 'stallTimeoutMs=0 must disable plateau even while a tool is active');
  assert.equal(accel.resolveToolGraceMs(0, {}), 0);
});
