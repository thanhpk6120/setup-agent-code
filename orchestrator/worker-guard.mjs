#!/usr/bin/env node
// Fail-closed PreToolUse guard for isolated Orchestrator worker sessions.
import readline from 'node:readline';
import { loadConfig } from './config.mjs';
import { evaluateToolAccess } from './permission-policy.mjs';

const TOOL_MAP = {
  read: { tool: 'read', kind: 'read' },
  read_file: { tool: 'read', kind: 'read' },
  glob: { tool: 'glob', kind: 'search' },
  grep: { tool: 'grep', kind: 'search' },
  ls: { tool: 'ls', kind: 'search' },
  edit: { tool: 'edit', kind: 'edit' },
  write: { tool: 'write', kind: 'edit' },
  multiedit: { tool: 'multiedit', kind: 'edit' },
  notebookedit: { tool: 'notebookedit', kind: 'edit' },
  bash: { tool: 'bash', kind: 'execute' },
  powershell: { tool: 'powershell', kind: 'execute' },
  webfetch: { tool: 'webfetch', kind: 'fetch' },
  websearch: { tool: 'websearch', kind: 'fetch' },
  todowrite: { tool: 'todowrite', kind: 'think' }
};

function deny(reason) {
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `[Orchestrator worker guard] ${reason}`
    }
  })}\n`);
}

function evaluateHook(payload) {
  const workspaceRoot = process.env.ORCHESTRATOR_WORKSPACE_ROOT || '';
  if (!workspaceRoot) return { allow: false, reason: 'ORCHESTRATOR_WORKSPACE_ROOT is not set' };
  const profile = process.env.ORCHESTRATOR_PERMISSION_PROFILE || 'workspace-write';
  let config;
  try { config = loadConfig().config; } catch (err) { return { allow: false, reason: `config load failed: ${err?.message || err}` }; }
  const rawName = String(payload?.tool_name || payload?.toolName || '').trim().toLowerCase();
  const mapped = TOOL_MAP[rawName];
  if (!mapped) return { allow: false, reason: `unrecognized tool denied (fail-closed): ${rawName || 'unknown'}` };
  const rawInput = payload?.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  return evaluateToolAccess({ name: mapped.tool, kind: mapped.kind, rawInput, title: rawName }, { workspaceRoot, permissionProfile: profile, config });
}

let handled = false;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let raw = '';
rl.on('line', (line) => { raw += `${line}\n`; });
rl.on('close', () => {
  if (handled) return;
  handled = true;
  try {
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const decision = evaluateHook(payload);
    if (decision.allow) {
      process.stdout.write('{}\n');
    } else {
      deny(decision.reason || 'denied');
    }
  } catch (err) {
    deny(`guard error: ${err?.message || err}`);
  }
});
