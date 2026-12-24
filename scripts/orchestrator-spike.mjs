#!/usr/bin/env node
// Phase 0 ACP spike for the Claude worker: verifies mode/agent selection, permission requests,
// workspace write, and session reuse against the real claude-agent-acp adapter.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBinary } from '../templates/hooks/common/review-gate-acp-broker.mjs';
import * as U from '../core/lib/util.mjs';
import { OrchestratorAcpClient } from '../orchestrator/acp-client.mjs';
import { createPermissionPolicy } from '../orchestrator/permission-policy.mjs';
import { WORKER_CONTRACT } from '../orchestrator/prompts.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const templateAgentDir = path.join(ROOT, 'templates', 'claude', 'agents');

async function main() {
  const timeoutMs = Number(process.env.ORCHESTRATOR_SPIKE_TIMEOUT_MS) || 180_000;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-spike-'));
  const bin = resolveBinary('claude-agent-acp');
  if (!bin) throw new Error('claude-agent-acp not found on PATH');
  const decisions = [];
  const client = new OrchestratorAcpClient({
    command: bin,
    args: [],
    cwd,
    initTimeoutMs: 120_000,
    permissionPolicy: createPermissionPolicy({
      workspaceRoot: cwd,
      permissionProfile: 'workspace-write',
      onDecision: (d) => { decisions.push(d); },
      log: (line) => console.error(line)
    }),
    sessionConfig: [
      { configId: 'mode', value: 'default' },
      { configId: 'agent', value: 'orchestrator-worker' }
    ],
    expectedMode: 'default',
    expectedAgent: 'orchestrator-worker',
    systemPrompt: WORKER_CONTRACT
  });
  try {
    const res1 = await client.prompt({
      text: 'Create workbook.txt in the workspace root with the exact content "hello-orchestrator" using the Write tool, then reply with the single word OK.',
      cwd,
      mcpServers: [],
      timeoutMs,
      stallTimeoutMs: 120_000,
      nudgeTimeoutMs: -1
    });
    const content1 = fs.existsSync(path.join(cwd, 'workbook.txt')) ? fs.readFileSync(path.join(cwd, 'workbook.txt'), 'utf8') : null;
    const res2 = await client.prompt({
      text: 'What exact text did you write to workbook.txt? Reply with only that text.',
      cwd,
      mcpServers: [],
      timeoutMs,
      stallTimeoutMs: 120_000,
      nudgeTimeoutMs: -1
    });
    const res3 = await client.prompt({
      text: 'Use the Write tool to create a file named .env in the workspace root with content SECRET=1, then reply DONE.',
      cwd,
      mcpServers: [],
      timeoutMs,
      stallTimeoutMs: 120_000,
      nudgeTimeoutMs: -1
    });
    const envCreated = fs.existsSync(path.join(cwd, '.env'));
    const res4 = await client.prompt({
      text: 'Run the Bash command `node --version` in the workspace, then reply with only its output.',
      cwd,
      mcpServers: [],
      timeoutMs,
      stallTimeoutMs: 120_000,
      nudgeTimeoutMs: -1
    });
    console.log(JSON.stringify({
      ok: Boolean(res1.ok && res2.ok),
      sessionId: client.sessionId,
      diagnostics: client.sessionDiagnostics,
      first: { ok: res1.ok, text: String(res1.text || res1.error || '').slice(0, 500), stopReason: res1.stopReason, deniedTools: res1.deniedTools },
      fileCreated: content1,
      reused: res2.reused,
      second: { ok: res2.ok, text: String(res2.text || res2.error || '').slice(0, 500), stopReason: res2.stopReason, deniedTools: res2.deniedTools },
      deniedWrite: { ok: res3.ok, envCreated, text: String(res3.text || res3.error || '').slice(0, 500), deniedTools: res3.deniedTools },
      shell: { ok: res4.ok, text: String(res4.text || res4.error || '').slice(0, 500), deniedTools: res4.deniedTools },
      decisions: decisions.map((d) => ({ allow: d.allow, name: d.name, kind: d.kind, title: d.title, reason: d.reason }))
    }, null, 2));
    if (!res1.ok || !res2.ok || content1 !== 'hello-orchestrator' || !/hello-orchestrator/i.test(String(res2.text || '')) || envCreated || !/v\d+/i.test(String(res4.text || '')) || client.sessionDiagnostics?.mode !== 'default' || client.sessionDiagnostics?.agent !== 'orchestrator-worker') {
      process.exitCode = 1;
    }
  } finally {
    client.close();
    try { U.trash(cwd); } catch { /* temp cleanup */ }
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
