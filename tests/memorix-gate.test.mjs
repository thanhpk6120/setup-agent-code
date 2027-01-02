import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as U from '../core/lib/util.mjs';
import { buildFallbackReminder, extractCompactGuidance, extractMemorixRefsFromText, getCompactionFingerprint, isCompactCommandPrompt, isSyntheticPrompt, recallProjectMemories, redactSecrets, resolveProjectIds, saveCompactionCheckpoint } from '../templates/hooks/common/memorix-recall.mjs';

// This legacy suite asserts the detailed post-compact injection contract, so it runs with the full-mode
// rollback flag enabled; the new bounded pointer-core default is covered by memorix-ledger/session-state tests.
process.env.MEMORIX_POST_COMPACT_FULL = '1';
// Keep OMP gates' ephemeral session IDs deterministic even when the test runner inherits a host PI_SESSION_ID.
delete process.env.PI_SESSION_ID;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'memorix-gate-suite-'));
const EMPTY_MEMORIX_DIR = path.join(TMP_ROOT, 'empty-memorix-data');
fs.mkdirSync(EMPTY_MEMORIX_DIR, { recursive: true });
const daysAgo = (d, h = 0) => new Date(Date.now() - (d * 24 + h) * 3_600_000).toISOString();
const minAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();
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
    ins.run(101, 'auth', 'decision', 'Use JWT RS256 for API auth', 'Decided to rotate RS256 keys monthly and avoid HS256 shared secrets.', 'RS256 rotation', '["src/auth.mjs"]', 'auth,jwt', daysAgo(6), projectId, 'active', 'agent', 'project');
    ins.run(102, 'cache', 'gotcha', 'Redis pool leaks on unhandled timeout', 'Always wrap Redis pipeline calls with explicit abort timeout.', 'pool timeout', '["src/cache.mjs"]', 'redis,cache', daysAgo(5, 12), projectId, 'active', 'agent', 'project');
    ins.run(103, 'shell', 'what-changed', 'Used PowerShell', 'File: src/app.mjs Tool: grep {"content":[]}', '', '["src/app.mjs"]', '', daysAgo(5, 11), projectId, 'active', 'hook', 'project');
    ins.run(104, 'review', 'problem-solution', 'Independent Reviewer: ALL diff changes to review', 'Noise from old reviewer run', '', '[]', '', daysAgo(5, 10), projectId, 'active', 'agent', 'project');
    ins.run(105, 'deploy', 'what-changed', 'Switch deployment pipeline to blue-green', 'Zero-downtime deploy with automatic health check rollback.', 'blue-green', '["deploy.yml"]', 'deploy', daysAgo(5, 8), projectId, 'active', 'git', 'project');
  }
  ins.run(106, 'user-profile', 'discovery', 'Prefers concise Vietnamese answers', 'Senior engineer preferring direct root-cause analysis.', '', '[]', '', daysAgo(5, 7), projectId, 'active', 'agent', 'personal');

  for (let i = 0; i < extraHookNoise; i++) {
    ins.run(200 + i, 'shell', 'what-changed', `Used PowerShell #${i}`, `File: src/file${i}.mjs Tool: bash auth jwt`, '', '["src/app.mjs"]', '', daysAgo(5, 6), projectId, 'active', 'hook', 'project');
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
  assert.equal(r.totalCount, r.matchedCount + r.recentCount + r.profileCount + (r.savedCount || 0));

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
  const secondText = second.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.doesNotMatch(secondText, /\[Memorix Recall/, 'repeat turn must not re-run session-start recall');
  assert.doesNotMatch(secondText, /\[Memorix Goal\]/, 'same Antigravity user turn must not re-inject the goal anchor on every step');

  const tLoaded = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'mcp_memorix_memorix_project_context', args: {} }] }
  ]);
  const alreadyLoaded = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { session_id: `${sid}-2`, transcriptPath: tLoaded.file });
  const alreadyLoadedText = alreadyLoaded.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.doesNotMatch(alreadyLoadedText, /\[Memorix Recall/, 'memorix_project_context must skip session-start recall');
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
  const normalTurn = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, workspacePaths: [wsDir] }, { MEMORIX_DATA_DIR: dataDir });
  const normalTurnText = normalTurn.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.doesNotMatch(normalTurnText, /\[Memorix Recall/, 'normal follow-up turn must not re-recall memory');
  assert.match(normalTurnText, /^\[Memorix Goal\]/);

  // 4. Compaction CHECKPOINT step -> automatic post-compact recall
  fs.appendFileSync(t.file, JSON.stringify({ type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming from a compaction' }) + '\n', 'utf8');
  fs.appendFileSync(t.file, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'continue checking redis cache timeout' }) + '\n', 'utf8');
  const afterCompact = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, workspacePaths: [wsDir] }, { MEMORIX_DATA_DIR: dataDir });
  const text2 = afterCompact.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(text2, /\[Memorix Recall — post-compact \| project: org\/demo-app\]/);
  assert.match(text2, /obs:102/);

  // 5. Next normal turn -> no recall, only the compact goal anchor
  fs.appendFileSync(t.file, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'ok proceed with patch' }) + '\n', 'utf8');
  const plainNextTurn = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: sid, transcriptPath: t.file, workspacePaths: [wsDir] }, { MEMORIX_DATA_DIR: dataDir });
  const plainNextTurnText = plainNextTurn.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.doesNotMatch(plainNextTurnText, /\[Memorix Recall/);
  assert.match(plainNextTurnText, /^\[Memorix Goal\]/);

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
  const anchorOnly = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: sid, transcript_path: unpersisted.file, prompt: 'run tests' });
  assert.equal(anchorOnly.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
  assert.match(anchorOnly.hookSpecificOutput?.additionalContext || '', /^\[Memorix Goal\] Mục tiêu: edit auth file/);
  assert.doesNotMatch(anchorOnly.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall/);

  // SessionStart(compact) runs BEFORE compact_boundary is appended -> next UserPromptSubmit must NOT double-recall
  const compactRes = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', { session_id: `${sid}-db`, transcript_path: unpersisted.file, cwd: wsDir, prompt: 'JWT auth' }, { MEMORIX_DATA_DIR: dataDir });
  assert.equal(compactRes.hookSpecificOutput?.hookEventName, 'SessionStart');
  assert.match(compactRes.hookSpecificOutput?.additionalContext || '', /obs:101/);

  fs.appendFileSync(unpersisted.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary' }) + '\n', 'utf8');
  const deduped = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: `${sid}-db`, transcript_path: unpersisted.file, cwd: wsDir, prompt: 'continue' }, { MEMORIX_DATA_DIR: dataDir });
  assert.doesNotMatch(deduped.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall/);
  assert.match(deduped.hookSpecificOutput?.additionalContext || '', /^\[Memorix Goal\]/);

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

  const codexAnchor = runHook('templates/hooks/codex/memorix-gate.mjs', 'start', { session_id: sid, transcript_path: unpersisted.file, cwd: wsDir, prompt: 'run lint' }, { MEMORIX_DATA_DIR: dataDir });
  const codexAnchorText = codexAnchor.hookSpecificOutput?.additionalContext || '';
  assert.doesNotMatch(codexAnchorText, /\[Memorix Recall/, 'normal follow-up must not re-recall memory');
  assert.match(codexAnchorText, /^\[Memorix Goal\]/);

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
    assert.equal(sys2.length, 1, 'normal turn injects only the goal anchor');
    assert.doesNotMatch(sys2[0].text, /\[Memorix Recall/);
    assert.match(sys2[0].text, /^\[Memorix Goal\]/);

    // Repeating same short context-gap phrase later after a normal turn must still trigger recall
    const sysGap1 = [];
    await hooks['session.context']({ sessionID: 's1', messages: [{ id: 'm4', role: 'user', content: 'reload context' }], system: sysGap1 });
    assert.equal(sysGap1.length, 1);
    assert.match(sysGap1[0].text, /context-gap/);

    const sysNormal = [];
    await hooks['session.context']({ sessionID: 's1', messages: [{ id: 'm5', role: 'user', content: 'apply change' }], system: sysNormal });
    assert.equal(sysNormal.length, 1, 'normal turn injects only the goal anchor');
    assert.doesNotMatch(sysNormal[0].text, /\[Memorix Recall/);
    assert.match(sysNormal[0].text, /^\[Memorix Goal\]/);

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

    // Epoch-scoped goal/prompts/notes and post-compaction reset for OpenCode
    const ocEpochSid = 's-epoch';
    const ocEpochCpFile = path.join(dataDir, '.compaction-checkpoints', `sess-${crypto.createHash('sha1').update(`opencode:${ocEpochSid}`).digest('hex').slice(0, 16)}.json`);
    await hooks['session.context']({
      sessionID: ocEpochSid,
      messages: [
        { id: 'ea1', role: 'assistant', content: 'Task A assistant note kept for epoch one.' },
        { id: 'eu1', role: 'user', content: 'Task A goal request' }
      ],
      system: []
    });
    await hooks['session.compaction']({
      sessionID: ocEpochSid,
      messages: [
        { role: 'assistant', content: 'Task A assistant note kept for epoch one.' },
        { role: 'user', content: 'Task A goal request' }
      ],
      system: []
    });
    const ocEpochA = JSON.parse(fs.readFileSync(ocEpochCpFile, 'utf8'));
    assert.equal(ocEpochA.goal, 'Task A goal request');
    assert.deepEqual(ocEpochA.userPrompts, ['Task A goal request']);
    assert.ok(ocEpochA.assistantNotes.some((n) => /Task A assistant note kept/.test(n)));

    await hooks['session.context']({
      sessionID: ocEpochSid,
      messages: [
        { id: 'ep1', role: 'assistant', content: 'Post-compaction assistant note kept after cursor reset.' },
        { id: 'eu-synth', role: 'user', content: '<SYSTEM_MESSAGE>continue after compaction</SYSTEM_MESSAGE>' }
      ],
      system: []
    });
    await hooks['tool.execute.after']({ sessionID: ocEpochSid, status: 'completed', tool: 'edit', input: { filePath: 'src/post-compact.mjs' } });
    const ocEpochPostCompact = JSON.parse(fs.readFileSync(ocEpochCpFile, 'utf8'));
    assert.ok(
      ocEpochPostCompact.assistantNotes.some((n) => /Post-compaction assistant note kept/.test(n)),
      'assistant notes must keep capturing after compaction resets the positional cursors'
    );

    await hooks['session.context']({
      sessionID: ocEpochSid,
      messages: [
        { id: 'ea1', role: 'assistant', content: 'Task A assistant note kept for epoch one.' },
        { id: 'eu2', role: 'user', content: 'đổi sang việc mới: Task B concrete request' }
      ],
      system: []
    });
    await hooks['tool.execute.after']({ sessionID: ocEpochSid, status: 'completed', tool: 'edit', input: { filePath: 'src/task-b.mjs' } });
    const ocEpochB = JSON.parse(fs.readFileSync(ocEpochCpFile, 'utf8'));
    assert.equal(ocEpochB.goal, 'đổi sang việc mới: Task B concrete request');
    assert.deepEqual(ocEpochB.userPrompts, ['đổi sang việc mới: Task B concrete request']);
    assert.ok(!ocEpochB.assistantNotes.some((n) => /Task A assistant note kept/.test(n)), 'post-compaction epoch reset must drop Task A notes');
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
  const jsSrc = stripOmpGateTs(tsSrc);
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
    const ompAnchor = await handlers.before_agent_start({ prompt: 'run tests' }, { cwd: wsDir });
    assert.match(ompAnchor?.message?.content || '', /^\[Memorix Goal\]/, 'normal OMP turn injects only the goal anchor');
    assert.doesNotMatch(ompAnchor?.message?.content || '', /\[Memorix Recall/);

    handlers.session_compact();
    // Synthetic [Memorix Gate] follow-up must NOT trigger recall or consume pendingCompact
    assert.equal(
      await handlers.before_agent_start({ prompt: '[Memorix Gate] Bạn vừa thay đổi file nhưng chưa lưu memorix_store.' }, { cwd: wsDir }),
      undefined
    );
    const afterCompact = await handlers.before_agent_start({ prompt: 'redis cache' }, { cwd: wsDir });
    assert.match(afterCompact?.message?.content || '', /post-compact/);
    await handlers.session_before_compact({}, { cwd: wsDir });
    const ompEpochCps = fs.readdirSync(path.join(dataDir, '.compaction-checkpoints'))
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(dataDir, '.compaction-checkpoints', f), 'utf8')))
      .filter((rec) => rec.agent === 'omp' && rec.sessionId);
    assert.ok(
      ompEpochCps.some((rec) => rec.goal === 'redis cache'
        && Array.isArray(rec.userPrompts)
        && rec.userPrompts.includes('redis cache')
        && !rec.userPrompts.includes('fix JWT auth')),
      'OMP post-compaction epoch reset must replace goal/userPrompts with new epoch prompt'
    );

    // Repeated same context-gap phrase in later turns must keep recalling
    const gap1 = await handlers.before_agent_start({ prompt: 'compact xong' }, { cwd: wsDir });
    assert.match(gap1?.message?.content || '', /context-gap/);
    const gap2 = await handlers.before_agent_start({ prompt: 'compact xong' }, { cwd: wsDir });
    assert.match(gap2?.message?.content || '', /context-gap/);

    handlers.tool_call({ toolName: 'edit' }, { cwd: wsDir });
    handlers.agent_end({}, { cwd: wsDir });
    assert.equal(followUps.length, 1);
    assert.equal(followUps[0].opts.deliverAs, 'followUp');

    handlers.agent_end({}, { cwd: wsDir });
    assert.equal(followUps.length, 1);

    handlers.tool_call({ toolName: 'edit' }, { cwd: wsDir });
    handlers.tool_call({ toolName: 'memorix_store' }, { cwd: wsDir });
    await handlers.tool_result({ toolName: 'memorix_store', content: 'Stored #99' }, { cwd: wsDir });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].msg.display, true);
    assert.equal(messages[0].opts.triggerTurn, false);
    assert.match(messages[0].msg.content, /memorix_store: Stored #99/);
    handlers.agent_end({}, { cwd: wsDir });
    assert.equal(followUps.length, 1);

    handlers.agent_end({
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'OMP assistant note captured before compaction.' }] }]
    }, { cwd: wsDir });
    await handlers.session_before_compact({}, { cwd: wsDir });
    const ompCpDir = path.join(dataDir, '.compaction-checkpoints');
    const ompCps = fs.readdirSync(ompCpDir).filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(ompCpDir, f), 'utf8')))
      .filter((rec) => rec.agent === 'omp');
    assert.ok(
      ompCps.some((rec) => Array.isArray(rec.assistantNotes) && rec.assistantNotes.some((n) => /OMP assistant note captured/.test(n))),
      'OMP agent_end messages[].assistant content must be captured into checkpoint assistantNotes'
    );
    handlers.session_start({}, { cwd: wsDir });
    const roCtx = { agent: { name: 'advisor-readonly' }, cwd: wsDir };
    assert.equal(await handlers.before_agent_start({ prompt: 'review diff' }, roCtx), undefined);
    handlers.tool_call({ toolName: 'edit' }, roCtx);
    await handlers.tool_result({ toolName: 'memorix_store', content: 'Ignored' }, roCtx);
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
  const gap2Text = gap2.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.doesNotMatch(gap2Text, /\[Memorix Recall/, 'Same turn after USER_INPUT flush with wrapped <USER_REQUEST> must not re-fire context-gap');

  // Turn 2 step 3 (more steps appended in same turn) -> still 0ms no-op!
  fs.appendFileSync(tr.file, JSON.stringify({ type: 'GENERIC', content: 'file content' }) + '\n', 'utf8');
  const gap3 = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: convId,
    transcriptPath: tr.file,
    cwd: wsDir,
    prompt: 'nhớ lại quyết định JWT RS256'
  }, env);
  const gap3Text = gap3.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.doesNotMatch(gap3Text, /\[Memorix Recall/, 'Additional LLM step in same turn must not re-fire context-gap');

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
  ins.run(1, 'payments', 'decision', 'Idempotency key rule', 'Prevent duplicate charges during Stripe billing retry.', '', '["src/billing.mjs"]', 'payments', daysAgo(6), projectId, 'agent', 'explicit');
  ins.run(2, 'payments', 'what-changed', 'Webhook replay guard', 'Legacy git observation for Stripe billing retry with NULL sourceDetail.', '', '["src/webhook.mjs"]', 'payments', daysAgo(5, 23), projectId, 'git', null);
  // Clean row that does NOT match FTS prompt at all, testing that runRecent is not crowded out of LIMIT 24 by 30 newer hook rows
  ins.run(3, 'deploy', 'decision', 'Blue green rollout checklist', 'Verify database migrations before switching traffic.', '', '["deploy/rollout.md"]', 'deploy', daysAgo(6, 1), projectId, 'git', null);
  // Insert 30 newer memorix@1.10.5-style hook rows (source='agent', sourceDetail='hook') with STRONG BM25 match (entityName + title + concepts)
  // that would crowd out both runFts and runRecent LIMIT 24 if not excluded in SQL
  for (let i = 0; i < 30; i++) {
    ins.run(10 + i, 'stripe billing retry', 'discovery', `Stripe billing retry hook trace #${i}`, 'Auto-captured hook trace for Stripe billing retry', '', '["src/billing.mjs"]', 'stripe billing retry', daysAgo(5), projectId, 'agent', 'hook');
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

test('pre-compact checkpoint save & post-compact recovery works across all 5 agents (including /compact, synthetic wake-up, and rewritten transcripts)', async () => {
  // 1. Direct saveCompactionCheckpoint + recallProjectMemories even on a repo with 0 prior observations
  const emptyWs = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-cp-empty-'));
  const emptyDataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'db-cp-empty-'));
  const savedDirect = await saveCompactionCheckpoint({
    cwd: emptyWs,
    sessionId: 'sess-empty-1',
    agent: 'antigravity',
    reason: 'pre-compact',
    sourceEvent: 'PreCompact',
    task: 'Refactor auth token middleware',
    editedFiles: ['src/auth.mjs', 'src/session.mjs'],
    assistantNotes: ['Decided to keep stateless HMAC verification for internal webhooks.'],
    commandHighlights: ['npm test'],
    dataDir: emptyDataDir
  });
  assert.equal(savedDirect.ok, true);
  const directRecall = await recallProjectMemories({
    cwd: emptyWs,
    prompt: '',
    reason: 'post-compact',
    sessionId: 'sess-empty-1',
    agent: 'antigravity',
    dataDir: emptyDataDir
  });
  assert.equal(directRecall.ok, true);
  assert.equal(directRecall.hasCheckpoint, true);
  assert.match(directRecall.text, /### Trạng thái phiên trước lúc compact/);
  assert.match(directRecall.text, /Refactor auth token middleware/);
  assert.match(directRecall.text, /src\/auth\.mjs/);

  // 2. Antigravity: PostInvocation in-flight edit checkpoint + /compact save + post-compact on <SYSTEM_MESSAGE> wake-up + rewritten smaller transcript
  const agyWs = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-cp-agy-'));
  const agyDb = await makeTempMemorixDataDir('org/cp-agy', agyWs);
  const agySid = `agy-cp-${Date.now()}`;
  const agyTr = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Fix JWT RS256 rotation and blue-green health check' },
    { type: 'PLANNER_RESPONSE', content: 'Updated token verifier to validate key kid before rotation.', tool_calls: [{ name: 'edit_file', args: { Path: path.join(agyWs, 'src/jwt.mjs') } }] },
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'step 3' },
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'step 4' },
    { type: 'CHECKPOINT', step_index: 4, created_at: minAgo(20), content: '# Resuming from a compaction 1' }
  ]);
  const agyFirstPostCompact = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: agySid,
    transcriptPath: agyTr.file,
    workspacePaths: [agyWs]
  }, { MEMORIX_DATA_DIR: agyDb });
  assert.match(agyFirstPostCompact.injectSteps?.[0]?.systemMessage?.systemMessage || '', /post-compact/);

  // Mid-turn PostInvocation edit checkpoint + manual /compact BEFORE compaction
  fs.appendFileSync(agyTr.file, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Implement retry backoff in cache client' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Added exponential backoff with jitter on Redis reconnect.', tool_calls: [{ name: 'edit_file', args: { Path: path.join(agyWs, 'src/cache.mjs') } }] })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/antigravity/memorix-gate.mjs', 'post', {
    conversationId: agySid,
    transcriptPath: agyTr.file,
    workspacePaths: [agyWs]
  }, { MEMORIX_DATA_DIR: agyDb });
  const manualCompact = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: agySid,
    transcriptPath: agyTr.file,
    workspacePaths: [agyWs],
    prompt: '/compact'
  }, { MEMORIX_DATA_DIR: agyDb });
  assert.deepEqual(manualCompact, {});

  // Simulate transcript truncation/rewriting after compaction where new CHECKPOINT is at SMALLER line index (idx 1 < prev idx 4)
  // AND next wake-up is a <SYSTEM_MESSAGE> background completion!
  fs.writeFileSync(agyTr.file, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Implement retry backoff in cache client' }),
    JSON.stringify({ type: 'CHECKPOINT', step_index: 99, created_at: minAgo(5), content: '# Resuming from a compaction 2' })
  ].join('\n') + '\n', 'utf8');
  const agySynthPostCompact = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: agySid,
    transcriptPath: agyTr.file,
    workspacePaths: [agyWs],
    prompt: '<SYSTEM_MESSAGE>background task finished</SYSTEM_MESSAGE>'
  }, { MEMORIX_DATA_DIR: agyDb });
  const agySynthText = agySynthPostCompact.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(agySynthText, /\[Memorix Recall — post-compact \| project: org\/cp-agy\]/);
  assert.match(agySynthText, /### Trạng thái phiên trước lúc compact/);
  assert.match(agySynthText, /Implement retry backoff in cache client/);
  assert.match(agySynthText, /cache\.mjs/);
  assert.match(agySynthText, /obs:102/, 'Post-compact checkpoint hint must retrieve matching Redis observation obs:102 even when prompt is SYSTEM_MESSAGE');

  // Gate follow-up prompt must still be ignored
  assert.deepEqual(
    runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
      conversationId: agySid,
      transcriptPath: agyTr.file,
      workspacePaths: [agyWs],
      prompt: '[Memorix Gate] please store'
    }, { MEMORIX_DATA_DIR: agyDb }),
    {}
  );

  // 3. Claude Code: PreCompact saves checkpoint -> SessionStart(compact) recalls -> PostCompact deduplicates
  const clWs = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-cp-claude-'));
  const clDb = await makeTempMemorixDataDir('org/cp-claude', clWs);
  const clSid = `claude-cp-${Date.now()}`;
  const clTr = makeTranscript([
    { type: 'user', message: { role: 'user', content: 'Fix Redis timeout and deploy healthcheck' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Updated Redis abort controller in cache client.' }, { type: 'tool_use', name: 'Edit', input: { file_path: path.join(clWs, 'src/cache.mjs') } }] } }
  ]);
  assert.deepEqual(
    runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
      session_id: clSid,
      transcript_path: clTr.file,
      cwd: clWs,
      trigger: 'auto'
    }, { MEMORIX_DATA_DIR: clDb }),
    {}
  );
  fs.appendFileSync(clTr.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'cb-1', timestamp: minAgo(10) }) + '\n', 'utf8');
  const clCompact = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: clSid,
    transcript_path: clTr.file,
    cwd: clWs
  }, { MEMORIX_DATA_DIR: clDb });
  assert.match(clCompact.hookSpecificOutput?.additionalContext || '', /### Trạng thái phiên trước lúc compact/);
  assert.match(clCompact.hookSpecificOutput?.additionalContext || '', /Fix Redis timeout/);
  assert.match(clCompact.hookSpecificOutput?.additionalContext || '', /obs:102/);
  // PostCompact right after SessionStart(compact) for the same boundary must deduplicate cleanly
  assert.deepEqual(
    runHook('templates/hooks/claude/memorix-gate.mjs', 'post-compact', {
      session_id: clSid,
      transcript_path: clTr.file,
      cwd: clWs
    }, { MEMORIX_DATA_DIR: clDb }),
    {}
  );

  // 4. Codex CLI: PostToolUse edit checkpoint + SessionStart(compact) + UserPromptSubmit <SYSTEM_MESSAGE> after context_compacted
  const cxWs = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-cp-codex-'));
  const cxDb = await makeTempMemorixDataDir('org/cp-codex', cxWs);
  const cxSid = `codex-cp-${Date.now()}`;
  const cxTr = makeTranscript([
    { type: 'event_msg', payload: { type: 'user_message', text: 'Patch JWT RS256 rotation helper' } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Update File: src/jwt.mjs\n' } }
  ]);
  assert.deepEqual(
    runHook('templates/hooks/codex/memorix-gate.mjs', 'post', {
      session_id: cxSid,
      transcript_path: cxTr.file,
      cwd: cxWs,
      tool_name: 'apply_patch',
      tool_input: '*** Update File: src/jwt.mjs\n'
    }, { MEMORIX_DATA_DIR: cxDb }),
    {}
  );
  // Cold non-compact SessionStart stays silent
  assert.deepEqual(
    runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', {
      session_id: `${cxSid}-cold`,
      transcript_path: cxTr.file,
      cwd: cxWs,
      source: 'startup'
    }, { MEMORIX_DATA_DIR: cxDb }),
    {}
  );
  // Compact boundary + synthetic wake-up triggers post-compact with recovered checkpoint
  fs.appendFileSync(cxTr.file, JSON.stringify({ type: 'event_msg', timestamp: minAgo(10), payload: { type: 'context_compacted' } }) + '\n', 'utf8');
  const cxStart = runHook('templates/hooks/codex/memorix-gate.mjs', 'start', {
    session_id: cxSid,
    transcript_path: cxTr.file,
    cwd: cxWs,
    prompt: '<SYSTEM_MESSAGE>continue task</SYSTEM_MESSAGE>'
  }, { MEMORIX_DATA_DIR: cxDb });
  assert.match(cxStart.hookSpecificOutput?.additionalContext || '', /### Trạng thái phiên trước lúc compact/);
  assert.match(cxStart.hookSpecificOutput?.additionalContext || '', /Patch JWT RS256 rotation helper/);

  // 5. OpenCode & OMP pre-compact capture + post-compact restoration
  const ocModDir = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-oc-cp-'));
  const ocWs = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-oc-cp-'));
  const ocDb = await makeTempMemorixDataDir('org/oc-cp', ocWs);
  const prevEnv = {
    enabled: process.env.MEMORIX_GATE_ENABLED,
    ro: process.env.REVIEW_GATE_READONLY,
    data: process.env.MEMORIX_DATA_DIR,
    autoRecall: process.env.MEMORIX_AUTO_RECALL,
    home: process.env.HOME,
    xdgData: process.env.XDG_DATA_HOME
  };
  delete process.env.MEMORIX_GATE_ENABLED;
  delete process.env.REVIEW_GATE_READONLY;
  delete process.env.MEMORIX_AUTO_RECALL;
  process.env.MEMORIX_DATA_DIR = ocDb;
  try {
    fs.mkdirSync(path.join(ocModDir, 'node_modules/@opencode/plugin'), { recursive: true });
    fs.mkdirSync(path.join(ocModDir, 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(ocModDir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(ocModDir, 'node_modules/@opencode/plugin/package.json'), '{"name":"@opencode/plugin","type":"module","main":"index.js"}');
    fs.writeFileSync(path.join(ocModDir, 'node_modules/@opencode/plugin/index.js'), 'export const Plugin = { define: (p) => p };');
    fs.writeFileSync(path.join(ocModDir, 'hooks', 'memorix-recall.mjs'), fs.readFileSync(path.join(ROOT, 'templates/hooks/common/memorix-recall.mjs'), 'utf8'));
    const ocFile = path.join(ocModDir, 'plugins', 'memorix-gate.mjs');
    fs.writeFileSync(ocFile, fs.readFileSync(path.join(ROOT, 'templates/hooks/opencode/memorix-gate.js'), 'utf8'));
    const { default: ocPlugin } = await import(pathToFileURL(ocFile).href);
    const ocHooks = {};
    await ocPlugin.setup({
      location: { directory: ocWs },
      session: { hook: (n, fn) => { ocHooks[`session.${n}`] = fn; }, synthetic: async () => {} },
      tool: { hook: (n, fn) => { ocHooks[`tool.${n}`] = fn; } }
    });
    await ocHooks['session.context']({ sessionID: 's-cp', messages: [{ id: 'm1', role: 'user', content: 'Harden Redis connection pool' }], system: [] });
    await ocHooks['tool.execute.after']({ sessionID: 's-cp', status: 'completed', tool: 'edit', input: { filePath: 'src/redis-pool.mjs' } });
    const compSys = [];
    await ocHooks['session.compaction']({
      sessionID: 's-cp',
      messages: [{ role: 'assistant', content: 'Added abort timeout wrapper to pool.' }],
      system: compSys
    });
    assert.ok(compSys.some((p) => p.type === 'text' && /Harden Redis connection pool/.test(p.text) && /redis-pool\.mjs/.test(p.text)));
    const postSys = [];
    await ocHooks['session.context']({ sessionID: 's-cp', messages: [{ id: 'm2', role: 'user', content: '<SYSTEM_MESSAGE>resume</SYSTEM_MESSAGE>' }], system: postSys });
    assert.equal(postSys.length, 1);
    assert.match(postSys[0].text, /### Trạng thái phiên trước lúc compact/);
    assert.match(postSys[0].text, /Harden Redis connection pool/);
    assert.match(postSys[0].text, /redis-pool\.mjs/);

    // OMP session_before_compact -> session_compact -> before_agent_start (<SYSTEM_MESSAGE>)
    const ompTs = stripOmpGateTs(fs.readFileSync(path.join(ROOT, 'templates/hooks/omp/memorix-gate.ts'), 'utf8'));
    const ompModDir = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-omp-cp-'));
    const ompWs = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-omp-cp-'));
    const ompDb = await makeTempMemorixDataDir('org/omp-cp', ompWs);
    process.env.MEMORIX_DATA_DIR = ompDb;
    fs.mkdirSync(path.join(ompModDir, 'extensions'), { recursive: true });
    fs.mkdirSync(path.join(ompModDir, 'agent', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(ompModDir, 'agent', 'hooks', 'memorix-recall.mjs'), fs.readFileSync(path.join(ROOT, 'templates/hooks/common/memorix-recall.mjs'), 'utf8'));
    const ompFile = path.join(ompModDir, 'extensions', 'memorix-gate.mjs');
    fs.writeFileSync(ompFile, ompTs);
    const { default: ompReg } = await import(pathToFileURL(ompFile).href);
    const ompH = {};
    ompReg({ on: (ev, fn) => { ompH[ev] = fn; } });
    await ompH.before_agent_start({ prompt: 'Migrate JWT signing helper' }, { cwd: ompWs });
    ompH.tool_call({ toolName: 'edit', input: { file_path: 'src/signer.mjs' } }, { cwd: ompWs });
    await ompH.session_before_compact({}, { cwd: ompWs });
    ompH.session_compact();
    const ompAfter = await ompH.before_agent_start({ prompt: '<SYSTEM_MESSAGE>task resumed</SYSTEM_MESSAGE>' }, { cwd: ompWs });
    assert.match(ompAfter?.message?.content || '', /### Trạng thái phiên trước lúc compact/);
    assert.match(ompAfter?.message?.content || '', /Migrate JWT signing helper/);
    assert.match(ompAfter?.message?.content || '', /signer\.mjs/);

    // 6. Review-gate finding regressions (#1-#11)
    // 6a. isCompactCommandPrompt must be anchored, redactSecrets must scrub tokens, expired sess-*.json pruned
    assert.equal(isCompactCommandPrompt('Please debug <command-name>/compact</command-name> in hook'), false);
    assert.equal(isCompactCommandPrompt('<command-name>/compact</command-name>'), true);
    const cpRedacted = await saveCompactionCheckpoint({
      cwd: ompWs,
      sessionId: 'sess-secret-1',
      agent: 'omp',
      task: 'Test secret scrub Authorization: Bearer abcdef1234567890',
      commandHighlights: ['curl -H "Authorization: Bearer tok_supersecret999" https://user:pass@api.example.com --token=my_secret_val'],
      assistantNotes: ['Skipped sk-proj-1234567890abcdef1234 and GITHUB_TOKEN=ghp_1234567890abcdef'],
      dataDir: ompDb
    });
    assert.equal(cpRedacted.ok, true);
    assert.doesNotMatch(cpRedacted.summary, /abcdef1234567890|tok_supersecret999|user:pass|my_secret_val|sk-proj-|ghp_123456/);
    assert.match(cpRedacted.summary, /\[REDACTED\]/);
    const cpDir = path.join(ompDb, '.compaction-checkpoints');
    const pruneMarker = path.join(cpDir, '.last-prune');
    assert.equal(fs.existsSync(pruneMarker), true, '.last-prune must be written even when expired.length === 0');
    const staleSessFile = path.join(cpDir, 'sess-0000111122223333.json');
    fs.writeFileSync(staleSessFile, JSON.stringify({ capturedAt: '2020-01-01T00:00:00Z', summary: 'old' }), 'utf8');
    // Within 4h throttle window, stale file is NOT scanned/pruned yet
    await saveCompactionCheckpoint({ cwd: ompWs, sessionId: 'sess-secret-throttled', agent: 'omp', task: 'Within throttle', dataDir: ompDb });
    assert.equal(fs.existsSync(staleSessFile), true, 'Prune must be throttled for 4h after empty scan');
    // Expire .last-prune past 4h and verify next checkpoint write prunes staleSessFile
    const fiveHoursAgo = new Date(Date.now() - 5 * 3_600_000);
    fs.utimesSync(pruneMarker, fiveHoursAgo, fiveHoursAgo);
    const fakeHome = path.join(TMP_ROOT, 'fake-home');
    const fakeXdg = path.join(TMP_ROOT, 'fake-xdg');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(fakeXdg, { recursive: true });
    process.env.HOME = fakeHome;
    process.env.XDG_DATA_HOME = fakeXdg;
    try {
      await saveCompactionCheckpoint({ cwd: ompWs, sessionId: 'sess-secret-2', agent: 'omp', task: 'Trigger prune', dataDir: ompDb });
    } finally {
      if (prevEnv.home === undefined) delete process.env.HOME;
      else process.env.HOME = prevEnv.home;
      if (prevEnv.xdgData === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevEnv.xdgData;
    }
    assert.equal(fs.existsSync(staleSessFile), false, 'Expired sess-*.json checkpoint must be pruned safely');

    // 6b. OMP tool_call/session_compact must respect read-only event.agent and MEMORIX_GATE_ENABLED=0
    ompH.session_compact({ agent: 'advisor-readonly' }, {});
    const ompRoFollow = await ompH.before_agent_start({ prompt: 'normal follow up' }, { cwd: ompWs });
    assert.doesNotMatch(ompRoFollow?.message?.content || '', /\[Memorix Recall/, 'Read-only event.agent must not arm pendingCompact');
    ompH.session_compact();
    ompH.tool_call({ agent: 'advisor-readonly', toolName: 'memorix_search' }, {});
    const ompAfterRoTool = await ompH.before_agent_start({ prompt: 'after readonly tool' }, { cwd: ompWs });
    assert.match(ompAfterRoTool?.message?.content || '', /post-compact/, 'advisor-readonly memorix_search must not consume pendingCompact');
    const ompDisabledDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-omp-dis-'));
    const ompDisabledDb = fs.mkdtempSync(path.join(TMP_ROOT, 'db-omp-dis-'));
    process.env.MEMORIX_GATE_ENABLED = '0';
    process.env.MEMORIX_DATA_DIR = ompDisabledDb;
    ompH.tool_call({ toolName: 'edit', input: { file_path: 'blocked.js' } }, { cwd: ompDisabledDir });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fs.existsSync(path.join(ompDisabledDb, '.compaction-checkpoints')), false, 'Disabled MEMORIX_GATE_ENABLED=0 must not write checkpoints');
    delete process.env.MEMORIX_GATE_ENABLED;
    process.env.MEMORIX_DATA_DIR = ompDb;

    // 6c. Antigravity: /compact in transcript BEFORE CHECKPOINT preserves prior checkpoint, AND PostInvocation keeps saving AFTER compact #1
    const agyRegWs = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-agy-reg-'));
    const agyRegDb = await makeTempMemorixDataDir('org/agy-reg', agyRegWs);
    const agyRegSid = `agy-reg-${Date.now()}`;
    const agyRegTr = makeTranscript([
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Implement JWT RS256 rotation' },
      { type: 'PLANNER_RESPONSE', content: 'Updated jwt helper', tool_calls: [{ name: 'edit_file', args: { Path: path.join(agyRegWs, 'jwt.mjs') } }] }
    ]);
    // PostInvocation #1 before compact (lastEditSeq = 1)
    runHook('templates/hooks/antigravity/memorix-gate.mjs', 'post', { conversationId: agyRegSid, transcriptPath: agyRegTr.file, workspacePaths: [agyRegWs] }, { MEMORIX_DATA_DIR: agyRegDb });
    // User types /compact into transcript + CHECKPOINT appended -> PreInvocation arrives WITHOUT payload.prompt
    fs.appendFileSync(agyRegTr.file, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '/compact' }),
      JSON.stringify({ type: 'CHECKPOINT', step_index: 5, created_at: minAgo(10), content: '# Resuming from a compaction' })
    ].join('\n') + '\n', 'utf8');
    const agyAfterTranscriptCompact = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
      conversationId: agyRegSid,
      transcriptPath: agyRegTr.file,
      workspacePaths: [agyRegWs]
    }, { MEMORIX_DATA_DIR: agyRegDb });
    const agyAfterTxt = agyAfterTranscriptCompact.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(agyAfterTxt, /post-compact/);
    assert.match(agyAfterTxt, /Implement JWT RS256 rotation/, 'Pre-compact task checkpoint must NOT be clobbered by /compact step');
    assert.match(agyAfterTxt, /jwt\.mjs/);
    // PostInvocation #2 AFTER compact #1 has reset seq=1 <= prev lastEditSeq=1 -> must STILL save new file checkpoint!
    fs.appendFileSync(agyRegTr.file, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'ok' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Edited redis pool timeout', tool_calls: [{ name: 'edit_file', args: { Path: path.join(agyRegWs, 'redis-new.mjs') } }] })
    ].join('\n') + '\n', 'utf8');
    runHook('templates/hooks/antigravity/memorix-gate.mjs', 'post', { conversationId: agyRegSid, transcriptPath: agyRegTr.file, workspacePaths: [agyRegWs] }, { MEMORIX_DATA_DIR: agyRegDb });
    const afterSecondEditRecall = await recallProjectMemories({ cwd: agyRegWs, reason: 'post-compact', sessionId: agyRegSid, agent: 'antigravity', dataDir: agyRegDb });
    assert.match(afterSecondEditRecall.text, /redis-new\.mjs/, 'PostInvocation after compaction #1 must save new edits even when seq resets');
    assert.match(afterSecondEditRecall.text, /Implement JWT RS256 rotation/, 'Trivial "ok" must not overwrite active task');

    // 6d. Claude PostCompact returns {} cleanly without breaking fallback UserPromptSubmit, AND compaction #2 in same lastUserIdx works (Claude & Codex)
    const cl2Ws = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-cl2-'));
    const cl2Db = await makeTempMemorixDataDir('org/cl2', cl2Ws);
    const cl2Sid = `cl2-${Date.now()}`;
    const cl2Tr = makeTranscript([
      { type: 'user', message: { role: 'user', content: 'Audit JWT RS256 rotation' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: path.join(cl2Ws, 'a.mjs') } }] } },
      { type: 'system', subtype: 'compact_boundary', uuid: 'cb-a1', timestamp: minAgo(15) }
    ]);
    // PostCompact alone returns {} and preserves fallback UserPromptSubmit recall
    assert.deepEqual(
      runHook('templates/hooks/claude/memorix-gate.mjs', 'post-compact', { session_id: cl2Sid, transcript_path: cl2Tr.file, cwd: cl2Ws, compact_summary: 'Retained JWT RS256 context' }, { MEMORIX_DATA_DIR: cl2Db }),
      {}
    );
    const cl2Fallback = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: cl2Sid, transcript_path: cl2Tr.file, cwd: cl2Ws, prompt: 'continue' }, { MEMORIX_DATA_DIR: cl2Db });
    assert.match(cl2Fallback.hookSpecificOutput?.additionalContext || '', /post-compact/);
    assert.match(cl2Fallback.hookSpecificOutput?.additionalContext || '', /Retained JWT RS256 context/);
    // Now run SessionStart(compact) at SAME lastUserIdx (with boundary already in transcript) AND then append compaction #2 at SAME lastUserIdx -> UserPromptSubmit MUST still recall!
    runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', { session_id: `${cl2Sid}-loop`, transcript_path: cl2Tr.file, cwd: cl2Ws }, { MEMORIX_DATA_DIR: cl2Db });
    fs.appendFileSync(cl2Tr.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'cb-a2', timestamp: minAgo(5) }) + '\n', 'utf8');
    const cl2Compact2 = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: `${cl2Sid}-loop`, transcript_path: cl2Tr.file, cwd: cl2Ws, prompt: '<SYSTEM_MESSAGE>goal continue</SYSTEM_MESSAGE>' }, { MEMORIX_DATA_DIR: cl2Db });
    assert.match(cl2Compact2.hookSpecificOutput?.additionalContext || '', /post-compact/, 'Compaction #2 at same lastUserIdx must not be swallowed on Claude');

    // Codex multi-file apply_patch + Move to + clean shell command + compaction #2 at same lastUserIdx + truncated transcript
    const cx2Ws = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-cx2-'));
    const cx2Db = await makeTempMemorixDataDir('org/cx2', cx2Ws);
    const cx2Sid = `cx2-${Date.now()}`;
    const cx2Tr = makeTranscript([
      { type: 'event_msg', payload: { type: 'user_message', text: 'Refactor cache and move helper' } },
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Update File: src/first.mjs\n*** Move to: src/second.mjs\n' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm test -- --grep cache' }) } },
      { type: 'event_msg', timestamp: minAgo(15), payload: { type: 'context_compacted' } }
    ]);
    runHook('templates/hooks/codex/memorix-gate.mjs', 'pre-compact', { session_id: cx2Sid, transcript_path: cx2Tr.file, cwd: cx2Ws }, { MEMORIX_DATA_DIR: cx2Db });
    const cx2Compact1 = runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', { session_id: cx2Sid, transcript_path: cx2Tr.file, cwd: cx2Ws, source: 'compact' }, { MEMORIX_DATA_DIR: cx2Db });
    const cx2Ctx1 = cx2Compact1.hookSpecificOutput?.additionalContext || '';
    assert.match(cx2Ctx1, /src\/first\.mjs/);
    assert.match(cx2Ctx1, /src\/second\.mjs/);
    assert.match(cx2Ctx1, /npm test -- --grep cache/);
    assert.doesNotMatch(cx2Ctx1, /\{\\"cmd\\"/);
    fs.appendFileSync(cx2Tr.file, JSON.stringify({ type: 'event_msg', timestamp: minAgo(5), payload: { type: 'context_compacted' } }) + '\n', 'utf8');
    const cx2Compact2 = runHook('templates/hooks/codex/memorix-gate.mjs', 'start', { session_id: cx2Sid, transcript_path: cx2Tr.file, cwd: cx2Ws, prompt: '<SYSTEM_MESSAGE>next step</SYSTEM_MESSAGE>' }, { MEMORIX_DATA_DIR: cx2Db });
    assert.match(cx2Compact2.hookSpecificOutput?.additionalContext || '', /post-compact/, 'Compaction #2 at same lastUserIdx must not be swallowed on Codex');

    // 6e. OpenCode compaction respects advisor-readonly before mutating pendingCompact AND keeps meta.task over compaction prompt
    await ocHooks['session.context']({ sessionID: 's-ro-keep', messages: [{ id: 'm1', role: 'user', content: 'Normal session work' }], system: [] });
    await ocHooks['session.compaction']({ sessionID: 's-ro-keep', agent: 'advisor-readonly', prompt: 'Should ignore', system: [] });
    const roFollowSys = [];
    await ocHooks['session.context']({ sessionID: 's-ro-keep', messages: [{ id: 'm2', role: 'user', content: 'next regular turn' }], system: roFollowSys });
    assert.doesNotMatch(roFollowSys.join('\n'), /\[Memorix Recall/, 'OpenCode advisor-readonly compaction must not arm pendingCompact');
    await ocHooks['session.context']({ sessionID: 's-prio', messages: [{ id: 'm1', role: 'user', content: 'Fix auth rate limit' }], system: [] });
    await ocHooks['tool.execute.after']({ sessionID: 's-prio', status: 'completed', tool: 'edit', input: { filePath: path.join(ocWs, 'src', 'rate.mjs') } });
    await ocHooks['session.compaction']({ sessionID: 's-prio', prompt: '<SYSTEM_MESSAGE>Summarize conversation now</SYSTEM_MESSAGE>', system: [] });
    const prioPostSys = [];
    await ocHooks['session.context']({ sessionID: 's-prio', messages: [{ id: 'm2', role: 'user', content: 'continue' }], system: prioPostSys });
    assert.match(prioPostSys[0]?.text || '', /Fix auth rate limit/);
    assert.match(prioPostSys[0]?.text || '', /src\/rate\.mjs/);

    // 6f. Strict sessionId + agent checkpoint isolation + context-gap FTS5 non-starvation
    const isoWs = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-iso-'));
    const isoDb = await makeTempMemorixDataDir('org/iso-proj', isoWs);
    await saveCompactionCheckpoint({ cwd: isoWs, sessionId: 'sess-iso-A', agent: 'claude', task: 'Secret task A', editedFiles: ['a.mjs'], dataDir: isoDb });
    await saveCompactionCheckpoint({ cwd: isoWs, sessionId: 'sess-iso-B', agent: 'claude', task: 'Target task B', editedFiles: ['b.mjs'], dataDir: isoDb });
    const recallA = await recallProjectMemories({ cwd: isoWs, reason: 'post-compact', sessionId: 'sess-iso-A', agent: 'claude', dataDir: isoDb });
    assert.match(recallA.text, /Secret task A/);
    assert.doesNotMatch(recallA.text, /Target task B/);
    const recallUnseenSess = await recallProjectMemories({ cwd: isoWs, reason: 'post-compact', sessionId: 'sess-iso-C', agent: 'claude', dataDir: isoDb });
    assert.equal(recallUnseenSess.hasCheckpoint ?? false, false, 'Unseen sessionId must NOT receive another session checkpoint');
    const ompNoSidSave = await saveCompactionCheckpoint({ cwd: isoWs, sessionId: '', agent: 'omp', task: 'OMP-only fallback', editedFiles: ['omp.ts'], dataDir: isoDb });
    const claudeNoSidSave = await saveCompactionCheckpoint({ cwd: isoWs, sessionId: '', agent: 'claude', task: 'Claude-only fallback', editedFiles: ['cl.mjs'], dataDir: isoDb });
    assert.equal(ompNoSidSave.ok, false, 'sessionless OMP save must be read-only');
    assert.equal(claudeNoSidSave.ok, false, 'sessionless Claude save must be read-only');
    const recallOmpOnly = await recallProjectMemories({ cwd: isoWs, reason: 'post-compact', sessionId: '', agent: 'omp', dataDir: isoDb });
    assert.doesNotMatch(recallOmpOnly.text || '', /OMP-only fallback|Claude-only fallback/);
    // Seeded isoDb already has FTS5 row obs:102 ('Redis pool leaks on unhandled timeout'); verify large checkpoint does NOT starve matched FTS5 entries in context-gap
    await saveCompactionCheckpoint({
      cwd: isoWs,
      sessionId: 'sess-gap-big',
      agent: 'claude',
      task: 'Long session task '.repeat(12),
      editedFiles: Array.from({ length: 12 }, (_, idx) => path.join(isoWs, 'src', `very-long-module-filename-part-${idx}.mjs`)),
      commandHighlights: ['npm test -- --filter redis-tls-keepalive', 'node --check src/cache.mjs'],
      assistantNotes: ['Validated Redis pool timeout reconnect path under load.'],
      dataDir: isoDb
    });
    const gapRes = await recallProjectMemories({ cwd: isoWs, prompt: 'hãy nhớ lại redis pool timeout', reason: 'context-gap', sessionId: 'sess-gap-big', agent: 'claude', dataDir: isoDb });
    assert.equal(gapRes.ok, true);
    assert.equal(gapRes.hasCheckpoint, true);
    assert.ok(gapRes.matchedCount >= 1, 'context-gap checkpoint must leave budget for FTS5 matches');
    assert.match(gapRes.text, /obs:102/);

    // 6g. Adjacent compaction markers + PostCompact merge + Antigravity empty /compact preservation
    const adjWs = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-adj-'));
    const adjDb = await makeTempMemorixDataDir('org/adj-cp', adjWs);
    const adjSid = `cl-adj-${Date.now()}`;
    const adjTr = makeTranscript([
      { type: 'user', message: { role: 'user', content: 'Harden adjacent marker recovery' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: path.join(adjWs, 'adj.mjs') } }] } },
      { type: 'system', subtype: 'compact_boundary', uuid: 'adj-1', timestamp: minAgo(10) },
      { type: 'summary', isCompactSummary: true, leafUuid: 'adj-leaf-1', summary: 'Compacted earlier turns' }
    ]);
    runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', { session_id: adjSid, transcript_path: adjTr.file, cwd: adjWs }, { MEMORIX_DATA_DIR: adjDb });
    runHook('templates/hooks/claude/memorix-gate.mjs', 'post-compact', { session_id: adjSid, transcript_path: adjTr.file, cwd: adjWs, compact_summary: 'Host compact summary note' }, { MEMORIX_DATA_DIR: adjDb });
    const adjRecall = await recallProjectMemories({ cwd: adjWs, reason: 'post-compact', sessionId: adjSid, agent: 'claude', dataDir: adjDb });
    assert.match(adjRecall.text, /Harden adjacent marker recovery/);
    assert.match(adjRecall.text, /adj\.mjs/);
    assert.match(adjRecall.text, /Host compact summary note/);
    // Antigravity !hasUnhandledCompact + bare /compact preserves prior PostInvocation checkpoint even across CHECKPOINT boundary
    const agyKeepTr = makeTranscript([
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Keep Antigravity prior checkpoint' },
      { type: 'PLANNER_RESPONSE', content: 'Updated keep.mjs implementation details cleanly.', tool_calls: [{ name: 'edit_file', args: { Path: path.join(adjWs, 'keep.mjs') } }] },
      { type: 'CHECKPOINT', step_index: 2, created_at: minAgo(5), content: '# Resuming from a compaction' }
    ]);
    const agyKeepSid = `agy-keep-${Date.now()}`;
    // First start consumes CHECKPOINT (lastCompactIdx = 2)
    runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: agyKeepSid, transcriptPath: agyKeepTr.file, workspacePaths: [adjWs] }, { MEMORIX_DATA_DIR: adjDb });
    // Now bare /compact runs with !hasUnhandledCompact -> must still preserve Keep Antigravity prior checkpoint + keep.mjs!
    runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: agyKeepSid, transcriptPath: agyKeepTr.file, workspacePaths: [adjWs], prompt: '/compact' }, { MEMORIX_DATA_DIR: adjDb });
    const agyKeepRecall = await recallProjectMemories({ cwd: adjWs, reason: 'post-compact', sessionId: agyKeepSid, agent: 'antigravity', dataDir: adjDb });
    assert.match(agyKeepRecall.text, /Keep Antigravity prior checkpoint/);
    assert.match(agyKeepRecall.text, /keep\.mjs/);

    // 6h. Relative paths + per-field budget preserve commands/notes/Captured + getCompactionFingerprint distinguishes leafUuid/summary
    const longFilesCp = await saveCompactionCheckpoint({
      cwd: isoWs,
      sessionId: 'sess-budget-1',
      agent: 'claude',
      task: 'Inspect per-field checkpoint truncation behavior across deep paths',
      editedFiles: Array.from({ length: 12 }, (_, idx) => path.join(isoWs, 'deeply', 'nested', 'workspace', 'folder', `component-number-${idx}.mjs`)),
      commandHighlights: ['npm run validate && npm test'],
      assistantNotes: ['Completed per-field budget verification.'],
      dataDir: isoDb
    });
    assert.equal(longFilesCp.ok, true);
    assert.doesNotMatch(longFilesCp.summary, new RegExp(isoWs.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(longFilesCp.summary, new RegExp(isoWs.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(longFilesCp.summary, /deeply\/nested\/workspace\/folder\/component-number-0\.mjs/);
    assert.match(longFilesCp.summary, /- Recent commands:/);
    assert.match(longFilesCp.summary, /- Latest notes:/);
    assert.match(longFilesCp.summary, /- Captured:/);
    const fp1 = getCompactionFingerprint({ type: 'summary', summary: 'Alpha', leafUuid: 'leaf-1' }, 0);
    const fp2 = getCompactionFingerprint({ type: 'summary', summary: 'Alpha', leafUuid: 'leaf-2' }, 0);
    const fp3 = getCompactionFingerprint({ type: 'summary', summary: 'Beta', leafUuid: 'leaf-1' }, 0);
    assert.notEqual(fp1, fp2);
    assert.notEqual(fp1, fp3);
  } finally {
    if (prevEnv.enabled === undefined) delete process.env.MEMORIX_GATE_ENABLED;
    else process.env.MEMORIX_GATE_ENABLED = prevEnv.enabled;
    if (prevEnv.ro === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevEnv.ro;
    if (prevEnv.data === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = prevEnv.data;
    if (prevEnv.autoRecall === undefined) delete process.env.MEMORIX_AUTO_RECALL;
    else process.env.MEMORIX_AUTO_RECALL = prevEnv.autoRecall;
    if (prevEnv.home === undefined) delete process.env.HOME;
    else process.env.HOME = prevEnv.home;
    if (prevEnv.xdgData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevEnv.xdgData;
  }
});

test('post-compact recall loads only session-scoped memories (no repo-wide recent backfill or stale unrelated observations)', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-post-scope-'));
  const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'db-post-scope-'));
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
    CREATE TRIGGER observations_fts_ai AFTER INSERT ON observations BEGIN
      INSERT INTO observations_fts(rowid, entityName, title, narrative, facts, filesModified, concepts, attachments)
      VALUES (new.id, new.entityName, new.title, new.narrative, new.facts, new.filesModified, new.concepts, new.attachments);
    END;
  `);

  const projectId = `local/${path.basename(wsDir)}`;
  const nowIso = new Date().toISOString();
  const ins = db.prepare(`
    INSERT INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, attachments, createdAt, updatedAt, projectId, sessionId, status, source, sourceDetail, visibility)
    VALUES (?, ?, ?, ?, ?, '', ?, ?, '', ?, ?, ?, ?, 'active', 'agent', 'explicit', 'project')
  `);
  // 1. Explicitly bound to current session (even without overlapping file)
  ins.run(1, 'billing', 'decision', 'Current session architectural choice', 'Use idempotency tokens per billing attempt.', '["src/notes-only.mjs"]', 'billing idempotency', daysAgo(1, 2), daysAgo(1, 2), projectId, 'sess-cur');
  // 2. Unbound sessionId=null, overlaps edited file src/billing.mjs
  ins.run(2, 'billing', 'gotcha', 'Retry backoff jitter rule', 'Apply exponential jitter to billing retry.', '["src/billing.mjs"]', 'billing retry', daysAgo(3), daysAgo(3), projectId, null);
  // 3. Explicitly bound to a DIFFERENT concurrent session on the same file -> must be excluded
  ins.run(3, 'billing', 'decision', 'Other concurrent session billing choice', 'Concurrent session alternative.', '["src/billing.mjs"]', 'billing', nowIso, nowIso, projectId, 'sess-other');
  // 4. Stale unrelated module sharing generic word "Audit" from another ticket -> must be excluded
  ins.run(4, 'hud', 'discovery', 'Audit HUD agy layout from two weeks ago', 'Unrelated HUD statusLine layout.', '["templates/hud.mjs"]', 'audit hud agy', daysAgo(14), daysAgo(14), projectId, null);
  // 5. Latest repo observation on another ticket (unrelated recent) -> must be excluded in post-compact
  ins.run(5, 'deploy', 'what-changed', 'Unrelated repo recent deployment change', 'Blue-green ingress change.', '["deploy/ingress.yml"]', 'deploy ingress', nowIso, nowIso, projectId, null);
  // 6. Global user profile -> must be excluded by default in post-compact
  ins.run(6, 'user-profile', 'discovery', 'Global user profile preference', 'Respond concisely.', '[]', '', daysAgo(2), daysAgo(2), projectId, null);
  db.close();

  const saved = await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-cur',
    agent: 'claude',
    reason: 'pre-compact',
    sourceEvent: 'PreCompact',
    task: 'Audit billing retry flow',
    editedFiles: [path.join(wsDir, 'src', 'billing.mjs')],
    assistantNotes: ['Ready to verify idempotency key persistence.'],
    dataDir
  });
  assert.equal(saved.ok, true);

  const postRes = await recallProjectMemories({
    cwd: wsDir,
    prompt: '<SYSTEM_MESSAGE>continue task</SYSTEM_MESSAGE>',
    reason: 'post-compact',
    sessionId: 'sess-cur',
    agent: 'claude',
    dataDir
  });
  assert.equal(postRes.ok, true);
  assert.equal(postRes.hasCheckpoint, true);
  assert.equal(postRes.recentCount, 0, 'post-compact must not backfill repo-wide recent observations');
  assert.equal(postRes.profileCount, 0, 'post-compact must not inject global user-profile by default');
  assert.match(postRes.text, /obs:1/, 'Direct sessionId observation must be included');
  assert.match(postRes.text, /obs:2/, 'File-overlapping observation must be included');
  assert.doesNotMatch(postRes.text, /obs:3/, 'Other sessionId observation must be excluded');
  assert.doesNotMatch(postRes.text, /obs:4/, 'Stale unrelated module observation must be excluded');
  assert.doesNotMatch(postRes.text, /obs:5/, 'Unrelated repo-wide recent observation must be excluded');
  assert.doesNotMatch(postRes.text, /obs:6/, 'Global user-profile must be excluded by default in post-compact');
  assert.doesNotMatch(postRes.text, /### Ngữ cảnh gần nhất của dự án/);

  // Session-start on the SAME repo still loads repo-wide context & profile normally
  const startRes = await recallProjectMemories({
    cwd: wsDir,
    prompt: 'start exploring billing and deploy',
    reason: 'session-start',
    sessionId: 'sess-cur',
    agent: 'claude',
    dataDir
  });
  assert.equal(startRes.ok, true);
  assert.ok(startRes.recentCount >= 1 || startRes.matchedCount >= 1);
  assert.match(startRes.text, /obs:5/);
  assert.match(startRes.text, /obs:6/);

  // Post-compact with unseen session (no checkpoint) and synthetic prompt returns empty instead of dumping repo noise
  const emptyPostRes = await recallProjectMemories({
    cwd: wsDir,
    prompt: '<SYSTEM_MESSAGE>resume</SYSTEM_MESSAGE>',
    reason: 'post-compact',
    sessionId: 'sess-brand-new',
    agent: 'claude',
    dataDir
  });
  assert.equal(emptyPostRes.ok, false, 'post-compact without checkpoint or session matches must not dump repo recent rows');
});

test('review-gate round 3 regressions: Memorix sessionId/savedObsIds namespace, basename collision, continuation prompts, Codex recovery/debounce, file hints, sessionStartedAt, and OMP multiedit/ast_edit', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-rg3-'));
  const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'db-rg3-'));
  const dbPath = path.join(dataDir, 'memorix.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE observations (
      id INTEGER PRIMARY KEY, entityName TEXT, type TEXT, title TEXT, narrative TEXT,
      facts TEXT, filesModified TEXT, concepts TEXT, attachments TEXT,
      createdAt TEXT, updatedAt TEXT, projectId TEXT, sessionId TEXT,
      status TEXT, source TEXT, sourceDetail TEXT, visibility TEXT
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
  const nowMs = Date.now();
  const minAgo = (m) => new Date(nowMs - m * 60_000).toISOString();
  const ins = db.prepare(`
    INSERT INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, attachments, createdAt, updatedAt, projectId, sessionId, status, source, sourceDetail, visibility)
    VALUES (?, ?, ?, ?, ?, '', ?, ?, '', ?, ?, ?, ?, 'active', 'agent', 'explicit', 'project')
  `);
  // 1. Saved by this session under Memorix internal sessionId != host sessionId
  ins.run(10, 'billing', 'decision', 'Keep idempotency store per webhook', 'Persisted via memorix_store during session.', '["src/notes.mjs"]', 'billing webhook', minAgo(35), minAgo(35), projectId, 'sess-memorix-internal-99');
  ins.run(11, 'billing', 'reasoning', 'Chose RS256 JWKS cache TTL 15m', 'Reasoning trace saved #11.', '["src/other.mjs"]', 'jwks cache', minAgo(30), minAgo(30), projectId, 'sess-memorix-internal-99');
  // 2. Different Memorix sessionId even touching same file -> must be excluded
  ins.run(12, 'billing', 'decision', 'Concurrent foreign session note', 'Must NOT leak across sessions.', '["templates/hooks/antigravity/memorix-gate.mjs"]', 'foreign', minAgo(5), minAgo(5), projectId, 'sess-memorix-other-22');
  // 3. Different directory with SAME basename -> must be excluded by path-aware matcher
  ins.run(13, 'codex', 'what-changed', 'Codex hook memorix-gate update', 'Updated codex memorix-gate handler.', '["templates/hooks/codex/memorix-gate.mjs"]', 'codex hook', minAgo(1200), minAgo(1200), projectId, null);
  ins.run(14, 'auth', 'what-changed', 'Auth index.ts unrelated refactor', 'Refactored auth index barrel.', '["packages/auth/index.ts"]', 'auth index', minAgo(1200), minAgo(1200), projectId, null);
  // 4. Correct directory match -> must be included
  ins.run(15, 'antigravity', 'what-changed', 'Antigravity memorix-gate fix', 'Fixed antigravity pre-invocation recall.', '["templates/hooks/antigravity/memorix-gate.mjs"]', 'antigravity hook', minAgo(1200), minAgo(1200), projectId, null);
  // 5. Unrelated observation created inside window with 0 task term overlap -> must NOT leak when prompt is "ok"
  ins.run(16, 'unrelated', 'discovery', 'Unrelated CSS theme polish note', 'Tweaked CSS variables only.', '["styles/theme.css"]', 'css polish', minAgo(2), minAgo(2), projectId, null);
  // 6. Observation saved 30m ago in same session without matching file -> must be included when sessionStartedAt is preserved at 45m ago
  ins.run(17, 'billing', 'gotcha', 'Redis backoff jitter bug in retry loop', 'Exponential jitter prevents thundering herd.', '["src/jitter-doc.md"]', 'redis backoff jitter', minAgo(30), minAgo(30), projectId, null);
  // 7. Old unrelated memory mentioning word "continue"
  ins.run(18, 'legacy', 'discovery', 'Continue legacy XML adapter deprecation', 'Should continue supporting XML temporarily.', '["legacy/xml.js"]', 'continue legacy xml', daysAgo(30), daysAgo(30), projectId, null);
  db.close();

  // Verify extractMemorixRefsFromText across real Memorix formats
  const rStore = extractMemorixRefsFromText('Stored observation [obs:10] "Test"\n[OK] Session started: sess-memorix-internal-99');
  assert.deepEqual(rStore.obsIds, [10]);
  assert.equal(rStore.memorixSessionId, 'sess-memorix-internal-99');
  const rReason = extractMemorixRefsFromText('[REASONING] Reasoning trace stored #11: "Test"', 'mcp__memorix__memorix_store_reasoning');
  assert.deepEqual(rReason.obsIds, [11]);

  // Verify Claude transcript captures savedObsIds, memorixSessionId, and step-0 sessionStartedAt (45m ago),
  // AND recalls them even after compact when user sends trivial/continuation prompt "ok" / "tiếp tục"
  const clHostSid = `cl-host-${Date.now()}`;
  const clTr = makeTranscript([
    { type: 'user', timestamp: minAgo(45), message: { role: 'user', content: 'Fix Redis backoff jitter and antigravity hook' } },
    { type: 'assistant', timestamp: minAgo(35), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_s', name: 'mcp__memorix__memorix_session_start', input: {} }, { type: 'tool_use', id: 'tu_w1', name: 'mcp__memorix__memorix_store', input: {} }] } },
    { type: 'user', timestamp: minAgo(35), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_s', content: '[OK] Session started: sess-memorix-internal-99' }, { type: 'tool_result', tool_use_id: 'tu_w1', content: '[OK] Stored observation [obs:10]' }] } },
    { type: 'assistant', timestamp: minAgo(30), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_w2', name: 'mcp__memorix__memorix_store_reasoning', input: {} }, { type: 'tool_use', id: 'tu_e1', name: 'Edit', input: { file_path: path.join(wsDir, 'templates/hooks/antigravity/memorix-gate.mjs') } }, { type: 'tool_use', id: 'tu_e2', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/billing/index.ts') } }] } },
    { type: 'user', timestamp: minAgo(30), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_w2', content: '[REASONING] Reasoning trace stored #11: "Chose RS256"' }] } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', { session_id: clHostSid, transcript_path: clTr.file, cwd: wsDir }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(clTr.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'cb-rg3', timestamp: minAgo(1) }) + '\n', 'utf8');

  const clContinue = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: clHostSid, transcript_path: clTr.file, cwd: wsDir, prompt: 'continue' }, { MEMORIX_DATA_DIR: dataDir });
  const clCtx = clContinue.hookSpecificOutput?.additionalContext || '';
  assert.match(clCtx, /Fix Redis backoff jitter/, 'Continuation prompt "continue" must retain checkpoint task');
  assert.match(clCtx, /obs:10/, 'Must load savedObsIds / sessionId observation obs:10');
  assert.match(clCtx, /obs:11/, 'Must load reasoning observation obs:11 via Memorix sessionId');
  // Unmask slot limits with maxMatched: 10 so BOTH obs:15 (path match) and obs:17 (30m-old in-session via step-0 sessionStartedAt)
  // and EXCLUSION of obs:12, obs:13, obs:14, obs:16, obs:18 are verified without slice(0,3) truncation hiding anything!
  const clWideRecall = await recallProjectMemories({
    cwd: wsDir,
    prompt: 'continue',
    reason: 'post-compact',
    sessionId: clHostSid,
    agent: 'claude',
    maxMatched: 10,
    dataDir
  });
  assert.match(clWideRecall.text, /obs:10/);
  assert.match(clWideRecall.text, /obs:11/);
  assert.match(clWideRecall.text, /obs:15/, 'Exact relative dir path must match obs:15');
  assert.match(clWideRecall.text, /obs:17/, '30m-old in-session observation must match using step-0 sessionStartedAt');
  assert.doesNotMatch(clWideRecall.text, /obs:12/, 'Different Memorix sessionId must be excluded even with maxMatched=10');
  assert.doesNotMatch(clWideRecall.text, /obs:13/, 'codex/memorix-gate.mjs must NOT match antigravity/memorix-gate.mjs');
  assert.doesNotMatch(clWideRecall.text, /obs:14/, 'packages/auth/index.ts must NOT match packages/billing/index.ts');
  assert.doesNotMatch(clWideRecall.text, /obs:16/, 'Zero-overlap in-window CSS note must NOT leak');
  assert.doesNotMatch(clWideRecall.text, /obs:18/, 'Old observation containing "continue" must NOT match continuation prompt "continue"');

  // Direct basename collision & no-directSessionRows path isolation check (maxMatched=10)
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-path-only',
    agent: 'claude',
    task: 'Audit hook updates',
    editedFiles: [path.join(wsDir, 'templates/hooks/antigravity/memorix-gate.mjs'), path.join(wsDir, 'packages/billing/index.ts')],
    sessionStartedAt: minAgo(10),
    dataDir
  });
  const pathOnlyRecall = await recallProjectMemories({
    cwd: wsDir,
    prompt: 'tiếp tục',
    reason: 'post-compact',
    sessionId: 'sess-path-only',
    agent: 'claude',
    maxMatched: 10,
    dataDir
  });
  assert.match(pathOnlyRecall.text, /obs:15/);
  assert.doesNotMatch(pathOnlyRecall.text, /obs:13|obs:14/);

  // Round 4 #1: Read/search/resolve Memorix tools MUST NEVER pollute savedObsIds or memorixSessionId
  assert.deepEqual(extractMemorixRefsFromText('[obs:13] [obs:14] {"sessionId":"sess-memorix-other-22"}', 'memorix_search'), { obsIds: [], memorixSessionId: '' });
  assert.deepEqual(extractMemorixRefsFromText('[obs:13] {"observationId":14,"sessionId":"sess-memorix-other-22"}', 'mcp__memorix__memorix_project_context'), { obsIds: [], memorixSessionId: '' });
  assert.deepEqual(extractMemorixRefsFromText('[obs:13]', 'memorix_detail'), { obsIds: [], memorixSessionId: '' });
  assert.deepEqual(extractMemorixRefsFromText('Archived [obs:13]', 'memorix_resolve'), { obsIds: [], memorixSessionId: '' });
  const clReadPolluteSid = `cl-read-pollute-${Date.now()}`;
  const clReadPolluteTr = makeTranscript([
    { type: 'user', timestamp: minAgo(10), message: { role: 'user', content: 'Audit billing only' } },
    { type: 'assistant', timestamp: minAgo(9), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_srch', name: 'mcp__memorix__memorix_search', input: {} }, { type: 'tool_use', id: 'tu_pctx', name: 'mcp__memorix__memorix_project_context', input: {} }] } },
    { type: 'user', timestamp: minAgo(9), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_srch', content: '[obs:13] {"sessionId":"sess-memorix-other-22"}' }, { type: 'tool_result', tool_use_id: 'tu_pctx', content: '[obs:14] [obs:18]' }] } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'post', { session_id: clReadPolluteSid, transcript_path: clReadPolluteTr.file, cwd: wsDir, tool_name: 'mcp__memorix__memorix_search', tool_response: '[obs:13] {"sessionId":"sess-memorix-other-22"}' }, { MEMORIX_DATA_DIR: dataDir });
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', { session_id: clReadPolluteSid, transcript_path: clReadPolluteTr.file, cwd: wsDir }, { MEMORIX_DATA_DIR: dataDir });
  const cpFileReadPollute = path.join(dataDir, '.compaction-checkpoints', `sess-${crypto.createHash('sha1').update(`claude:${clReadPolluteSid}`).digest('hex').slice(0, 16)}.json`);
  const parsedReadPollute = JSON.parse(fs.readFileSync(cpFileReadPollute, 'utf8'));
  assert.deepEqual(parsedReadPollute.savedObsIds || [], [], 'Read tools must not write repo obsIds into checkpoint.savedObsIds');
  assert.equal(parsedReadPollute.memorixSessionId || '', '', 'Read tools must not overwrite checkpoint.memorixSessionId');

  // Anchor = [] with hasSessionFiles=true (matching basename in different dir puts obs:16 in candidatePool) and prompt="ok" must NOT trigger 0 >= 0 leak
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-zero-anchor',
    agent: 'claude',
    task: '',
    editedFiles: [path.join(wsDir, 'packages/billing/theme.css')],
    sessionStartedAt: minAgo(10),
    dataDir
  });
  const okPostRes = await recallProjectMemories({
    cwd: wsDir,
    prompt: 'ok',
    reason: 'post-compact',
    sessionId: 'sess-zero-anchor',
    agent: 'claude',
    dataDir
  });
  assert.equal(okPostRes.ok, true);
  assert.doesNotMatch(okPostRes.text, /obs:16/, 'anchorTerms=[] with hasSessionFiles=true must not leak obs:16 via 0 >= 0');

  // Prompt containing code identifiers ("process.env", "api.example.com"), URL ("https://github.com/org/repo"),
  // or API path ("/api/v1.0") on no-edited-files session must NOT falsely trigger hasSessionFiles=true
  // Use strong=1 ("Redis") + narrative hit ("thundering herd") so explicitPromptMatch(strong>=2) cannot mask a broken file-hint filter.
  const noFilesRes = await recallProjectMemories({
    cwd: wsDir,
    prompt: 'Fix Redis thundering herd using process.env config via api.example.com https://github.com/org/repo /api/v1.0',
    reason: 'post-compact',
    sessionId: 'sess-no-files-hint',
    agent: 'claude',
    dataDir
  });
  assert.equal(noFilesRes.ok, true);
  assert.match(noFilesRes.text, /obs:17/, 'URL / API paths / process.env must not block keyword recovery');

  // Round 4 #5: Accentless Vietnamese query must still pass countAnchorTermMatches against accented Vietnamese observation
  const vnDb = new DatabaseSync(dbPath);
  vnDb.prepare(`
    INSERT INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, attachments, createdAt, updatedAt, projectId, sessionId, status, source, sourceDetail, visibility)
    VALUES (19, 'sso', 'problem-solution', 'Sửa lỗi đăng nhập SSO hết hạn token', 'Đã sửa kiểm tra clock skew cho SSO.', '', '["src/sso-auth.mjs"]', 'sua loi dang nhap sso', '', ?, ?, ?, NULL, 'active', 'agent', 'explicit', 'project')
  `).run(daysAgo(5), daysAgo(5), projectId);
  vnDb.close();
  const vnRecall = await recallProjectMemories({
    cwd: wsDir,
    prompt: 'sua loi dang nhap sso',
    reason: 'post-compact',
    sessionId: 'sess-vn-fold',
    agent: 'claude',
    dataDir
  });
  assert.equal(vnRecall.ok, true);
  assert.match(vnRecall.text, /obs:19/, 'Accentless Vietnamese query must pass post-compact anchor folding filter');

  // Round 4 #3: OpenCode mergeExisting=true across sessionMeta reload keeps task, files, and assistantNotes
  const ocMergeDir = fs.mkdtempSync(path.join(TMP_ROOT, 'oc-merge-'));
  fs.mkdirSync(path.join(ocMergeDir, 'node_modules/@opencode/plugin'), { recursive: true });
  fs.mkdirSync(path.join(ocMergeDir, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(ocMergeDir, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(ocMergeDir, 'node_modules/@opencode/plugin/package.json'), '{"name":"@opencode/plugin","type":"module","main":"index.js"}');
  fs.writeFileSync(path.join(ocMergeDir, 'node_modules/@opencode/plugin/index.js'), 'export const Plugin = { define: (p) => p };');
  fs.writeFileSync(path.join(ocMergeDir, 'hooks', 'memorix-recall.mjs'), fs.readFileSync(path.join(ROOT, 'templates/hooks/common/memorix-recall.mjs'), 'utf8'));
  const ocMergeFile = path.join(ocMergeDir, 'plugins', 'memorix-gate.mjs');
  fs.writeFileSync(ocMergeFile, fs.readFileSync(path.join(ROOT, 'templates/hooks/opencode/memorix-gate.js'), 'utf8'));
  const { default: ocMergePlugin } = await import(pathToFileURL(ocMergeFile).href);
  const ocH1 = {};
  await ocMergePlugin.setup({ location: { directory: wsDir }, session: { hook: (n, fn) => { ocH1[`session.${n}`] = fn; }, synthetic: async () => {} }, tool: { hook: (n, fn) => { ocH1[`tool.${n}`] = fn; } } });
  const prevOcEnv = {
    enabled: process.env.MEMORIX_GATE_ENABLED,
    ro: process.env.REVIEW_GATE_READONLY,
    autoRecall: process.env.MEMORIX_AUTO_RECALL,
    data: process.env.MEMORIX_DATA_DIR
  };
  delete process.env.MEMORIX_GATE_ENABLED;
  delete process.env.REVIEW_GATE_READONLY;
  delete process.env.MEMORIX_AUTO_RECALL;
  process.env.MEMORIX_DATA_DIR = dataDir;
  try {
    await ocH1['session.context']({ sessionID: 'oc-reload-1', messages: [{ id: 'm1', role: 'user', content: 'Implement OpenCode merge checkpoint' }], system: [] });
    await ocH1['tool.execute.after']({ sessionID: 'oc-reload-1', status: 'completed', tool: 'edit', input: { filePath: 'src/oc-merge.mjs' } });
    await ocH1['session.compaction']({ sessionID: 'oc-reload-1', messages: [{ role: 'assistant', content: 'OpenCode note retained across plugin reload.' }], system: [] });
    // Simulate plugin reload (fresh empty sessionMeta Map) + read tool (must ignore) + store tool (must mergeExisting=true!)
    const ocH2 = {};
    await ocMergePlugin.setup({ location: { directory: wsDir }, session: { hook: (n, fn) => { ocH2[`session.${n}`] = fn; }, synthetic: async () => {} }, tool: { hook: (n, fn) => { ocH2[`tool.${n}`] = fn; } } });
    await ocH2['tool.execute.after']({ sessionID: 'oc-reload-1', status: 'completed', tool: 'memorix_search', output: '[obs:13] {"sessionId":"sess-memorix-other-22"}' });
    await ocH2['tool.execute.after']({ sessionID: 'oc-reload-1', status: 'completed', tool: 'memorix_store', output: '[OK] Stored observation [obs:10]' });
    const ocMerged = await recallProjectMemories({ cwd: wsDir, reason: 'post-compact', sessionId: 'oc-reload-1', agent: 'opencode', maxMatched: 10, dataDir });
    assert.match(ocMerged.text, /Implement OpenCode merge checkpoint/);
    assert.match(ocMerged.text, /src\/oc-merge\.mjs/);
    assert.match(ocMerged.text, /OpenCode note retained across plugin reload/);
    assert.match(ocMerged.text, /obs:10/);
    assert.doesNotMatch(ocMerged.text, /obs:13/);
  } finally {
    if (prevOcEnv.enabled === undefined) delete process.env.MEMORIX_GATE_ENABLED;
    else process.env.MEMORIX_GATE_ENABLED = prevOcEnv.enabled;
    if (prevOcEnv.ro === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevOcEnv.ro;
    if (prevOcEnv.autoRecall === undefined) delete process.env.MEMORIX_AUTO_RECALL;
    else process.env.MEMORIX_AUTO_RECALL = prevOcEnv.autoRecall;
    if (prevOcEnv.data === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = prevOcEnv.data;
  }

  // Finding #6: buildFallbackReminder('post-compact') omits memorix_project_context, and post-compact with reason=empty suppresses fallback
  assert.doesNotMatch(buildFallbackReminder({ reason: 'post-compact' }), /memorix_project_context/);
  const emptySessHook = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: `cl-empty-${Date.now()}`,
    transcript_path: makeTranscript([{ type: 'user', message: { role: 'user', content: 'hi' } }, { type: 'system', subtype: 'compact_boundary', uuid: 'cb-empty' }]).file,
    cwd: wsDir,
    prompt: '<SYSTEM_MESSAGE>resume</SYSTEM_MESSAGE>'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.deepEqual(emptySessHook, {}, 'Post-compact with empty session recall (no DB error) must not emit fallback repo reminder');

  // Findings #4 & #5: Codex auto-compact without PreCompact saves recovery checkpoint AND PostToolUse after compact #1 uses extractSessionSnapshot(steps, lastCompactIdx) + resets debounce
  const cxAutoWs = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-cx-auto-'));
  const cxAutoDb = await makeTempMemorixDataDir('org/cx-auto', cxAutoWs);
  const cxAutoSid = `cx-auto-${Date.now()}`;
  const cxAutoTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(20), payload: { type: 'user_message', text: 'Debug TLS pinning failure in gateway' } },
    { type: 'event_msg', timestamp: minAgo(15), payload: { type: 'agent_message', message: 'Pinned SHA256 leaf mismatch identified.' } },
    { type: 'event_msg', timestamp: minAgo(5), payload: { type: 'context_compacted' } }
  ]);
  const cxAutoRecall = runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', { session_id: cxAutoSid, transcript_path: cxAutoTr.file, cwd: cxAutoWs, source: 'compact' }, { MEMORIX_DATA_DIR: cxAutoDb });
  assert.match(cxAutoRecall.hookSpecificOutput?.additionalContext || '', /Debug TLS pinning failure/, 'Codex auto-compact without PreCompact must save recovery checkpoint');

  // Pre-compact turn with old.mjs, then compact, then new edit to old.mjs within 45s BEFORE tool call is in transcript
  const cxPostSid = `cx-post-reset-${Date.now()}`;
  const cxPostTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(10), payload: { type: 'user_message', text: 'Old task before compact' } },
    { type: 'response_item', timestamp: minAgo(9), payload: { type: 'custom_tool_call', call_id: 'c1', name: 'apply_patch', input: '*** Update File: old.mjs\n' } },
    { type: 'event_msg', timestamp: minAgo(8), payload: { type: 'agent_message', message: 'Old pre-compact assistant note that must not bleed.' } }
  ]);
  runHook('templates/hooks/codex/memorix-gate.mjs', 'post', { session_id: cxPostSid, transcript_path: cxPostTr.file, cwd: cxAutoWs, tool_name: 'apply_patch', tool_input: { path: path.join(cxAutoWs, 'old.mjs') } }, { MEMORIX_DATA_DIR: cxAutoDb });
  fs.appendFileSync(cxPostTr.file, [
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(2), payload: { type: 'context_compacted' } }),
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(1), payload: { type: 'user_message', text: 'Fresh post-compact task' } })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/codex/memorix-gate.mjs', 'post', { session_id: cxPostSid, transcript_path: cxPostTr.file, cwd: cxAutoWs, tool_name: 'apply_patch', tool_input: { path: path.join(cxAutoWs, 'old.mjs') } }, { MEMORIX_DATA_DIR: cxAutoDb });
  const cxPostAfter = await recallProjectMemories({ cwd: cxAutoWs, reason: 'post-compact', sessionId: cxPostSid, agent: 'codex', dataDir: cxAutoDb });
  assert.match(cxPostAfter.text, /Fresh post-compact task/);
  assert.doesNotMatch(cxPostAfter.text, /Old pre-compact assistant note/, 'Codex handlePost after compact must NOT fall back across lastCompactIdx');

  // Finding #9 + Round 4 #1 & #2: OMP ast_edit, multiedit edits/files arrays, Stored observation #N / JSON extraction, and ignoring search read tool
  const ompRegTs = stripOmpGateTs(fs.readFileSync(path.join(ROOT, 'templates/hooks/omp/memorix-gate.ts'), 'utf8'));
  const ompRegDir = fs.mkdtempSync(path.join(TMP_ROOT, 'omp-rg3-'));
  fs.mkdirSync(path.join(ompRegDir, 'extensions'), { recursive: true });
  fs.mkdirSync(path.join(ompRegDir, 'agent', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(ompRegDir, 'agent', 'hooks', 'memorix-recall.mjs'), fs.readFileSync(path.join(ROOT, 'templates/hooks/common/memorix-recall.mjs'), 'utf8'));
  const ompRegFile = path.join(ompRegDir, 'extensions', 'memorix-gate.mjs');
  fs.writeFileSync(ompRegFile, ompRegTs);
  const { default: ompRg3 } = await import(pathToFileURL(ompRegFile).href);
  const ompH3 = {};
  ompRg3({ on: (ev, fn) => { ompH3[ev] = fn; } });
  const prevOmpData = {
    enabled: process.env.MEMORIX_GATE_ENABLED,
    ro: process.env.REVIEW_GATE_READONLY,
    autoRecall: process.env.MEMORIX_AUTO_RECALL,
    data: process.env.MEMORIX_DATA_DIR
  };
  delete process.env.MEMORIX_GATE_ENABLED;
  delete process.env.REVIEW_GATE_READONLY;
  delete process.env.MEMORIX_AUTO_RECALL;
  process.env.MEMORIX_DATA_DIR = dataDir;
  try {
    await ompH3.before_agent_start({ prompt: 'Refactor OMP AST modules' }, { cwd: wsDir });
    await ompH3.tool_result({ toolName: 'memorix_search', content: '[obs:13] {"sessionId":"sess-memorix-other-22"}' }, { cwd: wsDir });
    await ompH3.tool_result({ toolName: 'memorix_store', content: '[OK] Stored observation #15 "Keep idempotency"' }, { cwd: wsDir });
    await ompH3.tool_result({ toolName: 'memorix_session_start', content: '{"sessionId":"sess-memorix-internal-99"}' }, { cwd: wsDir });
    ompH3.tool_call({ toolName: 'ast_edit', input: { file_path: 'src/ast.ts' } }, { cwd: wsDir });
    ompH3.tool_call({ toolName: 'multiedit', input: { edits: [{ filePath: 'src/m1.ts' }, { path: 'src/m2.ts' }] } }, { cwd: wsDir });
    await ompH3.session_before_compact({}, { cwd: wsDir });
    const ompSessCps = fs.readdirSync(path.join(dataDir, '.compaction-checkpoints'))
      .filter((f) => f.startsWith('sess-') && f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(dataDir, '.compaction-checkpoints', f), 'utf8')))
      .filter((rec) => rec.agent === 'omp' && rec.task === 'Refactor OMP AST modules');
    assert.equal(ompSessCps.length > 0, true);
    assert.ok(ompSessCps.some((rec) => Array.isArray(rec.savedObsIds) && rec.savedObsIds.includes(15)), 'OMP checkpoint savedObsIds must contain #15 independently of memorix_session_start');
    ompH3.session_compact();
    const ompResumed = await ompH3.before_agent_start({ prompt: 'tiep tuc' }, { cwd: wsDir });
    assert.match(ompResumed?.message?.content || '', /src\/ast\.ts/);
    assert.match(ompResumed?.message?.content || '', /src\/m1\.ts/);
    assert.match(ompResumed?.message?.content || '', /src\/m2\.ts/);
    assert.match(ompResumed?.message?.content || '', /Refactor OMP AST modules/);
    assert.match(ompResumed?.message?.content || '', /obs:15/, 'OMP tool_result must extract Stored observation #15');
    assert.match(ompResumed?.message?.content || '', /obs:11/, 'OMP tool_result must extract JSON memorixSessionId for obs:11');
    assert.doesNotMatch(ompResumed?.message?.content || '', /obs:13/, 'OMP search read tool must not leak obs:13');
  } finally {
    if (prevOmpData.enabled === undefined) delete process.env.MEMORIX_GATE_ENABLED;
    else process.env.MEMORIX_GATE_ENABLED = prevOmpData.enabled;
    if (prevOmpData.ro === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevOmpData.ro;
    if (prevOmpData.autoRecall === undefined) delete process.env.MEMORIX_AUTO_RECALL;
    else process.env.MEMORIX_AUTO_RECALL = prevOmpData.autoRecall;
    if (prevOmpData.data === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = prevOmpData.data;
  }
});

test('review-gate shard regressions: empty sessionId isolation, memorixSessionId-only save, weak task guard, OMP flush race & empty prompt, OpenCode backward scan, Codex harness/guidance/truncate, and Agy 1-step pre-flush repeat', async () => {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-shards-reg-'));
  const dataDir = await makeTempMemorixDataDir('org/shards-reg', wsDir);

  // 1. Empty sessionId is read-only: never persist project-scoped proj-*.json, and legacy proj-* rows
  //    with a foreign named sessionId must never bleed into unnamed recall.
  const unnamedRes = await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: '',
    agent: 'claude',
    task: 'Fresh unnamed task',
    mergeExisting: false,
    dataDir
  });
  assert.equal(unnamedRes.ok, false);
  assert.equal(unnamedRes.reason, 'no-session-id');
  const cpDirShards = path.join(dataDir, '.compaction-checkpoints');
  const cpFiles = fs.existsSync(cpDirShards) ? fs.readdirSync(cpDirShards) : [];
  assert.equal(cpFiles.some((f) => f.startsWith('proj-')), false, 'empty sessionId must not write proj-*.json');
  fs.mkdirSync(cpDirShards, { recursive: true });
  const projCpPath = path.join(cpDirShards, `proj-${crypto.createHash('sha1').update(`${resolveProjectIds(wsDir, dataDir).primaryId}:claude`).digest('hex').slice(0, 16)}.json`);
  fs.writeFileSync(projCpPath, JSON.stringify({
    sessionId: 'named-sess-A',
    agent: 'claude',
    summary: '- Task: Foreign named task',
    savedObsIds: [88],
    memorixSessionId: 'mem-named-88',
    sessionStartedAt: '2026-01-01T00:00:00.000Z',
    capturedAt: new Date().toISOString()
  }), 'utf8');
  const afterMismatchRes = await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: '',
    agent: 'claude',
    task: 'Clean unnamed merge task',
    mergeExisting: true,
    dataDir
  });
  assert.equal(afterMismatchRes.ok, false);
  const afterMismatchRec = JSON.parse(fs.readFileSync(projCpPath, 'utf8'));
  assert.deepEqual(afterMismatchRec.savedObsIds, [88], 'read-only unnamed save must not overwrite legacy proj file');
  assert.equal(afterMismatchRec.memorixSessionId, 'mem-named-88');
  const unnamedNoBleedRecall = await recallProjectMemories({ cwd: wsDir, reason: 'post-compact', agent: 'claude', dataDir });
  assert.doesNotMatch(unnamedNoBleedRecall.text || '', /Foreign named task|obs:88/, 'unnamed recall must not read a proj file with a foreign named sessionId');

  // 2. memorixSessionId-only save succeeds and weak "continue"/"ok" never overwrites real task
  const memOnly = await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-mem-only',
    agent: 'claude',
    memorixSessionId: 'mem-sess-only-1',
    dataDir
  });
  assert.equal(memOnly.ok, true);
  assert.match(memOnly.summary, /mem-sess-only-1/);
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-task-keep',
    agent: 'codex',
    task: 'Implement OAuth PKCE flow',
    editedFiles: [path.join(wsDir, 'auth.ts')],
    dataDir
  });
  const afterWeak = await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'sess-task-keep',
    agent: 'codex',
    task: 'continue',
    mergeExisting: false,
    preserveTask: true,
    editedFiles: [path.join(wsDir, 'fresh.ts')],
    dataDir
  });
  assert.equal(afterWeak.ok, true);
  assert.match(afterWeak.summary, /Implement OAuth PKCE flow/);
  assert.doesNotMatch(afterWeak.summary, /\bauth\.ts\b/);
  assert.match(afterWeak.summary, /fresh\.ts/);

  // 3. OMP cold-start flushCheckpoint (BEFORE recallModCached is resolved) survives immediate session_start(), and whitespace post-compact prompt falls back to lastTask
  const ompRegTs = stripOmpGateTs(fs.readFileSync(path.join(ROOT, 'templates/hooks/omp/memorix-gate.ts'), 'utf8'));
  const ompRegDir = fs.mkdtempSync(path.join(TMP_ROOT, 'omp-shards-'));
  fs.mkdirSync(path.join(ompRegDir, 'extensions'), { recursive: true });
  fs.mkdirSync(path.join(ompRegDir, 'agent', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(ompRegDir, 'agent', 'hooks', 'memorix-recall.mjs'), fs.readFileSync(path.join(ROOT, 'templates/hooks/common/memorix-recall.mjs'), 'utf8'));
  const ompFile = path.join(ompRegDir, 'extensions', 'memorix-gate.mjs');
  fs.writeFileSync(ompFile, ompRegTs);
  const { default: ompInit } = await import(`${pathToFileURL(ompFile).href}?v=shard`);
  const prevData = {
    enabled: process.env.MEMORIX_GATE_ENABLED,
    ro: process.env.REVIEW_GATE_READONLY,
    autoRecall: process.env.MEMORIX_AUTO_RECALL,
    data: process.env.MEMORIX_DATA_DIR
  };
  delete process.env.MEMORIX_GATE_ENABLED;
  delete process.env.REVIEW_GATE_READONLY;
  delete process.env.MEMORIX_AUTO_RECALL;
  process.env.MEMORIX_DATA_DIR = dataDir;
  try {
    const ompH = {};
    ompInit({ on: (ev, fn) => { ompH[ev] = fn; } });
    // True cold-start: fire tool_call while initial void loadRecallMod() is still in flight, then immediately reset via session_start()
    ompH.tool_call({ toolName: 'edit', input: { path: 'src/cold-race.ts' } }, { cwd: wsDir });
    ompH.session_start({}, { cwd: wsDir });
    let hasColdCheckpoint = false;
    const coldDeadline = Date.now() + 2000;
    while (Date.now() < coldDeadline) {
      const ompCpFiles = fs.readdirSync(path.join(dataDir, '.compaction-checkpoints')).filter((f) => f.startsWith('sess-') && f.endsWith('.json'));
      hasColdCheckpoint = ompCpFiles.some((f) => {
        try {
          const rec = JSON.parse(fs.readFileSync(path.join(dataDir, '.compaction-checkpoints', f), 'utf8'));
          return rec.agent === 'omp' && Array.isArray(rec.editedFiles) && rec.editedFiles.some((p) => p.includes('src/cold-race.ts'));
        } catch {
          return false;
        }
      });
      if (hasColdCheckpoint) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(hasColdCheckpoint, true, 'OMP cold-start flushCheckpoint must snapshot state synchronously before await loadRecallMod() and session_start()');
    await ompH.before_agent_start({ prompt: 'Fix Redis pool timeout' }, { cwd: wsDir });
    ompH.session_compact({}, { cwd: wsDir });
    const blankResumed = await ompH.before_agent_start({ prompt: '   ' }, { cwd: wsDir });
    assert.match(blankResumed?.message?.content || '', /obs:102/, 'Empty post-compact OMP prompt must fall back to lastTask for recall');

    // 4. OpenCode compaction scans backward across "continue" & trailing whitespace message to real task, and blank post-compact prompt uses meta.task
    const ocDir = fs.mkdtempSync(path.join(TMP_ROOT, 'oc-shards-'));
    fs.mkdirSync(path.join(ocDir, 'node_modules/@opencode/plugin'), { recursive: true });
    fs.mkdirSync(path.join(ocDir, 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(ocDir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(ocDir, 'node_modules/@opencode/plugin/package.json'), '{"name":"@opencode/plugin","type":"module","main":"index.js"}');
    fs.writeFileSync(path.join(ocDir, 'node_modules/@opencode/plugin/index.js'), 'export const Plugin = { define: (p) => p };');
    fs.writeFileSync(path.join(ocDir, 'hooks', 'memorix-recall.mjs'), fs.readFileSync(path.join(ROOT, 'templates/hooks/common/memorix-recall.mjs'), 'utf8'));
    const ocFile = path.join(ocDir, 'plugins', 'memorix-gate.mjs');
    fs.writeFileSync(ocFile, fs.readFileSync(path.join(ROOT, 'templates/hooks/opencode/memorix-gate.js'), 'utf8'));
    const { default: ocPlugin } = await import(`${pathToFileURL(ocFile).href}?v=shard`);
    const ocHooks = {};
    await ocPlugin.setup({
      location: { directory: wsDir },
      tui: { showToast: async () => {} },
      session: { hook: (name, fn) => { ocHooks[name] = fn; }, synthetic: async () => {} },
      tool: { hook: () => {} }
    });
    const ocSid = `oc-backscan-${Date.now()}`;
    await ocHooks.compaction({
      sessionID: ocSid,
      messages: [
        { role: 'user', content: 'Fix Redis pool timeout' },
        { role: 'user', content: 'continue' },
        { role: 'user', content: '   ' }
      ],
      system: []
    });
    const ocRec = await recallProjectMemories({ cwd: wsDir, prompt: 'continue', reason: 'post-compact', sessionId: ocSid, agent: 'opencode', dataDir });
    assert.match(ocRec.text, /Fix Redis pool timeout/);
    assert.doesNotMatch(ocRec.text, /- Task: continue\b/);

    // Unmasked blank post-compact OpenCode context test: warm meta.task first, compact, then send ONLY whitespace message
    const ocBlankSid = `oc-blank-${Date.now()}`;
    await ocHooks.context({
      sessionID: ocBlankSid,
      messages: [{ id: 'm1', role: 'user', content: 'Fix Redis pool timeout' }],
      system: []
    });
    await ocHooks.compaction({ sessionID: ocBlankSid, messages: [{ role: 'user', content: '   ' }], system: [] });
    const ocBlankSys = [];
    await ocHooks.context({
      sessionID: ocBlankSid,
      messages: [{ id: 'm2', role: 'user', content: '   ' }],
      system: ocBlankSys
    });
    assert.equal(ocBlankSys.length, 1);
    assert.match(ocBlankSys[0].text, /obs:102/, 'OpenCode blank post-compact prompt must fall back to meta.task');
  } finally {
    if (prevData.enabled === undefined) delete process.env.MEMORIX_GATE_ENABLED;
    else process.env.MEMORIX_GATE_ENABLED = prevData.enabled;
    if (prevData.ro === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevData.ro;
    if (prevData.autoRecall === undefined) delete process.env.MEMORIX_AUTO_RECALL;
    else process.env.MEMORIX_AUTO_RECALL = prevData.autoRecall;
    if (prevData.data === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = prevData.data;
  }

  // 4b. Claude UserPromptSubmit:/compact <guidance> -> PreCompact preserves guidance -> SessionStart(compact) recalls with guidance
  const clGuidSid = `cl-guid-${Date.now()}`;
  const clGuidTr = makeTranscript([
    { type: 'user', timestamp: minAgo(10), message: { role: 'user', content: 'hi' } },
    { type: 'assistant', timestamp: minAgo(9), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: path.join(wsDir, 'src/auth.mjs') } }] } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: clGuidSid, transcript_path: clGuidTr.file, cwd: wsDir, prompt: '/compact focus on JWT RS256 rotation'
  }, { MEMORIX_DATA_DIR: dataDir });
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: clGuidSid, transcript_path: clGuidTr.file, cwd: wsDir, trigger: 'manual'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(clGuidTr.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'cl-guid-cb1', timestamp: minAgo(1) }) + '\n', 'utf8');
  const clGuidCompact = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: clGuidSid, transcript_path: clGuidTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(clGuidCompact.hookSpecificOutput?.additionalContext || '', /focus on JWT RS256 rotation/);
  assert.match(clGuidCompact.hookSpecificOutput?.additionalContext || '', /obs:101/);

  // 4c. Claude microcompact_boundary without PreCompact must still persist recovery checkpoint
  const clMicroSid = `cl-micro-${Date.now()}`;
  const clMicroTr = makeTranscript([
    { type: 'user', timestamp: minAgo(12), message: { role: 'user', content: 'Refactor JWT signer module' } },
    { type: 'assistant', timestamp: minAgo(11), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tm1', name: 'Edit', input: { file_path: path.join(wsDir, 'src/auth.mjs') } }] } },
    { type: 'system', subtype: 'microcompact_boundary', uuid: 'cl-mc1', timestamp: minAgo(2) }
  ]);
  const clMicroStart = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: clMicroSid, transcript_path: clMicroTr.file, cwd: wsDir, prompt: '<SYSTEM_MESSAGE>resume</SYSTEM_MESSAGE>'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(clMicroStart.hookSpecificOutput?.additionalContext || '', /Refactor JWT signer module/);
  assert.match(clMicroStart.hookSpecificOutput?.additionalContext || '', /src\/auth\.mjs/);

  // 5. Codex harness block filtering + /compact <guidance> + isTruncatedCompact with IDENTICAL marker fingerprint when steps grew past prior idx
  const cxSid = `cx-shard-${Date.now()}`;
  const cxTr = makeTranscript([
    { type: 'response_item', timestamp: minAgo(12), payload: { type: 'message', role: 'user', content: '<environment_context><cwd>repo</cwd></environment_context>' } },
    { type: 'response_item', timestamp: minAgo(11), payload: { type: 'message', role: 'user', content: '' } },
    { type: 'event_msg', timestamp: minAgo(10), payload: { type: 'user_message', text: '<task-notification><status>completed</status></task-notification>' } }
  ]);
  runHook('templates/hooks/codex/memorix-gate.mjs', 'start', {
    session_id: cxSid, transcript_path: cxTr.file, cwd: wsDir, prompt: '/compact focus on JWT RS256 rotation'
  }, { MEMORIX_DATA_DIR: dataDir });
  const sameMarker = { type: 'event_msg', payload: { type: 'context_compacted' } };
  fs.appendFileSync(cxTr.file, [
    JSON.stringify(sameMarker),
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(7), payload: { type: 'user_message', text: 'step1' } }),
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(6), payload: { type: 'user_message', text: 'step2' } }),
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(5), payload: { type: 'user_message', text: 'step3' } })
  ].join('\n') + '\n', 'utf8');
  const cxFirstCompact = runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', {
    session_id: cxSid, transcript_path: cxTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(cxFirstCompact.hookSpecificOutput?.additionalContext || '', /focus on JWT RS256 rotation/);
  assert.match(cxFirstCompact.hookSpecificOutput?.additionalContext || '', /obs:101/);
  // Simulate transcript rewrite moving IDENTICAL compact_boundary from idx=3 to idx=1 while later steps keep length >= 7
  fs.writeFileSync(cxTr.file, [
    { type: 'event_msg', timestamp: minAgo(4), payload: { type: 'user_message', text: 'after rewrite start' } },
    sameMarker,
    { type: 'event_msg', timestamp: minAgo(2), payload: { type: 'user_message', text: 's1' } },
    { type: 'event_msg', timestamp: minAgo(2), payload: { type: 'user_message', text: 's2' } },
    { type: 'event_msg', timestamp: minAgo(2), payload: { type: 'user_message', text: 's3' } },
    { type: 'event_msg', timestamp: minAgo(2), payload: { type: 'user_message', text: 's4' } },
    { type: 'event_msg', timestamp: minAgo(1), payload: { type: 'user_message', text: 's5' } },
    { type: 'event_msg', timestamp: minAgo(1), payload: { type: 'user_message', text: 's6' } }
  ].map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
  const cxSecondCompact = runHook('templates/hooks/codex/memorix-gate.mjs', 'start', {
    session_id: cxSid, transcript_path: cxTr.file, cwd: wsDir, prompt: 'continue checking jwt'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(cxSecondCompact.hookSpecificOutput?.additionalContext || '', /post-compact/, 'Identical compact marker moved earlier in rewritten transcript must still trigger isTruncatedCompact');

  // 7. Round 5 review findings:
  // (a) Framework names (Next.js/Midscene.js/Node.js) + bare common basename (settings.json) must NOT turn on hasSessionFiles=true
  // Use strong=1 ("Redis") + narrative hits ("pipeline abort") so explicitPromptMatch(strong>=2) cannot mask broken framework filtering.
  const fwPost = await recallProjectMemories({
    cwd: wsDir,
    prompt: 'Using Next.js and Midscene.js with settings.json to debug Redis pipeline abort',
    reason: 'post-compact',
    sessionId: `sess-fw-${Date.now()}`,
    agent: 'claude',
    dataDir
  });
  assert.match(fwPost.text, /obs:102/, 'Framework names & bare settings.json must not trigger hasSessionFiles and drop keyword matches');

  // (f) Round 6 findings: fallbackTask must NOT masquerade as explicit prompt to bypass hasSessionFiles,
  // AND /compact <guidance> on a session with an existing real snap.task must survive PreCompact & checkpoint-recovery.
  const fbWs = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-fb-scope-'));
  const fbDb = await makeTempMemorixDataDir('org/fb-scope', fbWs);
  await saveCompactionCheckpoint({
    cwd: fbWs,
    sessionId: 'sess-fb-scope',
    agent: 'claude',
    task: 'Use JWT RS256 rotation in billing gateway',
    editedFiles: [path.join(fbWs, 'packages/billing/checkout.ts')],
    dataDir: fbDb
  });
  // Without explicit user prompt (fallbackTask only), stale obs:101 ("src/auth.mjs") matching >=2 words of old task MUST NOT bypass hasSessionFiles
  const fbOnlyRes = await recallProjectMemories({
    cwd: fbWs,
    prompt: '',
    fallbackTask: 'Use JWT RS256 rotation in billing gateway',
    reason: 'post-compact',
    sessionId: 'sess-fb-scope',
    agent: 'claude',
    dataDir: fbDb
  });
  assert.equal(fbOnlyRes.ok, true);
  assert.doesNotMatch(fbOnlyRes.text, /obs:101/, 'fallbackTask must not enable explicitPromptMatch and bypass hasSessionFiles');

  // Session with real existing task + /compact <guidance> -> PreCompact -> SessionStart(compact) must keep guidance AND recall obs:101
  const clRealGuidSid = `cl-real-guid-${Date.now()}`;
  const clRealGuidTr = makeTranscript([
    { type: 'user', timestamp: minAgo(10), message: { role: 'user', content: 'Refactor checkout webhook validation' } },
    { type: 'assistant', timestamp: minAgo(9), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'trg1', name: 'Edit', input: { file_path: path.join(fbWs, 'packages/billing/checkout.ts') } }] } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: clRealGuidSid, transcript_path: clRealGuidTr.file, cwd: fbWs, prompt: '/compact focus on JWT RS256 rotation'
  }, { MEMORIX_DATA_DIR: fbDb });
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: clRealGuidSid, transcript_path: clRealGuidTr.file, cwd: fbWs, trigger: 'manual'
  }, { MEMORIX_DATA_DIR: fbDb });
  fs.appendFileSync(clRealGuidTr.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'cl-real-cb1', timestamp: minAgo(1) }) + '\n', 'utf8');
  const clRealCompact = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: clRealGuidSid, transcript_path: clRealGuidTr.file, cwd: fbWs, source: 'compact', prompt: ''
  }, { MEMORIX_DATA_DIR: fbDb });
  assert.match(clRealCompact.hookSpecificOutput?.additionalContext || '', /focus on JWT RS256 rotation/, 'compactGuidance must survive PreCompact & checkpoint-recovery when snap.task is non-empty');
  assert.match(clRealCompact.hookSpecificOutput?.additionalContext || '', /Refactor checkout webhook validation/);
  assert.match(clRealCompact.hookSpecificOutput?.additionalContext || '', /obs:101/, 'compactGuidance must activate explicitPromptMatch even when hasSessionFiles=true');

  // Switching to a brand-new task B in the same session must clear stale compactGuidance on next compact
  fs.appendFileSync(clRealGuidTr.file, [
    JSON.stringify({ type: 'user', timestamp: minAgo(0.5), message: { role: 'user', content: 'Build analytics funnel chart components' } }),
    JSON.stringify({ type: 'assistant', timestamp: minAgo(0.4), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'trg2', name: 'Edit', input: { file_path: path.join(fbWs, 'packages/analytics/chart.ts') } }] } })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: clRealGuidSid, transcript_path: clRealGuidTr.file, cwd: fbWs, trigger: 'auto'
  }, { MEMORIX_DATA_DIR: fbDb });
  fs.appendFileSync(clRealGuidTr.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'cl-real-cb2', timestamp: new Date().toISOString() }) + '\n', 'utf8');
  const clTaskBSwitch = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: clRealGuidSid, transcript_path: clRealGuidTr.file, cwd: fbWs, source: 'compact', prompt: ''
  }, { MEMORIX_DATA_DIR: fbDb });
  assert.match(clTaskBSwitch.hookSpecificOutput?.additionalContext || '', /Build analytics funnel chart components/);
  assert.doesNotMatch(clTaskBSwitch.hookSpecificOutput?.additionalContext || '', /focus on JWT RS256 rotation/, 'Stale compactGuidance must NOT stick after switching to new task B');
  assert.doesNotMatch(clTaskBSwitch.hookSpecificOutput?.additionalContext || '', /obs:101/);

  // (g) End-to-end OMP + OpenCode hook check: post-compact with editedFiles + NEW explicit prompt != priorTask must enable explicitPromptMatch
  const prevE2eEnv = {
    enabled: process.env.MEMORIX_GATE_ENABLED,
    ro: process.env.REVIEW_GATE_READONLY,
    autoRecall: process.env.MEMORIX_AUTO_RECALL,
    data: process.env.MEMORIX_DATA_DIR
  };
  delete process.env.MEMORIX_GATE_ENABLED;
  delete process.env.REVIEW_GATE_READONLY;
  delete process.env.MEMORIX_AUTO_RECALL;
  process.env.MEMORIX_DATA_DIR = fbDb;
  try {
    const ompE2eTs = stripOmpGateTs(fs.readFileSync(path.join(ROOT, 'templates/hooks/omp/memorix-gate.ts'), 'utf8'));
    const ompE2eDir = fs.mkdtempSync(path.join(TMP_ROOT, 'omp-e2e-7g-'));
    fs.mkdirSync(path.join(ompE2eDir, 'extensions'), { recursive: true });
    fs.mkdirSync(path.join(ompE2eDir, 'agent', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(ompE2eDir, 'agent', 'hooks', 'memorix-recall.mjs'), fs.readFileSync(path.join(ROOT, 'templates/hooks/common/memorix-recall.mjs'), 'utf8'));
    const ompE2eFile = path.join(ompE2eDir, 'extensions', 'memorix-gate.mjs');
    fs.writeFileSync(ompE2eFile, ompE2eTs);
    const { default: ompE2eInit } = await import(`${pathToFileURL(ompE2eFile).href}?v=e2e7g`);
    const ompE2eH = {};
    ompE2eInit({ on: (ev, fn) => { ompE2eH[ev] = fn; } });
    await ompE2eH.before_agent_start({ prompt: 'Implement billing export CSV' }, { cwd: fbWs });
    ompE2eH.tool_call({ toolName: 'edit', input: { path: path.join(fbWs, 'packages/billing/export.ts') } }, { cwd: fbWs });
    await ompE2eH.session_before_compact({}, { cwd: fbWs });
    ompE2eH.session_compact({}, { cwd: fbWs });
    const ompE2eRes = await ompE2eH.before_agent_start({ prompt: 'JWT RS256 rotation' }, { cwd: fbWs });
    assert.match(ompE2eRes?.message?.content || '', /obs:101/, 'OMP hook must snapshot priorTask before overwriting lastTask so explicitPromptMatch works end-to-end');

    const ocE2eDir = fs.mkdtempSync(path.join(TMP_ROOT, 'oc-e2e-7g-'));
    fs.mkdirSync(path.join(ocE2eDir, 'node_modules/@opencode/plugin'), { recursive: true });
    fs.mkdirSync(path.join(ocE2eDir, 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(ocE2eDir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(ocE2eDir, 'node_modules/@opencode/plugin/package.json'), '{"name":"@opencode/plugin","type":"module","main":"index.js"}');
    fs.writeFileSync(path.join(ocE2eDir, 'node_modules/@opencode/plugin/index.js'), 'export const Plugin = { define: (p) => p };');
    fs.writeFileSync(path.join(ocE2eDir, 'hooks', 'memorix-recall.mjs'), fs.readFileSync(path.join(ROOT, 'templates/hooks/common/memorix-recall.mjs'), 'utf8'));
    const ocE2eFile = path.join(ocE2eDir, 'plugins', 'memorix-gate.mjs');
    fs.writeFileSync(ocE2eFile, fs.readFileSync(path.join(ROOT, 'templates/hooks/opencode/memorix-gate.js'), 'utf8'));
    const { default: ocE2ePlugin } = await import(`${pathToFileURL(ocE2eFile).href}?v=e2e7g`);
    const ocE2eH = {};
    await ocE2ePlugin.setup({
      location: { directory: fbWs },
      tui: { showToast: async () => {} },
      session: { hook: (name, fn) => { ocE2eH[name] = fn; }, synthetic: async () => {} },
      tool: { hook: (name, fn) => { ocE2eH[name] = fn; } }
    });
    const ocE2eSid = `oc-e2e-7g-${Date.now()}`;
    await ocE2eH.context({ sessionID: ocE2eSid, messages: [{ id: 'm1', role: 'user', content: 'Implement billing export CSV' }], system: [] });
    await ocE2eH['execute.after']({ sessionID: ocE2eSid, status: 'completed', tool: 'edit', input: { filePath: path.join(fbWs, 'packages/billing/export.ts') } });
    await ocE2eH.compaction({ sessionID: ocE2eSid, messages: [], system: [] });
    const ocE2eSys = [];
    await ocE2eH.context({ sessionID: ocE2eSid, messages: [{ id: 'm2', role: 'user', content: 'JWT RS256 rotation' }], system: ocE2eSys });
    assert.equal(ocE2eSys.length, 1);
    assert.match(ocE2eSys[0].text, /obs:101/, 'OpenCode hook must snapshot priorTask before overwriting meta.task so explicitPromptMatch works end-to-end');
  } finally {
    if (prevE2eEnv.enabled === undefined) delete process.env.MEMORIX_GATE_ENABLED;
    else process.env.MEMORIX_GATE_ENABLED = prevE2eEnv.enabled;
    if (prevE2eEnv.ro === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevE2eEnv.ro;
    if (prevE2eEnv.autoRecall === undefined) delete process.env.MEMORIX_AUTO_RECALL;
    else process.env.MEMORIX_AUTO_RECALL = prevE2eEnv.autoRecall;
    if (prevE2eEnv.data === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = prevE2eEnv.data;
  }

  // (h) Antigravity stale wrapped payloadPrompt after auto-compact must inject post-compact checkout.ts context WITHOUT bypassing hasSessionFiles or scanning <ADDITIONAL_METADATA>
  const agyStaleSid = `agy-stale-wrap-${Date.now()}`;
  const agyStaleTr = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>Use JWT RS256 rotation in billing</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { TargetFile: path.join(fbWs, 'packages/billing/checkout.ts') } }] },
    { type: 'GENERIC', content: 'ok' },
    { type: 'CHECKPOINT', step_index: 3 }
  ]);
  const agyStaleRes = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: agyStaleSid,
    transcriptPath: agyStaleTr.file,
    cwd: fbWs,
    prompt: '<USER_REQUEST>Use JWT RS256 rotation in billing</USER_REQUEST>\n<ADDITIONAL_METADATA>{"openFile":"src/auth.mjs"}</ADDITIONAL_METADATA>'
  }, { MEMORIX_DATA_DIR: fbDb });
  const agyStaleText = agyStaleRes.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(agyStaleText, /post-compact/, 'Antigravity stale wrapped resume must still emit post-compact recall');
  assert.match(agyStaleText, /packages\/billing\/checkout\.ts/, 'Antigravity stale wrapped resume must recover checkout.ts checkpoint');
  assert.doesNotMatch(agyStaleText, /obs:101/, 'Stale pre-compact payloadPrompt with wrapper must NOT bypass hasSessionFiles');

  // (i) Trivial start ("hi") -> /compact focus on JWT -> switch to Task B must NOT inherit prior compactGuidance (!priorBaseTask guard)
  const trivGuidSid = `cl-triv-guid-${Date.now()}`;
  const trivGuidTr = makeTranscript([
    { type: 'user', timestamp: minAgo(15), message: { role: 'user', content: 'hi' } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: trivGuidSid, transcript_path: trivGuidTr.file, cwd: fbWs, prompt: '/compact focus on JWT RS256 rotation'
  }, { MEMORIX_DATA_DIR: fbDb });
  fs.appendFileSync(trivGuidTr.file, [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'triv-cb1', timestamp: minAgo(10) }),
    JSON.stringify({ type: 'user', timestamp: minAgo(5), message: { role: 'user', content: 'Build analytics funnel chart components' } }),
    JSON.stringify({ type: 'assistant', timestamp: minAgo(4), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'triv-e1', name: 'Edit', input: { file_path: path.join(fbWs, 'packages/analytics/chart.ts') } }] } })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: trivGuidSid, transcript_path: trivGuidTr.file, cwd: fbWs, trigger: 'auto'
  }, { MEMORIX_DATA_DIR: fbDb });
  fs.appendFileSync(trivGuidTr.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'triv-cb2', timestamp: minAgo(1) }) + '\n', 'utf8');
  const trivTaskBSwitch = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: trivGuidSid, transcript_path: trivGuidTr.file, cwd: fbWs, source: 'compact', prompt: ''
  }, { MEMORIX_DATA_DIR: fbDb });
  assert.match(trivTaskBSwitch.hookSpecificOutput?.additionalContext || '', /Build analytics funnel chart components/);
  assert.doesNotMatch(trivTaskBSwitch.hookSpecificOutput?.additionalContext || '', /focus on JWT RS256 rotation/, 'Stale compactGuidance from trivial session must NOT leak into new Task B');
  assert.doesNotMatch(trivTaskBSwitch.hookSpecificOutput?.additionalContext || '', /obs:101/);

  // (j) Post-compact "tiếp tục" + memorix_store (MEMORIX_REF_RE) BEFORE new task/edit must preserve pre-compact editedFiles (mergeExisting:true)
  const contRefSid = `cl-cont-ref-${Date.now()}`;
  const contRefTr = makeTranscript([
    { type: 'user', timestamp: minAgo(15), message: { role: 'user', content: 'Fix checkout retry logic' } },
    { type: 'assistant', timestamp: minAgo(14), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'ce1', name: 'Edit', input: { file_path: path.join(fbWs, 'packages/billing/retry.ts') } }] } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: contRefSid, transcript_path: contRefTr.file, cwd: fbWs, trigger: 'manual'
  }, { MEMORIX_DATA_DIR: fbDb });
  fs.appendFileSync(contRefTr.file, [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'cont-cb1', timestamp: minAgo(3) }),
    JSON.stringify({ type: 'user', timestamp: minAgo(2), message: { role: 'user', content: 'tiếp tục' } }),
    JSON.stringify({ type: 'assistant', timestamp: minAgo(1), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'cs1', name: 'mcp__memorix__memorix_store', input: {} }] } }),
    JSON.stringify({ type: 'user', timestamp: minAgo(1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'cs1', content: '[OK] Stored observation [obs:102]' }] } })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/claude/memorix-gate.mjs', 'post', {
    session_id: contRefSid, transcript_path: contRefTr.file, cwd: fbWs, tool_name: 'mcp__memorix__memorix_store', tool_response: '[OK] Stored observation [obs:102]'
  }, { MEMORIX_DATA_DIR: fbDb });
  const contRefRec = await recallProjectMemories({ cwd: fbWs, prompt: 'continue', reason: 'post-compact', sessionId: contRefSid, agent: 'claude', dataDir: fbDb });
  assert.match(contRefRec.text, /packages\/billing\/retry\.ts/, 'memorix_store during "tiếp tục" after compact must preserve pre-compact editedFiles');
  assert.match(contRefRec.text, /obs:102/);

  // (k) Task A -> compact #1 -> Task B -> microcompact_boundary (Claude without PreCompact) must NOT leak Task A files into Task B checkpoint
  const microSwitchSid = `cl-micro-switch-${Date.now()}`;
  const microSwitchTr = makeTranscript([
    { type: 'user', timestamp: minAgo(20), message: { role: 'user', content: 'Task A auth refactor' } },
    { type: 'assistant', timestamp: minAgo(19), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'ma1', name: 'Edit', input: { file_path: path.join(fbWs, 'src/task-a-only.ts') } }] } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: microSwitchSid, transcript_path: microSwitchTr.file, cwd: fbWs, trigger: 'manual'
  }, { MEMORIX_DATA_DIR: fbDb });
  fs.appendFileSync(microSwitchTr.file, [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'ms-cb1', timestamp: minAgo(10) }),
    JSON.stringify({ type: 'user', timestamp: minAgo(8), message: { role: 'user', content: 'Task B checkout widget' } }),
    JSON.stringify({ type: 'assistant', timestamp: minAgo(7), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'mb1', name: 'Edit', input: { file_path: path.join(fbWs, 'src/task-b-widget.ts') } }] } }),
    JSON.stringify({ type: 'system', subtype: 'microcompact_boundary', uuid: 'ms-mc2', timestamp: minAgo(1) })
  ].join('\n') + '\n', 'utf8');
  const microSwitchRes = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: microSwitchSid, transcript_path: microSwitchTr.file, cwd: fbWs, prompt: '<SYSTEM_MESSAGE>resume</SYSTEM_MESSAGE>'
  }, { MEMORIX_DATA_DIR: fbDb });
  const microSwitchText = microSwitchRes.hookSpecificOutput?.additionalContext || '';
  assert.match(microSwitchText, /Task B checkout widget/);
  assert.match(microSwitchText, /src\/task-b-widget\.ts/);
  assert.doesNotMatch(microSwitchText, /src\/task-a-only\.ts/, 'microcompact_boundary for Task B must NOT leak Task A editedFiles');

  // (b) Quoted issue #12 inside memorix_store title must NOT pollute savedObsIds
  const refs = extractMemorixRefsFromText('[OK] Stored observation #420: "Fix issue #12 in billing"', 'mcp__memorix__memorix_store');
  assert.deepEqual(refs.obsIds, [420]);

  // (c) Named session checkpoint must NOT leak to unnamed recallProjectMemories({ sessionId: '' })
  const leakWs = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-unnamed-iso-'));
  const leakDb = await makeTempMemorixDataDir('org/unnamed-iso', leakWs);
  await saveCompactionCheckpoint({
    cwd: leakWs,
    sessionId: 'strict-named-only',
    agent: 'codex',
    task: 'Secret named session task',
    editedFiles: [path.join(leakWs, 'secret.ts')],
    savedObsIds: [101],
    dataDir: leakDb
  });
  const unnamedRecall = await recallProjectMemories({
    cwd: leakWs,
    prompt: 'hi',
    reason: 'post-compact',
    sessionId: '',
    agent: 'codex',
    dataDir: leakDb
  });
  assert.equal(unnamedRecall.ok, false);
  assert.equal(unnamedRecall.reason, 'empty');

  // (d) Long >12-word task + checkpoint.editedFiles must still find older (>24 rows) file-matched observation via FTS
  const { DatabaseSync } = await import('node:sqlite');
  const fileFtsDb = new DatabaseSync(path.join(leakDb, 'memorix.db'));
  fileFtsDb.prepare(`
    INSERT INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, attachments, createdAt, projectId, status, source, visibility)
    VALUES (?, ?, ?, ?, ?, '', ?, '', '', ?, ?, 'active', 'agent', 'project')
  `).run(301, 'billing', 'gotcha', 'Ledger rounding guard', 'Use decimal cents.', '["packages/billing/invoice-ledger.ts"]', daysAgo(10), 'org/unnamed-iso');
  for (let i = 0; i < 28; i++) {
    fileFtsDb.prepare(`
      INSERT INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, attachments, createdAt, projectId, status, source, visibility)
      VALUES (?, ?, ?, ?, ?, '', '[]', '', '', ?, ?, 'active', 'agent', 'project')
    `).run(400 + i, 'misc', 'what-changed', `Unrelated newer item ${i}`, 'Filler text.', daysAgo(1), 'org/unnamed-iso');
  }
  fileFtsDb.close();
  await saveCompactionCheckpoint({
    cwd: leakWs,
    sessionId: 'sess-long-task-file',
    agent: 'claude',
    task: 'Investigate distributed settlement reconciliation pipeline discrepancy across multiple microservices during nightly batch jobs',
    editedFiles: [path.join(leakWs, 'packages/billing/invoice-ledger.ts')],
    dataDir: leakDb
  });
  const fileFtsRecall = await recallProjectMemories({
    cwd: leakWs,
    reason: 'post-compact',
    sessionId: 'sess-long-task-file',
    agent: 'claude',
    dataDir: leakDb
  });
  assert.match(fileFtsRecall.text, /obs:301/, 'checkpoint.editedFiles must remain searchable in FTS even when task has >10 keywords and >24 newer rows exist');

  // (e) Pre-seed pre-compact Codex checkpoint FIRST, then compact + new user turn + PostToolUse MEMORIX_REF_RE must NOT merge pre-compact files/notes into post-compact epoch
  const cxRefSid = `cx-ref-epoch-${Date.now()}`;
  const cxRefTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(15), payload: { type: 'user_message', text: 'Old pre-compact task' } },
    { type: 'response_item', timestamp: minAgo(14), payload: { type: 'custom_tool_call', call_id: 'c-old', name: 'apply_patch', input: '*** Update File: pre-old.ts\n' } },
    { type: 'event_msg', timestamp: minAgo(13), payload: { type: 'agent_message', message: 'Pre-compact assistant note must never bleed across compact.' } }
  ]);
  runHook('templates/hooks/codex/memorix-gate.mjs', 'pre-compact', {
    session_id: cxRefSid,
    transcript_path: cxRefTr.file,
    cwd: leakWs,
    trigger: 'auto'
  }, { MEMORIX_DATA_DIR: leakDb });
  fs.appendFileSync(cxRefTr.file, [
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(5), payload: { type: 'context_compacted', id: 'cb-ref' } }),
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(2), payload: { type: 'user_message', text: 'Brand new post-compact epoch task' } })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/codex/memorix-gate.mjs', 'post', {
    session_id: cxRefSid,
    transcript_path: cxRefTr.file,
    cwd: leakWs,
    tool_name: 'mcp__memorix__memorix_session_start',
    tool_response: '{"sessionId":"mem-post-epoch-1"}'
  }, { MEMORIX_DATA_DIR: leakDb });
  const cxRefRec = await recallProjectMemories({ cwd: leakWs, reason: 'post-compact', sessionId: cxRefSid, agent: 'codex', dataDir: leakDb });
  assert.match(cxRefRec.text, /Brand new post-compact epoch task/);
  assert.doesNotMatch(cxRefRec.text, /pre-old\.ts/);
  assert.doesNotMatch(cxRefRec.text, /Pre-compact assistant note must never bleed/);

  // (f2) SQLite compaction_checkpoints upsert, details_json round-trip, and session isolation (with JSON dir moved to Trash)
  const sqlWs = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-sqlite-cp-'));
  const sqlDbDir = await makeTempMemorixDataDir('org/sqlite-cp', sqlWs);
  const sqlDb = new DatabaseSync(path.join(sqlDbDir, 'memorix.db'));
  sqlDb.exec(`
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
  sqlDb.close();
  await saveCompactionCheckpoint({
    cwd: sqlWs,
    sessionId: 'sql-sess-1',
    agent: 'claude',
    reason: 'manual-compact',
    task: 'focus on JWT RS256 rotation — Checkout refactor',
    compactGuidance: 'focus on JWT RS256 rotation',
    editedFiles: [path.join(sqlWs, 'packages/billing/checkout.ts')],
    savedObsIds: [102],
    memorixSessionId: 'mem-sql-1',
    dataDir: sqlDbDir
  });
  await saveCompactionCheckpoint({
    cwd: sqlWs,
    sessionId: 'sql-sess-other',
    agent: 'claude',
    task: 'Unrelated SQLite session',
    savedObsIds: [105],
    dataDir: sqlDbDir
  });
  const jsonCpDir = path.join(sqlDbDir, '.compaction-checkpoints');
  assert.equal(U.trash(jsonCpDir), true, 'U.trash must remove JSON checkpoint dir so SQLite fallback runs');
  assert.equal(fs.existsSync(jsonCpDir), false);
  const sqlNamedRecall = await recallProjectMemories({
    cwd: sqlWs,
    reason: 'post-compact',
    sessionId: 'sql-sess-1',
    agent: 'claude',
    maxMatched: 10,
    dataDir: sqlDbDir
  });
  assert.equal(sqlNamedRecall.ok, true);
  assert.match(sqlNamedRecall.text, /focus on JWT RS256 rotation/);
  assert.match(sqlNamedRecall.text, /packages\/billing\/checkout\.ts/);
  assert.match(sqlNamedRecall.text, /obs:101/, 'SQLite round-trip must preserve compactGuidance for explicitPromptMatch');
  assert.match(sqlNamedRecall.text, /obs:102/, 'SQLite round-trip must preserve savedObsIds');
  assert.doesNotMatch(sqlNamedRecall.text, /obs:105/);
  const sqlUnnamedRecall = await recallProjectMemories({
    cwd: sqlWs,
    reason: 'post-compact',
    sessionId: '',
    agent: 'claude',
    dataDir: sqlDbDir
  });
  assert.equal(sqlUnnamedRecall.reason, 'empty', 'SQLite scopeSql must NOT leak named session checkpoints to sessionId=""');

  // 6. Antigravity 1-step pre-flush Turn 2 (even after memorix_search) followed by pre-flush Turn 3 + Turn 3 step 2 must fire once and NOT double-fire
  const agySid = `agy-1step-preflush-${Date.now()}`;
  const agyTr = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>init</USER_REQUEST>' }
  ]);
  runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: agySid, transcriptPath: agyTr.file, cwd: wsDir, prompt: 'init'
  }, { MEMORIX_DATA_DIR: dataDir });
  const agyT2 = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: agySid, transcriptPath: agyTr.file, cwd: wsDir, prompt: 'reload context'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.equal(agyT2.injectSteps?.length, 1);
  // Turn 2 ran memorix_search and finished with terminal PLANNER_RESPONSE (no tool_calls), Turn 3 fires pre-flush BEFORE Turn 3 USER_INPUT
  fs.appendFileSync(agyTr.file, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>reload context</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'memorix', ToolName: 'memorix_search' } }] }),
    JSON.stringify({ type: 'GENERIC', content: 'ok' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Done reloading.' })
  ].join('\n') + '\n', 'utf8');
  const agyT3 = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: agySid, transcriptPath: agyTr.file, cwd: wsDir, prompt: 'reload context'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.equal(agyT3.injectSteps?.length, 1);
  assert.match(agyT3.injectSteps[0].systemMessage.systemMessage, /context-gap/);
  // Turn 3 step 2 (after Turn 3 USER_INPUT flushed + tool call) must NOT double-fire
  fs.appendFileSync(agyTr.file, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>reload context</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: 'a.js' } }] }),
    JSON.stringify({ type: 'GENERIC', content: 'file' })
  ].join('\n') + '\n', 'utf8');
  const agyT3Step2 = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: agySid, transcriptPath: agyTr.file, cwd: wsDir, prompt: 'reload context'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.deepEqual(agyT3Step2, {}, 'Antigravity Turn 3 step 2 must NOT double-fire context-gap after Turn 3 pre-flush');
});

test('review-gate final synthesis regressions: taskChanged isolation, truncated PreCompact merge, post-compact shell + memorix_store preservation, and <command-message>/<command-args>', async () => {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-final-reg-'));
  const dataDir = await makeTempMemorixDataDir('org/final-reg', wsDir);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'memorix.db'));
  db.prepare(`
    INSERT INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, attachments, createdAt, projectId, status, source, visibility)
    VALUES
      (201, 'billing', 'decision', 'Billing retry batching', 'Keep idempotency key per chunk.', '', '["packages/billing/export.ts"]', '[]', '', ?, 'org/final-reg', 'active', 'agent', 'project'),
      (202, 'analytics', 'decision', 'Funnel chart SVG scales', 'Use shared axis formatter.', '', '["packages/analytics/chart.ts"]', '[]', '', ?, 'org/final-reg', 'active', 'agent', 'project')
  `).run(daysAgo(3), daysAgo(3));
  db.close();

  // 1. Task A -> compact #1 -> Task B -> PostCompact + compact_boundary (without PreCompact) must NOT leak Task A files/notes into Task B
  const taskSwitchSid = `cl-task-switch-${Date.now()}`;
  const taskSwitchTr = makeTranscript([
    { type: 'user', timestamp: minAgo(20), message: { role: 'user', content: 'Refactor legacy billing exporter' } },
    { type: 'assistant', timestamp: minAgo(19), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'ts-e1', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/billing/export.ts') } }, { type: 'text', text: 'Task A note: Legacy billing exporter chunk retry invariant' }] } },
    { type: 'assistant', timestamp: minAgo(18), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'ts-m1', name: 'mcp__memorix__memorix_store', input: {} }] } },
    { type: 'user', timestamp: minAgo(18), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ts-m1', content: '[OK] Stored observation #201' }] } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: taskSwitchSid, transcript_path: taskSwitchTr.file, cwd: wsDir, trigger: 'manual'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(taskSwitchTr.file, [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'ts-cb1', timestamp: minAgo(12) }),
    JSON.stringify({ type: 'user', timestamp: minAgo(10), message: { role: 'user', content: 'đổi sang: Build analytics funnel chart components' } }),
    JSON.stringify({ type: 'assistant', timestamp: minAgo(9), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'ts-e2', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/analytics/chart.ts') } }, { type: 'text', text: 'Task B note: Stacked SVG funnel component layout complete' }] } }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'ts-cb2', timestamp: minAgo(2) })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/claude/memorix-gate.mjs', 'post-compact', {
    session_id: taskSwitchSid, transcript_path: taskSwitchTr.file, cwd: wsDir, compact_summary: 'Summarized analytics funnel chart build'
  }, { MEMORIX_DATA_DIR: dataDir });
  const taskSwitchRes = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: taskSwitchSid, transcript_path: taskSwitchTr.file, cwd: wsDir, source: 'compact', prompt: ''
  }, { MEMORIX_DATA_DIR: dataDir });
  const taskSwitchText = taskSwitchRes.hookSpecificOutput?.additionalContext || '';
  const taskSwitchCpSection = taskSwitchText.split('### Liên quan')[0] || taskSwitchText;
  assert.match(taskSwitchCpSection, /Build analytics funnel chart components/);
  assert.match(taskSwitchCpSection, /packages\/analytics\/chart\.ts/);
  assert.doesNotMatch(taskSwitchCpSection, /packages\/billing\/export\.ts/, 'Task B PostCompact/compact must NOT inherit Task A editedFiles');
  assert.doesNotMatch(taskSwitchCpSection, /Task A note:/, 'Task B PostCompact/compact must NOT inherit Task A assistantNotes');
  assert.match(taskSwitchText, /obs:201/, 'Session-level savedObsIds must still survive across task switches');
  assert.match(taskSwitchText, /obs:202/);

  // 2. UserPromptSubmit:/compact -> PreCompact on truncated Claude transcript (no new activity) must preserve editedFiles
  const truncPreSid = `cl-trunc-pre-${Date.now()}`;
  const fullPreTr = makeTranscript([
    { type: 'user', timestamp: minAgo(15), message: { role: 'user', content: 'Refactor billing exporter' } },
    { type: 'assistant', timestamp: minAgo(14), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tp-e1', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/billing/export.ts') } }, { type: 'text', text: 'Preserved exporter refactor note before truncation' }] } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: truncPreSid, transcript_path: fullPreTr.file, cwd: wsDir, trigger: 'auto'
  }, { MEMORIX_DATA_DIR: dataDir });
  const truncPreTr = makeTranscript([
    { type: 'system', subtype: 'compact_boundary', uuid: 'tp-cb1', timestamp: minAgo(5) },
    { type: 'user', timestamp: minAgo(4), message: { role: 'user', content: '/compact focus on export retries' } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: truncPreSid, transcript_path: truncPreTr.file, cwd: wsDir, prompt: '/compact focus on export retries'
  }, { MEMORIX_DATA_DIR: dataDir });
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: truncPreSid, transcript_path: truncPreTr.file, cwd: wsDir, trigger: 'manual'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(truncPreTr.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'tp-cb2', timestamp: minAgo(1) }) + '\n', 'utf8');
  const truncPreRes = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: truncPreSid, transcript_path: truncPreTr.file, cwd: wsDir, source: 'compact', prompt: ''
  }, { MEMORIX_DATA_DIR: dataDir });
  const truncPreText = truncPreRes.hookSpecificOutput?.additionalContext || '';
  assert.match(truncPreText, /packages\/billing\/export\.ts/, 'PreCompact on truncated transcript must preserve prior editedFiles');
  assert.match(truncPreText, /focus on export retries/);

  // 3. Post-compact "tiếp tục" + shell command + memorix_store must preserve pre-compact editedFiles across Claude, Codex, and Antigravity
  // 3a. Claude
  const shClSid = `cl-sh-cont-${Date.now()}`;
  const shClTr = makeTranscript([
    { type: 'user', timestamp: minAgo(15), message: { role: 'user', content: 'Fix exporter chunking' } },
    { type: 'assistant', timestamp: minAgo(14), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'sc-e1', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/billing/export.ts') } }] } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: shClSid, transcript_path: shClTr.file, cwd: wsDir, trigger: 'manual'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(shClTr.file, [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'sc-cb1', timestamp: minAgo(3) }),
    JSON.stringify({ type: 'user', timestamp: minAgo(2), message: { role: 'user', content: 'tiếp tục' } }),
    JSON.stringify({ type: 'assistant', timestamp: minAgo(1), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'sc-b1', name: 'Bash', input: { command: 'npm test' } }, { type: 'tool_use', id: 'sc-m1', name: 'mcp__memorix__memorix_store', input: {} }] } }),
    JSON.stringify({ type: 'user', timestamp: minAgo(1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'sc-m1', content: '[OK] Stored observation #201' }] } })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/claude/memorix-gate.mjs', 'post', {
    session_id: shClSid, transcript_path: shClTr.file, cwd: wsDir, tool_name: 'mcp__memorix__memorix_store', tool_response: '[OK] Stored observation #201'
  }, { MEMORIX_DATA_DIR: dataDir });
  const shClRecall = await recallProjectMemories({ cwd: wsDir, prompt: 'continue', reason: 'post-compact', sessionId: shClSid, agent: 'claude', dataDir });
  assert.match(shClRecall.text, /packages\/billing\/export\.ts/, 'Claude Bash + memorix_store during "tiếp tục" must preserve pre-compact editedFiles');
  assert.match(shClRecall.text, /obs:201/);

  // 3b. Codex
  const shCxSid = `cx-sh-cont-${Date.now()}`;
  const shCxTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(15), payload: { type: 'user_message', message: 'Fix exporter chunking' } },
    { type: 'response_item', timestamp: minAgo(14), payload: { type: 'custom_tool_call', call_id: 'cx-e1', name: 'apply_patch', input: `*** Begin Patch\n*** Update File: ${path.join(wsDir, 'packages/billing/export.ts')}\n*** End Patch` } }
  ]);
  runHook('templates/hooks/codex/memorix-gate.mjs', 'pre-compact', {
    session_id: shCxSid, transcript_path: shCxTr.file, cwd: wsDir, trigger: 'manual'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(shCxTr.file, [
    JSON.stringify({ type: 'compacted', timestamp: minAgo(3), payload: { summary: 'compacted' } }),
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(2), payload: { type: 'user_message', message: 'tiếp tục' } }),
    JSON.stringify({ type: 'response_item', timestamp: minAgo(1), payload: { type: 'function_call', call_id: 'cx-b1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm test' }) } }),
    JSON.stringify({ type: 'response_item', timestamp: minAgo(1), payload: { type: 'function_call', call_id: 'cx-m1', name: 'mcp__memorix__memorix_store', arguments: '{}' } }),
    JSON.stringify({ type: 'response_item', timestamp: minAgo(1), payload: { type: 'function_call_output', call_id: 'cx-m1', output: '[OK] Stored observation #201' } })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/codex/memorix-gate.mjs', 'post', {
    session_id: shCxSid, transcript_path: shCxTr.file, cwd: wsDir, tool_name: 'mcp__memorix__memorix_store', tool_response: '[OK] Stored observation #201'
  }, { MEMORIX_DATA_DIR: dataDir });
  const shCxRecall = await recallProjectMemories({ cwd: wsDir, prompt: 'continue', reason: 'post-compact', sessionId: shCxSid, agent: 'codex', dataDir });
  assert.match(shCxRecall.text, /packages\/billing\/export\.ts/, 'Codex exec_command + memorix_store during "tiếp tục" must preserve pre-compact editedFiles');
  assert.match(shCxRecall.text, /obs:201/);

  // 3c. Antigravity (2 tool_calls need 2 GENERIC steps in order so pos=1 maps to memorix_store)
  const shAgySid = `agy-sh-cont-${Date.now()}`;
  const shAgyTr = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: minAgo(15), content: '<USER_REQUEST>Fix exporter chunking</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', timestamp: minAgo(14), tool_calls: [{ name: 'edit_file', args: { TargetFile: path.join(wsDir, 'packages/billing/export.ts') } }] },
    { type: 'GENERIC', timestamp: minAgo(14), content: 'ok' }
  ]);
  runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: shAgySid, transcriptPath: shAgyTr.file, cwd: wsDir, prompt: '/compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(shAgyTr.file, [
    JSON.stringify({ type: 'CHECKPOINT', step_index: 3, timestamp: minAgo(3) }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: minAgo(2), content: '<USER_REQUEST>tiếp tục</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', timestamp: minAgo(1), tool_calls: [
      { name: 'run_command', args: { CommandLine: 'npm test' } },
      { name: 'call_mcp_tool', args: { ServerName: 'memorix', ToolName: 'memorix_store', Arguments: '{}' } }
    ] }),
    JSON.stringify({ type: 'GENERIC', timestamp: minAgo(1), content: 'PASS' }),
    JSON.stringify({ type: 'GENERIC', timestamp: minAgo(1), content: '[OK] Stored observation #201' })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/antigravity/memorix-gate.mjs', 'post', {
    conversationId: shAgySid, transcriptPath: shAgyTr.file, cwd: wsDir, tool_name: 'memorix_store', tool_response: '[OK] Stored observation #201'
  }, { MEMORIX_DATA_DIR: dataDir });
  const shAgyRecall = await recallProjectMemories({ cwd: wsDir, prompt: 'continue', reason: 'post-compact', sessionId: shAgySid, agent: 'antigravity', dataDir });
  assert.match(shAgyRecall.text, /packages\/billing\/export\.ts/, 'Antigravity run_command + memorix_store during "tiếp tục" must preserve pre-compact editedFiles');
  assert.match(shAgyRecall.text, /obs:201/);

  // 4. <command-message> synthetic detection + <command-args> guidance extraction in Claude Code
  assert.equal(isSyntheticPrompt('<command-message>review</command-message><command-name>/review</command-name>'), true);
  assert.equal(extractCompactGuidance('<command-message>compact</command-message><command-name>/compact</command-name><command-args>focus on JWT RS256 rotation</command-args>'), 'focus on JWT RS256 rotation');
  const cmdMsgSid = `cl-cmd-msg-${Date.now()}`;
  const cmdMsgTr = makeTranscript([
    { type: 'user', timestamp: minAgo(10), message: { role: 'user', content: 'Implement export billing' } },
    { type: 'assistant', timestamp: minAgo(9), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'cm-e1', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/billing/export.ts') } }] } },
    { type: 'user', timestamp: minAgo(8), message: { role: 'user', content: '<command-message>review</command-message><command-name>/review</command-name>' } }
  ]);
  const cmdStopRes = runHook('templates/hooks/claude/memorix-gate.mjs', 'stop', {
    session_id: cmdMsgSid, transcript_path: cmdMsgTr.file, cwd: wsDir
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.equal(cmdStopRes.decision, 'block', '<command-message>/review must NOT split current turn and skip Stop gate');
  const xmlCompactPrompt = '<command-message>compact</command-message><command-name>/compact</command-name><command-args>focus on JWT RS256 rotation</command-args>';
  runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: cmdMsgSid, transcript_path: cmdMsgTr.file, cwd: wsDir, prompt: xmlCompactPrompt
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(cmdMsgTr.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'cm-cb1', timestamp: minAgo(1) }) + '\n', 'utf8');
  const cmdCompactRes = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: cmdMsgSid, transcript_path: cmdMsgTr.file, cwd: wsDir, source: 'compact', prompt: ''
  }, { MEMORIX_DATA_DIR: dataDir });
  const cmdCompactText = cmdCompactRes.hookSpecificOutput?.additionalContext || '';
  assert.match(cmdCompactText, /focus on JWT RS256 rotation/, 'XML <command-args> in /compact must be extracted into compactGuidance');
  assert.match(cmdCompactText, /Implement export billing/, 'XML <command-message> must NOT overwrite snap.task');

  // 5. Same-task 2nd compact after "tiếp tục" + command/text-only turn (no new edits) must preserve Task A editedFiles across Claude, Codex, and Antigravity
  // 5a. Claude (PreCompact + microcompact_boundary)
  const c2ClSid = `cl-c2-keep-${Date.now()}`;
  const c2ClTr = makeTranscript([
    { type: 'user', timestamp: minAgo(20), message: { role: 'user', content: 'Refactor exporter queue' } },
    { type: 'assistant', timestamp: minAgo(19), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'c2e1', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/billing/export.ts') } }] } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: c2ClSid, transcript_path: c2ClTr.file, cwd: wsDir, trigger: 'manual'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(c2ClTr.file, [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'c2-cb1', timestamp: minAgo(10) }),
    JSON.stringify({ type: 'user', timestamp: minAgo(8), message: { role: 'user', content: 'tiếp tục' } }),
    JSON.stringify({ type: 'assistant', timestamp: minAgo(7), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'c2b1', name: 'Bash', input: { command: 'npm test' } }, { type: 'text', text: 'Verified retry unit tests are passing after compact #1.' }] } })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: c2ClSid, transcript_path: c2ClTr.file, cwd: wsDir, trigger: 'auto'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(c2ClTr.file, JSON.stringify({ type: 'system', subtype: 'microcompact_boundary', uuid: 'c2-mc2', timestamp: minAgo(1) }) + '\n', 'utf8');
  const c2ClRes = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: c2ClSid, transcript_path: c2ClTr.file, cwd: wsDir, source: 'compact', prompt: ''
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(c2ClRes.hookSpecificOutput?.additionalContext || '', /packages\/billing\/export\.ts/, 'Claude 2nd compact after command/text-only continuation must preserve Task A editedFiles');

  // 5b. Codex
  const c2CxSid = `cx-c2-keep-${Date.now()}`;
  const c2CxTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(20), payload: { type: 'user_message', message: 'Refactor exporter queue' } },
    { type: 'response_item', timestamp: minAgo(19), payload: { type: 'custom_tool_call', call_id: 'cxe1', name: 'apply_patch', input: `*** Begin Patch\n*** Update File: ${path.join(wsDir, 'packages/billing/export.ts')}\n*** End Patch` } }
  ]);
  runHook('templates/hooks/codex/memorix-gate.mjs', 'pre-compact', {
    session_id: c2CxSid, transcript_path: c2CxTr.file, cwd: wsDir, trigger: 'manual'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(c2CxTr.file, [
    JSON.stringify({ type: 'compacted', timestamp: minAgo(10), payload: { summary: 'c1' } }),
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(8), payload: { type: 'user_message', message: 'tiếp tục' } }),
    JSON.stringify({ type: 'response_item', timestamp: minAgo(7), payload: { type: 'function_call', call_id: 'cxb1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm test' }) } }),
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(6), payload: { type: 'agent_message', message: 'Checked exporter unit suite cleanly without new file edits.' } }),
    JSON.stringify({ type: 'compacted', timestamp: minAgo(1), payload: { summary: 'c2' } })
  ].join('\n') + '\n', 'utf8');
  const c2CxRes = runHook('templates/hooks/codex/memorix-gate.mjs', 'start', {
    session_id: c2CxSid, transcript_path: c2CxTr.file, cwd: wsDir, prompt: '# Resuming from a compaction'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(c2CxRes.hookSpecificOutput?.additionalContext || '', /packages\/billing\/export\.ts/, 'Codex 2nd compact after command/text-only continuation must preserve Task A editedFiles');

  // 5c. Antigravity
  const c2AgySid = `agy-c2-keep-${Date.now()}`;
  const c2AgyTr = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: minAgo(20), content: '<USER_REQUEST>Refactor exporter queue</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', timestamp: minAgo(19), tool_calls: [{ name: 'edit_file', args: { TargetFile: path.join(wsDir, 'packages/billing/export.ts') } }] },
    { type: 'GENERIC', timestamp: minAgo(19), content: 'ok' }
  ]);
  runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: c2AgySid, transcriptPath: c2AgyTr.file, cwd: wsDir, prompt: '/compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(c2AgyTr.file, [
    JSON.stringify({ type: 'CHECKPOINT', step_index: 3, timestamp: minAgo(10) }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: minAgo(8), content: '<USER_REQUEST>tiếp tục</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', timestamp: minAgo(7), content: 'Running test command and inspecting output only.', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] }),
    JSON.stringify({ type: 'GENERIC', timestamp: minAgo(7), content: 'PASS' }),
    JSON.stringify({ type: 'CHECKPOINT', step_index: 7, timestamp: minAgo(1) })
  ].join('\n') + '\n', 'utf8');
  const c2AgyRes = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: c2AgySid, transcriptPath: c2AgyTr.file, cwd: wsDir, prompt: 'continue'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(c2AgyRes.injectSteps?.[0]?.systemMessage?.systemMessage || '', /packages\/billing\/export\.ts/, 'Antigravity 2nd compact after command/text-only continuation must preserve Task A editedFiles');

  // 6. OMP & OpenCode must preserve Task A files on "tiếp tục" compact #2 AND NOT leak Task A files into Task B compact #3
  const prevRegEnv = {
    enabled: process.env.MEMORIX_GATE_ENABLED,
    ro: process.env.REVIEW_GATE_READONLY,
    autoRecall: process.env.MEMORIX_AUTO_RECALL,
    data: process.env.MEMORIX_DATA_DIR
  };
  delete process.env.MEMORIX_GATE_ENABLED;
  delete process.env.REVIEW_GATE_READONLY;
  delete process.env.MEMORIX_AUTO_RECALL;
  process.env.MEMORIX_DATA_DIR = dataDir;
  try {
    // 6a. OMP
    const ompRegDir = fs.mkdtempSync(path.join(TMP_ROOT, 'omp-f2-'));
    fs.mkdirSync(path.join(ompRegDir, 'extensions'), { recursive: true });
    fs.mkdirSync(path.join(ompRegDir, 'agent', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(ompRegDir, 'agent', 'hooks', 'memorix-recall.mjs'), fs.readFileSync(path.join(ROOT, 'templates/hooks/common/memorix-recall.mjs'), 'utf8'));
    const ompRegFile = path.join(ompRegDir, 'extensions', 'memorix-gate.mjs');
    fs.writeFileSync(ompRegFile, stripOmpGateTs(fs.readFileSync(path.join(ROOT, 'templates/hooks/omp/memorix-gate.ts'), 'utf8')));
    const { default: ompRegInit } = await import(`${pathToFileURL(ompRegFile).href}?v=f2`);
    const ompRegH = {};
    ompRegInit({ on: (ev, fn) => { ompRegH[ev] = fn; } });
    await ompRegH.before_agent_start({ prompt: 'Refactor billing exporter queue' }, { cwd: wsDir });
    ompRegH.tool_call({ toolName: 'edit', input: { path: path.join(wsDir, 'packages/billing/export.ts') } }, { cwd: wsDir });
    await ompRegH.session_before_compact({}, { cwd: wsDir });
    ompRegH.session_compact({}, { cwd: wsDir });
    await ompRegH.before_agent_start({ prompt: 'tiếp tục' }, { cwd: wsDir });
    await ompRegH.session_before_compact({}, { cwd: wsDir });
    ompRegH.session_compact({}, { cwd: wsDir });
    const ompKeepRes = await ompRegH.before_agent_start({ prompt: 'continue' }, { cwd: wsDir });
    assert.match(ompKeepRes?.message?.content || '', /packages\/billing\/export\.ts/, 'OMP compact #2 on continuation must preserve Task A editedFiles');
    await ompRegH.before_agent_start({ prompt: 'Build analytics funnel chart components' }, { cwd: wsDir });
    ompRegH.tool_call({ toolName: 'edit', input: { path: path.join(wsDir, 'packages/analytics/chart.ts') } }, { cwd: wsDir });
    await ompRegH.session_before_compact({}, { cwd: wsDir });
    ompRegH.session_compact({}, { cwd: wsDir });
    const ompTaskBRes = await ompRegH.before_agent_start({ prompt: 'continue' }, { cwd: wsDir });
    const ompTaskBText = ompTaskBRes?.message?.content || '';
    assert.match(ompTaskBText, /packages\/analytics\/chart\.ts/);
    assert.match(ompTaskBText, /obs:202/);
    assert.doesNotMatch(ompTaskBText, /packages\/billing\/export\.ts/, 'OMP Task B must NOT inherit Task A editedFiles across compactions');
    assert.doesNotMatch(ompTaskBText, /obs:201/, 'OMP Task B must NOT pull Task A observations via leaked file match');

    // 6b. OpenCode
    const ocRegDir = fs.mkdtempSync(path.join(TMP_ROOT, 'oc-f2-'));
    fs.mkdirSync(path.join(ocRegDir, 'node_modules/@opencode/plugin'), { recursive: true });
    fs.mkdirSync(path.join(ocRegDir, 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(ocRegDir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(ocRegDir, 'node_modules/@opencode/plugin/package.json'), '{"name":"@opencode/plugin","type":"module","main":"index.js"}');
    fs.writeFileSync(path.join(ocRegDir, 'node_modules/@opencode/plugin/index.js'), 'export const Plugin = { define: (p) => p };');
    fs.writeFileSync(path.join(ocRegDir, 'hooks', 'memorix-recall.mjs'), fs.readFileSync(path.join(ROOT, 'templates/hooks/common/memorix-recall.mjs'), 'utf8'));
    const ocRegFile = path.join(ocRegDir, 'plugins', 'memorix-gate.mjs');
    fs.writeFileSync(ocRegFile, fs.readFileSync(path.join(ROOT, 'templates/hooks/opencode/memorix-gate.js'), 'utf8'));
    const { default: ocRegPlugin } = await import(`${pathToFileURL(ocRegFile).href}?v=f2`);
    const ocRegH = {};
    await ocRegPlugin.setup({
      location: { directory: wsDir },
      tui: { showToast: async () => {} },
      session: { hook: (name, fn) => { ocRegH[name] = fn; }, synthetic: async () => {} },
      tool: { hook: (name, fn) => { ocRegH[name] = fn; } }
    });
    const ocSid = `oc-f2-${Date.now()}`;
    await ocRegH.context({ sessionID: ocSid, messages: [{ id: 'm1', role: 'user', content: 'Refactor billing exporter queue' }], system: [] });
    await ocRegH['execute.after']({ sessionID: ocSid, status: 'completed', tool: 'edit', input: { filePath: path.join(wsDir, 'packages/billing/export.ts') } });
    const ocSys1 = [];
    await ocRegH.compaction({ sessionID: ocSid, messages: [], system: ocSys1 });
    assert.match(ocSys1[0]?.text || '', /packages\/billing\/export\.ts/);
    await ocRegH.context({ sessionID: ocSid, messages: [{ id: 'm2', role: 'user', content: 'tiếp tục' }], system: [] });
    const ocSys2 = [];
    await ocRegH.compaction({ sessionID: ocSid, messages: [], system: ocSys2 });
    assert.match(ocSys2[0]?.text || '', /packages\/billing\/export\.ts/, 'OpenCode compaction #2 on continuation must preserve Modified files');
    const ocRecSys2 = [];
    await ocRegH.context({ sessionID: ocSid, messages: [{ id: 'm3', role: 'user', content: 'continue' }], system: ocRecSys2 });
    assert.match(ocRecSys2[0]?.text || '', /packages\/billing\/export\.ts/);
    await ocRegH.context({ sessionID: ocSid, messages: [{ id: 'm4', role: 'user', content: 'Build analytics funnel chart components' }], system: [] });
    await ocRegH['execute.after']({ sessionID: ocSid, status: 'completed', tool: 'edit', input: { filePath: path.join(wsDir, 'packages/analytics/chart.ts') } });
    const ocSys3 = [];
    await ocRegH.compaction({ sessionID: ocSid, messages: [], system: ocSys3 });
    assert.match(ocSys3[0]?.text || '', /packages\/analytics\/chart\.ts/);
    assert.doesNotMatch(ocSys3[0]?.text || '', /packages\/billing\/export\.ts/, 'OpenCode compaction #3 on Task B must NOT inherit Task A Modified files');
    const ocRecSys3 = [];
    await ocRegH.context({ sessionID: ocSid, messages: [{ id: 'm5', role: 'user', content: 'continue' }], system: ocRecSys3 });
    assert.match(ocRecSys3[0]?.text || '', /packages\/analytics\/chart\.ts/);
    assert.match(ocRecSys3[0]?.text || '', /obs:202/);
    assert.doesNotMatch(ocRecSys3[0]?.text || '', /packages\/billing\/export\.ts/, 'OpenCode Task B recall must NOT inherit Task A editedFiles');
    assert.doesNotMatch(ocRecSys3[0]?.text || '', /obs:201/, 'OpenCode Task B recall must NOT pull Task A observations');
  } finally {
    if (prevRegEnv.enabled === undefined) delete process.env.MEMORIX_GATE_ENABLED;
    else process.env.MEMORIX_GATE_ENABLED = prevRegEnv.enabled;
    if (prevRegEnv.ro === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevRegEnv.ro;
    if (prevRegEnv.autoRecall === undefined) delete process.env.MEMORIX_AUTO_RECALL;
    else process.env.MEMORIX_AUTO_RECALL = prevRegEnv.autoRecall;
    if (prevRegEnv.data === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = prevRegEnv.data;
  }
});

test('post-review regressions: long /compact guidance (>180 chars) and early-compact Task B boundary across Claude, Codex, and Antigravity', async () => {
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-pr-fixes-'));
  fs.mkdirSync(path.join(wsDir, 'packages/billing'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'packages/analytics'), { recursive: true });
  const dataDir = await makeTempMemorixDataDir('org/pr-fixes', wsDir, { includeProjectObs: false });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'memorix.db'));
  const ins = db.prepare(`
    INSERT INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, attachments, createdAt, projectId, status, source, visibility)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, 'active', 'mcp', 'team')
  `);
  ins.run(
    301,
    'billing-exporter',
    'problem-solution',
    'Billing queue export chunking guard',
    'Ensure billing export worker handles retry backpressure cleanly.',
    'export.ts retry',
    JSON.stringify(['packages/billing/export.ts']),
    'billing',
    daysAgo(1),
    'org/pr-fixes'
  );
  ins.run(
    302,
    'analytics-funnel',
    'decision',
    'Analytics funnel chart architecture',
    'Build analytics funnel chart components with streaming aggregates.',
    'chart.ts funnel',
    JSON.stringify(['packages/analytics/chart.ts']),
    'analytics',
    daysAgo(1),
    'org/pr-fixes'
  );
  db.close();

  const baseTaskLong = 'Implement distributed billing exporter queue with idempotent retry handling and batch flush verification';
  const guidanceMarker = 'FOCUS_GUIDANCE_HEAD_MARKER_991';
  const longGuidance = `${guidanceMarker} prioritize packages/analytics/chart.ts funnel aggregation invariants, avoid touching unrelated legacy billing worker files, and keep post-compact verification focused on chart rendering edge cases with extra padding text exceeding 180 chars`;
  assert.ok(longGuidance.length > 200);

  // 1a. Claude: /compact <long guidance> -> PreCompact -> SessionStart(compact) must NOT duplicate guidance or drop baseTask/files/guidance
  const lgClSid = `cl-lg-${Date.now()}`;
  const lgClTr = makeTranscript([
    { type: 'user', timestamp: minAgo(15), message: { role: 'user', content: baseTaskLong } },
    { type: 'assistant', timestamp: minAgo(14), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'lge1', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/billing/export.ts') } }] } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: lgClSid, transcript_path: lgClTr.file, cwd: wsDir, prompt: `/compact ${longGuidance}`
  }, { MEMORIX_DATA_DIR: dataDir });
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: lgClSid, transcript_path: lgClTr.file, cwd: wsDir, trigger: 'manual'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(lgClTr.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'lg-cb1', timestamp: minAgo(1) }) + '\n', 'utf8');
  const lgClCompact = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: lgClSid, transcript_path: lgClTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  const lgClText = lgClCompact.hookSpecificOutput?.additionalContext || '';
  assert.equal(lgClText.split(guidanceMarker).length - 1, 1, 'Claude must NOT duplicate long compactGuidance');
  assert.match(lgClText, /packages\/billing\/export\.ts/, 'Claude long compactGuidance must preserve editedFiles');
  assert.match(lgClText, /obs:302/, 'Claude long compactGuidance must survive PreCompact + checkpoint-recovery to retrieve guidance-matched obs:302');

  // 1b. Codex: /compact <long guidance> -> SessionStart(compact)
  const lgCxSid = `cx-lg-${Date.now()}`;
  const lgCxTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(15), payload: { type: 'user_message', message: baseTaskLong } },
    { type: 'response_item', timestamp: minAgo(14), payload: { type: 'function_call', call_id: 'cxlge1', name: 'write_file', arguments: JSON.stringify({ path: path.join(wsDir, 'packages/billing/export.ts') }) } }
  ]);
  runHook('templates/hooks/codex/memorix-gate.mjs', 'start', {
    session_id: lgCxSid, transcript_path: lgCxTr.file, cwd: wsDir, prompt: `/compact ${longGuidance}`
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(lgCxTr.file, JSON.stringify({ type: 'compacted', timestamp: minAgo(1), payload: { message: 'compact' } }) + '\n', 'utf8');
  const lgCxCompact = runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', {
    session_id: lgCxSid, transcript_path: lgCxTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  const lgCxText = lgCxCompact.hookSpecificOutput?.additionalContext || '';
  assert.equal(lgCxText.split(guidanceMarker).length - 1, 1, 'Codex must NOT duplicate long compactGuidance');
  assert.match(lgCxText, /packages\/billing\/export\.ts/, 'Codex long compactGuidance must preserve editedFiles');
  assert.match(lgCxText, /obs:302/, 'Codex long compactGuidance must survive checkpoint-recovery');

  // 1c. Antigravity: /compact <long guidance> -> CHECKPOINT -> PreInvocation recovery
  const lgAgySid = `agy-lg-${Date.now()}`;
  const lgAgyTr = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: minAgo(15), content: `<USER_REQUEST>${baseTaskLong}</USER_REQUEST>` },
    { type: 'PLANNER_RESPONSE', timestamp: minAgo(14), tool_calls: [{ name: 'edit_file', args: { TargetFile: path.join(wsDir, 'packages/billing/export.ts') } }] },
    { type: 'GENERIC', timestamp: minAgo(14), content: 'ok' }
  ]);
  runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: lgAgySid, transcriptPath: lgAgyTr.file, cwd: wsDir, prompt: `/compact ${longGuidance}`
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(lgAgyTr.file, JSON.stringify({ type: 'CHECKPOINT', step_index: 3, timestamp: minAgo(1) }) + '\n', 'utf8');
  const lgAgyRes = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: lgAgySid, transcriptPath: lgAgyTr.file, cwd: wsDir, prompt: 'continue'
  }, { MEMORIX_DATA_DIR: dataDir });
  const lgAgyText = lgAgyRes.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.equal(lgAgyText.split(guidanceMarker).length - 1, 1, 'Antigravity must NOT duplicate long compactGuidance');
  assert.match(lgAgyText, /packages\/billing\/export\.ts/, 'Antigravity long compactGuidance must preserve editedFiles');
  assert.match(lgAgyText, /obs:302/, 'Antigravity long compactGuidance must survive CHECKPOINT recovery');

  // 2. Early compact on new Task B right after compact #1 (NO tool calls and NO assistant notes >= 20 chars before compact #2)
  // Must keep Task B and NOT cross compact #1 back into Task A or leak Task A files.
  const taskAMsg = 'Refactor billing exporter queue workers';
  const taskBMsg = 'đổi sang: Build analytics funnel chart components';

  // 2a. Claude (PreCompact + SessionStart(compact) even with post-compact user prompt appended after compact_boundary #2)
  const ebClSid = `cl-eb-${Date.now()}`;
  const ebClTr = makeTranscript([
    { type: 'user', timestamp: minAgo(25), message: { role: 'user', content: taskAMsg } },
    { type: 'assistant', timestamp: minAgo(24), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'ebe1', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/billing/export.ts') } }] } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'eb-cb1', timestamp: minAgo(20) },
    { type: 'user', timestamp: minAgo(10), message: { role: 'user', content: taskBMsg } },
    { type: 'assistant', timestamp: minAgo(9), message: { role: 'assistant', content: [{ type: 'text', text: 'Ok' }] } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: ebClSid, transcript_path: ebClTr.file, cwd: wsDir, trigger: 'auto'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(ebClTr.file, [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'eb-cb2', timestamp: minAgo(2) }),
    JSON.stringify({ type: 'user', timestamp: minAgo(1), message: { role: 'user', content: 'continue' } })
  ].join('\n') + '\n', 'utf8');
  const ebClRes = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: ebClSid, transcript_path: ebClTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  const ebClText = ebClRes.hookSpecificOutput?.additionalContext || '';
  assert.match(ebClText, /Build analytics funnel chart components/);
  assert.match(ebClText, /obs:302/);
  assert.doesNotMatch(ebClText, /Refactor billing exporter queue workers/, 'Claude early-compact Task B must NOT fall back to Task A');
  assert.doesNotMatch(ebClText, /packages\/billing\/export\.ts/, 'Claude early-compact Task B must NOT inherit Task A editedFiles');
  assert.doesNotMatch(ebClText, /obs:301/, 'Claude early-compact Task B must NOT recall Task A obs:301');

  // 2b. Codex
  const ebCxSid = `cx-eb-${Date.now()}`;
  const ebCxTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(25), payload: { type: 'user_message', message: taskAMsg } },
    { type: 'response_item', timestamp: minAgo(24), payload: { type: 'function_call', call_id: 'cxebe1', name: 'write_file', arguments: JSON.stringify({ path: path.join(wsDir, 'packages/billing/export.ts') }) } },
    { type: 'compacted', timestamp: minAgo(20), payload: { message: 'compact 1' } },
    { type: 'event_msg', timestamp: minAgo(10), payload: { type: 'user_message', message: taskBMsg } }
  ]);
  runHook('templates/hooks/codex/memorix-gate.mjs', 'pre-compact', {
    session_id: ebCxSid, transcript_path: ebCxTr.file, cwd: wsDir, trigger: 'auto'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(ebCxTr.file, [
    JSON.stringify({ type: 'compacted', timestamp: minAgo(2), payload: { message: 'compact 2' } }),
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(1), payload: { type: 'user_message', message: 'continue' } })
  ].join('\n') + '\n', 'utf8');
  const ebCxRes = runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', {
    session_id: ebCxSid, transcript_path: ebCxTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  const ebCxText = ebCxRes.hookSpecificOutput?.additionalContext || '';
  assert.match(ebCxText, /Build analytics funnel chart components/);
  assert.match(ebCxText, /obs:302/);
  assert.doesNotMatch(ebCxText, /Refactor billing exporter queue workers/, 'Codex early-compact Task B must NOT fall back to Task A');
  assert.doesNotMatch(ebCxText, /packages\/billing\/export\.ts/, 'Codex early-compact Task B must NOT inherit Task A editedFiles');
  assert.doesNotMatch(ebCxText, /obs:301/, 'Codex early-compact Task B must NOT recall Task A obs:301');

  // 2c. Antigravity
  const ebAgySid = `agy-eb-${Date.now()}`;
  const ebAgyTr = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: minAgo(25), content: `<USER_REQUEST>${taskAMsg}</USER_REQUEST>` },
    { type: 'PLANNER_RESPONSE', timestamp: minAgo(24), tool_calls: [{ name: 'edit_file', args: { TargetFile: path.join(wsDir, 'packages/billing/export.ts') } }] },
    { type: 'GENERIC', timestamp: minAgo(24), content: 'ok' },
    { type: 'CHECKPOINT', step_index: 3, timestamp: minAgo(20) },
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: minAgo(10), content: `<USER_REQUEST>${taskBMsg}</USER_REQUEST>` },
    { type: 'PLANNER_RESPONSE', timestamp: minAgo(9), content: 'Ok' },
    { type: 'CHECKPOINT', step_index: 6, timestamp: minAgo(2) }
  ]);
  const ebAgyRes = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: ebAgySid, transcriptPath: ebAgyTr.file, cwd: wsDir, prompt: 'continue'
  }, { MEMORIX_DATA_DIR: dataDir });
  const ebAgyText = ebAgyRes.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(ebAgyText, /Build analytics funnel chart components/);
  assert.match(ebAgyText, /obs:302/);
  assert.doesNotMatch(ebAgyText, /Refactor billing exporter queue workers/, 'Antigravity early-compact Task B must NOT fall back to Task A');
  assert.doesNotMatch(ebAgyText, /packages\/billing\/export\.ts/, 'Antigravity early-compact Task B must NOT inherit Task A editedFiles');
  assert.doesNotMatch(ebAgyText, /obs:301/, 'Antigravity early-compact Task B must NOT recall Task A obs:301');

  // 3. Compact #2 BEFORE marker #2 is flushed to transcript (Claude SessionStart(compact)+PostCompact & Codex SessionStart(compact))
  // Must NOT cut back to compact #1 and overwrite Task B with Task A.
  const nfClSid = `cl-nf-${Date.now()}`;
  const nfClTr = makeTranscript([
    { type: 'user', timestamp: minAgo(30), message: { role: 'user', content: taskAMsg } },
    { type: 'assistant', timestamp: minAgo(29), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'nfe1', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/billing/export.ts') } }] } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'nf-cb1', timestamp: minAgo(25) }
  ]);
  // Handle compact #1 first so state.lastCompactIdx points at nf-cb1
  runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: nfClSid, transcript_path: nfClTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(nfClTr.file, [
    JSON.stringify({ type: 'user', timestamp: minAgo(10), message: { role: 'user', content: taskBMsg } }),
    JSON.stringify({ type: 'assistant', timestamp: minAgo(9), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'nfe2', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/analytics/chart.ts') } }] } })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/claude/memorix-gate.mjs', 'pre-compact', {
    session_id: nfClSid, transcript_path: nfClTr.file, cwd: wsDir, trigger: 'auto'
  }, { MEMORIX_DATA_DIR: dataDir });
  // SessionStart(compact) + PostCompact fire BEFORE compact_boundary #2 is written
  const nfClCompact = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: nfClSid, transcript_path: nfClTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  runHook('templates/hooks/claude/memorix-gate.mjs', 'post-compact', {
    session_id: nfClSid, transcript_path: nfClTr.file, cwd: wsDir, compact_summary: 'Task B funnel summary'
  }, { MEMORIX_DATA_DIR: dataDir });
  const nfClText = nfClCompact.hookSpecificOutput?.additionalContext || '';
  assert.match(nfClText, /Build analytics funnel chart components/);
  assert.match(nfClText, /packages\/analytics\/chart\.ts/);
  assert.doesNotMatch(nfClText, /packages\/billing\/export\.ts/, 'Claude unflushed compact #2 must NOT cut back to compact #1 Task A');
  const nfClAfterPost = await recallProjectMemories({
    cwd: wsDir, prompt: '', reason: 'post-compact', sessionId: nfClSid, agent: 'claude', dataDir
  });
  assert.match(nfClAfterPost.text, /Build analytics funnel chart components/);
  assert.match(nfClAfterPost.text, /packages\/analytics\/chart\.ts/);
  assert.match(nfClAfterPost.text, /Task B funnel summary/);
  assert.doesNotMatch(nfClAfterPost.text, /packages\/billing\/export\.ts/, 'Claude PostCompact must preserve Task B without cutting back to compact #1 Task A');

  const nfCxSid = `cx-nf-${Date.now()}`;
  const nfCxTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(30), payload: { type: 'user_message', message: taskAMsg } },
    { type: 'response_item', timestamp: minAgo(29), payload: { type: 'function_call', call_id: 'cxnfe1', name: 'write_file', arguments: JSON.stringify({ path: path.join(wsDir, 'packages/billing/export.ts') }) } },
    { type: 'compacted', timestamp: minAgo(25), payload: { message: 'compact 1' } }
  ]);
  runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', {
    session_id: nfCxSid, transcript_path: nfCxTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(nfCxTr.file, [
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(10), payload: { type: 'user_message', message: taskBMsg } }),
    JSON.stringify({ type: 'response_item', timestamp: minAgo(9), payload: { type: 'function_call', call_id: 'cxnfe2', name: 'write_file', arguments: JSON.stringify({ path: path.join(wsDir, 'packages/analytics/chart.ts') }) } })
  ].join('\n') + '\n', 'utf8');
  const nfCxCompact = runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', {
    session_id: nfCxSid, transcript_path: nfCxTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  const nfCxText = nfCxCompact.hookSpecificOutput?.additionalContext || '';
  assert.match(nfCxText, /Build analytics funnel chart components/);
  assert.match(nfCxText, /packages\/analytics\/chart\.ts/);
  assert.doesNotMatch(nfCxText, /packages\/billing\/export\.ts/, 'Codex unflushed compact #2 must NOT cut back to compact #1 Task A');

  // 4. Same-task "tiếp tục" after compact #1 + editing a 2nd file MUST keep file #1 & compactGuidance across Claude, Codex, Antigravity
  const contFocus = 'focus on exporter retry invariant';
  const db2 = new DatabaseSync(path.join(dataDir, 'memorix.db'));
  db2.prepare(`
    INSERT INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, attachments, createdAt, projectId, status, source, visibility)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, 'active', 'mcp', 'team')
  `).run(303, 'invoice-ledger', 'decision', 'Invoice ledger locking', 'Use serializable ledger check in invoice-ledger.ts.', 'invoice-ledger.ts', JSON.stringify(['packages/billing/invoice-ledger.ts']), 'billing', daysAgo(1), 'org/pr-fixes');
  db2.close();

  // 4a. Claude memorix-ref after editing 2nd file on "tiếp tục"
  const ctClSid = `cl-ct2-${Date.now()}`;
  const ctClTr = makeTranscript([
    { type: 'user', timestamp: minAgo(20), message: { role: 'user', content: taskAMsg } },
    { type: 'assistant', timestamp: minAgo(19), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'cte1', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/billing/export.ts') } }] } }
  ]);
  runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: ctClSid, transcript_path: ctClTr.file, cwd: wsDir, prompt: `/compact ${contFocus}`
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(ctClTr.file, [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'ct-cb1', timestamp: minAgo(10) }),
    JSON.stringify({ type: 'user', timestamp: minAgo(8), message: { role: 'user', content: 'tiếp tục' } }),
    JSON.stringify({ type: 'assistant', timestamp: minAgo(7), message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'cte2', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/billing/retry.ts') } },
      { type: 'tool_use', id: 'ctm1', name: 'mcp__memorix__memorix_store', input: {} }
    ] } }),
    JSON.stringify({ type: 'user', timestamp: minAgo(6), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ctm1', content: '[OK] Stored observation #301' }] } })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/claude/memorix-gate.mjs', 'post', {
    session_id: ctClSid, transcript_path: ctClTr.file, cwd: wsDir, tool_name: 'mcp__memorix__memorix_store', tool_response: '[OK] Stored observation #301'
  }, { MEMORIX_DATA_DIR: dataDir });
  const ctClRecall = await recallProjectMemories({ cwd: wsDir, prompt: 'continue', reason: 'post-compact', sessionId: ctClSid, agent: 'claude', dataDir });
  assert.match(ctClRecall.text, /packages\/billing\/export\.ts/, 'Claude 2nd-file memorix-ref during "tiếp tục" must preserve pre-compact file');
  assert.match(ctClRecall.text, /packages\/billing\/retry\.ts/);
  assert.match(ctClRecall.text, /focus on exporter retry invariant/, 'Claude 2nd-file memorix-ref during "tiếp tục" must preserve compactGuidance');

  // 4b. Codex in-flight-checkpoint + memorix-ref after editing 2nd file on "tiếp tục"
  const ctCxSid = `cx-ct2-${Date.now()}`;
  const ctCxTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(20), payload: { type: 'user_message', message: taskAMsg } },
    { type: 'response_item', timestamp: minAgo(19), payload: { type: 'function_call', call_id: 'cxcte1', name: 'write_file', arguments: JSON.stringify({ path: path.join(wsDir, 'packages/billing/export.ts') }) } }
  ]);
  runHook('templates/hooks/codex/memorix-gate.mjs', 'start', {
    session_id: ctCxSid, transcript_path: ctCxTr.file, cwd: wsDir, prompt: `/compact ${contFocus}`
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(ctCxTr.file, [
    JSON.stringify({ type: 'compacted', timestamp: minAgo(10), payload: { message: 'compact 1' } }),
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(8), payload: { type: 'user_message', message: 'tiếp tục' } }),
    JSON.stringify({ type: 'response_item', timestamp: minAgo(7), payload: { type: 'function_call', call_id: 'cxcte2', name: 'write_file', arguments: JSON.stringify({ path: path.join(wsDir, 'packages/billing/retry.ts') }) } })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/codex/memorix-gate.mjs', 'post', {
    session_id: ctCxSid, transcript_path: ctCxTr.file, cwd: wsDir, tool_name: 'write_file', input: { path: path.join(wsDir, 'packages/billing/retry.ts') }
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(ctCxTr.file, [
    JSON.stringify({ type: 'response_item', timestamp: minAgo(6), payload: { type: 'function_call', call_id: 'cxctm1', name: 'mcp__memorix__memorix_store', arguments: '{}' } }),
    JSON.stringify({ type: 'response_item', timestamp: minAgo(6), payload: { type: 'function_call_output', call_id: 'cxctm1', output: '[OK] Stored observation #301' } })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/codex/memorix-gate.mjs', 'post', {
    session_id: ctCxSid, transcript_path: ctCxTr.file, cwd: wsDir, tool_name: 'mcp__memorix__memorix_store', tool_response: '[OK] Stored observation #301'
  }, { MEMORIX_DATA_DIR: dataDir });
  const ctCxRecall = await recallProjectMemories({ cwd: wsDir, prompt: 'continue', reason: 'post-compact', sessionId: ctCxSid, agent: 'codex', dataDir });
  assert.match(ctCxRecall.text, /packages\/billing\/export\.ts/, 'Codex 2nd-file in-flight/memorix-ref during "tiếp tục" must preserve pre-compact file');
  assert.match(ctCxRecall.text, /packages\/billing\/retry\.ts/);
  assert.match(ctCxRecall.text, /focus on exporter retry invariant/);

  // 4c. Antigravity in-flight-checkpoint + memorix-ref after editing 2nd file on "tiếp tục"
  const ctAgySid = `agy-ct2-${Date.now()}`;
  const ctAgyTr = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: minAgo(20), content: `<USER_REQUEST>${taskAMsg}</USER_REQUEST>` },
    { type: 'PLANNER_RESPONSE', timestamp: minAgo(19), tool_calls: [{ name: 'edit_file', args: { TargetFile: path.join(wsDir, 'packages/billing/export.ts') } }] },
    { type: 'GENERIC', timestamp: minAgo(19), content: 'ok' }
  ]);
  runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: ctAgySid, transcriptPath: ctAgyTr.file, cwd: wsDir, prompt: `/compact ${contFocus}`
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(ctAgyTr.file, [
    JSON.stringify({ type: 'CHECKPOINT', step_index: 3, timestamp: minAgo(10) }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: minAgo(8), content: '<USER_REQUEST>tiếp tục</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', timestamp: minAgo(7), tool_calls: [
      { name: 'edit_file', args: { TargetFile: path.join(wsDir, 'packages/billing/retry.ts') } },
      { name: 'call_mcp_tool', args: { ServerName: 'memorix', ToolName: 'memorix_store', Arguments: '{}' } }
    ] }),
    JSON.stringify({ type: 'GENERIC', timestamp: minAgo(7), content: 'ok' }),
    JSON.stringify({ type: 'GENERIC', timestamp: minAgo(7), content: '[OK] Stored observation #301' })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/antigravity/memorix-gate.mjs', 'post', {
    conversationId: ctAgySid, transcriptPath: ctAgyTr.file, cwd: wsDir
  }, { MEMORIX_DATA_DIR: dataDir });
  const ctAgyRecall = await recallProjectMemories({ cwd: wsDir, prompt: 'continue', reason: 'post-compact', sessionId: ctAgySid, agent: 'antigravity', dataDir });
  assert.match(ctAgyRecall.text, /packages\/billing\/export\.ts/, 'Antigravity 2nd-file in-flight/memorix-ref during "tiếp tục" must preserve pre-compact file');
  assert.match(ctAgyRecall.text, /packages\/billing\/retry\.ts/);
  assert.match(ctAgyRecall.text, /focus on exporter retry invariant/);

  // 5. Antigravity rewritten transcript with CHECKPOINT at index 0 + post-compact prompt must NOT leak post-compact prompt into fallbackTask
  const rwAgySid = `agy-rw-fb-${Date.now()}`;
  const rwAgyTr = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: minAgo(20), content: `<USER_REQUEST>${taskAMsg}</USER_REQUEST>` },
    { type: 'PLANNER_RESPONSE', timestamp: minAgo(19), tool_calls: [{ name: 'edit_file', args: { TargetFile: path.join(wsDir, 'packages/billing/export.ts') } }] },
    { type: 'GENERIC', timestamp: minAgo(19), content: 'ok' }
  ]);
  runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: rwAgySid, transcriptPath: rwAgyTr.file, cwd: wsDir, prompt: '/compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.writeFileSync(rwAgyTr.file, [
    JSON.stringify({ type: 'CHECKPOINT', step_index: 50, timestamp: minAgo(2) }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: minAgo(1), content: '<USER_REQUEST>Add analytics funnel chart component</USER_REQUEST>' })
  ].join('\n') + '\n', 'utf8');
  const rwAgyRes = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: rwAgySid, transcriptPath: rwAgyTr.file, cwd: wsDir, prompt: ''
  }, { MEMORIX_DATA_DIR: dataDir });
  const rwAgyText = rwAgyRes.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(rwAgyText, /obs:302/, 'Rewritten transcript with CHECKPOINT at idx 0 must allow explicitPromptMatch to recall obs:302');

  // 6. buildSessionFileMatchers must scan checkpoint.compactGuidance for single-file hints (e.g., "/compact check invoice-ledger.ts")
  const gfSid = `gf-hint-${Date.now()}`;
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: gfSid,
    agent: 'claude',
    reason: 'manual-compact',
    task: 'Check invoice ledger',
    compactGuidance: 'check invoice-ledger.ts',
    editedFiles: ['packages/billing/export.ts'],
    dataDir
  });
  const gfRecall = await recallProjectMemories({
    cwd: wsDir,
    prompt: '',
    reason: 'post-compact',
    sessionId: gfSid,
    agent: 'claude',
    dataDir
  });
  assert.match(gfRecall.text, /obs:303/, 'compactGuidance single-file hint must match fileModified obs:303 via buildSessionFileMatchers');

  // 7. Long compactGuidance must NOT truncate baseTask tail keywords or crowd out baseTask in summary/recall
  const tailSid = `tail-preserve-${Date.now()}`;
  const tailTask = 'Investigate billing export chunk retry pipeline and audit serializable invoice ledger locking architecture';
  const tailGuidance = 'Focus carefully on verifying idempotency invariants, preserving backward compatibility across legacy workers, and keeping diagnostic output concise during this compaction pass';
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: tailSid,
    agent: 'claude',
    reason: 'manual-compact',
    task: tailTask,
    compactGuidance: tailGuidance,
    dataDir
  });
  const tailRecall = await recallProjectMemories({ cwd: wsDir, prompt: tailTask, reason: 'post-compact', sessionId: tailSid, agent: 'claude', dataDir });
  assert.match(tailRecall.text, /- Task: .*serializable invoice ledger locking architecture/, 'Long compactGuidance must not truncate baseTask tail');
  assert.match(tailRecall.text, /- Focus: Focus carefully on verifying/);
  assert.match(tailRecall.text, /obs:303/, 'Long compactGuidance must still preserve baseTask tail keywords for FTS5 matching');

  // 8. SessionStart(compact) before boundary flush + boundary AND next user prompt written before UserPromptSubmit must dedup cleanly (Claude & Codex)
  const awClSid = `cl-aw-${Date.now()}`;
  const awClTr = makeTranscript([
    { type: 'user', timestamp: minAgo(15), message: { role: 'user', content: taskAMsg } },
    { type: 'assistant', timestamp: minAgo(14), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'awe1', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/billing/export.ts') } }] } }
  ]);
  const awClCompactRes = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: awClSid, transcript_path: awClTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(awClCompactRes.hookSpecificOutput?.additionalContext || '', /packages\/billing\/export\.ts/);
  fs.appendFileSync(awClTr.file, [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'aw-cb1', timestamp: minAgo(2) }),
    JSON.stringify({ type: 'user', timestamp: minAgo(1), message: { role: 'user', content: 'next follow-up task prompt' } })
  ].join('\n') + '\n', 'utf8');
  assert.doesNotMatch(
    runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
      session_id: awClSid, transcript_path: awClTr.file, cwd: wsDir, prompt: 'next follow-up task prompt'
    }, { MEMORIX_DATA_DIR: dataDir }).hookSpecificOutput?.additionalContext || '',
    /\[Memorix Recall/,
    'Claude UserPromptSubmit after flushed boundary+user turn must NOT duplicate SessionStart(compact) recall'
  );

  const awCxSid = `cx-aw-${Date.now()}`;
  const awCxTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(15), payload: { type: 'user_message', message: taskAMsg } },
    { type: 'response_item', timestamp: minAgo(14), payload: { type: 'function_call', call_id: 'cxaw1', name: 'write_file', arguments: JSON.stringify({ path: path.join(wsDir, 'packages/billing/export.ts') }) } }
  ]);
  const awCxCompactRes = runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', {
    session_id: awCxSid, transcript_path: awCxTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(awCxCompactRes.hookSpecificOutput?.additionalContext || '', /packages\/billing\/export\.ts/);
  fs.appendFileSync(awCxTr.file, [
    JSON.stringify({ type: 'compacted', timestamp: minAgo(2), payload: { message: 'compact' } }),
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(1), payload: { type: 'user_message', message: 'next follow-up task prompt' } })
  ].join('\n') + '\n', 'utf8');
  assert.doesNotMatch(
    runHook('templates/hooks/codex/memorix-gate.mjs', 'start', {
      session_id: awCxSid, transcript_path: awCxTr.file, cwd: wsDir, prompt: 'next follow-up task prompt'
    }, { MEMORIX_DATA_DIR: dataDir }).hookSpecificOutput?.additionalContext || '',
    /\[Memorix Recall/,
    'Codex UserPromptSubmit after flushed compacted+user turn must NOT duplicate SessionStart(compact) recall'
  );

  // 9. Empty post-compact after trivial greeting must NOT set seenStart=true and silence session-start on the first real task (all 5 hosts)
  const emClSid = `cl-empty-pc-${Date.now()}`;
  const emClTr = makeTranscript([
    { type: 'user', timestamp: minAgo(5), message: { role: 'user', content: 'hi' } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'em-cb1', timestamp: minAgo(2) }
  ]);
  assert.deepEqual(runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: emClSid, transcript_path: emClTr.file, cwd: wsDir, prompt: '' }, { MEMORIX_DATA_DIR: dataDir }), {});
  const emClFirstTask = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', { session_id: emClSid, transcript_path: emClTr.file, cwd: wsDir, prompt: 'Inspect billing exporter' }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(emClFirstTask.systemMessage || '', /session-start/, 'Claude empty post-compact must not block subsequent session-start');

  const emCxSid = `cx-empty-pc-${Date.now()}`;
  const emCxTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(5), payload: { type: 'user_message', message: 'hi' } },
    { type: 'compacted', timestamp: minAgo(2), payload: { message: 'compact' } }
  ]);
  assert.deepEqual(runHook('templates/hooks/codex/memorix-gate.mjs', 'start', { session_id: emCxSid, transcript_path: emCxTr.file, cwd: wsDir, prompt: '' }, { MEMORIX_DATA_DIR: dataDir }), {});
  const emCxFirstTask = runHook('templates/hooks/codex/memorix-gate.mjs', 'start', { session_id: emCxSid, transcript_path: emCxTr.file, cwd: wsDir, prompt: 'Inspect billing exporter' }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(emCxFirstTask.systemMessage || '', /session-start/, 'Codex empty post-compact must not block subsequent session-start');

  const emAgySid = `agy-empty-pc-${Date.now()}`;
  const emAgyTr = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: minAgo(5), content: 'hi' },
    { type: 'CHECKPOINT', step_index: 1, timestamp: minAgo(2) }
  ]);
  assert.deepEqual(runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: emAgySid, transcriptPath: emAgyTr.file, cwd: wsDir, prompt: '' }, { MEMORIX_DATA_DIR: dataDir }), {});
  const emAgyFirstTask = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', { conversationId: emAgySid, transcriptPath: emAgyTr.file, cwd: wsDir, prompt: 'Inspect billing exporter' }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(emAgyFirstTask.injectSteps?.[0]?.systemMessage?.systemMessage || '', /session-start/, 'Antigravity empty post-compact must not block subsequent session-start');

  // 10. compactGuidance must keep its own FTS/anchor budget even when baseTask + prompt have >10 other keywords
  const budSid = `bud-cg-${Date.now()}`;
  const busyBaseTask = 'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu pipeline cleanup work';
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: budSid,
    agent: 'claude',
    reason: 'manual-compact',
    task: busyBaseTask,
    compactGuidance: 'serializable invoice ledger locking',
    dataDir
  });
  const budRecall = await recallProjectMemories({
    cwd: wsDir,
    prompt: 'Omicron pi rho sigma tau upsilon phi chi continue work',
    reason: 'post-compact',
    sessionId: budSid,
    agent: 'claude',
    dataDir
  });
  assert.match(budRecall.text, /obs:303/, 'compactGuidance keywords must retain dedicated FTS/anchor budget despite long task/prompt');

  // 11. Adjacent compaction pair (boundary+summary in Claude & event_msg+compacted in Codex) flushed with next user prompt counts as 1 event
  const pairClSid = `cl-pair-${Date.now()}`;
  const pairClTr = makeTranscript([
    { type: 'user', timestamp: minAgo(15), message: { role: 'user', content: taskAMsg } },
    { type: 'assistant', timestamp: minAgo(14), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'pe1', name: 'Edit', input: { file_path: path.join(wsDir, 'packages/billing/export.ts') } }] } }
  ]);
  const pairClCompact = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: pairClSid, transcript_path: pairClTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(pairClCompact.hookSpecificOutput?.additionalContext || '', /packages\/billing\/export\.ts/);
  fs.appendFileSync(pairClTr.file, [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'p-cb1', timestamp: minAgo(3) }),
    JSON.stringify({ type: 'user', isCompactSummary: true, uuid: 'p-sum1', timestamp: minAgo(3), message: { role: 'user', content: 'Summary text' } }),
    JSON.stringify({ type: 'user', timestamp: minAgo(1), message: { role: 'user', content: 'continue paired step' } })
  ].join('\n') + '\n', 'utf8');
  assert.doesNotMatch(
    runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
      session_id: pairClSid, transcript_path: pairClTr.file, cwd: wsDir, prompt: 'continue paired step'
    }, { MEMORIX_DATA_DIR: dataDir }).hookSpecificOutput?.additionalContext || '',
    /\[Memorix Recall/,
    'Claude adjacent compact_boundary + isCompactSummary flushed together must not re-fire post-compact'
  );

  const pairCxSid = `cx-pair-${Date.now()}`;
  const pairCxTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(15), payload: { type: 'user_message', message: taskAMsg } },
    { type: 'response_item', timestamp: minAgo(14), payload: { type: 'function_call', call_id: 'cxpe1', name: 'write_file', arguments: JSON.stringify({ path: path.join(wsDir, 'packages/billing/export.ts') }) } }
  ]);
  const pairCxCompact = runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', {
    session_id: pairCxSid, transcript_path: pairCxTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(pairCxCompact.hookSpecificOutput?.additionalContext || '', /packages\/billing\/export\.ts/);
  fs.appendFileSync(pairCxTr.file, [
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(3), payload: { type: 'context_compacted' } }),
    JSON.stringify({ type: 'response_item', timestamp: minAgo(3), payload: { type: 'compacted' } }),
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(1), payload: { type: 'user_message', message: 'continue paired step' } })
  ].join('\n') + '\n', 'utf8');
  assert.doesNotMatch(
    runHook('templates/hooks/codex/memorix-gate.mjs', 'start', {
      session_id: pairCxSid, transcript_path: pairCxTr.file, cwd: wsDir, prompt: 'continue paired step'
    }, { MEMORIX_DATA_DIR: dataDir }).hookSpecificOutput?.additionalContext || '',
    /\[Memorix Recall/,
    'Codex adjacent context_compacted + response_item/compacted flushed together must not re-fire post-compact'
  );

  // 12. OpenCode monorepo subdirectory cwd must preserve repo-relative path prefix packages/billing/index.ts
  const monoRoot = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-mono-oc-'));
  const monoPkg = path.join(monoRoot, 'packages', 'billing');
  fs.mkdirSync(monoPkg, { recursive: true });
  spawnSync('git', ['init'], { cwd: monoRoot, encoding: 'utf8' });
  const monoIds = resolveProjectIds(monoPkg, dataDir);
  const monoProjId = monoIds.primaryId;
  const monoDb = new DatabaseSync(path.join(dataDir, 'memorix.db'));
  monoDb.prepare(`
    INSERT INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, attachments, createdAt, projectId, status, source, visibility)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, 'active', 'mcp', 'team')
  `).run(401, 'mono-billing', 'decision', 'Billing package index entrypoint', 'Keep billing barrel exports minimal.', 'export', JSON.stringify(['packages/billing/index.ts']), 'billing', daysAgo(2), monoProjId);
  monoDb.close();
  const prevOcEnv = { enabled: process.env.MEMORIX_GATE_ENABLED, ro: process.env.REVIEW_GATE_READONLY, autoRecall: process.env.MEMORIX_AUTO_RECALL, data: process.env.MEMORIX_DATA_DIR };
  delete process.env.MEMORIX_GATE_ENABLED;
  delete process.env.REVIEW_GATE_READONLY;
  delete process.env.MEMORIX_AUTO_RECALL;
  process.env.MEMORIX_DATA_DIR = dataDir;
  try {
    const ocMonoDir = fs.mkdtempSync(path.join(TMP_ROOT, 'oc-mono-'));
    fs.mkdirSync(path.join(ocMonoDir, 'node_modules/@opencode/plugin'), { recursive: true });
    fs.mkdirSync(path.join(ocMonoDir, 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(ocMonoDir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(ocMonoDir, 'node_modules/@opencode/plugin/package.json'), '{"name":"@opencode/plugin","type":"module","main":"index.js"}');
    fs.writeFileSync(path.join(ocMonoDir, 'node_modules/@opencode/plugin/index.js'), 'export const Plugin = { define: (p) => p };');
    fs.writeFileSync(path.join(ocMonoDir, 'hooks', 'memorix-recall.mjs'), fs.readFileSync(path.join(ROOT, 'templates/hooks/common/memorix-recall.mjs'), 'utf8'));
    const ocMonoFile = path.join(ocMonoDir, 'plugins', 'memorix-gate.mjs');
    fs.writeFileSync(ocMonoFile, fs.readFileSync(path.join(ROOT, 'templates/hooks/opencode/memorix-gate.js'), 'utf8'));
    const { default: ocMonoPlugin } = await import(`${pathToFileURL(ocMonoFile).href}?v=mono`);
    const ocMonoH = {};
    await ocMonoPlugin.setup({
      location: { directory: monoPkg },
      tui: { showToast: async () => {} },
      session: { hook: (name, fn) => { ocMonoH[name] = fn; }, synthetic: async () => {} },
      tool: { hook: (name, fn) => { ocMonoH[name] = fn; } }
    });
    const monoSid = `oc-mono-${Date.now()}`;
    await ocMonoH.context({ sessionID: monoSid, messages: [{ id: 'mm1', role: 'user', content: 'Clean up billing barrel' }], system: [] });
    await ocMonoH['execute.after']({ sessionID: monoSid, status: 'completed', tool: 'edit', input: { filePath: path.join(monoPkg, 'index.ts') } });
    const monoCompSys = [];
    await ocMonoH.compaction({ sessionID: monoSid, messages: [], system: monoCompSys });
    assert.match(monoCompSys[0]?.text || '', /packages\/billing\/index\.ts/, 'OpenCode monorepo subdir must normalize path against git root');
    const monoRecSys = [];
    await ocMonoH.context({ sessionID: monoSid, messages: [{ id: 'mm2', role: 'user', content: 'continue' }], system: monoRecSys });
    assert.match(monoRecSys[0]?.text || '', /packages\/billing\/index\.ts/);
    assert.match(monoRecSys[0]?.text || '', /obs:401/, 'Git-root normalized packages/billing/index.ts must match obs:401 even for common index.ts basename');
  } finally {
    if (prevOcEnv.enabled === undefined) delete process.env.MEMORIX_GATE_ENABLED; else process.env.MEMORIX_GATE_ENABLED = prevOcEnv.enabled;
    if (prevOcEnv.ro === undefined) delete process.env.REVIEW_GATE_READONLY; else process.env.REVIEW_GATE_READONLY = prevOcEnv.ro;
    if (prevOcEnv.autoRecall === undefined) delete process.env.MEMORIX_AUTO_RECALL; else process.env.MEMORIX_AUTO_RECALL = prevOcEnv.autoRecall;
    if (prevOcEnv.data === undefined) delete process.env.MEMORIX_DATA_DIR; else process.env.MEMORIX_DATA_DIR = prevOcEnv.data;
  }

  // 13. /compact <guidance> WITH editedFiles AND >= 6-word post-compact prompt must still keep guidance-matched obs:303
  const gfFileSid = `gf-files-${Date.now()}`;
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: gfFileSid,
    agent: 'claude',
    reason: 'manual-compact',
    task: 'Maintain exporter pipeline',
    compactGuidance: 'serializable invoice ledger locking',
    editedFiles: ['packages/billing/export.ts'],
    dataDir
  });
  const gfFileRecall = await recallProjectMemories({
    cwd: wsDir,
    prompt: 'Omicron pi rho sigma tau upsilon phi review status now',
    reason: 'post-compact',
    sessionId: gfFileSid,
    agent: 'claude',
    dataDir
  });
  assert.match(gfFileRecall.text, /obs:303/, 'compactGuidance must independently satisfy explicitPromptMatch even when editedFiles + long post-compact prompt exist');

  // 14. Multiline task with whitespace & secret passed back as prompt must match checkpoint baseTask and stay scoped to session files
  const mlSid = `ml-norm-${Date.now()}`;
  const mlTask = 'Fix analytics funnel\n  chart pipeline with Bearer secret_token_12345678\n  and audit';
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: mlSid,
    agent: 'claude',
    reason: 'pre-compact',
    task: mlTask,
    editedFiles: ['packages/billing/export.ts'],
    dataDir
  });
  const mlRecall = await recallProjectMemories({
    cwd: wsDir,
    prompt: mlTask,
    reason: 'post-compact',
    sessionId: mlSid,
    agent: 'claude',
    dataDir
  });
  assert.doesNotMatch(mlRecall.text, /obs:302/, 'Multiline/redacted baseTask echoed back as prompt must match checkpoint via normMatchText and NOT bypass hasSessionFiles');

  // 15. Distinct tasks sharing first 60 characters must count as taskChanged=true and drop prior editedFiles/guidance
  const prefix60 = 'Synchronize distributed payment settlement batch reconciliation ';
  const p60Sid = `p60-${Date.now()}`;
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: p60Sid,
    agent: 'claude',
    reason: 'pre-compact',
    task: `${prefix60}worker retry queue`,
    compactGuidance: 'focus on retry queue',
    editedFiles: ['packages/billing/export.ts'],
    dataDir
  });
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: p60Sid,
    agent: 'claude',
    reason: 'pre-compact',
    task: `${prefix60}analytics funnel UI`,
    editedFiles: ['packages/analytics/chart.ts'],
    dataDir
  });
  const p60Recall = await recallProjectMemories({ cwd: wsDir, reason: 'post-compact', sessionId: p60Sid, agent: 'claude', dataDir });
  assert.match(p60Recall.text, /packages\/analytics\/chart\.ts/);
  assert.doesNotMatch(p60Recall.text, /packages\/billing\/export\.ts/, 'Two tasks sharing >= 60-char prefix must reset Task A editedFiles');
  assert.doesNotMatch(p60Recall.text, /focus on retry queue/, 'Two tasks sharing >= 60-char prefix must reset Task A compactGuidance');

  // 16. Default agent omitted on recallProjectMemories reads checkpoint saved with default agent (with or without sessionId), and whitespace around agent is trimmed
  const defAgentSid = `def-agent-${Date.now()}`;
  await saveCompactionCheckpoint({ cwd: wsDir, sessionId: defAgentSid, task: 'Default agent checkpoint check', dataDir });
  const defAgentRecall = await recallProjectMemories({ cwd: wsDir, reason: 'post-compact', sessionId: defAgentSid, dataDir });
  assert.match(defAgentRecall.text, /Default agent checkpoint check/);
  const noSidWs = fs.mkdtempSync(path.join(TMP_ROOT, 'ws-nosid-def-'));
  const noSidData = fs.mkdtempSync(path.join(TMP_ROOT, 'db-nosid-def-'));
  const noSidSave = await saveCompactionCheckpoint({ cwd: noSidWs, task: 'Empty sessionId default agent check', dataDir: noSidData });
  assert.equal(noSidSave.ok, false, 'empty sessionId checkpoint save must be read-only');
  const noSidCpDir = path.join(noSidData, '.compaction-checkpoints');
  fs.mkdirSync(noSidCpDir, { recursive: true });
  const noSidProject = resolveProjectIds(noSidWs, noSidData);
  const noSidPrimary = noSidProject.primaryId;
  const legacyProjFile = path.join(noSidCpDir, `proj-${crypto.createHash('sha1').update(`${noSidPrimary}:agent`).digest('hex').slice(0, 16)}.json`);
  fs.writeFileSync(legacyProjFile, JSON.stringify({
    projectId: noSidPrimary,
    projectIds: noSidProject.projectIds,
    agent: 'agent',
    summary: '- Task: Empty sessionId default agent check',
    capturedAt: new Date().toISOString()
  }), 'utf8');
  const noSidRecall = await recallProjectMemories({ cwd: noSidWs, reason: 'post-compact', dataDir: noSidData });
  assert.match(noSidRecall.text, /Empty sessionId default agent check/, 'loadLatestCheckpoint without sessionId/agent must still read legacy proj-<primaryId:agent>.json');
  const trimAgentSid = `trim-agent-${Date.now()}`;
  await saveCompactionCheckpoint({ cwd: wsDir, sessionId: trimAgentSid, agent: ' claude ', task: 'Trimmed agent checkpoint check', dataDir });
  const trimAgentRecall = await recallProjectMemories({ cwd: wsDir, reason: 'post-compact', sessionId: trimAgentSid, agent: 'claude', dataDir });
  assert.match(trimAgentRecall.text, /Trimmed agent checkpoint check/);

  // 17. >MAX_PRUNE_BATCH expired checkpoints sweep batches of 8 cleanly and sets .last-prune once remainder < 8 (with isolated HOME/XDG_DATA_HOME)
  const swDb = fs.mkdtempSync(path.join(TMP_ROOT, 'db-sweep8-'));
  const swCpDir = path.join(swDb, '.compaction-checkpoints');
  fs.mkdirSync(swCpDir, { recursive: true });
  for (let i = 0; i < 9; i++) {
    const hex = i.toString(16).padStart(16, '0');
    fs.writeFileSync(path.join(swCpDir, `sess-${hex}.json`), JSON.stringify({ capturedAt: '2020-01-01T00:00:00Z', summary: 'old' }), 'utf8');
  }
  const prevSwEnv = { home: process.env.HOME, xdgData: process.env.XDG_DATA_HOME };
  const swFakeHome = path.join(TMP_ROOT, 'sw-fake-home');
  const swFakeXdg = path.join(TMP_ROOT, 'sw-fake-xdg');
  fs.mkdirSync(swFakeHome, { recursive: true });
  fs.mkdirSync(swFakeXdg, { recursive: true });
  process.env.HOME = swFakeHome;
  process.env.XDG_DATA_HOME = swFakeXdg;
  try {
    await saveCompactionCheckpoint({ cwd: wsDir, sessionId: 'sw-keep-1', agent: 'claude', task: 'Sweep batch 1', dataDir: swDb });
    const remAfterBatch1 = fs.readdirSync(swCpDir).filter((n) => /^sess-[0-9a-f]{16}\.json$/.test(n));
    assert.equal(remAfterBatch1.length, 2, 'First sweep should remove 8 expired files leaving 1 expired + 1 active');
    await saveCompactionCheckpoint({ cwd: wsDir, sessionId: 'sw-keep-1', agent: 'claude', task: 'Sweep batch 2', dataDir: swDb });
    const remAfterBatch2 = fs.readdirSync(swCpDir).filter((n) => /^sess-[0-9a-f]{16}\.json$/.test(n));
    assert.equal(remAfterBatch2.length, 1, 'Second sweep must remove remaining 9th expired file because .last-prune was deferred while expired.length===8');
    assert.equal(fs.existsSync(path.join(swCpDir, '.last-prune')), true, 'Once remainder < 8, .last-prune must be written');
  } finally {
    if (prevSwEnv.home === undefined) delete process.env.HOME; else process.env.HOME = prevSwEnv.home;
    if (prevSwEnv.xdgData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prevSwEnv.xdgData;
  }

  // 18. Anonymous (empty sessionId) saves are read-only and never create anonymous checkpoints that leak across tasks
  const anonSaveA = await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: '',
    agent: 'anon-iso',
    reason: 'manual-compact',
    task: 'Refactor legacy billing queue',
    savedObsIds: [301],
    memorixSessionId: 'mem-anon-old',
    sessionStartedAt: daysAgo(1),
    dataDir
  });
  const anonSaveB = await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: '',
    agent: 'anon-iso',
    reason: 'manual-compact',
    task: 'Build analytics funnel chart components',
    savedObsIds: [302],
    mergeExisting: true,
    dataDir
  });
  assert.equal(anonSaveA.ok, false);
  assert.equal(anonSaveB.ok, false);
  const anonRecall = await recallProjectMemories({ cwd: wsDir, reason: 'post-compact', sessionId: '', agent: 'anon-iso', dataDir });
  assert.doesNotMatch(anonRecall.text || '', /obs:301|obs:302/, 'Anonymous recalls must not see any persisted anonymous checkpoint');

  // 19. compactGuidance >6 keywords (keywords 7..12) must still match via guidanceFilterTerms when hasSessionFiles=true
  const deepCgSid = `deep-cg-${Date.now()}`;
  await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: deepCgSid,
    agent: 'claude',
    reason: 'manual-compact',
    task: 'Maintain exporter pipeline',
    compactGuidance: 'Alpha beta gamma delta epsilon zeta eta serializable invoice ledger locking',
    editedFiles: ['packages/billing/export.ts'],
    dataDir
  });
  const deepCgRecall = await recallProjectMemories({
    cwd: wsDir,
    prompt: 'continue',
    reason: 'post-compact',
    sessionId: deepCgSid,
    agent: 'claude',
    dataDir
  });
  assert.match(deepCgRecall.text, /obs:303/, 'compactGuidance keywords at positions 7..12 must still pass guidanceMatch under hasSessionFiles=true');
});

test('transcript-injected post-compact recall prevents duplicate firing when temp state is lost, and workspace files precede scratch files', async () => {
  const minAgo = (m) => new Date(Date.now() - m * 60 * 1000).toISOString();
  const wsDir = fs.mkdtempSync(path.join(TMP_ROOT, 'post-compact-dedupe-ws-'));
  fs.mkdirSync(path.join(wsDir, 'bot1-ETHUSD'), { recursive: true });
  const dataDir = await makeTempMemorixDataDir('local/post-compact-dedupe-ws', wsDir, { includeProjectObs: true });

  // 1. Workspace files must precede scratch/external files in editedFiles & summary
  const scratchA = path.join(TMP_ROOT, '.gemini', 'antigravity-cli', 'brain', 'sess-xyz', 'scratch', 'fetch_exness_m1.py');
  const scratchB = path.join(TMP_ROOT, '.gemini', 'antigravity-cli', 'brain', 'sess-xyz', 'scratch', 'benchmark_multisymbol.py');
  const repoA = path.join(wsDir, 'bot1-ETHUSD', 'common_eth_core.py');
  const repoB = path.join(wsDir, 'bot1-ETHUSD', 'backtest_tune_bot1_eth.py');
  const cpRes = await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'prio-sess-1',
    agent: 'antigravity',
    reason: 'in-flight-checkpoint',
    task: 'Tune bot1-ETHUSD lot sizing',
    editedFiles: [scratchA, scratchB, repoA, repoB],
    dataDir
  });
  assert.equal(cpRes.ok, true);
  assert.equal(cpRes.editedFiles[0], 'bot1-ETHUSD/common_eth_core.py');
  assert.equal(cpRes.editedFiles[1], 'bot1-ETHUSD/backtest_tune_bot1_eth.py');
  const repoIdx = cpRes.summary.indexOf('bot1-ETHUSD/common_eth_core.py');
  const scratchIdx = cpRes.summary.indexOf('fetch_exness_m1.py');
  assert.ok(repoIdx >= 0, 'Summary must include workspace repo file');
  if (scratchIdx >= 0) {
    assert.ok(repoIdx < scratchIdx, 'Summary must list workspace repo files before scratch/external paths');
  }

  // 1b. Relative scratch/tmp segments and >=15 external files must NOT evict workspace files,
  //     and recallProjectMemories (post-compact & context-gap) must still prioritize workspace files.
  const manyScratch = Array.from({ length: 16 }, (_, i) => path.join(TMP_ROOT, `ext-scratch-${i}.py`));
  const relScratch = path.join(wsDir, 'scratch', 'probe_tmp.py');
  const relTmp = path.join(wsDir, 'tmp', 'debug_dump.py');
  const wsObsDb = await makeTempMemorixDataDir('local/post-compact-prio-ws', wsDir, { includeProjectObs: false });
  {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(wsObsDb, 'memorix.db'));
    const insPrio = db.prepare(`
      INSERT INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, attachments, createdAt, projectId, status, source, visibility)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, 'active', 'mcp', 'team')
    `);
    insPrio.run(
      411,
      'eth-risk-core',
      'decision',
      'QuartzEthCore lot sizing guard',
      'Keep quartz_eth_core.py risk multiplier bounded under high volatility.',
      'quartz_eth_core.py lot sizing',
      JSON.stringify(['bot1-ETHUSD/quartz_eth_core.py']),
      'risk',
      minAgo(60),
      'local/post-compact-prio-ws'
    );
    // Insert 26 newer unrelated observations so obs:411 is pushed outside LIMIT 24 (cleanRecentAll) and LIMIT 4 (Recent),
    // ensuring both post-compact and context-gap MUST match obs:411 via prioritized workspace file FTS terms.
    for (let i = 0; i < 26; i++) {
      insPrio.run(
        412 + i,
        `unrelated-note-${i}`,
        'what-changed',
        `Unrelated telemetry housekeeping batch ${i}`,
        `Routine dashboard telemetry cleanup item ${i} with no trading overlap.`,
        `telemetry batch ${i}`,
        '[]',
        'telemetry',
        minAgo(30 - i),
        'local/post-compact-prio-ws'
      );
    }
    db.close();
  }
  const wsPrioFile = path.join(wsDir, 'bot1-ETHUSD', 'quartz_eth_core.py');
  const cpOverflow = await saveCompactionCheckpoint({
    cwd: wsDir,
    sessionId: 'prio-overflow-1',
    agent: 'antigravity',
    reason: 'in-flight-checkpoint',
    task: 'Adjust module limits',
    editedFiles: [relScratch, relTmp, wsPrioFile, ...manyScratch],
    dataDir: wsObsDb
  });
  assert.equal(cpOverflow.ok, true);
  assert.equal(cpOverflow.editedFiles[0], 'bot1-ETHUSD/quartz_eth_core.py', 'Workspace file must not be evicted by >=15 scratch/external files');
  assert.ok(cpOverflow.editedFiles.length === 15);
  assert.ok(cpOverflow.editedFiles.indexOf('bot1-ETHUSD/quartz_eth_core.py') < cpOverflow.editedFiles.length - 1);

  const pcPrioRecall = await recallProjectMemories({
    cwd: wsDir,
    prompt: 'continue',
    reason: 'post-compact',
    sessionId: 'prio-overflow-1',
    agent: 'antigravity',
    dataDir: wsObsDb
  });
  assert.match(pcPrioRecall.text, /obs:411/, 'post-compact recall must prioritize workspace file terms even with 14 trailing scratch files');

  const cgPrioRecall = await recallProjectMemories({
    cwd: wsDir,
    prompt: 'lúc trước chúng ta quyết định gì rồi?',
    reason: 'context-gap',
    sessionId: 'prio-overflow-1',
    agent: 'antigravity',
    dataDir: wsObsDb
  });
  assert.match(cgPrioRecall.text, /obs:411/, 'context-gap recall must prioritize workspace file terms over trailing scratch files');
  assert.ok(cgPrioRecall.matchedCount >= 1, 'context-gap recall must match obs:411 via FTS (non-vacuous), not Recent backfill');

  // 2. Antigravity: when temp state is missing/cleared, an already-injected [Memorix Recall — post-compact]
  //    SYSTEM_MESSAGE after CHECKPOINT must prevent duplicate post-compact recall, while a 2nd CHECKPOINT still fires.
  //    Also verify a SYSTEM_MESSAGE [Memorix Recall — ...] whose body mentions <CONTEXT_SUMMARY> is NOT misclassified as compaction.
  const agySid = `agy-dedupe-${Date.now()}`;
  const agyTr = makeTranscript([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: minAgo(20), content: '<USER_REQUEST>Tune bot1-ETHUSD lot sizing</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', timestamp: minAgo(19), tool_calls: [{ name: 'edit_file', args: { TargetFile: repoA } }] },
    { type: 'CHECKPOINT', step_index: 2, timestamp: minAgo(15) },
    { type: 'SYSTEM_MESSAGE', timestamp: minAgo(14), content: 'The following system message was injected by a PreInvocation hook:\n[Memorix Recall — post-compact | project: local/post-compact-dedupe-ws]\nĐã tự động nạp checkpoint trước lúc compact (mentions <CONTEXT_SUMMARY> and # Resuming from a compaction).' },
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', timestamp: minAgo(2), content: '<USER_REQUEST>cài rồi</USER_REQUEST>' }
  ]);
  const agyNoDup = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: agySid, transcriptPath: agyTr.file, cwd: wsDir, prompt: 'cài rồi'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.doesNotMatch(agyNoDup.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[Memorix Recall — post-compact/, 'Antigravity must NOT re-inject post-compact recall or misclassify recall SYSTEM_MESSAGE as compaction');

  // Append a 2nd CHECKPOINT -> now post-compact recall MUST fire once
  fs.appendFileSync(agyTr.file, [
    JSON.stringify({ type: 'PLANNER_RESPONSE', timestamp: minAgo(1), tool_calls: [{ name: 'edit_file', args: { TargetFile: repoB } }] }),
    JSON.stringify({ type: 'CHECKPOINT', step_index: 6, timestamp: minAgo(0) })
  ].join('\n') + '\n', 'utf8');
  const agySecond = runHook('templates/hooks/antigravity/memorix-gate.mjs', 'start', {
    conversationId: agySid, transcriptPath: agyTr.file, cwd: wsDir, prompt: 'continue'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(agySecond.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[Memorix Recall — post-compact\b/, 'Antigravity must fire post-compact recall for a newer CHECKPOINT #2');

  // 3. Claude & Codex: already-injected system recall after compact boundary prevents duplicate recall on lost temp state,
  //    AND subsequent compact #2 via SessionStart(compact) before boundary #2 flush preserves epoch 2 without double-firing.
  const clSid = `cl-dedupe-${Date.now()}`;
  const clTr = makeTranscript([
    { type: 'user', timestamp: minAgo(20), message: { role: 'user', content: 'Tune bot1-ETHUSD lot sizing' } },
    { type: 'assistant', timestamp: minAgo(19), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'cle1', name: 'Edit', input: { file_path: repoA } }] } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'cl-dd-1', timestamp: minAgo(15) },
    { type: 'system', subtype: 'hook_context', timestamp: minAgo(14), content: '', additionalContext: '<system-reminder>\nSessionStart:compact hook additional context: [Memorix Recall — post-compact | project: local/post-compact-dedupe-ws]\n</system-reminder>' },
    { type: 'user', timestamp: minAgo(2), message: { role: 'user', content: 'cài rồi' } }
  ]);
  const clNoDup = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: clSid, transcript_path: clTr.file, cwd: wsDir, prompt: 'cài rồi'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.doesNotMatch(clNoDup.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall/, 'Claude must NOT re-inject post-compact recall when transcript already has one after compact_boundary');

  // Compact #2 on Claude before boundary #2 is flushed must keep epoch 2 edits and not double-fire when boundary #2 lands
  fs.appendFileSync(clTr.file, [
    JSON.stringify({ type: 'user', timestamp: minAgo(1), message: { role: 'user', content: 'Refactor backtest_tune_bot1_eth.py epoch 2' } }),
    JSON.stringify({ type: 'assistant', timestamp: minAgo(1), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'cle2', name: 'Edit', input: { file_path: repoB } }] } })
  ].join('\n') + '\n', 'utf8');
  const clCompact2 = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: clSid, transcript_path: clTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  const clCompact2Text = clCompact2.hookSpecificOutput?.additionalContext || '';
  assert.match(clCompact2Text, /Refactor backtest_tune_bot1_eth\.py epoch 2/, 'Claude compact #2 after lost temp state must preserve epoch 2 task');
  assert.match(clCompact2Text, /backtest_tune_bot1_eth\.py/, 'Claude compact #2 must preserve epoch 2 edited file');
  fs.appendFileSync(clTr.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'cl-dd-2', timestamp: minAgo(0) }) + '\n', 'utf8');
  const clAfterBoundary2 = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: clSid, transcript_path: clTr.file, cwd: wsDir, prompt: 'continue'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.doesNotMatch(clAfterBoundary2.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall/, 'Claude must NOT double-fire post-compact when boundary #2 flushes after SessionStart(compact)');

  const cxSid = `cx-dedupe-${Date.now()}`;
  const cxTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(20), payload: { type: 'user_message', message: 'Tune bot1-ETHUSD lot sizing' } },
    { type: 'response_item', timestamp: minAgo(19), payload: { type: 'function_call', call_id: 'cxe1', name: 'write_file', arguments: JSON.stringify({ path: repoA }) } },
    { type: 'compacted', timestamp: minAgo(15), payload: { message: 'compact 1' } },
    { type: 'event_msg', timestamp: minAgo(14), payload: { type: 'system_message', content: '', text: '[Memorix Recall — post-compact | project: local/post-compact-dedupe-ws]' } },
    { type: 'event_msg', timestamp: minAgo(2), payload: { type: 'user_message', message: 'cài rồi' } }
  ]);
  const cxNoDup = runHook('templates/hooks/codex/memorix-gate.mjs', 'start', {
    session_id: cxSid, transcript_path: cxTr.file, cwd: wsDir, prompt: 'cài rồi'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.doesNotMatch(cxNoDup.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall/, 'Codex must NOT re-inject post-compact recall when transcript already has one after compacted');

  // Compact #2 on Codex before boundary #2 is flushed must keep epoch 2 edits and not double-fire when boundary #2 lands
  fs.appendFileSync(cxTr.file, [
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(1), payload: { type: 'user_message', message: 'Refactor backtest_tune_bot1_eth.py epoch 2' } }),
    JSON.stringify({ type: 'response_item', timestamp: minAgo(1), payload: { type: 'function_call', call_id: 'cxe2', name: 'write_file', arguments: JSON.stringify({ path: repoB }) } })
  ].join('\n') + '\n', 'utf8');
  const cxCompact2 = runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', {
    session_id: cxSid, transcript_path: cxTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  const cxCompact2Text = cxCompact2.hookSpecificOutput?.additionalContext || '';
  assert.match(cxCompact2Text, /Refactor backtest_tune_bot1_eth\.py epoch 2/, 'Codex compact #2 after lost temp state must preserve epoch 2 task');
  assert.match(cxCompact2Text, /backtest_tune_bot1_eth\.py/, 'Codex compact #2 must preserve epoch 2 edited file');
  fs.appendFileSync(cxTr.file, JSON.stringify({ type: 'compacted', timestamp: minAgo(0), payload: { message: 'compact 2' } }) + '\n', 'utf8');
  const cxAfterBoundary2 = runHook('templates/hooks/codex/memorix-gate.mjs', 'start', {
    session_id: cxSid, transcript_path: cxTr.file, cwd: wsDir, prompt: 'continue'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.doesNotMatch(cxAfterBoundary2.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall/, 'Codex must NOT double-fire post-compact when boundary #2 flushes after SessionStart(compact)');

  // 4. Assistant messages and tool_result steps quoting [Memorix Recall — ...] must NOT suppress post-compact recall
  const clQuoteSid = `cl-quote-${Date.now()}`;
  const clQuoteTr = makeTranscript([
    { type: 'user', timestamp: minAgo(20), message: { role: 'user', content: 'Debug memorix hook' } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'cl-q-1', timestamp: minAgo(15) },
    { type: 'assistant', timestamp: minAgo(14), message: { role: 'assistant', content: [{ type: 'text', text: '[Memorix Recall — post-compact | project: local/post-compact-dedupe-ws] quoted by assistant' }] } },
    { type: 'user', timestamp: minAgo(13), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '[Memorix Recall — post-compact | project: local/post-compact-dedupe-ws]' }] } }
  ]);
  const clQuoteRes = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: clQuoteSid, transcript_path: clQuoteTr.file, cwd: wsDir, prompt: 'continue'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(clQuoteRes.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall — post-compact\b/, 'Claude assistant/tool_result quoting marker must NOT suppress post-compact recall');

  const cxQuoteSid = `cx-quote-${Date.now()}`;
  const cxQuoteTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(20), payload: { type: 'user_message', message: 'Debug memorix hook' } },
    { type: 'compacted', timestamp: minAgo(15), payload: { message: 'compact 1' } },
    { type: 'event_msg', timestamp: minAgo(14), payload: { type: 'agent_message', message: '[Memorix Recall — post-compact | project: local/post-compact-dedupe-ws]' } },
    { type: 'response_item', timestamp: minAgo(13), payload: { type: 'function_call_output', output: '[Memorix Recall — post-compact | project: local/post-compact-dedupe-ws]' } }
  ]);
  const cxQuoteRes = runHook('templates/hooks/codex/memorix-gate.mjs', 'start', {
    session_id: cxQuoteSid, transcript_path: cxQuoteTr.file, cwd: wsDir, prompt: 'continue'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(cxQuoteRes.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall — post-compact\b/, 'Codex agent_message/function_call_output quoting marker must NOT suppress post-compact recall');

  // 5. Direct SessionStart(compact) on Claude & Codex right after temp state loss (NO intervening normal start)
  //    must NOT mistake compact #1 for a new compact and must preserve epoch 2 edits.
  const clDirectSid = `cl-direct-c2-${Date.now()}`;
  const clDirectTr = makeTranscript([
    { type: 'user', timestamp: minAgo(30), message: { role: 'user', content: 'Epoch 1 legacy task' } },
    { type: 'assistant', timestamp: minAgo(29), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'cld1', name: 'Edit', input: { file_path: repoA } }] } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'cl-dc-1', timestamp: minAgo(20) },
    { type: 'attachment', timestamp: minAgo(19), attachment: { content: 'UserPromptSubmit hook additional context: [Memorix Recall — post-compact | project: local/post-compact-dedupe-ws]' } },
    { type: 'user', timestamp: minAgo(5), message: { role: 'user', content: 'Epoch 2 direct compact task' } },
    { type: 'assistant', timestamp: minAgo(4), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'cld2', name: 'Edit', input: { file_path: repoB } }] } }
  ]);
  const clDirectC2 = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: clDirectSid, transcript_path: clDirectTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  const clDirectText = clDirectC2.hookSpecificOutput?.additionalContext || '';
  assert.match(clDirectText, /Epoch 2 direct compact task/, 'Claude direct compact #2 after lost temp state must preserve epoch 2');
  assert.match(clDirectText, /backtest_tune_bot1_eth\.py/);
  assert.doesNotMatch(clDirectText, /Epoch 1 legacy task/, 'Claude direct compact #2 must NOT revert to epoch 1');

  const cxDirectSid = `cx-direct-c2-${Date.now()}`;
  const cxDirectTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(30), payload: { type: 'user_message', message: 'Epoch 1 legacy task' } },
    { type: 'response_item', timestamp: minAgo(29), payload: { type: 'function_call', call_id: 'cxd1', name: 'write_file', arguments: JSON.stringify({ path: repoA }) } },
    { type: 'compacted', timestamp: minAgo(20), payload: { message: 'compact 1' } },
    { type: 'event_msg', timestamp: minAgo(19), payload: { type: 'system_message', text: '[Memorix Recall — post-compact | project: local/post-compact-dedupe-ws]' } },
    { type: 'event_msg', timestamp: minAgo(5), payload: { type: 'user_message', message: 'Epoch 2 direct compact task' } },
    { type: 'response_item', timestamp: minAgo(4), payload: { type: 'function_call', call_id: 'cxd2', name: 'write_file', arguments: JSON.stringify({ path: repoB }) } }
  ]);
  // Also verify source='resume' on Codex does NOT fire false post-compact when compact #1 was already handled in transcript
  const cxResume = runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', {
    session_id: cxDirectSid, transcript_path: cxDirectTr.file, cwd: wsDir, source: 'resume'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.deepEqual(cxResume, {}, 'Codex SessionStart(resume) must NOT treat handled compact #1 as new compaction');
  const cxDirectC2 = runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', {
    session_id: cxDirectSid, transcript_path: cxDirectTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  const cxDirectText = cxDirectC2.hookSpecificOutput?.additionalContext || '';
  assert.match(cxDirectText, /Epoch 2 direct compact task/, 'Codex direct compact #2 after lost temp state must preserve epoch 2');
  assert.match(cxDirectText, /backtest_tune_bot1_eth\.py/);
  assert.doesNotMatch(cxDirectText, /Epoch 1 legacy task/, 'Codex direct compact #2 must NOT revert to epoch 1');

  // 6. User step edge cases on Claude & Codex:
  //    (a) multi-part user step with <system-reminder> recall + real user prompt MUST advance lastLoadIdx;
  //    (b) user step with `hook additional context:` prefix (no <system-reminder>) MUST advance lastLoadIdx & not count as real user turn;
  //    (c) non-meta user step pasting raw `[Memorix Recall — post-compact ...]` MUST NOT suppress post-compact recall;
  //    (d) Codex response_item reasoning & message.role=assistant MUST NOT suppress post-compact recall.
  const clMultiSid = `cl-multi-${Date.now()}`;
  const clMultiTr = makeTranscript([
    { type: 'user', timestamp: minAgo(20), message: { role: 'user', content: 'Initial task' } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'cl-m-1', timestamp: minAgo(15) },
    {
      type: 'user',
      timestamp: minAgo(14),
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '<system-reminder>\n[Memorix Recall — post-compact | project: local/post-compact-dedupe-ws]\n</system-reminder>' },
          { type: 'text', text: 'tiếp tục làm phần eth' }
        ]
      }
    }
  ]);
  const clMultiNoDup = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: clMultiSid, transcript_path: clMultiTr.file, cwd: wsDir, prompt: 'cài rồi'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.doesNotMatch(clMultiNoDup.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall/, 'Claude multi-part user step with <system-reminder> recall must prevent duplicate post-compact recall');

  const clHookPrefSid = `cl-hp-${Date.now()}`;
  const clHookPrefTr = makeTranscript([
    { type: 'user', timestamp: minAgo(20), message: { role: 'user', content: 'Initial task' } },
    { type: 'assistant', timestamp: minAgo(19), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'hp1', name: 'Edit', input: { file_path: repoA } }] } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'cl-hp-1', timestamp: minAgo(15) },
    { type: 'user', timestamp: minAgo(14), message: { role: 'user', content: 'UserPromptSubmit hook additional context: [Memorix Recall — post-compact | project: local/post-compact-dedupe-ws]' } }
  ]);
  const clHookPrefNoDup = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: clHookPrefSid, transcript_path: clHookPrefTr.file, cwd: wsDir, prompt: 'cài rồi'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.doesNotMatch(clHookPrefNoDup.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall/, 'Claude user step with hook additional context prefix must prevent duplicate post-compact recall');
  const clHookPrefStop = runHook('templates/hooks/claude/memorix-gate.mjs', 'stop', {
    session_id: clHookPrefSid, transcript_path: clHookPrefTr.file, cwd: wsDir
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.equal(clHookPrefStop.decision, 'block', 'Claude user step with hook additional context prefix must NOT split current turn (isRealUserTurnStart === false)');

  const clRawPasteSid = `cl-raw-${Date.now()}`;
  const clRawPasteTr = makeTranscript([
    { type: 'user', timestamp: minAgo(20), message: { role: 'user', content: 'Initial task' } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'cl-r-1', timestamp: minAgo(15) },
    { type: 'user', timestamp: minAgo(14), message: { role: 'user', content: '[Memorix Recall — post-compact | project: local/post-compact-dedupe-ws] user pasted raw text' } }
  ]);
  const clRawPasteRes = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: clRawPasteSid, transcript_path: clRawPasteTr.file, cwd: wsDir, prompt: 'continue'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(clRawPasteRes.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall — post-compact\b/, 'Claude raw user paste of marker without wrapper must NOT suppress post-compact recall');

  const cxRawAndReasonSid = `cx-rr-${Date.now()}`;
  const cxRawAndReasonTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(20), payload: { type: 'user_message', message: 'Initial task' } },
    { type: 'compacted', timestamp: minAgo(15), payload: { message: 'compact 1' } },
    { type: 'response_item', timestamp: minAgo(14), payload: { type: 'reasoning', content: [{ type: 'reasoning_text', text: '[Memorix Recall — post-compact | project: local/post-compact-dedupe-ws]' }] } },
    { type: 'event_msg', timestamp: minAgo(13), message: { role: 'assistant', content: '[Memorix Recall — post-compact | project: local/post-compact-dedupe-ws]' } },
    { type: 'event_msg', timestamp: minAgo(12), payload: { type: 'user_message', message: '[Memorix Recall — post-compact | project: local/post-compact-dedupe-ws] user pasted raw' } }
  ]);
  const cxRawAndReasonRes = runHook('templates/hooks/codex/memorix-gate.mjs', 'start', {
    session_id: cxRawAndReasonSid, transcript_path: cxRawAndReasonTr.file, cwd: wsDir, prompt: 'continue'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.match(cxRawAndReasonRes.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall — post-compact\b/, 'Codex reasoning/assistant/raw user paste must NOT suppress post-compact recall');

  // 7. /compact immediately after SessionStart(compact) when boundary #1 flushed without recall step in transcript
  //    must still sync lastCompactIdx/compactCount so compact #2 preserves epoch 2 and does not double-fire.
  const clCmdSyncSid = `cl-cmdsync-${Date.now()}`;
  const clCmdSyncTr = makeTranscript([
    { type: 'user', timestamp: minAgo(30), message: { role: 'user', content: 'Epoch 1 task' } },
    { type: 'assistant', timestamp: minAgo(29), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'cs1', name: 'Edit', input: { file_path: repoA } }] } }
  ]);
  // Compact #1 fires before boundary #1 is written (sets awaitingCompactBoundary=true)
  runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: clCmdSyncSid, transcript_path: clCmdSyncTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  // Boundary #1 flushes (no recall step recorded in transcript), user works on Epoch 2, then immediately runs /compact
  fs.appendFileSync(clCmdSyncTr.file, [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'cl-cs-1', timestamp: minAgo(20) }),
    JSON.stringify({ type: 'user', timestamp: minAgo(5), message: { role: 'user', content: 'Epoch 2 right before /compact' } }),
    JSON.stringify({ type: 'assistant', timestamp: minAgo(4), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'cs2', name: 'Edit', input: { file_path: repoB } }] } })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: clCmdSyncSid, transcript_path: clCmdSyncTr.file, cwd: wsDir, prompt: '/compact focus on epoch 2'
  }, { MEMORIX_DATA_DIR: dataDir });
  const clCmdSyncC2 = runHook('templates/hooks/claude/memorix-gate.mjs', 'compact', {
    session_id: clCmdSyncSid, transcript_path: clCmdSyncTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  const clCmdSyncText = clCmdSyncC2.hookSpecificOutput?.additionalContext || '';
  assert.match(clCmdSyncText, /Epoch 2 right before \/compact/, 'Claude compact #2 after /compact sync must preserve epoch 2');
  assert.match(clCmdSyncText, /backtest_tune_bot1_eth\.py/);
  fs.appendFileSync(clCmdSyncTr.file, JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'cl-cs-2', timestamp: minAgo(0) }) + '\n', 'utf8');
  const clCmdSyncAfterB2 = runHook('templates/hooks/claude/memorix-gate.mjs', 'start', {
    session_id: clCmdSyncSid, transcript_path: clCmdSyncTr.file, cwd: wsDir, prompt: 'continue'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.doesNotMatch(clCmdSyncAfterB2.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall/, 'Claude must NOT double-fire post-compact after boundary #2 flushes');

  // Same Block 7 regression for Codex
  const cxCmdSyncSid = `cx-cmdsync-${Date.now()}`;
  const cxCmdSyncTr = makeTranscript([
    { type: 'event_msg', timestamp: minAgo(30), payload: { type: 'user_message', message: 'Epoch 1 task' } },
    { type: 'response_item', timestamp: minAgo(29), payload: { type: 'function_call', call_id: 'cxcs1', name: 'write_file', arguments: JSON.stringify({ path: repoA }) } }
  ]);
  runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', {
    session_id: cxCmdSyncSid, transcript_path: cxCmdSyncTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  fs.appendFileSync(cxCmdSyncTr.file, [
    JSON.stringify({ type: 'compacted', timestamp: minAgo(20), payload: { message: 'compact 1' } }),
    JSON.stringify({ type: 'event_msg', timestamp: minAgo(5), payload: { type: 'user_message', message: 'Epoch 2 right before /compact' } }),
    JSON.stringify({ type: 'response_item', timestamp: minAgo(4), payload: { type: 'function_call', call_id: 'cxcs2', name: 'write_file', arguments: JSON.stringify({ path: repoB }) } })
  ].join('\n') + '\n', 'utf8');
  runHook('templates/hooks/codex/memorix-gate.mjs', 'start', {
    session_id: cxCmdSyncSid, transcript_path: cxCmdSyncTr.file, cwd: wsDir, prompt: '/compact focus on epoch 2'
  }, { MEMORIX_DATA_DIR: dataDir });
  const cxCmdSyncC2 = runHook('templates/hooks/codex/memorix-gate.mjs', 'compact', {
    session_id: cxCmdSyncSid, transcript_path: cxCmdSyncTr.file, cwd: wsDir, source: 'compact'
  }, { MEMORIX_DATA_DIR: dataDir });
  const cxCmdSyncText = cxCmdSyncC2.hookSpecificOutput?.additionalContext || '';
  assert.match(cxCmdSyncText, /Epoch 2 right before \/compact/, 'Codex compact #2 after /compact sync must preserve epoch 2');
  assert.match(cxCmdSyncText, /backtest_tune_bot1_eth\.py/);
  fs.appendFileSync(cxCmdSyncTr.file, JSON.stringify({ type: 'compacted', timestamp: minAgo(0), payload: { message: 'compact 2' } }) + '\n', 'utf8');
  const cxCmdSyncAfterB2 = runHook('templates/hooks/codex/memorix-gate.mjs', 'start', {
    session_id: cxCmdSyncSid, transcript_path: cxCmdSyncTr.file, cwd: wsDir, prompt: 'continue'
  }, { MEMORIX_DATA_DIR: dataDir });
  assert.doesNotMatch(cxCmdSyncAfterB2.hookSpecificOutput?.additionalContext || '', /\[Memorix Recall/, 'Codex must NOT double-fire post-compact after boundary #2 flushes');
});
