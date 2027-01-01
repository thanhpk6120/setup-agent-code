import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(ROOT, 'templates', 'hooks', 'claude', 'orchestrator-gate.mjs');

function makeEnv(extra = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-gate-test-'));
  return {
    tmp,
    env: {
      ...process.env,
      ORCHESTRATOR_CACHE_DIR: path.join(tmp, 'cache'),
      ORCHESTRATOR_CONFIG: path.join(tmp, 'no-config.json'),
      CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
      ORCHESTRATOR_WORKER: '0',
      REVIEW_GATE_READONLY: '0',
      REVIEW_GATE_SKIP: '0',
      ORCHESTRATOR_GATE_DISABLED: '0',
      ...extra
    }
  };
}

function run(payload, env) {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env
  });
  const out = res.stdout.trim();
  return { status: res.status, json: out ? JSON.parse(out) : null, stdout: out, stderr: res.stderr };
}

const SESSION = 'gate-test-session-1';
const CWD = process.cwd();

function edit(file, tool = 'Edit') {
  return {
    hook_event_name: 'PreToolUse',
    session_id: SESSION,
    tool_name: tool,
    tool_input: { file_path: file },
    cwd: CWD
  };
}

function prompt(text) {
  return { hook_event_name: 'UserPromptSubmit', session_id: SESSION, prompt: text, cwd: CWD };
}

function isDenied(r) {
  return r.json?.hookSpecificOutput?.permissionDecision === 'deny';
}

test('first file edits allowed, second file denied with dispatch instruction', () => {
  const { env } = makeEnv();
  assert.equal(isDenied(run(edit(path.join(CWD, 'a.js')), env)), false);
  assert.equal(isDenied(run(edit(path.join(CWD, 'a.js')), env)), false);
  const denied = run(edit(path.join(CWD, 'b.js')), env);
  assert.equal(isDenied(denied), true);
  assert.match(denied.json.hookSpecificOutput.permissionDecisionReason, /orchestrate_dispatch/);
  assert.match(denied.json.hookSpecificOutput.permissionDecisionReason, /a\.js/i);
});

test('edit count per file over maxEditsPerFile is denied', () => {
  const { env } = makeEnv();
  for (let i = 0; i < 5; i++) {
    assert.equal(isDenied(run(edit(path.join(CWD, 'a.js')), env)), false, `edit ${i + 1}`);
  }
  const denied = run(edit(path.join(CWD, 'a.js')), env);
  assert.equal(isDenied(denied), true);
  assert.match(denied.json.hookSpecificOutput.permissionDecisionReason, /orchestrate_dispatch/);
});

test('dispatch tool call unlocks further edits in the session', () => {
  const { env } = makeEnv();
  assert.equal(isDenied(run(edit(path.join(CWD, 'a.js')), env)), false);
  assert.equal(isDenied(run(edit(path.join(CWD, 'b.js')), env)), true);
  const dispatch = run({
    hook_event_name: 'PreToolUse',
    session_id: SESSION,
    tool_name: 'mcp__orchestrator__orchestrate_dispatch',
    tool_input: { task: 'x', role: 'implement' },
    cwd: CWD
  }, env);
  assert.equal(dispatch.json, null);
  assert.equal(isDenied(run(edit(path.join(CWD, 'b.js')), env)), false);
});

test('/direct command sets session mode direct and bypasses gate', () => {
  const { env } = makeEnv();
  const p = run(prompt('ORCHESTRATOR_GATE_MODE=direct\n\nlàm trực tiếp'), env);
  assert.match(p.json?.hookSpecificOutput?.additionalContext || '', /direct/i);
  assert.equal(isDenied(run(edit(path.join(CWD, 'a.js')), env)), false);
  assert.equal(isDenied(run(edit(path.join(CWD, 'b.js')), env)), false);
});

test('/orch mode denies first edit until dispatch', () => {
  const { env } = makeEnv();
  run(prompt('ORCHESTRATOR_GATE_MODE=orch\n\nbắt buộc orchestrator'), env);
  const denied = run(edit(path.join(CWD, 'a.js')), env);
  assert.equal(isDenied(denied), true);
  run({ hook_event_name: 'PreToolUse', session_id: SESSION, tool_name: 'mcp__orchestrator__orchestrate_dispatch', tool_input: {}, cwd: CWD }, env);
  assert.equal(isDenied(run(edit(path.join(CWD, 'a.js')), env)), false);
});

test('worker, read-only, disabled and non-edit tools bypass gate', () => {
  const a = makeEnv({ ORCHESTRATOR_WORKER: '1' });
  assert.equal(isDenied(run(edit(path.join(CWD, 'a.js')), a.env)), false);
  assert.equal(isDenied(run(edit(path.join(CWD, 'b.js')), a.env)), false);

  const b = makeEnv({ ORCHESTRATOR_GATE_DISABLED: '1' });
  run(edit(path.join(CWD, 'a.js')), b.env);
  assert.equal(isDenied(run(edit(path.join(CWD, 'b.js')), b.env)), false);

  const { env, tmp } = makeEnv();
  const cfg = path.join(tmp, 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify({ gate: { enabled: false } }));
  const envOff = { ...env, ORCHESTRATOR_CONFIG: cfg };
  run(edit(path.join(CWD, 'a.js')), envOff);
  assert.equal(isDenied(run(edit(path.join(CWD, 'b.js')), envOff)), false);

  const c = makeEnv();
  run({ hook_event_name: 'PreToolUse', session_id: SESSION, tool_name: 'Read', tool_input: { file_path: path.join(CWD, 'a.js') }, cwd: CWD }, c.env);
  assert.equal(isDenied(run(edit(path.join(CWD, 'a.js')), c.env)), false);
  assert.equal(isDenied(run(edit(path.join(CWD, 'b.js')), c.env)), true);
});
