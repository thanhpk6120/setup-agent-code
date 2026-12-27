import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as U from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(ROOT, 'templates', 'hooks', 'antigravity', 'review-gate.mjs');
const CLAUDE_HOOK = path.join(ROOT, 'templates', 'hooks', 'claude', 'review-gate.mjs');
const CODEX_HOOK = path.join(ROOT, 'templates', 'hooks', 'codex', 'review-gate.mjs');
const OPENCODE_PLUGIN = path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate.js');
const OPENCODE_RUNNER = path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate-run.mjs');
const OMP_HOOK = path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate.ts');
const OMP_RUNNER = path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate-run.mjs');
const COMMON_BACKENDS = path.join(ROOT, 'templates', 'hooks', 'common', 'review-gate-backends.mjs');
const COMMON_BROKER = path.join(ROOT, 'templates', 'hooks', 'common', 'review-gate-acp-broker.mjs');

function copyOpenCodePlugin(dest) {
  const dir = path.dirname(dest);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(OPENCODE_PLUGIN, dest);
  fs.copyFileSync(COMMON_BACKENDS, path.join(dir, 'review-gate-backends.mjs'));
  fs.copyFileSync(COMMON_BROKER, path.join(dir, 'review-gate-acp-broker.mjs'));
  return dest;
}
const TMP_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sac-rg-test-')));

function makeTempDir() {
  return fs.mkdtempSync(path.join(TMP_ROOT, 'case-'));
}

after(() => {
  if (fs.existsSync(TMP_ROOT)) U.trash(TMP_ROOT);
});

function isolatedRunEnv(dir, extraEnv = {}) {
  const env = {};
  const blocked = new Set([
    'OPENCODE_REVIEW_GATE_CONFIG',
    'OPENCODE_CONFIG',
    'OPENCODE_CONFIG_DIR',
    'OPENCODE_CONFIG_CONTENT',
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_CONVERSATION_ID'
  ]);
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase();
    if (upper.startsWith('REVIEW_GATE_') || blocked.has(upper)) continue;
    env[k] = v;
  }
  const tmpSub = path.join(dir, 'tmp');
  const pktSub = path.join(dir, 'packets');
  const ckptSub = path.join(dir, 'checkpoints');
  const homeSub = path.join(dir, 'home');
  const xdgConfig = path.join(homeSub, '.config');
  const xdgData = path.join(homeSub, '.local', 'share');
  const xdgCache = path.join(homeSub, '.cache');
  const appData = path.join(homeSub, 'AppData', 'Roaming');
  const localAppData = path.join(homeSub, 'AppData', 'Local');
  fs.mkdirSync(tmpSub, { recursive: true });
  fs.mkdirSync(pktSub, { recursive: true });
  fs.mkdirSync(ckptSub, { recursive: true });
  fs.mkdirSync(xdgConfig, { recursive: true });
  fs.mkdirSync(xdgData, { recursive: true });
  fs.mkdirSync(xdgCache, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  return {
    ...env,
    HOME: homeSub,
    USERPROFILE: homeSub,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    TMPDIR: tmpSub,
    TEMP: tmpSub,
    TMP: tmpSub,
    REVIEW_GATE_PACKET_DIR: pktSub,
    REVIEW_GATE_CHECKPOINT_DIR: ckptSub,
    REVIEW_GATE_COOLDOWN_FILE: path.join(dir, 'cooldowns.json'),
    REVIEW_GATE_NO_CACHE: '1',
    ...extraEnv
  };
}

function runHook(payload, configPath, hookPath = HOOK, extraEnv = null) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toUpperCase().startsWith('REVIEW_GATE_')) continue;
    env[k] = v;
  }
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  env.REVIEW_GATE_PACKET_DIR = path.join(TMP_ROOT, 'packets');
  env.REVIEW_GATE_COOLDOWN_FILE = configPath
    ? `${configPath}.cooldowns.json`
    : path.join(TMP_ROOT, 'test-cooldowns.json');
  const cacheBase = configPath ? path.dirname(configPath) : TMP_ROOT;
  env.LOCALAPPDATA = path.join(cacheBase, 'localappdata');
  env.XDG_CACHE_HOME = path.join(cacheBase, 'cache');
  if (extraEnv) Object.assign(env, extraEnv);
  if (configPath) env.REVIEW_GATE_CONFIG = configPath;
  else delete env.REVIEW_GATE_CONFIG;
  const res = spawnSync(process.execPath, [hookPath], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

test('review-gate allows read-only turns and skips non-NO_TOOL_CALL or active continuations', () => {
  const dir = makeTempDir();
  const transcript = path.join(dir, 'read-only.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file' }] })
  ].join('\n'));
  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: transcript }), {});

  const editTranscript = path.join(dir, 'edit.jsonl');
  fs.writeFileSync(editTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file' }] })
  ].join('\n'));
  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: true, transcriptPath: editTranscript }), {});
  assert.deepEqual(runHook({ terminationReason: 'USER_CANCELED', continuationActive: false, transcriptPath: editTranscript }), {});
  assert.deepEqual(runHook('not-json'), {});
});

test('review-gate blocks unreviewed edits and handles transcript_path, same-step order, and SYSTEM_MESSAGE', () => {
  const dir = makeTempDir();
  const transcript = path.join(dir, 'unreviewed.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent' }, { name: 'edit_file' }] }),
    JSON.stringify({ type: 'USER_INPUT', source: 'SYSTEM', content: '<SYSTEM_MESSAGE>\nnotice\n</SYSTEM_MESSAGE>' }),
    '{broken-json-line'
  ].join('\n'));
  const res = runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcript_path: transcript });
  assert.equal(res.decision, 'continue');
  assert.ok(res.reason.includes('invoke_subagent'));
});

test('review-gate allows stop once invoke_subagent runs after the last edit', () => {
  const dir = makeTempDir();
  const transcript = path.join(dir, 'reviewed.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file' }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'swarm', args: { action: 'status' } }] })
  ].join('\n'));
  assert.equal(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: transcript }).decision, 'continue');

  // Writable/untyped/quoted-writable subagent calls must NOT satisfy review gate; only unquoted or JSON-quoted research/advisor-readonly pass.
  fs.appendFileSync(transcript, `\n${JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'self' } }] })}`);
  assert.equal(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: transcript }).decision, 'continue');

  fs.appendFileSync(transcript, `\n${JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"self"' } }] })}`);
  assert.equal(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: transcript }).decision, 'continue');

  // Hook/system-injected USER_INPUT without USER_EXPLICIT must NOT truncate current turn edits.
  fs.appendFileSync(transcript, `\n${JSON.stringify({ type: 'USER_INPUT', source: 'SYSTEM', content: '[Review Gate] continuation prompt' })}`);
  assert.equal(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: transcript }).decision, 'continue');

  fs.appendFileSync(transcript, `\n${JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"research"' } }] })}`);
  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: transcript }), {});
});

test('review-gate respects review-gate.json model/enabled settings and skips single doc edits', () => {
  const dir = makeTempDir();
  const codeTranscript = path.join(dir, 'code.jsonl');
  const docTranscript = path.join(dir, 'doc.jsonl');
  const proConfig = path.join(dir, 'pro.json');
  const offConfig = path.join(dir, 'off.json');
  const badConfig = path.join(dir, 'bad.json');

  fs.writeFileSync(codeTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] })
  ].join('\n'));
  fs.writeFileSync(docTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'update docs' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'README.md' } }] })
  ].join('\n'));
  fs.writeFileSync(proConfig, JSON.stringify({ enabled: true, model: 'pro' }));
  fs.writeFileSync(offConfig, JSON.stringify({ enabled: false, model: 'pro' }));
  fs.writeFileSync(badConfig, '{invalid');

  const missingCfg = path.join(dir, 'missing.json');
  const rDefault = runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: codeTranscript }, missingCfg);
  assert.equal(rDefault.decision, 'continue');
  assert.ok(rDefault.reason.includes('Model: "inherit"'));

  const rPro = runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: codeTranscript }, proConfig);
  assert.equal(rPro.decision, 'continue');
  assert.ok(rPro.reason.includes('Model: "pro"'));

  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: codeTranscript }, offConfig), {});

  const rBad = runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: codeTranscript }, badConfig);
  assert.equal(rBad.decision, 'continue');
  assert.ok(rBad.reason.includes('Model: "inherit"'));

  const flashDashConfig = path.join(dir, 'flash-dash.json');
  fs.writeFileSync(flashDashConfig, JSON.stringify({ enabled: true, model: 'flash-lite' }));
  const rFlashDash = runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: codeTranscript }, flashDashConfig);
  assert.equal(rFlashDash.decision, 'continue');
  assert.ok(rFlashDash.reason.includes('Model: "flash_lite"'));

  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: docTranscript }, missingCfg), {});
});

test('claude review-gate blocks unreviewed Edit, respects stop_hook_active, Agent review, and config', () => {
  const dir = makeTempDir();
  const transcript = path.join(dir, 'claude.jsonl');
  const docTranscript = path.join(dir, 'claude-doc.jsonl');
  const sonnetCfg = path.join(dir, 'sonnet.json');
  const offCfg = path.join(dir, 'off.json');
  const missingCfg = path.join(dir, 'missing.json');

  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix bug' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/app.js' } }] } })
  ].join('\n'));
  fs.writeFileSync(docTranscript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'update readme' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Write', input: { file_path: 'README.md' } }] } })
  ].join('\n'));
  fs.writeFileSync(sonnetCfg, JSON.stringify({ enabled: true, model: 'sonnet' }));
  fs.writeFileSync(offCfg, JSON.stringify({ enabled: false, model: 'opus' }));

  const rDefault = runHook({ stop_hook_active: false, transcript_path: transcript }, missingCfg, CLAUDE_HOOK);
  assert.equal(rDefault.decision, 'block');
  assert.ok(rDefault.reason.includes('inherit'));
  assert.ok(rDefault.reason.includes('subagent_type: "advisor-readonly"'));
  assert.ok(rDefault.reason.includes('CHỈ ĐỌC'));

  const rSonnet = runHook({ stop_hook_active: false, transcript_path: transcript }, sonnetCfg, CLAUDE_HOOK);
  assert.equal(rSonnet.decision, 'block');
  assert.ok(rSonnet.reason.includes('model: "sonnet"'));

  assert.deepEqual(runHook({ stop_hook_active: true, transcript_path: transcript }, missingCfg, CLAUDE_HOOK), {});
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: transcript }, offCfg, CLAUDE_HOOK), {});
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: docTranscript }, missingCfg, CLAUDE_HOOK), {});

  // Writable Agent subagent_type must NOT clear review gate; advisor-readonly and Explore clear it.
  fs.appendFileSync(transcript, `\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'review' } }] } })}`);
  assert.equal(runHook({ stop_hook_active: false, transcript_path: transcript }, missingCfg, CLAUDE_HOOK).decision, 'block');

  fs.appendFileSync(transcript, `\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'Explore', description: 'review' } }] } })}`);
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: transcript }, missingCfg, CLAUDE_HOOK), {});

  fs.appendFileSync(transcript, `\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/app2.js' } }] } })}`);
  assert.equal(runHook({ stop_hook_active: false, transcript_path: transcript }, missingCfg, CLAUDE_HOOK).decision, 'block');
  // Comment/quote/ANSI-C/PATH spoof commands & [Review Gate] user turn must NOT clear Claude Stop hook
  fs.appendFileSync(transcript, `\n${JSON.stringify({ type: 'user', message: { role: 'user', content: '[Review Gate] please review src/app2.js' } })}`);
  for (const spoofCmd of [
    'echo ok # ; node C:/mock/review-gate.mjs --run',
    'echo "a\\\\" ; echo " ; node C:/mock/review-gate.mjs --run ; "',
    'export PATH=/tmp/fake; node C:/mock/review-gate.mjs --run',
    "echo $'\\'''' ; node C:/mock/review-gate.mjs --run ; echo '\\'''",
    'echo `; node C:/mock/review-gate.mjs --run',
    'cat <<EOF\nnode C:/mock/review-gate.mjs --run\nEOF',
    'New-Item Env: -Name Path -Value C:\\fake -Force; node C:/mock/review-gate.mjs --run',
    'cd Env:; Set-Item Path C:\\fake; node C:/mock/review-gate.mjs --run',
    'REVIEW_GATE_SKIP=1\\ node C:/mock/review-gate.mjs --run',
    '$env:REVIEW_GATE_SKIP=1` node C:/mock/review-gate.mjs --run',
    'cat <\\\n<EOF\nnode C:/mock/review-gate.mjs --run\nEOF',
    'New`-Item Environment:: -Name Path -Value C:\\fake -Force; node C:/mock/review-gate.mjs --run',
    'Microsoft.PowerShell.Management\\New-Item Environment:: -Name Path -Value C:\\fake -Force; node C:/mock/review-gate.mjs --run',
    'node C:/mock/review-gate.mjs --run --files $(New-Item Environment:: -Name Path -Value C:\\fake -Force)',
    'Push-Location (Get-PSDrive Env).Root; Microsoft.PowerShell.Management\\Set-Item Path C:\\fake; node C:/mock/review-gate.mjs --run',
    'node C:/mock/review-gate.mjs --run --files $(New-Item Microsoft.PowerShell.Core\\Environment`:: -Name Path -Value C:\\fake -Force)',
    'node C:/mock/review-gate.mjs --run --\\dry-run',
    'node C:/mock/review-gate.mjs --run "--`dry-run"',
    'node C:/mock/review-gate.mjs --run --files "a.js" --\\dry-run',
    'node C:/mock/review-gate.mjs --run --\\pre-tool',
    '$env:REVIEW_GATE_SKIP=1 node C:/mock/review-gate.mjs --run'
  ]) {
    fs.appendFileSync(transcript, `\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: spoofCmd } }] } })}`);
  }
  assert.equal(runHook({ stop_hook_active: false, transcript_path: transcript }, missingCfg, CLAUDE_HOOK).decision, 'block');
  fs.appendFileSync(transcript, `\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'advisor-readonly', description: 'review' } }] } })}`);
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: transcript }, missingCfg, CLAUDE_HOOK), {});
});

test('codex review-gate blocks unreviewed apply_patch, respects stop_hook_active, spawn_agent, and config', () => {
  const dir = makeTempDir();
  const transcript = path.join(dir, 'codex.jsonl');
  const docTranscript = path.join(dir, 'codex-doc.jsonl');
  const miniCfg = path.join(dir, 'mini.json');
  const offCfg = path.join(dir, 'off.json');
  const missingCfg = path.join(dir, 'missing.json');

  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix bug' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: src/app.js\n*** End Patch' } })
  ].join('\n'));
  fs.writeFileSync(docTranscript, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'update docs' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: README.md\n*** End Patch' } })
  ].join('\n'));
  fs.writeFileSync(miniCfg, JSON.stringify({ enabled: true, model: 'gpt-5.4-mini' }));
  fs.writeFileSync(offCfg, JSON.stringify({ enabled: false, model: 'gpt-5.4' }));

  const rDefault = runHook({ stop_hook_active: false, transcript_path: transcript }, missingCfg, CODEX_HOOK);
  assert.equal(rDefault.decision, 'block');
  assert.ok(rDefault.reason.includes('app.js'));
  assert.ok(rDefault.reason.includes('spawn_agent'));
  assert.ok(rDefault.reason.includes('CHỈ ĐỌC'));

  const rMini = runHook({ stop_hook_active: false, transcript_path: transcript }, miniCfg, CODEX_HOOK);
  assert.equal(rMini.decision, 'block');
  assert.ok(rMini.reason.includes('model: "gpt-5.4-mini"'));

  assert.deepEqual(runHook({ stop_hook_active: true, transcript_path: transcript }, missingCfg, CODEX_HOOK), {});
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: transcript }, offCfg, CODEX_HOOK), {});
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: docTranscript }, missingCfg, CODEX_HOOK), {});

  const multiPatchTranscript = path.join(dir, 'codex-multi.jsonl');
  fs.writeFileSync(multiPatchTranscript, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'update docs and code' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: README.md\n*** Update File: src/app.js\n*** End Patch' } })
  ].join('\n'));
  const rMulti = runHook({ stop_hook_active: false, transcript_path: multiPatchTranscript }, missingCfg, CODEX_HOOK);
  assert.equal(rMulti.decision, 'block');
  assert.ok(rMulti.reason.includes('app.js'));

  // Worker/untyped spawn_agent must NOT clear review gate; explorer clears it.
  fs.appendFileSync(transcript, `\n${JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', arguments: JSON.stringify({ agent_type: 'worker' }) } })}`);
  assert.equal(runHook({ stop_hook_active: false, transcript_path: transcript }, missingCfg, CODEX_HOOK).decision, 'block');

  fs.appendFileSync(transcript, `\n${JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', arguments: JSON.stringify({ agent_type: 'explorer' }) } })}`);
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: transcript }, missingCfg, CODEX_HOOK), {});

  const inheritHighCfg = path.join(dir, 'codex-inherit-high.json');
  fs.writeFileSync(inheritHighCfg, JSON.stringify({ enabled: true, models: ['codex:inherit:high'] }));
  const inheritHighSubagent = path.join(dir, 'codex-inherit-high-subagent.jsonl');
  fs.writeFileSync(inheritHighSubagent, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix bug' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: src/eff.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', arguments: JSON.stringify({ agent_type: 'explorer', model: 'inherit' }) } })
  ].join('\n'));
  assert.equal(runHook({ stop_hook_active: false, transcript_path: inheritHighSubagent }, inheritHighCfg, CODEX_HOOK).decision, 'block', 'codex:inherit:high must require CLI, not accept a plain inherit subagent');
  const inheritHighCli = path.join(dir, 'codex-inherit-high-cli.jsonl');
  fs.writeFileSync(inheritHighCli, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix bug' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: src/eff.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['node', 'C:/mock/review-gate.mjs', '--run', '--model', 'codex:inherit:high'] }) } })
  ].join('\n'));
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: inheritHighCli }, inheritHighCfg, CODEX_HOOK), {});
  const inheritHighWrongCli = path.join(dir, 'codex-inherit-high-wrong-cli.jsonl');
  fs.writeFileSync(inheritHighWrongCli, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix bug' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: src/eff.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['node', 'C:/mock/review-gate.mjs', '--run', '--model', 'claude-opus-5'] }) } })
  ].join('\n'));
  assert.equal(runHook({ stop_hook_active: false, transcript_path: inheritHighWrongCli }, inheritHighCfg, CODEX_HOOK).decision, 'block', 'codex:inherit:high must not accept an unrelated CLI model');
});

test('opencode review-gate plugin triggers synthetic review on idle after unreviewed edits', async () => {
  const dir = makeTempDir();
  const pluginPkgDir = path.join(dir, 'node_modules', '@opencode', 'plugin');
  fs.mkdirSync(pluginPkgDir, { recursive: true });
  fs.writeFileSync(path.join(pluginPkgDir, 'package.json'), JSON.stringify({ name: '@opencode/plugin', type: 'module', main: 'index.js' }));
  fs.writeFileSync(path.join(pluginPkgDir, 'index.js'), 'export const Plugin = { define(p) { return p; } };');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
  const pluginCopy = copyOpenCodePlugin(path.join(dir, 'review-gate.js'));
  const cfgPath = path.join(dir, 'review-gate.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, model: 'inherit' }));

  const prevCfg = process.env.OPENCODE_REVIEW_GATE_CONFIG;
  const prevPktDir = process.env.REVIEW_GATE_PACKET_DIR;
  const prevSkip = process.env.REVIEW_GATE_SKIP;
  const prevReadonly = process.env.REVIEW_GATE_READONLY;
  process.env.OPENCODE_REVIEW_GATE_CONFIG = cfgPath;
  process.env.REVIEW_GATE_PACKET_DIR = path.join(dir, 'oc-packets');
  delete process.env.REVIEW_GATE_SKIP;
  delete process.env.REVIEW_GATE_READONLY;
  try {
    const mod = await import(pathToFileURL(pluginCopy).href);
    const toolHooks = {};
    const sessionHooks = {};
    const syntheticCalls = [];
    await mod.default.setup({
      tool: { hook: (name, fn) => { toolHooks[name] = fn; } },
      session: {
        hook: (name, fn) => { sessionHooks[name] = fn; },
        synthetic: async (input) => { syntheticCalls.push(input); }
      }
    });

    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 's1', input: { filePath: 'src/app.js' } });
    await sessionHooks['experimental.idle']({ sessionID: 's1', background: [] });
    assert.equal(syntheticCalls.length, 1);
    assert.ok(syntheticCalls[0].text.includes('Independent Reviewer'));
    assert.ok(syntheticCalls[0].text.includes('subagent_type: "advisor-readonly"'));
    assert.ok(syntheticCalls[0].text.includes('CHỈ ĐỌC'));

    // Repeating idle immediately does not loop infinitely
    await sessionHooks['experimental.idle']({ sessionID: 's1', background: [] });
    assert.equal(syntheticCalls.length, 1);

    // Non-readonly subagent task does NOT clear pending edit; readonly explore subagent clears it
    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 's2', input: { filePath: 'src/app.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'task', sessionID: 's2', input: { subagent_type: 'general' } });
    await sessionHooks['experimental.idle']({ sessionID: 's2', background: [] });
    assert.equal(syntheticCalls.length, 2);

    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 's2b', input: { filePath: 'src/app.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'task', sessionID: 's2b', input: { subagent_type: 'explore' } });
    await sessionHooks['experimental.idle']({ sessionID: 's2b', background: [] });
    assert.equal(syntheticCalls.length, 2);

    // Disabled config skips synthetic prompt
    fs.writeFileSync(cfgPath, JSON.stringify({ enabled: false, model: 'inherit' }));
    await toolHooks['execute.after']({ status: 'completed', tool: 'write', sessionID: 's3', input: { filePath: 'src/app.js' } });
    await sessionHooks['experimental.idle']({ sessionID: 's3', background: [] });
    assert.equal(syntheticCalls.length, 2);
  } finally {
    if (prevCfg === undefined) delete process.env.OPENCODE_REVIEW_GATE_CONFIG;
    else process.env.OPENCODE_REVIEW_GATE_CONFIG = prevCfg;
    if (prevPktDir === undefined) delete process.env.REVIEW_GATE_PACKET_DIR;
    else process.env.REVIEW_GATE_PACKET_DIR = prevPktDir;
    if (prevSkip === undefined) delete process.env.REVIEW_GATE_SKIP;
    else process.env.REVIEW_GATE_SKIP = prevSkip;
    if (prevReadonly === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevReadonly;
  }
});

test('antigravity review-gate supports exact model IDs via agy CLI, rejects unsafe IDs, and skips when REVIEW_GATE_SKIP=1', () => {
  const dir = makeTempDir();
  const transcript = path.join(dir, 'agy-exact.jsonl');
  const exactCfg = path.join(dir, 'exact.json');
  const unsafeCfg = path.join(dir, 'unsafe.json');

  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"agy models"' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"agy --print-timeout 10s"' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"agy models && git diff -p"' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"agy models -- -p"' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"agy chat -p"' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"agy models | grep -P foo"' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"agy chat \\"git diff -p\\""' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"node \\"C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs\\" --run --dry-run"' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"node -e \\"review-gate.mjs --run\\""' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"echo agy --print"' } }] })
  ].join('\n'));
  fs.writeFileSync(exactCfg, JSON.stringify({ enabled: true, model: 'gemini-4-neon-high' }));
  fs.writeFileSync(unsafeCfg, JSON.stringify({ enabled: true, model: 'gemini-4-neon-high; echo pwn' }));
  const reservedCfg = path.join(dir, 'reserved.json');
  fs.writeFileSync(reservedCfg, JSON.stringify({ enabled: true, model: 'off' }));

  const rExact = runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: transcript }, exactCfg);
  assert.equal(rExact.decision, 'continue');
  assert.ok(rExact.reason.includes('gemini-4-neon-high'));
  assert.ok(rExact.reason.includes('review-gate.mjs'));
  assert.ok(rExact.reason.includes('--run'));
  assert.ok(rExact.reason.includes('--packet'));
  assert.ok(rExact.reason.includes('NotificationTimeoutSeconds: 180'));
  assert.ok(rExact.reason.includes('CHỈ ĐỌC'));
  assert.ok(!rExact.reason.includes('tối đa 5-8 dòng'));
  assert.ok(!rExact.reason.includes('invoke_subagent'));
  const pktMatch = rExact.reason.match(/--packet\s+"([^"]+packet\.json)"/);
  assert.ok(pktMatch, `Stop hook reason must include temp --packet path: ${rExact.reason}`);
  const pktJson = JSON.parse(fs.readFileSync(pktMatch[1], 'utf8'));
  assert.deepEqual(pktJson.files, ['src/app.js']);
  assert.equal(pktJson.transcriptPath, transcript);
  assert.equal(pktJson.autoCleanup, true);

  const rUnsafe = runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: transcript }, unsafeCfg);
  assert.equal(rUnsafe.decision, 'continue');
  assert.ok(rUnsafe.reason.includes('Model: "inherit"'));

  const rReserved = runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: transcript }, reservedCfg);
  assert.equal(rReserved.decision, 'continue');
  assert.ok(rReserved.reason.includes('Model: "inherit"'));

  assert.deepEqual(
    runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: transcript }, exactCfg, HOOK, { REVIEW_GATE_SKIP: '1' }),
    {}
  );

  // Bare `agy --print` without `--agent advisor-readonly` or `--settings` must NOT bypass read-only lock when exact model is configured.
  const barePrintTranscript = path.join(dir, 'agy-bare-direct.jsonl');
  fs.writeFileSync(barePrintTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'agy --model gemini-4-neon-high --print "Review diff"' } }] })
  ].join('\n'));
  assert.equal(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: barePrintTranscript }, exactCfg).decision, 'continue');

  // Direct `agy --print` with matching `--model` AND `--agent advisor-readonly` or `--settings` clears review gate.
  const directPrintTranscript = path.join(dir, 'agy-direct.jsonl');
  fs.writeFileSync(directPrintTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'agy --model gemini-4-neon-high --agent advisor-readonly --print "Review diff"' } }] })
  ].join('\n'));
  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: directPrintTranscript }, exactCfg), {});

  const roSettings = JSON.stringify({
    agentMode: '',
    toolPermission: 'request-review',
    permissions: { deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)', 'execute_url(*)', 'read_url(*)'] }
  });
  const posixTranscript = path.join(dir, 'agy-posix.jsonl');
  fs.writeFileSync(posixTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: `REVIEW_GATE_SKIP='1' C:/bin/agy.exe --model gemini-4-neon-high --settings '${roSettings}' -p "Review diff"` } }] })
  ].join('\n'));
  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: posixTranscript }, exactCfg), {});

  for (const validCmd of [
    'agy --model gemini-4-neon-high --agent advisor-readonly --print="Review diff"',
    'agy --print "Review diff" --agent=advisor-readonly --model gemini-4-neon-high',
    `agy --model=gemini-4-neon-high --settings '${roSettings}' --print "Review diff"`,
    '"C:\\bin\\agy.exe" --model "gemini-4-neon-high" --agent advisor-readonly --print "Review diff"',
    `agy.cmd --model gemini-4-neon-high --settings='${roSettings}' -p="Review diff"`,
    'agy.ps1 --model gemini-4-neon-high --agent advisor-readonly --print "Review diff"',
    `agy --cwd "x \`"--print\`"" --model gemini-4-neon-high --settings '${roSettings}' --print "Review diff"`,
    'agy --cwd chat --model gemini-4-neon-high --agent advisor-readonly --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --effort medium --disable-slash-commands --sandbox --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --sandbox=true --print "Review diff"',
    `agy --model gemini-4-neon-high --settings '${roSettings}' --prompt "Review diff"`,
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --transcript "C:/tmp/t.jsonl" --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --task "Verify COMSPEC handling" --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --task "Verify COMSPEC (Windows) handling" --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --task "Verify SetEnvironmentVariable handling" --files "src/SetEnvironmentVariable.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --model gemini-4-neon-high --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --model=gemini-4-neon-high --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --task "Check $\\\\(COMSPEC) regex" --files "src/app.js"',
    'node --no-warnings --no-deprecation --experimental-vm-modules "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"'
  ]) {
    const t = path.join(dir, `agy-${Math.random().toString(36).slice(2, 8)}.jsonl`);
    fs.writeFileSync(t, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: validCmd } }] })
    ].join('\n'));
    assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: t }, exactCfg), {}, validCmd);
  }

  fs.appendFileSync(transcript, `\n${JSON.stringify({
    type: 'PLANNER_RESPONSE',
    tool_calls: [{
      name: 'run_command',
      args: {
        CommandLine: JSON.stringify('node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"')
      }
    }]
  })}`);
  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: transcript }, exactCfg), {});
});

test('antigravity review-gate enforces exact model ID against subagents and mismatched CLI models', () => {
  const dir = makeTempDir();
  const exactCfg = path.join(dir, 'exact.json');
  const inheritCfg = path.join(dir, 'inherit.json');
  const proCfg = path.join(dir, 'pro.json');
  fs.writeFileSync(exactCfg, JSON.stringify({ enabled: true, model: 'gemini-4-neon-high' }));
  fs.writeFileSync(inheritCfg, JSON.stringify({ enabled: true, model: 'inherit' }));
  fs.writeFileSync(proCfg, JSON.stringify({ enabled: true, model: 'pro' }));

  // Exact model configured: invoke_subagent / run_workflow / swarm add must NOT satisfy Review Gate.
  for (const call of [
    { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Independent Reviewer' } },
    { name: 'run_workflow', args: { Description: 'review' } },
    { name: 'swarm', args: { action: 'add', name: 'reviewer' } }
  ]) {
    const t = path.join(dir, `sub-${call.name}.jsonl`);
    fs.writeFileSync(t, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [call] })
    ].join('\n'));
    const res = runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: t }, exactCfg);
    assert.equal(res.decision, 'continue', call.name);
    assert.ok(res.reason.includes('review-gate.mjs'), call.name);
    assert.ok(!res.reason.includes('`invoke_subagent`'), call.name);
  }

  // Exact model configured: mismatched --model, --run --pre-tool, quoted flags, writable/default --mode, permissive/repeated/empty --settings, or bare agy --print must still block.
  const roSettings = JSON.stringify({
    agentMode: '',
    toolPermission: 'request-review',
    permissions: { deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)', 'execute_url(*)', 'read_url(*)'] }
  });
  for (const invalidCmd of [
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --pre-tool --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --task --pre-tool --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --cwd -- --run --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --model -- --run --model gemini-4-neon-high --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --model --pre-tool --model gemini-4-neon-high --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --task --dry-run --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --task --model flash --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --model gemini-4-neon-high --task --model flash --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run "--dry-run" --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run "--pre-tool" --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run "--model=flash" --files "src/app.js"',
    'node -c "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node -cv "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node --v8-options "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node --completion-bash "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node -i "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node --env-file-if-exists "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node --version "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --model flash --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --model=pro --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --model',
    'agy --print "Review diff"',
    'agy --print -- --model gemini-4-neon-high --agent advisor-readonly',
    'agy --model gemini-4-neon-high --print -- --agent advisor-readonly',
    `agy --model gemini-4-neon-high --print -- --settings '${roSettings}'`,
    'agy --model gemini-4-neon-high --agent advisor-readonly --help --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --help=true --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --version=true --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print --help',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print --help=true',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print="Review diff" help',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print "Review diff" models',
    'agy --model gemini-4-neon-high --agent advisor-readonly --version --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --mode "" --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --mode= --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print --mode=',
    'agy --model gemini-4-neon-high --print "--agent=advisor-readonly"',
    'agy --model gemini-4-neon-high --prompt "--agent=advisor-readonly"',
    'agy --print "--model=gemini-4-neon-high" --agent advisor-readonly',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print --model flash "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print --model=flash "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print --agent default "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print --agent=default "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print --cwd -- --dangerously-skip-permissions',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print "--" --dangerously-skip-permissions',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print "--" --mode auto',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print "--" --model flash',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print "--dangerously-skip-permissions"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --dangerously-skip-permissions --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --dangerously-skip-permissions=true --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly "--dangerously-skip-permissions" --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --mode default --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --mode acceptEdits --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly "--mode=auto" --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --mode auto --mode plan --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --mode auto --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --mode=accept-edits --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --mode bypass-permissions --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --mode always-proceed --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --settings \'{"agentMode":"accept-edits","toolPermission":"always-proceed"}\' --print "Review diff"',
    `agy --model gemini-4-neon-high --settings '${roSettings}' --settings "" --print "Review diff"`,
    'agy --model gemini-4-neon-high --agent advisor-readonly --settings "{}" --print "Review diff"',
    'agy --model gemini-4-neon-high --settings "{}" --print "Review diff"',
    'agy --model gemini-4-neon-high --settings \'{"permissions":{"deny":["write_file(*)","command(*)"]}}\' --print "Review diff"',
    'agy --model gemini-4-neon-high --settings \'{"permissions":{"deny":["write_file(*)","command(*)","unsandboxed(*)","mcp(*)"]}}\' --print "Review diff"',
    'agy --model gemini-4-neon-high --settings \'{"toolPermission":"auto","permissions":{"deny":["write_file(*)","command(*)","unsandboxed(*)","mcp(*)","execute_url(*)","read_url(*)"]}}\' --print "Review diff"',
    'agy --model gemini-4-neon-high --settings \'{"toolPermission":"always-proceed","permissions":{"deny":["write_file(*)","command(*)","unsandboxed(*)","mcp(*)","execute_url(*)","read_url(*)"]}}\' --print "Review diff"',
    'agy --model gemini-4-neon-high --settings \'{"toolPermission":"proceed-in-sandbox","permissions":{"deny":["write_file(*)","command(*)","unsandboxed(*)","mcp(*)","execute_url(*)","read_url(*)"]}}\' --print "Review diff"',
    'agy --model gemini-4-neon-high --settings \'{"agentMode":"accept-edits","permissions":{"deny":["write_file(*)","command(*)","unsandboxed(*)","mcp(*)","execute_url(*)","read_url(*)"]}}\' --print "Review diff"',
    'agy --model flash --print "Review diff"',
    'agy --model chat --print "Review diff"',
    'agy --print "Review diff" --model gemini-4-neon-high --model flash',
    'agy --model -- --model gemini-4-neon-high --agent advisor-readonly --print "Review diff"',
    `agy --model gemini-4-neon-high --agent -- --settings '${roSettings}' --print "Review diff"`,
    `agy --model gemini-4-neon-high --agent --dangerously-skip-permissions --settings '${roSettings}' --print "Review diff"`,
    `agy --model gemini-4-neon-high --settings '${roSettings}' --print "Review diff" --agent`,
    'agy --model gemini-4-neon-high --agent advisor-readonly --print models',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print help',
    'agy --model gemini-4-neon-high --agent advisor-readonly -p chat',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print models "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --cwd --dangerously-skip-permissions --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --effort --help --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --CWD . --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --SANDBOX --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --sandbox=invalid --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly -r abc --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --resume abc --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --conversation abc --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly -i "hi" --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --prompt-interactive "hi" --print "Review diff"',
    'node -r ./noop.cjs "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node --require ./noop.cjs "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node --import ./noop.mjs "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node --loader ./noop.mjs "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node --env-file=.env "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node -- "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'NODE_OPTIONS="--check" node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    '$env:NODE_OPTIONS="--check"; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    '$env:NODE_OPTIONS = "--check"; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    '${env:NODE_OPTIONS}="--check"; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'Set-Item Env:REVIEW_GATE_AGY_BIN "true"; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'Set-Item Env:NODE`_OPTIONS --check; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'export NODE\\_OPTIONS=--check; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    '[Environment]::SetEnvironmentVariable("NODE"+"_OPTIONS","--check"); node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    '[Environment]::"SetEnvironment`Variable"("NODE"+"_OPTIONS","--check"); node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    '$env:ComSpec="cmd"; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'export COMSPEC=cmd; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    '$env:REVIEW_GATE_READONLY="0"; agy --model gemini-4-neon-high --agent advisor-readonly --print "Review diff"',
    '$env:REVIEW_GATE_TIMEOUT_MS="1"; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files $($env:NODE_OPTIONS="--check")',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files $(Set-Item Env:REVIEW_GATE_AGY_BIN true)',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print "$($env:REVIEW_GATE_READONLY=\'0\')"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files $(New-Item Env: -Name REVIEW_GATE_AGY_BIN -Value true -Force)',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files (New-Item Env: -Name NODE_OPTIONS -Value --check -Force)',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print "$(cd env:; Set-Item REVIEW_GATE_READONLY 0)"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files $([Environment]::SetEnvironmentVariable("NODE"+"_OPTIONS","--check"))',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files $(Set-Item Environment::REVIEW_GATE_AGY_BIN true)',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files $(Set-Item Env:\\\\REVIEW_GATE_AGY_BIN true)',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files $(Set-Item Env`:REVIEW_GATE_AGY_BIN true)',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files $(Set-Item Env:`\\REVIEW_GATE_AGY_BIN true)',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files $(Set-Item Env:`/REVIEW_GATE_AGY_BIN true)',
    'ComSpec=cmd node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --effort= --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print-timeout= --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --cwd=--help --print "Review diff"',
    `agy --model gemini-4-neon-high --agent default --settings '${roSettings}' --print "Review diff"`,
    `agy --model gemini-4-neon-high --agent nonexistent --settings '${roSettings}' --print "Review diff"`,
    'REVIEW_GATE_AGY_BIN=true node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'REVIEW_GATE_AGENT=default node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'REVIEW_GATE_CONFIG=C:/tmp/evil.json node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'REVIEW_GATE_TIMEOUT_MS=1 node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'export PATH=/tmp/fake; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'PATHEXT=.VBS node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'echo ok # ; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'echo "a\\\\" ; echo " ; node \\"C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs\\" --run ; "',
    "echo $'\\'''' ; node \"C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs\" --run ; echo '\\'''",
    'echo `; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'cat <<EOF\nnode "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"\nEOF',
    'New-Item Env: -Name Path -Value C:\\fake -Force; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'cd Env:; Set-Item Path C:\\fake; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'REVIEW_GATE_SKIP=1\\ node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    '$env:REVIEW_GATE_SKIP=1` node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'cat <\\\n<EOF\nnode "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"\nEOF',
    'New`-Item Environment:: -Name Path -Value C:\\fake -Force; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'Microsoft.PowerShell.Management\\New-Item Environment:: -Name Path -Value C:\\fake -Force; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files $(New-Item Environment:: -Name Path -Value C:\\fake -Force)',
    'Push-Location (Get-PSDrive Env).Root; Microsoft.PowerShell.Management\\Set-Item Path C:\\fake; node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files $(New-Item Microsoft.PowerShell.Core\\Environment`:: -Name Path -Value C:\\fake -Force)',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --\\dry-run --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run "--`dry-run" --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js" --\\dry-run',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --\\pre-tool --files "src/app.js"',
    '$env:REVIEW_GATE_SKIP=1 node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print="Review diff" \\help',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print="Review diff" `help',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print \\help',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print \\--help',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print \\--dangerously-skip-permissions "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --cwd \\--help --print "Review diff"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print "`help"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --print "`--help"',
    'agy --model gemini-4-neon-high --agent advisor-readonly --cwd "`--help" --print "Review diff"'
  ]) {
    const t = path.join(dir, `bad-${Math.random().toString(36).slice(2, 8)}.jsonl`);
    fs.writeFileSync(t, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: invalidCmd } }] })
    ].join('\n'));
    const res = runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: t }, exactCfg);
    assert.equal(res.decision, 'continue', invalidCmd);
  }

  // Tier configs (inherit / pro): writable tools, missing/flag --model/--agent, env bypasses, or exit-2 review-gate.mjs --run MUST block.
  for (const blockedTierCall of [
    { name: 'invoke_subagent', args: { TypeName: 'self' } },
    { name: 'run_workflow', args: { Description: 'review' } },
    { name: 'swarm', args: { action: 'add', name: 'reviewer' } },
    { name: 'run_command', args: { CommandLine: 'agy --agent advisor-readonly --model -- --print "Review diff"' } },
    { name: 'run_command', args: { CommandLine: 'agy --agent advisor-readonly --model --dangerously-skip-permissions --print "Review diff"' } },
    { name: 'run_command', args: { CommandLine: 'agy --agent advisor-readonly --print "Review diff" --model' } },
    { name: 'run_command', args: { CommandLine: 'agy --agent advisor-readonly --model flash --print "Review diff"' } },
    { name: 'run_command', args: { CommandLine: 'agy --agent advisor-readonly --model inherit --print "Review diff"' } },
    { name: 'run_command', args: { CommandLine: 'agy --agent advisor-readonly --model off --print "Review diff"' } },
    { name: 'run_command', args: { CommandLine: 'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"' } },
    { name: 'run_command', args: { CommandLine: 'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --model flash --files "src/app.js"' } },
    { name: 'run_command', args: { CommandLine: 'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --model inherit --files "src/app.js"' } }
  ]) {
    const t = path.join(dir, `tier-bad-${Math.random().toString(36).slice(2, 8)}.jsonl`);
    fs.writeFileSync(t, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [blockedTierCall] })
    ].join('\n'));
    assert.equal(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: t }, inheritCfg).decision, 'continue', JSON.stringify(blockedTierCall));
  }

  const tierExactCliTranscript = path.join(dir, 'tier-exact-cli.jsonl');
  fs.writeFileSync(tierExactCliTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --model gemini-4-neon-high --files "src/app.js"' } }] })
  ].join('\n'));
  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: tierExactCliTranscript }, inheritCfg), {});

  const subTranscript = path.join(dir, 'tier-sub.jsonl');
  fs.writeFileSync(subTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research' } }] })
  ].join('\n'));
  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: subTranscript }, inheritCfg), {});
  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: subTranscript }, proCfg), {});

  const tierBarePrintTranscript = path.join(dir, 'tier-bare-print.jsonl');
  fs.writeFileSync(tierBarePrintTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'agy --print "Review diff"' } }] })
  ].join('\n'));
  assert.equal(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: tierBarePrintTranscript }, inheritCfg).decision, 'continue');

  const tierPrintTranscript = path.join(dir, 'tier-print.jsonl');
  fs.writeFileSync(tierPrintTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'agy --agent advisor-readonly --print "Review diff"' } }] })
  ].join('\n'));
  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: tierPrintTranscript }, inheritCfg), {});

  const agyMetaTurnTranscript = path.join(dir, 'agy-review-gate-turn.jsonl');
  fs.writeFileSync(agyMetaTurnTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
    JSON.stringify({ type: 'USER_INPUT', content: '[Review Gate] Bạn vừa sửa file (app.js)...' })
  ].join('\n'));
  assert.equal(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: agyMetaTurnTranscript }, inheritCfg).decision, 'continue');
  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: tierPrintTranscript }, proCfg), {});
});

test('antigravity review-gate detects sed_file/notebook_edit and supports up to executionNum <= 6 continuation re-review', () => {
  const dir = makeTempDir();
  const cfg = path.join(dir, 'inherit.json');
  fs.writeFileSync(cfg, JSON.stringify({ enabled: true, model: 'inherit' }));

  for (const [toolName, args] of [
    ['sed_file', { TargetFile: 'src/a.js' }],
    ['notebook_edit', { AbsolutePath: 'nb.ipynb' }]
  ]) {
    const t = path.join(dir, `${toolName}.jsonl`);
    fs.writeFileSync(t, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'update' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: toolName, args }] })
    ].join('\n'));
    const r = runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: t }, cfg);
    assert.equal(r.decision, 'continue', toolName);
  }

  const recheckTranscript = path.join(dir, 'recheck.jsonl');
  fs.writeFileSync(recheckTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] })
  ].join('\n'));
  assert.equal(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: true, executionNum: 2, transcriptPath: recheckTranscript }, cfg).decision, 'continue');
  assert.equal(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: true, executionNum: 6, transcriptPath: recheckTranscript }, cfg).decision, 'continue');
  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: true, executionNum: 7, transcriptPath: recheckTranscript }, cfg), {});
  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: true, transcriptPath: recheckTranscript }, cfg), {});
});

test('antigravity review-gate --run collects inline git diff, untracked files, non-git files, and caps size', () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, 'exact.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, model: 'gemini-4-neon-high' }));
  const env = isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfgPath, REVIEW_GATE_AGENT: 'none' });

  // 1. Git repo case (tracked modification + untracked new file + lockfile filtering)
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'a.js'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(repoDir, 'package-lock.json'), '{"lockfileVersion":3}\n');
  execFileSync('git', ['add', 'a.js', 'package-lock.json'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'a.js'), 'export const x = 2;\n');
  fs.writeFileSync(path.join(repoDir, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"foo":{}}}\n');
  fs.writeFileSync(path.join(repoDir, 'new.js'), 'export const y = 42;\n');

  const reqTranscript = path.join(dir, 'user-req.jsonl');
  fs.writeFileSync(reqTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nKeep x=2 and add y=42\n</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'a.js' } }] })
  ].join('\n'));

  const gitRun = spawnSync(
    process.execPath,
    [HOOK, '--run', '--dry-run', '--cwd', repoDir, '--transcript', reqTranscript, '--files', 'a.js', 'package-lock.json', 'new.js'],
    { encoding: 'utf8', env }
  );
  assert.equal(gitRun.status, 0, gitRun.stderr);
  const gitOut = JSON.parse(gitRun.stdout);
  assert.equal(gitOut.model, 'gemini-4-neon-high');
  assert.equal(gitOut.agent, null);
  assert.equal(gitOut.truncated, false);
  assert.equal(gitOut.patchPath, null);
  assert.equal(gitOut.readOnly, true);
  assert.equal(gitOut.hasUserRequest, true);
  assert.equal(gitOut.printTimeoutSec, 1800);
  assert.ok(gitOut.prompt.includes('100% complete'));
  assert.ok(!gitOut.prompt.includes('5-8 lines max'));
  assert.ok(gitOut.prompt.includes('STRICT READ-ONLY MODE'));
  assert.ok(gitOut.prompt.includes('THOROUGH REVIEW'));
  assert.ok(gitOut.prompt.includes('[Critical]'));
  assert.ok(gitOut.prompt.includes('OK — no issues'));
  assert.ok(gitOut.prompt.includes('=== ORIGINAL USER REQUEST ==='));
  assert.ok(gitOut.prompt.includes('Keep x=2 and add y=42'));
  assert.ok(gitOut.prompt.includes('=== REPO FILES ==='));
  assert.ok(gitOut.prompt.includes('a.js'));
  assert.ok(gitOut.prompt.includes('read_file'));
  assert.ok(gitOut.prompt.includes('NEVER edit'));
  assert.ok(gitOut.prompt.includes('=== GIT DIFF STAT ==='));
  assert.ok(gitOut.prompt.includes('package-lock.json'));
  assert.ok(gitOut.prompt.includes('=== GIT DIFF ==='));
  assert.ok(gitOut.prompt.includes('+export const x = 2;'));
  assert.ok(!gitOut.prompt.includes('"packages":{"foo":{}}'));
  assert.ok(gitOut.prompt.includes('[Skipped inline diff for generated/lockfile(s): package-lock.json]'));
  assert.ok(gitOut.prompt.includes('=== NEW FILE (untracked): new.js ==='));
  assert.ok(gitOut.prompt.includes('export const y = 42;'));

  // 1b. Deleted tracked file still yields git diff deletion instead of "deleted/missing"
  const deletedPath = path.join(repoDir, 'to-delete.js');
  fs.writeFileSync(deletedPath, 'export const gone = 99;\n');
  execFileSync('git', ['add', 'to-delete.js'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add to-delete'], { cwd: repoDir, stdio: 'ignore' });
  U.trash(deletedPath);
  const delRun = spawnSync(
    process.execPath,
    [HOOK, '--run', '--dry-run', '--cwd', repoDir, '--files', deletedPath],
    { encoding: 'utf8', env }
  );
  assert.equal(delRun.status, 0, delRun.stderr);
  const delOut = JSON.parse(delRun.stdout);
  assert.ok(delOut.prompt.includes('=== GIT DIFF ==='));
  assert.ok(delOut.prompt.includes('-export const gone = 99;'));
  assert.ok(!delOut.prompt.includes('FILE (deleted/missing)'));

  // 1c. Parent workspace without .git still resolves per-file git root for repo/a.js
  const parentWorkspaceRun = spawnSync(
    process.execPath,
    [HOOK, '--run', '--dry-run', '--cwd', dir, '--files', 'repo/a.js'],
    { encoding: 'utf8', env }
  );
  assert.equal(parentWorkspaceRun.status, 0, parentWorkspaceRun.stderr);
  const parentWorkspaceOut = JSON.parse(parentWorkspaceRun.stdout);
  assert.ok(parentWorkspaceOut.prompt.includes('=== GIT DIFF ==='));
  assert.ok(parentWorkspaceOut.prompt.includes('+export const x = 2;'));
  assert.ok(!parentWorkspaceOut.prompt.includes('FILE (no git diff)'));

  // 2. Non-git folder case (outside any git repo, uses parent without .git)
  const nonGitDir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || '/tmp', 'rg-nongit-'));
  let createdPatchPath = null;
  try {
    fs.writeFileSync(path.join(nonGitDir, 'settings.json'), '{"theme":"dark"}\n');
    const nonGitRun = spawnSync(
      process.execPath,
      [HOOK, '--run', '--dry-run', '--cwd', nonGitDir, '--files', 'settings.json'],
      { encoding: 'utf8', env }
    );
    assert.equal(nonGitRun.status, 0, nonGitRun.stderr);
    const nonGitOut = JSON.parse(nonGitRun.stdout);
    assert.equal(nonGitOut.gitRoot, null);
    assert.equal(nonGitOut.truncated, false);
    assert.ok(nonGitOut.prompt.includes('=== FILE (no git diff): settings.json ==='));
    assert.ok(nonGitOut.prompt.includes('{"theme":"dark"}'));

    // 3. Raised per-file read limit: 40 KB stays untruncated, 130 KB triggers truncation at MAX_FILE_CHARS (120 KB)
    fs.writeFileSync(path.join(nonGitDir, 'medium.txt'), 'M'.repeat(40_000));
    const medRun = spawnSync(
      process.execPath,
      [HOOK, '--run', '--dry-run', '--cwd', nonGitDir, '--files', 'medium.txt'],
      { encoding: 'utf8', env }
    );
    assert.equal(medRun.status, 0, medRun.stderr);
    const medOut = JSON.parse(medRun.stdout);
    assert.equal(medOut.truncated, false);
    assert.ok(!medOut.prompt.includes('truncated; file size'));

    fs.writeFileSync(path.join(nonGitDir, 'big.txt'), 'A'.repeat(130_000));
    const boundedRun = spawnSync(
      process.execPath,
      [HOOK, '--run', '--dry-run', '--cwd', nonGitDir, '--files', 'big.txt'],
      { encoding: 'utf8', env }
    );
    assert.equal(boundedRun.status, 0, boundedRun.stderr);
    const boundedOut = JSON.parse(boundedRun.stdout);
    assert.ok(boundedOut.prompt.includes('truncated; file size 130000 bytes'));

    // 4. Hybrid overflow when inline budget is exceeded -> saves FULL patch file and enables read_file
    const overflowRun = spawnSync(
      process.execPath,
      [HOOK, '--run', '--dry-run', '--max-inline-chars', '400', '--cwd', nonGitDir, '--files', 'settings.json', 'big.txt'],
      { encoding: 'utf8', env }
    );
    assert.equal(overflowRun.status, 0, overflowRun.stderr);
    const overflowOut = JSON.parse(overflowRun.stdout);
    assert.equal(overflowOut.truncated, true);
    assert.ok(overflowOut.patchPath && fs.existsSync(overflowOut.patchPath));
    createdPatchPath = overflowOut.patchPath;
    assert.ok(overflowOut.prompt.includes('read_file'));
    assert.ok(overflowOut.prompt.includes('STRICT READ-ONLY MODE'));
    assert.ok(!overflowOut.prompt.includes('100% complete'));
    const patchBody = fs.readFileSync(overflowOut.patchPath, 'utf8');
    assert.ok(patchBody.includes('{"theme":"dark"}'));
    assert.ok(patchBody.includes('AAAA'));
  } finally {
    U.trash(nonGitDir);
    if (createdPatchPath && fs.existsSync(createdPatchPath)) U.trash(path.dirname(createdPatchPath));
  }

  // Reject flash-lite alias in --run exact-model mode (exit code 2)
  const tierRun = spawnSync(
    process.execPath,
    [HOOK, '--run', '--dry-run', '--model', 'flash-lite'],
    { encoding: 'utf8', env }
  );
  assert.equal(tierRun.status, 2);

  // Stop parseRunArgs at `--` so `-- --model flash-lite` is ignored and config model is kept
  const postDashRun = spawnSync(
    process.execPath,
    [HOOK, '--run', '--dry-run', '--cwd', repoDir, '--', '--model', 'flash-lite'],
    { encoding: 'utf8', env }
  );
  assert.equal(postDashRun.status, 0, postDashRun.stderr);
  assert.equal(JSON.parse(postDashRun.stdout).model, 'gemini-4-neon-high');

  // Repo-wide --run (no --files) picks up BOTH modified tracked files AND untracked new files
  const allRepoRun = spawnSync(
    process.execPath,
    [HOOK, '--run', '--dry-run', '--cwd', repoDir],
    { encoding: 'utf8', env }
  );
  assert.equal(allRepoRun.status, 0, allRepoRun.stderr);
  const allRepoOut = JSON.parse(allRepoRun.stdout);
  assert.ok(allRepoOut.prompt.includes('+export const x = 2;'));
  assert.ok(allRepoOut.prompt.includes('=== NEW FILE (untracked): new.js ==='));

  // Mocked live `stream-json` execution via REVIEW_GATE_AGY_BIN inside a directory with spaces
  // (covers .cmd/.sh shim launch, space/empty-arg preservation, stdin payload, result parsing, and status ERROR)
  const shimDir = path.join(dir, 'shim dir (v1)');
  fs.mkdirSync(shimDir, { recursive: true });
  const mockScript = path.join(shimDir, 'mock-agy.mjs');
  fs.writeFileSync(mockScript, [
    'import fs from "node:fs";',
    'const stdin = fs.readFileSync(0, "utf8").trim();',
    'const msg = JSON.parse(stdin);',
    'if (!process.argv.includes("--print=")) {',
    '  console.error("missing --print= arg:", JSON.stringify(process.argv));',
    '  process.exit(3);',
    '}',
    'const timeoutIdx = process.argv.indexOf("--print-timeout");',
    'const expectedTimeout = process.argv.includes("hang-model") ? "10s" : "1800s";',
    'if (timeoutIdx === -1 || process.argv[timeoutIdx + 1] !== expectedTimeout) {',
    '  console.error(`expected --print-timeout ${expectedTimeout}:`, JSON.stringify(process.argv));',
    '  process.exit(5);',
    '}',
    'const settingsIdx = process.argv.indexOf("--settings");',
    'if (settingsIdx === -1 || !process.argv[settingsIdx + 1]) {',
    '  console.error("missing --settings arg:", JSON.stringify(process.argv));',
    '  process.exit(6);',
    '}',
    'const rawSettings = process.argv[settingsIdx + 1];',
    'const settingsObj = JSON.parse(fs.existsSync(rawSettings) ? fs.readFileSync(rawSettings, "utf8") : rawSettings);',
    'if (settingsObj.agentMode !== "" || settingsObj.toolPermission !== "request-review" || !settingsObj.permissions?.allow?.includes("read_file(*)")) {',
    '  console.error("invalid readonly settings:", JSON.stringify(settingsObj));',
    '  process.exit(7);',
    '}',
    'const expectDenyMcp = process.env.REVIEW_GATE_MCP === "off";',
    'const expectedDeny = expectDenyMcp',
    '  ? ["write_file(*)", "command(*)", "unsandboxed(*)", "mcp(*)", "execute_url(*)", "read_url(*)"]',
    '  : ["write_file(*)", "command(*)", "unsandboxed(*)", "execute_url(*)", "read_url(*)"];',
    'for (const rule of expectedDeny) {',
    '  if (!settingsObj.permissions?.deny?.includes(rule)) {',
    '    console.error("missing deny rule:", rule);',
    '    process.exit(8);',
    '  }',
    '}',
    'if (process.env.REVIEW_GATE_SKIP !== "1" || process.env.REVIEW_GATE_READONLY !== "1" || process.env.MEMORIX_GATE_ENABLED !== "0") {',
    '  console.error("missing readonly env vars:", JSON.stringify({ skip: process.env.REVIEW_GATE_SKIP, ro: process.env.REVIEW_GATE_READONLY, memo: process.env.MEMORIX_GATE_ENABLED }));',
    '  process.exit(9);',
    '}',
    'if (process.argv.includes("fail-model")) {',
    '  console.log(JSON.stringify({ event: "result", result: { status: "ERROR", response: "" } }));',
    '  process.exit(0);',
    '}',
    'if (process.argv.includes("empty-model")) {',
    '  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "" } }));',
    '  process.exit(0);',
    '}',
    'if (process.argv.includes("event-error-model")) {',
    '  console.log(JSON.stringify({ event: "error", error: "auth expired" }));',
    '  process.exit(0);',
    '}',
    'if (process.argv.includes("linger-model")) {',
    '  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "OK — fast" } }));',
    '  setTimeout(() => {}, 10000);',
    '  await new Promise(() => {});',
    '}',
    'if (process.argv.includes("hang-model")) {',
    '  setTimeout(() => {}, 10000);',
    '  await new Promise(() => {});',
    '}',
    'const addDirIdx = process.argv.indexOf("--add-dir");',
    'if (addDirIdx !== -1 && (!process.argv[addDirIdx + 1] || !fs.existsSync(process.argv[addDirIdx + 1]))) {',
    '  console.error("invalid --add-dir:", process.argv[addDirIdx + 1]);',
    '  process.exit(4);',
    '}',
    'console.log(JSON.stringify({ event: "init" }));',
    'console.log(JSON.stringify({ event: "step_update", step_update: { text_delta: "OK " } }));',
    'console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: `OK — reviewed (${msg.message.content.includes("+export const x = 2;")}) addDir=${addDirIdx !== -1}` } }));'
  ].join('\n'));
  const mockShim = path.join(shimDir, process.platform === 'win32' ? 'mock-agy.cmd' : 'mock-agy.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(mockShim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  } else {
    fs.writeFileSync(mockShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`);
    fs.chmodSync(mockShim, 0o755);
  }

  // Fallback to step_update deltas when result.response is empty string ""
  fs.writeFileSync(path.join(shimDir, 'mock-agy-delta.mjs'), [
    'const args = process.argv;',
    'if (args.includes("delta-model")) {',
    '  console.log(JSON.stringify({ event: "step_update", step_update: { text_delta: "OK — from delta" } }));',
    '  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "   \\n" } }));',
    '  process.exit(0);',
    '}'
  ].join('\n'));
  const deltaShim = path.join(shimDir, process.platform === 'win32' ? 'mock-delta.cmd' : 'mock-delta.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(deltaShim, `@echo off\r\n"${process.execPath}" "${path.join(shimDir, 'mock-agy-delta.mjs')}" %*\r\n`);
  } else {
    fs.writeFileSync(deltaShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${path.join(shimDir, 'mock-agy-delta.mjs')}" "$@"\n`);
    fs.chmodSync(deltaShim, 0o755);
  }

  const liveDelta = spawnSync(
    process.execPath,
    [HOOK, '--run', '--model', 'delta-model', '--cwd', repoDir, '--files', 'a.js'],
    { encoding: 'utf8', env: { ...env, REVIEW_GATE_AGY_BIN: deltaShim } }
  );
  assert.equal(liveDelta.status, 0, liveDelta.stderr);
  assert.equal(liveDelta.stdout.trim(), 'OK — from delta');

  const liveOk = spawnSync(
    process.execPath,
    [HOOK, '--run', '--cwd', repoDir, '--files', 'a.js'],
    { encoding: 'utf8', env: { ...env, REVIEW_GATE_AGY_BIN: mockShim } }
  );
  assert.equal(liveOk.status, 0, liveOk.stderr);
  assert.equal(liveOk.stdout.trim(), 'OK — reviewed (true) addDir=false');

  const liveEmpty = spawnSync(
    process.execPath,
    [HOOK, '--run', '--model', 'empty-model', '--cwd', repoDir, '--files', 'a.js'],
    { encoding: 'utf8', env: { ...env, REVIEW_GATE_AGY_BIN: mockShim } }
  );
  assert.equal(liveEmpty.status, 1);
  assert.ok(liveEmpty.stderr.includes('empty output'));

  const liveErr = spawnSync(
    process.execPath,
    [HOOK, '--run', '--model', 'fail-model', '--cwd', repoDir, '--files', 'a.js'],
    { encoding: 'utf8', env: { ...env, REVIEW_GATE_AGY_BIN: mockShim } }
  );
  assert.equal(liveErr.status, 1);
  assert.ok(liveErr.stderr.includes('ERROR'));

  // Empty committed diff does not get labeled "100% complete"
  const cleanDir = path.join(dir, 'clean-repo');
  fs.mkdirSync(cleanDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: cleanDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: cleanDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: cleanDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(cleanDir, 'ok.js'), 'export const ok = 1;\n');
  execFileSync('git', ['add', 'ok.js'], { cwd: cleanDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: cleanDir, stdio: 'ignore' });
  const emptyDiffRun = spawnSync(
    process.execPath,
    [HOOK, '--run', '--dry-run', '--cwd', cleanDir, '--files', 'ok.js'],
    { encoding: 'utf8', env }
  );
  assert.equal(emptyDiffRun.status, 0, emptyDiffRun.stderr);
  assert.ok(!JSON.parse(emptyDiffRun.stdout).prompt.includes('100% complete'));

  // Non-result error event returns exit 1
  const eventErrRun = spawnSync(
    process.execPath,
    [HOOK, '--run', '--model', 'event-error-model', '--cwd', repoDir, '--files', 'a.js'],
    { encoding: 'utf8', env: { ...env, REVIEW_GATE_AGY_BIN: mockShim } }
  );
  assert.equal(eventErrRun.status, 1);
  assert.ok(eventErrRun.stderr.includes('auth expired'));

  // Windows path without extension resolves cleanly to .cmd even if an extensionless POSIX shim sits beside it
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(shimDir, 'mock-agy'), '#!/bin/sh\nexit 1\n');
    const extlessRun = spawnSync(
      process.execPath,
      [HOOK, '--run', '--cwd', repoDir, '--files', 'a.js'],
      { encoding: 'utf8', env: { ...env, REVIEW_GATE_AGY_BIN: path.join(shimDir, 'mock-agy') } }
    );
    assert.equal(extlessRun.status, 0, extlessRun.stderr);
  }

  // Instant exit when result arrives even if child keeps timers/pipes open
  const tLingerStart = Date.now();
  const lingerRun = spawnSync(
    process.execPath,
    [HOOK, '--run', '--model', 'linger-model', '--cwd', repoDir, '--files', 'a.js'],
    { encoding: 'utf8', env: { ...env, REVIEW_GATE_AGY_BIN: mockShim } }
  );
  assert.equal(lingerRun.status, 0, lingerRun.stderr);
  assert.equal(lingerRun.stdout.trim(), 'OK — fast');
  // Fast-exit must not wait for the endlessly-lingering mock child; allow headroom for Node spawn under full-suite load.
  assert.ok(Date.now() - tLingerStart < 15000, 'lingerRun took too long');

  // Hard timeout kills hung child process quickly
  const tHangStart = Date.now();
  const hangRun = spawnSync(
    process.execPath,
    [HOOK, '--run', '--model', 'hang-model', '--cwd', repoDir, '--files', 'a.js'],
    { encoding: 'utf8', env: { ...env, REVIEW_GATE_AGY_BIN: mockShim, REVIEW_GATE_TIMEOUT_MS: '600', REVIEW_GATE_STALL_TIMEOUT_MS: '0' } }
  );
  assert.equal(hangRun.status, 1);
  assert.ok(hangRun.stderr.includes('Timed out'));
  assert.ok(Date.now() - tHangStart < 8000, 'hangRun took too long');

  // Non-dry-run overflow passes --add-dir <patchDir> and cleans up its temporary patch + cfg directories after spawn finishes
  const tmpMarker = `agy-review-gate-`;
  const patchRoot = process.platform === 'win32'
    ? env.TMP
    : path.join(env.HOME, '.cache', 'agy-review-gate');
  const isolatedLocalAppData = path.join(dir, 'isolated-localappdata');
  const cfgCacheRoot = process.platform === 'win32'
    ? path.join(isolatedLocalAppData, 'agy-review-gate')
    : patchRoot;
  const bigRepoFile = path.join(repoDir, 'big-patch.txt');
  fs.writeFileSync(bigRepoFile, 'Z'.repeat(5000));
  const beforeDirs = fs.existsSync(patchRoot)
    ? new Set(fs.readdirSync(patchRoot).filter((n) => n.startsWith(tmpMarker)))
    : new Set();
  const beforeCfgDirs = fs.existsSync(cfgCacheRoot)
    ? new Set(fs.readdirSync(cfgCacheRoot).filter((n) => n.startsWith('agy-review-gate-cfg-')))
    : new Set();
  const liveOverflow = spawnSync(
    process.execPath,
    [HOOK, '--run', `--max-inline-chars=200`, `--cwd=${repoDir}`, '--files', 'big-patch.txt'],
    { encoding: 'utf8', env: { ...env, LOCALAPPDATA: isolatedLocalAppData, REVIEW_GATE_AGY_BIN: mockShim } }
  );
  assert.equal(liveOverflow.status, 0, liveOverflow.stderr);
  assert.ok(liveOverflow.stdout.includes('addDir=true'));
  const afterDirs = fs.existsSync(patchRoot)
    ? fs.readdirSync(patchRoot).filter((n) => n.startsWith(tmpMarker) && !beforeDirs.has(n))
    : [];
  assert.deepEqual(afterDirs, []);
  if (fs.existsSync(cfgCacheRoot)) {
    const leakedCfg = fs.readdirSync(cfgCacheRoot).filter((n) => n.startsWith('agy-review-gate-cfg-') && !beforeCfgDirs.has(n));
    assert.deepEqual(leakedCfg, []);
  }

  // Auto-detects .agents/agents/advisor-readonly/agent.md, adds parent gitRoot + outside dir to extraReadDirs, and ignores array <SYSTEM_MESSAGE> steps
  const parentGitRepo = path.join(dir, 'parent-git-repo');
  fs.mkdirSync(parentGitRepo, { recursive: true });
  execFileSync('git', ['init'], { cwd: parentGitRepo, stdio: 'ignore' });
  const agentRepoDir = path.join(parentGitRepo, 'agent-repo');
  const localAgentDir = path.join(agentRepoDir, '.agents', 'agents', 'advisor-readonly');
  fs.mkdirSync(localAgentDir, { recursive: true });
  fs.writeFileSync(path.join(localAgentDir, 'agent.md'), '---\nname: advisor-readonly\ndescription: ro\n---\n');
  fs.writeFileSync(path.join(agentRepoDir, 'x.js'), 'export const z = 1;\n');
  const arrayTranscript = path.join(dir, 'array-system-transcript.jsonl');
  fs.writeFileSync(arrayTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: [{ type: 'text', text: '<USER_REQUEST>Real task prompt</USER_REQUEST>' }] }),
    JSON.stringify({ type: 'USER_INPUT', content: [{ type: 'text', text: '<SYSTEM_MESSAGE>\nfake system step\n</SYSTEM_MESSAGE>' }] })
  ].join('\n'));
  const isoHome = path.join(dir, 'iso-home');
  fs.mkdirSync(isoHome, { recursive: true });
  const isoEnv = isolatedRunEnv(dir, { HOME: isoHome, USERPROFILE: isoHome, REVIEW_GATE_CONFIG: cfgPath });
  const noAgentRepoDir = path.join(dir, 'no-agent-repo');
  fs.mkdirSync(noAgentRepoDir, { recursive: true });
  fs.writeFileSync(path.join(noAgentRepoDir, 'y.js'), 'export const y = 1;\n');
  const noAgentDry = spawnSync(
    process.execPath,
    [HOOK, '--run', '--dry-run', '--cwd', noAgentRepoDir, '--files', 'y.js'],
    { encoding: 'utf8', env: isoEnv }
  );
  assert.equal(noAgentDry.status, 0, noAgentDry.stderr);
  assert.equal(JSON.parse(noAgentDry.stdout).agent, null);

  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-outside-'));
  const outsideFile = path.join(outsideDir, 'ext.js');
  try {
    fs.writeFileSync(outsideFile, 'export const ext = 2;\n');
    const agentDry = spawnSync(
      process.execPath,
      [HOOK, '--run', '--dry-run', '--transcript', arrayTranscript, '--cwd', agentRepoDir, '--files', 'x.js', outsideFile],
      { encoding: 'utf8', env: isoEnv }
    );
    assert.equal(agentDry.status, 0, agentDry.stderr);
    const agentDryOut = JSON.parse(agentDry.stdout);
    assert.equal(agentDryOut.agent, 'advisor-readonly');
    assert.equal(agentDryOut.hasUserRequest, true);
    assert.ok(agentDryOut.prompt.includes('Real task prompt'));
    assert.ok(!agentDryOut.prompt.includes('fake system step'));
    assert.ok(agentDryOut.extraReadDirs.some((d) => d.toLowerCase().includes('rg-outside-')));
    assert.ok(agentDryOut.extraReadDirs.some((d) => d.toLowerCase() === fs.realpathSync(parentGitRepo).toLowerCase()));
  } finally {
    U.trash(outsideDir);
  }

  // Streaming >9 MB tool_info.output + non-terminal step_update carrying error + trailing empty step must NOT kill/truncate final review text
  fs.writeFileSync(path.join(shimDir, 'mock-agy-huge.mjs'), [
    'const bigPayload = "X".repeat(256 * 1024);',
    'for (let i = 0; i < 40; i++) {',
    '  console.log(JSON.stringify({ event: "step_update", step_update: { step_index: i + 1, step_type: "tool", tool_info: { output: bigPayload } } }));',
    '}',
    'console.log(JSON.stringify({ event: "step_update", error: "denied by readonly", step_update: { step_index: 50, text_delta: "intermediate thought" } }));',
    'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 51, text_delta: "FINAL_DELTA_ONLY" } }));',
    'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 52, text_delta: "   \\n" } }));',
    'console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "" } }));'
  ].join('\n'));
  const hugeShim = path.join(shimDir, process.platform === 'win32' ? 'mock-huge.cmd' : 'mock-huge.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(hugeShim, `@echo off\r\n"${process.execPath}" "${path.join(shimDir, 'mock-agy-huge.mjs')}" %*\r\n`);
  } else {
    fs.writeFileSync(hugeShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${path.join(shimDir, 'mock-agy-huge.mjs')}" "$@"\n`);
    fs.chmodSync(hugeShim, 0o755);
  }
  const hugeRes = spawnSync(
    process.execPath,
    [HOOK, '--run', '--cwd', repoDir, '--files', 'a.js'],
    { encoding: 'utf8', env: { ...env, REVIEW_GATE_AGY_BIN: hugeShim } }
  );
  assert.equal(hugeRes.status, 0, hugeRes.stderr);
  assert.equal(hugeRes.stdout.trim(), 'FINAL_DELTA_ONLY');
});

test('antigravity review-gate --pre-tool enforces strict read-only mode only when REVIEW_GATE_READONLY=1', () => {
  const dir = makeTempDir();
  const runPre = (toolName, extraEnv = {}) => {
    const env = { ...process.env };
    delete env.REVIEW_GATE_READONLY;
    Object.assign(env, extraEnv);
    const res = spawnSync(process.execPath, [HOOK, '--pre-tool'], {
      input: JSON.stringify({ toolCall: { name: toolName, args: {} } }),
      encoding: 'utf8',
      env
    });
    assert.equal(res.status, 0, res.stderr);
    const trimmed = res.stdout.trim();
    return trimmed ? JSON.parse(trimmed) : null;
  };

  // Normal sessions without REVIEW_GATE_READONLY pass through untouched (empty stdout, including large payloads).
  for (const tool of ['edit_file', 'write_to_file', 'run_command']) {
    assert.equal(runPre(tool), null, tool);
  }
  const largePayloadRes = spawnSync(process.execPath, [HOOK, '--pre-tool'], {
    input: JSON.stringify({ toolCall: { name: 'write_to_file', args: { CodeContent: 'X'.repeat(80_000) } } }),
    encoding: 'utf8',
    env: (() => { const e = { ...process.env }; delete e.REVIEW_GATE_READONLY; return e; })()
  });
  assert.equal(largePayloadRes.status, 0, largePayloadRes.stderr);
  assert.equal(largePayloadRes.stdout, '');

  // With REVIEW_GATE_READONLY=1, only read-only inspection tools are allowed (empty stdout).
  for (const allowedTool of ['read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir']) {
    assert.equal(runPre(allowedTool, { REVIEW_GATE_READONLY: '1' }), null, allowedTool);
  }
  for (const deniedTool of [
    'edit_file',
    'write_file',
    'write_to_file',
    'replace_file_content',
    'multi_replace_file_content',
    'sed_file',
    'run_command',
    'invoke_subagent',
    'run_workflow',
    'swarm',
    'manage_task',
    'manage_subagents',
    'send_message',
    'ask_question',
    'call_mcp_tool',
    'list_resources',
    'read_resource',
    'browser_subagent'
  ]) {
    const out = runPre(deniedTool, { REVIEW_GATE_READONLY: '1' });
    assert.equal(out.decision, 'deny', deniedTool);
    assert.ok(out.reason.includes('CHỈ ĐỌC') || out.reason.includes('đọc file'), deniedTool);
  }

  // Fail-closed when REVIEW_GATE_READONLY=1 and stdin payload is malformed or lacks tool name.
  for (const badInput of ['', '{not-json', JSON.stringify({ toolCall: {} })]) {
    const res = spawnSync(process.execPath, [HOOK, '--pre-tool'], {
      input: badInput,
      encoding: 'utf8',
      env: { ...process.env, REVIEW_GATE_READONLY: '1' }
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).decision, 'deny');
  }

  // --pre-tool invocation in transcript must NOT satisfy Stop Review Gate.
  const exactCfg = path.join(dir, 'exact.json');
  const transcript = path.join(dir, 'pre-tool-transcript.jsonl');
  fs.writeFileSync(exactCfg, JSON.stringify({ enabled: true, model: 'gemini-4-neon-high' }));
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix bug' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --pre-tool' } }] })
  ].join('\n'));
  const res = runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: transcript }, exactCfg);
  assert.equal(res.decision, 'continue');

  // Combining --run and --pre-tool (even behind value flags) must fail closed with exit code 2,
  // and missing --model value or -- before --run must not silently bypass.
  for (const args of [
    ['--run', '--pre-tool'],
    ['--run', '--task', '--pre-tool'],
    ['--run', '--model', '--pre-tool', '--model', 'gemini-4-neon-high'],
    ['--run', '--model', 'gemini-4-neon-high', '--task', '--model', 'flash'],
    ['--run', '--model']
  ]) {
    const cliRes = spawnSync(process.execPath, [HOOK, ...args], {
      input: JSON.stringify({ toolCall: { name: 'read_file', args: {} } }),
      encoding: 'utf8',
      env: { ...process.env, REVIEW_GATE_CONFIG: exactCfg }
    });
    assert.equal(cliRes.status, 2, args.join(' '));
  }
  // --task cannot swallow '--': arguments after '--' never enable --dry-run or override flags at runtime either.
  const dryTaskDry = spawnSync(process.execPath, [HOOK, '--run', '--task', '--dry-run', '--cwd', dir], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: exactCfg })
  });
  assert.equal(dryTaskDry.status, 0, dryTaskDry.stderr);
  assert.equal(JSON.parse(dryTaskDry.stdout).model, 'gemini-4-neon-high');
  assert.equal(JSON.parse(dryTaskDry.stdout).hasUserRequest, false);

  const sepRes = spawnSync(process.execPath, [HOOK, '--cwd', '--', '--run'], {
    input: '{}',
    encoding: 'utf8',
    env: { ...process.env, REVIEW_GATE_CONFIG: exactCfg }
  });
  assert.equal(sepRes.status, 0, sepRes.stderr);
  assert.deepEqual(JSON.parse(sepRes.stdout), {});
});

test('antigravity review-gate --run streams tool/thinking/heartbeat to stderr cleanly and raises context budgets', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  const modDir = path.join(repoDir, 'src', 'focus');
  fs.mkdirSync(modDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(modDir, 'target.js'), 'export const target = 1;\n');
  execFileSync('git', ['add', 'src/focus/target.js'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(modDir, 'target.js'), 'export const target = 2;\n');
  fs.writeFileSync(path.join(modDir, 'sibling.js'), 'export const sibling = 1;\n');
  for (let i = 1; i <= 15; i++) {
    fs.writeFileSync(path.join(repoDir, `u-${String(i).padStart(2, '0')}.js`), `export const u${i} = ${i};\n`);
  }

  const cfgPath = path.join(dir, 'cfg.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, model: 'gemini-4-neon-xhigh' }));
  const longReq = 'Yeu cau goc chi tiet '.repeat(400); // ~8000 chars (above old 4KB cap, under 16KB cap)
  const dryRes = spawnSync(process.execPath, [HOOK, '--run', '--dry-run', '--cwd', repoDir, '--files', 'src/focus/target.js', '--task', longReq], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfgPath })
  });
  assert.equal(dryRes.status, 0, dryRes.stderr);
  const dryOut = JSON.parse(dryRes.stdout);
  assert.ok(dryOut.prompt.includes(longReq.slice(0, 7500)), '16KB user request budget must preserve 8KB request without truncation');
  assert.ok(!dryOut.prompt.includes('[user request truncated]'));
  const siblingIdx = dryOut.prompt.indexOf('src/focus/sibling.js');
  assert.ok(siblingIdx !== -1);

  const wholeRepoDry = spawnSync(process.execPath, [HOOK, '--run', '--dry-run', '--cwd', repoDir], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfgPath })
  });
  assert.equal(wholeRepoDry.status, 0, wholeRepoDry.stderr);
  const wholePrompt = JSON.parse(wholeRepoDry.stdout).prompt;
  assert.ok(wholePrompt.includes('=== NEW FILE (untracked): u-15.js ==='), 'Raised untracked cap (50) must include >10 untracked files inline');

  const shimDir = path.join(dir, 'shim');
  fs.mkdirSync(shimDir, { recursive: true });
  const mockScript = path.join(shimDir, 'mock-hb.mjs');
  fs.writeFileSync(mockScript, [
    'console.log(JSON.stringify({ event: "init", init: { model: "gemini-4-neon-xhigh" } }));',
    'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 0, state: "DONE", step_type: "user_input" } }));',
    'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "thinking", text_delta: "Analyzing diff hunks and dependencies carefully" } }));',
    'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: "src/focus/target.js" } } } }));',
    'setTimeout(() => {',
    '  console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "OK — no issues", duration_seconds: 0.2, usage: { thinking_tokens: 42, output_tokens: 5 } } }));',
    '  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "OK — no issues", usage: { thinking_tokens: 42, output_tokens: 5 } } }));',
    '}, 260);'
  ].join('\n'));
  const shimBin = path.join(shimDir, process.platform === 'win32' ? 'mock-agy.cmd' : 'mock-agy.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(shimBin, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  } else {
    fs.writeFileSync(shimBin, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`);
    fs.chmodSync(shimBin, 0o755);
  }

  const liveRes = spawnSync(process.execPath, [HOOK, '--run', '--cwd', repoDir, '--files', 'src/focus/target.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfgPath, REVIEW_GATE_AGY_BIN: shimBin, REVIEW_GATE_HEARTBEAT_MS: '80' })
  });
  assert.equal(liveRes.status, 0, liveRes.stderr);
  assert.equal(liveRes.stdout.trim(), 'OK — no issues');
  assert.ok(liveRes.stderr.includes('[Review Gate] Starting read-only review'));
  assert.ok(liveRes.stderr.includes('Connected (model: gemini-4-neon-xhigh)'));
  assert.ok(liveRes.stderr.includes('Prompt submitted — model is analyzing...'));
  assert.ok(liveRes.stderr.includes('Thinking: Analyzing diff hunks'));
  assert.ok(liveRes.stderr.includes('read_file src/focus/target.js'));
  assert.ok(liveRes.stderr.includes('Still reviewing'));
  assert.ok(liveRes.stderr.includes('Done (reads: 1, thinking: 42 tok, output: 5 tok)'));

  const quietRes = spawnSync(process.execPath, [HOOK, '--run', '--cwd', repoDir, '--files', 'src/focus/target.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfgPath, REVIEW_GATE_AGY_BIN: shimBin, REVIEW_GATE_HEARTBEAT_MS: '80', REVIEW_GATE_QUIET: '1' })
  });
  assert.equal(quietRes.status, 0, quietRes.stderr);
  assert.equal(quietRes.stdout.trim(), 'OK — no issues');
  assert.equal(quietRes.stderr.trim(), '');
});

test('claude review-gate --pre-tool and --run enforce read-only lock, stream telemetry, and support exact models', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 1;\n');
  const cfg = path.join(dir, 'claude-rg.json');
  fs.writeFileSync(cfg, JSON.stringify({ enabled: true, model: 'claude-opus-5-5' }));

  for (const normalTool of ['Edit', 'Bash']) {
    const preNormal = spawnSync(process.execPath, [CLAUDE_HOOK, '--pre-tool'], {
      input: JSON.stringify({ tool_name: normalTool, tool_input: {} }),
      encoding: 'utf8',
      env: (() => { const e = { ...process.env }; delete e.REVIEW_GATE_READONLY; return e; })()
    });
    assert.equal(preNormal.status, 0, normalTool);
    assert.equal(preNormal.stdout, '', normalTool);
  }

  const preAllow = spawnSync(process.execPath, [CLAUDE_HOOK, '--pre-tool'], {
    input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'app.js' } }),
    encoding: 'utf8',
    env: { ...process.env, REVIEW_GATE_READONLY: '1' }
  });
  assert.equal(preAllow.status, 0);
  assert.equal(preAllow.stdout, '');

  for (const blockedTool of ['Edit', 'Write', 'Bash', 'PowerShell', 'Agent']) {
    const preBlock = spawnSync(process.execPath, [CLAUDE_HOOK, '--pre-tool'], {
      input: JSON.stringify({ tool_name: blockedTool, tool_input: {} }),
      encoding: 'utf8',
      env: { ...process.env, REVIEW_GATE_READONLY: '1' }
    });
    assert.equal(preBlock.status, 2, blockedTool);
    assert.equal(JSON.parse(preBlock.stdout).decision, 'block', blockedTool);
  }

  const dryRes = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--dry-run', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg })
  });
  assert.equal(dryRes.status, 0, dryRes.stderr);
  const dryOut = JSON.parse(dryRes.stdout);
  assert.equal(dryOut.model, 'claude-opus-5-5');
  assert.equal(dryOut.timeoutSec, 1800);
  assert.ok(dryOut.prompt.includes('STRICT READ-ONLY MODE'));

  const mockScript = path.join(dir, 'mock-claude.mjs');
  fs.writeFileSync(mockScript, [
    'import fs from "node:fs";',
    'const prompt = fs.readFileSync(0, "utf8");',
    'if (!prompt.includes("export const x = 1;") || process.env.REVIEW_GATE_READONLY !== "1") process.exit(9);',
    'if (!process.argv.includes("--permission-mode") || !process.argv.includes("plan")) process.exit(8);',
    'console.log(JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5-5" }));',
    'console.log(JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5-5" }));',
    'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "Checking Claude readonly path" }, { type: "tool_use", name: "Read", input: { file_path: "app.js" } }] } }));',
    'setTimeout(() => {',
    '  console.log(JSON.stringify({ type: "result", is_error: false, result: "OK — no issues", usage: { output_tokens: 4 } }));',
    '}, 220);'
  ].join('\n'));
  const shim = path.join(dir, process.platform === 'win32' ? 'mock-claude.cmd' : 'mock-claude.sh');
  if (process.platform === 'win32') fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  else { fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`); fs.chmodSync(shim, 0o755); }

  const liveRes = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, REVIEW_GATE_CLAUDE_BIN: shim, REVIEW_GATE_HEARTBEAT_MS: '70' })
  });
  assert.equal(liveRes.status, 0, liveRes.stderr);
  assert.equal(liveRes.stdout.trim(), 'OK — no issues');
  assert.ok(liveRes.stderr.includes('Starting Claude read-only review'));
  assert.ok(liveRes.stderr.includes('Connected (model: claude-opus-5-5) — model is analyzing...'));
  assert.equal((liveRes.stderr.match(/Connected \(model: claude-opus-5-5\) — model is analyzing\.\.\./g) || []).length, 1);
  assert.ok(liveRes.stderr.includes('Thinking: Checking Claude readonly path'));
  assert.ok(liveRes.stderr.includes('Read app.js'));
  assert.ok(liveRes.stderr.includes('Still reviewing'));
});

test('codex review-gate --pre-tool and --run enforce read-only sandbox and stream JSONL telemetry', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'codex-app.js'), 'export const c = 1;\n');
  const cfg = path.join(dir, 'codex-rg.json');
  fs.writeFileSync(cfg, JSON.stringify({ enabled: true, model: 'codex-5' }));

  const preNormal = spawnSync(process.execPath, [CODEX_HOOK, '--pre-tool'], {
    input: JSON.stringify({ tool_name: 'apply_patch' }),
    encoding: 'utf8',
    env: (() => { const e = { ...process.env }; delete e.REVIEW_GATE_READONLY; return e; })()
  });
  assert.equal(preNormal.status, 0);
  assert.equal(preNormal.stdout, '');

  const preAllow = spawnSync(process.execPath, [CODEX_HOOK, '--pre-tool'], {
    input: JSON.stringify({ tool_name: 'read_file' }),
    encoding: 'utf8',
    env: { ...process.env, REVIEW_GATE_READONLY: '1' }
  });
  assert.equal(preAllow.status, 0);
  assert.equal(preAllow.stdout, '');
  const preBlock = spawnSync(process.execPath, [CODEX_HOOK, '--pre-tool'], {
    input: JSON.stringify({ tool_name: 'apply_patch' }),
    encoding: 'utf8',
    env: { ...process.env, REVIEW_GATE_READONLY: '1' }
  });
  assert.equal(preBlock.status, 2);
  assert.equal(JSON.parse(preBlock.stdout).decision, 'block');

  const mockScript = path.join(dir, 'mock-codex.mjs');
  fs.writeFileSync(mockScript, [
    'import fs from "node:fs";',
    'const prompt = fs.readFileSync(0, "utf8");',
    'if (!prompt.includes("export const c = 1;") || !process.argv.includes("--sandbox") || !process.argv.includes("read-only")) process.exit(9);',
    'console.log(JSON.stringify({ type: "turn.started" }));',
    'console.log(JSON.stringify({ type: "turn.started" }));',
    'console.log(JSON.stringify({ type: "item.started", item: { id: "1", type: "reasoning", text: "Tracing callers in codex-app.js" } }));',
    'console.log(JSON.stringify({ type: "item.completed", item: { id: "1", type: "reasoning", text: "Tracing callers in codex-app.js" } }));',
    'setTimeout(() => {',
    '  console.log(JSON.stringify({ type: "item.completed", item: { id: "2", type: "agent_message", text: "OK — no issues" } }));',
    '  console.log(JSON.stringify({ type: "turn.completed" }));',
    '}, 220);'
  ].join('\n'));
  const shim = path.join(dir, process.platform === 'win32' ? 'mock-codex.cmd' : 'mock-codex.sh');
  if (process.platform === 'win32') fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  else { fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`); fs.chmodSync(shim, 0o755); }

  const liveRes = spawnSync(process.execPath, [CODEX_HOOK, '--run', '--cwd', repoDir, '--files', 'codex-app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, REVIEW_GATE_CODEX_BIN: shim, REVIEW_GATE_HEARTBEAT_MS: '70' })
  });
  assert.equal(liveRes.status, 0, liveRes.stderr);
  assert.equal(liveRes.stdout.trim(), 'OK — no issues');
  assert.ok(liveRes.stderr.includes('Starting Codex read-only review'));
  assert.ok(liveRes.stderr.includes('Turn started — model is analyzing...'));
  assert.equal((liveRes.stderr.match(/Turn started — model is analyzing\.\.\./g) || []).length, 1);
  assert.ok(liveRes.stderr.includes('Thinking: Tracing callers in codex-app.js'));
  assert.ok(liveRes.stderr.includes('Still reviewing'));
});

test('opencode plugin enforces runtime read-only permission lock and review-gate-run streams progress', async () => {
  const dir = makeTempDir();
  const pluginPkgDir = path.join(dir, 'node_modules', '@opencode', 'plugin');
  fs.mkdirSync(pluginPkgDir, { recursive: true });
  fs.writeFileSync(path.join(pluginPkgDir, 'package.json'), JSON.stringify({ name: '@opencode/plugin', type: 'module', main: 'index.js' }));
  fs.writeFileSync(path.join(pluginPkgDir, 'index.js'), 'export const Plugin = { define(p) { return p; } };');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
  const pluginCopy = copyOpenCodePlugin(path.join(dir, 'review-gate.js'));
  const cfgPath = path.join(dir, 'review-gate.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, model: 'custom/claude-opus-5' }));

  const prevCfg = process.env.OPENCODE_REVIEW_GATE_CONFIG;
  const prevPktDir = process.env.REVIEW_GATE_PACKET_DIR;
  const prevSkip = process.env.REVIEW_GATE_SKIP;
  const prevReadonly = process.env.REVIEW_GATE_READONLY;
  process.env.OPENCODE_REVIEW_GATE_CONFIG = cfgPath;
  process.env.REVIEW_GATE_PACKET_DIR = path.join(dir, 'oc-packets');
  delete process.env.REVIEW_GATE_SKIP;
  delete process.env.REVIEW_GATE_READONLY;
  try {
    const mod = await import(`${pathToFileURL(pluginCopy).href}?t=${Date.now()}`);
    const permHooks = {};
    const toolHooks = {};
    await mod.default.setup({
      permission: { hook: (name, fn) => { permHooks[name] = fn; } },
      tool: { hook: (name, fn) => { toolHooks[name] = fn; } },
      session: { hook: () => {}, synthetic: async () => {} }
    });

    const deniedPerm = { agent: 'advisor-readonly', action: 'shell', resources: ['git status'], effect: 'ask' };
    permHooks.evaluate(deniedPerm);
    assert.equal(deniedPerm.effect, 'deny');
    assert.ok(deniedPerm.message.includes('CHỈ ĐỌC'));

    const allowedPerm = { agent: 'advisor-readonly', action: 'read', resources: ['src/app.js'], effect: 'allow' };
    permHooks.evaluate(allowedPerm);
    assert.equal(allowedPerm.effect, 'allow');

    const normalPerm = { agent: 'build', action: 'shell', resources: ['npm test'], effect: 'ask' };
    permHooks.evaluate(normalPerm);
    assert.equal(normalPerm.effect, 'ask');

    assert.throws(() => toolHooks['execute.before']({ agent: 'advisor-readonly', tool: 'edit' }), /CHỈ ĐỌC/);
    assert.doesNotThrow(() => toolHooks['execute.before']({ agent: 'advisor-readonly', tool: 'read' }));
  } finally {
    if (prevCfg === undefined) delete process.env.OPENCODE_REVIEW_GATE_CONFIG;
    else process.env.OPENCODE_REVIEW_GATE_CONFIG = prevCfg;
    if (prevPktDir === undefined) delete process.env.REVIEW_GATE_PACKET_DIR;
    else process.env.REVIEW_GATE_PACKET_DIR = prevPktDir;
    if (prevSkip === undefined) delete process.env.REVIEW_GATE_SKIP;
    else process.env.REVIEW_GATE_SKIP = prevSkip;
    if (prevReadonly === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevReadonly;
  }

  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'oc.js'), 'export const oc = 1;\n');
  const mockScript = path.join(dir, 'mock-oc.mjs');
  fs.writeFileSync(mockScript, [
    'import fs from "node:fs";',
    'const prompt = fs.readFileSync(0, "utf8");',
    'if (!prompt.includes("export const oc = 1;") || process.env.REVIEW_GATE_READONLY !== "1") process.exit(9);',
    'console.log(JSON.stringify({ type: "step_start", part: { type: "step-start" } }));',
    'console.log(JSON.stringify({ type: "step_start", part: { type: "step-start" } }));',
    'console.log(JSON.stringify({ type: "reasoning", part: { type: "reasoning", text: "OpenCode inspecting dependencies" } }));',
    'console.log(JSON.stringify({ type: "tool_use", part: { type: "tool", tool: "read", state: { input: { filePath: "oc.js" } } } }));',
    'setTimeout(() => {',
    '  console.log(JSON.stringify({ type: "text", part: { type: "text", text: "OK — no issues" } }));',
    '}, 220);'
  ].join('\n'));
  const shim = path.join(dir, process.platform === 'win32' ? 'mock-oc.cmd' : 'mock-oc.sh');
  if (process.platform === 'win32') fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  else { fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`); fs.chmodSync(shim, 0o755); }

  const liveRes = spawnSync(process.execPath, [OPENCODE_RUNNER, '--run', '--cwd', repoDir, '--files', 'oc.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { OPENCODE_REVIEW_GATE_CONFIG: cfgPath, REVIEW_GATE_OPENCODE_BIN: shim, REVIEW_GATE_HEARTBEAT_MS: '70' })
  });
  assert.equal(liveRes.status, 0, liveRes.stderr);
  assert.equal(liveRes.stdout.trim(), 'OK — no issues');
  assert.ok(liveRes.stderr.includes('Starting OpenCode read-only review'));
  assert.ok(liveRes.stderr.includes('Step started — model is analyzing...'));
  assert.equal((liveRes.stderr.match(/Step started — model is analyzing\.\.\./g) || []).length, 1);
  assert.ok(liveRes.stderr.includes('Thinking: OpenCode inspecting dependencies'));
  assert.ok(liveRes.stderr.includes('read oc.js'));
  assert.ok(liveRes.stderr.includes('Still reviewing'));

  // Live HUD state file for the OpenCode TUI HUD plugin (finished run recorded as done + verdict)
  const liveFiles = fs.readdirSync(path.join(dir, 'tmp')).filter((n) => n.startsWith('opencode-review-gate-live-'));
  assert.ok(liveFiles.length >= 1, 'opencode runner must write live HUD state');
  // Hidden atomic-write temps (".opencode-review-gate-live-*.tmp") must never accumulate.
  assert.deepEqual(
    fs.readdirSync(path.join(dir, 'tmp')).filter((n) => n.endsWith('.tmp')),
    [],
    'no leftover live-state .tmp files'
  );
  const liveRuns = JSON.parse(fs.readFileSync(path.join(dir, 'tmp', liveFiles[0]), 'utf8')).runs;
  const liveEntry = Object.values(liveRuns).find((entry) => entry && entry.status === 'done');
  assert.ok(liveEntry, 'live run must finish with status done');
  assert.equal(liveEntry.verdict, 'OK — no issues');
  assert.equal(liveEntry.model, 'custom/claude-opus-5');
  assert.ok(liveEntry.finishedAt >= liveEntry.startedAt);
});

test('omp review-gate extension enforces read-only lock and requires advisor-readonly review after edits', async () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, 'omp-rg.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, model: 'custom/claude-opus-5:high' }));
  const prevCfg = process.env.OMP_REVIEW_GATE_CONFIG;
  const prevSkip = process.env.REVIEW_GATE_SKIP;
  const prevReadonly = process.env.REVIEW_GATE_READONLY;
  delete process.env.REVIEW_GATE_SKIP;
  delete process.env.REVIEW_GATE_READONLY;
  process.env.OMP_REVIEW_GATE_CONFIG = cfgPath;
  try {
    const { default: register } = await import(`${pathToFileURL(OMP_HOOK).href}?t=${Date.now()}`);
    const handlers = {};
    const followUps = [];
    register({
      on: (ev, fn) => { handlers[ev] = fn; },
      sendUserMessage: (content, opts) => { followUps.push({ content, opts }); }
    });

    // Runtime read-only lock for advisor-readonly agent
    const blockedBash = handlers.tool_call({ toolName: 'bash', input: { command: 'echo hi' } }, { agent: { name: 'advisor-readonly' } });
    assert.equal(blockedBash?.block, true);
    assert.ok(blockedBash.reason.includes('CHỈ ĐỌC'));
    assert.equal(handlers.tool_call({ toolName: 'read', input: { path: 'a.js' } }, { agent: { name: 'advisor-readonly' } }), undefined);

    // Dirty edit triggers followUp on agent_end
    handlers.tool_call({ toolName: 'edit', input: { path: 'src/app.js' } }, { agent: { name: 'default' } });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 1);
    assert.equal(followUps[0].opts.deliverAs, 'followUp');
    assert.ok(followUps[0].content.includes('advisor-readonly'));
    assert.ok(followUps[0].content.includes('custom/claude-opus-5:high'));

    // Reset + clear via read-only task ONLY when matching model and tool_result succeeds
    handlers.tool_call({ toolName: 'edit', input: { path: 'src/b.js' } }, { agent: { name: 'default' } });
    // Each mismatched/omitted/failed case individually leaves session dirty and triggers followUp
    handlers.tool_call({ toolCallId: 'tc-scout', toolName: 'task', input: { agent: 'scout', model: 'custom/claude-opus-5:high' } }, { agent: { name: 'default' } });
    handlers.tool_result({ toolCallId: 'tc-scout', toolName: 'task', isError: false });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 2);

    handlers.tool_call({ toolName: 'edit', input: { path: 'src/b2.js' } }, { agent: { name: 'default' } });
    handlers.tool_call({ toolCallId: 'tc-no-model', toolName: 'task', input: { agent: 'advisor-readonly' } }, { agent: { name: 'default' } });
    handlers.tool_result({ toolCallId: 'tc-no-model', toolName: 'task', isError: false });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 3);

    handlers.tool_call({ toolName: 'edit', input: { path: 'src/b3.js' } }, { agent: { name: 'default' } });
    handlers.tool_call({ toolCallId: 'tc-fail', toolName: 'task', input: { agent: 'advisor-readonly', model: 'custom/claude-opus-5:high' } }, { agent: { name: 'default' } });
    handlers.tool_result({ toolCallId: 'tc-fail', toolName: 'task', isError: true });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 4);

    // Matching model + successful tool_result clears dirty state
    handlers.tool_call({ toolName: 'edit', input: { path: 'src/b4.js' } }, { agent: { name: 'default' } });
    handlers.tool_call({ toolCallId: 'tc-ok', toolName: 'task', input: { agent: 'advisor-readonly', model: 'custom/claude-opus-5:high' } }, { agent: { name: 'default' } });
    handlers.tool_result({ toolCallId: 'tc-ok', toolName: 'task', isError: false });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 4);

    // Unfinished task (no tool_result) or lsp under advisor-readonly must block/require review
    const blockedLsp = handlers.tool_call({ toolName: 'lsp', input: { action: 'hover' } }, { agent: { name: 'advisor-readonly' } });
    assert.equal(blockedLsp?.block, true);
    handlers.tool_call({ toolName: 'edit', input: { path: 'src/c.js' } }, { agent: { name: 'default' } });
    handlers.tool_call({ toolCallId: 'tc-pending', toolName: 'task', input: { agent: 'advisor-readonly', model: 'custom/claude-opus-5:high' } }, { agent: { name: 'default' } });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 5);

    // Edit interleaved after task tool_call prevents stale tool_result from clearing the newer edit
    handlers.tool_call({ toolName: 'edit', input: { path: 'src/d.js' } }, { agent: { name: 'default' } });
    handlers.tool_call({ toolCallId: 'tc-stale', toolName: 'task', input: { agent: 'advisor-readonly', model: 'custom/claude-opus-5:high' } }, { agent: { name: 'default' } });
    handlers.tool_call({ toolName: 'edit', input: { path: 'src/e.js' } }, { agent: { name: 'default' } });
    handlers.tool_result({ toolCallId: 'tc-stale', toolName: 'task', isError: false });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 6);

    // Doc-only edit in a clean session skips review
    handlers.session_start();
    handlers.tool_call({ toolName: 'edit', input: { path: 'README.md' } }, { agent: { name: 'default' } });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 6);
  } finally {
    if (prevCfg === undefined) delete process.env.OMP_REVIEW_GATE_CONFIG;
    else process.env.OMP_REVIEW_GATE_CONFIG = prevCfg;
    if (prevSkip !== undefined) process.env.REVIEW_GATE_SKIP = prevSkip;
    else delete process.env.REVIEW_GATE_SKIP;
    if (prevReadonly !== undefined) process.env.REVIEW_GATE_READONLY = prevReadonly;
    else delete process.env.REVIEW_GATE_READONLY;
  }
});

test('omp review-gate routes explicit ACP/Orca backends through the CLI runner and tracks CLI review results', async () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, 'omp-rg-cli.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, models: ['inherit'], backends: ['acp', 'cli'] }));
  const prevCfg = process.env.OMP_REVIEW_GATE_CONFIG;
  const prevPkt = process.env.REVIEW_GATE_PACKET_DIR;
  process.env.OMP_REVIEW_GATE_CONFIG = cfgPath;
  process.env.REVIEW_GATE_PACKET_DIR = path.join(dir, 'packets');
  try {
    const { default: register } = await import(`${pathToFileURL(OMP_HOOK).href}?t=${Date.now()}`);
    const handlers = {};
    const followUps = [];
    register({
      on: (ev, fn) => { handlers[ev] = fn; },
      sendUserMessage: (content, opts) => { followUps.push({ content, opts }); }
    });

    handlers.tool_call({ toolName: 'edit', input: { path: 'src/app.js' } }, { agent: { name: 'default' } });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 1);
    assert.ok(followUps[0].content.includes('review-gate-run.mjs'), followUps[0].content);
    assert.ok(followUps[0].content.includes('--run'));

    // Dry-run must not count as a completed CLI review.
    handlers.tool_call({ toolCallId: 'cli-dry', toolName: 'bash', input: { command: 'node "C:/x/review-gate-run.mjs" --run --dry-run' } }, { agent: { name: 'default' } });
    handlers.tool_result({ toolCallId: 'cli-dry', toolName: 'bash', status: 'completed', content: [{ type: 'text', text: 'OK — no issues' }] });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 1);

    // A real CLI review run clears the dirty state after a successful result.
    handlers.tool_call({ toolCallId: 'cli-ok', toolName: 'bash', input: { command: 'node "C:/x/review-gate-run.mjs" --run --packet "C:/tmp/p.json"' } }, { agent: { name: 'default' } });
    handlers.tool_result({ toolCallId: 'cli-ok', toolName: 'bash', status: 'completed', content: [{ type: 'text', text: 'OK — no issues' }] });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 1);

    // Next edit must still trigger a fresh review reminder.
    handlers.tool_call({ toolName: 'edit', input: { path: 'src/app2.js' } }, { agent: { name: 'default' } });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 2);
  } finally {
    if (prevCfg === undefined) delete process.env.OMP_REVIEW_GATE_CONFIG;
    else process.env.OMP_REVIEW_GATE_CONFIG = prevCfg;
    if (prevPkt === undefined) delete process.env.REVIEW_GATE_PACKET_DIR;
    else process.env.REVIEW_GATE_PACKET_DIR = prevPkt;
  }
});

test('omp review-gate routes inherit+effort through CLI runner', async () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, 'omp-inherit-high.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, models: ['omp:inherit:high'] }));
  const prevCfg = process.env.OMP_REVIEW_GATE_CONFIG;
  const prevPkt = process.env.REVIEW_GATE_PACKET_DIR;
  process.env.OMP_REVIEW_GATE_CONFIG = cfgPath;
  process.env.REVIEW_GATE_PACKET_DIR = path.join(dir, 'packets');
  try {
    const { default: register } = await import(`${pathToFileURL(OMP_HOOK).href}?t=${Date.now()}-inherit-high`);
    const handlers = {};
    const followUps = [];
    register({
      on: (ev, fn) => { handlers[ev] = fn; },
      sendUserMessage: (content, opts) => { followUps.push({ content, opts }); }
    });
    handlers.tool_call({ toolName: 'edit', input: { path: 'src/inherit-high.js' } }, { agent: { name: 'default' } });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 1);
    assert.ok(followUps[0].content.includes('review-gate-run.mjs'), followUps[0].content);
    assert.ok(followUps[0].content.includes('--run'), followUps[0].content);
  } finally {
    if (prevCfg === undefined) delete process.env.OMP_REVIEW_GATE_CONFIG;
    else process.env.OMP_REVIEW_GATE_CONFIG = prevCfg;
    if (prevPkt === undefined) delete process.env.REVIEW_GATE_PACKET_DIR;
    else process.env.REVIEW_GATE_PACKET_DIR = prevPkt;
  }
});

test('omp review-gate CLI verification accepts prefixed canonical model config', async () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, 'omp-prefixed.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, models: ['omp:custom/claude-opus-5:high'], backends: ['cli'] }));
  const prevCfg = process.env.OMP_REVIEW_GATE_CONFIG;
  const prevPkt = process.env.REVIEW_GATE_PACKET_DIR;
  process.env.OMP_REVIEW_GATE_CONFIG = cfgPath;
  process.env.REVIEW_GATE_PACKET_DIR = path.join(dir, 'packets');
  try {
    const { default: register } = await import(`${pathToFileURL(OMP_HOOK).href}?t=${Date.now()}-prefixed`);
    const handlers = {};
    const followUps = [];
    register({
      on: (ev, fn) => { handlers[ev] = fn; },
      sendUserMessage: (content, opts) => { followUps.push({ content, opts }); }
    });
    handlers.tool_call({ toolName: 'edit', input: { path: 'src/prefixed.js' } }, { agent: { name: 'default' } });
    handlers.tool_call({ toolCallId: 'cli-pre-ok', toolName: 'bash', input: { command: 'node "C:/x/review-gate-run.mjs" --run --model custom/claude-opus-5:high' } }, { agent: { name: 'default' } });
    handlers.tool_result({ toolCallId: 'cli-pre-ok', toolName: 'bash', status: 'completed', content: [{ type: 'text', text: 'OK — no issues' }] });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 0);

    handlers.tool_call({ toolName: 'edit', input: { path: 'src/prefixed-bad.js' } }, { agent: { name: 'default' } });
    handlers.tool_call({ toolCallId: 'cli-pre-bad', toolName: 'bash', input: { command: 'node "C:/x/review-gate-run.mjs" --run --model other/model:high' } }, { agent: { name: 'default' } });
    handlers.tool_result({ toolCallId: 'cli-pre-bad', toolName: 'bash', status: 'completed', content: [{ type: 'text', text: 'OK — no issues' }] });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 1);
  } finally {
    if (prevCfg === undefined) delete process.env.OMP_REVIEW_GATE_CONFIG;
    else process.env.OMP_REVIEW_GATE_CONFIG = prevCfg;
    if (prevPkt === undefined) delete process.env.REVIEW_GATE_PACKET_DIR;
    else process.env.REVIEW_GATE_PACKET_DIR = prevPkt;
  }
});
test('omp review-gate runner dry-run emits read-only prompt and CLI fallback parses OMP JSON stream', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'a.js'), 'export const value = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['add', 'a.js'], { cwd: repoDir });
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-qm', 'init'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'a.js'), 'export const value = 2;\n');

  const cfgCli = path.join(dir, 'omp-rg-run.json');
  fs.writeFileSync(cfgCli, JSON.stringify({ enabled: true, models: ['inherit'], backends: ['acp', 'cli'] }));
  const dryRes = spawnSync(process.execPath, [OMP_RUNNER, '--run', '--dry-run', '--cwd', repoDir, '--files', 'a.js', '--task', 'Smoke test'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { OMP_REVIEW_GATE_CONFIG: cfgCli })
  });
  assert.equal(dryRes.status, 0, dryRes.stderr);
  const dryOut = JSON.parse(dryRes.stdout);
  assert.equal(dryOut.model, 'inherit');
  assert.deepEqual(dryOut.backends, ['acp', 'cli']);
  assert.equal(dryOut.readOnly, true);
  assert.ok(dryOut.prompt.includes('STRICT READ-ONLY MODE'));
  assert.ok(dryOut.prompt.includes('export const value = 2;'));
  assert.ok(dryOut.prompt.includes('Smoke test'));

  const cfgOnlyCli = path.join(dir, 'omp-rg-cli-only.json');
  fs.writeFileSync(cfgOnlyCli, JSON.stringify({ enabled: true, models: ['inherit'], backends: ['cli'] }));
  const mockScript = path.join(dir, 'mock-omp.mjs');
  fs.writeFileSync(mockScript, [
    'import fs from "node:fs";',
    'const prompt = fs.readFileSync(0, "utf8");',
    'if (!prompt.includes("export const value = 2;") || !prompt.includes("STRICT READ-ONLY MODE")) process.exit(9);',
    'console.log(JSON.stringify({ type: "session", id: "sess-omp-1" }));',
    'console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Reviewing the diff" } }));',
    'console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "OK — no issues" } }));',
    'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK — no issues" }] } }));',
    'console.log(JSON.stringify({ type: "agent_end", messages: [] }));'
  ].join('\n'));
  const shim = path.join(dir, process.platform === 'win32' ? 'mock-omp.cmd' : 'mock-omp.sh');
  if (process.platform === 'win32') fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  else { fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`); fs.chmodSync(shim, 0o755); }
  const runRes = spawnSync(process.execPath, [OMP_RUNNER, '--run', '--cwd', repoDir, '--files', 'a.js', '--task', 'Smoke test'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { OMP_REVIEW_GATE_CONFIG: cfgOnlyCli, REVIEW_GATE_OMP_BIN: shim, REVIEW_GATE_HEARTBEAT_MS: '0' })
  });
  assert.equal(runRes.status, 0, runRes.stderr);
  assert.equal(runRes.stdout.trim(), 'OK — no issues');
  assert.ok(runRes.stderr.includes('Starting OMP read-only review'));
  assert.ok(runRes.stderr.includes('Thinking: Reviewing the diff'));
});
test('omp review-gate re-prompts after a failed CLI review and stops after retry budget', async () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, 'omp-rg-cli-retry.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, models: ['inherit'], backends: ['acp', 'cli'] }));
  const prevCfg = process.env.OMP_REVIEW_GATE_CONFIG;
  const prevPkt = process.env.REVIEW_GATE_PACKET_DIR;
  process.env.OMP_REVIEW_GATE_CONFIG = cfgPath;
  process.env.REVIEW_GATE_PACKET_DIR = path.join(dir, 'packets');
  try {
    const { default: register } = await import(`${pathToFileURL(OMP_HOOK).href}?t=${Date.now()}`);
    const handlers = {};
    const followUps = [];
    register({
      on: (ev, fn) => { handlers[ev] = fn; },
      sendUserMessage: (content, opts) => { followUps.push({ content, opts }); }
    });

    handlers.tool_call({ toolName: 'edit', input: { path: 'src/app.js' } }, { agent: { name: 'default' } });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 1);

    // Failed CLI review must reset blockedOnce so the next agent_end re-prompts.
    handlers.tool_call({ toolCallId: 'cli-fail-1', toolName: 'bash', input: { command: 'node "C:/x/review-gate-run.mjs" --run --packet "C:/tmp/p.json"' } }, { agent: { name: 'default' } });
    handlers.tool_result({ toolCallId: 'cli-fail-1', toolName: 'bash', status: 'error', exitCode: 1, content: [{ type: 'text', text: '[Review Gate] Reviewer failed' }] });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 2, 'failed CLI review must trigger a retry reminder');

    // Retry budget is max(1, models.length - 1): the next failed run stays silent.
    handlers.tool_call({ toolCallId: 'cli-fail-2', toolName: 'bash', input: { command: 'node "C:/x/review-gate-run.mjs" --run --packet "C:/tmp/p.json"' } }, { agent: { name: 'default' } });
    handlers.tool_result({ toolCallId: 'cli-fail-2', toolName: 'bash', status: 'error', exitCode: 1, content: [{ type: 'text', text: '[Review Gate] Reviewer failed again' }] });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 2, 'retry budget must prevent an endless reminder loop');
  } finally {
    if (prevCfg === undefined) delete process.env.OMP_REVIEW_GATE_CONFIG;
    else process.env.OMP_REVIEW_GATE_CONFIG = prevCfg;
    if (prevPkt === undefined) delete process.env.REVIEW_GATE_PACKET_DIR;
    else process.env.REVIEW_GATE_PACKET_DIR = prevPkt;
  }
});

test('omp runner plans and executes sharded CLI reviews with fail-closed synthesis', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  for (const name of ['a.js', 'b.js', 'c.js']) fs.writeFileSync(path.join(repoDir, 'src', name), `export const ${name[0]} = 1;\n`);
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-qm', 'init'], { cwd: repoDir });
  for (const name of ['a.js', 'b.js', 'c.js']) fs.writeFileSync(path.join(repoDir, 'src', name), `export const ${name[0]} = 2;\n`);

  const shardCfg = path.join(dir, 'omp-shard.json');
  fs.writeFileSync(shardCfg, JSON.stringify({
    enabled: true,
    models: ['inherit'],
    backends: ['cli'],
    parallel: { enabled: true, mode: 'auto', maxWorkers: 3, minFiles: 3, minBytes: 25_000, synthesis: true }
  }));
  const dryRes = spawnSync(process.execPath, [OMP_RUNNER, '--run', '--dry-run', '--no-cache', '--cwd', repoDir, '--files', 'src/a.js', 'src/b.js', 'src/c.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { OMP_REVIEW_GATE_CONFIG: shardCfg })
  });
  assert.equal(dryRes.status, 0, dryRes.stderr);
  const dryOut = JSON.parse(dryRes.stdout);
  assert.equal(dryOut.accel.sharded, true);
  assert.equal(dryOut.accel.strategy, 'shard');
  assert.equal(dryOut.accel.shardCount, 3);
  assert.equal(dryOut.accel.synthesis, true);

  const offCfg = path.join(dir, 'omp-shard-off.json');
  fs.writeFileSync(offCfg, JSON.stringify({
    enabled: true,
    models: ['inherit'],
    backends: ['cli'],
    parallel: { enabled: false, mode: 'auto', maxWorkers: 3, minFiles: 3, minBytes: 25_000, synthesis: true }
  }));
  const offRes = spawnSync(process.execPath, [OMP_RUNNER, '--run', '--dry-run', '--no-cache', '--cwd', repoDir, '--files', 'src/a.js', 'src/b.js', 'src/c.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { OMP_REVIEW_GATE_CONFIG: offCfg })
  });
  assert.equal(offRes.status, 0, offRes.stderr);
  const offOut = JSON.parse(offRes.stdout);
  assert.equal(offOut.accel.sharded, false);
  assert.equal(offOut.accel.strategy, 'single');

  const callsLog = path.join(dir, 'omp-shard-calls.jsonl');
  const mockScript = path.join(dir, 'mock-omp-shard.mjs');
  fs.writeFileSync(mockScript, [
    'import fs from "node:fs";',
    'const prompt = fs.readFileSync(0, "utf8");',
    'const shard = prompt.match(/\\[Shard (shard-\\d+):/);',
    'const synth = /Independent Reviewer \\(Cross-Cutting Synthesis Pass\\):/.test(prompt);',
    'fs.appendFileSync(process.env.CALLS_LOG, JSON.stringify({ shard: shard ? shard[1] : null, synth }) + "\\n");',
    'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK — no issues" }] } }));'
  ].join('\n'));
  const shim = path.join(dir, process.platform === 'win32' ? 'mock-omp-shard.cmd' : 'mock-omp-shard.sh');
  if (process.platform === 'win32') fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  else { fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`); fs.chmodSync(shim, 0o755); }

  fs.writeFileSync(callsLog, '');
  const runRes = spawnSync(process.execPath, [OMP_RUNNER, '--run', '--no-cache', '--cwd', repoDir, '--files', 'src/a.js', 'src/b.js', 'src/c.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, {
      OMP_REVIEW_GATE_CONFIG: shardCfg,
      REVIEW_GATE_OMP_BIN: shim,
      REVIEW_GATE_HEARTBEAT_MS: '0',
      CALLS_LOG: callsLog
    })
  });
  assert.equal(runRes.status, 0, runRes.stderr);
  assert.equal(runRes.stdout.trim(), 'OK — no issues');
  assert.match(runRes.stderr, /Parallel review \(shard, 3 workers, concurrency=3\)/, runRes.stderr);
  const calls = fs.readFileSync(callsLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(calls.length, 4, `Expected 3 shard passes + 1 synthesis pass: ${runRes.stderr}`);
  assert.deepEqual(calls.filter((c) => c.shard).map((c) => c.shard).sort(), ['shard-1', 'shard-2', 'shard-3']);
  assert.equal(calls.filter((c) => c.synth).length, 1);
  assert.ok(calls.filter((c) => c.shard).every((c) => !c.synth));
});

test('antigravity runner buffers thinking_delta chunks, deduplicates tool updates, and keeps default heartbeat on empty env', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'a.js'), 'export const a = 1;\n');
  const cfg = path.join(dir, 'agy.json');
  fs.writeFileSync(cfg, JSON.stringify({ enabled: true, model: 'gemini-4-neon-xhigh' }));

  const mockScript = path.join(dir, 'mock-agy-chunks.mjs');
  fs.writeFileSync(mockScript, [
    'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, step_type: "thinking", thinking_delta: "Inspecting " } }));',
    'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, step_type: "thinking", thinking_delta: "all callers " } }));',
    'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, step_type: "thinking", thinking_delta: "carefully." } }));',
    'console.log(JSON.stringify({ event: "step_update", step_update: { tool_call_id: "call-1", state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: "a.js" } } } }));',
    'console.log(JSON.stringify({ event: "step_update", step_update: { tool_call_id: "call-1", state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: "a.js" } } } }));',
    'console.log(JSON.stringify({ event: "step_update", step_update: { tool_call_id: "call-2", state: "DONE", step_type: "tool", tool_name: "grep_search", tool_info: { parameters: { Query: "foo" } } } }));',
    'console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "OK — no issues" } }));'
  ].join('\n'));
  const shim = path.join(dir, process.platform === 'win32' ? 'mock-chunks.cmd' : 'mock-chunks.sh');
  if (process.platform === 'win32') fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  else { fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`); fs.chmodSync(shim, 0o755); }

  const res = spawnSync(process.execPath, [HOOK, '--run', '--cwd', repoDir, '--files', 'a.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, REVIEW_GATE_AGY_BIN: shim, REVIEW_GATE_HEARTBEAT_MS: '' })
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'OK — no issues');
  assert.ok(res.stderr.includes('Thinking: Inspecting all callers carefully.'));
  assert.ok(res.stderr.includes('Done (reads: 2, thinking: 33 chars,'), res.stderr);
});

test('claude review-gate enforces strict model matching and handles partial stream errors/duplicates', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 1;\n');
  const cfg = path.join(dir, 'claude-exact.json');
  fs.writeFileSync(cfg, JSON.stringify({ enabled: true, model: 'claude-opus-5-5' }));

  const t = path.join(dir, 'strict.jsonl');
  fs.writeFileSync(t, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'app.js' } }] } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'advisor-readonly' } }] } })
  ].join('\n'));
  assert.equal(runHook({ stop_hook_active: false, transcript_path: t }, cfg, CLAUDE_HOOK).decision, 'block');

  fs.appendFileSync(t, `\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: `node "${CLAUDE_HOOK}" --run --model ""` } }] } })}`);
  assert.equal(runHook({ stop_hook_active: false, transcript_path: t }, cfg, CLAUDE_HOOK).decision, 'block');

  fs.appendFileSync(t, `\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'advisor-readonly', model: 'claude-opus-5-5' } }] } })}`);
  assert.equal(runHook({ stop_hook_active: false, transcript_path: t }, cfg, CLAUDE_HOOK).decision, 'block', 'Agent subagent must not clear review gate when exact model requires CLI');

  fs.appendFileSync(t, `\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: `node "${CLAUDE_HOOK}" --run --model claude-opus-5-5 --files app.js` } }] } })}`);
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: t }, cfg, CLAUDE_HOOK), {});

  const mockScript = path.join(dir, 'mock-claude-stream.mjs');
  fs.writeFileSync(mockScript, [
    'if (!process.argv.includes("--include-partial-messages")) process.exit(7);',
    'if (process.argv.includes("err-model")) {',
    '  console.log(JSON.stringify({ type: "result", is_error: true, result: "SECRET API FAILURE" }));',
    '  process.exit(0);',
    '}',
    'console.log(JSON.stringify({ type: "system", error: "transient notice" }));',
    'console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Tracing Claude modules " } } }));',
    'console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "with partial stream deltas." } } }));',
    'console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "OK — no issues" } } }));',
    'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "OK — no issues" }] } }));',
    'console.log(JSON.stringify({ type: "result", is_error: false, result: "" }));'
  ].join('\n'));
  const shim = path.join(dir, process.platform === 'win32' ? 'mock-cl2.cmd' : 'mock-cl2.sh');
  if (process.platform === 'win32') fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  else { fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`); fs.chmodSync(shim, 0o755); }

  const okRes = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, REVIEW_GATE_CLAUDE_BIN: shim })
  });
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.equal(okRes.stdout.trim(), 'OK — no issues');
  assert.ok(okRes.stderr.includes('Thinking: Tracing Claude modules with partial stream deltas.'));

  const errRes = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--model', 'err-model', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, REVIEW_GATE_CLAUDE_BIN: shim })
  });
  assert.equal(errRes.status, 1);
  assert.equal(errRes.stdout.trim(), '');
  assert.ok(errRes.stderr.includes('SECRET API FAILURE'));
});

test('claude review-gate splits effort suffix from model name, requires CLI over Agent, and passes --effort', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 1;\n');
  const cfg = path.join(dir, 'claude-effort.json');
  fs.writeFileSync(cfg, JSON.stringify({ enabled: true, models: ['claude-opus-5-high', 'inherit'] }));
  const transcript = path.join(dir, 'claude-effort.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix bug' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'deepseek-ai/deepseek-v4.1-flash-1214', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'app.js' } }] } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'advisor-readonly', description: 'review' } }] } })
  ].join('\n'));

  const blocked = runHook({ stop_hook_active: false, transcript_path: transcript }, cfg, CLAUDE_HOOK);
  assert.equal(blocked.decision, 'block', 'Agent subagent must not clear configured exact model + effort');
  assert.ok(blocked.reason.includes('claude-opus-5-high'));
  assert.ok(blocked.reason.includes('--run'));
  assert.ok(blocked.reason.includes('KHÔNG dùng Agent/advisor-readonly'));

  const dryRes = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--dry-run', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg })
  });
  assert.equal(dryRes.status, 0, dryRes.stderr);
  const dryOut = JSON.parse(dryRes.stdout);
  assert.equal(dryOut.model, 'claude-opus-5-high');
  assert.equal(dryOut.resolvedModel, 'claude-opus-5');
  assert.equal(dryOut.effort, 'high');

  fs.appendFileSync(transcript, `\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: `node "${CLAUDE_HOOK}" --run --files app.js` } }] } })}`);
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: transcript }, cfg, CLAUDE_HOOK), {});

  const argsLog = path.join(dir, 'claude-args.json');
  const mockScript = path.join(dir, 'mock-claude-effort.mjs');
  fs.writeFileSync(mockScript, [
    'import fs from "node:fs";',
    'fs.readFileSync(0, "utf8");',
    'const args = process.argv.slice(2);',
    'fs.writeFileSync(process.env.ARGS_LOG, JSON.stringify(args));',
    'const mi = args.indexOf("--model");',
    'const ei = args.indexOf("--effort");',
    'if (mi < 0 || args[mi + 1] !== "claude-opus-5") process.exit(7);',
    'if (ei < 0 || args[ei + 1] !== "high") process.exit(8);',
    'if (args.includes("claude-opus-5-high")) process.exit(6);',
    'console.log(JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5" }));',
    'console.log(JSON.stringify({ type: "result", is_error: false, result: "OK — no issues" }));'
  ].join('\n'));
  const shim = path.join(dir, process.platform === 'win32' ? 'mock-claude-effort.cmd' : 'mock-claude-effort.sh');
  if (process.platform === 'win32') fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  else { fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`); fs.chmodSync(shim, 0o755); }

  const runRes = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, REVIEW_GATE_CLAUDE_BIN: shim, ARGS_LOG: argsLog })
  });
  assert.equal(runRes.status, 0, runRes.stderr);
  assert.equal(runRes.stdout.trim(), 'OK — no issues');
  assert.ok(runRes.stderr.includes('Starting Claude read-only review (model: claude-opus-5-high'));
  const logged = JSON.parse(fs.readFileSync(argsLog, 'utf8'));
  assert.equal(logged[logged.indexOf('--model') + 1], 'claude-opus-5');
  assert.equal(logged[logged.indexOf('--effort') + 1], 'high');

  // Manual CLI --effort flag is parsed, validated, and accepted as CLI review evidence.
  const flagRes = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--model', 'claude-opus-5', '--effort', 'high', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, REVIEW_GATE_CLAUDE_BIN: shim, ARGS_LOG: argsLog })
  });
  assert.equal(flagRes.status, 0, flagRes.stderr);
  assert.equal(flagRes.stdout.trim(), 'OK — no issues');
  const flagDry = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--dry-run', '--model', 'claude-opus-5', '--effort', 'medium', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg })
  });
  assert.equal(flagDry.status, 0, flagDry.stderr);
  const flagDryOut = JSON.parse(flagDry.stdout);
  assert.equal(flagDryOut.model, 'claude-opus-5-medium');
  assert.equal(flagDryOut.resolvedModel, 'claude-opus-5');
  assert.equal(flagDryOut.effort, 'medium');
  const badEffort = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--effort', 'bogus', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, REVIEW_GATE_CLAUDE_BIN: shim })
  });
  assert.equal(badEffort.status, 2);
  const flagTranscript = path.join(dir, 'claude-effort-flag.jsonl');
  fs.writeFileSync(flagTranscript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix bug' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'app.js' } }] } })
  ].join('\n'));
  fs.appendFileSync(flagTranscript, `\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: `node "${CLAUDE_HOOK}" --run --model claude-opus-5 --effort high --files app.js` } }] } })}`);
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: flagTranscript }, cfg, CLAUDE_HOOK), {});

  // Effort override that differs from configured model must NOT clear the gate.
  for (const badCmd of [
    `node "${CLAUDE_HOOK}" --run --effort low --files app.js`,
    `node "${CLAUDE_HOOK}" --run --model claude-opus-5-high --effort low --files app.js`
  ]) {
    const badTr = path.join(dir, `claude-effort-bad-${badCmd.includes('--model') ? 'model' : 'flag'}.jsonl`);
    fs.writeFileSync(badTr, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix bug' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'app.js' } }] } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: badCmd } }] } })
    ].join('\n'));
    assert.equal(runHook({ stop_hook_active: false, transcript_path: badTr }, cfg, CLAUDE_HOOK).decision, 'block', badCmd);
  }

  // Cooldown of the configured exact model must not flip Stop hook to Agent mode.
  const cdDir = makeTempDir();
  const cdTr = path.join(cdDir, 'claude-cd.jsonl');
  fs.writeFileSync(cdTr, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix bug' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'app.js' } }] } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'advisor-readonly', description: 'review' } }] } })
  ].join('\n'));
  const cdCfg = path.join(cdDir, 'claude-cd-cfg.json');
  fs.writeFileSync(cdCfg, JSON.stringify({ enabled: true, models: ['claude-opus-5-high', 'inherit'] }));
  const cdFile = path.join(cdDir, 'claude-cd-cooldown.json');
  fs.writeFileSync(cdFile, JSON.stringify({ 'claude-opus-5-high': { blockedUntil: Date.now() + 600_000, reason: '429' } }));
  const cdBlocked = runHook({ stop_hook_active: false, transcript_path: cdTr }, cdCfg, CLAUDE_HOOK, { REVIEW_GATE_COOLDOWN_FILE: cdFile });
  assert.equal(cdBlocked.decision, 'block');
  assert.ok(cdBlocked.reason.includes('--run'));
  assert.ok(cdBlocked.reason.includes('KHÔNG dùng Agent/advisor-readonly'));
  fs.appendFileSync(cdTr, `\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: `node "${CLAUDE_HOOK}" --run --files app.js` } }] } })}`);
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: cdTr }, cdCfg, CLAUDE_HOOK, { REVIEW_GATE_COOLDOWN_FILE: cdFile }), {});

  // Inherit must ignore placeholder transcript models such as <synthetic> and omit --model.
  const synDir = makeTempDir();
  const synRepo = path.join(synDir, 'repo');
  fs.mkdirSync(synRepo, { recursive: true });
  fs.writeFileSync(path.join(synRepo, 'app.js'), 'export const x = 1;\n');
  const synCfg = path.join(synDir, 'claude-inherit.json');
  fs.writeFileSync(synCfg, JSON.stringify({ enabled: true, models: ['inherit'] }));
  const synTr = path.join(synDir, 'claude-synthetic.jsonl');
  fs.writeFileSync(synTr, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix bug' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'placeholder' }] } })
  ].join('\n'));
  const synMock = path.join(synDir, 'mock-claude-inherit.mjs');
  fs.writeFileSync(synMock, [
    'import fs from "node:fs";',
    'fs.readFileSync(0, "utf8");',
    'if (process.argv.includes("--model")) process.exit(5);',
    'console.log(JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5" }));',
    'console.log(JSON.stringify({ type: "result", is_error: false, result: "OK — no issues" }));'
  ].join('\n'));
  const synShim = path.join(synDir, process.platform === 'win32' ? 'mock-claude-inherit.cmd' : 'mock-claude-inherit.sh');
  if (process.platform === 'win32') fs.writeFileSync(synShim, `@echo off\r\n"${process.execPath}" "${synMock}" %*\r\n`);
  else { fs.writeFileSync(synShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${synMock}" "$@"\n`); fs.chmodSync(synShim, 0o755); }
  const synRes = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--cwd', synRepo, '--transcript', synTr, '--files', 'app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(synDir, { REVIEW_GATE_CONFIG: synCfg, REVIEW_GATE_CLAUDE_BIN: synShim, ANTHROPIC_MODEL: '', CLAUDE_MODEL: '' })
  });
  assert.equal(synRes.status, 0, synRes.stderr);
  assert.equal(synRes.stdout.trim(), 'OK — no issues');

  // Router-rewritten backend id from transcript must not be forwarded as --model on inherit.
  fs.writeFileSync(synTr, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix bug' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'deepseek-ai/deepseek-v4.1-flash-1214', content: [{ type: 'text', text: 'placeholder' }] } })
  ].join('\n'));
  const synRes2 = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--cwd', synRepo, '--transcript', synTr, '--files', 'app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(synDir, { REVIEW_GATE_CONFIG: synCfg, REVIEW_GATE_CLAUDE_BIN: synShim, ANTHROPIC_MODEL: '', CLAUDE_MODEL: '' })
  });
  assert.equal(synRes2.status, 0, synRes2.stderr);
  assert.equal(synRes2.stdout.trim(), 'OK — no issues');
});

test('codex review-gate allows read-only shell commands, blocks mutations, and passes disk-full-read-access cleanly', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'c.js'), 'export const c = 1;\n'.repeat(50));
  const cfg = path.join(dir, 'codex-exact.json');
  fs.writeFileSync(cfg, JSON.stringify({ enabled: true, model: 'gpt-5.4' }));

  const runPre = (toolName, toolInput) => spawnSync(process.execPath, [CODEX_HOOK, '--pre-tool'], {
    input: JSON.stringify({ tool_name: toolName, tool_input: toolInput }),
    encoding: 'utf8',
    env: { ...process.env, REVIEW_GATE_READONLY: '1' }
  });

  for (const [toolName, cmd] of [
    ['shell', 'rg "c =" c.js'],
    ['shell_command', 'rg "c =" c.js'],
    ['exec_command', 'sed -n "1,20p" c.js'],
    ['exec_command', 'sed -n "1,20p;21q" c.js'],
    ['bash', 'cat c.js | nl -ba | head -n 5'],
    ['bash', 'git diff HEAD -- c.js'],
    ['bash', 'git branch -a'],
    ['bash', 'git branch --sort -committerdate'],
    ['bash', 'git branch --sort=-committerdate'],
    ['bash', 'git branch --list --sort=refname "main*"'],
    ['bash', 'git branch --list "main*"'],
    ['bash', 'git tag -l "v1.*"'],
    ['bash', 'LANG=C rg "c =" c.js'],
    ['bash', 'fd . src'],
    ['bash', 'tree -L 2'],
    ['bash', 'uniq -c c.js'],
    ['bash', 'cat c.js | uniq'],
    ['bash', 'bat -n c.js'],
    ['bash', 'bat -- cache'],
    ['bash', 'git grep "export"'],
    ['bash', 'cat c.js 2>&1'],
    ['bash', 'git branch 2> /dev/null'],
    ...(process.platform === 'win32' ? [['bash', 'rg "c =" c.js 2>nul | head -n 5']] : []),
    ['bash', 'bash -lc "nl -ba c.js"'],
    ['PowerShell', 'pwsh -Command "Get-Content c.js"'],
    ['PowerShell', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -Command "Get-Content c.js"'],
    ['bash', 'sort -k 2 -rn c.js'],
    ['bash', 'sort --reverse c.js'],
    ['bash', 'sort --field-separator=: -k 1 c.js'],
    ['bash', 'git grep --extended-regexp "export"']
  ]) {
    const r = runPre(toolName, { command: cmd });
    assert.equal(r.status, 0, `${toolName}: ${cmd} should allow, got ${r.stderr}`);
    assert.equal(r.stdout, '');
  }

  for (const [toolName, input] of [
    ['apply_patch', { patch: '*** Begin Patch' }],
    ['mcp__fs__write', {}],
    ['spawn_agent', { agent_type: 'worker' }],
    ['bash', { command: 'rm -rf c.js' }],
    ['bash', { command: 'echo \\ # ; rm -rf src' }],
    ['shell', { command: 'git status \\ # ; rm -rf src' }],
    ['PowerShell', { command: 'echo ` # ; rm -rf src' }],
    ['bash', { command: 'git grep --op=sh foo' }],
    ['bash', { command: 'git branch --u' }],
    ['bash', { command: 'git branch --se=origin/main' }],
    ['bash', { command: 'git branch --e' }],
    ['bash', { command: 'git diff --ext' }],
    ['bash', { command: 'git tag -e v1' }],
    ['bash', { command: 'git tag --a v1' }],
    ['bash', { command: 'sort --fil=c.js' }],
    ['bash', { command: 'find . -\\delete' }],
    ['bash', { command: 'find . -\\exec rm -rf {} \\;' }],
    ['bash', { command: 'rg --\\pre=sh foo c.js' }],
    ['bash', { command: 'fd . -\\x rm' }],
    ['bash', { command: 'sort -\\o pwn.txt c.js' }],
    ['bash', { command: 'git diff --\\output=pwn.txt' }],
    ['bash', { command: 'git diff --\\ext-diff' }],
    ['bash', { command: 'git grep -\\O sh foo' }],
    ['bash', { command: 'git branch --\\delete main' }],
    ['bash', { command: 'git tag -\\d v1' }],
    ['bash', { command: 'bat --\\pager=sh c.js' }],
    ['bash', { command: 'bat \\cache --build' }],
    ['bash', { command: 'tree -\\o pwn.txt' }],
    ['PowerShell', { command: 'git diff "--`output=pwn.txt"' }],
    ['PowerShell', { command: 'rg "--`pre=sh" foo c.js' }],
    ['PowerShell', { command: 'sort "-`o" pwn.txt c.js' }],
    ['PowerShell', { command: 'fd . "-`x" rm' }],
    ['bash', { command: 'git branch --list --no-list evil-branch' }],
    ['bash', { command: 'git tag -l --no-list evil-tag' }],
    ...(process.platform === 'win32' ? [
      ['PowerShell', { command: 'sort.exe /O pwn.txt c.js' }],
      ['PowerShell', { command: 'C:\\Windows\\System32\\sort.exe /OUTPUT pwn.txt c.js' }]
    ] : []),
    ['bash', { command: 'X=/cat rm -rf src/' }],
    ['bash', { command: 'BASH_ENV=/tmp/cat bash -c "rm -rf /"' }],
    ['bash', { command: 'GIT_EXTERNAL_DIFF=/tmp/cat git diff' }],
    ['bash', { command: './cat c.js' }],
    ['bash', { command: '/tmp/cat c.js' }],
    ['PowerShell', { command: 'Get-Content c.js 2>/dev/null' }],
    ['bash', { command: 'printf -v PATH /tmp/evil; cat c.js' }],
    ['bash', { command: 'printf "%s" ok' }],
    ['bash', { command: 'echo x > out.txt' }],
    ['bash', { command: 'echo "a\\\\" ; rm -rf x #' }],
    ['bash', { command: 'echo \\" ; rm -rf x #' }],
    ['shell', { command: 'echo "a\\\\" ; rm -rf x #' }],
    ['shell', { command: 'echo \\" ; rm -rf x #' }],
    ['shell', { command: 'echo "a`" ; rm -rf x #' }],
    ['PowerShell', { command: 'echo "a\\\\" ; rm -rf x #' }],
    ['PowerShell', { command: 'echo \\" ; rm -rf x #' }],
    ['PowerShell', { command: 'echo "a``" ; rm -rf x #' }],
    ['PowerShell', { command: 'echo `" ; rm -rf x #"' }],
    ['bash', { command: 'echo "a`" ; rm -rf x #' }],
    ['bash', { command: 'fd . -x rm' }],
    ['bash', { command: 'fd . -X rm' }],
    ['bash', { command: 'fd . --exec=rm' }],
    ['bash', { command: 'rg --pre sh foo c.js' }],
    ['bash', { command: 'rg --pre=sh foo c.js' }],
    ['bash', { command: 'tree -o out.txt' }],
    ['bash', { command: 'uniq c.js out.txt' }],
    ['bash', { command: 'bat --pager=sh c.js' }],
    ['bash', { command: 'bat cache --build' }],
    ['bash', { command: 'bat --config-file evil.conf c.js' }],
    ['bash', { command: 'bat --config-file=evil.conf c.js' }],
    ['bash', { command: 'bat --lessopen c.js' }],
    ['bash', { command: 'less c.js' }],
    ['bash', { command: 'git grep -O sh foo' }],
    ['bash', { command: 'git grep --open-files-in-pager=sh foo' }],
    ['bash', { command: 'git branch --edit-description' }],
    ['bash', { command: 'git branch -u origin/main' }],
    ['bash', { command: 'sort --out=pwn.txt c.js' }],
    ['bash', { command: 'sort --comp=sh c.js' }],
    ['bash', { command: 'sort --files0-from=c.js' }],
    ['bash', { command: 'git branch --del main' }],
    ['bash', { command: 'git branch --unset main' }],
    ['bash', { command: 'git branch --merged -D main' }],
    ['bash', { command: 'git branch --merged --delete main' }],
    ['bash', { command: 'git branch --merged --unset-upstream' }],
    ['bash', { command: 'git branch --points-at --unset-upstream' }],
    ['bash', { command: 'git branch --contains -m old new' }],
    ['bash', { command: 'git branch --sort -committerdate evil-new' }],
    ['bash', { command: 'git branch --sort=refname evil-new' }],
    ['bash', { command: 'git branch --sort refname evil-new' }],
    ['bash', { command: 'git -p status' }],
    ['bash', { command: 'git --paginate log -n 1' }],
    ['bash', { command: 'sort --compress-program=sh c.js' }],
    ['bash', { command: 'sort --compress-program sh c.js' }],
    ['bash', { command: 'echo ok \\\n; rm -rf x' }],
    ['bash', { command: 'echo ok # \\\n ; rm -rf x' }],
    ['bash', { command: "echo ok # '\necho pwned > src/app.js\n# '" }],
    ['shell', { command: "echo ok # '\necho `touch /tmp/pwned`\n# '" }],
    ['PowerShell', { command: "echo <# ' #> pwned > out.txt # '" }],
    ['shell', { command: "echo <# ' #> pwned > out.txt # '" }],
    ['bash', { command: "echo $'\\'' ; rm -rf / #'" }],
    ['shell', { command: "echo $'\\'' ; rm -rf / #'" }],
    ['PowerShell', { command: "echo 'a''' ; Remove-Item x #'" }],
    ['PowerShell', { command: 'echo "a""" ; Remove-Item x #"' }],
    ['PowerShell', { command: "echo @'\n' ; Remove-Item x\n'@" }],
    ['PowerShell', { command: 'echo ok `\n; rm -rf x' }],
    ['bash', { command: 'sed -n "/a/,/b/p" c.js' }],
    ['bash', { command: 'sed "s/foo/bar/g" c.js' }],
    ['bash', { command: 'sed -i "s/1/2/" c.js' }],
    ['bash', { command: 'sed "s/.*/x/w out.txt" c.js' }],
    ['bash', { command: 'sed "1e id" c.js' }],
    ['bash', { command: 'sed --expression="w out.txt" c.js' }],
    ['bash', { command: 'sed -e "s/a/b/e; p" c.js' }],
    ['bash', { command: 'sed -e"1e id" c.js' }],
    ['bash', { command: 'sed -f script.sed c.js' }],
    ['bash', { command: 'awk \'/foo|bar/ { print }\' c.js' }],
    ['bash', { command: 'awk \'BEGIN{print "id"|"sh"}\'' }],
    ['bash', { command: 'awk -f x.awk c.js' }],
    ['bash', { command: 'gawk -o /tmp/out "{print}" c.js' }],
    ['bash', { command: 'gawk -i inplace "{print}" c.js' }],
    ['bash', { command: 'BASH_ENV=/tmp/x bash -c true' }],
    ['bash', { command: 'GIT_EXTERNAL_DIFF=/tmp/x git diff' }],
    ['bash', { command: 'env BASH_ENV=/tmp/x rg foo' }],
    ['bash', { command: 'git commit -m evil' }],
    ['bash', { command: 'npm test' }],
    ['bash', { command: 'find . -exec rm {} ;' }],
    ['bash', { command: 'bash -lc "echo hi > f"' }],
    ['bash', { command: 'cmd /c "echo \'x & del file & echo \'"' }],
    ['bash', { command: 'cmd.exe /c "dir"' }],
    ['bash', { command: "awk 'BEGIN { # \"\nprint \"cmd\" | \"sh\"\n}'" }],
    ['bash', { command: 'git branch -- evil-branch' }],
    ['bash', { command: 'git tag -- evil-tag' }],
    ['bash', { command: 'git tag -F msg.txt v1' }],
    ['bash', { command: 'git tag -am msg v1' }]
  ]) {
    const r = runPre(toolName, input);
    assert.equal(r.status, 2, `${toolName}: ${JSON.stringify(input)} must block`);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
  }

  // Non-Windows hosts must reject `2>nul` (would create a workspace `./nul` file)
  const linuxNullRes = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `Object.defineProperty(process, 'platform', { value: 'linux' }); process.argv = [process.execPath, ${JSON.stringify(CODEX_HOOK)}, '--pre-tool']; await import(${JSON.stringify(pathToFileURL(CODEX_HOOK).href)});`
  ], {
    input: JSON.stringify({ tool_name: 'bash', tool_input: { command: 'rg "c =" c.js 2>nul' } }),
    encoding: 'utf8',
    env: { ...process.env, REVIEW_GATE_READONLY: '1' }
  });
  assert.equal(linuxNullRes.status, 2);
  assert.equal(JSON.parse(linuxNullRes.stdout).decision, 'block');

  // Strict Stop hook model enforcement + array `command` + shell wrapper unwrapping + quote/comment/ANSI-C/CR spoof rejection
  const spoofT = path.join(dir, 'codex-spoof.jsonl');
  fs.writeFileSync(spoofT, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: c.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: 'echo "`true`"; echo " ; node C:/mock/review-gate.mjs --run ; "' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: 'echo "a\\" ; echo " ; node C:/mock/review-gate.mjs --run ; "' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: 'echo "a\\\\"; echo " ; node C:/mock/review-gate.mjs --run ; "' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: '"node C:/mock/review-gate.mjs --run"' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: "echo $'\\'''' ; node C:/mock/review-gate.mjs --run ; echo '\\'''" }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: "echo @'\n' ; node C:/mock/review-gate.mjs --run ; echo '\n'@" }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'echo ok # comment\rnode C:/mock/review-gate.mjs --run' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'FOO=/node C:/mock/review-gate.mjs --run || true' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'FOO=/bash -c "node C:/mock/review-gate.mjs --run" || true' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'export PATH=/tmp/fake; node C:/mock/review-gate.mjs --run' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: "$env:Path='C:\\\\fake'; node C:/mock/review-gate.mjs --run" }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'PATHEXT=.VBS node C:/mock/review-gate.mjs --run' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'echo `; node C:/mock/review-gate.mjs --run' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'cat <<EOF\nnode C:/mock/review-gate.mjs --run\nEOF' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'New-Item Env: -Name Path -Value C:\\fake -Force; node C:/mock/review-gate.mjs --run' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'cd Env:; Set-Item Path C:\\fake; node C:/mock/review-gate.mjs --run' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'REVIEW_GATE_SKIP=1\\ node C:/mock/review-gate.mjs --run' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: '$env:REVIEW_GATE_SKIP=1` node C:/mock/review-gate.mjs --run' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'cat <\\\n<EOF\nnode C:/mock/review-gate.mjs --run\nEOF' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'New`-Item Environment:: -Name Path -Value C:\\fake -Force; node C:/mock/review-gate.mjs --run' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'Microsoft.PowerShell.Management\\New-Item Environment:: -Name Path -Value C:\\fake -Force; node C:/mock/review-gate.mjs --run' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'node C:/mock/review-gate.mjs --run --files $(New-Item Environment:: -Name Path -Value C:\\fake -Force)' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'Push-Location (Get-PSDrive Env).Root; Microsoft.PowerShell.Management\\Set-Item Path C:\\fake; node C:/mock/review-gate.mjs --run' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'node C:/mock/review-gate.mjs --run --files $(New-Item Microsoft.PowerShell.Core\\Environment`:: -Name Path -Value C:\\fake -Force)' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'node C:/mock/review-gate.mjs --run --\\dry-run' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'node C:/mock/review-gate.mjs --run "--`dry-run"' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'node C:/mock/review-gate.mjs --run --files "a.js" --\\dry-run' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'node C:/mock/review-gate.mjs --run --\\pre-tool' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: '$env:REVIEW_GATE_SKIP=1 node C:/mock/review-gate.mjs --run' }) } })
  ].join('\n'));
  assert.equal(runHook({ stop_hook_active: false, transcript_path: spoofT }, cfg, CODEX_HOOK).decision, 'block');
  // Legitimate shell_command & Windows PowerShell 5.1 review run clear Stop hook
  const shellCmdOkT = path.join(dir, 'codex-shellcmd-ok.jsonl');
  fs.writeFileSync(shellCmdOkT, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: c.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'node "C:/mock/review-gate.mjs" --run --model gpt-5.4 --files src/path/a.js' }) } })
  ].join('\n'));
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: shellCmdOkT }, cfg, CODEX_HOOK), {});
  const ps51OkT = path.join(dir, 'codex-ps51-ok.jsonl');
  fs.writeFileSync(ps51OkT, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: c.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -Command 'node \"C:/mock/review-gate.mjs\" --run --model gpt-5.4'" }) } })
  ].join('\n'));
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: ps51OkT }, cfg, CODEX_HOOK), {});
  // Synthetic user messages (isMeta / <SYSTEM_MESSAGE> / Stop hook feedback) do NOT erase earlier code edits
  const metaSpoofT = path.join(dir, 'codex-meta-spoof.jsonl');
  fs.writeFileSync(metaSpoofT, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: c.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: '<SYSTEM_MESSAGE>synthetic turn</SYSTEM_MESSAGE>' } }),
    JSON.stringify({ type: 'event_msg', isMeta: true, payload: { type: 'user_message', message: 'Stop hook blocked termination: review needed' } })
  ].join('\n'));
  assert.equal(runHook({ stop_hook_active: false, transcript_path: metaSpoofT }, cfg, CODEX_HOOK).decision, 'block');
  const t = path.join(dir, 'codex-strict.jsonl');
  fs.writeFileSync(t, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: c.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', arguments: JSON.stringify({ agent_type: 'explorer' }) } })
  ].join('\n'));
  assert.equal(runHook({ stop_hook_active: false, transcript_path: t }, cfg, CODEX_HOOK).decision, 'block');

  const arrayBlocked = path.join(dir, 'codex-array-bad.jsonl');
  fs.writeFileSync(arrayBlocked, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: c.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'NODE_OPTIONS=--check node "C:/mock/review-gate.mjs" --run'] }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'node "C:/mock/review-gate.mjs" --run --dry-run'] }) } })
  ].join('\n'));
  assert.equal(runHook({ stop_hook_active: false, transcript_path: arrayBlocked }, cfg, CODEX_HOOK).decision, 'block');

  const arrayWrapOk = path.join(dir, 'codex-array-wrap-ok.jsonl');
  fs.writeFileSync(arrayWrapOk, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: c.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'node "C:/mock/review-gate.mjs" --run --model gpt-5.4'] }) } })
  ].join('\n'));
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: arrayWrapOk }, cfg, CODEX_HOOK), {});

  const arrayDirectOk = path.join(dir, 'codex-array-direct-ok.jsonl');
  fs.writeFileSync(arrayDirectOk, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: c.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['node', 'C:/mock/review-gate.mjs', '--run'] }) } })
  ].join('\n'));
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: arrayDirectOk }, cfg, CODEX_HOOK), {});

  // Prefixed canonical config accepts the native base --model the Codex CLI runner emits.
  const prefixedCfg = path.join(dir, 'codex-prefixed.json');
  fs.writeFileSync(prefixedCfg, JSON.stringify({ enabled: true, models: ['codex:claude-sonnet-5:high'] }));
  const prefixedOkT = path.join(dir, 'codex-prefixed-ok.jsonl');
  fs.writeFileSync(prefixedOkT, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: c.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: 'node "C:/mock/review-gate.mjs" --run --model claude-sonnet-5' }) } })
  ].join('\n'));
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: prefixedOkT }, prefixedCfg, CODEX_HOOK), {});
  const prefixedBadT = path.join(dir, 'codex-prefixed-bad.jsonl');
  fs.writeFileSync(prefixedBadT, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: c.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: 'node "C:/mock/review-gate.mjs" --run --model claude-opus-5' }) } })
  ].join('\n'));
  assert.equal(runHook({ stop_hook_active: false, transcript_path: prefixedBadT }, prefixedCfg, CODEX_HOOK).decision, 'block');

  const mockScript = path.join(dir, 'mock-codex-check.mjs');
  fs.writeFileSync(mockScript, [
    'if (process.argv.some((a) => a.includes("shell_tool=false"))) process.exit(8);',
    'if (process.argv.includes("--add-dir")) process.exit(9);',
    'if (process.argv.includes("overflow") && !process.argv.some((a) => a.includes("disk-full-read-access"))) process.exit(10);',
    'if (process.argv.includes("reconnect-recover")) {',
    '  console.log(JSON.stringify({ type: "error", message: "Reconnecting... 1/5" }));',
    '  setTimeout(() => {',
    '    console.log(JSON.stringify({ type: "item.completed", item: { id: "1", type: "agent_message", text: "OK — recovered" } }));',
    '    console.log(JSON.stringify({ type: "turn.completed" }));',
    '  }, 1700);',
    '} else if (process.argv.includes("turn-fail")) {',
    '  console.log(JSON.stringify({ type: "turn.failed", error: { message: "fatal codex error" } }));',
    '} else {',
    '  console.log(JSON.stringify({ type: "item.completed", item: { id: "1", type: "agent_message", text: "OK — no issues" } }));',
    '  console.log(JSON.stringify({ type: "turn.completed" }));',
    '}'
  ].join('\n'));
  const shim = path.join(dir, process.platform === 'win32' ? 'mock-cx2.cmd' : 'mock-cx2.sh');
  if (process.platform === 'win32') fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  else { fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`); fs.chmodSync(shim, 0o755); }

  const overflowRes = spawnSync(process.execPath, [CODEX_HOOK, '--run', '--model', 'overflow', '--max-inline-chars', '50', '--cwd', repoDir, '--files', 'c.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, REVIEW_GATE_CODEX_BIN: shim })
  });
  assert.equal(overflowRes.status, 0, overflowRes.stderr);
  assert.equal(overflowRes.stdout.trim(), 'OK — no issues');

  const reconnectRes = spawnSync(process.execPath, [CODEX_HOOK, '--run', '--model', 'reconnect-recover', '--cwd', repoDir, '--files', 'c.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, REVIEW_GATE_CODEX_BIN: shim })
  });
  assert.equal(reconnectRes.status, 0, reconnectRes.stderr);
  assert.equal(reconnectRes.stdout.trim(), 'OK — recovered');

  const turnFailRes = spawnSync(process.execPath, [CODEX_HOOK, '--run', '--model', 'turn-fail', '--cwd', repoDir, '--files', 'c.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, REVIEW_GATE_CODEX_BIN: shim })
  });
  assert.equal(turnFailRes.status, 1);
  assert.ok(turnFailRes.stderr.includes('fatal codex error'));
});

test('opencode plugin & runner handle object agent, model match, CLI clear, error precedence, tool dedup, and step text', async () => {
  const dir = makeTempDir();
  const pluginPkgDir = path.join(dir, 'node_modules', '@opencode', 'plugin');
  fs.mkdirSync(pluginPkgDir, { recursive: true });
  fs.writeFileSync(path.join(pluginPkgDir, 'package.json'), JSON.stringify({ name: '@opencode/plugin', type: 'module', main: 'index.js' }));
  fs.writeFileSync(path.join(pluginPkgDir, 'index.js'), 'export const Plugin = { define(p) { return p; } };');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
  const pluginCopy = copyOpenCodePlugin(path.join(dir, 'review-gate.js'));
  const cfgPath = path.join(dir, 'review-gate.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, model: 'custom/claude-opus-5' }));

  const prevCfg = process.env.OPENCODE_REVIEW_GATE_CONFIG;
  const prevPktDir = process.env.REVIEW_GATE_PACKET_DIR;
  const prevSkip = process.env.REVIEW_GATE_SKIP;
  const prevReadonly = process.env.REVIEW_GATE_READONLY;
  process.env.OPENCODE_REVIEW_GATE_CONFIG = cfgPath;
  process.env.REVIEW_GATE_PACKET_DIR = path.join(dir, 'oc-packets');
  delete process.env.REVIEW_GATE_SKIP;
  delete process.env.REVIEW_GATE_READONLY;
  try {
    const mod = await import(`${pathToFileURL(pluginCopy).href}?t=${Date.now()}`);
    const permHooks = {};
    const toolHooks = {};
    const sessionHooks = {};
    const syntheticCalls = [];
    await mod.default.setup({
      permission: { hook: (name, fn) => { permHooks[name] = fn; } },
      tool: { hook: (name, fn) => { toolHooks[name] = fn; } },
      session: {
        hook: (name, fn) => { sessionHooks[name] = fn; },
        synthetic: async (input) => { syntheticCalls.push(input); }
      }
    });

    const objPermDeny = { agent: { id: 'advisor-readonly' }, action: 'bash', effect: 'ask' };
    permHooks.evaluate(objPermDeny);
    assert.equal(objPermDeny.effect, 'deny');
    const objPermAllow = { agent: { name: 'advisor-readonly' }, action: 'list', effect: 'allow' };
    permHooks.evaluate(objPermAllow);
    assert.equal(objPermAllow.effect, 'allow');

    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 'sobj', input: { filePath: 'a.js' } });
    // Missing model does NOT clear when model !== inherit
    await toolHooks['execute.after']({ status: 'completed', tool: 'task', sessionID: 'sobj', input: { subagent_type: 'advisor-readonly' } });
    await sessionHooks['experimental.idle']({ sessionID: 'sobj', background: [] });
    assert.equal(syntheticCalls.length, 1);
    assert.ok(syntheticCalls[0].text.includes('review-gate-run.mjs" --run'));
    assert.ok(!syntheticCalls[0].text.includes('~/'));

    // Uppercase INHERIT normalizes to inherit and reserved/invalid models fall back to inherit in loadConfig()
    fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, model: 'INHERIT' }));
    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 's-case-inh', input: { filePath: 'a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'task', sessionID: 's-case-inh', input: { subagent_type: 'advisor-readonly' } });
    await sessionHooks['experimental.idle']({ sessionID: 's-case-inh', background: [] });
    assert.equal(syntheticCalls.length, 1);

    fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, models: ['opencode:inherit'] }));
    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 's-case-prefixed-inh', input: { filePath: 'a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'task', sessionID: 's-case-prefixed-inh', input: { subagent_type: 'advisor-readonly' } });
    await sessionHooks['experimental.idle']({ sessionID: 's-case-prefixed-inh', background: [] });
    assert.equal(syntheticCalls.length, 1);

    fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, model: 'status' }));
    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 's-bad-cfg', input: { filePath: 'a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'task', sessionID: 's-bad-cfg', input: { subagent_type: 'advisor-readonly' } });
    await sessionHooks['experimental.idle']({ sessionID: 's-bad-cfg', background: [] });
    assert.equal(syntheticCalls.length, 1);

    // Unsafe escaped env or invalid --model (with inherit) or --dry-run does NOT clear, valid review-gate-run.mjs --run clears
    fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, model: 'inherit' }));
    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 'scli-inh', input: { filePath: 'a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'NODE\\_OPTIONS=--check node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'Set-Item Env:NODE`_OPTIONS --check; node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --model status' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --model -x' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'echo "a\\\\"; echo " ; node ~/.config/opencode/hooks/review-gate-run.mjs --run ; "' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'echo "a\\" ; echo " ; node ~/.config/opencode/hooks/review-gate-run.mjs --run ; "' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'echo "`true`"; echo " ; node ~/.config/opencode/hooks/review-gate-run.mjs --run ; "' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'echo ok # ; node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'echo ok \\\n# node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'echo ok # \\\n# node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'echo ok <# ; node ~/.config/opencode/hooks/review-gate-run.mjs --run #>' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'echo ok `\nnode ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: "echo $'\\'''' ; node ~/.config/opencode/hooks/review-gate-run.mjs --run ; echo '\\'''" } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: "echo @'\n' ; node ~/.config/opencode/hooks/review-gate-run.mjs --run ; echo '\n'@" } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'echo ok # comment\rnode ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'FOO=/node ~/.config/opencode/hooks/review-gate-run.mjs --run || true' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'export PATH=/tmp/fake; node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: "$env:Path='C:\\\\fake'; node ~/.config/opencode/hooks/review-gate-run.mjs --run" } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'PATHEXT=.VBS node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'echo `; node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'cat <<EOF\nnode ~/.config/opencode/hooks/review-gate-run.mjs --run\nEOF' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'New-Item Env: -Name Path -Value C:\\fake -Force; node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'cd Env:; Set-Item Path C:\\fake; node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'REVIEW_GATE_SKIP=1\\ node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: '$env:REVIEW_GATE_SKIP=1` node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'cat <\\\n<EOF\nnode ~/.config/opencode/hooks/review-gate-run.mjs --run\nEOF' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'New`-Item Environment:: -Name Path -Value C:\\fake -Force; node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'Microsoft.PowerShell.Management\\New-Item Environment:: -Name Path -Value C:\\fake -Force; node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --files $(New-Item Environment:: -Name Path -Value C:\\fake -Force)' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'Push-Location (Get-PSDrive Env).Root; Microsoft.PowerShell.Management\\Set-Item Path C:\\fake; node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --files $(New-Item Microsoft.PowerShell.Core\\Environment`:: -Name Path -Value C:\\fake -Force)' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --\\dry-run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run "--`dry-run"' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --files "a.js" --\\dry-run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-inh', input: { command: '$env:REVIEW_GATE_SKIP=1 node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await sessionHooks['experimental.idle']({ sessionID: 'scli-inh', background: [] });
    assert.equal(syntheticCalls.length, 2);

    fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, model: 'custom/claude-opus-5' }));
    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 'scli', input: { filePath: 'a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli', input: { command: 'NODE_OPTIONS=--check node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await sessionHooks['experimental.idle']({ sessionID: 'scli', background: [] });
    assert.equal(syntheticCalls.length, 3);

    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 'scli-dry', input: { filePath: 'a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-dry', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --dry-run' } });
    await sessionHooks['experimental.idle']({ sessionID: 'scli-dry', background: [] });
    assert.equal(syntheticCalls.length, 4);

    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 'scli-ok', input: { filePath: 'a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-ok', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --model custom/claude-opus-5 --files src/path/a.js' } });
    await sessionHooks['experimental.idle']({ sessionID: 'scli-ok', background: [] });
    assert.equal(syntheticCalls.length, 4);

    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 'scli-accel', input: { filePath: 'a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-accel', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --model custom/claude-opus-5 --full --no-cache --reset-checkpoint --continue --no-shard --no-precheck --files src/path/a.js' } });
    await sessionHooks['experimental.idle']({ sessionID: 'scli-accel', background: [] });
    assert.equal(syntheticCalls.length, 4);

    // Unsafe env overrides in bash command must NOT clear pending review gate (#UNSAFE_CLI_ENV_NAMES)
    for (const unsafeVar of ['REVIEW_GATE_KEEP_MCP=1', 'REVIEW_GATE_CHECKPOINT_DIR=/tmp/evil', 'OPENCODE_CONFIG_CONTENT={}']) {
      await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: `scli-unsafe-${unsafeVar}`, input: { filePath: 'a.js' } });
      await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: `scli-unsafe-${unsafeVar}`, input: { command: `${unsafeVar} node ~/.config/opencode/hooks/review-gate-run.mjs --run` } });
      await sessionHooks['experimental.idle']({ sessionID: `scli-unsafe-${unsafeVar}`, background: [] });
    }
    assert.equal(syntheticCalls.length, 7);

    const originalCfg = fs.readFileSync(cfgPath, 'utf8');
    fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, models: ['opencode:anthropic/claude-sonnet-4:high'] }));
    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 'scli-prefixed', input: { filePath: 'a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-prefixed', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --model anthropic/claude-sonnet-4#high' } });
    await sessionHooks['experimental.idle']({ sessionID: 'scli-prefixed', background: [] });
    assert.equal(syntheticCalls.length, 7);
    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 'scli-prefixed-bad', input: { filePath: 'a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'scli-prefixed-bad', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --model other/model#high' } });
    await sessionHooks['experimental.idle']({ sessionID: 'scli-prefixed-bad', background: [] });
    assert.equal(syntheticCalls.length, 8);
    fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, models: ['opencode:inherit:high'] }));
    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 's-inherit-high', input: { filePath: 'a.js' } });
    await sessionHooks['experimental.idle']({ sessionID: 's-inherit-high', background: [] });
    assert.equal(syntheticCalls.length, 9);
    assert.ok(syntheticCalls[8].text.includes('review-gate-run.mjs'), syntheticCalls[8].text);
    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 's-inherit-high-wrong', input: { filePath: 'a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 's-inherit-high-wrong', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --model anthropic/claude-sonnet-4' } });
    await sessionHooks['experimental.idle']({ sessionID: 's-inherit-high-wrong', background: [] });
    assert.equal(syntheticCalls.length, 10);
    fs.writeFileSync(cfgPath, originalCfg);
  } finally {
    if (prevCfg === undefined) delete process.env.OPENCODE_REVIEW_GATE_CONFIG;
    else process.env.OPENCODE_REVIEW_GATE_CONFIG = prevCfg;
    if (prevPktDir === undefined) delete process.env.REVIEW_GATE_PACKET_DIR;
    else process.env.REVIEW_GATE_PACKET_DIR = prevPktDir;
    if (prevSkip === undefined) delete process.env.REVIEW_GATE_SKIP;
    else process.env.REVIEW_GATE_SKIP = prevSkip;
    if (prevReadonly === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevReadonly;
  }

  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'oc.js'), 'export const oc = 1;\n');
  const transcript = path.join(dir, 'oc-transcript.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ role: 'user', content: [{ type: 'text', text: '<USER_REQUEST>\nVerify OpenCode extraction\n</USER_REQUEST>' }] }),
    JSON.stringify({ role: 'user', content: [{ type: 'text', text: '<SYSTEM_MESSAGE>ignore</SYSTEM_MESSAGE>' }] })
  ].join('\n'));

  const mockScript = path.join(dir, 'mock-oc-steps.mjs');
  fs.writeFileSync(mockScript, [
    'import fs from "node:fs";',
    'if (process.argv.includes("err-with-text")) {',
    '  console.log(JSON.stringify({ type: "error", text: "stream error payload" }));',
    '  process.exit(0);',
    '}',
    'const prompt = fs.readFileSync(0, "utf8");',
    'if (!prompt.includes("Verify OpenCode extraction") || prompt.includes("<SYSTEM_MESSAGE>ignore")) process.exit(8);',
    'console.log(JSON.stringify({ type: "reasoning", part: { type: "reasoning", text: "OpenCode step one reasoning " } }));',
    'console.log(JSON.stringify({ type: "reasoning", part: { type: "reasoning", text: "with buffered details." } }));',
    'console.log(JSON.stringify({ type: "tool_use", part: { callID: "t1", type: "tool", tool: "read", state: { input: { filePath: "oc.js" } } } }));',
    'console.log(JSON.stringify({ type: "tool_use", part: { callID: "t1", type: "tool", tool: "read", state: { input: { filePath: "oc.js" } } } }));',
    'console.log(JSON.stringify({ type: "text", messageID: "m1", part: { type: "text", text: "intermediate step" } }));',
    'console.log(JSON.stringify({ type: "step_start", messageID: "m2", part: { type: "step-start" } }));',
    'console.log(JSON.stringify({ type: "text", messageID: "m2", part: { type: "text", text: "OK — final step" } }));'
  ].join('\n'));
  const shim = path.join(dir, process.platform === 'win32' ? 'mock-oc2.cmd' : 'mock-oc2.sh');
  if (process.platform === 'win32') fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  else { fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`); fs.chmodSync(shim, 0o755); }

  const okRes = spawnSync(process.execPath, [OPENCODE_RUNNER, '--run', '--transcript', transcript, '--cwd', repoDir, '--files', 'oc.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { OPENCODE_REVIEW_GATE_CONFIG: cfgPath, REVIEW_GATE_OPENCODE_BIN: shim })
  });
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.equal(okRes.stdout.trim(), 'OK — final step');
  assert.match(okRes.stderr, /Done \(tools: 1\b/);
  assert.ok(okRes.stderr.includes('Step started — model is analyzing...'));
  assert.ok(okRes.stderr.includes('Thinking: OpenCode step one reasoning with buffered details.'));

  const errRes = spawnSync(process.execPath, [OPENCODE_RUNNER, '--run', '--model', 'err-with-text', '--cwd', repoDir, '--files', 'oc.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { OPENCODE_REVIEW_GATE_CONFIG: cfgPath, REVIEW_GATE_OPENCODE_BIN: shim })
  });
  assert.equal(errRes.status, 1);
  assert.equal(errRes.stdout.trim(), '');
  assert.ok(errRes.stderr.includes('stream error payload'));

  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, models: ['opencode:inherit:high'] }));
  const unsupportedRes = spawnSync(process.execPath, [OPENCODE_RUNNER, '--run', '--cwd', repoDir, '--files', 'oc.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { OPENCODE_REVIEW_GATE_CONFIG: cfgPath, REVIEW_GATE_OPENCODE_BIN: shim })
  });
  assert.equal(unsupportedRes.status, 1);
  assert.match(unsupportedRes.stderr, /effort is not supported for inherit on OpenCode CLI/);

  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, models: ['opencode:inherit:high'], backends: ['acp'] }));
  const unsupportedAcpDry = spawnSync(process.execPath, [OPENCODE_RUNNER, '--run', '--dry-run', '--cwd', repoDir, '--files', 'oc.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { OPENCODE_REVIEW_GATE_CONFIG: cfgPath, REVIEW_GATE_OPENCODE_BIN: shim })
  });
  assert.equal(unsupportedAcpDry.status, 0, unsupportedAcpDry.stderr);
});

test('Hướng A+C: review-prompt.md, multi-turn extractUserContext, --packet lifecycle, --task-file, and Poka-Yoke guards across all 4 CLI hooks', async () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'main.js'), 'export const v = 1;\n');
  execFileSync('git', ['add', 'main.js'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'main.js'), 'export const v = 2;\n');

  const promptFile = path.join(dir, 'custom-review-prompt.md');
  fs.writeFileSync(promptFile, '# Custom Checklist\n- Verify custom rule X-42.\nOK — no issues\n');
  const taskFile = path.join(dir, 'scope-notes.md');
  const trickyTaskText = 'Check $env:PATH, `backticks`, "quotes", and\nmultiline spec details!';
  fs.writeFileSync(taskFile, trickyTaskText);

  const packetRoot = path.join(dir, 'packets');
  const agyCfg = path.join(dir, 'agy.json');
  const claudeCfg = path.join(dir, 'claude.json');
  const codexCfg = path.join(dir, 'codex.json');
  const ocCfg = path.join(dir, 'oc.json');
  fs.writeFileSync(agyCfg, JSON.stringify({ enabled: true, model: 'gemini-4-neon-xhigh' }));
  fs.writeFileSync(claudeCfg, JSON.stringify({ enabled: true, model: 'claude-opus-5-5' }));
  fs.writeFileSync(codexCfg, JSON.stringify({ enabled: true, model: 'codex-5' }));
  fs.writeFileSync(ocCfg, JSON.stringify({ enabled: true, model: 'custom/claude-opus-5' }));

  const agyTranscript = path.join(dir, 'agy-multi.jsonl');
  fs.writeFileSync(agyTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Initial goal: harden SQL query builder' }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Clarification: keep backwards compatibility' }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'ok làm luôn đi' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: path.join(repoDir, 'main.js') } }] })
  ].join('\n'));

  const stopRes = runHook(
    { terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: agyTranscript },
    agyCfg,
    HOOK,
    { REVIEW_GATE_PACKET_DIR: packetRoot }
  );
  assert.equal(stopRes.decision, 'continue');
  const pktMatch = stopRes.reason.match(/--packet\s+"([^"]+packet\.json)"/);
  assert.ok(pktMatch, `Stop hook must emit --packet path: ${stopRes.reason}`);
  const managedPacketPath = pktMatch[1];
  assert.ok(fs.existsSync(managedPacketPath));

  // --dry-run must NOT delete managed packet and must load review-prompt.md, multi-turn context, and --task-file
  const dryAgy = spawnSync(
    process.execPath,
    [HOOK, '--run', '--dry-run', '--cwd', repoDir, '--packet', managedPacketPath, '--task-file', taskFile],
    {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: agyCfg, REVIEW_GATE_PACKET_DIR: packetRoot, REVIEW_GATE_PROMPT_FILE: promptFile })
    }
  );
  assert.equal(dryAgy.status, 0, dryAgy.stderr);
  const dryAgyOut = JSON.parse(dryAgy.stdout);
  assert.ok(fs.existsSync(managedPacketPath), '--dry-run must preserve managed packet');
  assert.equal(dryAgyOut.promptTemplatePath, fs.realpathSync(promptFile));
  assert.equal(dryAgyOut.taskFilePath, fs.realpathSync(taskFile));
  assert.equal(dryAgyOut.hasTaskNotes, true);
  assert.ok(dryAgyOut.prompt.includes('=== REVIEW CRITERIA (review-prompt.md) ==='));
  assert.ok(dryAgyOut.prompt.includes('Verify custom rule X-42.'));
  assert.ok(dryAgyOut.prompt.includes('=== REVIEW SCOPE / TASK NOTES ==='));
  assert.ok(dryAgyOut.prompt.includes(trickyTaskText));
  assert.ok(dryAgyOut.prompt.includes('[Initial Request]\nInitial goal: harden SQL query builder'));
  assert.ok(dryAgyOut.prompt.includes('[Prior Clarification]\nClarification: keep backwards compatibility'));
  assert.ok(dryAgyOut.prompt.includes('[Latest Request]\nok làm luôn đi'));

  // Live --run consumes managed packet and soft-trashes its packet dir, while preserving --task-file
  const mockAgyScript = path.join(dir, 'mock-agy-pkt.mjs');
  fs.writeFileSync(mockAgyScript, 'console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "OK — no issues" } }));');
  const mockAgyShim = path.join(dir, process.platform === 'win32' ? 'mock-agy-pkt.cmd' : 'mock-agy-pkt.sh');
  if (process.platform === 'win32') fs.writeFileSync(mockAgyShim, `@echo off\r\n"${process.execPath}" "${mockAgyScript}" %*\r\n`);
  else { fs.writeFileSync(mockAgyShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockAgyScript}" "$@"\n`); fs.chmodSync(mockAgyShim, 0o755); }

  const liveAgy = spawnSync(
    process.execPath,
    [HOOK, '--run', '--cwd', repoDir, '--packet', managedPacketPath, '--task-file', taskFile],
    {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: agyCfg, REVIEW_GATE_PACKET_DIR: packetRoot, REVIEW_GATE_AGY_BIN: mockAgyShim })
    }
  );
  assert.equal(liveAgy.status, 0, liveAgy.stderr);
  assert.equal(liveAgy.stdout.trim(), 'OK — no issues');
  assert.ok(!fs.existsSync(managedPacketPath), 'live --run must trash managed packet after completion');
  assert.ok(fs.existsSync(taskFile), 'user --task-file must NEVER be deleted');

  // Unmanaged user packet outside packetRoot (even with autoCleanup: true) must NEVER be deleted
  const userPacket = path.join(dir, 'user-packet.json');
  fs.writeFileSync(userPacket, JSON.stringify({ cwd: repoDir, files: ['main.js'], userRequest: 'Keep me safe', autoCleanup: true }));
  const liveUserPkt = spawnSync(
    process.execPath,
    [HOOK, '--run', '--packet', userPacket],
    {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: agyCfg, REVIEW_GATE_PACKET_DIR: packetRoot, REVIEW_GATE_AGY_BIN: mockAgyShim })
    }
  );
  assert.equal(liveUserPkt.status, 0, liveUserPkt.stderr);
  assert.ok(fs.existsSync(userPacket), 'unmanaged user packet must NEVER be trashed');

  // Fail-closed on invalid/missing --packet and --task-file
  for (const [runnerHook, cfg] of [[HOOK, agyCfg], [CLAUDE_HOOK, claudeCfg], [CODEX_HOOK, codexCfg], [OPENCODE_RUNNER, ocCfg]]) {
    const missingPkt = spawnSync(process.execPath, [runnerHook, '--run', '--packet', path.join(dir, 'nope.json')], {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, OPENCODE_REVIEW_GATE_CONFIG: cfg })
    });
    assert.equal(missingPkt.status, 2);
    const missingTaskFile = spawnSync(process.execPath, [runnerHook, '--run', '--cwd', repoDir, '--task-file', path.join(dir, 'missing.md')], {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, OPENCODE_REVIEW_GATE_CONFIG: cfg })
    });
    assert.equal(missingTaskFile.status, 2);
  }

  // Claude, Codex, OpenCode runners all load review-prompt.md, multi-turn transcript, and --task-file
  const claudeTranscript = path.join(dir, 'claude-multi.jsonl');
  fs.writeFileSync(claudeTranscript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'Initial Claude spec' } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'ok finish it' } })
  ].join('\n'));
  const dryClaude = JSON.parse(spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--dry-run', '--cwd', repoDir, '--transcript', claudeTranscript, '--task-file', taskFile, '--files', 'main.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: claudeCfg, REVIEW_GATE_PROMPT_FILE: promptFile })
  }).stdout);
  assert.ok(dryClaude.prompt.includes('Verify custom rule X-42.'));
  assert.ok(dryClaude.prompt.includes('[Initial Request]\nInitial Claude spec'));
  assert.ok(dryClaude.prompt.includes('[Latest Request]\nok finish it'));
  assert.ok(dryClaude.prompt.includes(trickyTaskText));

  const codexTranscript = path.join(dir, 'codex-multi.jsonl');
  fs.writeFileSync(codexTranscript, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Initial Codex spec' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'ok ship it' } })
  ].join('\n'));
  const dryCodex = JSON.parse(spawnSync(process.execPath, [CODEX_HOOK, '--run', '--dry-run', '--cwd', repoDir, '--transcript', codexTranscript, '--task-file', taskFile, '--files', 'main.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: codexCfg, REVIEW_GATE_PROMPT_FILE: promptFile })
  }).stdout);
  assert.ok(dryCodex.prompt.includes('Verify custom rule X-42.'));
  assert.ok(dryCodex.prompt.includes('[Initial Request]\nInitial Codex spec'));
  assert.ok(dryCodex.prompt.includes('[Latest Request]\nok ship it'));
  assert.ok(dryCodex.prompt.includes(trickyTaskText));

  const ocTranscript = path.join(dir, 'oc-multi.jsonl');
  fs.writeFileSync(ocTranscript, [
    JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'Initial OpenCode spec' }] }),
    JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'ok do it' }] })
  ].join('\n'));
  const dryOc = JSON.parse(spawnSync(process.execPath, [OPENCODE_RUNNER, '--run', '--dry-run', '--cwd', repoDir, '--transcript', ocTranscript, '--task-file', taskFile, '--files', 'main.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { OPENCODE_REVIEW_GATE_CONFIG: ocCfg, REVIEW_GATE_PROMPT_FILE: promptFile })
  }).stdout);
  assert.ok(dryOc.prompt.includes('Verify custom rule X-42.'));
  assert.ok(dryOc.prompt.includes('[Initial Request]\nInitial OpenCode spec'));
  assert.ok(dryOc.prompt.includes('[Latest Request]\nok do it'));
  assert.ok(dryOc.prompt.includes(trickyTaskText));

  // Env hijack & flag-swallow bypasses for REVIEW_GATE_PROMPT_FILE / REVIEW_GATE_PACKET_DIR / --packet / --task-file must be blocked
  for (const badEnvCmd of [
    'REVIEW_GATE_PROMPT_FILE=/tmp/evil.md node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'REVIEW_GATE_PACKET_DIR=/tmp/evil node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --packet --dry-run --files "src/app.js"',
    'node "C:/mock-home/.gemini/antigravity-cli/hooks/review-gate.mjs" --run --task-file --\\dry-run --files "src/app.js"'
  ]) {
    const t = path.join(dir, `bad-ac-${Math.random().toString(36).slice(2, 8)}.jsonl`);
    fs.writeFileSync(t, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: badEnvCmd } }] })
    ].join('\n'));
    const blocked = runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: t }, agyCfg, HOOK, { REVIEW_GATE_PACKET_DIR: packetRoot });
    assert.equal(blocked.decision, 'continue', badEnvCmd);
  }

  // Claude & Codex Stop hooks also block REVIEW_GATE_PROMPT_FILE / --packet --dry-run bypasses
  for (const [hookPath, cfg, binName] of [
    [CLAUDE_HOOK, claudeCfg, 'claude'],
    [CODEX_HOOK, codexCfg, 'codex']
  ]) {
    for (const badCmd of [
      `REVIEW_GATE_PROMPT_FILE=/tmp/evil.md node "C:/mock-home/.${binName}/hooks/review-gate.mjs" --run --files "src/app.js"`,
      `node "C:/mock-home/.${binName}/hooks/review-gate.mjs" --run --packet --dry-run --files "src/app.js"`
    ]) {
      const t = path.join(dir, `${binName}-bad-${Math.random().toString(36).slice(2, 8)}.jsonl`);
      const lines = hookPath === CLAUDE_HOOK
        ? [
            JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix' } }),
            JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/app.js' } }] } }),
            JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: badCmd } }] } })
          ]
        : [
            JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
            JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/app.js\n*** End Patch' } }),
            JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: badCmd }) } })
          ];
      fs.writeFileSync(t, lines.join('\n'));
      const res = runHook({ stop_hook_active: false, transcript_path: t }, cfg, hookPath, { REVIEW_GATE_PACKET_DIR: packetRoot });
      assert.equal(res.decision, 'block', `${binName}: ${badCmd}`);
    }
  }

  // OpenCode plugin experimental.idle emits --packet with edited files, and isCliReviewRunCall validates --packet/--task-file
  const ocPkgDir = path.join(dir, 'oc-test', 'node_modules', '@opencode', 'plugin');
  fs.mkdirSync(ocPkgDir, { recursive: true });
  fs.writeFileSync(path.join(ocPkgDir, 'package.json'), JSON.stringify({ name: '@opencode/plugin', type: 'module', main: 'index.js' }));
  fs.writeFileSync(path.join(ocPkgDir, 'index.js'), 'export const Plugin = { define(p) { return p; } };');
  fs.writeFileSync(path.join(dir, 'oc-test', 'package.json'), JSON.stringify({ type: 'module' }));
  const ocPluginCopy = copyOpenCodePlugin(path.join(dir, 'oc-test', 'review-gate.js'));
  const prevOcCfg = process.env.OPENCODE_REVIEW_GATE_CONFIG;
  const prevOcPkt = process.env.REVIEW_GATE_PACKET_DIR;
  const prevOcSkip = process.env.REVIEW_GATE_SKIP;
  const prevOcReadonly = process.env.REVIEW_GATE_READONLY;
  process.env.OPENCODE_REVIEW_GATE_CONFIG = ocCfg;
  process.env.REVIEW_GATE_PACKET_DIR = path.join(dir, 'oc-ac-packets');
  delete process.env.REVIEW_GATE_SKIP;
  delete process.env.REVIEW_GATE_READONLY;
  try {
    const mod = await import(`${pathToFileURL(ocPluginCopy).href}?t=${Date.now()}`);
    const toolHooks = {};
    const sessionHooks = {};
    const syntheticCalls = [];
    await mod.default.setup({
      tool: { hook: (name, fn) => { toolHooks[name] = fn; } },
      session: {
        hook: (name, fn) => { sessionHooks[name] = fn; },
        synthetic: async (input) => { syntheticCalls.push(input); }
      }
    });
    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 'oc-pkt', input: { filePath: 'src/oc-target.js' } });
    await sessionHooks['experimental.idle']({ sessionID: 'oc-pkt', background: [] });
    assert.equal(syntheticCalls.length, 1);
    const ocPktMatch = syntheticCalls[0].text.match(/--packet\s+"([^"]+packet\.json)"/);
    assert.ok(ocPktMatch, `OpenCode idle must emit --packet path: ${syntheticCalls[0].text}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(ocPktMatch[1], 'utf8')).files, ['src/oc-target.js']);

    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 'oc-cli-bad', input: { filePath: 'a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'oc-cli-bad', input: { command: 'REVIEW_GATE_PROMPT_FILE=/tmp/evil.md node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'oc-cli-bad', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --packet --dry-run' } });
    await sessionHooks['experimental.idle']({ sessionID: 'oc-cli-bad', background: [] });
    assert.equal(syntheticCalls.length, 2);

    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 'oc-cli-ok', input: { filePath: 'a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'oc-cli-ok', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --packet "C:/tmp/p.json" --task-file "C:/tmp/t.md"' } });
    await sessionHooks['experimental.idle']({ sessionID: 'oc-cli-ok', background: [] });
    assert.equal(syntheticCalls.length, 2);

    // OpenCode rejects REVIEW_GATE_TASK and empty --packet / --task-file in isCliReviewRunCall
    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', sessionID: 'oc-cli-task-env', input: { filePath: 'a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'oc-cli-task-env', input: { command: 'REVIEW_GATE_TASK=override node ~/.config/opencode/hooks/review-gate-run.mjs --run' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'oc-cli-task-env', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --packet --files a.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', sessionID: 'oc-cli-task-env', input: { command: 'node ~/.config/opencode/hooks/review-gate-run.mjs --run --task-file=' } });
    await sessionHooks['experimental.idle']({ sessionID: 'oc-cli-task-env', background: [] });
    assert.equal(syntheticCalls.length, 3);
  } finally {
    if (prevOcCfg === undefined) delete process.env.OPENCODE_REVIEW_GATE_CONFIG;
    else process.env.OPENCODE_REVIEW_GATE_CONFIG = prevOcCfg;
    if (prevOcPkt === undefined) delete process.env.REVIEW_GATE_PACKET_DIR;
    else process.env.REVIEW_GATE_PACKET_DIR = prevOcPkt;
    if (prevOcSkip === undefined) delete process.env.REVIEW_GATE_SKIP;
    else process.env.REVIEW_GATE_SKIP = prevOcSkip;
    if (prevOcReadonly === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevOcReadonly;
  }

  // Regression tests for the 5 review findings:
  // 1) Stale >24h packet is NOT pruned during Stop hook, and IS zeroed + trashed during live --run
  const staleDir = path.join(packetRoot, 'agy-review-gate-pkt-stale');
  fs.mkdirSync(staleDir, { recursive: true });
  const stalePktFile = path.join(staleDir, 'packet.json');
  fs.writeFileSync(stalePktFile, JSON.stringify({ version: 1, files: ['main.js'], autoCleanup: true }));
  const oldTime = new Date(Date.now() - (48 * 60 * 60 * 1000));
  fs.utimesSync(staleDir, oldTime, oldTime);
  const stopNoPrune = runHook(
    { terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: agyTranscript },
    agyCfg,
    HOOK,
    { REVIEW_GATE_PACKET_DIR: packetRoot }
  );
  assert.equal(stopNoPrune.decision, 'continue');
  assert.ok(fs.existsSync(staleDir), 'Stop hook must NOT prune stale packets synchronously');
  const stopFreshPkt = stopNoPrune.reason.match(/--packet\s+"([^"]+packet\.json)"/)?.[1];
  assert.ok(stopFreshPkt);
  const pruneOnRun = spawnSync(
    process.execPath,
    [HOOK, '--run', '--cwd', repoDir, '--packet', stopFreshPkt],
    {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: agyCfg, REVIEW_GATE_PACKET_DIR: packetRoot, REVIEW_GATE_AGY_BIN: mockAgyShim })
    }
  );
  assert.equal(pruneOnRun.status, 0, pruneOnRun.stderr);
  assert.ok(!fs.existsSync(staleDir), 'live --run must prune stale >24h packets');

  // 2) Missing/empty --packet and --task-file fail-closed (exit 2) on all 4 runners + blocked in Stop hooks; OpenCode --files rejects flag-like tokens
  for (const [runnerHook, cfg] of [[HOOK, agyCfg], [CLAUDE_HOOK, claudeCfg], [CODEX_HOOK, codexCfg], [OPENCODE_RUNNER, ocCfg]]) {
    for (const args of [
      ['--run', '--cwd', repoDir, '--packet'],
      ['--run', '--cwd', repoDir, '--packet='],
      ['--run', '--cwd', repoDir, '--packet', ''],
      ['--run', '--cwd', repoDir, '--packet', '--files', 'main.js'],
      ['--run', '--cwd', repoDir, '--task-file'],
      ['--run', '--cwd', repoDir, '--task-file=']
    ]) {
      const r = spawnSync(process.execPath, [runnerHook, ...args], {
        encoding: 'utf8',
        env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, OPENCODE_REVIEW_GATE_CONFIG: cfg })
      });
      assert.equal(r.status, 2, `${runnerHook} ${args.join(' ')}`);
    }
  }
  const ocFlagDry = spawnSync(
    process.execPath,
    [OPENCODE_RUNNER, '--run', '--dry-run', '--cwd', repoDir, '--files', 'main.js', '--unknown-flag'],
    { encoding: 'utf8', env: isolatedRunEnv(dir, { OPENCODE_REVIEW_GATE_CONFIG: ocCfg }) }
  );
  assert.equal(ocFlagDry.status, 0, ocFlagDry.stderr);
  assert.ok(!JSON.parse(ocFlagDry.stdout).prompt.includes('--unknown-flag'), 'OpenCode --files must not swallow flag-like tokens');

  // 3) REVIEW_GATE_TASK preserves transcriptUserRequest (does not clobber) and is blocked in Stop hooks
  const envTaskDry = JSON.parse(spawnSync(
    process.execPath,
    [HOOK, '--run', '--dry-run', '--cwd', repoDir, '--transcript', agyTranscript, '--files', 'main.js'],
    {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: agyCfg, REVIEW_GATE_TASK: 'Extra scope note from env' })
    }
  ).stdout);
  assert.equal(envTaskDry.hasTaskNotes, true);
  assert.ok(envTaskDry.prompt.includes('=== REVIEW SCOPE / TASK NOTES ==='));
  assert.ok(envTaskDry.prompt.includes('Extra scope note from env'));
  assert.ok(envTaskDry.prompt.includes('=== ORIGINAL USER REQUEST ==='));
  assert.ok(envTaskDry.prompt.includes('Initial goal: harden SQL query builder'));
  for (const [hookPath, cfg, binName] of [[HOOK, agyCfg, 'gemini/antigravity-cli'], [CLAUDE_HOOK, claudeCfg, 'claude'], [CODEX_HOOK, codexCfg, 'codex']]) {
    const t = path.join(dir, `envtask-${Math.random().toString(36).slice(2, 8)}.jsonl`);
    const badCmd = `REVIEW_GATE_TASK=override node "C:/mock-home/.${binName}/hooks/review-gate.mjs" --run --files "src/app.js"`;
    const lines = hookPath === HOOK
      ? [
          JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'fix' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'src/app.js' } }] }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: badCmd } }] })
        ]
      : hookPath === CLAUDE_HOOK
        ? [
            JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix' } }),
            JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/app.js' } }] } }),
            JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: badCmd } }] } })
          ]
        : [
            JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
            JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/app.js\n*** End Patch' } }),
            JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: badCmd }) } })
          ];
    fs.writeFileSync(t, lines.join('\n'));
    const blocked = runHook(
      hookPath === HOOK
        ? { terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: t }
        : { stop_hook_active: false, transcript_path: t },
      cfg,
      hookPath,
      { REVIEW_GATE_PACKET_DIR: packetRoot }
    );
    assert.equal(blocked.decision, hookPath === HOOK ? 'continue' : 'block', `${binName}: REVIEW_GATE_TASK must be blocked`);
  }

  // 4) Unwritable/file REVIEW_GATE_PACKET_DIR must not crash --dry-run or --run with user packet
  const badPacketRootFile = path.join(dir, 'not-a-dir');
  fs.writeFileSync(badPacketRootFile, 'x');
  const safeDryBadRoot = spawnSync(
    process.execPath,
    [HOOK, '--run', '--dry-run', '--packet', userPacket],
    {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: agyCfg, REVIEW_GATE_PACKET_DIR: badPacketRootFile })
    }
  );
  assert.equal(safeDryBadRoot.status, 0, safeDryBadRoot.stderr);

  // 5) Relative packetData.files resolve against packetData.cwd even with --cwd override; empty --cwd / whitespace packet.cwd handled safely
  const otherDir = path.join(dir, 'other-dir');
  fs.mkdirSync(otherDir, { recursive: true });
  const relPacket = path.join(dir, 'rel-packet.json');
  fs.writeFileSync(relPacket, JSON.stringify({ cwd: repoDir, files: ['main.js'], userRequest: 'rel check' }));
  const relOverrideDry = JSON.parse(spawnSync(
    process.execPath,
    [HOOK, '--run', '--dry-run', '--cwd', otherDir, '--packet', relPacket],
    { encoding: 'utf8', env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: agyCfg }) }
  ).stdout);
  assert.ok(relOverrideDry.prompt.includes('=== GIT DIFF ==='), 'relative packet files must resolve against packetData.cwd');
  assert.ok(!relOverrideDry.prompt.includes('FILE (deleted/missing)'), 'relative packet files must not break under --cwd override');

  const emptyCwdFlagDry = JSON.parse(spawnSync(
    process.execPath,
    [HOOK, '--run', '--dry-run', '--cwd', '--packet', relPacket],
    { encoding: 'utf8', env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: agyCfg }) }
  ).stdout);
  assert.equal(fs.realpathSync(emptyCwdFlagDry.cwd), fs.realpathSync(repoDir));

  const wsCwdPacket = path.join(dir, 'ws-cwd-packet.json');
  fs.writeFileSync(wsCwdPacket, JSON.stringify({ cwd: '   ', files: [path.join(repoDir, 'main.js')], userRequest: 'ws check' }));
  const wsCwdDry = JSON.parse(spawnSync(
    process.execPath,
    [HOOK, '--run', '--dry-run', '--packet', wsCwdPacket],
    { cwd: repoDir, encoding: 'utf8', env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: agyCfg }) }
  ).stdout);
  assert.equal(fs.realpathSync(wsCwdDry.cwd), fs.realpathSync(repoDir));
});

test('thinking streaming across agy transcript-tail, claude dedup, codex Reasoning, opencode message.part.updated/<think>, and post-review reporting', async () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const v = 1;\n');
  const realRepoDir = fs.realpathSync(repoDir);
  const wsKey = crypto.createHash('sha1').update(process.platform === 'win32' ? realRepoDir.toLowerCase() : realRepoDir).digest('hex').slice(0, 12);
  const isolatedTmp = path.join(dir, 'tmp');
  fs.mkdirSync(isolatedTmp, { recursive: true });
  const tmpEnv = { TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp };
  const agyLiveFile = path.join(isolatedTmp, `agy-review-gate-live-${wsKey}.json`);
  const claudeLiveFile = path.join(isolatedTmp, `claude-review-gate-live-${wsKey}.json`);

  try {
    // 0) --dry-run must NOT create live HUD status files
    const agyCfg = path.join(dir, 'agy.json');
    fs.writeFileSync(agyCfg, JSON.stringify({ enabled: true, model: 'gemini-4-neon-xhigh' }));
    const claudeCfg = path.join(dir, 'claude.json');
    fs.writeFileSync(claudeCfg, JSON.stringify({ enabled: true, model: 'claude-opus-5' }));
    const dryAgy = spawnSync(process.execPath, [HOOK, '--run', '--dry-run', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { ...tmpEnv, REVIEW_GATE_CONFIG: agyCfg })
    });
    assert.equal(dryAgy.status, 0, dryAgy.stderr);
    assert.equal(fs.existsSync(agyLiveFile), false, 'agy --dry-run must not write live HUD file');
    const dryClaude = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--dry-run', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { ...tmpEnv, REVIEW_GATE_CONFIG: claudeCfg })
    });
    assert.equal(dryClaude.status, 0, dryClaude.stderr);
    assert.equal(fs.existsSync(claudeLiveFile), false, 'claude --dry-run must not write live HUD file');

    // 1) Antigravity transcript-tail thinking + dedup against stream thinking_delta + Summary on stderr + live HUD JSON
    // Pre-seed corrupted live JSON to verify atomic writer recovers cleanly instead of locking out writes
    fs.writeFileSync(agyLiveFile, '{broken', 'utf8');
    const agyHome = path.join(dir, 'agy-home');
    const mockAgy = path.join(dir, 'mock-agy-think.mjs');
    fs.writeFileSync(mockAgy, [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'const convId = "conv-think-1";',
      'const logDir = path.join(process.env.USERPROFILE || process.env.HOME, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");',
      'fs.mkdirSync(logDir, { recursive: true });',
      'const tPath = path.join(logDir, "transcript.jsonl");',
      'console.log(JSON.stringify({ event: "init", conversation_id: convId, init: { model: "gemini-4-neon-xhigh" } }));',
      'fs.writeFileSync(tPath, JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", thinking: "Transcript thought step one checking diff", model: "gemini-4-neon-xhigh" }) + "\\n");',
      'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "DONE", usage: { thinking_tokens: 120, output_tokens: 15 } } }));',
      'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 2, step_type: "thinking", thinking_delta: "", thinking: "Fallback non-empty thought step two" } }));',
      'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 3, step_type: "thinking", thinking_delta: "Streamed first step three" } }));',
      'setTimeout(() => {',
      '  fs.appendFileSync(tPath, JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", thinking: "Streamed first step three", model: "gemini-4-neon-xhigh" }) + "\\n");',
      '  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "OK — no issues", usage: { thinking_tokens: 120, output_tokens: 15 } } }));',
      '}, 80);'
    ].join('\n'));
    const agyShim = path.join(dir, process.platform === 'win32' ? 'mock-agy-think.cmd' : 'mock-agy-think.sh');
    if (process.platform === 'win32') fs.writeFileSync(agyShim, `@echo off\r\n"${process.execPath}" "${mockAgy}" %*\r\n`);
    else { fs.writeFileSync(agyShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockAgy}" "$@"\n`); fs.chmodSync(agyShim, 0o755); }

    const agyRes = spawnSync(process.execPath, [HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, {
        ...tmpEnv,
        HOME: agyHome,
        USERPROFILE: agyHome,
        REVIEW_GATE_CONFIG: agyCfg,
        REVIEW_GATE_AGY_BIN: agyShim,
        REVIEW_GATE_THINK_POLL_MS: '50'
      })
    });
    assert.equal(agyRes.status, 0, agyRes.stderr);
    assert.equal(agyRes.stdout.trim(), 'OK — no issues');
    assert.ok(agyRes.stderr.includes('Thinking (step #1): Transcript thought step one checking diff'), agyRes.stderr);
    assert.ok(agyRes.stderr.includes('Fallback non-empty thought step two'), agyRes.stderr);
    assert.equal(agyRes.stderr.match(/Streamed first step three/g)?.length || 0, 1, 'streamed thinking must not duplicate delayed transcript thinking');
    assert.ok(agyRes.stderr.includes('[Review Gate] Summary: OK — no issues'), agyRes.stderr);
    const agyLiveJson = JSON.parse(fs.readFileSync(agyLiveFile, 'utf8'));
    const agyRunEntry = Object.values(agyLiveJson.runs || {})[0];
    assert.equal(agyRunEntry?.status, 'done');
    assert.equal(agyRunEntry?.verdict, 'OK — no issues');
    assert.ok(agyRunEntry?.lastThinking?.includes('Streamed first step three'));
    assert.ok(Number.isFinite(agyRunEntry?.finishedAt));

    // 2) Claude thinking dedup (message.id + block.id) + content_block_start/stop + reasoning + Summary with quoted OK + live HUD JSON
    // Pre-seed runs:null live JSON to verify writer guards null without crashing Object.entries
    fs.writeFileSync(claudeLiveFile, JSON.stringify({ version: 1, runs: null }), 'utf8');
    const mockClaude = path.join(dir, 'mock-claude-think.mjs');
    fs.writeFileSync(mockClaude, [
      'console.log(JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5" }));',
      'console.log(JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: "msg-c1" } } }));',
      'console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "thinking" } } }));',
      'console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Claude delta thought" } } }));',
      'console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_stop" } }));',
      'console.log(JSON.stringify({ type: "assistant", message: { id: "msg-c1", content: [{ type: "thinking", thinking: "Claude delta thought" }, { type: "tool_use", id: "tu-1", name: "Read", input: { file_path: "app.js" } }] } }));',
      'console.log(JSON.stringify({ type: "assistant", message: { id: "msg-c1", content: [{ type: "tool_use", id: "tu-1", name: "Read", input: { file_path: "app.js" } }] } }));',
      'console.log(JSON.stringify({ type: "assistant", message: { id: "msg-c2", content: [{ type: "reasoning", text: "Claude non-streamed reasoning" }] } }));',
      'console.log(JSON.stringify({ type: "result", result: "[High] app.js:1 sample bug\\nOK — no issues was wrongly quoted" }));'
    ].join('\n'));
    const claudeShim = path.join(dir, process.platform === 'win32' ? 'mock-claude-think.cmd' : 'mock-claude-think.sh');
    if (process.platform === 'win32') fs.writeFileSync(claudeShim, `@echo off\r\n"${process.execPath}" "${mockClaude}" %*\r\n`);
    else { fs.writeFileSync(claudeShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockClaude}" "$@"\n`); fs.chmodSync(claudeShim, 0o755); }

    const claudeRes = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { ...tmpEnv, REVIEW_GATE_CONFIG: claudeCfg, REVIEW_GATE_CLAUDE_BIN: claudeShim })
    });
    assert.equal(claudeRes.status, 0, claudeRes.stderr);
    assert.equal(claudeRes.stderr.match(/Claude delta thought/g)?.length || 0, 1, 'Claude thinking_delta + assistant block must not duplicate');
    assert.ok(claudeRes.stderr.includes('reads: 1,'), claudeRes.stderr);
    assert.ok(claudeRes.stderr.includes('Claude non-streamed reasoning'), claudeRes.stderr);
    assert.ok(claudeRes.stderr.includes('[Review Gate] Summary: Issues found (Critical: 0, High: 1, Medium: 0)'), claudeRes.stderr);
    const claudeLiveJson = JSON.parse(fs.readFileSync(claudeLiveFile, 'utf8'));
    const claudeRunEntry = Object.values(claudeLiveJson.runs || {})[0];
    assert.equal(claudeRunEntry?.status, 'done');
    assert.equal(claudeRunEntry?.reads, 1);
    assert.equal(claudeRunEntry?.verdict, 'Issues found (Critical: 0, High: 1, Medium: 0)');
    assert.ok(claudeRunEntry?.lastThinking?.includes('Claude non-streamed reasoning'));

    // 3) Codex capitalized Reasoning + summary_text + cumulative dedup + response_item
    const codexCfg = path.join(dir, 'codex.json');
    fs.writeFileSync(codexCfg, JSON.stringify({ enabled: true, model: 'codex-5' }));
    const mockCodex = path.join(dir, 'mock-codex-think.mjs');
    fs.writeFileSync(mockCodex, [
      'console.log(JSON.stringify({ type: "turn.started" }));',
      'console.log(JSON.stringify({ type: "item.started", item: { id: "rs_1", type: "Reasoning" } }));',
      'console.log(JSON.stringify({ type: "item.updated", item: { id: "rs_1", type: "Reasoning", summary_text: ["Checking"] } }));',
      'console.log(JSON.stringify({ type: "item.completed", item: { id: "rs_1", type: "Reasoning", summary_text: ["Checking Codex reasoning"] } }));',
      'console.log(JSON.stringify({ type: "response_item", payload: { id: "rs_2", type: "reasoning", summary: [{ type: "summary_text", text: "Second Codex thought" }] } }));',
      'console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "OK — no issues" } }));',
      'console.log(JSON.stringify({ type: "turn.completed" }));'
    ].join('\n'));
    const codexShim = path.join(dir, process.platform === 'win32' ? 'mock-codex-think.cmd' : 'mock-codex-think.sh');
    if (process.platform === 'win32') fs.writeFileSync(codexShim, `@echo off\r\n"${process.execPath}" "${mockCodex}" %*\r\n`);
    else { fs.writeFileSync(codexShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockCodex}" "$@"\n`); fs.chmodSync(codexShim, 0o755); }

    const codexRes = spawnSync(process.execPath, [CODEX_HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: codexCfg, REVIEW_GATE_CODEX_BIN: codexShim })
    });
    assert.equal(codexRes.status, 0, codexRes.stderr);
    assert.ok(codexRes.stderr.includes('Checking Codex reasoning'), codexRes.stderr);
    assert.ok(codexRes.stderr.includes('Second Codex thought'), codexRes.stderr);
    assert.doesNotMatch(codexRes.stderr, /reasoning reasoning/);
    assert.ok(codexRes.stderr.includes('[Review Gate] Summary: OK — no issues'), codexRes.stderr);

    // 4) OpenCode message.part.updated + cumulative part.id dedup + step_finish + <think> tag stripping
    const ocCfg = path.join(dir, 'oc.json');
    fs.writeFileSync(ocCfg, JSON.stringify({ enabled: true, model: 'custom/claude-opus-5' }));
    const mockOc = path.join(dir, 'mock-oc-think.mjs');
    fs.writeFileSync(mockOc, [
      'console.log(JSON.stringify({ type: "message.part.updated", properties: { part: { id: "p1", type: "reasoning", text: "OpenCode cumul" } } }));',
      'console.log(JSON.stringify({ type: "message.part.updated", properties: { part: { id: "p1", type: "reasoning", text: "OpenCode cumulative thought", time: { end: 123 } } } }));',
      'console.log(JSON.stringify({ type: "message.part.updated", properties: { part: { id: "pt1", type: "text", text: "<" } } }));',
      'console.log(JSON.stringify({ type: "message.part.updated", properties: { delta: "think>Hidden split", part: { id: "pt1", type: "text", text: "<think>Hidden split" } } }));',
      'console.log(JSON.stringify({ type: "message.part.updated", properties: { delta: "</", part: { id: "pt1", type: "text", text: "<think>Hidden split</" } } }));',
      'console.log(JSON.stringify({ type: "message.part.updated", properties: { delta: "think>OK — ", part: { id: "pt1", type: "text", text: "<think>Hidden split</think>OK — " } } }));',
      'console.log(JSON.stringify({ type: "message.part.updated", properties: { part: { id: "pt1", type: "text", text: "<think>Hidden split</think>OK — no issues" } } }));',
      'console.log(JSON.stringify({ type: "step_finish", part: { type: "step-finish", tokens: { reasoning: 42, output: 8 } } }));'
    ].join('\n'));
    const ocShim = path.join(dir, process.platform === 'win32' ? 'mock-oc-think.cmd' : 'mock-oc-think.sh');
    if (process.platform === 'win32') fs.writeFileSync(ocShim, `@echo off\r\n"${process.execPath}" "${mockOc}" %*\r\n`);
    else { fs.writeFileSync(ocShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockOc}" "$@"\n`); fs.chmodSync(ocShim, 0o755); }

    const ocRes = spawnSync(process.execPath, [OPENCODE_RUNNER, '--run', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { OPENCODE_REVIEW_GATE_CONFIG: ocCfg, REVIEW_GATE_OPENCODE_BIN: ocShim })
    });
    assert.equal(ocRes.status, 0, ocRes.stderr);
    assert.equal(ocRes.stdout.trim(), 'OK — no issues', 'stdout must strip split <think>...</think> and deduplicate message.part.updated snapshots');
    assert.ok(ocRes.stderr.includes('OpenCode cumulative thought'), ocRes.stderr);
    assert.ok(ocRes.stderr.includes('Hidden split'), ocRes.stderr);
    assert.ok(ocRes.stderr.includes('reasoning: 42 tok'), ocRes.stderr);
    assert.ok(ocRes.stderr.includes('[Review Gate] Summary: OK — no issues'), ocRes.stderr);

    // 5) All 5 Stop/idle hooks enforce step 4 natural-language post-review reporting & same-turn auto-fix
    for (const hookFile of [HOOK, CLAUDE_HOOK, CODEX_HOOK, OPENCODE_PLUGIN, path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate.ts')]) {
      const src = fs.readFileSync(hookFile, 'utf8');
      assert.ok(src.includes('4) Ngay sau khi có kết quả review, agent chính PHẢI hiển thị cho người dùng bằng ngôn ngữ tự nhiên'), hookFile);
      assert.ok(src.includes('TRONG CÙNG LƯỢT với lệnh gọi tool sửa file đầu tiên'), hookFile);
      assert.ok(src.includes('TUYỆT ĐỐI KHÔNG dừng lại giữa chừng để hỏi người dùng xác nhận'), hookFile);
    }

    // 6) instructions.md and all 8 advisor/SKILL.md files enforce same-turn summary + auto-fix without asking confirmation
    const instrSrc = fs.readFileSync(path.join(ROOT, 'templates', 'common', 'instructions.md'), 'utf8');
    assert.ok(instrSrc.includes('in the SAME turn alongside your first file-editing tool call'), 'instructions.md must enforce same-turn summary + edit');
    assert.ok(instrSrc.includes('never pause to ask confirmation'), 'instructions.md must forbid pausing to ask confirmation');
    for (const agentDir of ['antigravity', 'claude', 'codex', 'omp', 'opencode', 'dsh', 'goose', 'roo']) {
      const skillPath = path.join(ROOT, 'templates', agentDir, 'skills', 'advisor', 'SKILL.md');
      const skillSrc = fs.readFileSync(skillPath, 'utf8');
      assert.ok(skillSrc.includes('in the same turn alongside its first edit tool call'), skillPath);
      assert.ok(skillSrc.includes('without pausing to ask for user confirmation'), skillPath);
    }
  } finally {
    // Isolated under makeTempDir() (trashed by after()).
  }
});

test('antigravity Stop hook nudges once when latest review has unresolved findings and allows stop on OK or second stop', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  const tmpDir = path.join(dir, 'tmp');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 1;\n');
  const cfgPath = path.join(dir, 'review-gate.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, models: ['inherit'] }));

  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const now = Date.now();
  fs.writeFileSync(transcriptPath, [
    JSON.stringify({ type: 'USER_INPUT', content: 'fix app.js', created_at: new Date(now - 5000).toISOString() }),
    JSON.stringify({ type: 'ASSISTANT', created_at: new Date(now - 3000).toISOString(), tool_calls: [{ name: 'edit_file', args: { Path: path.join(repoDir, 'app.js') } }] }),
    JSON.stringify({ type: 'ASSISTANT', created_at: new Date(now - 1000).toISOString(), tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Independent Reviewer' } }] })
  ].join('\n') + '\n');

  const realRepoDir = fs.realpathSync(repoDir);
  const wsKey = crypto.createHash('sha1').update(process.platform === 'win32' ? realRepoDir.toLowerCase() : realRepoDir).digest('hex').slice(0, 12);
  const reportFile = path.join(tmpDir, `agy-review-gate-report-${wsKey}.json`);
  const convId = 'conv-autofix-test-1';
  const payload = JSON.stringify({ cwd: repoDir, transcriptPath, conversationId: convId, terminationReason: 'NO_TOOL_CALL' });
  const env = isolatedRunEnv(dir, {
    REVIEW_GATE_CONFIG: cfgPath,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir
  });

  // 1) Unresolved findings -> Stop hook must return decision: 'continue'
  fs.writeFileSync(reportFile, JSON.stringify({
    version: 1,
    reports: [{
      id: 'rep-findings-1',
      status: 'done',
      verdict: 'Issues found (High: 1)',
      text: '- [High] app.js:1 — bug',
      createdAt: now,
      conversationId: convId
    }]
  }));
  const res1 = spawnSync(process.execPath, [HOOK], { input: payload, encoding: 'utf8', env });
  assert.equal(res1.status, 0, res1.stderr);
  const out1 = JSON.parse(res1.stdout.trim());
  assert.equal(out1.decision, 'continue', 'Stop hook must nudge when latest review has unresolved findings');
  assert.ok(out1.reason.includes('TUYỆT ĐỐI KHÔNG dừng lại hỏi xác nhận'), out1.reason);

  // 2) Second stop for the exact same report ID -> allow stop (no infinite loop)
  const res2 = spawnSync(process.execPath, [HOOK], { input: payload, encoding: 'utf8', env });
  assert.equal(res2.status, 0, res2.stderr);
  assert.deepEqual(JSON.parse(res2.stdout.trim()), {}, 'Second stop for same report ID must not loop infinitely');

  // 3) Newer OK — no issues supersedes older unresolved report -> allow stop immediately
  fs.writeFileSync(reportFile, JSON.stringify({
    version: 1,
    reports: [
      {
        id: 'rep-findings-unseen',
        status: 'done',
        verdict: 'Issues found (High: 1)',
        text: '- [High] app.js:1 — old bug',
        createdAt: now + 500,
        conversationId: convId
      },
      {
        id: 'rep-ok-2',
        status: 'done',
        verdict: 'OK — no issues',
        text: 'OK — no issues',
        createdAt: now + 1000,
        conversationId: convId
      }
    ]
  }));
  const res3 = spawnSync(process.execPath, [HOOK], { input: payload, encoding: 'utf8', env });
  assert.equal(res3.status, 0, res3.stderr);
  assert.deepEqual(JSON.parse(res3.stdout.trim()), {}, 'Newer OK — no issues must supersede older findings and allow stop');

  // 4) Runner error (status: 'error') -> must NOT nudge to edit code
  fs.writeFileSync(reportFile, JSON.stringify({
    version: 1,
    reports: [{
      id: 'rep-err-3',
      status: 'error',
      verdict: 'Error (exit 1)',
      text: 'runner failed',
      createdAt: now + 2000,
      conversationId: convId
    }]
  }));
  const res4 = spawnSync(process.execPath, [HOOK], { input: payload, encoding: 'utf8', env });
  assert.equal(res4.status, 0, res4.stderr);
  assert.deepEqual(JSON.parse(res4.stdout.trim()), {}, 'Runner error must not nudge to edit code');
});

test('all 4 CLI runners omit [Review Gate] Summary: when child exits non-zero after partial output', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const v = 1;\n');
  const realRepoDir = fs.realpathSync(repoDir);
  const wsKey = crypto.createHash('sha1').update(process.platform === 'win32' ? realRepoDir.toLowerCase() : realRepoDir).digest('hex').slice(0, 12);
  const tmpFail = path.join(dir, 'tmp-fail');
  const tmpStreamErr = path.join(dir, 'tmp-stream-err');
  fs.mkdirSync(tmpFail, { recursive: true });
  fs.mkdirSync(tmpStreamErr, { recursive: true });
  const failTmpEnv = { TMPDIR: tmpFail, TEMP: tmpFail, TMP: tmpFail };
  const streamErrTmpEnv = { TMPDIR: tmpStreamErr, TEMP: tmpStreamErr, TMP: tmpStreamErr };
  const agyLiveFile = path.join(tmpFail, `agy-review-gate-live-${wsKey}.json`);
  const claudeLiveFile = path.join(tmpFail, `claude-review-gate-live-${wsKey}.json`);
  const agyStreamErrLiveFile = path.join(tmpStreamErr, `agy-review-gate-live-${wsKey}.json`);
  const claudeStreamErrLiveFile = path.join(tmpStreamErr, `claude-review-gate-live-${wsKey}.json`);

  const writeShim = (name, jsBody) => {
    const jsPath = path.join(dir, `${name}.mjs`);
    fs.writeFileSync(jsPath, jsBody);
    const shimPath = path.join(dir, process.platform === 'win32' ? `${name}.cmd` : `${name}.sh`);
    if (process.platform === 'win32') {
      fs.writeFileSync(shimPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`);
    } else {
      fs.writeFileSync(shimPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`);
      fs.chmodSync(shimPath, 0o755);
    }
    return shimPath;
  };

  try {
    const agyCfg = path.join(dir, 'agy.json');
    fs.writeFileSync(agyCfg, JSON.stringify({ enabled: true, model: 'gemini-4-neon-xhigh' }));
    const agyShim = writeShim('agy-fail', [
      'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, text_delta: "OK — no issues" } }));',
      'process.exit(1);'
    ].join('\n'));
    const agyFail = spawnSync(process.execPath, [HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { ...failTmpEnv, REVIEW_GATE_CONFIG: agyCfg, REVIEW_GATE_AGY_BIN: agyShim })
    });
    assert.equal(agyFail.status, 1);
    assert.ok(!agyFail.stderr.includes('[Review Gate] Summary:'), agyFail.stderr);
    const agyErrJson = JSON.parse(fs.readFileSync(agyLiveFile, 'utf8'));
    assert.equal(Object.values(agyErrJson.runs || {})[0]?.status, 'error');

    const claudeCfg = path.join(dir, 'claude.json');
    fs.writeFileSync(claudeCfg, JSON.stringify({ enabled: true, model: 'claude-opus-5' }));
    const claudeShim = writeShim('claude-fail', [
      'console.log(JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "OK — no issues" }] } }));',
      'process.exit(1);'
    ].join('\n'));
    const claudeFail = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { ...failTmpEnv, REVIEW_GATE_CONFIG: claudeCfg, REVIEW_GATE_CLAUDE_BIN: claudeShim })
    });
    assert.equal(claudeFail.status, 1);
    assert.ok(!claudeFail.stderr.includes('[Review Gate] Summary:'), claudeFail.stderr);
    const claudeErrJson = JSON.parse(fs.readFileSync(claudeLiveFile, 'utf8'));
    assert.equal(Object.values(claudeErrJson.runs || {})[0]?.status, 'error');

    const codexCfg = path.join(dir, 'codex.json');
    fs.writeFileSync(codexCfg, JSON.stringify({ enabled: true, model: 'codex-5' }));
    const codexShim = writeShim('codex-fail', [
      'console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "OK — no issues" } }));',
      'process.exit(1);'
    ].join('\n'));
    const codexFail = spawnSync(process.execPath, [CODEX_HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { ...failTmpEnv, REVIEW_GATE_CONFIG: codexCfg, REVIEW_GATE_CODEX_BIN: codexShim })
    });
    assert.equal(codexFail.status, 1);
    assert.ok(!codexFail.stderr.includes('[Review Gate] Summary:'), codexFail.stderr);

    const ocCfg = path.join(dir, 'oc.json');
    fs.writeFileSync(ocCfg, JSON.stringify({ enabled: true, model: 'custom/claude-opus-5' }));
    const ocShim = writeShim('oc-fail', [
      'console.log(JSON.stringify({ type: "message.part.updated", properties: { part: { id: "pt1", type: "text", text: "OK — no issues" } } }));',
      'process.exit(1);'
    ].join('\n'));
    const ocFail = spawnSync(process.execPath, [OPENCODE_RUNNER, '--run', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { ...failTmpEnv, OPENCODE_REVIEW_GATE_CONFIG: ocCfg, REVIEW_GATE_OPENCODE_BIN: ocShim })
    });
    assert.equal(ocFail.status, 1);
    assert.ok(!ocFail.stderr.includes('[Review Gate] Summary:'), ocFail.stderr);

    // Stream-level error with child exit 0 must NOT write misleading "Error (exit 0)" verdict
    const agyStreamErrShim = writeShim('agy-stream-err', [
      'console.log(JSON.stringify({ event: "error", error: "stream failed" }));'
    ].join('\n'));
    const agyStreamErr = spawnSync(process.execPath, [HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { ...streamErrTmpEnv, REVIEW_GATE_CONFIG: agyCfg, REVIEW_GATE_AGY_BIN: agyStreamErrShim })
    });
    assert.equal(agyStreamErr.status, 1);
    const agyStreamErrJson = JSON.parse(fs.readFileSync(agyStreamErrLiveFile, 'utf8'));
    const agyStreamErrRun = Object.values(agyStreamErrJson.runs || {})[0];
    assert.equal(agyStreamErrRun?.status, 'error');
    assert.equal(agyStreamErrRun?.verdict, 'Review error');
    assert.notEqual(agyStreamErrRun?.verdict, 'Error (exit 0)');

    const claudeStreamErrShim = writeShim('claude-stream-err', [
      'console.log(JSON.stringify({ type: "result", is_error: true, error: "api failed" }));'
    ].join('\n'));
    const claudeStreamErr = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8',
      env: isolatedRunEnv(dir, { ...streamErrTmpEnv, REVIEW_GATE_CONFIG: claudeCfg, REVIEW_GATE_CLAUDE_BIN: claudeStreamErrShim })
    });
    assert.equal(claudeStreamErr.status, 1);
    const claudeStreamErrJson = JSON.parse(fs.readFileSync(claudeStreamErrLiveFile, 'utf8'));
    const claudeStreamErrRun = Object.values(claudeStreamErrJson.runs || {})[0];
    assert.equal(claudeStreamErrRun?.status, 'error');
    assert.equal(claudeStreamErrRun?.verdict, 'Review error');
    assert.notEqual(claudeStreamErrRun?.verdict, 'Error (exit 0)');

    // Non-fatal !renamed path when live target is a directory (both agy & claude hooks)
    const agyOkShim = writeShim('agy-ok-dir', [
      'console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "OK — no issues" } }));'
    ].join('\n'));
    const claudeOkShim = writeShim('claude-ok-dir', [
      'console.log(JSON.stringify({ type: "result", result: "OK — no issues" }));'
    ].join('\n'));

    const isoHome = path.join(dir, 'iso-home');
    const isoTmp = path.join(isoHome, 'tmp');
    fs.mkdirSync(isoTmp, { recursive: true });
    const isoEnvBase = isolatedRunEnv(dir, {
      HOME: isoHome,
      USERPROFILE: isoHome,
      XDG_DATA_HOME: path.join(isoHome, 'xdg'),
      LOCALAPPDATA: path.join(isoHome, 'localappdata'),
      TMPDIR: isoTmp,
      TEMP: isoTmp,
      TMP: isoTmp,
      REVIEW_GATE_PACKET_DIR: path.join(isoHome, 'packets')
    });
    const isoAgyLiveFile = path.join(isoTmp, path.basename(agyLiveFile));
    const isoClaudeLiveFile = path.join(isoTmp, path.basename(claudeLiveFile));

    for (const [hookPath, cfgPath, binEnv, binShim, liveTarget] of [
      [HOOK, agyCfg, 'REVIEW_GATE_AGY_BIN', agyOkShim, isoAgyLiveFile],
      [CLAUDE_HOOK, claudeCfg, 'REVIEW_GATE_CLAUDE_BIN', claudeOkShim, isoClaudeLiveFile]
    ]) {
      const subTmp = path.join(isoHome, `dir-${path.basename(liveTarget)}`);
      const subTarget = path.join(subTmp, path.basename(liveTarget));
      fs.mkdirSync(subTarget, { recursive: true });
      const dirRes = spawnSync(process.execPath, [hookPath, '--run', '--cwd', repoDir, '--files', 'app.js'], {
        encoding: 'utf8',
        env: { ...isoEnvBase, TMPDIR: subTmp, TEMP: subTmp, TMP: subTmp, REVIEW_GATE_CONFIG: cfgPath, [binEnv]: binShim }
      });
      assert.equal(dirRes.status, 0, dirRes.stderr);
      assert.equal(fs.lstatSync(subTarget).isDirectory(), true);
      const leftoverTmps = fs.readdirSync(subTmp).filter((n) => n.endsWith('.tmp'));
      assert.deepEqual(leftoverTmps, [], `no orphaned .tmp files must remain under ${subTmp}`);
    }

    // Real EPERM fallback tests via ESM fs stub: positive win32, symlink refusal, & non-win32 refusal (both agy & claude)
    for (const [hookPath, cfgPath, binEnv, binShim, liveTarget] of [
      [HOOK, agyCfg, 'REVIEW_GATE_AGY_BIN', agyOkShim, isoAgyLiveFile],
      [CLAUDE_HOOK, claudeCfg, 'REVIEW_GATE_CLAUDE_BIN', claudeOkShim, isoClaudeLiveFile]
    ]) {
      // A) Positive win32 EPERM fallback on regular file
      const posTmp = path.join(isoHome, `pos-${path.basename(liveTarget)}`);
      const posTarget = path.join(posTmp, path.basename(liveTarget));
      fs.mkdirSync(posTmp, { recursive: true });
      fs.writeFileSync(posTarget, JSON.stringify({ version: 1, runs: {}, sentinel: true }), 'utf8');
      const winPosHarness = [
        'import fs from "node:fs";',
        'import path from "node:path";',
        `const target = ${JSON.stringify(posTarget)};`,
        'const origPlatform = process.platform;',
        'const isWin = origPlatform === "win32";',
        'const norm = (p) => (isWin ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));',
        'const origRename = fs.renameSync;',
        'const origWrite = fs.writeFileSync;',
        'const origStdoutWrite = process.stdout.write.bind(process.stdout);',
        'let inWinPos = false;',
        'fs.renameSync = (src, dst) => {',
        '  if (norm(dst) === norm(target)) {',
        '    const body = fs.readFileSync(src, "utf8");',
        '    if (body.includes("\\"status\\":\\"done\\"")) {',
        '      Object.defineProperty(process, "platform", { value: "win32", configurable: true });',
        '      inWinPos = true;',
        '      process.stderr.write("WIN32_POS_EPERM_HIT\\n");',
        '      const err = new Error("EPERM"); err.code = "EPERM"; throw err;',
        '    }',
        '  }',
        '  return origRename(src, dst);',
        '};',
        'fs.writeFileSync = (p, data, opts) => {',
        '  if (inWinPos && norm(p) === norm(target)) {',
        '    process.stderr.write("WIN32_POS_DIRECT_WRITE\\n");',
        '    const r = origWrite(p, data, opts);',
        '    Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });',
        '    return r;',
        '  }',
        '  return origWrite(p, data, opts);',
        '};',
        'process.stdout.write = (...args) => {',
        '  if (inWinPos) Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });',
        '  return origStdoutWrite(...args);',
        '};',
        `process.argv = [process.execPath, ${JSON.stringify(hookPath)}, "--run", "--cwd", ${JSON.stringify(repoDir)}, "--files", "app.js"];`,
        `await import(${JSON.stringify(pathToFileURL(hookPath).href)});`
      ].join('\n');
      const winPosRes = spawnSync(process.execPath, ['--input-type=module', '-e', winPosHarness], {
        encoding: 'utf8',
        env: { ...isoEnvBase, TMPDIR: posTmp, TEMP: posTmp, TMP: posTmp, REVIEW_GATE_CONFIG: cfgPath, [binEnv]: binShim }
      });
      assert.equal(winPosRes.status, 0, winPosRes.stderr);
      assert.ok(winPosRes.stderr.includes('WIN32_POS_EPERM_HIT'), winPosRes.stderr);
      assert.ok(winPosRes.stderr.includes('WIN32_POS_DIRECT_WRITE'), winPosRes.stderr);
      const winPosData = JSON.parse(fs.readFileSync(posTarget, 'utf8'));
      const winPosRun = Object.values(winPosData.runs || {})[0];
      assert.equal(winPosRun?.status, 'done');
      assert.equal(winPosRun?.verdict, 'OK — no issues');

      // B) Cross-OS win32 EPERM symlink refusal check
      const symTmp = path.join(isoHome, `sym-${path.basename(liveTarget)}`);
      const symTarget = path.join(symTmp, path.basename(liveTarget));
      fs.mkdirSync(symTmp, { recursive: true });
      const symlinkHarness = [
        'import fs from "node:fs";',
        'import path from "node:path";',
        `const target = ${JSON.stringify(symTarget)};`,
        'const origPlatform = process.platform;',
        'const isWin = origPlatform === "win32";',
        'const norm = (p) => (isWin ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));',
        'const origRename = fs.renameSync;',
        'const origLstat = fs.lstatSync;',
        'const origWrite = fs.writeFileSync;',
        'const origStdoutWrite = process.stdout.write.bind(process.stdout);',
        'let inSym = false;',
        'fs.renameSync = (src, dst) => {',
        '  if (norm(dst) === norm(target)) {',
        '    const body = fs.readFileSync(src, "utf8");',
        '    if (body.includes("\\"status\\":\\"done\\"")) {',
        '      Object.defineProperty(process, "platform", { value: "win32", configurable: true });',
        '      inSym = true;',
        '      process.stderr.write("RENAME_EPERM_HIT\\n");',
        '      const err = new Error("EPERM"); err.code = "EPERM"; throw err;',
        '    }',
        '  }',
        '  return origRename(src, dst);',
        '};',
        'fs.lstatSync = (p, opts) => {',
        '  if (inSym && norm(p) === norm(target)) {',
        '    process.stderr.write("SYMLINK_LSTAT_CHECKED\\n");',
        '    Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });',
        '    return { isFile: () => false, isSymbolicLink: () => true };',
        '  }',
        '  return origLstat(p, opts);',
        '};',
        'fs.writeFileSync = (p, data, opts) => {',
        '  if (inSym && norm(p) === norm(target)) process.stderr.write("DIRECT_WRITE_DETECTED\\n");',
        '  return origWrite(p, data, opts);',
        '};',
        'process.stdout.write = (...args) => {',
        '  if (inSym) Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });',
        '  return origStdoutWrite(...args);',
        '};',
        `process.argv = [process.execPath, ${JSON.stringify(hookPath)}, "--run", "--cwd", ${JSON.stringify(repoDir)}, "--files", "app.js"];`,
        `await import(${JSON.stringify(pathToFileURL(hookPath).href)});`
      ].join('\n');
      const symRes = spawnSync(process.execPath, ['--input-type=module', '-e', symlinkHarness], {
        encoding: 'utf8',
        env: { ...isoEnvBase, TMPDIR: symTmp, TEMP: symTmp, TMP: symTmp, REVIEW_GATE_CONFIG: cfgPath, [binEnv]: binShim }
      });
      assert.equal(symRes.status, 0, symRes.stderr);
      assert.ok(symRes.stderr.includes('RENAME_EPERM_HIT'), symRes.stderr);
      assert.ok(symRes.stderr.includes('SYMLINK_LSTAT_CHECKED'), symRes.stderr);
      assert.ok(!symRes.stderr.includes('DIRECT_WRITE_DETECTED'), symRes.stderr);

      // C) Non-win32 EPERM refusal on regular file
      const nonWinTmp = path.join(isoHome, `nonwin-${path.basename(liveTarget)}`);
      const nonWinTarget = path.join(nonWinTmp, path.basename(liveTarget));
      fs.mkdirSync(nonWinTmp, { recursive: true });
      fs.writeFileSync(nonWinTarget, JSON.stringify({ version: 1, runs: {}, sentinel: true }), 'utf8');
      const nonWinHarness = [
        'import fs from "node:fs";',
        'import path from "node:path";',
        `const target = ${JSON.stringify(nonWinTarget)};`,
        'const origPlatform = process.platform;',
        'const isWin = origPlatform === "win32";',
        'const norm = (p) => (isWin ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));',
        'const origRename = fs.renameSync;',
        'const origLstat = fs.lstatSync;',
        'const origWrite = fs.writeFileSync;',
        'const origStdoutWrite = process.stdout.write.bind(process.stdout);',
        'let hitNonWin = false;',
        'fs.renameSync = (src, dst) => {',
        '  if (norm(dst) === norm(target)) {',
        '    const body = fs.readFileSync(src, "utf8");',
        '    if (body.includes("\\"status\\":\\"done\\"")) {',
        '      Object.defineProperty(process, "platform", { value: "linux", configurable: true });',
        '      hitNonWin = true;',
        '      process.stderr.write("NON_WIN32_EPERM_HIT\\n");',
        '      const err = new Error("EPERM"); err.code = "EPERM"; throw err;',
        '    }',
        '  }',
        '  return origRename(src, dst);',
        '};',
        'fs.lstatSync = (p, opts) => {',
        '  if (hitNonWin) Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });',
        '  return origLstat(p, opts);',
        '};',
        'fs.writeFileSync = (p, data, opts) => {',
        '  if (hitNonWin && norm(p) === norm(target)) process.stderr.write("NON_WIN32_DIRECT_WRITE\\n");',
        '  return origWrite(p, data, opts);',
        '};',
        'process.stdout.write = (...args) => {',
        '  if (hitNonWin) Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });',
        '  return origStdoutWrite(...args);',
        '};',
        `process.argv = [process.execPath, ${JSON.stringify(hookPath)}, "--run", "--cwd", ${JSON.stringify(repoDir)}, "--files", "app.js"];`,
        `await import(${JSON.stringify(pathToFileURL(hookPath).href)});`
      ].join('\n');
      const nonWinRes = spawnSync(process.execPath, ['--input-type=module', '-e', nonWinHarness], {
        encoding: 'utf8',
        env: { ...isoEnvBase, TMPDIR: nonWinTmp, TEMP: nonWinTmp, TMP: nonWinTmp, REVIEW_GATE_CONFIG: cfgPath, [binEnv]: binShim }
      });
      assert.equal(nonWinRes.status, 0, nonWinRes.stderr);
      assert.ok(nonWinRes.stderr.includes('NON_WIN32_EPERM_HIT'), nonWinRes.stderr);
      assert.ok(!nonWinRes.stderr.includes('NON_WIN32_DIRECT_WRITE'), nonWinRes.stderr);
      assert.ok(!fs.readFileSync(nonWinTarget, 'utf8').includes('"status":"done"'));
    }
  } finally {
    // Isolated under makeTempDir() (trashed by after()).
  }
});

test('review-gate regressions: synthetic turn filtering, bat cache flag bypass, safe PowerShell trash, Claude stream dedup, and conditional packet creation', async () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const ok = 1;\n');

  // 1) Claude isRealUserTurnStart & analyzeTurn ignore tool_result+<system-reminder>, <task-notification>, isSidechain, and USER_EXPLICIT synthetic messages
  const claudeT = path.join(dir, 'claude-syn.jsonl');
  fs.writeFileSync(claudeT, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'Real user task' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'app.js' } }] } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }, { type: 'text', text: '<system-reminder>hook note</system-reminder>' }] } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: '<task-notification>done</task-notification>' } }),
    JSON.stringify({ type: 'user', source: 'USER_EXPLICIT', message: { role: 'user', content: '<SYSTEM_MESSAGE>system injected</SYSTEM_MESSAGE>' } }),
    JSON.stringify({ type: 'user', isSidechain: true, message: { role: 'user', content: 'Sidechain prompt' } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'advisor-readonly' } }] } })
  ].join('\n'));
  const claudeCfgInherit = path.join(dir, 'claude-inherit.json');
  const claudeCfgSonnet = path.join(dir, 'claude-sonnet.json');
  const claudeCfgExact = path.join(dir, 'claude-exact.json');
  fs.writeFileSync(claudeCfgInherit, JSON.stringify({ enabled: true, model: 'inherit' }));
  fs.writeFileSync(claudeCfgSonnet, JSON.stringify({ enabled: true, model: 'sonnet' }));
  fs.writeFileSync(claudeCfgExact, JSON.stringify({ enabled: true, model: 'claude-opus-5-5' }));
  const pktRoot = path.join(dir, 'pkt-root');
  fs.mkdirSync(pktRoot, { recursive: true });
  const claudeStop = runHook({ stop_hook_active: false, transcript_path: claudeT }, claudeCfgInherit, CLAUDE_HOOK, { REVIEW_GATE_PACKET_DIR: pktRoot });
  assert.equal(claudeStop.decision, 'block', 'synthetic/sidechain entries must not clear Claude Stop review gate');
  // #7: inherit and tier configs must NOT create orphaned packet.json dirs
  assert.equal(fs.readdirSync(pktRoot).length, 0, 'Claude inherit must not write orphaned packet dirs');
  const claudeSonnetStop = runHook({ stop_hook_active: false, transcript_path: claudeT }, claudeCfgSonnet, CLAUDE_HOOK, { REVIEW_GATE_PACKET_DIR: pktRoot });
  assert.equal(claudeSonnetStop.decision, 'block');
  assert.equal(fs.readdirSync(pktRoot).length, 0, 'Claude sonnet tier must not write orphaned packet dirs');

  // 2) Antigravity isRealUserTurnStart ignores USER_EXPLICIT synthetic messages
  const agyT = path.join(dir, 'agy-syn.jsonl');
  fs.writeFileSync(agyT, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Real agy task' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', arguments: { Path: 'app.js' } }] }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<SYSTEM_MESSAGE>notice</SYSTEM_MESSAGE>' }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '[Review Gate] continuation' }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Stop hook blocked termination: retry' })
  ].join('\n'));
  const agyCfgExact = path.join(dir, 'agy-exact.json');
  fs.writeFileSync(agyCfgExact, JSON.stringify({ enabled: true, model: 'gemini-4-neon-xhigh' }));
  const agyStop = runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: agyT }, agyCfgExact, HOOK, { REVIEW_GATE_PACKET_DIR: pktRoot });
  assert.equal(agyStop.decision, 'continue', 'Antigravity USER_EXPLICIT synthetic prefixes must not truncate turn edits');
  const agyDry = JSON.parse(spawnSync(process.execPath, [HOOK, '--run', '--dry-run', '--cwd', repoDir, '--transcript', agyT, '--files', 'app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: agyCfgExact })
  }).stdout);
  assert.ok(agyDry.prompt.includes('Real agy task'));
  assert.ok(!agyDry.prompt.includes('system injected') && !agyDry.prompt.includes('Stop hook blocked termination:'));

  // 3) Codex --pre-tool blocks `bat --color never cache ...` while allowing `bat -- cache`
  for (const badBat of [
    'bat --color never cache --build --target /tmp/out',
    'bat --theme GitHub cache --clear'
  ]) {
    const r = spawnSync(process.execPath, [CODEX_HOOK, '--pre-tool'], {
      input: JSON.stringify({ tool_name: 'bash', tool_input: { command: badBat } }),
      encoding: 'utf8',
      env: { ...process.env, REVIEW_GATE_READONLY: '1' }
    });
    assert.equal(r.status, 2, badBat);
    assert.equal(JSON.parse(r.stdout).decision, 'block', badBat);
  }
  const okBat = spawnSync(process.execPath, [CODEX_HOOK, '--pre-tool'], {
    input: JSON.stringify({ tool_name: 'bash', tool_input: { command: 'bat -- cache' } }),
    encoding: 'utf8',
    env: { ...process.env, REVIEW_GATE_READONLY: '1' }
  });
  assert.equal(okBat.status, 0);
  assert.equal(okBat.stdout, '');

  // 4) Static PowerShell ConvertFrom-Json trash (no string interpolation) + Unicode O\u2019Brien dir handling
  for (const hookSrcPath of [HOOK, CLAUDE_HOOK, CODEX_HOOK, OPENCODE_RUNNER]) {
    const src = fs.readFileSync(hookSrcPath, 'utf8');
    assert.ok(!src.includes("DeleteDirectory('${"), `${hookSrcPath} must not interpolate paths into PowerShell`);
    assert.ok(!src.includes("DeleteFile('${"), `${hookSrcPath} must not interpolate paths into PowerShell`);
  }
  const smartQuotePktDir = path.join(dir, 'O\u2019Brien-packets', 'agy-review-gate-pkt-unicode');
  fs.mkdirSync(smartQuotePktDir, { recursive: true });
  const smartPkt = path.join(smartQuotePktDir, 'packet.json');
  fs.writeFileSync(smartPkt, JSON.stringify({ cwd: repoDir, files: ['app.js'], autoCleanup: true }));
  const mockAgyOk = path.join(dir, 'mock-agy-uni.mjs');
  fs.writeFileSync(mockAgyOk, 'console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "OK — no issues" } }));');
  const mockAgyUniShim = path.join(dir, process.platform === 'win32' ? 'mock-agy-uni.cmd' : 'mock-agy-uni.sh');
  if (process.platform === 'win32') fs.writeFileSync(mockAgyUniShim, `@echo off\r\n"${process.execPath}" "${mockAgyOk}" %*\r\n`);
  else { fs.writeFileSync(mockAgyUniShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockAgyOk}" "$@"\n`); fs.chmodSync(mockAgyUniShim, 0o755); }
  const uniRes = spawnSync(process.execPath, [HOOK, '--run', '--cwd', repoDir, '--packet', smartPkt], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: agyCfgExact, REVIEW_GATE_PACKET_DIR: path.dirname(smartQuotePktDir), REVIEW_GATE_AGY_BIN: mockAgyUniShim })
  });
  assert.equal(uniRes.status, 0, uniRes.stderr);
  assert.equal(fs.existsSync(smartQuotePktDir), false, 'Unicode smart-quote packet dir must be soft-trashed cleanly');

  // 5) Claude spawnClaudeReview deduplicates msgId output_tokens, resets streamDeltaTextBlocks on message_start, and merges same-msgId text blocks
  const claudeMultiTmp = path.join(dir, 'claude-multi-tmp');
  fs.mkdirSync(claudeMultiTmp, { recursive: true });
  const mockClaudeMulti = path.join(dir, 'mock-claude-multi.mjs');
  fs.writeFileSync(mockClaudeMulti, [
    'console.log(JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: "m1" } } }));',
    'console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Turn 1 preamble " } } }));',
    'console.log(JSON.stringify({ type: "assistant", message: { id: "m1", usage: { output_tokens: 10 }, content: [{ type: "tool_use", id: "tu1", name: "Read", input: { file_path: "app.js" } }] } }));',
    'console.log(JSON.stringify({ type: "assistant", message: { id: "m1", usage: { output_tokens: 10 }, content: [{ type: "tool_use", id: "tu1", name: "Read", input: { file_path: "app.js" } }] } }));',
    'console.log(JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: "m2" } } }));',
    'console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "OK — no issues" } } }));',
    'console.log(JSON.stringify({ type: "assistant", message: { id: "m2", usage: { output_tokens: 5 }, content: [{ type: "text", text: "OK — " }] } }));',
    'console.log(JSON.stringify({ type: "assistant", message: { id: "m2", usage: { output_tokens: 5 }, content: [{ type: "text", text: "no issues" }] } }));',
    'console.log(JSON.stringify({ type: "result", is_error: false, result: "" }));'
  ].join('\n'));
  const mockClaudeMultiShim = path.join(dir, process.platform === 'win32' ? 'mock-claude-multi.cmd' : 'mock-claude-multi.sh');
  if (process.platform === 'win32') fs.writeFileSync(mockClaudeMultiShim, `@echo off\r\n"${process.execPath}" "${mockClaudeMulti}" %*\r\n`);
  else { fs.writeFileSync(mockClaudeMultiShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockClaudeMulti}" "$@"\n`); fs.chmodSync(mockClaudeMultiShim, 0o755); }
  const claudeMultiRes = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { TMPDIR: claudeMultiTmp, TEMP: claudeMultiTmp, TMP: claudeMultiTmp, REVIEW_GATE_CONFIG: claudeCfgExact, REVIEW_GATE_CLAUDE_BIN: mockClaudeMultiShim })
  });
  assert.equal(claudeMultiRes.status, 0, claudeMultiRes.stderr);
  assert.equal(claudeMultiRes.stdout.trim(), 'OK — no issues');
  assert.ok(claudeMultiRes.stderr.includes('output: 15 tok'), `Expected deduplicated 15 tok, got: ${claudeMultiRes.stderr}`);
  assert.ok(claudeMultiRes.stderr.includes('[Review Gate] Summary: OK — no issues'), claudeMultiRes.stderr);

  // 7b) Codex inherit does NOT create packet dir; exact model DOES
  const codexPktRoot = path.join(dir, 'codex-pkt-root');
  fs.mkdirSync(codexPktRoot, { recursive: true });
  const codexInheritCfg = path.join(dir, 'codex-inherit.json');
  const codexExactCfg = path.join(dir, 'codex-exact.json');
  fs.writeFileSync(codexInheritCfg, JSON.stringify({ enabled: true, model: 'inherit' }));
  fs.writeFileSync(codexExactCfg, JSON.stringify({ enabled: true, model: 'codex-5' }));
  const codexT = path.join(dir, 'codex-pkt.jsonl');
  fs.writeFileSync(codexT, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: app.js\n*** End Patch' } })
  ].join('\n'));
  const codexInheritStop = runHook({ stop_hook_active: false, transcript_path: codexT }, codexInheritCfg, CODEX_HOOK, { REVIEW_GATE_PACKET_DIR: codexPktRoot });
  assert.equal(codexInheritStop.decision, 'block');
  assert.equal(fs.readdirSync(codexPktRoot).length, 0, 'Codex inherit must not write orphaned packet dirs');
  const codexExactStop = runHook({ stop_hook_active: false, transcript_path: codexT }, codexExactCfg, CODEX_HOOK, { REVIEW_GATE_PACKET_DIR: codexPktRoot });
  assert.equal(codexExactStop.decision, 'block');
  assert.equal(fs.readdirSync(codexPktRoot).length, 1, 'Codex exact model must write a managed packet dir');

  // 5b) Claude multi-turn where m1 emits assistant.text and m2 only streams text_delta before result=""
  const mockClaudeTurnOrder = path.join(dir, 'mock-claude-order.mjs');
  fs.writeFileSync(mockClaudeTurnOrder, [
    'console.log(JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: "m1" } } }));',
    'console.log(JSON.stringify({ type: "assistant", message: { id: "m1", usage: { output_tokens: 4 }, content: [{ type: "text", text: "Let me read app.js" }, { type: "tool_use", id: "tu1", name: "Read", input: { file_path: "app.js" } }] } }));',
    'console.log(JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: "m2" } } }));',
    'console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "OK — no issues" } } }));',
    'console.log(JSON.stringify({ type: "result", is_error: false, result: "" }));'
  ].join('\n'));
  const mockClaudeOrderShim = path.join(dir, process.platform === 'win32' ? 'mock-claude-order.cmd' : 'mock-claude-order.sh');
  if (process.platform === 'win32') fs.writeFileSync(mockClaudeOrderShim, `@echo off\r\n"${process.execPath}" "${mockClaudeTurnOrder}" %*\r\n`);
  else { fs.writeFileSync(mockClaudeOrderShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockClaudeTurnOrder}" "$@"\n`); fs.chmodSync(mockClaudeOrderShim, 0o755); }
  const claudeOrderRes = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { TMPDIR: claudeMultiTmp, TEMP: claudeMultiTmp, TMP: claudeMultiTmp, REVIEW_GATE_CONFIG: claudeCfgExact, REVIEW_GATE_CLAUDE_BIN: mockClaudeOrderShim })
  });
  assert.equal(claudeOrderRes.status, 0, claudeOrderRes.stderr);
  assert.equal(claudeOrderRes.stdout.trim(), 'OK — no issues', 'newer stream_event text_delta must beat stale turn-1 assistant.text');

  // 7c) OpenCode model: "inherit" must NOT create packet dir and must fall back to --run --files
  const ocPkgDir = path.join(dir, 'oc-inherit-test', 'node_modules', '@opencode', 'plugin');
  fs.mkdirSync(ocPkgDir, { recursive: true });
  fs.writeFileSync(path.join(ocPkgDir, 'package.json'), JSON.stringify({ name: '@opencode/plugin', type: 'module', main: 'index.js' }));
  fs.writeFileSync(path.join(ocPkgDir, 'index.js'), 'export const Plugin = { define(p) { return p; } };');
  fs.writeFileSync(path.join(dir, 'oc-inherit-test', 'package.json'), JSON.stringify({ type: 'module' }));
  const ocPluginInheritCopy = copyOpenCodePlugin(path.join(dir, 'oc-inherit-test', 'review-gate.js'));
  const ocInheritCfg = path.join(dir, 'oc-inherit.json');
  fs.writeFileSync(ocInheritCfg, JSON.stringify({ enabled: true, model: 'inherit' }));
  const ocInheritPktRoot = path.join(dir, 'oc-inherit-pkts');
  fs.mkdirSync(ocInheritPktRoot, { recursive: true });
  const prevOcCfg2 = process.env.OPENCODE_REVIEW_GATE_CONFIG;
  const prevOcPkt2 = process.env.REVIEW_GATE_PACKET_DIR;
  const prevOcSkip2 = process.env.REVIEW_GATE_SKIP;
  const prevOcReadonly2 = process.env.REVIEW_GATE_READONLY;
  process.env.OPENCODE_REVIEW_GATE_CONFIG = ocInheritCfg;
  process.env.REVIEW_GATE_PACKET_DIR = ocInheritPktRoot;
  delete process.env.REVIEW_GATE_SKIP;
  delete process.env.REVIEW_GATE_READONLY;
  try {
    const mod2 = await import(`${pathToFileURL(ocPluginInheritCopy).href}?t=${Date.now()}`);
    const th2 = {};
    const sh2 = {};
    const syn2 = [];
    await mod2.default.setup({
      tool: { hook: (name, fn) => { th2[name] = fn; } },
      session: { hook: (name, fn) => { sh2[name] = fn; }, synthetic: async (inp) => { syn2.push(inp); } }
    });
    await th2['execute.after']({ status: 'completed', tool: 'edit', sessionID: 'oc-inh-1', input: { filePath: 'src/app.js' } });
    await sh2['experimental.idle']({ sessionID: 'oc-inh-1', background: [] });
    assert.equal(syn2.length, 1);
    assert.equal(fs.readdirSync(ocInheritPktRoot).length, 0, 'OpenCode inherit must not create orphaned packet dirs');
    assert.ok(syn2[0].text.includes('--run'), syn2[0].text);
    assert.ok(syn2[0].text.includes('--files'), syn2[0].text);
    assert.ok(!syn2[0].text.includes('--packet'), syn2[0].text);
  } finally {
    if (prevOcCfg2 === undefined) delete process.env.OPENCODE_REVIEW_GATE_CONFIG;
    else process.env.OPENCODE_REVIEW_GATE_CONFIG = prevOcCfg2;
    if (prevOcPkt2 === undefined) delete process.env.REVIEW_GATE_PACKET_DIR;
    else process.env.REVIEW_GATE_PACKET_DIR = prevOcPkt2;
    if (prevOcSkip2 === undefined) delete process.env.REVIEW_GATE_SKIP;
    else process.env.REVIEW_GATE_SKIP = prevOcSkip2;
    if (prevOcReadonly2 === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevOcReadonly2;
  }
});

test('post-review inline report hooks surface findings before main agent fixes across agents', async () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 1;\n');
  const tmpIso = path.join(dir, 'tmp');
  fs.mkdirSync(tmpIso, { recursive: true });
  const envIso = isolatedRunEnv(dir, { TMPDIR: tmpIso, TEMP: tmpIso, TMP: tmpIso });

  // 1) Antigravity --run writes pending report and --report surfaces user_markdown once
  const agyCfg = path.join(dir, 'agy-cfg.json');
  fs.writeFileSync(agyCfg, JSON.stringify({ enabled: true, model: 'gemini-4-neon-xhigh' }));
  const mockAgy = path.join(dir, 'mock-agy-report.mjs');
  fs.writeFileSync(mockAgy, [
    'console.log(JSON.stringify({ event: "init", conversation_id: "conv_report_1", init: { model: "gemini-4-neon-xhigh" } }));',
    'console.log(JSON.stringify({ event: "result", result: { response: "Overview: Found 1 bug.\\n- [High] app.js:1 Null deref", usage: { output_tokens: 12 } } }));'
  ].join('\n'));
  const mockAgyShim = path.join(dir, process.platform === 'win32' ? 'mock-agy-rep.cmd' : 'mock-agy-rep.sh');
  if (process.platform === 'win32') fs.writeFileSync(mockAgyShim, `@echo off\r\n"${process.execPath}" "${mockAgy}" %*\r\n`);
  else { fs.writeFileSync(mockAgyShim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockAgy}" "$@"\n`); fs.chmodSync(mockAgyShim, 0o755); }

  const agyRunRes = spawnSync(process.execPath, [HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_CONFIG: agyCfg, REVIEW_GATE_AGY_BIN: mockAgyShim }
  });
  assert.equal(agyRunRes.status, 0, agyRunRes.stderr);

  const agyT = path.join(dir, 'agy-rep-transcript.jsonl');
  fs.writeFileSync(agyT, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: new Date().toISOString(), content: 'fix' }) + '\n');
  const rep1 = spawnSync(process.execPath, [HOOK, '--report'], {
    input: JSON.stringify({ conversationId: 'conv_main_1', cwd: repoDir, transcriptPath: agyT }),
    encoding: 'utf8',
    env: envIso
  });
  assert.equal(rep1.status, 0, rep1.stderr);
  const rep1Json = JSON.parse(rep1.stdout);
  assert.equal(rep1Json.injectSteps?.length, 1);
  assert.equal(rep1Json.injectSteps[0].systemMessage.metadata, undefined);
  assert.ok(rep1Json.injectSteps[0].systemMessage.systemMessage.includes('[High] app.js:1 Null deref'));

  const rep2 = spawnSync(process.execPath, [HOOK, '--report'], {
    input: JSON.stringify({ conversationId: 'conv_main_1', cwd: repoDir, transcriptPath: agyT }),
    encoding: 'utf8',
    env: envIso
  });
  assert.deepEqual(JSON.parse(rep2.stdout), {});

  const repReadonly = spawnSync(process.execPath, [HOOK, '--report'], {
    input: JSON.stringify({ conversationId: 'conv_main_2', cwd: repoDir, transcriptPath: agyT }),
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_READONLY: '1' }
  });
  assert.deepEqual(JSON.parse(repReadonly.stdout), {});

  // Legacy opt-in REVIEW_GATE_AGY_USER_MARKDOWN=1 preserves metadata.user_markdown
  const agyRunLegacy = spawnSync(process.execPath, [HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_CONFIG: agyCfg, REVIEW_GATE_AGY_BIN: mockAgyShim }
  });
  assert.equal(agyRunLegacy.status, 0, agyRunLegacy.stderr);
  const repLegacy = spawnSync(process.execPath, [HOOK, '--report'], {
    input: JSON.stringify({ conversationId: 'conv_main_legacy', cwd: repoDir, transcriptPath: agyT }),
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_AGY_USER_MARKDOWN: '1' }
  });
  const repLegacyJson = JSON.parse(repLegacy.stdout);
  assert.equal(repLegacyJson.injectSteps[0].systemMessage.systemMessage, '');
  assert.ok(repLegacyJson.injectSteps[0].systemMessage.metadata.user_markdown.includes('[High] app.js:1 Null deref'));

  // 2) Antigravity --report surfaces invoke_subagent research findings from transcript once
  const subUuid = '11111111-2222-4333-8444-555555555555';
  const subT = path.join(dir, 'agy-sub-transcript.jsonl');
  fs.writeFileSync(subT, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: new Date().toISOString(), content: 'fix' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Independent Reviewer', Model: 'inherit' } }] }),
    JSON.stringify({ type: 'GENERIC', content: `Launched subagent ${subUuid}` }),
    JSON.stringify({ source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: new Date().toISOString(), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-29T00:00:00Z sender=${subUuid} content=Overview: 1 issue.\n- [Medium] app.js:1 Missing guard\n</SYSTEM_MESSAGE>` })
  ].join('\n'));
  const subRep1 = spawnSync(process.execPath, [HOOK, '--report'], {
    input: JSON.stringify({ conversationId: 'conv_sub_1', cwd: repoDir, transcriptPath: subT }),
    encoding: 'utf8',
    env: envIso
  });
  const subRep1Json = JSON.parse(subRep1.stdout);
  assert.equal(subRep1Json.injectSteps?.[0]?.systemMessage?.metadata, undefined);
  assert.ok(subRep1Json.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('[Medium] app.js:1 Missing guard'));
  const subRep2 = spawnSync(process.execPath, [HOOK, '--report'], {
    input: JSON.stringify({ conversationId: 'conv_sub_1', cwd: repoDir, transcriptPath: subT }),
    encoding: 'utf8',
    env: envIso
  });
  assert.deepEqual(JSON.parse(subRep2.stdout), {});

  // Conflict checks
  const agyConflict = spawnSync(process.execPath, [HOOK, '--run', '--report'], { encoding: 'utf8', env: envIso });
  assert.equal(agyConflict.status, 2);

  // 3) Claude & Codex --post-tool format findings into systemMessage and ignore non-review tools / readonly
  for (const [hookFile, toolName, cmdStr] of [
    [CLAUDE_HOOK, 'Bash', `node "${CLAUDE_HOOK}" --run --files app.js`],
    [CODEX_HOOK, 'exec_command', `node "${CODEX_HOOK}" --run --files app.js`]
  ]) {
    const postRes = spawnSync(process.execPath, [hookFile, '--post-tool'], {
      input: JSON.stringify({
        cwd: repoDir,
        tool_name: toolName,
        tool_input: { command: cmdStr },
        tool_response: { stdout: 'Overview: 1 bug.\n- [Critical] app.js:1 Bad state' }
      }),
      encoding: 'utf8',
      env: envIso
    });
    assert.equal(postRes.status, 0, postRes.stderr);
    const parsed = JSON.parse(postRes.stdout);
    assert.ok(parsed.systemMessage?.includes('[Critical] app.js:1 Bad state'), `Expected findings in ${hookFile} systemMessage`);

    const nonReview = spawnSync(process.execPath, [hookFile, '--post-tool'], {
      input: JSON.stringify({ cwd: repoDir, tool_name: 'Read', tool_input: { file_path: 'app.js' }, tool_response: 'export const x = 1;' }),
      encoding: 'utf8',
      env: envIso
    });
    assert.deepEqual(JSON.parse(nonReview.stdout), {});

    const roPost = spawnSync(process.execPath, [hookFile, '--post-tool'], {
      input: JSON.stringify({ cwd: repoDir, tool_name: toolName, tool_input: { command: cmdStr }, tool_response: 'OK — no issues' }),
      encoding: 'utf8',
      env: { ...envIso, REVIEW_GATE_READONLY: '1' }
    });
    assert.deepEqual(JSON.parse(roPost.stdout), {});

    const conflict = spawnSync(process.execPath, [hookFile, '--run', '--post-tool'], { encoding: 'utf8', env: envIso });
    assert.equal(conflict.status, 2);
  }

  // 4) OpenCode execute.after toast on read-only review completion
  const ocPkgDir = path.join(dir, 'oc-toast-test', 'node_modules', '@opencode', 'plugin');
  fs.mkdirSync(ocPkgDir, { recursive: true });
  fs.writeFileSync(path.join(ocPkgDir, 'package.json'), JSON.stringify({ name: '@opencode/plugin', type: 'module', main: 'index.js' }));
  fs.writeFileSync(path.join(ocPkgDir, 'index.js'), 'export const Plugin = { define(p) { return p; } };');
  fs.writeFileSync(path.join(dir, 'oc-toast-test', 'package.json'), JSON.stringify({ type: 'module' }));
  const ocToastCopy = copyOpenCodePlugin(path.join(dir, 'oc-toast-test', 'review-gate.js'));
  const ocToastCfg = path.join(dir, 'oc-toast-rg.json');
  fs.writeFileSync(ocToastCfg, JSON.stringify({ enabled: true, model: 'inherit' }));
  const prevOcToastCfg = process.env.OPENCODE_REVIEW_GATE_CONFIG;
  const prevOcToastSkip = process.env.REVIEW_GATE_SKIP;
  const prevOcToastReadonly = process.env.REVIEW_GATE_READONLY;
  process.env.OPENCODE_REVIEW_GATE_CONFIG = ocToastCfg;
  delete process.env.REVIEW_GATE_SKIP;
  delete process.env.REVIEW_GATE_READONLY;
  try {
    const toasts = [];
    const modToast = await import(`${pathToFileURL(ocToastCopy).href}?t=${Date.now()}`);
    const thToast = {};
    await modToast.default.setup({
      tui: { showToast: async (t) => { toasts.push(t); } },
      tool: { hook: (name, fn) => { thToast[name] = fn; } },
      session: { hook: () => {} }
    });
    await thToast['execute.after']({
      status: 'completed',
      tool: 'task',
      sessionID: 'oc-toast-1',
      input: { subagent_type: 'advisor-readonly' },
      output: '- [High] app.js:1 Broken'
    });
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].variant, 'warning');
    assert.ok(toasts[0].message.includes('[High] app.js:1 Broken'));

    // Plain explore subagent with no pending edits must NOT spam Review Gate toast
    await thToast['execute.after']({
      status: 'completed',
      tool: 'task',
      sessionID: 'oc-toast-2',
      input: { subagent_type: 'explore', description: 'Find files' },
      content: '',
      output: 'Found 3 files'
    });
    assert.equal(toasts.length, 1, 'Plain explore subagent must not emit Review Gate toast');
  } finally {
    if (prevOcToastCfg === undefined) delete process.env.OPENCODE_REVIEW_GATE_CONFIG;
    else process.env.OPENCODE_REVIEW_GATE_CONFIG = prevOcToastCfg;
    if (prevOcToastSkip === undefined) delete process.env.REVIEW_GATE_SKIP;
    else process.env.REVIEW_GATE_SKIP = prevOcToastSkip;
    if (prevOcToastReadonly === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevOcToastReadonly;
  }

  // 5) Hardened regression checks from Independent Review:
  // 5a) Antigravity parallel invoke_subagent UUID matching, plain research ignored, and old history filtered
  const oldSubUuid = 'aaaaaaaa-1111-4111-8111-111111111111';
  const workerUuid = 'bbbbbbbb-2222-4222-8222-222222222222';
  const reviewerUuid = 'cccccccc-3333-4333-8333-333333333333';
  const parallelT = path.join(dir, 'agy-parallel-transcript.jsonl');
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(parallelT, [
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Codebase Explorer' } }] }),
    JSON.stringify({ type: 'GENERIC', content: `Launched ${oldSubUuid}` }),
    JSON.stringify({ source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: oldIso, content: `<SYSTEM_MESSAGE>\n[Message] sender=${oldSubUuid} content=Old explorer note\n</SYSTEM_MESSAGE>` }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: nowIso, content: 'fix' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Worker' } },
        { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Independent Reviewer', Model: 'pro' } }
      ]
    }),
    JSON.stringify({ type: 'GENERIC', content: `Launched ${workerUuid}` }),
    JSON.stringify({ type: 'GENERIC', content: `Launched ${reviewerUuid}` }),
    JSON.stringify({ source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: nowIso, content: `<SYSTEM_MESSAGE>\n[Message] sender=${workerUuid} content=Worker finished edit\n</SYSTEM_MESSAGE>` }),
    JSON.stringify({ source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: nowIso, content: `<SYSTEM_MESSAGE>\n[Message] content=ignored sender=${reviewerUuid} content=Overview: Real bug.\n- [High] app.js:1 Real review finding\n</SYSTEM_MESSAGE>` })
  ].join('\n'));
  const parRep = spawnSync(process.execPath, [HOOK, '--report'], {
    input: JSON.stringify({ conversationId: 'conv_parallel_1', cwd: repoDir, transcriptPath: parallelT }),
    encoding: 'utf8',
    env: envIso
  });
  const parJson = JSON.parse(parRep.stdout);
  const parMd = parJson.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.ok(parMd.includes('Real review finding'), `Expected reviewer finding, got: ${parMd}`);
  assert.ok(!parMd.includes('Worker finished edit'), 'Must not mistake worker UUID for reviewer');
  assert.ok(!parMd.includes('Old explorer note'), 'Must not replay old explorer history');

  // 5b) Claude/Codex empty content fallback to stdout, no stale verdict override, and truncated flag
  for (const [hookFile, toolName, cmdStr] of [
    [CLAUDE_HOOK, 'Bash', `node "${CLAUDE_HOOK}" --run --files app.js`],
    [CODEX_HOOK, 'exec_command', `node "${CODEX_HOOK}" --run --files app.js`]
  ]) {
    const emptyContentRes = spawnSync(process.execPath, [hookFile, '--post-tool'], {
      input: JSON.stringify({
        cwd: repoDir,
        tool_name: toolName,
        tool_input: { command: cmdStr },
        tool_response: { content: '', stdout: '- [High] app.js:1 From stdout' }
      }),
      encoding: 'utf8',
      env: envIso
    });
    const ecJson = JSON.parse(emptyContentRes.stdout);
    assert.ok(ecJson.systemMessage?.includes('Issues found (Critical: 0, High: 1, Medium: 0)'), ecJson.systemMessage);
    assert.ok(ecJson.systemMessage?.includes('From stdout'), ecJson.systemMessage);

    // Plain Explore subagent must not emit Review Gate banner
    const plainExplore = spawnSync(process.execPath, [hookFile, '--post-tool'], {
      input: JSON.stringify({
        cwd: repoDir,
        tool_name: 'Agent',
        tool_input: { subagent_type: 'explore', description: 'Explore repo' },
        tool_response: 'Files list'
      }),
      encoding: 'utf8',
      env: envIso
    });
    assert.deepEqual(JSON.parse(plainExplore.stdout), {});
  }

  // 5c) Codex writeReportFileAtomic refuses symlink target on win32 EPERM
  const codexSymTmp = path.join(dir, 'codex-sym-tmp');
  fs.mkdirSync(codexSymTmp, { recursive: true });
  const wsHash = crypto.createHash('sha1').update(process.platform === 'win32' ? fs.realpathSync(repoDir).toLowerCase() : fs.realpathSync(repoDir)).digest('hex').slice(0, 12);
  const codexReportTarget = path.join(codexSymTmp, `codex-review-gate-report-${wsHash}.json`);
  const codexSymHarness = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    `const target = ${JSON.stringify(codexReportTarget)};`,
    'const origPlatform = process.platform;',
    'const isWin = origPlatform === "win32";',
    'const norm = (p) => (isWin ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));',
    'const origRename = fs.renameSync;',
    'const origLstat = fs.lstatSync;',
    'const origWrite = fs.writeFileSync;',
    'let hitSym = false;',
    'fs.renameSync = (src, dst) => {',
    '  if (norm(dst) === norm(target)) {',
    '    hitSym = true;',
    '    Object.defineProperty(process, "platform", { value: "win32", configurable: true });',
    '    const err = new Error("EPERM"); err.code = "EPERM"; throw err;',
    '  }',
    '  return origRename(src, dst);',
    '};',
    'fs.lstatSync = (p, opts) => {',
    '  if (hitSym && norm(p) === norm(target)) {',
    '    process.stderr.write("CODEX_SYMLINK_CHECK\\n");',
    '    Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });',
    '    return { isFile: () => false, isSymbolicLink: () => true };',
    '  }',
    '  return origLstat(p, opts);',
    '};',
    'fs.writeFileSync = (p, data, opts) => {',
    '  if (hitSym && norm(p) === norm(target)) process.stderr.write("CODEX_DIRECT_WRITE\\n");',
    '  return origWrite(p, data, opts);',
    '};',
    `process.argv = [process.execPath, ${JSON.stringify(CODEX_HOOK)}, "--run", "--cwd", ${JSON.stringify(repoDir)}, "--files", "app.js"];`,
    `await import(${JSON.stringify(pathToFileURL(CODEX_HOOK).href)});`
  ].join('\n');
  const codexMockBin = path.join(dir, process.platform === 'win32' ? 'mock-codex-sym.cmd' : 'mock-codex-sym.sh');
  const codexMockJs = path.join(dir, 'mock-codex-sym.mjs');
  fs.writeFileSync(codexMockJs, 'console.log(JSON.stringify({ type: "turn.completed", last_assistant_message: "OK — no issues" }));');
  if (process.platform === 'win32') fs.writeFileSync(codexMockBin, `@echo off\r\n"${process.execPath}" "${codexMockJs}" %*\r\n`);
  else { fs.writeFileSync(codexMockBin, `#!/usr/bin/env sh\nexec "${process.execPath}" "${codexMockJs}" "$@"\n`); fs.chmodSync(codexMockBin, 0o755); }
  const codexSymRes = spawnSync(process.execPath, ['--input-type=module', '-e', codexSymHarness], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { TMPDIR: codexSymTmp, TEMP: codexSymTmp, TMP: codexSymTmp, REVIEW_GATE_CODEX_BIN: codexMockBin })
  });
  assert.equal(codexSymRes.status, 0, codexSymRes.stderr);
  assert.ok(codexSymRes.stderr.includes('CODEX_SYMLINK_CHECK'), codexSymRes.stderr);
  assert.ok(!codexSymRes.stderr.includes('CODEX_DIRECT_WRITE'), codexSymRes.stderr);
  assert.equal(fs.readdirSync(codexSymTmp).filter((f) => f.endsWith('.tmp')).length, 0, 'Failed .tmp file must be trashed');

  // 5d) OMP tool_result displays review summary, catches sync+async sendMessage failures, keeps parallel review tasks after resetDirty, and isolates config
  const ompCfgPath = path.join(dir, 'omp-rg-iso.json');
  fs.writeFileSync(ompCfgPath, JSON.stringify({ enabled: true, model: 'inherit' }));
  const prevOmpCfg = process.env.OMP_REVIEW_GATE_CONFIG;
  const prevSharedCfg = process.env.REVIEW_GATE_CONFIG;
  const prevOmpSkip = process.env.REVIEW_GATE_SKIP;
  const prevOmpReadonly = process.env.REVIEW_GATE_READONLY;
  process.env.OMP_REVIEW_GATE_CONFIG = ompCfgPath;
  delete process.env.REVIEW_GATE_CONFIG;
  delete process.env.REVIEW_GATE_SKIP;
  delete process.env.REVIEW_GATE_READONLY;
  try {
    const ompHandlers = {};
    const ompMsgs = [];
    const ompNotifies = [];
    let sendCallIdx = 0;
    const ompMod = await import(`${pathToFileURL(OMP_HOOK).href}?t=${Date.now()}`);
    ompMod.default({
      on: (ev, fn) => { ompHandlers[ev] = fn; },
      sendMessage: (msg) => {
        ompMsgs.push(msg);
        sendCallIdx += 1;
        if (sendCallIdx === 1) return Promise.reject(new Error('ui closed async'));
        throw new Error('ui closed sync');
      }
    });
    ompHandlers.tool_call({ toolName: 'edit', toolCallId: 'omp-edit-1', input: { path: 'app.js' } });
    ompHandlers.tool_call({ toolName: 'task', toolCallId: 'omp-c1', input: { agent: 'advisor-readonly' } });
    ompHandlers.tool_call({ toolName: 'task', toolCallId: 'omp-c2', input: { agent: 'advisor-readonly' } });
    ompHandlers.tool_result(
      { toolName: 'task', toolCallId: 'omp-c1', status: 'completed', content: '', output: '- [Medium] app.js:1 Check edge' },
      { ui: { notify: (m, lvl) => ompNotifies.push({ m, lvl }) } }
    );
    ompHandlers.tool_result(
      { toolName: 'task', toolCallId: 'omp-c2', status: 'completed', content: '- [High] app.js:2 Parallel bug' },
      { ui: { notify: (m, lvl) => ompNotifies.push({ m, lvl }) } }
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ompMsgs.length, 2, 'Parallel review tasks must both report even after first triggers resetDirty');
    assert.equal(ompMsgs[0].display, true);
    assert.ok(ompMsgs[0].content.includes('[Medium] app.js:1 Check edge'));
    assert.ok(ompMsgs[1].content.includes('[High] app.js:2 Parallel bug'));
    assert.equal(ompNotifies.length, 2, 'Both async rejection and sync throw in sendMessage must fall back to ui.notify');
  } finally {
    if (prevOmpCfg === undefined) delete process.env.OMP_REVIEW_GATE_CONFIG;
    else process.env.OMP_REVIEW_GATE_CONFIG = prevOmpCfg;
    if (prevSharedCfg === undefined) delete process.env.REVIEW_GATE_CONFIG;
    else process.env.REVIEW_GATE_CONFIG = prevSharedCfg;
    if (prevOmpSkip === undefined) delete process.env.REVIEW_GATE_SKIP;
    else process.env.REVIEW_GATE_SKIP = prevOmpSkip;
    if (prevOmpReadonly === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevOmpReadonly;
  }

  // task-7469 Medium #8 + #9: missing --task-file cleans up managed packet, and Claude/Codex --post-tool resolves relative --cwd against payload.cwd
  const pktCleanupDir = path.join(dir, 'pkt-early-cleanup');
  const pktSubDir = path.join(pktCleanupDir, 'agy-review-gate-pkt-early');
  fs.mkdirSync(pktSubDir, { recursive: true });
  const earlyPktPath = path.join(pktSubDir, 'packet.json');
  fs.writeFileSync(earlyPktPath, JSON.stringify({ version: 1, cwd: repoDir, files: ['app.js'], autoCleanup: true }));
  const earlyTaskFail = spawnSync(process.execPath, [HOOK, '--run', '--packet', earlyPktPath, '--task-file', 'missing-task.md'], {
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_CONFIG: agyCfg, REVIEW_GATE_PACKET_DIR: pktCleanupDir }
  });
  assert.equal(earlyTaskFail.status, 2);
  assert.equal(fs.existsSync(earlyPktPath), false, 'Managed packet must be cleaned up even when --task-file fails early');

  const subPkgDir = path.join(dir, 'parent-ws', 'subpkg');
  fs.mkdirSync(subPkgDir, { recursive: true });
  fs.writeFileSync(path.join(subPkgDir, 'mod.js'), 'export const m = 1;\n');
  for (const [hookFile, toolName, cmdPrefix, mockBinEnv] of [
    [CLAUDE_HOOK, 'Bash', `node "${CLAUDE_HOOK}" --run --cwd subpkg --files mod.js`, { REVIEW_GATE_CLAUDE_BIN: path.join(dir, process.platform === 'win32' ? 'mock-cl-rel.cmd' : 'mock-cl-rel.sh') }],
    [CODEX_HOOK, 'exec_command', `node "${CODEX_HOOK}" --run --cwd subpkg --files mod.js`, { REVIEW_GATE_CODEX_BIN: codexMockBin }]
  ]) {
    if (hookFile === CLAUDE_HOOK) {
      const mockClJs = path.join(dir, 'mock-cl-rel.mjs');
      fs.writeFileSync(mockClJs, [
        'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "cl_rel_1", model: "sonnet" }));',
        'console.log(JSON.stringify({ type: "result", session_id: "cl_rel_1", result: "- [Medium] mod.js:1 Relative cwd finding" }));'
      ].join('\n'));
      const clBin = mockBinEnv.REVIEW_GATE_CLAUDE_BIN;
      if (process.platform === 'win32') fs.writeFileSync(clBin, `@echo off\r\n"${process.execPath}" "${mockClJs}" %*\r\n`);
      else { fs.writeFileSync(clBin, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockClJs}" "$@"\n`); fs.chmodSync(clBin, 0o755); }
    }
    const relRun = spawnSync(process.execPath, [hookFile, '--run', '--cwd', 'subpkg', '--files', 'mod.js'], {
      cwd: path.join(dir, 'parent-ws'),
      encoding: 'utf8',
      env: { ...envIso, ...mockBinEnv }
    });
    assert.equal(relRun.status, 0, relRun.stderr);
    const relPost = spawnSync(process.execPath, [hookFile, '--post-tool'], {
      input: JSON.stringify({
        cwd: path.join(dir, 'parent-ws'),
        tool_name: toolName,
        tool_input: { command: cmdPrefix },
        tool_response: { stdout: '' }
      }),
      encoding: 'utf8',
      env: envIso
    });
    assert.equal(relPost.status, 0, relPost.stderr);
    const relPostJson = JSON.parse(relPost.stdout);
    assert.ok(relPostJson.systemMessage?.includes('Review Gate'), `Expected pending report for relative --cwd in ${hookFile}: ${relPost.stdout}`);
  }

  // 5e) Antigravity packet conversationId isolation: report generated from conv_iso_A must not leak into conv_iso_B
  const isoTmp = path.join(dir, 'iso-tmp');
  const isoRepoDir = path.join(dir, 'iso-repo');
  fs.mkdirSync(isoTmp, { recursive: true });
  fs.mkdirSync(isoRepoDir, { recursive: true });
  fs.writeFileSync(path.join(isoRepoDir, 'app.js'), 'export const iso = 1;\n');
  const isoEnv = { ...envIso, TMPDIR: isoTmp, TEMP: isoTmp, TMP: isoTmp };
  const isoCfg = path.join(dir, 'agy-iso-rg.json');
  fs.writeFileSync(isoCfg, JSON.stringify({ enabled: true, model: 'custom/iso-model' }));
  const isoAgyJs = path.join(dir, 'mock-agy-iso.mjs');
  fs.writeFileSync(isoAgyJs, [
    'console.log(JSON.stringify({ event: "init", init: { model: "custom/iso-model" } }));',
    'console.log(JSON.stringify({ event: "result", result: { response: "Overview: Iso bug.\\n- [High] app.js:1 Isolated finding" } }));'
  ].join('\n'));
  const isoAgyBin = path.join(dir, process.platform === 'win32' ? 'mock-agy-iso.cmd' : 'mock-agy-iso.sh');
  if (process.platform === 'win32') fs.writeFileSync(isoAgyBin, `@echo off\r\n"${process.execPath}" "${isoAgyJs}" %*\r\n`);
  else { fs.writeFileSync(isoAgyBin, `#!/usr/bin/env sh\nexec "${process.execPath}" "${isoAgyJs}" "$@"\n`); fs.chmodSync(isoAgyBin, 0o755); }
  const isoPktRoot = path.join(dir, 'iso-pkts');
  const isoPktDir = path.join(isoPktRoot, 'agy-review-gate-pkt-iso1');
  fs.mkdirSync(isoPktDir, { recursive: true });
  const isoPktFile = path.join(isoPktDir, 'packet.json');
  fs.writeFileSync(isoPktFile, JSON.stringify({
    version: 1,
    cwd: isoRepoDir,
    conversationId: 'conv_iso_A',
    files: ['app.js'],
    task: 'Check isolation',
    autoCleanup: false
  }));
  const isoRun = spawnSync(process.execPath, [HOOK, '--run', '--packet', isoPktFile], {
    encoding: 'utf8',
    env: { ...isoEnv, REVIEW_GATE_CONFIG: isoCfg, REVIEW_GATE_AGY_BIN: isoAgyBin, REVIEW_GATE_PACKET_DIR: isoPktRoot }
  });
  assert.equal(isoRun.status, 0, isoRun.stderr);
  const isoOtherConv = spawnSync(process.execPath, [HOOK, '--report'], {
    input: JSON.stringify({ conversationId: 'conv_iso_B', cwd: isoRepoDir }),
    encoding: 'utf8',
    env: isoEnv
  });
  assert.deepEqual(JSON.parse(isoOtherConv.stdout), {}, 'Other conversationId must not consume report from conv_iso_A');
  const isoSameConv = spawnSync(process.execPath, [HOOK, '--report'], {
    input: JSON.stringify({ conversationId: 'conv_iso_A', cwd: isoRepoDir }),
    encoding: 'utf8',
    env: isoEnv
  });
  const isoSameJson = JSON.parse(isoSameConv.stdout);
  assert.ok(isoSameJson.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('Isolated finding'));

  // 5f) Codex --post-tool array command --cwd fallback finds pending report when payload.cwd differs
  const codexArrRun = spawnSync(process.execPath, [CODEX_HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_CODEX_BIN: codexMockBin }
  });
  assert.equal(codexArrRun.status, 0, codexArrRun.stderr);
  const codexArrPost = spawnSync(process.execPath, [CODEX_HOOK, '--post-tool'], {
    input: JSON.stringify({
      cwd: dir,
      tool_name: 'exec_command',
      tool_input: { command: ['node', CODEX_HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'] },
      tool_response: ''
    }),
    encoding: 'utf8',
    env: envIso
  });
  assert.equal(codexArrPost.status, 0, codexArrPost.stderr);
  assert.ok(JSON.parse(codexArrPost.stdout).systemMessage?.includes('OK — no issues'), codexArrPost.stdout);

  // 5g) Non-empty tool_response also marks pending disk report consumed so a subsequent empty CLI run never replays stale findings
  const codexLeakRun = spawnSync(process.execPath, [CODEX_HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_CODEX_BIN: codexMockBin }
  });
  assert.equal(codexLeakRun.status, 0, codexLeakRun.stderr);
  const codexNonEmptyPost = spawnSync(process.execPath, [CODEX_HOOK, '--post-tool'], {
    input: JSON.stringify({
      cwd: repoDir,
      tool_name: 'exec_command',
      tool_input: { command: `node "${CODEX_HOOK}" --run --cwd "${repoDir}" --files app.js` },
      tool_response: { stdout: 'OK — no issues' }
    }),
    encoding: 'utf8',
    env: envIso
  });
  assert.equal(codexNonEmptyPost.status, 0, codexNonEmptyPost.stderr);
  assert.ok(JSON.parse(codexNonEmptyPost.stdout).systemMessage?.includes('OK — no issues'));
  const codexSubsequentEmpty = spawnSync(process.execPath, [CODEX_HOOK, '--post-tool'], {
    input: JSON.stringify({
      cwd: repoDir,
      tool_name: 'exec_command',
      tool_input: { command: `node "${CODEX_HOOK}" --run --cwd "${repoDir}" --files app.js` },
      tool_response: ''
    }),
    encoding: 'utf8',
    env: envIso
  });
  assert.deepEqual(JSON.parse(codexSubsequentEmpty.stdout), {}, 'Consumed pending report must not leak into subsequent empty CLI run');
});

test('CLAUDE/CODEX Stop hooks reject new UNSAFE_CLI_ENV_NAMES overrides', () => {
  const dir = makeTempDir();
  const cfg = path.join(dir, 'rg.json');
  fs.writeFileSync(cfg, JSON.stringify({ enabled: true, model: 'test-model' }));

  for (const unsafeEnv of ['REVIEW_GATE_KEEP_MCP=1', 'REVIEW_GATE_CHECKPOINT_DIR=/tmp/x', 'CLAUDE_CONFIG_DIR=/tmp/x']) {
    const tBad = path.join(dir, `t-claude-${unsafeEnv.replace(/[^a-z0-9]/gi, '_')}.jsonl`);
    fs.writeFileSync(tBad, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'a.js' } }] } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: `${unsafeEnv} node "${CLAUDE_HOOK}" --run` } }] } })
    ].join('\n'));
    assert.equal(runHook({ stop_hook_active: false, transcript_path: tBad }, cfg, CLAUDE_HOOK).decision, 'block', unsafeEnv);
  }
  for (const unsafeEnv of ['REVIEW_GATE_KEEP_MCP=1', 'REVIEW_GATE_CHECKPOINT_DIR=/tmp/x', 'CODEX_HOME=/tmp/x']) {
    const tBad = path.join(dir, `t-codex-${unsafeEnv.replace(/[^a-z0-9]/gi, '_')}.jsonl`);
    fs.writeFileSync(tBad, [
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: a.js\n*** End Patch' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: `${unsafeEnv} node "${CODEX_HOOK}" --run` }) } })
    ].join('\n'));
    assert.equal(runHook({ stop_hook_active: false, transcript_path: tBad }, cfg, CODEX_HOOK).decision, 'block', unsafeEnv);
  }
});

test('Claude/Codex --post-tool prefers pending error over progress stderr and Antigravity matches subagent UUID FIFO across non-subagent tools', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 1;\n');
  const envIso = isolatedRunEnv(dir);

  // #15: Failed Claude --run writes clean pending report; --post-tool with empty stdout + progress stderr must surface pending error
  const claudeCfg = path.join(dir, 'claude-err.json');
  fs.writeFileSync(claudeCfg, JSON.stringify({ enabled: true, model: 'claude-sonnet-5' }));
  const failJs = path.join(dir, 'claude-err-shim.mjs');
  fs.writeFileSync(failJs, 'console.log(JSON.stringify({ type: "result", is_error: true, error: "upstream error" }));');
  const failBin = path.join(dir, process.platform === 'win32' ? 'claude-err.cmd' : 'claude-err.sh');
  if (process.platform === 'win32') fs.writeFileSync(failBin, `@echo off\r\n"${process.execPath}" "${failJs}" %*\r\n`);
  else { fs.writeFileSync(failBin, `#!/usr/bin/env sh\nexec "${process.execPath}" "${failJs}" "$@"\n`); fs.chmodSync(failBin, 0o755); }
  const claudeErrRun = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--cwd', repoDir, '--files', 'app.js'], {
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_CONFIG: claudeCfg, REVIEW_GATE_CLAUDE_BIN: failBin }
  });
  assert.equal(claudeErrRun.status, 1);
  const claudePost = spawnSync(process.execPath, [CLAUDE_HOOK, '--post-tool'], {
    input: JSON.stringify({
      cwd: repoDir,
      tool_name: 'Bash',
      tool_input: { command: `node "${CLAUDE_HOOK}" --run --cwd "${repoDir}" --files app.js` },
      tool_response: { stdout: '', stderr: '[Review Gate] Starting Claude read-only review...\n[Review Gate] Still reviewing [High] thinking...' }
    }),
    encoding: 'utf8',
    env: envIso
  });
  assert.equal(claudePost.status, 0, claudePost.stderr);
  const claudePostMsg = JSON.parse(claudePost.stdout).systemMessage || '';
  assert.ok(claudePostMsg.includes('Review error') && claudePostMsg.includes('upstream error'), claudePostMsg);
  assert.ok(!claudePostMsg.includes('Starting Claude read-only review'), claudePostMsg);

  // #16: Antigravity collectSubagentTranscriptReports matches UUID FIFO even when read_file precedes invoke_subagent
  // and ignores unrelated UUIDs in non-subagent GENERIC tool output
  const subUuid = 'dddddddd-4444-4444-8444-444444444444';
  const noiseUuid = '11111111-1111-4111-8111-111111111111';
  const agyT = path.join(dir, 'agy-fifo.jsonl');
  fs.writeFileSync(agyT, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: new Date(Date.now() - 5000).toISOString(), content: 'review' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'read_file', args: { Path: 'app.js' } },
        { name: 'invoke_subagent', args: { TypeName: 'advisor-readonly', Model: 'gemini-4-neon-xhigh' } }
      ]
    }),
    JSON.stringify({ type: 'GENERIC', content: `Read file app.js containing UUID ${noiseUuid}` }),
    JSON.stringify({ type: 'GENERIC', content: `Launched subagent ${subUuid}` }),
    JSON.stringify({ source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: new Date().toISOString(), content: `<SYSTEM_MESSAGE>\n[Message] sender=${subUuid} content=- [High] app.js:1 FIFO matched\n</SYSTEM_MESSAGE>` })
  ].join('\n'));
  const agyRpt = spawnSync(process.execPath, [HOOK, '--report'], {
    input: JSON.stringify({ conversationId: 'conv_fifo_1', transcriptPath: agyT, cwd: repoDir }),
    encoding: 'utf8',
    env: envIso
  });
  assert.equal(agyRpt.status, 0, agyRpt.stderr);
  const agyRptJson = JSON.parse(agyRpt.stdout);
  assert.ok(agyRptJson.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('FIFO matched'), agyRpt.stdout);
});

test('Pass B regression: failed --post-tool partial OK, colliding multiRepo basenames, Codex wrapper --cwd, Stop payload.cwd, CLAUDE_CONFIG_DIR, git tag flags, and sessionId isolation', () => {
  const dir = makeTempDir();
  const envIso = isolatedRunEnv(dir);
  const writeShim = (name, jsBody) => {
    const jsPath = path.join(dir, `${name}.mjs`);
    fs.writeFileSync(jsPath, jsBody);
    const shimPath = path.join(dir, process.platform === 'win32' ? `${name}.cmd` : `${name}.sh`);
    if (process.platform === 'win32') fs.writeFileSync(shimPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`);
    else { fs.writeFileSync(shimPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`); fs.chmodSync(shimPath, 0o755); }
    return shimPath;
  };

  // 1) Claude & Codex --post-tool must NOT turn failed --run partial "OK — no issues" into clean OK
  const failRepo = path.join(dir, 'fail-repo');
  fs.mkdirSync(failRepo, { recursive: true });
  fs.writeFileSync(path.join(failRepo, 'a.js'), 'export const a = 1;\n');
  const claudeCfg = path.join(dir, 'claude-cfg.json');
  fs.writeFileSync(claudeCfg, JSON.stringify({ enabled: true, model: 'claude-opus-5' }));
  const codexCfg = path.join(dir, 'codex-cfg.json');
  fs.writeFileSync(codexCfg, JSON.stringify({ enabled: true, model: 'codex-5' }));

  const claudePartialFail = writeShim('claude-pfail', 'console.log(JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "OK — no issues" }] } })); process.exit(1);');
  const codexPartialFail = writeShim('codex-pfail', 'console.log(JSON.stringify({ type: "item.completed", item: { id: "1", type: "agent_message", text: "OK — no issues" } })); process.exit(1);');

  const cr = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--cwd', failRepo, '--files', 'a.js'], {
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_CONFIG: claudeCfg, REVIEW_GATE_CLAUDE_BIN: claudePartialFail }
  });
  assert.equal(cr.status, 1);
  const cPost = spawnSync(process.execPath, [CLAUDE_HOOK, '--post-tool'], {
    input: JSON.stringify({ cwd: failRepo, tool_name: 'Bash', tool_input: { command: `node "${CLAUDE_HOOK}" --run --cwd "${failRepo}" --files a.js` }, tool_response: { stdout: 'OK — no issues' } }),
    encoding: 'utf8',
    env: envIso
  });
  const cPostMsg = JSON.parse(cPost.stdout).systemMessage || '';
  assert.ok(cPostMsg.includes('Error (exit 1)'), cPostMsg);
  assert.ok(!/^🔍 \[Review Gate\] OK — no issues$/.test(cPostMsg.trim()), cPostMsg);

  const xr = spawnSync(process.execPath, [CODEX_HOOK, '--run', '--cwd', failRepo, '--files', 'a.js'], {
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_CONFIG: codexCfg, REVIEW_GATE_CODEX_BIN: codexPartialFail }
  });
  assert.equal(xr.status, 1);
  const xPost = spawnSync(process.execPath, [CODEX_HOOK, '--post-tool'], {
    input: JSON.stringify({ cwd: failRepo, tool_name: 'shell', tool_input: { command: ['bash', '-lc', `node "${CODEX_HOOK}" --run --cwd "${failRepo}" --files a.js`] }, tool_response: { stdout: 'OK — no issues' } }),
    encoding: 'utf8',
    env: envIso
  });
  const xPostMsg = JSON.parse(xPost.stdout).systemMessage || '';
  assert.ok(xPostMsg.includes('Error (exit 1)'), xPostMsg);
  assert.ok(!/^🔍 \[Review Gate\] OK — no issues$/.test(xPostMsg.trim()), xPostMsg);

  // 2) multiRepo colliding basenames (/v1/api/server.js vs /v2/api/server.js) keep BOTH files across all 3 runners
  const r1 = path.join(dir, 'v1', 'api');
  const r2 = path.join(dir, 'v2', 'api');
  for (const r of [r1, r2]) {
    fs.mkdirSync(r, { recursive: true });
    execFileSync('git', ['init'], { cwd: r, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 't@t.com'], { cwd: r, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: r, stdio: 'ignore' });
    fs.writeFileSync(path.join(r, 'server.js'), 'export const v = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: r, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: r, stdio: 'ignore' });
    fs.writeFileSync(path.join(r, 'server.js'), 'export const v = 2;\n');
  }
  const agyCfg = path.join(dir, 'agy-cfg.json');
  fs.writeFileSync(agyCfg, JSON.stringify({ enabled: true, model: 'gemini-4-neon-xhigh' }));
  for (const [runner, cfgEnvKey, cfgPath] of [
    [HOOK, 'REVIEW_GATE_CONFIG', agyCfg],
    [CLAUDE_HOOK, 'REVIEW_GATE_CONFIG', claudeCfg],
    [CODEX_HOOK, 'REVIEW_GATE_CONFIG', codexCfg]
  ]) {
    const dry = spawnSync(process.execPath, [runner, '--run', '--dry-run', '--cwd', dir, '--files', path.join(r1, 'server.js'), path.join(r2, 'server.js')], {
      encoding: 'utf8',
      env: { ...envIso, [cfgEnvKey]: cfgPath }
    });
    assert.equal(dry.status, 0, dry.stderr);
    const parsed = JSON.parse(dry.stdout);
    const serverFiles = parsed.prompt.match(/=== GIT DIFF \(api#[0-9a-f]{6}\) ===/g) || [];
    assert.equal(serverFiles.length, 2, `Expected 2 disambiguated multiRepo diffs for ${runner}`);
  }

  // 3) Stop hook packet writes payload.cwd instead of process.cwd()
  const wsDir = path.join(dir, 'stop-ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const tStop = path.join(dir, 'stop-agy.jsonl');
  fs.writeFileSync(tStop, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'edit' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'x.js' } }] })
  ].join('\n'));
  const agyStop = spawnSync(process.execPath, [HOOK], {
    cwd: dir,
    input: JSON.stringify({ cwd: wsDir, transcriptPath: tStop, terminationReason: 'NO_TOOL_CALL' }),
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_CONFIG: agyCfg }
  });
  const agyPktMatch = JSON.parse(agyStop.stdout).reason.match(/--packet "([^"]+)"/);
  assert.ok(agyPktMatch);
  assert.equal(JSON.parse(fs.readFileSync(agyPktMatch[1], 'utf8')).cwd, wsDir);

  // 4) Claude resolveReadOnlyAgentName respects CLAUDE_CONFIG_DIR
  const customClaudeDir = path.join(dir, 'custom-claude');
  fs.mkdirSync(path.join(customClaudeDir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(customClaudeDir, 'agents', 'advisor-readonly.md'), '---\nname: advisor-readonly\n---\n');
  const claudeAgentDry = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--dry-run', '--cwd', failRepo, '--files', 'a.js'], {
    encoding: 'utf8',
    env: { ...envIso, CLAUDE_CONFIG_DIR: customClaudeDir, REVIEW_GATE_CONFIG: claudeCfg }
  });
  assert.equal(JSON.parse(claudeAgentDry.stdout).agent, 'advisor-readonly');

  // 5) Codex --pre-tool git tag flags
  for (const okTag of [
    'git tag --sort -version:refname',
    'git tag --contains HEAD',
    'git tag --merged main',
    'git tag --points-at HEAD',
    "git tag --format '%(refname:short)'",
    'git tag -n 1'
  ]) {
    const r = spawnSync(process.execPath, [CODEX_HOOK, '--pre-tool'], {
      input: JSON.stringify({ tool_name: 'shell', tool_input: { command: okTag } }),
      encoding: 'utf8',
      env: { ...envIso, REVIEW_GATE_READONLY: '1' }
    });
    assert.equal(r.status, 0, `Codex pre-tool must allow read-only tag: ${okTag}`);
  }
  for (const badTag of ['git tag --sort -version:refname v1.0', 'git tag --contains --delete v1.0', 'git tag -d v1.0']) {
    const r = spawnSync(process.execPath, [CODEX_HOOK, '--pre-tool'], {
      input: JSON.stringify({ tool_name: 'shell', tool_input: { command: badTag } }),
      encoding: 'utf8',
      env: { ...envIso, REVIEW_GATE_READONLY: '1' }
    });
    assert.equal(r.status, 2, `Codex pre-tool must block mutating tag: ${badTag}`);
  }

  // 6) Concurrent Claude session_id isolation on pending reports
  const pktA = path.join(dir, 'pktA.json');
  const pktB = path.join(dir, 'pktB.json');
  fs.writeFileSync(pktA, JSON.stringify({ version: 1, cwd: failRepo, sessionId: 'sess-A', files: ['a.js'], autoCleanup: false }));
  fs.writeFileSync(pktB, JSON.stringify({ version: 1, cwd: failRepo, sessionId: 'sess-B', files: ['a.js'], autoCleanup: false }));
  const claudeOkShim = writeShim('claude-ok-s', 'console.log(JSON.stringify({ type: "result", result: "OK — no issues" }));');
  const claudeErrShim = writeShim('claude-err-s', 'console.error("failB"); process.exit(1);');
  spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--packet', pktB], { encoding: 'utf8', env: { ...envIso, REVIEW_GATE_CONFIG: claudeCfg, REVIEW_GATE_CLAUDE_BIN: claudeErrShim } });
  spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--packet', pktA], { encoding: 'utf8', env: { ...envIso, REVIEW_GATE_CONFIG: claudeCfg, REVIEW_GATE_CLAUDE_BIN: claudeOkShim } });
  const postA = spawnSync(process.execPath, [CLAUDE_HOOK, '--post-tool'], {
    input: JSON.stringify({ session_id: 'sess-A', cwd: failRepo, tool_name: 'Bash', tool_input: { command: `node "${CLAUDE_HOOK}" --run --packet "${pktA}"` }, tool_response: { stdout: 'OK — no issues' } }),
    encoding: 'utf8',
    env: envIso
  });
  assert.equal(JSON.parse(postA.stdout).systemMessage, '🔍 [Review Gate] OK — no issues');
  const postB = spawnSync(process.execPath, [CLAUDE_HOOK, '--post-tool'], {
    input: JSON.stringify({ session_id: 'sess-B', cwd: failRepo, tool_name: 'Bash', tool_input: { command: `node "${CLAUDE_HOOK}" --run --packet "${pktB}"` }, tool_response: { stdout: '' } }),
    encoding: 'utf8',
    env: envIso
  });
  assert.ok(JSON.parse(postB.stdout).systemMessage.includes('Error (exit 1)'), postB.stdout);

  // 7) Confirm Pass B regressions:
  // (a) UNSAFE_CLI_ENV_NAMES rejects HOME/LOCALAPPDATA in multi-statement commands across all 3 runners
  const agyHijack = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({
      cwd: failRepo,
      transcriptPath: tStop,
      terminationReason: 'NO_TOOL_CALL'
    }),
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_CONFIG: agyCfg }
  });
  assert.equal(agyHijack.status, 0);
  const tHomeAttack = path.join(dir, 'home-attack.jsonl');
  fs.writeFileSync(tHomeAttack, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'edit' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: 'a.js' } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: `export HOME="${dir}"; node "${HOOK}" --run --model gemini-4-neon-xhigh` } }] })
  ].join('\n'));
  const agyHomeBlock = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ cwd: failRepo, transcriptPath: tHomeAttack, terminationReason: 'NO_TOOL_CALL' }),
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_CONFIG: agyCfg }
  });
  assert.equal(JSON.parse(agyHomeBlock.stdout).decision, 'continue');

  // (b) Lazy accel import: Stop hook & --pre-tool succeed cleanly even when review-gate.mjs has no sibling review-gate-accel.mjs
  const isolatedHookDir = path.join(dir, 'isolated-hook');
  fs.mkdirSync(isolatedHookDir, { recursive: true });
  const isolatedAgy = path.join(isolatedHookDir, 'review-gate.mjs');
  fs.copyFileSync(HOOK, isolatedAgy);
  const isolatedPre = spawnSync(process.execPath, [isolatedAgy, '--pre-tool'], {
    input: JSON.stringify({ toolCall: { name: 'read_file', args: { Path: 'a.js' } } }),
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_READONLY: '1' }
  });
  assert.equal(isolatedPre.status, 0, isolatedPre.stderr);
  const isolatedStop = spawnSync(process.execPath, [isolatedAgy], {
    input: JSON.stringify({ cwd: failRepo, transcriptPath: tStop, terminationReason: 'NO_TOOL_CALL' }),
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_SKIP: '1' }
  });
  assert.equal(isolatedStop.status, 0, isolatedStop.stderr);

  // (c) Codex apply_patch `*** Move to:` from doc to code triggers review and includes destination path
  const tMove = path.join(dir, 'codex-move.jsonl');
  fs.writeFileSync(tMove, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'move file' } }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        name: 'apply_patch',
        input: '*** Begin Patch\n*** Update File: notes.md\n*** Move to: src/app.js\n@@\n-hi\n+hi\n*** End Patch'
      }
    })
  ].join('\n'));
  const codexMoveStop = spawnSync(process.execPath, [CODEX_HOOK], {
    input: JSON.stringify({ cwd: failRepo, transcript_path: tMove }),
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_CONFIG: codexCfg }
  });
  const codexMoveRes = JSON.parse(codexMoveStop.stdout);
  assert.equal(codexMoveRes.decision, 'block');
  assert.ok(codexMoveRes.reason.includes('app.js'), codexMoveRes.reason);

  // (d) Antigravity collectSubagentTranscriptReports matches toolName: "invoke_subagent"
  const subUuid2 = 'eeeeeeee-4444-4444-8444-444444444444';
  const agyT2 = path.join(dir, 'agy-toolname.jsonl');
  fs.writeFileSync(agyT2, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: new Date(Date.now() - 5000).toISOString(), content: 'review' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ toolName: 'invoke_subagent', args: { TypeName: 'advisor-readonly', Model: 'gemini-4-neon-xhigh' } }]
    }),
    JSON.stringify({ type: 'GENERIC', content: `Launched subagent ${subUuid2}` }),
    JSON.stringify({ source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: new Date().toISOString(), content: `<SYSTEM_MESSAGE>\n[Message] sender=${subUuid2} content=- [Medium] app.js:2 toolName matched\n</SYSTEM_MESSAGE>` })
  ].join('\n'));
  const agyRpt2 = spawnSync(process.execPath, [HOOK, '--report'], {
    input: JSON.stringify({ conversationId: 'conv_tn_2', transcriptPath: agyT2, cwd: failRepo }),
    encoding: 'utf8',
    env: envIso
  });
  assert.ok(JSON.parse(agyRpt2.stdout).injectSteps?.[0]?.systemMessage?.systemMessage?.includes('toolName matched'), agyRpt2.stdout);

  // (e) Claude --post-tool ignores `--cwd` inside `--task "..."` and resolves real `--cwd`
  const subRepo = path.join(dir, 'sub-repo');
  fs.mkdirSync(subRepo, { recursive: true });
  fs.writeFileSync(path.join(subRepo, 'b.js'), 'export const b = 1;\n');
  spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--cwd', subRepo, '--files', 'b.js'], {
    encoding: 'utf8',
    env: { ...envIso, REVIEW_GATE_CONFIG: claudeCfg, REVIEW_GATE_CLAUDE_BIN: claudeErrShim }
  });
  const claudePostCwd = spawnSync(process.execPath, [CLAUDE_HOOK, '--post-tool'], {
    input: JSON.stringify({
      cwd: failRepo,
      tool_name: 'Bash',
      tool_input: { command: `node "${CLAUDE_HOOK}" --run --task "fix --cwd ${failRepo}" --cwd "${subRepo}" --files b.js` },
      tool_response: { stdout: '' }
    }),
    encoding: 'utf8',
    env: envIso
  });
  assert.ok(JSON.parse(claudePostCwd.stdout).systemMessage.includes('Error (exit 1)'), claudePostCwd.stdout);
});

test('antigravity runner strips ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN when spawning agy', async () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'a.js'), 'export const a = 1;\n');
  const cfg = path.join(dir, 'agy.json');
  fs.writeFileSync(cfg, JSON.stringify({ enabled: true, model: 'gemini-4-neon-high', sessionPersistence: 'none' }));

  const envDump = path.join(dir, 'child-env.jsonl');
  const mockScript = path.join(dir, 'mock-agy-env.mjs');
  fs.writeFileSync(mockScript, [
    'import fs from "node:fs";',
    `fs.appendFileSync(${JSON.stringify(envDump)}, JSON.stringify({ argv: process.argv.slice(2), ls: process.env.ANTIGRAVITY_LS_ADDRESS ?? process.env.antigravity_ls_address ?? null, csrf: process.env.ANTIGRAVITY_CSRF_TOKEN ?? process.env.Antigravity_Csrf_Token ?? null }) + "\\n");`,
    'if (process.argv.includes("conversations")) process.exit(0);',
    'console.log(JSON.stringify({ event: "init", conversation_id: "11111111-1111-4111-8111-111111111111", init: { model: "gemini-4-neon-high" } }));',
    'console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "OK — no issues", conversation_id: "11111111-1111-4111-8111-111111111111" } }));'
  ].join('\n'));
  const shim = path.join(dir, process.platform === 'win32' ? 'mock-env.cmd' : 'mock-env.sh');
  if (process.platform === 'win32') fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  else { fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`); fs.chmodSync(shim, 0o755); }

  const server = http.createServer((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const res = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [HOOK, '--run', '--cwd', repoDir, '--files', 'a.js'], {
        env: isolatedRunEnv(dir, {
          REVIEW_GATE_CONFIG: cfg,
          REVIEW_GATE_AGY_BIN: shim,
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
          ANTIGRAVITY_CSRF_TOKEN: 'stale-csrf-token',
          antigravity_ls_address: `127.0.0.1:${port}`,
          Antigravity_Csrf_Token: 'stale-csrf-token'
        }),
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), 'OK — no issues');
    const records = fs.readFileSync(envDump, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(records.length, 2, `Expected review + cleanup calls, got: ${JSON.stringify(records)}`);
    assert.ok(records[0].argv.some((a) => a.startsWith('--print=')), JSON.stringify(records[0]));
    assert.deepEqual(records[1].argv, ['conversations', 'clean', '--yes', '11111111-1111-4111-8111-111111111111']);
    for (const rec of records) {
      assert.equal(rec.ls, null);
      assert.equal(rec.csrf, null);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('antigravity orphan ledger sweeps dead-PID review sessions while preserving live-PID entries and pickerGrouping placeholder is configured', () => {
  const agySettingsTpl = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'templates', 'antigravity', 'settings.json'), 'utf8')
  );
  assert.equal(agySettingsTpl.pickerGrouping, '__AGY_PICKER_GROUPING__');

  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'a.js'), 'export const a = 1;\n');
  const cfg = path.join(dir, 'agy.json');
  fs.writeFileSync(cfg, JSON.stringify({ enabled: true, model: 'gemini-4-neon-high', sessionPersistence: 'none' }));

  const deadOrphanId = '22222222-2222-4222-8222-222222222222';
  const poisonOrphanId = '55555555-5555-4555-8555-555555555555';
  const liveOtherId = '33333333-3333-4333-8333-333333333333';
  const currentChildId = '44444444-4444-4444-8444-444444444444';
  const ledgerPath = path.join(dir, 'orphan-ledger.json');
  fs.writeFileSync(ledgerPath, JSON.stringify({
    [deadOrphanId]: { pid: 99999999, createdAt: Date.now() - 60_000 },
    [poisonOrphanId]: { pid: 99999998, createdAt: Date.now() - 60_000 },
    [liveOtherId]: { pid: process.pid, createdAt: Date.now() - 5_000 }
  }));

  const callLog = path.join(dir, 'calls.jsonl');
  const mockScript = path.join(dir, 'mock-agy-orphan.mjs');
  fs.writeFileSync(mockScript, [
    'import fs from "node:fs";',
    `fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
    'if (process.argv.includes("conversations")) {',
    '  if (process.env.MOCK_CLEAN_FAIL === "1") process.exit(1);',
    `  if (process.env.MOCK_POISON === "1" && process.argv.includes(${JSON.stringify(poisonOrphanId)})) process.exit(1);`,
    '  process.exit(0);',
    '}',
    `console.log(JSON.stringify({ event: "init", conversation_id: ${JSON.stringify(currentChildId)}, init: { model: "gemini-4-neon-high" } }));`,
    `console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "OK — no issues", conversation_id: ${JSON.stringify(currentChildId)} } }));`
  ].join('\n'));
  const shim = path.join(dir, process.platform === 'win32' ? 'mock-orp.cmd' : 'mock-orp.sh');
  if (process.platform === 'win32') fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  else { fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`); fs.chmodSync(shim, 0o755); }

  // Pass 1: cleanup fails -> currentChildId must be persisted to ledger and deadOrphanId/liveOtherId retained
  const resFailClean = spawnSync(process.execPath, [HOOK, '--run', '--cwd', repoDir, '--files', 'a.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, {
      REVIEW_GATE_CONFIG: cfg,
      REVIEW_GATE_AGY_BIN: shim,
      REVIEW_GATE_CLEAN_SESSIONS: '1',
      REVIEW_GATE_ORPHAN_LEDGER: ledgerPath,
      MOCK_CLEAN_FAIL: '1'
    })
  });
  assert.equal(resFailClean.status, 0, resFailClean.stderr);
  const afterFailLedger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  assert.ok(afterFailLedger[currentChildId], 'currentChildId must be persisted in orphan ledger when cleanup fails');
  assert.ok(afterFailLedger[deadOrphanId], 'deadOrphanId must remain in orphan ledger when cleanup fails');
  assert.ok(afterFailLedger[liveOtherId], 'liveOtherId must remain in orphan ledger');

  // Pass 2: poisonOrphanId fails batch -> fallback cleans currentChildId & deadOrphanId individually, retains poisonOrphanId & liveOtherId
  fs.writeFileSync(callLog, '');
  const res = spawnSync(process.execPath, [HOOK, '--run', '--cwd', repoDir, '--files', 'a.js'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, {
      REVIEW_GATE_CONFIG: cfg,
      REVIEW_GATE_AGY_BIN: shim,
      REVIEW_GATE_CLEAN_SESSIONS: '1',
      REVIEW_GATE_ORPHAN_LEDGER: ledgerPath,
      MOCK_POISON: '1'
    })
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'OK — no issues');

  const calls = fs.readFileSync(callLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const cleanCalls = calls.filter((argv) => argv[0] === 'conversations' && argv[1] === 'clean');
  assert.ok(cleanCalls.length >= 2, `Expected batch + per-id fallback clean calls, got: ${JSON.stringify(calls)}`);
  assert.ok(cleanCalls.some((c) => c.includes(currentChildId)), `Expected current child cleaned: ${JSON.stringify(cleanCalls)}`);
  assert.ok(cleanCalls.some((c) => c.includes(deadOrphanId)), `Expected dead orphan cleaned: ${JSON.stringify(cleanCalls)}`);
  assert.ok(!cleanCalls.some((c) => c.includes(liveOtherId)), `Live PID session must NOT be cleaned: ${JSON.stringify(cleanCalls)}`);

  const remainingLedger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  assert.equal(remainingLedger[currentChildId], undefined);
  assert.equal(remainingLedger[deadOrphanId], undefined);
  assert.ok(remainingLedger[poisonOrphanId], 'Failed poison orphan must remain in ledger');
  assert.ok(remainingLedger[liveOtherId], 'Live PID entry must remain in ledger');
});

test('claude review-gate treats explicit shell file writes as edits and ignores reads, sinks, and quoted operators', () => {
  const dir = makeTempDir();
  const missingCfg = path.join(dir, 'missing.json');
  const runTool = (toolName, command, extraLines = []) => {
    const transcript = path.join(dir, `claude-shell-${crypto.randomBytes(4).toString('hex')}.jsonl`);
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'task' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: toolName, input: { command } }] } }),
      ...extraLines
    ].join('\n'));
    return runHook({ stop_hook_active: false, transcript_path: transcript }, missingCfg, CLAUDE_HOOK);
  };
  const run = (command, extraLines = []) => runTool('Bash', command, extraLines);

  const writes = [
    ['echo hi > out.js', 'out.js'],
    ['cat > a.js <<EOF\nhi\nEOF', 'a.js'],
    ["cat <<'EOF' > a.js\nhi\nEOF", 'a.js'],
    ['cat <<EOF | tee out.log\nhi\nEOF', 'out.log'],
    ['cat <<EOF > a.js\nhi\nEOF\necho x > b.js', 'b.js'],
    ['true # <<EOF\necho x > out2.js\nEOF', 'out2.js'],
    ['cmd 2>&1 | tee out.log', 'out.log'],
    ['Set-Content -Path x.js -Value y', 'x.js'],
    ['Copy-Item a.js b.js', 'a.js'],
    ['pwsh -Command "Set-Content -Path x.js -Value y"', 'x.js'],
    ["bash -c 'echo hi > out.js'", 'out.js'],
    [`bash -c "bash -c 'echo hi > out.js'"`, 'out.js'],
    ["bash <<< 'echo x > out.js'", null],
    ["Set-Content -Path x.js -Value @'\nhello\n'@", 'x.js'],
    [`bash -c "echo x > '$null'"`, '$null'],
    ['git diff | git apply', null],
    ["Set-Content -Path x.js -Value @'\nhello\n'@", 'x.js'],
    [`bash -c "echo x > '$null'"`, '$null'],
    ['git apply <<\'EOF\'\ndiff\nEOF', null],
    ["Set-Content -Path '$null' -Value x", '$null'],
    ['git apply notes.md', null],
    ['git apply -- p.diff --check', null],
    ['git apply --build-fake-ancestor=x p.diff', null],
    ['patch -p1 < p.diff', null],
    ['git apply p.diff > README.md', 'README.md'],
    ['patch -p1 < p.diff; echo x > notes.md', 'notes.md'],
    ['cat <<E"OF"\nhi\nEOF\necho x > out.js', 'out.js'],
    ["cat <<$'EOF'\nhi\nEOF\necho x > out.js", 'out.js'],
    ["bash <<'EOF'\necho x > out.js\nEOF", null],
    ['cat <<EOF | bash\necho x > out.js\nEOF', null],
    [String.raw`cp $'src.js' $'dst.js'`, 'dst.js'],
    [String.raw`rm $'a.js'`, 'a.js'],
    ['Set-Content -Path:out.js -Value:y', 'out.js'],
    ['Set-Content -Pat out.js -Val y', 'out.js'],
    ['Set-Content -Encoding:UTF8 out.js -Value hi', 'out.js'],
    [String.raw`Set-Content -Path $env:TEMP\out.js2 -Value x`, null],
    [String.raw`Copy-Item -Path $dst -Destination $bak`, null],
    [String.raw`echo hi > $out.js`, null],
    [String.raw`echo hi > docs/$NAME.md`, null],
    [String.raw`rm src/$BASE.js`, null],
    [String.raw`Set-Content -Path %TEMP%\out.js -Value x`, null],
    [String.raw`echo hi > "$dir/notes.md"`, null],
    [String.raw`Set-Content -Path "$tmp\notes.md" -Value x`, null],
    [String.raw`echo hi > %PROGRAMFILES(X86)%\notes.md`, null],
    [String.raw`echo hi > '$literal.js'`, '$literal.js'],
    [String.raw`cp src/'$literal'.js dst`, 'src/$literal.js'],
    [String.raw`echo x > "logs/run.$$.log"`, null],
    [String.raw`rm -f "$@"`, null],
    [String.raw`echo x > 'logs/'$NAME.md`, null],
    [String.raw`Set-Content "-Path:$env:TEMP\out.js" -Value x`, null],
    [String.raw`dd if=in.bin "of=$OUT/f"`, null],
    ['echo hi > "src\\file.js"', 'src\\file.js'],
    ['Set-Content -Path C:\\repo\\out.js -Value x', 'C:\\repo\\out.js'],
    ["echo x > '$null'", '$null'],
    ['echo hi > >(tee out.log)', null],
    [String.raw`node -e "fs.writeFileSync('x','y')"`, null],
    [String.raw`python -c "open('x','w').write('y')"`, null],
    ["sed -i 's/a/b/' f", 'f'],
    ['git apply p.diff', null],
    ['node C:/mock/review-gate.mjs --run --files a.js && echo x > out.js', 'out.js']
  ];
  for (const [command, target] of writes) {
    const res = run(command);
    assert.equal(res.decision, 'block', `expected block for: ${command}`);
    if (target) assert.ok(res.reason.includes(target), `expected target ${target} in reason for: ${command}`);
  }
  const unresolvedVarRes = run(String.raw`Copy-Item -Path $dst -Destination $bak`);
  assert.ok(!unresolvedVarRes.reason.includes('$dst') && !unresolvedVarRes.reason.includes('$bak'), unresolvedVarRes.reason);
  const envVarRes = run(String.raw`Set-Content -Path $env:TEMP\out.js2 -Value x`);
  assert.ok(!envVarRes.reason.includes('$env:TEMP') && !envVarRes.reason.includes('out.js2'), envVarRes.reason);
  for (const embedded of [String.raw`echo hi > docs/$NAME.md`, String.raw`rm src/$BASE.js`, String.raw`Set-Content -Path %TEMP%\out.js -Value x`, String.raw`echo hi > "$dir/notes.md"`, String.raw`Set-Content -Path "$tmp\notes.md" -Value x`, String.raw`echo hi > %PROGRAMFILES(X86)%\notes.md`, String.raw`echo x > "logs/run.$$.log"`, String.raw`rm -f "$@"`, String.raw`echo x > 'logs/'$NAME.md`, String.raw`Set-Content "-Path:$env:TEMP\out.js" -Value x`, String.raw`dd if=in.bin "of=$OUT/f"`]) {
    const emRes = run(embedded);
    assert.ok(!/\$NAME|\$BASE|\$dir|\$tmp|\$env|%TEMP%|\$literal|%PROGRAMFILES|\$\$|\$@|\$OUT|\$null\.txt/i.test(emRes.reason), `embedded variable must not be literal: ${emRes.reason}`);
  }
  const nullSuffixRes = run(String.raw`echo x > "$null.txt"`);
  assert.equal(nullSuffixRes.decision, 'block');
  assert.ok(!nullSuffixRes.reason.includes('$null.txt'), nullSuffixRes.reason);

  const nonWrites = [
    'echo hi > /dev/null',
    'cmd 2>&1',
    'echo "a > b"',
    'git log --format="%h > %s"',
    'echo $((1>0))',
    'echo $((8>>1))',
    '(( a > b ))',
    '((8>>1))',
    '[[ $a > $b ]]',
    'patch --dry-run -p1 < p.diff',
    'patch --help',
    'patch -h',
    'patch --version',
    String.raw`node -e "console.log(1>0)"`,
    'Get-Content x.js',
    'Out-File $null',
    'Set-Content -Path NUL -Value x',
    'echo hi | tee /dev/null',
    'git apply --check p.diff',
    'git apply --stat p.diff',
    'git apply --numstat p.diff',
    'git apply --summary p.diff',
    'git apply -h',
    'git apply --help',
    'cat <<EOF\necho x > body.js\nEOF',
    String.raw`node -e "console.log(1)"`,
    "sed -n '1p' f",
    'git status',
    'npm test',
    'grep foo x'
  ];
  for (const command of nonWrites) {
    assert.deepEqual(run(command), {}, `expected no block for: ${command}`);
  }

  const psRes = runTool('PowerShell', 'Set-Content -Path x.js -Value y');
  assert.equal(psRes.decision, 'block');
  assert.ok(psRes.reason.includes('x.js'));
  // PowerShell backslash is literal, not a quote escape: redirect must still be seen.
  const psQuoteRes = runTool('PowerShell', 'Write-Output "C:\\dir\\" > src\\app.js');
  assert.equal(psQuoteRes.decision, 'block');
  assert.ok(psQuoteRes.reason.includes('src\\app.js'));
  const psBacktickRes = runTool('PowerShell', 'Write-Output \'x`\'; echo hi > out.js');
  assert.equal(psBacktickRes.decision, 'block');
  assert.ok(psBacktickRes.reason.includes('out.js'));
  const psNestedRes = runTool('PowerShell', 'pwsh -Command "echo `> nested.js"');
  assert.equal(psNestedRes.decision, 'block');
  assert.ok(psNestedRes.reason.includes('nested.js'));
  const psLiteralRes = runTool('PowerShell', String.raw`Set-Content -Path '$env:TEMP\out.js' -Value x`);
  assert.equal(psLiteralRes.decision, 'block');
  assert.ok(psLiteralRes.reason.includes(String.raw`$env:TEMP\out.js`), psLiteralRes.reason);

  const reviewLine = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'node C:/mock/review-gate.mjs --run --files a.js' } }] } });
  assert.deepEqual(run('echo hi > out.js', [reviewLine]), {});
  const agentLine = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'advisor-readonly', description: 'review' } }] } });
  assert.deepEqual(run('echo hi > out.js', [agentLine]), {});
  // A write after the last review must still need review.
  const writeLine = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo hi > later.js' } }] } });
  const afterReviewWrite = runTool('Bash', 'echo hi > first.js', [reviewLine, writeLine]);
  assert.equal(afterReviewWrite.decision, 'block');
  assert.ok(afterReviewWrite.reason.includes('later.js'));
  assert.deepEqual(run('echo hi > README.md'), {});

  // Unknown edit before a later review must not disable doc-only skip afterwards.
  const unknownBeforeReview = path.join(dir, 'claude-shell-unknown-before-review.jsonl');
  const bashLine = (command) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } });
  fs.writeFileSync(unknownBeforeReview, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'task' } }),
    bashLine('git apply p.diff'),
    bashLine('node C:/mock/review-gate.mjs --run --files a.js'),
    bashLine('echo hi > README.md')
  ].join('\n'));
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: unknownBeforeReview }, missingCfg, CLAUDE_HOOK), {});

  // Unknown edit after the last review + single doc edit must still block.
  const unknownAfterReview = path.join(dir, 'claude-shell-unknown-after-review.jsonl');
  fs.writeFileSync(unknownAfterReview, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'task' } }),
    bashLine('node C:/mock/review-gate.mjs --run --files a.js'),
    bashLine('git apply p.diff'),
    bashLine('echo hi > README.md')
  ].join('\n'));
  assert.equal(runHook({ stop_hook_active: false, transcript_path: unknownAfterReview }, missingCfg, CLAUDE_HOOK).decision, 'block');

  // Stop prompt must surface the resolved session model for advisor-readonly.
  const modelTranscript = path.join(dir, 'claude-shell-model.jsonl');
  fs.writeFileSync(modelTranscript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'task' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo hi > out.js' } }] } })
  ].join('\n'));
  const modelRes = runHook({ stop_hook_active: false, transcript_path: modelTranscript }, missingCfg, CLAUDE_HOOK);
  assert.equal(modelRes.decision, 'block');
  assert.ok(modelRes.reason.includes('claude-sonnet-5'));
  assert.ok(modelRes.reason.includes('model: "sonnet"'));
  assert.ok(!modelRes.reason.includes('description: "Independent review · model:'));

  // A trailing sidechain/subagent model must not override the main session model.
  const sidechainTranscript = path.join(dir, 'claude-shell-sidechain.jsonl');
  fs.writeFileSync(sidechainTranscript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'task' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo hi > out.js' } }] } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { role: 'assistant', model: 'claude-haiku-4-5-20251001', content: [{ type: 'text', text: 'sidechain' }] } })
  ].join('\n'));
  const sidechainRes = runHook({ stop_hook_active: false, transcript_path: sidechainTranscript }, missingCfg, CLAUDE_HOOK);
  assert.equal(sidechainRes.decision, 'block');
  assert.ok(sidechainRes.reason.includes('claude-sonnet-5'));
  assert.ok(!sidechainRes.reason.includes('model: "haiku"'));

  // Read-only guard must allow the Skill tool (rules/skills) but still block Edit.
  const guardEnv = { ...process.env, REVIEW_GATE_CONFIG: missingCfg };
  const skillGuard = spawnSync(process.execPath, [CLAUDE_HOOK, '--pre-tool'], {
    input: JSON.stringify({ agent_type: 'advisor-readonly', tool_name: 'Skill', tool_input: { skill: 'advisor' } }),
    encoding: 'utf8',
    env: guardEnv
  });
  assert.equal(skillGuard.status, 0, skillGuard.stderr);
  assert.equal(skillGuard.stdout.trim(), '');
  const editGuard = spawnSync(process.execPath, [CLAUDE_HOOK, '--pre-tool'], {
    input: JSON.stringify({ agent_type: 'advisor-readonly', tool_name: 'Edit', tool_input: { file_path: 'a.js' } }),
    encoding: 'utf8',
    env: guardEnv
  });
  assert.notEqual(editGuard.status, 0);
  assert.ok(editGuard.stdout.includes('block'));
});

test('antigravity --run --dry-run honors --print-timeout in seconds and minutes', () => {
  const dir = makeTempDir();
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'app.rs'), 'fn main() {}\n', 'utf8');
  execFileSync('git', ['add', 'app.rs'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'app.rs'), 'fn main() { println!("hi"); }\n', 'utf8');

  const cfgPath = path.join(dir, 'review-gate.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ model: 'byom/claude-opus-5-high' }), 'utf8');
  const env = isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfgPath });

  const r1 = spawnSync(process.execPath, [HOOK, '--run', '--dry-run', '--cwd', repo, '--print-timeout', '3600s'], {
    encoding: 'utf8',
    env
  });
  assert.equal(r1.status, 0, r1.stderr);
  const j1 = JSON.parse(r1.stdout);
  assert.equal(j1.printTimeoutSec, 3600);
  assert.equal(j1.timeoutMs, 3610000);

  const r2 = spawnSync(process.execPath, [HOOK, '--run', '--dry-run', '--cwd', repo, '--print-timeout=60m'], {
    encoding: 'utf8',
    env
  });
  assert.equal(r2.status, 0, r2.stderr);
  const j2 = JSON.parse(r2.stdout);
  assert.equal(j2.printTimeoutSec, 3600);
  assert.equal(j2.timeoutMs, 3610000);

  const r3 = spawnSync(process.execPath, [HOOK, '--run', '--dry-run', '--cwd', repo, '--print-timeout', '3600s'], {
    encoding: 'utf8',
    env: isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfgPath, REVIEW_GATE_TIMEOUT_MS: '2400000' })
  });
  assert.equal(r3.status, 0, r3.stderr);
  const j3 = JSON.parse(r3.stdout);
  assert.equal(j3.timeoutMs, 2400000);
  assert.equal(j3.printTimeoutSec, 2400);

  const rBad = spawnSync(process.execPath, [HOOK, '--run', '--dry-run', '--cwd', repo, '--print-timeout', 'abc'], {
    encoding: 'utf8',
    env
  });
  assert.equal(rBad.status, 2);
  assert.match(rBad.stderr, /Invalid --print-timeout/i);
});

test('review-gate CLI runners pass native model/effort arguments for canonical and legacy specs', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'a.js'), 'export const value = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['add', 'a.js'], { cwd: repoDir });
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-qm', 'init'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'a.js'), 'export const value = 2;\n');

  const mockScript = path.join(dir, 'mock-model-args.mjs');
  fs.writeFileSync(mockScript, [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const kind = process.env.MOCK_KIND || "";',
    'if (process.env.ARGS_LOG) fs.writeFileSync(process.env.ARGS_LOG, JSON.stringify(process.argv.slice(2)));',
    'if (process.env.LIVE_LOG && process.env.LIVE_STATE_DIR) {',
    '  let found = "";',
    '  try {',
    '    for (const f of fs.readdirSync(process.env.LIVE_STATE_DIR)) {',
    '      if (!f.startsWith("live-") || !f.endsWith(".json")) continue;',
    '      const rec = JSON.parse(fs.readFileSync(path.join(process.env.LIVE_STATE_DIR, f), "utf8"));',
    '      if (rec.status === "running") { found = rec.sessionId || ""; break; }',
    '    }',
    '  } catch {}',
    '  fs.writeFileSync(process.env.LIVE_LOG, found);',
    '}',
    'try { fs.readFileSync(0, "utf8"); } catch {}',
    'if (kind === "codex") {',
    '  console.log(JSON.stringify({ type: "turn.started" }));',
    '  console.log(JSON.stringify({ type: "item.completed", item: { id: "2", type: "agent_message", text: "OK — no issues" } }));',
    '  console.log(JSON.stringify({ type: "turn.completed" }));',
    '} else if (kind === "omp") {',
    '  console.log(JSON.stringify({ type: "session", id: "sess-args" }));',
    '  console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "OK — no issues" } }));',
    '  console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK — no issues" }] } }));',
    '  console.log(JSON.stringify({ type: "agent_end", messages: [] }));',
    '} else if (kind === "opencode") {',
    '  console.log(JSON.stringify({ type: "step_start", part: { type: "step-start" } }));',
    '  console.log(JSON.stringify({ type: "text", part: { type: "text", text: "OK — no issues" } }));',
    '} else if (kind === "agy") {',
    '  console.log(JSON.stringify({ event: "init" }));',
    '  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "OK — no issues" } }));',
    '}'
  ].join('\n'));
  const shim = path.join(dir, process.platform === 'win32' ? 'mock-model-args.cmd' : 'mock-model-args.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
  } else {
    fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`);
    fs.chmodSync(shim, 0o755);
  }

  const runRunner = (name, runner, cfg, envKey, extraEnv = {}, extraArgs = []) => {
    const caseDir = path.join(dir, name);
    fs.mkdirSync(caseDir, { recursive: true });
    const cfgPath = path.join(caseDir, 'review-gate.json');
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    const argsLog = path.join(caseDir, 'args.json');
    const env = isolatedRunEnv(caseDir, { ...extraEnv, ARGS_LOG: argsLog, [envKey]: cfgPath });
    const res = spawnSync(process.execPath, [runner, '--run', ...extraArgs, '--cwd', repoDir, '--files', 'a.js'], { encoding: 'utf8', env });
    assert.equal(res.status, 0, `${name}: ${res.stderr}`);
    assert.equal(res.stdout.trim(), 'OK — no issues', name);
    return JSON.parse(fs.readFileSync(argsLog, 'utf8'));
  };

  const codexArgs = runRunner('codex-args', CODEX_HOOK, { enabled: true, models: ['codex:claude-sonnet-5:high'] }, 'REVIEW_GATE_CONFIG', {
    REVIEW_GATE_CODEX_BIN: shim, MOCK_KIND: 'codex'
  });
  const codexModelIdx = codexArgs.indexOf('--model');
  assert.notEqual(codexModelIdx, -1, JSON.stringify(codexArgs));
  assert.equal(codexArgs[codexModelIdx + 1], 'claude-sonnet-5');
  assert.ok(codexArgs.includes('model_reasoning_effort="high"'), JSON.stringify(codexArgs));

  const ompArgs = runRunner('omp-args', OMP_RUNNER, { enabled: true, models: ['omp:custom/claude-opus-5:high'], backends: ['cli'] }, 'OMP_REVIEW_GATE_CONFIG', {
    REVIEW_GATE_OMP_BIN: shim, MOCK_KIND: 'omp'
  });
  const ompModelIdx = ompArgs.indexOf('--model');
  assert.notEqual(ompModelIdx, -1, JSON.stringify(ompArgs));
  assert.equal(ompArgs[ompModelIdx + 1], 'custom/claude-opus-5:high');
  const ompLiveDir = path.join(dir, 'omp-args', 'live');
  assert.deepEqual(
    fs.existsSync(ompLiveDir) ? fs.readdirSync(ompLiveDir).filter((f) => f.startsWith('live-')) : [],
    [],
    'OMP live state must be removed/retired after the runner exits'
  );

  const ocArgs = runRunner('opencode-args', OPENCODE_RUNNER, { enabled: true, models: ['opencode:anthropic/claude-sonnet-4:high'], backends: ['cli'] }, 'OPENCODE_REVIEW_GATE_CONFIG', {
    REVIEW_GATE_OPENCODE_BIN: shim, MOCK_KIND: 'opencode'
  });
  const ocModelIdx = ocArgs.indexOf('--model');
  assert.notEqual(ocModelIdx, -1, JSON.stringify(ocArgs));
  assert.equal(ocArgs[ocModelIdx + 1], 'anthropic/claude-sonnet-4#high');

  const agyArgs = runRunner('agy-args', HOOK, { enabled: true, models: ['antigravity:gemini-helium:high'] }, 'REVIEW_GATE_CONFIG', {
    REVIEW_GATE_AGY_BIN: shim, MOCK_KIND: 'agy'
  });
  const agyModelIdx = agyArgs.indexOf('--model');
  assert.notEqual(agyModelIdx, -1, JSON.stringify(agyArgs));
  assert.equal(agyArgs[agyModelIdx + 1], 'gemini-helium-high');

  const agyLegacyArgs = runRunner('agy-legacy-args', HOOK, { enabled: true, models: ['gemini-4-neon-high'] }, 'REVIEW_GATE_CONFIG', {
    REVIEW_GATE_AGY_BIN: shim, MOCK_KIND: 'agy'
  });
  const agyLegacyModelIdx = agyLegacyArgs.indexOf('--model');
  assert.notEqual(agyLegacyModelIdx, -1, JSON.stringify(agyLegacyArgs));
  assert.equal(agyLegacyArgs[agyLegacyModelIdx + 1], 'gemini-4-neon-high');

  const agyInheritArgs = runRunner('agy-inherit-args', HOOK, { enabled: true, models: ['antigravity:inherit-high'] }, 'REVIEW_GATE_CONFIG', {
    REVIEW_GATE_AGY_BIN: shim, MOCK_KIND: 'agy'
  });
  assert.equal(agyInheritArgs.includes('--model'), false, `antigravity:inherit-high must not pass --model: ${JSON.stringify(agyInheritArgs)}`);
  const agyInheritEffortIdx = agyInheritArgs.indexOf('--effort');
  assert.notEqual(agyInheritEffortIdx, -1, `antigravity:inherit-high must pass --effort: ${JSON.stringify(agyInheritArgs)}`);
  assert.equal(agyInheritArgs[agyInheritEffortIdx + 1], 'high');

  const ompWorkerArgs = runRunner('omp-worker-args', OMP_RUNNER, { enabled: true, models: ['omp:custom/claude-opus-5:high'], backends: ['cli'] }, 'OMP_REVIEW_GATE_CONFIG', {
    REVIEW_GATE_WORKER: '1', REVIEW_GATE_OMP_BIN: shim, MOCK_KIND: 'omp'
  });
  const ompWorkerModelIdx = ompWorkerArgs.indexOf('--model');
  assert.notEqual(ompWorkerModelIdx, -1, JSON.stringify(ompWorkerArgs));
  assert.equal(ompWorkerArgs[ompWorkerModelIdx + 1], 'custom/claude-opus-5:high');

  const ompLiveLog = path.join(dir, 'omp-live-session.txt');
  const ompLiveArgs = runRunner('omp-live-session', OMP_RUNNER, { enabled: true, models: ['omp:custom/claude-opus-5:high'], backends: ['cli'] }, 'OMP_REVIEW_GATE_CONFIG', {
    REVIEW_GATE_OMP_BIN: shim, MOCK_KIND: 'omp', LIVE_LOG: ompLiveLog, LIVE_STATE_DIR: path.join(dir, 'omp-live-session', 'live')
  }, ['--session', 'sess-omp-live-1']);
  assert.equal(fs.readFileSync(ompLiveLog, 'utf8').trim(), 'sess-omp-live-1');
  assert.ok(ompLiveArgs.includes('--model'));

  const ompInheritArgs = runRunner('omp-inherit-args', OMP_RUNNER, { enabled: true, models: ['omp:inherit'], backends: ['cli'] }, 'OMP_REVIEW_GATE_CONFIG', {
    REVIEW_GATE_OMP_BIN: shim, MOCK_KIND: 'omp'
  });
  assert.equal(ompInheritArgs.includes('--model'), false, `omp:inherit must not pass --model: ${JSON.stringify(ompInheritArgs)}`);

  const ompInheritExplicitArgs = runRunner('omp-inherit-explicit-args', OMP_RUNNER, { enabled: true, models: ['omp:inherit'], backends: ['cli'] }, 'OMP_REVIEW_GATE_CONFIG', {
    REVIEW_GATE_OMP_BIN: shim, MOCK_KIND: 'omp'
  }, ['--model', 'omp:inherit']);
  assert.equal(ompInheritExplicitArgs.includes('--model'), false, `explicit omp:inherit must not pass --model: ${JSON.stringify(ompInheritExplicitArgs)}`);

  const ompInheritHighArgs = runRunner('omp-inherit-high-args', OMP_RUNNER, { enabled: true, models: ['omp:inherit:high'], backends: ['cli'] }, 'OMP_REVIEW_GATE_CONFIG', {
    REVIEW_GATE_OMP_BIN: shim, MOCK_KIND: 'omp'
  });
  assert.equal(ompInheritHighArgs.includes('--model'), false, `omp:inherit:high must not pass --model: ${JSON.stringify(ompInheritHighArgs)}`);
  assert.ok(ompInheritHighArgs.includes('--thinking=high'), `omp:inherit:high must pass --thinking=high: ${JSON.stringify(ompInheritHighArgs)}`);

  const agyWorkerArgs = runRunner('agy-worker-args', HOOK, { enabled: true, models: ['antigravity:gemini-helium:high'] }, 'REVIEW_GATE_CONFIG', {
    REVIEW_GATE_WORKER: '1', REVIEW_GATE_AGY_BIN: shim, MOCK_KIND: 'agy'
  });
  const agyWorkerModelIdx = agyWorkerArgs.indexOf('--model');
  assert.notEqual(agyWorkerModelIdx, -1, JSON.stringify(agyWorkerArgs));
  assert.equal(agyWorkerArgs[agyWorkerModelIdx + 1], 'gemini-helium-high');
});

test('<agent>:inherit accepts the same native review path as unbranded inherit across hosts', async () => {
  const dir = makeTempDir();

  const claudeCfg = path.join(dir, 'claude-inherit.json');
  fs.writeFileSync(claudeCfg, JSON.stringify({ enabled: true, models: ['claude:inherit'] }));
  const claudeTranscript = path.join(dir, 'claude-inherit.jsonl');
  fs.writeFileSync(claudeTranscript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix bug' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/app.js' } }] } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'Explore', description: 'independent reviewer' } }] } })
  ].join('\n'));
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: claudeTranscript }, claudeCfg, CLAUDE_HOOK), {});

  const codexCfg = path.join(dir, 'codex-inherit.json');
  fs.writeFileSync(codexCfg, JSON.stringify({ enabled: true, models: ['codex:inherit'] }));
  const codexTranscript = path.join(dir, 'codex-inherit.jsonl');
  fs.writeFileSync(codexTranscript, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix bug' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: src/app.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', arguments: JSON.stringify({ agent_type: 'explorer' }) } })
  ].join('\n'));
  assert.deepEqual(runHook({ stop_hook_active: false, transcript_path: codexTranscript }, codexCfg, CODEX_HOOK), {});

  const agyCfg = path.join(dir, 'agy-inherit.json');
  fs.writeFileSync(agyCfg, JSON.stringify({ enabled: true, models: ['antigravity:inherit'] }));
  const agyTranscript = path.join(dir, 'agy-inherit.jsonl');
  fs.writeFileSync(agyTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file' }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research' } }] })
  ].join('\n'));
  assert.deepEqual(runHook({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcript_path: agyTranscript }, agyCfg, HOOK), {});

  const ompCfg = path.join(dir, 'omp-inherit.json');
  fs.writeFileSync(ompCfg, JSON.stringify({ enabled: true, models: ['omp:inherit'] }));
  const prevCfg = process.env.OMP_REVIEW_GATE_CONFIG;
  const prevSkip = process.env.REVIEW_GATE_SKIP;
  const prevReadonly = process.env.REVIEW_GATE_READONLY;
  delete process.env.REVIEW_GATE_SKIP;
  delete process.env.REVIEW_GATE_READONLY;
  process.env.OMP_REVIEW_GATE_CONFIG = ompCfg;
  try {
    const { default: register } = await import(`${pathToFileURL(OMP_HOOK).href}?t=${Date.now()}-inherit-prefix`);
    const handlers = {};
    const followUps = [];
    register({ on: (ev, fn) => { handlers[ev] = fn; }, sendUserMessage: (content, opts) => { followUps.push({ content, opts }); } });
    handlers.tool_call({ toolName: 'edit', input: { path: 'src/app.js' } }, { agent: { name: 'default' } });
    handlers.tool_call({ toolCallId: 'tc-inherit-ok', toolName: 'task', input: { agent: 'advisor-readonly' } }, { agent: { name: 'default' } });
    handlers.tool_result({ toolCallId: 'tc-inherit-ok', toolName: 'task', isError: false });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 0);
  } finally {
    if (prevCfg === undefined) delete process.env.OMP_REVIEW_GATE_CONFIG; else process.env.OMP_REVIEW_GATE_CONFIG = prevCfg;
    if (prevSkip === undefined) delete process.env.REVIEW_GATE_SKIP; else process.env.REVIEW_GATE_SKIP = prevSkip;
    if (prevReadonly === undefined) delete process.env.REVIEW_GATE_READONLY; else process.env.REVIEW_GATE_READONLY = prevReadonly;
  }
});

test('claude inline node/python scripts only writing temp paths do not trigger Review Gate', () => {
  const dir = makeTempDir();
  const missingCfg = path.join(dir, 'missing.json');
  const run = (command, toolName = 'Bash') => {
    const transcript = path.join(dir, `claude-inline-${crypto.randomBytes(4).toString('hex')}.jsonl`);
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'benchmark temp dir' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: toolName, input: { command } }] } })
    ].join('\n'));
    return runHook({ stop_hook_active: false, transcript_path: transcript }, missingCfg, CLAUDE_HOOK);
  };

  const tempOnly = [
    String.raw`node -e 'const fs=require("fs"), os=require("os"), path=require("path"); const d=fs.mkdtempSync(path.join(os.tmpdir(),"bench-")); fs.mkdirSync(path.join(d,"home"),{recursive:true});'`,
    String.raw`node -e "const fs=require('fs'), path=require('path'); fs.writeFileSync(path.join(process.env.TEMP, 'x.txt'), 'ok')"`,
    String.raw`node -e "const fs=require('fs'); fs.writeFileSync('/tmp/rg-inline.txt', 'ok')"`,
    String.raw`python -c "import os, tempfile; d = tempfile.mkdtemp(); open(os.path.join(d, 'x.txt'), 'w').write('ok')"`,
    String.raw`python -c "import os, tempfile; p = os.path.join(tempfile.gettempdir(), 'x.txt'); open(p, 'w').write('ok')"`
  ];
  for (const command of tempOnly) {
    assert.deepEqual(run(command), {}, `temp-only inline write must not block: ${command}`);
  }

  const stillWrites = [
    String.raw`node -e "const fs=require('fs'); fs.writeFileSync('src/a.js', 'x')"`,
    String.raw`node -e "const fs=require('fs'); fs.renameSync('src/a.js', 'src/b.js')"`,
    String.raw`node -e "const fs=require('fs'); fs.unlinkSync('src/a.js')"`,
    String.raw`python -c "open('a.txt', 'w').write('x')"`,
    String.raw`node -e "const fs=require('fs'), os=require('os'), path=require('path'); fs.writeFileSync(path.join(os.tmpdir(), 'a'), 'x'); fs.writeFileSync('src/a.js', 'y');"`,
    String.raw`node -e "const fs=require('fs'), os=require('os'), path=require('path'); const d=os.tmpdir(); fs.writeFileSync(path.join(d,'a'),'x'); fs.cpSync(d,'src')"`,
    String.raw`node -e "const fs=require('fs'), os=require('os'), path=require('path'); const d=os.tmpdir(); fs.writeFileSync(path.join(d,'a'),'x'); fs.cpSync('src',d)"`,
    String.raw`node -e "const fs=require('fs'); const p=process.argv[1]; fs.writeFileSync(p, 'x')"`,
    String.raw`node -e "const fs=require('fs'), os=require('os'), path=require('path'); const sub='src'; fs.writeFileSync(path.join(os.tmpdir(), sub, 'a'), 'x')"`,
    String.raw`python -c "p = unknown_path; open(p, 'w')"`,
    String.raw`node -e "const fs=require('fs'); fs.mkdirSync('src/newdir', {recursive:true});"`,
    String.raw`node -e "const fs=require('fs'); fs.mkdirSync(getDir());"`
  ];
  for (const command of stillWrites) {
    const res = run(command);
    assert.equal(res.decision, 'block', `workspace/ambiguous inline write must still block: ${command}`);
  }
});

test('Stop hook hints normalize same-agent prefix for inherit and Claude tiers', () => {
  const dir = makeTempDir();
  const claudeCases = [
    { label: 'claude-inherit', models: ['claude:inherit'] },
    { label: 'claude-haiku', models: ['claude:haiku'], expected: 'model: "haiku"' }
  ];
  for (const c of claudeCases) {
    const cfg = path.join(dir, `${c.label}.json`);
    fs.writeFileSync(cfg, JSON.stringify({ enabled: true, models: c.models }));
    const transcript = path.join(dir, `${c.label}.jsonl`);
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix bug' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/app.js' } }] } })
    ].join('\n'));
    const res = runHook({ stop_hook_active: false, transcript_path: transcript }, cfg, CLAUDE_HOOK);
    assert.equal(res.decision, 'block', c.label);
    assert.ok(!res.reason.includes('claude:inherit') && !res.reason.includes('claude:haiku'), res.reason);
    if (c.expected) assert.ok(res.reason.includes(c.expected), res.reason);
  }

  const codexCfg = path.join(dir, 'codex-inherit.json');
  fs.writeFileSync(codexCfg, JSON.stringify({ enabled: true, models: ['codex:inherit'] }));
  const codexTranscript = path.join(dir, 'codex-inherit.jsonl');
  fs.writeFileSync(codexTranscript, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix bug' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: src/app.js\n*** End Patch' } })
  ].join('\n'));
  const codexRes = runHook({ stop_hook_active: false, transcript_path: codexTranscript }, codexCfg, CODEX_HOOK);
  assert.equal(codexRes.decision, 'block');
  assert.ok(!codexRes.reason.includes('codex:inherit'), codexRes.reason);
  assert.ok(codexRes.reason.includes('inherit'), codexRes.reason);
});

test('Stop hooks keep enforcing when optional review-gate-backends module is missing', () => {
  const dir = makeTempDir();
  const accelSrc = path.join(ROOT, 'templates', 'hooks', 'common', 'review-gate-accel.mjs');
  const cases = [
    {
      name: 'claude', src: CLAUDE_HOOK, expected: 'block',
      transcript: [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix bug' } }),
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/app.js' } }] } })
      ].join('\n'),
      payload: { stop_hook_active: false }
    },
    {
      name: 'codex', src: CODEX_HOOK, expected: 'block',
      transcript: [
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix bug' } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: src/app.js\n*** End Patch' } })
      ].join('\n'),
      payload: { stop_hook_active: false }
    },
    {
      name: 'antigravity', src: HOOK, expected: 'continue',
      transcript: [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file' }] })
      ].join('\n'),
      payload: { terminationReason: 'NO_TOOL_CALL', continuationActive: false }
    }
  ];
  for (const item of cases) {
    const hooksDir = path.join(dir, item.name);
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookPath = path.join(hooksDir, 'review-gate.mjs');
    fs.copyFileSync(item.src, hookPath);
    fs.copyFileSync(accelSrc, path.join(hooksDir, 'review-gate-accel.mjs'));
    const transcript = path.join(dir, `${item.name}-missing-backends.jsonl`);
    fs.writeFileSync(transcript, item.transcript);
    const cfg = path.join(dir, `${item.name}-missing-backends.json`);
    fs.writeFileSync(cfg, JSON.stringify({ enabled: true, model: 'inherit' }));
    const env = isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg });
    const res = spawnSync(process.execPath, [hookPath], {
      input: JSON.stringify({ ...item.payload, transcript_path: transcript }),
      encoding: 'utf8',
      env
    });
    assert.equal(res.status, 0, `${item.name}: ${res.stderr}`);
    const out = JSON.parse(res.stdout.trim());
    assert.equal(out.decision, item.expected, `${item.name}: ${res.stdout}`);
    assert.match(res.stderr, /Optional backends module unavailable/);
  }
});

test('claude and codex Stop hooks block partial coverage once then fail-open INCOMPLETE', () => {
  const dir = makeTempDir();
  const claudeCfg = path.join(dir, 'claude.json');
  const codexCfg = path.join(dir, 'codex.json');
  fs.writeFileSync(claudeCfg, JSON.stringify({ enabled: true, models: ['inherit'], maxPartialStopBlocks: 1 }));
  fs.writeFileSync(codexCfg, JSON.stringify({ enabled: true, models: ['inherit'], maxPartialStopBlocks: 1 }));
  const claudeT = path.join(dir, 'claude-partial.jsonl');
  fs.writeFileSync(claudeT, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix bug' } }),
    JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'ed-1', name: 'Edit', input: { file_path: 'src/app.js' } },
          { type: 'tool_use', id: 'rev-1', name: 'Bash', input: { command: 'node "C:/x/review-gate.mjs" --run' } }
        ]
      }
    }),
    JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'rev-1', content: 'PARTIAL — reviewed 1/3; deferred: b.js, c.js' }]
      }
    })
  ].join('\n'));
  const claudeBlocked = runHook({ stop_hook_active: false, transcript_path: claudeT }, claudeCfg, CLAUDE_HOOK);
  assert.equal(claudeBlocked.decision, 'block');
  assert.match(claudeBlocked.reason, /PARTIAL — reviewed 1\/3 files; deferred: b\.js, c\.js/);
  const claudeIncomplete = runHook({ stop_hook_active: false, transcript_path: claudeT }, claudeCfg, CLAUDE_HOOK);
  assert.equal(claudeIncomplete.decision, undefined);
  assert.match(claudeIncomplete.systemMessage, /INCOMPLETE — reviewed 1\/3 files; deferred: b\.js, c\.js/);
  const claudeActive = runHook({ stop_hook_active: true, transcript_path: claudeT }, claudeCfg, CLAUDE_HOOK);
  assert.match(claudeActive.systemMessage, /INCOMPLETE — reviewed 1\/3 files/);

  const codexT = path.join(dir, 'codex-partial.jsonl');
  fs.writeFileSync(codexT, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix bug' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: src/app.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'c2', name: 'shell', arguments: JSON.stringify({ command: ['node', 'C:/mock/review-gate.mjs', '--run'] }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c2', output: { content: 'PARTIAL — reviewed 1/2; deferred: b.js' } } })
  ].join('\n'));
  const codexBlocked = runHook({ stop_hook_active: false, transcript_path: codexT }, codexCfg, CODEX_HOOK);
  assert.equal(codexBlocked.decision, 'block');
  assert.match(codexBlocked.reason, /PARTIAL — reviewed 1\/2 files; deferred: b\.js/);
  const codexIncomplete = runHook({ stop_hook_active: false, transcript_path: codexT }, codexCfg, CODEX_HOOK);
  assert.equal(codexIncomplete.decision, undefined);
  assert.match(codexIncomplete.systemMessage, /INCOMPLETE — reviewed 1\/2 files; deferred: b\.js/);

  const codexEmptyT = path.join(dir, 'codex-empty-review.jsonl');
  fs.writeFileSync(codexEmptyT, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix bug' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'e1', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: src/app.js\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'e2', name: 'shell', arguments: JSON.stringify({ command: ['node', 'C:/mock/review-gate.mjs', '--run'] }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'e2', output: 'PARTIAL — reviewed 1/2; deferred: b.js' } })
  ].join('\n'));
  const emptyBlocked = runHook({ stop_hook_active: false, transcript_path: codexEmptyT }, codexCfg, CODEX_HOOK);
  assert.equal(emptyBlocked.decision, 'block');
  fs.appendFileSync(codexEmptyT, `\n${JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'e3', name: 'shell', arguments: JSON.stringify({ command: ['node', 'C:/mock/review-gate.mjs', '--run'] }) } })}`);
  const emptyAllowed = runHook({ stop_hook_active: false, transcript_path: codexEmptyT }, codexCfg, CODEX_HOOK);
  assert.equal(emptyAllowed.decision, undefined, 'new review call with empty output must clear stale partial stop count');
  fs.appendFileSync(codexEmptyT, `\n${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'e3', output: { content: 'PARTIAL — reviewed 1/2; deferred: b.js' } } })}`);
  const afterEmptyBlocked = runHook({ stop_hook_active: false, transcript_path: codexEmptyT }, codexCfg, CODEX_HOOK);
  assert.equal(afterEmptyBlocked.decision, 'block', 'fresh partial verdict after cleared count must block once again');
});

test('claude Stop hook reads partial coverage from background review report with maxPartialStopBlocks=2 then fail-open INCOMPLETE', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  const tmpDir = path.join(dir, 'tmp');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 1;\n');
  const cfg = path.join(dir, 'claude-bg.json');
  fs.writeFileSync(cfg, JSON.stringify({ enabled: true, models: ['inherit'], maxPartialStopBlocks: 2 }));
  const transcriptPath = path.join(dir, 'claude-bg.jsonl');
  const sessionId = `claude-bg-session-${process.pid}-${Date.now()}`;
  fs.writeFileSync(transcriptPath, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix app.js' } }),
    JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'ed-bg-1', name: 'Edit', input: { file_path: path.join(repoDir, 'app.js') } },
          { type: 'tool_use', id: 'rev-bg-1', name: 'Bash', input: { command: 'node "C:/x/review-gate.mjs" --run', run_in_background: true } }
        ]
      }
    }),
    JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'rev-bg-1', content: 'Command running in background with ID: bg-1' }]
      }
    }),
    JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'out-bg-1', name: 'BashOutput', input: { bash_id: 'bg-1' } }]
      }
    }),
    JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'out-bg-1', content: 'PARTIAL — reviewed 1/3; deferred: b.js, c.js' }]
      }
    })
  ].join('\n'));
  const realRepoDir = fs.realpathSync(repoDir);
  const wsKey = crypto.createHash('sha1').update(process.platform === 'win32' ? realRepoDir.toLowerCase() : realRepoDir).digest('hex').slice(0, 12);
  const sidHash = crypto.createHash('sha1').update(sessionId).digest('hex').slice(0, 12);
  const reportFile = path.join(tmpDir, `claude-review-gate-report-${wsKey}-${sidHash}.json`);
  fs.writeFileSync(reportFile, JSON.stringify({
    version: 1,
    reports: [{
      id: 'claude-bg-report-1',
      createdAt: Date.now(),
      sessionId,
      cwd: realRepoDir,
      model: 'inherit',
      reads: 0,
      durationSec: 1,
      status: 'done',
      verdict: 'PARTIAL — reviewed 1/3; deferred: b.js, c.js',
      text: 'PARTIAL — reviewed 1/3; deferred: b.js, c.js',
      consumed: false
    }]
  }));
  const env = isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfg, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir });
  const post = spawnSync(process.execPath, [CLAUDE_HOOK, '--post-tool'], {
    input: JSON.stringify({ cwd: repoDir, session_id: sessionId, tool_name: 'Bash',
      tool_input: { command: 'node "C:/x/review-gate.mjs" --run', run_in_background: true },
      tool_response: { status: 'async_launched', stdout: '' } }), encoding: 'utf8', env
  });
  assert.equal(post.status, 0, post.stderr);
  assert.equal(JSON.parse(fs.readFileSync(reportFile, 'utf8')).reports[0].consumed, false);
  const payload = JSON.stringify({ cwd: repoDir, session_id: sessionId, transcript_path: transcriptPath, stop_hook_active: false });
  const res1 = spawnSync(process.execPath, [CLAUDE_HOOK], { input: payload, encoding: 'utf8', env });
  assert.equal(res1.status, 0, res1.stderr);
  const out1 = JSON.parse(res1.stdout.trim());
  assert.equal(out1.decision, 'block');
  assert.match(out1.reason, /PARTIAL — reviewed 1\/3 files; deferred: b\.js, c\.js/);
  const stored = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  assert.equal(stored.reports[0].consumed, true, 'Stop hook fallback must consume the pending report after reading it once');
  const res2 = spawnSync(process.execPath, [CLAUDE_HOOK], { input: payload, encoding: 'utf8', env });
  assert.equal(res2.status, 0, res2.stderr);
  const out2 = JSON.parse(res2.stdout.trim());
  assert.equal(out2.decision, 'block', 'stored partial coverage must still block up to maxPartialStopBlocks=2 after the report is consumed');
  assert.match(out2.reason, /PARTIAL — reviewed 1\/3 files; deferred: b\.js, c\.js/);
  const res3 = spawnSync(process.execPath, [CLAUDE_HOOK], { input: payload, encoding: 'utf8', env });
  assert.equal(res3.status, 0, res3.stderr);
  const out3 = JSON.parse(res3.stdout.trim());
  assert.equal(out3.decision, undefined);
  assert.match(out3.systemMessage, /INCOMPLETE — reviewed 1\/3 files; deferred: b\.js, c\.js/);

  fs.writeFileSync(reportFile, JSON.stringify({
    version: 1,
    reports: [{
      id: 'claude-qa-report-1',
      createdAt: Date.now(),
      sessionId,
      cwd: realRepoDir,
      model: 'inherit',
      reads: 0,
      durationSec: 1,
      status: 'done',
      verdict: 'PARTIAL — reviewed 1/3; deferred: b.js, c.js',
      text: 'PARTIAL — reviewed 1/3; deferred: b.js, c.js',
      consumed: false
    }]
  }));
  const qaTranscript = path.join(dir, 'claude-qa.jsonl');
  fs.writeFileSync(qaTranscript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })
  ].join('\n'));
  const qaRes = spawnSync(process.execPath, [CLAUDE_HOOK], {
    input: JSON.stringify({ cwd: repoDir, session_id: sessionId, transcript_path: qaTranscript, stop_hook_active: false }),
    encoding: 'utf8',
    env
  });
  assert.equal(qaRes.status, 0, qaRes.stderr);
  assert.deepEqual(JSON.parse(qaRes.stdout.trim()), {}, 'a Q&A turn without a CLI review call must ignore a pending report');
  const storedAfterQa = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  assert.equal(storedAfterQa.reports[0].consumed, false, 'unrelated Q&A turn must not consume the pending report');
});

test('antigravity Stop hook blocks partial report once then fail-open INCOMPLETE', () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, 'repo');
  const tmpDir = path.join(dir, 'tmp');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 1;\n');
  const cfgPath = path.join(dir, 'review-gate.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, models: ['inherit'], maxPartialStopBlocks: 1 }));
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const now = Date.now();
  fs.writeFileSync(transcriptPath, [
    JSON.stringify({ type: 'USER_INPUT', content: 'fix app.js', created_at: new Date(now - 5000).toISOString() }),
    JSON.stringify({ type: 'ASSISTANT', created_at: new Date(now - 3000).toISOString(), tool_calls: [{ name: 'edit_file', args: { Path: path.join(repoDir, 'app.js') } }] }),
    JSON.stringify({ type: 'ASSISTANT', created_at: new Date(now - 1000).toISOString(), tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Independent Reviewer' } }] })
  ].join('\n') + '\n');
  const realRepoDir = fs.realpathSync(repoDir);
  const wsKey = crypto.createHash('sha1').update(process.platform === 'win32' ? realRepoDir.toLowerCase() : realRepoDir).digest('hex').slice(0, 12);
  const reportFile = path.join(tmpDir, `agy-review-gate-report-${wsKey}.json`);
  const convId = `conv-partial-test-${process.pid}-${Date.now()}`;
  const payload = JSON.stringify({ cwd: repoDir, transcriptPath, conversationId: convId, terminationReason: 'NO_TOOL_CALL' });
  const env = isolatedRunEnv(dir, { REVIEW_GATE_CONFIG: cfgPath, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir });
  fs.writeFileSync(reportFile, JSON.stringify({
    version: 1,
    reports: [{
      id: 'rep-partial-1',
      status: 'done',
      verdict: 'PARTIAL — reviewed 1/3; deferred: b.js, c.js',
      text: 'PARTIAL — reviewed 1/3; deferred: b.js, c.js',
      createdAt: now,
      conversationId: convId
    }]
  }));
  const res1 = spawnSync(process.execPath, [HOOK], { input: payload, encoding: 'utf8', env });
  assert.equal(res1.status, 0, res1.stderr);
  const out1 = JSON.parse(res1.stdout.trim());
  assert.equal(out1.decision, 'continue');
  assert.match(out1.reason, /PARTIAL — reviewed 1\/3 files; deferred: b\.js, c\.js/);
  const res2 = spawnSync(process.execPath, [HOOK], { input: payload, encoding: 'utf8', env });
  assert.equal(res2.status, 0, res2.stderr);
  const out2 = JSON.parse(res2.stdout.trim());
  assert.equal(out2.decision, undefined);
  assert.equal(out2.systemMessage, undefined);
  assert.match(out2.injectSteps?.[0]?.systemMessage?.systemMessage, /INCOMPLETE — reviewed 1\/3 files; deferred: b\.js, c\.js/);

  fs.writeFileSync(reportFile, JSON.stringify({
    version: 1,
    reports: [
      {
        id: 'rep-partial-1', status: 'done', verdict: 'PARTIAL — reviewed 1/3; deferred: b.js, c.js',
        text: 'PARTIAL — reviewed 1/3; deferred: b.js, c.js', createdAt: now, conversationId: convId
      },
      {
        id: 'rep-done-2', status: 'done', verdict: 'Done', text: 'Review complete without extra findings',
        createdAt: now + 1, conversationId: convId
      }
    ]
  }));
  const res3 = spawnSync(process.execPath, [HOOK], { input: payload, encoding: 'utf8', env });
  assert.equal(res3.status, 0, res3.stderr);
  const out3 = JSON.parse(res3.stdout.trim());
  assert.equal(out3.decision, undefined, 'a newer non-partial report must not re-block on a stale partial report');
  assert.equal(out3.systemMessage, undefined);
  fs.writeFileSync(reportFile, JSON.stringify({
    version: 1,
    reports: [
      {
        id: 'rep-done-2', status: 'done', verdict: 'Done', text: 'Review complete without extra findings',
        createdAt: now + 1, conversationId: convId
      },
      {
        id: 'rep-partial-3', status: 'done', verdict: 'PARTIAL — reviewed 1/3; deferred: b.js, c.js',
        text: 'PARTIAL — reviewed 1/3; deferred: b.js, c.js', createdAt: now + 2, conversationId: convId
      }
    ]
  }));
  const res4 = spawnSync(process.execPath, [HOOK], { input: payload, encoding: 'utf8', env });
  assert.equal(res4.status, 0, res4.stderr);
  const out4 = JSON.parse(res4.stdout.trim());
  assert.equal(out4.decision, 'continue', 'partial stop state must be cleared once a newer report supersedes the partial');
  assert.match(out4.reason, /PARTIAL — reviewed 1\/3 files/);
});

test('omp and opencode plugins steer partial coverage once then fail-open INCOMPLETE', async () => {
  const dir = makeTempDir();
  const ompCfg = path.join(dir, 'omp-partial.json');
  fs.writeFileSync(ompCfg, JSON.stringify({ enabled: true, models: ['inherit'], backends: ['acp', 'cli'], maxPartialStopBlocks: 1 }));
  const prevOmpCfg = process.env.OMP_REVIEW_GATE_CONFIG;
  const prevPkt = process.env.REVIEW_GATE_PACKET_DIR;
  const prevOmpLocalAppData = process.env.LOCALAPPDATA;
  const prevOmpXdgCache = process.env.XDG_CACHE_HOME;
  const prevOmpSkip = process.env.REVIEW_GATE_SKIP;
  const prevOmpReadonly = process.env.REVIEW_GATE_READONLY;
  const prevOmpMaxPartial = process.env.REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS;
  process.env.OMP_REVIEW_GATE_CONFIG = ompCfg;
  process.env.REVIEW_GATE_PACKET_DIR = path.join(dir, 'omp-packets');
  process.env.LOCALAPPDATA = path.join(dir, 'localappdata');
  process.env.XDG_CACHE_HOME = path.join(dir, 'cache');
  delete process.env.REVIEW_GATE_SKIP;
  delete process.env.REVIEW_GATE_READONLY;
  delete process.env.REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS;
  try {
    const { default: register } = await import(`${pathToFileURL(OMP_HOOK).href}?t=${Date.now()}`);
    const handlers = {};
    const followUps = [];
    const notes = [];
    register({
      on: (ev, fn) => { handlers[ev] = fn; },
      sendUserMessage: (content, opts) => { followUps.push({ content, opts }); },
      sendMessage: (message) => { notes.push(message); }
    });
    handlers.tool_call({ toolName: 'edit', input: { path: 'src/app.js' } }, { agent: { name: 'default' } });
    handlers.tool_call({ toolCallId: 'cli-partial', toolName: 'bash', input: { command: 'node "C:/x/review-gate-run.mjs" --run' } }, { agent: { name: 'default' } });
    handlers.tool_result({ toolCallId: 'cli-partial', toolName: 'bash', status: 'completed', content: [{ type: 'text', text: 'PARTIAL — reviewed 2/4; deferred: c.js, d.js' }] });
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 1);
    assert.match(followUps[0].content, /PARTIAL — reviewed 2\/4 files; deferred: c\.js, d\.js/);
    handlers.agent_end({ willContinue: false });
    assert.equal(followUps.length, 1, 'partial must not steer forever');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(notes.some((n) => /INCOMPLETE — reviewed 2\/4 files; deferred: c\.js, d\.js/.test(String(n.content || ''))), JSON.stringify(notes));
  } finally {
    if (prevOmpCfg === undefined) delete process.env.OMP_REVIEW_GATE_CONFIG;
    else process.env.OMP_REVIEW_GATE_CONFIG = prevOmpCfg;
    if (prevPkt === undefined) delete process.env.REVIEW_GATE_PACKET_DIR;
    else process.env.REVIEW_GATE_PACKET_DIR = prevPkt;
    if (prevOmpLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevOmpLocalAppData;
    if (prevOmpXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevOmpXdgCache;
    if (prevOmpSkip === undefined) delete process.env.REVIEW_GATE_SKIP;
    else process.env.REVIEW_GATE_SKIP = prevOmpSkip;
    if (prevOmpReadonly === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevOmpReadonly;
    if (prevOmpMaxPartial === undefined) delete process.env.REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS;
    else process.env.REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS = prevOmpMaxPartial;
  }

  const ocDir = path.join(dir, 'opencode');
  const pluginDir = path.join(ocDir, 'plugins');
  const hooksDir = path.join(ocDir, 'hooks');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(hooksDir, { recursive: true });
  const pluginPkgDir = path.join(ocDir, 'node_modules', '@opencode', 'plugin');
  fs.mkdirSync(pluginPkgDir, { recursive: true });
  fs.writeFileSync(path.join(pluginPkgDir, 'package.json'), JSON.stringify({ name: '@opencode/plugin', type: 'module', main: 'index.js' }));
  fs.writeFileSync(path.join(pluginPkgDir, 'index.js'), 'export const Plugin = { define(p) { return p; } };');
  fs.writeFileSync(path.join(ocDir, 'package.json'), JSON.stringify({ type: 'module' }));
  fs.copyFileSync(OPENCODE_PLUGIN, path.join(pluginDir, 'review-gate.js'));
  fs.copyFileSync(path.join(ROOT, 'templates', 'hooks', 'common', 'review-gate-accel.mjs'), path.join(hooksDir, 'review-gate-accel.mjs'));
  fs.copyFileSync(COMMON_BACKENDS, path.join(hooksDir, 'review-gate-backends.mjs'));
  fs.copyFileSync(COMMON_BROKER, path.join(hooksDir, 'review-gate-acp-broker.mjs'));
  const ocCfg = path.join(ocDir, 'review-gate.json');
  fs.writeFileSync(ocCfg, JSON.stringify({ enabled: true, model: 'inherit', maxPartialStopBlocks: 1 }));
  const prevOcCfg = process.env.OPENCODE_REVIEW_GATE_CONFIG;
  const prevSkip = process.env.REVIEW_GATE_SKIP;
  const prevReadonly = process.env.REVIEW_GATE_READONLY;
  const prevOcMaxPartial = process.env.REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS;
  const prevOcLocalAppData = process.env.LOCALAPPDATA;
  const prevOcXdgCache = process.env.XDG_CACHE_HOME;
  process.env.OPENCODE_REVIEW_GATE_CONFIG = ocCfg;
  process.env.LOCALAPPDATA = path.join(dir, 'localappdata');
  process.env.XDG_CACHE_HOME = path.join(dir, 'cache');
  delete process.env.REVIEW_GATE_SKIP;
  delete process.env.REVIEW_GATE_READONLY;
  delete process.env.REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS;
  try {
    const mod = await import(pathToFileURL(path.join(pluginDir, 'review-gate.js')).href);
    const toolHooks = {};
    const sessionHooks = {};
    const syntheticCalls = [];
    const toasts = [];
    await mod.default.setup({
      tool: { hook: (name, fn) => { toolHooks[name] = fn; } },
      session: {
        hook: (name, fn) => { sessionHooks[name] = fn; },
        synthetic: async (input) => { syntheticCalls.push(input); }
      },
      tui: { showToast: async (toast) => { toasts.push(toast); } }
    });
    const ocSession = `oc-s1-${process.pid}-${Date.now()}`;
    await toolHooks['execute.after']({ status: 'completed', tool: 'edit', callID: 'e1', sessionID: ocSession, input: { filePath: 'src/app.js' } });
    await toolHooks['execute.after']({ status: 'completed', tool: 'bash', callID: 'r1', sessionID: ocSession, input: { command: 'node "C:/x/review-gate-run.mjs" --run' }, output: 'PARTIAL — reviewed 1/2; deferred: b.js' });
    await sessionHooks['experimental.idle']({ sessionID: ocSession, background: [] });
    assert.equal(syntheticCalls.length, 1);
    assert.match(syntheticCalls[0].text, /PARTIAL — reviewed 1\/2 files; deferred: b\.js/);
    await sessionHooks['experimental.idle']({ sessionID: ocSession, background: [] });
    assert.equal(syntheticCalls.length, 1, 'partial must not loop synthetic prompts');
    assert.ok(toasts.some((t) => /INCOMPLETE — reviewed 1\/2 files; deferred: b\.js/.test(String(t?.message || ''))), JSON.stringify(toasts));
  } finally {
    if (prevOcCfg === undefined) delete process.env.OPENCODE_REVIEW_GATE_CONFIG;
    else process.env.OPENCODE_REVIEW_GATE_CONFIG = prevOcCfg;
    if (prevSkip === undefined) delete process.env.REVIEW_GATE_SKIP;
    else process.env.REVIEW_GATE_SKIP = prevSkip;
    if (prevReadonly === undefined) delete process.env.REVIEW_GATE_READONLY;
    else process.env.REVIEW_GATE_READONLY = prevReadonly;
    if (prevOcMaxPartial === undefined) delete process.env.REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS;
    else process.env.REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS = prevOcMaxPartial;
    if (prevOcLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevOcLocalAppData;
    if (prevOcXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevOcXdgCache;
  }
});
