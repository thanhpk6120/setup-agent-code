import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as U from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AGY_HUD = path.join(ROOT, 'templates', 'hooks', 'antigravity', 'hud.mjs');
const CLAUDE_HUD = path.join(ROOT, 'templates', 'hooks', 'claude', 'hud.mjs');

function stripAnsi(str) {
  return String(str).replace(/\x1b\[[0-9;]*m/g, '');
}

function extractReqSeconds(out) {
  const m = String(out).match(/req:((?:\d+h)?(?:\d+m)?(?:\d+s)?)/);
  if (!m || !m[1]) return null;
  let sec = 0;
  for (const [, num, unit] of m[1].matchAll(/(\d+)([hms])/g)) {
    if (unit === 'h') sec += Number(num) * 3600;
    else if (unit === 'm') sec += Number(num) * 60;
    else sec += Number(num);
  }
  return sec;
}

function runHud(scriptPath, payload, homeDir, extraEnv = {}) {
  const tmpDir = path.join(homeDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: path.join(homeDir, '.claude'),
    TMP: tmpDir,
    TEMP: tmpDir,
    TMPDIR: tmpDir,
    JOB_MONITOR_DIR: '',
    ANTHROPIC_BASE_URL: '',
    GOOGLE_GEMINI_BASE_URL: '',
    GEMINI_API_BASE_URL: '',
    AGY_BASE_URL: '',
    GOOGLE_CLOUD_PROJECT: '',
    GCLOUD_PROJECT: '',
    CLAUDE_CODE_USE_BEDROCK: '',
    CLAUDE_CODE_USE_VERTEX: '',
    AWS_REGION: '',
    ANTHROPIC_VERTEX_PROJECT_ID: '',
    CLOUD_ML_REGION: '',
    REVIEW_GATE_COOLDOWN_FILE: path.join(homeDir, 'review-gate-cooldowns.json'),
    ...extraEnv,
  };
  const res = spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env,
    timeout: 10000,
  });
  assert.equal(res.status, 0, `HUD ${scriptPath} failed: ${res.stderr}`);
  return stripAnsi(res.stdout);
}

function runHudOpenStdin(scriptPath, payload) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    const killer = setTimeout(() => {
      child.kill();
      reject(new Error(`HUD ${scriptPath} hung with open stdin (>1500ms)`));
    }, 1500);

    child.on('exit', (code) => {
      clearTimeout(killer);
      resolve({ code, elapsedMs: Date.now() - start, stdout: stripAnsi(stdout), stderr });
    });

    child.stdin.write(JSON.stringify(payload));
  });
}

test('antigravity hud: tracks parallel subagents FIFO and clears on completion or server restart', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-test-'));
  try {
    const agyDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    const logDir = path.join(agyDir, 'brain', 'sess-1', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const transcriptPath = path.join(logDir, 'transcript.jsonl');

    const nowIso = new Date().toISOString();
    const baseEntries = [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: nowIso, content: 'run parallel' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        tool_calls: [
          { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Reviewer 1' } },
          { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Reviewer 2' } },
          { name: 'read_file', args: { Path: '/repo/skills/tdd/SKILL.md' } },
        ],
      },
      { type: 'GENERIC', created_at: nowIso, content: '{"conversationId":"11111111-1111-1111-1111-111111111111"}' },
      { type: 'GENERIC', created_at: nowIso, content: '{"conversationId":"22222222-2222-2222-2222-222222222222"}' },
    ];

    fs.writeFileSync(transcriptPath, baseEntries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    const payload = {
      session_id: 'sess-1',
      transcript_path: transcriptPath,
      model: { display_name: 'Gemini 4 Argon (Medium)' },
      workspace: { current_dir: ROOT },
      context_window: { used_percentage: 25, context_window_size: 1000000, current_usage: { input_tokens: 250000 } },
    };

    // Both subagents running
    const outRunning = runHud(AGY_HUD, payload, tmpHome);
    assert.match(outRunning, /Gemini 4 Argon \(Medium\)/);
    assert.match(outRunning, /25% \(250k\/1M\)/);
    assert.match(outRunning, /skill:tdd/);
    assert.match(outRunning, /agents:2/);
    assert.match(outRunning, /🔧 3 🤖 2 ⚡ 1/);

    // Complete first subagent -> 1 remaining
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        created_at: nowIso,
        content: '<SYSTEM_MESSAGE>sender=11111111-1111-1111-1111-111111111111</SYSTEM_MESSAGE>',
      }) + '\n',
      'utf8',
    );
    const outOneLeft = runHud(AGY_HUD, payload, tmpHome);
    assert.match(outOneLeft, /agents:1/);

    // Server restart notice -> clears remaining running subagents
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        created_at: nowIso,
        content: '<SYSTEM_MESSAGE>[Notice] All your subagents and background tasks have been stopped due to server restart.</SYSTEM_MESSAGE>',
      }) + '\n',
      'utf8',
    );
    const outRestart = runHud(AGY_HUD, payload, tmpHome);
    assert.doesNotMatch(outRestart, /agents:/);
  } finally {
    U.trash(tmpHome);
  }
});

test('claude hud: avoids false 100% when context_window missing and renders git + transcript counts', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-hud-test-'));
  try {
    const projDir = path.join(tmpHome, '.claude', 'projects', 'proj-1');
    fs.mkdirSync(projDir, { recursive: true });
    const transcriptPath = path.join(projDir, 'sess-c1.jsonl');

    const nowIso = new Date().toISOString();
    const entries = [
      {
        timestamp: nowIso,
        message: {
          content: [
            { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/repo/skills/code-review/SKILL.md' } },
            { type: 'tool_use', id: 't2', name: 'Agent', input: { subagent_type: 'explore', model: 'sonnet', description: 'Check' } },
            { type: 'tool_result', tool_use_id: 't2', content: 'done' },
          ],
        },
      },
    ];
    fs.writeFileSync(transcriptPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    // Missing context_window must NOT show 100%
    const outNoCtx = runHud(
      CLAUDE_HUD,
      {
        session_id: 'sess-c1',
        transcript_path: transcriptPath,
        model: { display_name: 'Claude Sonnet 4.5' },
        workspace: { current_dir: ROOT },
      },
      tmpHome,
    );
    assert.match(outNoCtx, /Claude Sonnet 4\.5/);
    assert.match(outNoCtx, /\([^)]+\)/); // git branch badge
    assert.doesNotMatch(outNoCtx, /100%/);
    assert.match(outNoCtx, /skill:code-review/);
    assert.doesNotMatch(outNoCtx, /agents:/);
    assert.match(outNoCtx, /🔧 2 🤖 1 ⚡ 1/);

    // With remaining_percentage -> renders context bar accurately
    const outWithCtx = runHud(
      CLAUDE_HUD,
      {
        session_id: 'sess-c1',
        transcript_path: transcriptPath,
        model: { display_name: 'Claude Sonnet 4.5' },
        workspace: { current_dir: ROOT },
        context_window: { remaining_percentage: 70 },
      },
      tmpHome,
    );
    assert.match(outWithCtx, /36%/);
  } finally {
    U.trash(tmpHome);
  }
});

test('hud scripts exit immediately when stdin stays open after JSON payload', async () => {
  const agyRes = await runHudOpenStdin(AGY_HUD, {
    model: { display_name: 'Gemini 4 Argon (Medium)' },
    workspace: { current_dir: ROOT },
    vcs: { branch: 'main', dirty: false },
  });
  assert.equal(agyRes.code, 0, agyRes.stderr);
  assert.ok(agyRes.elapsedMs < 1000, `AGY HUD took too long: ${agyRes.elapsedMs}ms`);
  assert.match(agyRes.stdout, /\(main\)/);

  const claudeRes = await runHudOpenStdin(CLAUDE_HUD, {
    model: { display_name: 'Claude Sonnet 4.5' },
    workspace: { current_dir: ROOT },
    vcs: { branch: 'main', dirty: true },
  });
  assert.equal(claudeRes.code, 0, claudeRes.stderr);
  assert.ok(claudeRes.elapsedMs < 1000, `Claude HUD took too long: ${claudeRes.elapsedMs}ms`);
  assert.match(claudeRes.stdout, /\(main\*\)/);
});

test('antigravity hud: renders Tier 1-3 fields, /goal lifecycle + >512KB persistence, checklist, phase, and layout', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-t3-'));
  const sessionId = 'sess-goal-1';
  const tmpDir = path.join(tmpHome, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const goalCacheFile = path.join(tmpDir, `agy-hud-goal-${sessionId}.json`);
  try {
    const agyDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    const logDir = path.join(agyDir, 'brain', sessionId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'review-gate.json'), JSON.stringify({ enabled: true, model: 'gemini-4-neon-high' }));

    const transcriptPath = path.join(logDir, 'transcript.jsonl');
    const nowIso = new Date().toISOString();
    const entries = [
      {
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: nowIso,
        content: '<USER_REQUEST>/goal</USER_REQUEST>\n/goal is a [Slash Command]: run overnight',
      },
      {
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        created_at: nowIso,
        content: 'Plan mode is off: execute now',
      },
      {
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-hydrogen-medium',
        created_at: nowIso,
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: [
                { title: 'Read files', status: 'done' },
                { title: 'Edit HUD script', status: 'in_progress' },
                { title: 'Run tests', status: 'pending' },
              ],
            },
          },
        ],
      },
      {
        type: 'USER_INPUT',
        source: 'SYSTEM',
        created_at: nowIso,
        content: 'Goal stop hook reminder: include <!-- GOAL_COMPLETE --> when done.',
      },
    ];
    fs.writeFileSync(transcriptPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    const payload = {
      session_id: sessionId,
      transcript_path: transcriptPath,
      agent_state: 'working',
      cycle_mode: 'auto',
      sandbox: { enabled: true },
      vim: { mode: 'NORMAL' },
      model: { display_name: 'Orchestrator (Neon)', effort: 'high' },
      workspace: { current_dir: path.join(tmpHome, 'deep', 'nested', 'workspace', 'my-cool-repo') },
      terminal_width: 90,
      exceeds_200k_tokens: true,
      task_count: 2,
      artifact_count: 3,
      pending_input_count: 1,
      cost: { total_usd: 0.42, subagent_usd: 0.05, estimated: true },
      quota: {
        'gemini-5h': { remaining_fraction: 0.98, reset_in_seconds: 7200 },
        'gemini-weekly': { remaining_fraction: 0.45, reset_in_seconds: 172800 },
        '3p-5h': { remaining_fraction: 0.8, reset_in_seconds: 3600 },
        '3p-weekly': { remaining_fraction: 0.9, reset_in_seconds: 345600 },
      },
      context_window: {
        used_percentage: 32,
        context_window_size: 1000000,
        current_usage: { input_tokens: 100000, cache_read_input_tokens: 300000 },
      },
      subagents: [{ name: 'research', role: 'Codebase Explorer', status: 'running' }],
    };

    const out = runHud(AGY_HUD, payload, tmpHome);
    assert.doesNotMatch(out, /undefined/);
    const lines = out.split('\n');
    assert.ok(lines.length >= 4, `Expected 3 header lines + subagent line, got:\n${out}`);
    assert.match(lines[0], /● WORK/);
    assert.match(lines[0], /Orchestrator \(Neon\) \[Exec:4-hydrogen-medium\]|Orchestrator \(Neon\) \[Exec:hydrogen-medium\]/);
    assert.match(lines[0], /auto/);
    assert.match(lines[0], /🔒SBX/);
    assert.match(lines[0], /VIM:NORMAL/);
    assert.match(lines[0], /…\/workspace\/my-cool-repo/);
    assert.match(lines[1], /32% \(400k\/1M\) 💾 75%/);
    assert.doesNotMatch(lines[1], />200k/);
    assert.match(lines[1], /~\$0\.42 \(sub:\$0\.05\)/);
    assert.match(lines[1], /5h:98%\/2h 7d:45%\/2d/);
    assert.match(lines[2], /🎯 GOAL .* #1/);
    assert.match(lines[2], /RG:4-neon-high|RG:neon-high/);
    assert.match(lines[2], /☑ 1\/3: Edit HUD script/);
    assert.match(lines[2], /tasks:2/);
    assert.match(lines[2], /📄3/);
    assert.match(lines[2], /📥1/);
    assert.match(lines[2], /agents:1/);
    assert.match(lines[3], /Codebase Explorer/);

    // Claude model selects 3p-* 5h + 7d quota buckets
    const out3p = runHud(AGY_HUD, { ...payload, model: { display_name: 'Claude Sonnet 5.5' }, subagents: [] }, tmpHome);
    assert.match(out3p, /5h:80%\/1h 7d:90%\/4d/);

    // Scroll transcript past 512 KB without any goal markers -> cached active /goal must persist!
    // Also verify null remaining_fraction does NOT render false Q:0%/5h:0%/7d:0%, new reminder increments to #2 without double-counting,
    // and inline `<!-- GOAL_COMPLETE -->` inside text does NOT close the goal prematurely.
    const filler = JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-medium', content: 'x'.repeat(1024) });
    fs.appendFileSync(transcriptPath, `${Array(600).fill(filler).join('\n')}\n`, 'utf8');
    fs.appendFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'SYSTEM', step_index: 900, created_at: nowIso, content: 'Reminder: <!-- GOAL_COMPLETE -->' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: nowIso, content: 'Discussing `<!-- GOAL_COMPLETE -->` in docs' }),
      ].join('\n') + '\n',
      'utf8',
    );
    const outScrolled1 = runHud(AGY_HUD, { ...payload, quota: { 'gemini-weekly': { remaining_fraction: null } } }, tmpHome);
    const outScrolled2 = runHud(AGY_HUD, { ...payload, quota: { 'gemini-weekly': { remaining_fraction: null } } }, tmpHome);
    assert.match(outScrolled1, /🎯 GOAL .* #2/);
    assert.match(outScrolled2, /🎯 GOAL .* #2/);
    assert.doesNotMatch(outScrolled1, /Q:0%|5h:0%|7d:0%/);

    // tool_confirmation_pending overrides state badge + compact layout works
    fs.writeFileSync(path.join(agyDir, 'hud-config.json'), JSON.stringify({ layout: 'compact' }));
    const outWait = runHud(AGY_HUD, { ...payload, tool_confirmation_pending: true, subagents: [] }, tmpHome);
    assert.equal(outWait.split('\n').length, 1);
    assert.match(outWait, /⚠ WAIT y\/n/);

    // Goal completion marker switches badge to ✓ GOAL and persists across subsequent renders within 60s
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: new Date().toISOString(), content: 'Done <!-- GOAL_COMPLETE -->' })}\n`,
      'utf8',
    );
    const outDone1 = runHud(AGY_HUD, { ...payload, cycle_mode: 'default', permission_mode: 'plan', subagents: [] }, tmpHome);
    const outDone2 = runHud(AGY_HUD, { ...payload, cycle_mode: 'default', permission_mode: 'plan', subagents: [] }, tmpHome);
    assert.match(outDone1, /✓ GOAL/);
    assert.match(outDone2, /✓ GOAL/);
    assert.match(outDone1, /plan/);
  } finally {
    U.trash(tmpHome);
    U.trash(goalCacheFile);
  }
});

test('claude hud: renders Tier 1-3 fields (cost, lines, rate_limits, cache%, TodoWrite, OMC mode, review-gate)', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-hud-t3-'));
  try {
    const claudeDir = path.join(tmpHome, '.claude');
    const projDir = path.join(claudeDir, 'projects', 'proj-t3');
    const wsDir = path.join(tmpHome, 'work', 'very-long-folder-name', 'claude-demo-app');
    const omcStateDir = path.join(wsDir, '.omc', 'state');
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(omcStateDir, { recursive: true });

    fs.writeFileSync(path.join(claudeDir, 'review-gate.json'), JSON.stringify({ enabled: true, model: 'opus' }));
    fs.writeFileSync(path.join(omcStateDir, 'ralph-state.json'), JSON.stringify({ active: true, iteration: 2, max_iterations: 5 }));

    const transcriptPath = path.join(projDir, 'sess-c3.jsonl');
    const nowIso = new Date().toISOString();
    const entries = [
      {
        timestamp: nowIso,
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'todo1',
              name: 'TodoWrite',
              input: {
                todos: [
                  { content: 'Setup', status: 'completed' },
                  { content: 'Implement HUD', activeForm: 'Implementing HUD', status: 'in_progress' },
                  { content: 'Verify', status: 'pending' },
                ],
              },
            },
          ],
        },
      },
    ];
    fs.writeFileSync(transcriptPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    const payload = {
      session_id: 'sess-c3',
      transcript_path: transcriptPath,
      model: { display_name: 'Claude Sonnet 4.5' },
      agent: { name: 'reviewer' },
      permission_mode: 'acceptEdits',
      output_style: { name: 'concise' },
      vim: { mode: 'INSERT' },
      workspace: { current_dir: wsDir },
      terminal_width: 100,
      exceeds_200k_tokens: true,
      cost: { total_cost_usd: 1.25, total_lines_added: 42, total_lines_removed: 7 },
      rate_limits: {
        five_hour: { used_percentage: 20 },
        seven_day: { used_percentage: 85 },
      },
      context_window: {
        remaining_percentage: 70,
        context_window_size: 200000,
        current_usage: { input_tokens: 20000, cache_read_input_tokens: 40000 },
      },
    };

    const out = runHud(CLAUDE_HUD, payload, tmpHome);
    const lines = out.split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[0], /Claude Sonnet 4\.5/);
    assert.match(lines[0], /@reviewer/);
    assert.match(lines[0], /acceptEdits/);
    assert.match(lines[0], /style:concise/);
    assert.match(lines[0], /VIM:INSERT/);
    assert.match(lines[0], /…\/very-long-folder-name\/claude-demo-app/);
    assert.match(lines[1], /36% \(60k\/200k\) 💾 67%/);
    assert.doesNotMatch(lines[1], />200k/);
    assert.match(lines[1], /\$1\.25 \+42\/-7/);
    assert.match(lines[1], /5h:80% 7d:15%/);
    assert.match(lines[2], /🎯 RALPH #2\/5/);
    assert.match(lines[2], /RG:opus/);
    assert.match(lines[2], /☑ 1\/3: Implementing HUD/);

    // review-gate models ["inherit"] resolves to the current session model in the HUD badge.
    fs.writeFileSync(path.join(claudeDir, 'review-gate.json'), JSON.stringify({ enabled: true, models: ['inherit'] }));
    const inheritOut = runHud(
      CLAUDE_HUD,
      { ...payload, model: { id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5' } },
      tmpHome,
    );
    assert.match(inheritOut.split('\n')[2], /RG:sonnet-5/);

    // Effort suffix stays at the tail of the model name, matching agy style.
    fs.writeFileSync(path.join(claudeDir, 'review-gate.json'), JSON.stringify({ enabled: true, models: ['claude-opus-5-high', 'inherit'] }));
    const suffixOut = runHud(CLAUDE_HUD, payload, tmpHome);
    assert.match(suffixOut.split('\n')[2], /RG:opus-5-high/);
    assert.doesNotMatch(suffixOut.split('\n')[2], /RG:opus-5:high/);

    // Unified prefixed syntax keeps the same compact badge label.
    fs.writeFileSync(path.join(claudeDir, 'review-gate.json'), JSON.stringify({ enabled: true, models: ['claude:claude-opus-5:high', 'inherit'] }));
    const prefixedOut = runHud(CLAUDE_HUD, payload, tmpHome);
    assert.match(prefixedOut.split('\n')[2], /RG:opus-5-high/);
    assert.doesNotMatch(prefixedOut.split('\n')[2], /RG:claude:/);

    // Long model name: effort suffix must survive HUD truncation.
    fs.writeFileSync(path.join(claudeDir, 'review-gate.json'), JSON.stringify({ enabled: true, models: ['claude-haiku-4-5-20251001-high', 'inherit'] }));
    const longSuffixOut = runHud(CLAUDE_HUD, payload, tmpHome);
    assert.match(longSuffixOut.split('\n')[2], /RG:haiku-4-5-20251001-high/);
  } finally {
    U.trash(tmpHome);
  }
});

test('claude hud: strips trailing "model: ..." suffix from advisor agent descriptions', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-hud-agent-desc-'));
  try {
    const claudeDir = path.join(tmpHome, '.claude');
    const projDir = path.join(claudeDir, 'projects', 'proj-desc');
    const wsDir = path.join(tmpHome, 'work', 'demo');
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    const transcriptPath = path.join(projDir, 'sess-desc.jsonl');
    fs.writeFileSync(transcriptPath, `${JSON.stringify({
      timestamp: new Date().toISOString(),
      message: {
        content: [{
          type: 'tool_use',
          id: 'agent-desc-1',
          name: 'Agent',
          input: {
            subagent_type: 'advisor-readonly',
            description: 'Review exit cleanup fix · model: deepseek-ai/deepseek-v4.1-flash-1214 · extra'
          }
        }, {
          type: 'tool_use',
          id: 'agent-desc-2',
          name: 'Agent',
          input: {
            subagent_type: 'advisor-readonly',
            description: 'Check config model: sonnet'
          }
        }]
      }
    })}\n`, 'utf8');
    const out = runHud(CLAUDE_HUD, {
      session_id: 'sess-desc',
      transcript_path: transcriptPath,
      model: { id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5' },
      workspace: { current_dir: wsDir },
      context_window: { remaining_percentage: 80 }
    }, tmpHome);
    assert.match(out, /Review exit cleanup fix/);
    assert.doesNotMatch(out, /model:\s*deepseek/i);
    assert.doesNotMatch(out, /deepseek/);
    assert.match(out, /Check config model: sonnet/);
  } finally {
    U.trash(tmpHome);
  }
});

test('hud display fixes: suppresses thinking when idle, uses consistent │, renders low-usage bar, hides agents:0, resets Orchestrator phase', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-fixes-'));
  try {
    const agyDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    const logDir = path.join(agyDir, 'brain', 'sess-fix', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const transcriptPath = path.join(logDir, 'transcript.jsonl');
    const nowIso = new Date().toISOString();

    // Prior exec turn followed by a new USER_EXPLICIT turn with recent thinking
    const entries = [
      { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', created_at: nowIso, content: 'Plan mode is off: execute' },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high', thinking: 'exec thought', created_at: nowIso },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: nowIso, content: 'new question' },
    ];
    fs.writeFileSync(transcriptPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    const basePayload = {
      session_id: 'sess-fix',
      transcript_path: transcriptPath,
      model: { display_name: 'Orchestrator (Neon)' },
      workspace: { current_dir: ROOT },
      context_window: { used_percentage: 9, context_window_size: 1000000, current_usage: { input_tokens: 90000 } },
    };

    // New USER_EXPLICIT turn resets stale [Exec:hydrogen-high] to [Plan] even in accept-edits mode
    const outResetPlan = runHud(AGY_HUD, { ...basePayload, cycle_mode: 'accept-edits', agent_state: 'working' }, tmpHome);
    const resetLines = outResetPlan.split('\n');
    assert.equal(resetLines.length, 3);
    assert.match(resetLines[0], /Orchestrator \(Neon\) \[Plan\]/);
    assert.doesNotMatch(resetLines[0], /hydrogen-high|Exec:/);
    assert.match(resetLines[1], /█░░░░░░░░░ 9%/);
    assert.match(resetLines[1], / │ /);
    assert.match(resetLines[2], /thinking/);
    assert.doesNotMatch(resetLines[2], /agents:0/);
    assert.doesNotMatch(outResetPlan, / \| /);

    // Once planning model responds in accept-edits mode, shows [Plan:neon-high] (NOT [Exec:neon-high])
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', thinking: 'planning', created_at: nowIso }) + '\n',
      'utf8',
    );
    const outPlanModel = runHud(AGY_HUD, { ...basePayload, cycle_mode: 'accept-edits', agent_state: 'idle' }, tmpHome);
    assert.match(outPlanModel, /Orchestrator \(Neon\) \[Plan:neon-high\]/);
    assert.doesNotMatch(outPlanModel, /Exec:neon-high/);
    // Idle suppresses stale thinking even within 30s
    assert.doesNotMatch(outPlanModel, /thinking/);

    // tool_confirmation_pending also suppresses thinking
    const outWait = runHud(AGY_HUD, { ...basePayload, cycle_mode: 'accept-edits', agent_state: 'working', tool_confirmation_pending: true }, tmpHome);
    assert.doesNotMatch(outWait, /thinking/);

    // Zero usage renders empty bar
    const outZero = runHud(
      AGY_HUD,
      { ...basePayload, context_window: { used_percentage: 0, context_window_size: 1000000 } },
      tmpHome,
    );
    assert.match(outZero, /░░░░░░░░░░ 0%/);

    // Plan review hand-back resets phase to [Plan] without stale Exec model
    fs.appendFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', created_at: nowIso, content: 'Plan mode is off: run' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high', created_at: nowIso }),
        JSON.stringify({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', created_at: nowIso, content: '[plan review due]' }),
      ].join('\n') + '\n',
      'utf8',
    );
    const outReview = runHud(AGY_HUD, { ...basePayload, agent_state: 'working' }, tmpHome);
    assert.match(outReview, /Orchestrator \(Neon\) \[Plan\]/);
    assert.doesNotMatch(outReview, /hydrogen-high/);

    // Claude HUD: low usage bar, consistent │, hides agents:0, 0% bar
    const outClaudeLow = runHud(
      CLAUDE_HUD,
      {
        model: { display_name: 'Claude Sonnet 4.5' },
        workspace: { current_dir: ROOT },
        context_window: { remaining_percentage: 93 },
      },
      tmpHome,
    );
    const claudeLines = outClaudeLow.split('\n');
    assert.equal(claudeLines.length, 3);
    assert.match(claudeLines[1], /█░░░░░░░░░ 8%/);
    assert.doesNotMatch(outClaudeLow, /agents:0/);
    assert.doesNotMatch(outClaudeLow, / \| /);
    assert.match(claudeLines[0], / │ /);

    const outClaudeZero = runHud(
      CLAUDE_HUD,
      {
        model: { display_name: 'Claude Sonnet 4.5' },
        workspace: { current_dir: ROOT },
        context_window: { remaining_percentage: 100 },
      },
      tmpHome,
    );
    assert.match(outClaudeZero, /░░░░░░░░░░ 0%/);
  } finally {
    U.trash(tmpHome);
  }
});

test('hud upgrades: displays request elapsed time next to session and tok/s speed in quota display', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-req-speed-'));
  const tmpDir = path.join(tmpHome, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const agySid = 'sess-req-agy-1';
  const claudeSid = 'sess-req-claude-1';
  const cleanupPaths = [
    path.join(tmpDir, `agy-hud-session-${agySid}.json`),
    path.join(tmpDir, `agy-hud-goal-${agySid}.json`),
    path.join(tmpDir, `agy-hud-req-${agySid}.json`),
    path.join(tmpDir, `agy-hud-speed-${agySid}.json`),
    path.join(tmpDir, `claude-hud-session-${claudeSid}.json`),
    path.join(tmpDir, `claude-hud-req-${claudeSid}.json`),
    path.join(tmpDir, `claude-hud-speed-${claudeSid}.json`),
  ];

  try {
    // 1) Antigravity HUD: active req:<dur> next to session:<dur>, transcript step tok/s, idle freeze, and >512KB persistence
    const agyLogDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', agySid, '.system_generated', 'logs');
    fs.mkdirSync(agyLogDir, { recursive: true });
    const agyTranscript = path.join(agyLogDir, 'transcript.jsonl');
    const now = Date.now();
    const sessStartIso = new Date(now - 600_000).toISOString();
    const reqStartIso = new Date(now - 65_000).toISOString();
    const planStartIso = new Date(now - 20_000).toISOString();
    const genericEndIso = new Date(now - 10_000).toISOString();

    const agyEntries = [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: sessStartIso, content: 'older turn' },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: reqStartIso, content: 'current request' },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: planStartIso, output_tokens: 500 },
      { type: 'GENERIC', created_at: genericEndIso, content: 'tool result' },
    ];
    fs.writeFileSync(agyTranscript, agyEntries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    const agyPayload = {
      session_id: agySid,
      transcript_path: agyTranscript,
      agent_state: 'working',
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      workspace: { current_dir: ROOT },
      quota: {
        'gemini-5h': { remaining_fraction: 0.92, reset_in_seconds: 3600 },
        'gemini-weekly': { remaining_fraction: 0.7, reset_in_seconds: 86400 },
      },
      context_window: { used_percentage: 15, context_window_size: 1000000, current_usage: { input_tokens: 150000 } },
    };

    const agyActiveOut = runHud(AGY_HUD, agyPayload, tmpHome);
    assert.match(agyActiveOut, /5h:92%\/1h 7d:70%\/1d 50 tok\/s/);
    assert.match(agyActiveOut, /session:10m │ req:1m(?:0[4-9]|1\d|20)s/);

    // Idle and initializing states freeze req duration at requestLastTimestamp (55s) instead of mtimeMs (now)
    const agyIdleOut = runHud(AGY_HUD, { ...agyPayload, agent_state: 'idle' }, tmpHome);
    assert.match(agyIdleOut, /session:10m │ req:55s/);
    const agyInitOut = runHud(AGY_HUD, { ...agyPayload, agent_state: 'initializing' }, tmpHome);
    assert.match(agyInitOut, /session:10m │ req:55s/);

    // Explicit payload total_output_tokens + total_api_duration_ms overrides transcript speed
    const agyApiOut = runHud(
      AGY_HUD,
      {
        ...agyPayload,
        cost: { total_usd: 0.1, total_api_duration_ms: 4000 },
        context_window: { ...agyPayload.context_window, total_output_tokens: 400 },
      },
      tmpHome,
    );
    assert.match(agyApiOut, /5h:92%\/1h 7d:70%\/1d 100 tok\/s/);

    // Explicit tokens_per_second works standalone even without quota buckets
    const agyNoQuotaOut = runHud(
      AGY_HUD,
      {
        session_id: agySid,
        transcript_path: agyTranscript,
        agent_state: 'working',
        model: { display_name: 'Gemini 4 Neon (XHigh)' },
        workspace: { current_dir: ROOT },
        tokens_per_second: 87.6,
      },
      tmpHome,
    );
    assert.match(agyNoQuotaOut, /88 tok\/s/);

    // Scroll transcript > 512 KB -> cached reqStart persists
    const filler = JSON.stringify({ type: 'GENERIC', created_at: genericEndIso, content: 'x'.repeat(1024) });
    fs.appendFileSync(agyTranscript, `${Array(600).fill(filler).join('\n')}\n`, 'utf8');
    const agyScrolledOut = runHud(AGY_HUD, agyPayload, tmpHome);
    assert.match(agyScrolledOut, /session:10m │ req:1m/);

    // 2) Claude HUD: active req:<dur> ignores tool_result user msgs, freezes on turn_duration, and computes live delta tok/s
    const cNow1 = Date.now();
    const claudeProj = path.join(tmpHome, '.claude', 'projects', 'proj-req');
    fs.mkdirSync(claudeProj, { recursive: true });
    const claudeTranscript = path.join(claudeProj, `${claudeSid}.jsonl`);
    const cReqStartIso = new Date(cNow1 - 45_000).toISOString();
    const cToolResIso = new Date(cNow1 - 30_000).toISOString();
    const cAsstIso = new Date(cNow1 - 20_000).toISOString();

    const claudeEntries = [
      { type: 'user', timestamp: new Date(cNow1 - 300_000).toISOString(), message: { role: 'user', content: 'first prompt' } },
      { type: 'user', timestamp: cReqStartIso, message: { role: 'user', content: 'second prompt' } },
      { type: 'user', timestamp: cToolResIso, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      {
        type: 'assistant',
        timestamp: cAsstIso,
        message: { id: 'msg-1', role: 'assistant', usage: { output_tokens: 300 }, content: [{ type: 'text', text: 'working' }] },
      },
    ];
    fs.writeFileSync(claudeTranscript, claudeEntries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    const claudeBase = {
      session_id: claudeSid,
      transcript_path: claudeTranscript,
      model: { display_name: 'Claude Sonnet 4.5' },
      workspace: { current_dir: ROOT },
      rate_limits: { five_hour: { used_percentage: 20 }, seven_day: { used_percentage: 40 } },
      context_window: { remaining_percentage: 80, total_output_tokens: 500 },
      cost: { total_cost_usd: 0.25, total_api_duration_ms: 10_000 },
    };

    // First render: average 500 tok / 10s = 50 tok/s, active req:45s
    const cOut1 = runHud(CLAUDE_HUD, claudeBase, tmpHome);
    assert.match(cOut1, /5h:80% 7d:60% 50 tok\/s/);
    assert.match(cOut1, /session:5m │ req:(?:4[4-9]|5\d|1m0[0-5])s/);

    // Multi-chunk message.id aggregation in transcript fallback (first chunk 10 tok, final chunk 300 tok over 10s -> 30 tok/s, not 1 tok/s)
    const multiProj = path.join(tmpHome, '.claude', 'projects', 'proj-multi');
    fs.mkdirSync(multiProj, { recursive: true });
    const multiTranscript = path.join(multiProj, 'sess-multi.jsonl');
    fs.writeFileSync(
      multiTranscript,
      [
        JSON.stringify({ type: 'user', timestamp: new Date(now - 20_000).toISOString(), message: { role: 'user', content: 'multi chunk' } }),
        JSON.stringify({ type: 'assistant', timestamp: new Date(now - 18_000).toISOString(), message: { id: 'm-multi', role: 'assistant', usage: { output_tokens: 10 }, content: [{ type: 'thinking', thinking: '...' }] } }),
        JSON.stringify({ type: 'assistant', timestamp: new Date(now - 10_000).toISOString(), message: { id: 'm-multi', role: 'assistant', usage: { output_tokens: 300 }, content: [{ type: 'text', text: 'done' }] } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const cMultiOut = runHud(
      CLAUDE_HUD,
      {
        session_id: 'sess-multi',
        transcript_path: multiTranscript,
        model: { display_name: 'Claude Sonnet 4.5' },
        workspace: { current_dir: ROOT },
        rate_limits: { five_hour: { used_percentage: 20 }, seven_day: { used_percentage: 40 } },
      },
      tmpHome,
    );
    assert.match(cMultiOut, /5h:80% 7d:60% 30 tok\/s/);
    cleanupPaths.push(
      path.join(tmpDir, 'claude-hud-session-sess-multi.json'),
      path.join(tmpDir, 'claude-hud-req-sess-multi.json'),
      path.join(tmpDir, 'claude-hud-speed-sess-multi.json'),
    );

    // Second render: +200 tokens over +2s API time -> live delta 100 tok/s
    const cOut2 = runHud(
      CLAUDE_HUD,
      {
        ...claudeBase,
        context_window: { remaining_percentage: 78, total_output_tokens: 700 },
        cost: { total_cost_usd: 0.35, total_api_duration_ms: 12_000 },
      },
      tmpHome,
    );
    assert.match(cOut2, /5h:80% 7d:60% 100 tok\/s/);

    // turn_duration freezes req time to completed duration (12s)
    fs.appendFileSync(
      claudeTranscript,
      `${JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 12_000, timestamp: new Date().toISOString() })}\n`,
      'utf8',
    );
    const cOutDone = runHud(CLAUDE_HUD, claudeBase, tmpHome);
    assert.match(cOutDone, /session:5m │ req:12s/);

    // tool_result with <system-reminder> or [Review Gate] user message does NOT reset active request timer
    // and isSidechain: true with end_turn does NOT freeze active main turn
    const cNow2 = Date.now();
    const cActiveTs = new Date(cNow2 - 75_000).toISOString();
    fs.appendFileSync(
      claudeTranscript,
      [
        JSON.stringify({ type: 'user', timestamp: cActiveTs, message: { role: 'user', content: 'real prompt 3' } }),
        JSON.stringify({ type: 'user', timestamp: new Date(cNow2 - 20_000).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu2', content: 'ok' }, { type: 'text', text: '<system-reminder>keep going</system-reminder>' }] } }),
        JSON.stringify({ type: 'user', timestamp: new Date(cNow2 - 5_000).toISOString(), message: { role: 'user', content: '[Review Gate] review required' } }),
        JSON.stringify({ type: 'assistant', isSidechain: true, timestamp: new Date(cNow2 - 3_000).toISOString(), message: { id: 'side-1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'sidechain done' }] } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const cOutSynthetic = runHud(CLAUDE_HUD, claudeBase, tmpHome);
    assert.match(cOutSynthetic, /session:5m │ req:1m(?:1[4-9]|2[0-5])s/);

    // Stale payload turn_started_at older than transcriptReqStart must NOT override active req time
    const cOutStalePayload = runHud(
      CLAUDE_HUD,
      { ...claudeBase, turn_started_at: new Date(cNow2 - 500_000).toISOString() },
      tmpHome,
    );
    assert.match(cOutStalePayload, /session:5m │ req:1m(?:1[4-9]|2[0-5])s/);

    // >512 KB scrollover + end_turn without turn_duration freezes at end_turn even when trailing stop_hook_summary arrives
    const cFiller = JSON.stringify({ type: 'assistant', timestamp: new Date(cNow2 - 50_000).toISOString(), message: { id: 'fill', role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(1024) }] } });
    fs.appendFileSync(claudeTranscript, `${Array(600).fill(cFiller).join('\n')}\n`, 'utf8');
    fs.appendFileSync(
      claudeTranscript,
      [
        JSON.stringify({ type: 'assistant', timestamp: new Date(cNow2 - 55_000).toISOString(), message: { id: 'end-1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'final answer' }] } }),
        JSON.stringify({ type: 'system', subtype: 'stop_hook_summary', timestamp: new Date(cNow2 - 1_000).toISOString() }),
      ].join('\n') + '\n',
      'utf8',
    );
    const cOutEndTurnFrozen = runHud(CLAUDE_HUD, claudeBase, tmpHome);
    assert.match(cOutEndTurnFrozen, /session:5m │ req:20s/);

    // >512 KB cold cache (no req cache) + turn_duration freezes even with older payload turn_started_at
    const reqCacheFile = path.join(tmpDir, `claude-hud-req-${claudeSid}.json`);
    if (fs.existsSync(reqCacheFile)) fs.renameSync(reqCacheFile, path.join(tmpHome, 'trashed-req-cache.json'));
    const cNow3 = Date.now();
    fs.appendFileSync(
      claudeTranscript,
      `${JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 18_000, timestamp: new Date(cNow3 - 15_000).toISOString() })}\n`,
      'utf8',
    );
    const cOutScrolledDone = runHud(
      CLAUDE_HUD,
      { ...claudeBase, turn_started_at: new Date(cNow3 - 400_000).toISOString() },
      tmpHome,
    );
    assert.match(cOutScrolledDone, /session:5m │ req:18s/);

    // Stale payload turn_started_at inside finished turn (T1, T2] must stay frozen (#15)
    const cOutBetweenT1T2 = runHud(
      CLAUDE_HUD,
      { ...claudeBase, turn_started_at: new Date(cNow3 - 20_000).toISOString() },
      tmpHome,
    );
    assert.match(cOutBetweenT1T2, /session:5m │ req:18s/);

    // Payload turn_started_at newer than transcript overrides completed state as live active request
    const nowLive = Date.now();
    const cOutPayloadTurn = runHud(
      CLAUDE_HUD,
      { ...claudeBase, turn_started_at: new Date(nowLive - 8_000).toISOString() },
      tmpHome,
    );
    assert.match(cOutPayloadTurn, /session:5m │ req:(?:[789]|1[0-5])s/);

    // Antigravity HUD 300ms poll wallRate: anchor preserved across <0.5s & zero-delta polls, re-anchored on >5000 tok/s jump, cleared on idle
    const wallSid = 'sess-wall-1';
    const wallSpdFile = path.join(tmpDir, `agy-hud-speed-${wallSid}.json`);
    cleanupPaths.push(
      path.join(tmpDir, `agy-hud-session-${wallSid}.json`),
      wallSpdFile,
    );
    const wallBase = {
      session_id: wallSid,
      agent_state: 'working',
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      workspace: { current_dir: tmpHome },
      context_window: { used_percentage: 10, context_window_size: 1000000, total_output_tokens: 100 },
    };
    runHud(AGY_HUD, wallBase, tmpHome);
    // < 0.5s poll with +50 tok must preserve wallTs anchor (set wallTs slightly ahead to avoid CI spawn jitter)
    const wallInit = JSON.parse(fs.readFileSync(wallSpdFile, 'utf8'));
    wallInit.wallTs = Date.now() + 15_000;
    fs.writeFileSync(wallSpdFile, JSON.stringify(wallInit));
    runHud(
      AGY_HUD,
      { ...wallBase, context_window: { used_percentage: 11, context_window_size: 1000000, total_output_tokens: 150 } },
      tmpHome,
    );
    const afterShortPoll = JSON.parse(fs.readFileSync(wallSpdFile, 'utf8'));
    assert.equal(afterShortPoll.wallTs, wallInit.wallTs);

    // 10s window: zero-delta preserves anchor, +1000 tok yields ~100 tok/s (immune to spawn jitter)
    afterShortPoll.wallTs = Date.now() - 10_000;
    fs.writeFileSync(wallSpdFile, JSON.stringify(afterShortPoll));
    runHud(
      AGY_HUD,
      { ...wallBase, context_window: { used_percentage: 11, context_window_size: 1000000, total_output_tokens: 100 } },
      tmpHome,
    );
    const afterZeroDelta = JSON.parse(fs.readFileSync(wallSpdFile, 'utf8'));
    assert.equal(afterZeroDelta.wallTs, afterShortPoll.wallTs);
    afterZeroDelta.wallTs = Date.now() - 10_000;
    fs.writeFileSync(wallSpdFile, JSON.stringify(afterZeroDelta));
    const wallOut = runHud(
      AGY_HUD,
      { ...wallBase, context_window: { used_percentage: 12, context_window_size: 1000000, total_output_tokens: 1100 } },
      tmpHome,
    );
    assert.match(wallOut, /\b(?:[6-9]\d|1[0-2]\d) tok\/s/);

    // > 5000 tok/s jump re-anchors totalOut & wallTs without leaving a bogus spike
    const preJump = JSON.parse(fs.readFileSync(wallSpdFile, 'utf8'));
    preJump.wallTs = Date.now() - 1000;
    fs.writeFileSync(wallSpdFile, JSON.stringify(preJump));
    runHud(
      AGY_HUD,
      { ...wallBase, context_window: { used_percentage: 15, context_window_size: 1000000, total_output_tokens: 101100 } },
      tmpHome,
    );
    const postJump = JSON.parse(fs.readFileSync(wallSpdFile, 'utf8'));
    assert.equal(postJump.totalOut, 101100);
    assert.ok(postJump.wallTs > preJump.wallTs);
    assert.equal(postJump.wallRate, preJump.wallRate);

    // Idle clears wallTs while preserving wallRate
    const idleOut = runHud(
      AGY_HUD,
      { ...wallBase, agent_state: 'idle', context_window: { used_percentage: 15, context_window_size: 1000000, total_output_tokens: 101100 } },
      tmpHome,
    );
    assert.match(idleOut, /\b(?:[6-9]\d|1[0-2]\d) tok\/s/);
    const afterIdle = JSON.parse(fs.readFileSync(wallSpdFile, 'utf8'));
    assert.equal(afterIdle.wallTs, undefined);
    assert.ok(Number.isFinite(afterIdle.wallRate));
  } finally {
    U.trash(tmpHome);
    for (const p of cleanupPaths) U.trash(p);
  }
});

test('antigravity & claude hud: renders live review-gate heartbeat, thinking excerpt, finished verdict, and hides stale/dead entries', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-rg-live-test-'));
  const tmpDir = path.join(tmpHome, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const liveWs = path.join(tmpHome, 'live-ws');
  fs.mkdirSync(liveWs, { recursive: true });
  const realWs = fs.realpathSync(liveWs);
  const normWs = process.platform === 'win32' ? realWs.toLowerCase() : realWs;
  const wsKey = crypto.createHash('sha1').update(normWs).digest('hex').slice(0, 12);
  const agyLiveFile = path.join(tmpDir, `agy-review-gate-live-${wsKey}.json`);
  const claudeLiveFile = path.join(tmpDir, `claude-review-gate-live-${wsKey}.json`);
  const cleanupPaths = [agyLiveFile, claudeLiveFile];

  try {
    const now = Date.now();
    const runningRun = {
      pid: process.pid,
      cwd: realWs,
      model: 'gemini-4-neon-xhigh',
      startedAt: now - 15_000,
      updatedAt: now,
      reads: 5,
      thinkingTokens: 1200,
      thinkingChars: 420,
      outputTokens: 300,
      lastActivity: 'read_file hud.mjs',
      lastThinking: 'Inspecting live bridge and timestamp guards',
      lastMessage: 'Streaming cross-agent reviewer message',
      thinkingStep: 'step #2',
      status: 'running',
      finishedAt: null,
      verdict: '',
    };
    const deadPidRun = {
      ...runningRun,
      pid: 99999999,
      model: 'dead-model',
      lastActivity: 'should-not-appear',
    };
    const staleRun = {
      ...runningRun,
      pid: process.pid + 100000,
      updatedAt: now - 90_000,
      model: 'stale-model',
    };
    const expiredDoneRun = {
      pid: 88888888,
      cwd: realWs,
      model: 'expired-model',
      startedAt: now - 50_000,
      updatedAt: now - 25_000,
      status: 'done',
      finishedAt: now - 25_000,
      verdict: 'Old verdict',
    };

    const payloadRuns = {
      version: 1,
      runs: {
        [String(process.pid)]: runningRun,
        '99999999': deadPidRun,
        [String(staleRun.pid)]: staleRun,
        '88888888': expiredDoneRun,
      },
    };
    fs.writeFileSync(agyLiveFile, JSON.stringify(payloadRuns), 'utf8');
    fs.writeFileSync(claudeLiveFile, JSON.stringify({
      ...payloadRuns,
      runs: {
        ...payloadRuns.runs,
        [String(process.pid)]: { ...runningRun, model: 'claude-opus-4-6' },
      },
    }), 'utf8');

    const agyOut = runHud(
      AGY_HUD,
      { model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: liveWs } },
      tmpHome,
    );
    assert.match(agyOut, /🔍 RG neon-xhigh \d+s [♥♡] │ reads:5 │ think:1k │ read_file hud\.mjs/);
    assert.match(agyOut, /💭 \[step #2\] Inspecting live bridge and timestamp guards/);
    assert.match(agyOut, /💬 Streaming cross-agent reviewer message/);
    assert.doesNotMatch(agyOut, /dead-model|stale-model|expired-model/);

    const claudeOut = runHud(
      CLAUDE_HUD,
      { model: { display_name: 'Claude Sonnet 4.5' }, workspace: { current_dir: liveWs } },
      tmpHome,
    );
    assert.match(claudeOut, /🔍 RG opus-4-6 \d+s [♥♡] │ reads:5 │ think:1k │ read_file hud\.mjs/);
    assert.match(claudeOut, /💭 \[step #2\] Inspecting live bridge and timestamp guards/);
    assert.match(claudeOut, /💬 Streaming cross-agent reviewer message/);

    // Finished verdict within 20s renders ✓ RG / ⚠ RG
    const doneNow = Date.now();
    const donePayload = {
      version: 1,
      runs: {
        [String(process.pid)]: {
          ...runningRun,
          startedAt: doneNow - 15_000,
          updatedAt: doneNow - 1_000,
          status: 'done',
          finishedAt: doneNow - 1_000,
          verdict: 'OK — no issues',
        },
      },
    };
    fs.writeFileSync(agyLiveFile, JSON.stringify(donePayload), 'utf8');
    const agyDoneOut = runHud(
      AGY_HUD,
      { model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: liveWs } },
      tmpHome,
    );
    assert.match(agyDoneOut, /✓ RG neon-xhigh \d+s │ OK — no issues/);

    // Live PID (process.pid) with stale updatedAt (>60s) must be hidden by RG_LIVE_STALE_MS on both HUDs
    const liveStalePayload = {
      version: 1,
      runs: {
        [String(process.pid)]: {
          ...runningRun,
          pid: process.pid,
          updatedAt: now - 90_000,
          model: 'stale-live-pid',
        },
      },
    };
    fs.writeFileSync(agyLiveFile, JSON.stringify(liveStalePayload), 'utf8');
    fs.writeFileSync(claudeLiveFile, JSON.stringify(liveStalePayload), 'utf8');
    const agyStaleOut = runHud(AGY_HUD, { model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: liveWs } }, tmpHome);
    const claudeStaleOut = runHud(CLAUDE_HUD, { model: { display_name: 'Claude Sonnet 4.5' }, workspace: { current_dir: liveWs } }, tmpHome);
    assert.doesNotMatch(agyStaleOut, /stale-live-pid|🔍 RG/);
    assert.doesNotMatch(claudeStaleOut, /stale-live-pid|🔍 RG/);

    // {"version":1,"runs":null} must not crash Object.entries(null) on either HUD
    fs.writeFileSync(agyLiveFile, JSON.stringify({ version: 1, runs: null }), 'utf8');
    fs.writeFileSync(claudeLiveFile, JSON.stringify({ version: 1, runs: null }), 'utf8');
    const agyNullOut = runHud(AGY_HUD, { model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: liveWs } }, tmpHome);
    const claudeNullOut = runHud(CLAUDE_HUD, { model: { display_name: 'Claude Sonnet 4.5' }, workspace: { current_dir: liveWs } }, tmpHome);
    assert.match(agyNullOut, /Gemini 4 Neon/);
    assert.match(claudeNullOut, /Claude Sonnet 4\.5/);

    // Session isolation: concurrent runs in the same workspace only show in their own session
    const isoNow = Date.now();
    const isoPayload = {
      version: 1,
      runs: {
        [String(process.pid)]: {
          ...runningRun,
          pid: process.pid,
          sessionId: 'sess-A',
          model: 'model-for-a',
          startedAt: isoNow - 5_000,
          updatedAt: isoNow,
          lastActivity: 'reviewing-sess-A',
        },
        '77777777': {
          ...runningRun,
          pid: 77777777,
          sessionId: 'sess-B',
          model: 'model-for-b',
          status: 'done',
          startedAt: isoNow - 10_000,
          updatedAt: isoNow - 1_000,
          finishedAt: isoNow - 1_000,
          verdict: 'verdict-sess-B',
        },
      },
    };
    fs.writeFileSync(agyLiveFile, JSON.stringify(isoPayload), 'utf8');
    fs.writeFileSync(claudeLiveFile, JSON.stringify(isoPayload), 'utf8');

    const agySessA = runHud(AGY_HUD, { session_id: 'sess-A', model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: liveWs } }, tmpHome);
    assert.match(agySessA, /model-for-a|reviewing-sess-A/);
    assert.doesNotMatch(agySessA, /model-for-b|verdict-sess-B/);

    const agySessB = runHud(AGY_HUD, { session_id: 'sess-B', model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: liveWs } }, tmpHome);
    assert.match(agySessB, /model-for-b|verdict-sess-B/);
    assert.doesNotMatch(agySessB, /model-for-a|reviewing-sess-A/);

    const claudeSessA = runHud(CLAUDE_HUD, { session_id: 'sess-A', model: { display_name: 'Claude Sonnet 4.5' }, workspace: { current_dir: liveWs } }, tmpHome);
    assert.match(claudeSessA, /model-for-a|reviewing-sess-A/);
    assert.doesNotMatch(claudeSessA, /model-for-b|verdict-sess-B/);

    const claudeSessB = runHud(CLAUDE_HUD, { session_id: 'sess-B', model: { display_name: 'Claude Sonnet 4.5' }, workspace: { current_dir: liveWs } }, tmpHome);
    assert.match(claudeSessB, /model-for-b|verdict-sess-B/);
    assert.doesNotMatch(claudeSessB, /model-for-a|reviewing-sess-A/);

    // Idle 3rd session (sess-C) and unidentified HUD (no session_id) must NOT see session-scoped runs
    const agySessC = runHud(AGY_HUD, { session_id: 'sess-C', model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: liveWs } }, tmpHome);
    assert.doesNotMatch(agySessC, /model-for-a|model-for-b|reviewing-sess-A|verdict-sess-B/);
    const agyNoSid = runHud(AGY_HUD, { model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: liveWs } }, tmpHome);
    assert.doesNotMatch(agyNoSid, /model-for-a|model-for-b|reviewing-sess-A|verdict-sess-B/);

    // Antigravity HUD resolves camelCase conversationId and brain transcript_path
    const agyCamel = runHud(AGY_HUD, { conversationId: 'sess-A', model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: liveWs } }, tmpHome);
    assert.match(agyCamel, /model-for-a|reviewing-sess-A/);
    assert.doesNotMatch(agyCamel, /model-for-b/);
    const agyFromTranscript = runHud(
      AGY_HUD,
      { transcript_path: path.join(tmpHome, 'brain', 'sess-B', '.system_generated', 'logs', 'transcript.jsonl'), model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: liveWs } },
      tmpHome,
    );
    assert.match(agyFromTranscript, /model-for-b|verdict-sess-B/);
    assert.doesNotMatch(agyFromTranscript, /model-for-a/);

    // Claude HUD must NOT borrow workspace-shared .omc/state/hud-state.json or hud-stdin-cache.json for review-gate live filtering
    const omcStateDir = path.join(liveWs, '.omc', 'state');
    fs.mkdirSync(omcStateDir, { recursive: true });
    fs.writeFileSync(path.join(omcStateDir, 'hud-state.json'), JSON.stringify({ sessionId: 'sess-A' }), 'utf8');
    fs.writeFileSync(path.join(omcStateDir, 'hud-stdin-cache.json'), JSON.stringify({ session_id: 'sess-A', cwd: liveWs }), 'utf8');
    const claudeNoSidWithOmc = runHud(CLAUDE_HUD, { model: { display_name: 'Claude Sonnet 4.5' }, workspace: { current_dir: liveWs } }, tmpHome);
    assert.doesNotMatch(claudeNoSidWithOmc, /model-for-a|model-for-b/);

    // Claude HUD derives liveSessionId from .claude/projects/<proj>/<sid>.jsonl and rejects generic transcript.jsonl
    const claudeFromProjTranscript = runHud(
      CLAUDE_HUD,
      { transcript_path: path.join(tmpHome, '.claude', 'projects', 'proj-x', 'sess-B.jsonl'), model: { display_name: 'Claude Sonnet 4.5' }, workspace: { current_dir: liveWs } },
      tmpHome,
    );
    assert.match(claudeFromProjTranscript, /model-for-b|verdict-sess-B/);
    assert.doesNotMatch(claudeFromProjTranscript, /model-for-a/);
    const claudeFromGenericTranscript = runHud(
      CLAUDE_HUD,
      { transcript_path: path.join(tmpHome, '.claude', 'projects', 'proj-x', 'transcript.jsonl'), model: { display_name: 'Claude Sonnet 4.5' }, workspace: { current_dir: liveWs } },
      tmpHome,
    );
    assert.doesNotMatch(claudeFromGenericTranscript, /model-for-a|model-for-b/);

    // showReviewGate: false hides live RG lines (fresh running payload avoids vacuous TTL pass)
    const suppressNow = Date.now();
    fs.writeFileSync(agyLiveFile, JSON.stringify({
      version: 1,
      runs: {
        [String(process.pid)]: {
          ...runningRun,
          startedAt: suppressNow - 5_000,
          updatedAt: suppressNow,
        },
      },
    }), 'utf8');
    const agyCfgDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    fs.mkdirSync(agyCfgDir, { recursive: true });
    fs.writeFileSync(path.join(agyCfgDir, 'hud-config.json'), JSON.stringify({ showReviewGate: false }), 'utf8');
    const agySuppressed = runHud(
      AGY_HUD,
      { model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: liveWs } },
      tmpHome,
    );
    assert.doesNotMatch(agySuppressed, /OK — no issues|🔍 RG|✓ RG/);
  } finally {
    U.trash(tmpHome);
    for (const p of cleanupPaths) U.trash(p);
  }
});

test('antigravity hud resets pendingPlanner on trailing SYSTEM_MESSAGE so transcriptMtimeMs never fakes tok/s', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-sysmsg-speed-'));
  const tmpDir = path.join(tmpHome, 'tmp');
  const sid = 'sess-sysmsg-spd';
  try {
    const transcriptDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');
    const userTs = new Date(Date.now() - 35_000).toISOString();
    const plannerTs = new Date(Date.now() - 30_000).toISOString();

    // Case 1: trailing SYSTEM_MESSAGE WITHOUT created_at keeps lastEventTs === plannerTs,
    // proving pendingPlanner = null reset is what blocks fake transcriptMtimeMs tok/s
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: userTs, content: 'do work' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: plannerTs, output_tokens: 300 }),
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>[plan review due]</SYSTEM_MESSAGE>' }),
      ].join('\n') + '\n',
      'utf8',
    );
    const out1 = runHud(
      AGY_HUD,
      { session_id: sid, transcript_path: transcriptPath, model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: tmpHome } },
      tmpHome,
    );
    assert.match(out1, /session:/);
    assert.match(out1, /req:/);
    assert.doesNotMatch(out1, /\btok\/s/);
    const spdFile = path.join(tmpDir, `agy-hud-speed-${sid}.json`);
    if (fs.existsSync(spdFile)) {
      const spd = JSON.parse(fs.readFileSync(spdFile, 'utf8'));
      assert.equal(spd.transcriptRate, undefined);
    }

    // Case 2: trailing GENERIC after SYSTEM_MESSAGE also does not fake tok/s
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'GENERIC', content: 'post-system event' })}\n`,
      'utf8',
    );
    const out2 = runHud(
      AGY_HUD,
      { session_id: sid, transcript_path: transcriptPath, model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: tmpHome } },
      tmpHome,
    );
    assert.match(out2, /session:/);
    assert.doesNotMatch(out2, /\btok\/s/);

    // #17: Stale turn_started_at in payload must NOT override a newer USER_EXPLICIT in transcript
    const freshUserTs = new Date(Date.now() - 12_000).toISOString();
    const stalePayloadTs = new Date(Date.now() - 10 * 60_000).toISOString();
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: freshUserTs, content: 'new turn' })}\n`,
      'utf8',
    );
    const out3 = runHud(
      AGY_HUD,
      {
        session_id: sid,
        transcript_path: transcriptPath,
        agent_state: 'running',
        turn_started_at: stalePayloadTs,
        model: { display_name: 'Gemini 4 Neon' },
        workspace: { current_dir: tmpHome },
      },
      tmpHome,
    );
    assert.match(out3, /req:\d+s\b/);
    assert.doesNotMatch(out3, /req:10m/);
  } finally {
    U.trash(tmpHome);
  }
});

test('claude hud unfreezes req duration during Stop-hook continuation and updates on second end_turn', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-hud-cont-'));
  const sid = 'sess-claude-cont';
  try {
    const projDir = path.join(tmpHome, '.claude', 'projects', 'proj-cont');
    fs.mkdirSync(projDir, { recursive: true });
    const tPath = path.join(projDir, `${sid}.jsonl`);
    const t0 = Date.now() - 60_000;
    const iso = (offsetMs) => new Date(t0 + offsetMs).toISOString();
    fs.writeFileSync(
      tPath,
      [
        JSON.stringify({ type: 'user', timestamp: iso(0), message: { role: 'user', content: 'implement feature' } }),
        JSON.stringify({ type: 'assistant', timestamp: iso(10_000), message: { role: 'assistant', id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }),
        JSON.stringify({ type: 'user', timestamp: iso(12_000), message: { role: 'user', content: '[Review Gate] Bạn vừa sửa file...' } }),
        JSON.stringify({ type: 'assistant', timestamp: iso(30_000), message: { role: 'assistant', id: 'm2', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a.js' } }] } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const activeOut = runHud(
      CLAUDE_HUD,
      { session_id: sid, transcript_path: tPath, model: { display_name: 'Claude Opus 4.6' }, workspace: { current_dir: tmpHome } },
      tmpHome,
    );
    assert.match(activeOut, /req:1m(?:\d{2}s)?\b/, `Active continuation req timer must not stay frozen at 10s: ${activeOut}`);
    assert.doesNotMatch(activeOut, /req:10s/);

    fs.appendFileSync(
      tPath,
      `${JSON.stringify({ type: 'assistant', timestamp: iso(60_000), message: { role: 'assistant', id: 'm3', stop_reason: 'end_turn', content: [{ type: 'text', text: 'fixed' }] } })}\n`,
      'utf8',
    );
    const doneOut = runHud(
      CLAUDE_HUD,
      { session_id: sid, transcript_path: tPath, model: { display_name: 'Claude Opus 4.6' }, workspace: { current_dir: tmpHome } },
      tmpHome,
    );
    assert.match(doneOut, /req:1m\b/, `Second end_turn must update req duration to 1m: ${doneOut}`);
    assert.doesNotMatch(doneOut, /req:10s/);

    // >512KB scrollover after end_turn #1 -> [Review Gate] -> end_turn #2 must NOT stay stuck on cached 10s
    const filler = JSON.stringify({ type: 'assistant', timestamp: iso(25_000), message: { id: 'fill', role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(1024) }] } });
    const scrollProj = path.join(tmpHome, '.claude', 'projects', 'proj-scroll');
    fs.mkdirSync(scrollProj, { recursive: true });
    const scrollSid = 'sess-claude-scroll';
    const scrollPath = path.join(scrollProj, `${scrollSid}.jsonl`);
    fs.writeFileSync(
      scrollPath,
      [
        JSON.stringify({ type: 'user', timestamp: iso(0), message: { role: 'user', content: 'start' } }),
        JSON.stringify({ type: 'assistant', timestamp: iso(10_000), message: { role: 'assistant', id: 's1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'first' }] } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const firstDone = runHud(CLAUDE_HUD, { session_id: scrollSid, transcript_path: scrollPath, model: { display_name: 'Claude Opus 4.6' }, workspace: { current_dir: tmpHome } }, tmpHome);
    assert.match(firstDone, /req:10s\b/);

    fs.appendFileSync(
      scrollPath,
      [
        ...Array(600).fill(filler),
        JSON.stringify({ type: 'user', timestamp: iso(12_000), message: { role: 'user', content: '[Review Gate] continue' } }),
        JSON.stringify({ type: 'assistant', timestamp: iso(60_000), message: { role: 'assistant', id: 's2', stop_reason: 'end_turn', content: [{ type: 'text', text: 'second' }] } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const secondDone = runHud(CLAUDE_HUD, { session_id: scrollSid, transcript_path: scrollPath, model: { display_name: 'Claude Opus 4.6' }, workspace: { current_dir: tmpHome } }, tmpHome);
    assert.match(secondDone, /req:1m\b/, `>512KB scrollover end_turn #2 must update req to 1m: ${secondDone}`);
    assert.doesNotMatch(secondDone, /req:10s/);
  } finally {
    U.trash(tmpHome);
  }
});

test('claude hud: req timer tracks the current request, resets on each new request, and includes tool/RG waits', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-hud-current-req-'));
  try {
    const projDir = path.join(tmpHome, '.claude', 'projects', 'proj-current-req');
    fs.mkdirSync(projDir, { recursive: true });
    const payloadFor = (sid, transcriptPath) => ({
      session_id: sid,
      transcript_path: transcriptPath,
      model: { display_name: 'Claude Sonnet 4.5' },
      workspace: { current_dir: ROOT },
    });
    const writeEntries = (file, entries) => fs.writeFileSync(
      file,
      entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8',
    );
    const appendEntries = (file, entries) => fs.appendFileSync(
      file,
      entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8',
    );

    // 1) A new human request resets the timer; tool/script waits inside the current request keep counting.
    const sid1 = 'sess-current-req-reset';
    const t1 = path.join(projDir, `${sid1}.jsonl`);
    const now1 = Date.now();
    const iso1 = (offsetMs) => new Date(now1 + offsetMs).toISOString();
    writeEntries(t1, [
      { type: 'user', timestamp: iso1(-400_000), message: { role: 'user', content: 'old request' } },
      { type: 'api-request', timestamp: iso1(-395_000) },
      { type: 'assistant', timestamp: iso1(-380_000), message: { role: 'assistant', id: 'old-a', stop_reason: 'end_turn', content: [{ type: 'text', text: 'old done' }] } },
      { type: 'user', timestamp: iso1(-120_000), message: { role: 'user', content: 'new request' } },
    ]);

    // The new request resets req to 0 and starts from its own prompt (api-request entries are ignored).
    let out = runHud(CLAUDE_HUD, payloadFor(sid1, t1), tmpHome);
    assert.ok(extractReqSeconds(out) >= 118 && extractReqSeconds(out) <= 140, `New request must reset and count live: ${extractReqSeconds(out)} ${out}`);

    appendEntries(t1, [{ type: 'api-request', timestamp: iso1(-119_000) }]);
    out = runHud(CLAUDE_HUD, payloadFor(sid1, t1), tmpHome);
    assert.ok(extractReqSeconds(out) >= 118 && extractReqSeconds(out) <= 140, `api-request must not restart or pause the timer: ${extractReqSeconds(out)} ${out}`);

    // Tool/script gaps count while the current request is still processing.
    appendEntries(t1, [
      { type: 'user', timestamp: iso1(-100_000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } },
      { type: 'assistant', timestamp: iso1(-90_000), message: { role: 'assistant', id: 'a1', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu2', name: 'Read', input: { file_path: 'a' } }] } },
      { type: 'api-request', timestamp: iso1(-80_000) },
    ]);
    out = runHud(CLAUDE_HUD, payloadFor(sid1, t1), tmpHome);
    assert.ok(extractReqSeconds(out) >= 118 && extractReqSeconds(out) <= 140, `Current request stays active across tool waits: ${extractReqSeconds(out)} ${out}`);

    // Turn end freezes the elapsed duration of the current request (prompt -> end_turn = 50s).
    appendEntries(t1, [{
      type: 'assistant',
      timestamp: iso1(-70_000),
      message: { role: 'assistant', id: 'a2', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] },
    }]);
    out = runHud(CLAUDE_HUD, payloadFor(sid1, t1), tmpHome);
    assert.equal(extractReqSeconds(out), 50, `Current request duration includes tool waits until end_turn: ${extractReqSeconds(out)} ${out}`);

    appendEntries(t1, [{ type: 'system', subtype: 'turn_duration', durationMs: 50_000, timestamp: iso1(-69_000) }]);
    out = runHud(CLAUDE_HUD, payloadFor(sid1, t1), tmpHome);
    assert.equal(extractReqSeconds(out), 50, `turn_duration keeps the same current-request duration: ${extractReqSeconds(out)} ${out}`);

    out = runHud(
      CLAUDE_HUD,
      { ...payloadFor(sid1, t1), turn_started_at: new Date(now1 - 200_000).toISOString() },
      tmpHome,
    );
    assert.equal(extractReqSeconds(out), 50, `Stale payload turn_started_at must not override the finished turn: ${extractReqSeconds(out)} ${out}`);

    // 1b) The next request resets the timer; >512KB scroll keeps the active start via cache.
    appendEntries(t1, [
      { type: 'user', timestamp: iso1(-50_000), message: { role: 'user', content: 'next request' } },
      { type: 'api-request', timestamp: iso1(-49_000) },
    ]);
    out = runHud(CLAUDE_HUD, payloadFor(sid1, t1), tmpHome);
    assert.ok(extractReqSeconds(out) >= 48 && extractReqSeconds(out) <= 70, `Next request resets req to its own elapsed time: ${extractReqSeconds(out)} ${out}`);

    const fillerLine = JSON.stringify({
      type: 'system',
      subtype: 'stop_hook_summary',
      timestamp: iso1(-48_000),
      pad: 'x'.repeat(1024),
    });
    fs.appendFileSync(t1, `${Array(600).fill(fillerLine).join('\n')}\n`, 'utf8');
    out = runHud(CLAUDE_HUD, payloadFor(sid1, t1), tmpHome);
    assert.ok(extractReqSeconds(out) >= 48 && extractReqSeconds(out) <= 70, `Cached request start survives >512KB scroll: ${extractReqSeconds(out)} ${out}`);

    appendEntries(t1, [{
      type: 'assistant',
      timestamp: iso1(-45_000),
      message: { role: 'assistant', id: 'a3', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] },
    }]);
    out = runHud(CLAUDE_HUD, payloadFor(sid1, t1), tmpHome);
    assert.equal(extractReqSeconds(out), 5, `Second request ends at 5s (prompt -50s to end -45s): ${extractReqSeconds(out)} ${out}`);

    // 2) api-request without assistant is finalized by turn_duration and then stays frozen.
    const sid2 = 'sess-current-req-abort';
    const t2 = path.join(projDir, `${sid2}.jsonl`);
    const now2 = Date.now();
    const iso2 = (offsetMs) => new Date(now2 + offsetMs).toISOString();
    writeEntries(t2, [
      { type: 'user', timestamp: iso2(-100_000), message: { role: 'user', content: 'abort turn' } },
      { type: 'api-request', timestamp: iso2(-95_000) },
    ]);
    out = runHud(CLAUDE_HUD, payloadFor(sid2, t2), tmpHome);
    assert.ok(extractReqSeconds(out) >= 98 && extractReqSeconds(out) <= 120, `Request counts while in flight: ${extractReqSeconds(out)} ${out}`);

    appendEntries(t2, [{ type: 'system', subtype: 'turn_duration', durationMs: 60_000, timestamp: iso2(-40_000) }]);
    out = runHud(CLAUDE_HUD, payloadFor(sid2, t2), tmpHome);
    assert.equal(extractReqSeconds(out), 60, `Current request finalized at turn_duration: ${extractReqSeconds(out)} ${out}`);
    appendEntries(t2, [{ type: 'system', subtype: 'stop_hook_summary', timestamp: iso2(-1_000) }]);
    out = runHud(CLAUDE_HUD, payloadFor(sid2, t2), tmpHome);
    assert.equal(extractReqSeconds(out), 60, `Finished request stays frozen: ${extractReqSeconds(out)} ${out}`);

    // 3) Interrupt freezes the current-request duration instead of continuing to count.
    const sid3 = 'sess-current-req-interrupt';
    const t3 = path.join(projDir, `${sid3}.jsonl`);
    const now3 = Date.now();
    const iso3 = (offsetMs) => new Date(now3 + offsetMs).toISOString();
    writeEntries(t3, [
      { type: 'user', timestamp: iso3(-80_000), message: { role: 'user', content: 'interrupt me' } },
      { type: 'api-request', timestamp: iso3(-75_000) },
      { type: 'user', timestamp: iso3(-50_000), message: { role: 'user', content: '[Request interrupted by user]' } },
    ]);
    out = runHud(CLAUDE_HUD, payloadFor(sid3, t3), tmpHome);
    assert.equal(extractReqSeconds(out), 30, `Interrupted request freezes at elapsed time: ${extractReqSeconds(out)} ${out}`);
    out = runHud(CLAUDE_HUD, payloadFor(sid3, t3), tmpHome);
    assert.equal(extractReqSeconds(out), 30, `Interrupted request stays frozen: ${extractReqSeconds(out)} ${out}`);

    // Late tool_result / assistant entries after interrupt must not unfreeze the timer.
    appendEntries(t3, [
      { type: 'user', timestamp: iso3(-45_000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'late-tu', content: 'done' }] } },
      { type: 'assistant', timestamp: iso3(-40_000), message: { role: 'assistant', id: 'late-a', stop_reason: 'tool_use', content: [{ type: 'text', text: 'late' }] } },
      { type: 'assistant', timestamp: iso3(-35_000), message: { role: 'assistant', id: 'late-end', stop_reason: 'end_turn', content: [{ type: 'text', text: 'late end' }] } },
    ]);
    out = runHud(CLAUDE_HUD, payloadFor(sid3, t3), tmpHome);
    assert.equal(extractReqSeconds(out), 30, `Late entries must not unfreeze an interrupted request: ${extractReqSeconds(out)} ${out}`);

    // 4) Compaction does not reset or freeze the current request.
    const sid4 = 'sess-current-req-compact';
    const t4 = path.join(projDir, `${sid4}.jsonl`);
    const now4 = Date.now();
    const iso4 = (offsetMs) => new Date(now4 + offsetMs).toISOString();
    writeEntries(t4, [
      { type: 'user', timestamp: iso4(-70_000), message: { role: 'user', content: 'compact turn' } },
      { type: 'api-request', timestamp: iso4(-65_000) },
      { type: 'assistant', timestamp: iso4(-60_000), message: { role: 'assistant', id: 'c1', stop_reason: 'tool_use', content: [{ type: 'text', text: 'partial' }] } },
      { type: 'system', subtype: 'compact_boundary', timestamp: iso4(-50_000) },
      { type: 'user', isCompactSummary: true, timestamp: iso4(-48_000), message: { role: 'user', content: 'compaction summary' } },
      { type: 'assistant', timestamp: iso4(-40_000), message: { role: 'assistant', id: 'c2', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } },
    ]);
    out = runHud(CLAUDE_HUD, payloadFor(sid4, t4), tmpHome);
    assert.equal(extractReqSeconds(out), 30, `Compaction does not reset or freeze the current request: ${extractReqSeconds(out)} ${out}`);

    // 5) Stop-hook continuation belongs to the same request; its RG wait is included in the final duration.
    const sid5 = 'sess-current-req-cont';
    const t5 = path.join(projDir, `${sid5}.jsonl`);
    const now5 = Date.now();
    const iso5 = (offsetMs) => new Date(now5 + offsetMs).toISOString();
    writeEntries(t5, [
      { type: 'user', timestamp: iso5(-90_000), message: { role: 'user', content: 'implement feature' } },
      { type: 'api-request', timestamp: iso5(-85_000) },
      { type: 'assistant', timestamp: iso5(-70_000), message: { role: 'assistant', id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } },
      { type: 'user', timestamp: iso5(-65_000), message: { role: 'user', content: '[Review Gate] continue' } },
      { type: 'api-request', timestamp: iso5(-60_000) },
    ]);
    out = runHud(CLAUDE_HUD, payloadFor(sid5, t5), tmpHome);
    assert.ok(extractReqSeconds(out) >= 88 && extractReqSeconds(out) <= 110, `Continuation resumes the current request from its original start: ${extractReqSeconds(out)} ${out}`);

    appendEntries(t5, [{
      type: 'assistant',
      timestamp: iso5(-50_000),
      message: { role: 'assistant', id: 'm2', stop_reason: 'end_turn', content: [{ type: 'text', text: 'fixed' }] },
    }]);
    out = runHud(CLAUDE_HUD, payloadFor(sid5, t5), tmpHome);
    assert.equal(extractReqSeconds(out), 40, `Final duration includes the RG wait (-70s -> -65s): ${extractReqSeconds(out)} ${out}`);
  } finally {
    U.trash(tmpHome);
  }
});

test('hud account/email/host display, 3-line/2-line/compact layouts, and 1s refreshInterval config', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-account-host-'));
  try {
    const agyDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    const claudeDir = path.join(tmpHome, '.claude');
    fs.mkdirSync(agyDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    // 1) Antigravity HUD: email + plan_tier + custom host on line 1
    const agyOut = runHud(
      AGY_HUD,
      {
        agent_state: 'idle',
        email: 'dev@example.com',
        plan_tier: 'Pro',
        base_url: 'http://192.168.1.68:20126/v1',
        model: { display_name: 'Gemini 4 Neon (Medium)' },
        workspace: { current_dir: tmpHome },
        context_window: { used_percentage: 20, context_window_size: 1000000 },
      },
      tmpHome,
    );
    const agyLines = agyOut.split('\n');
    assert.equal(agyLines.length, 3);
    assert.match(agyLines[0], /👤 dev@example\.com \(Pro\)/);
    assert.match(agyLines[0], /🌐 192\.168\.1\.68:20126/);

    // Antigravity HUD: GCP project fallback works even when email is present (and custom baseUrl overrides GCP)
    fs.writeFileSync(
      path.join(agyDir, 'settings.json'),
      JSON.stringify({ gcp: { projectId: 'my-gcp-proj' } }),
    );
    const agyGcpWithEmail = runHud(
      AGY_HUD,
      { email: 'dev@example.com', model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: tmpHome }, context_window: { used_percentage: 10 } },
      tmpHome,
    );
    assert.match(agyGcpWithEmail.split('\n')[0], /👤 dev@example\.com/);
    assert.match(agyGcpWithEmail.split('\n')[0], /🌐 gcp:my-gcp-proj/);

    fs.writeFileSync(
      path.join(agyDir, 'settings.json'),
      JSON.stringify({ gcp: { projectId: 'my-gcp-proj' }, customModelsConfig: { baseUrl: '   ', endpoint: 'https://proxy.internal:8443/v1' } }),
    );
    const agyFallback = runHud(
      AGY_HUD,
      { model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: tmpHome }, context_window: { used_percentage: 10 } },
      tmpHome,
    );
    assert.match(agyFallback.split('\n')[0], /🌐 proxy\.internal:8443/);

    // Antigravity HUD: legacy two-line layout + showAccount: false
    fs.writeFileSync(path.join(agyDir, 'hud-config.json'), JSON.stringify({ layout: 'two-line', showAccount: false }));
    const agyTwoLine = runHud(
      AGY_HUD,
      {
        email: 'hidden@example.com',
        model: { display_name: 'Gemini 4 Neon' },
        workspace: { current_dir: tmpHome },
        context_window: { used_percentage: 15 },
      },
      tmpHome,
    );
    assert.equal(agyTwoLine.split('\n').length, 2);
    assert.doesNotMatch(agyTwoLine, /hidden@example\.com|my-gcp-proj|proxy\.internal/);

    // 2) Claude Code HUD: ANTHROPIC_BASE_URL from settings.json + OAuth email from ~/.claude.json
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://192.168.1.68:20126/v1' } }),
    );
    fs.writeFileSync(
      path.join(tmpHome, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'thanh@company.com', displayName: 'Thanh', subscriptionType: 'Max' } }),
    );
    fs.writeFileSync(
      path.join(claudeDir, 'review-gate.json'),
      JSON.stringify({ enabled: true, model: 'claude-opus-4-6' }),
    );
    const claudeOut = runHud(
      CLAUDE_HUD,
      {
        agent_state: 'working',
        model: { display_name: 'Claude Sonnet 5' },
        workspace: { current_dir: tmpHome },
        context_window: { remaining_percentage: 80 },
      },
      tmpHome,
    );
    const claudeLines = claudeOut.split('\n');
    assert.equal(claudeLines.length, 3);
    assert.match(claudeLines[0], /● WORK/);
    assert.match(claudeLines[0], /👤 thanh@company\.com \(Max\)/);
    assert.match(claudeLines[0], /🌐 192\.168\.1\.68:20126/);
    assert.match(claudeLines[2], /RG:opus-4-6/);

    // Claude Code HUD: unexpanded placeholder __AI_BASE_URL__ is ignored; Bedrock env renders bedrock host
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: '__AI_BASE_URL__' } }),
    );
    const claudeBedrock = runHud(
      CLAUDE_HUD,
      {
        model: { display_name: 'Claude Sonnet 5' },
        workspace: { current_dir: tmpHome },
        context_window: { remaining_percentage: 80 },
      },
      tmpHome,
      { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1' },
    );
    assert.doesNotMatch(claudeBedrock, /__AI_BASE_URL__/);
    assert.match(claudeBedrock.split('\n')[0], /🌐 bedrock:us-east-1/);

    // Claude Code HUD: placeholder in env falls back cleanly to valid settings.json URL; custom CLAUDE_CONFIG_DIR does not leak default ~/.claude.json
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://192.168.1.68:20126/v1' } }),
    );
    const claudePlaceholderFallback = runHud(
      CLAUDE_HUD,
      {
        model: { display_name: 'Claude Sonnet 5' },
        workspace: { current_dir: tmpHome },
        context_window: { remaining_percentage: 80 },
      },
      tmpHome,
      { ANTHROPIC_BASE_URL: '__AI_BASE_URL__' },
    );
    assert.match(claudePlaceholderFallback.split('\n')[0], /🌐 192\.168\.1\.68:20126/);

    const customClaudeDir = path.join(tmpHome, '.claude-work');
    fs.mkdirSync(customClaudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(customClaudeDir, 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://work-proxy.local/v1' } }),
    );
    const claudeCustomProfile = runHud(
      CLAUDE_HUD,
      {
        model: { display_name: 'Claude Sonnet 5' },
        workspace: { current_dir: tmpHome },
        context_window: { remaining_percentage: 80 },
      },
      tmpHome,
      { CLAUDE_CONFIG_DIR: customClaudeDir },
    );
    assert.match(claudeCustomProfile.split('\n')[0], /🌐 work-proxy\.local/);
    assert.doesNotMatch(claudeCustomProfile, /thanh@company\.com/);

    // Claude Code HUD: two-line layout + showAccount: false hides both account and valid host
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://192.168.1.68:20126/v1' } }),
    );
    fs.writeFileSync(path.join(claudeDir, 'hud-config.json'), JSON.stringify({ layout: 'two-line', showAccount: false }));
    const claudeTwoLine = runHud(
      CLAUDE_HUD,
      {
        model: { display_name: 'Claude Sonnet 5' },
        workspace: { current_dir: tmpHome },
        context_window: { remaining_percentage: 80 },
      },
      tmpHome,
    );
    assert.equal(claudeTwoLine.split('\n').length, 2);
    assert.match(claudeTwoLine.split('\n')[0], /RG:opus-4-6/);
    assert.doesNotMatch(claudeTwoLine, /thanh@company\.com|192\.168\.1\.68/);

    // 3) Claude settings template configures 1s auto-refreshInterval (per-second HUD timer); OMP & Codex templates configure unified statusLine
    const claudeSettingsTpl = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'templates', 'claude', 'settings.json'), 'utf8'),
    );
    assert.equal(claudeSettingsTpl?.statusLine?.refreshInterval, 1);

    const ompConfigTpl = fs.readFileSync(path.join(ROOT, 'templates', 'omp', 'config.yml'), 'utf8');
    assert.match(ompConfigTpl, /statusLine:\s*\r?\n\s*preset:\s*custom/);
    assert.match(ompConfigTpl, /-\s*context_pct/);
    assert.match(ompConfigTpl, /-\s*hostname/);
    assert.match(ompConfigTpl, /-\s*token_rate/);
    assert.match(ompConfigTpl, /-\s*time_spent/);
    assert.doesNotMatch(ompConfigTpl, /snapcompact:/);

    const codexConfigTpl = fs.readFileSync(path.join(ROOT, 'templates', 'codex', 'config.toml'), 'utf8');
    assert.match(codexConfigTpl, /\[tui\]\s*\r?\nstatus_line\s*=\s*\[/);
    assert.match(codexConfigTpl, /"model-with-reasoning"/);
    assert.match(codexConfigTpl, /"five-hour-limit"/);

    // 4) Claude HUD wallRate fallback computes tok/s without total_api_duration_ms and clears wallTs on idle
    const cWallSid = 'sess-claude-wall-1';
    const cWallSpdFile = path.join(tmpHome, 'tmp', `claude-hud-speed-${cWallSid}.json`);
    const cWallBase = {
      session_id: cWallSid,
      agent_state: 'working',
      model: { display_name: 'Claude Sonnet 5' },
      workspace: { current_dir: tmpHome },
      context_window: { remaining_percentage: 85, total_output_tokens: 100 },
    };
    runHud(CLAUDE_HUD, cWallBase, tmpHome);
    const cWallInit = JSON.parse(fs.readFileSync(cWallSpdFile, 'utf8'));
    cWallInit.wallTs = Date.now() - 10_000;
    fs.writeFileSync(cWallSpdFile, JSON.stringify(cWallInit));
    const cWallOut = runHud(
      CLAUDE_HUD,
      { ...cWallBase, context_window: { remaining_percentage: 80, total_output_tokens: 1100 } },
      tmpHome,
    );
    assert.match(cWallOut, /\b(?:[6-9]\d|1[0-2]\d) tok\/s/);
    const cWallIdleOut = runHud(
      CLAUDE_HUD,
      { ...cWallBase, agent_state: 'idle', context_window: { remaining_percentage: 80, total_output_tokens: 1100 } },
      tmpHome,
    );
    assert.match(cWallIdleOut, /\b(?:[6-9]\d|1[0-2]\d) tok\/s/);
    const cWallAfterIdle = JSON.parse(fs.readFileSync(cWallSpdFile, 'utf8'));
    assert.equal(cWallAfterIdle.wallTs, undefined);
    assert.ok(Number.isFinite(cWallAfterIdle.wallRate));
  } finally {
    U.trash(tmpHome);
  }
});

test('antigravity & claude hud: display active and recently finished job-monitor processes with job names', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-job-monitor-test-'));
  try {
    const wsDir = path.join(tmpHome, 'workspace-a');
    const subDir = path.join(wsDir, 'bot2-NoDSLDTP');
    const siblingPrefixDir = path.join(tmpHome, 'workspace-a-other');
    const jobsDir = path.join(tmpHome, 'jobs');
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(siblingPrefixDir, { recursive: true });
    fs.mkdirSync(jobsDir, { recursive: true });

    const now = Date.now();
    const pyExe = path.join(wsDir, '.venv', 'Scripts', 'python.exe');
    const pyScript = path.join(subDir, 'run_mt5_12m_daily_dynamic_tuning.py');

    // 1) Running job in workspace subdir (compound py_compile + if ($LASTEXITCODE -eq 0) { ... })
    fs.writeFileSync(
      path.join(jobsDir, 'job-run1-abc123.meta.json'),
      JSON.stringify({
        jobId: 'job-run1-abc123',
        pid: process.pid,
        command: `"${pyExe}" -m py_compile a.py; if ($LASTEXITCODE -eq 0) { "${pyExe}" -u "${pyScript}" --round custom --round-tag DAILY_V2_ROUND2 }`,
        cwd: subDir,
        status: 'running',
        exitCode: null,
        startedAt: now - 125_000,
        finishedAt: null,
      }),
    );

    // 2) Recently completed job (5s ago) in workspace
    fs.writeFileSync(
      path.join(jobsDir, 'job-done1-def456.meta.json'),
      JSON.stringify({
        jobId: 'job-done1-def456',
        pid: 99999999,
        command: 'npm run test:unit',
        cwd: wsDir,
        status: 'completed',
        exitCode: 0,
        startedAt: now - 65_000,
        finishedAt: now - 5_000,
      }),
    );

    // 3) Recently stopped job with exitCode 0 -> must render ✖ (not ✓) and sanitize newline in explicit name
    fs.writeFileSync(
      path.join(jobsDir, 'job-stop1-777888.meta.json'),
      JSON.stringify({
        jobId: 'job-stop1-777888',
        pid: 99999996,
        name: 'Backtest\nRound 1',
        command: 'echo ignored',
        cwd: wsDir,
        status: 'stopped',
        exitCode: 0,
        startedAt: now - 40_000,
        finishedAt: now - 3_000,
      }),
    );

    // 4) Old completed job (2m ago) -> should NOT be shown
    fs.writeFileSync(
      path.join(jobsDir, 'job-old1-000111.meta.json'),
      JSON.stringify({
        jobId: 'job-old1-000111',
        pid: 99999998,
        command: 'echo old',
        cwd: wsDir,
        status: 'completed',
        exitCode: 0,
        startedAt: now - 180_000,
        finishedAt: now - 120_000,
      }),
    );

    // 5) Stale running job with dead PID -> should NOT be shown
    fs.writeFileSync(
      path.join(jobsDir, 'job-dead1-222333.meta.json'),
      JSON.stringify({
        jobId: 'job-dead1-222333',
        pid: 99999997,
        command: 'echo ghost',
        cwd: wsDir,
        status: 'running',
        exitCode: null,
        startedAt: now - 60_000,
        finishedAt: null,
      }),
    );

    // 6) Running job in sibling prefix workspace (workspace-a-other) -> must NOT match workspace-a
    fs.writeFileSync(
      path.join(jobsDir, 'job-other1-444555.meta.json'),
      JSON.stringify({
        jobId: 'job-other1-444555',
        pid: process.pid,
        command: 'node other.js',
        cwd: siblingPrefixDir,
        status: 'running',
        exitCode: null,
        startedAt: now - 30_000,
        finishedAt: null,
      }),
    );

    const agySessADir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', 'sess-job-1', '.system_generated', 'logs');
    const agySessBDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', 'sess-job-2', '.system_generated', 'logs');
    const claudeProjDir = path.join(tmpHome, '.claude', 'projects', 'proj-job-test');
    fs.mkdirSync(agySessADir, { recursive: true });
    fs.mkdirSync(agySessBDir, { recursive: true });
    fs.mkdirSync(claudeProjDir, { recursive: true });

    const agySessAContent = [
      JSON.stringify({ type: 'GENERIC', content: '{"jobId":"job-run1-abc123","status":"running"}' }),
      JSON.stringify({ type: 'GENERIC', content: '{"jobId":"job-done1-def456","status":"completed"}' }),
      JSON.stringify({ type: 'GENERIC', content: '{"jobId":"job-stop1-777888","status":"stopped"}' }),
      JSON.stringify({ type: 'GENERIC', content: '{"jobId":"job-old1-000111","status":"completed"}' }),
      JSON.stringify({ type: 'GENERIC', content: '{"jobId":"job-dead1-222333","status":"running"}' }),
      JSON.stringify({ type: 'GENERIC', content: '{"jobId":"job-other1-444555","status":"running"}' }),
      JSON.stringify({ type: 'GENERIC', content: '{"jobId":"job-q1","status":"running"}' }),
      JSON.stringify({ type: 'GENERIC', content: '{"jobId":"job-q2","status":"running"}' }),
      JSON.stringify({ type: 'GENERIC', content: '{"jobId":"job-q3","status":"running"}' }),
      JSON.stringify({ type: 'GENERIC', content: '{"jobId":"job-q4","status":"running"}' }),
      JSON.stringify({ type: 'GENERIC', content: '{"jobId":"job-done2","status":"completed"}' }),
    ].join('\n') + '\n';
    const claudeSessAContent = [
      'job-run1-abc123', 'job-done1-def456', 'job-stop1-777888',
      'job-old1-000111', 'job-dead1-222333', 'job-other1-444555',
      'job-q1', 'job-q2', 'job-q3', 'job-q4', 'job-done2',
    ].map((jid, i) => JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `tu-${i}`, content: JSON.stringify({ jobId: jid, status: 'running' }) }],
      },
    })).join('\n') + '\n';

    // Session B calls job_list + reads Session A's meta.json via read_file/Read -> must NOT leak!
    const agySessBContent = [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'check job-run1-abc123' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'job-monitor', ToolName: 'job_list', Arguments: {} } }] }),
      JSON.stringify({ type: 'GENERIC', content: JSON.stringify({ count: 1, jobs: [{ jobId: 'job-run1-abc123', status: 'running' }] }) }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '/tmp/job-run1-abc123.meta.json' } }] }),
      JSON.stringify({ type: 'GENERIC', content: JSON.stringify({ jobId: 'job-run1-abc123', status: 'running', command: 'echo x' }) }),
    ].join('\n') + '\n';
    const claudeSessBContent = [
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-list-1', name: 'mcp__job-monitor__job_list', input: {} }] } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-list-1', content: JSON.stringify({ count: 1, jobs: [{ jobId: 'job-run1-abc123', status: 'running' }] }) }] } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-read-1', name: 'Read', input: { file_path: '/tmp/job-run1-abc123.meta.json' } }] } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-read-1', content: JSON.stringify({ jobId: 'job-run1-abc123', status: 'running' }) }] } }),
    ].join('\n') + '\n';

    const agySessATranscript = path.join(agySessADir, 'transcript.jsonl');
    const agySessBTranscript = path.join(agySessBDir, 'transcript.jsonl');
    const claudeSessATranscript = path.join(claudeProjDir, 'sess-job-1.jsonl');
    const claudeSessBTranscript = path.join(claudeProjDir, 'sess-job-2.jsonl');
    fs.writeFileSync(agySessATranscript, agySessAContent);
    fs.writeFileSync(agySessBTranscript, agySessBContent);
    fs.writeFileSync(claudeSessATranscript, claudeSessAContent);
    fs.writeFileSync(claudeSessBTranscript, claudeSessBContent);

    const payloadFor = (hudScript, sid) => ({
      session_id: sid,
      transcript_path: hudScript === AGY_HUD
        ? (sid === 'sess-job-1' ? agySessATranscript : agySessBTranscript)
        : (sid === 'sess-job-1' ? claudeSessATranscript : claudeSessBTranscript),
      agent_state: 'idle',
      task_count: 1,
      model: { display_name: 'Gemini 4 Neon (Medium)' },
      workspace: { current_dir: wsDir },
      terminal_width: 140,
    });

    for (const hudScript of [AGY_HUD, CLAUDE_HUD]) {
      const out = runHud(hudScript, payloadFor(hudScript, 'sess-job-1'), tmpHome, { JOB_MONITOR_DIR: jobsDir });
      assert.match(out, /● WORK/);
      assert.doesNotMatch(out, /● IDLE/);
      assert.match(out, /tasks:1/);
      assert.match(out, /jobs:1/);
      assert.match(out, /⚙ job-run1-abc123 2m\d+s │ python -u run_mt5_12m_daily_dynamic_tuning\.py --round custom --round-tag DAILY_V2/);
      assert.match(out, /✖ job-stop1-777888 37s │ Backtest Round 1/);
      assert.match(out, /✓ job-done1-def456 1m(?:0s)? │ npm run test:unit/);
      assert.doesNotMatch(out, /job-old1-000111/);
      assert.doesNotMatch(out, /job-dead1-222333/);
      assert.doesNotMatch(out, /job-other1-444555/);

      // Another session in the EXACT SAME workspace (even after calling job_list) must NOT see Session A's jobs
      const outOtherSession = runHud(
        hudScript,
        payloadFor(hudScript, 'sess-job-2'),
        tmpHome,
        { JOB_MONITOR_DIR: jobsDir },
      );
      assert.match(outOtherSession, /● IDLE/);
      assert.doesNotMatch(outOtherSession, /● WORK/);
      assert.doesNotMatch(outOtherSession, /jobs:/);
      assert.doesNotMatch(outOtherSession, /job-run1-abc123/);

      // Fail-closed: bare payload with no session_id and no transcript must NOT leak jobs
      const outNoSession = runHud(
        hudScript,
        { agent_state: 'idle', model: { display_name: 'Gemini 4 Neon (Medium)' }, workspace: { current_dir: wsDir } },
        tmpHome,
        { JOB_MONITOR_DIR: jobsDir },
      );
      assert.match(outNoSession, /● IDLE/);
      assert.doesNotMatch(outNoSession, /jobs:/);
      assert.doesNotMatch(outNoSession, /job-run1-abc123/);
    }

    // Review Gate has its own HUD badge; its process-tool job line must not duplicate it.
    const jobsDirReviewGate = path.join(tmpHome, 'jobs-review-gate');
    fs.mkdirSync(jobsDirReviewGate, { recursive: true });
    fs.writeFileSync(
      path.join(jobsDirReviewGate, 'job-rg0001-abc123.meta.json'),
      JSON.stringify({
        jobId: 'job-rg0001-abc123',
        sessionId: 'sess-job-1',
        pid: process.pid,
        command: 'node review-gate.mjs --run --packet .review-gate-final/packet.json',
        cwd: wsDir,
        status: 'running',
        exitCode: null,
        startedAt: now - 10_000,
        finishedAt: null,
      }),
    );
    for (const hudScript of [AGY_HUD, CLAUDE_HUD]) {
      const outReviewGateJob = runHud(
        hudScript,
        payloadFor(hudScript, 'sess-job-1'),
        tmpHome,
        { JOB_MONITOR_DIR: jobsDirReviewGate },
      );
      assert.doesNotMatch(outReviewGateJob, /job-rg0001-abc123/);
      assert.doesNotMatch(outReviewGateJob, /jobs:/);
    }

    // Once no running job remains (only finished jobs), idle state returns to ● IDLE while still showing finished job
    const jobsDirDoneOnly = path.join(tmpHome, 'jobs-done-only');
    fs.mkdirSync(jobsDirDoneOnly, { recursive: true });
    fs.writeFileSync(
      path.join(jobsDirDoneOnly, 'job-done2.meta.json'),
      JSON.stringify({
        jobId: 'job-done2',
        pid: 99999995,
        command: 'npm test',
        cwd: wsDir,
        status: 'completed',
        exitCode: 0,
        startedAt: now - 20_000,
        finishedAt: now - 2_000,
      }),
    );
    for (const hudScript of [AGY_HUD, CLAUDE_HUD]) {
      const outDone = runHud(hudScript, payloadFor(hudScript, 'sess-job-1'), tmpHome, { JOB_MONITOR_DIR: jobsDirDoneOnly });
      assert.match(outDone, /● IDLE/);
      assert.doesNotMatch(outDone, /● WORK/);
      assert.doesNotMatch(outDone, /jobs:/);
      assert.match(outDone, /✓ job-done2 18s │ npm test/);
    }

    // In-flight job_run with outer quotes (before job_run returns jobId during first tick) must display in owning session only
    const jobsDirInFlight = path.join(tmpHome, 'jobs-inflight');
    fs.mkdirSync(jobsDirInFlight, { recursive: true });
    const inFlightCmd = `"${pyExe}" -u "${pyScript}"`;
    fs.writeFileSync(
      path.join(jobsDirInFlight, 'job-inflight-112233.meta.json'),
      JSON.stringify({
        jobId: 'job-inflight-112233',
        pid: process.pid,
        command: inFlightCmd,
        cwd: wsDir,
        status: 'running',
        startedAt: now - 5_000,
      }),
    );
    // Also a job with a mismatched explicit meta.sessionId -> must be excluded
    fs.writeFileSync(
      path.join(jobsDirInFlight, 'job-wrongsid-998877.meta.json'),
      JSON.stringify({
        jobId: 'job-wrongsid-998877',
        sessionId: 'sess-other-owner',
        pid: process.pid,
        command: 'echo wrong-owner',
        cwd: wsDir,
        status: 'running',
        startedAt: now - 5_000,
      }),
    );
    const agyInFlightDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', 'sess-inflight', '.system_generated', 'logs');
    fs.mkdirSync(agyInFlightDir, { recursive: true });
    const agyInFlightTranscript = path.join(agyInFlightDir, 'transcript.jsonl');
    fs.writeFileSync(
      agyInFlightTranscript,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: new Date(now - 6_000).toISOString(),
          tool_calls: [
            { name: 'call_mcp_tool', args: { ServerName: 'job-monitor', ToolName: 'job_run', Arguments: { command: inFlightCmd, cwd: '.' } } },
            { name: 'mcp_job-monitor_job_status', args: { jobId: 'job-wrongsid-998877' } },
          ],
        }),
      ].join('\n') + '\n',
    );
    const claudeInFlightTranscript = path.join(claudeProjDir, 'sess-inflight.jsonl');
    fs.writeFileSync(
      claudeInFlightTranscript,
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(now - 6_000).toISOString(),
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu-if-1', name: 'mcp_job-monitor_job_run', input: { command: inFlightCmd, cwd: '.' } },
            { type: 'tool_use', id: 'tu-if-2', name: 'mcp_job-monitor_job_status', input: { jobId: 'job-wrongsid-998877' } },
          ],
        },
      }) + '\n',
    );
    for (const [hudScript, tPath] of [[AGY_HUD, agyInFlightTranscript], [CLAUDE_HUD, claudeInFlightTranscript]]) {
      const outIf = runHud(
        hudScript,
        { session_id: 'sess-inflight', transcript_path: tPath, agent_state: 'idle', model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: wsDir } },
        tmpHome,
        { JOB_MONITOR_DIR: jobsDirInFlight },
      );
      assert.match(outIf, /● WORK/);
      assert.match(outIf, /jobs:1/);
      assert.match(outIf, /⚙ job-inflight-112233 \d+s │ python -u run_mt5_12m_daily_dynamic_tuning\.py/);
      assert.doesNotMatch(outIf, /job-wrongsid-998877/);

      // Unrelated sess-job-2 in same workspace must NOT see sess-inflight's job
      const outOtherIf = runHud(
        hudScript,
        payloadFor(hudScript, 'sess-job-2'),
        tmpHome,
        { JOB_MONITOR_DIR: jobsDirInFlight },
      );
      assert.match(outOtherIf, /● IDLE/);
      assert.doesNotMatch(outOtherIf, /job-inflight-112233/);
    }

    // Claude HUD: fail-closed when .omc/state has Session A cache & forward-slash transcript_path works on Windows
    const omcStateDir = path.join(wsDir, '.omc', 'state');
    fs.mkdirSync(omcStateDir, { recursive: true });
    fs.writeFileSync(path.join(omcStateDir, 'hud-state.json'), JSON.stringify({ sessionId: 'sess-job-1' }));
    fs.writeFileSync(path.join(omcStateDir, 'hud-stdin-cache.json'), JSON.stringify({ session_id: 'sess-job-1', transcript_path: claudeSessATranscript }));
    const claudeNoSidWithOmcState = runHud(
      CLAUDE_HUD,
      { agent_state: 'idle', model: { display_name: 'Claude Sonnet 5' }, workspace: { current_dir: wsDir } },
      tmpHome,
      { JOB_MONITOR_DIR: jobsDir },
    );
    assert.match(claudeNoSidWithOmcState, /● IDLE/);
    assert.doesNotMatch(claudeNoSidWithOmcState, /jobs:/);
    assert.doesNotMatch(claudeNoSidWithOmcState, /job-run1-abc123/);

    const claudeForwardSlashOut = runHud(
      CLAUDE_HUD,
      {
        transcript_path: claudeSessATranscript.replace(/\\/g, '/'),
        agent_state: 'idle',
        model: { display_name: 'Claude Sonnet 5' },
        workspace: { current_dir: wsDir },
      },
      tmpHome,
      { JOB_MONITOR_DIR: jobsDir },
    );
    assert.match(claudeForwardSlashOut, /● WORK/);
    assert.match(claudeForwardSlashOut, /job-run1-abc123/);

    // Truncated single-job snapshot (missing closing `}`) still recovers jobId on both HUDs
    const agyTruncDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', 'sess-trunc', '.system_generated', 'logs');
    fs.mkdirSync(agyTruncDir, { recursive: true });
    const agyTruncTranscript = path.join(agyTruncDir, 'transcript.jsonl');
    const truncPayload = '{"jobId":"job-run1-abc123","status":"running","tail":"very long output truncated...';
    fs.writeFileSync(
      agyTruncTranscript,
      [
        JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'job-monitor', ToolName: 'job_run', Arguments: { command: 'x' } } }] }),
        JSON.stringify({ type: 'GENERIC', content: truncPayload }),
      ].join('\n') + '\n',
    );
    const claudeTruncTranscript = path.join(claudeProjDir, 'sess-trunc.jsonl');
    fs.writeFileSync(
      claudeTruncTranscript,
      [
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-tr-1', name: 'mcp__job-monitor__job_run', input: { command: 'x' } }] } }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-tr-1', content: truncPayload }] } }),
      ].join('\n') + '\n',
    );
    for (const [hudScript, tPath] of [[AGY_HUD, agyTruncTranscript], [CLAUDE_HUD, claudeTruncTranscript]]) {
      const outTrunc = runHud(
        hudScript,
        { session_id: 'sess-trunc', transcript_path: tPath, agent_state: 'idle', model: { display_name: 'Gemini 4 Neon' }, workspace: { current_dir: wsDir } },
        tmpHome,
        { JOB_MONITOR_DIR: jobsDir },
      );
      assert.match(outTrunc, /● WORK/);
      assert.match(outTrunc, /job-run1-abc123/);
    }

    // 7) Quote-aware ; split, Windows /d /s /c flags preserved, Windows \ path cross-platform, and >3 running jobs count
    const qNow = Date.now();
    const jobsDir2 = path.join(tmpHome, 'jobs-extra');
    fs.mkdirSync(jobsDir2, { recursive: true });
    fs.writeFileSync(
      path.join(jobsDir2, 'job-q1.meta.json'),
      JSON.stringify({
        jobId: 'job-q1',
        pid: process.pid,
        command: 'node -e "console.log(\'a\'); console.log(\'b\')"',
        cwd: wsDir,
        status: 'running',
        startedAt: qNow - 10_000,
      }),
    );
    fs.writeFileSync(
      path.join(jobsDir2, 'job-q2.meta.json'),
      JSON.stringify({
        jobId: 'job-q2',
        pid: process.pid,
        command: 'cmd /d /s /c npm test',
        cwd: wsDir,
        status: 'running',
        startedAt: qNow - 20_000,
      }),
    );
    fs.writeFileSync(
      path.join(jobsDir2, 'job-q3.meta.json'),
      JSON.stringify({
        jobId: 'job-q3',
        pid: process.pid,
        command: 'C:\\Tools\\python.exe C:\\Repo\\train.py',
        cwd: wsDir,
        status: 'running',
        startedAt: qNow - 3_907_000, // 1h05m07s -> must retain seconds for >=1h jobs
      }),
    );
    fs.writeFileSync(
      path.join(jobsDir2, 'job-q4.meta.json'),
      JSON.stringify({
        jobId: 'job-q4',
        pid: process.pid,
        command: 'npm run build',
        cwd: wsDir,
        status: 'running',
        startedAt: qNow - 4_000_000,
      }),
    );

    for (const hudScript of [AGY_HUD, CLAUDE_HUD]) {
      const out2 = runHud(hudScript, payloadFor(hudScript, 'sess-job-1'), tmpHome, { JOB_MONITOR_DIR: jobsDir2 });
      assert.match(out2, /jobs:4/);
      assert.match(out2, /⚙ job-q1 \d+s │ node -e "console\.log\('a'\); console\.log\('b'\)"/);
      assert.match(out2, /⚙ job-q2 \d+s │ cmd \/d \/s \/c npm test/);
      assert.match(out2, /⚙ job-q3 1h05m\d{2}s │ python train\.py/);
      assert.match(out2, /└─ \+1 more job\.\.\./);
    }

    // 8) showJobs: false suppresses job-monitor badge and detail lines
    const agyCfgDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    const claudeCfgDir = path.join(tmpHome, '.claude');
    fs.mkdirSync(agyCfgDir, { recursive: true });
    fs.mkdirSync(claudeCfgDir, { recursive: true });
    fs.writeFileSync(path.join(agyCfgDir, 'hud-config.json'), JSON.stringify({ showJobs: false }));
    fs.writeFileSync(path.join(claudeCfgDir, 'hud-config.json'), JSON.stringify({ showJobs: false }));

    for (const hudScript of [AGY_HUD, CLAUDE_HUD]) {
      const outOff = runHud(hudScript, payloadFor(hudScript, 'sess-job-1'), tmpHome, { JOB_MONITOR_DIR: jobsDir2 });
      assert.doesNotMatch(outOff, /jobs:/);
      assert.doesNotMatch(outOff, /job-q1/);
    }

    // 9) Active Review Gate live run flips idle -> ● WORK, and returns to ● IDLE once done
    const rgWs = path.join(tmpHome, 'workspace-rg-work');
    fs.mkdirSync(rgWs, { recursive: true });
    const rgReal = fs.realpathSync(rgWs);
    const rgKey = crypto.createHash('sha1').update(process.platform === 'win32' ? rgReal.toLowerCase() : rgReal).digest('hex').slice(0, 12);
    const rgTmpDir = path.join(tmpHome, 'tmp');
    fs.mkdirSync(rgTmpDir, { recursive: true });
    for (const [hudScript, prefix] of [[AGY_HUD, 'agy-review-gate-live'], [CLAUDE_HUD, 'claude-review-gate-live']]) {
      const liveFile = path.join(rgTmpDir, `${prefix}-${rgKey}.json`);
      const rgNow = Date.now();
      fs.writeFileSync(liveFile, JSON.stringify({
        runs: {
          [String(process.pid)]: {
            pid: process.pid,
            sessionId: 'sess-rg-work',
            model: 'gemini-4-neon-high',
            status: 'running',
            startedAt: rgNow - 15_000,
            updatedAt: rgNow - 1_000,
            reads: 4,
            lastActivity: 'analyzing',
          },
        },
      }));
      const rgPayload = {
        session_id: 'sess-rg-work',
        agent_state: 'idle',
        model: { display_name: 'Gemini 4 Neon (Medium)' },
        workspace: { current_dir: rgWs },
      };
      const outRgRun = runHud(hudScript, rgPayload, tmpHome);
      assert.match(outRgRun, /● WORK/);
      assert.doesNotMatch(outRgRun, /● IDLE/);
      assert.match(outRgRun, /🔍 RG/);

      const rgDoneNow = Date.now();
      fs.writeFileSync(liveFile, JSON.stringify({
        runs: {
          [String(process.pid)]: {
            pid: process.pid,
            sessionId: 'sess-rg-work',
            model: 'gemini-4-neon-high',
            status: 'done',
            startedAt: rgDoneNow - 15_000,
            updatedAt: rgDoneNow - 1_000,
            finishedAt: rgDoneNow - 1_000,
            verdict: 'OK — no issues',
          },
        },
      }));
      const outRgDone = runHud(hudScript, rgPayload, tmpHome);
      assert.match(outRgDone, /● IDLE/);
      assert.doesNotMatch(outRgDone, /● WORK/);
      assert.match(outRgDone, /✓ RG/);
    }
  } finally {
    U.trash(tmpHome);
  }
});

test('antigravity & claude hud: renders exact Review Gate method tags ([ACP]/[Orca]/[CLI]/[sub]) accurately', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-rg-method-'));
  try {
    const agyDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    const claudeDir = path.join(tmpHome, '.claude');
    fs.mkdirSync(agyDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    const agyPayload = { session_id: 'rg-m', agent_state: 'idle', model: { display_name: 'Gemini 4 Neon (High)' }, workspace: { current_dir: tmpHome } };
    const claudePayload = { session_id: 'rg-m', model: { display_name: 'Claude Opus 5' }, workspace: { current_dir: tmpHome } };

    // 1. Antigravity: subagent-only tier `pro` with explicit `acp` backend still shows [sub]
    fs.writeFileSync(path.join(agyDir, 'review-gate.json'), JSON.stringify({
      enabled: true, backends: ['acp', 'cli'], models: ['pro', 'inherit']
    }));
    assert.match(runHud(AGY_HUD, agyPayload, tmpHome), /RG:pro\[sub\]/);

    // 2. Antigravity: inherit with explicit `acp` backend shows [ACP] and is not hidden
    fs.writeFileSync(path.join(agyDir, 'review-gate.json'), JSON.stringify({
      enabled: true, backends: ['acp', 'cli'], models: ['inherit']
    }));
    assert.match(runHud(AGY_HUD, agyPayload, tmpHome), /RG:inherit\[ACP\]/);

    // 2b. Antigravity: unified prefixed syntax renders the compact native-style badge label.
    fs.writeFileSync(path.join(agyDir, 'review-gate.json'), JSON.stringify({
      enabled: true, backends: ['acp', 'cli'], models: ['antigravity:gemini-helium:high', 'inherit']
    }));
    const agyPrefixed = runHud(AGY_HUD, agyPayload, tmpHome);
    assert.match(agyPrefixed, /RG:gemini-helium-high\[ACP\]/);
    assert.doesNotMatch(agyPrefixed, /RG:antigravity:/);

    // 3. Antigravity: cross-agent with ['cli', 'acp'] skips cli and displays [ACP]
    fs.writeFileSync(path.join(agyDir, 'review-gate.json'), JSON.stringify({
      enabled: true, backends: ['cli', 'acp'], models: ['claude:claude-opus-5-high']
    }));
    assert.match(runHud(AGY_HUD, agyPayload, tmpHome), /\[ACP\]/);

    // 4. Antigravity & Claude: ['orca', 'acp', 'cli'] without allowUnenforcedOrca skips orca and shows [ACP]
    const orcaCfg = { enabled: true, backends: ['orca', 'acp', 'cli'], models: ['gemini-4-neon-high'] };
    fs.writeFileSync(path.join(agyDir, 'review-gate.json'), JSON.stringify(orcaCfg));
    assert.match(runHud(AGY_HUD, agyPayload, tmpHome), /\[ACP\]/);
    fs.writeFileSync(path.join(claudeDir, 'review-gate.json'), JSON.stringify(orcaCfg));
    assert.match(runHud(CLAUDE_HUD, claudePayload, tmpHome), /\[ACP\]/);

    // 5. With allowUnenforcedOrca: true, displays [Orca]
    fs.writeFileSync(path.join(agyDir, 'review-gate.json'), JSON.stringify({ ...orcaCfg, allowUnenforcedOrca: true }));
    assert.match(runHud(AGY_HUD, agyPayload, tmpHome), /\[Orca\]/);
    fs.writeFileSync(path.join(claudeDir, 'review-gate.json'), JSON.stringify({ ...orcaCfg, allowUnenforcedOrca: true }));
    assert.match(runHud(CLAUDE_HUD, claudePayload, tmpHome), /\[Orca\]/);

    // 6. Explicit backends with no runnable backend shows [blocked] instead of lying [ACP]/[CLI]
    const blockedCfg = { enabled: true, backends: ['orca'], models: ['gemini-4-neon-high'] };
    fs.writeFileSync(path.join(agyDir, 'review-gate.json'), JSON.stringify(blockedCfg));
    assert.match(runHud(AGY_HUD, agyPayload, tmpHome), /\[blocked\]/);
    fs.writeFileSync(path.join(claudeDir, 'review-gate.json'), JSON.stringify(blockedCfg));
    assert.match(runHud(CLAUDE_HUD, claudePayload, tmpHome), /\[blocked\]/);
  } finally {
    U.trash(tmpHome);
  }
});
