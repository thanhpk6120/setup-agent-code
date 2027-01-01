import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as U from '../core/lib/util.mjs';
import { createPermissionPolicy } from '../orchestrator/permission-policy.mjs';
import { canonicalSessionKey, canonicalWorkspaceRoot, getRoleCandidates, getRoles, loadConfig, resolveAgentKey, resolveAgentMode, resolveRoleRuntime, resolveRoleWorker, sha256 } from '../orchestrator/config.mjs';
import { buildHandoff, buildWorkerPrompt } from '../orchestrator/prompts.mjs';
import * as markers from '../templates/hooks/common/review-gate-delegated.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orch-test-')));
const FAKE_ACP = path.join(ROOT, 'tests', 'fixtures', 'orchestrator-fake-acp.mjs');

after(() => {
  if (fs.existsSync(TMP_ROOT)) U.trash(TMP_ROOT);
});

function tempDir(name) {
  const dir = path.join(TMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function permMsg({ tool, kind = 'edit', input = {}, title = '' }) {
  return {
    id: 1,
    method: 'session/request_permission',
    params: {
      toolCall: {
        toolCallId: 'tc1',
        title: title || `${tool} file`,
        kind,
        rawInput: input,
        _meta: { claudeCode: { toolName: tool } }
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
      ]
    }
  };
}

test('permission policy allows workspace writes and denies sensitive paths/shell/readonly', async () => {
  const workspace = tempDir('policy-workspace');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(workspace, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'a.txt'), 'x', 'utf8');
  fs.writeFileSync(path.join(workspace, '.env'), 'SECRET=1', 'utf8');
  fs.writeFileSync(path.join(workspace, '.claude', 'settings.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(workspace, '.ssh', 'config'), 'Host x', 'utf8');
  const policy = createPermissionPolicy({ workspaceRoot: workspace, permissionProfile: 'workspace-write' });
  assert.equal((await policy(permMsg({ tool: 'write', input: { file_path: 'src/a.txt' } }))).allow, true);
  assert.equal((await policy(permMsg({ tool: 'write', input: { file_path: '.env' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'edit', input: { file_path: '../outside.txt' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'write', input: { file_path: 'keys/id_rsa' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'write', input: { file_path: '.git/config' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'write', input: { file_path: '.claude/settings.json' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'write', input: { file_path: '.mcp.json' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'write', input: { file_path: 'secrets/a.txt' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'read', kind: 'read', input: { file_path: 'src/a.txt' } }))).allow, true);
  assert.equal((await policy(permMsg({ tool: 'read', kind: 'read', input: { file_path: '.env' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'read', kind: 'read', input: { file_path: '../outside.txt' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'read', kind: 'read', input: {} }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'grep', kind: 'search', input: { path: 'src', pattern: 'x' } }))).allow, true);
  assert.equal((await policy(permMsg({ tool: 'grep', kind: 'search', input: { path: '.claude', pattern: 'x' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'grep', kind: 'search', input: { path: '.ssh', pattern: 'x' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'grep', kind: 'search', input: { pattern: 'x' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'grep', kind: 'search', input: { path: '.', pattern: 'x' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'glob', kind: 'search', input: { pattern: '../**' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'glob', kind: 'search', input: { path: 'src', pattern: '**/.env' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'rm -rf .' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: ['rm', '-rf', '.'] } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'echo x > out.txt' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node --version 1>out.txt' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node --version 2>err.txt' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node --version 2>&1' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node $(printf x)' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node $env:USERPROFILE/x.js' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git commit -m x' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git show HEAD:.env' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git show HEAD:.claude/settings.json' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git show --stat HEAD:secrets.json' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git show --oneline HEAD:secrets.txt' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git show --no-patch HEAD:secrets.json' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git show HEAD:config/.env' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git diff --no-index .env empty' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git diff --output=.git/config' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git diff' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git log -p' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git show HEAD' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'curl http://example.com' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node -e"require(\'fs\').unlinkSync(\'x\')"' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node --no-warnings -e "console.log(1)"' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'python -c"print(1)"' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node src/../../outside.js' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node /root/x.js' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node \\Windows\\x.js' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node "-e" "console.log(1)"' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node \\/tmp/evil.js' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git show --stat "-p" HEAD' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node ~/evil.js' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node {~,}/evil.js' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node {/,}tmp/evil.js' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node //tmp/evil.js' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git log -L1,2:src/app.js --stat' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node C:relative.js' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node --env-file=.env script.js' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git diff --stat -p' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git diff --name-only --patch' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git show --stat -p HEAD' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'npx cowsay' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'npm exec ls' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'yarn dlx cowsay' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node --version' } }))).allow, true);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git status --short' } }))).allow, true);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git diff --stat' } }))).allow, true);
  assert.equal((await policy(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'git show --stat HEAD' } }))).allow, true);
  if (process.platform === 'win32') {
    assert.equal((await policy(permMsg({ tool: 'read', kind: 'read', input: { file_path: '.env::$DATA' } }))).allow, false);
    assert.equal((await policy(permMsg({ tool: 'write', input: { file_path: '.mcp.json::$DATA' } }))).allow, false);
  }
  assert.equal((await policy(permMsg({ tool: 'mystery_tool', kind: 'read', input: { file_path: 'src/a.txt' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'unknown', kind: 'execute', input: {} }))).allow, false);
  try {
    fs.symlinkSync(path.join(workspace, '.env'), path.join(workspace, 'innocent.txt'));
    assert.equal((await policy(permMsg({ tool: 'write', input: { file_path: 'innocent.txt' } }))).allow, false);
  } catch { /* symlink may require privileges on Windows */ }
  try {
    const outsideDir = tempDir('policy-outside');
    const outsideFile = path.join(outsideDir, 'escaped.txt');
    const dangling = path.join(workspace, 'dangling-link.txt');
    fs.symlinkSync(outsideFile, dangling);
    assert.equal((await policy(permMsg({ tool: 'write', input: { file_path: 'dangling-link.txt' } }))).allow, false);
    assert.equal((await policy(permMsg({ tool: 'read', kind: 'read', input: { file_path: 'dangling-link.txt' } }))).allow, false);
  } catch { /* symlink may require privileges on Windows */ }
  const readonly = createPermissionPolicy({ workspaceRoot: workspace, permissionProfile: 'readonly' });
  assert.equal((await readonly(permMsg({ tool: 'write', input: { file_path: 'a.txt' } }))).allow, false);
  assert.equal((await readonly(permMsg({ tool: 'bash', kind: 'execute', input: { command: 'node --version' } }))).allow, false);
  assert.equal((await readonly(permMsg({ tool: 'read', kind: 'read', input: { file_path: 'src/a.txt' } }))).allow, true);
});

test('permission policy handles OMP ACP permission payloads without tool names', async () => {
  const workspace = tempDir('policy-omp-workspace');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'a.txt'), 'x', 'utf8');
  fs.writeFileSync(path.join(workspace, '.env'), 'SECRET=1', 'utf8');
  const policy = createPermissionPolicy({ workspaceRoot: workspace, permissionProfile: 'workspace-write' });
  const ompWrite = (target, content = 'x') => ({
    method: 'session/request_permission',
    params: { toolCall: { toolCallId: 'tc-omp-write', status: 'pending', rawInput: { path: target, content } } }
  });
  const ompEdit = (target) => ({
    method: 'session/request_permission',
    params: { toolCall: { toolCallId: 'tc-omp-edit', status: 'pending', rawInput: { input: '@@:open src/a.txt' }, locations: [{ path: target }] } }
  });
  const ompShell = (command) => ({
    method: 'session/request_permission',
    params: { toolCall: { toolCallId: 'tc-omp-bash', status: 'pending', title: command, kind: 'execute', rawInput: { command } } }
  });
  const ompRead = (target) => ({
    method: 'session/request_permission',
    params: { toolCall: { toolCallId: 'tc-omp-read', status: 'pending', kind: 'read', rawInput: { path: target } } }
  });
  assert.equal((await policy(ompRead(path.join(workspace, 'src', 'a.txt')))).allow, true);
  assert.equal((await policy(ompRead(path.join(workspace, '.env')))).allow, false);
  assert.equal((await policy(ompRead(path.join(workspace, '..', 'outside.txt')))).allow, false);
  assert.equal((await policy(ompWrite(path.join(workspace, 'src', 'omp.txt')))).allow, true);
  assert.equal((await policy(ompWrite(path.join(workspace, '.env')))).allow, false);
  assert.equal((await policy(ompWrite(path.join(workspace, '..', 'outside.txt')))).allow, false);
  assert.equal((await policy(ompEdit(path.join(workspace, 'src', 'a.txt')))).allow, true);
  assert.equal((await policy(ompEdit(path.join(workspace, '.env')))).allow, false);
  assert.equal((await policy(ompShell('node --version'))).allow, true);
  assert.equal((await policy(ompShell('rm -rf .'))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'write_file', kind: 'edit', input: { path: 'src/a.txt' } }))).allow, true);
  assert.equal((await policy(permMsg({ tool: 'write_file', kind: 'edit', input: { path: '.env' } }))).allow, false);
  assert.equal((await policy(permMsg({ tool: 'run_command', kind: 'execute', input: { command: 'node --version' } }))).allow, true);
  assert.equal((await policy(permMsg({ tool: 'run_command', kind: 'execute', input: { command: 'rm -rf .' } }))).allow, false);

  const base = { version: 1, agents: { antigravity: { enabled: true } } };
  assert.equal(resolveAgentKey(base, 'agy'), 'antigravity');
  assert.equal(resolveAgentKey(base, 'antigravity'), 'antigravity');
  assert.equal(resolveAgentKey(base, 'missing'), 'missing');
  const aliasConfig = { version: 1, agents: { 'codex-cli': { enabled: true, mode: 'workspace-write' }, 'claude-code': { enabled: true }, 'antigravity-cli': { enabled: true } } };
  assert.equal(resolveAgentKey(aliasConfig, 'codex'), 'codex-cli');
  assert.equal(resolveAgentKey(aliasConfig, 'codex-cli'), 'codex-cli');
  assert.equal(resolveAgentKey(aliasConfig, 'claude'), 'claude-code');
  assert.equal(resolveAgentKey(aliasConfig, 'agy'), 'antigravity-cli');
  assert.equal(resolveAgentMode('codex-cli', aliasConfig.agents['codex-cli']), 'workspace-write');
  const aliasCodexResearch = resolveRoleRuntime({ agent: 'codex-cli', agentCfg: aliasConfig.agents['codex-cli'], workerAgent: 'orchestrator-researcher', permissionProfile: 'readonly' });
  assert.equal(aliasCodexResearch.mode, 'read-only');
  assert.equal(JSON.parse(aliasCodexResearch.env.CODEX_CONFIG).sandbox_mode, 'read-only');
});

test('permission policy handles Antigravity PascalCase payloads', async () => {
  const workspace = tempDir('policy-agy-workspace');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'a.txt'), 'x', 'utf8');
  fs.writeFileSync(path.join(workspace, '.env'), 'SECRET=1', 'utf8');
  const policy = createPermissionPolicy({ workspaceRoot: workspace, permissionProfile: 'workspace-write' });
  const agyMsg = (tool, kind, rawInput, title = '') => ({
    method: 'session/request_permission',
    params: { toolCall: { toolCallId: 'tc-agy', ...(tool ? { name: tool } : {}), title, kind, rawInput } }
  });
  assert.equal((await policy(agyMsg('read_file', 'read', { AbsolutePath: path.join(workspace, 'src', 'a.txt') }))).allow, true);
  assert.equal((await policy(agyMsg('read_file', 'read', { AbsolutePath: path.join(workspace, '.env') }))).allow, false);
  assert.equal((await policy(agyMsg('write_file', 'edit', { Path: path.join(workspace, 'src', 'agy.txt'), Content: 'x' }))).allow, true);
  assert.equal((await policy(agyMsg('write_file', 'edit', { Path: path.join(workspace, '.env'), Content: 'x' }))).allow, false);
  assert.equal((await policy(agyMsg('replace_file_content', 'edit', { TargetFile: path.join(workspace, 'src', 'a.txt') }))).allow, true);
  assert.equal((await policy(agyMsg('replace_file_content', 'edit', { TargetFile: path.join(workspace, '..', 'outside.txt') }))).allow, false);
  assert.equal((await policy(agyMsg('grep_search', 'search', { SearchPath: path.join(workspace, 'src'), Query: 'x' }))).allow, true);
  assert.equal((await policy(agyMsg('run_command', 'execute', { CommandLine: 'node --version' }))).allow, true);
  assert.equal((await policy(agyMsg('run_command', 'execute', { CommandLine: 'rm -rf .' }))).allow, false);
  assert.equal((await policy(agyMsg('', 'edit', { Path: path.join(workspace, 'src', 'title-fallback.txt') }, 'write_file: src/title-fallback.txt'))).allow, true);
});

test('orchestrator worker templates and role runtime preserve policy invariants', () => {
  const opencode = fs.readFileSync(path.join(ROOT, 'templates', 'opencode', 'agents', 'orchestrator-worker.md'), 'utf8');
  assert.match(opencode, /action: shell\n    resource: "\*"\n    effect: ask/);
  assert.match(opencode, /action: edit\n    resource: "\*"\n    effect: ask/);
  assert.match(opencode, /action: write\n    resource: "\*"\n    effect: ask/);
  for (const pattern of ['rm *', 'rmdir *', 'del *', 'erase *', 'rd *', 'ri *', 'Remove-Item *', 'unlink *', 'shred *']) {
    const askIdx = opencode.indexOf('action: shell\n    resource: "*"\n    effect: ask');
    const denyIdx = opencode.indexOf(`resource: "${pattern}"\n    effect: deny`);
    assert.ok(askIdx >= 0 && denyIdx > askIdx, `destructive shell deny for ${pattern} must come after wildcard ask`);
  }
  const agy = fs.readFileSync(path.join(ROOT, 'templates', 'antigravity', 'agents', 'orchestrator-worker', 'agent.md'), 'utf8');
  assert.match(agy, /^tools:\n/m);
  assert.match(agy, /- write_file\n/);
  assert.match(agy, /- run_command\n/);
  assert.match(agy, /^commandExecutionPolicy:\s*(?!off\s*$)\S+/m);

  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'orchestrator', 'orchestrator.json'), 'utf8'));
  const codexRuntime = resolveRoleRuntime({ agent: 'codex', agentCfg: config.agents.codex, workerAgent: 'orchestrator-worker', permissionProfile: 'workspace-write' });
  assert.notEqual(JSON.parse(codexRuntime.env.CODEX_CONFIG).approval_policy, 'never');
  assert.equal(JSON.parse(codexRuntime.env.CODEX_CONFIG).approval_policy, 'on-request');
  assert.equal(codexRuntime.mode, 'workspace-write');
  const codexResearch = resolveRoleRuntime({ agent: 'codex', agentCfg: config.agents.codex, workerAgent: 'orchestrator-researcher', permissionProfile: 'readonly' });
  assert.equal(codexResearch.mode, 'read-only');
  assert.equal(codexResearch.env.INITIAL_AGENT_MODE, 'read-only');
  assert.equal(JSON.parse(codexResearch.env.CODEX_CONFIG).sandbox_mode, 'read-only');
  const ompResearch = resolveRoleRuntime({ agent: 'omp', agentCfg: config.agents.omp, workerAgent: 'orchestrator-researcher', permissionProfile: 'readonly' });
  assert.equal(ompResearch.mode, 'default');
  assert.equal(ompResearch.args[ompResearch.args.indexOf('--agent-name') + 1], 'orchestrator-researcher');
  assert.equal(ompResearch.args[ompResearch.args.indexOf('--tools') + 1], 'read,grep,glob');
  const agyResearch = resolveRoleRuntime({ agent: 'antigravity', agentCfg: config.agents.antigravity, workerAgent: 'orchestrator-researcher', permissionProfile: 'readonly' });
  assert.equal(agyResearch.args[agyResearch.args.indexOf('--agent') + 1], 'orchestrator-researcher');
  const opencodeResearch = resolveRoleRuntime({ agent: 'opencode', agentCfg: config.agents.opencode, workerAgent: 'orchestrator-researcher', permissionProfile: 'readonly' });
  assert.equal(opencodeResearch.mode, 'orchestrator-researcher');
  assert.equal(resolveAgentMode('codex', config.agents.codex), 'workspace-write');
  assert.equal(resolveAgentMode('opencode', config.agents.opencode), 'orchestrator-worker');
  const ompMissingFlags = resolveRoleRuntime({ agent: 'omp', agentCfg: { acp: { args: [] } }, workerAgent: 'orchestrator-worker', permissionProfile: 'workspace-write' });
  assert.deepEqual(ompMissingFlags.args, ['--agent-name', 'orchestrator-worker']);
  const ompEqualsFlags = resolveRoleRuntime({ agent: 'omp', agentCfg: { acp: { args: ['--agent-name=orchestrator-worker', '--tools=read,edit'] } }, workerAgent: 'orchestrator-researcher', permissionProfile: 'readonly' });
  assert.ok(ompEqualsFlags.args.includes('--agent-name=orchestrator-researcher'));
  assert.ok(ompEqualsFlags.args.includes('--tools=read,grep,glob'));
  const agyMissingFlag = resolveRoleRuntime({ agent: 'antigravity-cli', agentCfg: { acp: { args: [] } }, workerAgent: 'orchestrator-researcher', permissionProfile: 'readonly' });
  assert.deepEqual(agyMissingFlag.args, ['--agent', 'orchestrator-researcher']);
});

test('canonical session key is stable and sensitive to identity fields', () => {
  const base = { hostSessionToken: 'h1', agent: 'claude', model: '', effort: '', workerAgent: 'orchestrator-worker', role: 'implement', permissionProfile: 'workspace-write', workspaceRoot: 'C:/work', policyHash: 'p', mcpHash: 'm', contractVersion: 1 };
  assert.equal(canonicalSessionKey(base), canonicalSessionKey({ ...base }));
  assert.notEqual(canonicalSessionKey(base), canonicalSessionKey({ ...base, hostSessionToken: 'h2' }));
  assert.notEqual(canonicalSessionKey(base), canonicalSessionKey({ ...base, role: 'research' }));
  const cfgPath = path.join(tempDir('config-alias'), 'orchestrator.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ version: 1, roleWorkers: { implement: { agent: 'orchestrator-researcher', permissionProfile: 'readonly' } } }), 'utf8');
  const loaded = loadConfig(cfgPath).config;
  assert.equal(getRoles(loaded).implement.agent, 'orchestrator-researcher');
  assert.equal(getRoles(loaded).implement.permissionProfile, 'readonly');
});

test('delegated markers write/read and stop-hook triggers one review block', () => {
  const workspace = tempDir('marker-workspace');
  const cache = tempDir('marker-cache');
  const prevCache = process.env.ORCHESTRATOR_CACHE_DIR;
  process.env.ORCHESTRATOR_CACHE_DIR = cache;
  try {
    markers.writeMarker(workspace, 's1', { changedFiles: ['a.txt'], taskPrompt: 'task', workerSummary: 'done' });
    markers.writeMarker(workspace, 'other-session', { changedFiles: ['other.txt'], taskPrompt: 'other' });
    markers.writeMarker(workspace, 's1-deleted', { changedFiles: [], deletedFiles: ['gone.txt'], taskPrompt: 'delete task' });
    markers.writeMarker(workspace, 'bad-path', { changedFiles: ['../outside.txt'], taskPrompt: 'bad' });
    markers.writeMarker(workspace, 'mixed-path', { changedFiles: ['../outside.txt', 'safe.txt'], taskPrompt: 'mixed' });
    markers.writeMarker(workspace, 'incomplete', { changedFiles: [], incomplete: true, incompleteReason: 'ignored directory file count exceeded 2', taskPrompt: 'incomplete task' });
    markers.writeMarker(workspace, 'merge-token', { changedFiles: ['one.txt'], taskPrompt: 'first', workerSummary: 'sum1' });
    markers.writeMarker(workspace, 'merge-token', { changedFiles: ['two.txt'], deletedFiles: ['old.txt'], taskPrompt: 'second', workerSummary: 'sum2' });
    const mergedPending = markers.findPendingMarkers(workspace, { hostSessionToken: 'merge-token' });
    assert.deepEqual(mergedPending.map((m) => markers.markerFiles(m).sort()), [['old.txt', 'one.txt', 'two.txt']], 'pending markers for the same host session must merge');
    assert.match(mergedPending[0].taskPrompt, /first[\s\S]*second/);
    const oldCreatedAt = new Date(Date.now() - 90 * 60 * 1000).toISOString();
    const freshCreatedAt = new Date().toISOString();
    markers.writeMarker(workspace, 'merge-ttl', { changedFiles: ['old.txt'], taskPrompt: 'old', createdAt: oldCreatedAt });
    markers.writeMarker(workspace, 'merge-ttl', { changedFiles: ['fresh.txt'], taskPrompt: 'fresh', createdAt: freshCreatedAt });
    const mergedTtl = markers.findPendingMarkers(workspace, { hostSessionToken: 'merge-ttl', maxAgeMs: 60 * 60 * 1000 });
    assert.equal(mergedTtl.length, 1, 'merged marker must stay fresh within TTL of the latest write');
    assert.equal(mergedTtl[0].createdAt, freshCreatedAt);
    assert.equal(mergedTtl[0].firstCreatedAt, oldCreatedAt);
    assert.deepEqual(markers.markerFiles(mergedTtl[0]).sort(), ['fresh.txt', 'old.txt']);
    markers.writeMarker(workspace, 'race-token', { changedFiles: ['first.txt'], taskPrompt: 'first' });
    const staleSnapshot = markers.findPendingMarkers(workspace, { hostSessionToken: 'race-token' });
    assert.equal(staleSnapshot.length, 1);
    markers.writeMarker(workspace, 'race-token', { changedFiles: ['second.txt'], taskPrompt: 'second' });
    assert.equal(markers.markReviewRequested(workspace, staleSnapshot), 0, 'stale snapshot must not mark a marker that gained files after block construction');
    const racePending = markers.findPendingMarkers(workspace, { hostSessionToken: 'race-token' });
    assert.equal(racePending.length, 1, 'merged marker must stay pending for the next Stop hook');
    assert.deepEqual(markers.markerFiles(racePending[0]).sort(), ['first.txt', 'second.txt'], 'mark must preserve delta written after stale snapshot');
    const raceSaved = JSON.parse(fs.readFileSync(markers.markerPath(workspace, 'race-token'), 'utf8'));
    assert.equal(raceSaved.reviewRequestedAt, undefined);
    const pending = markers.findPendingMarkers(workspace, { hostSessionToken: 's1' });
    assert.equal(pending.some((m) => m.taskPrompt === 'task'), true);
    assert.equal(pending.some((m) => m.taskPrompt === 'other'), false, 'other-session marker must not match');
    assert.equal(pending.some((m) => m.taskPrompt === 'delete task'), false, 'auto/wildcard tokens must not match');
    assert.deepEqual(pending.find((m) => m.taskPrompt === 'task').changedFiles, ['a.txt']);
    assert.equal(markers.findPendingMarkers(workspace, {}).length, 0, 'empty host token must not read markers');
    assert.equal(markers.readMarkers(workspace).some((m) => m.taskPrompt === 'bad' && markers.markerFiles(m).length > 0), false, 'path traversal entries must be filtered out');
    assert.equal(markers.findPendingMarkers(workspace, { hostSessionToken: 'bad-path' }).length, 0, 'unsafe-only marker must not trigger review');
    const mixedPending = markers.findPendingMarkers(workspace, { hostSessionToken: 'mixed-path' });
    assert.deepEqual(mixedPending.map((m) => markers.markerFiles(m)), [['safe.txt']], 'one unsafe entry must not discard valid files');

    const transcript = path.join(workspace, 'transcript.jsonl');
    fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } })}\n`, 'utf8');
    const configPath = path.join(workspace, 'review-gate.json');
    fs.writeFileSync(configPath, JSON.stringify({ enabled: true, models: ['inherit'], cooldownMinutes: 30 }), 'utf8');
    const env = { ...process.env, ORCHESTRATOR_CACHE_DIR: cache, REVIEW_GATE_CONFIG: configPath };
    delete env.REVIEW_GATE_SKIP;
    const payload = JSON.stringify({ cwd: workspace, transcript_path: transcript, session_id: 's1', stop_hook_active: false });
    const run = spawnSync(process.execPath, [path.join(ROOT, 'templates', 'hooks', 'claude', 'review-gate.mjs')], { input: payload, encoding: 'utf8', env, timeout: 20_000 });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout.trim());
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /a\.txt/);
    const afterFirst = markers.findPendingMarkers(workspace, { hostSessionToken: 's1' });
    assert.equal(afterFirst.length, 0, 'marker must not re-trigger after reviewRequestedAt is set');
    const markerFile = markers.markerPath(workspace, 's1');
    let saved = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    assert.ok(saved.reviewRequestedAt);
    assert.equal(saved.reviewSeq, 1);
    const incompletePayload = JSON.stringify({ cwd: workspace, transcript_path: transcript, session_id: 'incomplete', stop_hook_active: false });
    const incompleteRun = spawnSync(process.execPath, [path.join(ROOT, 'templates', 'hooks', 'claude', 'review-gate.mjs')], { input: incompletePayload, encoding: 'utf8', env, timeout: 20_000 });
    const incompleteOut = JSON.parse(incompleteRun.stdout.trim());
    assert.equal(incompleteOut.decision, 'block', 'incomplete snapshot marker must trigger review even with no listed files');
    assert.match(incompleteOut.reason, /snapshot incomplete/i);
    assert.ok(JSON.parse(fs.readFileSync(markers.markerPath(workspace, 'incomplete'), 'utf8')).reviewRequestedAt);
    const deletedMarkerPath = markers.markerPath(workspace, 's1-deleted');
    let deletedMarker = JSON.parse(fs.readFileSync(deletedMarkerPath, 'utf8'));
    assert.equal(deletedMarker.reviewRequestedAt, undefined, 'deleted-only marker of another token must remain pending');
    const otherMarker = JSON.parse(fs.readFileSync(markers.markerPath(workspace, 'other-session'), 'utf8'));
    assert.equal(otherMarker.reviewRequestedAt, undefined, 'other session marker must remain pending');
    // A deleted-only marker triggers review for its own exact session token.
    const deletedPayload = JSON.stringify({ cwd: workspace, transcript_path: transcript, session_id: 's1-deleted', stop_hook_active: false });
    const deletedRun = spawnSync(process.execPath, [path.join(ROOT, 'templates', 'hooks', 'claude', 'review-gate.mjs')], { input: deletedPayload, encoding: 'utf8', env, timeout: 20_000 });
    assert.equal(JSON.parse(deletedRun.stdout.trim()).decision, 'block');
    deletedMarker = JSON.parse(fs.readFileSync(deletedMarkerPath, 'utf8'));
    assert.ok(deletedMarker.reviewRequestedAt);
    assert.deepEqual(deletedMarker.deletedFiles, ['gone.txt']);
    const second = spawnSync(process.execPath, [path.join(ROOT, 'templates', 'hooks', 'claude', 'review-gate.mjs')], { input: payload, encoding: 'utf8', env, timeout: 20_000 });
    assert.equal(JSON.parse(second.stdout.trim()).decision, undefined);
    // Old markers expire by TTL.
    const old = { ...saved, reviewRequestedAt: undefined, createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString() };
    delete old._path;
    fs.writeFileSync(markerFile, `${JSON.stringify(old)}\n`, 'utf8');
    assert.equal(markers.findPendingMarkers(workspace, { hostSessionToken: 's1' }).some((m) => m.taskPrompt === 'task'), false);
  } finally {
    if (prevCache === undefined) delete process.env.ORCHESTRATOR_CACHE_DIR;
    else process.env.ORCHESTRATOR_CACHE_DIR = prevCache;
  }
});

test('MCP proxy lists tools and classifies without spawning worker', async () => {
  const cache = tempDir('mcp-cache');
  const configPath = path.join(ROOT, 'orchestrator', 'orchestrator.json');
  const child = spawn(process.execPath, [path.join(ROOT, 'orchestrator', 'mcp-server.mjs')], {
    env: { ...process.env, ORCHESTRATOR_CACHE_DIR: cache, ORCHESTRATOR_CONFIG: configPath },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'orchestrate_classify', arguments: { task: 'fix typo' } } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'orchestrate_classify', arguments: { task: 'refactor the whole module and audit callers' } } })}\n`);
  child.stdin.end();
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0);
  const lines = out.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const byId = Object.fromEntries(lines.map((l) => [l.id, l]));
  assert.ok(byId[1].result.serverInfo.name === 'orchestrator');
  assert.ok(byId[2].result.tools.some((t) => t.name === 'orchestrate_dispatch'));
  const healthTool = byId[2].result.tools.find((t) => t.name === 'orchestrate_health');
  assert.ok(healthTool?.inputSchema?.properties?.agent, 'orchestrate_health schema must accept optional agent');
  const dispatchTool = byId[2].result.tools.find((t) => t.name === 'orchestrate_dispatch');
  assert.equal(dispatchTool?.inputSchema?.properties?.role?.type, 'string');
  assert.equal(dispatchTool?.inputSchema?.properties?.role?.enum, undefined, 'role schema must accept custom roles, not a fixed enum');
  assert.match(byId[3].result.content[0].text, /"recommendation":"direct"/);
  assert.match(byId[4].result.content[0].text, /"recommendation":"delegate"/);

  const pointerWorkspace = tempDir('mcp-pointer-workspace');
  const disabledConfigPath = path.join(cache, 'disabled-orchestrator.json');
  fs.writeFileSync(disabledConfigPath, JSON.stringify({ version: 1, enabled: false }), 'utf8');
  const pointerEnv = { ...process.env, ORCHESTRATOR_CACHE_DIR: cache, ORCHESTRATOR_CONFIG: disabledConfigPath };
  delete pointerEnv.ORCHESTRATOR_HOST_SESSION_TOKEN;
  delete pointerEnv.CLAUDE_CODE_SESSION_ID;
  delete pointerEnv.CLAUDE_SESSION_ID;
  const hookRes = spawnSync(process.execPath, [path.join(ROOT, 'templates', 'hooks', 'claude', 'orchestrator-host-token.mjs')], {
    input: JSON.stringify({ session_id: 'host-sess-1', cwd: pointerWorkspace }),
    encoding: 'utf8',
    env: pointerEnv,
    timeout: 10_000
  });
  assert.equal(hookRes.status, 0, hookRes.stderr);
  const hookPointerRoot = canonicalWorkspaceRoot(pointerWorkspace);
  const hookPointerKey = process.platform === 'win32' ? hookPointerRoot.toLowerCase() : hookPointerRoot;
  const hookPointerPath = path.join(cache, `host-pointer-${sha256(hookPointerKey, 16)}.json`);
  const hookPointer = JSON.parse(fs.readFileSync(hookPointerPath, 'utf8'));
  assert.equal(hookPointer.sessions['host-sess-1'].pid, undefined, 'hook must not persist its short-lived shell ppid as session liveness');
  const pointerChild = spawn(process.execPath, [path.join(ROOT, 'orchestrator', 'mcp-server.mjs')], {
    cwd: pointerWorkspace,
    env: pointerEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  let pointerOut = '';
  pointerChild.stdout.on('data', (c) => { pointerOut += c; });
  pointerChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'orchestrate_jobs', arguments: {} } })}\n`);
  pointerChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'orchestrate_jobs', arguments: { hostSessionToken: 'wrong' } } })}\n`);
  pointerChild.stdin.end();
  await new Promise((resolve) => pointerChild.on('close', resolve));
  const pointerById = Object.fromEntries(pointerOut.trim().split(/\r?\n/).map((l) => JSON.parse(l)).map((l) => [l.id, l]));
  assert.match(pointerById[10].result.content[0].text, /disabled by config/i);
  assert.match(pointerById[11].result.content[0].text, /does not match the active Claude host session/);
  // Two recent sessions in the same workspace must fail closed as ambiguous.
  const hookRes2 = spawnSync(process.execPath, [path.join(ROOT, 'templates', 'hooks', 'claude', 'orchestrator-host-token.mjs')], {
    input: JSON.stringify({ session_id: 'host-sess-2', cwd: pointerWorkspace }),
    encoding: 'utf8',
    env: pointerEnv,
    timeout: 10_000
  });
  assert.equal(hookRes2.status, 0, hookRes2.stderr);
  const ambiguousPointer = JSON.parse(fs.readFileSync(hookPointerPath, 'utf8'));
  for (const [id, entry] of Object.entries(ambiguousPointer.sessions || {})) {
    ambiguousPointer.sessions[id] = { ts: (entry && typeof entry === 'object' ? entry.ts : entry) || new Date().toISOString(), pid: process.pid };
  }
  fs.writeFileSync(hookPointerPath, JSON.stringify(ambiguousPointer, null, 2), 'utf8');
  const ambiguousChild = spawn(process.execPath, [path.join(ROOT, 'orchestrator', 'mcp-server.mjs')], {
    cwd: pointerWorkspace,
    env: pointerEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  let ambiguousOut = '';
  ambiguousChild.stdout.on('data', (c) => { ambiguousOut += c; });
  ambiguousChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'orchestrate_jobs', arguments: {} } })}\n`);
  ambiguousChild.stdin.end();
  await new Promise((resolve) => ambiguousChild.on('close', resolve));
  const ambiguousLine = ambiguousOut.trim().split(/\r?\n/).map((l) => JSON.parse(l)).find((l) => l.id === 20);
  assert.match(ambiguousLine.result.content[0].text, /AMBIGUOUS_HOST_SESSION/);
  // SessionEnd removes the closed session so the remaining session is not ambiguous.
  const endRes = spawnSync(process.execPath, [path.join(ROOT, 'templates', 'hooks', 'claude', 'orchestrator-host-token.mjs')], {
    input: JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 'host-sess-1', cwd: pointerWorkspace }),
    encoding: 'utf8',
    env: pointerEnv,
    timeout: 10_000
  });
  assert.equal(endRes.status, 0, endRes.stderr);
  const afterEndChild = spawn(process.execPath, [path.join(ROOT, 'orchestrator', 'mcp-server.mjs')], {
    cwd: pointerWorkspace,
    env: pointerEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  let afterEndOut = '';
  afterEndChild.stdout.on('data', (c) => { afterEndOut += c; });
  afterEndChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'orchestrate_jobs', arguments: {} } })}\n`);
  afterEndChild.stdin.end();
  await new Promise((resolve) => afterEndChild.on('close', resolve));
  const afterEndLine = afterEndOut.trim().split(/\r?\n/).map((l) => JSON.parse(l)).find((l) => l.id === 21);
  assert.match(afterEndLine.result.content[0].text, /disabled by config/i);
  // A session that prompted 6 minutes ago is still a live long-running turn and must fail closed, not be ignored by a 5-minute heuristic.
  const staleWorkspace = tempDir('mcp-stale-workspace');
  const staleRoot = canonicalWorkspaceRoot(staleWorkspace);
  const pointerKey = process.platform === 'win32' ? staleRoot.toLowerCase() : staleRoot;
  const stalePointer = path.join(cache, `host-pointer-${sha256(pointerKey, 16)}.json`);
  const nowMs = Date.now();
  fs.writeFileSync(stalePointer, JSON.stringify({
    schemaVersion: 2,
    workspaceRoot: staleRoot,
    sessionId: 'stale-sess-2',
    sessions: {
      'stale-sess-1': { ts: new Date(nowMs - 6 * 60 * 1000).toISOString(), pid: process.pid },
      'stale-sess-2': { ts: new Date(nowMs).toISOString(), pid: process.pid }
    },
    updatedAt: new Date(nowMs).toISOString()
  }), 'utf8');
  const staleChild = spawn(process.execPath, [path.join(ROOT, 'orchestrator', 'mcp-server.mjs')], {
    cwd: staleWorkspace,
    env: pointerEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  let staleOut = '';
  staleChild.stdout.on('data', (c) => { staleOut += c; });
  staleChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'orchestrate_jobs', arguments: {} } })}\n`);
  staleChild.stdin.end();
  await new Promise((resolve) => staleChild.on('close', resolve));
  const staleLine = staleOut.trim().split(/\r?\n/).map((l) => JSON.parse(l)).find((l) => l.id === 22);
  assert.match(staleLine.result.content[0].text, /AMBIGUOUS_HOST_SESSION/);
  // Orphan session from a crashed/killed window must be pruned by pid liveness instead of blocking all tools for 24h.
  const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
  const deadPid = deadChild.pid;
  await new Promise((resolve) => deadChild.on('close', resolve));
  const deadWorkspace = tempDir('mcp-deadpid-workspace');
  const deadRoot = canonicalWorkspaceRoot(deadWorkspace);
  const deadKey = process.platform === 'win32' ? deadRoot.toLowerCase() : deadRoot;
  const deadPointer = path.join(cache, `host-pointer-${sha256(deadKey, 16)}.json`);
  const deadNow = Date.now();
  fs.writeFileSync(deadPointer, JSON.stringify({
    schemaVersion: 2,
    workspaceRoot: deadRoot,
    sessionId: 'live-sess',
    sessions: {
      'orphan-sess': { ts: new Date(deadNow - 6 * 60 * 1000).toISOString(), pid: deadPid },
      'live-sess': { ts: new Date(deadNow).toISOString(), pid: process.pid }
    },
    updatedAt: new Date(deadNow).toISOString()
  }), 'utf8');
  const deadChildProc = spawn(process.execPath, [path.join(ROOT, 'orchestrator', 'mcp-server.mjs')], {
    cwd: deadWorkspace,
    env: pointerEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  let deadOut = '';
  deadChildProc.stdout.on('data', (c) => { deadOut += c; });
  deadChildProc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'orchestrate_jobs', arguments: {} } })}\n`);
  deadChildProc.stdin.end();
  await new Promise((resolve) => deadChildProc.on('close', resolve));
  const deadLine = deadOut.trim().split(/\r?\n/).map((l) => JSON.parse(l)).find((l) => l.id === 23);
  assert.match(deadLine.result.content[0].text, /disabled by config/i);
  assert.doesNotMatch(deadLine.result.content[0].text, /AMBIGUOUS_HOST_SESSION/);
  // Long-lived MCP server publishes its own pid so liveness reflects a process tied to the session, not the hook shell.
  const heartbeatWorkspace = tempDir('mcp-heartbeat-workspace');
  const heartbeatRoot = canonicalWorkspaceRoot(heartbeatWorkspace);
  const heartbeatKey = process.platform === 'win32' ? heartbeatRoot.toLowerCase() : heartbeatRoot;
  const heartbeatPointer = path.join(cache, `host-pointer-${sha256(heartbeatKey, 16)}.json`);
  const heartbeatEnv = { ...pointerEnv, CLAUDE_CODE_SESSION_ID: 'mcp-heartbeat-sess' };
  const heartbeatChild = spawn(process.execPath, [path.join(ROOT, 'orchestrator', 'mcp-server.mjs')], {
    cwd: heartbeatWorkspace,
    env: heartbeatEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  const heartbeatPid = heartbeatChild.pid;
  let heartbeatOut = '';
  heartbeatChild.stdout.on('data', (c) => { heartbeatOut += c; });
  heartbeatChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 24, method: 'tools/call', params: { name: 'orchestrate_jobs', arguments: {} } })}\n`);
  heartbeatChild.stdin.end();
  await new Promise((resolve) => heartbeatChild.on('close', resolve));
  const heartbeatLine = heartbeatOut.trim().split(/\r?\n/).map((l) => JSON.parse(l)).find((l) => l.id === 24);
  assert.match(heartbeatLine.result.content[0].text, /disabled by config/i);
  const heartbeatData = JSON.parse(fs.readFileSync(heartbeatPointer, 'utf8'));
  assert.equal(heartbeatData.sessions['mcp-heartbeat-sess'].pid, heartbeatPid);
  // SessionEnd for another window must keep the live session even when it has been idle >5 minutes.
  const endWorkspace = tempDir('mcp-sessionend-workspace');
  const endRoot = canonicalWorkspaceRoot(endWorkspace);
  const endKey = process.platform === 'win32' ? endRoot.toLowerCase() : endRoot;
  const endPointer = path.join(cache, `host-pointer-${sha256(endKey, 16)}.json`);
  const endNow = Date.now();
  fs.writeFileSync(endPointer, JSON.stringify({
    schemaVersion: 2,
    workspaceRoot: endRoot,
    sessionId: 'sess-b',
    sessions: {
      'sess-a': { ts: new Date(endNow - 7 * 60 * 1000).toISOString() },
      'sess-b': { ts: new Date(endNow - 6 * 60 * 1000).toISOString() }
    },
    updatedAt: new Date(endNow).toISOString()
  }), 'utf8');
  const endHook = spawnSync(process.execPath, [path.join(ROOT, 'templates', 'hooks', 'claude', 'orchestrator-host-token.mjs')], {
    input: JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 'sess-a', cwd: endWorkspace }),
    encoding: 'utf8',
    env: pointerEnv,
    timeout: 10_000
  });
  assert.equal(endHook.status, 0, endHook.stderr);
  const endSaved = JSON.parse(fs.readFileSync(endPointer, 'utf8'));
  assert.equal(endSaved.sessionId, 'sess-b');
  assert.equal(endSaved.sessions['sess-a'], undefined);
  const endChild = spawn(process.execPath, [path.join(ROOT, 'orchestrator', 'mcp-server.mjs')], {
    cwd: endWorkspace,
    env: pointerEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  let endOut = '';
  endChild.stdout.on('data', (c) => { endOut += c; });
  endChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 25, method: 'tools/call', params: { name: 'orchestrate_jobs', arguments: {} } })}\n`);
  endChild.stdin.end();
  await new Promise((resolve) => endChild.on('close', resolve));
  const endLine = endOut.trim().split(/\r?\n/).map((l) => JSON.parse(l)).find((l) => l.id === 25);
  assert.match(endLine.result.content[0].text, /disabled by config/i);
});

test('worker guard hook blocks reads/writes outside workspace and sensitive paths', () => {
  const workspace = tempDir('guard-workspace');
  const cache = tempDir('guard-cache');
  const configPath = path.join(ROOT, 'orchestrator', 'orchestrator.json');
  const guard = path.join(ROOT, 'orchestrator', 'worker-guard.mjs');
  const env = { ...process.env, ORCHESTRATOR_CACHE_DIR: cache, ORCHESTRATOR_CONFIG: configPath, ORCHESTRATOR_WORKSPACE_ROOT: workspace, ORCHESTRATOR_PERMISSION_PROFILE: 'workspace-write' };
  const call = (payload) => {
    const res = spawnSync(process.execPath, [guard], { input: JSON.stringify(payload), encoding: 'utf8', env, timeout: 10_000 });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout.trim() || '{}');
  };
  const deny = (payload) => call(payload)?.hookSpecificOutput?.permissionDecision === 'deny';
  assert.equal(deny({ tool_name: 'Read', tool_input: { file_path: '.env' } }), true);
  assert.equal(deny({ tool_name: 'Read', tool_input: { file_path: '../outside.txt' } }), true);
  assert.equal(deny({ tool_name: 'Bash', tool_input: { command: 'rm -rf .' } }), true);
  assert.equal(deny({ tool_name: 'Bash', tool_input: { command: 'curl http://x' } }), true);
  assert.equal(deny({ tool_name: 'Unknown', tool_input: {} }), true);
  assert.equal(deny({ tool_name: 'Write', tool_input: { file_path: 'src/a.txt' } }), false);
  assert.equal(deny({ tool_name: 'Bash', tool_input: { command: 'node --version' } }), false);
  // Missing workspace env => fail-closed.
  const noEnv = { ...env };
  delete noEnv.ORCHESTRATOR_WORKSPACE_ROOT;
  const res = spawnSync(process.execPath, [guard], { input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'a.txt' } }), encoding: 'utf8', env: noEnv, timeout: 10_000 });
  assert.equal(JSON.parse(res.stdout.trim()).hookSpecificOutput.permissionDecision, 'deny');
});

test('installer is Claude-only, idempotent and preserves custom user config', () => {
  const base = tempDir('install-case');
  const claudeDir = path.join(base, 'claude');
  const claudeJson = path.join(base, 'claude.json');
  fs.writeFileSync(claudeJson, JSON.stringify({ mcpServers: { existing: { command: 'x' } } }), 'utf8');
  const install = () => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'orchestrator-install-claude.mjs'), '--claude-dir', claudeDir, '--claude-json', claudeJson], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  let res = install();
  assert.equal(res.status, 0, res.stderr);
  const agentJson = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
  assert.ok(agentJson.mcpServers.orchestrator);
  assert.ok(agentJson.mcpServers.existing, 'must preserve unrelated MCP entries');
  const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  assert.ok(settings.hooks.Stop.some((e) => JSON.stringify(e).includes('review-gate.mjs')));
  assert.ok(settings.hooks.UserPromptSubmit.some((e) => JSON.stringify(e).includes('orchestrator-host-token.mjs')));
  assert.ok(settings.hooks.UserPromptSubmit.some((e) => JSON.stringify(e).includes('orchestrator-gate.mjs')), 'gate hook must be registered on UserPromptSubmit');
  assert.ok(settings.hooks.PreToolUse.some((e) => JSON.stringify(e).includes('orchestrator-gate.mjs')), 'gate hook must be registered on PreToolUse');
  assert.ok(!JSON.stringify(settings.hooks).includes('orchestrator-router.mjs'), 'legacy router hook must not be registered');
  assert.ok(fs.existsSync(path.join(claudeDir, 'hooks', 'orchestrator-gate.mjs')), 'gate hook must be installed');
  assert.ok(fs.existsSync(path.join(claudeDir, 'commands', 'direct.md')), 'direct command must be installed');
  assert.ok(fs.existsSync(path.join(claudeDir, 'commands', 'orch.md')), 'orch command must be installed');
  assert.ok(settings.hooks.PreToolUse.some((e) => JSON.stringify(e).includes('orchestrator-host-token.mjs')));
  assert.ok(settings.hooks.SessionEnd.some((e) => JSON.stringify(e).includes('orchestrator-host-token.mjs')));
  assert.ok(fs.existsSync(path.join(claudeDir, 'agents', 'advisor-readonly.md')));
  const cfgPath = path.join(claudeDir, 'orchestrator', 'orchestrator.json');
  const custom = { ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')), customMarker: 'keep-me' };
  fs.writeFileSync(cfgPath, JSON.stringify(custom, null, 2), 'utf8');
  res = install();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).customMarker, 'keep-me', 'user-edited config must be preserved without --force');
  res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'orchestrator-install-claude.mjs'), '--claude-dir', claudeDir, '--claude-json', claudeJson, '--force'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(fs.readdirSync(path.join(claudeDir, 'orchestrator')).some((f) => f.startsWith('orchestrator.json.bak.')), 'forced overwrite must keep a backup');
  const dryBase = tempDir('install-dry');
  res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'orchestrator-install-claude.mjs'), '--claude-dir', path.join(dryBase, 'c'), '--claude-json', path.join(dryBase, 'j.json'), '--dry-run'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(path.join(dryBase, 'c')), false, 'dry-run must not write files');
});

test('daemon runs async jobs, reuses session, denies unsafe writes, cancels and writes markers', async () => {
  const workspace = tempDir('daemon-workspace');
  const cache = tempDir('daemon-cache');
  const logPath = path.join(cache, 'fake-acp.log');
  const configPath = path.join(cache, 'orchestrator.json');
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    enabled: true,
    agents: {
      claude: {
        enabled: true,
        acp: { bin: process.execPath, args: [FAKE_ACP] },
        env: { FAKE_ACP_WORKSPACE: workspace, FAKE_ACP_LOG: logPath },
        workerAgent: 'orchestrator-worker',
        permissionProfile: 'workspace-write',
        mcp: { mode: 'off' }
      }
    },
    roles: {
      implement: { agent: 'orchestrator-worker', permissionProfile: 'workspace-write' },
      research: { agent: 'orchestrator-researcher', permissionProfile: 'readonly' },
      plan: { agent: 'orchestrator-researcher', permissionProfile: 'readonly' }
    },
    permissions: { workspaceOnly: true, denyPaths: ['.env', '**/*.pem'], denyShellPatterns: ['rm\\s+-rf'] },
    timeouts: { initMs: 15000, taskMs: 30000, stallMs: 15000, waitMaxMs: 5000, cancelGraceMs: 1000 },
    sessionReuse: { enabled: true, maxRounds: 20, idleTimeoutMinutes: 30 }
  }, null, 2), 'utf8');
  const prevOrchestratorCache = process.env.ORCHESTRATOR_CACHE_DIR;
  const prevOrchestratorConfig = process.env.ORCHESTRATOR_CONFIG;
  process.env.ORCHESTRATOR_CACHE_DIR = cache;
  process.env.ORCHESTRATOR_CONFIG = configPath;
  process.env.TEST_SECRET_LEAK = 'must-not-leak-to-worker';
  fs.writeFileSync(path.join(workspace, 'tracked.txt'), 'tracked base', 'utf8');
  fs.writeFileSync(path.join(workspace, 'tracked-rename.txt'), 'rename me', 'utf8');
  fs.writeFileSync(path.join(workspace, 'restore-me.txt'), 'head content', 'utf8');
  fs.mkdirSync(path.join(workspace, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'dist', 'tracked.txt'), 'dist base', 'utf8');
  fs.writeFileSync(path.join(workspace, '.gitignore'), 'ignored-dir/\nnode_modules/\n', 'utf8');
  const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: workspace, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  git('init');
  git('-c', 'user.email=orch-test@example.invalid', '-c', 'user.name=Orchestrator Test', 'add', 'tracked.txt', 'tracked-rename.txt', 'restore-me.txt', 'dist/tracked.txt', '.gitignore');
  git('-c', 'user.email=orch-test@example.invalid', '-c', 'user.name=Orchestrator Test', 'commit', '-m', 'base');
  const baseHead = git('rev-parse', 'HEAD').trim();
  const { daemonRequest } = await import('../orchestrator/daemon-client.mjs');
  const W = ['done', 'failed', 'cancelled', 'stalled', 'interrupted', 'expired'];
  async function waitTerminal(taskId, hostSessionToken) {
    for (let i = 0; i < 30; i++) {
      const s = await daemonRequest('/wait', { taskId, hostSessionToken, waitMs: 1000 });
      if (W.includes(s.state)) return s;
    }
    throw new Error('job did not finish');
  }
  try {
    const d1 = await daemonRequest('/dispatch', {
      task: 'WRITE_PATH:out.txt\nCONTENT:alpha',
      role: 'implement',
      cwd: workspace,
      hostSessionToken: 'host-a',
      clientRequestId: 'req-1'
    });
    assert.equal(d1.ok, true);
    assert.equal((await daemonRequest('/dispatch', { task: 'dup', cwd: workspace, hostSessionToken: 'host-a', clientRequestId: 'req-1' })).deduped, true);
    const s1 = await waitTerminal(d1.taskId, 'host-a');
    assert.equal(s1.state, 'done', JSON.stringify(s1.error));
    assert.equal(fs.readFileSync(path.join(workspace, 'out.txt'), 'utf8'), 'alpha');
    assert.equal(s1.permissionDecisions[0].allow, true);
    assert.ok(markers.readMarkers(workspace).length >= 1);
    const [raceA, raceB] = await Promise.all([
      daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'host-a', clientRequestId: 'req-race' }),
      daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'host-a', clientRequestId: 'req-race' })
    ]);
    assert.equal(raceA.taskId, raceB.taskId, 'concurrent dispatch with same clientRequestId must create one job');
    assert.equal([raceA, raceB].filter((r) => r.deduped === true).length, 1);
    await waitTerminal(raceA.taskId, 'host-a');
    const dIgnored = await daemonRequest('/dispatch', { task: 'WRITE_PATH:ignored-dir/local.json\nCONTENT:local-json', role: 'implement', cwd: workspace, hostSessionToken: 'host-a' });
    const sIgnored = await waitTerminal(dIgnored.taskId, 'host-a');
    assert.equal(sIgnored.state, 'done', JSON.stringify(sIgnored.error));
    assert.equal(fs.readFileSync(path.join(workspace, 'ignored-dir/local.json'), 'utf8'), 'local-json');
    assert.ok(sIgnored.changedFiles.includes('ignored-dir/local.json'), 'ignored workspace edits must be visible to post-job diff');
    assert.ok(markers.readMarkers(workspace).some((m) => m.hostSessionToken === 'host-a' && (m.changedFiles || []).includes('ignored-dir/local.json')));
    const dProto = await daemonRequest('/dispatch', { task: 'WRITE_PATH:__proto__\nCONTENT:proto-key', role: 'implement', cwd: workspace, hostSessionToken: 'host-a' });
    const sProto = await waitTerminal(dProto.taskId, 'host-a');
    assert.equal(sProto.state, 'done', JSON.stringify(sProto.error));
    assert.ok(sProto.changedFiles.includes('__proto__'), 'Object.prototype key names must remain own snapshot keys');
    const dSkip = await daemonRequest('/dispatch', { task: 'WRITE_PATH:node_modules/pkg/index.js\nCONTENT:generated', role: 'implement', cwd: workspace, hostSessionToken: 'host-a' });
    const sSkip = await waitTerminal(dSkip.taskId, 'host-a');
    assert.equal(sSkip.state, 'done', JSON.stringify(sSkip.error));
    assert.equal(sSkip.changedFiles.some((f) => f.startsWith('node_modules/')), false, 'dependency/build dirs must be excluded from post-job changedFiles');
    const dTrackedDist = await daemonRequest('/dispatch', { task: 'WRITE_PATH:dist/tracked.txt\nCONTENT:dist updated', role: 'implement', cwd: workspace, hostSessionToken: 'host-a' });
    const sTrackedDist = await waitTerminal(dTrackedDist.taskId, 'host-a');
    assert.equal(sTrackedDist.state, 'done', JSON.stringify(sTrackedDist.error));
    assert.ok(sTrackedDist.changedFiles.includes('dist/tracked.txt'), 'tracked files under build-like dirs must still be reviewed');
    await assert.rejects(() => daemonRequest('/wait', { taskId: d1.taskId, waitMs: 1000 }), (err) => err.status === 404);
    await assert.rejects(() => daemonRequest('/status', { taskId: d1.taskId, hostSessionToken: 'wrong-token' }), (err) => err.status === 404);
    await assert.rejects(() => daemonRequest('/cancel', { taskId: d1.taskId, hostSessionToken: 'host-b' }), (err) => err.status === 404);

    const d2 = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'host-a' });
    const s2 = await waitTerminal(d2.taskId, 'host-a');
    assert.equal(s2.state, 'done');
    assert.equal(s2.result.sessionId, s1.result.sessionId, 'worker session should be reused for same key');
    assert.equal(s2.result.reused, true);

    const dDeny = await daemonRequest('/dispatch', { task: 'WRITE_PATH:.env\nCONTENT:secret', role: 'implement', cwd: workspace, hostSessionToken: 'host-a' });
    const sDeny = await waitTerminal(dDeny.taskId, 'host-a');
    assert.equal(sDeny.state, 'done');
    assert.match(sDeny.result.summary, /DENIED/);
    assert.equal(fs.existsSync(path.join(workspace, '.env')), false);
    assert.equal(sDeny.permissionDecisions.some((p) => p.allow === false), true);

    fs.writeFileSync(path.join(workspace, 'gone.txt'), 'remove me', 'utf8');
    const dDelete = await daemonRequest('/dispatch', { task: 'DELETE_PATH:gone.txt', role: 'implement', cwd: workspace, hostSessionToken: 'host-a' });
    const sDelete = await waitTerminal(dDelete.taskId, 'host-a');
    assert.equal(sDelete.state, 'done');
    assert.equal(fs.existsSync(path.join(workspace, 'gone.txt')), false);
    assert.ok(sDelete.deletedFiles.includes('gone.txt'));
    const deleteMarker = markers.readMarkers(workspace).find((m) => m.hostSessionToken === 'host-a' && (m.deletedFiles || []).includes('gone.txt'));
    assert.ok(deleteMarker, 'deleted-only change must write a marker');
    assert.equal(deleteMarker.baseline.head, baseHead);
    assert.ok(typeof deleteMarker.baseline.dirtyHash === 'string');
    assert.ok(deleteMarker.baseline.dirtyCount >= 0);

    const dTrackedDelete = await daemonRequest('/dispatch', { task: 'DELETE_PATH:tracked.txt', role: 'implement', cwd: workspace, hostSessionToken: 'host-a' });
    const sTrackedDelete = await waitTerminal(dTrackedDelete.taskId, 'host-a');
    assert.equal(sTrackedDelete.state, 'done');
    assert.ok(sTrackedDelete.deletedFiles.includes('tracked.txt'), 'tracked git deletion must be reported in deletedFiles');

    const dRename = await daemonRequest('/dispatch', { task: 'GIT_RENAME:tracked-rename.txt\nTO:renamed.txt', role: 'implement', cwd: workspace, hostSessionToken: 'host-a' });
    const sRename = await waitTerminal(dRename.taskId, 'host-a');
    assert.equal(sRename.state, 'done');
    assert.ok(sRename.deletedFiles.includes('tracked-rename.txt'), 'rename source must be reported in deletedFiles');
    assert.ok(sRename.changedFiles.includes('renamed.txt'), 'rename target must be reported in changedFiles');

    fs.writeFileSync(path.join(workspace, 'tracked-rename.txt'), 'reverted base', 'utf8');
    git('-c', 'user.email=orch-test@example.invalid', '-c', 'user.name=Orchestrator Test', 'add', 'tracked-rename.txt');
    git('-c', 'user.email=orch-test@example.invalid', '-c', 'user.name=Orchestrator Test', 'commit', '-m', 'revert-base');
    fs.writeFileSync(path.join(workspace, 'tracked-rename.txt'), 'dirty now', 'utf8');
    const dRevert = await daemonRequest('/dispatch', { task: 'WRITE_PATH:tracked-rename.txt\nCONTENT:reverted base', role: 'implement', cwd: workspace, hostSessionToken: 'host-a' });
    const sRevert = await waitTerminal(dRevert.taskId, 'host-a');
    assert.equal(sRevert.state, 'done');
    assert.ok(sRevert.changedFiles.includes('tracked-rename.txt'), 'reverted dirty file must be changed, not deleted');
    assert.equal(sRevert.deletedFiles.includes('tracked-rename.txt'), false);
    fs.unlinkSync(path.join(workspace, 'restore-me.txt'));
    const dRestore = await daemonRequest('/dispatch', { task: 'WRITE_PATH:restore-me.txt\nCONTENT:head content', role: 'implement', cwd: workspace, hostSessionToken: 'host-a' });
    const sRestore = await waitTerminal(dRestore.taskId, 'host-a');
    assert.equal(sRestore.state, 'done', JSON.stringify(sRestore.error));
    assert.ok(sRestore.changedFiles.includes('restore-me.txt'), 'restoring a pre-job deleted tracked file must be reported as changed');
    assert.equal(sRestore.deletedFiles.includes('restore-me.txt'), false);

    const otherRoot = tempDir('other-root');
    await assert.rejects(
      () => daemonRequest('/dispatch', { task: 'x', role: 'implement', cwd: workspace, hostWorkspaceRoot: otherRoot, hostSessionToken: 'host-x' }),
      (err) => err.status === 403
    );
    await assert.rejects(
      () => daemonRequest('/dispatch', { task: 'x', role: 'bogus', cwd: workspace, hostSessionToken: 'host-x' }),
      (err) => err.status === 400
    );

    const dSlow = await daemonRequest('/dispatch', { task: 'SLOW_TASK', role: 'implement', cwd: workspace, hostSessionToken: 'host-b' });
    for (let i = 0; i < 20; i++) {
      const st = await daemonRequest('/status', { taskId: dSlow.taskId, hostSessionToken: 'host-b' });
      if (st.state === 'running') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const cancel = await daemonRequest('/cancel', { taskId: dSlow.taskId, hostSessionToken: 'host-b' });
    assert.equal(cancel.ok, true);
    const sCancel = await waitTerminal(dSlow.taskId, 'host-b');
    assert.equal(sCancel.state, 'cancelled');
    const dAfterCancel = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'host-b' });
    const sAfterCancel = await waitTerminal(dAfterCancel.taskId, 'host-b');
    assert.equal(sAfterCancel.state, 'done', 'session reuse after cancel must not be killed by stale cancel timer');

    for (let i = 0; i < 4; i++) {
      const dEmpty = await daemonRequest('/dispatch', { task: `EMPTY_OUTPUT ${i}`, role: 'implement', cwd: workspace, hostSessionToken: 'host-empty' });
      const sEmpty = await waitTerminal(dEmpty.taskId, 'host-empty');
      assert.equal(sEmpty.state, 'failed', JSON.stringify(sEmpty.error));
      assert.match(String(sEmpty.error?.message || ''), /empty output/i);
    }
    const healthAfterEmpty = await daemonRequest('/health', { action: 'status' });
    assert.equal(healthAfterEmpty.agents.claude.status, 'ok', 'task-level failures must not open agent circuit');
    assert.equal(healthAfterEmpty.agents.claude.consecutiveFailures, 0);
    const dMaxTokens = await daemonRequest('/dispatch', { task: 'STOP_REASON_MAX_TOKENS', role: 'implement', cwd: workspace, hostSessionToken: 'host-max' });
    const sMaxTokens = await waitTerminal(dMaxTokens.taskId, 'host-max');
    assert.equal(sMaxTokens.state, 'failed');
    assert.equal(sMaxTokens.error?.code, 'ACP_ERROR', 'worker text mentioning login/quota in a non-complete response must not trigger agent cooldown');
    const healthAfterMaxTokens = await daemonRequest('/health', { action: 'status' });
    assert.equal(healthAfterMaxTokens.agents.claude.status, 'ok');
    assert.equal(healthAfterMaxTokens.agents.claude.consecutiveFailures, 0);
    const dStack = await daemonRequest('/dispatch', { task: 'SPAWN_FAIL_STACK', role: 'implement', cwd: workspace, hostSessionToken: 'host-stack' });
    const sStack = await waitTerminal(dStack.taskId, 'host-stack');
    assert.equal(sStack.state, 'failed');
    assert.equal(sStack.error?.code, 'ACP_SPAWN_ERROR', 'stack trace line numbers/path names like 401/auth/rate-limit must not trigger quota/auth cooldown');
    const healthAfterStack = await daemonRequest('/health', { action: 'status' });
    assert.notEqual(healthAfterStack.agents.claude.status, 'cooldown');
    assert.equal(healthAfterStack.agents.claude.cooldownUntil, 0);
    await daemonRequest('/health', { action: 'reset' });
    for (let i = 0; i < 3; i++) {
      const dProto = await daemonRequest('/dispatch', { task: `RPC_ERROR ${i}`, role: 'implement', cwd: workspace, hostSessionToken: 'host-proto' });
      const sProto = await waitTerminal(dProto.taskId, 'host-proto');
      assert.equal(sProto.state, 'failed', JSON.stringify(sProto.error));
      assert.equal(sProto.error?.code, 'ACP_PROTOCOL_ERROR');
    }
    const healthOpen = await daemonRequest('/health', { action: 'status' });
    assert.equal(healthOpen.agents.claude.status, 'error', 'agent-level failures must still open circuit');
    assert.match(healthOpen.agents.claude.hint, /reset agent=claude/);
    const dBlocked = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'host-proto' });
    const sBlocked = await waitTerminal(dBlocked.taskId, 'host-proto');
    assert.equal(sBlocked.error?.code, 'AGENT_UNAVAILABLE');
    const resetSingle = await daemonRequest('/health', { action: 'reset', agent: 'claude' });
    assert.equal(resetSingle.ok, true);
    assert.equal(resetSingle.agent, 'claude');
    await assert.rejects(() => daemonRequest('/health', { action: 'reset', agent: 'missing-agent' }), (err) => err.status === 404);
    const health = await daemonRequest('/health', null, { method: 'GET' });
    assert.equal(health.ok, true);
    assert.equal(health.agents.claude.available, true);
    const healthStatus = await daemonRequest('/health', { action: 'status' });
    assert.equal(healthStatus.agents.claude.status, 'ok');
    assert.equal(healthStatus.agents.claude.binary, process.execPath);
    assert.equal(healthStatus.agents.claude.available, true);
    assert.equal(healthStatus.agents.claude.workerAgent, 'orchestrator-worker');
    assert.equal(healthStatus.agents.claude.permissionProfile, 'workspace-write');
    assert.ok(Array.isArray(healthStatus.agents.claude.warnings) && healthStatus.agents.claude.warnings.length > 0);
    assert.equal(typeof healthStatus.agents.claude.hint, 'string');
    const healthOne = await daemonRequest('/health', { action: 'status', agent: 'claude' });
    assert.deepEqual(Object.keys(healthOne.agents), ['claude']);
    await assert.rejects(() => daemonRequest('/health', { action: 'status', agent: 'missing-agent' }), (err) => err.status === 404);
    const reset = await daemonRequest('/health', { action: 'reset' });
    assert.equal(reset.ok, true);
    const jobs = await daemonRequest('/jobs', { hostSessionToken: 'host-a' });
    assert.ok(jobs.jobs.length >= 4);
    const fakeLog = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(fakeLog.some((e) => e.type === 'session_new' && e.envLeak), false, 'worker must not inherit unrelated host env secrets');
    assert.equal(fakeLog.some((e) => e.type === 'session_new' && e.readonlyEnv !== null), false, 'worker must not receive REVIEW_GATE_READONLY');
    const probe = await daemonRequest('/health', { action: 'probe' });
    assert.equal(probe.agents.claude.workerAgentsAvailable, true);
    assert.equal(typeof probe.agents.claude.hint, 'string');
    const probeOne = await daemonRequest('/health', { action: 'probe', agent: 'claude' });
    assert.deepEqual(Object.keys(probeOne.agents), ['claude']);
    await assert.rejects(() => daemonRequest('/health', { action: 'probe', agent: 'missing-agent' }), (err) => err.status === 404);
  } finally {
    try { await daemonRequest('/shutdown', {}); } catch { /* ignore */ }
    delete process.env.TEST_SECRET_LEAK;
    if (prevOrchestratorCache === undefined) delete process.env.ORCHESTRATOR_CACHE_DIR;
    else process.env.ORCHESTRATOR_CACHE_DIR = prevOrchestratorCache;
    if (prevOrchestratorConfig === undefined) delete process.env.ORCHESTRATOR_CONFIG;
    else process.env.ORCHESTRATOR_CONFIG = prevOrchestratorConfig;
  }
});

test('daemon health probe resolves aliases, env roots, and non-Claude session config', async () => {
  const workspace = tempDir('daemon-health-workspace');
  const cache = tempDir('daemon-health-cache');
  const logPath = path.join(cache, 'fake-acp.log');
  const configPath = path.join(cache, 'orchestrator.json');
  const codexHome = tempDir('daemon-health-codex-home');
  const ompHome = tempDir('daemon-health-omp-home');
  const xdgConfig = tempDir('daemon-health-xdg');
  const geminiConfig = tempDir('daemon-health-gemini');
  for (const worker of ['orchestrator-worker', 'orchestrator-researcher']) {
    fs.mkdirSync(path.join(codexHome, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'agents', `${worker}.toml`), 'name = "test"\n', 'utf8');
    fs.mkdirSync(path.join(ompHome, 'agent', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(ompHome, 'agent', 'agents', `${worker}.md`), `name: ${worker}\n`, 'utf8');
    fs.mkdirSync(path.join(xdgConfig, 'opencode', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(xdgConfig, 'opencode', 'agents', `${worker}.md`), `name: ${worker}\n`, 'utf8');
    fs.mkdirSync(path.join(geminiConfig, 'agents', worker), { recursive: true });
    fs.writeFileSync(path.join(geminiConfig, 'agents', worker, 'agent.md'), `name: ${worker}\n`, 'utf8');
  }
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'a', 'utf8');
  const agentEntry = (extra = {}) => ({
    enabled: true,
    acp: { bin: process.execPath, args: [FAKE_ACP] },
    env: { FAKE_ACP_WORKSPACE: workspace, FAKE_ACP_LOG: logPath },
    workerAgent: 'orchestrator-worker',
    permissionProfile: 'workspace-write',
    mcp: { mode: 'off' },
    ...extra
  });
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    enabled: true,
    agents: {
      claude: agentEntry(),
      'codex-cli': agentEntry({ mode: 'workspace-write' }),
      omp: agentEntry({ mode: 'default', acp: { bin: process.execPath, args: [FAKE_ACP, '--agent-name', 'orchestrator-worker', '--tools', 'read,grep,glob,edit,write,bash', '--approval-mode', 'always-ask'] } }),
      opencode: agentEntry({ mode: 'orchestrator-worker' }),
      'antigravity-cli': agentEntry({ mode: 'default' })
    },
    roles: {
      implement: { agent: 'orchestrator-worker', permissionProfile: 'workspace-write' },
      research: { agent: 'orchestrator-researcher', permissionProfile: 'readonly' },
      plan: { agent: 'orchestrator-researcher', permissionProfile: 'readonly' }
    },
    permissions: { workspaceOnly: true, denyPaths: ['.env', '**/*.pem'], denyShellPatterns: ['rm\\s+-rf'] },
    timeouts: { initMs: 15000, taskMs: 30000, stallMs: 15000, waitMaxMs: 5000, cancelGraceMs: 1000 },
    sessionReuse: { enabled: true, maxRounds: 20, idleTimeoutMinutes: 30 }
  }, null, 2), 'utf8');
  const envKeys = ['ORCHESTRATOR_CACHE_DIR', 'ORCHESTRATOR_CONFIG', 'CODEX_HOME', 'OMP_HOME', 'OMP_PROFILE', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'GEMINI_CONFIG_DIR', 'ANTIGRAVITY_CONFIG_DIR'];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.ORCHESTRATOR_CACHE_DIR = cache;
  process.env.ORCHESTRATOR_CONFIG = configPath;
  process.env.CODEX_HOME = codexHome;
  process.env.OMP_HOME = ompHome;
  delete process.env.OMP_PROFILE;
  delete process.env.OPENCODE_CONFIG_DIR;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.GEMINI_CONFIG_DIR = geminiConfig;
  delete process.env.ANTIGRAVITY_CONFIG_DIR;
  const { daemonRequest } = await import('../orchestrator/daemon-client.mjs');
  const W = ['done', 'failed', 'cancelled', 'stalled', 'interrupted', 'expired'];
  async function waitTerminal(taskId, hostSessionToken) {
    for (let i = 0; i < 30; i++) {
      const s = await daemonRequest('/wait', { taskId, hostSessionToken, waitMs: 1000 });
      if (W.includes(s.state)) return s;
    }
    throw new Error('job did not finish');
  }
  try {
    const probe = await daemonRequest('/health', { action: 'probe' });
    for (const [name, expectedMode] of [['claude', 'default'], ['codex-cli', 'workspace-write'], ['omp', 'default'], ['opencode', 'orchestrator-worker'], ['antigravity-cli', 'default']]) {
      assert.equal(probe.agents[name].workerAgentsAvailable, true, `${name} worker definitions should be found via env root`);
      assert.equal(probe.agents[name].modeDefault, expectedMode, `${name} modeDefault`);
      assert.ok(probe.agents[name].requiredWorkers.includes('orchestrator-worker'));
      assert.ok(probe.agents[name].requiredWorkers.includes('orchestrator-researcher'));
    }
    const probeAlias = await daemonRequest('/health', { action: 'probe', agent: 'codex' });
    assert.deepEqual(Object.keys(probeAlias.agents), ['codex-cli']);
    const statusAgy = await daemonRequest('/health', { action: 'status', agent: 'agy' });
    assert.deepEqual(Object.keys(statusAgy.agents), ['antigravity-cli']);
    const resetAlias = await daemonRequest('/health', { action: 'reset', agent: 'codex' });
    assert.equal(resetAlias.agent, 'codex-cli');

    const claudeJob = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'host-health' });
    const claudeDone = await waitTerminal(claudeJob.taskId, 'host-health');
    assert.equal(claudeDone.state, 'done');
    const codexJob = await daemonRequest('/dispatch', { task: 'just reply', role: 'research', agent: 'codex', cwd: workspace, hostSessionToken: 'host-health' });
    const codexDone = await waitTerminal(codexJob.taskId, 'host-health');
    assert.equal(codexDone.state, 'done');
    assert.equal(codexDone.agent, 'codex-cli');
    const ompJob = await daemonRequest('/dispatch', { task: 'just reply', role: 'research', agent: 'omp', cwd: workspace, hostSessionToken: 'host-health' });
    const ompDone = await waitTerminal(ompJob.taskId, 'host-health');
    assert.equal(ompDone.state, 'done');
    assert.equal(ompDone.agent, 'omp');

    const sessionLogs = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line)).filter((entry) => entry.type === 'session_new');
    assert.ok(sessionLogs.some((entry) => entry.agent === 'orchestrator-worker'), 'Claude must receive session config agent');
    assert.ok(sessionLogs.filter((entry) => entry.agent === 'default' && entry.mode === 'default').length >= 2, 'non-Claude agents must not receive Claude session agent config');
  } finally {
    try { await daemonRequest('/shutdown', {}); } catch { /* ignore */ }
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
});

test('daemon surfaces truncated snapshots and classifies spawn/protocol failures', async () => {
  const workspace = tempDir('daemon-trunc-workspace');
  const cache = tempDir('daemon-trunc-cache');
  const logPath = path.join(cache, 'fake-acp.log');
  const configPath = path.join(cache, 'orchestrator.json');
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'a', 'utf8');
  fs.writeFileSync(path.join(workspace, 'b.txt'), 'b', 'utf8');
  fs.writeFileSync(path.join(workspace, '.gitignore'), 'node_modules/\nignored-dir/\n', 'utf8');
  fs.mkdirSync(path.join(workspace, 'node_modules/pkg'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'node_modules/pkg/index.js'), 'ignored 1', 'utf8');
  fs.writeFileSync(path.join(workspace, 'node_modules/pkg/other.js'), 'ignored 2', 'utf8');
  fs.mkdirSync(path.join(workspace, 'ignored-dir'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'ignored-dir/big1.log'), '1', 'utf8');
  fs.writeFileSync(path.join(workspace, 'ignored-dir/big2.log'), '2', 'utf8');
  fs.writeFileSync(path.join(workspace, 'ignored-dir/big3.log'), '3', 'utf8');
  const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: workspace, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  git('init');
  git('-c', 'user.email=orch-test@example.invalid', '-c', 'user.name=Orchestrator Test', 'add', '.gitignore');
  git('-c', 'user.email=orch-test@example.invalid', '-c', 'user.name=Orchestrator Test', 'commit', '-m', 'base');
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    enabled: true,
    agents: {
      claude: {
        enabled: true,
        acp: { bin: process.execPath, args: [FAKE_ACP] },
        env: { FAKE_ACP_WORKSPACE: workspace, FAKE_ACP_LOG: logPath },
        workerAgent: 'orchestrator-worker',
        permissionProfile: 'workspace-write',
        mcp: { mode: 'off' }
      }
    },
    roles: {
      implement: { agent: 'orchestrator-worker', permissionProfile: 'workspace-write' }
    },
    permissions: { workspaceOnly: true, denyPaths: ['.env'] },
    timeouts: { initMs: 15000, taskMs: 30000, stallMs: 15000, waitMaxMs: 5000, cancelGraceMs: 1000 },
    limit: { maxJobs: 10, snapshotMaxFiles: 2 }
  }, null, 2), 'utf8');
  const prevCache = process.env.ORCHESTRATOR_CACHE_DIR;
  const prevConfig = process.env.ORCHESTRATOR_CONFIG;
  process.env.ORCHESTRATOR_CACHE_DIR = cache;
  process.env.ORCHESTRATOR_CONFIG = configPath;
  const { daemonRequest } = await import('../orchestrator/daemon-client.mjs');
  const terminal = ['done', 'failed', 'cancelled', 'stalled', 'interrupted', 'expired'];
  async function waitTerminal(taskId, token) {
    for (let i = 0; i < 30; i++) {
      const s = await daemonRequest('/wait', { taskId, hostSessionToken: token, waitMs: 1000 });
      if (terminal.includes(s.state)) return s;
    }
    throw new Error('job did not finish');
  }
  try {
    const d = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'host-trunc' });
    const s = await waitTerminal(d.taskId, 'host-trunc');
    assert.equal(s.state, 'done', JSON.stringify(s.error));
    assert.deepEqual(s.changedFiles, []);
    assert.ok((s.warnings || []).some((w) => /ignored-directory snapshot incomplete/i.test(w)), 'ignored dirs have a separate budget; huge ignored trees must not truncate the main snapshot');
    assert.equal((s.warnings || []).some((w) => /changedFiles\/deletedFiles skipped/i.test(w)), false);
    assert.ok(markers.readMarkers(workspace).some((m) => m.hostSessionToken === 'host-trunc' && m.incomplete === true), 'incomplete ignored snapshot must still write an incomplete marker');
    const dTrunc = await daemonRequest('/dispatch', { task: 'WRITE_PATH:c.txt\nCONTENT:c', role: 'implement', cwd: workspace, hostSessionToken: 'host-trunc' });
    const sTrunc = await waitTerminal(dTrunc.taskId, 'host-trunc');
    assert.equal(sTrunc.state, 'done', JSON.stringify(sTrunc.error));
    assert.deepEqual(sTrunc.changedFiles, []);
    assert.ok((sTrunc.warnings || []).some((w) => /file count exceeded 2/i.test(w)), JSON.stringify(sTrunc.warnings));
    assert.ok((sTrunc.warnings || []).some((w) => /changedFiles\/deletedFiles skipped/i.test(w)), JSON.stringify(sTrunc.warnings));
    assert.ok(markers.readMarkers(workspace).some((m) => m.hostSessionToken === 'host-trunc' && m.incomplete === true && /file count exceeded/.test(String(m.incompleteReason || ''))), 'truncated snapshot with empty delta must still write an incomplete marker');
    const dSpawn = await daemonRequest('/dispatch', { task: 'SPAWN_FAIL', role: 'implement', cwd: workspace, hostSessionToken: 'host-trunc' });
    const sSpawn = await waitTerminal(dSpawn.taskId, 'host-trunc');
    assert.equal(sSpawn.state, 'failed');
    assert.equal(sSpawn.error?.code, 'ACP_SPAWN_ERROR', JSON.stringify(sSpawn.error));
  } finally {
    try { await daemonRequest('/shutdown', {}); } catch { /* ignore */ }
    if (prevCache === undefined) delete process.env.ORCHESTRATOR_CACHE_DIR;
    else process.env.ORCHESTRATOR_CACHE_DIR = prevCache;
    if (prevConfig === undefined) delete process.env.ORCHESTRATOR_CONFIG;
    else process.env.ORCHESTRATOR_CONFIG = prevConfig;
  }
});

test('role candidates require agent and model and resolve per-candidate runtime', () => {
  const baseAgents = {
    claude: { enabled: true, acp: { bin: 'claude-agent-acp', args: [] }, workerAgent: 'orchestrator-worker', permissionProfile: 'workspace-write', model: '', effort: '' },
    codex: { enabled: true, acp: { bin: 'codex-acp', args: [] }, workerAgent: 'orchestrator-worker', permissionProfile: 'workspace-write', model: 'gpt-5.4', effort: '' }
  };
  const cfg = {
    version: 1,
    agents: baseAgents,
    roles: {
      implement: {
        workerAgent: 'orchestrator-worker',
        permissionProfile: 'workspace-write',
        candidates: [
          { agent: 'claude', model: 'inherit', effort: 'high' },
          { agent: 'codex', model: 'gpt-5.4' }
        ]
      },
      custom: {
        workerAgent: 'orchestrator-worker',
        permissionProfile: 'workspace-write',
        candidates: [{ agent: 'codex', model: 'inherit' }]
      }
    }
  };
  const candidates = getRoleCandidates(cfg, 'implement');
  assert.deepEqual(candidates, [
    { agent: 'claude', model: 'inherit', effort: 'high' },
    { agent: 'codex', model: 'gpt-5.4', effort: '' }
  ]);
  const inherited = resolveRoleWorker(cfg, 'implement', candidates[0]);
  assert.equal(inherited.agent, 'claude');
  assert.equal(inherited.model, '');
  assert.equal(inherited.effort, 'high');
  const codex = resolveRoleWorker(cfg, 'implement', candidates[1]);
  assert.equal(codex.agent, 'codex');
  assert.equal(codex.model, 'gpt-5.4');
  const custom = resolveRoleWorker(cfg, 'custom', getRoleCandidates(cfg, 'custom')[0]);
  assert.equal(custom.model, 'gpt-5.4', 'inherit must use the agent default model');
  assert.throws(() => getRoleCandidates({ ...cfg, roles: { implement: { candidates: [{ agent: 'claude' }] } } }, 'implement'), /model is required/);
  assert.throws(() => getRoleCandidates({ ...cfg, roles: { implement: { candidates: [{ model: 'x' }] } } }, 'implement'), /agent is required/);
  assert.throws(() => getRoleCandidates({ ...cfg, roles: { implement: { candidates: [{ agent: 'missing', model: 'x' }] } } }, 'implement'), /unknown agent/);
  assert.throws(() => getRoleCandidates({ ...cfg, roles: { implement: { candidates: [] } } }, 'implement'), /at least one candidate/);
  assert.throws(() => getRoleCandidates({ ...cfg, roles: { implement: { candidates: 'claude' } } }, 'implement'), /must be an array/);
  const disabledCfg = { ...cfg, agents: { ...baseAgents, codex: { ...baseAgents.codex, enabled: false } } };
  assert.deepEqual(getRoleCandidates(disabledCfg, 'implement').map((c) => c.agent), ['claude'], 'disabled candidates are skipped, not fatal');
  assert.throws(() => getRoleCandidates({ ...cfg, agents: { ...baseAgents, claude: { ...baseAgents.claude, enabled: false }, codex: { ...baseAgents.codex, enabled: false } } }, 'implement'), /no enabled candidates/);
  const badCfgPath = path.join(tempDir('config-invalid'), 'orchestrator.json');
  fs.writeFileSync(badCfgPath, JSON.stringify({ version: 1, roles: { implement: { candidates: [{ agent: 'ghost', model: 'x' }] } } }), 'utf8');
  assert.throws(() => loadConfig(badCfgPath), /unknown agent/i, 'invalid roles must fail at load time');
  const writableCustom = buildWorkerPrompt({ role: 'refactor', permissionProfile: 'workspace-write', task: 'refactor it' });
  assert.match(writableCustom, /Role: implementer \(workspace-write\)/, 'custom writable roles must not get the read-only role line');
  const readonlyCustom = buildWorkerPrompt({ role: 'audit', permissionProfile: 'readonly', task: 'audit it' });
  assert.match(readonlyCustom, /Role: read-only researcher\/planner/);
  const longHandoff = buildHandoff({
    attempts: [{ agent: 'claude', code: 'ACP_ERROR', message: 'boom' }],
    changedFiles: Array.from({ length: 120 }, (_, i) => `src/very/long/path/file-${i}.js`),
    partialText: `HEAD-${'x'.repeat(3000)}-TAIL-MARKER`,
    maxChars: 1200
  });
  assert.match(longHandoff, /TAIL-MARKER/, 'partial output tail must survive handoff truncation');
  assert.ok(longHandoff.length <= 1200);
});

test('daemon failover rotates candidates, keeps sticky session, hands off context, and reports all-failed', async () => {
  const workspace = tempDir('daemon-failover-workspace');
  const cache = tempDir('daemon-failover-cache');
  const logPath = path.join(cache, 'fake-acp.log');
  const configPath = path.join(cache, 'orchestrator.json');
  const baseEnv = { FAKE_ACP_WORKSPACE: workspace, FAKE_ACP_LOG: logPath };
  const agentEntry = (env, extra = {}) => ({
    enabled: true,
    acp: { bin: process.execPath, args: [FAKE_ACP] },
    env: { ...baseEnv, ...env },
    workerAgent: 'orchestrator-worker',
    permissionProfile: 'workspace-write',
    mcp: { mode: 'off' },
    ...extra
  });
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    enabled: true,
    agents: {
      claude: agentEntry({ FAKE_ACP_FAIL: 'quota' }),
      codex: agentEntry({ FAKE_ACP_FAIL_AFTER_WRITE: '1' }, { mode: 'workspace-write' }),
      omp: agentEntry({}, { mode: 'default' })
    },
    roles: {
      implement: {
        workerAgent: 'orchestrator-worker',
        permissionProfile: 'workspace-write',
        candidates: [
          { agent: 'claude', model: 'inherit' },
          { agent: 'codex', model: 'gpt-5.4' },
          { agent: 'omp', model: 'inherit' }
        ]
      },
      customwrite: {
        workerAgent: 'orchestrator-worker',
        permissionProfile: 'workspace-write',
        candidates: [
          { agent: 'codex', model: 'gpt-5.4' }
        ]
      }
    },
    failover: { enabled: true, handoffEnabled: true, handoffMaxChars: 6000 },
    permissions: { workspaceOnly: true, denyPaths: ['.env', '**/*.pem'], denyShellPatterns: ['rm\\s+-rf'] },
    timeouts: { initMs: 15000, taskMs: 30000, stallMs: 15000, waitMaxMs: 5000, cancelGraceMs: 1000 },
    sessionReuse: { enabled: true, maxRounds: 20, idleTimeoutMinutes: 30, sticky: true }
  }, null, 2), 'utf8');
  const prevCache = process.env.ORCHESTRATOR_CACHE_DIR;
  const prevConfig = process.env.ORCHESTRATOR_CONFIG;
  process.env.ORCHESTRATOR_CACHE_DIR = cache;
  process.env.ORCHESTRATOR_CONFIG = configPath;
  const { daemonRequest } = await import('../orchestrator/daemon-client.mjs');
  const terminal = ['done', 'failed', 'cancelled', 'stalled', 'interrupted', 'expired'];
  async function waitTerminal(taskId, token) {
    for (let i = 0; i < 30; i++) {
      const s = await daemonRequest('/wait', { taskId, hostSessionToken: token, waitMs: 1000 });
      if (terminal.includes(s.state)) return s;
    }
    throw new Error('job did not finish');
  }
  try {
    const d1 = await daemonRequest('/dispatch', {
      task: 'WRITE_PATH:failover.txt\nCONTENT:from-codex',
      role: 'implement',
      cwd: workspace,
      hostSessionToken: 'host-a'
    });
    const s1 = await waitTerminal(d1.taskId, 'host-a');
    assert.equal(s1.state, 'done', JSON.stringify(s1.error));
    assert.equal(s1.agent, 'codex');
    assert.equal(s1.model, 'gpt-5.4');
    assert.equal(fs.readFileSync(path.join(workspace, 'failover.txt'), 'utf8'), 'from-codex');
    assert.equal(s1.attempts.length, 2);
    assert.equal(s1.attempts[0].agent, 'claude');
    assert.equal(s1.attempts[0].code, 'AGENT_QUOTA');
    assert.equal(s1.attempts[1].agent, 'codex');
    assert.equal(s1.attempts[1].code, 'DONE');
    const stickySaved = JSON.parse(fs.readFileSync(path.join(cache, 'sticky.json'), 'utf8'));
    assert.ok(Object.values(stickySaved.sticky).some((v) => v.agent === 'codex' && v.model === 'gpt-5.4'), 'sticky must record the winning candidate');

    const d2 = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'host-a' });
    const s2 = await waitTerminal(d2.taskId, 'host-a');
    assert.equal(s2.state, 'done', JSON.stringify(s2.error));
    assert.equal(s2.agent, 'codex', 'sticky candidate must be used first for the same host session + role');
    assert.equal(s2.result.reused, true, 'sticky agent session must be reused');
    assert.equal(s2.result.sessionId, s1.result.sessionId);

    const dOverride = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', agent: 'omp', cwd: workspace, hostSessionToken: 'host-a' });
    const sOverride = await waitTerminal(dOverride.taskId, 'host-a');
    assert.equal(sOverride.state, 'done', JSON.stringify(sOverride.error));
    assert.equal(sOverride.agent, 'omp');
    const stickyAfterOverride = JSON.parse(fs.readFileSync(path.join(cache, 'sticky.json'), 'utf8'));
    assert.ok(Object.values(stickyAfterOverride.sticky).some((v) => v.agent === 'codex'), 'per-job override must not overwrite sticky');
    const dAfterOverride = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'host-a' });
    const sAfterOverride = await waitTerminal(dAfterOverride.taskId, 'host-a');
    assert.equal(sAfterOverride.agent, 'codex', 'sticky must remain the last non-override winner');

    const d3 = await daemonRequest('/dispatch', {
      task: 'FAIL_AFTER_WRITE',
      role: 'implement',
      agent: 'codex',
      cwd: workspace,
      hostSessionToken: 'host-b'
    });
    const s3 = await waitTerminal(d3.taskId, 'host-b');
    assert.equal(s3.state, 'done', JSON.stringify(s3.error));
    assert.equal(s3.agent, 'omp');
    assert.deepEqual(s3.attempts.map((a) => `${a.agent}:${a.code}`), ['codex:AGENT_QUOTA', 'claude:AGENT_UNAVAILABLE', 'omp:DONE']);
    assert.ok(s3.changedFiles.includes('handoff-marker.txt'), 'cumulative job diff must include partial work from failed attempt');
    const fakeLog = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const handoffPrompts = fakeLog.filter((e) => e.type === 'prompt' && /Handoff from previous agent/.test(e.text || ''));
    assert.ok(handoffPrompts.length >= 1, 'fallback agent must receive a handoff section');
    assert.ok(handoffPrompts.some((e) => /handoff-marker\.txt/.test(e.text || '') && /Previous attempts/.test(e.text || '')), 'handoff must include changed files and previous attempts');
    assert.ok(handoffPrompts.some((e) => /Last partial output/.test(e.text || '') && /quota exceeded after partial write/.test(e.text || '')), 'handoff must include partial output from the failed attempt');

    const d4 = await daemonRequest('/dispatch', { task: 'FAIL_QUOTA', role: 'implement', cwd: workspace, hostSessionToken: 'host-c' });
    const s4 = await waitTerminal(d4.taskId, 'host-c');
    assert.equal(s4.state, 'failed');
    assert.equal(s4.error?.code, 'ALL_AGENTS_FAILED');
    assert.equal(s4.error?.attempts?.length, 3);
    assert.deepEqual(s4.error.attempts.map((a) => a.agent).sort(), ['claude', 'codex', 'omp']);

    await daemonRequest('/health', { action: 'reset' });
    const d5 = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'host-d' });
    const s5 = await waitTerminal(d5.taskId, 'host-d');
    assert.equal(s5.state, 'done', JSON.stringify(s5.error));
    assert.equal(s5.attempts[0].agent, 'claude', 'previously failed agents must be revisited in rotation');
    assert.equal(s5.agent, 'codex');

    const dCustom = await daemonRequest('/dispatch', { task: 'CUSTOM_ROLE_OK', role: 'customwrite', cwd: workspace, hostSessionToken: 'host-custom' });
    const sCustom = await waitTerminal(dCustom.taskId, 'host-custom');
    assert.equal(sCustom.state, 'done', JSON.stringify(sCustom.error));
    assert.equal(sCustom.agent, 'codex');
    const customPrompts = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l))
      .filter((e) => e.type === 'prompt' && /CUSTOM_ROLE_OK/.test(e.text || ''));
    assert.ok(customPrompts.length >= 1, 'custom role dispatch must reach a worker');
    assert.match(customPrompts.at(-1).text, /Role: implementer \(workspace-write\)/, 'custom writable role must get the implementer prompt role line');
    assert.doesNotMatch(customPrompts.at(-1).text, /Role: read-only researcher/);

    const dCancel = await daemonRequest('/dispatch', { task: 'SLOW_TASK', role: 'implement', cwd: workspace, hostSessionToken: 'host-cancel' });
    let cancelStatus = null;
    for (let i = 0; i < 40; i++) {
      cancelStatus = await daemonRequest('/status', { taskId: dCancel.taskId, hostSessionToken: 'host-cancel' });
      if (cancelStatus.state === 'running' && (cancelStatus.attempts || []).length >= 1) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(cancelStatus.state, 'running');
    await daemonRequest('/cancel', { taskId: dCancel.taskId, hostSessionToken: 'host-cancel' });
    const sCanceled = await waitTerminal(dCancel.taskId, 'host-cancel');
    assert.equal(sCanceled.state, 'cancelled');
    assert.equal(sCanceled.attempts.at(-1).code, 'CANCELLED');
    assert.equal(sCanceled.attempts.some((a) => a.agent === 'omp'), false, 'cancelled job must not fail over to later candidates');
  } finally {
    try { await daemonRequest('/shutdown', {}); } catch { /* ignore */ }
    if (prevCache === undefined) delete process.env.ORCHESTRATOR_CACHE_DIR;
    else process.env.ORCHESTRATOR_CACHE_DIR = prevCache;
    if (prevConfig === undefined) delete process.env.ORCHESTRATOR_CONFIG;
    else process.env.ORCHESTRATOR_CONFIG = prevConfig;
  }
});

test('sticky is invalidated when role policy fingerprint changes', async () => {
  const workspace = tempDir('daemon-sticky-fp-workspace');
  const cache = tempDir('daemon-sticky-fp-cache');
  const logPath = path.join(cache, 'fake-acp.log');
  const configPath = path.join(cache, 'orchestrator.json');
  const baseEnv = { FAKE_ACP_WORKSPACE: workspace, FAKE_ACP_LOG: logPath };
  const agentEntry = (env, extra = {}) => ({
    enabled: true,
    acp: { bin: process.execPath, args: [FAKE_ACP] },
    env: { ...baseEnv, ...env },
    workerAgent: 'orchestrator-worker',
    permissionProfile: 'workspace-write',
    mcp: { mode: 'off' },
    ...extra
  });
  const makeConfig = (permissions) => ({
    version: 1,
    enabled: true,
    agents: {
      claude: agentEntry({ FAKE_ACP_FAIL: 'quota' }),
      codex: agentEntry({}, { mode: 'workspace-write' })
    },
    roles: {
      implement: {
        workerAgent: 'orchestrator-worker',
        permissionProfile: 'workspace-write',
        candidates: [
          { agent: 'claude', model: 'inherit' },
          { agent: 'codex', model: 'gpt-5.4' }
        ]
      }
    },
    permissions,
    timeouts: { initMs: 15000, taskMs: 30000, stallMs: 15000, waitMaxMs: 5000, cancelGraceMs: 1000 },
    sessionReuse: { enabled: true, maxRounds: 20, idleTimeoutMinutes: 30, sticky: true }
  });
  fs.writeFileSync(configPath, JSON.stringify(makeConfig({ workspaceOnly: true, denyPaths: ['.env'] }), null, 2), 'utf8');
  const prevCache = process.env.ORCHESTRATOR_CACHE_DIR;
  const prevConfig = process.env.ORCHESTRATOR_CONFIG;
  process.env.ORCHESTRATOR_CACHE_DIR = cache;
  process.env.ORCHESTRATOR_CONFIG = configPath;
  const { daemonRequest } = await import('../orchestrator/daemon-client.mjs');
  async function waitTerminal(taskId, token) {
    for (let i = 0; i < 30; i++) {
      const s = await daemonRequest('/wait', { taskId, hostSessionToken: token, waitMs: 1000 });
      if (['done', 'failed', 'cancelled', 'stalled', 'interrupted', 'expired'].includes(s.state)) return s;
    }
    throw new Error('job did not finish');
  }
  async function waitStopped(cacheDir) {
    for (let i = 0; i < 60; i++) {
      try {
        const st = JSON.parse(fs.readFileSync(path.join(cacheDir, 'daemon.json'), 'utf8'));
        if (st.stopped) return;
      } catch { /* state not written yet */ }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    const d1 = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'host-sticky' });
    const s1 = await waitTerminal(d1.taskId, 'host-sticky');
    assert.equal(s1.state, 'done', JSON.stringify(s1.error));
    assert.equal(s1.agent, 'codex');
    await daemonRequest('/shutdown', {});
    await waitStopped(cache);
    fs.writeFileSync(configPath, JSON.stringify(makeConfig({ workspaceOnly: true, denyPaths: ['.env'], denyShellPatterns: ['rm\\s+-rf'] }), null, 2), 'utf8');
    const d2 = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'host-sticky' });
    const s2 = await waitTerminal(d2.taskId, 'host-sticky');
    assert.equal(s2.state, 'done', JSON.stringify(s2.error));
    assert.equal(s2.attempts[0].agent, 'claude', 'policy fingerprint change must invalidate sticky so rotation restarts at the primary candidate');
    assert.equal(s2.agent, 'codex');
  } finally {
    try { await daemonRequest('/shutdown', {}); } catch { /* ignore */ }
    if (prevCache === undefined) delete process.env.ORCHESTRATOR_CACHE_DIR;
    else process.env.ORCHESTRATOR_CACHE_DIR = prevCache;
    if (prevConfig === undefined) delete process.env.ORCHESTRATOR_CONFIG;
    else process.env.ORCHESTRATOR_CONFIG = prevConfig;
  }
});

test('readonly role skips a candidate without worker definition and fails over to the next', async () => {
  const workspace = tempDir('daemon-readonly-workspace');
  const cache = tempDir('daemon-readonly-cache');
  const logPath = path.join(cache, 'fake-acp.log');
  const configPath = path.join(cache, 'orchestrator.json');
  const ompHome = tempDir('daemon-readonly-omp-empty');
  const codexHome = tempDir('daemon-readonly-codex-home');
  fs.mkdirSync(path.join(codexHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'agents', 'orchestrator-researcher.toml'), 'name = "orchestrator-researcher"\n', 'utf8');
  const agentEntry = () => ({
    enabled: true,
    acp: { bin: process.execPath, args: [FAKE_ACP] },
    env: { FAKE_ACP_WORKSPACE: workspace, FAKE_ACP_LOG: logPath },
    workerAgent: 'orchestrator-worker',
    permissionProfile: 'workspace-write',
    mcp: { mode: 'off' }
  });
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    enabled: true,
    agents: { omp: agentEntry(), codex: agentEntry() },
    roles: {
      research: {
        workerAgent: 'orchestrator-researcher',
        permissionProfile: 'readonly',
        candidates: [
          { agent: 'omp', model: 'inherit' },
          { agent: 'codex', model: 'inherit' }
        ]
      }
    },
    permissions: { workspaceOnly: true, denyPaths: ['.env'] },
    timeouts: { initMs: 15000, taskMs: 30000, stallMs: 15000, waitMaxMs: 5000, cancelGraceMs: 1000 },
    sessionReuse: { enabled: true, maxRounds: 20, idleTimeoutMinutes: 30, sticky: true }
  }, null, 2), 'utf8');
  const envKeys = ['ORCHESTRATOR_CACHE_DIR', 'ORCHESTRATOR_CONFIG', 'OMP_HOME', 'OMP_PROFILE', 'CODEX_HOME', 'USERPROFILE', 'HOME'];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const emptyHome = tempDir('daemon-readonly-home');
  process.env.ORCHESTRATOR_CACHE_DIR = cache;
  process.env.ORCHESTRATOR_CONFIG = configPath;
  process.env.OMP_HOME = ompHome;
  delete process.env.OMP_PROFILE;
  process.env.CODEX_HOME = codexHome;
  process.env.USERPROFILE = emptyHome;
  process.env.HOME = emptyHome;
  const { daemonRequest } = await import('../orchestrator/daemon-client.mjs');
  async function waitTerminal(taskId, token) {
    for (let i = 0; i < 30; i++) {
      const s = await daemonRequest('/wait', { taskId, hostSessionToken: token, waitMs: 1000 });
      if (['done', 'failed', 'cancelled', 'stalled', 'interrupted', 'expired'].includes(s.state)) return s;
    }
    throw new Error('job did not finish');
  }
  try {
    const d = await daemonRequest('/dispatch', { task: 'just reply', role: 'research', cwd: workspace, hostSessionToken: 'host-ro' });
    const s = await waitTerminal(d.taskId, 'host-ro');
    assert.equal(s.state, 'done', JSON.stringify(s.error));
    assert.equal(s.agent, 'codex');
    assert.deepEqual(s.attempts.map((a) => `${a.agent}:${a.code}`), ['omp:ROLE_CONFIG', 'codex:DONE']);
  } finally {
    try { await daemonRequest('/shutdown', {}); } catch { /* ignore */ }
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
});

test('daemon warm cache refreshes eligible sessions without consuming real round budget', async () => {
  const workspace = tempDir('daemon-warm-workspace');
  const cache = tempDir('daemon-warm-cache');
  const logPath = path.join(cache, 'fake-acp.log');
  const configPath = path.join(cache, 'orchestrator.json');
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'a', 'utf8');
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    enabled: true,
    agents: {
      claude: {
        enabled: true,
        acp: { bin: process.execPath, args: [FAKE_ACP] },
        env: { FAKE_ACP_WORKSPACE: workspace, FAKE_ACP_LOG: logPath, FAKE_ACP_WARM_FAIL_ONCE: '1' },
        workerAgent: 'orchestrator-worker',
        permissionProfile: 'workspace-write',
        mcp: { mode: 'off' }
      }
    },
    roles: {
      implement: { agent: 'orchestrator-worker', permissionProfile: 'workspace-write' }
    },
    permissions: { workspaceOnly: true, denyPaths: ['.env'] },
    timeouts: { initMs: 15000, taskMs: 30000, stallMs: 15000, waitMaxMs: 5000, cancelGraceMs: 1000 },
    sessionReuse: { enabled: true, maxRounds: 2, idleTimeoutMinutes: 30, sticky: true },
    warmCache: {
      enabled: true,
      maxWarmSessions: 1,
      maxConcurrentWarm: 1,
      minIntervalSeconds: 1,
      hostActiveMinutes: 120,
      agents: {
        claude: { enabled: true, ttlMinutes: 0.05, warmIntervalMinutes: 0.01, maxHours: 1, maxWarmRounds: 5 }
      }
    }
  }, null, 2), 'utf8');
  const prevCache = process.env.ORCHESTRATOR_CACHE_DIR;
  const prevConfig = process.env.ORCHESTRATOR_CONFIG;
  process.env.ORCHESTRATOR_CACHE_DIR = cache;
  process.env.ORCHESTRATOR_CONFIG = configPath;
  const wsRoot = canonicalWorkspaceRoot(workspace);
  const pointerKey = process.platform === 'win32' ? wsRoot.toLowerCase() : wsRoot;
  const nowIso = new Date().toISOString();
  fs.writeFileSync(path.join(cache, `host-pointer-${sha256(pointerKey, 16)}.json`), JSON.stringify({
    schemaVersion: 2,
    workspaceRoot: wsRoot,
    sessionId: 'warm-host',
    sessions: { 'warm-host': { ts: nowIso, pid: process.pid } },
    updatedAt: nowIso
  }), 'utf8');
  const { daemonRequest } = await import('../orchestrator/daemon-client.mjs');
  async function waitTerminal(taskId, token) {
    for (let i = 0; i < 30; i++) {
      const s = await daemonRequest('/wait', { taskId, hostSessionToken: token, waitMs: 1000 });
      if (['done', 'failed', 'cancelled', 'stalled', 'interrupted', 'expired'].includes(s.state)) return s;
    }
    throw new Error('job did not finish');
  }
  try {
    const d1 = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'warm-host' });
    const s1 = await waitTerminal(d1.taskId, 'warm-host');
    assert.equal(s1.state, 'done', JSON.stringify(s1.error));
    let warmRounds = 0;
    for (let i = 0; i < 60; i++) {
      const sessions = await daemonRequest('/sessions', { hostSessionToken: 'warm-host' });
      warmRounds = sessions.sessions[0]?.warmRounds || 0;
      if (warmRounds >= 1) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(warmRounds >= 1, 'warm scheduler must recover after a warm failure and refresh automatically');
    const sessionsAfterWarm = await daemonRequest('/sessions', { hostSessionToken: 'warm-host' });
    assert.equal(sessionsAfterWarm.sessions[0].rounds, 1, 'warm turns must not consume the real session round budget');
    const fakeLog = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const warmPrompts = fakeLog.filter((e) => e.type === 'prompt' && /Warm-up check/.test(e.text || ''));
    assert.ok(warmPrompts.length >= 2, 'warm failure must back off then retry successfully');
    assert.ok(warmPrompts[1].at - warmPrompts[0].at >= 1800, 'warm retry after failure must respect backoff interval, not retry immediately');
    const d2 = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'warm-host' });
    const s2 = await waitTerminal(d2.taskId, 'warm-host');
    assert.equal(s2.state, 'done', JSON.stringify(s2.error));
    assert.equal(s2.result.reused, true, 'session must stay reusable after warm turns (maxRounds must only count real rounds)');
    assert.equal(s2.result.sessionId, s1.result.sessionId);
  } finally {
    try { await daemonRequest('/shutdown', {}); } catch { /* ignore */ }
    if (prevCache === undefined) delete process.env.ORCHESTRATOR_CACHE_DIR;
    else process.env.ORCHESTRATOR_CACHE_DIR = prevCache;
    if (prevConfig === undefined) delete process.env.ORCHESTRATOR_CONFIG;
    else process.env.ORCHESTRATOR_CONFIG = prevConfig;
  }
});

test('daemon warm cache enforces disable, active-job yield, and maxWarmRounds guards', async () => {
  const { daemonRequest } = await import('../orchestrator/daemon-client.mjs');
  const prevCache = process.env.ORCHESTRATOR_CACHE_DIR;
  const prevConfig = process.env.ORCHESTRATOR_CONFIG;
  const doneStates = ['done', 'failed', 'cancelled', 'stalled', 'interrupted', 'expired'];
  async function waitTerminal(taskId, token) {
    for (let i = 0; i < 30; i++) {
      const s = await daemonRequest('/wait', { taskId, hostSessionToken: token, waitMs: 1000 });
      if (doneStates.includes(s.state)) return s;
    }
    throw new Error('job did not finish');
  }
  async function waitStopped(cacheDir) {
    for (let i = 0; i < 60; i++) {
      try {
        const st = JSON.parse(fs.readFileSync(path.join(cacheDir, 'daemon.json'), 'utf8'));
        if (st.stopped) return;
      } catch { /* state not written yet */ }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  function writePointer(cache, workspace, tokenOrTokens) {
    const root = canonicalWorkspaceRoot(workspace);
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    const nowIso = new Date().toISOString();
    const tokens = Array.isArray(tokenOrTokens) ? tokenOrTokens : [tokenOrTokens];
    const sessions = Object.fromEntries(tokens.map((t) => [t, { ts: nowIso, pid: process.pid }]));
    fs.writeFileSync(path.join(cache, `host-pointer-${sha256(key, 16)}.json`), JSON.stringify({
      schemaVersion: 2,
      workspaceRoot: root,
      sessionId: tokens[0],
      sessions,
      updatedAt: nowIso
    }), 'utf8');
  }
  async function shutdownIfAlive(cacheDir) {
    try {
      const st = JSON.parse(fs.readFileSync(path.join(cacheDir, 'daemon.json'), 'utf8'));
      if (!st || st.stopped) return;
    } catch { return; }
    try {
      await daemonRequest('/shutdown', {});
      await waitStopped(cacheDir);
    } catch { /* ignore */ }
  }
  function makeConfig(workspace, logPath, warmCache) {
    return {
      version: 1,
      enabled: true,
      agents: {
        claude: {
          enabled: true,
          acp: { bin: process.execPath, args: [FAKE_ACP] },
          env: { FAKE_ACP_WORKSPACE: workspace, FAKE_ACP_LOG: logPath },
          workerAgent: 'orchestrator-worker',
          permissionProfile: 'workspace-write',
          mcp: { mode: 'off' }
        }
      },
      roles: {
        implement: { workerAgent: 'orchestrator-worker', permissionProfile: 'workspace-write' }
      },
      permissions: { workspaceOnly: true, denyPaths: ['.env'] },
      timeouts: { initMs: 15000, taskMs: 30000, stallMs: 15000, waitMaxMs: 5000, cancelGraceMs: 1000 },
      sessionReuse: { enabled: true, maxRounds: 20, idleTimeoutMinutes: 30, sticky: true },
      warmCache
    };
  }
  const warmAgents = (extra = {}) => ({
    claude: { enabled: true, ttlMinutes: 0.05, warmIntervalMinutes: 0.01, maxHours: 1, maxWarmRounds: 5, ...extra }
  });
  const warmLogEntries = (logPath) => fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
    : [];
  try {
    // Part 1: disabled globally
    {
      const workspace = tempDir('daemon-warm-off-workspace');
      const cache = tempDir('daemon-warm-off-cache');
      const logPath = path.join(cache, 'fake-acp.log');
      const configPath = path.join(cache, 'orchestrator.json');
      fs.writeFileSync(configPath, JSON.stringify(makeConfig(workspace, logPath, {
        enabled: false, maxWarmSessions: 1, maxConcurrentWarm: 1, minIntervalSeconds: 1, hostActiveMinutes: 120, agents: warmAgents()
      }), null, 2), 'utf8');
      process.env.ORCHESTRATOR_CACHE_DIR = cache;
      process.env.ORCHESTRATOR_CONFIG = configPath;
      writePointer(cache, workspace, 'warm-off');
      const d = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'warm-off' });
      const s = await waitTerminal(d.taskId, 'warm-off');
      assert.equal(s.state, 'done', JSON.stringify(s.error));
      await new Promise((r) => setTimeout(r, 1800));
      const sessions = await daemonRequest('/sessions', { hostSessionToken: 'warm-off' });
      assert.equal(sessions.sessions[0]?.warmRounds || 0, 0);
      assert.equal(warmLogEntries(logPath).some((e) => e.type === 'prompt' && /Warm-up check/.test(e.text || '')), false, 'disabled warm cache must never send warm prompts');
      await daemonRequest('/shutdown', {});
      await waitStopped(cache);
    }
    // Part 2: warm must yield while a real job is active, then resume after it finishes
    {
      const workspace = tempDir('daemon-warm-active-workspace');
      const cache = tempDir('daemon-warm-active-cache');
      const logPath = path.join(cache, 'fake-acp.log');
      const configPath = path.join(cache, 'orchestrator.json');
      fs.writeFileSync(configPath, JSON.stringify(makeConfig(workspace, logPath, {
        enabled: true, maxWarmSessions: 1, maxConcurrentWarm: 1, minIntervalSeconds: 1, hostActiveMinutes: 120, agents: warmAgents()
      }), null, 2), 'utf8');
      process.env.ORCHESTRATOR_CACHE_DIR = cache;
      process.env.ORCHESTRATOR_CONFIG = configPath;
      writePointer(cache, workspace, 'warm-active');
      const d1 = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'warm-active' });
      const s1 = await waitTerminal(d1.taskId, 'warm-active');
      assert.equal(s1.state, 'done', JSON.stringify(s1.error));
      const d2 = await daemonRequest('/dispatch', { task: 'DELAY_OK', role: 'implement', cwd: workspace, hostSessionToken: 'warm-active' });
      await new Promise((r) => setTimeout(r, 2200));
      const during = await daemonRequest('/sessions', { hostSessionToken: 'warm-active' });
      assert.equal(during.sessions[0]?.warmRounds || 0, 0, 'warm must not run while a real job is active');
      assert.equal(warmLogEntries(logPath).some((e) => e.type === 'prompt' && /Warm-up check/.test(e.text || '')), false, 'no warm prompt during active job');
      const s2 = await waitTerminal(d2.taskId, 'warm-active');
      assert.equal(s2.state, 'done', JSON.stringify(s2.error));
      let warmRounds = 0;
      for (let i = 0; i < 24; i++) {
        const sessions = await daemonRequest('/sessions', { hostSessionToken: 'warm-active' });
        warmRounds = sessions.sessions[0]?.warmRounds || 0;
        if (warmRounds >= 1) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.ok(warmRounds >= 1, 'warm must resume after active job finishes');
      await daemonRequest('/shutdown', {});
      await waitStopped(cache);
    }
    // Part 3: maxWarmRounds cap stops further warming
    {
      const workspace = tempDir('daemon-warm-cap-workspace');
      const cache = tempDir('daemon-warm-cap-cache');
      const logPath = path.join(cache, 'fake-acp.log');
      const configPath = path.join(cache, 'orchestrator.json');
      fs.writeFileSync(configPath, JSON.stringify(makeConfig(workspace, logPath, {
        enabled: true, maxWarmSessions: 1, maxConcurrentWarm: 1, minIntervalSeconds: 1, hostActiveMinutes: 120, agents: warmAgents({ maxWarmRounds: 1 })
      }), null, 2), 'utf8');
      process.env.ORCHESTRATOR_CACHE_DIR = cache;
      process.env.ORCHESTRATOR_CONFIG = configPath;
      writePointer(cache, workspace, 'warm-cap');
      const d = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'warm-cap' });
      const s = await waitTerminal(d.taskId, 'warm-cap');
      assert.equal(s.state, 'done', JSON.stringify(s.error));
      let warmRounds = 0;
      for (let i = 0; i < 24; i++) {
        const sessions = await daemonRequest('/sessions', { hostSessionToken: 'warm-cap' });
        warmRounds = sessions.sessions[0]?.warmRounds || 0;
        if (warmRounds >= 1) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.equal(warmRounds, 1);
      const capPromptCount = warmLogEntries(logPath).filter((e) => e.type === 'prompt' && /Warm-up check/.test(e.text || '')).length;
      await new Promise((r) => setTimeout(r, 2300));
      const sessionsAfter = await daemonRequest('/sessions', { hostSessionToken: 'warm-cap' });
      assert.equal(sessionsAfter.sessions[0]?.warmRounds || 0, 1, 'warm must stop once maxWarmRounds is reached');
      const afterCount = warmLogEntries(logPath).filter((e) => e.type === 'prompt' && /Warm-up check/.test(e.text || '')).length;
      assert.equal(afterCount, capPromptCount, 'no extra warm prompts after maxWarmRounds cap');
      await daemonRequest('/shutdown', {});
      await waitStopped(cache);
    }
    // Part 4: maxWarmSessions selects only the most recently used session
    {
      const workspace = tempDir('daemon-warm-session-cap-workspace');
      const cache = tempDir('daemon-warm-session-cap-cache');
      const logPath = path.join(cache, 'fake-acp.log');
      const configPath = path.join(cache, 'orchestrator.json');
      fs.writeFileSync(configPath, JSON.stringify(makeConfig(workspace, logPath, {
        enabled: true, maxWarmSessions: 1, maxConcurrentWarm: 1, minIntervalSeconds: 1, hostActiveMinutes: 120, agents: warmAgents()
      }), null, 2), 'utf8');
      process.env.ORCHESTRATOR_CACHE_DIR = cache;
      process.env.ORCHESTRATOR_CONFIG = configPath;
      writePointer(cache, workspace, ['warm-a', 'warm-b']);
      const dA = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'warm-a' });
      const sA = await waitTerminal(dA.taskId, 'warm-a');
      assert.equal(sA.state, 'done', JSON.stringify(sA.error));
      await new Promise((r) => setTimeout(r, 120));
      const dB = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'warm-b' });
      const sB = await waitTerminal(dB.taskId, 'warm-b');
      assert.equal(sB.state, 'done', JSON.stringify(sB.error));
      let warmB = 0;
      for (let i = 0; i < 20; i++) {
        const sessionsB = await daemonRequest('/sessions', { hostSessionToken: 'warm-b' });
        warmB = sessionsB.sessions[0]?.warmRounds || 0;
        if (warmB >= 1) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.ok(warmB >= 1, 'most recent session must be warmed');
      const sessionsA = await daemonRequest('/sessions', { hostSessionToken: 'warm-a' });
      assert.equal(sessionsA.sessions[0]?.warmRounds || 0, 0, 'maxWarmSessions=1 must leave older sessions unwarmed');
      await daemonRequest('/shutdown', {});
      await waitStopped(cache);
    }
    // Part 5: minFreeMemMB guard skips warming
    {
      const workspace = tempDir('daemon-warm-mem-workspace');
      const cache = tempDir('daemon-warm-mem-cache');
      const logPath = path.join(cache, 'fake-acp.log');
      const configPath = path.join(cache, 'orchestrator.json');
      fs.writeFileSync(configPath, JSON.stringify(makeConfig(workspace, logPath, {
        enabled: true, maxWarmSessions: 1, maxConcurrentWarm: 1, minIntervalSeconds: 1, hostActiveMinutes: 120, minFreeMemMB: 999999999, agents: warmAgents()
      }), null, 2), 'utf8');
      process.env.ORCHESTRATOR_CACHE_DIR = cache;
      process.env.ORCHESTRATOR_CONFIG = configPath;
      writePointer(cache, workspace, 'warm-mem');
      const d = await daemonRequest('/dispatch', { task: 'just reply', role: 'implement', cwd: workspace, hostSessionToken: 'warm-mem' });
      const s = await waitTerminal(d.taskId, 'warm-mem');
      assert.equal(s.state, 'done', JSON.stringify(s.error));
      await new Promise((r) => setTimeout(r, 1800));
      const sessions = await daemonRequest('/sessions', { hostSessionToken: 'warm-mem' });
      assert.equal(sessions.sessions[0]?.warmRounds || 0, 0, 'minFreeMemMB guard must skip warming');
      assert.equal(warmLogEntries(logPath).some((e) => e.type === 'prompt' && /Warm-up check/.test(e.text || '')), false);
      await daemonRequest('/shutdown', {});
      await waitStopped(cache);
    }
  } finally {
    const curCache = process.env.ORCHESTRATOR_CACHE_DIR;
    if (curCache) await shutdownIfAlive(curCache);
    if (prevCache === undefined) delete process.env.ORCHESTRATOR_CACHE_DIR;
    else process.env.ORCHESTRATOR_CACHE_DIR = prevCache;
    if (prevConfig === undefined) delete process.env.ORCHESTRATOR_CONFIG;
    else process.env.ORCHESTRATOR_CONFIG = prevConfig;
  }
});
