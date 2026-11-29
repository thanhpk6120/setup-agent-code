import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as U from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'memorix-gate-suite-'));
const EMPTY_MEMORIX_DIR = path.join(TMP_ROOT, 'empty-memorix-data');
fs.mkdirSync(EMPTY_MEMORIX_DIR, { recursive: true });
after(() => { U.trash(TMP_ROOT); });

function runHook(relPath, event, payload, env = {}) {
  const script = path.join(ROOT, relPath);
  const baseEnv = { ...process.env };
  delete baseEnv.MEMORIX_GATE_ENABLED;
  delete baseEnv.MEMORIX_GATE_AGY_USER_MARKDOWN;
  delete baseEnv.MEMORIX_AUTO_RECALL;
  delete baseEnv.REVIEW_GATE_READONLY;
  delete baseEnv.REVIEW_GATE_SKIP;
  const res = spawnSync(process.execPath, [script, '--event', event], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      ...baseEnv,
      TMP: TMP_ROOT,
      TEMP: TMP_ROOT,
      TMPDIR: TMP_ROOT,
      MEMORIX_DATA_DIR: EMPTY_MEMORIX_DIR,
      ...env
    },
    timeout: 10000
  });
  assert.equal(res.status, 0, `Hook ${relPath} --event ${event} failed: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

function makeTranscript(lines) {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-gate-test-'));
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, lines.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
  return { dir, file };
}

async function makeTempMemorixDataDir(projectId, workspaceRoot) {
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-db-'));
  const dbPath = path.join(dataDir, 'memorix.db');
  const db = new DatabaseSync(dbPath);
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
      projectId TEXT,
      status TEXT,
      source TEXT,
      visibility TEXT
    );
    CREATE VIRTUAL TABLE observations_fts USING fts5(
      entityName, title, narrative, facts, filesModified, concepts, attachments,
      content='observations', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER observations_fts_ai AFTER INSERT ON observations BEGIN
      INSERT INTO observations_fts(rowid, entityName, title, narrative, facts, filesModified, concepts, attachments)
      VALUES (new.id, new.entityName, new.title, new.narrative, new.facts, new.filesModified, new.concepts, new.attachments);
    END;
  `);

  const ins = db.prepare(`
    INSERT INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, attachments, createdAt, projectId, status, source, visibility)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)
  `);
  ins.run(101, 'auth', 'decision', 'Use JWT RS256 for API auth', 'Decided to rotate RS256 keys monthly and avoid HS256 shared secrets.', 'RS256 rotation', '["src/auth.mjs"]', 'auth,jwt', '2026-11-28T10:00:00Z', projectId, 'active', 'agent', 'project');
  ins.run(102, 'cache', 'gotcha', 'Redis pool leaks on unhandled timeout', 'Always wrap Redis pipeline calls with explicit abort timeout.', 'pool timeout', '["src/cache.mjs"]', 'redis,cache', '2026-11-29T08:00:00Z', projectId, 'active', 'agent', 'project');
  ins.run(103, 'shell', 'what-changed', 'Used PowerShell', 'File: src/app.mjs Tool: grep {"content":[]}', '', '["src/app.mjs"]', '', '2026-11-29T09:00:00Z', projectId, 'active', 'hook', 'project');
  ins.run(104, 'review', 'problem-solution', 'Independent Reviewer: ALL diff changes to review', 'Noise from old reviewer run', '', '[]', '', '2026-11-29T09:30:00Z', projectId, 'active', 'agent', 'project');
  ins.run(105, 'deploy', 'what-changed', 'Switch deployment pipeline to blue-green', 'Zero-downtime deploy with automatic health check rollback.', 'blue-green', '["deploy.yml"]', 'deploy', '2026-11-29T12:00:00Z', projectId, 'active', 'git', 'project');
  ins.run(106, 'user-profile', 'discovery', 'Prefers concise Vietnamese answers', 'Senior engineer preferring direct root-cause analysis.', '', '[]', '', '2026-11-29T12:30:00Z', projectId, 'active', 'agent', 'personal');
  db.close();

  fs.writeFileSync(path.join(dataDir, '.project-aliases.json'), JSON.stringify({
    version: 1,
    groups: [{
      canonical: projectId,
      aliases: [projectId],
      rootPaths: [workspaceRoot.replace(/\\/g, '/').toLowerCase()]
    }]
  }), 'utf8');

  return dataDir;
}

test('antigravity memorix-gate: start reminds once per session (fallback) and skips after memorix_project_context', () => {
  const sid = `agy-${Date.now()}-${Math.random()}`;
  const t = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug in auth module' }
  ]);
  try {
    const first = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file });
    assert.ok(Array.isArray(first.injectSteps) && first.injectSteps.length === 1);
    const sys = first.injectSteps[0].systemMessage;
    assert.match(sys?.systemMessage || '', /memorix_search/);
    assert.match(sys?.systemMessage || '', /memorix_project_context/);
    assert.match(sys?.systemMessage || '', /memorix_session_start/);
    assert.equal(sys?.metadata, undefined);

    const legacyStart = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: `${sid}-legacy`, transcriptPath: t.file }, { MEMORIX_GATE_AGY_USER_MARKDOWN: '1' });
    assert.match(legacyStart.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || '', /memorix_project_context/);

    const roStart = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: `${sid}-ro`, transcriptPath: t.file }, { REVIEW_GATE_READONLY: '1' });
    assert.deepEqual(roStart, {});

    const second = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file });
    assert.deepEqual(second, {});

    const tLoaded = makeTranscript([
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' },
      { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'mcp_memorix_memorix_project_context', args: {} }] }
    ]);
    try {
      const alreadyLoaded = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { session_id: `${sid}-2`, transcriptPath: tLoaded.file });
      assert.deepEqual(alreadyLoaded, {});
    } finally {
      U.trash(tLoaded.dir);
    }
  } finally {
    U.trash(t.dir);
  }
});

test('antigravity memorix-gate: auto-recalls on start (skipping greeting), stays silent on normal turns, and re-recalls on CHECKPOINT and context-gap', async () => {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-agy-'));
  const dataDir = await makeTempMemorixDataDir('org/demo-app', wsDir);
  const sid = `agy-recall-${Date.now()}-${Math.random()}`;
  const t = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }
  ]);
  try {
    // 1. Trivial greeting is skipped WITHOUT consuming session-start
    const greet = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, cwd: wsDir }, { MEMORIX_DATA_DIR: dataDir });
    assert.deepEqual(greet, {});

    // 2. First real task prompt triggers SQLite FTS5 auto-recall, filtering hook/reviewer noise
    fs.appendFileSync(t.file, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix JWT auth token bug' }) + '\n', 'utf8');
    const startRecall = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, cwd: wsDir }, { MEMORIX_DATA_DIR: dataDir });
    const text1 = startRecall.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(text1, /\[Memorix Recall — session-start \| project: org\/demo-app\]/);
    assert.match(text1, /obs:101/);
    assert.match(text1, /RS256/);
    assert.doesNotMatch(text1, /Used PowerShell/);
    assert.doesNotMatch(text1, /Independent Reviewer:/);

    // 3. Normal follow-up turn -> 0ms no-op
    fs.appendFileSync(t.file, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run the unit tests now' }) + '\n', 'utf8');
    const normalTurn = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, cwd: wsDir }, { MEMORIX_DATA_DIR: dataDir });
    assert.deepEqual(normalTurn, {});

    // 4. Compaction CHECKPOINT step -> automatic post-compact recall
    fs.appendFileSync(t.file, JSON.stringify({ type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming from a compaction' }) + '\n', 'utf8');
    fs.appendFileSync(t.file, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'continue checking redis cache timeout' }) + '\n', 'utf8');
    const afterCompact = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, cwd: wsDir }, { MEMORIX_DATA_DIR: dataDir });
    const text2 = afterCompact.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(text2, /\[Memorix Recall — post-compact \| project: org\/demo-app\]/);
    assert.match(text2, /obs:102/);

    // 5. Next normal turn after post-compact -> silent again
    fs.appendFileSync(t.file, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'ok proceed with patch' }) + '\n', 'utf8');
    assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, cwd: wsDir }, { MEMORIX_DATA_DIR: dataDir }), {});

    // 6. Explicit context-gap / history question -> on-demand recall
    fs.appendFileSync(t.file, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'quên mất context rồi, lần trước quyết định deploy blue-green thế nào?' }) + '\n', 'utf8');
    const gapRecall = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, cwd: wsDir }, { MEMORIX_DATA_DIR: dataDir });
    const text3 = gapRecall.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(text3, /\[Memorix Recall — context-gap \| project: org\/demo-app\]/);
    assert.match(text3, /obs:105/);
  } finally {
    U.trash(t.dir);
    U.trash(wsDir);
    U.trash(dataDir);
  }
});

test('antigravity memorix-gate: stop allows read-only, blocks unpersisted edits once, allows after memorix_store', () => {
  const readOnly = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'explain' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: 'a.js' } }] }
  ]);
  const unpersisted = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'edit' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'a.js' } }] }
  ]);
  const persisted = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'edit' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'a.js' } }, { name: 'mcp_memorix_memorix_store', args: {} }] }
  ]);
  const persistedLazy = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'edit' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'a.js' } }, { name: 'call_mcp_tool', args: { ServerName: '"memorix"', ToolName: '"memorix_store"' } }] }
  ]);
  try {
    assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'stop', { transcriptPath: readOnly.file, terminationReason: 'NO_TOOL_CALL' }), {});

    const blocked = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'stop', { transcriptPath: unpersisted.file, terminationReason: 'NO_TOOL_CALL' });
    assert.equal(blocked.decision, 'continue');
    assert.match(blocked.reason, /memorix_store/);

    // Re-running Stop in the same turn without new edits must not block in a loop
    assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'stop', { transcriptPath: unpersisted.file, terminationReason: 'NO_TOOL_CALL' }), {});

    assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'stop', { transcriptPath: unpersisted.file, continuationActive: true, terminationReason: 'NO_TOOL_CALL' }), {});
    assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'stop', { transcriptPath: persisted.file, terminationReason: 'NO_TOOL_CALL' }), {});
    assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'stop', { transcriptPath: persistedLazy.file, terminationReason: 'NO_TOOL_CALL' }), {});

    const persistedCli = makeTranscript([
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'edit' },
      { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'a.js' } }, { name: 'run_command', args: { CommandLine: 'memorix remember "Saved note"' } }] }
    ]);
    try {
      assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'stop', { transcriptPath: persistedCli.file, terminationReason: 'NO_TOOL_CALL' }), {});
    } finally {
      U.trash(persistedCli.dir);
    }
  } finally {
    U.trash(readOnly.dir);
    U.trash(unpersisted.dir);
    U.trash(persisted.dir);
    U.trash(persistedLazy.dir);
  }
});

test('antigravity memorix-gate: post emits user_markdown once per memorix call with response summary', () => {
  const sid = `agy-post-${Date.now()}-${Math.random()}`;
  const t = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'check' },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'read_file', args: { Path: 'a.js' } },
        { name: 'call_mcp_tool', args: { ServerName: '"memorix"', ToolName: '"memorix_project_context"' } }
      ]
    },
    { type: 'GENERIC', source: 'MODEL', content: 'file content' },
    { type: 'GENERIC', source: 'MODEL', content: 'Created At: 2026-11-17\nMemorix Autopilot Brief for demo\nMemories: 2 active / 3 total' }
  ]);
  try {
    const first = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'post', { conversationId: sid, transcriptPath: t.file });
    assert.ok(Array.isArray(first.injectSteps) && first.injectSteps.length === 1);
    const msg = first.injectSteps[0].systemMessage;
    assert.equal(msg.metadata, undefined);
    assert.match(msg.systemMessage, /memorix_project_context/);
    assert.match(msg.systemMessage, /Memorix Autopilot Brief for demo/);

    // Re-running without new steps should not duplicate output
    const second = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'post', { conversationId: sid, transcriptPath: t.file });
    assert.deepEqual(second, {});

    // Appending another memorix call reports only the new call
    fs.appendFileSync(t.file, JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'mcp_memorix_memorix_store', args: { title: 'Save note' } }]
    }) + '\n', 'utf8');
    const third = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'post', { conversationId: sid, transcriptPath: t.file });
    assert.ok(Array.isArray(third.injectSteps) && third.injectSteps.length === 1);
    assert.equal(third.injectSteps[0].systemMessage.metadata, undefined);
    assert.match(third.injectSteps[0].systemMessage.systemMessage, /memorix_store/);
    assert.doesNotMatch(third.injectSteps[0].systemMessage.systemMessage, /memorix_project_context/);

    // Legacy MEMORIX_GATE_AGY_USER_MARKDOWN=1 still emits metadata.user_markdown
    const legacyPost = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'post', { conversationId: `${sid}-legacy`, transcriptPath: t.file }, { MEMORIX_GATE_AGY_USER_MARKDOWN: '1' });
    assert.match(legacyPost.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || '', /memorix_store/);
  } finally {
    U.trash(t.dir);
  }
});

test('claude memorix-gate: UserPromptSubmit, SessionStart compact, auto-recall, and Stop gate', async () => {
  const sid = `claude-${Date.now()}-${Math.random()}`;
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-claude-'));
  const dataDir = await makeTempMemorixDataDir('org/claude-app', wsDir);
  const unpersisted = makeTranscript([
    { type: 'user', message: { content: 'edit auth file' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'a.js' } }] } }
  ]);
  const persisted = makeTranscript([
    { type: 'user', message: { content: 'edit' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'a.js' } }, { type: 'tool_use', name: 'mcp__memorix__memorix_session_end', input: {} }] } }
  ]);
  try {
    // Fallback mode (empty DB)
    const start1 = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: sid, transcript_path: unpersisted.file, prompt: 'edit auth file' });
    assert.equal(start1.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
    assert.match(start1.hookSpecificOutput?.additionalContext || '', /memorix_search/);
    assert.match(start1.hookSpecificOutput?.additionalContext || '', /memorix_project_context/);

    const start2 = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: sid, transcript_path: unpersisted.file, prompt: 'run tests' });
    assert.deepEqual(start2, {});

    // Compact event auto-recalls from SQLite DB
    const compactRes = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', { session_id: `${sid}-db`, transcript_path: unpersisted.file, cwd: wsDir, prompt: 'JWT auth' }, { MEMORIX_DATA_DIR: dataDir });
    assert.equal(compactRes.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(compactRes.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall — post-compact \| project: org\/claude-app\]/);
    assert.match(compactRes.hookSpecificOutput?.additionalContext || '', /obs:101/);

    // Transcript compact_boundary triggers post-compact on next prompt
    fs.appendFileSync(unpersisted.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary' }) + '\n', 'utf8');
    const afterBoundary = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: `${sid}-db`, transcript_path: unpersisted.file, cwd: wsDir, prompt: 'check redis cache' }, { MEMORIX_DATA_DIR: dataDir });
    assert.match(afterBoundary.hookSpecificOutput?.additionalContext || '', /obs:102/);

    const blocked = runHook('templates/hooks/claude/memorix-gate.mjs', 'stop', { transcript_path: unpersisted.file });
    assert.equal(blocked.decision, 'block');

    assert.deepEqual(runHook('templates/hooks/claude/memorix-gate.mjs', 'stop', { transcript_path: unpersisted.file, stop_hook_active: true }), {});
    assert.deepEqual(runHook('templates/hooks/claude/memorix-gate.mjs', 'stop', { transcript_path: persisted.file }), {});

    const postMem = runHook('templates/hooks/claude/memorix-gate.mjs', 'post', {
      tool_name: 'mcp__memorix__memorix_project_context',
      tool_response: 'Memorix Autopilot Brief\nMemories: 3 active'
    });
    assert.match(postMem.systemMessage || '', /memorix_project_context/);
    assert.match(postMem.systemMessage || '', /Memorix Autopilot Brief/);
    assert.deepEqual(runHook('templates/hooks/claude/memorix-gate.mjs', 'post', { tool_name: 'Read', tool_response: 'ok' }), {});
  } finally {
    U.trash(unpersisted.dir);
    U.trash(persisted.dir);
    U.trash(wsDir);
    U.trash(dataDir);
  }
});

test('codex memorix-gate: UserPromptSubmit auto-recall, compaction re-trigger, and Stop gate', async () => {
  const sid = `codex-${Date.now()}-${Math.random()}`;
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-codex-'));
  const dataDir = await makeTempMemorixDataDir('org/codex-app', wsDir);
  const unpersisted = makeTranscript([
    { type: 'event_msg', payload: { type: 'user_message', text: 'patch auth JWT' } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Update File: a.js\n' } }
  ]);
  const persisted = makeTranscript([
    { type: 'event_msg', payload: { type: 'user_message', text: 'patch' } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Update File: a.js\n' } },
    { type: 'response_item', payload: { type: 'function_call', name: 'memorix_store', arguments: '{}' } }
  ]);
  try {
    const start1 = runHook('templates/hooks/codex/memorix-gate.mjs', 'start', { session_id: sid, transcript_path: unpersisted.file, cwd: wsDir }, { MEMORIX_DATA_DIR: dataDir });
    assert.equal(start1.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
    assert.match(start1.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall — session-start \| project: org\/codex-app\]/);
    assert.match(start1.hookSpecificOutput?.additionalContext || '', /obs:101/);

    // Silent on normal turn
    assert.deepEqual(runHook('templates/hooks/codex/memorix-gate.mjs', 'start', { session_id: sid, transcript_path: unpersisted.file, cwd: wsDir, prompt: 'run lint' }, { MEMORIX_DATA_DIR: dataDir }), {});

    // Compaction re-triggers recall
    fs.appendFileSync(unpersisted.file, JSON.stringify({ type: 'event_msg', payload: { type: 'context_compacted' } }) + '\n', 'utf8');
    const afterCompact = runHook('templates/hooks/codex/memorix-gate.mjs', 'start', { session_id: sid, transcript_path: unpersisted.file, cwd: wsDir, prompt: 'continue redis cache' }, { MEMORIX_DATA_DIR: dataDir });
    assert.match(afterCompact.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall — post-compact/);

    const blocked = runHook('templates/hooks/codex/memorix-gate.mjs', 'stop', { transcript_path: unpersisted.file });
    assert.equal(blocked.decision, 'block');

    assert.deepEqual(runHook('templates/hooks/codex/memorix-gate.mjs', 'stop', { transcript_path: persisted.file }), {});

    const postMem = runHook('templates/hooks/codex/memorix-gate.mjs', 'post', {
      tool_name: 'memorix_store',
      tool_response: '[OK] Stored observation #42'
    });
    assert.match(postMem.systemMessage || '', /memorix_store/);
    assert.match(postMem.systemMessage || '', /Stored observation #42/);
    assert.deepEqual(runHook('templates/hooks/codex/memorix-gate.mjs', 'post', { tool_name: 'apply_patch', tool_response: 'ok' }), {});
  } finally {
    U.trash(unpersisted.dir);
    U.trash(persisted.dir);
    U.trash(wsDir);
    U.trash(dataDir);
  }
});

test('opencode memorix-gate plugin recalls on start/compacted/context-gap and reminds on idle after unpersisted edits', async () => {
  const pluginSrc = fs.readFileSync(path.join(ROOT, 'templates/hooks/opencode/memorix-gate.js'), 'utf8');
  const recallSrc = fs.readFileSync(path.join(ROOT, 'templates/hooks/common/memorix-recall.mjs'), 'utf8');
  const modDir = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-opencode-test-'));
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-opencode-'));
  const dataDir = await makeTempMemorixDataDir('org/opencode-app', wsDir);
  const prevEnabled = process.env.MEMORIX_GATE_ENABLED;
  const prevReadonly = process.env.REVIEW_GATE_READONLY;
  const prevDataDir = process.env.MEMORIX_DATA_DIR;
  delete process.env.MEMORIX_GATE_ENABLED;
  delete process.env.REVIEW_GATE_READONLY;
  process.env.MEMORIX_DATA_DIR = dataDir;
  try {
    fs.mkdirSync(path.join(modDir, 'node_modules/@opencode/plugin'), { recursive: true });
    fs.writeFileSync(path.join(modDir, 'node_modules/@opencode/plugin/package.json'), '{"name":"@opencode/plugin","type":"module","main":"index.js"}');
    fs.writeFileSync(path.join(modDir, 'node_modules/@opencode/plugin/index.js'), 'export const Plugin = { define: (p) => p };');
    fs.writeFileSync(path.join(modDir, 'memorix-recall.mjs'), recallSrc);
    const pluginFile = path.join(modDir, 'memorix-gate.mjs');
    fs.writeFileSync(pluginFile, pluginSrc);
    const { default: plugin } = await import(pathToFileURL(pluginFile).href);

    const hooks = {};
    const synthetics = [];
    const toasts = [];
    await plugin.setup({
      tui: {
        showToast: async (t) => { toasts.push(t); }
      },
      session: {
        hook: (name, fn) => { hooks[`session.${name}`] = fn; },
        synthetic: async (msg) => { synthetics.push(msg); }
      },
      tool: {
        hook: (name, fn) => { hooks[`tool.${name}`] = fn; }
      }
    });

    const sys1 = [];
    await hooks['session.context']({ sessionID: 's1', cwd: wsDir, prompt: 'fix JWT auth', system: sys1 });
    assert.equal(sys1.length, 1);
    assert.match(sys1[0].text, /\[Memorix Recall — session-start \| project: org\/opencode-app\]/);
    assert.match(sys1[0].text, /obs:101/);

    const sys2 = [];
    await hooks['session.context']({ sessionID: 's1', cwd: wsDir, prompt: 'run tests', system: sys2 });
    assert.equal(sys2.length, 0);

    // Compaction re-triggers recall
    await hooks['session.compacted']({ sessionID: 's1' });
    const sys3 = [];
    await hooks['session.context']({ sessionID: 's1', cwd: wsDir, prompt: 'check redis cache', system: sys3 });
    assert.equal(sys3.length, 1);
    assert.match(sys3[0].text, /post-compact/);

    await hooks['tool.execute.after']({ sessionID: 's1', status: 'completed', tool: 'edit' });
    await hooks['session.experimental.idle']({ sessionID: 's1', background: [] });
    assert.equal(synthetics.length, 1);
    assert.match(synthetics[0].text, /memorix_store/);

    await hooks['session.experimental.idle']({ sessionID: 's1', background: [] });
    assert.equal(synthetics.length, 1);

    await hooks['tool.execute.after']({ sessionID: 's1', status: 'completed', tool: 'edit' });
    await hooks['tool.execute.after']({ sessionID: 's1', status: 'completed', tool: 'mcp_memorix_memorix_store', output: '[OK] Stored #7' });
    await hooks['session.experimental.idle']({ sessionID: 's1', background: [] });
    assert.equal(synthetics.length, 1);
    assert.equal(toasts.length, 1);
    assert.match(toasts[0].message, /memorix_store: \[OK\] Stored #7/);

    // task-7960 Medium #12: execute.after respects disabled/readonly guards
    process.env.MEMORIX_GATE_ENABLED = '0';
    await hooks['tool.execute.after']({ sessionID: 's-dis', status: 'completed', tool: 'mcp_memorix_memorix_store', output: 'Ignored disabled' });
    delete process.env.MEMORIX_GATE_ENABLED;
    process.env.REVIEW_GATE_READONLY = '1';
    await hooks['tool.execute.after']({ sessionID: 's-ro', status: 'completed', tool: 'mcp_memorix_memorix_store', output: 'Ignored readonly' });
    delete process.env.REVIEW_GATE_READONLY;
    await hooks['tool.execute.after']({ sessionID: 's-agent-ro', agent: 'advisor-readonly', status: 'completed', tool: 'mcp_memorix_memorix_store', output: 'Ignored agent' });
    assert.equal(toasts.length, 1, 'execute.after must not emit toast when disabled or read-only');
  } finally {
    if (prevEnabled === undefined) delete process.env.MEMORIX_GATE_ENABLED;
    else process.env.MEMORIX_GATE_ENABLED = prevEnabled;
    if (prevReadonly === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevReadonly;
    if (prevDataDir === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = prevDataDir;
    U.trash(modDir);
    U.trash(wsDir);
    U.trash(dataDir);
  }
});

test('omp memorix-gate extension recalls on start/session_compact/context-gap and followUp on agent_end after unpersisted edits', async () => {
  const tsSrc = fs.readFileSync(path.join(ROOT, 'templates/hooks/omp/memorix-gate.ts'), 'utf8');
  const recallSrc = fs.readFileSync(path.join(ROOT, 'templates/hooks/common/memorix-recall.mjs'), 'utf8');
  const jsSrc = tsSrc
    .replace(/interface PiContext \{[\s\S]*?\}\r?\n/, '')
    .replace(/interface PiInstance \{[\s\S]*?\}\r?\n\r?\n/, '')
    .replace(/let recallModPromise: Promise<any> \| null = null;/g, 'let recallModPromise = null;')
    .replace(/function isReadOnlyAgent\(ctx\?: PiContext\): boolean/g, 'function isReadOnlyAgent(ctx)')
    .replace(/function extractText\(raw: unknown\): string/g, 'function extractText(raw)')
    .replace(/function summarizeToolResult\(raw: unknown\): string/g, 'function summarizeToolResult(raw)')
    .replace(/const obj = raw as Record<string, unknown>;/g, 'const obj = raw;')
    .replace(/const obj = \(event && typeof event === 'object' \? event : \{\}\) as Record<string, unknown>;/g, "const obj = (event && typeof event === 'object' ? event : {});")
    .replace(/\(pi: PiInstance\)/g, '(pi)')
    .replace(/\((_?event): unknown, ctx\?: PiContext\)/g, '($1, ctx)')
    .replace(/\(event: unknown\)/g, '(event)')
    .replace(/event as Record<string, unknown>/g, 'event');
  const modDir = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-omp-test-'));
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-omp-'));
  const dataDir = await makeTempMemorixDataDir('org/omp-app', wsDir);
  const prevEnabled = process.env.MEMORIX_GATE_ENABLED;
  const prevReadonly = process.env.REVIEW_GATE_READONLY;
  const prevDataDir = process.env.MEMORIX_DATA_DIR;
  delete process.env.MEMORIX_GATE_ENABLED;
  delete process.env.REVIEW_GATE_READONLY;
  process.env.MEMORIX_DATA_DIR = dataDir;
  try {
    fs.writeFileSync(path.join(modDir, 'memorix-recall.mjs'), recallSrc);
    const extFile = path.join(modDir, 'memorix-gate.mjs');
    fs.writeFileSync(extFile, jsSrc);
    const { default: register } = await import(pathToFileURL(extFile).href);

    const handlers = {};
    const followUps = [];
    const messages = [];
    register({
      on: (ev, fn) => { handlers[ev] = fn; },
      sendMessage: (msg, opts) => { messages.push({ msg, opts }); },
      sendUserMessage: (msg, opts) => { followUps.push({ msg, opts }); }
    });

    const start1 = await handlers.before_agent_start({ prompt: 'fix JWT auth' }, { cwd: wsDir });
    assert.equal(start1?.message?.customType, 'memorix-gate');
    assert.match(start1?.message?.content || '', /\[Memorix Recall — session-start \| project: org\/omp-app\]/);
    assert.match(start1?.message?.content || '', /obs:101/);
    assert.equal(await handlers.before_agent_start({ prompt: 'run tests' }, { cwd: wsDir }), undefined);

    // Compaction re-triggers recall
    handlers.session_compact();
    const afterCompact = await handlers.before_agent_start({ prompt: 'redis cache' }, { cwd: wsDir });
    assert.match(afterCompact?.message?.content || '', /post-compact/);

    // Context-gap re-triggers recall
    const gap = await handlers.before_agent_start({ prompt: 'thiếu context rồi, lần trước deploy thế nào?' }, { cwd: wsDir });
    assert.match(gap?.message?.content || '', /context-gap/);

    handlers.tool_call({ toolName: 'edit' });
    handlers.agent_end({});
    assert.equal(followUps.length, 1);
    assert.equal(followUps[0].opts.deliverAs, 'followUp');

    handlers.agent_end({});
    assert.equal(followUps.length, 1);

    handlers.tool_call({ toolName: 'edit' });
    handlers.tool_call({ toolName: 'memorix_store' });
    handlers.tool_result({ toolName: 'memorix_store', content: 'Stored #99' });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].msg.display, true);
    assert.equal(messages[0].opts.triggerTurn, false);
    assert.match(messages[0].msg.content, /memorix_store: Stored #99/);
    handlers.agent_end({});
    assert.equal(followUps.length, 1);

    handlers.session_start();
    const roCtx = { agent: { name: 'advisor-readonly' }, cwd: wsDir };
    assert.equal(await handlers.before_agent_start({ prompt: 'review diff' }, roCtx), undefined);
    handlers.tool_call({ toolName: 'edit' });
    handlers.tool_result({ toolName: 'memorix_store', content: 'Ignored' }, roCtx);
    handlers.agent_end({}, roCtx);
    assert.equal(messages.length, 1);
    assert.equal(followUps.length, 1);
  } finally {
    if (prevEnabled === undefined) delete process.env.MEMORIX_GATE_ENABLED;
    else process.env.MEMORIX_GATE_ENABLED = prevEnabled;
    if (prevReadonly === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevReadonly;
    if (prevDataDir === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = prevDataDir;
    U.trash(modDir);
    U.trash(wsDir);
    U.trash(dataDir);
  }
});
