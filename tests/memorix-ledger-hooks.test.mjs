import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as U from '../core/lib/util.mjs';
import {
  captureRealPrompt,
  evaluateLedgerStop,
  hasOpenMechanicalLedger,
  readSessionState,
  recordToolEvidence
} from '../templates/hooks/common/memorix-recall.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'memorix-ledger-hooks-'));
after(() => { U.trash(TMP_ROOT); });

function makeWs(prefix) {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, `${prefix}-`));
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'data-'));
  return { wsDir, dataDir };
}

function runHook(script, args, payload, env) {
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (k.startsWith('REVIEW_GATE_') || k.startsWith('MEMORIX_')) delete base[k];
  base.PI_SESSION_ID = '';
  delete base.PI_SESSION_ID;
  const res = spawnSync(process.execPath, [script, ...args], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...base, ...env }
  });
  assert.equal(res.status, 0, res.stderr);
  const out = (res.stdout || '').trim();
  return JSON.parse(out || '{}');
}

test('Claude Stop enforces the ledger before stop_hook_active, caps at 3 blocks, then releases once verified', () => {
  const { wsDir, dataDir } = makeWs('claude-stop');
  const sid = `ledger-stop-${Date.now()}`;
  const base = { cwd: wsDir, sessionId: sid, agent: 'claude', dataDir };
  captureRealPrompt({ ...base, prompt: 'chốt:\n- npm test phải pass' });
  const openBefore = readSessionState(base);
  assert.equal(openBefore.ledger.length, 1);
  assert.equal(openBefore.ledger[0].verify.kind, 'cmd_evidence');

  const transcript = path.join(wsDir, 'transcript.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'làm giúp' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'đang làm' }] } })
  ].join('\n') + '\n', 'utf8');
  const script = path.join(ROOT, 'templates/hooks/claude/memorix-gate.mjs');
  const payload = { session_id: sid, transcript_path: transcript, cwd: wsDir, stop_hook_active: true };
  const env = { MEMORIX_DATA_DIR: dataDir };

  const blocks = [];
  for (let i = 0; i < 4; i++) blocks.push(runHook(script, ['--event', 'stop'], payload, env));
  assert.equal(blocks[0].decision, 'block', 'Stop must block on open ledger even when stop_hook_active is true');
  assert.match(blocks[0].reason, /\[Memorix Ledger\]/);
  assert.match(blocks[0].reason, /cmd_evidence — npm test/);
  assert.deepEqual(blocks.slice(0, 3).map((b) => b.decision), ['block', 'block', 'block']);
  assert.notEqual(blocks[3].decision, 'block', 'Stop cap must release after 3 blocks');
  assert.equal(hasOpenMechanicalLedger(base), false, 'review-gate coordination is released after the cap');

  recordToolEvidence({ ...base, tool: 'Bash', input: { command: 'npm test' }, resultText: 'tests 5 pass', isError: false });
  const afterEvidence = runHook(script, ['--event', 'stop'], payload, env);
  assert.notEqual(afterEvidence.decision, 'block', 'verified ledger must not block Stop');
  assert.equal(readSessionState(base).ledger[0].status, 'done');
});

test('Claude review-gate yields while a mechanical ledger is open and resumes after the Stop cap', () => {
  const { wsDir, dataDir } = makeWs('rg-yield');
  const sid = `rg-yield-${Date.now()}`;
  const base = { cwd: wsDir, sessionId: sid, agent: 'claude', dataDir };
  captureRealPrompt({ ...base, prompt: 'chốt:\n- npm test phải pass' });
  assert.equal(hasOpenMechanicalLedger(base), true);

  const transcript = path.join(wsDir, 'rg.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix bug' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/app.js' } }] } })
  ].join('\n') + '\n', 'utf8');
  const script = path.join(ROOT, 'templates/hooks/claude/review-gate.mjs');
  const missingCfg = path.join(wsDir, 'missing-config.json');
  const payload = { session_id: sid, cwd: wsDir, stop_hook_active: false, transcript_path: transcript };
  const env = { MEMORIX_DATA_DIR: dataDir, REVIEW_GATE_CONFIG: missingCfg, REVIEW_GATE_PACKET_DIR: path.join(wsDir, 'packets') };

  // First Stop (before any memorix-gate block): review-gate must NOT yield, so a ledger verified in the same Stop
  // never loses its review run because of parallel hook ordering.
  const firstStopReview = runHook(script, [], payload, { ...env, REVIEW_GATE_PACKET_DIR: path.join(wsDir, 'packets0') });
  assert.equal(firstStopReview.decision, 'block', 'review-gate must proceed on the first Stop even with an open ledger');

  // After memorix-gate blocked once (count = 1), review-gate yields while the mechanical ledger is still open.
  const blockedOnce = evaluateLedgerStop({ ...base, turnKey: 'yield-check' });
  assert.equal(blockedOnce.block, true);
  const yielded = runHook(script, [], payload, { ...env, REVIEW_GATE_PACKET_DIR: path.join(wsDir, 'packets1') });
  assert.deepEqual(yielded, {}, 'review-gate must yield after memorix-gate blocked on an open mechanical ledger');

  const blocks = [];
  for (let i = 0; i < 4; i++) blocks.push(evaluateLedgerStop({ ...base, turnKey: 'cap' }));
  assert.equal(blocks[3].block, false);
  assert.equal(hasOpenMechanicalLedger(base), false);

  const afterCap = runHook(script, [], { ...payload, stop_hook_active: true }, { ...env, REVIEW_GATE_PACKET_DIR: path.join(wsDir, 'packets2') });
  assert.equal(afterCap.decision, 'block', 'review-gate must run again once the ledger yields, even with stop_hook_active');
});

function stripOmpGateTs(tsSrc) {
  return tsSrc
    .replace(/interface PiContext \{[\s\S]*?\}\r?\n/, '')
    .replace(/interface PiInstance \{[\s\S]*?\}\r?\n\r?\n/, '')
    .replace(/let recallModPromise: Promise<any> \| null = null;/g, 'let recallModPromise = null;')
    .replace(/let recallModCached: any = null;/g, 'let recallModCached = null;')
    .replace(/function isReadOnlyAgent\(ctx\?: PiContext, event\?: unknown\): boolean/g, 'function isReadOnlyAgent(ctx, event)')
    .replace(/function isDisabledGate\(ctx\?: PiContext, event\?: unknown\): boolean/g, 'function isDisabledGate(ctx, event)')
    .replace(/\(event as Record<string, unknown>\)/g, 'event')
    .replace(/\(rawEvAgent as Record<string, unknown>\)/g, 'rawEvAgent')
    .replace(/function extractText\(raw: unknown\): string/g, 'function extractText(raw)')
    .replace(/function summarizeToolResult\(raw: unknown\): string/g, 'function summarizeToolResult(raw)')
    .replace(/const obj = raw as Record<string, unknown>;/g, 'const obj = raw;')
    .replace(/let editedFiles: string\[\] = \[\];/g, 'let editedFiles = [];')
    .replace(/let usedTools: string\[\] = \[\];/g, 'let usedTools = [];')
    .replace(/let savedObsIds: number\[\] = \[\];/g, 'let savedObsIds = [];')
    .replace(/let userPrompts: string\[\] = \[\];/g, 'let userPrompts = [];')
    .replace(/let assistantNotes: string\[\] = \[\];/g, 'let assistantNotes = [];')
    .replace(/let recalled: any = null;/g, 'let recalled = null;')
    .replace(/inp\[listKey\] as unknown\[\]/g, 'inp[listKey]')
    .replace(/const rec = item as Record<string, unknown>;/g, 'const rec = item;')
    .replace(/const flushCheckpoint = async \(reason: string, sourceEvent: string, ctx\?: PiContext\) =>/g, 'const flushCheckpoint = async (reason, sourceEvent, ctx) =>')
    .replace(/const obj = \(event && typeof event === 'object' \? event : \{\}\) as Record<string, unknown>;/g, 'const obj = (event && typeof event === "object" ? event : {});')
    .replace(/const endObj = \(event && typeof event === 'object' \? event : \{\}\) as Record<string, unknown>;/g, 'const endObj = (event && typeof event === "object" ? event : {});')
    .replace(/const m = endObj\.messages\[i\] as Record<string, unknown> \| null;/g, 'const m = endObj.messages[i];')
    .replace(/\(obj\.cwd as string\)/g, 'obj.cwd')
    .replace(/const inp = \(obj\.input && typeof obj\.input === 'object' \? obj\.input : \{\}\) as Record<string, unknown>;/g, 'const inp = (obj.input && typeof obj.input === "object" ? obj.input : {});')
    .replace(/\(pi: PiInstance\)/g, '(pi)')
    .replace(/\((_?event): unknown, ctx\?: PiContext\)/g, '($1, ctx)')
    .replace(/\(event: unknown\)/g, '(event)')
    .replace(/event as Record<string, unknown>/g, 'event');
}

test('OMP gate resolves the stable host session id, isolates session_switch, and resets on session_clear', async () => {
  const { wsDir, dataDir } = makeWs('omp-switch');
  const stage = fs.mkdtempSync(path.join(TMP_ROOT, 'omp-stage-'));
  fs.mkdirSync(path.join(stage, 'extensions'), { recursive: true });
  fs.mkdirSync(path.join(stage, 'agent', 'hooks'), { recursive: true });
  fs.writeFileSync(
    path.join(stage, 'agent', 'hooks', 'memorix-recall.mjs'),
    fs.readFileSync(path.join(ROOT, 'templates/hooks/common/memorix-recall.mjs'), 'utf8')
  );
  const ext = path.join(stage, 'extensions', 'memorix-gate.mjs');
  fs.writeFileSync(ext, stripOmpGateTs(fs.readFileSync(path.join(ROOT, 'templates/hooks/omp/memorix-gate.ts'), 'utf8')));

  const prevEnv = {
    data: process.env.MEMORIX_DATA_DIR,
    enabled: process.env.MEMORIX_GATE_ENABLED,
    ro: process.env.REVIEW_GATE_READONLY,
    autoRecall: process.env.MEMORIX_AUTO_RECALL
  };
  delete process.env.MEMORIX_GATE_ENABLED;
  delete process.env.REVIEW_GATE_READONLY;
  delete process.env.MEMORIX_AUTO_RECALL;
  delete process.env.PI_SESSION_ID;
  process.env.MEMORIX_DATA_DIR = dataDir;
  try {
    const { default: init } = await import(`${pathToFileURL(ext).href}?v=switch`);
    const H = {};
    init({ on: (ev, fn) => { H[ev] = fn; }, sendMessage() {}, sendUserMessage() {} });
    const ctxA = { cwd: wsDir, sessionManager: { getSessionId: () => 'host-sess-A' } };
    const ctxB = { cwd: wsDir, sessionManager: { getSessionId: () => 'host-sess-B' } };
    H.session_start({}, ctxA);
    await H.before_agent_start({ prompt: 'Sửa file src/a.js và chạy npm test' }, ctxA);
    const stateA = readSessionState({ cwd: wsDir, sessionId: 'host-sess-A', agent: 'omp', dataDir });
    assert.ok(stateA, 'stable host session id must receive the captured state');
    assert.match(stateA.sessionGoal, /src\/a\.js/);
    assert.ok(stateA.ledger.length >= 1);

    await H.session_switch({}, ctxB);
    await H.before_agent_start({ prompt: 'Sửa file src/b.js và chạy npm test' }, ctxB);
    const stateB = readSessionState({ cwd: wsDir, sessionId: 'host-sess-B', agent: 'omp', dataDir });
    assert.ok(stateB, 'session_switch must write under the new host session id');
    assert.match(stateB.sessionGoal, /src\/b\.js/);
    const stateAAfter = readSessionState({ cwd: wsDir, sessionId: 'host-sess-A', agent: 'omp', dataDir });
    assert.equal(stateAAfter.sessionGoal, stateA.sessionGoal, 'session_switch must not mutate the previous session state');

    H.session_clear({}, ctxA);
    await H.before_agent_start({ prompt: 'Việc hoàn toàn mới sau clear' }, ctxA);
    const stateAClear = readSessionState({ cwd: wsDir, sessionId: 'host-sess-A', agent: 'omp', dataDir });
    assert.equal(stateAClear.sessionGoal, stateA.sessionGoal, 'session_clear must not reuse the old host session id');
  } finally {
    for (const [key, val] of [['MEMORIX_DATA_DIR', prevEnv.data], ['MEMORIX_GATE_ENABLED', prevEnv.enabled], ['REVIEW_GATE_READONLY', prevEnv.ro], ['MEMORIX_AUTO_RECALL', prevEnv.autoRecall]]) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
});
