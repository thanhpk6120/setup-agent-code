#!/usr/bin/env node
// End-to-end check with real Claude Code as host and the Orchestrator MCP server + Claude ACP worker.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-e2e-'));
const workspace = path.join(tmpRoot, 'workspace');
const claudeDir = path.join(tmpRoot, 'claude-config');
const claudeJson = path.join(tmpRoot, 'claude.json');
const cache = path.join(tmpRoot, 'cache');
fs.mkdirSync(workspace, { recursive: true });
fs.mkdirSync(cache, { recursive: true });
process.env.ORCHESTRATOR_CACHE_DIR = cache;
process.env.ORCHESTRATOR_CONFIG = path.join(ROOT, 'orchestrator', 'orchestrator.json');

const { daemonRequest } = await import('../orchestrator/daemon-client.mjs');
const U = await import('../core/lib/util.mjs');

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env || process.env, stdio: [opts.input ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    if (opts.input && child.stdin) {
      child.stdin.write(opts.input);
      child.stdin.end();
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, opts.timeoutMs || 180_000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: `${stderr}\n${err?.message || err}` }); });
  });
}

let ok = false;
try {
  const install = await run(process.execPath, [
    path.join(ROOT, 'scripts', 'orchestrator-install-claude.mjs'),
    '--claude-dir', claudeDir,
    '--claude-json', claudeJson
  ], { cwd: ROOT });
  console.log('install exit', install.code);
  if (install.code !== 0) throw new Error(`install failed: ${install.stdout}\n${install.stderr}`);
  const installed = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
  const entry = installed.mcpServers?.orchestrator;
  if (!entry) throw new Error('orchestrator MCP entry not installed');
  const mcpConfigPath = path.join(tmpRoot, 'mcp-config.json');
  fs.writeFileSync(mcpConfigPath, `${JSON.stringify({ mcpServers: { orchestrator: entry } }, null, 2)}\n`, 'utf8');
  // Deliberately do NOT copy agent definitions into the workspace .claude/agents:
  // the worker must resolve them from the installed/isolated Claude config.
  const skill = fs.readFileSync(path.join(claudeDir, 'skills', 'orchestrate', 'SKILL.md'), 'utf8');
  const prompt = [
    'Use the orchestrator MCP tools to delegate this task to an isolated ACP worker (role implement):',
    'Create file host-e2e.txt in the current workspace with exact content "claude-host-orchestrator-ok" using the Write tool.',
    'Call orchestrate_dispatch, then poll orchestrate_wait until the job is terminal, then report the result briefly.',
    'Do not create the file yourself; the worker must create it.'
  ].join(' ');
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeDir, ORCHESTRATOR_CACHE_DIR: cache, REVIEW_GATE_SKIP: '1' };
  delete env.ORCHESTRATOR_HOST_SESSION_TOKEN;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_SESSION_ID;
  const res = await run('claude', [
    '-p', prompt,
    '--mcp-config', mcpConfigPath,
    '--strict-mcp-config',
    '--append-system-prompt', skill,
    '--allowedTools', 'mcp__orchestrator__orchestrate_dispatch,mcp__orchestrator__orchestrate_wait,mcp__orchestrator__orchestrate_status,mcp__orchestrator__orchestrate_health',
    '--output-format', 'json'
  ], { cwd: workspace, env, timeoutMs: 180_000 });
  console.log('claude exit', res.code);
  console.log('claude stdout:', res.stdout.slice(0, 4000));
  if (res.stderr.trim()) console.log('claude stderr:', res.stderr.slice(0, 2000));
  let hostSessionId = '';
  try { hostSessionId = JSON.parse(res.stdout.trim().split(/\r?\n/).pop())?.session_id || ''; } catch { /* ignore */ }
  const outFile = path.join(workspace, 'host-e2e.txt');
  const content = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : null;
  console.log('file:', JSON.stringify(content));
  // Exercise the installed Review Gate Stop hook against the delegated-edit marker.
  const markers = await import('../templates/hooks/common/review-gate-delegated.mjs');
  const pending = markers.findPendingMarkers(workspace, { hostSessionToken: hostSessionId });
  console.log('markers before hook:', pending.map((m) => ({ hostSessionToken: m.hostSessionToken, changedFiles: m.changedFiles, deletedFiles: m.deletedFiles })));
  const transcript = path.join(workspace, 'e2e-transcript.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'create host-e2e.txt' } })}\n`, 'utf8');
  const hookEnv = { ...process.env, CLAUDE_CONFIG_DIR: claudeDir, ORCHESTRATOR_CACHE_DIR: cache };
  delete hookEnv.REVIEW_GATE_SKIP;
  const hookRes = await run(process.execPath, [path.join(claudeDir, 'hooks', 'review-gate.mjs')], {
    cwd: workspace,
    env: hookEnv,
    input: JSON.stringify({ cwd: workspace, transcript_path: transcript, session_id: hostSessionId, stop_hook_active: false }),
    timeoutMs: 30_000
  });
  console.log('hook exit', hookRes.code, 'hook stdout:', hookRes.stdout.slice(0, 800));
  if (hookRes.stderr.trim()) console.log('hook stderr:', hookRes.stderr.slice(0, 800));
  const hookOut = (() => { try { return JSON.parse(hookRes.stdout.trim()); } catch { return {}; } })();
  const afterHook = markers.readMarkers(workspace).find((m) => (m.reviewRequestedAt));
  console.log('marker reviewRequestedAt:', Boolean(afterHook?.reviewRequestedAt));
  let health = null;
  try { health = await daemonRequest('/health', null, { method: 'GET' }); } catch (err) { health = { error: err?.message || String(err) }; }
  console.log('daemon health:', JSON.stringify({ ok: health?.ok, jobs: health?.jobs, sessions: health?.sessions?.length }));
  const workerSettingsPath = path.join(cache, 'worker-claude-config', 'settings.json');
  const workerSettings = fs.existsSync(workerSettingsPath) ? JSON.parse(fs.readFileSync(workerSettingsPath, 'utf8')) : null;
  const workerAgentFile = path.join(cache, 'worker-claude-config', 'agents', 'orchestrator-worker.md');
  const isolationOk = Boolean(workerSettings?.permissions?.deny?.includes('Read(**/.env)'))
    && fs.existsSync(workerAgentFile)
    && !fs.existsSync(path.join(workspace, '.claude', 'agents', 'orchestrator-worker.md'));
  console.log('worker isolation:', JSON.stringify({ isolationOk, denyRules: workerSettings?.permissions?.deny?.length || 0 }));
  ok = res.code === 0 && String(content || '').trim() === 'claude-host-orchestrator-ok' && hookOut.decision === 'block' && Boolean(afterHook?.reviewRequestedAt) && isolationOk;
  process.exitCode = ok ? 0 : 1;
} catch (err) {
  console.error('e2e failed:', err?.stack || String(err));
  process.exitCode = 1;
} finally {
  try { await daemonRequest('/shutdown', {}); } catch { /* ignore */ }
  try { U.trash(tmpRoot); } catch { /* ignore */ }
}
