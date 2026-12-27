import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as hud from '../templates/hooks/opencode/hud-activity/live-core.mjs';
import * as U from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('fmtElapsed formats seconds, minutes, and hours', () => {
  assert.equal(hud.fmtElapsed(0), '0s');
  assert.equal(hud.fmtElapsed(12_999), '12s');
  assert.equal(hud.fmtElapsed(60_000), '1m');
  assert.equal(hud.fmtElapsed(65_000), '1m05s');
  assert.equal(hud.fmtElapsed(3_600_000), '1h00m');
});

test('selectLiveRun filters by session id, pid liveness, staleness, and finished TTL', () => {
  const now = 1_800_000_000_000;
  const alive = () => true;
  const base = {
    pid: 4242, sessionId: 'sess-1', model: 'claude-opus-5', backend: 'acp',
    startedAt: now - 5_000, updatedAt: now - 1_000, status: 'running', reads: 2, lastActivity: 'grep'
  };
  const running = hud.selectLiveRun([{ runs: { 4242: base } }], 'sess-1', { now, isAlive: alive });
  assert.equal(running?.pid, 4242);

  // Wrong session is ignored.
  assert.equal(hud.selectLiveRun([{ runs: { 4242: base } }], 'sess-2', { now, isAlive: alive }), undefined);
  // Empty session id only matches runs without a session id.
  assert.equal(hud.selectLiveRun([{ runs: { 4242: base } }], '', { now, isAlive: alive }), undefined);

  // Stale running entry (> LIVE_STALE_MS) is ignored.
  const stale = { ...base, updatedAt: now - hud.LIVE_STALE_MS - 1 };
  assert.equal(hud.selectLiveRun([{ runs: { 4242: stale } }], 'sess-1', { now, isAlive: alive }), undefined);

  // Dead pid is ignored.
  assert.equal(hud.selectLiveRun([{ runs: { 4242: base } }], 'sess-1', { now, isAlive: () => false }), undefined);

  // Finished entry within TTL is kept; expired one is dropped.
  const done = { ...base, status: 'done', finishedAt: now - 5_000, verdict: 'OK — no issues' };
  assert.equal(hud.selectLiveRun([{ runs: { 4242: done } }], 'sess-1', { now, isAlive: alive })?.verdict, 'OK — no issues');
  const expiredDone = { ...done, finishedAt: now - hud.LIVE_FINISHED_TTL_MS - 1 };
  assert.equal(hud.selectLiveRun([{ runs: { 4242: expiredDone } }], 'sess-1', { now, isAlive: alive }), undefined);

  // Running beats finished.
  const picked = hud.selectLiveRun([{ runs: { 1: done, 2: base } }], 'sess-1', { now, isAlive: alive });
  assert.equal(picked?.status, 'running');
});

test('formatLiveLine renders running timer/pulse and finished verdict', () => {
  const now = 1_800_000_000_000;
  const running = hud.formatLiveLine({
    pid: 1, sessionId: 's1', model: 'claude-opus-5', backend: 'acp',
    startedAt: now - 12_000, updatedAt: now, status: 'running', reads: 3, thinkingChars: 120, lastActivity: 'grep'
  }, now);
  assert.match(running, /🔍 RG claude-opus-5\[ACP\] 12s/);
  assert.match(running, /reads:3/);
  assert.match(running, /think:120c/);
  assert.match(running, /grep/);
  assert.ok(/[♥♡]/.test(running));

  const done = hud.formatLiveLine({
    pid: 1, sessionId: 's1', model: 'claude-opus-5', backend: 'acp',
    startedAt: now - 30_000, finishedAt: now, status: 'done', verdict: 'OK — no issues'
  }, now);
  assert.match(done, /🔍 RG claude-opus-5\[ACP\] 30s OK — no issues/);
  assert.equal(hud.formatLiveLine(null, now), '');
});

test('liveLineFromDir reads workspace live files and ignores malformed ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-hud-test-'));
  try {
    const now = 1_800_000_000_000;
    fs.writeFileSync(path.join(dir, `${hud.LIVE_PREFIX}abc.json`), JSON.stringify({
      version: 1,
      runs: {
        99: { pid: 99, sessionId: 'sess-x', model: 'm1', backend: 'orca', startedAt: now - 7_000, updatedAt: now, status: 'running', reads: 1, lastActivity: 'read a.js' }
      }
    }));
    fs.writeFileSync(path.join(dir, `${hud.LIVE_PREFIX}bad.json`), '{not json');
    const line = hud.liveLineFromDir(dir, 'sess-x', { now, isAlive: () => true });
    assert.match(line, /🔍 RG m1\[ORCA\] 7s/);
    assert.match(line, /reads:1/);
    assert.equal(hud.liveLineFromDir(dir, 'other-session', { now, isAlive: () => true }), '');
  } finally {
    U.trash(dir);
  }
});

test('mountHudSlot registers one composer slot, renders the live line, and disposes cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-hud-slot-'));
  try {
    const now = Date.now();
    fs.writeFileSync(path.join(dir, `${hud.LIVE_PREFIX}ws.json`), JSON.stringify({
      version: 1,
      runs: { [process.pid]: { pid: process.pid, sessionId: 'sess-slot', model: 'm2', backend: 'acp', startedAt: now - 4_000, updatedAt: now, status: 'running', reads: 2 } }
    }));
    const slotCalls = [];
    const disposeCalls = [];
    let mutateTick = null;
    const context = {
      ui: {
        slot: (claim) => {
          slotCalls.push(claim);
          return () => disposeCalls.push('slot');
        }
      },
      storage: {
        memory: (key, opts) => {
          assert.equal(key, 'hud-activity');
          assert.deepEqual(opts.initial, { tick: 0 });
          const store = { tick: 0 };
          return [store, (fn) => { fn(store); mutateTick = store.tick; }];
        }
      }
    };
    const dispose = hud.mountHudSlot(context, (text) => `TEXT:${text}`, dir);
    assert.equal(typeof dispose, 'function');
    assert.equal(slotCalls.length, 1, 'exactly one slot claim');
    assert.equal(slotCalls[0].append, 'session.composer.top');

    // Wrong session renders nothing; matching session renders the formatted line.
    assert.equal(slotCalls[0].render({ sessionID: 'other' }), null);
    assert.match(slotCalls[0].render({ sessionID: 'sess-slot' }), /^TEXT:🔍 RG m2\[ACP\] \d+s [♥♡] reads:2$/);

    dispose();
    assert.deepEqual(disposeCalls, ['slot']);
    assert.equal(mutateTick, null, 'ticker has not fired within the test');
  } finally {
    U.trash(dir);
  }
});

test('mountHudSlot is a no-op when the TUI context lacks slot or storage', () => {
  const dispose = hud.mountHudSlot({ ui: {}, storage: {} }, () => null);
  assert.equal(typeof dispose, 'function');
  dispose();
  const dispose2 = hud.mountHudSlot(undefined, () => null);
  dispose2();
});

test('OpenCode HUD template files exist and runner writes the shared live prefix', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'templates', 'hooks', 'opencode', 'hud-activity', 'tui.tsx')));
  const core = fs.readFileSync(path.join(ROOT, 'templates', 'hooks', 'opencode', 'hud-activity', 'live-core.mjs'), 'utf8');
  assert.ok(core.includes('opencode-review-gate-live-'));
  const runner = fs.readFileSync(path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate-run.mjs'), 'utf8');
  assert.ok(runner.includes("const LIVE_STATUS_PREFIX = 'opencode-review-gate-live'"));
  assert.ok(runner.includes('onProgress:'));
  assert.ok(runner.includes('writeLiveFileAtomic('));
});
