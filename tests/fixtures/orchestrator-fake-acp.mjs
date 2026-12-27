#!/usr/bin/env node
// Minimal fake ACP worker used by offline orchestrator tests.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';

const workspace = process.env.FAKE_ACP_WORKSPACE || process.cwd();
const logPath = process.env.FAKE_ACP_LOG || '';
let nextSession = 1;
let nextServerReq = 1000;
const pendingPerm = new Map();
const sessions = new Map();
const sessionConfig = new Map();
let activeSlow = null;
let warmFailedOnce = false;

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}
function log(data) {
  if (!logPath) return;
  try { fs.appendFileSync(logPath, `${JSON.stringify({ at: Date.now(), ...data })}\n`); } catch { /* ignore */ }
}
function readPermission(id, pathValue, title, kind) {
  return new Promise((resolve) => {
    pendingPerm.set(id, resolve);
    send({
      jsonrpc: '2.0', id, method: 'session/request_permission',
      params: {
        sessionId: [...sessions.keys()][0] || 'fake',
        toolCall: { toolCallId: `tc-${id}`, title, kind, rawInput: { file_path: pathValue } },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
        ]
      }
    });
  });
}

async function handlePrompt(msg) {
  const sessionId = msg.params?.sessionId;
  const text = String(msg.params?.prompt?.[0]?.text || '');
  const count = (sessions.get(sessionId) || 0) + 1;
  sessions.set(sessionId, count);
  log({ type: 'prompt', sessionId, text: text.slice(0, 8000), count });
  if (process.env.FAKE_ACP_FAIL === 'spawn') {
    process.stderr.write('claude is not installed\n');
    process.exit(1);
    return;
  }
  if (text.includes('Warm-up check') && process.env.FAKE_ACP_WARM_FAIL_ONCE === '1' && !warmFailedOnce) {
    warmFailedOnce = true;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'warm response truncated' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'max_tokens' } });
    return;
  }
  if (process.env.FAKE_ACP_FAIL === 'quota' || text.includes('FAIL_QUOTA')) {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text.includes('FAIL_AFTER_WRITE') ? 'partial work done before quota failure' : 'HTTP 429 Too Many Requests: quota exceeded' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (text.includes('FAIL_AFTER_WRITE') && process.env.FAKE_ACP_FAIL_AFTER_WRITE === '1') {
    fs.writeFileSync(path.join(workspace, 'handoff-marker.txt'), 'partial from failed attempt', 'utf8');
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HTTP 429 Too Many Requests: quota exceeded after partial write' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (text.includes('SPAWN_FAIL_STACK')) {
    process.stderr.write('Error at foo (src/a.js:401:5)\n see auth-service/rate-limit.ts:429\n');
    process.exit(1);
    return;
  }
  if (text.includes('SPAWN_FAIL')) {
    process.stderr.write('claude is not installed\n');
    process.exit(1);
    return;
  }
  if (text.includes('RPC_ERROR')) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'RPC method not found' } });
    return;
  }
  if (text.includes('EMPTY_OUTPUT')) {
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (text.includes('STOP_REASON_MAX_TOKENS')) {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'please login with 401 credentials, then retry quota 429' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'max_tokens' } });
    return;
  }
  if (text.includes('DELAY_OK')) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DELAY_OK_DONE' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (text.includes('SLOW_TASK')) {
    const slowMs = text.includes('SLOW_TASK_SHORT') ? 3000 : 8000;
    activeSlow = { sessionId, msg };
    await new Promise((resolve) => setTimeout(resolve, slowMs));
    if (activeSlow?.msg === msg) {
      activeSlow = null;
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'SLOW_DONE' } } } });
    }
    return;
  }
  if (text.includes('GIT_RENAME:')) {
    const rename = text.match(/GIT_RENAME:([^\n]+)\nTO:([^\n]+)/);
    if (rename) {
      try { execFileSync('git', ['mv', rename[1].trim(), rename[2].trim()], { cwd: workspace, stdio: 'ignore' }); } catch { /* ignore */ }
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RENAMED' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (text.includes('DELETE_PATH:')) {
    const target = text.match(/DELETE_PATH:([^\n]+)/)?.[1]?.trim() || '';
    if (target) {
      try {
        const full = path.resolve(workspace, target);
        fs.renameSync(full, path.join(path.dirname(workspace), `.deleted-${Date.now()}-${path.basename(full)}`));
      } catch { /* absent */ }
    }
    log({ type: 'delete', target });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `DELETED ${target}` } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  const writeMatch = text.match(/WRITE_PATH:([^\n]+?)\nCONTENT:([\s\S]*?)(?:\n|$)/);
  if (writeMatch) {
    const target = writeMatch[1].trim();
    const content = writeMatch[2];
    const permId = nextServerReq++;
    const response = await readPermission(permId, target, `Write ${target}`, 'edit');
    const selected = response?.result?.outcome?.optionId || '';
    if (selected.startsWith('allow')) {
      const full = path.resolve(workspace, target);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
      log({ type: 'write', target, allowed: true });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `WROTE ${target}` } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    } else {
      log({ type: 'write', target, allowed: false });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `DENIED ${target}` } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
    return;
  }
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `FAKE_OK session=${sessionId} round=${count}` } } } });
  send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.id !== undefined && msg.id !== null && !msg.method) {
    const fn = pendingPerm.get(msg.id);
    if (fn) { pendingPerm.delete(msg.id); fn(msg); }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    const sessionId = `fake-session-${nextSession++}`;
    const configAgent = (msg.params?.configOptions || []).find((o) => o.configId === 'agent')?.value || 'default';
    const configMode = (msg.params?.configOptions || []).find((o) => o.configId === 'mode')?.value || 'default';
    sessions.set(sessionId, 0);
    sessionConfig.set(sessionId, { agent: configAgent, mode: configMode });
    log({ type: 'session_new', sessionId, agent: configAgent, mode: configMode, envLeak: process.env.TEST_SECRET_LEAK || null, readonlyEnv: process.env.REVIEW_GATE_READONLY || null });
    send({
      jsonrpc: '2.0', id: msg.id,
      result: {
        sessionId,
        modes: { currentModeId: configMode, availableModes: [{ id: 'default' }, { id: 'plan' }, { id: 'acceptEdits' }] },
        configOptions: [{ id: 'agent', currentValue: configAgent }, { id: 'mode', currentValue: configMode }]
      }
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    const sessionId = msg.params?.sessionId;
    const cfg = sessionConfig.get(sessionId) || { agent: 'default', mode: 'default' };
    if (msg.params?.configId === 'agent' || msg.params?.configId === 'mode') cfg[msg.params.configId] = msg.params.value;
    sessionConfig.set(sessionId, cfg);
    send({
      jsonrpc: '2.0', id: msg.id,
      result: {
        modes: { currentModeId: cfg.mode, availableModes: [{ id: 'default' }, { id: 'plan' }, { id: 'acceptEdits' }] },
        configOptions: [{ id: 'agent', currentValue: cfg.agent }, { id: 'mode', currentValue: cfg.mode }]
      }
    });
    return;
  }
  if (msg.method === 'session/set_mode') {
    const sessionId = msg.params?.sessionId;
    const cfg = sessionConfig.get(sessionId) || { agent: 'default', mode: 'default' };
    cfg.mode = msg.params?.modeId || msg.params?.mode || cfg.mode;
    sessionConfig.set(sessionId, cfg);
    send({
      jsonrpc: '2.0', id: msg.id,
      result: { currentModeId: cfg.mode, modes: { currentModeId: cfg.mode, availableModes: [{ id: 'default' }, { id: 'plan' }, { id: 'acceptEdits' }] } }
    });
    return;
  }
  if (msg.method === 'session/set_model') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    void handlePrompt(msg);
    return;
  }
  if (msg.method === 'session/cancel') {
    if (activeSlow) {
      const { msg: slowMsg } = activeSlow;
      activeSlow = null;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: slowMsg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CANCELLED' } } } });
      send({ jsonrpc: '2.0', id: slowMsg.id, result: { stopReason: 'cancelled' } });
    }
    return;
  }
});
