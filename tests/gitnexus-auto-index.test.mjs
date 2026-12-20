import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as U from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE_DIR = path.join(ROOT, 'templates', 'hooks', 'gitnexus');
const AUTO_INDEX = path.join(TEMPLATE_DIR, 'gitnexus-auto-index.mjs');
const WRAPPER = path.join(TEMPLATE_DIR, 'gitnexus-mcp-wrapper.mjs');
const COMMON = path.join(TEMPLATE_DIR, 'gitnexus-common.mjs');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sac-gitnexus-test-'));

after(() => {
  if (fs.existsSync(TMP_ROOT)) U.trash(TMP_ROOT);
});

function makeDir(name) {
  const dir = path.isAbsolute(name) ? name : path.join(TMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function nodeShim(dir, name, target) {
  if (process.platform === 'win32') {
    const shim = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${target}" %*\r\n`);
    return shim;
  }
  const shim = path.join(dir, name);
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${target}" "$@"\n`, { mode: 0o755 });
  fs.chmodSync(shim, 0o755);
  return shim;
}

function makeFakeGitnexus(baseDir) {
  const dir = makeDir(baseDir);
  const script = path.join(dir, 'fake-gitnexus.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
const stateFile = process.env.FAKE_GITNEXUS_STATE;
const args = process.argv.slice(2);
const read = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const write = (value) => fs.writeFileSync(stateFile, JSON.stringify(value, null, 2));
const state = read();
state.calls = Array.isArray(state.calls) ? state.calls : [];
state.calls.push(args);
if (args[0] === 'status') {
  write(state);
  if (!state.indexed) {
    console.log(JSON.stringify({ schemaVersion: 1, repository: state.repo, error: state.statusError || 'not-indexed' }));
    process.exit(0);
  }
  console.log(JSON.stringify({
    schemaVersion: 1,
    repository: state.repo,
    status: 'registered',
    index: { indexedAt: '2026-01-01T00:00:00.000Z', commit: state.indexedCommit || '', incompleteReasons: [] },
    current: { commit: state.currentCommit || '' }
  }));
  process.exit(0);
}
if (args[0] === 'analyze') {
  if (args.includes('--index-only')) {
    state.indexed = true;
    state.indexedCommit = state.currentCommit || '';
    state.analyzed = (state.analyzed || 0) + 1;
  }
  if (args.includes('--repair-fts')) state.repaired = true;
  write(state);
  if (args.includes('--index-only') && state.warnFts) {
    console.log('Graph and embeddings analysis completed successfully. Run \\x60gitnexus analyze --repair-fts\\x60 to retry.');
  } else if (args.includes('--index-only') && state.warnFtsUnavailable) {
    console.log('Warning: full-text/BM25 search is disabled — FTS extension was unavailable. Install it once with network access, then run gitnexus analyze --repair-fts');
  } else {
    console.log('Repository indexed successfully (0.1s)');
  }
  process.exit(0);
}
process.exit(1);
`);
  return { dir, shim: nodeShim(dir, 'gitnexus', script) };
}

function makeRepo(baseDir, name) {
  const repo = makeDir(path.join(baseDir, name));
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  return repo;
}

function writeState(file, state) {
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
  return state;
}

function readState(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function runAutoIndex(args, env = {}) {
  return spawnSync(process.execPath, [AUTO_INDEX, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env }
  });
}

function writeConfig(dir, config) {
  const file = path.join(dir, 'auto-index.json');
  fs.writeFileSync(file, JSON.stringify({
    enabled: true,
    roots: [],
    repos: [],
    maxDepth: 1,
    exclude: [],
    logFile: path.join(dir, 'auto-index.log'),
    ...config
  }, null, 2));
  return file;
}

test('gate indexes missing repo with --index-only, skips up-to-date, then re-indexes stale HEAD', () => {
  const dir = makeDir('gate');
  const fake = makeFakeGitnexus(path.join('gate', 'bin'));
  const repo = makeRepo(dir, 'repo');
  const stateFile = path.join(dir, 'state.json');
  const config = writeConfig(dir, { repos: [repo] });
  const env = { FAKE_GITNEXUS_STATE: stateFile };
  writeState(stateFile, { repo, indexed: false, currentCommit: 'aaa1111' });

  const first = runAutoIndex(['--once', '--config', config, '--bin', fake.shim, '--source', 'test', '--json'], env);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const firstSummary = JSON.parse(first.stdout);
  assert.equal(firstSummary.indexed, 1);
  assert.equal(firstSummary.results[0].status, 'indexed');
  let state = readState(stateFile);
  assert.equal(state.analyzed, 1);
  assert.deepEqual(state.calls[0], ['status', '--json']);
  assert.deepEqual(state.calls[1], ['analyze', '--index-only']);
  assert.equal(state.calls.flat().includes('--force'), false);
  assert.equal(state.calls.flat().includes('--embeddings'), false);

  const second = runAutoIndex(['--once', '--config', config, '--bin', fake.shim, '--source', 'test', '--json'], env);
  assert.equal(second.status, 0, second.stderr || second.stdout);
  const secondSummary = JSON.parse(second.stdout);
  assert.equal(secondSummary.indexed, 0);
  assert.equal(secondSummary.skipped, 1);
  assert.equal(secondSummary.results[0].reason, 'up-to-date');
  state = readState(stateFile);
  assert.equal(state.analyzed, 1);

  writeState(stateFile, { repo, indexed: true, indexedCommit: 'aaa1111', currentCommit: 'bbb2222', analyzed: 1, calls: [] });
  const third = runAutoIndex(['--once', '--config', config, '--bin', fake.shim, '--source', 'test', '--json'], env);
  assert.equal(third.status, 0, third.stderr || third.stdout);
  const thirdSummary = JSON.parse(third.stdout);
  assert.equal(thirdSummary.indexed, 1);
  assert.match(thirdSummary.results[0].reason, /head-changed:aaa1111->bbb2222/);
  state = readState(stateFile);
  assert.equal(state.analyzed, 2);
  assert.ok(state.calls.some((call) => call[0] === 'analyze' && call.includes('--index-only')));
});

test('dry-run checks the gate without running analyze; disabled config is a no-op', () => {
  const dir = makeDir('dry');
  const fake = makeFakeGitnexus(path.join('dry', 'bin'));
  const repo = makeRepo(dir, 'repo');
  const stateFile = path.join(dir, 'state.json');
  const config = writeConfig(dir, { repos: [repo] });
  const env = { FAKE_GITNEXUS_STATE: stateFile };
  writeState(stateFile, { repo, indexed: false, currentCommit: 'ccc3333' });

  const dry = runAutoIndex(['--once', '--config', config, '--bin', fake.shim, '--dry-run', '--json'], env);
  assert.equal(dry.status, 0, dry.stderr || dry.stdout);
  const summary = JSON.parse(dry.stdout);
  assert.equal(summary.wouldIndex, 1);
  assert.equal(readState(stateFile).analyzed, undefined);

  const disabledConfig = writeConfig(dir, { enabled: false, repos: [repo] });
  const disabled = runAutoIndex(['--once', '--config', disabledConfig, '--bin', fake.shim, '--json'], env);
  assert.equal(disabled.status, 0, disabled.stderr || disabled.stdout);
  assert.equal(JSON.parse(disabled.stdout).enabled, false);
  assert.equal(readState(stateFile).analyzed, undefined);
});

test('FTS repair is skipped when the extension itself is unavailable', () => {
  const dir = makeDir('fts-unavailable');
  const fake = makeFakeGitnexus(path.join('fts-unavailable', 'bin'));
  const repo = makeRepo(dir, 'repo');
  const stateFile = path.join(dir, 'state.json');
  const config = writeConfig(dir, { repos: [repo] });
  const env = { FAKE_GITNEXUS_STATE: stateFile };
  writeState(stateFile, { repo, indexed: false, currentCommit: 'fff6666', warnFtsUnavailable: true });

  const res = runAutoIndex(['--once', '--config', config, '--bin', fake.shim, '--json'], env);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const state = readState(stateFile);
  assert.equal(state.repaired, undefined);
  assert.equal(state.calls.some((call) => call.includes('--repair-fts')), false);
  assert.equal(JSON.parse(res.stdout).results[0].repaired, false);
});

test('FTS repair runs only when analyze output reports the FTS warning', () => {
  const dir = makeDir('fts');
  const fake = makeFakeGitnexus(path.join('fts', 'bin'));
  const repo = makeRepo(dir, 'repo');
  const stateFile = path.join(dir, 'state.json');
  const config = writeConfig(dir, { repos: [repo] });
  const env = { FAKE_GITNEXUS_STATE: stateFile };
  writeState(stateFile, { repo, indexed: false, currentCommit: 'ddd4444', warnFts: true });

  const res = runAutoIndex(['--once', '--config', config, '--bin', fake.shim, '--json'], env);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const state = readState(stateFile);
  assert.equal(state.repaired, true);
  assert.ok(state.calls.some((call) => call[0] === 'analyze' && call.includes('--repair-fts')));
  assert.equal(JSON.parse(res.stdout).results[0].repaired, true);
});

test('root discovery honors maxDepth and exclude patterns', () => {
  const dir = makeDir('discover');
  const fake = makeFakeGitnexus(path.join('discover', 'bin'));
  const root = makeDir(path.join('discover', 'workspace'));
  const top = makeRepo(root, 'alpha');
  makeRepo(path.join(root, 'group'), 'beta');
  makeRepo(path.join(root, 'node_modules'), 'ignored');
  const stateFile = path.join(dir, 'state.json');
  const config = writeConfig(dir, { roots: [root], maxDepth: 1 });
  const env = { FAKE_GITNEXUS_STATE: stateFile };
  writeState(stateFile, { repo: top, indexed: true, indexedCommit: 'eee5555', currentCommit: 'eee5555' });

  const res = runAutoIndex(['--once', '--config', config, '--bin', fake.shim, '--json'], env);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const summary = JSON.parse(res.stdout);
  assert.equal(summary.scanned, 1);
  assert.equal(summary.results[0].repo, top);
  assert.equal(summary.results[0].reason, 'up-to-date');
});

function waitForClose(child, ms = 4000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      resolve();
    }, ms);
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function makeFakeMcp(dir) {
  const fakeDir = makeDir(path.join(dir, 'mcp-bin'));
  const script = path.join(fakeDir, 'fake-mcp.mjs');
  fs.writeFileSync(script, `process.stdin.setEncoding('utf8');
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake-gitnexus-mcp', version: '1' } } }) + '\\n');
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`);
  return { script, shim: nodeShim(fakeDir, 'fake-mcp', script) };
}

test('MCP wrapper transparently proxies stdio initialize to gitnexus mcp', async () => {
  const dir = makeDir('wrapper-stdio');
  const fakeMcp = makeFakeMcp(dir);
  const child = spawn(process.execPath, [WRAPPER, '--bin', fakeMcp.shim, '--no-auto-index', 'mcp'], {
    cwd: dir,
    env: { ...process.env, GITNEXUS_AUTO_INDEX: '0' },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  try {
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`wrapper handshake timeout; stderr=${stderr}`)), 10000);
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`wrapper exited early (${code}); stderr=${stderr}`)); });
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
        const line = stdout.split(/\r?\n/).find((item) => item.trim().startsWith('{'));
        if (!line) return;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1) { clearTimeout(timer); resolve(msg); }
        } catch { /* buffer more */ }
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })}\n`);
    });
    assert.equal(reply.result.serverInfo.name, 'fake-gitnexus-mcp');
    assert.equal(stdout.trim().startsWith('{'), true, 'wrapper must not write non-JSON to stdout');
  } finally {
    try { child.stdin.end(); } catch {}
    await waitForClose(child);
  }
});

test('MCP wrapper triggers detached auto-index only for git repositories', async () => {
  const dir = makeDir('wrapper-trigger');
  const toolsDir = makeDir(path.join('wrapper-trigger', 'tools'));
  fs.copyFileSync(WRAPPER, path.join(toolsDir, 'gitnexus-mcp-wrapper.mjs'));
  fs.copyFileSync(COMMON, path.join(toolsDir, 'gitnexus-common.mjs'));
  const marker = path.join(dir, 'marker.json');
  fs.writeFileSync(path.join(toolsDir, 'gitnexus-auto-index.mjs'), `import fs from 'node:fs';\nfs.writeFileSync(process.env.FAKE_MARKER, JSON.stringify(process.argv.slice(2)));\n`);
  const fakeMcp = makeFakeMcp(dir);
  const repo = makeRepo(dir, 'repo');
  const child = spawn(process.execPath, [path.join(toolsDir, 'gitnexus-mcp-wrapper.mjs'), '--bin', fakeMcp.shim, 'mcp'], {
    cwd: repo,
    env: { ...process.env, FAKE_MARKER: marker },
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore']
  });
  try {
    const deadline = Date.now() + 8000;
    while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fs.existsSync(marker), true, 'wrapper did not spawn the sibling auto-index script');
    const args = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.ok(args.includes('--once'));
    assert.ok(args.includes('--quiet'));
    assert.equal(args[args.indexOf('--repo') + 1], repo);
    assert.equal(args[args.indexOf('--source') + 1], 'mcp-wrapper');
  } finally {
    try { child.stdin.end(); } catch {}
    await waitForClose(child);
  }
});
