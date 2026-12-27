// tests/engine.test.mjs - unit + integration tests for the setup engine.
// Run with: node --test tests/
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as M from '../core/lib/manifest.mjs';
import * as R from '../core/lib/render.mjs';
import * as U from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE = path.join(ROOT, 'core', 'engine.mjs');
const TMP_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sac-engine-test-')));

after(() => {
  if (fs.existsSync(TMP_ROOT)) U.trash(TMP_ROOT);
});

function tempHome() {
  return fs.mkdtempSync(path.join(TMP_ROOT, 'sac-test-'));
}

function hasEmptyInsertBlock(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(\s*)- insert:\s*(?:#.*)?$/);
    if (!match) continue;
    const headerIndent = match[1].length;
    let hasItem = false;
    for (let j = i + 1; j < lines.length; j++) {
      const trimmed = lines[j].trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = (lines[j].match(/^\s*/) || [''])[0].length;
      if (indent <= headerIndent) break;
      hasItem = true;
      break;
    }
    if (!hasItem) return true;
  }
  return false;
}

function runEngine(args, home) {
  const temp = path.join(home, 'temp');
  fs.mkdirSync(temp, { recursive: true });
  const envFile = path.join(home, 'empty.env');
  if (!fs.existsSync(envFile)) fs.writeFileSync(envFile, '');
  const env = {
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    PATH: path.join(home, 'bin'),
    SETUP_RESUME_ENV_PATH: path.join(home, 'resume.env')
  };
  const result = spawnSync(process.execPath, ['--require', path.join(ROOT, 'tests', 'engine-process-guard.cjs'), ENGINE, ...args, ...(args.includes('--env-file') ? [] : ['--env-file', envFile])], { env, encoding: 'utf8', timeout: 180000 });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

// ---------------------------------------------------------------- manifests
test('manifests validate and cover every required agent', () => {
  const manifests = M.loadManifests(ROOT);
  const errors = M.validateManifests(manifests);
  assert.deepEqual(errors, []);
  const ids = manifests.agents.agents.map((a) => a.id);
  for (const required of ['omp', 'claude-code', 'opencode', 'codex-cli', 'dsh', 'antigravity-cli', 'goose', 'roo-code']) {
    assert.ok(ids.includes(required), `missing agent ${required}`);
  }
});

test('every agent declares instruction files with existing templates', () => {
  const manifests = M.loadManifests(ROOT);
  for (const agent of manifests.agents.agents) {
    assert.ok(agent.instructionFiles.length > 0, `${agent.id} has no instruction files`);
    for (const file of agent.instructionFiles) {
      assert.ok(file.dest.includes('/'), `${agent.id} dest must be a path`);
      for (const part of file.content) {
        assert.ok(fs.existsSync(path.join(ROOT, 'templates', part)), `missing templates/${part}`);
      }
    }
  }
});

test('omp must not install SYSTEM.md (it replaces the built-in prompt)', () => {
  const manifests = M.loadManifests(ROOT);
  const omp = M.agentById(manifests, 'omp');
  assert.ok(omp.forbiddenFiles.some((f) => f.dest.endsWith('SYSTEM.md')));
  assert.ok(!omp.instructionFiles.some((f) => f.dest.endsWith('SYSTEM.md')));
});

test('company-atlassian stays configured disabled by default; default install uses GitNexus wrapper (keepDisabled)', () => {
  const manifests = M.loadManifests(ROOT);
  const atlassian = manifests.mcp.servers.find((s) => s.id === 'company-atlassian');
  assert.equal(atlassian.default, false, 'company-atlassian must not be selected by default');
  assert.equal(atlassian.keepDisabled, true, 'company-atlassian must remain present as disabled');

  const home = tempHome();
  const res = runEngine(['--target', 'omp', '--yes', '--skip-install', '--force', '--quiet'], home);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const mcp = JSON.parse(fs.readFileSync(path.join(home, '.omp', 'agent', 'mcp.json'), 'utf8')).mcpServers;
  assert.equal(mcp['company-atlassian']?.enabled, false, 'company-atlassian must be written disabled, not removed');
  assert.equal(mcp['company-atlassian']?.command, 'mcp-atlassian');
  assert.ok(mcp.gitnexus, 'gitnexus must stay a default MCP');
  assert.ok(mcp.context7);
  assert.ok(mcp['process-tool']);
  assert.equal(mcp.gitnexus.command, 'node');
  assert.ok(mcp.gitnexus.args.includes('--bin'));
  assert.ok(mcp.gitnexus.args.some((arg) => arg.endsWith(path.join('mcp-servers', 'gitnexus', 'gitnexus-mcp-wrapper.mjs'))));
  for (const name of ['gitnexus-common.mjs', 'gitnexus-auto-index.mjs', 'gitnexus-mcp-wrapper.mjs']) {
    assert.ok(fs.existsSync(path.join(home, 'mcp-servers', 'gitnexus', name)), `${name} must be installed`);
  }
  const autoConfig = JSON.parse(fs.readFileSync(path.join(home, '.gitnexus', 'auto-index.json'), 'utf8'));
  assert.equal(autoConfig.enabled, true);
  assert.ok(autoConfig.exclude.includes('**/node_modules/**'));
});

test('keepDisabled MCP stays present disabled on every adapter, preserves secrets, and enables cleanly', () => {
  const home = tempHome();
  const ompDir = path.join(home, '.omp', 'agent');
  fs.mkdirSync(ompDir, { recursive: true });
  fs.writeFileSync(path.join(ompDir, 'mcp.json'), JSON.stringify({
    mcpServers: {
      'company-atlassian': {
        command: 'mcp-atlassian',
        args: [],
        env: { JIRA_URL: 'https://jira.example.com', JIRA_PERSONAL_TOKEN: 'keep-token' }
      }
    }
  }, null, 2));
  const projectPath = path.join(home, 'projects', 'demo');
  fs.mkdirSync(projectPath, { recursive: true });
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: {},
    projects: { [projectPath]: { disabledMcpServers: ['user-disabled'] } }
  }, null, 2));

  const first = runEngine(['--target', 'all', '--yes', '--skip-install', '--force', '--quiet'], home);
  assert.equal(first.status, 0, first.stderr || first.stdout);

  const omp = JSON.parse(fs.readFileSync(path.join(ompDir, 'mcp.json'), 'utf8')).mcpServers['company-atlassian'];
  assert.equal(omp.enabled, false);
  assert.equal(omp.env.JIRA_URL, 'https://jira.example.com');
  assert.equal(omp.env.JIRA_PERSONAL_TOKEN, 'keep-token');

  const opencode = JSON.parse(fs.readFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), 'utf8')).mcp['company-atlassian'];
  assert.equal(opencode.enabled, false);

  const rooDir = U.isWin
    ? path.join(home, 'AppData', 'Roaming', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings')
    : path.join(home, '.config', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings');
  const roo = JSON.parse(fs.readFileSync(path.join(rooDir, 'mcp_settings.json'), 'utf8')).mcpServers['company-atlassian'];
  assert.equal(roo.disabled, true);

  const agy = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers['company-atlassian'];
  assert.equal(agy.disabled, true);

  const codex = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
  assert.match(codex, /\[mcp_servers\.company-atlassian\]\r?\ncommand = "mcp-atlassian"\r?\nargs = \[\]\r?\nenabled = false/);

  const gooseDir = U.isWin ? path.join(home, 'AppData', 'Roaming', 'Block', 'goose', 'config') : path.join(home, '.config', 'goose');
  const goose = fs.readFileSync(path.join(gooseDir, 'config.yaml'), 'utf8');
  assert.match(goose, /^  company-atlassian:[\s\S]*?^    enabled: false$/m);

  const dsh = fs.readFileSync(path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), 'utf8');
  assert.match(dsh, /- id: mcp-company-atlassian\r?\n      name: "@deepseek-ai\/dsh-mcp-client"\r?\n      disabled: true/);

  const claude = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
  assert.equal(claude.mcpServers['company-atlassian'].disabled, true);
  assert.ok(claude.projects[projectPath].disabledMcpServers.includes('company-atlassian'));
  assert.ok(claude.projects[projectPath].disabledMcpServers.includes('user-disabled'));

  const second = runEngine(['--target', 'all', '--yes', '--skip-install', '--force', '--mcp', 'all', '--memorix', '--quiet'], home);
  assert.equal(second.status, 0, second.stderr || second.stdout);
  const ompOn = JSON.parse(fs.readFileSync(path.join(ompDir, 'mcp.json'), 'utf8')).mcpServers['company-atlassian'];
  assert.equal(ompOn.enabled, undefined, 'selected MCP must be enabled');
  assert.equal(ompOn.env.JIRA_PERSONAL_TOKEN, 'keep-token');
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), 'utf8')).mcp['company-atlassian'].enabled, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(rooDir, 'mcp_settings.json'), 'utf8')).mcpServers['company-atlassian'].disabled, undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers['company-atlassian'].disabled, undefined);
  const codexOn = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
  const codexBlockStart = codexOn.indexOf('[mcp_servers.company-atlassian]');
  const codexBlockEnd = codexOn.indexOf('\n[', codexBlockStart + 1);
  const codexBlock = codexOn.slice(codexBlockStart, codexBlockEnd === -1 ? undefined : codexBlockEnd);
  assert.match(codexBlock, /^enabled = true$/m, 'selected Codex MCP must be enabled');
  assert.ok(!/^enabled = false$/m.test(codexBlock), 'selected Codex MCP must not be disabled');
  const gooseOn = fs.readFileSync(path.join(gooseDir, 'config.yaml'), 'utf8');
  assert.match(gooseOn, /^  company-atlassian:[\s\S]*?^    enabled: true$/m);
  assert.ok(!fs.readFileSync(path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), 'utf8').includes('id: mcp-company-atlassian\n      name: "@deepseek-ai/dsh-mcp-client"\n      disabled: true'));
  const claudeOn = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
  assert.equal(claudeOn.mcpServers['company-atlassian'].disabled, undefined);
  assert.ok(!claudeOn.projects[projectPath].disabledMcpServers.includes('company-atlassian'));
  assert.ok(claudeOn.projects[projectPath].disabledMcpServers.includes('user-disabled'));
});

test('antigravity instruction file lives in ~/.gemini, not in the CLI dir or duplicate config files', () => {
  const manifests = M.loadManifests(ROOT);
  const agy = M.agentById(manifests, 'antigravity-cli');
  const dests = agy.instructionFiles.map((f) => f.dest);
  assert.ok(dests.includes('<geminiDir>/AGENTS.md'));
  assert.ok(!dests.some((d) => d.includes('antigravity-cli/AGENTS.md')));
  const forbidden = agy.forbiddenFiles.map((f) => f.dest);
  for (const dup of ['<dir>/AGENTS.md', '<geminiDir>/GEMINI.md', '<geminiConfig>/GEMINI.md', '<geminiConfig>/AGENTS.md']) {
    assert.ok(forbidden.includes(dup), `antigravity forbiddenFiles must include ${dup}`);
    assert.ok(agy.verify.forbiddenAbsent.includes(dup), `antigravity forbiddenAbsent must include ${dup}`);
  }
});

// ---------------------------------------------------------------- rendering
test('JSON placeholders are escaped (Windows paths must not break JSON)', () => {
  const out = R.substitutePlaceholders('{"p":"__GITNEXUS_PATH__"}', { GITNEXUS_PATH: 'C:\\nvm4w\\x.cmd' }, { json: true });
  assert.equal(JSON.parse(out).p, 'C:\\nvm4w\\x.cmd');
});

test('non-JSON placeholders stay verbatim (markdown backslashes preserved)', () => {
  const out = R.substitutePlaceholders('path=__P__', { P: 'C:\\a\\b' });
  assert.equal(out, 'path=C:\\a\\b');
});

test('OpenCode template has no invisible zero-width characters in model ids', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'templates', 'opencode', 'opencode.json'), 'utf8');
  assert.equal(/[\u200b-\u200f\u2060\ufeff]/.test(raw), false);
});

test('TOML MCP blocks contain command/args/env for every server', () => {
  const blocks = R.tomlMcpBlocks([
    { id: 'a', spec: { command: 'node', args: ['x.js'], env: { K: 'v' } } },
    { id: 'b', spec: { command: 'cmd', args: [], env: {} } }
  ]);
  assert.match(blocks, /\[mcp_servers\.a\]/);
  assert.match(blocks, /\[mcp_servers\.a\.env\]/);
  assert.match(blocks, /args = \["x\.js"\]/);
  assert.match(blocks, /\[mcp_servers\.b\]/);
});

test('YAML MCP blocks are valid list items with stdio transport', () => {
  const blocks = R.yamlMcpBlocks([{ id: 'memorix', spec: { command: 'memorix', args: ['serve'], env: {} } }]);
  assert.match(blocks, /^ {4}- id: mcp-memorix/m, 'insert item, not a top-level override');
  assert.match(blocks, /serverName: memorix/);
  assert.match(blocks, /transport: stdio/);
  assert.match(blocks, /command: "memorix"/);
});
test('yamlGooseExtensions and mergeGooseConfig manage Goose extensions correctly', () => {
  const servers = [{ id: 'gitnexus', spec: { command: 'gitnexus', args: ['mcp'], env: { FOO: 'bar' } } }];
  const rendered = R.yamlGooseExtensions(servers);
  assert.match(rendered, /gitnexus:/);
  assert.match(rendered, /type: stdio/);
  assert.match(rendered, /cmd: "gitnexus"/);
  assert.match(rendered, /FOO: "bar"/);

  const template = 'active_provider: anthropic\n# <<GOOSE_EXTENSIONS>>\n';
  const merged = R.mergeGooseConfig(template, servers);
  assert.match(merged, /extensions:\n  gitnexus:/);

  const existingWithCustom = 'active_provider: anthropic\nextensions:\n  builtin-dev:\n    type: builtin\n  gitnexus:\n    type: stdio\n';
  const updated = R.mergeGooseConfig(existingWithCustom, [], new Set(['gitnexus']));
  assert.match(updated, /builtin-dev:/);
  assert.ok(!updated.includes('gitnexus:'));
});

test('composeInstruction keeps global rules before instructions', () => {
  const text = R.composeInstruction(['A', 'B'], ['C']);
  assert.ok(text.indexOf('A') < text.indexOf('B'));
  assert.ok(text.indexOf('B') < text.indexOf('C'));
});

test('deepMerge keeps user keys and lets the overlay win', () => {
  const merged = R.deepMerge({ keep: 1, same: 'old' }, { same: 'new' });
  assert.equal(merged.keep, 1);
  assert.equal(merged.same, 'new');
});

test('.env loader strips inline comments but keeps quoted values', () => {
  const dir = tempHome();
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, 'A=value # comment\nB="x # y"\nC=\n');
  const vars = U.parseEnvFile(file);
  assert.equal(vars.A, 'value');
  assert.equal(vars.B, 'x # y');
  assert.equal(vars.C, '');
});

test('versionGte compares semantic versions', () => {
  assert.equal(U.versionGte('1.2.3', '1.2.2'), true);
  assert.equal(U.versionGte('1.2.3', '1.10.0'), false);
  assert.equal(U.versionGte('v22.18.0', '22.18.0'), true);
});

// ---------------------------------------------------------------- integration
test('isolated install (mcp none) writes instruction files only and no memorix skills', () => {
  const home = tempHome();
  const res = runEngine(['--target', 'omp', '--yes', '--skip-install', '--force', '--mcp', 'none', '--no-memorix', '--quiet'], home);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(fs.existsSync(path.join(home, '.omp', 'agent', 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(home, '.omp', 'agent', 'RULES.md')));
  assert.ok(!fs.existsSync(path.join(home, '.omp', 'agent', 'SYSTEM.md')), 'SYSTEM.md must never be installed');
  const mcp = JSON.parse(fs.readFileSync(path.join(home, '.omp', 'agent', 'mcp.json'), 'utf8'));
  assert.deepEqual(Object.keys(mcp.mcpServers), ['company-atlassian']);
  assert.equal(mcp.mcpServers['company-atlassian'].enabled, false);
  const skills = fs.readdirSync(path.join(home, '.omp', 'agent', 'skills'));
  assert.equal(skills.filter((s) => s.startsWith('memorix-')).length, 0);
  assert.equal(skills.filter((s) => s.startsWith('gitnexus-')).length, 0);
  assert.ok(skills.length > 0);
  const ompCfg = fs.readFileSync(path.join(home, '.omp', 'agent', 'config.yml'), 'utf8');
  assert.doesNotMatch(ompCfg, /memorix-gate\.ts/, 'memorix-gate extension must stay out of the list when Memorix MCP is not selected');
  assert.match(ompCfg, /^ {2}- ~\/\.omp\/agent\/extensions\/hud-activity\.ts$/m);
});

test('isolated install (mcp all, memorix) writes every manifest MCP on every adapter', () => {
  const home = tempHome();
  const expectedMcp = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest', 'mcp.json'), 'utf8')).servers.length;
  const res = runEngine(['--target', 'all', '--yes', '--skip-install', '--force', '--mcp', 'all', '--memorix', '--quiet'], home);
  assert.equal(res.status, 0, res.stderr);

  const ompMcp = JSON.parse(fs.readFileSync(path.join(home, '.omp', 'agent', 'mcp.json'), 'utf8'));
  assert.equal(Object.keys(ompMcp.mcpServers).length, expectedMcp);
  assert.ok(fs.existsSync(path.join(home, '.omp', 'agent', 'review-gate.json')));
  const ompAdvisorPath = path.join(home, '.omp', 'agent', 'agents', 'advisor-readonly.md');
  assert.ok(fs.existsSync(ompAdvisorPath), 'OMP advisor-readonly.md must be installed');
  const ompAdvisorMd = fs.readFileSync(ompAdvisorPath, 'utf8');
  assert.ok(ompAdvisorMd.includes('name: advisor-readonly'));
  assert.ok(!ompAdvisorMd.includes('- bash'));
  assert.ok(!ompAdvisorMd.includes('- lsp'), 'OMP advisor-readonly.md must not include lsp');
  assert.ok(fs.existsSync(path.join(home, '.omp', 'extensions', 'review-gate.ts')));
  assert.ok(fs.existsSync(path.join(home, '.omp', 'agent', 'skills', 'advisor', 'SKILL.md')));
  const ompCfg = fs.readFileSync(path.join(home, '.omp', 'agent', 'config.yml'), 'utf8');
  assert.match(ompCfg, /^ {2}- ~\/\.omp\/extensions\/memorix-gate\.ts$/m, 'memorix-gate extension is declared when Memorix MCP is selected');
  assert.match(ompCfg, /^ {2}- ~\/\.omp\/agent\/extensions\/hud-activity\.ts$/m);

  const claudeJson = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
  assert.equal(Object.keys(claudeJson.mcpServers).length, expectedMcp);
  const claudeSettings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  const claudePreHooks = (claudeSettings.hooks?.PreToolUse || []).flatMap((g) => (g.hooks || []).map((h) => h.command));
  assert.ok(claudePreHooks.some((cmd) => cmd.includes('review-gate.mjs') && cmd.includes('--pre-tool')), 'Claude settings.json must register review-gate --pre-tool');

  const codex = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
  assert.equal((codex.match(/^\[mcp_servers\.[a-z0-9-]+\]$/gm) || []).length, expectedMcp);
  assert.ok(!codex.includes('CODEX.md'));
  const codexAdvisorPath = path.join(home, '.codex', 'agents', 'advisor-readonly.toml');
  assert.ok(fs.existsSync(codexAdvisorPath), 'Codex advisor-readonly.toml must be installed');
  const codexAdvisorToml = fs.readFileSync(codexAdvisorPath, 'utf8');
  assert.ok(codexAdvisorToml.includes('sandbox_mode = "read-only"'));
  assert.ok(!codexAdvisorToml.includes('shell_tool = false'), 'Codex advisor-readonly.toml must keep shell_tool enabled inside read-only sandbox');
  const codexHooks = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8'));
  const codexPreHooks = (codexHooks.hooks?.PreToolUse || []).flatMap((g) => (g.hooks || []).map((h) => h.command));
  assert.ok(codexPreHooks.some((cmd) => cmd.includes('review-gate.mjs') && cmd.includes('--pre-tool')), 'Codex hooks.json must register review-gate --pre-tool');

  const opencodeAdvisorPath = path.join(home, '.config', 'opencode', 'agents', 'advisor-readonly.md');
  assert.ok(fs.existsSync(opencodeAdvisorPath), 'OpenCode advisor-readonly.md must be installed');
  const opencodeAdvisorMd = fs.readFileSync(opencodeAdvisorPath, 'utf8');
  assert.ok(opencodeAdvisorMd.includes('mode: all'), 'OpenCode advisor-readonly.md must use mode: all');
  assert.ok(opencodeAdvisorMd.includes('- action: list'), 'OpenCode advisor-readonly.md must allow list');
  assert.ok(fs.existsSync(path.join(home, '.config', 'opencode', 'plugins', 'review-gate.js')));
  assert.ok(fs.existsSync(path.join(home, '.config', 'opencode', 'hooks', 'review-gate-run.mjs')));
  assert.ok(fs.existsSync(path.join(home, '.config', 'opencode', 'plugins', 'hud-activity', 'tui.tsx')), 'OpenCode TUI HUD plugin must be installed');
  assert.ok(fs.existsSync(path.join(home, '.config', 'opencode', 'plugins', 'hud-activity', 'live-core.mjs')), 'OpenCode TUI HUD helper must be installed');

  assert.ok(fs.existsSync(path.join(home, '.dsh', 'skills', 'advisor', 'SKILL.md')));

  const cordis = fs.readFileSync(path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), 'utf8');
  assert.equal((cordis.match(/^\s*- id: mcp-/gm) || []).length, expectedMcp - 1, 'memorix is owned by the home layer');
  assert.equal((cordis.match(/^- insert:/gm) || []).length, 1, 'one insert block');
  assert.ok(!/^- id: mcp-/m.test(cordis), 'mcp entries are insert items, not top-level overrides');
  assert.ok(!cordis.includes('mcp-memorix'), 'memorix is not duplicated in the profile layer');
  assert.ok(fs.readFileSync(path.join(home, '.dsh', 'cordis.patch.yml'), 'utf8').includes('memory-memorix'), 'memorix lives in the home layer');
  assert.ok(!cordis.includes('maxActiveSubagents: 32\n    command:'), 'memorix must not leak into subagent config');

  const agySettings = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
  assert.equal(typeof agySettings.agentMode, 'string');
  assert.equal(agySettings.toolPermission, undefined);
  assert.equal(typeof agySettings.artifactReviewPolicy, 'string');
  assert.equal(agySettings.mcpServers, undefined);
  assert.equal(agySettings.hooks, undefined);
  assert.equal(agySettings.env, undefined);
  assert.equal(agySettings.statusLine?.type, 'command');
  assert.equal(agySettings.statusLine?.enabled, true);
  assert.ok(agySettings.statusLine?.command?.startsWith('node '), 'statusLine command must invoke node');
  assert.ok(!agySettings.statusLine?.command?.includes('"'), 'statusLine command must not wrap AGY_HUD_PATH in quotes');
  assert.ok(agySettings.statusLine?.command?.endsWith('/.gemini/antigravity-cli/hud/hud.mjs'));
  assert.ok(fs.existsSync(path.join(home, '.gemini', 'antigravity-cli', 'hud', 'hud.mjs')));
  assert.ok(!fs.existsSync(path.join(home, '.gemini', 'antigravity-cli', 'keybindings.json')));
  const agyMcp = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
  assert.equal(Object.keys(agyMcp.mcpServers).length, expectedMcp);
  const agyHooks = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'hooks.json'), 'utf8'));
  assert.ok(agyHooks['trash-guard']?.PreToolUse?.length >= 3);
  assert.equal(agyHooks['review-gate']?.enabled, true);
  assert.equal(agyHooks['review-gate']?.Stop?.length, 1);
  assert.equal(agyHooks['review-gate']?.Stop?.[0]?.timeout, 10);
  assert.ok(agyHooks['review-gate']?.Stop?.[0]?.command?.includes('review-gate.mjs'));
  assert.equal(agyHooks['review-gate']?.PreInvocation?.length, 1);
  assert.ok(agyHooks['review-gate']?.PreInvocation?.[0]?.command?.includes('--report'));
  assert.equal(agyHooks['review-gate']?.PostInvocation?.length, 1);
  assert.ok(agyHooks['review-gate']?.PostInvocation?.[0]?.command?.includes('--report'));
  assert.equal(agyHooks['review-gate']?.PreToolUse, undefined);
  const rgPreTools = agyHooks['review-gate-readonly']?.PreToolUse || [];
  assert.equal(agyHooks['review-gate-readonly']?.enabled, true);
  assert.ok(rgPreTools.length >= 30, 'review-gate-readonly PreToolUse must guard mutating/delegation/web tools');
  assert.ok(rgPreTools.every((item) => item?.hooks?.[0]?.command?.includes('--pre-tool')));
  const rgPreMatchers = new Set(rgPreTools.map((item) => item.matcher));
  assert.ok(!rgPreMatchers.has('browser_subagent'), 'browser_.* already covers browser_subagent');
  for (const readOnlyTool of ['read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir']) {
    assert.ok(!rgPreMatchers.has(readOnlyTool), `${readOnlyTool} must stay zero-overhead (not in PreToolUse matchers)`);
  }
  const claudeAdvisorPath = path.join(home, '.claude', 'agents', 'advisor-readonly.md');
  assert.ok(fs.existsSync(claudeAdvisorPath), 'Claude advisor-readonly.md must be installed');
  const claudeAdvisorMd = fs.readFileSync(claudeAdvisorPath, 'utf8');
  assert.ok(claudeAdvisorMd.includes('name: advisor-readonly'));
  assert.ok(!claudeAdvisorMd.includes('tools: Read, Grep, Glob'), 'Claude advisor-readonly.md must omit tools: whitelist so filtered read-only MCP tools remain accessible');
  assert.ok(claudeAdvisorMd.includes('disallowedTools: Edit, Write, MultiEdit, NotebookEdit, Bash, PowerShell'));
  const advisorAgentPath = path.join(home, '.gemini', 'config', 'agents', 'advisor-readonly', 'agent.md');
  assert.ok(fs.existsSync(advisorAgentPath), 'advisor-readonly agent.md must be installed');
  const advisorAgentMd = fs.readFileSync(advisorAgentPath, 'utf8');
  assert.ok(advisorAgentMd.includes('name: advisor-readonly'));
  assert.ok(advisorAgentMd.includes('- read_file'), 'antigravity advisor-readonly must allow read_file');
  assert.ok(!advisorAgentMd.includes('- view_file'), 'antigravity advisor-readonly must not list both read_file and view_file (agy tool name conflict)');

  const goosePromptDir = process.platform === 'win32'
    ? path.join(home, 'AppData', 'Roaming', 'Block', 'goose', 'config')
    : path.join(home, '.config', 'goose');
  const reviewPromptTargets = [
    path.join(home, '.omp', 'agent', 'review-prompt.md'),
    path.join(home, '.claude', 'review-prompt.md'),
    path.join(home, '.config', 'opencode', 'review-prompt.md'),
    path.join(home, '.codex', 'review-prompt.md'),
    path.join(home, '.dsh', 'review-prompt.md'),
    path.join(home, '.gemini', 'antigravity-cli', 'review-prompt.md'),
    path.join(goosePromptDir, 'review-prompt.md'),
    path.join(home, '.roo', 'review-prompt.md')
  ];
  for (const rp of reviewPromptTargets) {
    assert.ok(fs.existsSync(rp), `review-prompt.md must be installed at ${rp}`);
    assert.ok(fs.readFileSync(rp, 'utf8').includes('STRICT READ-ONLY MODE'));
  }
  const preserveHome = tempHome();
  const initRes = runEngine(['--target', 'antigravity-cli', '--yes', '--skip-install', '--force', '--mcp', 'none', '--quiet'], preserveHome);
  assert.equal(initRes.status, 0, initRes.stderr);
  const customPromptPath = path.join(preserveHome, '.gemini', 'antigravity-cli', 'review-prompt.md');
  fs.writeFileSync(customPromptPath, '# Custom Review Criteria\nOK — no issues\n');
  const rerunRes = runEngine(['--target', 'antigravity-cli', '--yes', '--skip-install', '--force', '--mcp', 'none', '--quiet'], preserveHome);
  assert.equal(rerunRes.status, 0, rerunRes.stderr);
  assert.equal(fs.readFileSync(customPromptPath, 'utf8'), '# Custom Review Criteria\nOK — no issues\n', 'review-prompt.md must be preserved on re-run without --overwrite-all');
  assert.ok(!advisorAgentMd.includes('write_to_file'));
  assert.ok(!advisorAgentMd.includes('- finish'));
  assert.ok(fs.existsSync(path.join(home, '.gemini', 'antigravity-cli', 'hooks', 'review-gate.mjs')));
  assert.equal(agyHooks.version, undefined);

  // Re-registering flat Stop hook preserves enabled:false and does not duplicate entries.
  const copy = structuredClone(agyHooks);
  copy['review-gate'].enabled = false;
  R.registerJsonHook(copy, {
    name: 'review-gate',
    shape: 'antigravity',
    event: 'Stop',
    command: agyHooks['review-gate'].Stop[0].command,
    timeout: 10
  });
  assert.equal(copy['review-gate'].enabled, false);
  assert.equal(copy['review-gate'].Stop.length, 1);

  assert.ok(fs.existsSync(path.join(home, '.gemini', 'AGENTS.md')));
  assert.ok(!fs.existsSync(path.join(home, '.gemini', 'antigravity-cli', 'AGENTS.md')));
  const gooseDir = U.isWin ? path.join(home, 'AppData', 'Roaming', 'Block', 'goose', 'config') : path.join(home, '.config', 'goose');
  assert.ok(fs.existsSync(path.join(gooseDir, '.goosehints')));
  assert.ok(fs.existsSync(path.join(gooseDir, 'skills', 'advisor', 'SKILL.md')));
  const gooseConfig = fs.readFileSync(path.join(gooseDir, 'config.yaml'), 'utf8');
  assert.equal((gooseConfig.match(/^  [a-z0-9-]+:\s*$/gm) || []).length, expectedMcp);

  assert.ok(fs.existsSync(path.join(home, '.roo', 'rules', 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(home, '.roo', 'skills', 'advisor', 'SKILL.md')));
  const rooSettingsDir = U.isWin
    ? path.join(home, 'AppData', 'Roaming', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings')
    : path.join(home, '.config', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings');
  const rooMcp = JSON.parse(fs.readFileSync(path.join(rooSettingsDir, 'mcp_settings.json'), 'utf8'));
  assert.equal(Object.keys(rooMcp.mcpServers).length, expectedMcp);
});

test('re-running with mcp none removes only installer-managed servers', () => {
  const home = tempHome();
  runEngine(['--target', 'omp', '--yes', '--skip-install', '--force', '--mcp', 'all', '--quiet'], home);
  const mcpPath = path.join(home, '.omp', 'agent', 'mcp.json');
  const withAll = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
  withAll.mcpServers['user-added'] = { command: 'my-server', args: [] };
  fs.writeFileSync(mcpPath, JSON.stringify(withAll, null, 2));

  const res = runEngine(['--target', 'omp', '--yes', '--skip-install', '--force', '--mcp', 'none', '--quiet'], home);
  assert.equal(res.status, 0, res.stderr);
  const after = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
  assert.deepEqual(Object.keys(after.mcpServers), ['company-atlassian', 'user-added']);
  assert.equal(after.mcpServers['company-atlassian'].enabled, false, 'keepDisabled server is disabled, not enabled');
});

test('dry-run emits identical phase plan and prompt order for every target', () => {
  const plan = (target) => {
    const home = tempHome();
    const res = runEngine(['--target', target, '--dry-run', '--json'], home);
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  const omp = plan('omp');
  const dsh = plan('dsh');
  assert.deepEqual(omp.phases, dsh.phases);
  assert.deepEqual(omp.prompts, dsh.prompts);
  assert.equal(omp.phases[0], 'P0');
  assert.equal(omp.phases[omp.phases.length - 1], 'P12');
});

test('doctor verifies an installed home without writing', () => {
  const home = tempHome();
  runEngine(['--target', 'omp', '--yes', '--skip-install', '--force', '--mcp', 'none', '--quiet'], home);
  const before = fs.readFileSync(path.join(home, '.omp', 'agent', 'AGENTS.md'), 'utf8');
  const res = runEngine(['--target', 'omp', '--doctor', '--json'], home);
  assert.equal(res.status, 0, res.stderr);
  const after = fs.readFileSync(path.join(home, '.omp', 'agent', 'AGENTS.md'), 'utf8');
  assert.equal(before, after);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.mode, 'doctor');
  assert.ok(payload.counts.PASS > 0);
});

test('manifest declares ACP adapters for claude-code/codex-cli and doctor reports acp rows', () => {
  const manifests = M.loadManifests(ROOT);
  const claude = manifests.agents.agents.find((a) => a.id === 'claude-code');
  const codex = manifests.agents.agents.find((a) => a.id === 'codex-cli');
  assert.equal(claude.acpAdapter?.command, 'claude-agent-acp');
  assert.equal(codex.acpAdapter?.command, 'codex-acp');

  const home = tempHome();
  runEngine(['--target', 'claude-code', '--yes', '--skip-install', '--force', '--mcp', 'none', '--quiet'], home);
  const res = runEngine(['--target', 'claude-code', '--doctor', '--json'], home);
  assert.equal(res.status, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  const acpRow = payload.results.find((r) => r.check === 'acp:claude-agent-acp');
  assert.ok(acpRow, 'doctor must emit acp adapter row');
  assert.ok(['PASS', 'WARN'].includes(acpRow.status));
});

test('doctor and dry-run never write files into the home tree', () => {
  const snapshotTree = (root) => {
    const rows = [];
    const walk = (dir, rel = '') => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        const key = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          rows.push(`D:${key}`);
          walk(full, key);
        } else {
          rows.push(`F:${key}:${fs.readFileSync(full).toString('base64')}`);
        }
      }
    };
    walk(root);
    return rows.sort().join('\n');
  };

  const doctorHome = tempHome();
  runEngine(['--target', 'omp', '--yes', '--skip-install', '--force', '--mcp', 'none', '--quiet'], doctorHome);
  const beforeDoctor = snapshotTree(doctorHome);
  const doctorRes = runEngine(['--target', 'omp', '--doctor', '--json'], doctorHome);
  assert.equal(doctorRes.status, 0, doctorRes.stderr);
  assert.equal(snapshotTree(doctorHome), beforeDoctor, 'doctor must not create or modify files');

  const dryHome = tempHome();
  fs.mkdirSync(path.join(dryHome, 'temp'), { recursive: true });
  fs.writeFileSync(path.join(dryHome, 'empty.env'), '');
  const beforeDry = snapshotTree(dryHome);
  const dryRes = runEngine(['--target', 'all', '--dry-run', '--json'], dryHome);
  assert.equal(dryRes.status, 0, dryRes.stderr);
  assert.equal(snapshotTree(dryHome), beforeDry, 'dry-run must not create or modify files');
});
test('goose re-run with mcp none and mcp all preserves non-managed extensions and avoids duplicate keys', () => {
  const home = tempHome();
  const gooseDir = U.isWin ? path.join(home, 'AppData', 'Roaming', 'Block', 'goose', 'config') : path.join(home, '.config', 'goose');
  const cfgPath = path.join(gooseDir, 'config.yaml');

  runEngine(['--target', 'goose', '--yes', '--skip-install', '--force', '--mcp', 'all', '--quiet'], home);
  const withAll = fs.readFileSync(cfgPath, 'utf8');
  assert.ok(withAll.includes('extensions:'));
  assert.ok(withAll.includes('  gitnexus:'));

  const withCustom = withAll.replace('extensions:\n', 'extensions:\n  custom-dev:\n    type: builtin\n');
  fs.writeFileSync(cfgPath, withCustom, 'utf8');

  runEngine(['--target', 'goose', '--yes', '--skip-install', '--force', '--mcp', 'none', '--quiet'], home);
  const afterNone = fs.readFileSync(cfgPath, 'utf8');
  assert.ok(afterNone.includes('custom-dev:'));
  assert.ok(!afterNone.includes('gitnexus:'));

  runEngine(['--target', 'goose', '--yes', '--skip-install', '--force', '--mcp', 'all', '--quiet'], home);
  const afterReAll = fs.readFileSync(cfgPath, 'utf8');
  const extMatches = afterReAll.match(/^extensions:/gm) || [];
  assert.equal(extMatches.length, 1, 'must have exactly one extensions: key');
  assert.ok(afterReAll.includes('custom-dev:'));
  assert.ok(afterReAll.includes('gitnexus:'));
});

test('roo-code re-run with mcp none and mcp all removes only installer-managed servers', () => {
  const home = tempHome();
  const rooSettingsDir = U.isWin
    ? path.join(home, 'AppData', 'Roaming', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings')
    : path.join(home, '.config', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings');
  const mcpPath = path.join(rooSettingsDir, 'mcp_settings.json');

  runEngine(['--target', 'roo-code', '--yes', '--skip-install', '--force', '--mcp', 'all', '--quiet'], home);
  const withAll = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
  withAll.mcpServers['user-server'] = { command: 'user-tool', args: [] };
  fs.writeFileSync(mcpPath, JSON.stringify(withAll, null, 2));

  runEngine(['--target', 'roo-code', '--yes', '--skip-install', '--force', '--mcp', 'none', '--quiet'], home);
  const afterNone = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
  assert.deepEqual(Object.keys(afterNone.mcpServers), ['company-atlassian', 'user-server']);
  assert.equal(afterNone.mcpServers['company-atlassian'].disabled, true);

  runEngine(['--target', 'roo-code', '--yes', '--skip-install', '--force', '--mcp', 'all', '--quiet'], home);
  const afterReAll = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
  assert.ok(afterReAll.mcpServers['user-server']);
  assert.ok(afterReAll.mcpServers['gitnexus']);
});

test('doctor verifies goose and roo-code without writing', () => {
  const home = tempHome();
  runEngine(['--target', 'goose', '--yes', '--skip-install', '--force', '--mcp', 'all', '--quiet'], home);
  runEngine(['--target', 'roo-code', '--yes', '--skip-install', '--force', '--mcp', 'all', '--quiet'], home);

  const gooseDir = U.isWin ? path.join(home, 'AppData', 'Roaming', 'Block', 'goose', 'config') : path.join(home, '.config', 'goose');
  const cfgPath = path.join(gooseDir, 'config.yaml');
  const currentGoose = fs.readFileSync(cfgPath, 'utf8');
  fs.writeFileSync(cfgPath, currentGoose.replace('extensions:\n', 'extensions:\n  developer:\n    type: builtin\n'), 'utf8');

  const gooseDoc = runEngine(['--target', 'goose', '--doctor', '--json'], home);
  assert.equal(gooseDoc.status, 0, gooseDoc.stderr);
  const goosePayload = JSON.parse(gooseDoc.stdout);
  assert.equal(goosePayload.mode, 'doctor');
  assert.equal(goosePayload.counts.FAIL, 0);
  assert.ok(goosePayload.counts.PASS >= 5);

  const rooDoc = runEngine(['--target', 'roo-code', '--doctor', '--json'], home);
  assert.equal(rooDoc.status, 0, rooDoc.stderr);
  const rooPayload = JSON.parse(rooDoc.stdout);
  assert.equal(rooPayload.mode, 'doctor');
  assert.equal(rooPayload.counts.FAIL, 0);
  assert.ok(rooPayload.counts.PASS >= 5);
});

test('unknown option exits with code 2', () => {
  const home = tempHome();
  const res = runEngine(['--target', 'omp', '--not-a-flag'], home);
  assert.equal(res.status, 2);
});

test('conflicting memorix flags exit with code 2', () => {
  const home = tempHome();
  const res = runEngine(['--target', 'omp', '--memorix', '--no-memorix'], home);
  assert.equal(res.status, 2);
});

test('every instruction file ends up with Global Rules except OMP AGENTS.md', () => {
  const home = tempHome();
  runEngine(['--target', 'all', '--yes', '--skip-install', '--force', '--mcp', 'none', '--no-memorix', '--quiet'], home);
  const gooseDir = U.isWin ? path.join(home, 'AppData', 'Roaming', 'Block', 'goose', 'config') : path.join(home, '.config', 'goose');
  const files = {
    claude: path.join(home, '.claude', 'CLAUDE.md'),
    opencode: path.join(home, '.config', 'opencode', 'AGENTS.md'),
    codex: path.join(home, '.codex', 'AGENTS.md'),
    dsh: path.join(home, '.dsh', 'AGENTS.md'),
    antigravity: path.join(home, '.gemini', 'AGENTS.md'),
    goose: path.join(gooseDir, '.goosehints'),
    roo: path.join(home, '.roo', 'rules', 'AGENTS.md')
  };
  for (const [name, file] of Object.entries(files)) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes('# Global Rules'), `${name} missing Global Rules`);
    assert.ok(text.includes('## Execution & Subagent Delegation'), `${name} missing delegation guide`);
    assert.ok(text.includes('Always respond in Vietnamese'), `${name} missing language rule`);
    assert.ok(!text.includes('[Pre-flight] Tier:'), `${name} must not enforce Pre-flight Tier prefix`);
  }
  const claudeLines = fs.readFileSync(files.claude, 'utf8').split(/\r?\n/).length;
  assert.ok(claudeLines < 200, `CLAUDE.md core should stay under 200 lines (got ${claudeLines})`);

  const ompAgents = fs.readFileSync(path.join(home, '.omp', 'agent', 'AGENTS.md'), 'utf8');
  const ompRules = fs.readFileSync(path.join(home, '.omp', 'agent', 'RULES.md'), 'utf8');
  assert.ok(ompRules.includes('# Global Rules'));
  assert.ok(!ompRules.includes('Execution & Subagent Delegation'), 'OMP RULES.md must not constrain subagent delegation');
  assert.ok(ompAgents.includes('# Agent Instructions'));
  assert.ok(ompAgents.includes('## Execution & Subagent Delegation'));
  assert.ok(!ompAgents.includes('# Global Rules'), 'OMP AGENTS.md must stay context-only');

  const homeMemo = tempHome();
  runEngine(['--target', 'all', '--yes', '--skip-install', '--force', '--mcp', 'memorix', '--memorix', '--quiet'], homeMemo);
  const agyMemoPath = path.join(homeMemo, '.gemini', 'AGENTS.md');
  const agySize = fs.statSync(agyMemoPath).size;
  assert.ok(agySize < 24 * 1024, `Antigravity AGENTS.md with memorix must stay under 24 KB (got ${agySize} bytes)`);
  const agyMemoText = fs.readFileSync(agyMemoPath, 'utf8');
  assert.ok(!/---\s*\n\s*---/.test(agyMemoText), 'instruction file must not contain duplicate --- separators');
  assert.ok(!agyMemoText.includes('\r\n'), 'rendered instruction file must use normalized LF newlines');
  const claudeMemoLines = fs.readFileSync(path.join(homeMemo, '.claude', 'CLAUDE.md'), 'utf8').split(/\r?\n/).length;
  assert.ok(claudeMemoLines <= 200, `CLAUDE.md even with memorix should stay within ~200 lines (got ${claudeMemoLines})`);
});

function resolveShell(name, winCandidates = []) {
  if (spawnSync(name, ['-c', 'exit 0']).status === 0) return name;
  for (const candidate of winCandidates) {
    if (fs.existsSync(candidate) && spawnSync(candidate, ['-c', 'exit 0']).status === 0) return candidate;
  }
  return null;
}

test('launcher contract: PowerShell and Bash produce the same dry-run plan', (t) => {
  // Runs the real install.ps1 / install.sh launchers: opt-in only, never in the default run.
  if (process.env.SAC_TEST_LAUNCHERS !== '1') { t.skip('dat SAC_TEST_LAUNCHERS=1 de chay launcher that'); return; }
  const pwshBin = resolveShell('pwsh', ['C:\\Program Files\\PowerShell\\7\\pwsh.exe']);
  const bashBin = resolveShell('bash', ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']);
  if (!pwshBin || !bashBin) { t.skip('pwsh hoac bash khong co trong PATH'); return; }
  const home = tempHome();
  const env = {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    SETUP_RESUME_ENV_PATH: path.join(home, 'resume.env')
  };
  const ps = spawnSync(pwshBin, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'install.ps1'), '-Target', 'omp', '-DryRun', '-Json'], { env, encoding: 'utf8', timeout: 120000 });
  const sh = spawnSync(bashBin, [path.join(ROOT, 'install.sh'), '--target', 'omp', '--dry-run', '--json'], { env, encoding: 'utf8', timeout: 120000 });
  assert.equal(ps.status, 0, ps.stderr);
  assert.equal(sh.status, 0, sh.stderr);
  const a = JSON.parse(ps.stdout);
  const b = JSON.parse(sh.stdout);
  assert.deepEqual(a.phases, b.phases);
  assert.deepEqual(a.prompts, b.prompts);
});

// ---------------------------------------------------------------- dependencies
import * as D from '../core/lib/deps.mjs';

test('every MCP requires entry is declared in prerequisites.json', () => {
  const manifests = M.loadManifests(ROOT);
  const ids = new Set(manifests.prereqs.deps.map((d) => d.id));
  for (const server of manifests.mcp.servers) {
    for (const depId of server.requires || []) {
      assert.ok(ids.has(depId), `${server.id} requires undeclared dep: ${depId}`);
    }
  }
});

test('every prerequisite carries guidance for the failure path', () => {
  const manifests = M.loadManifests(ROOT);
  for (const dep of manifests.prereqs.deps) {
    assert.ok(Array.isArray(dep.guidance) && dep.guidance.length > 0, `${dep.id} missing guidance`);
  }
});

test('declined dependency returns guidance and does not install', async () => {
  const dep = { id: 'fakedep', label: 'Fake', why: 'test', verify: { cmd: 'definitely-missing-xyz' }, install: { win: [], unix: [] }, guidance: ['manual step'] };
  const ctx = { mode: 'install', opts: {}, interactive: false, prompt: { ask: async () => '' } };
  const res = await D.ensureDependency(dep, ctx, { requiredBy: ['memorix'] });
  assert.equal(res.status, 'declined');
  assert.deepEqual(res.guidance, ['manual step']);
});

test('already-present dependency is reported as present', async () => {
  const dep = { id: 'node', verify: { cmd: 'node', args: ['--version'] }, install: { win: [], unix: [] }, guidance: ['x'] };
  const ctx = { mode: 'install', opts: {}, interactive: false, prompt: { ask: async () => '' } };
  const res = await D.ensureDependency(dep, ctx, {});
  assert.equal(res.status, 'present');
});

test('path requirement asks before touching PATH', async () => {
  const home = tempHome();
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const originalPath = process.env.PATH;
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const ctx = { mode: 'install', opts: { yes: true }, interactive: false, prompt: { ask: async () => '' } };
    const results = await D.ensurePathRequirements(ctx, [{ id: 'local-bin', label: 'local bin', resolve: 'local-bin', why: 'test' }]);
    assert.equal(results[0].status, 'added');
    assert.ok((process.env.PATH || '').split(path.delimiter).includes(bin));
  } finally {
    process.env.PATH = originalPath;
    process.env.HOME = originalHome;
    process.env.USERPROFILE = originalProfile;
  }
});

test('missing dependency blocks only the MCP servers that require it', () => {
  const home = tempHome();
  const report = path.join(home, 'blocked.json');
  const preload = path.join(home, 'block-processes.cjs');
  fs.writeFileSync(preload, `
    const childProcess = require('node:child_process');
    const { syncBuiltinESMExports } = require('node:module');
    childProcess.spawnSync = (command, args = []) => {
      if ((command === 'which' || command === 'where') && args[0] === 'omp') {
        return { status: 0, stdout: 'fake-omp\\n', stderr: '' };
      }
      if (command === 'fake-omp') return { status: 0, stdout: '1.0.0\\n', stderr: '' };
      if (command === 'which' || command === 'where' || (command === 'npm' && args.join(' ') === 'prefix -g')) {
        return { status: 1, stdout: '', stderr: 'blocked by test' };
      }
      throw new Error('Unexpected child process: ' + command);
    };
    childProcess.spawn = () => { throw new Error('Unexpected child process'); };
    childProcess.exec = childProcess.execFile = childProcess.execSync = childProcess.execFileSync = childProcess.spawn;
    syncBuiltinESMExports();
  `);
  const env = {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    NODE_OPTIONS: '',
    SETUP_RESUME_ENV_PATH: path.join(home, 'resume.env'),
    SETUP_TEST_MISSING_DEPS: 'node',
    SETUP_TEST_DECLINE_DEPS: '1'
  };
  const result = spawnSync(process.execPath, ['--require', preload, ENGINE, '--target', 'omp', '--mcp', 'memorix', '--yes', '--report', report, '--json'], { env, encoding: 'utf8', timeout: 120000 });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.ok(payload.blockedMcp.includes('memorix'), 'memorix must be blocked');
  assert.ok(payload.guidance.some((g) => g.scope === 'dep:node'), 'guidance for node must be present');
  const mcp = JSON.parse(fs.readFileSync(path.join(home, '.omp', 'agent', 'mcp.json'), 'utf8'));
  assert.equal(mcp.mcpServers.memorix, undefined, 'blocked MCP must not be written');
  assert.equal(mcp.mcpServers['company-atlassian']?.enabled, false, 'unselected keepDisabled MCP remains disabled');
});


test('dependency install runs the consent-gated action and verifies before continuing', async () => {
  const home = tempHome();
  const binDir = path.join(home, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const toolName = process.platform === 'win32' ? 'fakedep-tool.cmd' : 'fakedep-tool';
  const target = path.join(binDir, toolName);
  const body = process.platform === 'win32' ? '@echo off\r\necho 1.2.3\r\n' : '#!/bin/sh\necho 1.2.3\n';
  const originalPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
  process.env.FAKE_TARGET = target;
  process.env.FAKE_BODY = body;
  try {
    const dep = {
      id: 'fakedep',
      verify: { cmd: 'fakedep-tool', args: ['--version'], minVersion: '1.0.0' },
      install: {
        win: [{ cmd: 'node', args: ['-e', "require('fs').writeFileSync(process.env.FAKE_TARGET, process.env.FAKE_BODY)"] }],
        unix: [{ cmd: 'node', args: ['-e', "require('fs').writeFileSync(process.env.FAKE_TARGET, process.env.FAKE_BODY, { mode: 0o755 })"] }]
      },
      guidance: ['x']
    };
    const ctx = { mode: 'install', opts: { yes: true }, interactive: false, prompt: { ask: async () => '' } };
    const res = await D.ensureDependency(dep, ctx, { requiredBy: ['memorix'] });
    assert.equal(res.status, 'installed', JSON.stringify(res));
    assert.ok(res.detail.includes('1.2.3'));
  } finally {
    process.env.PATH = originalPath;
    delete process.env.FAKE_TARGET;
    delete process.env.FAKE_BODY;
  }
});

test('every MCP server and agent binary ships installGuidance for the failure path', () => {
  const manifests = M.loadManifests(ROOT);
  for (const server of manifests.mcp.servers) {
    assert.ok(Array.isArray(server.installGuidance) && server.installGuidance.length > 0, `${server.id} missing installGuidance`);
  }
  for (const agent of manifests.agents.agents) {
    assert.ok(Array.isArray(agent.binary.installGuidance) && agent.binary.installGuidance.length > 0, `${agent.id} missing installGuidance`);
  }
});

// ---------------------------------------------------------------- check-first
function fakeBin(dir, name, output) {
  const file = process.platform === 'win32' ? path.join(dir, `${name}.cmd`) : path.join(dir, name);
  const body = process.platform === 'win32' ? `@echo off\r\necho ${output}\r\n` : `#!/bin/sh\necho ${output}\n`;
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

test('check-first: assessCommand distinguishes ok / outdated / mismatch / broken / missing', () => {
  const dir = tempHome();
  const original = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${original}`;
  try {
    fakeBin(dir, 'toolexact', '2.0.0');
    fakeBin(dir, 'toolold', '1.0.0');
    fakeBin(dir, 'toolbroken', 'not-a-version');
    assert.equal(D.assessCommand('toolexact', ['--version'], { version: '2.0.0' }).state, 'ok');
    assert.equal(D.assessCommand('toolexact', ['--version'], { version: '3.0.0' }).state, 'mismatch');
    assert.equal(D.assessCommand('toolold', ['--version'], { minVersion: '2.0.0' }).state, 'outdated');
    assert.equal(D.assessCommand('toolbroken', ['--version'], { minVersion: '1.0.0' }).state, 'broken');
    assert.equal(D.assessCommand('toolmissing-xyz', ['--version']).state, 'missing');
  } finally {
    process.env.PATH = original;
  }
});

test('check-first: doctor reports a version pin mismatch without asking questions', () => {
  const home = tempHome();
  const binDir = path.join(home, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fakeBin(binDir, 'mcp-atlassian', '0.22.0');
  const ompDir = path.join(home, '.omp', 'agent');
  fs.mkdirSync(ompDir, { recursive: true });
  fs.writeFileSync(path.join(ompDir, 'mcp.json'), JSON.stringify({ mcpServers: { 'company-atlassian': { command: 'mcp-atlassian', args: [] } } }, null, 2));
  const minimalPath = process.platform === 'win32'
    ? [binDir, path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), process.env.SystemRoot || 'C:\\Windows'].join(path.delimiter)
    : [binDir, '/usr/bin', '/bin'].join(path.delimiter);
  const env = {
    ...process.env,
    PATH: minimalPath,
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    SETUP_RESUME_ENV_PATH: path.join(home, 'resume.env')
  };
  const result = spawnSync(process.execPath, [ENGINE, '--target', 'omp', '--mcp', 'company-atlassian', '--doctor', '--json'], { env, encoding: 'utf8', timeout: 120000 });
  const payload = JSON.parse(result.stdout);
  const versionRow = payload.results.find((r) => r.check === 'version:company-atlassian');
  assert.ok(versionRow, 'doctor must emit a version check for mcp-atlassian');
  assert.equal(versionRow.status, 'FAIL');
  assert.match(versionRow.detail, /0\.22\.0/);
});



test('mergeYamlLayer keeps user entries, replaces managed ones and drops de-selected MCP', () => {
  const existing = [
    '# user header',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      deepseek:',
    '        baseURL: http://user.local/v1',
    '- id: plugin-market',
    '  config:',
    '    indexes:',
    '      - https://user.example/index.json',
    '- id: mcp-memorix',
    '  name: "@deepseek-ai/dsh-mcp-client"',
    '- id: mcp-custom-user',
    '  name: "@deepseek-ai/dsh-mcp-client"',
    ''
  ].join('\n');
  const template = ['- id: llm-pi-ai', '  config:', '    x: 1', '- id: mcp-context7', '  name: tpl', ''].join('\n');
  const merged = R.mergeYamlLayer(existing, template, { managedMcpIds: ['memorix', 'context7'], ownIds: ['llm-pi-ai'] });
  assert.ok(merged.startsWith('# user header'), 'user preamble is kept');
  assert.ok(!merged.includes('user.local'), 'template-owned entry is replaced');
  assert.ok(merged.includes('user.example'), 'unknown user entry survives');
  assert.ok(merged.includes('- id: mcp-custom-user'), 'unmanaged user MCP survives');
  assert.ok(!merged.includes('mcp-memorix'), 'de-selected MCP entry is removed');
  assert.ok(merged.includes('- id: mcp-context7'), 'selected MCP entry is kept once');
  assert.equal(merged.match(/^- id: mcp-context7$/gm).length, 1, 'no duplicate MCP entry');
});

test('mergeYamlLayer diffs insert items by id and keeps the rest', () => {
  const existing = [
    '- insert:',
    '    - id: memory-memorix',
    '      config:',
    '        command: memorix',
    '    - id: user-own-plugin',
    '      name: whatever',
    ''
  ].join('\n');
  const template = ['- insert:', '    - id: memory-memorix', '      config:', '        command: memorix-new', ''].join('\n');
  const merged = R.mergeYamlLayer(existing, template, { managedInsertIds: ['memory-memorix'] });
  assert.ok(merged.includes('user-own-plugin'), 'unmanaged insert item survives');
  assert.ok(merged.includes('memorix-new'), 'managed insert item is replaced');
  assert.equal(merged.match(/id: memory-memorix/g).length, 1, 'managed insert item is not duplicated');
});

test('dsh re-run keeps user profile entries and existing skills', () => {
  const home = tempHome();
  const profile = path.join(home, '.dsh', 'profiles', 'web');
  fs.mkdirSync(profile, { recursive: true });
  const patch = path.join(profile, 'cordis.patch.yml');
  fs.writeFileSync(patch, [
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      deepseek:',
    '        baseURL: http://keep.me/v1',
    '- id: plugin-market',
    '  config:',
    '    indexes:',
    '      - https://keep.example/index.json',
    '- id: ui-theme',
    '  config:',
    '    fontSize: 13',
    '',
    '# keep-tail-comment',
    ''
  ].join('\n'));
  const skills = path.join(home, '.dsh', 'skills');
  fs.mkdirSync(path.join(skills, 'delivery'), { recursive: true });
  fs.mkdirSync(path.join(skills, 'skills'), { recursive: true });

  const created = runEngine(['--target', 'dsh', '--yes', '--skip-install', '--mcp', 'context7', '--overwrite-all'], home);
  assert.equal(created.status, 0, created.stderr);
  const after = fs.readFileSync(patch, 'utf8');
  assert.ok(after.includes('keep.example'), 'user entry survives an install run');
  assert.ok(after.includes('keep-tail-comment'), 'user comment survives an install run');
  assert.ok(after.includes('- id: mcp-context7'), 'selected MCP is written');
  assert.ok(fs.existsSync(path.join(skills, 'delivery')), 'existing skill is preserved');
  assert.ok(fs.existsSync(path.join(skills, 'skills')), 'unowned skill directory is preserved');
  assert.ok(fs.existsSync(path.join(skills, 'create-plan', 'SKILL.md')), 'canonical skills are installed');
});

test('dsh installs the local safe-fs-replace plugin once (idempotent)', () => {
  const home = tempHome();
  const args = ['--target', 'dsh', '--yes', '--skip-install', '--mcp', 'none'];
  const first = runEngine(args, home);
  assert.equal(first.status, 0, first.stderr);
  const second = runEngine(args, home);
  assert.equal(second.status, 0, second.stderr);

  const plugin = path.join(home, '.dsh', 'local-plugins', 'safe-fs-replace.js');
  assert.ok(fs.existsSync(plugin), 'plugin file is copied');
  const source = fs.readFileSync(plugin, 'utf8');
  assert.ok(source.includes("export const name = 'safe-fs-replace'"), 'plugin exports its name');

  const patch = fs.readFileSync(path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), 'utf8');
  const occurrences = patch.split('- id: safe-fs-replace').length - 1;
  assert.equal(occurrences, 1, 'plugin entry must be registered exactly once after two runs');
  const retryOccurrences = patch.split('- id: llm-retry').length - 1;
  assert.equal(retryOccurrences, 1, 'llm-retry must be registered exactly once after two runs');
  assert.ok(patch.includes('retryPolicy:'), 'retryPolicy is registered in cordis.patch.yml');
  assert.ok(patch.includes('maxRetries: 5'), 'maxRetries is configured');
  assert.ok(patch.includes('name: "file:///'), 'plugin name is an absolute file URL');
  assert.ok(!patch.includes('\\\\'), 'file URL uses forward slashes');
});

test('dsh installs Review Gate plugin, shared hooks, config, and read-only ACP profile once', () => {
  const home = tempHome();
  const args = ['--target', 'dsh', '--yes', '--skip-install', '--mcp', 'none'];
  const first = runEngine(args, home);
  assert.equal(first.status, 0, first.stderr);
  const second = runEngine(args, home);
  assert.equal(second.status, 0, second.stderr);

  const dshDir = path.join(home, '.dsh');
  const plugin = path.join(dshDir, 'local-plugins', 'review-gate.js');
  assert.ok(fs.existsSync(plugin), 'review-gate plugin is copied');
  assert.ok(fs.readFileSync(plugin, 'utf8').includes("export const name = 'review-gate'"), 'plugin exports its name');

  const webPatch = fs.readFileSync(path.join(dshDir, 'profiles', 'web', 'cordis.patch.yml'), 'utf8');
  assert.equal(webPatch.split('- id: review-gate').length - 1, 1, 'review-gate plugin is registered exactly once');
  assert.ok(webPatch.includes('local-plugins/review-gate.js'), 'plugin URL points to the installed plugin');

  const config = JSON.parse(fs.readFileSync(path.join(dshDir, 'review-gate.json'), 'utf8'));
  assert.deepEqual(config.models, ['dsh:inherit']);
  assert.deepEqual(config.backends, ['acp']);
  assert.equal(config.maxAttempts, 3);

  for (const hook of ['review-gate-accel.mjs', 'review-gate-acp-broker.mjs', 'review-gate-backends.mjs']) {
    assert.ok(fs.existsSync(path.join(dshDir, 'hooks', hook)), `shared hook ${hook} is installed`);
  }

  const acpPatch = fs.readFileSync(path.join(dshDir, 'profiles', 'acp', 'cordis.patch.yml'), 'utf8');
  assert.ok(acpPatch.includes('defaultPreset: read-only'), 'ACP profile forces the read-only permission preset');
  assert.ok(acpPatch.includes('name: "@deepseek-ai/dsh-acp"'), 'ACP profile config is present');
  assert.ok(acpPatch.includes('provider: deepseek'), 'ACP profile uses the local DeepSeek provider');
  assert.ok(acpPatch.includes('model: deepseek-v4-pro'), 'ACP profile defaults to deepseek-v4-pro');
  assert.ok(acpPatch.includes('baseURL:'), 'ACP profile has a baseURL');
  assert.ok(!acpPatch.includes('__AI_BASE_URL__'), 'baseURL placeholder is rendered');
});

test('dsh ACP profile patch is not synced over the desktop web profile', (t) => {
  if (!U.isWin) { t.skip('Windows-only desktop profile sync'); return; }
  const home = tempHome();
  const cliWeb = path.join(home, '.dsh', 'profiles', 'web');
  const desktopWeb = path.join(home, 'AppData', 'Roaming', 'dsh-desktop', 'harness', 'profiles', 'web');
  fs.mkdirSync(cliWeb, { recursive: true });
  fs.mkdirSync(desktopWeb, { recursive: true });
  fs.writeFileSync(path.join(desktopWeb, 'cordis.patch.yml'), '- id: ui-theme\n  config:\n    fontSize: 14\n');

  const result = runEngine(['--target', 'dsh', '--yes', '--skip-install', '--mcp', 'none'], home);
  assert.equal(result.status, 0, result.stderr);

  const desktopPatch = fs.readFileSync(path.join(desktopWeb, 'cordis.patch.yml'), 'utf8');
  assert.ok(desktopPatch.includes('defaultPreset: danger-full-access'), 'desktop web profile keeps the web permission default');
  assert.ok(!desktopPatch.includes('@deepseek-ai/dsh-acp'), 'ACP profile entries do not leak into the desktop web profile');
  assert.ok(!desktopPatch.includes('defaultPreset: read-only'), 'ACP read-only default does not overwrite desktop web profile');
});

test('dsh install never overwrites existing credentials', () => {
  const home = tempHome();
  const credDir = path.join(home, 'AppData', 'Roaming', 'dsh-desktop', 'harness');
  fs.mkdirSync(credDir, { recursive: true });
  const cred = path.join(credDir, '.credentials.yaml');
  const original = 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: real-secret\nrecords:\n  keep: me\n';
  fs.writeFileSync(cred, original);
  const result = runEngine(['--target', 'dsh', '--yes', '--skip-install', '--overwrite-all'], home);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(cred, 'utf8'), original, 'credentials file is preserved');
});

test('dsh install writes the home-level memorix patch only when memorix is selected', () => {
  const withMemorix = tempHome();
  const cliWeb = path.join(withMemorix, '.dsh', 'profiles', 'web');
  fs.mkdirSync(cliWeb, { recursive: true });
  const desktopPatch = U.isWin
    ? path.join(withMemorix, 'AppData', 'Roaming', 'dsh-desktop', 'harness', 'profiles', 'web', 'cordis.patch.yml')
    : '';
  if (desktopPatch) {
    fs.mkdirSync(path.dirname(desktopPatch), { recursive: true });
    const legacyDesktop = [
      '# dsh-desktop legacy presets begin',
      '- insert:',
      '    - id: preset-architect',
      '      config:',
      '        description: |',
      '          - id: memorix-gate',
      '          scalar line kept verbatim',
      '# dsh-desktop legacy presets end',
      ''
    ].join('\r\n');
    fs.writeFileSync(desktopPatch, `- id: ui-theme\n  config:\n    fontSize: 14\n${legacyDesktop}`);
  }
  runEngine(['--target', 'dsh', '--yes', '--skip-install', '--memorix'], withMemorix);
  const homePatch = path.join(withMemorix, '.dsh', 'cordis.patch.yml');
  assert.ok(fs.existsSync(homePatch), 'home patch is written when memorix is on');
  assert.ok(fs.readFileSync(homePatch, 'utf8').includes('memory-memorix'));
  assert.ok(fs.existsSync(path.join(withMemorix, '.dsh', 'hooks', 'memorix-recall.mjs')), 'DSH shared memorix-recall hook is installed');
  assert.ok(fs.existsSync(path.join(withMemorix, '.dsh', 'local-plugins', 'memorix-gate.js')), 'DSH memorix-gate plugin is installed');
  const webPatch = fs.readFileSync(path.join(withMemorix, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), 'utf8');
  assert.equal(webPatch.split('- id: memorix-gate').length - 1, 1, 'memorix-gate plugin is registered exactly once');
  assert.ok(webPatch.includes('local-plugins/memorix-gate.js'), 'memorix-gate plugin URL points to the installed plugin');
  if (desktopPatch) {
    const deskInstalled = fs.readFileSync(desktopPatch, 'utf8');
    const installedLegacyIdx = deskInstalled.indexOf('# dsh-desktop legacy presets begin');
    const installedBase = installedLegacyIdx === -1 ? deskInstalled : deskInstalled.slice(0, installedLegacyIdx);
    assert.ok(installedBase.includes('- id: memorix-gate'), 'memorix-gate plugin is synced to the desktop web profile');
    assert.ok(installedBase.includes('local-plugins/memorix-gate.js'), 'desktop registration points to the installed plugin');
    assert.ok(installedBase.split('- id: memorix-gate').length - 1 === 1, 'desktop registration is added exactly once despite legacy scalar text');
  }

  const without = tempHome();
  runEngine(['--target', 'dsh', '--yes', '--skip-install', '--no-memorix'], without);
  assert.ok(!fs.existsSync(path.join(without, '.dsh', 'cordis.patch.yml')), 'home patch is not written without memorix');
  assert.ok(!fs.existsSync(path.join(without, '.dsh', 'local-plugins', 'memorix-gate.js')), 'memorix-gate plugin is not installed without memorix');
  assert.ok(!fs.readFileSync(path.join(without, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), 'utf8').includes('- id: memorix-gate'), 'memorix-gate plugin is not registered without memorix');

  const off = runEngine(['--target', 'dsh', '--yes', '--skip-install', '--no-memorix'], withMemorix);
  assert.equal(off.status, 0, off.stderr);
  assert.ok(!fs.existsSync(path.join(withMemorix, '.dsh', 'local-plugins', 'memorix-gate.js')), 'memorix-gate plugin file is removed when memorix is disabled');
  assert.ok(!fs.existsSync(path.join(withMemorix, '.dsh', 'hooks', 'memorix-recall.mjs')), 'memorix-recall hook file is removed when memorix is disabled');
  assert.ok(!fs.existsSync(homePatch), 'home patch is removed when memorix is disabled and no other entries remain');
  const webAfter = fs.readFileSync(path.join(withMemorix, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), 'utf8');
  assert.ok(!webAfter.includes('- id: memorix-gate'), 'memorix-gate registration is removed from the CLI patch');
  assert.equal(hasEmptyInsertBlock(webAfter), false, 'empty insert block is removed from the CLI patch');
  if (desktopPatch) {
    const deskAfter = fs.readFileSync(desktopPatch, 'utf8');
    const legacyIdx = deskAfter.indexOf('# dsh-desktop legacy presets begin');
    const deskBase = legacyIdx === -1 ? deskAfter : deskAfter.slice(0, legacyIdx);
    const deskLegacy = legacyIdx === -1 ? '' : deskAfter.slice(legacyIdx);
    assert.ok(!deskBase.includes('- id: memorix-gate'), 'memorix-gate registration is removed from the desktop patch');
    assert.ok(deskBase.includes('- id: ui-theme'), 'unrelated desktop patch entries survive removal');
    assert.equal(hasEmptyInsertBlock(deskBase), false, 'empty insert block is removed from the desktop patch');
    assert.ok(deskLegacy.includes('          - id: memorix-gate\r\n'), 'block scalar content that looks like the plugin id is preserved');
    assert.ok(deskLegacy.includes('          scalar line kept verbatim\r\n'), 'legacy block scalar bytes and CRLF survive removal');
  }
});

test('mergeYamlLayer lets an existing entry win unless the template owns it', () => {
  const existing = ['- id: ui-theme', '  config:', '    fontSize: 13', '- id: agent-default-model', '  config:', '    model: stale', ''].join('\n');
  const template = ['- id: ui-theme', '  config:', '    fontSize: 12', '- id: agent-default-model', '  config:', '    model: pinned', ''].join('\n');
  const merged = R.mergeYamlLayer(existing, template, { ownIds: ['agent-default-model'] });
  assert.ok(merged.includes('fontSize: 13'), 'non-owned user value wins');
  assert.ok(!merged.includes('fontSize: 12'), 'template default does not override a user value');
  assert.ok(merged.includes('model: pinned'), 'owned entry is replaced by the template');
});

test('dsh install preserves the live baseURL unless AI_BASE_URL is supplied', () => {
  const scenario = (envFileValue) => {
    const home = tempHome();
    const profile = path.join(home, '.dsh', 'profiles', 'web');
    fs.mkdirSync(profile, { recursive: true });
    const patch = path.join(profile, 'cordis.patch.yml');
    fs.writeFileSync(patch, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      deepseek:',
      '        baseURL: http://keep.me:1234/v1',
      ''
    ].join('\n'));
    const args = ['--target', 'dsh', '--yes', '--skip-install', '--mcp', 'none'];
    if (envFileValue) {
      const envFile = path.join(home, 'vars.env');
      fs.writeFileSync(envFile, `AI_BASE_URL=${envFileValue}\n`);
      args.push('--env-file', envFile);
    }
    const result = runEngine(args, home);
    assert.equal(result.status, 0, result.stderr);
    return fs.readFileSync(patch, 'utf8');
  };
  assert.ok(scenario(null).includes('http://keep.me:1234/v1'), 'existing endpoint survives a re-run');
  assert.ok(scenario('http://new.me:9999/v1').includes('http://new.me:9999/v1'), 'explicit AI_BASE_URL wins');
});
test('dsh syncs cordis.patch.yml to desktop profile when present, preserving legacy presets with block scalars', () => {
  const home = tempHome();
  const cliProfile = path.join(home, '.dsh', 'profiles', 'web');
  const desktopProfile = path.join(home, 'AppData', 'Roaming', 'dsh-desktop', 'harness', 'profiles', 'web');
  fs.mkdirSync(cliProfile, { recursive: true });
  fs.mkdirSync(desktopProfile, { recursive: true });

  const legacyBlock = [
    '# dsh-desktop legacy presets begin',
    '- insert:',
    '    - id: preset-architect',
    '      config:',
    '        prefix: >-',
    '          Multiline architectural guidance with special block scalars.',
    '        section: |',
    '          Another literal block scalar with code and newlines.',
    '# dsh-desktop legacy presets end',
    ''
  ].join('\n');

  const initialDesktop = [
    '- id: ui-theme',
    '  config:',
    '    fontSize: 14',
    legacyBlock
  ].join('\n');

  fs.writeFileSync(path.join(desktopProfile, 'cordis.patch.yml'), initialDesktop);

  const result = runEngine(['--target', 'dsh', '--yes', '--skip-install', '--mcp', 'context7'], home);
  assert.equal(result.status, 0, result.stderr);

  const desktopContent = fs.readFileSync(path.join(desktopProfile, 'cordis.patch.yml'), 'utf8');
  assert.ok(desktopContent.includes('- id: mcp-context7'), 'MCP server is synced to desktop profile');
  assert.ok(desktopContent.includes('- id: safe-fs-replace'), 'safe-fs-replace plugin is synced to desktop profile');
  assert.ok(desktopContent.includes('# DSH fix: ReplaceFileW'), 'comment banner has # prefix');
  assert.ok(desktopContent.includes('# dsh-desktop legacy presets begin'), 'legacy presets begin marker is preserved');
  assert.ok(desktopContent.includes('prefix: >-'), 'block scalar prefix is preserved');
  assert.ok(desktopContent.includes('section: |'), 'literal block scalar is preserved');
  assert.ok(desktopContent.includes('# dsh-desktop legacy presets end'), 'legacy presets end marker is preserved');
});

test('dsh syncs safe-fs-replace to desktop profile even when CLI profile already has it registered', () => {
  const home = tempHome();
  const cliProfile = path.join(home, '.dsh', 'profiles', 'web');
  const desktopProfile = path.join(home, 'AppData', 'Roaming', 'dsh-desktop', 'harness', 'profiles', 'web');
  fs.mkdirSync(cliProfile, { recursive: true });
  fs.mkdirSync(desktopProfile, { recursive: true });

  fs.writeFileSync(path.join(cliProfile, 'cordis.patch.yml'), [
    '- id: ui-theme',
    '- insert:',
    '  - id: safe-fs-replace',
    '    name: "file:///already/registered.js"',
    ''
  ].join('\n'));

  fs.writeFileSync(path.join(desktopProfile, 'cordis.patch.yml'), [
    '- id: ui-theme',
    ''
  ].join('\n'));

  const result = runEngine(['--target', 'dsh', '--yes', '--skip-install', '--mcp', 'none'], home);
  assert.equal(result.status, 0, result.stderr);

  const desktopContent = fs.readFileSync(path.join(desktopProfile, 'cordis.patch.yml'), 'utf8');
  assert.ok(desktopContent.includes('- id: safe-fs-replace'), 'safe-fs-replace is synced to desktop profile even if CLI was already registered');
});


// ------------------------------------------------------- regressions (v1.0.5)
test('run resolves a bare command name through PATH', () => {
  // Bare `npm`/`npx` are .cmd shims on Windows; spawnSync returns ENOENT unless resolved.
  const r = U.run(process.execPath, ['-e', 'process.stdout.write("ok")'], { allowFail: true, timeout: 60000 });
  assert.equal(r.ok, true, r.stderr);
  assert.equal(r.stdout.trim(), 'ok');
});

test('run resolves a Windows .cmd shim without shell:true', (t) => {
  if (process.platform !== 'win32') return; // shim behaviour is Windows-only
  // Real npm is a host CLI: opt-in only, never in the default run.
  if (process.env.SAC_TEST_REAL_CLI !== '1') { t.skip('dat SAC_TEST_REAL_CLI=1 de chay npm that'); return; }
  const r = U.run('npm', ['--version'], { allowFail: true, timeout: 120000 });
  assert.equal(r.ok, true, `npm must resolve through PATH, got: ${r.stderr}`);
  assert.match(r.stdout.trim(), /^\d+\.\d+\.\d+/, 'npm reports a version');
});

test('dsh detects a guard plugin already installed in the profile', () => {
  const home = tempHome();
  const profile = path.join(home, '.dsh', 'profiles', 'web');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(
    path.join(profile, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-web',
      dependencies: { 'cc-safety-net': '2.7.2' },
      dsh: { profile: { bundles: ['cc-safety-net'] } }
    })
  );
  const binDir = path.join(profile, 'node_modules', '.bin');
  fs.mkdirSync(binDir, { recursive: true });
  const isWin = process.platform === 'win32';
  fs.writeFileSync(
    path.join(binDir, isWin ? 'cc-safety-net.cmd' : 'cc-safety-net'),
    isWin ? '@echo off\r\nif "%1"=="status" exit /b 0\r\nexit /b 1\r\n' : '#!/bin/sh\n[ "$1" = status ]\n',
    { mode: 0o755 }
  );
  const result = runEngine(['--target', 'dsh', '--yes', '--skip-install', '--mcp', 'none'], home);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.stdout.includes('cc-safety-net: kiem tra thanh cong (exit 0)'),
    `existing profile plugin must be detected, got:\n${result.stdout}`
  );
  assert.ok(
    !result.stdout.includes('chua cai'),
    'installer must not report an installed plugin as missing'
  );
});

// ------------------------------------------------------- regressions (v1.0.6)
test('json config merge never deletes user keys, even with --overwrite-all', () => {
  // Regression: a non-interactive run (policy=overwrite) replaced settings.json
  // and destroyed the user's own PreToolUse hooks.
  const home = tempHome();
  const claude = path.join(home, '.claude');
  fs.mkdirSync(claude, { recursive: true });
  const userHook = { matcher: '*', hooks: [{ type: 'command', command: 'C:/user/orca-hook.exe', timeout: 10 }] };
  fs.writeFileSync(
    path.join(claude, 'settings.json'),
    JSON.stringify({ env: { USER_KEEP: '1' }, hooks: { PreToolUse: [userHook] }, userSetting: true }, null, 2)
  );
  const result = runEngine(['--target', 'claude-code', '--yes', '--skip-install', '--mcp', 'none', '--overwrite-all'], home);
  assert.equal(result.status, 0, result.stderr);
  const after = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));
  assert.equal(after.userSetting, true, 'unknown user key must survive');
  assert.equal(after.env.USER_KEEP, '1', 'user env key must survive');
  const commands = after.hooks.PreToolUse.flatMap((g) => (g.hooks || []).map((h) => h.command));
  assert.ok(commands.includes('C:/user/orca-hook.exe'), `user hook must survive, got ${JSON.stringify(commands)}`);
  assert.ok(commands.some((c) => c.includes('pre-tool.mjs')), 'installer hook must be present');
});

test('claude hook is registered in the nested shape Claude Code expects', () => {
  const home = tempHome();
  const result = runEngine(['--target', 'claude-code', '--yes', '--skip-install', '--mcp', 'none'], home);
  assert.equal(result.status, 0, result.stderr);
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  const entry = settings.hooks.PreToolUse.find((g) => (g.hooks || []).some((h) => String(h.command).includes('pre-tool.mjs')));
  assert.ok(entry, 'a PreToolUse group must register the trash guard');
  assert.equal(typeof entry.matcher, 'string');
  const handler = entry.hooks[0];
  assert.equal(handler.type, 'command', 'handlers must carry type: command');
  assert.equal(typeof handler.timeout, 'number');
});

test('toml config merge keeps a user-added MCP server block', () => {
  // Regression: codex config.toml was rewritten and dropped custom user MCP blocks.
  const home = tempHome();
  const codex = path.join(home, '.codex');
  fs.mkdirSync(codex, { recursive: true });
  const userBlock = [
    '# Custom Remote MCP (custom-remote)',
    '[mcp_servers."custom-remote"]',
    'url = "http://127.0.0.1:2299/mcp"',
    '[mcp_servers."custom-remote".http_headers]',
    'Authorization = "Bearer user-token"',
    '# /Custom Remote MCP',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(codex, 'config.toml'), `model = "codex-5"\n\n${userBlock}`);
  const result = runEngine(['--target', 'codex-cli', '--yes', '--skip-install', '--mcp', 'memorix'], home);
  assert.equal(result.status, 0, result.stderr);
  const text = fs.readFileSync(path.join(codex, 'config.toml'), 'utf8');
  assert.ok(text.includes('[mcp_servers."custom-remote"]'), 'user MCP server must survive');
  assert.ok(text.includes('Bearer user-token'), 'user credentials must survive');
  assert.ok(text.includes('# Custom Remote MCP (custom-remote)'), 'user comment must survive');
  assert.ok(text.includes('[mcp_servers.memorix]'), 'managed MCP server must be written');
});

test('toml merge keeps live scalars, user tables and drops de-selected MCP', () => {
  // Regression: re-running the installer rewrote model_provider and dropped the
  // user's own MCP servers, providers and hook bookkeeping.
  const home = tempHome();
  const codex = path.join(home, '.codex');
  fs.mkdirSync(codex, { recursive: true });
  fs.writeFileSync(path.join(codex, 'config.toml'), [
    'model = "claude-sonnet"',
    'model_provider = "9router"',
    '',
    '[model_providers.9router]',
    'base_url = "http://127.0.0.1:20128/v1"',
    'wire_api = "responses"',
    '',
    '[mcp_servers."custom-remote"]',
    'url = "http://127.0.0.1:2299/mcp"',
    '',
    '[mcp_servers.memorix]',
    'command = "memorix"',
    'args = ["serve"]',
    '',
    '[hooks.state]',
    'trusted = true',
    ''
  ].join('\n'));
  const result = runEngine(['--target', 'codex-cli', '--yes', '--skip-install', '--mcp', 'none'], home);
  assert.equal(result.status, 0, result.stderr);
  const text = fs.readFileSync(path.join(codex, 'config.toml'), 'utf8');
  assert.ok(text.includes('model_provider = "9router"'), 'live model_provider must survive');
  assert.ok(text.includes('model = "claude-sonnet"'), 'live model must survive');
  assert.ok(text.includes('[model_providers.9router]'), 'user provider table must survive');
  assert.ok(text.includes('[mcp_servers."custom-remote"]'), 'user MCP server must survive');
  assert.ok(text.includes('[hooks.state]'), 'user hook table must survive');
  assert.ok(!text.includes('[mcp_servers.memorix]'), 'de-selected MCP must be removed');
  assert.equal((text.match(/^model = /gm) || []).length, 1, 'no duplicated scalar');
  assert.equal((text.match(/^model_provider = /gm) || []).length, 1, 'no duplicated scalar');
});

test('empty placeholder never erases a live config value', () => {
  // Regression: a missing .env blanked api_key in codex config.toml.
  const home = tempHome();
  const codex = path.join(home, '.codex');
  fs.mkdirSync(codex, { recursive: true });
  fs.writeFileSync(path.join(codex, 'config.toml'), 'model = "codex-5"\napi_key = "live-secret"\n');
  const result = runEngine(['--target', 'codex-cli', '--yes', '--skip-install', '--mcp', 'none'], home);
  assert.equal(result.status, 0, result.stderr);
  const text = fs.readFileSync(path.join(codex, 'config.toml'), 'utf8');
  assert.ok(text.includes('api_key = "live-secret"'), `live api_key must survive, got:\n${text}`);
});

test('missing optional agent binary (agy) completes P5 with WARN instead of crashing on log.warn', () => {
  const home = tempHome();
  const preload = path.join(home, 'missing-agy.cjs');
  fs.writeFileSync(preload, `
    const childProcess = require('node:child_process');
    const { syncBuiltinESMExports } = require('node:module');
    childProcess.spawnSync = (command, args = []) => {
      if ((command === 'which' || command === 'where') && args[0] === 'agy') {
        return { status: 1, stdout: '', stderr: 'not found' };
      }
      return { status: 1, stdout: '', stderr: 'blocked' };
    };
    childProcess.spawn = () => { throw new Error('Unexpected spawn'); };
    childProcess.exec = childProcess.execFile = childProcess.execSync = childProcess.execFileSync = childProcess.spawn;
    syncBuiltinESMExports();
  `);
  const env = {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    SETUP_RESUME_ENV_PATH: path.join(home, 'resume.env')
  };
  const result = spawnSync(
    process.execPath,
    ['--require', preload, ENGINE, '--target', 'antigravity-cli', '--yes', '--mcp', 'none', '--no-memorix'],
    { env, encoding: 'utf8', timeout: 120000 }
  );
  assert.equal(result.status, 0, `expected exit 0, got ${result.status}:\n${result.stdout}\n${result.stderr}`);
  assert.ok(!result.stdout.includes('P5 that bai'), `P5 must not fail:\n${result.stdout}`);
  assert.ok(result.stdout.includes('agy van khong dung'), 'should warn that agy is still missing');
});

test('resolveBareHookCommands rewrites bare memorix shims without touching explicit paths', () => {
  const hooks = {
    memorix: {
      PreToolUse: [
        { matcher: '*', hooks: [{ type: 'command', command: 'memorix.cmd hook --agent antigravity --event PreToolUse' }] },
        { matcher: '*', hooks: [{ type: 'command', command: 'C:\\nvm4w\\nodejs\\memorix.cmd hook --agent antigravity --event PostToolUse' }] }
      ]
    },
    other: {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node "C:/app/hook.mjs"' }] }]
    }
  };
  const changed = R.resolveBareHookCommands(hooks, 'memorix', 'C:\\nvm4w\\nodejs\\memorix.cmd');
  assert.equal(changed, true);
  assert.equal(
    hooks.memorix.PreToolUse[0].hooks[0].command,
    'C:\\nvm4w\\nodejs\\memorix.cmd hook --agent antigravity --event PreToolUse'
  );
  assert.equal(
    hooks.memorix.PreToolUse[1].hooks[0].command,
    'C:\\nvm4w\\nodejs\\memorix.cmd hook --agent antigravity --event PostToolUse'
  );
  assert.equal(hooks.other.PreToolUse[0].hooks[0].command, 'node "C:/app/hook.mjs"');
  assert.equal(R.resolveBareHookCommands(hooks, 'memorix', 'C:\\nvm4w\\nodejs\\memorix.cmd'), false);
});

test('antigravity-cli declares real install actions and resolves agy from binDir into session PATH', () => {
  const manifests = M.loadManifests(ROOT);
  const agy = M.agentById(manifests, 'antigravity-cli');
  assert.equal(agy.binary.install.win[0].type, 'powershell');
  assert.match(agy.binary.install.win[0].script, /antigravity\.google\/cli\/install\.ps1/);
  assert.equal(agy.binary.install.unix[0].type, 'shell');
  assert.match(agy.binary.install.unix[0].script, /antigravity\.google\/cli\/install\.sh/);
  assert.ok(agy.binary.binDir?.win && agy.binary.binDir?.unix);

  const home = tempHome();
  const binDir = process.platform === 'win32'
    ? path.join(home, 'AppData', 'Local', 'agy', 'bin')
    : path.join(home, '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const fakeAgy = path.join(binDir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  fs.writeFileSync(
    fakeAgy,
    process.platform === 'win32' ? '@echo off\r\necho 1.5.9\r\n' : '#!/bin/sh\necho 1.5.9\n',
    'utf8'
  );
  if (process.platform !== 'win32') fs.chmodSync(fakeAgy, 0o755);

  const cleanPath = (process.env.PATH || '')
    .split(path.delimiter)
    .filter((entry) => entry && !fs.existsSync(path.join(entry, process.platform === 'win32' ? 'agy.exe' : 'agy')))
    .join(path.delimiter);
  const env = {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    PATH: cleanPath,
    SETUP_RESUME_ENV_PATH: path.join(home, 'resume.env')
  };
  const result = spawnSync(
    process.execPath,
    [ENGINE, '--target', 'antigravity-cli', '--yes', '--mcp', 'none', '--no-memorix'],
    { env, encoding: 'utf8', timeout: 120000 }
  );
  assert.equal(result.status, 0, `expected exit 0, got ${result.status}:\n${result.stdout}\n${result.stderr}`);
  assert.ok(result.stdout.includes('da them vao PATH phien hien tai:'), `expected PATH addition:\n${result.stdout}`);
  assert.ok(result.stdout.includes('agy da cai dung:'), `expected agy check PASS:\n${result.stdout}`);
  assert.ok(!result.stdout.includes('agy van khong dung'), `should not warn missing:\n${result.stdout}`);
});

test('P7 overwrite recovers from empty or truncated JSON config files', () => {
  const home = tempHome();
  const agyDir = path.join(home, '.gemini', 'antigravity-cli');
  const cfgDir = path.join(home, '.gemini', 'config');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(agyDir, 'settings.json'), '', 'utf8');
  fs.writeFileSync(path.join(cfgDir, 'mcp_config.json'), '{"mcpServers":', 'utf8');

  const result = runEngine(
    ['--target', 'antigravity-cli', '--yes', '--overwrite-all', '--skip-install', '--mcp', 'none', '--no-memorix'],
    home
  );
  assert.equal(result.status, 0, `expected exit 0, got ${result.status}:\n${result.stdout}\n${result.stderr}`);
  const settings = JSON.parse(fs.readFileSync(path.join(agyDir, 'settings.json'), 'utf8'));
  assert.equal(settings.artifactReviewPolicy, 'always-proceed');
  const mcp = JSON.parse(fs.readFileSync(path.join(cfgDir, 'mcp_config.json'), 'utf8'));
  assert.equal(mcp.mcpServers['company-atlassian'].disabled, true);
  assert.deepEqual(Object.keys(mcp.mcpServers), ['company-atlassian']);
});

test('P7 skip policy (--dry-run) ignores corrupt JSON safely without crashing', () => {
  const home = tempHome();
  const agyDir = path.join(home, '.gemini', 'antigravity-cli');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.writeFileSync(path.join(agyDir, 'settings.json'), '{"broken":', 'utf8');

  const skipRes = runEngine(
    ['--target', 'antigravity-cli', '--dry-run', '--skip-install', '--mcp', 'none', '--no-memorix'],
    home
  );
  assert.equal(skipRes.status, 0, `skip policy must succeed, got ${skipRes.status}:\n${skipRes.stdout}\n${skipRes.stderr}`);
  assert.ok(!skipRes.stdout.includes('P7 that bai'), `P7 skip must not fail:\n${skipRes.stdout}`);
  assert.equal(fs.readFileSync(path.join(agyDir, 'settings.json'), 'utf8'), '{"broken":');
});

test('installer re-run across targets is idempotent for hook registrations and passes doctor', () => {
  const home = tempHome();
  const installArgs = ['--target', 'all', '--yes', '--skip-install', '--force', '--mcp', 'none', '--no-memorix', '--quiet'];
  const first = runEngine(installArgs, home);
  assert.equal(first.status, 0, first.stderr);
  const second = runEngine(installArgs, home);
  assert.equal(second.status, 0, second.stderr);

  const claudeSettings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  const claudeRgPre = (claudeSettings.hooks?.PreToolUse || []).filter((g) => (g.hooks || []).some((h) => String(h.command).includes('review-gate.mjs')));
  const claudeRgPost = (claudeSettings.hooks?.PostToolUse || []).filter((g) => (g.hooks || []).some((h) => String(h.command).includes('review-gate.mjs') && String(h.command).includes('--post-tool')));
  const claudeRgStop = (claudeSettings.hooks?.Stop || []).filter((g) => (g.hooks || []).some((h) => String(h.command).includes('review-gate.mjs')));
  assert.equal(claudeRgPre.length, 1, 'Claude PreToolUse review-gate must not duplicate');
  assert.equal(claudeRgPost.length, 1, 'Claude PostToolUse review-gate --post-tool must not duplicate');
  assert.equal(claudeRgStop.length, 1, 'Claude Stop review-gate must not duplicate');

  const codexHooks = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8'));
  const codexRgPre = (codexHooks.hooks?.PreToolUse || []).filter((g) => (g.hooks || []).some((h) => String(h.command).includes('review-gate.mjs')));
  const codexRgPost = (codexHooks.hooks?.PostToolUse || []).filter((g) => (g.hooks || []).some((h) => String(h.command).includes('review-gate.mjs') && String(h.command).includes('--post-tool')));
  const codexRgStop = (codexHooks.hooks?.Stop || []).filter((g) => (g.hooks || []).some((h) => String(h.command).includes('review-gate.mjs')));
  assert.equal(codexRgPre.length, 1, 'Codex PreToolUse review-gate must not duplicate');
  assert.equal(codexRgPost.length, 1, 'Codex PostToolUse review-gate --post-tool must not duplicate');
  assert.equal(codexRgStop.length, 1, 'Codex Stop review-gate must not duplicate');

  const agyHooks = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'hooks.json'), 'utf8'));
  assert.equal(agyHooks['review-gate']?.PreInvocation?.length, 1, 'Antigravity PreInvocation --report must not duplicate');
  assert.equal(agyHooks['review-gate']?.PostInvocation?.length, 1, 'Antigravity PostInvocation --report must not duplicate');

  const docInstalled = runEngine(['--target', 'all', '--doctor', '--json'], home);
  assert.equal(docInstalled.status, 0, docInstalled.stderr);
  const payload = JSON.parse(docInstalled.stdout);
  assert.equal(payload.counts.FAIL, 0, JSON.stringify(payload.results.filter((r) => r.status === 'FAIL')));
});

test('preserveFromExisting keeps live endpoint/model on re-run unless explicitly supplied via env', async () => {
  const home = tempHome();
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'http://192.168.1.68:20126/v1' }
  }, null, 2));

  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
    'model_provider = "custom"',
    '[model_providers.custom]',
    'name = "custom"',
    'base_url = "http://192.168.1.68:20126/v1"',
    'api_key = "live-key"',
    'wire_specification = "openai"',
    ''
  ].join('\n'));

  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    providers: { custom: { settings: { baseURL: 'http://192.168.1.68:20126/v1' } } }
  }, null, 2));

  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({
    model: 'Orchestrator (Neon)'
  }, null, 2));

  const keepRes = runEngine(['--target', 'all', '--yes', '--skip-install', '--force', '--mcp', 'none', '--no-memorix', '--quiet'], home);
  assert.equal(keepRes.status, 0, keepRes.stderr);

  assert.equal(
    JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).env.ANTHROPIC_BASE_URL,
    'http://192.168.1.68:20126/v1'
  );
  assert.ok(
    fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8').includes('base_url = "http://192.168.1.68:20126/v1"'),
    'codex [model_providers.custom].base_url must be preserved'
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), 'utf8')).providers.custom.settings.baseURL,
    'http://192.168.1.68:20126/v1'
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')).model,
    'Orchestrator (Neon)'
  );

  const envFile = path.join(home, 'override.env');
  fs.writeFileSync(envFile, 'AI_BASE_URL=http://10.0.0.5:20128/v1\nAGY_MODEL=custom/test-model\n');
  const overrideRes = runEngine(['--target', 'all', '--yes', '--skip-install', '--force', '--mcp', 'none', '--no-memorix', '--quiet', '--env-file', envFile], home);
  assert.equal(overrideRes.status, 0, overrideRes.stderr);

  assert.equal(
    JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).env.ANTHROPIC_BASE_URL,
    'http://10.0.0.5:20128/v1'
  );
  assert.ok(
    fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8').includes('base_url = "http://10.0.0.5:20128/v1"'),
    'explicit AI_BASE_URL must update codex [model_providers.custom].base_url'
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), 'utf8')).providers.custom.settings.baseURL,
    'http://10.0.0.5:20128/v1'
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')).model,
    'custom/test-model'
  );

  // Interactive P3 input must also populate ctx.explicitVars so preserveFromExisting does not revert it
  const ttyPreload = path.join(home, 'tty-preload.cjs');
  fs.writeFileSync(ttyPreload, 'process.stdin.isTTY = true; process.stdout.isTTY = true;\n');
  const temp = path.join(home, 'temp');
  const emptyEnv = path.join(home, 'empty-int.env');
  fs.writeFileSync(emptyEnv, '');
  const answers = ['', '', 'custom/interactive-model', 'o'];
  const intRes = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--require', path.join(ROOT, 'tests', 'engine-process-guard.cjs'), '--require', ttyPreload, ENGINE, '--target', 'antigravity-cli', '--skip-install', '--mcp', 'none', '--no-memorix', '--env-file', emptyEnv],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          USERPROFILE: home,
          HOME: home,
          APPDATA: path.join(home, 'AppData', 'Roaming'),
          LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
          TEMP: temp,
          TMP: temp,
          TMPDIR: temp,
          PATH: path.join(home, 'bin'),
          SETUP_RESUME_ENV_PATH: path.join(home, 'resume-int.env')
        }
      }
    );
    let stdout = '';
    let stderr = '';
    let sentCount = 0;
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`Interactive engine timed out (sent=${sentCount})\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 60_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const matches = stdout.match(/\[\?\][^\r\n]*:\s/g) || [];
      while (sentCount < matches.length && sentCount < answers.length) {
        child.stdin.write(`${answers[sentCount]}\n`);
        sentCount += 1;
        if (sentCount === answers.length) {
          child.stdin.end();
        }
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
  assert.equal(intRes.status, 0, intRes.stderr);
  assert.ok(intRes.stdout.includes('KET QUA:'), intRes.stdout);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')).model,
    'custom/interactive-model',
    'interactive P3 answer must override existing model despite preserveFromExisting'
  );
});

test('retire mostlogin, agency, and 9remote strips MCPs and 9remote hooks across all agents while keeping user MCPs', () => {
  const home = tempHome();

  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      mostlogin: { command: 'npx', args: ['mcp-remote', 'http://127.0.0.1:30898/mcp'] },
      agency: { command: 'agency-mcp-server.cmd' },
      '9remote': { type: 'http', url: 'http://127.0.0.1:2208/mcp' },
      'user-custom': { command: 'echo', args: ['ok'] }
    }
  }, null, 2));

  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: {
      '9remote': { type: 'http', url: 'http://127.0.0.1:2208/mcp' },
      'user-custom': { command: 'echo', args: ['ok'] }
    }
  }, null, 2));

  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
    'model = "claude-sonnet-5"',
    '',
    '[mcp_servers.node_repl]',
    'command = "node"',
    '',
    '# 9Remote MCP (9remote)',
    '[mcp_servers."9remote"]',
    'url = "http://127.0.0.1:2208/mcp"',
    '[mcp_servers."9remote".http_headers]',
    'Authorization = "Bearer tok"',
    '[mcp_servers."9remote".env_http_headers]',
    '"x-9remote-session" = "NINE_REMOTE_SESSION_ID"',
    '# /9Remote MCP',
    ''
  ].join('\n'));
  fs.writeFileSync(path.join(home, '.codex', 'hooks.json'), JSON.stringify({
    hooks: {
      PreToolUse: [
        { hooks: [{ type: 'command', command: 'curl -s "http://localhost:2208/api/notify?sessionId=$NINE_REMOTE_SESSION_ID"', timeout: 5 }] },
        { hooks: [{ type: 'command', command: 'C:/Users/Thanh/.orca/agent-hooks/codex-hook.cmd', timeout: 10 }] }
      ]
    }
  }, null, 2));

  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    mcp: {
      servers: {
        gitnexus: { type: 'local', command: ['gitnexus'] },
        memorix: { type: 'local', command: ['memorix'] }
      },
      '9remote': { type: 'remote', url: 'http://127.0.0.1:2208/mcp' }
    }
  }, null, 2));

  const res = runEngine(['--target', 'all', '--yes', '--skip-install', '--force', '--mcp', 'context7', '--no-memorix', '--quiet'], home);
  assert.equal(res.status, 0, res.stderr);

  const agyMcp = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers;
  assert.equal(agyMcp.mostlogin, undefined);
  assert.equal(agyMcp.agency, undefined);
  assert.equal(agyMcp['9remote'], undefined);
  assert.ok(agyMcp['user-custom'], 'non-retired user MCP must survive');

  const claudeMcp = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers;
  assert.equal(claudeMcp['9remote'], undefined);
  assert.ok(claudeMcp['user-custom']);

  const codexToml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
  assert.ok(!/9remote|NINE_REMOTE|2208/i.test(codexToml), `9remote + sub-tables must be stripped:\n${codexToml}`);
  assert.ok(codexToml.includes('[mcp_servers.node_repl]'), 'user node_repl MCP must survive');

  const codexHooks = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8')).hooks;
  const preCmds = codexHooks.PreToolUse.flatMap((g) => (g.hooks || []).map((h) => h.command));
  assert.ok(!preCmds.some((c) => /2208|NINE_REMOTE|9remote/i.test(c)), '9remote hook must be stripped');
  assert.ok(preCmds.some((c) => c.includes('orca-agent-hook') || c.includes('codex-hook.cmd')), 'orca hook must survive');

  const ocMcp = JSON.parse(fs.readFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), 'utf8')).mcp;
  assert.equal(ocMcp['9remote'], undefined);
  assert.equal(ocMcp.servers, undefined, 'empty legacy mcp.servers block must be removed');
});

test('engine preserves existing non-empty MCP secrets across agents and strips legacy memorix CLI hooks', () => {
  const home = tempHome();
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      'company-atlassian': {
        command: 'mcp-atlassian',
        args: [],
        env: { JIRA_URL: 'https://jira.cybertech.vn', JIRA_PERSONAL_TOKEN: 'keep-jira-tok', CONFLUENCE_URL: 'https://conf.cybertech.vn', CONFLUENCE_PERSONAL_TOKEN: 'keep-conf-tok', TOOLSETS: 'default' }
      }
    }
  }, null, 2));
  fs.writeFileSync(path.join(home, '.gemini', 'config', 'hooks.json'), JSON.stringify({
    memorix: {
      enabled: false,
      PreInvocation: [{ type: 'command', command: 'C:\\nvm4w\\nodejs\\memorix.bat hook --agent antigravity', timeout: 10 }],
      Stop: [{ type: 'command', command: 'curl -s "http://127.0.0.1:2208/api/notify?sessionId=$NINE_REMOTE_SESSION_ID"', timeout: 5 }]
    },
    'user-custom': {
      enabled: true,
      Stop: [{ type: 'command', command: 'echo keep-user-hook', timeout: 5 }]
    }
  }, null, 2));

  fs.mkdirSync(path.join(home, '.dsh', 'profiles', 'web'), { recursive: true });
  fs.writeFileSync(path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), [
    '- insert:',
    '    - id: mcp-company-atlassian',
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    '        serverName: company-atlassian',
    '        transport: stdio',
    '        command: mcp-atlassian',
    '        args: []',
    '        env:',
    '          JIRA_URL: "https://jira.cybertech.vn"',
    '          JIRA_PERSONAL_TOKEN: "keep-dsh-jira" # prod token',
    '          CONFLUENCE_URL: "https://conf.cybertech.vn"',
    '          CONFLUENCE_PERSONAL_TOKEN: "keep-dsh-conf"',
    '          TOOLSETS: "default"'
  ].join('\n') + '\n');

  const gooseDir = U.isWin
    ? path.join(home, 'AppData', 'Roaming', 'Block', 'goose', 'config')
    : path.join(home, '.config', 'goose');
  fs.mkdirSync(gooseDir, { recursive: true });
  fs.writeFileSync(path.join(gooseDir, 'config.yaml'), [
    'extensions:',
    '  company-atlassian:',
    '    name: company-atlassian',
    '    type: stdio',
    '    cmd: mcp-atlassian',
    '    args: []',
    '    envs:',
    '      JIRA_URL: "https://jira.cybertech.vn"',
    '      JIRA_PERSONAL_TOKEN: "keep-goose-jira"',
    '      CONFLUENCE_URL: "https://conf.cybertech.vn"',
    '      CONFLUENCE_PERSONAL_TOKEN: "keep-goose-conf"',
    '      TOOLSETS: "default"',
    '    timeout: 300',
    '    enabled: true'
  ].join('\n') + '\n');

  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({
    model: 'Orchestrator (Neon)',
    agentMode: 'plan'
  }, null, 2));

  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'hooks.json'), JSON.stringify({
    hooks: {
      PostToolUse: [
        { hooks: [{ type: 'command', command: 'C:\\nvm4w\\nodejs\\memorix.cmd hook', timeout: 10 }] },
        { hooks: [{ type: 'command', command: 'C:/Users/Thanh/.orca/agent-hooks/codex-hook.cmd', timeout: 10 }] }
      ]
    }
  }, null, 2));

  const res = runEngine(['--target', 'all', '--yes', '--skip-install', '--force', '--mcp', 'company-atlassian,memorix', '--quiet'], home);
  assert.equal(res.status, 0, res.stderr);

  const agyEnv = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers['company-atlassian'].env;
  assert.equal(agyEnv.JIRA_PERSONAL_TOKEN, 'keep-jira-tok');
  assert.equal(agyEnv.CONFLUENCE_PERSONAL_TOKEN, 'keep-conf-tok');

  const agyHooks = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'hooks.json'), 'utf8'));
  assert.equal(agyHooks.memorix, undefined, 'Antigravity obsolete flat memorix block must be stripped (#7)');
  assert.ok(agyHooks['user-custom']?.Stop?.length === 1, 'User flat hook block must survive');

  const dshYaml = fs.readFileSync(path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), 'utf8');
  assert.equal((dshYaml.match(/- id: mcp-company-atlassian\b/g) || []).length, 1, 'DSH patch must keep exactly 1 mcp-company-atlassian');
  assert.ok(dshYaml.includes('keep-dsh-jira'), 'DSH must preserve JIRA_PERSONAL_TOKEN (#8)');
  assert.ok(dshYaml.includes('keep-dsh-conf'), 'DSH must preserve CONFLUENCE_PERSONAL_TOKEN (#8)');

  const gooseYaml = fs.readFileSync(path.join(gooseDir, 'config.yaml'), 'utf8');
  assert.ok(gooseYaml.includes('keep-goose-jira'), 'Goose must preserve JIRA_PERSONAL_TOKEN (#8)');
  assert.ok(gooseYaml.includes('keep-goose-conf'), 'Goose must preserve CONFLUENCE_PERSONAL_TOKEN (#8)');

  const agySettings = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
  assert.equal(agySettings.agentMode, 'plan', 'agentMode must be preserved when AGY_AGENT_MODE is omitted (#18)');

  const overrideEnv = path.join(home, 'override.env');
  fs.writeFileSync(overrideEnv, 'AGY_AGENT_MODE=auto\n');
  const resOverride = runEngine(['--target', 'antigravity-cli', '--yes', '--skip-install', '--force', '--mcp', 'memorix', '--env-file', overrideEnv, '--quiet'], home);
  assert.equal(resOverride.status, 0, resOverride.stderr);
  const agySettingsOverride = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
  assert.equal(agySettingsOverride.agentMode, 'auto', 'Explicit AGY_AGENT_MODE must override live agentMode (#18)');

  const codexHooksJson = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8')).hooks;
  const codexPostCmds = codexHooksJson.PostToolUse
    .flatMap((g) => (g.hooks || []).map((h) => h.command));
  assert.ok(!codexPostCmds.some((c) => /memorix(?:\.cmd)?\s+hook\b/i.test(c)), 'legacy memorix hook CLI must be stripped');
  assert.ok(codexPostCmds.some((c) => c.includes('memorix-gate.mjs')), 'memorix-gate.mjs must remain');
  assert.ok(codexPostCmds.some((c) => c.includes('codex-hook.cmd')), 'orca hook must remain');
  assert.ok(
    (codexHooksJson.SessionStart || []).some((g) => (g.hooks || []).some((h) => /memorix-gate\.mjs.*\-\-event compact/.test(h.command || ''))),
    'Codex SessionStart compact hook must be registered for memorix'
  );
  assert.ok(
    (codexHooksJson.PreCompact || []).some((g) => (g.hooks || []).some((h) => /memorix-gate\.mjs.*\-\-event pre-compact/.test(h.command || ''))),
    'Codex PreCompact hook must be registered for memorix'
  );
  const claudeHooksJson = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).hooks;
  assert.ok(
    (claudeHooksJson.PreCompact || []).some((g) => (g.hooks || []).some((h) => /memorix-gate\.mjs.*\-\-event pre-compact/.test(h.command || ''))),
    'Claude PreCompact hook must be registered for memorix'
  );
  assert.ok(
    (claudeHooksJson.PostCompact || []).some((g) => (g.hooks || []).some((h) => /memorix-gate\.mjs.*\-\-event post-compact/.test(h.command || ''))),
    'Claude PostCompact hook must be registered for memorix'
  );
});

test('doctor detects retired 9remote in quoted CRLF codex TOML and opencode mcp.servers (#17)', () => {
  const home = tempHome();
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.codex', 'config.toml'),
    '[mcp_servers."9remote"] # retired\r\nurl = "http://127.0.0.1:2208/mcp"\r\n'
  );
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    mcp: {
      servers: { '9remote': { type: 'remote', url: 'http://127.0.0.1:2208/mcp' } }
    }
  }, null, 2));

  const docCodex = runEngine(['--doctor', '--target', 'codex-cli'], home);
  assert.ok(docCodex.stdout.includes('mcp-retired:9remote'), docCodex.stdout);
  const docOc = runEngine(['--doctor', '--target', 'opencode'], home);
  assert.ok(docOc.stdout.includes('mcp-retired:9remote'), docOc.stdout);
});

test('doctor passes on valid quoted user MCP entries and registerJsonHook deduplicates upgraded matcher', () => {
  const home = tempHome();
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.codex', 'config.toml'),
    '[mcp_servers."company-atlassian"]\r\ncommand = "mcp-atlassian"\r\n'
  );
  const docCodex = runEngine(['--doctor', '--target', 'codex-cli'], home);
  assert.ok(docCodex.stdout.includes('PASS  mcp:company-atlassian'), docCodex.stdout);
  assert.ok(!docCodex.stdout.includes('FAIL  mcp:company-atlassian'), docCodex.stdout);

  const settings = {
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'node "pre-tool.mjs"', timeout: 15 }] },
        { matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: 'node "pre-tool.mjs"', timeout: 15 }] }
      ]
    }
  };
  R.registerJsonHook(settings, { event: 'PreToolUse', matcher: 'Bash|PowerShell', command: 'node "pre-tool.mjs"', timeout: 15, shape: 'claude' });
  assert.equal(settings.hooks.PreToolUse.length, 1);
  assert.equal(settings.hooks.PreToolUse[0].matcher, 'Bash|PowerShell');
  assert.equal(settings.hooks.PreToolUse[0].hooks?.[0]?.command, 'node "pre-tool.mjs"');
  assert.equal(settings.hooks.PreToolUse[0].command, undefined);
});

test('installer preserves custom JIRA_URL/CONFLUENCE_URL, respects --env-file over RESUME_FILE, and hardens TOML/YAML/Antigravity/OpenCode merges', () => {
  const home = tempHome();
  const res = runEngine(['--target', 'all', '--mcp', 'company-atlassian', '--yes', '--skip-install'], home);
  assert.equal(res.status, 0, res.stderr);

  // Customize JIRA_URL & tokens on all 4 adapters + add [mcp_servers."agency.internal"] on Codex
  const claudeJsonPath = path.join(home, '.claude.json');
  const claudeJson = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
  claudeJson.mcpServers['company-atlassian'].env.JIRA_URL = 'https://custom-jira.example.com';
  claudeJson.mcpServers['company-atlassian'].env.JIRA_PERSONAL_TOKEN = 'pat-secret-1';
  fs.writeFileSync(claudeJsonPath, JSON.stringify(claudeJson, null, 2));

  const codexTomlPath = path.join(home, '.codex', 'config.toml');
  let codexToml = fs.readFileSync(codexTomlPath, 'utf8');
  codexToml = codexToml.replace('https://jira.cybertech.vn', 'https://custom-jira.example.com');
  codexToml = codexToml.replace('JIRA_PERSONAL_TOKEN = ""', 'JIRA_PERSONAL_TOKEN = "pat-secret-1"');
  codexToml += '\n[mcp_servers."agency.internal"]\ncommand = "custom-agency"\n';
  fs.writeFileSync(codexTomlPath, codexToml);

  const dshPatchPath = path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml');
  let dshPatch = fs.readFileSync(dshPatchPath, 'utf8');
  dshPatch = dshPatch.replace('https://jira.cybertech.vn', 'https://custom-jira.example.com');
  dshPatch = dshPatch.replace('baseURL: http://localhost:20128/v1', () => 'baseURL: http://192.168.1.68:20126/$&/v1 # keep comment');
  fs.writeFileSync(dshPatchPath, dshPatch);

  const gooseYamlPath = path.join(
    U.isWin ? path.join(home, 'AppData', 'Roaming', 'Block', 'goose', 'config') : path.join(home, '.config', 'goose'),
    'config.yaml'
  );
  let gooseYaml = fs.readFileSync(gooseYamlPath, 'utf8');
  gooseYaml = gooseYaml.replace('https://jira.cybertech.vn', 'https://custom-jira.example.com');
  fs.writeFileSync(gooseYamlPath, gooseYaml);

  // #12: Legacy OpenCode mcp.servers migration preserves tokens before deleting servers
  const ocJsonPath = path.join(home, '.config', 'opencode', 'opencode.json');
  fs.writeFileSync(ocJsonPath, JSON.stringify({
    mcp: {
      servers: {
        'company-atlassian': {
          environment: { JIRA_URL: 'https://legacy-oc.example.com', JIRA_PERSONAL_TOKEN: 'oc-legacy-pat' }
        }
      }
    }
  }, null, 2));

  // Stale RESUME_FILE must NOT erase --env-file values when reuse === false
  fs.writeFileSync(path.join(home, 'resume.env'), 'JIRA_URL=https://stale.example.com\nAI_BASE_URL=http://stale:9999/v1\n');

  // Re-run without --env-file: custom JIRA_URL & PAT & [mcp_servers."agency.internal"] & DSH baseURL with comment survive
  const emptyEnv = path.join(home, 'empty2.env');
  fs.writeFileSync(emptyEnv, '');
  const rerunRes = runEngine(['--target', 'all', '--mcp', 'company-atlassian', '--yes', '--skip-install', '--force', '--env-file', emptyEnv], home);
  assert.equal(rerunRes.status, 0, rerunRes.stderr);

  assert.equal(JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8')).mcpServers['company-atlassian'].env.JIRA_URL, 'https://custom-jira.example.com');
  assert.equal(JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8')).mcpServers['company-atlassian'].env.JIRA_PERSONAL_TOKEN, 'pat-secret-1');
  const codexAfter = fs.readFileSync(codexTomlPath, 'utf8');
  assert.ok(codexAfter.includes('https://custom-jira.example.com'), codexAfter);
  assert.ok(codexAfter.includes('[mcp_servers."agency.internal"]'), codexAfter);
  assert.ok(fs.readFileSync(dshPatchPath, 'utf8').includes('https://custom-jira.example.com'));
  assert.ok(fs.readFileSync(dshPatchPath, 'utf8').includes('http://192.168.1.68:20126/$&/v1'));
  assert.ok(fs.readFileSync(gooseYamlPath, 'utf8').includes('https://custom-jira.example.com'));
  const ocAfter = JSON.parse(fs.readFileSync(ocJsonPath, 'utf8'));
  assert.equal(ocAfter.mcp['company-atlassian'].environment.JIRA_URL, 'https://legacy-oc.example.com');
  assert.equal(ocAfter.mcp['company-atlassian'].environment.JIRA_PERSONAL_TOKEN, 'oc-legacy-pat');
  assert.equal(ocAfter.mcp.servers, undefined);

  // #3: Windows DSH Desktop sync is fail-closed when desktop cordis.patch.yml has unsupported YAML
  if (U.isWin) {
    const home2 = tempHome();
    const cliProf2 = path.join(home2, '.dsh', 'profiles', 'web');
    const deskProf2 = path.join(home2, 'AppData', 'Roaming', 'dsh-desktop', 'harness', 'profiles', 'web');
    fs.mkdirSync(cliProf2, { recursive: true });
    fs.mkdirSync(deskProf2, { recursive: true });
    const initDsh2 = runEngine(['--target', 'dsh', '--mcp', 'company-atlassian', '--yes', '--skip-install'], home2);
    assert.equal(initDsh2.status, 0, initDsh2.stderr);
    const deskPatch2 = path.join(deskProf2, 'cordis.patch.yml');
    fs.appendFileSync(deskPatch2, '\n- id: custom-block\n  note: |\n    keep me\n');
    const rerunDsh2 = runEngine(['--target', 'dsh', '--mcp', 'company-atlassian', '--yes', '--skip-install', '--force'], home2);
    assert.equal(rerunDsh2.status, 0, rerunDsh2.stderr);
    assert.ok(fs.readFileSync(deskPatch2, 'utf8').includes('keep me'));
  }

  // Re-run WITH --env-file override: updates despite stale resume.env
  const overrideEnv = path.join(home, 'override.env');
  fs.writeFileSync(overrideEnv, 'JIRA_URL=https://prod-jira.example.com\n');
  const overrideRes = runEngine(['--target', 'all', '--mcp', 'company-atlassian', '--yes', '--skip-install', '--force', '--env-file', overrideEnv], home);
  assert.equal(overrideRes.status, 0, overrideRes.stderr);
  assert.equal(JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8')).mcpServers['company-atlassian'].env.JIRA_URL, 'https://prod-jira.example.com');
  assert.ok(fs.readFileSync(codexTomlPath, 'utf8').includes('https://prod-jira.example.com'));

  // Antigravity selective matcher upgrade strips legacy ".*" catch-all while preserving co-located user hooks
  const agyHooks = {
    'review-gate-readonly': {
      enabled: true,
      PreToolUse: [
        { matcher: '.*', hooks: [{ type: 'command', command: 'node "rg.mjs" --pre-tool', timeout: 15 }, { type: 'command', command: 'node "user-hook.mjs"', timeout: 15 }] }
      ]
    }
  };
  R.registerJsonHook(agyHooks, {
    shape: 'antigravity',
    name: 'review-gate-readonly',
    event: 'PreToolUse',
    matcher: ['edit_file', 'write_file'],
    command: 'node "rg.mjs" --pre-tool',
    timeout: 15
  });
  assert.equal(agyHooks['review-gate-readonly'].PreToolUse.length, 3);
  assert.equal(agyHooks['review-gate-readonly'].PreToolUse[0].hooks.length, 1);
  assert.equal(agyHooks['review-gate-readonly'].PreToolUse[0].hooks[0].command, 'node "user-hook.mjs"');
});

test('regression: $-patterns via real runEngine/Goose/hook commands, TOML inline # comments on cleanup, registerJsonHook legacy cleanup, YAML whitespace/empty scalars, and OpenCode legacy doctor FAIL', () => {
  // #1: Real runEngine Codex TOML (# <<MCP_SERVERS>>), Goose YAML (# <<GOOSE_EXTENSIONS>>), and resolveBareHookCommands with $-patterns
  const patEnv = 'tok$$$&end';
  const patHome = tempHome();
  const patEnvFile = path.join(patHome, 'pat.env');
  fs.writeFileSync(patEnvFile, `JIRA_PERSONAL_TOKEN=${patEnv}\n`);
  const patCodexRes = runEngine(['--target', 'codex-cli', '--mcp', 'company-atlassian', '--yes', '--skip-install', '--force', '--env-file', patEnvFile], patHome);
  assert.equal(patCodexRes.status, 0, patCodexRes.stderr);
  const patCodexToml = fs.readFileSync(path.join(patHome, '.codex', 'config.toml'), 'utf8');
  assert.ok(patCodexToml.includes(patEnv), patCodexToml);
  assert.ok(!patCodexToml.includes('# <<MCP_SERVERS>>'), patCodexToml);

  const gooseOut = R.mergeGooseConfig('# <<GOOSE_EXTENSIONS>>\n', [
    { id: 'test', spec: { command: 'node', args: ['a.js'], env: { TOKEN: patEnv } } }
  ]);
  assert.ok(gooseOut.includes(patEnv), gooseOut);
  const hookObj = { hooks: [{ command: 'mycmd --flag' }] };
  R.resolveBareHookCommands(hookObj, 'mycmd', 'C:\\Program Files\\$&$1\\mycmd.cmd');
  assert.equal(hookObj.hooks[0].command, '"C:\\Program Files\\$&$1\\mycmd.cmd" --flag');

  // #2: Re-running --target codex-cli cleans [mcp_servers."9remote"] # retired and preserves user # comment
  const home = tempHome();
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  const codexCfg = path.join(home, '.codex', 'config.toml');
  fs.writeFileSync(
    codexCfg,
    '[mcp_servers."9remote"] # retired\r\nurl = "http://127.0.0.1:2208/mcp"\r\n\r\n[mcp_servers."user-keep"] # keep comment\r\ncommand = "foo"\r\n'
  );
  const codexRerun = runEngine(['--target', 'codex-cli', '--mcp', 'company-atlassian', '--yes', '--skip-install', '--force'], home);
  assert.equal(codexRerun.status, 0, codexRerun.stderr);
  const codexAfter = fs.readFileSync(codexCfg, 'utf8');
  assert.ok(!codexAfter.includes('9remote'), codexAfter);
  assert.ok(codexAfter.includes('[mcp_servers."user-keep"] # keep comment'), codexAfter);
  const codexDoc = runEngine(['--doctor', '--target', 'codex-cli'], home);
  assert.ok(!codexDoc.stdout.includes('mcp-retired:9remote'), codexDoc.stdout);

  // #3: registerJsonHook strips legacy catch-all (matcher == null) and shared matcher groups while preserving unrelated empty user groups
  const claudeSettings = {
    hooks: {
      PreToolUse: [
        { hooks: [{ type: 'command', command: 'node "pre-tool.mjs"', timeout: 15 }] },
        { matcher: '.*', hooks: [{ type: 'command', command: 'node "pre-tool.mjs"', timeout: 15 }, { type: 'command', command: 'node "user.mjs"', timeout: 15 }] },
        { matcher: 'EmptyUser', hooks: [] }
      ]
    }
  };
  R.registerJsonHook(claudeSettings, {
    shape: 'claude',
    event: 'PreToolUse',
    matcher: ['Bash', 'PowerShell'],
    command: 'node "pre-tool.mjs"',
    timeout: 15
  });
  assert.ok(!claudeSettings.hooks.PreToolUse.some((g) => g.matcher == null), JSON.stringify(claudeSettings));
  assert.ok(claudeSettings.hooks.PreToolUse.some((g) => g.matcher === '.*' && g.hooks?.length === 1 && g.hooks[0].command === 'node "user.mjs"'), JSON.stringify(claudeSettings));
  assert.ok(claudeSettings.hooks.PreToolUse.some((g) => g.matcher === 'EmptyUser' && Array.isArray(g.hooks) && g.hooks.length === 0), JSON.stringify(claudeSettings));

  const agySettings = {
    'review-gate-readonly': {
      enabled: true,
      PreToolUse: [
        { matcher: 'EmptyAgy', hooks: [] },
        { matcher: '.*', hooks: [{ type: 'command', command: 'node "rg.mjs"', timeout: 15 }] }
      ]
    }
  };
  R.registerJsonHook(agySettings, {
    shape: 'antigravity',
    name: 'review-gate-readonly',
    event: 'PreToolUse',
    matcher: ['edit_file'],
    command: 'node "rg.mjs"',
    timeout: 15
  });
  assert.ok(agySettings['review-gate-readonly'].PreToolUse.some((g) => g.matcher === 'EmptyAgy' && g.hooks.length === 0));

  // #10: DSH YAML trailing spaces preserved; empty "" or null do NOT overwrite valid default
  const dshInit = runEngine(['--target', 'dsh', '--mcp', 'company-atlassian', '--yes', '--skip-install'], home);
  assert.equal(dshInit.status, 0, dshInit.stderr);
  const dshPatch = path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml');
  fs.writeFileSync(dshPatch, fs.readFileSync(dshPatch, 'utf8').replace('baseURL: http://localhost:20128/v1', 'baseURL: http://custom:1234/v1  '));
  const dshRerun1 = runEngine(['--target', 'dsh', '--mcp', 'company-atlassian', '--yes', '--skip-install', '--force'], home);
  assert.equal(dshRerun1.status, 0, dshRerun1.stderr);
  assert.ok(fs.readFileSync(dshPatch, 'utf8').includes('baseURL: http://custom:1234/v1'));
  fs.writeFileSync(dshPatch, fs.readFileSync(dshPatch, 'utf8').replace('baseURL: http://custom:1234/v1', 'baseURL: ""'));
  const dshRerun2 = runEngine(['--target', 'dsh', '--mcp', 'company-atlassian', '--yes', '--skip-install', '--force'], home);
  assert.equal(dshRerun2.status, 0, dshRerun2.stderr);
  assert.ok(!fs.readFileSync(dshPatch, 'utf8').includes('baseURL: ""'));

  // #12: OpenCode legacy mcp.servers.<active> reports FAIL (no false PASS) in --doctor
  const ocHome = tempHome();
  fs.mkdirSync(path.join(ocHome, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(ocHome, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    mcp: {
      servers: {
        'company-atlassian': { type: 'local', command: ['mcp-atlassian'], environment: { JIRA_URL: 'https://x' } }
      }
    }
  }, null, 2));
  const ocDoc = runEngine(['--doctor', '--target', 'opencode'], ocHome);
  assert.ok(ocDoc.stdout.includes('FAIL  mcp:company-atlassian'), ocDoc.stdout);
  assert.ok(ocDoc.stdout.includes('legacy mcp.servers.company-atlassian'), ocDoc.stdout);
  assert.ok(!ocDoc.stdout.includes('PASS  mcp:company-atlassian'), ocDoc.stdout);

  // task-7469 High #3: OpenCode migration preserves secret from mcp.servers.<id> even when mcp.<id>.environment exists with empty ""
  const ocSecHome = tempHome();
  fs.mkdirSync(path.join(ocSecHome, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(ocSecHome, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    mcp: {
      'company-atlassian': {
        type: 'local',
        command: ['mcp-atlassian'],
        environment: { JIRA_URL: '', JIRA_PERSONAL_TOKEN: '' }
      },
      servers: {
        'company-atlassian': {
          type: 'local',
          command: ['mcp-atlassian'],
          environment: { JIRA_URL: 'https://jira.example.com', JIRA_PERSONAL_TOKEN: 'real-secret-token' }
        }
      }
    }
  }, null, 2));
  const ocMig = runEngine(['--target', 'opencode', '--mcp', 'company-atlassian', '--yes', '--skip-install', '--force'], ocSecHome);
  assert.equal(ocMig.status, 0, ocMig.stderr);
  const ocMigrated = JSON.parse(fs.readFileSync(path.join(ocSecHome, '.config', 'opencode', 'opencode.json'), 'utf8'));
  assert.equal(ocMigrated.mcp['company-atlassian'].environment.JIRA_URL, 'https://jira.example.com');
  assert.equal(ocMigrated.mcp['company-atlassian'].environment.JIRA_PERSONAL_TOKEN, 'real-secret-token');
  assert.equal(ocMigrated.mcp.servers, undefined);

  // task-7469 Medium #11: stripRetiredHooks preserves unrelated pre-existing empty hook groups
  const claudeEmptyHome = tempHome();
  fs.mkdirSync(path.join(claudeEmptyHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(claudeEmptyHome, '.claude', 'settings.json'), JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: 'UserEmpty', hooks: [] }
      ]
    }
  }, null, 2));
  const claudeEmptyRes = runEngine(['--target', 'claude-code', '--mcp', 'none', '--yes', '--skip-install', '--force'], claudeEmptyHome);
  assert.equal(claudeEmptyRes.status, 0, claudeEmptyRes.stderr);
  const claudeEmptySettings = JSON.parse(fs.readFileSync(path.join(claudeEmptyHome, '.claude', 'settings.json'), 'utf8'));
  assert.ok(claudeEmptySettings.hooks.PreToolUse.some((g) => g.matcher === 'UserEmpty' && Array.isArray(g.hooks) && g.hooks.length === 0));

  // task-7960 Medium #8 & #9: OpenCode migrates custom servers from legacy mcp.servers.<id> -> mcp.<id> (and --doctor passes),
  // and MCP-only JSON recovers from non-object mcpServers/root under --force without numeric "0" keys
  const ocCustomHome = tempHome();
  fs.mkdirSync(path.join(ocCustomHome, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(ocCustomHome, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    mcp: {
      servers: {
        'my-custom': { type: 'local', command: ['node', 'custom.js'], env: { FOO: 'bar' } }
      }
    }
  }, null, 2));
  const ocCustMig = runEngine(['--target', 'opencode', '--mcp', 'company-atlassian', '--yes', '--skip-install', '--force'], ocCustomHome);
  assert.equal(ocCustMig.status, 0, ocCustMig.stderr);
  const ocCustData = JSON.parse(fs.readFileSync(path.join(ocCustomHome, '.config', 'opencode', 'opencode.json'), 'utf8'));
  assert.deepEqual(ocCustData.mcp['my-custom'].environment, { FOO: 'bar' });
  assert.equal(ocCustData.mcp['my-custom'].env, undefined);
  assert.equal(ocCustData.mcp.servers, undefined);
  const ocCustDoc = runEngine(['--doctor', '--target', 'opencode'], ocCustomHome);
  assert.ok(ocCustDoc.stdout.includes('PASS  mcp:my-custom'), ocCustDoc.stdout);
  assert.ok(ocCustDoc.stdout.includes('PASS  mcp:company-atlassian'), ocCustDoc.stdout);
  assert.ok(!ocCustDoc.stdout.includes('FAIL  mcp:my-custom'), ocCustDoc.stdout);
  assert.ok(!ocCustDoc.stdout.includes('legacy mcp.servers.'), ocCustDoc.stdout);

  const agyBadMcpHome = tempHome();
  fs.mkdirSync(path.join(agyBadMcpHome, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(path.join(agyBadMcpHome, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: ['stale'] }));
  const agyRecover = runEngine(['--target', 'antigravity-cli', '--mcp', 'context7', '--yes', '--skip-install', '--force'], agyBadMcpHome);
  assert.equal(agyRecover.status, 0, agyRecover.stderr);
  const agyMcpObj = JSON.parse(fs.readFileSync(path.join(agyBadMcpHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
  assert.equal(agyMcpObj.mcpServers['0'], undefined);
  assert.ok(agyMcpObj.mcpServers.context7);
});

test('omp and opencode install memorix-recall.mjs under hooks/, flag misplaced legacy auto-load copies in --doctor, and trigger forbiddenFiles cleanup on install', () => {
  const home = tempHome();
  const ompMisplaced = path.join(home, '.omp', 'extensions', 'memorix-recall.mjs');
  const ocMisplaced = path.join(home, '.config', 'opencode', 'plugins', 'memorix-recall.mjs');

  // Clean install writes canonical hooks/memorix-recall.mjs (never inside auto-load extensions/plugins) and passes --doctor
  for (const target of ['omp', 'opencode']) {
    const inst = runEngine(['--target', target, '--memorix', '--yes', '--skip-install', '--force', '--quiet'], home);
    assert.equal(inst.status, 0, `${target}: ${inst.stderr || inst.stdout}`);
  }
  assert.equal(fs.existsSync(ompMisplaced), false);
  assert.equal(fs.existsSync(ocMisplaced), false);
  assert.equal(fs.existsSync(path.join(home, '.omp', 'agent', 'hooks', 'memorix-recall.mjs')), true);
  assert.equal(fs.existsSync(path.join(home, '.config', 'opencode', 'hooks', 'memorix-recall.mjs')), true);
  assert.equal(fs.existsSync(path.join(home, '.memorix', 'patch-memorix.mjs')), true, 'installMemorixWrapper must sync ~/.memorix/patch-memorix.mjs for ensure-serve-http auto-heal');
  assert.equal(fs.existsSync(path.join(home, '.memorix', 'ensure-serve-http.mjs')), true);
  for (const target of ['omp', 'opencode']) {
    const cleanDoc = runEngine(['--doctor', '--target', target], home);
    assert.doesNotMatch(cleanDoc.stdout, /FAIL\s+forbidden:memorix-recall\.mjs/);
  }

  // Introducing misplaced legacy copies causes --doctor to FAIL via verify.forbiddenAbsent
  // and causes P8 install to invoke forbiddenFiles cleanup (code omp-/opencode-misplaced-memorix-recall)
  fs.mkdirSync(path.dirname(ompMisplaced), { recursive: true });
  fs.mkdirSync(path.dirname(ocMisplaced), { recursive: true });
  fs.writeFileSync(ompMisplaced, '// stale misplaced omp recall\n');
  fs.writeFileSync(ocMisplaced, '// stale misplaced opencode recall\n');
  for (const target of ['omp', 'opencode']) {
    const doc = runEngine(['--doctor', '--target', target], home);
    assert.notEqual(doc.status, 0, `${target} --doctor must fail when misplaced memorix-recall.mjs exists`);
    assert.match(doc.stdout, /FAIL\s+forbidden:memorix-recall\.mjs/);

    const cleanup = runEngine(['--target', target, '--memorix', '--yes', '--skip-install', '--force'], home);
    const code = target === 'omp' ? 'omp-misplaced-memorix-recall' : 'opencode-misplaced-memorix-recall';
    assert.match(cleanup.stdout + cleanup.stderr, new RegExp(code));
    if (!U.isWin) {
      assert.equal(cleanup.status, 0, `${target}: ${cleanup.stderr || cleanup.stdout}`);
      assert.equal(fs.existsSync(target === 'omp' ? ompMisplaced : ocMisplaced), false);
    }
  }
});

test('manifest unionArrayKeys and preserveDefaultKeys survive --overwrite-all re-runs for claude-code and antigravity-cli', () => {
  const home = tempHome();
  const claudeDir = path.join(home, '.claude');
  const agyDir = path.join(home, '.gemini', 'antigravity-cli');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(agyDir, { recursive: true });

  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({
    env: { BASH_MAX_OUTPUT_LENGTH: '12345' },
    prefersReducedMotion: false,
    permissions: {
      allow: ['Read(src/**)'],
      deny: ['Bash(git push --force*)', 'Read(**/.env)']
    }
  }, null, 2));

  fs.writeFileSync(path.join(agyDir, 'settings.json'), JSON.stringify({
    verbosity: 'high',
    showTips: true
  }, null, 2));

  const claudeRes1 = runEngine(['--target', 'claude-code', '--overwrite-all', '--skip-install', '--mcp', 'none', '--yes'], home);
  assert.equal(claudeRes1.status, 0, claudeRes1.stderr || claudeRes1.stdout);
  const claudeSettings1 = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));

  assert.deepEqual(claudeSettings1.permissions.allow, ['Read(src/**)']);
  assert.equal(claudeSettings1.permissions.deny[0], 'Bash(git push --force*)', 'user deny rules must stay first');
  assert.ok(claudeSettings1.permissions.deny.includes('Read(**/*.pem)'), 'template-only deny rule must be merged in');
  assert.ok(claudeSettings1.permissions.deny.includes('Read(**/secrets/**)'), 'template-only deny rule must be merged in');
  assert.equal(claudeSettings1.permissions.deny.filter((r) => r === 'Read(**/.env)').length, 1, 'duplicate deny rule must be deduped');
  assert.equal(claudeSettings1.prefersReducedMotion, false, 'user prefersReducedMotion must survive re-run');
  assert.equal(claudeSettings1.env.BASH_MAX_OUTPUT_LENGTH, '12345', 'user BASH_MAX_OUTPUT_LENGTH must survive re-run');

  const claudeRes2 = runEngine(['--target', 'claude-code', '--overwrite-all', '--skip-install', '--mcp', 'none', '--yes'], home);
  assert.equal(claudeRes2.status, 0, claudeRes2.stderr || claudeRes2.stdout);
  const claudeSettings2 = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  assert.deepEqual(claudeSettings2, claudeSettings1, 'claude settings must be idempotent across repeated --overwrite-all runs');

  const agyRes1 = runEngine(['--target', 'antigravity-cli', '--overwrite-all', '--skip-install', '--mcp', 'none', '--yes'], home);
  assert.equal(agyRes1.status, 0, agyRes1.stderr || agyRes1.stdout);
  const agySettings1 = JSON.parse(fs.readFileSync(path.join(agyDir, 'settings.json'), 'utf8'));
  assert.equal(agySettings1.verbosity, 'high', 'user verbosity must survive re-run');
  assert.equal(agySettings1.showTips, true, 'user showTips must survive re-run');
  assert.equal(agySettings1.copyOnSelect, true, 'missing default key should be filled from template');

  const agyRes2 = runEngine(['--target', 'antigravity-cli', '--overwrite-all', '--skip-install', '--mcp', 'none', '--yes'], home);
  assert.equal(agyRes2.status, 0, agyRes2.stderr || agyRes2.stdout);
  const agySettings2 = JSON.parse(fs.readFileSync(path.join(agyDir, 'settings.json'), 'utf8'));
  assert.deepEqual(agySettings2, agySettings1, 'antigravity settings must be idempotent across repeated --overwrite-all runs');
});

test('claude settings template leaves autoCompactEnabled to the user and keeps live preferences across sync', () => {
  const template = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', 'claude', 'settings.json'), 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(template, 'autoCompactEnabled'), false, 'template must not force autoCompactEnabled');
  assert.notEqual(template.autoCompactEnabled, false);

  const home = tempHome();
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({
    autoCompactEnabled: true,
    theme: 'light',
    model: 'opus',
    promptCacheTtl: '5m',
    subagentPromptCacheTtl: '5m',
    enableWorkflows: false,
    modelSettings: { 'claude-opus-5': { effortLevel: 'low' } }
  }, null, 2));

  const res = runEngine(['--target', 'claude-code', '--overwrite-all', '--skip-install', '--mcp', 'none', '--yes'], home);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  assert.equal(settings.autoCompactEnabled, true, 'live autoCompactEnabled must survive installer sync');
  assert.equal(settings.theme, 'light', 'live theme must survive installer sync');
  assert.equal(settings.model, 'opus', 'live model must survive installer sync');
  assert.equal(settings.promptCacheTtl, '5m', 'live promptCacheTtl must survive installer sync');
  assert.equal(settings.subagentPromptCacheTtl, '5m', 'live subagentPromptCacheTtl must survive installer sync');
  assert.equal(settings.enableWorkflows, false, 'live enableWorkflows must survive installer sync');
  assert.deepEqual(settings.modelSettings, { 'claude-opus-5': { effortLevel: 'low' } }, 'keys absent from template must survive');
  assert.equal(settings.prefersReducedMotion, true, 'template default fills keys missing from live settings');
});

