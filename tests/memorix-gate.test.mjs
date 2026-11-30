import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as U from '../core/lib/util.mjs';
import { recallProjectMemories, resolveProjectIds } from '../templates/hooks/common/memorix-recall.mjs';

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

async function makeTempMemorixDataDir(projectId, workspaceRoot, { extraHookNoise = 0, includeProjectObs = true } = {}) {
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
  if (includeProjectObs) {
    ins.run(101, 'auth', 'decision', 'Use JWT RS256 for API auth', 'Decided to rotate RS256 keys monthly and avoid HS256 shared secrets.', 'RS256 rotation', '["src/auth.mjs"]', 'auth,jwt', '2026-11-28T10:00:00Z', projectId, 'active', 'agent', 'project');
    ins.run(102, 'cache', 'gotcha', 'Redis pool leaks on unhandled timeout', 'Always wrap Redis pipeline calls with explicit abort timeout.', 'pool timeout', '["src/cache.mjs"]', 'redis,cache', '2026-11-29T08:00:00Z', projectId, 'active', 'agent', 'project');
    ins.run(103, 'shell', 'what-changed', 'Used PowerShell', 'File: src/app.mjs Tool: grep {"content":[]}', '', '["src/app.mjs"]', '', '2026-11-29T09:00:00Z', projectId, 'active', 'hook', 'project');
    ins.run(104, 'review', 'problem-solution', 'Independent Reviewer: ALL diff changes to review', 'Noise from old reviewer run', '', '[]', '', '2026-11-29T09:30:00Z', projectId, 'active', 'agent', 'project');
    ins.run(105, 'deploy', 'what-changed', 'Switch deployment pipeline to blue-green', 'Zero-downtime deploy with automatic health check rollback.', 'blue-green', '["deploy.yml"]', 'deploy', '2026-11-29T12:00:00Z', projectId, 'active', 'git', 'project');
  }
  ins.run(106, 'user-profile', 'discovery', 'Prefers concise Vietnamese answers', 'Senior engineer preferring direct root-cause analysis.', '', '[]', '', '2026-11-29T12:30:00Z', projectId, 'active', 'agent', 'personal');

  for (let i = 0; i < extraHookNoise; i++) {
    ins.run(200 + i, 'shell', 'what-changed', `Used PowerShell #${i}`, `File: src/file${i}.mjs Tool: bash auth jwt`, '', '["src/app.mjs"]', '', '2026-11-29T13:00:00Z', projectId, 'active', 'hook', 'project');
  }
  db.close();

  if (workspaceRoot) {
    fs.writeFileSync(path.join(dataDir, '.project-aliases.json'), JSON.stringify({
      version: 1,
      groups: [{
        canonical: projectId,
        aliases: [projectId],
        rootPaths: [workspaceRoot.replace(/\\/g, '/').toLowerCase()]
      }]
    }), 'utf8');
  }

  return dataDir;
}

test('memorix-recall: resolves Git worktree commondir, deduplicates user-profile, avoids 0-project-memory false hit, and filters >24 hook noise rows in SQL', async () => {
  // 1. Git worktree commondir resolution
  const repoDir = fs.mkdtempSync(path.join(TMP_ROOT, 'wt-repo-'));
  const wtDir = fs.mkdtempSync(path.join(TMP_ROOT, 'wt-branch-'));
  const commonGit = path.join(repoDir, '.git');
  const wtGit = path.join(commonGit, 'worktrees', 'feat-branch');
  fs.mkdirSync(wtGit, { recursive: true });
  fs.writeFileSync(path.join(commonGit, 'config'), '[remote "origin"]\n\turl = https://github.com/acme/worktree-proj.git\n', 'utf8');
  fs.writeFileSync(path.join(wtGit, 'commondir'), '../..\n', 'utf8');
  fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGit}\n`, 'utf8');

  const resolved = resolveProjectIds(wtDir, EMPTY_MEMORIX_DIR);
  assert.equal(resolved.primaryId, 'acme/worktree-proj');
  assert.ok(resolved.projectIds.includes('acme/worktree-proj'));

  // 2. SQL-level hook noise filtering (>30 newer hook rows must not hide real decisions) + user-profile dedupe
  const dataDir = await makeTempMemorixDataDir('acme/worktree-proj', '', { extraHookNoise: 30, includeProjectObs: true });
  const r = await recallProjectMemories({ cwd: wtDir, prompt: 'JWT auth decision', reason: 'session-start', dataDir });
  assert.equal(r.ok, true);
  assert.match(r.text, /obs:101/);
  assert.match(r.text, /obs:105/);
  assert.doesNotMatch(r.text, /Used PowerShell/);
  // obs:106 (user-profile) must appear AT MOST once (only under profile section, never duplicated in recent)
  const profileMatches = r.text.match(/obs:106/g) || [];
  assert.equal(profileMatches.length, 1);
  assert.equal(r.totalCount, r.matchedCount + r.recentCount + r.profileCount);

  // 3. Brand-new repo with 0 project memories + global user-profile must return ok=false so fallback still runs
  const emptyProjDir = fs.mkdtempSync(path.join(TMP_ROOT, 'fresh-proj-'));
  const dataOnlyProfile = await makeTempMemorixDataDir('acme/other-proj', '', { includeProjectObs: false });
  const rEmpty = await recallProjectMemories({ cwd: emptyProjDir, prompt: 'start new feature', reason: 'session-start', dataDir: dataOnlyProfile });
  assert.equal(rEmpty.ok, false);
  assert.equal(rEmpty.reason, 'empty');
});

test('antigravity memorix-gate: start reminds once per session (fallback) and skips after memorix_project_context', () => {
  const sid = `agy-${Date.now()}-${Math.random()}`;
  const t = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug in auth module' }
  ]);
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
  const alreadyLoaded = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { session_id: `${sid}-2`, transcriptPath: tLoaded.file });
  assert.deepEqual(alreadyLoaded, {});
});

test('antigravity memorix-gate: auto-recalls with workspacePaths, fresh payload.prompt, array parts, CHECKPOINT, and context-gap', async () => {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-agy-'));
  const dataDir = await makeTempMemorixDataDir('org/demo-app', wsDir);
  const sid = `agy-recall-${Date.now()}-${Math.random()}`;
  const t = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: [{ type: 'text', text: 'hi' }] }
  ]);

  // 1. Trivial greeting is skipped WITHOUT consuming session-start
  const greet = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, workspacePaths: [wsDir] }, { MEMORIX_DATA_DIR: dataDir });
  assert.deepEqual(greet, {});

  // 2. First real task passed via payload.prompt (before transcript appends USER_INPUT) must NOT be overwritten by old "hi"
  const startRecall = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, workspacePaths: [wsDir], prompt: 'fix JWT auth token bug' }, { MEMORIX_DATA_DIR: dataDir });
  const text1 = startRecall.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(text1, /\[Memorix Recall — session-start \| project: org\/demo-app\]/);
  assert.match(text1, /obs:101/);
  assert.doesNotMatch(text1, /Used PowerShell/);
  assert.doesNotMatch(text1, /Independent Reviewer:/);

  // 3. Normal follow-up turn -> 0ms no-op
  fs.appendFileSync(t.file, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run the unit tests now' }) + '\n', 'utf8');
  assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, workspacePaths: [wsDir] }, { MEMORIX_DATA_DIR: dataDir }), {});

  // 4. Compaction CHECKPOINT step -> automatic post-compact recall
  fs.appendFileSync(t.file, JSON.stringify({ type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming from a compaction' }) + '\n', 'utf8');
  fs.appendFileSync(t.file, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'continue checking redis cache timeout' }) + '\n', 'utf8');
  const afterCompact = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, workspacePaths: [wsDir] }, { MEMORIX_DATA_DIR: dataDir });
  const text2 = afterCompact.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(text2, /\[Memorix Recall — post-compact \| project: org\/demo-app\]/);
  assert.match(text2, /obs:102/);

  // 5. Next normal turn -> silent
  fs.appendFileSync(t.file, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'ok proceed with patch' }) + '\n', 'utf8');
  assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, workspacePaths: [wsDir] }, { MEMORIX_DATA_DIR: dataDir }), {});

  // 6. Explicit context-gap via fresh payload.prompt (even before transcript writes USER_INPUT)
  const gapRecall = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, workspacePaths: [wsDir], prompt: 'quên mất context rồi, lần trước quyết định deploy blue-green thế nào?' }, { MEMORIX_DATA_DIR: dataDir });
  const text3 = gapRecall.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(text3, /\[Memorix Recall — context-gap \| project: org\/demo-app\]/);
  assert.match(text3, /obs:105/);
});

test('antigravity memorix-gate: stop ignores synthetic review-gate blocks and enforces save once', () => {
  const readOnly = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'explain' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: 'a.js' } }] }
  ]);
  const unpersistedWithSynthetic = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'edit' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'a.js' } }] },
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Stop hook blocked termination: [Review Gate] please review' }
  ]);
  const persisted = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'edit' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'a.js' } }, { name: 'mcp_memorix_memorix_store', args: {} }] }
  ]);
  const persistedLazy = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'edit' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'a.js' } }, { name: 'call_mcp_tool', args: { ServerName: '"memorix"', ToolName: '"memorix_store"' } }] }
  ]);

  assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'stop', { transcriptPath: readOnly.file, terminationReason: 'NO_TOOL_CALL' }), {});

  // Must still detect edit_file before synthetic Stop hook message
  const blocked = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'stop', { transcriptPath: unpersistedWithSynthetic.file, terminationReason: 'NO_TOOL_CALL' });
  assert.equal(blocked.decision, 'continue');
  assert.match(blocked.reason, /memorix_store/);

  assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'stop', { transcriptPath: unpersistedWithSynthetic.file, terminationReason: 'NO_TOOL_CALL' }), {});
  assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'stop', { transcriptPath: unpersistedWithSynthetic.file, continuationActive: true, terminationReason: 'NO_TOOL_CALL' }), {});
  assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'stop', { transcriptPath: persisted.file, terminationReason: 'NO_TOOL_CALL' }), {});
  assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'stop', { transcriptPath: persistedLazy.file, terminationReason: 'NO_TOOL_CALL' }), {});

  const persistedCli = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'edit' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'a.js' } }, { name: 'run_command', args: { CommandLine: 'memorix remember "Saved note"' } }] }
  ]);
  assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'stop', { transcriptPath: persistedCli.file, terminationReason: 'NO_TOOL_CALL' }), {});
});

test('antigravity memorix-gate: post emits summary once per memorix call', () => {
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
  const first = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'post', { conversationId: sid, transcriptPath: t.file });
  assert.ok(Array.isArray(first.injectSteps) && first.injectSteps.length === 1);
  const msg = first.injectSteps[0].systemMessage;
  assert.equal(msg.metadata, undefined);
  assert.match(msg.systemMessage, /memorix_project_context/);
  assert.match(msg.systemMessage, /Memorix Autopilot Brief for demo/);

  assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'post', { conversationId: sid, transcriptPath: t.file }), {});

  fs.appendFileSync(t.file, JSON.stringify({
    type: 'PLANNER_RESPONSE',
    tool_calls: [{ name: 'mcp_memorix_memorix_store', args: { title: 'Save note' } }]
  }) + '\n', 'utf8');
  const third = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'post', { conversationId: sid, transcriptPath: t.file });
  assert.match(third.injectSteps[0].systemMessage.systemMessage, /memorix_store/);
  assert.doesNotMatch(third.injectSteps[0].systemMessage.systemMessage, /memorix_project_context/);

  const legacyPost = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'post', { conversationId: `${sid}-legacy`, transcriptPath: t.file }, { MEMORIX_GATE_AGY_USER_MARKDOWN: '1' });
  assert.match(legacyPost.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || '', /memorix_store/);
});

test('claude memorix-gate: tracks latest user turn, deduplicates SessionStart compact vs boundary, filters synthetic turns, and enforces Stop gate', async () => {
  const sid = `claude-${Date.now()}-${Math.random()}`;
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-claude-'));
  const dataDir = await makeTempMemorixDataDir('org/claude-app', wsDir);

  // Turn 1 is "hi", Turn 2 is real task (no payload.prompt) -> must NOT lock onto "hi"
  const multiTurn = makeTranscript([
    { type: 'user', message: { content: 'hi' } },
    { type: 'user', message: { content: 'fix JWT auth token rotation' } }
  ]);
  const startLatest = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: `${sid}-latest`, transcript_path: multiTurn.file, cwd: wsDir }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(startLatest.hookSpecificOutput?.additionalContext || '', /obs:101/);

  const unpersisted = makeTranscript([
    { type: 'user', message: { content: 'edit auth file' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'a.js' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    { type: 'user', message: { content: '<system-reminder>Synthetic reminder</system-reminder>' } }
  ]);
  const persisted = makeTranscript([
    { type: 'user', message: { content: 'edit' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'a.js' } }, { type: 'tool_use', name: 'mcp__memorix__memorix_session_end', input: {} }] } }
  ]);

  // Fallback mode (empty DB)
  const start1 = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: sid, transcript_path: unpersisted.file, prompt: 'edit auth file' });
  assert.equal(start1.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
  assert.match(start1.hookSpecificOutput?.additionalContext || '', /memorix_search/);
  assert.deepEqual(runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: sid, transcript_path: unpersisted.file, prompt: 'run tests' }), {});

  // SessionStart(compact) runs BEFORE compact_boundary is appended -> next UserPromptSubmit must NOT double-recall
  const compactRes = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', { session_id: `${sid}-db`, transcript_path: unpersisted.file, cwd: wsDir, prompt: 'JWT auth' }, { MEMORIX_DATA_DIR: dataDir });
  assert.equal(compactRes.hookSpecificOutput?.hookEventName, 'SessionStart');
  assert.match(compactRes.hookSpecificOutput?.additionalContext || '', /obs:101/);

  fs.appendFileSync(unpersisted.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary' }) + '\n', 'utf8');
  const deduped = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: `${sid}-db`, transcript_path: unpersisted.file, cwd: wsDir, prompt: 'continue' }, { MEMORIX_DATA_DIR: dataDir });
  assert.deepEqual(deduped, {});

  // A subsequent real compaction boundary after a new user turn MUST recall again
  fs.appendFileSync(unpersisted.file, JSON.stringify({ type: 'user', message: { content: 'next feature' } }) + '\n', 'utf8');
  fs.appendFileSync(unpersisted.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary' }) + '\n', 'utf8');
  const secondCompact = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: `${sid}-db`, transcript_path: unpersisted.file, cwd: wsDir, prompt: 'check redis cache' }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(secondCompact.hookSpecificOutput?.additionalContext || '', /obs:102/);

  // Stop gate ignores tool_result and <system-reminder> synthetic user entries
  const unpersistedClean = makeTranscript([
    { type: 'user', message: { content: 'edit auth file' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'a.js' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    { type: 'user', message: { content: '<system-reminder>Synthetic reminder</system-reminder>' } }
  ]);
  const blocked = runHook('templates/hooks/claude/memorix-gate.mjs', 'stop', { transcript_path: unpersistedClean.file });
  assert.equal(blocked.decision, 'block');
  assert.deepEqual(runHook('templates/hooks/claude/memorix-gate.mjs', 'stop', { transcript_path: unpersistedClean.file, stop_hook_active: true }), {});
  assert.deepEqual(runHook('templates/hooks/claude/memorix-gate.mjs', 'stop', { transcript_path: persisted.file }), {});

  const postMem = runHook('templates/hooks/claude/memorix-gate.mjs', 'post', {
    tool_name: 'mcp__memorix__memorix_project_context',
    tool_response: 'Memorix Autopilot Brief\nMemories: 3 active'
  });
  assert.match(postMem.systemMessage || '', /memorix_project_context/);
  assert.deepEqual(runHook('templates/hooks/claude/memorix-gate.mjs', 'post', { tool_name: 'Read', tool_response: 'ok' }), {});
});

test('codex memorix-gate: tracks latest user turn, recalls on start/compaction, and enforces Stop gate', async () => {
  const sid = `codex-${Date.now()}-${Math.random()}`;
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-codex-'));
  const dataDir = await makeTempMemorixDataDir('org/codex-app', wsDir);
  const unpersisted = makeTranscript([
    { type: 'event_msg', payload: { type: 'user_message', text: 'hi' } },
    { type: 'event_msg', payload: { type: 'user_message', text: 'patch auth JWT' } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Update File: a.js\n' } },
    { type: 'event_msg', payload: { type: 'user_message', text: '[Review Gate] please verify' } }
  ]);
  const persisted = makeTranscript([
    { type: 'event_msg', payload: { type: 'user_message', text: 'patch' } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Update File: a.js\n' } },
    { type: 'response_item', payload: { type: 'function_call', name: 'memorix_store', arguments: '{}' } }
  ]);

  const start1 = runHook('templates/hooks/codex/memorix-gate.mjs', 'start', { session_id: sid, transcript_path: unpersisted.file, cwd: wsDir }, { MEMORIX_DATA_DIR: dataDir });
  assert.equal(start1.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
  assert.match(start1.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall — session-start \| project: org\/codex-app\]/);
  assert.match(start1.hookSpecificOutput?.additionalContext || '', /obs:101/);

  assert.deepEqual(runHook('templates/hooks/codex/memorix-gate.mjs', 'start', { session_id: sid, transcript_path: unpersisted.file, cwd: wsDir, prompt: 'run lint' }, { MEMORIX_DATA_DIR: dataDir }), {});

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
  assert.deepEqual(runHook('templates/hooks/codex/memorix-gate.mjs', 'post', { tool_name: 'apply_patch', tool_response: 'ok' }), {});
});

test('opencode memorix-gate plugin uses official compaction hook, ctx.location.directory, ../hooks/memorix-recall.mjs, and repeated context-gap recovery', async () => {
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
    fs.mkdirSync(path.join(modDir, 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(modDir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(modDir, 'node_modules/@opencode/plugin/package.json'), '{"name":"@opencode/plugin","type":"module","main":"index.js"}');
    fs.writeFileSync(path.join(modDir, 'node_modules/@opencode/plugin/index.js'), 'export const Plugin = { define: (p) => p };');
    fs.writeFileSync(path.join(modDir, 'hooks', 'memorix-recall.mjs'), recallSrc);
    const pluginFile = path.join(modDir, 'plugins', 'memorix-gate.mjs');
    fs.writeFileSync(pluginFile, pluginSrc);
    const { default: plugin } = await import(pathToFileURL(pluginFile).href);

    const hooks = {};
    const synthetics = [];
    const toasts = [];
    await plugin.setup({
      location: { directory: wsDir },
      tui: { showToast: async (t) => { toasts.push(t); } },
      session: {
        hook: (name, fn) => { hooks[`session.${name}`] = fn; },
        synthetic: async (msg) => { synthetics.push(msg); }
      },
      tool: {
        hook: (name, fn) => { hooks[`tool.${name}`] = fn; }
      }
    });

    // Must register official SDK `compaction` hook (not non-existent `compacted`)
    assert.equal(typeof hooks['session.compaction'], 'function');
    assert.equal(hooks['session.compacted'], undefined);

    // SessionContext has no event.cwd — must resolve from ctx.location.directory
    const sys1 = [];
    await hooks['session.context']({ sessionID: 's1', messages: [{ id: 'm1', role: 'user', content: 'fix JWT auth' }], system: sys1 });
    assert.equal(sys1.length, 1);
    assert.equal(sys1[0].type, 'text', 'OpenCode v2 SystemPart requires type: "text"');
    assert.match(sys1[0].text, /\[Memorix Recall — session-start \| project: org\/opencode-app\]/);
    assert.match(sys1[0].text, /obs:101/);
    assert.match(sys1[0].text, /memorix_detail\(\{ typedRefs:/);

    // Synthetic [Memorix Gate] follow-up must NOT trigger context-gap recall or consume compaction
    await hooks['session.compaction']({ sessionID: 's1' });
    const sysSynth = [];
    await hooks['session.context']({
      sessionID: 's1',
      messages: [{ id: 'm-synth', role: 'user', content: '[Memorix Gate] Bạn vừa thay đổi file trong lượt này nhưng chưa cập nhật bộ nhớ phiên.' }],
      system: sysSynth
    });
    assert.equal(sysSynth.length, 0, 'Synthetic [Memorix Gate] prompt must not trigger recall or consume pendingCompact');

    // Subsequent real user turn after synthetic prompt must STILL receive the preserved post-compact recall
    const sys3 = [];
    await hooks['session.context']({ sessionID: 's1', messages: [{ id: 'm3', role: 'user', content: 'check redis cache' }], system: sys3 });
    assert.equal(sys3.length, 1);
    assert.equal(sys3[0].type, 'text');
    assert.match(sys3[0].text, /post-compact/);

    const sys2 = [];
    await hooks['session.context']({ sessionID: 's1', messages: [{ id: 'm2', role: 'user', content: 'run tests' }], system: sys2 });
    assert.equal(sys2.length, 0);

    // Repeating same short context-gap phrase later after a normal turn must still trigger recall
    const sysGap1 = [];
    await hooks['session.context']({ sessionID: 's1', messages: [{ id: 'm4', role: 'user', content: 'reload context' }], system: sysGap1 });
    assert.equal(sysGap1.length, 1);
    assert.match(sysGap1[0].text, /context-gap/);

    const sysNormal = [];
    await hooks['session.context']({ sessionID: 's1', messages: [{ id: 'm5', role: 'user', content: 'apply change' }], system: sysNormal });
    assert.equal(sysNormal.length, 0);

    const sysGap2 = [];
    await hooks['session.context']({ sessionID: 's1', messages: [{ id: 'm6', role: 'user', content: 'reload context' }], system: sysGap2 });
    assert.equal(sysGap2.length, 1);
    assert.match(sysGap2[0].text, /context-gap/);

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
  }
});

test('omp memorix-gate extension loads ../agent/hooks/memorix-recall.mjs, supports repeated context-gap, and reminds on agent_end', async () => {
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
    fs.mkdirSync(path.join(modDir, 'extensions'), { recursive: true });
    fs.mkdirSync(path.join(modDir, 'agent', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(modDir, 'agent', 'hooks', 'memorix-recall.mjs'), recallSrc);
    const extFile = path.join(modDir, 'extensions', 'memorix-gate.mjs');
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

    handlers.session_compact();
    // Synthetic [Memorix Gate] follow-up must NOT trigger recall or consume pendingCompact
    assert.equal(
      await handlers.before_agent_start({ prompt: '[Memorix Gate] Bạn vừa thay đổi file nhưng chưa lưu memorix_store.' }, { cwd: wsDir }),
      undefined
    );
    const afterCompact = await handlers.before_agent_start({ prompt: 'redis cache' }, { cwd: wsDir });
    assert.match(afterCompact?.message?.content || '', /post-compact/);

    // Repeated same context-gap phrase in later turns must keep recalling
    const gap1 = await handlers.before_agent_start({ prompt: 'compact xong' }, { cwd: wsDir });
    assert.match(gap1?.message?.content || '', /context-gap/);
    const gap2 = await handlers.before_agent_start({ prompt: 'compact xong' }, { cwd: wsDir });
    assert.match(gap2?.message?.content || '', /context-gap/);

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
  }
});

test('memorix-recall never backfills source=hook noise when clean memories exist (even if matched consumed all clean rows or query mentions powershell)', async () => {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-no-hook-noise-'));
  const dataDir = await makeTempMemorixDataDir('org/clean-app', wsDir, { extraHookNoise: 10 });

  // Case 1: query matches all 3 clean observations (JWT + Redis + blue-green) -> Recent must NOT backfill hook rows
  const res1 = await recallProjectMemories({
    cwd: wsDir,
    prompt: 'check JWT RS256 auth, Redis pool cache, and blue-green deployment pipeline',
    reason: 'session-start',
    dataDir
  });
  assert.equal(res1.ok, true);
  assert.doesNotMatch(res1.text, /Used PowerShell/);
  assert.match(res1.text, /memorix_detail\(\{ typedRefs:/);

  // Case 2: query contains "powershell" which only exists in hook noise -> must NOT return hook noise in matched
  const res2 = await recallProjectMemories({
    cwd: wsDir,
    prompt: 'powershell script issue',
    reason: 'context-gap',
    dataDir
  });
  assert.equal(res2.ok, true);
  assert.doesNotMatch(res2.text, /Used PowerShell/);
});

test('antigravity PreInvocation does not double-fire context-gap across wrapped <USER_REQUEST> and growing steps.length in the same turn', async () => {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-agy-dedup-'));
  const dataDir = await makeTempMemorixDataDir('org/agy-dedup', wsDir);
  const env = { MEMORIX_DATA_DIR: dataDir };
  const convId = 'agy-dedup-1';

  // Turn 1: initial session-start
  const tr = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>init work</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>' }
  ]);
  const s1 = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: convId,
    transcriptPath: tr.file,
    cwd: wsDir,
    prompt: 'init work'
  }, env);
  assert.equal(s1.injectSteps?.length, 1);

  // Turn 2 step 1 (pre-flush): payload.prompt arrives before USER_INPUT is written to transcript
  const gap1 = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: convId,
    transcriptPath: tr.file,
    cwd: wsDir,
    prompt: 'nhớ lại quyết định JWT RS256'
  }, env);
  assert.equal(gap1.injectSteps?.length, 1);
  assert.match(gap1.injectSteps[0].systemMessage.systemMessage, /context-gap/);

  // Turn 2 step 2 (post-flush): wrapped USER_INPUT + tool step appended -> must NOT fire again!
  fs.appendFileSync(tr.file, [
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: '<USER_REQUEST>nhớ lại quyết định JWT RS256</USER_REQUEST>\n<ADDITIONAL_METADATA>extra</ADDITIONAL_METADATA>'
    }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: {} }] })
  ].join('\n') + '\n', 'utf8');
  const gap2 = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: convId,
    transcriptPath: tr.file,
    cwd: wsDir,
    prompt: 'nhớ lại quyết định JWT RS256'
  }, env);
  assert.deepEqual(gap2, {}, 'Same turn after USER_INPUT flush with wrapped <USER_REQUEST> must not re-fire context-gap');

  // Turn 2 step 3 (more steps appended in same turn) -> still 0ms no-op!
  fs.appendFileSync(tr.file, JSON.stringify({ type: 'GENERIC', content: 'file content' }) + '\n', 'utf8');
  const gap3 = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: convId,
    transcriptPath: tr.file,
    cwd: wsDir,
    prompt: 'nhớ lại quyết định JWT RS256'
  }, env);
  assert.deepEqual(gap3, {}, 'Additional LLM step in same turn must not re-fire context-gap');

  // Turn 3 (new real user turn asking same context-gap phrase again) -> MUST fire!
  fs.appendFileSync(tr.file, JSON.stringify({
    type: 'USER_INPUT',
    source: 'USER_EXPLICIT',
    content: '<USER_REQUEST>nhớ lại quyết định JWT RS256</USER_REQUEST>'
  }) + '\n', 'utf8');
  const gapNewTurn = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: convId,
    transcriptPath: tr.file,
    cwd: wsDir,
    prompt: 'nhớ lại quyết định JWT RS256'
  }, env);
  assert.equal(gapNewTurn.injectSteps?.length, 1);
  assert.match(gapNewTurn.injectSteps[0].systemMessage.systemMessage, /context-gap/);
});

test('claude memorix-gate filters <command-name> and mixed tool_result+text arrays, and allows context-gap right after SessionStart(compact)', async () => {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-claude-edge-'));
  const dataDir = await makeTempMemorixDataDir('org/claude-edge', wsDir);
  const env = { MEMORIX_DATA_DIR: dataDir };
  const sid = 'claude-edge-1';

  // Transcript has a real task, an Edit, a mixed [tool_result, text] step, and a /compact slash command
  const tr = makeTranscript([
    { type: 'user', message: { role: 'user', content: 'fix JWT auth flow' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/auth.mjs' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }, { type: 'text', text: '[PostToolUse note]' }] } },
    { type: 'user', message: { role: 'user', content: '<command-name>/compact</command-name><command-message>compact</command-message>' } }
  ]);

  // Stop gate MUST still detect the Edit because mixed [tool_result, text] and <command-name> are not real user turns
  const stopOut = runHook('templates/hooks/claude/memorix-gate.mjs', 'stop', {
    session_id: sid,
    transcript_path: tr.file,
    cwd: wsDir
  }, env);
  assert.equal(stopOut.decision, 'block', 'Mixed tool_result+text and <command-name> must not reset current turn edits');

  // SessionStart(compact) fires before compact_boundary is written
  const compactOut = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: sid,
    transcript_path: tr.file,
    cwd: wsDir
  }, env);
  assert.match(compactOut.hookSpecificOutput?.additionalContext || '', /post-compact/);

  // compact_boundary appended; next UserPromptSubmit has a new explicit context-gap prompt about blue-green deploy
  fs.appendFileSync(tr.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary' }) + '\n', 'utf8');
  const nextPrompt = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: sid,
    transcript_path: tr.file,
    cwd: wsDir,
    prompt: 'compact xong rồi, nhớ lại quyết định deploy blue-green'
  }, env);
  assert.match(nextPrompt.hookSpecificOutput?.additionalContext || '', /context-gap/);
  assert.match(nextPrompt.hookSpecificOutput?.additionalContext || '', /blue-green/);

  // Multi-part content with leading <system-reminder> followed by real user text MUST be recognized as a real user turn
  fs.appendFileSync(tr.file, JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'text', text: '<system-reminder>injected context</system-reminder>' },
        { type: 'text', text: 'chỉ đọc file auth.ts thôi' }
      ]
    }
  }) + '\n', 'utf8');
  const stopAfterReadOnlyTurn = runHook('templates/hooks/claude/memorix-gate.mjs', 'stop', {
    session_id: sid,
    transcript_path: tr.file,
    cwd: wsDir
  }, env);
  assert.deepEqual(stopAfterReadOnlyTurn, {}, 'Real user turn with leading <system-reminder> must start a new turn and not inherit prior Edit');

  // Synthetic <task-notification> / <local-command-caveat> on a brand-new session must return {} and NOT lock seenStart
  const sid2 = 'claude-synth-1';
  const tr2 = makeTranscript([]);
  assert.deepEqual(
    runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
      session_id: sid2,
      transcript_path: tr2.file,
      cwd: wsDir,
      prompt: '<task-notification>background job finished for memorix</task-notification>'
    }, env),
    {}
  );
  const firstReal = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: sid2,
    transcript_path: tr2.file,
    cwd: wsDir,
    prompt: 'fix JWT auth'
  }, env);
  assert.match(firstReal.hookSpecificOutput?.additionalContext || '', /session-start/);
});

test('antigravity PreInvocation allows repeated short context-gap after 1-step pre-flush turn and ignores synthetic prompts without clearing dedup state', async () => {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-agy-1step-'));
  const dataDir = await makeTempMemorixDataDir('org/agy-1step', wsDir);
  const env = { MEMORIX_DATA_DIR: dataDir };
  const convId = 'agy-1step-1';

  const tr = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>init</USER_REQUEST>' }
  ]);
  runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: convId, transcriptPath: tr.file, cwd: wsDir, prompt: 'init'
  }, env);

  // Turn 2 (1-step pre-flush): fires context-gap with pendingFlush=true, no second LLM step in Turn 2
  const turn2 = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: convId, transcriptPath: tr.file, cwd: wsDir, prompt: 'reload context'
  }, env);
  assert.equal(turn2.injectSteps?.length, 1);
  assert.match(turn2.injectSteps[0].systemMessage.systemMessage, /context-gap/);

  // Synthetic Stop hook prompt right after must return {} and NOT clear dedup state
  assert.deepEqual(
    runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
      conversationId: convId, transcriptPath: tr.file, cwd: wsDir, prompt: '[Memorix Gate] Bạn vừa thay đổi file nhưng chưa lưu.'
    }, env),
    {}
  );

  // Turn 2 flushes AND Turn 3 arrives repeating the exact same phrase -> 2 real user turns after lastUserIdx(0) -> MUST fire!
  fs.appendFileSync(tr.file, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>reload context</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'reloaded' }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>reload context</USER_REQUEST>' })
  ].join('\n') + '\n', 'utf8');
  const turn3 = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: convId, transcriptPath: tr.file, cwd: wsDir, prompt: 'reload context'
  }, env);
  assert.equal(turn3.injectSteps?.length, 1);
  assert.match(turn3.injectSteps[0].systemMessage.systemMessage, /context-gap/);
});

test('memorix-recall excludes memorix@1.10.5 source=agent + sourceDetail=hook noise rows in SQL before LIMIT 24', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-source-detail-'));
  const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-db-sd-'));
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
      projectId TEXT,
      status TEXT,
      source TEXT,
      sourceDetail TEXT,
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
  const projectId = `local/${path.basename(wsDir)}`;
  const ins = db.prepare(`
    INSERT INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, attachments, createdAt, projectId, status, source, sourceDetail, visibility)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, 'active', ?, ?, 'project')
  `);
  // Clean rows match the FTS prompt ONLY in narrative (weak BM25) and are OLDER than the 30 hook rows
  ins.run(1, 'payments', 'decision', 'Idempotency key rule', 'Prevent duplicate charges during Stripe billing retry.', '', '["src/billing.mjs"]', 'payments', '2026-11-28T10:00:00Z', projectId, 'agent', 'explicit');
  ins.run(2, 'payments', 'what-changed', 'Webhook replay guard', 'Legacy git observation for Stripe billing retry with NULL sourceDetail.', '', '["src/webhook.mjs"]', 'payments', '2026-11-28T11:00:00Z', projectId, 'git', null);
  // Clean row that does NOT match FTS prompt at all, testing that runRecent is not crowded out of LIMIT 24 by 30 newer hook rows
  ins.run(3, 'deploy', 'decision', 'Blue green rollout checklist', 'Verify database migrations before switching traffic.', '', '["deploy/rollout.md"]', 'deploy', '2026-11-28T09:00:00Z', projectId, 'git', null);
  // Insert 30 newer memorix@1.10.5-style hook rows (source='agent', sourceDetail='hook') with STRONG BM25 match (entityName + title + concepts)
  // that would crowd out both runFts and runRecent LIMIT 24 if not excluded in SQL
  for (let i = 0; i < 30; i++) {
    ins.run(10 + i, 'stripe billing retry', 'discovery', `Stripe billing retry hook trace #${i}`, 'Auto-captured hook trace for Stripe billing retry', '', '["src/billing.mjs"]', 'stripe billing retry', '2026-11-29T10:00:00Z', projectId, 'agent', 'hook');
  }
  db.close();

  const res = await recallProjectMemories({ cwd: wsDir, prompt: 'fix Stripe billing retry', reason: 'session-start', dataDir });
  assert.equal(res.ok, true);
  assert.equal(res.matchedCount, 2, 'runFts must return both weak-BM25 clean rows instead of being crowded out by 30 stronger hook rows');
  assert.equal(res.recentCount, 1, 'runRecent must return the older unrelated clean row instead of being crowded out by 30 newer hook rows');
  const [matchedSection, recentSection = ''] = res.text.split('### Ngữ cảnh gần nhất của dự án');
  assert.match(matchedSection, /### Liên quan đến yêu cầu hiện tại/);
  assert.match(matchedSection, /obs:1/, 'Weak-BM25 clean observation must appear in matched (runFts) section');
  assert.match(matchedSection, /obs:2/, 'Observations with sourceDetail IS NULL must appear in matched (runFts) section');
  assert.doesNotMatch(matchedSection, /obs:3/);
  assert.match(recentSection, /obs:3/, 'Older clean observation must appear in recent (runRecent) section');
  assert.doesNotMatch(res.text, /Stripe billing retry hook trace/);
});
