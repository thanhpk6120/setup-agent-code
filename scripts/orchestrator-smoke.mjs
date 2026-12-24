#!/usr/bin/env node
// Smoke test: daemon + MCP-facing HTTP API + real Claude ACP worker (requires claude-agent-acp).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-smoke-'));
const workspace = path.join(tmpRoot, 'workspace');
const cache = path.join(tmpRoot, 'cache');
fs.mkdirSync(workspace, { recursive: true });
fs.mkdirSync(cache, { recursive: true });
process.env.ORCHESTRATOR_CACHE_DIR = cache;
process.env.ORCHESTRATOR_CONFIG = path.join(ROOT, 'orchestrator', 'orchestrator.json');

const { daemonRequest } = await import('../orchestrator/daemon-client.mjs');
const U = await import('../core/lib/util.mjs');

try {
  const dispatch = await daemonRequest('/dispatch', {
    task: 'Create file smoke-note.txt in the workspace root with exact content "orchestrator-smoke-ok" using the Write tool. Then reply with OK.',
    role: 'implement',
    cwd: workspace,
    hostSessionToken: 'smoke-host'
  });
  console.log('dispatch:', JSON.stringify(dispatch));
  let status = null;
  for (let i = 0; i < 40; i++) {
    status = await daemonRequest('/wait', { taskId: dispatch.taskId, waitMs: 5000, hostSessionToken: 'smoke-host' });
    if (['done', 'failed', 'cancelled', 'stalled', 'interrupted', 'expired'].includes(status.state)) break;
  }
  const file = path.join(workspace, 'smoke-note.txt');
  const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const health = await daemonRequest('/health', null, { method: 'GET' });
  console.log('status:', JSON.stringify({ state: status?.state, result: status?.result, error: status?.error, changedFiles: status?.changedFiles, permissionDecisions: status?.permissionDecisions }));
  console.log('file:', JSON.stringify(content));
  console.log('health:', JSON.stringify({ ok: health.ok, agents: Object.keys(health.agents || {}) }));
  const ok = status?.state === 'done' && content === 'orchestrator-smoke-ok';
  process.exitCode = ok ? 0 : 1;
} catch (err) {
  console.error('smoke failed:', err?.stack || String(err));
  process.exitCode = 1;
} finally {
  try { await daemonRequest('/shutdown', {}); } catch { /* ignore */ }
  try { U.trash(tmpRoot); } catch { /* ignore */ }
}
