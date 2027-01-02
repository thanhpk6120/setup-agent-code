import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import * as U from '../core/lib/util.mjs';
import { apply, __testing } from '../templates/dsh/local-plugins/memorix-gate.js';

const TMP_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memorix-gate-')));
after(() => { try { if (fs.existsSync(TMP_ROOT)) U.trash(TMP_ROOT); } catch {} });

const daysAgo = (d) => new Date(Date.now() - d * 24 * 3_600_000).toISOString();

async function makeDataDir(cwd, projectId = 'org/dsh-app') {
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'data-'));
  const db = new DatabaseSync(path.join(dataDir, 'memorix.db'));
  db.exec(`
    CREATE TABLE observations (
      id INTEGER PRIMARY KEY, entityName TEXT, type TEXT, title TEXT, narrative TEXT,
      facts TEXT, filesModified TEXT, concepts TEXT, attachments TEXT, createdAt TEXT,
      projectId TEXT, status TEXT, source TEXT, visibility TEXT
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
  const ins = db.prepare(`INSERT INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, attachments, createdAt, projectId, status, source, visibility)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)`);
  ins.run(101, 'auth', 'decision', 'Use JWT RS256 for API auth', 'Decided to rotate RS256 keys monthly and avoid HS256 shared secrets.', 'RS256 rotation', '["src/auth.mjs"]', 'auth,jwt', daysAgo(2), projectId, 'active', 'agent', 'project');
  ins.run(106, 'user-profile', 'discovery', 'Prefers concise Vietnamese answers', 'Senior engineer preferring direct root-cause analysis.', '', '[]', '', daysAgo(2), projectId, 'active', 'agent', 'personal');
  db.close();
  fs.writeFileSync(path.join(dataDir, '.project-aliases.json'), JSON.stringify({
    version: 1,
    groups: [{ canonical: projectId, aliases: [projectId], rootPaths: [cwd.replace(/\\/g, '/').toLowerCase()] }]
  }), 'utf8');
  return dataDir;
}

function withEnv(overrides, fn) {
  const keys = Object.keys(overrides);
  const previous = new Map(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) {
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function makeHarness(cwd) {
  const handlers = new Map();
  const state = { cwd };
  const ctx = {
    logger: { info() {}, warn() {} },
    get(name) {
      if (name === 'workingDirectory') return { get: () => state.cwd };
      return undefined;
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    }
  };
  apply(ctx);
  return { handlers, ctx, setCwd(next) { state.cwd = next; } };
}

function makeAgent(id, cwd) {
  const steered = [];
  return {
    agent: { session: { id, header: { cwd } }, steer(message) { steered.push(message); } },
    steered
  };
}

async function preStep(harness, agent, prompt, { turn = 1, step = 1, source = { kind: 'user' } } = {}) {
  const messages = prompt ? [{ id: `u-${turn}-${step}`, role: 'user', content: [{ type: 'text', text: prompt }], source }] : [];
  let decision = { kind: 'enter', messages };
  for (const handler of harness.handlers.get('agent/pre-step') || []) {
    decision = await handler({ agent, messages, turn, step }, async () => decision);
  }
  return decision;
}

function textOf(decision) {
  return (decision.messages || [])
    .filter((m) => m?.source?.kind === 'memorix-gate')
    .map((m) => (Array.isArray(m.content) ? m.content.map((b) => b?.text || '').join('\n') : ''))
    .join('\n');
}

async function waitFor(fn, ms = 800) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

test('dsh memorix-gate injects session-start and context-gap recall and skips trivial prompts', async () => {
  const repo = fs.mkdtempSync(path.join(TMP_ROOT, 'repo-'));
  const dataDir = await makeDataDir(repo);
  await withEnv({
    MEMORIX_DATA_DIR: dataDir,
    MEMORIX_AUTO_RECALL: undefined,
    MEMORIX_GATE_ENABLED: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined
  }, async () => {
    const harness = makeHarness(repo);
    const { agent } = makeAgent(`dsh-start-${Date.now()}`, repo);

    const greet = await preStep(harness, agent, 'hi', { step: 1 });
    assert.equal(textOf(greet), '', 'trivial greeting must not consume session-start recall');

    const start = await preStep(harness, agent, 'fix JWT auth token bug', { step: 2 });
    const startText = textOf(start);
    assert.match(startText, /\[Memorix Recall — session-start \| project: org\/dsh-app\]/);
    assert.match(startText, /obs:101/);

    const normal = await preStep(harness, agent, 'run the unit tests now', { step: 3 });
    const normalText = textOf(normal);
    assert.doesNotMatch(normalText, /\[Memorix Recall/, 'normal follow-up turn must not re-recall full memory');
    assert.match(normalText, /^\[Memorix Goal\] Mục tiêu: fix JWT auth token bug/, 'normal turn must carry only the goal anchor');

    const gap = await preStep(harness, agent, 'quên context rồi, lần trước JWT thế nào?', { step: 4 });
    assert.match(textOf(gap), /\[Memorix Recall — context-gap \| project: org\/dsh-app\]/);
  });
});

test('dsh memorix-gate saves checkpoint before compaction and injects post-compact recall once', async () => {
  const repo = fs.mkdtempSync(path.join(TMP_ROOT, 'repo-'));
  const dataDir = await makeDataDir(repo);
  await withEnv({
    MEMORIX_DATA_DIR: dataDir,
    MEMORIX_AUTO_RECALL: undefined,
    MEMORIX_GATE_ENABLED: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined
  }, async () => {
    const harness = makeHarness(repo);
    const { agent } = makeAgent(`dsh-compact-${Date.now()}`, repo);
    await preStep(harness, agent, 'update auth flow and rotate keys', { step: 1 });

    const toolResult = { isError: false, content: [{ type: 'text', text: 'written' }] };
    for (const handler of harness.handlers.get('tools/result') || []) {
      await handler({ agent, name: 'write', arguments: { file_path: 'src/auth.js' } }, toolResult);
    }
    await waitFor(() => fs.readdirSync(path.join(dataDir, '.compaction-checkpoints')).some((f) => f.endsWith('.json')));

    for (const handler of harness.handlers.get('session/event') || []) {
      await handler(agent.session, { type: 'compaction/start', compactionId: 'c1', turn: 1 });
    }
    const post = await preStep(harness, agent, 'continue after compact', { step: 2 });
    const postText = textOf(post);
    assert.match(postText, /\[Memorix Recall — post-compact \| project: org\/dsh-app\]/);
    assert.match(postText, /update auth flow and rotate keys/);
    assert.match(postText, /src\/auth\.js/);

    const next = await preStep(harness, agent, 'ok proceed', { step: 3 });
    assert.doesNotMatch(textOf(next), /\[Memorix Recall — post-compact/, 'post-compact recall must inject exactly once');
    assert.match(textOf(next), /^\[Memorix Goal\]/);
  });
});

test('dsh memorix-gate reminds once on unsaved edits and clears on memorix save', async () => {
  const repo = fs.mkdtempSync(path.join(TMP_ROOT, 'repo-'));
  const dataDir = await makeDataDir(repo);
  await withEnv({
    MEMORIX_DATA_DIR: dataDir,
    MEMORIX_AUTO_RECALL: undefined,
    MEMORIX_GATE_ENABLED: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined
  }, async () => {
    const harness = makeHarness(repo);
    const { agent, steered } = makeAgent(`dsh-remind-${Date.now()}`, repo);
    const result = { isError: false, content: [{ type: 'text', text: 'ok' }] };
    for (const handler of harness.handlers.get('tools/result') || []) {
      await handler({ agent, name: 'edit', arguments: { file_path: 'src/app.js' } }, result);
    }
    for (const handler of harness.handlers.get('agent/turn-stopping') || []) {
      await handler({ agent, turn: 1 });
    }
    assert.equal(steered.length, 1, 'dirty turn must steer one save reminder');
    assert.match(steered[0].content[0].text, /memorix_store/);

    for (const handler of harness.handlers.get('agent/turn-stopping') || []) {
      await handler({ agent, turn: 2 });
    }
    assert.equal(steered.length, 1, 'reminder must not loop forever');

    const { agent: agent2, steered: steered2 } = makeAgent(`dsh-save-${Date.now()}`, repo);
    for (const handler of harness.handlers.get('tools/result') || []) {
      await handler({ agent: agent2, name: 'write', arguments: { file_path: 'src/app.js' } }, result);
      await handler({ agent: agent2, name: 'memorix__memorix_store', arguments: { title: 'x' } }, result);
    }
    for (const handler of harness.handlers.get('agent/turn-stopping') || []) {
      await handler({ agent: agent2, turn: 1 });
    }
    assert.equal(steered2.length, 0, 'memorix_store must clear dirty state');
  });
});

test('dsh memorix-gate ignores failed compaction and refreshes cwd after directory change', async () => {
  const repo1 = fs.mkdtempSync(path.join(TMP_ROOT, 'repo1-'));
  const repo2 = fs.mkdtempSync(path.join(TMP_ROOT, 'repo2-'));
  const dataDir = await makeDataDir(repo1, 'org/dsh-app');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'memorix.db'));
  db.prepare(`INSERT INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, attachments, createdAt, projectId, status, source, visibility)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)`).run(202, 'deploy', 'decision', 'Shift traffic to blue-green', 'Use blue-green deployment for zero downtime.', 'blue-green', '["deploy.yml"]', 'deploy', daysAgo(1), 'org/dsh-app2', 'active', 'agent', 'project');
  db.close();
  const aliases = JSON.parse(fs.readFileSync(path.join(dataDir, '.project-aliases.json'), 'utf8'));
  aliases.groups.push({ canonical: 'org/dsh-app2', aliases: ['org/dsh-app2'], rootPaths: [repo2.replace(/\\/g, '/').toLowerCase()] });
  fs.writeFileSync(path.join(dataDir, '.project-aliases.json'), JSON.stringify(aliases), 'utf8');

  await withEnv({
    MEMORIX_DATA_DIR: dataDir,
    MEMORIX_AUTO_RECALL: undefined,
    MEMORIX_GATE_ENABLED: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined
  }, async () => {
    const harness = makeHarness(repo1);
    const { agent } = makeAgent(`dsh-edge-${Date.now()}`, repo1);
    await preStep(harness, agent, 'fix auth flow', { step: 1 });

    for (const handler of harness.handlers.get('session/event') || []) {
      await handler(agent.session, { type: 'compaction/start', data: { compactionId: 'c-fail', turn: 1 } });
      await handler(agent.session, { type: 'compaction/end', data: { compactionId: 'c-fail', turn: 1, error: 'boom' } });
    }
    const afterFailed = await preStep(harness, agent, 'continue', { step: 2 });
    assert.doesNotMatch(textOf(afterFailed), /\[Memorix Recall — post-compact/, 'failed compaction must not trigger post-compact recall');

    harness.setCwd(repo2);
    for (const handler of harness.handlers.get('session/event') || []) {
      await handler(agent.session, { type: 'workspace-root/change', data: { cwd: repo2 } });
      await handler(agent.session, { type: 'compaction/start', data: { compactionId: 'c-ok', turn: 2 } });
      await handler(agent.session, { type: 'compaction/end', data: { compactionId: 'c-ok', turn: 2 } });
    }
    const post = await preStep(harness, agent, 'continue', { step: 3 });
    assert.match(textOf(post), /\[Memorix Recall — post-compact \| project: org\/dsh-app2\]/);
  });
});

test('dsh memorix-gate accumulates assistant notes across pre-step payloads and checkpoints them', async () => {
  const repo = fs.mkdtempSync(path.join(TMP_ROOT, 'repo-'));
  const dataDir = await makeDataDir(repo);
  await withEnv({
    MEMORIX_DATA_DIR: dataDir,
    MEMORIX_AUTO_RECALL: undefined,
    MEMORIX_GATE_ENABLED: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined
  }, async () => {
    const harness = makeHarness(repo);
    const { agent } = makeAgent(`dsh-notes-${Date.now()}`, repo);
    const assistantText = 'Implemented rotating RS256 keys and updated the auth flow tests carefully.';
    const assistantMessages = [
      { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'update auth flow and rotate keys' }], source: { kind: 'user' } },
      { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: assistantText }] }
    ];
    for (const handler of harness.handlers.get('agent/pre-step') || []) {
      await handler(
        { agent, messages: assistantMessages, turn: 1, step: 1 },
        async () => ({ kind: 'enter', messages: assistantMessages })
      );
    }
    // A following pre-step containing only the user message must not wipe the captured note.
    await preStep(harness, agent, 'run the checks now', { step: 2 });

    for (const handler of harness.handlers.get('session/event') || []) {
      await handler(agent.session, { type: 'compaction/start', compactionId: 'c-notes', turn: 1 });
    }
    const cpDir = path.join(dataDir, '.compaction-checkpoints');
    const hasCheckpoint = await waitFor(() => {
      try {
        return fs.readdirSync(cpDir).some((f) => f.endsWith('.json'));
      } catch {
        return false;
      }
    });
    assert.equal(hasCheckpoint, true, 'compaction checkpoint must be written');
    const cpFile = fs.readdirSync(cpDir).filter((f) => f.endsWith('.json')).sort().pop();
    const rec = JSON.parse(fs.readFileSync(path.join(cpDir, cpFile), 'utf8'));
    assert.ok(Array.isArray(rec.assistantNotes), 'assistantNotes must be an array');
    assert.ok(rec.assistantNotes.some((note) => note.includes(assistantText)), 'assistant note must be captured and retained');
  });
});

test('dsh memorix-gate resets epoch notes on first real task after compaction', async () => {
  const repo = fs.mkdtempSync(path.join(TMP_ROOT, 'repo-'));
  const dataDir = await makeDataDir(repo);
  await withEnv({
    MEMORIX_DATA_DIR: dataDir,
    MEMORIX_AUTO_RECALL: undefined,
    MEMORIX_GATE_ENABLED: undefined,
    REVIEW_GATE_READONLY: undefined,
    REVIEW_GATE_WORKER: undefined,
    REVIEW_GATE_SKIP: undefined
  }, async () => {
    const harness = makeHarness(repo);
    const { agent } = makeAgent(`dsh-epoch-${Date.now()}`, repo);
    const noteA = 'Task A assistant note that must not leak into the next epoch.';
    const noteB = 'Task B assistant note captured after the epoch reset.';
    const dispatchPre = async (messages, turn = 1, step = 1) => {
      for (const handler of harness.handlers.get('agent/pre-step') || []) {
        await handler(
          { agent, messages, turn, step },
          async () => ({ kind: 'enter', messages })
        );
      }
    };
    const dispatchTool = async (filePath) => {
      for (const handler of harness.handlers.get('tools/result') || []) {
        await handler(
          { agent, name: 'write', arguments: { file_path: filePath } },
          { isError: false, content: [{ type: 'text', text: 'written' }] }
        );
      }
    };
    const cpDir = path.join(dataDir, '.compaction-checkpoints');
    const readLatestCp = () => {
      try {
        const files = fs.readdirSync(cpDir).filter((f) => f.endsWith('.json')).sort();
        return files.length ? JSON.parse(fs.readFileSync(path.join(cpDir, files[files.length - 1]), 'utf8')) : null;
      } catch {
        return null;
      }
    };

    await dispatchPre([
      { id: 'u-a', role: 'user', content: [{ type: 'text', text: 'Task A goal request' }], source: { kind: 'user' } },
      { id: 'a-a', role: 'assistant', content: [{ type: 'text', text: noteA }] }
    ], 1, 1);
    for (const handler of harness.handlers.get('session/event') || []) {
      await handler(agent.session, { type: 'compaction/start', compactionId: 'c-epoch', turn: 1 });
    }
    await dispatchPre([
      { id: 'a-a', role: 'assistant', content: [{ type: 'text', text: noteA }] },
      { id: 'u-b', role: 'user', content: [{ type: 'text', text: 'Task B concrete request' }], source: { kind: 'user' } }
    ], 2, 1);
    await dispatchTool('src/epoch-b1.js');
    const resetWritten = await waitFor(() => {
      const rec = readLatestCp();
      return Boolean(rec && rec.task === 'Task B concrete request' && Array.isArray(rec.assistantNotes)
        && !rec.assistantNotes.some((note) => String(note).includes(noteA)));
    }, 1500);
    assert.equal(resetWritten, true, 'first real task after compact must clear old epoch assistant notes');
    const afterReset = readLatestCp();
    assert.equal(afterReset.task, 'Task B concrete request');
    assert.ok(!(afterReset.assistantNotes || []).some((note) => String(note).includes(noteA)));

    await dispatchPre([
      { id: 'a-a', role: 'assistant', content: [{ type: 'text', text: noteA }] },
      { id: 'u-b', role: 'user', content: [{ type: 'text', text: 'Task B concrete request' }], source: { kind: 'user' } },
      { id: 'a-b', role: 'assistant', content: [{ type: 'text', text: noteB }] }
    ], 2, 2);
    await dispatchTool('src/epoch-b2.js');
    const noteBWritten = await waitFor(() => {
      const rec = readLatestCp();
      return Boolean(rec && Array.isArray(rec.assistantNotes) && rec.assistantNotes.some((note) => String(note).includes(noteB)));
    }, 1500);
    assert.equal(noteBWritten, true, 'new epoch must capture assistant notes after the reset floor');
    const finalCp = readLatestCp();
    assert.ok(finalCp.assistantNotes.some((note) => String(note).includes(noteB)));
    assert.ok(!finalCp.assistantNotes.some((note) => String(note).includes(noteA)), 'old epoch note must stay gone');
  });
});

test('dsh memorix-gate normalizes DSH Memorix tool names', () => {
  assert.equal(__testing.normalizeMemorixToolName('memorix__memorix_store'), 'store');
  assert.equal(__testing.normalizeMemorixToolName('memorix_project_context'), 'project_context');
  assert.equal(__testing.normalizeMemorixToolName('mcp__memorix__memorix_search'), 'search');
  assert.equal(__testing.normalizeMemorixToolName('memorix__add_observations'), 'add_observations');
  assert.equal(__testing.isMemorixTool('memorix__memorix_store'), true);
  assert.equal(__testing.isMemorixTool('write'), false);
});
