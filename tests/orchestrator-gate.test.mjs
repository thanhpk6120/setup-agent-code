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

function adviceOf(r) {
  return r.json?.hookSpecificOutput?.additionalContext || '';
}

test('never denies edits: second file is allowed with one-time auto-dispatch nudge', () => {
  const { env } = makeEnv();
  const first = run(edit(path.join(CWD, 'a.js')), env);
  assert.equal(isDenied(first), false);
  assert.equal(adviceOf(first), '');
  assert.equal(isDenied(run(edit(path.join(CWD, 'a.js')), env)), false);
  const second = run(edit(path.join(CWD, 'b.js')), env);
  assert.equal(isDenied(second), false);
  assert.match(adviceOf(second), /orchestrate_dispatch/);
  assert.match(adviceOf(second), /a\.js/i);
  assert.match(adviceOf(second), /KHÔNG hỏi người dùng/i);
  const third = run(edit(path.join(CWD, 'c.js')), env);
  assert.equal(isDenied(third), false);
  assert.equal(adviceOf(third), '', 'nudge must only fire once per session');
});

test('edit count over maxEditsPerFile is allowed with one-time nudge', () => {
  const { env } = makeEnv();
  for (let i = 0; i < 5; i++) {
    const r = run(edit(path.join(CWD, 'a.js')), env);
    assert.equal(isDenied(r), false, `edit ${i + 1}`);
    assert.equal(adviceOf(r), '', `edit ${i + 1} must not advise before threshold`);
  }
  const sixth = run(edit(path.join(CWD, 'a.js')), env);
  assert.equal(isDenied(sixth), false);
  assert.match(adviceOf(sixth), /orchestrate_dispatch/);
  const seventh = run(edit(path.join(CWD, 'a.js')), env);
  assert.equal(isDenied(seventh), false);
  assert.equal(adviceOf(seventh), '');
});

test('dispatch tool call unlocks the gate without further nudges', () => {
  const { env } = makeEnv();
  assert.equal(isDenied(run(edit(path.join(CWD, 'a.js')), env)), false);
  assert.match(adviceOf(run(edit(path.join(CWD, 'b.js')), env)), /orchestrate_dispatch/);
  const dispatch = run({
    hook_event_name: 'PreToolUse',
    session_id: SESSION,
    tool_name: 'mcp__orchestrator__orchestrate_dispatch',
    tool_input: { task: 'x', role: 'implement' },
    cwd: CWD
  }, env);
  assert.equal(dispatch.json, null);
  const after = run(edit(path.join(CWD, 'c.js')), env);
  assert.equal(isDenied(after), false);
  assert.equal(adviceOf(after), '');
});

test('/direct command sets session mode direct and bypasses gate', () => {
  const { env } = makeEnv();
  const p = run(prompt('ORCHESTRATOR_GATE_MODE=direct\n\nlàm trực tiếp'), env);
  assert.match(p.json?.hookSpecificOutput?.additionalContext || '', /direct/i);
  for (const file of ['a.js', 'b.js', 'c.js']) {
    const r = run(edit(path.join(CWD, file)), env);
    assert.equal(isDenied(r), false);
    assert.equal(adviceOf(r), '', 'direct mode must not nudge');
  }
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
  assert.equal(adviceOf(run(edit(path.join(CWD, 'c.js')), a.env)), '');

  const b = makeEnv({ ORCHESTRATOR_GATE_DISABLED: '1' });
  run(edit(path.join(CWD, 'a.js')), b.env);
  assert.equal(isDenied(run(edit(path.join(CWD, 'b.js')), b.env)), false);
  assert.equal(adviceOf(run(edit(path.join(CWD, 'c.js')), b.env)), '');

  const { env, tmp } = makeEnv();
  const cfg = path.join(tmp, 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify({ gate: { enabled: false } }));
  const envOff = { ...env, ORCHESTRATOR_CONFIG: cfg };
  run(edit(path.join(CWD, 'a.js')), envOff);
  assert.equal(isDenied(run(edit(path.join(CWD, 'b.js')), envOff)), false);
  assert.equal(adviceOf(run(edit(path.join(CWD, 'c.js')), envOff)), '');

  const c = makeEnv();
  run({ hook_event_name: 'PreToolUse', session_id: SESSION, tool_name: 'Read', tool_input: { file_path: path.join(CWD, 'a.js') }, cwd: CWD }, c.env);
  assert.equal(isDenied(run(edit(path.join(CWD, 'a.js')), c.env)), false);
  const second = run(edit(path.join(CWD, 'b.js')), c.env);
  assert.equal(isDenied(second), false);
  assert.match(adviceOf(second), /orchestrate_dispatch/);
});
