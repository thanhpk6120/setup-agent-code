#!/usr/bin/env node
// Install the Orchestrator for the Claude host only. Does not touch any other agent's config.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = { claudeDir: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), claudeJson: process.env.CLAUDE_JSON || path.join(os.homedir(), '.claude.json'), dryRun: false, force: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--claude-dir' || a === '--claude-json') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) {
        console.error(`Missing value for ${a}`);
        process.exit(2);
      }
      i++;
      if (a === '--claude-dir') out.claudeDir = path.resolve(value);
      else out.claudeJson = path.resolve(value);
    } else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--force') out.force = true;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

function copyFile(src, dest, { dryRun, force = false, backup = false }) {
  if (!fs.existsSync(src)) throw new Error(`Missing template: ${src}`);
  const exists = fs.existsSync(dest);
  const same = exists && fs.readFileSync(src, 'utf8') === fs.readFileSync(dest, 'utf8');
  if (same) return { dest, action: 'unchanged' };
  if (exists && !force) return { dest, action: 'kept' };
  if (dryRun) return { dest, action: exists ? 'overwrite' : 'create' };
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  if (exists && backup) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(dest, `${dest}.bak.${stamp}`);
  }
  fs.writeFileSync(dest, fs.readFileSync(src));
  return { dest, action: exists ? 'updated' : 'created' };
}

function ensureClaudeHooks(claudeDir, { dryRun }) {
  const settingsPath = path.join(claudeDir, 'settings.json');
  let data = {};
  if (fs.existsSync(settingsPath)) {
    const raw = fs.readFileSync(settingsPath, 'utf8').trim();
    data = raw ? JSON.parse(raw) : {};
  }
  if (!data.hooks || typeof data.hooks !== 'object' || Array.isArray(data.hooks)) data.hooks = {};
  const hookScript = path.join(claudeDir, 'hooks', 'review-gate.mjs');
  const hostTokenScript = path.join(claudeDir, 'hooks', 'orchestrator-host-token.mjs');
  const gateScript = path.join(claudeDir, 'hooks', 'orchestrator-gate.mjs');
  const desired = [
    ['Stop', null, `node "${hookScript}"`, 10, 'hooks/review-gate.mjs'],
    ['PreToolUse', 'Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell|WebFetch|WebSearch|Agent|Task|mcp__.*', `node "${hookScript}" --pre-tool`, 5, 'hooks/review-gate.mjs'],
    ['PostToolUse', 'Bash|PowerShell|Agent|Task', `node "${hookScript}" --post-tool`, 5, 'hooks/review-gate.mjs'],
    ['UserPromptSubmit', null, `node "${hostTokenScript}"`, 5, 'hooks/orchestrator-host-token.mjs'],
    ['UserPromptSubmit', null, `node "${gateScript}"`, 5, 'hooks/orchestrator-gate.mjs'],
    ['PreToolUse', 'Edit|Write|MultiEdit|NotebookEdit|mcp__orchestrator__.*', `node "${gateScript}"`, 5, 'hooks/orchestrator-gate.mjs'],
    ['PreToolUse', 'mcp__orchestrator__.*', `node "${hostTokenScript}"`, 5, 'hooks/orchestrator-host-token.mjs'],
    ['SessionEnd', null, `node "${hostTokenScript}"`, 5, 'hooks/orchestrator-host-token.mjs']
  ];
  let changed = false;
  for (const [event, matcher, command, timeout, needle] of desired) {
    const list = Array.isArray(data.hooks[event]) ? data.hooks[event] : [];
    const exists = list.some((entry) => Array.isArray(entry?.hooks) && entry.hooks.some((h) => String(h?.command || '').replace(/\\/g, '/').includes(needle)));
    if (exists) continue;
    const entry = { hooks: [{ type: 'command', command, timeout }] };
    if (matcher) entry.matcher = matcher;
    list.push(entry);
    data.hooks[event] = list;
    changed = true;
  }
  // Legacy classifier router is replaced by the deterministic orchestrator-gate.
  for (const event of Object.keys(data.hooks)) {
    const list = Array.isArray(data.hooks[event]) ? data.hooks[event] : [];
    const kept = list.filter((entry) => !(Array.isArray(entry?.hooks) && entry.hooks.some((h) => String(h?.command || '').replace(/\\/g, '/').includes('hooks/orchestrator-router.mjs'))));
    if (kept.length !== list.length) {
      data.hooks[event] = kept;
      changed = true;
    }
  }
  if (!changed) return { dest: settingsPath, action: 'unchanged' };
  if (dryRun) return { dest: settingsPath, action: 'update hooks' };
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  if (fs.existsSync(settingsPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(settingsPath, `${settingsPath}.bak.${stamp}`);
  }
  fs.writeFileSync(settingsPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return { dest: settingsPath, action: 'updated hooks' };
}

function installClaudeMcp(claudeJson, claudeDir, { dryRun }) {
  let data = {};
  if (fs.existsSync(claudeJson)) {
    const raw = fs.readFileSync(claudeJson, 'utf8').trim();
    data = raw ? JSON.parse(raw) : {};
  }
  if (!data.mcpServers || typeof data.mcpServers !== 'object' || Array.isArray(data.mcpServers)) data.mcpServers = {};
  const configPath = path.join(claudeDir, 'orchestrator', 'orchestrator.json');
  const serverPath = path.join(claudeDir, 'orchestrator', 'mcp-server.mjs');
  const entry = {
    type: 'stdio',
    command: 'node',
    args: [serverPath],
    env: { ORCHESTRATOR_CONFIG: configPath }
  };
  const before = JSON.stringify(data.mcpServers.orchestrator || null);
  data.mcpServers.orchestrator = entry;
  const after = JSON.stringify(entry);
  if (before === after) return { file: claudeJson, action: 'unchanged' };
  if (dryRun) return { file: claudeJson, action: before === 'null' ? 'add orchestrator' : 'update orchestrator' };
  fs.mkdirSync(path.dirname(claudeJson), { recursive: true });
  if (fs.existsSync(claudeJson)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(claudeJson, `${claudeJson}.bak.${stamp}`);
  }
  fs.writeFileSync(claudeJson, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return { file: claudeJson, action: before === 'null' ? 'added orchestrator' : 'updated orchestrator' };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node scripts/orchestrator-install-claude.mjs [--claude-dir <dir>] [--claude-json <file>] [--dry-run] [--force]');
    return;
  }
  const { claudeDir, claudeJson, dryRun, force } = opts;
  const actions = [];
  const runtimeFiles = fs.readdirSync(path.join(ROOT, 'orchestrator')).filter((f) => f.endsWith('.mjs') || f === 'orchestrator.json');
  for (const file of runtimeFiles) {
    const isConfig = file === 'orchestrator.json';
    actions.push(copyFile(
      path.join(ROOT, 'orchestrator', file),
      path.join(claudeDir, 'orchestrator', file),
      { dryRun, force: isConfig ? force : true, backup: true }
    ));
  }
  actions.push(copyFile(
    path.join(ROOT, 'templates', 'hooks', 'common', 'review-gate-acp-broker.mjs'),
    path.join(claudeDir, 'orchestrator', 'review-gate-acp-broker.mjs'),
    { dryRun, force: true, backup: true }
  ));
  actions.push(copyFile(
    path.join(ROOT, 'templates', 'hooks', 'common', 'review-gate-delegated.mjs'),
    path.join(claudeDir, 'orchestrator', 'review-gate-delegated.mjs'),
    { dryRun, force: true, backup: true }
  ));
  actions.push(copyFile(
    path.join(ROOT, 'templates', 'hooks', 'common', 'review-gate-delegated.mjs'),
    path.join(claudeDir, 'hooks', 'review-gate-delegated.mjs'),
    { dryRun, force: true, backup: true }
  ));
  for (const dep of ['review-gate-accel.mjs', 'review-gate-backends.mjs', 'review-gate-acp-broker.mjs']) {
    const src = dep === 'review-gate-acp-broker.mjs'
      ? path.join(ROOT, 'templates', 'hooks', 'common', dep)
      : path.join(ROOT, 'templates', 'hooks', 'common', dep);
    actions.push(copyFile(src, path.join(claudeDir, 'hooks', dep), { dryRun, force: true, backup: true }));
  }
  actions.push(copyFile(
    path.join(ROOT, 'templates', 'common', 'review-prompt.md'),
    path.join(claudeDir, 'review-prompt.md'),
    { dryRun, force: false }
  ));
  actions.push(copyFile(
    path.join(ROOT, 'templates', 'claude', 'review-gate.json'),
    path.join(claudeDir, 'review-gate.json'),
    { dryRun, force: false }
  ));
  for (const agentFile of ['orchestrator-worker.md', 'orchestrator-researcher.md', 'advisor-readonly.md']) {
    actions.push(copyFile(
      path.join(ROOT, 'templates', 'claude', 'agents', agentFile),
      path.join(claudeDir, 'agents', agentFile),
      { dryRun, force: true, backup: true }
    ));
  }
  actions.push(copyFile(
    path.join(ROOT, 'templates', 'claude', 'skills', 'orchestrate', 'SKILL.md'),
    path.join(claudeDir, 'skills', 'orchestrate', 'SKILL.md'),
    { dryRun, force: true, backup: true }
  ));
  actions.push(copyFile(
    path.join(ROOT, 'templates', 'hooks', 'claude', 'review-gate.mjs'),
    path.join(claudeDir, 'hooks', 'review-gate.mjs'),
    { dryRun, force: true, backup: true }
  ));
  actions.push(copyFile(
    path.join(ROOT, 'templates', 'hooks', 'claude', 'orchestrator-host-token.mjs'),
    path.join(claudeDir, 'hooks', 'orchestrator-host-token.mjs'),
    { dryRun, force: true, backup: true }
  ));
  actions.push(copyFile(
    path.join(ROOT, 'templates', 'hooks', 'claude', 'orchestrator-gate.mjs'),
    path.join(claudeDir, 'hooks', 'orchestrator-gate.mjs'),
    { dryRun, force: true, backup: true }
  ));
  for (const commandFile of ['direct.md', 'orch.md']) {
    actions.push(copyFile(
      path.join(ROOT, 'templates', 'claude', 'commands', commandFile),
      path.join(claudeDir, 'commands', commandFile),
      { dryRun, force: true, backup: true }
    ));
  }
  actions.push(ensureClaudeHooks(claudeDir, { dryRun }));
  actions.push(installClaudeMcp(claudeJson, claudeDir, { dryRun }));
  for (const a of actions) {
    console.log(`${dryRun ? '[dry-run] ' : ''}${a.action}: ${a.dest || a.file}`);
  }
  if (!dryRun) console.log('Claude-only orchestrator installed. Restart Claude Code to load the orchestrator MCP server.');
}

main();
