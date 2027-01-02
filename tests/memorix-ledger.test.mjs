import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as U from '../core/lib/util.mjs';
import {
  captureRealPrompt,
  evaluateLedgerStop,
  hasOpenMechanicalLedger,
  readSessionState,
  recallBackgroundForPrompt,
  recallProjectMemories,
  recordToolEvidence,
  renderAnchorLine,
  saveCompactionCheckpoint
} from '../templates/hooks/common/memorix-recall.mjs';

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'memorix-ledger-'));
after(() => { U.trash(TMP_ROOT); });
const POSIX = process.platform !== 'win32';

function makeWorkspace(prefix) {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, `${prefix}-`));
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'data-'));
  const db = new DatabaseSync(path.join(dataDir, 'memorix.db'));
  db.exec(`
    CREATE TABLE observations (
      id INTEGER PRIMARY KEY,
      entityName TEXT,
      type TEXT,
      title TEXT,
      narrative TEXT,
      facts TEXT,
      filesModified TEXT,
      concepts TEXT,
      attachments TEXT,
      createdAt TEXT,
      updatedAt TEXT,
      projectId TEXT,
      sessionId TEXT,
      status TEXT,
      source TEXT,
      sourceDetail TEXT,
      visibility TEXT
    );
    CREATE VIRTUAL TABLE observations_fts USING fts5(
      entityName, title, narrative, facts, filesModified, concepts, attachments,
      content='observations', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
    );
  `);
  const projectId = `local/${path.basename(wsDir)}`;
  const now = new Date().toISOString();
  const insertObs = db.prepare(`
    INSERT INTO observations (
      id, entityName, type, title, narrative, facts, filesModified, concepts, attachments,
      createdAt, updatedAt, projectId, sessionId, status, source, sourceDetail, visibility
    ) VALUES (?, ?, ?, ?, ?, '', ?, ?, '', ?, ?, ?, ?, 'active', 'agent', 'explicit', 'project')
  `);
  const insertFts = db.prepare(`
    INSERT INTO observations_fts (rowid, entityName, title, narrative, facts, filesModified, concepts, attachments)
    VALUES (?, ?, ?, ?, '', ?, ?, '')
  `);
  const addObs = (id, title, narrative) => {
    insertObs.run(id, 'ledger-test', 'decision', title, narrative, '["src/x.mjs"]', 'ledger', now, now, projectId, null);
    insertFts.run(id, 'ledger-test', title, narrative, '["src/x.mjs"]', 'ledger');
  };
  addObs(601, 'duong dan cau hinh', 'Duong dan cau hinh duoc dat trong src/x.mjs');
  addObs(602, 'đường dẫn gốc', 'Đường dẫn gốc của project nằm ở thư mục cha');
  addObs(603, 'retry queue bounded', 'Retry queue được giới hạn để tránh phình bộ nhớ');
  addObs(604, 'unrelated cooking recipe', 'Nothing about code at all here');
  db.close();
  return { wsDir, dataDir, projectId };
}

function cpPath(dataDir, agent, sessionId) {
  const hash = crypto.createHash('sha1').update(`${agent}:${sessionId}`).digest('hex').slice(0, 16);
  return path.join(dataDir, '.compaction-checkpoints', `sess-${hash}.json`);
}

test('post-compact pointer mode is bounded and restores full mode via MEMORIX_POST_COMPACT_FULL=1', async () => {
  const { wsDir, dataDir } = makeWorkspace('ptr');
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-ptr',
    agent: 'claude',
    reason: 'pre-compact',
    task: 'Fix retry queue backoff',
    goal: 'Stabilize retry queue',
    userPrompts: ['Stabilize retry queue', 'Add metrics'],
    editedFiles: ['src/x.mjs'],
    assistantNotes: [`LONG_NOTE_MARKER ${'n'.repeat(2000)}`],
    savedObsIds: [601, 602, 603, 604, 605, 606],
    dataDir
  });
  const pointer = await recallProjectMemories({
    cwd: wsDir, prompt: '', reason: 'post-compact', sessionId: 'sess-ptr', agent: 'claude', dataDir
  });
  assert.equal(pointer.ok, true);
  assert.match(pointer.text, /### Trạng thái phiên \(lõi\)/);
  assert.match(pointer.text, /- Mục tiêu: Stabilize retry queue/);
  assert.match(pointer.text, /- Việc hiện tại: Fix retry queue backoff/);
  assert.match(pointer.text, /obs:601/);
  assert.doesNotMatch(pointer.text, /LONG_NOTE_MARKER/, 'pointer mode must not dump full assistant notes after compact');
  assert.ok(pointer.text.length <= 3600, `pointer output too large: ${pointer.text.length}`);

  const prev = process.env.MEMORIX_POST_COMPACT_FULL;
  process.env.MEMORIX_POST_COMPACT_FULL = '1';
  try {
    const full = await recallProjectMemories({
      cwd: wsDir, prompt: '', reason: 'post-compact', sessionId: 'sess-ptr', agent: 'claude', dataDir
    });
    assert.equal(full.ok, true);
    assert.match(full.text, /LONG_NOTE_MARKER/, 'full mode keeps legacy checkpoint summary');
  } finally {
    if (prev === undefined) delete process.env.MEMORIX_POST_COMPACT_FULL;
    else process.env.MEMORIX_POST_COMPACT_FULL = prev;
  }
});

test('derived markdown goal file is written and stale json+md pair is pruned together', async () => {
  const { wsDir, dataDir } = makeWorkspace('prune');
  await saveCompactionCheckpoint({
    cwd: wsDir, sessionId: 'sess-live', agent: 'claude', reason: 'pre-compact',
    task: 'Live task', goal: 'Live goal', dataDir
  });
  const liveJson = cpPath(dataDir, 'claude', 'sess-live');
  const liveMd = liveJson.replace(/\.json$/, '.md');
  assert.ok(fs.existsSync(liveJson));
  assert.ok(fs.existsSync(liveMd), 'markdown goal file must exist next to json');
  assert.match(fs.readFileSync(liveMd, 'utf8'), /## Goal\nLive goal/);

  const staleJson = path.join(path.dirname(liveJson), `sess-${'a'.repeat(16)}.json`);
  const staleMd = staleJson.replace(/\.json$/, '.md');
  const old = new Date(Date.now() - 72 * 60 * 60 * 1000);
  fs.writeFileSync(staleJson, JSON.stringify({ capturedAt: old.toISOString(), sessionId: 'stale' }), 'utf8');
  fs.writeFileSync(staleMd, '# Session Goal\nstale', 'utf8');
  if (POSIX) {
    fs.utimesSync(staleJson, old, old);
    fs.utimesSync(staleMd, old, old);
  }
  const marker = path.join(path.dirname(liveJson), '.last-prune');
  try { fs.unlinkSync(marker); } catch {}

  // Trigger prune via a pre-compact save for another session.
  await saveCompactionCheckpoint({
    cwd: wsDir, sessionId: 'sess-trigger', agent: 'claude', reason: 'pre-compact',
    task: 'Trigger task', goal: 'Trigger goal', dataDir
  });
  assert.equal(fs.existsSync(staleJson), false, 'stale json checkpoint must be pruned');
  assert.equal(fs.existsSync(staleMd), false, 'paired stale markdown must be pruned with its json');
  assert.equal(fs.existsSync(liveJson), true, 'live json must survive prune');
  assert.equal(fs.existsSync(liveMd), true, 'live markdown must survive prune');
});

test('FTS5 recall matches Vietnamese đ/d variants in both directions', async () => {
  const { wsDir, dataDir } = makeWorkspace('fts');
  // Unaccented query must hit accented "đường" obs (602) via d->đ expansion.
  const accentedObs = await recallProjectMemories({
    cwd: wsDir, prompt: 'duong dan', reason: 'session-start', sessionId: 's-fts-1', agent: 'claude', dataDir
  });
  assert.equal(accentedObs.ok, true);
  assert.match(accentedObs.text, /obs:60[12]/, 'd/đ variants must match Vietnamese FTS rows');

  // Accented query must hit unaccented "duong" obs (601) via đ->d expansion.
  const unaccentedObs = await recallProjectMemories({
    cwd: wsDir, prompt: 'đường dẫn cấu hình', reason: 'session-start', sessionId: 's-fts-2', agent: 'claude', dataDir
  });
  assert.equal(unaccentedObs.ok, true);
  assert.match(unaccentedObs.text, /obs:601/, 'đ->d expansion must match unaccented observation');
});

test('captureRealPrompt: P1 commitments, negative filters, cancel commands and goal pivots', () => {
  const { wsDir, dataDir } = makeWorkspace('cap');
  const base = { cwd: wsDir, sessionId: 'sess-cap', agent: 'claude', dataDir };

  const first = captureRealPrompt({ ...base, prompt: 'Fix retry queue backoff jitter in src/retry.mjs' });
  assert.ok(first);
  assert.match(first.anchor, /^\[Memorix Goal\] Mục tiêu: Fix retry queue backoff jitter/);
  assert.equal(first.state.sessionGoal, 'Fix retry queue backoff jitter in src/retry.mjs');
  assert.equal(first.ledgerAdded.length, 1, 'action prompt must create a root task commitment');

  // Question prompts and fenced code blocks must not create commitments.
  const beforeQ = readSessionState(base).ledger.length;
  captureRealPrompt({ ...base, prompt: 'Tại sao phải sửa file này?' });
  captureRealPrompt({ ...base, prompt: 'xem giúp đoạn này\n```js\nconst a = 1; // phải giữ\n```\nok?' });
  assert.equal(readSessionState(base).ledger.length, beforeQ, 'questions and code blocks must not be captured as commitments');

  // P1 explicit commitment list.
  const listed = captureRealPrompt({
    ...base,
    prompt: 'chốt:\n- npm test phải pass\n- sửa src/a.mjs cho đúng'
  });
  assert.ok(listed.ledgerAdded.length >= 2, 'explicit chốt list must capture both items');
  const state = readSessionState(base);
  const cmdItem = state.ledger.find((it) => /npm test/.test(it.text));
  assert.ok(cmdItem, 'cmd commitment must exist');
  assert.equal(cmdItem.verify.kind, 'cmd_evidence');
  assert.match(cmdItem.verify.target, /npm test/);
  const fileItem = state.ledger.find((it) => /src\/a\.mjs/.test(it.text));
  assert.equal(fileItem.verify.kind, 'file_diff');
  assert.equal(fileItem.verify.target, 'src/a.mjs');

  // Cancel command removes an item from blocking.
  const cancelTarget = cmdItem.id;
  const cancelled = captureRealPrompt({ ...base, prompt: `huỷ ${cancelTarget}` });
  assert.ok(cancelled);
  const afterCancel = readSessionState(base).ledger.find((it) => it.id === cancelTarget);
  assert.equal(afterCancel.status, 'cancelled');

  // Wording change keeps session goal; explicit pivot updates it and defers open items.
  captureRealPrompt({ ...base, prompt: 'Add a couple more unit tests for retry metrics' });
  assert.equal(readSessionState(base).sessionGoal, 'Fix retry queue backoff jitter in src/retry.mjs');
  const beforePivot = readSessionState(base);
  const pivot = captureRealPrompt({ ...base, prompt: 'đổi sang việc mới: build analytics funnel chart' });
  assert.equal(pivot.pivot, true);
  const afterPivot = readSessionState(base);
  assert.equal(afterPivot.sessionGoal, 'đổi sang việc mới: build analytics funnel chart');
  assert.equal(afterPivot.ledger.find((it) => it.id === fileItem.id).status, 'deferred', 'old open items must be deferred on pivot');
  const newItems = afterPivot.ledger.filter((it) => !beforePivot.ledger.some((old) => old.id === it.id));
  assert.ok(newItems.length >= 1 && newItems.every((it) => it.status === 'open'), 'new pivot prompt creates its own open commitment');
});

test('captureRealPrompt: approval pairing freezes plan checklist but not options', () => {
  const { wsDir, dataDir } = makeWorkspace('appr');
  const base = { cwd: wsDir, sessionId: 'sess-appr', agent: 'claude', dataDir };
  const plan = 'Kế hoạch:\n- Thêm module ledger\n- Viết test cho ledger\n- Chạy npm test';
  const approved = captureRealPrompt({ ...base, prompt: 'ok', assistantText: plan });
  assert.ok(approved);
  assert.equal(approved.ledgerAdded.length, 3, 'approving a plan checklist must freeze all steps');

  const options = 'Phương án A: làm nhanh\nPhương án B: làm kỹ\nBạn chọn cái nào?';
  const notApproved = captureRealPrompt({ ...base, prompt: 'ok', assistantText: options });
  assert.equal(notApproved.ledgerAdded.length, 0, 'option lists must not be frozen as commitments');

  const conditional = captureRealPrompt({ ...base, prompt: 'ok làm bước 1 thôi', assistantText: plan });
  assert.equal(conditional.ledgerAdded.length, 0, 'conditional approval is not a full plan approval');
});

test('passive verify: file_diff, cmd_evidence after last edit, manual_ack once, stop cap, kill-switch', () => {
  const { wsDir, dataDir } = makeWorkspace('verify');
  const base = { cwd: wsDir, sessionId: 'sess-verify', agent: 'claude', dataDir };
  captureRealPrompt({ ...base, prompt: 'chốt:\n- sửa src/x.mjs\n- npm test phải pass\n- trình bày kết quả cuối' });
  const initial = readSessionState(base);
  assert.equal(initial.ledger.length, 3);
  assert.equal(hasOpenMechanicalLedger(base), true);

  recordToolEvidence({ ...base, tool: 'Edit', input: { file_path: 'src/x.mjs' } });
  let stop = evaluateLedgerStop({ ...base, turnKey: 't1' });
  assert.equal(stop.block, true, 'open ledger must block Stop');
  assert.match(stop.reason, /L\d+ \[cmd_evidence — npm test\]/);
  assert.match(stop.reason, /L\d+ \[manual_ack\]/);
  assert.doesNotMatch(stop.reason, /\[file_diff/, 'file_diff item closed passively by the edit must not remain blocking');

  // file_diff item closed passively by the edit, cmd item still open (command never ran).
  const mid = readSessionState(base);
  assert.ok(mid.ledger.some((it) => it.verify.kind === 'file_diff' && it.status === 'done'));
  assert.ok(mid.ledger.some((it) => it.verify.kind === 'cmd_evidence' && it.status === 'open'));

  // Command run BEFORE the last edit is stale evidence and must not close cmd item.
  recordToolEvidence({ ...base, tool: 'Bash', input: { command: 'npm test' }, resultText: 'tests 5 pass', isError: false });
  recordToolEvidence({ ...base, tool: 'Edit', input: { file_path: 'src/x.mjs' } });
  const stale = evaluateLedgerStop({ ...base, turnKey: 't2' });
  assert.equal(stale.block, true);
  assert.ok(readSessionState(base).ledger.some((it) => it.verify.kind === 'cmd_evidence' && it.status === 'open'), 'stale command before last edit must not satisfy cmd_evidence');

  // Command after last edit closes cmd_evidence; the manual_ack item (asked on first block) converts to needs_user_ack.
  recordToolEvidence({ ...base, tool: 'Bash', input: { command: 'npm test' }, resultText: 'tests 5 pass', isError: false });
  const afterCmd = evaluateLedgerStop({ ...base, turnKey: 't3' });
  assert.equal(afterCmd.block, false, 'all mechanical items closed and manual_ack already asked once');
  const finalState = readSessionState(base);
  assert.ok(finalState.ledger.some((it) => it.status === 'needs_user_ack'));
  assert.equal(hasOpenMechanicalLedger(base), false, 'needs_user_ack must not keep review-gate blocked');

  // A manual_ack-only ledger blocks exactly once, then yields.
  const manualBase = { cwd: wsDir, sessionId: 'sess-manual-only', agent: 'claude', dataDir };
  captureRealPrompt({ ...manualBase, prompt: 'chốt:\n- trình bày kết quả cuối cho người dùng' });
  assert.equal(readSessionState(manualBase).ledger.length, 1);
  const m1 = evaluateLedgerStop({ ...manualBase, turnKey: 'm' });
  assert.equal(m1.block, true, 'manual_ack blocks the first Stop');
  const m2 = evaluateLedgerStop({ ...manualBase, turnKey: 'm' });
  assert.equal(m2.block, false, 'manual_ack must only block once');

  // Cap: 3 blocks on the same open ledger, then release with a status table.
  const capBase = { cwd: wsDir, sessionId: 'sess-cap', agent: 'claude', dataDir };
  captureRealPrompt({ ...capBase, prompt: 'chốt:\n- npm test phải pass' });
  const blocks = [];
  for (let i = 0; i < 4; i++) blocks.push(evaluateLedgerStop({ ...capBase, turnKey: 'cap' }));
  assert.deepEqual(blocks.slice(0, 3).map((b) => b.block), [true, true, true]);
  assert.equal(blocks[3].block, false);
  assert.equal(blocks[3].escalated, true);
  assert.match(blocks[3].statusText, /\[Memorix Ledger\]/);
  assert.equal(hasOpenMechanicalLedger(capBase), false, 'after cap review-gate must still run');

  // Kill-switch disables ledger coordination and Stop blocks.
  const prevDisable = process.env.MEMORIX_LEDGER_ENABLED;
  process.env.MEMORIX_LEDGER_ENABLED = '0';
  try {
    assert.equal(hasOpenMechanicalLedger(capBase), false, 'kill-switch disables ledger coordination');
    assert.equal(evaluateLedgerStop({ ...capBase, turnKey: 'kill' }).block, false, 'kill-switch disables Stop blocks');
  } finally {
    if (prevDisable === undefined) delete process.env.MEMORIX_LEDGER_ENABLED;
    else process.env.MEMORIX_LEDGER_ENABLED = prevDisable;
  }
});

test('passive verify ignores read-only tools, failed edits, and failed exit-code text; repeated prompts do not double-advance streaks', () => {
  const { wsDir, dataDir } = makeWorkspace('evidence-filter');
  const base = { cwd: wsDir, sessionId: 'sess-filter', agent: 'claude', dataDir };
  captureRealPrompt({ ...base, prompt: 'sửa src/app.mjs rồi chạy npm test' });
  const created = readSessionState(base);
  const itemId = created.ledger[0].id;

  recordToolEvidence({ ...base, tool: 'Read', input: { file_path: 'src/app.mjs' } });
  recordToolEvidence({ ...base, tool: 'Grep', input: { path: 'src/app.mjs' } });
  recordToolEvidence({ ...base, tool: 'Edit', input: { file_path: 'src/app.mjs' }, isError: true });
  let state = readSessionState(base);
  assert.equal(state.evidence.lastEditSeq, -1, 'read-only and failed edit tools must not count as edits');
  assert.deepEqual(state.evidence.editedFiles, []);

  recordToolEvidence({ ...base, tool: 'Bash', input: { command: ['npm', 'test'] }, resultText: 'Command exited with code 1.' });
  recordToolEvidence({ ...base, tool: 'Bash', input: { command: 'npm test' }, resultText: 'Process exited with code 2' });
  state = readSessionState(base);
  assert.equal(state.evidence.commands.every((c) => c.ok === false), true, 'non-zero exit text must mark the command failed');
  assert.equal(state.evidence.commands[0].cmd, 'npm test', 'array command input must be joined with spaces');

  recordToolEvidence({ ...base, tool: 'Edit', input: { file_path: 'src/app.mjs' } });
  recordToolEvidence({ ...base, tool: 'Bash', input: { command: 'npm test' }, resultText: 'tests 3 pass' });
  recordToolEvidence({ ...base, tool: 'Read', input: { file_path: 'src/app.mjs' } });
  const led = evaluateLedgerStop({ ...base, turnKey: 'ev' });
  assert.equal(led.block, false, 'passing command after the last real edit must satisfy the item');
  state = readSessionState(base);
  assert.equal(state.ledger.find((it) => it.id === itemId).status, 'done');

  // Replaying the same prompt on every model step must not bump lowOverlapStreak or pivot/defer the ledger.
  const repBase = { cwd: wsDir, sessionId: 'sess-repeat', agent: 'antigravity', dataDir };
  captureRealPrompt({ ...repBase, prompt: 'Refactor billing exporter queue workers' });
  captureRealPrompt({ ...repBase, prompt: 'Add analytics funnel chart component' });
  const afterFirst = readSessionState(repBase);
  assert.equal(afterFirst.lowOverlapStreak, 1);
  const openBefore = afterFirst.ledger.filter((it) => it.status === 'open').length;
  const replay = captureRealPrompt({ ...repBase, prompt: 'Add analytics funnel chart component', perStepMode: true });
  assert.equal(replay.repeated, true);
  const afterReplay = readSessionState(repBase);
  assert.equal(afterReplay.lowOverlapStreak, 1, 'repeated prompt step must not increment streak');
  assert.equal(afterReplay.ledger.filter((it) => it.status === 'open').length, openBefore, 'repeated prompt step must not defer ledger items');
  assert.equal(afterReplay.sessionGoal, afterFirst.sessionGoal);
  // A genuinely new user turn with the exact same text (new turn key) must still be processed.
  recordToolEvidence({ ...repBase, tool: 'Edit', input: { file_path: 'src/x.mjs' } });
  const newTurnSamePrompt = captureRealPrompt({ ...repBase, prompt: 'Add analytics funnel chart component', perStepMode: true, turnKey: 'u2' });
  assert.equal(newTurnSamePrompt.repeated, false);
  assert.equal(readSessionState(repBase).evidence.lastEditSeq, -1, 'new turn with same prompt must reset the evidence window');
});

test('recallBackgroundForPrompt returns bounded background block and dedupes servedObsIds', async () => {
  const { wsDir, dataDir } = makeWorkspace('bg');
  const base = { cwd: wsDir, sessionId: 'sess-bg', agent: 'claude', dataDir };
  captureRealPrompt({ ...base, prompt: 'kiểm tra retry queue bounded trong dự án' });
  const first = await recallBackgroundForPrompt({ ...base, prompt: 'retry queue bounded memory' });
  assert.ok(first.length > 0, 'background recall should hit obs about retry queue');
  assert.ok(first.length <= 700, `background block must stay <= 700 chars, got ${first.length}`);
  assert.match(first, /obs:\d+/);
  const second = await recallBackgroundForPrompt({ ...base, prompt: 'retry queue bounded memory' });
  assert.equal(second, '', 'already-served observations must not be injected again');
  const state = readSessionState(base);
  assert.ok(state.servedObsIds.length >= 1);
});

test('renderAnchorLine stays short and reports open ledger ids', () => {
  const line = renderAnchorLine({
    sessionGoal: 'Ship the deterministic hook-driven context engine for every coding agent',
    ledger: [{ id: 'L1', text: 'a', status: 'open' }, { id: 'L2', text: 'b', status: 'done' }]
  });
  assert.ok(line.length <= 180);
  assert.match(line, /Ledger: còn 1 mục \(L1\)/);
  assert.match(line, /^\[Memorix Goal\]/);
});
