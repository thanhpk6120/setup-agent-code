import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as U from '../core/lib/util.mjs';
import {
  AcpStdioClient,
  buildSpawnSpec,
  extractTextFromUpdate,
  isInvalidPayloadErrorResponse,
  isQuotaErrorResponse,
  isWritePermissionRequest,
  pickPermissionOption,
  resolveAdaptiveInitTimeoutMs,
  startBrokerServer
} from '../templates/hooks/common/review-gate-acp-broker.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-backends-suite-'));
after(() => {
  try {
    if (fs.existsSync(TMP_ROOT)) U.trash(TMP_ROOT);
  } catch { /* best-effort soft delete */ }
});

function mkTestDir(prefix) {
  return fs.mkdtempSync(path.join(TMP_ROOT, prefix));
}

function isolatedEnv(tmpDir, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    const lk = k.toLowerCase();
    if (
      lk.startsWith('review_gate_') ||
      lk.startsWith('antigravity_') ||
      lk === 'claude_config_dir' ||
      lk === 'orca_cli_command' ||
      lk === 'orca_dev_repo_root'
    ) continue;
    env[k] = v;
  }
  const isoTmp = path.join(tmpDir, 'tmp');
  const isoHome = path.join(tmpDir, 'home');
  fs.mkdirSync(isoTmp, { recursive: true });
  fs.mkdirSync(isoHome, { recursive: true });
  return {
    ...env,
    HOME: isoHome,
    USERPROFILE: isoHome,
    TMP: isoTmp,
    TEMP: isoTmp,
    TMPDIR: isoTmp,
    XDG_CONFIG_HOME: path.join(tmpDir, 'xdg-config'),
    XDG_DATA_HOME: path.join(tmpDir, 'xdg-data'),
    XDG_CACHE_HOME: path.join(tmpDir, 'cache'),
    LOCALAPPDATA: path.join(tmpDir, 'localappdata'),
    APPDATA: path.join(tmpDir, 'appdata'),
    REVIEW_GATE_PACKET_DIR: path.join(tmpDir, 'packets'),
    REVIEW_GATE_CHECKPOINT_DIR: path.join(tmpDir, 'ckpt'),
    REVIEW_GATE_ORPHAN_LEDGER: path.join(tmpDir, 'orphans.json'),
    REVIEW_GATE_COOLDOWN_FILE: path.join(tmpDir, 'cooldown.json'),
    ...extra
  };
}

function runNodeAsync(args, { env, input = undefined, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      env,
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      resolve({ status: null, stdout, stderr: `${stderr}\nTIMED OUT` });
    }, timeoutMs);
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: 1, stdout, stderr: err?.message || String(err) });
    });
  });
}
import {
  normalizeModelKey,
  parseAgentModelSpec,
  probeBrokerStatus,
  resolveBackendsConfig,
  runBackendChain,
  runViaAcp,
  runViaOrca
} from '../templates/hooks/common/review-gate-backends.mjs';

function createMockAcpServerScript(dir) {
  const scriptPath = path.join(dir, 'mock-acp-server.mjs');
  const code = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let seq = 0;
let currentSession = null;
let pendingPrompt = null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (pendingPrompt && msg.id === 9001 && !msg.method) {
    const { promptId, sessionId } = pendingPrompt;
    pendingPrompt = null;
    const outcome = msg?.result?.outcome?.optionId || msg?.result?.outcome?.outcome || 'unknown';
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: [{ type: 'text', text: 'PERM=' + outcome + ' SESSION=' + sessionId }] } }
    });
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, serverInfo: { name: 'mock-acp' } } });
    return;
  }
  if (msg.method === 'session/new') {
    currentSession = 'sess-' + process.pid + '-' + (++seq);
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: currentSession } });
    return;
  }
  if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    const promptId = msg.id;
    const text = msg.params?.prompt?.[0]?.text || '';
    if (text.includes('EMPTY_OUTPUT')) {
      send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('CHECK_ENV')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RO=' + process.env.REVIEW_GATE_READONLY + ' WK=' + process.env.REVIEW_GATE_WORKER } } }
      });
      send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('REQUEST_WRITE')) {
      pendingPrompt = { promptId, sessionId: msg.params.sessionId };
      send({
        jsonrpc: '2.0',
        id: 9001,
        method: 'session/request_permission',
        params: {
          sessionId: currentSession,
          toolCall: { name: 'write_file', kind: 'edit' },
          options: [
            { optionId: 'allow_once', kind: 'allow_once' },
            { optionId: 'reject_once', kind: 'reject_once' }
          ]
        }
      });
      return;
    }
    const delayMatch = text.match(/DELAY_MS=(\\d+)/);
    const delayMs = delayMatch ? Math.min(2000, Number(delayMatch[1])) : 0;
    const reply = () => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK — no issues | ' + msg.params.sessionId + ' | ' + text } } }
      });
      send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
    };
    if (delayMs > 0) {
      setTimeout(reply, delayMs);
    } else {
      reply();
    }
  }
});
`;
  fs.writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}

test('parseAgentModelSpec parses same-agent, cross-agent, aliases, and efforts', () => {
  const same = parseAgentModelSpec('claude-opus-5-high', 'claude');
  assert.equal(same.targetAgent, 'claude');
  assert.equal(same.isCrossAgent, false);
  assert.equal(same.baseModel, 'claude-opus-5');
  assert.equal(same.effort, 'high');

  const cross = parseAgentModelSpec('antigravity:gemini-4-neon-high', 'claude');
  assert.equal(cross.targetAgent, 'antigravity');
  assert.equal(cross.isCrossAgent, true);
  assert.equal(cross.model, 'gemini-4-neon-high');
  assert.equal(cross.effort, 'high');

  const alias = parseAgentModelSpec('agy:gemini-4-neon-medium', 'claude');
  assert.equal(alias.targetAgent, 'antigravity');
  assert.equal(alias.isCrossAgent, true);
  assert.equal(alias.model, 'gemini-4-neon-medium');
  assert.equal(alias.effort, 'medium');

  const omp = parseAgentModelSpec('omp:custom/claude-opus-5:high', 'antigravity');
  assert.equal(omp.targetAgent, 'omp');
  assert.equal(omp.isCrossAgent, true);
  assert.equal(omp.model, 'custom/claude-opus-5:high');
  assert.equal(omp.baseModel, 'custom/claude-opus-5');
  assert.equal(omp.effort, 'high');

  const claudeCross = parseAgentModelSpec('claude:claude-opus-5-high', 'codex');
  assert.equal(claudeCross.targetAgent, 'claude');
  assert.equal(claudeCross.isCrossAgent, true);
  assert.equal(claudeCross.model, 'claude-opus-5');
  assert.equal(claudeCross.effort, 'high');

  const inh = parseAgentModelSpec('claude:inherit', 'antigravity');
  assert.equal(inh.targetAgent, 'claude');
  assert.equal(inh.model, '');
  assert.equal(inh.effort, '');

  const inhHigh = parseAgentModelSpec('inherit-high', 'claude');
  assert.equal(inhHigh.targetAgent, 'claude');
  assert.equal(inhHigh.model, '');
  assert.equal(inhHigh.baseModel, '');
  assert.equal(inhHigh.effort, 'high');
  assert.equal(inhHigh.isCrossAgent, false);

  const crossInhHigh = parseAgentModelSpec('claude:inherit:high', 'omp');
  assert.equal(crossInhHigh.targetAgent, 'claude');
  assert.equal(crossInhHigh.model, '');
  assert.equal(crossInhHigh.baseModel, '');
  assert.equal(crossInhHigh.effort, 'high');
  assert.equal(crossInhHigh.isCrossAgent, true);

  const ocInhHigh = parseAgentModelSpec('opencode:inherit:high', 'opencode');
  assert.equal(ocInhHigh.targetAgent, 'opencode');
  assert.equal(ocInhHigh.model, '');
  assert.equal(ocInhHigh.baseModel, '');
  assert.equal(ocInhHigh.effort, 'high');
  assert.equal(ocInhHigh.isCrossAgent, false);

  const ocInhHash = parseAgentModelSpec('inherit#high', 'opencode');
  assert.equal(ocInhHash.targetAgent, 'opencode');
  assert.equal(ocInhHash.model, '');
  assert.equal(ocInhHash.baseModel, '');
  assert.equal(ocInhHash.effort, 'high');
  assert.equal(ocInhHash.isCrossAgent, false);

  const codex = parseAgentModelSpec('codex:claude-opus-5-high', 'codex');
  assert.equal(codex.targetAgent, 'codex');
  assert.equal(codex.isCrossAgent, false);

  // Unified canonical syntax: <agent>:<model>[:<effort>] works for every agent.
  const canonClaude = parseAgentModelSpec('claude:claude-opus-5:high', 'omp');
  assert.equal(canonClaude.targetAgent, 'claude');
  assert.equal(canonClaude.isCrossAgent, true);
  assert.equal(canonClaude.model, 'claude-opus-5');
  assert.equal(canonClaude.effort, 'high');

  const canonAg = parseAgentModelSpec('antigravity:byom/claude-opus-5:high', 'omp');
  assert.equal(canonAg.targetAgent, 'antigravity');
  assert.equal(canonAg.model, 'byom/claude-opus-5-high');
  assert.equal(canonAg.baseModel, 'byom/claude-opus-5');
  assert.equal(canonAg.effort, 'high');

  const canonOmp = parseAgentModelSpec('omp:custom/claude-opus-5:high', 'omp');
  assert.equal(canonOmp.targetAgent, 'omp');
  assert.equal(canonOmp.isCrossAgent, false);
  assert.equal(canonOmp.model, 'custom/claude-opus-5:high');
  assert.equal(canonOmp.effort, 'high');

  const canonCodex = parseAgentModelSpec('codex:claude-sonnet-5:high', 'omp');
  assert.equal(canonCodex.targetAgent, 'codex');
  assert.equal(canonCodex.model, 'claude-sonnet-5');
  assert.equal(canonCodex.effort, 'high');

  const canonOc = parseAgentModelSpec('opencode:anthropic/claude-sonnet-4:high', 'omp');
  assert.equal(canonOc.targetAgent, 'opencode');
  assert.equal(canonOc.model, 'anthropic/claude-sonnet-4#high');
  assert.equal(canonOc.baseModel, 'anthropic/claude-sonnet-4');
  assert.equal(canonOc.effort, 'high');

  // Prefix is optional: omitted -> current agent.
  const noPrefixOmp = parseAgentModelSpec('custom/claude-opus-5:high', 'omp');
  assert.equal(noPrefixOmp.targetAgent, 'omp');
  assert.equal(noPrefixOmp.isCrossAgent, false);
  assert.equal(noPrefixOmp.model, 'custom/claude-opus-5:high');
  assert.equal(noPrefixOmp.effort, 'high');

  const noPrefixClaude = parseAgentModelSpec('claude-opus-5:high', 'claude');
  assert.equal(noPrefixClaude.targetAgent, 'claude');
  assert.equal(noPrefixClaude.isCrossAgent, false);
  assert.equal(noPrefixClaude.model, 'claude-opus-5');
  assert.equal(noPrefixClaude.effort, 'high');

  assert.equal(normalizeModelKey('claude-opus-5-high', 'claude'), 'claude:claude-opus-5:high');
  assert.equal(normalizeModelKey('antigravity:gemini-helium:high', 'antigravity'), 'antigravity:gemini-helium:high');
  assert.equal(normalizeModelKey('omp:custom/claude-opus-5:high', 'omp'), 'omp:custom/claude-opus-5:high');
  assert.equal(normalizeModelKey('opencode:anthropic/claude-sonnet-4:high', 'opencode'), 'opencode:anthropic/claude-sonnet-4:high');
  // Codex carries effort outside --model, so config and native --model share the same base key.
  assert.equal(normalizeModelKey('codex:claude-sonnet-5:high', 'codex'), 'codex:claude-sonnet-5');
  assert.equal(normalizeModelKey('claude-sonnet-5', 'codex'), 'codex:claude-sonnet-5');
});

test('isWritePermissionRequest enforces read-only, blocks fetch, and applies mcpPolicy', () => {
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'read_file', kind: 'read' } } }), false);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'grep_search' } } }), false);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'glob' } } }), false);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp__gitnexus__impact' } } }), false);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp__memorix__memorix_search' } } }), false);

  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'write_file', kind: 'edit' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'edit_file' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'bash', kind: 'execute' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'run_command' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'fetch_url', kind: 'fetch' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp__memorix__memorix_store' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp__cloakbrowser__get_cookies' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp__cloakbrowser__get_cookies' } } }, { mode: 'readonly', denyServers: [] }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'call_mcp_tool', kind: 'read' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp__gitnexus__impact' } } }, { mode: 'off' }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp__gitnexus__impact' } } }, { mode: 'readonly', denyServers: ['gitnexus'] }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { kind: 'read', title: 'mcp__cloakbrowser__get_cookies' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { kind: 'read', title: 'Read D:\\repo\\patch-memorix.mjs' } } }), false);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { kind: 'read' }, toolName: 'bash' } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp__agy_powertools_external__external_ask' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp_agy_powertools_external_external_ask' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp__company-atlassian__jira_get_issue' } } }), false);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp__gitnexus__detect_changes' } } }), false);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp__process-tool__proc_search' } } }), false);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp__process-tool__proc_checks' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'lsp' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { kind: 'read', title: 'Read https://example.com' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { kind: 'read', title: 'Find and replace foo' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp__foo__set_status' } } }), true);
  assert.equal(isWritePermissionRequest({ params: { toolCall: { name: 'mcp__context7__resolve-library-id' } } }), false);
  assert.equal(isWritePermissionRequest({ params: {} }), true);
});

test('buildSpawnSpec quotes comma-separated args for Windows .cmd shims', () => {
  if (process.platform !== 'win32') return;
  const spec = buildSpawnSpec('C:\\bin\\omp.cmd', ['--mode', 'acp', '--tools', 'read,grep,glob,lsp']);
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.match(spec.args[3], /"read,grep,glob,lsp"/);
});

test('extractTextFromUpdate handles array content and pickPermissionOption prefers allow_once', () => {
  const txt = extractTextFromUpdate({
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: [{ type: 'text', text: 'hello ' }, { type: 'text', text: 'world' }]
    }
  });
  assert.equal(txt, 'hello world');

  const perm = pickPermissionOption({
    options: [
      { optionId: 'allow_always', kind: 'allow_always' },
      { optionId: 'allow_once', kind: 'allow_once' }
    ]
  }, true);
  assert.equal(perm.outcome.optionId, 'allow_once');
});

test('resolveBackendsConfig uses defaults and filters invalid backends', () => {
  const def = resolveBackendsConfig({});
  assert.deepEqual(def.backends, ['acp', 'cli']);
  assert.equal(def.explicitBackends, false);
  assert.equal(def.hasNonCliBackend, true);
  assert.equal(def.sessionReuse.enabled, true);

  const custom = resolveBackendsConfig({ backends: ['orca', 'bad', 'cli'], sessionReuse: { maxRounds: 3 } });
  assert.deepEqual(custom.backends, ['orca', 'cli']);
  assert.equal(custom.explicitBackends, true);
  assert.equal(custom.sessionReuse.maxRounds, 3);
});

test('AcpStdioClient sets REVIEW_GATE_READONLY=1, denies writes, handles array content, and fails closed on empty output', async () => {
  const tmpDir = mkTestDir('rg-acp-test-');
  const mockScript = createMockAcpServerScript(tmpDir);
  const client = new AcpStdioClient({
    command: process.execPath,
    args: [mockScript],
    cwd: os.tmpdir(),
    readOnly: true
  });
  try {
    const rEnv = await client.prompt({ text: 'CHECK_ENV', cwd: tmpDir, timeoutMs: 10_000 });
    assert.equal(rEnv.ok, true);
    assert.match(rEnv.text, /RO=1 WK=1/);

    const rWrite = await client.prompt({ text: 'REQUEST_WRITE', cwd: tmpDir, timeoutMs: 10_000 });
    assert.equal(rWrite.ok, true);
    assert.equal(rWrite.reused, true);
    assert.equal(rWrite.sessionId, rEnv.sessionId);
    assert.match(rWrite.text, /PERM=reject_once/);
    assert.deepEqual(rWrite.deniedTools, ['write_file']);

    const rEmpty = await client.prompt({ text: 'EMPTY_OUTPUT', cwd: tmpDir, timeoutMs: 10_000 });
    assert.equal(rEmpty.ok, false);
    assert.match(rEmpty.error, /empty output/i);
  } finally {
    client.close();
  }
});

test('Broker persists ACP session across HTTP /prompt calls and rotates on model change', async () => {
  const tmpDir = mkTestDir('rg-broker-test-');
  const statePath = path.join(tmpDir, 'broker.json');
  const mockScript = createMockAcpServerScript(tmpDir);
  const broker = await startBrokerServer({ statePath, idleTimeoutMinutes: 5, port: 0, token: 'test-token', forceReadOnly: true, allowCustomCommand: true });
  try {
    // Verify forceReadOnly overrides body.readOnly: false via direct HTTP request.
    const rawResp = await fetch(`http://127.0.0.1:${broker.state.port}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Broker-Token': broker.state.token },
      body: JSON.stringify({
        targetAgent: 'antigravity',
        cwd: tmpDir,
        parentSessionId: 'force-ro',
        prompt: 'CHECK_ENV',
        readOnly: false,
        customCommand: [process.execPath, mockScript]
      })
    });
    const rawData = await rawResp.json();
    assert.equal(rawData.ok, true);
    assert.match(rawData.text, /RO=1/);
    const r1 = await runViaAcp({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'p1',
      model: 'gemini-4-neon-high',
      effort: 'high',
      prompt: 'first',
      customCommand: [process.execPath, mockScript],
      brokerState: broker.state,
      sessionReuse: { enabled: true, maxRounds: 4, idleTimeoutMinutes: 5 },
      timeoutMs: 10_000
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.reused, false);

    const r2 = await runViaAcp({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'p1',
      model: 'gemini-4-neon-high',
      effort: 'high',
      prompt: 'second',
      customCommand: [process.execPath, mockScript],
      brokerState: broker.state,
      sessionReuse: { enabled: true, maxRounds: 4, idleTimeoutMinutes: 5 },
      timeoutMs: 10_000
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.reused, true);
    assert.equal(r2.sessionId, r1.sessionId);
    assert.equal(r2.rounds, 2);

    const rOtherModel = await runViaAcp({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'p1',
      model: 'claude-opus-5-5-high',
      effort: 'high',
      prompt: 'third',
      customCommand: [process.execPath, mockScript],
      brokerState: broker.state,
      sessionReuse: { enabled: true, maxRounds: 4, idleTimeoutMinutes: 5 },
      timeoutMs: 10_000
    });
    assert.equal(rOtherModel.ok, true);
    assert.equal(rOtherModel.reused, false);
    assert.notEqual(rOtherModel.sessionId, r1.sessionId);
  } finally {
    await broker.stop();
  }
});

test('runViaAcp streams live NDJSON progress events (reads, lastActivity, lastThinking) from broker', async () => {
  const tmpDir = mkTestDir('rg-acp-stream-');
  const statePath = path.join(tmpDir, 'broker.json');
  const mockScript = path.join(tmpDir, 'mock-acp-stream.mjs');
  fs.writeFileSync(mockScript, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'stream-s1' } });
  else if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'stream-s1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'read_file hud.mjs', kind: 'read' } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'stream-s1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking live stream' } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'stream-s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK — no issues' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`, 'utf8');
  const broker = await startBrokerServer({ statePath, idleTimeoutMinutes: 5, port: 0, token: 'stream-tok', forceReadOnly: true, allowCustomCommand: true });
  try {
    const events = [];
    const res = await runViaAcp({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'stream-sess',
      model: 'gemini-4-neon-high',
      prompt: 'stream test',
      customCommand: [process.execPath, mockScript],
      brokerState: broker.state,
      onProgress: (evt) => events.push(evt),
      timeoutMs: 10_000
    });
    assert.equal(res.ok, true);
    assert.equal(res.text, 'OK — no issues');
    assert.ok(events.length >= 1, 'Expected at least one progress event');
    assert.ok(events.some((e) => e.reads >= 1 && /read_file hud\.mjs/.test(e.lastActivity || '')), `Got events: ${JSON.stringify(events)}`);
    assert.ok(events.some((e) => /Checking live stream/.test(e.lastThinking || '')), `Expected lastThinking in: ${JSON.stringify(events)}`);
    assert.ok(events.some((e) => /OK — no issues/.test(e.lastMessage || '')), `Expected lastMessage in: ${JSON.stringify(events)}`);
    assert.ok(events.some((e) => e.lastActivity === 'writing review'), `Expected writing review in: ${JSON.stringify(events)}`);
  } finally {
    await broker.stop();
  }
});

test('runViaOrca extracts worker_done body from inbox and final assistant text from structured worker-read', async () => {
  const tmpDir = mkTestDir('rg-orca-extract-');
  const prevSessions = process.env.REVIEW_GATE_ORCA_SESSIONS;
  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_CACHE_HOME;
  process.env.REVIEW_GATE_ORCA_SESSIONS = path.join(tmpDir, 'orca-sessions.json');
  process.env.LOCALAPPDATA = path.join(tmpDir, 'localappdata');
  process.env.XDG_CACHE_HOME = path.join(tmpDir, 'cache');
  let mode = 'inbox';
  const execOrcaFn = (args) => {
    if (args[1] === 'worker-start') {
      const id = mode === 'inbox' ? 'ctx_ext_inbox' : 'ctx_ext_read';
      return { status: 0, stdout: `dispatchId=${id} taskId=task_ext runId=run_ext state=ready\n`, stderr: '' };
    }
    if (args[1] === 'worker-show') {
      const id = args[args.indexOf('--dispatch') + 1];
      if (mode === 'inbox') {
        return { status: 0, stdout: JSON.stringify({ result: { dispatchId: id, taskId: 'task_ext', runId: 'run_ext', state: 'succeeded', updatedAt: 't1' } }), stderr: '' };
      }
      return { status: 0, stdout: JSON.stringify({ result: { dispatchId: id, taskId: 'task_ext', state: 'succeeded', updatedAt: 't2' } }), stderr: '' };
    }
    if (args[1] === 'inbox') {
      return { status: 0, stdout: JSON.stringify({ result: { messages: [{ type: 'worker_done', body: 'OK — no issues', payload: JSON.stringify({ dispatchId: 'ctx_ext_inbox', taskId: 'task_ext', outcome: 'succeeded' }), sequence: 1 }] } }), stderr: '' };
    }
    if (args[1] === 'worker-read') {
      return { status: 0, stdout: JSON.stringify({ result: { transcript: { messages: [{ role: 'assistant', blocks: [{ type: 'tool-call' }] }, { role: 'assistant', blocks: [{ type: 'text', text: 'TRANSCRIPT_OK' }] }] } } }), stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
  try {
    const inboxRes = await runViaOrca({
      targetAgent: 'omp', cwd: tmpDir, parentSessionId: 'orca-extract-1', prompt: 'review', checkReady: false,
      allowUnenforcedOrca: true, execOrcaFn, timeoutMs: 5_000, pollMs: 20
    });
    assert.equal(inboxRes.ok, true);
    assert.equal(inboxRes.text, 'OK — no issues');

    mode = 'read';
    const readRes = await runViaOrca({
      targetAgent: 'omp', cwd: tmpDir, parentSessionId: 'orca-extract-2', prompt: 'review', checkReady: false,
      allowUnenforcedOrca: true, execOrcaFn, timeoutMs: 5_000, pollMs: 20
    });
    assert.equal(readRes.ok, true);
    assert.equal(readRes.text, 'TRANSCRIPT_OK');
  } finally {
    if (prevSessions === undefined) delete process.env.REVIEW_GATE_ORCA_SESSIONS;
    else process.env.REVIEW_GATE_ORCA_SESSIONS = prevSessions;
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevXdg;
  }
});

test('runViaOrca ignores stale round-1 verdict, awaits transition, and drops dead dispatchId', async () => {
  const tmpDir = mkTestDir('rg-orca-test-');
  const prevSessions = process.env.REVIEW_GATE_ORCA_SESSIONS;
  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_CACHE_HOME;
  const sessionsPath = path.join(tmpDir, 'orca-sessions.json');
  process.env.REVIEW_GATE_ORCA_SESSIONS = sessionsPath;
  process.env.LOCALAPPDATA = path.join(tmpDir, 'localappdata');
  process.env.XDG_CACHE_HOME = path.join(tmpDir, 'cache');
  const calls = [];
  let showCountAfterSend = 0;
  let sentRound2 = false;
  let failRound3 = false;
  const execOrcaFn = (args) => {
    calls.push(args);
    if (args[1] === 'worker-start') {
      return { status: 0, stdout: 'dispatchId=ctx_abc taskId=task_1 runId=run_1 state=ready\n', stderr: '' };
    }
    if (args[1] === 'send') {
      sentRound2 = true;
      showCountAfterSend = 0;
      return { status: 0, stdout: 'sent\n', stderr: '' };
    }
    if (args[1] === 'worker-show') {
      if (failRound3) {
        return { status: 0, stdout: JSON.stringify({ result: { state: 'lost', report: '' } }), stderr: '' };
      }
      if (!sentRound2) {
        return { status: 0, stdout: JSON.stringify({ result: { state: 'succeeded', updatedAt: 't1', report: 'ROUND1_OK' } }), stderr: '' };
      }
      showCountAfterSend += 1;
      if (showCountAfterSend <= 2) {
        // Stale verdict from round 1 before worker processes round 2
        return { status: 0, stdout: JSON.stringify({ result: { state: 'succeeded', updatedAt: 't1', report: 'ROUND1_OK' } }), stderr: '' };
      }
      return { status: 0, stdout: JSON.stringify({ result: { state: 'succeeded', updatedAt: 't2', report: 'ROUND2_OK' } }), stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
  try {
    const blocked = await runViaOrca({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'p1',
      model: 'gemini-4-neon-high',
      effort: 'high',
      prompt: 'should fail closed',
      checkReady: false,
      execOrcaFn,
      timeoutMs: 5_000,
      pollMs: 30
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.fallbackReason || '', /allowUnenforcedOrca/);

    const r1 = await runViaOrca({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'p1',
      model: 'gemini-4-neon-high',
      effort: 'high',
      prompt: 'review round 1',
      checkReady: false,
      allowUnenforcedOrca: true,
      execOrcaFn,
      timeoutMs: 5_000,
      pollMs: 30
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.reused, false);
    assert.equal(r1.text, 'ROUND1_OK');

    const r2 = await runViaOrca({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'p1',
      model: 'gemini-4-neon-high',
      effort: 'high',
      prompt: 'review round 2',
      checkReady: false,
      allowUnenforcedOrca: true,
      execOrcaFn,
      timeoutMs: 5_000,
      pollMs: 30
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.reused, true);
    assert.equal(r2.text, 'ROUND2_OK');
    assert.ok(showCountAfterSend >= 3);

    failRound3 = true;
    const r3 = await runViaOrca({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'p1',
      model: 'gemini-4-neon-high',
      effort: 'high',
      prompt: 'review round 3',
      checkReady: false,
      allowUnenforcedOrca: true,
      execOrcaFn,
      timeoutMs: 5_000,
      pollMs: 30
    });
    assert.equal(r3.ok, false);
    assert.ok(calls.some((c) => c[1] === 'worker-start' && c.includes('--keep-open')));
    assert.ok(calls.some((c) => c[1] === 'worker-stop'));
    const saved = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
    assert.equal(Object.keys(saved).length, 0);
  } finally {
    if (prevSessions === undefined) delete process.env.REVIEW_GATE_ORCA_SESSIONS;
    else process.env.REVIEW_GATE_ORCA_SESSIONS = prevSessions;
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevXdg;
  }
});

test('claude and antigravity review-gate --run succeed via ACP broker without ReferenceError/TypeError', async () => {
  const tmpDir = mkTestDir('rg-int-test-');
  const targetFile = path.join(tmpDir, 'sample.js');
  fs.writeFileSync(targetFile, 'export const x = 1;\n', 'utf8');
  const mockScript = createMockAcpServerScript(tmpDir);
  const brokerStatePath = path.join(tmpDir, 'broker.json');
  const cfgPath = path.join(tmpDir, 'review-gate.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    enabled: true,
    backends: ['acp'],
    models: ['antigravity:gemini-4-neon-high']
  }), 'utf8');

  const broker = await startBrokerServer({ statePath: brokerStatePath, idleTimeoutMinutes: 5, port: 0, token: 'int-token', allowCustomCommand: true });
  try {
    // 1. Clean non-CLI failure path (no crash on liveTracker) when no ACP bin is found.
    const resFail = await runNodeAsync([
      path.join(REPO_ROOT, 'templates/hooks/claude/review-gate.mjs'),
      '--run', '--cwd', tmpDir, '--files', 'sample.js', '--no-cache'
    ], {
      env: isolatedEnv(tmpDir, {
        REVIEW_GATE_CONFIG: cfgPath,
        REVIEW_GATE_ACP_BROKER_STATE: brokerStatePath,
        REVIEW_GATE_ACP_BIN_ANTIGRAVITY: path.join(tmpDir, 'nonexistent-agy-bin')
      })
    });
    assert.equal(resFail.status, 1);
    assert.doesNotMatch(resFail.stderr || '', /ReferenceError|TypeError/);
    assert.match(resFail.stderr || '', /Backend routing failed|No ACP binary/i);

    // 2. Real ACP success path via wrapper (.cmd on Windows / .sh on POSIX) for BOTH claude and antigravity.
    const wrapperPath = process.platform === 'win32'
      ? path.join(tmpDir, 'mock-acp.cmd')
      : path.join(tmpDir, 'mock-acp.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(wrapperPath, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
    } else {
      fs.writeFileSync(wrapperPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, { encoding: 'utf8', mode: 0o755 });
    }

    const resOk = await runNodeAsync([
      path.join(REPO_ROOT, 'templates/hooks/claude/review-gate.mjs'),
      '--run', '--cwd', tmpDir, '--files', 'sample.js', '--no-cache'
    ], {
      env: isolatedEnv(tmpDir, {
        REVIEW_GATE_CONFIG: cfgPath,
        REVIEW_GATE_ACP_BROKER_STATE: brokerStatePath,
        REVIEW_GATE_ACP_BIN_ANTIGRAVITY: wrapperPath
      })
    });
    assert.equal(resOk.status, 0, resOk.stderr);
    assert.match(resOk.stdout || '', /OK — no issues/);
    const realTmpDir = fs.realpathSync(tmpDir);
    const liveKey = crypto.createHash('sha1').update(process.platform === 'win32' ? realTmpDir.toLowerCase() : realTmpDir).digest('hex').slice(0, 12);
    const claudeLive = JSON.parse(fs.readFileSync(path.join(tmpDir, 'tmp', `claude-review-gate-live-${liveKey}.json`), 'utf8'));
    const claudeLiveRun = Object.values(claudeLive.runs || {}).find((r) => r?.status === 'done' && r?.backend === 'acp');
    assert.ok(String(claudeLiveRun?.lastMessage || '').length > 0, 'cross-agent ACP stream message is persisted for HUD');

    const agyCfgPath = path.join(tmpDir, 'agy-review-gate.json');
    fs.writeFileSync(agyCfgPath, JSON.stringify({
      enabled: true,
      backends: ['acp'],
      models: ['omp:custom/claude-opus-5:high']
    }), 'utf8');
    const resAgyOk = await runNodeAsync([
      path.join(REPO_ROOT, 'templates/hooks/antigravity/review-gate.mjs'),
      '--run', '--cwd', tmpDir, '--files', 'sample.js', '--no-cache'
    ], {
      env: isolatedEnv(tmpDir, {
        REVIEW_GATE_CONFIG: agyCfgPath,
        REVIEW_GATE_ACP_BROKER_STATE: brokerStatePath,
        REVIEW_GATE_ACP_BIN_OMP: wrapperPath
      })
    });
    assert.equal(resAgyOk.status, 0, resAgyOk.stderr);
    assert.match(resAgyOk.stdout || '', /OK — no issues/);
    const agyLive = JSON.parse(fs.readFileSync(path.join(tmpDir, 'tmp', `agy-review-gate-live-${liveKey}.json`), 'utf8'));
    const agyLiveRun = Object.values(agyLive.runs || {}).find((r) => r?.status === 'done' && r?.backend === 'acp');
    assert.ok(String(agyLiveRun?.lastMessage || '').length > 0, 'Antigravity cross-agent ACP stream message is persisted for HUD');

    const codexCfgPath = path.join(tmpDir, 'codex-review-gate.json');
    fs.writeFileSync(codexCfgPath, JSON.stringify({
      enabled: true,
      backends: ['acp'],
      models: ['antigravity:gemini-4-neon-high']
    }), 'utf8');
    const resCodexOk = await runNodeAsync([
      path.join(REPO_ROOT, 'templates/hooks/codex/review-gate.mjs'),
      '--run', '--cwd', tmpDir, '--files', 'sample.js', '--no-cache'
    ], {
      env: isolatedEnv(tmpDir, {
        REVIEW_GATE_CONFIG: codexCfgPath,
        REVIEW_GATE_ACP_BROKER_STATE: brokerStatePath,
        REVIEW_GATE_ACP_BIN_ANTIGRAVITY: wrapperPath
      })
    });
    assert.equal(resCodexOk.status, 0, resCodexOk.stderr);
    assert.match(resCodexOk.stdout || '', /OK — no issues/);

    const ocCfgPath = path.join(tmpDir, 'opencode-review-gate.json');
    fs.writeFileSync(ocCfgPath, JSON.stringify({
      enabled: true,
      backends: ['acp'],
      models: ['antigravity:gemini-4-neon-high']
    }), 'utf8');
    const resOcOk = await runNodeAsync([
      path.join(REPO_ROOT, 'templates/hooks/opencode/review-gate-run.mjs'),
      '--run', '--cwd', tmpDir, '--files', 'sample.js', '--session-id', 'oc-sess-1', '--no-cache'
    ], {
      env: isolatedEnv(tmpDir, {
        REVIEW_GATE_CONFIG: ocCfgPath,
        OPENCODE_REVIEW_GATE_CONFIG: ocCfgPath,
        REVIEW_GATE_ACP_BROKER_STATE: brokerStatePath,
        REVIEW_GATE_ACP_BIN_ANTIGRAVITY: wrapperPath
      })
    });
    assert.equal(resOcOk.status, 0, resOcOk.stderr);
    assert.match(resOcOk.stdout || '', /OK — no issues/);

    // Verify Codex Stop hook rejects REVIEW_GATE_WORKER=1 override in UNSAFE_CLI_ENV_NAMES
    const codexTranscript = path.join(tmpDir, 'codex-turn.jsonl');
    const codexHookPath = path.join(REPO_ROOT, 'templates/hooks/codex/review-gate.mjs');
    fs.writeFileSync(codexTranscript, [
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'edit' }] } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: JSON.stringify({ input: '*** Update File: sample.js\n' }) } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: `export REVIEW_GATE_WORKER=1; node "${codexHookPath}" --run --cwd "${tmpDir}"` }) } })
    ].join('\n'), 'utf8');
    const codexStop = await runNodeAsync([codexHookPath], {
      input: JSON.stringify({ transcript_path: codexTranscript, cwd: tmpDir }),
      env: isolatedEnv(tmpDir, { REVIEW_GATE_CONFIG: codexCfgPath })
    });
    assert.equal(codexStop.status, 0);
    assert.equal(JSON.parse(codexStop.stdout.trim()).decision, 'block');
  } finally {
    await broker.stop();
  }
});

test('runViaOrca rejects inherit effort for targets without Orca effort support and forwards supported effort', async () => {
  const tmpDir = mkTestDir('rg-orca-effort-');
  const prevSessions = process.env.REVIEW_GATE_ORCA_SESSIONS;
  process.env.REVIEW_GATE_ORCA_SESSIONS = path.join(tmpDir, 'orca-sessions.json');
  const calls = [];
  const execOrcaFn = (args) => {
    calls.push(args);
    if (args[1] === 'worker-start') return { status: 1, stdout: '', stderr: 'worker-start-stub' };
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
  try {
    const blocked = await runViaOrca({
      targetAgent: 'opencode', model: '', effort: 'high', cwd: tmpDir, parentSessionId: 'orca-eff-blocked',
      prompt: 'review', checkReady: false, allowUnenforcedOrca: true, execOrcaFn, timeoutMs: 5_000
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.fallbackReason, /cannot apply effort.*opencode/i);
    assert.equal(calls.length, 0, 'unsupported Orca effort must fail before worker-start');

    const supported = await runViaOrca({
      targetAgent: 'claude', model: '', effort: 'high', cwd: tmpDir, parentSessionId: 'orca-eff-claude',
      prompt: 'review', checkReady: false, allowUnenforcedOrca: true, execOrcaFn, timeoutMs: 5_000
    });
    assert.equal(supported.ok, false);
    const start = calls.find((a) => a[1] === 'worker-start');
    assert.ok(start, JSON.stringify(calls));
    const effIdx = start.indexOf('--effort');
    assert.notEqual(effIdx, -1, JSON.stringify(start));
    assert.equal(start[effIdx + 1], 'high');
  } finally {
    if (prevSessions === undefined) delete process.env.REVIEW_GATE_ORCA_SESSIONS;
    else process.env.REVIEW_GATE_ORCA_SESSIONS = prevSessions;
  }
});

test('runBackendChain falls back cleanly acp -> orca -> cli', async () => {
  const started = [];
  const res1 = await runBackendChain({
    config: { backends: ['acp', 'orca', 'cli'], allowUnenforcedOrca: true },
    onBackendStart: (b) => started.push(b),
    acpRunner: async () => ({ ok: false, backend: 'acp', fallbackReason: 'no-acp-bin' }),
    orcaRunner: async () => ({ ok: true, backend: 'orca', dispatchId: 'ctx_123', text: 'OK — no issues' })
  });
  assert.equal(res1.handled, true);
  assert.equal(res1.backend, 'orca');
  assert.equal(res1.attempts.length, 2);
  assert.deepEqual(started, ['acp', 'orca']);

  const skippedStarted = [];
  const resSkip = await runBackendChain({
    config: { backends: ['orca', 'acp', 'cli'] },
    onBackendStart: (b) => skippedStarted.push(b),
    acpRunner: async () => ({ ok: true, backend: 'acp', text: 'OK — no issues' }),
    orcaRunner: async () => { throw new Error('should skip unenforced orca'); }
  });
  assert.equal(resSkip.handled, true);
  assert.equal(resSkip.backend, 'acp');
  assert.deepEqual(skippedStarted, ['acp']);

  const resQuota = await runBackendChain({
    config: { backends: ['acp', 'orca', 'cli'], allowUnenforcedOrca: true },
    acpRunner: async () => ({ ok: false, backend: 'acp', fallbackReason: '⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted' }),
    orcaRunner: async () => { throw new Error('must short-circuit on 429 quota error'); }
  });
  assert.equal(resQuota.handled, false);
  assert.equal(resQuota.rateLimited, true);
  assert.equal(resQuota.attempts.length, 1);

  const res2 = await runBackendChain({
    config: { backends: ['acp', 'orca', 'cli'] },
    acpRunner: async () => ({ ok: false, backend: 'acp', fallbackReason: 'acp-fail' }),
    orcaRunner: async () => ({ ok: false, backend: 'orca', fallbackReason: 'orca-down' })
  });
  assert.equal(res2.handled, false);
  assert.equal(res2.attempts.length, 3);
  assert.equal(res2.attempts[2].backend, 'cli');

  const res3 = await runBackendChain({
    config: { backends: ['cli', 'acp', 'orca'] },
    isCrossAgent: true,
    acpRunner: async () => ({ ok: true, backend: 'acp', text: 'OK — no issues' }),
    orcaRunner: async () => ({ ok: false, backend: 'orca', fallbackReason: 'unused' })
  });
  assert.equal(res3.handled, true);
  assert.equal(res3.backend, 'acp');
  assert.equal(res3.attempts[0].reason, 'skipped-for-cross-agent');
});

test('Parallel runViaAcp sessions on the same cwd isolate and reuse their own sessionIds', async () => {
  const tmpDir = mkTestDir('rg-par-diff-');
  const statePath = path.join(tmpDir, 'broker.json');
  const mockScript = createMockAcpServerScript(tmpDir);
  const broker = await startBrokerServer({ statePath, idleTimeoutMinutes: 5, port: 0, token: 'par-token', forceReadOnly: true, allowCustomCommand: true });
  try {
    const [a1, b1] = await Promise.all([
      runViaAcp({
        targetAgent: 'antigravity',
        cwd: tmpDir,
        parentSessionId: 'sess-A',
        model: 'gemini-4-neon-high',
        effort: 'high',
        prompt: 'round-1-A',
        customCommand: [process.execPath, mockScript],
        brokerState: broker.state,
        sessionReuse: { enabled: true, maxRounds: 4, idleTimeoutMinutes: 5 },
        timeoutMs: 10_000
      }),
      runViaAcp({
        targetAgent: 'antigravity',
        cwd: tmpDir,
        parentSessionId: 'sess-B',
        model: 'gemini-4-neon-high',
        effort: 'high',
        prompt: 'round-1-B',
        customCommand: [process.execPath, mockScript],
        brokerState: broker.state,
        sessionReuse: { enabled: true, maxRounds: 4, idleTimeoutMinutes: 5 },
        timeoutMs: 10_000
      })
    ]);
    assert.equal(a1.ok, true);
    assert.equal(b1.ok, true);
    assert.equal(a1.reused, false);
    assert.equal(b1.reused, false);
    assert.notEqual(a1.sessionId, b1.sessionId);

    const [a2, b2] = await Promise.all([
      runViaAcp({
        targetAgent: 'antigravity',
        cwd: tmpDir,
        parentSessionId: 'sess-A',
        model: 'gemini-4-neon-high',
        effort: 'high',
        prompt: 'round-2-A',
        customCommand: [process.execPath, mockScript],
        brokerState: broker.state,
        sessionReuse: { enabled: true, maxRounds: 4, idleTimeoutMinutes: 5 },
        timeoutMs: 10_000
      }),
      runViaAcp({
        targetAgent: 'antigravity',
        cwd: tmpDir,
        parentSessionId: 'sess-B',
        model: 'gemini-4-neon-high',
        effort: 'high',
        prompt: 'round-2-B',
        customCommand: [process.execPath, mockScript],
        brokerState: broker.state,
        sessionReuse: { enabled: true, maxRounds: 4, idleTimeoutMinutes: 5 },
        timeoutMs: 10_000
      })
    ]);
    assert.equal(a2.ok, true);
    assert.equal(b2.ok, true);
    assert.equal(a2.reused, true);
    assert.equal(b2.reused, true);
    assert.equal(a2.sessionId, a1.sessionId);
    assert.equal(b2.sessionId, b1.sessionId);
  } finally {
    await broker.stop();
  }
});

test('Parallel runViaAcp calls with the same cwd and parentSessionId do not collide (exclusive lease)', async () => {
  const tmpDir = mkTestDir('rg-par-same-');
  const statePath = path.join(tmpDir, 'broker.json');
  const mockScript = createMockAcpServerScript(tmpDir);
  const broker = await startBrokerServer({ statePath, idleTimeoutMinutes: 5, port: 0, token: 'par-same-token', forceReadOnly: true, allowCustomCommand: true });
  try {
    // Warm up one session first so the parallel wave exercises checkout/exclusive lease on a warm session.
    const warm = await runViaAcp({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'shared-sess',
      model: 'gemini-4-neon-high',
      effort: 'high',
      prompt: 'warmup',
      customCommand: [process.execPath, mockScript],
      brokerState: broker.state,
      sessionReuse: { enabled: true, maxRounds: 4, idleTimeoutMinutes: 5 },
      timeoutMs: 10_000
    });
    assert.equal(warm.ok, true);
    assert.equal(warm.reused, false);

    const [r1, r2] = await Promise.all([
      runViaAcp({
        targetAgent: 'antigravity',
        cwd: tmpDir,
        parentSessionId: 'shared-sess',
        model: 'gemini-4-neon-high',
        effort: 'high',
        prompt: 'shard-1 DELAY_MS=250',
        customCommand: [process.execPath, mockScript],
        brokerState: broker.state,
        sessionReuse: { enabled: true, maxRounds: 4, idleTimeoutMinutes: 5 },
        timeoutMs: 10_000
      }),
      runViaAcp({
        targetAgent: 'antigravity',
        cwd: tmpDir,
        parentSessionId: 'shared-sess',
        model: 'gemini-4-neon-high',
        effort: 'high',
        prompt: 'shard-2 DELAY_MS=250',
        customCommand: [process.execPath, mockScript],
        brokerState: broker.state,
        sessionReuse: { enabled: true, maxRounds: 4, idleTimeoutMinutes: 5 },
        timeoutMs: 10_000
      })
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.match(r1.text, /shard-1/);
    assert.match(r2.text, /shard-2/);
    assert.notEqual(r1.sessionId, r2.sessionId);
    const reusedCount = [r1, r2].filter((r) => r.reused).length;
    assert.equal(reusedCount, 1);
    const reusedRes = r1.reused ? r1 : r2;
    assert.equal(reusedRes.sessionId, warm.sessionId);
  } finally {
    await broker.stop();
  }
});

test('Parallel runViaOrca sessions persist independently in sharded directory registry', async () => {
  const tmpDir = mkTestDir('rg-orca-par-');
  const prevSessions = process.env.REVIEW_GATE_ORCA_SESSIONS;
  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_CACHE_HOME;
  const sessionsDir = path.join(tmpDir, 'orca-sessions');
  process.env.REVIEW_GATE_ORCA_SESSIONS = sessionsDir;
  process.env.LOCALAPPDATA = path.join(tmpDir, 'localappdata');
  process.env.XDG_CACHE_HOME = path.join(tmpDir, 'cache');
  let seq = 0;
  const execOrcaFn = (args) => {
    if (args[1] === 'worker-start') {
      seq += 1;
      return { status: 0, stdout: `dispatchId=ctx_par_${seq} taskId=t_${seq} runId=r_${seq} state=ready\n`, stderr: '' };
    }
    if (args[1] === 'worker-show') {
      const idx = args.indexOf('--dispatch');
      const dId = idx >= 0 ? args[idx + 1] : 'unknown';
      return { status: 0, stdout: JSON.stringify({ result: { state: 'succeeded', updatedAt: 't1', report: `OK_${dId}` } }), stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  try {
    const [rA, rB] = await Promise.all([
      runViaOrca({
        targetAgent: 'antigravity',
        cwd: tmpDir,
        parentSessionId: 'orca-A',
        model: 'gemini-4-neon-high',
        effort: 'high',
        prompt: 'review A',
        checkReady: false,
        allowUnenforcedOrca: true,
        execOrcaFn,
        timeoutMs: 5_000,
        pollMs: 20
      }),
      runViaOrca({
        targetAgent: 'antigravity',
        cwd: tmpDir,
        parentSessionId: 'orca-B',
        model: 'gemini-4-neon-high',
        effort: 'high',
        prompt: 'review B',
        checkReady: false,
        allowUnenforcedOrca: true,
        execOrcaFn,
        timeoutMs: 5_000,
        pollMs: 20
      })
    ]);
    assert.equal(rA.ok, true);
    assert.equal(rB.ok, true);
    assert.notEqual(rA.dispatchId, rB.dispatchId);
    const files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 2);
    const entries = files.map((f) => JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8')));
    const dispatchIds = new Set(entries.map((e) => e.dispatchId));
    assert.ok(dispatchIds.has(rA.dispatchId));
    assert.ok(dispatchIds.has(rB.dispatchId));
  } finally {
    if (prevSessions === undefined) delete process.env.REVIEW_GATE_ORCA_SESSIONS;
    else process.env.REVIEW_GATE_ORCA_SESSIONS = prevSessions;
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevXdg;
  }
});

test('runViaAcp reuses a warm default-parent session and concurrent startBrokerServer elects one winner', async () => {
  const tmpDir = mkTestDir('rg-cold-default-');
  const statePath = path.join(tmpDir, 'cold-broker.json');
  const mockScript = createMockAcpServerScript(tmpDir);
  const [b1, b2] = await Promise.all([
    startBrokerServer({ statePath, idleTimeoutMinutes: 5, port: 0, token: 'tok-1', exitOnIdle: true, forceReadOnly: true, allowCustomCommand: true }),
    startBrokerServer({ statePath, idleTimeoutMinutes: 5, port: 0, token: 'tok-2', exitOnIdle: true, forceReadOnly: true, allowCustomCommand: true })
  ]);
  try {
    const winners = [b1, b2].filter((b) => !b.alreadyRunning);
    const losers = [b1, b2].filter((b) => b.alreadyRunning);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    const winner = winners[0];
    const r1 = await runViaAcp({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'default',
      model: 'gemini-4-neon-high',
      effort: 'high',
      prompt: 'anon-1',
      customCommand: [process.execPath, mockScript],
      brokerState: winner.state,
      sessionReuse: { enabled: true, maxRounds: 4, idleTimeoutMinutes: 5 },
      timeoutMs: 10_000
    });
    const r2 = await runViaAcp({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: '',
      model: 'gemini-4-neon-high',
      effort: 'high',
      prompt: 'anon-2',
      customCommand: [process.execPath, mockScript],
      brokerState: winner.state,
      sessionReuse: { enabled: true, maxRounds: 4, idleTimeoutMinutes: 5 },
      timeoutMs: 10_000
    });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.reused, false);
    assert.equal(r2.reused, true, 'default/empty parent must map to the same stable warm session key');
    assert.equal(r2.sessionId, r1.sessionId);
    assert.equal(r2.rounds, 2);
  } finally {
    await Promise.all([b1, b2].map((b) => b.stop()));
  }
});

test('Multi-process tryAcquireFileLock grants exclusive ownership without TOCTOU deletion', async () => {
  const tmpDir = mkTestDir('rg-mp-lock-');
  const lockPath = path.join(tmpDir, 'shared.lock');
  // Seed a dead-PID lockfile so all 3 processes race through EEXIST -> isLockStaleOrDead -> .reap.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: 'dead', createdAt: Date.now() - 60_000 }), 'utf8');
  const missDir = path.join(tmpDir, 'misses');
  fs.mkdirSync(missDir, { recursive: true });
  const brokerUrl = pathToFileURL(path.join(REPO_ROOT, 'templates/hooks/common/review-gate-acp-broker.mjs')).href;
  const workerScript = path.join(tmpDir, 'lock-worker.mjs');
  fs.writeFileSync(workerScript, `
import fs from 'node:fs';
import path from 'node:path';
import { tryAcquireFileLock } from ${JSON.stringify(brokerUrl)};
const lockPath = process.argv[2];
const missDir = process.argv[3];
const expectedMisses = Number(process.argv[4]) || 2;
const lock = tryAcquireFileLock(lockPath, { staleMs: 15_000 });
if (!lock) {
  fs.writeFileSync(path.join(missDir, String(process.pid)), 'miss', 'utf8');
  await new Promise((r) => process.stdout.write('MISS\\n', r));
  process.exit(0);
}
process.stdout.write('WON\\n');
const deadline = Date.now() + 8_000;
while (Date.now() < deadline && fs.readdirSync(missDir).length < expectedMisses) {
  await new Promise((r) => setTimeout(r, 25));
}
lock.release();
process.stdout.write('DONE\\n');
`, 'utf8');
  const results = await Promise.all([
    runNodeAsync([workerScript, lockPath, missDir, '2'], { env: isolatedEnv(tmpDir) }),
    runNodeAsync([workerScript, lockPath, missDir, '2'], { env: isolatedEnv(tmpDir) }),
    runNodeAsync([workerScript, lockPath, missDir, '2'], { env: isolatedEnv(tmpDir) })
  ]);
  for (const r of results) {
    assert.equal(r.status, 0, r.stderr);
  }
  const winners = results.filter((r) => /\bWON\b/.test(r.stdout || ''));
  const misses = results.filter((r) => /\bMISS\b/.test(r.stdout || ''));
  assert.equal(winners.length, 1);
  assert.equal(misses.length, 2);
});

test('Parallel runViaOrca same sessionKey isolates second failing worker without corrupting owning slot', async () => {
  const tmpDir = mkTestDir('rg-orca-samekey-');
  const prevSessions = process.env.REVIEW_GATE_ORCA_SESSIONS;
  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_CACHE_HOME;
  const sessionsDir = path.join(tmpDir, 'orca-sessions');
  process.env.REVIEW_GATE_ORCA_SESSIONS = sessionsDir;
  process.env.LOCALAPPDATA = path.join(tmpDir, 'localappdata');
  process.env.XDG_CACHE_HOME = path.join(tmpDir, 'cache');
  let startSeq = 0;
  let isoObserved = false;
  const execOrcaFn = (args) => {
    if (args[1] === 'worker-start') {
      startSeq += 1;
      return { status: 0, stdout: `dispatchId=ctx_same_${startSeq} taskId=t_${startSeq} runId=r_${startSeq} state=ready\n`, stderr: '' };
    }
    if (args[1] === 'worker-show') {
      const dId = args[args.indexOf('--dispatch') + 1];
      if (dId === 'ctx_same_2') {
        isoObserved = true;
        return { status: 0, stdout: JSON.stringify({ result: { state: 'failed', report: '' } }), stderr: '' };
      }
      if (!isoObserved) {
        return { status: 0, stdout: JSON.stringify({ result: { state: 'running', report: '' } }), stderr: '' };
      }
      return { status: 0, stdout: JSON.stringify({ result: { state: 'succeeded', updatedAt: 't2', report: 'OWNER_OK' } }), stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  try {
    const [rOwner, rIso] = await Promise.all([
      runViaOrca({
        targetAgent: 'antigravity',
        cwd: tmpDir,
        parentSessionId: 'same-orca-key',
        model: 'gemini-4-neon-high',
        effort: 'high',
        prompt: 'owner',
        checkReady: false,
        allowUnenforcedOrca: true,
        execOrcaFn,
        timeoutMs: 5_000,
        pollMs: 40
      }),
      new Promise((r) => setTimeout(r, 15)).then(() => runViaOrca({
        targetAgent: 'antigravity',
        cwd: tmpDir,
        parentSessionId: 'same-orca-key',
        model: 'gemini-4-neon-high',
        effort: 'high',
        prompt: 'isolated',
        checkReady: false,
        allowUnenforcedOrca: true,
        execOrcaFn,
        timeoutMs: 5_000,
        pollMs: 20
      }))
    ]);
    assert.equal(rOwner.ok, true);
    assert.equal(rOwner.text, 'OWNER_OK');
    assert.equal(rIso.ok, false);
    const files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(sessionsDir, files[0]), 'utf8'));
    assert.equal(saved.dispatchId, 'ctx_same_1');
    assert.equal(saved.inFlight, false);
  } finally {
    if (prevSessions === undefined) delete process.env.REVIEW_GATE_ORCA_SESSIONS;
    else process.env.REVIEW_GATE_ORCA_SESSIONS = prevSessions;
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevXdg;
  }
});

test('Multi-process startBrokerServer cold-start elects exactly one broker winner', async () => {
  const tmpDir = mkTestDir('rg-mp-broker-');
  const statePath = path.join(tmpDir, 'broker.json');
  const doneDir = path.join(tmpDir, 'done');
  fs.mkdirSync(doneDir, { recursive: true });
  const brokerUrl = pathToFileURL(path.join(REPO_ROOT, 'templates/hooks/common/review-gate-acp-broker.mjs')).href;
  const scriptPath = path.join(tmpDir, 'start-broker-worker.mjs');
  fs.writeFileSync(scriptPath, `
import fs from 'node:fs';
import path from 'node:path';
import { startBrokerServer } from ${JSON.stringify(brokerUrl)};
const statePath = process.argv[2];
const doneDir = process.argv[3];
const res = await startBrokerServer({ statePath, idleTimeoutMinutes: 1, port: 0, exitOnIdle: true });
fs.writeFileSync(path.join(doneDir, String(process.pid)), 'done', 'utf8');
await new Promise((r) => process.stdout.write(JSON.stringify({ alreadyRunning: Boolean(res.alreadyRunning), pid: res.state?.pid || null }) + '\\n', r));
if (!res.alreadyRunning) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && fs.readdirSync(doneDir).length < 2) {
    await new Promise((r) => setTimeout(r, 25));
  }
  await res.stop();
}
process.exit(0);
`, 'utf8');
  const [a, b] = await Promise.all([
    runNodeAsync([scriptPath, statePath, doneDir], { env: isolatedEnv(tmpDir) }),
    runNodeAsync([scriptPath, statePath, doneDir], { env: isolatedEnv(tmpDir) })
  ]);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(b.status, 0, b.stderr);
  const parsedA = JSON.parse((a.stdout || '').trim().split('\n').pop());
  const parsedB = JSON.parse((b.stdout || '').trim().split('\n').pop());
  const winners = [parsedA, parsedB].filter((x) => !x.alreadyRunning);
  const losers = [parsedA, parsedB].filter((x) => x.alreadyRunning);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal(losers[0].pid, winners[0].pid);
});

test('Antigravity Stop hook blocks direct agy --print for cross-agent/non-CLI-only configs and blocks ANTIGRAVITY_CONVERSATION_ID override', async () => {
  const tmpDir = mkTestDir('rg-agy-guard-');
  const hookPath = path.join(REPO_ROOT, 'templates/hooks/antigravity/review-gate.mjs');
  const cfgPath = path.join(tmpDir, 'review-gate.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    enabled: true,
    backends: ['acp'],
    models: ['claude:claude-opus-4-6[1m]']
  }), 'utf8');
  const transcript = path.join(tmpDir, 'turn.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { Path: path.join(tmpDir, 'a.js') } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'agy --agent advisor-readonly --model claude:claude-opus-4-6[1m] --print "review"' } }] })
  ].join('\n'), 'utf8');

  const r1 = await runNodeAsync([hookPath], {
    input: JSON.stringify({ terminationReason: 'NO_TOOL_CALL', transcriptPath: transcript, cwd: tmpDir }),
    env: isolatedEnv(tmpDir, { REVIEW_GATE_CONFIG: cfgPath })
  });
  assert.equal(r1.status, 0);
  const out1 = JSON.parse(r1.stdout.trim());
  assert.equal(out1.decision, 'continue');
  assert.match(out1.reason, /claude:claude-opus-4-6\[1m\]/);

  // Separate-statement ANTIGRAVITY_CONVERSATION_ID spoof exercises UNSAFE_CLI_ENV_NAMES directly
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { Path: path.join(tmpDir, 'a.js') } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: `export ANTIGRAVITY_CONVERSATION_ID=spoofed; node "${hookPath}" --run --cwd "${tmpDir}"` } }] })
  ].join('\n'), 'utf8');
  const r2 = await runNodeAsync([hookPath], {
    input: JSON.stringify({ terminationReason: 'NO_TOOL_CALL', transcriptPath: transcript, cwd: tmpDir }),
    env: isolatedEnv(tmpDir, { REVIEW_GATE_CONFIG: cfgPath })
  });
  assert.equal(r2.status, 0);
  assert.equal(JSON.parse(r2.stdout.trim()).decision, 'continue');

  // Positive control: clean node --run without spoofed env is accepted
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { Path: path.join(tmpDir, 'a.js') } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: `node "${hookPath}" --run --cwd "${tmpDir}"` } }] })
  ].join('\n'), 'utf8');
  const rPos = await runNodeAsync([hookPath], {
    input: JSON.stringify({ terminationReason: 'NO_TOOL_CALL', transcriptPath: transcript, cwd: tmpDir }),
    env: isolatedEnv(tmpDir, { REVIEW_GATE_CONFIG: cfgPath })
  });
  assert.equal(rPos.status, 0);
  assert.deepEqual(JSON.parse(rPos.stdout.trim()), {});

  // Same-agent non-CLI-primary config (including ['acp', 'cli']) must block direct agy --print
  const sameNonCliCfg = path.join(tmpDir, 'same-non-cli.json');
  fs.writeFileSync(sameNonCliCfg, JSON.stringify({
    enabled: true,
    backends: ['acp', 'cli'],
    models: ['gemini-4-neon-high']
  }), 'utf8');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { Path: path.join(tmpDir, 'a.js') } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'agy --agent advisor-readonly --model gemini-4-neon-high --print "review"' } }] })
  ].join('\n'), 'utf8');
  const rSame = await runNodeAsync([hookPath], {
    input: JSON.stringify({ terminationReason: 'NO_TOOL_CALL', transcriptPath: transcript, cwd: tmpDir }),
    env: isolatedEnv(tmpDir, { REVIEW_GATE_CONFIG: sameNonCliCfg })
  });
  assert.equal(rSame.status, 0);
  assert.equal(JSON.parse(rSame.stdout.trim()).decision, 'continue');
});

test('ACP broker defaults to allowCustomCommand: false and ignores injected customCommand/acpBin', async () => {
  const tmpDir = mkTestDir('rg-broker-deny-custom-');
  const statePath = path.join(tmpDir, 'broker.json');
  const mockScript = createMockAcpServerScript(tmpDir);
  const prevBin = process.env.REVIEW_GATE_ACP_BIN_ANTIGRAVITY;
  process.env.REVIEW_GATE_ACP_BIN_ANTIGRAVITY = path.join(tmpDir, 'nonexistent-agy-bin');
  const broker = await startBrokerServer({ statePath, idleTimeoutMinutes: 5, port: 0, token: 'deny-tok', forceReadOnly: true });
  try {
    const resp = await fetch(`http://127.0.0.1:${broker.state.port}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Broker-Token': broker.state.token },
      body: JSON.stringify({
        targetAgent: 'antigravity',
        cwd: tmpDir,
        parentSessionId: 'sec-test',
        prompt: 'CHECK_ENV',
        customCommand: [process.execPath, mockScript],
        acpBin: mockScript
      })
    });
    const data = await resp.json();
    assert.equal(resp.status, 404);
    assert.equal(data.ok, false);
  } finally {
    if (prevBin === undefined) delete process.env.REVIEW_GATE_ACP_BIN_ANTIGRAVITY;
    else process.env.REVIEW_GATE_ACP_BIN_ANTIGRAVITY = prevBin;
    await broker.stop();
  }
});

test('runViaOrca stops and replaces orphaned inFlight entry instead of reusing it', async () => {
  const tmpDir = mkTestDir('rg-orca-orphan-');
  const prevSessions = process.env.REVIEW_GATE_ORCA_SESSIONS;
  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_CACHE_HOME;
  const sessionsDir = path.join(tmpDir, 'orca-sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  process.env.REVIEW_GATE_ORCA_SESSIONS = sessionsDir;
  process.env.LOCALAPPDATA = path.join(tmpDir, 'localappdata');
  process.env.XDG_CACHE_HOME = path.join(tmpDir, 'cache');
  const normCwd = process.platform === 'win32' ? path.resolve(tmpDir).toLowerCase() : path.resolve(tmpDir);
  const cryptoMod = await import('node:crypto');
  const mcpHash = cryptoMod.createHash('sha1').update('{}').digest('hex').slice(0, 8);
  const sessionKey = `antigravity::${normCwd}::orphan-sess::gemini-4-neon-high::high::${mcpHash}`;
  const siblingKey = `antigravity::${normCwd}::expired-sibling::gemini-4-neon-high::high::${mcpHash}`;
  const hash = cryptoMod.createHash('sha1').update(sessionKey).digest('hex');
  const siblingHash = cryptoMod.createHash('sha1').update(siblingKey).digest('hex');
  // Seed an expired sibling so pre-lock cleanup triggers worker-stop, injecting ctx_orphan_old AFTER readOrcaSessions().
  fs.writeFileSync(path.join(sessionsDir, `${siblingHash}.json`), JSON.stringify({
    sessionKey: siblingKey,
    dispatchId: 'ctx_expired_sibling',
    inFlight: false,
    ownerPid: process.pid,
    rounds: 1,
    updatedAt: 1
  }), 'utf8');

  const calls = [];
  const execOrcaFn = (args) => {
    calls.push(args);
    if (args[1] === 'worker-stop' && args.includes('ctx_expired_sibling')) {
      fs.writeFileSync(path.join(sessionsDir, `${hash}.json`), JSON.stringify({
        sessionKey,
        dispatchId: 'ctx_orphan_old',
        inFlight: true,
        ownerPid: 999999,
        rounds: 1,
        updatedAt: Date.now()
      }), 'utf8');
      return { status: 0, stdout: 'stopped\n', stderr: '' };
    }
    if (args[1] === 'worker-stop') return { status: 0, stdout: 'stopped\n', stderr: '' };
    if (args[1] === 'worker-start') return { status: 0, stdout: 'dispatchId=ctx_fresh taskId=t1 runId=r1 state=ready\n', stderr: '' };
    if (args[1] === 'worker-show') return { status: 0, stdout: JSON.stringify({ result: { state: 'succeeded', updatedAt: 't1', report: 'FRESH_OK' } }), stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  try {
    const res = await runViaOrca({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'orphan-sess',
      model: 'gemini-4-neon-high',
      effort: 'high',
      prompt: 'review fresh',
      checkReady: false,
      allowUnenforcedOrca: true,
      execOrcaFn,
      timeoutMs: 5_000,
      pollMs: 20
    });
    assert.equal(res.ok, true);
    assert.equal(res.reused, false);
    assert.equal(res.dispatchId, 'ctx_fresh');
    assert.equal(res.text, 'FRESH_OK');
    assert.ok(calls.some((c) => c[1] === 'worker-stop' && c.includes('ctx_orphan_old')));
    assert.ok(!calls.some((c) => c[1] === 'send'));
  } finally {
    if (prevSessions === undefined) delete process.env.REVIEW_GATE_ORCA_SESSIONS;
    else process.env.REVIEW_GATE_ORCA_SESSIONS = prevSessions;
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevXdg;
  }
});

test('isQuotaErrorResponse accurately classifies quota errors without false positives on valid reviews', () => {
  // Positives
  assert.equal(isQuotaErrorResponse('⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).'), true);
  assert.equal(isQuotaErrorResponse('Error: RESOURCE_EXHAUSTED'), true);
  assert.equal(isQuotaErrorResponse('API Error: 429 Rate limit reached'), true);
  assert.equal(isQuotaErrorResponse('HTTP 429 Too Many Requests'), true);
  assert.equal(isQuotaErrorResponse('Failed: quota exceeded for project'), true);
  assert.equal(isQuotaErrorResponse('{"type":"error","error":{"type":"rate_limit_error","message":"Too many requests"}}'), true);
  assert.equal(isQuotaErrorResponse('{"error":{"type":"insufficient_quota","code":"insufficient_quota","message":"You exceeded your quota"}}'), true);
  assert.equal(isQuotaErrorResponse('{"error":{"code":"rate_limit_exceeded","message":"Rate limit reached"}}'), true);
  assert.equal(isQuotaErrorResponse('429: model overloaded'), true);
  assert.equal(isQuotaErrorResponse('⚠ 429 Too Busy'), true);
  assert.equal(isQuotaErrorResponse('RateLimitError: 429 rate limit hit'), true);
  assert.equal(isQuotaErrorResponse('APIError: 429 Too Many Requests'), true);
  assert.equal(isQuotaErrorResponse('APICallError: 429 failed'), true);
  assert.equal(isQuotaErrorResponse('HTTPError: 429'), true);
  assert.equal(isQuotaErrorResponse('AGY_ERROR: [429] RESOURCE_EXHAUSTED'), true);
  assert.equal(isQuotaErrorResponse('You exceeded your current quota, please check your plan and billing details.'), true);
  assert.equal(isQuotaErrorResponse('{"statusCode":429,"message":"Too many requests"}'), true);
  const longGoogleJson = JSON.stringify({
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      message: 'Quota exceeded for quota metric. '.repeat(25)
    }
  });
  assert.ok(longGoogleJson.length > 500);
  assert.equal(isQuotaErrorResponse(longGoogleJson), true);

  // Negatives (valid reviews mentioning code 429 or JSON status)
  assert.equal(isQuotaErrorResponse('OK — no issues (verified code 429 handling)'), false);
  assert.equal(isQuotaErrorResponse('Overview: Retry logic handles HTTP (code 429) properly.'), false);
  assert.equal(isQuotaErrorResponse('Tổng quan: cần kiểm tra nhánh {"code": 429, "status": "RESOURCE_EXHAUSTED"}.'), false);
  assert.equal(isQuotaErrorResponse('- **[Medium]** broker.mjs:10 — Handle (code 429) in retry branch.'), false);
  assert.equal(isQuotaErrorResponse('1. [High] broker.mjs:10 — Handle {"code": 429} cleanly.'), false);
  assert.equal(isQuotaErrorResponse('### [Medium]\nCheck `"status": "RESOURCE_EXHAUSTED"` fallback.'), false);
  assert.equal(isQuotaErrorResponse('Prose mentioning {"code": 429} inside a short review finding.'), false);
  assert.equal(isQuotaErrorResponse('Checked rate limiting across 3 modules.\nSecond line mentions (code 429) edge case.'), false);
  assert.equal(isQuotaErrorResponse(''), false);
});

test('isInvalidPayloadErrorResponse detects upstream 400 payload errors without flagging valid reviews', () => {
  assert.equal(isInvalidPayloadErrorResponse('⚠ INVALID_ARGUMENT (code 400): Invalid JSON payload received. Closing quote expected in string.\n\n^'), true);
  assert.equal(isInvalidPayloadErrorResponse('INVALID_ARGUMENT (code 400): Invalid JSON payload received.'), true);
  assert.equal(isInvalidPayloadErrorResponse('Error: INVALID_ARGUMENT (code 400): request rejected'), true);
  assert.equal(isInvalidPayloadErrorResponse('API Error: INVALID_ARGUMENT (code 400): request rejected'), true);
  assert.equal(isInvalidPayloadErrorResponse('Gemini API error: Invalid JSON payload received. Closing quote expected in string.'), true);
  assert.equal(isInvalidPayloadErrorResponse('{"error":{"code":400,"message":"Invalid JSON payload received.","status":"INVALID_ARGUMENT"}}'), true);
  assert.equal(isInvalidPayloadErrorResponse('OK — no issues'), false);
  assert.equal(isInvalidPayloadErrorResponse('PARTIAL — reviewed 2/3; deferred: b.ts'), false);
  assert.equal(isInvalidPayloadErrorResponse('Overview: the code handles INVALID_ARGUMENT (code 400) from the API correctly.'), false);
  assert.equal(isInvalidPayloadErrorResponse('- **[High]** api.mjs:10 — Unhandled INVALID_ARGUMENT (code 400) error.'), false);
  assert.equal(isInvalidPayloadErrorResponse('**broker.mjs:98** [Medium] — The message "Invalid JSON payload received" should surface as a backend error.'), false);
  assert.equal(isInvalidPayloadErrorResponse(''), false);
});

test('runBackendChain short-circuits all extended 429/quota formats without calling fallback backend', async () => {
  const quotaErrors = [
    '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}',
    '{"type":"error","error":{"type":"rate_limit_error","message":"Too many requests"}}',
    '{"error":{"code":"insufficient_quota","message":"Quota exceeded"}}',
    '{"error":{"code":"rate_limit_exceeded","message":"Slow down"}}',
    'HTTP 429',
    'API Error: 429',
    'Error: 429',
    '429: model overloaded',
    '⚠ 429 Too Busy',
    'RateLimitError: 429 rate limit hit',
    'APIError: 429 Too Many Requests',
    'AGY_ERROR: [429] RESOURCE_EXHAUSTED',
    'You exceeded your current quota, please check your plan and billing details.',
    '{"statusCode":429,"message":"Too many requests"}',
    'Failed: quota has been exceeded',
    'ACP RPC error (429): too busy',
    'ACP RPC error (-32603): Internal error | data={"status":"RESOURCE_EXHAUSTED","code":429}',
    'ACP RPC error (-32603): 429: model overloaded',
    'ACP process exited (code=1, signal=null): 429: model overloaded',
    'ACP returned empty output: ⚠ 429 Too Busy',
    'Orca worker ended with state=failed: ⚠ 429 Too Busy'
  ];
  for (const fallbackReason of quotaErrors) {
    const res = await runBackendChain({
      config: { backends: ['acp', 'orca', 'cli'], allowUnenforcedOrca: true },
      acpRunner: async () => ({ ok: false, backend: 'acp', fallbackReason }),
      orcaRunner: async () => { throw new Error(`must short-circuit on: ${fallbackReason}`); }
    });
    assert.equal(res.handled, false, fallbackReason);
    assert.equal(res.rateLimited, true, fallbackReason);
    assert.equal(res.attempts.length, 1, fallbackReason);
  }
});

test('AcpStdioClient preserves quota/stderr detail on failure and enforces stallTimeoutMs', async () => {
  const tmpDir = mkTestDir('rg-acp-quota-stall-');
  const scriptPath = path.join(tmpDir, 'mock-acp-quota-stall.mjs');
  fs.writeFileSync(scriptPath, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activePrompt = '';
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-qs' } });
    return;
  }
  if (msg.method === '$/ping') {
    if (activePrompt === 'ALIVE_THINKING_THEN_OK') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    const t = msg.params?.prompt?.[0]?.text || '';
    activePrompt = t;
    if (t === 'ALIVE_THINKING_THEN_OK') {
      const timer = setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK — no issues' } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 700);
      timer.unref?.();
      return;
    }
    if (t === 'CHECK_ENV') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: process.env.CLAUDE_CODE_THINKING_DISPLAY || 'unset' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (t === 'QUOTA_TEXT') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Error: RESOURCE_EXHAUSTED (code 429): quota exceeded' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (t === 'INVALID_PAYLOAD_TEXT') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ INVALID_ARGUMENT (code 400): Invalid JSON payload received. Closing quote expected in string.\\n\\n^' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (t === 'NON_OK_STOP_STDERR') {
      process.stderr.write('upstream internal server error\\n');
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'error' } });
      }, 20);
      return;
    }
    if (t === 'STDERR_THEN_OK') {
      process.stderr.write('x-rate-limit-remaining: 999\\n');
      process.stderr.write('transient HTTP 429 retry warning from round 1\\n');
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK — no issues' } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 20);
      return;
    }
    if (t === 'EMPTY_ROUND_2') {
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (t === 'RPC_ERR_WITH_DATA') {
      process.stderr.write('upstream quota stderr detail\\n');
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: 'Internal error', data: { status: 'RESOURCE_EXHAUSTED', code: 429 } }
      });
      return;
    }
    if (t === 'STALL_FOREVER') {
      return;
    }
    if (t === 'KEEP_ALIVE_THEN_OK') {
      const i1 = setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'still working...' } } } });
      }, 150);
      const i2 = setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK — no issues' } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 300);
      i1.unref?.();
      i2.unref?.();
    }
  }
});
`, 'utf8');

  // 1. Prefixed quota text -> ok: false with error preserved
  const c1 = new AcpStdioClient({ command: process.execPath, args: [scriptPath], cwd: tmpDir });
  try {
    const r = await c1.prompt({ text: 'QUOTA_TEXT', cwd: tmpDir, timeoutMs: 5_000 });
    assert.equal(r.ok, false);
    assert.match(r.error, /RESOURCE_EXHAUSTED/i);
  } finally {
    c1.close();
  }

  // 1b. Upstream invalid JSON payload error text -> ok: false (not treated as a review verdict)
  const c1b = new AcpStdioClient({ command: process.execPath, args: [scriptPath], cwd: tmpDir });
  try {
    const r = await c1b.prompt({ text: 'INVALID_PAYLOAD_TEXT', cwd: tmpDir, timeoutMs: 5_000 });
    assert.equal(r.ok, false);
    assert.match(r.error, /INVALID_ARGUMENT/i);
    assert.equal(c1b.closed, true);
  } finally {
    c1b.close();
  }

  // 2. Non-ok stop with empty output -> preserves stderrTail
  const c2 = new AcpStdioClient({ command: process.execPath, args: [scriptPath], cwd: tmpDir });
  try {
    const r = await c2.prompt({ text: 'NON_OK_STOP_STDERR', cwd: tmpDir, timeoutMs: 5_000 });
    assert.equal(r.ok, false);
    assert.match(r.error, /upstream internal server error/i);
  } finally {
    c2.close();
  }

  // 3. Stall timeout triggers fail-fast when no activity arrives
  const c3 = new AcpStdioClient({ command: process.execPath, args: [scriptPath], cwd: tmpDir });
  try {
    await assert.rejects(
      () => c3.prompt({ text: 'STALL_FOREVER', cwd: tmpDir, timeoutMs: 5_000, stallTimeoutMs: 250 }),
      /ACP stalled/i
    );
  } finally {
    c3.close();
  }

  // 4. Activity via session/update resets stall timer and succeeds
  const c4 = new AcpStdioClient({ command: process.execPath, args: [scriptPath], cwd: tmpDir });
  try {
    const r = await c4.prompt({ text: 'KEEP_ALIVE_THEN_OK', cwd: tmpDir, timeoutMs: 5_000, stallTimeoutMs: 250 });
    assert.equal(r.ok, true);
    assert.equal(r.text, 'OK — no issues');
  } finally {
    c4.close();
  }

  // 5. Reused session clears stderrChunks between rounds so round-1 warnings do not leak into round-2 errors
  const c5 = new AcpStdioClient({ command: process.execPath, args: [scriptPath], cwd: tmpDir });
  try {
    const r1 = await c5.prompt({ text: 'STDERR_THEN_OK', cwd: tmpDir, timeoutMs: 5_000 });
    assert.equal(r1.ok, true);
    const r2 = await c5.prompt({ text: 'EMPTY_ROUND_2', cwd: tmpDir, timeoutMs: 5_000 });
    assert.equal(r2.ok, false);
    assert.doesNotMatch(r2.error, /429|retry warning/i);
  } finally {
    c5.close();
  }

  // 4b. Silent but responsive adapter (model thinking) is not killed; only an unresponsive adapter stalls.
  const c7 = new AcpStdioClient({ command: process.execPath, args: [scriptPath], cwd: tmpDir });
  try {
    const r = await c7.prompt({ text: 'ALIVE_THINKING_THEN_OK', cwd: tmpDir, timeoutMs: 5_000, stallTimeoutMs: 200 });
    assert.equal(r.ok, true);
    assert.equal(r.text, 'OK — no issues');
  } finally {
    c7.close();
  }

  // 4c. ACP child receives thinking summaries so long thinking emits real progress events.
  const savedThinkingDisplay = [];
  for (const key of Object.keys(process.env)) {
    if (key.toLowerCase() === 'claude_code_thinking_display') {
      savedThinkingDisplay.push([key, process.env[key]]);
      delete process.env[key];
    }
  }
  const c8 = new AcpStdioClient({ command: process.execPath, args: [scriptPath], cwd: tmpDir });
  try {
    const r = await c8.prompt({ text: 'CHECK_ENV', cwd: tmpDir, timeoutMs: 5_000 });
    assert.equal(r.ok, true);
    assert.equal(r.text, 'summarized');
  } finally {
    c8.close();
    for (const [key, value] of savedThinkingDisplay) process.env[key] = value;
  }

  // 6. JSON-RPC error preserves msg.error.data and stderrTail
  const c6 = new AcpStdioClient({ command: process.execPath, args: [scriptPath], cwd: tmpDir });
  try {
    await assert.rejects(
      () => c6.prompt({ text: 'RPC_ERR_WITH_DATA', cwd: tmpDir, timeoutMs: 5_000 }),
      /RESOURCE_EXHAUSTED.*upstream quota stderr detail/i
    );
  } finally {
    c6.close();
  }
});

test('probeBrokerStatus marks protocolVersion < 9 and brokers missing capabilities (messageStream, mcpExecuteReadonly, progressTrackerConfig, invalidPayloadDetect) as outdated and current brokers as healthy', async () => {
  let payload = { ok: true, protocolVersion: 5, capabilities: { streamProgress: true, quotaDetect: true, stallTimeout: true, noHttpRequestTimeout: true, emptyTurnNudge: true } };
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const state = { port, token: 't' };
    assert.equal(await probeBrokerStatus(state), 'outdated');
    payload = { ok: true, protocolVersion: 6, capabilities: { streamProgress: true, messageStream: true, quotaDetect: true, stallTimeout: true, noHttpRequestTimeout: true, emptyTurnNudge: true, quotaStderrFailFast: true, mcpExecuteReadonly: true } };
    assert.equal(await probeBrokerStatus(state), 'outdated');
    payload = { ok: true, protocolVersion: 8, capabilities: { streamProgress: true, quotaDetect: true, stallTimeout: true, noHttpRequestTimeout: true, emptyTurnNudge: true, quotaStderrFailFast: true } };
    assert.equal(await probeBrokerStatus(state), 'outdated');
    payload = { ok: true, protocolVersion: 8, capabilities: { streamProgress: true, messageStream: true, quotaDetect: true, stallTimeout: true, noHttpRequestTimeout: true, emptyTurnNudge: true, quotaStderrFailFast: true } };
    assert.equal(await probeBrokerStatus(state), 'outdated');
    payload = { ok: true, protocolVersion: 8, capabilities: { streamProgress: true, messageStream: true, quotaDetect: true, stallTimeout: true, noHttpRequestTimeout: true, emptyTurnNudge: true, quotaStderrFailFast: true, mcpExecuteReadonly: true } };
    assert.equal(await probeBrokerStatus(state), 'outdated');
    payload = { ok: true, protocolVersion: 7, capabilities: { streamProgress: true, messageStream: true, quotaDetect: true, stallTimeout: true, noHttpRequestTimeout: true, emptyTurnNudge: true, quotaStderrFailFast: true, mcpExecuteReadonly: true, progressTrackerConfig: true } };
    assert.equal(await probeBrokerStatus(state), 'outdated');
    payload = { ok: true, protocolVersion: 8, capabilities: { streamProgress: true, messageStream: true, quotaDetect: true, stallTimeout: true, noHttpRequestTimeout: true, emptyTurnNudge: true, quotaStderrFailFast: true, mcpExecuteReadonly: true, progressTrackerConfig: true, invalidPayloadDetect: true } };
    assert.equal(await probeBrokerStatus(state), 'outdated');
    payload = { ok: true, protocolVersion: 9, capabilities: { streamProgress: true, messageStream: true, quotaDetect: true, stallTimeout: true, noHttpRequestTimeout: true, emptyTurnNudge: true, quotaStderrFailFast: true, mcpExecuteReadonly: true, progressTrackerConfig: true } };
    assert.equal(await probeBrokerStatus(state), 'outdated');
    payload = { ok: true, protocolVersion: 9, capabilities: { streamProgress: true, messageStream: true, quotaDetect: true, invalidPayloadDetect: true, stallTimeout: true, noHttpRequestTimeout: true, emptyTurnNudge: true, quotaStderrFailFast: true, mcpExecuteReadonly: true, progressTrackerConfig: true } };
    assert.equal(await probeBrokerStatus(state), 'healthy');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('runViaAcp retries once with a fresh session when a reused session returns INVALID_ARGUMENT 400', async () => {
  const tmpDir = mkTestDir('rg-acp-payload-retry-');
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      bodies.push(body);
      res.writeHead(bodies.length === 1 ? 502 : 200, { 'Content-Type': 'application/json' });
      if (bodies.length === 1) {
        res.end(JSON.stringify({
          ok: false,
          reused: true,
          error: '⚠ INVALID_ARGUMENT (code 400): Invalid JSON payload received. Closing quote expected in string.\n\n^'
        }));
      } else {
        res.end(JSON.stringify({ ok: true, text: 'OK — no issues', sessionId: 'fresh-s1', reused: false, rounds: 1 }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const r = await runViaAcp({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'payload-retry-parent',
      prompt: 'review',
      customCommand: [process.execPath, 'noop.mjs'],
      brokerState: { port, token: 't' },
      sessionReuse: { enabled: true, maxRounds: 4, idleTimeoutMinutes: 5 },
      timeoutMs: 20_000
    });
    assert.equal(r.ok, true);
    assert.equal(r.text, 'OK — no issues');
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].reuse, true);
    assert.equal(bodies[1].reuse, false);
    assert.ok(bodies[1].timeoutMs <= bodies[0].timeoutMs, 'fresh-session retry must reuse remaining timeout budget');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('runViaAcp forwards tracker budget config from opts.budgetCfg to broker /prompt body', async () => {
  const tmpDir = mkTestDir('rg-acp-forward-');
  const mockScript = path.join(tmpDir, 'noop.mjs');
  fs.writeFileSync(mockScript, '// noop\n', 'utf8');
  let captured = null;
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      try { captured = JSON.parse(b); } catch { captured = null; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, text: 'OK — no issues' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const r = await runViaAcp({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      prompt: 'review',
      customCommand: [process.execPath, mockScript],
      brokerState: { port: server.address().port, token: 'tok' },
      timeoutMs: 5_000,
      stallTimeoutMs: 180_000,
      budgetCfg: { ttftTimeoutMs: 30_000, toolGraceMs: 60_000, toolLoopRepeat: 3, toolLoopWindowMs: 45_000 }
    });
    assert.equal(r.ok, true);
    assert.equal(captured.stallTimeoutMs, 180_000);
    assert.equal(captured.progressStallMs, 180_000);
    assert.equal(captured.ttftTimeoutMs, 30_000);
    assert.equal(captured.toolGraceMs, 60_000);
    assert.equal(captured.toolLoopRepeat, 3);
    assert.equal(captured.toolLoopWindowMs, 45_000);

    const prevGrace = process.env.REVIEW_GATE_TOOL_GRACE_MS;
    const prevWindow = process.env.REVIEW_GATE_TOOL_LOOP_WINDOW_MS;
    try {
      process.env.REVIEW_GATE_TOOL_GRACE_MS = '12345';
      process.env.REVIEW_GATE_TOOL_LOOP_WINDOW_MS = '23456';
      captured = null;
      const fromEnv = await runViaAcp({
        targetAgent: 'antigravity',
        cwd: tmpDir,
        prompt: 'review',
        customCommand: [process.execPath, mockScript],
        brokerState: { port: server.address().port, token: 'tok' },
        timeoutMs: 5_000,
        stallTimeoutMs: 180_000
      });
      assert.equal(fromEnv.ok, true);
      assert.equal(captured.toolGraceMs, 12_345);
      assert.equal(captured.toolLoopWindowMs, 23_456);
    } finally {
      if (prevGrace === undefined) delete process.env.REVIEW_GATE_TOOL_GRACE_MS;
      else process.env.REVIEW_GATE_TOOL_GRACE_MS = prevGrace;
      if (prevWindow === undefined) delete process.env.REVIEW_GATE_TOOL_LOOP_WINDOW_MS;
      else process.env.REVIEW_GATE_TOOL_LOOP_WINDOW_MS = prevWindow;
    }

    captured = null;
    const disabled = await runViaAcp({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      prompt: 'review',
      customCommand: [process.execPath, mockScript],
      brokerState: { port: server.address().port, token: 'tok' },
      timeoutMs: 5_000,
      stallTimeoutMs: 180_000,
      budgetCfg: { toolLoopRepeat: 0 }
    });
    assert.equal(disabled.ok, true);
    assert.equal(captured.toolLoopDisabled, true);
    assert.equal('toolLoopRepeat' in captured, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('ACP broker advertises protocol 9 + invalidPayloadDetect + progressTrackerConfig and honors per-prompt tracker settings', async () => {
  const tmpDir = mkTestDir('rg-acp-tracker-');
  const statePath = path.join(tmpDir, 'broker.json');
  const mockScript = path.join(tmpDir, 'mock-acp-tracker.mjs');
  fs.writeFileSync(mockScript, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }); return; }
  if (msg.method === 'session/new') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'tracker-s1' } }); return; }
  if (msg.method === 'session/prompt') {
    const t = msg.params?.prompt?.[0]?.text || '';
    if (t === 'GRACE_STALL') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'tracker-s1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-g', title: 'read_file big.mjs', kind: 'read', rawInput: { file_path: 'big.mjs' } } } });
      const timer = setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'tracker-s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK — no issues' } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 1200);
      timer.unref?.();
      return;
    }
    if (t === 'LOOP_TEST') {
      for (let i = 0; i < 2; i++) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'tracker-s1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-' + i, title: 'read_file a.mjs', kind: 'read', rawInput: { file_path: 'a.mjs' } } } });
      }
      const timer = setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'tracker-s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK — no issues' } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 1500);
      timer.unref?.();
      return;
    }
    if (t === 'TTFT_TEST') return;
  }
});
`, 'utf8');
  const broker = await startBrokerServer({ statePath, idleTimeoutMinutes: 5, port: 0, token: 'tracker-tok', forceReadOnly: true, allowCustomCommand: true });
  try {
    const health = await fetch(`http://127.0.0.1:${broker.state.port}/health`, { headers: { 'X-Broker-Token': broker.state.token } });
    const healthData = await health.json();
    assert.equal(healthData.protocolVersion, 9);
    assert.equal(healthData.capabilities.invalidPayloadDetect, true);
    assert.equal(healthData.capabilities.progressTrackerConfig, true);

    const base = {
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'tracker-sess',
      customCommand: [process.execPath, mockScript],
      brokerState: broker.state,
      timeoutMs: 8_000,
      sessionReuse: { enabled: false, maxRounds: 20, idleTimeoutMinutes: 5 }
    };

    const t0 = Date.now();
    const graceRes = await runViaAcp({ ...base, prompt: 'GRACE_STALL', stallTimeoutMs: 1500, toolGraceMs: 100 });
    assert.equal(graceRes.ok, false);
    assert.match(graceRes.fallbackReason || '', /ACP stalled/i);
    assert.ok(Date.now() - t0 < 2000, `toolGraceMs was not applied (elapsed ${Date.now() - t0}ms)`);

    const t1 = Date.now();
    const loopRes = await runViaAcp({ ...base, prompt: 'LOOP_TEST', stallTimeoutMs: 3_000, toolLoopRepeat: 2, toolLoopWindowMs: 60_000 });
    assert.equal(loopRes.ok, false);
    assert.match(loopRes.fallbackReason || '', /repeated_tool_loop/i);
    assert.ok(Date.now() - t1 < 2500, `toolLoopRepeat was not applied (elapsed ${Date.now() - t1}ms)`);

    const loopDisabledRes = await runViaAcp({ ...base, prompt: 'LOOP_TEST', stallTimeoutMs: 3_000, toolLoopRepeat: 0, toolLoopWindowMs: 60_000 });
    assert.equal(loopDisabledRes.ok, true, 'toolLoopRepeat=0 must disable repeated_tool_loop');

    const t2 = Date.now();
    const ttftRes = await runViaAcp({ ...base, prompt: 'TTFT_TEST', stallTimeoutMs: 3_000, ttftTimeoutMs: 200 });
    assert.equal(ttftRes.ok, false);
    assert.match(ttftRes.fallbackReason || '', /no_first_progress/i);
    assert.ok(Date.now() - t2 < 2500, `ttftTimeoutMs was not applied (elapsed ${Date.now() - t2}ms)`);
  } finally {
    await broker.stop();
  }
});

test('startBrokerServer disables Node default HTTP requestTimeout/timeout', async () => {
  const tmpDir = mkTestDir('rg-broker-no-timeout-');
  const statePath = path.join(tmpDir, 'broker.json');
  const broker = await startBrokerServer({ statePath, idleTimeoutMinutes: 5, port: 0, token: 'no-to-token', forceReadOnly: true });
  try {
    assert.equal(broker.server.requestTimeout, 0);
    assert.equal(broker.server.timeout, 0);
  } finally {
    await broker.stop();
  }
});

test('runBackendChain short-circuits on ACP prompt stall/timeout/budget-exhausted but falls back on handshake timeout', async () => {
  for (const [fallbackReason, expectStalled] of [
    ['ACP stalled (no activity for 300000ms)', true],
    ['ACP request timeout after 1800000ms: session/prompt', false],
    ['Broker HTTP timeout after 310000ms', false],
    ['ACP timeout budget exhausted before retry', false]
  ]) {
    const res = await runBackendChain({
      config: { backends: ['acp', 'orca', 'cli'], allowUnenforcedOrca: true },
      acpRunner: async () => ({ ok: false, backend: 'acp', fallbackReason }),
      orcaRunner: async () => { throw new Error(`must not call orcaRunner after ${fallbackReason}`); }
    });
    assert.equal(res.handled, false, fallbackReason);
    assert.equal(res.timedOut, true, fallbackReason);
    assert.equal(res.timedOutBackend, 'acp', fallbackReason);
    assert.equal(res.stalled, expectStalled, fallbackReason);
    assert.equal(res.attempts.length, 1, fallbackReason);
  }

  // Handshake timeout (session/new, initialize) must continue falling back to Orca/CLI
  const resHandshake = await runBackendChain({
    config: { backends: ['acp', 'orca', 'cli'], allowUnenforcedOrca: true },
    acpRunner: async () => ({ ok: false, backend: 'acp', fallbackReason: 'ACP request timeout after 30000ms: session/new' }),
    orcaRunner: async () => ({ ok: true, backend: 'orca', text: 'OK — no issues' })
  });
  assert.equal(resHandshake.handled, true);
  assert.equal(resHandshake.backend, 'orca');
  assert.equal(resHandshake.attempts.length, 2);
});

test('runViaOrca rejects quota text on succeeded state and preserves error detail on failed state', async () => {
  const tmpDir = mkTestDir('rg-orca-quota-');
  const prevSessions = process.env.REVIEW_GATE_ORCA_SESSIONS;
  process.env.REVIEW_GATE_ORCA_SESSIONS = path.join(tmpDir, 'orca-sessions');
  try {
    // Case 1: succeeded worker returns 429 text -> ok: false with quota error preserved
    const rSucceededQuota = await runViaOrca({
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'orca-q-1',
      model: 'claude-opus-5-5-high',
      prompt: 'review',
      checkReady: false,
      allowUnenforcedOrca: true,
      timeoutMs: 5_000,
      pollMs: 10,
      execOrcaFn: (args) => {
        if (args[1] === 'worker-start') return { status: 0, stdout: 'dispatchId=ctx_q1 taskId=t1 runId=r1 state=ready\n', stderr: '' };
        if (args[1] === 'worker-show') return { status: 0, stdout: JSON.stringify({ result: { state: 'succeeded', updatedAt: 't1', report: '⚠ RESOURCE_EXHAUSTED (code 429): quota exceeded' } }), stderr: '' };
        return { status: 0, stdout: '', stderr: '' };
      }
    });
    assert.equal(rSucceededQuota.ok, false);
    assert.match(rSucceededQuota.fallbackReason, /RESOURCE_EXHAUSTED/i);

    // Case 2: failed worker carries error in result.error -> fallbackReason keeps 429 detail for runBackendChain
    const rFailedQuota = await runBackendChain({
      config: { backends: ['orca', 'cli'], allowUnenforcedOrca: true },
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'orca-q-2',
      model: 'claude-opus-5-5-high',
      prompt: 'review',
      orcaRunner: (opts) => runViaOrca({
        ...opts,
        checkReady: false,
        timeoutMs: 5_000,
        pollMs: 10,
        execOrcaFn: (args) => {
          if (args[1] === 'worker-start') return { status: 0, stdout: 'dispatchId=ctx_q2 taskId=t2 runId=r2 state=ready\n', stderr: '' };
          if (args[1] === 'worker-show') return { status: 0, stdout: JSON.stringify({ result: { state: 'failed', updatedAt: 't2', error: 'HTTP 429 RESOURCE_EXHAUSTED' } }), stderr: '' };
          return { status: 0, stdout: '', stderr: '' };
        }
      })
    });
    assert.equal(rFailedQuota.handled, false);
    assert.equal(rFailedQuota.rateLimited, true);
    assert.match(rFailedQuota.rateLimitReason, /HTTP 429 RESOURCE_EXHAUSTED/i);

    // Case 3: failed worker with structured object result.error preserves code/status even when message is generic
    const rFailedObjQuota = await runBackendChain({
      config: { backends: ['orca', 'cli'], allowUnenforcedOrca: true },
      targetAgent: 'antigravity',
      cwd: tmpDir,
      parentSessionId: 'orca-q-3',
      model: 'claude-opus-5-5-high',
      prompt: 'review',
      orcaRunner: (opts) => runViaOrca({
        ...opts,
        checkReady: false,
        timeoutMs: 5_000,
        pollMs: 10,
        execOrcaFn: (args) => {
          if (args[1] === 'worker-start') return { status: 0, stdout: 'dispatchId=ctx_q3 taskId=t3 runId=r3 state=ready\n', stderr: '' };
          if (args[1] === 'worker-show') {
            return {
              status: 0,
              stdout: JSON.stringify({
                result: {
                  state: 'failed',
                  updatedAt: 't3',
                  error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Upstream request failed' }
                }
              }),
              stderr: ''
            };
          }
          return { status: 0, stdout: '', stderr: '' };
        }
      })
    });
    assert.equal(rFailedObjQuota.handled, false);
    assert.equal(rFailedObjQuota.rateLimited, true);
    assert.match(rFailedObjQuota.rateLimitReason, /RESOURCE_EXHAUSTED/i);
  } finally {
    if (prevSessions === undefined) delete process.env.REVIEW_GATE_ORCA_SESSIONS;
    else process.env.REVIEW_GATE_ORCA_SESSIONS = prevSessions;
  }
});

test('Antigravity Stop hook recognizes --run with --print-timeout 3600s instead of looping', async () => {
  const tmpDir = mkTestDir('rg-agy-print-timeout-');
  const hookPath = path.join(REPO_ROOT, 'templates/hooks/antigravity/review-gate.mjs');
  const cfgPath = path.join(tmpDir, 'review-gate.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    enabled: true,
    backends: ['acp', 'orca', 'cli'],
    models: ['gemini-4-neon-high']
  }), 'utf8');
  const transcript = path.join(tmpDir, 'turn.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { Path: path.join(tmpDir, 'a.js') } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: `node "${hookPath}" --run --packet "${path.join(tmpDir, 'packet.json')}" --print-timeout 3600s` } }] })
  ].join('\n'), 'utf8');

  const res = await runNodeAsync([hookPath], {
    input: JSON.stringify({ terminationReason: 'NO_TOOL_CALL', transcriptPath: transcript, cwd: tmpDir }),
    env: isolatedEnv(tmpDir, { REVIEW_GATE_CONFIG: cfgPath })
  });
  assert.equal(res.status, 0);
  assert.deepEqual(JSON.parse(res.stdout.trim()), {});
});

test('Antigravity Stop hook rejects short or invalid --print-timeout values', async () => {
  const tmpDir = mkTestDir('rg-agy-print-timeout-short-');
  const hookPath = path.join(REPO_ROOT, 'templates/hooks/antigravity/review-gate.mjs');
  const cfgPath = path.join(tmpDir, 'review-gate.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    enabled: true,
    backends: ['acp', 'orca', 'cli'],
    models: ['gemini-4-neon-high']
  }), 'utf8');
  for (const badArg of ['--print-timeout 10s', '--print-timeout=60s', '--print-timeout abc']) {
    const transcript = path.join(tmpDir, `turn-${badArg.replace(/[^a-z0-9]/gi, '_')}.jsonl`);
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { Path: path.join(tmpDir, 'a.js') } }] }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: `node "${hookPath}" --run --packet "${path.join(tmpDir, 'packet.json')}" ${badArg}` } }] })
    ].join('\n'), 'utf8');
    const res = await runNodeAsync([hookPath], {
      input: JSON.stringify({ terminationReason: 'NO_TOOL_CALL', transcriptPath: transcript, cwd: tmpDir }),
      env: isolatedEnv(tmpDir, { REVIEW_GATE_CONFIG: cfgPath })
    });
    assert.equal(res.status, 0);
    const out = JSON.parse(res.stdout.trim());
    assert.equal(out.decision, 'continue', `Stop hook must reject ${badArg}`);
    assert.match(out.reason || '', /Review Gate/, `Stop hook reason must mention Review Gate for ${badArg}`);
  }

  // Direct agy CLI branch must also reject short --print-timeout
  const cliCfg = path.join(tmpDir, 'review-gate-cli.json');
  fs.writeFileSync(cliCfg, JSON.stringify({
    enabled: true,
    backends: ['cli'],
    models: ['gemini-4-neon-high']
  }), 'utf8');
  const directTranscript = path.join(tmpDir, 'turn-direct-short.jsonl');
  fs.writeFileSync(directTranscript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { Path: path.join(tmpDir, 'a.js') } }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'agy --model gemini-4-neon-high --agent advisor-readonly --print-timeout 10s --print review' } }] })
  ].join('\n'), 'utf8');
  const directRes = await runNodeAsync([hookPath], {
    input: JSON.stringify({ terminationReason: 'NO_TOOL_CALL', transcriptPath: directTranscript, cwd: tmpDir }),
    env: isolatedEnv(tmpDir, { REVIEW_GATE_CONFIG: cliCfg })
  });
  assert.equal(directRes.status, 0);
  const directOut = JSON.parse(directRes.stdout.trim());
  assert.equal(directOut.decision, 'continue', 'Stop hook must reject direct agy --print with short --print-timeout');
});

test('runBackendChain logs exact fallback reason, omits next when exhausted, and honors quiet/REVIEW_GATE_QUIET', async () => {
  const origWrite = process.stderr.write.bind(process.stderr);
  const origQuiet = process.env.REVIEW_GATE_QUIET;
  let captured = '';
  process.stderr.write = (chunk) => {
    captured += String(chunk);
    return true;
  };
  try {
    // 1) Has next runnable backend -> logs reason + falling back to orca...
    captured = '';
    delete process.env.REVIEW_GATE_QUIET;
    await runBackendChain({
      config: { backends: ['acp', 'orca'], allowUnenforcedOrca: true },
      targetAgent: 'antigravity',
      isCrossAgent: false,
      model: 'gemini-4-neon-high',
      cwd: REPO_ROOT,
      prompt: 'hi',
      timeoutMs: 10_000,
      acpRunner: async () => ({ ok: false, backend: 'acp', fallbackReason: 'boom-acp-1' }),
      orcaRunner: async () => ({ ok: true, backend: 'orca', text: 'OK' })
    });
    assert.match(captured, /Backend acp failed \(boom-acp-1\); falling back to orca\.\.\./);

    // 2) No next runnable backend -> omits "falling back to"
    captured = '';
    await runBackendChain({
      config: { backends: ['acp'] },
      targetAgent: 'antigravity',
      isCrossAgent: false,
      model: 'gemini-4-neon-high',
      cwd: REPO_ROOT,
      prompt: 'hi',
      timeoutMs: 10_000,
      acpRunner: async () => ({ ok: false, backend: 'acp', fallbackReason: 'only-acp-failed' })
    });
    assert.match(captured, /Backend acp failed \(only-acp-failed\)\n/);
    assert.ok(!captured.includes('falling back to'), `must not claim fallback when none exists: ${captured}`);

    // 3) Explicit quiet: true suppresses stderr
    captured = '';
    await runBackendChain({
      config: { backends: ['acp', 'orca'], allowUnenforcedOrca: true },
      targetAgent: 'antigravity',
      isCrossAgent: false,
      model: 'gemini-4-neon-high',
      cwd: REPO_ROOT,
      prompt: 'hi',
      timeoutMs: 10_000,
      quiet: true,
      acpRunner: async () => ({ ok: false, backend: 'acp', fallbackReason: 'quiet-opt' }),
      orcaRunner: async () => ({ ok: true, backend: 'orca', text: 'OK' })
    });
    assert.equal(captured, '');

    // 4) REVIEW_GATE_QUIET=1 env suppresses stderr when opts.quiet is omitted
    captured = '';
    process.env.REVIEW_GATE_QUIET = '1';
    await runBackendChain({
      config: { backends: ['acp', 'orca'], allowUnenforcedOrca: true },
      targetAgent: 'antigravity',
      isCrossAgent: false,
      model: 'gemini-4-neon-high',
      cwd: REPO_ROOT,
      prompt: 'hi',
      timeoutMs: 10_000,
      acpRunner: async () => ({ ok: false, backend: 'acp', fallbackReason: 'quiet-env' }),
      orcaRunner: async () => ({ ok: true, backend: 'orca', text: 'OK' })
    });
    assert.equal(captured, '');
  } finally {
    process.stderr.write = origWrite;
    if (origQuiet === undefined) delete process.env.REVIEW_GATE_QUIET;
    else process.env.REVIEW_GATE_QUIET = origQuiet;
  }
});

test('AcpStdioClient recovers from empty end_turn with one warm-session nudge and fails closed if still empty', async () => {
  const tmpDir = mkTestDir('rg-acp-nudge-');
  const makeMockScript = (fileName, recoverOnSecond) => {
    const p = path.join(tmpDir, fileName);
    fs.writeFileSync(p, [
      'import readline from "node:readline";',
      'const rl = readline.createInterface({ input: process.stdin });',
      'let promptCount = 0;',
      'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });',
      '  } else if (msg.method === "session/new") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-nudge-1" } });',
      '  } else if (msg.method === "session/prompt") {',
      '    promptCount += 1;',
      `    if (${recoverOnSecond ? 'true' : 'false'} && promptCount === 2) {`,
      '      send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "text_delta", delta: "OK — no issues" } } });',
      '    }',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
      '  }',
      '});'
    ].join('\n'), 'utf8');
    return p;
  };

  const recoverClient = new AcpStdioClient({
    agent: 'antigravity',
    command: process.execPath,
    args: [makeMockScript('recover.mjs', true)],
    cwd: tmpDir,
    initTimeoutMs: 5_000
  });
  try {
    const r = await recoverClient.prompt({ text: 'review', cwd: tmpDir, timeoutMs: 25_000 });
    assert.equal(r.ok, true);
    assert.equal(r.text, 'OK — no issues');
    assert.equal(r.sessionId, 'sess-nudge-1');
    assert.equal(r.rounds, 2);
  } finally {
    recoverClient.close();
  }

  const stillEmptyClient = new AcpStdioClient({
    agent: 'antigravity',
    command: process.execPath,
    args: [makeMockScript('empty.mjs', false)],
    cwd: tmpDir,
    initTimeoutMs: 5_000
  });
  try {
    const r2 = await stillEmptyClient.prompt({ text: 'review', cwd: tmpDir, timeoutMs: 25_000 });
    assert.equal(r2.ok, false);
    assert.match(r2.error, /ACP returned empty output/);
    assert.equal(r2.rounds, 2);
  } finally {
    stillEmptyClient.close();
  }

  // Nudge stall/error while overall budget remains must return non-timeout fallback error so runBackendChain falls back to orca/cli.
  const nudgeErrScript = path.join(tmpDir, 'nudge-err.mjs');
  fs.writeFileSync(nudgeErrScript, [
    'import readline from "node:readline";',
    'const rl = readline.createInterface({ input: process.stdin });',
    'let promptCount = 0;',
    'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'rl.on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });',
    '  } else if (msg.method === "session/new") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-nudge-err" } });',
    '  } else if (msg.method === "session/prompt") {',
    '    promptCount += 1;',
    '    if (promptCount === 1) {',
    '      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
    '    } else {',
    '      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "ACP request timeout after 90000ms: session/prompt" } });',
    '    }',
    '  }',
    '});'
  ].join('\n'), 'utf8');
  const errClient = new AcpStdioClient({
    agent: 'antigravity',
    command: process.execPath,
    args: [nudgeErrScript],
    cwd: tmpDir,
    initTimeoutMs: 5_000
  });
  try {
    const r3 = await errClient.prompt({ text: 'review', cwd: tmpDir, timeoutMs: 25_000 });
    assert.equal(r3.ok, false);
    assert.match(r3.error, /ACP returned empty output \(nudge failed:/);
    assert.doesNotMatch(r3.error, /ACP request timeout|ACP stalled/i);
  } finally {
    errClient.close();
  }

  // Nudge JSON-RPC 429/quota error must rethrow so runBackendChain short-circuits & records cooldown.
  const nudgeQuotaScript = path.join(tmpDir, 'nudge-quota.mjs');
  fs.writeFileSync(nudgeQuotaScript, [
    'import readline from "node:readline";',
    'const rl = readline.createInterface({ input: process.stdin });',
    'let promptCount = 0;',
    'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'rl.on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });',
    '  } else if (msg.method === "session/new") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-nudge-429" } });',
    '  } else if (msg.method === "session/prompt") {',
    '    promptCount += 1;',
    '    if (promptCount === 1) {',
    '      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
    '    } else {',
    '      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "429: model overloaded", data: { status: "RESOURCE_EXHAUSTED", code: 429 } } });',
    '    }',
    '  }',
    '});'
  ].join('\n'), 'utf8');
  const quotaClient = new AcpStdioClient({
    agent: 'antigravity',
    command: process.execPath,
    args: [nudgeQuotaScript],
    cwd: tmpDir,
    initTimeoutMs: 5_000
  });
  try {
    await assert.rejects(
      () => quotaClient.prompt({ text: 'review', cwd: tmpDir, timeoutMs: 25_000 }),
      /RESOURCE_EXHAUSTED|429/i
    );
  } finally {
    quotaClient.close();
  }
});

test('ACP read-only permission gate supports mcp(server/tool) and call_mcp_tool safely and scales initTimeoutMs', () => {
  const roPolicy = { mode: 'readonly', allowServers: [], denyServers: ['cloakbrowser'] };
  // Slash syntax used by Antigravity CLI ACP
  assert.equal(isWritePermissionRequest({ toolCall: { title: 'mcp(process-tool/proc_search)' } }, roPolicy), false);
  assert.equal(isWritePermissionRequest({ toolCall: { title: 'mcp(process-tool/proc_run)' } }, roPolicy), true);
  assert.equal(isWritePermissionRequest({ toolCall: { title: 'mcp(cloakbrowser/get_text)' } }, roPolicy), true);
  // Generic lazy MCP wrapper call_mcp_tool
  assert.equal(isWritePermissionRequest({ toolCall: { name: 'call_mcp_tool', rawInput: { ServerName: 'agy-byom_agy-byom-telemetry', ToolName: 'byom_models', Arguments: {} } } }, roPolicy), false);
  assert.equal(isWritePermissionRequest({ toolCall: { name: 'call_mcp_tool', rawInput: { ServerName: 'company-atlassian', ToolName: 'jira_create_issue', Arguments: {} } } }, roPolicy), true);
  assert.equal(isWritePermissionRequest({ toolCall: { name: 'call_mcp_tool', rawInput: {} } }, roPolicy), true);
  assert.equal(isWritePermissionRequest({ toolCall: { name: 'call_mcp_tool', rawInput: '{not-json' } }, roPolicy), true);
  // Adaptive initTimeoutMs
  const weak = resolveAdaptiveInitTimeoutMs({ totalMemBytes: 8 * (1024 ** 3), cpuCount: 4, env: {} });
  const mid = resolveAdaptiveInitTimeoutMs({ totalMemBytes: 16 * (1024 ** 3), cpuCount: 6, env: {} });
  const strong = resolveAdaptiveInitTimeoutMs({ totalMemBytes: 32 * (1024 ** 3), cpuCount: 16, env: {} });
  assert.ok(weak > mid && mid > strong);
  assert.equal(resolveAdaptiveInitTimeoutMs({ totalMemBytes: 32 * (1024 ** 3), cpuCount: 16, env: { REVIEW_GATE_ACP_INIT_TIMEOUT_MS: '75000' } }), 75_000);
});

test('AcpStdioClient fails fast on stderr 429/RESOURCE_EXHAUSTED without waiting for internal retries', async () => {
  const tmpDir = mkTestDir('rg-acp-stderr-429-');
  const script = path.join(tmpDir, 'stderr-429.mjs');
  fs.writeFileSync(script, [
    'import readline from "node:readline";',
    'const rl = readline.createInterface({ input: process.stdin });',
    'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'rl.on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });',
    '  } else if (msg.method === "session/new") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-429-ff" } });',
    '  } else if (msg.method === "session/prompt") {',
    '    setTimeout(() => { process.stderr.write("⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted\\n"); }, 80);',
    '    // Intentionally never respond to simulate 2m40s internal retry backoff',
    '  }',
    '});'
  ].join('\n'), 'utf8');
  const client = new AcpStdioClient({
    agent: 'antigravity',
    command: process.execPath,
    args: [script],
    cwd: tmpDir,
    initTimeoutMs: 5_000
  });
  const t0 = Date.now();
  try {
    await assert.rejects(
      () => client.prompt({ text: 'review', cwd: tmpDir, timeoutMs: 20_000 }),
      /quota\/429 fail-fast.*RESOURCE_EXHAUSTED/i
    );
    assert.ok(Date.now() - t0 < 3_000, `expected fail-fast < 3s, took ${Date.now() - t0}ms`);
  } finally {
    client.close();
  }

  // Retrying stderr with long trailing stack trace (>300 chars) must still fail fast and short-circuit runBackendChain
  const longScript = path.join(tmpDir, 'stderr-429-long.mjs');
  const padding = 'x'.repeat(420);
  fs.writeFileSync(longScript, [
    'import readline from "node:readline";',
    'const rl = readline.createInterface({ input: process.stdin });',
    'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'rl.on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });',
    '  } else if (msg.method === "session/new") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-429-long" } });',
    '  } else if (msg.method === "session/prompt") {',
    `    setTimeout(() => { process.stderr.write("RESOURCE_EXHAUSTED (code 429): quota exceeded, retrying in 5s ${padding}\\n"); }, 50);`,
    '  }',
    '});'
  ].join('\n'), 'utf8');
  const longClient = new AcpStdioClient({
    agent: 'antigravity',
    command: process.execPath,
    args: [longScript],
    cwd: tmpDir,
    initTimeoutMs: 5_000
  });
  let orcaCalled = false;
  try {
    const chainRes = await runBackendChain({
      config: { backends: ['acp', 'orca'], allowUnenforcedOrca: true },
      targetAgent: 'antigravity',
      isCrossAgent: false,
      model: 'claude-opus-5-5-high',
      cwd: tmpDir,
      prompt: 'review',
      timeoutMs: 10_000,
      acpRunner: async () => {
        try {
          await longClient.prompt({ text: 'review', cwd: tmpDir, timeoutMs: 10_000 });
          return { ok: true, backend: 'acp', text: 'OK' };
        } catch (err) {
          return { ok: false, backend: 'acp', fallbackReason: err.message };
        }
      },
      orcaRunner: async () => {
        orcaCalled = true;
        return { ok: true, backend: 'orca', text: 'OK' };
      }
    });
    assert.equal(chainRes.handled, false);
    assert.equal(chainRes.rateLimited, true);
    assert.equal(orcaCalled, false, 'runBackendChain must short-circuit without calling orcaRunner');
    assert.match(chainRes.rateLimitReason, /RESOURCE_EXHAUSTED/i);
  } finally {
    longClient.close();
  }
});

test('isWritePermissionRequest allows explicit call_mcp_tool read-only calls with kind=execute and blocks write/delete/fromTitle bypasses', () => {
  const mcpPolicy = { mode: 'readonly', allowServers: [], denyServers: ['cloakbrowser', 'agy-powertools_external'] };

  // Allowed explicit read-only MCP calls even when agy acp tags kind="execute"
  assert.equal(isWritePermissionRequest({ toolCall: { name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool proc_search', rawInput: { ServerName: 'process-tool', ToolName: 'proc_search' } } }, mcpPolicy), false);
  assert.equal(isWritePermissionRequest({ toolCall: { name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool memorix_search', rawInput: { ServerName: 'memorix', ToolName: 'memorix_search' } } }, mcpPolicy), false);

  // Blocked write/denied MCP calls and non-MCP execute calls
  assert.equal(isWritePermissionRequest({ toolCall: { name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'memorix', ToolName: 'memorix_store' } } }, mcpPolicy), true);
  assert.equal(isWritePermissionRequest({ toolCall: { name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'cloakbrowser', ToolName: 'get_text' } } }, mcpPolicy), true);
  assert.equal(isWritePermissionRequest({ toolCall: { name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'ls' } } }, mcpPolicy), true);

  // Blocked mutating kinds even with MCP-like names or keepAllServers=true
  assert.equal(isWritePermissionRequest({ toolCall: { name: 'cache:status', kind: 'delete' } }, mcpPolicy), true);
  assert.equal(isWritePermissionRequest({ toolCall: { name: 'list_resources', kind: 'edit' } }, { ...mcpPolicy, keepAllServers: true }), true);

  // Blocked free-text title with kind="execute" matching VALID_COLON_MCP_RE
  assert.equal(isWritePermissionRequest({ toolCall: { title: 'git:diff && rm -rf /', kind: 'execute' } }, mcpPolicy), true);
});
