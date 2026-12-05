import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as U from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AGY_GUARD = path.join(ROOT, 'templates', 'hooks', 'antigravity', 'check-in-guard.mjs');
const CLAUDE_GUARD = path.join(ROOT, 'templates', 'hooks', 'claude', 'check-in-guard.mjs');
const CODEX_GUARD = path.join(ROOT, 'templates', 'hooks', 'codex', 'check-in-guard.mjs');
const OMP_GUARD = path.join(ROOT, 'templates', 'hooks', 'omp', 'check-in-guard.ts');
const OPENCODE_GUARD = path.join(ROOT, 'templates', 'hooks', 'opencode', 'check-in-guard.js');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sac-cg-test-'));

after(() => {
  if (fs.existsSync(TMP_ROOT)) {
    try { U.trash(TMP_ROOT); } catch {}
  }
});

function makeCaseDir(name) {
  const dir = path.join(TMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function runHook(scriptPath, payload, envExtra = {}) {
  const env = { ...process.env, ...envExtra };
  for (const key of ['REVIEW_GATE_READONLY', 'REVIEW_GATE_SKIP', 'REVIEW_GATE_CONFIG', 'REVIEW_GATE_PACKET_DIR']) {
    if (!Object.prototype.hasOwnProperty.call(envExtra, key)) {
      delete env[key];
    }
  }
  return spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    windowsHide: true,
    env
  });
}

function makeReviewGateEnv(caseDir) {
  const cfgPath = path.join(caseDir, 'review-gate.json');
  const pktDir = path.join(caseDir, 'packets');
  fs.mkdirSync(pktDir, { recursive: true });
  fs.writeFileSync(cfgPath, `${JSON.stringify({ enabled: true, model: 'inherit' }, null, 2)}\n`, 'utf8');
  return {
    REVIEW_GATE_CONFIG: cfgPath,
    REVIEW_GATE_PACKET_DIR: pktDir
  };
}

test('Antigravity check-in-guard denies run_command without NotificationTimeoutSeconds', () => {
  const res = runHook(AGY_GUARD, {
    toolCall: { name: 'run_command', args: { CommandLine: 'npm test', WaitMsBeforeAsync: 5000 } }
  });
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout.trim());
  assert.equal(out.decision, 'deny');
  assert.match(out.reason, /NotificationTimeoutSeconds/);
});

test('Antigravity check-in-guard allows run_command with NotificationTimeoutSeconds <= 180 or IsDaemon', () => {
  const withTimer = runHook(AGY_GUARD, {
    toolCall: { name: 'run_command', args: { CommandLine: 'npm test', WaitMsBeforeAsync: 5000, NotificationTimeoutSeconds: 120 } }
  });
  assert.equal(withTimer.status, 0);
  assert.equal(withTimer.stdout.trim(), '');

  const atCap = runHook(AGY_GUARD, {
    toolCall: { name: 'run_command', args: { CommandLine: 'npm test', WaitMsBeforeAsync: 5000, NotificationTimeoutSeconds: 180 } }
  });
  assert.equal(atCap.status, 0);
  assert.equal(atCap.stdout.trim(), '');

  const daemon = runHook(AGY_GUARD, {
    toolCall: { name: 'run_command', args: { CommandLine: 'npm run dev', WaitMsBeforeAsync: 500, IsDaemon: true } }
  });
  assert.equal(daemon.status, 0);
  assert.equal(daemon.stdout.trim(), '');
});

test('Antigravity check-in-guard denies run_command with NotificationTimeoutSeconds > 180', () => {
  for (const val of [181, 1800, 1815]) {
    const res = runHook(AGY_GUARD, {
      toolCall: { name: 'run_command', args: { CommandLine: 'python train.py', WaitMsBeforeAsync: 5000, NotificationTimeoutSeconds: val } }
    });
    assert.equal(res.status, 0);
    const out = JSON.parse(res.stdout.trim());
    assert.equal(out.decision, 'deny');
    assert.match(out.reason, /180/);
  }
});

test('Antigravity check-in-guard blocks pure sleep polling but allows compound commands', () => {
  const sleepOnly = runHook(AGY_GUARD, {
    toolCall: { name: 'run_command', args: { CommandLine: 'sleep 30', NotificationTimeoutSeconds: 60 } }
  });
  const out = JSON.parse(sleepOnly.stdout.trim());
  assert.equal(out.decision, 'deny');
  assert.match(out.reason, /sleep/i);

  const compound = runHook(AGY_GUARD, {
    toolCall: { name: 'run_command', args: { CommandLine: 'echo start && sleep 1 && echo end', NotificationTimeoutSeconds: 60 } }
  });
  assert.equal(compound.stdout.trim(), '');
});

test('Claude check-in-guard keeps running job after job_wait/job_list, separates pendingBg/pendingJobs, and uses Stop exit(0)', () => {
  const stateDir = makeCaseDir('claude');
  const env = { CHECKIN_GUARD_STATE_DIR: stateDir };
  const sid = 'sess-claude-1';

  const sleepRes = runHook(CLAUDE_GUARD, {
    hook_event_name: 'PreToolUse',
    session_id: sid,
    tool_name: 'Bash',
    tool_input: JSON.stringify({ command: 'Start-Sleep -Seconds 20' })
  }, env);
  assert.equal(sleepRes.status, 2);
  assert.match(sleepRes.stdout, /CHECK-IN REQUIRED/);

  // Spawn both a native background shell task AND a job-monitor running job
  runHook(CLAUDE_GUARD, {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    tool_name: 'Bash',
    tool_input: { command: 'npm run build', run_in_background: true }
  }, env);
  runHook(CLAUDE_GUARD, {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    tool_name: 'mcp__job-monitor__job_run',
    tool_response: [{ type: 'text', text: JSON.stringify({ jobId: 'job-mcp-1', status: 'running' }) }]
  }, env);

  // job_wait returning status="running" (even if tail mentions "job not found") must NOT clear job-mcp-1
  runHook(CLAUDE_GUARD, {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    tool_name: 'mcp__job-monitor__job_wait',
    tool_input: { jobId: 'job-mcp-1' },
    tool_response: [{ type: 'text', text: JSON.stringify({ jobId: 'job-mcp-1', status: 'running', tail: 'warn: job not found in worker queue' }) }]
  }, env);

  // job_list returning job-mcp-1 still running must NOT clear job-mcp-1 or pendingBg
  runHook(CLAUDE_GUARD, {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    tool_name: 'mcp__job-monitor__job_list',
    tool_response: [{ type: 'text', text: JSON.stringify({ count: 1, jobs: [{ jobId: 'job-mcp-1', status: 'running' }] }) }]
  }, env);

  // MCP timeout/error on job_wait or job_stop must NOT drop job-mcp-1
  runHook(CLAUDE_GUARD, {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    tool_name: 'mcp__job-monitor__job_wait',
    tool_input: { jobId: 'job-mcp-1' },
    tool_response: { isError: true, content: [{ type: 'text', text: 'Error: Request timed out' }] }
  }, env);
  runHook(CLAUDE_GUARD, {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    tool_name: 'mcp__job-monitor__job_stop',
    tool_input: { jobId: 'job-mcp-1' },
    tool_response: 'Request timed out'
  }, env);

  // advisor-readonly payload is ignored even without REVIEW_GATE_READONLY env
  const roStop = runHook(CLAUDE_GUARD, {
    hook_event_name: 'Stop',
    session_id: sid,
    agent_type: 'advisor-readonly'
  }, env);
  assert.equal(roStop.status, 0);
  assert.deepEqual(JSON.parse(roStop.stdout.trim()), {});

  // TaskOutput clears pendingBg ONLY, leaving job-mcp-1 tracked
  runHook(CLAUDE_GUARD, {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    tool_name: 'TaskOutput',
    tool_input: {}
  }, env);

  // Stop respects stop_hook_active=true
  const stopActive = runHook(CLAUDE_GUARD, { hook_event_name: 'Stop', session_id: sid, stop_hook_active: true }, env);
  assert.equal(stopActive.status, 0);
  assert.deepEqual(JSON.parse(stopActive.stdout.trim()), {});

  // Stop blocks with exit code 0 + JSON decision:block citing ONLY job-mcp-1 (not bg task)
  const stop1 = runHook(CLAUDE_GUARD, { hook_event_name: 'Stop', session_id: sid }, env);
  assert.equal(stop1.status, 0);
  const stop1Json = JSON.parse(stop1.stdout.trim());
  assert.equal(stop1Json.decision, 'block');
  assert.match(stop1Json.reason, /job-mcp-1/);
  assert.doesNotMatch(stop1Json.reason, /background shell task/);

  // Second Stop does not re-trigger on stale item
  const stop2 = runHook(CLAUDE_GUARD, { hook_event_name: 'Stop', session_id: sid }, env);
  assert.equal(stop2.status, 0);
  assert.deepEqual(JSON.parse(stop2.stdout.trim()), {});

  // job_stop clears pending job even without status field
  runHook(CLAUDE_GUARD, {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    tool_name: 'mcp__job-monitor__job_run',
    tool_response: [{ type: 'text', text: JSON.stringify({ jobId: 'job-mcp-2', status: 'running' }) }]
  }, env);
  runHook(CLAUDE_GUARD, {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    tool_name: 'mcp__job-monitor__job_stop',
    tool_input: { jobId: 'job-mcp-2' },
    tool_response: [{ type: 'text', text: JSON.stringify({ jobId: 'job-mcp-2', stopped: true }) }]
  }, env);
  const stopAfterStop = runHook(CLAUDE_GUARD, { hook_event_name: 'Stop', session_id: sid }, env);
  assert.equal(stopAfterStop.status, 0);
  assert.deepEqual(JSON.parse(stopAfterStop.stdout.trim()), {});
});

test('Codex check-in-guard blocks argv array sleep, keeps running job after job_wait, and clears when completed', () => {
  const stateDir = makeCaseDir('codex');
  const env = { CHECKIN_GUARD_STATE_DIR: stateDir };
  const sid = 'sess-codex-1';

  const sleepStr = runHook(CODEX_GUARD, {
    hook_event_name: 'PreToolUse',
    session_id: sid,
    tool_name: 'exec_command',
    tool_input: { command: 'sleep 15' }
  }, env);
  assert.equal(sleepStr.status, 2);

  // Codex shell tool passes command as argv array
  const sleepArgv1 = runHook(CODEX_GUARD, {
    hook_event_name: 'PreToolUse',
    session_id: sid,
    tool_name: 'shell',
    tool_input: { command: ['bash', '-lc', 'sleep 30'] }
  }, env);
  assert.equal(sleepArgv1.status, 2);

  const sleepArgv2 = runHook(CODEX_GUARD, {
    hook_event_name: 'PreToolUse',
    session_id: sid,
    tool_name: 'shell',
    tool_input: { command: ['sleep', '10'] }
  }, env);
  assert.equal(sleepArgv2.status, 2);

  runHook(CODEX_GUARD, {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    tool_name: 'mcp__job-monitor__job_run',
    tool_response: [{ type: 'text', text: JSON.stringify({ jobId: 'job-abc123', status: 'running' }) }]
  }, env);

  // job_wait still running must keep job tracked
  runHook(CODEX_GUARD, {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    tool_name: 'mcp__job-monitor__job_wait',
    tool_input: { jobId: 'job-abc123' },
    tool_response: [{ type: 'text', text: JSON.stringify({ jobId: 'job-abc123', status: 'running' }) }]
  }, env);

  const stop1 = runHook(CODEX_GUARD, { hook_event_name: 'Stop', session_id: sid }, env);
  assert.equal(stop1.status, 0);
  const stop1Json = JSON.parse(stop1.stdout.trim());
  assert.equal(stop1Json.decision, 'block');
  assert.match(stop1Json.reason, /job-abc123/);

  // Re-add and clear with job_wait completed -> Stop allows
  runHook(CODEX_GUARD, {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    tool_name: 'mcp__job-monitor__job_run',
    tool_response: [{ type: 'text', text: JSON.stringify({ jobId: 'job-abc456', status: 'running' }) }]
  }, env);
  runHook(CODEX_GUARD, {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    tool_name: 'mcp__job-monitor__job_wait',
    tool_input: { jobId: 'job-abc456' },
    tool_response: [{ type: 'text', text: JSON.stringify({ jobId: 'job-abc456', status: 'completed' }) }]
  }, env);

  const stop2 = runHook(CODEX_GUARD, { hook_event_name: 'Stop', session_id: sid }, env);
  assert.equal(stop2.status, 0);
  assert.deepEqual(JSON.parse(stop2.stdout.trim()), {});
});

test('OMP check-in-guard handles running job_wait, willContinue, session_start reset, and advisor-readonly', async () => {
  const prevReadonly = process.env.REVIEW_GATE_READONLY;
  delete process.env.REVIEW_GATE_READONLY;
  try {
    const tmpDir = makeCaseDir('omp');
    const tsSrc = fs.readFileSync(OMP_GUARD, 'utf8');
    const jsSrc = tsSrc
      .replace(/interface PiInstance \{[\s\S]*?\}\r?\n\r?\n/, '')
      .replace(/function readAgentId\(val: unknown\): string/, 'function readAgentId(val)')
      .replace(/function isDisabled\(ctx\?: unknown, event\?: unknown\): boolean/, 'function isDisabled(ctx, event)')
      .replace(/function getCommandText\(input: unknown\): string/, 'function getCommandText(input)')
      .replace(/function extractText\(val: unknown, depth = 0\): string/, 'function extractText(val, depth = 0)')
      .replace(/function parseJsonObject\(text: string\): Record<string, unknown> \| null/, 'function parseJsonObject(text)')
      .replace(/let pendingJobs: string\[\] = \[\];/, 'let pendingJobs = [];')
      .replace(/const warnedJobs = new Set<string>\(\);/, 'const warnedJobs = new Set();')
      .replace(/ as Record<string, unknown>/g, '')
      .replace(/ as Array<Record<string, unknown>>/g, '')
      .replace(/ as string/g, '')
      .replace(/\(pi: PiInstance\)/, '(pi)')
      .replace(/\(event: unknown, ctx\?: unknown\)/g, '(event, ctx)')
      .replace(/\(event: unknown\)/g, '(event)');
    const extPath = path.join(tmpDir, 'check-in-guard.mjs');
    fs.writeFileSync(extPath, jsSrc, 'utf8');
    const { default: register } = await import(pathToFileURL(extPath).href);
    const handlers = {};
    const sent = [];
    register({
      on: (ev, fn) => { handlers[ev] = fn; },
      sendUserMessage: (text, opts) => { sent.push({ text, opts }); }
    });

    const blocked = await handlers.tool_call({ toolName: 'bash', input: { command: 'sleep 60' } });
    assert.equal(blocked?.block, true);
    assert.equal(await handlers.tool_call({ toolName: 'bash', input: { command: 'npm test' } }), undefined);

    // advisor-readonly is ignored
    await handlers.tool_result(
      { toolName: 'mcp:job-monitor:job_run', content: { jobId: 'job-ro', status: 'running' } },
      { agent: { name: 'advisor-readonly' } }
    );
    handlers.agent_end({}, { agent: { name: 'advisor-readonly' } });
    assert.equal(sent.length, 0);

    // Normal agent: job_run + job_wait still running -> kept tracked
    await handlers.tool_result({
      toolName: 'mcp:job-monitor:job_run',
      content: { jobId: 'job-omp-1', status: 'running' }
    });
    await handlers.tool_result({
      toolName: 'mcp:job-monitor:job_wait',
      input: { jobId: 'job-omp-1' },
      content: [{ type: 'text', text: JSON.stringify({ jobId: 'job-omp-1', status: 'running' }) }]
    });

    // willContinue=true must not fire or clear pendingJobs
    handlers.agent_end({ willContinue: true });
    assert.equal(sent.length, 0);

    // Real agent_end fires once
    handlers.agent_end({ willContinue: false });
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /job-omp-1/);
    assert.equal(sent[0].opts?.deliverAs, 'followUp');

    // Follow-up job_wait still running + object message with [CHECK-IN REQUIRED] must NOT loop
    await handlers.tool_result({
      toolName: 'mcp:job-monitor:job_wait',
      input: { jobId: 'job-omp-1' },
      content: [{ type: 'text', text: JSON.stringify({ jobId: 'job-omp-1', status: 'running', tail: 'job not found' }) }]
    });
    handlers.before_agent_start({ message: { role: 'user', content: '[CHECK-IN REQUIRED] check job' } });
    handlers.agent_end({ willContinue: false });
    assert.equal(sent.length, 1);

    // Real new user prompt resets warnedJobs so next idle reminds again if still running
    handlers.before_agent_start({ prompt: 'kiem tra tiep giup minh' });
    handlers.agent_end({ willContinue: false });
    assert.equal(sent.length, 2);

    // session_start resets state
    await handlers.tool_result({
      toolName: 'mcp:job-monitor:job_run',
      content: [{ type: 'text', text: JSON.stringify({ jobId: 'job-omp-2', status: 'running' }) }]
    });
    handlers.session_start();
    handlers.agent_end({});
    assert.equal(sent.length, 2);
  } finally {
    if (prevReadonly === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevReadonly;
  }
});

test('OpenCode check-in-guard handles running job_wait, background guard, and advisor-readonly', async () => {
  const prevReadonly = process.env.REVIEW_GATE_READONLY;
  delete process.env.REVIEW_GATE_READONLY;
  try {
    const tmpDir = makeCaseDir('opencode');
    const src = fs.readFileSync(OPENCODE_GUARD, 'utf8')
      .replace(/^import \{ Plugin \} from "@opencode\/plugin"\r?\n/m, 'const Plugin = { define: (def) => def };\n');
    const pluginPath = path.join(tmpDir, 'check-in-guard.mjs');
    fs.writeFileSync(pluginPath, src, 'utf8');
    const { default: plugin } = await import(pathToFileURL(pluginPath).href);

    const hooks = {};
    const synthetics = [];
    await plugin.setup({
      permission: { hook: async (name, fn) => { hooks[`perm:${name}`] = fn; } },
      tool: { hook: async (name, fn) => { hooks[`tool:${name}`] = fn; } },
      session: {
        hook: async (name, fn) => { hooks[`sess:${name}`] = fn; },
        synthetic: async (payload) => { synthetics.push(payload); }
      }
    });

    const denyEv = { action: 'shell', resources: ['sleep 30'] };
    hooks['perm:evaluate'](denyEv);
    assert.equal(denyEv.effect, 'deny');

    const allowEv = { action: 'shell', resources: ['npm test'] };
    hooks['perm:evaluate'](allowEv);
    assert.equal(allowEv.effect, undefined);

    // advisor-readonly ignored
    await hooks['tool:execute.after']({
      status: 'completed',
      sessionID: 's-ro',
      agent: 'advisor-readonly',
      tool: 'mcp_job-monitor_job_run',
      output: { jobId: 'job-ro', status: 'running' }
    });
    await hooks['sess:experimental.idle']({ sessionID: 's-ro', agent: 'advisor-readonly' });
    assert.equal(synthetics.length, 0);

    // Normal session: job_run + job_wait still running -> kept tracked
    await hooks['tool:execute.after']({
      status: 'completed',
      sessionID: 's-oc-1',
      tool: 'mcp_job-monitor_job_run',
      output: [{ type: 'text', text: JSON.stringify({ jobId: 'job-oc-1', status: 'running' }) }]
    });
    await hooks['tool:execute.after']({
      status: 'completed',
      sessionID: 's-oc-1',
      tool: 'mcp_job-monitor_job_wait',
      input: { jobId: 'job-oc-1' },
      output: { jobId: 'job-oc-1', status: 'running' }
    });

    // background tasks active -> do not fire or clear yet
    await hooks['sess:experimental.idle']({ sessionID: 's-oc-1', background: ['subagent-1'] });
    assert.equal(synthetics.length, 0);

    // Idle with no background -> fires once
    await hooks['sess:experimental.idle']({ sessionID: 's-oc-1', background: [] });
    assert.equal(synthetics.length, 1);
    assert.match(synthetics[0].text, /job-oc-1/);

    // Follow-up job_wait still running + synthetic context must NOT loop
    await hooks['tool:execute.after']({
      status: 'completed',
      sessionID: 's-oc-1',
      tool: 'mcp_job-monitor_job_wait',
      input: { jobId: 'job-oc-1' },
      output: { jobId: 'job-oc-1', status: 'running', tail: 'job not found' }
    });
    await hooks['sess:context']({
      sessionID: 's-oc-1',
      messages: [{ role: 'user', content: '[CHECK-IN REQUIRED] check job' }]
    });
    await hooks['sess:experimental.idle']({ sessionID: 's-oc-1' });
    assert.equal(synthetics.length, 1);

    // Real new user prompt resets warnedBySession so next idle reminds again
    await hooks['sess:context']({
      sessionID: 's-oc-1',
      messages: [{ role: 'user', content: 'xem tien do build giup minh' }]
    });
    await hooks['sess:experimental.idle']({ sessionID: 's-oc-1' });
    assert.equal(synthetics.length, 2);
  } finally {
    if (prevReadonly === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevReadonly;
  }
});

test('Claude review-gate Stop still triggers after a [CHECK-IN REQUIRED] synthetic user step', () => {
  const caseDir = makeCaseDir('rg-checkin-claude');
  const transcriptPath = path.join(caseDir, 'transcript.jsonl');
  const editedFile = path.join(caseDir, 'app.js');
  fs.writeFileSync(editedFile, 'console.log(1);\n', 'utf8');
  const lines = [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'sua file app.js' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: editedFile } }] } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: '[CHECK-IN REQUIRED] Con job-monitor dang chay chua kiem tra (job-1).' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Da kiem tra xong.' }] } })
  ];
  fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

  const claudeRg = path.join(ROOT, 'templates', 'hooks', 'claude', 'review-gate.mjs');
  const res = runHook(claudeRg, {
    hook_event_name: 'Stop',
    session_id: 'sess-rg-checkin',
    transcript_path: transcriptPath,
    cwd: caseDir
  }, makeReviewGateEnv(caseDir));
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout.trim());
  assert.equal(out.decision, 'block', 'claude review-gate must still detect edits before [CHECK-IN REQUIRED]');
  assert.match(out.reason || '', /Review Gate/i);
});

test('Codex review-gate Stop still triggers after [CHECK-IN REQUIRED] and [Memorix Gate] synthetic steps', () => {
  const caseDir = makeCaseDir('rg-checkin-codex');
  const transcriptPath = path.join(caseDir, 'transcript.jsonl');
  const editedFile = path.join(caseDir, 'codex-app.js');
  fs.writeFileSync(editedFile, 'console.log(2);\n', 'utf8');
  const lines = [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'sua file codex-app.js' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: `*** Update File: ${editedFile}\n@@\n-1\n+2` } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '[CHECK-IN REQUIRED] Con job-monitor dang chay (job-2).' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '[Memorix Gate] Hay luu bo nho.' }] } })
  ];
  fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

  const codexRg = path.join(ROOT, 'templates', 'hooks', 'codex', 'review-gate.mjs');
  const res = runHook(codexRg, {
    hook_event_name: 'Stop',
    session_id: 'sess-rg-codex-checkin',
    transcript_path: transcriptPath,
    cwd: caseDir
  }, makeReviewGateEnv(caseDir));
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout.trim());
  assert.equal(out.decision, 'block', 'codex review-gate must still detect edits before [CHECK-IN REQUIRED]/[Memorix Gate]');
  assert.match(out.reason || '', /Review Gate/i);
});

test('Antigravity review-gate Stop still triggers after a [CHECK-IN REQUIRED] USER_INPUT step', () => {
  const caseDir = makeCaseDir('rg-checkin-agy');
  const transcriptPath = path.join(caseDir, 'transcript.jsonl');
  const editedFile = path.join(caseDir, 'agy-app.js');
  fs.writeFileSync(editedFile, 'console.log(3);\n', 'utf8');
  const lines = [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'sua file agy-app.js' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: editedFile } }] }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '[CHECK-IN REQUIRED] Con job-monitor dang chay (job-3).' })
  ];
  fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

  const agyRg = path.join(ROOT, 'templates', 'hooks', 'antigravity', 'review-gate.mjs');
  const res = runHook(agyRg, {
    terminationReason: 'NO_TOOL_CALL',
    continuationActive: false,
    transcriptPath,
    cwd: caseDir
  }, makeReviewGateEnv(caseDir));
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout.trim());
  assert.equal(out.decision, 'continue', 'antigravity review-gate must still detect edits before [CHECK-IN REQUIRED]');
  assert.match(out.reason || '', /Review Gate/i);
});

test('OpenCode review-gate-run excludes [CHECK-IN REQUIRED] from ORIGINAL USER REQUEST', () => {
  const caseDir = makeCaseDir('rg-checkin-opencode');
  const transcriptPath = path.join(caseDir, 'transcript.jsonl');
  const editedFile = path.join(caseDir, 'oc-app.js');
  fs.writeFileSync(editedFile, 'console.log(4);\n', 'utf8');
  const lines = [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'implement feature X in oc-app.js' } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: '[CHECK-IN REQUIRED] Con job-monitor dang chay (job-4).' } })
  ];
  fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

  const ocRunner = path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate-run.mjs');
  const env = { ...process.env, ...makeReviewGateEnv(caseDir) };
  delete env.REVIEW_GATE_READONLY;
  delete env.REVIEW_GATE_SKIP;
  const res = spawnSync(process.execPath, [
    ocRunner, '--run', '--dry-run', '--cwd', caseDir, '--transcript', transcriptPath, '--files', editedFile
  ], { encoding: 'utf8', windowsHide: true, env });
  assert.equal(res.status, 0, `opencode runner failed: ${res.stderr}`);
  const combined = `${res.stdout}\n${res.stderr}`;
  assert.match(combined, /implement feature X in oc-app\.js/);
  assert.doesNotMatch(combined, /\[CHECK-IN REQUIRED\]/);
});
