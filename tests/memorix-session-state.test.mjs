import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as U from '../core/lib/util.mjs';
import {
  isContinuationPrompt,
  recallProjectMemories,
  saveCompactionCheckpoint
} from '../templates/hooks/common/memorix-recall.mjs';

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'memorix-session-state-'));
after(() => { U.trash(TMP_ROOT); });

function makeDataDir(wsDir) {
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
    CREATE TABLE compaction_checkpoints (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      session_id TEXT,
      agent TEXT,
      phase TEXT,
      capture_kind TEXT,
      reason TEXT,
      source_event TEXT,
      source_key TEXT,
      summary TEXT,
      details_json TEXT,
      transcript_available INTEGER,
      status TEXT,
      pre_captured_at TEXT,
      completed_at TEXT,
      delivery_count INTEGER,
      created_at TEXT,
      updated_at TEXT
    );
  `);
  const projectId = `local/${path.basename(wsDir)}`;
  const now = new Date().toISOString();
  const narrative = `Retry queue decision detail. ${'x'.repeat(260)} TAIL_MARKER_FULL_NARRATIVE_501`;
  const insertObs = db.prepare(`
    INSERT INTO observations (
      id, entityName, type, title, narrative, facts, filesModified, concepts, attachments,
      createdAt, updatedAt, projectId, sessionId, status, source, sourceDetail, visibility
    ) VALUES (?, ?, ?, ?, ?, '', ?, ?, '', ?, ?, ?, ?, 'active', 'agent', 'explicit', 'project')
  `);
  insertObs.run(
    501, 'retry-queue', 'decision', 'Keep retry queue bounded',
    narrative, '["src/retry.mjs"]', 'retry queue', now, now, projectId, 'sess-state-1'
  );
  for (let i = 502; i <= 518; i++) {
    if (i === 507) continue;
    insertObs.run(
      i, 'retry-queue', 'decision', `Saved session decision ${i}`,
      `Saved observation narrative ${i}.`, `["src/retry-${i}.mjs"]`, 'retry queue', now, now, projectId, 'sess-saved-other'
    );
  }
  insertObs.run(
    507, 'retry-queue', 'decision', 'Retry queue metrics follow-up',
    'Related session observation ingested automatically.', '["src/retry.mjs"]', 'retry queue', now, now, projectId, 'sess-state-1'
  );
  db.close();
  return dataDir;
}

test('session checkpoint persists goal, recent requests, wider notes, and injects full saved observations once', async () => {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-'));
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  const dataDir = makeDataDir(wsDir);
  const saved = await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-state-1',
    agent: 'claude',
    reason: 'pre-compact',
    task: 'Fix retry queue backoff jitter',
    goal: 'Harden the background retry queue',
    userPrompts: ['Harden the background retry queue', 'Update retry metrics', 'Fix retry queue backoff jitter'],
    editedFiles: ['src/retry.mjs'],
    assistantNotes: [
      'Decided to cap the retry queue to 100 entries and keep deterministic ordering.',
      'Confirmed exponential jitter avoids the thundering herd regression under retry load.'
    ],
    savedObsIds: [501],
    dataDir
  });
  assert.equal(saved.ok, true);
  assert.match(saved.summary, /- Goal: Harden the background retry queue/);
  assert.match(saved.summary, /- Recent requests: .*Update retry metrics/);
  assert.match(saved.summary, /keep deterministic ordering/);

  const cpFile = path.join(dataDir, '.compaction-checkpoints', `sess-${crypto.createHash('sha1').update('claude:sess-state-1').digest('hex').slice(0, 16)}.json`);
  const rec = JSON.parse(fs.readFileSync(cpFile, 'utf8'));
  assert.equal(rec.goal, 'Harden the background retry queue');
  assert.deepEqual(rec.userPrompts, ['Harden the background retry queue', 'Update retry metrics', 'Fix retry queue backoff jitter']);
  assert.equal(rec.assistantNotes.length, 2);
  assert.match(rec.assistantNotes[0], /cap the retry queue to 100 entries/);

  // Derived human-readable goal markdown must exist next to the checkpoint JSON.
  const mdFile = cpFile.replace(/\.json$/, '.md');
  assert.ok(fs.existsSync(mdFile), 'session goal markdown must be written next to checkpoint JSON');
  const md = fs.readFileSync(mdFile, 'utf8');
  assert.match(md, /# Session Goal/);
  assert.match(md, /## Goal\nHarden the background retry queue/);
  assert.match(md, /## Latest task\nFix retry queue backoff jitter/);

  const recall = await recallProjectMemories({
    cwd: wsDir,
    prompt: '',
    reason: 'post-compact',
    sessionId: 'sess-state-1',
    agent: 'claude',
    dataDir
  });
  assert.equal(recall.ok, true);
  assert.equal(recall.savedCount, 1);
  assert.match(recall.text, /### Trạng thái phiên \(lõi\)/);
  assert.match(recall.text, /- Mục tiêu: Harden the background retry queue/);
  assert.match(recall.text, /- Việc hiện tại: Fix retry queue backoff jitter/);
  assert.match(recall.text, /### Ký ức phiên \(chỉ số/);
  assert.match(recall.text, /obs:501/);
  assert.doesNotMatch(recall.text, /TAIL_MARKER_FULL_NARRATIVE_501/, 'pointer mode must not dump full saved narratives after compact');
  assert.equal((recall.text.match(/obs:501/g) || []).length, 1, 'saved observation index must not be duplicated in matched section');
  assert.ok(recall.text.length <= 3600, `pointer-mode recall must stay bounded, got ${recall.text.length}`);

  // Rollback flag restores the legacy full-narrative post-compact injection.
  const prevFull = process.env.MEMORIX_POST_COMPACT_FULL;
  process.env.MEMORIX_POST_COMPACT_FULL = '1';
  try {
    const fullRecall = await recallProjectMemories({
      cwd: wsDir, prompt: '', reason: 'post-compact', sessionId: 'sess-state-1', agent: 'claude', dataDir
    });
    assert.equal(fullRecall.ok, true);
    assert.match(fullRecall.text, /- Goal: Harden the background retry queue/);
    assert.match(fullRecall.text, /TAIL_MARKER_FULL_NARRATIVE_501/, 'MEMORIX_POST_COMPACT_FULL=1 must restore full saved narratives');
  } finally {
    if (prevFull === undefined) delete process.env.MEMORIX_POST_COMPACT_FULL;
    else process.env.MEMORIX_POST_COMPACT_FULL = prevFull;
  }
});

test('task switch resets epoch goal while same-task saves preserve prior goal', async () => {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-switch-'));
  const dataDir = makeDataDir(wsDir);
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-switch',
    agent: 'claude',
    task: 'Refactor billing exporter',
    goal: 'Ship billing exporter v2',
    dataDir
  });
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-switch',
    agent: 'claude',
    task: 'Refactor billing exporter',
    goal: 'Ship billing exporter v2',
    userPrompts: ['Ship billing exporter v2', 'Add retry metrics'],
    mergeExisting: true,
    preserveTask: true,
    dataDir
  });
  const sameTaskRecall = await recallProjectMemories({
    cwd: wsDir, prompt: '', reason: 'post-compact', sessionId: 'sess-switch', agent: 'claude', dataDir
  });
  assert.match(sameTaskRecall.text, /- Mục tiêu: Ship billing exporter v2/);
  assert.match(sameTaskRecall.text, /Add retry metrics/);

  // Active-task wording change without explicit pivot keeps the session goal and history.
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-switch',
    agent: 'claude',
    task: 'Build analytics funnel chart',
    goal: 'Build analytics funnel chart',
    userPrompts: ['Build analytics funnel chart'],
    mergeExisting: true,
    preserveTask: true,
    dataDir
  });
  const wordingRecall = await recallProjectMemories({
    cwd: wsDir, prompt: '', reason: 'post-compact', sessionId: 'sess-switch', agent: 'claude', dataDir
  });
  assert.match(wordingRecall.text, /- Việc hiện tại: Build analytics funnel chart/);
  assert.match(wordingRecall.text, /- Mục tiêu: Ship billing exporter v2/);
  assert.match(wordingRecall.text, /Add retry metrics/);

  // Explicit pivot updates the session goal and starts a fresh epoch prompt list.
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-switch',
    agent: 'claude',
    task: 'đổi sang việc mới: Build analytics funnel chart',
    goal: 'Build analytics funnel chart',
    userPrompts: ['Build analytics funnel chart'],
    mergeExisting: true,
    preserveTask: true,
    dataDir
  });
  const switchedRecall = await recallProjectMemories({
    cwd: wsDir, prompt: '', reason: 'post-compact', sessionId: 'sess-switch', agent: 'claude', dataDir
  });
  assert.match(switchedRecall.text, /- Mục tiêu: Build analytics funnel chart/);
  assert.doesNotMatch(switchedRecall.text, /- Mục tiêu: Ship billing exporter v2/);
  assert.doesNotMatch(switchedRecall.text, /Add retry metrics/);
});

test('short follow-up prompts are recognized as continuations without hiding real short tasks', () => {
  for (const prompt of ['rà tiếp', 'vẫn chưa được?', 'xong chưa', 'login rồi', 'sửa tiếp', 'continue', 'continue after compact', 'continue the task', 'tiếp tục công việc']) {
    assert.equal(isContinuationPrompt(prompt), true, `expected continuation: ${prompt}`);
  }
  for (const prompt of ['fix JWT auth', 'Build analytics funnel chart components', 'continue checking redis cache timeout']) {
    assert.equal(isContinuationPrompt(prompt), false, `expected real task: ${prompt}`);
  }
});

test('post-compact with many saved observations keeps matched slot free and dedupes overlapping prompts and newest notes', async () => {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-many-'));
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  const dataDir = makeDataDir(wsDir);
  const notes = Array.from({ length: 8 }, (_, i) => `${i === 7 ? 'LATEST_NOTE_MARKER ' : ''}${i === 0 ? 'OLDEST_NOTE_MARKER ' : ''}${'n'.repeat(220)} note-${i}`);
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-state-1',
    agent: 'claude',
    reason: 'pre-compact',
    task: 'Retry queue metrics check',
    goal: 'Stabilize retry queue',
    userPrompts: ['Stabilize retry queue', 'Add retry metrics', 'Check retry metrics'],
    editedFiles: ['src/retry.mjs'],
    assistantNotes: notes,
    savedObsIds: [501, 502, 503, 504, 505, 506],
    dataDir
  });
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-state-1',
    agent: 'claude',
    reason: 'pre-compact',
    task: 'Retry queue metrics check',
    goal: 'Stabilize retry queue',
    userPrompts: ['Stabilize retry queue', 'Add retry metrics', 'Check retry metrics'],
    mergeExisting: true,
    preserveTask: true,
    dataDir
  });
  const rec = JSON.parse(fs.readFileSync(
    path.join(dataDir, '.compaction-checkpoints', `sess-${crypto.createHash('sha1').update('claude:sess-state-1').digest('hex').slice(0, 16)}.json`),
    'utf8'
  ));
  assert.deepEqual(rec.userPrompts, ['Stabilize retry queue', 'Add retry metrics', 'Check retry metrics']);
  assert.match(rec.summary, /LATEST_NOTE_MARKER/);
  assert.doesNotMatch(rec.summary, /OLDEST_NOTE_MARKER/, 'newest notes must win the bounded budget');
  assert.equal(rec.assistantNotes.length, 6, 'checkpoint must keep the documented max of 6 assistant notes');

  const recall = await recallProjectMemories({
    cwd: wsDir,
    prompt: '',
    reason: 'post-compact',
    sessionId: 'sess-state-1',
    agent: 'claude',
    dataDir
  });
  const matchedPart = recall.text.split('### Liên quan đến yêu cầu hiện tại')[1]?.split('### Ký ức phiên')[0] || '';
  const savedPart = recall.text.split('### Ký ức phiên (chỉ số')[1]?.split('### Liên quan đến yêu cầu hiện tại')[0] || '';
  assert.match(matchedPart, /obs:507/, 'non-saved session observation must still fill matched slots when savedObsIds >= 5');
  assert.match(savedPart, /obs:506/);
  assert.doesNotMatch(savedPart, /obs:507/);
  assert.ok(savedPart.match(/obs:50[1-6]/g)?.length <= 5, 'pointer mode keeps at most 5 latest saved observations in the index');
  assert.match(recall.text, /- Mục tiêu: Stabilize retry queue/);
});

test('epoch 2 after compaction keeps its own goal and prompts distinct from task, and parallel sessions stay isolated', async () => {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-epoch-'));
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  const dataDir = makeDataDir(wsDir);
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-epoch',
    agent: 'claude',
    reason: 'pre-compact',
    task: 'Epoch 1 task',
    goal: 'Epoch 1 goal',
    dataDir
  });
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-epoch',
    agent: 'claude',
    reason: 'pre-compact',
    task: 'đổi sang: Implement epoch 2 concrete task',
    goal: 'Stabilize epoch 2 outcome',
    userPrompts: ['Stabilize epoch 2 outcome', 'Add metrics for epoch 2', 'Implement epoch 2 concrete task'],
    mergeExisting: true,
    preserveTask: true,
    dataDir
  });
  const rec = JSON.parse(fs.readFileSync(
    path.join(dataDir, '.compaction-checkpoints', `sess-${crypto.createHash('sha1').update('claude:sess-epoch').digest('hex').slice(0, 16)}.json`),
    'utf8'
  ));
  assert.equal(rec.goal, 'Stabilize epoch 2 outcome');
  assert.deepEqual(rec.userPrompts, ['Stabilize epoch 2 outcome', 'Add metrics for epoch 2', 'Implement epoch 2 concrete task']);
  assert.match(rec.summary, /- Goal: Stabilize epoch 2 outcome/);
  assert.match(rec.summary, /- Recent requests: .*Add metrics for epoch 2/);

  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-parallel-A',
    agent: 'claude',
    task: 'Session A task',
    goal: 'Session A goal',
    savedObsIds: [501],
    dataDir
  });
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-parallel-B',
    agent: 'claude',
    task: 'Session B task',
    goal: 'Session B goal',
    savedObsIds: [502],
    dataDir
  });
  const recA = await recallProjectMemories({
    cwd: wsDir, prompt: '', reason: 'post-compact', sessionId: 'sess-parallel-A', agent: 'claude', dataDir
  });
  assert.match(recA.text, /Session A task/);
  assert.match(recA.text, /obs:501/);
  assert.doesNotMatch(recA.text, /Session B/);
  assert.doesNotMatch(recA.text, /obs:502/);

  // 15 saved observations: oldest saved ids must not occupy matched slots ahead of a real session/file match.
  const db = new DatabaseSync(path.join(dataDir, 'memorix.db'));
  db.prepare(`
    INSERT INTO observations (
      id, entityName, type, title, narrative, facts, filesModified, concepts, attachments,
      createdAt, updatedAt, projectId, sessionId, status, source, sourceDetail, visibility
    ) VALUES (?, ?, ?, ?, ?, '', ?, ?, '', ?, ?, ?, NULL, 'active', 'agent', 'explicit', 'project')
  `).run(
    519, 'retry-queue', 'decision', 'Retry queue project-level fix',
    'File-matched project observation must surface in matched.', '["src/retry.mjs"]', 'retry queue',
    new Date().toISOString(), new Date().toISOString(), `local/${path.basename(wsDir)}`
  );
  db.close();
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-many-saved',
    agent: 'claude',
    task: 'Retry queue metrics check',
    goal: 'Stabilize retry queue',
    editedFiles: ['src/retry.mjs'],
    savedObsIds: [501, 502, 503, 504, 505, 506, 508, 509, 510, 511, 512, 513, 514, 515, 516],
    dataDir
  });
  const manyRecall = await recallProjectMemories({
    cwd: wsDir, prompt: '', reason: 'post-compact', sessionId: 'sess-many-saved', agent: 'claude', dataDir
  });
  const manyMatched = manyRecall.text.split('### Liên quan đến yêu cầu hiện tại')[1]?.split('### Ký ức đã lưu')[0] || '';
  assert.match(manyMatched, /obs:519/, 'real session/file match must not be crowded out by >8 old saved obsIds');
  assert.match(manyRecall.text, /obs:516/, 'latest saved observation must be injected');

  // Context-gap with a long checkpoint and saved observations must still render saved memory.
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-gap-saved',
    agent: 'claude',
    reason: 'manual-compact',
    task: 'Analyze retry queue under context gap',
    editedFiles: Array.from({ length: 10 }, (_, i) => `src/gap-long-module-name-${i}.mjs`),
    assistantNotes: Array.from({ length: 8 }, (_, i) => `Gap note ${i} ${'g'.repeat(180)}`),
    savedObsIds: [501],
    dataDir
  });
  const ftsDb = new DatabaseSync(path.join(dataDir, 'memorix.db'));
  ftsDb.exec("CREATE VIRTUAL TABLE IF NOT EXISTS observations_fts USING fts5(entityName, title, narrative, facts, filesModified, concepts, attachments, content='observations', content_rowid='id', tokenize='unicode61 remove_diacritics 2')");
  ftsDb.exec("INSERT INTO observations_fts(observations_fts) VALUES('rebuild')");
  ftsDb.close();
  const gapRecall = await recallProjectMemories({
    cwd: wsDir, prompt: 'quên context rồi, retry queue', reason: 'context-gap', sessionId: 'sess-gap-saved', agent: 'claude', dataDir
  });
  assert.match(gapRecall.text, /Analyze retry queue under context gap/);
  assert.match(gapRecall.text, /obs:501/, 'context-gap must still inject saved session observations');
  assert.ok(gapRecall.matchedCount >= 1, 'context-gap long checkpoint + saved section must still leave budget for matched memories');
  assert.ok(gapRecall.recentCount >= 1, 'context-gap long checkpoint + saved section must still leave budget for recent memories');
});
