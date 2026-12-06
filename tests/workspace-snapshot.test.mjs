import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as U from '../core/lib/util.mjs';
import { buildWorkspaceSnapshot } from '../templates/hooks/common/workspace-snapshot.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sac-ws-snap-'));

after(() => {
  if (fs.existsSync(TMP_ROOT)) {
    try { U.trash(TMP_ROOT); } catch {}
  }
});

test('buildWorkspaceSnapshot returns <=1.5 KB summary for a project directory', () => {
  const proj = path.join(TMP_ROOT, 'demo-app');
  fs.mkdirSync(path.join(proj, 'src', 'utils'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'node_modules', 'ignored'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({
    name: 'demo-app',
    scripts: { dev: 'vite', test: 'vitest', build: 'tsc' }
  }));
  fs.writeFileSync(path.join(proj, 'src', 'index.ts'), 'export const x = 1;\n');

  const snap = buildWorkspaceSnapshot(proj);
  assert.ok(snap.startsWith('[Workspace Snapshot] demo-app'));
  assert.match(snap, /npm scripts: dev, test, build/);
  assert.match(snap, /src\//);
  assert.doesNotMatch(snap, /node_modules/);
  assert.ok(Buffer.byteLength(snap, 'utf8') <= 1500);
});

test('buildWorkspaceSnapshot returns empty string for non-project or home directory', () => {
  const emptyDir = path.join(TMP_ROOT, 'empty-dir');
  fs.mkdirSync(emptyDir, { recursive: true });
  assert.equal(buildWorkspaceSnapshot(emptyDir), '');
  assert.equal(buildWorkspaceSnapshot(os.homedir()), '');
});

test('standalone workspace-snapshot hooks emit valid JSON for Antigravity and Claude/Codex', () => {
  const hooksDir = path.join(TMP_ROOT, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.copyFileSync(
    path.join(ROOT, 'templates', 'hooks', 'common', 'workspace-snapshot.mjs'),
    path.join(hooksDir, 'workspace-snapshot-core.mjs')
  );
  fs.copyFileSync(
    path.join(ROOT, 'templates', 'hooks', 'antigravity', 'workspace-snapshot.mjs'),
    path.join(hooksDir, 'agy-snap.mjs')
  );
  fs.copyFileSync(
    path.join(ROOT, 'templates', 'hooks', 'claude', 'workspace-snapshot.mjs'),
    path.join(hooksDir, 'claude-snap.mjs')
  );

  const cleanEnv = { ...process.env };
  delete cleanEnv.REVIEW_GATE_READONLY;
  delete cleanEnv.WORKSPACE_SNAPSHOT_ENABLED;
  delete cleanEnv.WORKSPACE_SNAPSHOT_FORCE;

  const stateDir = path.join(TMP_ROOT, 'snap-state');
  const agyEnv = { ...cleanEnv, WORKSPACE_SNAPSHOT_STATE_DIR: stateDir };
  const agyRes = spawnSync(process.execPath, [path.join(hooksDir, 'agy-snap.mjs')], {
    input: JSON.stringify({ cwd: ROOT, conversationId: 'conv-test-1' }),
    env: agyEnv,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true
  });
  assert.equal(agyRes.status, 0);
  const agyJson = JSON.parse(agyRes.stdout.trim());
  assert.match(agyJson.injectSteps[0].systemMessage.systemMessage, /\[Workspace Snapshot\]/);

  // Second PreInvocation for same conversationId is deduped to {}
  const agyRes2 = spawnSync(process.execPath, [path.join(hooksDir, 'agy-snap.mjs')], {
    input: JSON.stringify({ cwd: ROOT, conversationId: 'conv-test-1' }),
    env: agyEnv,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true
  });
  assert.equal(agyRes2.status, 0);
  assert.deepEqual(JSON.parse(agyRes2.stdout.trim()), {});

  const claudeRes = spawnSync(process.execPath, [path.join(hooksDir, 'claude-snap.mjs')], {
    input: JSON.stringify({ cwd: ROOT }),
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true
  });
  assert.equal(claudeRes.status, 0);
  const claudeJson = JSON.parse(claudeRes.stdout.trim());
  assert.equal(claudeJson.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(claudeJson.hookSpecificOutput.additionalContext, /\[Workspace Snapshot\]/);

  // Disabled via REVIEW_GATE_READONLY=1 or payload agent_type='advisor-readonly' returns {}
  const roRes = spawnSync(process.execPath, [path.join(hooksDir, 'agy-snap.mjs')], {
    input: JSON.stringify({ cwd: ROOT, conversationId: 'conv-ro-1' }),
    env: { ...agyEnv, REVIEW_GATE_READONLY: '1' },
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true
  });
  assert.equal(roRes.status, 0);
  assert.deepEqual(JSON.parse(roRes.stdout.trim()), {});

  const roPayloadRes = spawnSync(process.execPath, [path.join(hooksDir, 'claude-snap.mjs')], {
    input: JSON.stringify({ cwd: ROOT, agent_type: 'advisor-readonly' }),
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true
  });
  assert.equal(roPayloadRes.status, 0);
  assert.deepEqual(JSON.parse(roPayloadRes.stdout.trim()), {});

  // Malformed/truncated stdin JSON fails open with {} without bypassing guards
  const badJsonRes = spawnSync(process.execPath, [path.join(hooksDir, 'agy-snap.mjs')], {
    input: '{"cwd": "truncated',
    env: agyEnv,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true
  });
  assert.equal(badJsonRes.status, 0);
  assert.deepEqual(JSON.parse(badJsonRes.stdout.trim()), {});

  // Verify OpenCode v2 plugin uses `id:` and OMP extension resets on `session_start`
  const ocSrc = fs.readFileSync(path.join(ROOT, 'templates', 'hooks', 'opencode', 'workspace-snapshot.js'), 'utf8');
  assert.match(ocSrc, /\bid:\s*'workspace-snapshot'/);
  const ompSrc = fs.readFileSync(path.join(ROOT, 'templates', 'hooks', 'omp', 'workspace-snapshot.ts'), 'utf8');
  assert.match(ompSrc, /pi\.on\('session_start'/);
});
