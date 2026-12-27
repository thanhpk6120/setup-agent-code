import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as U from '../core/lib/util.mjs';

import http from 'node:http';
import {
  DEFAULT_COOLDOWN_MINUTES,
  DEFAULT_MCP_CONFIG,
  DEFAULT_MCP_DENY_SERVERS,
  DEFAULT_PARALLEL_CONFIG,
  DEFAULT_SESSION_PERSISTENCE,
  DEFAULT_STALL_TIMEOUT_MS,
  appendStreamError,
  buildDeterministicReviewPrompt,
  buildFileSnapshots,
  buildShardScopeNote,
  buildSynthesisPrompt,
  classifyModelFailure,
  classifyModelFailures,
  clearModelCooldown,
  collectExpandedDiff,
  collectPrepackedContext,
  evaluateIncrementalPlan,
  extractHttpStatusCode,
  formatCooldownRemaining,
  formatStreamError,
  getCheckpointPath,
  getCodexDisableMcpArgs,
  getFilteredClaudeMcpServers,
  isMcpServerAllowed,
  isRateLimit429,
  isReadOnlyMcpTool,
  loadCheckpoint,
  markModelCooldown,
  mergeShardResults,
  normalizeMcpConfig,
  normalizeParallelConfig,
  normalizeReviewGateConfig,
  normalizeSessionPersistence,
  planModelCandidates,
  resolveAdaptivePrepackLimits,
  planReviewShards,
  prefixHttpStatus,
  readModelCooldowns,
  resolveEffectiveMcpConfig,
  resolveEffectiveSessionPersistence,
  resolvePriorCheckpoint,
  resolveStallTimeoutMs,
  runLocalStaticPrechecks,
  saveCheckpoint
} from '../templates/hooks/common/review-gate-accel.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AGY_HOOK = path.join(ROOT, 'templates', 'hooks', 'antigravity', 'review-gate.mjs');
const CLAUDE_HOOK = path.join(ROOT, 'templates', 'hooks', 'claude', 'review-gate.mjs');
const CODEX_HOOK = path.join(ROOT, 'templates', 'hooks', 'codex', 'review-gate.mjs');
const OPENCODE_HOOK = path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate-run.mjs');
const OPENCODE_PLUGIN = path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate.js');

function cleanAccelEnv(dir, extra = {}) {
  const env = {};
  const blockedKeys = new Set([
    'OPENCODE_REVIEW_GATE_CONFIG',
    'OMP_REVIEW_GATE_CONFIG',
    'OPENCODE_CONFIG',
    'OPENCODE_CONFIG_DIR',
    'OPENCODE_CONFIG_CONTENT',
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_CONVERSATION_ID'
  ]);
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('REVIEW_GATE_') || blockedKeys.has(k)) continue;
    env[k] = v;
  }
  const tmpSub = path.join(dir, 'tmp');
  const ckptSub = path.join(dir, 'ckpts');
  const homeSub = path.join(dir, 'home');
  const xdgCfg = path.join(homeSub, '.config');
  const xdgData = path.join(homeSub, '.local', 'share');
  const xdgCache = path.join(homeSub, '.cache');
  const appData = path.join(homeSub, 'AppData', 'Roaming');
  const localAppData = path.join(homeSub, 'AppData', 'Local');
  fs.mkdirSync(tmpSub, { recursive: true });
  fs.mkdirSync(ckptSub, { recursive: true });
  fs.mkdirSync(xdgCfg, { recursive: true });
  fs.mkdirSync(xdgData, { recursive: true });
  fs.mkdirSync(xdgCache, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  return {
    ...env,
    HOME: homeSub,
    USERPROFILE: homeSub,
    XDG_CONFIG_HOME: xdgCfg,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    TMP: tmpSub,
    TEMP: tmpSub,
    TMPDIR: tmpSub,
    REVIEW_GATE_CHECKPOINT_DIR: ckptSub,
    REVIEW_GATE_QUIET: '1',
    ...extra
  };
}

function trashTempDir(dirPath) {
  if (dirPath && fs.existsSync(dirPath)) U.trash(dirPath);
}

function initTempGitRepo(rootDir) {
  execFileSync('git', ['init'], { cwd: rootDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: rootDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: rootDir, stdio: 'ignore' });
}

function makeShim(dir, baseName, jsFile) {
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`);
    return cmdPath;
  }
  const shPath = path.join(dir, `${baseName}.sh`);
  fs.writeFileSync(shPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`);
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

test('Pillar 1: pre-packed context bundle + expanded diff (--unified=12 -W) and --unified=3 fallback', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-accel-p1-'));
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    initTempGitRepo(repo);

    fs.writeFileSync(path.join(repo, 'src', 'helper.mjs'), 'export function helperFn(n) {\n  return n + 1;\n}\n');
    const padLines = Array.from({ length: 30 }, (_, i) => `const pad${i} = ${i};`).join('\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'app.mjs'),
      `import { helperFn } from './helper.mjs';\n${padLines}\nexport function compute(x) {\n  return helperFn(x);\n}\n`
    );
    fs.writeFileSync(path.join(repo, 'tests', 'app.test.mjs'), 'import { compute } from "../src/app.mjs";\nconsole.log(compute(1));\n');
    fs.writeFileSync(path.join(repo, 'src', 'consumer.mjs'), 'import { compute } from "./app.mjs";\nexport const out = compute(2);\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    fs.writeFileSync(
      path.join(repo, 'src', 'app.mjs'),
      `import { helperFn } from './helper.mjs';\n${padLines}\nexport function compute(x) {\n  return helperFn(x) * 2;\n}\n`
    );

    const runGit = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' });
    const expanded = collectExpandedDiff({
      runGit,
      canonicalGitRoot: repo,
      hasHead: true,
      diffPathArgs: ['--', 'src/app.mjs'],
      maxInlineChars: 250_000
    });
    assert.deepEqual(expanded.diffFlags, ['--unified=12', '-W']);
    assert.ok(expanded.diffText.includes('export function compute(x)'));

    const fallback = collectExpandedDiff({
      runGit,
      canonicalGitRoot: repo,
      hasHead: true,
      diffPathArgs: ['--', 'src/app.mjs'],
      maxInlineChars: 200
    });
    assert.deepEqual(fallback.diffFlags, ['--unified=3']);

    const prepacked = collectPrepackedContext({
      cwd: repo,
      gitRoot: repo,
      changedFiles: ['src/app.mjs'],
      repoFilesList: ['src/app.mjs', 'src/helper.mjs', 'tests/app.test.mjs', 'src/consumer.mjs']
    });
    assert.ok(prepacked.prepackedFiles.includes('src/app.mjs'));
    assert.ok(prepacked.prepackedFiles.includes('src/helper.mjs'));
    assert.ok(prepacked.prepackedFiles.includes('tests/app.test.mjs'));
    assert.ok(prepacked.prepackedFiles.includes('src/consumer.mjs'));
    assert.ok(prepacked.text.includes('=== EDITED FILE: src/app.mjs ==='));
    assert.ok(prepacked.text.includes('=== RELATED TEST: tests/app.test.mjs ==='));
    assert.ok(prepacked.text.includes('=== RELATED IMPORT: src/helper.mjs ==='));
    assert.ok(prepacked.text.includes('=== RELATED CALLER: src/consumer.mjs ==='));
  } finally {
    trashTempDir(dir);
  }
});

test('Pillar 2: incremental round-2 review & all full-review auto-fallback triggers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-accel-p2-'));
  const prevCkptDir = process.env.REVIEW_GATE_CHECKPOINT_DIR;
  const prevFull = process.env.REVIEW_GATE_FULL;
  process.env.REVIEW_GATE_CHECKPOINT_DIR = path.join(dir, 'ckpts');
  delete process.env.REVIEW_GATE_FULL;
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\n');
    fs.writeFileSync(path.join(repo, 'b.js'), 'export const b = 10;\n');
    fs.writeFileSync(path.join(repo, 'c.js'), 'export const c = 20;\n');
    fs.writeFileSync(path.join(repo, 'd.js'), 'export const d = 30;\n');

    const ckptPath = getCheckpointPath({ cwd: repo, gitRoot: repo, scopeKey: 'whole-repo', runner: 'claude' });
    const codexCkptPath = getCheckpointPath({ cwd: repo, gitRoot: repo, scopeKey: 'whole-repo', runner: 'codex' });
    assert.notEqual(ckptPath, codexCkptPath, 'Checkpoint keys must isolate across runners (#13)');

    const snap1 = buildFileSnapshots({ cwd: repo, gitRoot: repo, files: ['a.js', 'b.js', 'c.js', 'd.js'] });
    saveCheckpoint(ckptPath, {
      status: 'done',
      headCommit: 'abc123',
      round: 1,
      verdict: 'Issues found (Critical: 0, High: 1, Medium: 0)',
      findings: '- [High] a.js:2 wrong value',
      sessionId: 'sess-r1',
      files: snap1
    });

    // Small tweak on a.js -> Round 2 incremental
    fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1;\nconst b = 99;\nconst c = 3;\nconst d = 4;\nconst e = 5;\n');
    const snap2 = buildFileSnapshots({ cwd: repo, gitRoot: repo, files: ['a.js', 'b.js', 'c.js', 'd.js'] });
    const loaded = loadCheckpoint(ckptPath);
    const inc = evaluateIncrementalPlan({ checkpoint: loaded, headCommit: 'abc123', currentSnapshots: snap2, totalDiffLines: 100 });
    assert.equal(inc.mode, 'incremental');
    assert.equal(inc.round, 2);
    assert.ok(inc.deltaText.includes('-const b = 2;'));
    assert.ok(inc.deltaText.includes('+const b = 99;'));
    assert.deepEqual(inc.unchangedSincePrev, ['b.js', 'c.js', 'd.js']);

    // Reverted/removed file since Round 1 is reported in deltaText (#5)
    const snapReverted = { ...snap2 };
    delete snapReverted['d.js'];
    const incReverted = evaluateIncrementalPlan({ checkpoint: loaded, headCommit: 'abc123', currentSnapshots: snapReverted, totalDiffLines: 100 });
    assert.equal(incReverted.mode, 'incremental');
    assert.ok(incReverted.changedSincePrev.includes('d.js'));
    assert.ok(incReverted.deltaText.includes('REVERTED / REMOVED SINCE ROUND 1: d.js'));

    // >64 KB file edit without snapshot content fails closed to full (#5)
    const big1 = path.join(repo, 'big.js');
    fs.writeFileSync(big1, 'const x = 1;\n'.repeat(6000));
    const snapBig1 = buildFileSnapshots({ cwd: repo, gitRoot: repo, files: ['big.js'] });
    assert.ok(snapBig1['big.js'].lines >= 6000);
    assert.equal(snapBig1['big.js'].content, undefined);
    fs.writeFileSync(big1, 'const x = 2;\n'.repeat(6000));
    const snapBig2 = buildFileSnapshots({ cwd: repo, gitRoot: repo, files: ['big.js'] });
    const bigPlan = evaluateIncrementalPlan({
      checkpoint: { ...loaded, files: snapBig1 },
      headCommit: 'abc123',
      currentSnapshots: snapBig2,
      totalDiffLines: 6000
    });
    assert.equal(bigPlan.mode, 'full');
    assert.match(bigPlan.fallbackReason, /^snapshot-content-unavailable:/);

    // Fallback 1: explicit --full
    assert.equal(evaluateIncrementalPlan({ checkpoint: loaded, headCommit: 'abc123', currentSnapshots: snap2, forceFull: true }).fallbackReason, 'explicit-full');
    // Fallback 2: --reset-checkpoint
    assert.equal(evaluateIncrementalPlan({ checkpoint: loaded, headCommit: 'abc123', currentSnapshots: snap2, resetCheckpoint: true }).fallbackReason, 'explicit-full');
    // Fallback 3: HEAD commit changed
    assert.equal(evaluateIncrementalPlan({ checkpoint: loaded, headCommit: 'def456', currentSnapshots: snap2 }).fallbackReason, 'head-commit-changed');
    // Fallback 4: previous round failed
    assert.equal(evaluateIncrementalPlan({ checkpoint: { ...loaded, status: 'error' }, headCommit: 'abc123', currentSnapshots: snap2 }).fallbackReason, 'previous-round-failed');
    // Fallback 5: shared contract edited
    const snapContract = { ...snap2, 'manifest/mcp.json': { sha256: 'x', lines: 5 } };
    assert.match(evaluateIncrementalPlan({ checkpoint: loaded, headCommit: 'abc123', currentSnapshots: snapContract }).fallbackReason, /^shared-contract-added:/);
    // Fallback 6: new files after OK — no issues
    const snapNew = { ...snap2, 'e.js': { sha256: 'e', lines: 1 } };
    assert.equal(evaluateIncrementalPlan({ checkpoint: { ...loaded, verdict: 'OK — no issues' }, headCommit: 'abc123', currentSnapshots: snapNew }).fallbackReason, 'new-files-after-ok');
    // Fallback 7: >40% diff churn
    assert.equal(evaluateIncrementalPlan({ checkpoint: loaded, headCommit: 'abc123', currentSnapshots: snap2, totalDiffLines: 1 }).fallbackReason, 'churn-diff-lines-gt-40pct');

    // Fallback 8: >60 changed lines -> delta truncated -> falls back to full
    const bigDelta1 = Array.from({ length: 120 }, (_, i) => `const line${i} = 1;`).join('\n');
    const bigDelta2 = Array.from({ length: 120 }, (_, i) => `const line${i} = ${i < 70 ? 2 : 1};`).join('\n');
    const truncPlan = evaluateIncrementalPlan({
      checkpoint: { ...loaded, files: { 'a.js': { sha256: 'h1', lines: 120, content: bigDelta1 } } },
      headCommit: 'abc123',
      currentSnapshots: { 'a.js': { sha256: 'h2', lines: 120, content: bigDelta2 } },
      totalDiffLines: 1000
    });
    assert.equal(truncPlan.mode, 'full');
    assert.equal(truncPlan.fallbackReason, 'delta-truncated:a.js');

    // Subset --files reusing whole-repo checkpoint filters out-of-scope files (no false REVERTED)
    const subsetCkpt = resolvePriorCheckpoint({
      cwd: repo,
      gitRoot: repo,
      runner: 'claude',
      scopeKey: 'a.js',
      currentFiles: ['a.js'],
      useCache: true,
      resetCheckpoint: false
    });
    assert.deepEqual(Object.keys(subsetCkpt.files), ['a.js']);
  } finally {
    if (prevCkptDir === undefined) delete process.env.REVIEW_GATE_CHECKPOINT_DIR;
    else process.env.REVIEW_GATE_CHECKPOINT_DIR = prevCkptDir;
    if (prevFull === undefined) delete process.env.REVIEW_GATE_FULL;
    else process.env.REVIEW_GATE_FULL = prevFull;
    trashTempDir(dir);
  }
});

test('Pillar 3 & 4: MCP disabled flags, deterministic static prefix, and opt-in --continue with fallback', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-accel-p34-'));
  try {
    const repo = path.join(dir, 'repo');
    const codexHome = path.join(dir, 'codex-home');
    const ckptDir = path.join(dir, 'ckpts');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    initTempGitRepo(repo);

    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n');

    fs.writeFileSync(
      path.join(codexHome, 'config.toml'),
      '[mcp_servers.gitnexus]\r\ncommand = "npx"\r\n\r\n[mcp_servers."my-server"] # comment\r\ncommand = "node"\r\n[mcp_servers."my-server".env]\r\nKEY = "VAL"\r\n\r\n[mcp_servers."my.server"]\r\ncommand = "node"\r\n\r\n[mcp_servers."bad&calc"]\r\ncommand = "node"\r\n\r\n[mcp_servers."foo bar"]\r\ncommand = "node"\r\n'
    );
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    try {
      assert.deepEqual(getCodexDisableMcpArgs(), [
        '-c', 'mcp_servers.gitnexus.enabled=false',
        '-c', 'mcp_servers.my-server.enabled=false',
        '-c', 'mcp_servers."my.server".enabled=false'
      ]);
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }

    // Deterministic static prefix check across Round 1 and Round 2
    const p1 = buildDeterministicReviewPrompt(
      { text: 'diff1', repoFiles: 'b.js\na.js', truncated: false, partial: false },
      { userRequest: 'Do X', prechecks: { summaryText: 'ok' } }
    );
    const p2 = buildDeterministicReviewPrompt(
      { text: 'diff2', repoFiles: 'a.js\nb.js', truncated: false, partial: false },
      {
        userRequest: 'Do X',
        prechecks: { summaryText: 'ok' },
        incrementalPlan: { mode: 'incremental', round: 2, priorVerdict: 'Issues', changedSincePrev: ['a.js'], unchangedSincePrev: ['b.js'], priorFindings: 'fix', deltaText: '+x' }
      }
    );
    const marker = '=== ORIGINAL USER REQUEST ===';
    assert.equal(p1.slice(0, p1.indexOf(marker)), p2.slice(0, p2.indexOf(marker)));

    // Stub scripts logging argv + env (append JSONL to capture every retry call)
    const claudeStub = path.join(dir, 'claude-stub.mjs');
    fs.writeFileSync(claudeStub, [
      'import fs from "node:fs";',
      'const argv = process.argv.slice(2);',
      'fs.appendFileSync(process.env.LOG_ARGS, JSON.stringify(argv) + "\\n");',
      'if (argv.includes("--resume")) { console.error("resume expired"); process.exit(1); }',
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "claude_sess_123", model: "sonnet" }));',
      'console.log(JSON.stringify({ type: "result", session_id: "claude_sess_123", result: "OK — no issues" }));'
    ].join('\n'));
    const claudeBin = makeShim(dir, 'claude-stub', claudeStub);
    const claudeArgsLog = path.join(dir, 'claude-args.jsonl');
    const claudeCfg = path.join(dir, 'claude-cfg.json');
    fs.writeFileSync(claudeCfg, JSON.stringify({ enabled: true, model: 'inherit' }));
    const baseEnv = cleanAccelEnv(dir, {
      REVIEW_GATE_CHECKPOINT_DIR: ckptDir,
      CODEX_HOME: codexHome,
      REVIEW_GATE_CONFIG: claudeCfg
    });

    // Round 1 Claude WITHOUT --continue: --strict-mcp-config + --no-session-persistence
    const claudeNoCont = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_CLAUDE_BIN: claudeBin, LOG_ARGS: claudeArgsLog }
    });
    assert.equal(claudeNoCont.status, 0, claudeNoCont.stderr);
    const noContCalls = fs.readFileSync(claudeArgsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(noContCalls.length, 1);
    assert.ok(noContCalls[0].includes('--strict-mcp-config'));
    assert.ok(noContCalls[0].includes('--no-session-persistence'));

    // Round 1 Claude WITH --continue: omits --no-session-persistence so session persists on disk (#1)
    fs.writeFileSync(claudeArgsLog, '');
    const claudeR1 = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--continue', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_CLAUDE_BIN: claudeBin, LOG_ARGS: claudeArgsLog }
    });
    assert.equal(claudeR1.status, 0, claudeR1.stderr);
    const r1Calls = fs.readFileSync(claudeArgsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(r1Calls.length, 1);
    assert.ok(!r1Calls[0].includes('--no-session-persistence'), 'Round 1 --continue must persist session');

    // Round 2 Claude WITH --continue: call 1 tries --resume claude_sess_123 -> stub fails -> call 2 falls back without --resume (#12)
    fs.writeFileSync(claudeArgsLog, '');
    const claudeR2 = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--continue', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_CLAUDE_BIN: claudeBin, LOG_ARGS: claudeArgsLog }
    });
    assert.equal(claudeR2.status, 0, claudeR2.stderr);
    const r2Calls = fs.readFileSync(claudeArgsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(r2Calls.length, 2, 'Round 2 must attempt --resume first, then fall back');
    assert.equal(r2Calls[0][r2Calls[0].indexOf('--resume') + 1], 'claude_sess_123');
    assert.ok(!r2Calls[1].includes('--resume'), 'After fallback, fresh run omits --resume');
    assert.ok(!r2Calls[1].includes('--no-session-persistence'));

    // Keep MCP flag omits --strict-mcp-config
    fs.writeFileSync(claudeArgsLog, '');
    const claudeKeep = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_CLAUDE_BIN: claudeBin, LOG_ARGS: claudeArgsLog, REVIEW_GATE_KEEP_MCP: '1' }
    });
    assert.equal(claudeKeep.status, 0, claudeKeep.stderr);
    const keepCalls = fs.readFileSync(claudeArgsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.ok(!keepCalls[0].includes('--strict-mcp-config'));

    // Codex stub: default readonly mode keeps gitnexus enabled while disabling denied servers (cloakbrowser);
    // --continue omits --ephemeral & exec resume enforces sandbox_mode="read-only" (#1)
    const codexCfgDir = path.join(dir, 'codex-home');
    fs.writeFileSync(
      path.join(codexCfgDir, 'config.toml'),
      '[mcp_servers.gitnexus]\r\ncommand = "npx"\r\n[mcp_servers.cloakbrowser]\r\ncommand = "node"\r\n[mcp_servers."my-server"]\r\ncommand = "node"\r\n'
    );
    const codexStub = path.join(dir, 'codex-stub.mjs');
    fs.writeFileSync(codexStub, [
      'import fs from "node:fs";',
      'fs.appendFileSync(process.env.LOG_ARGS, JSON.stringify(process.argv.slice(2)) + "\\n");',
      'console.log(JSON.stringify({ type: "thread.started", thread_id: "codex_thread_1" }));',
      'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "OK — no issues" } }));',
      'console.log(JSON.stringify({ type: "turn.completed" }));'
    ].join('\n'));
    const codexBin = makeShim(dir, 'codex-stub', codexStub);
    const codexArgsLog = path.join(dir, 'codex-args.jsonl');
    const codexR1 = spawnSync(process.execPath, [CODEX_HOOK, '--run', '--continue', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_CODEX_BIN: codexBin, LOG_ARGS: codexArgsLog }
    });
    assert.equal(codexR1.status, 0, codexR1.stderr);
    const codexR1Args = JSON.parse(fs.readFileSync(codexArgsLog, 'utf8').trim().split(/\r?\n/)[0]);
    assert.ok(!codexR1Args.includes('mcp_servers.gitnexus.enabled=false'), 'Default readonly mode must keep gitnexus enabled on Codex');
    assert.ok(!codexR1Args.includes('mcp_servers.my-server.enabled=false'));
    assert.ok(codexR1Args.includes('mcp_servers.cloakbrowser.enabled=false'), 'Default readonly mode must disable cloakbrowser on Codex');
    assert.ok(!codexR1Args.includes('--ephemeral'), 'Codex --continue Round 1 must omit --ephemeral');

    // Explicit REVIEW_GATE_MCP=off disables ALL Codex MCP servers
    fs.writeFileSync(codexArgsLog, '');
    const codexOff = spawnSync(process.execPath, [CODEX_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_CODEX_BIN: codexBin, LOG_ARGS: codexArgsLog, REVIEW_GATE_MCP: 'off' }
    });
    assert.equal(codexOff.status, 0, codexOff.stderr);
    const codexOffArgs = JSON.parse(fs.readFileSync(codexArgsLog, 'utf8').trim().split(/\r?\n/)[0]);
    assert.ok(codexOffArgs.includes('mcp_servers.gitnexus.enabled=false'));
    assert.ok(codexOffArgs.includes('mcp_servers.my-server.enabled=false'));
    assert.ok(codexOffArgs.includes('--ephemeral'), 'Codex non-continue run must pass --ephemeral');

    fs.writeFileSync(codexArgsLog, '');
    const codexR2 = spawnSync(process.execPath, [CODEX_HOOK, '--run', '--continue', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_CODEX_BIN: codexBin, LOG_ARGS: codexArgsLog }
    });
    assert.equal(codexR2.status, 0, codexR2.stderr);
    const codexR2Args = JSON.parse(fs.readFileSync(codexArgsLog, 'utf8').trim().split(/\r?\n/)[0]);
    assert.equal(codexR2Args[0], 'exec');
    assert.equal(codexR2Args[1], 'resume');
    assert.equal(codexR2Args[2], 'codex_thread_1');
    assert.ok(codexR2Args.includes('sandbox_mode="read-only"'), 'Codex exec resume MUST keep sandbox_mode="read-only"');

    // OpenCode stub verifies OPENCODE_CONFIG_CONTENT={"mcp":{}}
    const ocStub = path.join(dir, 'oc-stub.mjs');
    fs.writeFileSync(ocStub, [
      'import fs from "node:fs";',
      'fs.writeFileSync(process.env.LOG_ENV, process.env.OPENCODE_CONFIG_CONTENT || "");',
      'console.log(JSON.stringify({ type: "text", sessionID: "oc_sess_1", part: { text: "OK — no issues" } }));'
    ].join('\n'));
    const ocBin = makeShim(dir, 'oc-stub', ocStub);
    const ocEnvLog = path.join(dir, 'oc-env.txt');
    const ocR1 = spawnSync(process.execPath, [OPENCODE_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_OPENCODE_BIN: ocBin, LOG_ENV: ocEnvLog }
    });
    assert.equal(ocR1.status, 0, ocR1.stderr);
    assert.equal(fs.readFileSync(ocEnvLog, 'utf8'), '{"mcp":{}}');
  } finally {
    trashTempDir(dir);
  }
});

test('Pillar 5 & 6: parallel sharding + fail-closed merge + sub-second static prechecks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-accel-p56-'));
  const savedEnv = {
    REVIEW_GATE_SHARD: process.env.REVIEW_GATE_SHARD,
    REVIEW_GATE_NO_SHARD: process.env.REVIEW_GATE_NO_SHARD,
    REVIEW_GATE_PARALLEL: process.env.REVIEW_GATE_PARALLEL,
    REVIEW_GATE_PARALLEL_MODE: process.env.REVIEW_GATE_PARALLEL_MODE,
    REVIEW_GATE_MAX_WORKERS: process.env.REVIEW_GATE_MAX_WORKERS,
    REVIEW_GATE_SHARD_MIN_FILES: process.env.REVIEW_GATE_SHARD_MIN_FILES,
    REVIEW_GATE_SHARD_MIN_BYTES: process.env.REVIEW_GATE_SHARD_MIN_BYTES,
    REVIEW_GATE_PARALLEL_SYNTHESIS: process.env.REVIEW_GATE_PARALLEL_SYNTHESIS,
    REVIEW_GATE_FULL: process.env.REVIEW_GATE_FULL
  };
  for (const k of Object.keys(savedEnv)) delete process.env[k];
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, 'core'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'templates'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'core', 'bad.mjs'), 'export const x = (;\n');
    fs.writeFileSync(path.join(repo, 'templates', 'bad.json'), '{"a": 1,}\n');
    fs.writeFileSync(path.join(repo, 'templates', 'dup.toml'), '[mcp_servers.a]\nx=1\n[mcp_servers.a]\ny=2\n');
    fs.writeFileSync(
      path.join(repo, 'templates', 'valid-multiline.toml'),
      'developer_instructions = """\n[not_a_table]\n"""\narr = [\n  "[also_not_a_table]"\n]\n[real_table]\nk = "v"\n'
    );

    const pre = runLocalStaticPrechecks({
      cwd: repo,
      gitRoot: repo,
      files: ['templates/bad.json', 'templates/dup.toml', 'templates/valid-multiline.toml', 'core/bad.mjs'],
      diffText: '+++ b/core/del.mjs\n+fs.rmSync(tmp, { recursive: true });\n'
    });
    assert.ok(pre.elapsedMs < 3000);
    assert.ok(pre.failures.some((f) => f.includes('JS syntax check failed')));
    assert.ok(pre.failures.some((f) => f.includes('Invalid JSON')));
    assert.ok(pre.failures.some((f) => f.includes('duplicate TOML table')));
    assert.ok(!pre.failures.some((f) => f.includes('valid-multiline.toml')), 'Multiline TOML strings/arrays must not trigger false table errors (#16)');
    assert.ok(pre.warnings.some((w) => w.includes('Hard-delete pattern detected')));

    const plan = planReviewShards({
      changedFiles: ['core/a.js', 'core/b.js', 'core/c.js', 'templates/d.js', 'templates/e.js', 'templates/f.js', 'tests/g.js'],
      diffLength: 1000
    });
    assert.equal(plan.enabled, true);
    assert.ok(plan.shards.length >= 2 && plan.shards.length <= 3);

    // Sharding disabled in incremental mode (#6) and groups Unix abs paths by dirname (#4)
    assert.equal(
      planReviewShards({ changedFiles: ['core/a.js', 'templates/b.js'], diffLength: 100_000, isIncremental: true }).enabled,
      false
    );
    const absPlan = planReviewShards({
      changedFiles: ['/tmp/repoA/a.js', '/tmp/repoA/b.js', '/tmp/repoA/c.js', '/tmp/repoB/d.js', '/tmp/repoB/e.js', '/tmp/repoB/f.js', '/tmp/repoC/g.js'],
      diffLength: 1000
    });
    assert.equal(absPlan.enabled, true);

    const failMerge = mergeShardResults([
      { id: 'shard-1', label: 'core', failed: false, text: 'OK — no issues' },
      { id: 'shard-2', label: 'templates', failed: true, error: 'Timed out', text: '' }
    ]);
    assert.equal(failMerge.failed, true);

    const synthFailMerge = mergeShardResults(
      [
        { id: 'shard-1', label: 'core', failed: false, text: 'OK — no issues' },
        { id: 'shard-2', label: 'templates', failed: false, text: 'OK — no issues' }
      ],
      { failed: true, text: '', error: 'Timed out' }
    );
    assert.equal(synthFailMerge.failed, true, 'Failed synthesis must fail closed (#6)');

    const okMerge = mergeShardResults(
      [
        { id: 'shard-1', label: 'core', failed: false, text: 'OK — no issues' },
        { id: 'shard-2', label: 'templates', failed: false, text: 'OK — no issues' }
      ],
      { failed: false, text: 'OK — no issues' }
    );
    assert.equal(okMerge.failed, false);
    assert.equal(okMerge.text, 'OK — no issues');

    // End-to-end Antigravity --dry-run exposes accel metadata (isolated env)
    const agyCfg = path.join(dir, 'agy-dry.json');
    fs.writeFileSync(agyCfg, JSON.stringify({ enabled: true, model: 'gemini-4-neon-xhigh' }));
    const agyDry = spawnSync(process.execPath, [AGY_HOOK, '--run', '--dry-run', '--model', 'gemini-4-neon-xhigh', '--cwd', ROOT, '--files', 'manifest/mcp.json'], {
      encoding: 'utf8',
      env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyCfg })
    });
    assert.equal(agyDry.status, 0, agyDry.stderr);
    const agyJson = JSON.parse(agyDry.stdout);
    assert.ok(agyJson.accel);
    assert.ok(Array.isArray(agyJson.accel.diffFlags));

    // Sharded Claude multi-chunk stream_event + assistant blocks exercise createPassTracker.updateThrottled without dropping output
    const shardRepo = path.join(dir, 'shard-repo');
    fs.mkdirSync(path.join(shardRepo, 'modA'), { recursive: true });
    fs.mkdirSync(path.join(shardRepo, 'modB'), { recursive: true });
    fs.writeFileSync(path.join(shardRepo, 'modA', 'a.js'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(shardRepo, 'modB', 'b.js'), 'export const b = 2;\n');
    const shardClaudeStub = path.join(dir, 'shard-claude-stub.mjs');
    fs.writeFileSync(shardClaudeStub, [
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sh-1", model: "sonnet" }));',
      'console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Thinking in shard" } } }));',
      'console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "OK " } } }));',
      'console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "— no issues" } } }));',
      'console.log(JSON.stringify({ type: "assistant", message: { id: "m1", usage: { output_tokens: 9 }, content: [{ type: "text", text: "OK — " }, { type: "text", text: "no issues" }] } }));',
      'console.log(JSON.stringify({ type: "result", result: "OK — no issues" }));'
    ].join('\n'));
    const shardClaudeBin = makeShim(dir, 'shard-claude-stub', shardClaudeStub);
    const shardCfg = path.join(dir, 'shard-claude.json');
    fs.writeFileSync(shardCfg, JSON.stringify({ enabled: true, model: 'inherit' }));
    const shardTmp = path.join(dir, 'shard-tmp');
    fs.mkdirSync(shardTmp, { recursive: true });
    const shardRes = spawnSync(
      process.execPath,
      [CLAUDE_HOOK, '--run', '--no-cache', '--cwd', shardRepo, '--files', 'modA/a.js', 'modB/b.js'],
      {
        encoding: 'utf8',
        env: cleanAccelEnv(dir, {
          REVIEW_GATE_CONFIG: shardCfg,
          REVIEW_GATE_CLAUDE_BIN: shardClaudeBin,
          REVIEW_GATE_SHARD_MIN_FILES: '1',
          REVIEW_GATE_QUIET: '0',
          TMPDIR: shardTmp,
          TEMP: shardTmp,
          TMP: shardTmp
        })
      }
    );
    assert.equal(shardRes.status, 0, shardRes.stderr);
    assert.equal(shardRes.stdout.trim(), 'OK — no issues');
    assert.equal((shardRes.stderr.match(/output: 9 tok/g) || []).length, 3, shardRes.stderr);
    const realShardRepo = fs.realpathSync(shardRepo);
    const shardWsKey = crypto.createHash('sha1').update(process.platform === 'win32' ? realShardRepo.toLowerCase() : realShardRepo).digest('hex').slice(0, 12);
    const shardLive = JSON.parse(fs.readFileSync(path.join(shardTmp, `claude-review-gate-live-${shardWsKey}.json`), 'utf8'));
    const shardRun = Object.values(shardLive.runs || {})[0];
    assert.equal(shardRun?.status, 'done');
    assert.equal(shardRun?.outputTokens, 27);

    // OpenCode runner: default readonly mode keeps memorix/gitnexus enabled while disabling cloakbrowser; REVIEW_GATE_MCP=off disables all
    const ocCfgDir = path.join(dir, 'oc-cfg');
    fs.mkdirSync(ocCfgDir, { recursive: true });
    fs.writeFileSync(path.join(ocCfgDir, 'opencode.json'), JSON.stringify({
      mcp: { memorix: { type: 'local', enabled: true }, gitnexus: { type: 'local', enabled: true }, cloakbrowser: { type: 'local', enabled: true } }
    }));
    const ocEnvLog = path.join(dir, 'oc-merged-env.txt');
    const ocStub = path.join(dir, 'oc-mcp-stub.mjs');
    fs.writeFileSync(ocStub, [
      'import fs from "node:fs";',
      'fs.writeFileSync(process.env.LOG_ENV, process.env.OPENCODE_CONFIG_CONTENT || "");',
      'console.log(JSON.stringify({ type: "text", sessionID: "oc-s1", part: { text: "OK — no issues" } }));'
    ].join('\n'));
    const ocBin = makeShim(dir, 'oc-mcp-stub', ocStub);
    const ocGateCfg = path.join(dir, 'oc-gate.json');
    fs.writeFileSync(ocGateCfg, JSON.stringify({ enabled: true, model: 'inherit' }));
    const ocMcpRes = spawnSync(
      process.execPath,
      [OPENCODE_HOOK, '--run', '--no-cache', '--cwd', shardRepo, '--files', 'modA/a.js'],
      {
        encoding: 'utf8',
        env: cleanAccelEnv(dir, {
          OPENCODE_REVIEW_GATE_CONFIG: ocGateCfg,
          REVIEW_GATE_OPENCODE_BIN: ocBin,
          OPENCODE_CONFIG_DIR: ocCfgDir,
          OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: 'dark' }),
          LOG_ENV: ocEnvLog
        })
      }
    );
    assert.equal(ocMcpRes.status, 0, ocMcpRes.stderr);
    const mergedOcCfg = JSON.parse(fs.readFileSync(ocEnvLog, 'utf8'));
    assert.equal(mergedOcCfg.theme, 'dark');
    assert.equal(mergedOcCfg.mcp.memorix, undefined, 'Default readonly mode keeps memorix enabled on OpenCode');
    assert.equal(mergedOcCfg.mcp.gitnexus, undefined, 'Default readonly mode keeps gitnexus enabled on OpenCode');
    assert.equal(mergedOcCfg.mcp.cloakbrowser.enabled, false, 'Default readonly mode disables cloakbrowser on OpenCode');

    const ocMcpOffRes = spawnSync(
      process.execPath,
      [OPENCODE_HOOK, '--run', '--no-cache', '--cwd', shardRepo, '--files', 'modA/a.js'],
      {
        encoding: 'utf8',
        env: cleanAccelEnv(dir, {
          OPENCODE_REVIEW_GATE_CONFIG: ocGateCfg,
          REVIEW_GATE_OPENCODE_BIN: ocBin,
          OPENCODE_CONFIG_DIR: ocCfgDir,
          OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: 'dark' }),
          REVIEW_GATE_MCP: 'off',
          LOG_ENV: ocEnvLog
        })
      }
    );
    assert.equal(ocMcpOffRes.status, 0, ocMcpOffRes.stderr);
    const mergedOcOffCfg = JSON.parse(fs.readFileSync(ocEnvLog, 'utf8'));
    assert.equal(mergedOcOffCfg.mcp.memorix.enabled, false);
    assert.equal(mergedOcOffCfg.mcp.gitnexus.enabled, false);
    assert.equal(mergedOcOffCfg.mcp.cloakbrowser.enabled, false);

    // #17: checkTomlBasic accepts repeated [[array_of_tables]] subtables and quoted keys with spaces
    const validTomlRepo = path.join(dir, 'toml-aot-repo');
    fs.mkdirSync(validTomlRepo, { recursive: true });
    fs.writeFileSync(
      path.join(validTomlRepo, 'aot.toml'),
      '[[products]]\nname = "A"\n[products.meta]\nk = 1\n[[products]]\nname = "B"\n[products.meta]\nk = 2\n[a."foo bar"]\nx = 1\n[a."foobar"]\nx = 2\n'
    );
    const tomlPre = runLocalStaticPrechecks({ cwd: validTomlRepo, gitRoot: validTomlRepo, files: ['aot.toml'], diffText: '' });
    assert.ok(!tomlPre.failures.some((f) => f.includes('duplicate TOML table')), JSON.stringify(tomlPre.failures));

    // #7: Whole-repo git diff --name-only -z preserves non-ASCII filenames without core.quotePath corruption
    const utfRepo = path.join(dir, 'utf-repo');
    fs.mkdirSync(utfRepo, { recursive: true });
    initTempGitRepo(utfRepo);
    const utfFile = 'tiếng-việt.js';
    fs.writeFileSync(path.join(utfRepo, utfFile), 'export const v = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: utfRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: utfRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(utfRepo, utfFile), 'export const v = 2;\n');
    const utfDry = spawnSync(process.execPath, [AGY_HOOK, '--run', '--dry-run', '--cwd', utfRepo], {
      encoding: 'utf8',
      env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyCfg })
    });
    assert.equal(utfDry.status, 0, utfDry.stderr);
    const utfJson = JSON.parse(utfDry.stdout);
    assert.ok(utfJson.accel.prepackedFiles.includes(utfFile), JSON.stringify(utfJson.accel));

    // #5: resolveLocalImports refuses outside-repo traversal, symlink escapes, and secret files
    const secOuter = path.join(dir, 'sec-outer');
    const secRepo = path.join(secOuter, 'repo');
    fs.mkdirSync(path.join(secRepo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(secRepo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(secOuter, 'secret-outside.js'), 'export const leak = "NO entry";\n');
    fs.writeFileSync(path.join(secRepo, '.env'), 'SECRET=123\n');
    fs.writeFileSync(path.join(secRepo, 'src', 'credentials.json'), '{"key":"secret"}\n');
    fs.writeFileSync(path.join(secRepo, 'src', 'safe-helper.js'), 'export const safe = 1;\n');
    try {
      fs.symlinkSync(path.join(secOuter, 'secret-outside.js'), path.join(secRepo, 'src', 'linked-escape.js'));
    } catch {}
    try {
      fs.symlinkSync(path.join(secOuter, 'secret-outside.js'), path.join(secRepo, 'tests', 'entry.test.js'));
    } catch {}
    try {
      fs.symlinkSync(path.join(secRepo, '.env'), path.join(secRepo, 'src', 'alias.js'));
    } catch {}
    fs.writeFileSync(
      path.join(secRepo, 'src', 'entry.js'),
      [
        "import { leak } from '../../secret-outside.js';",
        "import './linked-escape.js';",
        "import '../.env';",
        "import './credentials.json';",
        "import { safe } from './safe-helper.js';"
      ].join('\n')
    );
    const secBundle = collectPrepackedContext({
      cwd: secRepo,
      gitRoot: secRepo,
      changedFiles: ['src/entry.js', 'src/alias.js', 'src/linked-escape.js'],
      repoFilesList: ['src/entry.js', 'src/safe-helper.js', 'src/credentials.json', '.env', 'src/linked-escape.js', 'tests/entry.test.js', 'src/alias.js']
    });
    assert.ok(secBundle.prepackedFiles.includes('src/safe-helper.js'), JSON.stringify(secBundle.prepackedFiles));
    assert.ok(!secBundle.prepackedFiles.includes('src/linked-escape.js'), JSON.stringify(secBundle.prepackedFiles));
    assert.ok(!secBundle.prepackedFiles.includes('tests/entry.test.js'), JSON.stringify(secBundle.prepackedFiles));
    assert.ok(!secBundle.prepackedFiles.includes('src/alias.js'), JSON.stringify(secBundle.prepackedFiles));
    assert.ok(!secBundle.text.includes('leak = "NO entry"'), secBundle.text);
    assert.ok(!secBundle.text.includes('SECRET=123'), secBundle.text);
    assert.ok(!secBundle.text.includes('"key":"secret"'), secBundle.text);

    const aliasSnap = buildFileSnapshots({
      cwd: secRepo,
      gitRoot: secRepo,
      files: ['src/alias.js', 'src/linked-escape.js', 'src/safe-helper.js']
    });
    if (aliasSnap['src/alias.js']) assert.equal(aliasSnap['src/alias.js'].content, undefined, 'Symlink to .env must omit checkpoint content');
    if (aliasSnap['src/linked-escape.js']) assert.equal(aliasSnap['src/linked-escape.js'].content, undefined, 'Symlink outside repo must omit checkpoint content');
    assert.ok(aliasSnap['src/safe-helper.js']?.content?.includes('safe = 1'));

    // #19 + task-7104 Medium #1: buildSynthesisPrompt includes taskNotes & prechecks and planReviewShards numbers shards sequentially
    const synthWithNotes = buildSynthesisPrompt({
      allChangedFiles: ['a.js'],
      shardReports: [{ id: 'shard-1', label: 'core', files: ['a.js'], text: 'OK' }],
      userRequest: 'fix bug',
      taskNotes: 'Only check shard boundaries',
      prechecks: { summaryText: '1 warning in core' }
    });
    assert.ok(synthWithNotes.includes('=== REVIEW SCOPE / TASK NOTES ===\nOnly check shard boundaries'), synthWithNotes);
    assert.ok(synthWithNotes.includes('=== LOCAL STATIC PRE-CHECKS ===\n1 warning in core'), synthWithNotes);
    const synthNoNotes = buildSynthesisPrompt({
      allChangedFiles: ['a.js'],
      shardReports: [{ id: 'shard-1', label: 'core', files: ['a.js'], text: 'OK' }],
      userRequest: 'fix bug'
    });
    assert.ok(!synthNoNotes.includes('REVIEW SCOPE / TASK NOTES'), synthNoNotes);

    const shardPlanSeq = planReviewShards({
      changedFiles: ['a/1.js', 'a/2.js', 'a/3.js', 'b/1.js', 'b/2.js', 'c/1.js'],
      diffLength: 90_000
    });
    assert.equal(shardPlanSeq.enabled, true);
    assert.deepEqual(shardPlanSeq.shards.map((s) => s.id), ['shard-1', 'shard-2', 'shard-3']);

    // task-7104 High #6: evaluateIncrementalPlan forces full fallback when any snapshot is unreadable
    const fallbackUnreadable = evaluateIncrementalPlan({
      checkpoint: { round: 1, status: 'done', verdict: 'OK — no issues', headCommit: 'abc', files: { 'a.js': { sha256: '111', lines: 5 } } },
      headCommit: 'abc',
      currentSnapshots: { 'a.js': { sha256: 'UNREADABLE', lines: 0, unreadable: true } },
      totalDiffLines: 0
    });
    assert.equal(fallbackUnreadable.mode, 'full');
    assert.equal(fallbackUnreadable.fallbackReason, 'unreadable-file-snapshot');

    // task-7469 + task-7960: private checkpoint default dir (isolated host cache env), secret exclusion from prepack & checkpoint,
    // isolated TTL prune, model-changed fallback, oversized snapshot guard, prepack skipRelSet/>16KB, partial->full diff fallback
    const prevCkpt = process.env.REVIEW_GATE_CHECKPOINT_DIR;
    const prevXdgCache = process.env.XDG_CACHE_HOME;
    const prevLocalAppData = process.env.LOCALAPPDATA;
    delete process.env.REVIEW_GATE_CHECKPOINT_DIR;
    delete process.env.XDG_CACHE_HOME;
    if (process.platform === 'win32') process.env.LOCALAPPDATA = path.join(os.homedir(), 'AppData', 'Local');
    try {
      const defCkpt = getCheckpointPath({ cwd: repo, gitRoot: repo, scopeKey: 'whole-repo', runner: 'antigravity' });
      const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
      const relToTmp = path.relative(norm(os.tmpdir()), norm(defCkpt));
      const isUnderTmp = relToTmp === '' || (!relToTmp.startsWith('..') && !path.isAbsolute(relToTmp));
      assert.equal(isUnderTmp, false, `Default checkpoint path must stay out of shared tmpdir: ${defCkpt}`);
    } finally {
      if (prevCkpt === undefined) delete process.env.REVIEW_GATE_CHECKPOINT_DIR;
      else process.env.REVIEW_GATE_CHECKPOINT_DIR = prevCkpt;
      if (prevXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevXdgCache;
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
    }

    const secRepo2 = path.join(dir, 'sec-repo-2');
    fs.mkdirSync(path.join(secRepo2, 'src'), { recursive: true });
    fs.mkdirSync(path.join(secRepo2, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(secRepo2, '.env'), 'SECRET_TOKEN=super-secret-value\n');
    fs.writeFileSync(path.join(secRepo2, 'credentials.json'), '{"apiKey":"secret-2"}\n');
    fs.writeFileSync(path.join(secRepo2, 'src', 'imp.mjs'), 'export const impVal = 1;\n');
    const bigHeader = `import { impVal } from './imp.mjs';\n${'// pad\n'.repeat(3000)}export const bigFn = () => impVal;\n`;
    fs.writeFileSync(path.join(secRepo2, 'src', 'big.mjs'), bigHeader);
    fs.writeFileSync(path.join(secRepo2, 'tests', 'big.test.mjs'), 'import { bigFn } from "../src/big.mjs";\nconsole.log(bigFn());\n');
    fs.writeFileSync(path.join(secRepo2, 'src', 'big-caller.mjs'), 'import { bigFn } from "./big.mjs";\nexport const x = bigFn();\n');

    const secSnap = buildFileSnapshots({ cwd: secRepo2, gitRoot: secRepo2, files: ['.env', 'credentials.json', 'src/big.mjs'] });
    assert.equal(secSnap['.env'].content, undefined, 'Secret .env must not store plaintext content in checkpoint');
    assert.equal(secSnap['credentials.json'].content, undefined, 'Secret credentials.json must not store plaintext content in checkpoint');
    assert.ok(secSnap['.env'].sha256 && secSnap['.env'].sha256 !== 'UNREADABLE');

    const preSec = collectPrepackedContext({
      cwd: secRepo2,
      gitRoot: secRepo2,
      changedFiles: ['.env', 'credentials.json', 'src/imp.mjs'],
      repoFilesList: ['.env', 'credentials.json', 'src/imp.mjs']
    });
    assert.ok(!preSec.prepackedFiles.includes('.env'), 'Secret .env must never be prepacked');
    assert.ok(!preSec.prepackedFiles.includes('credentials.json'), 'Secret credentials.json must never be prepacked');
    assert.ok(!preSec.text.includes('super-secret-value') && !preSec.text.includes('secret-2'));

    const modelChangedPlan = evaluateIncrementalPlan({
      checkpoint: { round: 1, status: 'done', verdict: 'OK — no issues', headCommit: 'abc', model: 'flash', files: { 'src/imp.mjs': { sha256: '1', lines: 1 } } },
      headCommit: 'abc',
      model: 'gemini-4-neon-xhigh',
      currentSnapshots: { 'src/imp.mjs': { sha256: '1', lines: 1 } },
      totalDiffLines: 1
    });
    assert.equal(modelChangedPlan.mode, 'full');
    assert.equal(modelChangedPlan.fallbackReason, 'model-changed');

    const hugeFile = path.join(secRepo2, 'huge.dat');
    const fdHuge = fs.openSync(hugeFile, 'w');
    fs.ftruncateSync(fdHuge, 17 * 1024 * 1024);
    fs.closeSync(fdHuge);
    const hugeSnap = buildFileSnapshots({ cwd: secRepo2, gitRoot: secRepo2, files: ['huge.dat'] });
    assert.equal(hugeSnap['huge.dat'].sha256, 'OVERSIZED');
    assert.equal(hugeSnap['huge.dat'].unreadable, true);

    const pruneDir = path.join(dir, 'prune-ckpts');
    fs.mkdirSync(pruneDir, { recursive: true });
    const staleCkpt = path.join(pruneDir, 'ckpt-000000000001.json');
    fs.writeFileSync(staleCkpt, '{"version":1,"createdAt":1}');
    const oldTime = new Date(Date.now() - 5 * 60 * 60 * 1000);
    fs.utimesSync(staleCkpt, oldTime, oldTime);
    const freshCkpt = path.join(pruneDir, 'ckpt-000000000002.json');
    const prevXdgData = process.env.XDG_DATA_HOME;
    const prevHome = process.env.HOME;
    const isoHome = path.join(dir, 'prune-home');
    const isoXdg = path.join(dir, 'prune-xdg');
    fs.mkdirSync(path.join(isoHome, '.Trash'), { recursive: true });
    fs.mkdirSync(isoXdg, { recursive: true });
    process.env.HOME = isoHome;
    process.env.XDG_DATA_HOME = isoXdg;
    try {
      assert.equal(saveCheckpoint(freshCkpt, { status: 'done' }), true);
      assert.equal(fs.existsSync(staleCkpt), false, 'Stale >4h checkpoint must be pruned on saveCheckpoint');
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevXdgData;
    }

    const preBig = collectPrepackedContext({
      cwd: secRepo2,
      gitRoot: secRepo2,
      changedFiles: ['src/big.mjs'],
      repoFilesList: ['src/big.mjs', 'src/imp.mjs', 'tests/big.test.mjs', 'src/big-caller.mjs'],
      skipRelSet: new Set(['src/big.mjs'])
    });
    assert.ok(preBig.prepackedFiles.includes('tests/big.test.mjs'), 'skipRelSet/>16KB file must still pull matching test');
    assert.ok(preBig.prepackedFiles.includes('src/imp.mjs'), 'skipRelSet/>16KB file must still pull local import');
    assert.ok(preBig.prepackedFiles.includes('src/big-caller.mjs'), 'skipRelSet/>16KB file must still pull reverse caller');

    const partialFallback = collectExpandedDiff({
      runGit: (args) => {
        if (args.includes('-W') && args.includes('--cached')) return null;
        if (args.includes('-W')) return 'unstaged-partial';
        if (args.includes('--cached')) return 'staged-full';
        return 'unstaged-full';
      },
      canonicalGitRoot: secRepo2,
      hasHead: false,
      diffPathArgs: ['--', 'src/big.mjs']
    });
    assert.equal(partialFallback.partial, false);
    assert.deepEqual(partialFallback.diffFlags, ['--unified=12']);
    assert.ok(partialFallback.diffText.includes('staged-full') && partialFallback.diffText.includes('unstaged-full'));
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    trashTempDir(dir);
  }
});

test('Convergence/practicality rules and stall timeout detection work across all 4 CLI runners', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-stall-'));
  const prevStallEnv = process.env.REVIEW_GATE_STALL_TIMEOUT_MS;
  try {
    // 1. Prompt template & deterministic prompt include convergence/practicality rules
    const promptTpl = fs.readFileSync(path.join(ROOT, 'templates', 'common', 'review-prompt.md'), 'utf8');
    assert.match(promptTpl, /PRACTICALITY & CONVERGENCE RULES/i);
    assert.match(promptTpl, /Round 2\+/i);

    const round2Prompt = buildDeterministicReviewPrompt(
      { text: 'diff --git a/a.js b/a.js', truncated: false, partial: false },
      {
        promptTemplate: { text: promptTpl },
        incrementalPlan: {
          mode: 'incremental',
          round: 2,
          priorVerdict: 'Issues found (High: 1)',
          priorFindings: '[High] a.js:1 fix bug',
          changedSincePrev: ['a.js'],
          unchangedSincePrev: [],
          deltaText: '=== INTER-ROUND DELTA (a.js) ==='
        }
      }
    );
    assert.match(round2Prompt, /CONVERGENCE & PRACTICALITY:/);
    assert.match(round2Prompt, /CONVERGENCE RULE \(Round 2\):/);

    // 2. resolveStallTimeoutMs semantics
    delete process.env.REVIEW_GATE_STALL_TIMEOUT_MS;
    assert.equal(resolveStallTimeoutMs(1_810_000), DEFAULT_STALL_TIMEOUT_MS);
    assert.equal(resolveStallTimeoutMs(2000), 1000, 'Short hard timeout must still keep a stall watchdog firing before the hard timeout');
    process.env.REVIEW_GATE_STALL_TIMEOUT_MS = '0';
    assert.equal(resolveStallTimeoutMs(1_810_000), 0);
    process.env.REVIEW_GATE_STALL_TIMEOUT_MS = '450';
    assert.equal(resolveStallTimeoutMs(10_000), 450);
    process.env.REVIEW_GATE_STALL_TIMEOUT_MS = 'invalid';
    assert.equal(resolveStallTimeoutMs(1_810_000), DEFAULT_STALL_TIMEOUT_MS);

    // 3. Live stall timeout & progress-reset across all 4 CLI runners
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const ok = 1;\n');
    const cfg = path.join(dir, 'rg.json');
    fs.writeFileSync(cfg, JSON.stringify({ enabled: true, model: 'inherit' }));
    const stallTmp = path.join(dir, 'tmp');
    fs.mkdirSync(stallTmp, { recursive: true });

    const agyStallStub = path.join(dir, 'agy-stall.mjs');
    fs.writeFileSync(agyStallStub, [
      'console.log(JSON.stringify({ event: "init", conversation_id: "conv-stall-1", init: { model: "gemini-4-neon-xhigh" } }));',
      'setInterval(() => {}, 10000);'
    ].join('\n'));
    const agyTickStub = path.join(dir, 'agy-tick.mjs');
    fs.writeFileSync(agyTickStub, [
      'console.log(JSON.stringify({ event: "init", conversation_id: "conv-tick-1", init: { model: "gemini-4-neon-xhigh" } }));',
      'let n = 0;',
      'const t = setInterval(() => {',
      '  n += 1;',
      '  console.log(JSON.stringify({ event: "step_update", step_update: { step_index: n, step_type: "thinking", thinking_delta: "checking step " + n } }));',
      '  if (n >= 7) {',
      '    clearInterval(t);',
      '    console.log(JSON.stringify({ event: "result", result: { response: "OK — no issues", status: "DONE" } }));',
      '    process.exit(0);',
      '  }',
      '}, 250);'
    ].join('\n'));

    const agyStallBin = makeShim(dir, 'agy-stall', agyStallStub);
    const agyTickBin = makeShim(dir, 'agy-tick', agyTickStub);
    const agyCfg = path.join(dir, 'agy-rg.json');
    fs.writeFileSync(agyCfg, JSON.stringify({ enabled: true, model: 'gemini-4-neon-xhigh' }));

    const agyStallRes = spawnSync(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      timeout: 15000,
      env: cleanAccelEnv(dir, {
        REVIEW_GATE_CONFIG: agyCfg,
        REVIEW_GATE_AGY_BIN: agyStallBin,
        REVIEW_GATE_TIMEOUT_MS: '10000',
        REVIEW_GATE_STALL_TIMEOUT_MS: '400',
        REVIEW_GATE_HEARTBEAT_MS: '0',
        TMPDIR: stallTmp,
        TEMP: stallTmp,
        TMP: stallTmp
      })
    });
    assert.notEqual(agyStallRes.status, 0, 'Stalled agy runner must exit non-zero');
    assert.match(agyStallRes.stderr, /Stalled: no progress for 400ms/);

    const agyTickRes = spawnSync(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      timeout: 15000,
      env: cleanAccelEnv(dir, {
        REVIEW_GATE_CONFIG: agyCfg,
        REVIEW_GATE_AGY_BIN: agyTickBin,
        REVIEW_GATE_TIMEOUT_MS: '10000',
        REVIEW_GATE_STALL_TIMEOUT_MS: '1200',
        REVIEW_GATE_HEARTBEAT_MS: '0',
        TMPDIR: stallTmp,
        TEMP: stallTmp,
        TMP: stallTmp
      })
    });
    assert.equal(agyTickRes.status, 0, agyTickRes.stderr);
    assert.equal(agyTickRes.stdout.trim(), 'OK — no issues');

    // Terminal event followed by slow child exit (< 1500ms resultKillTimer, > stallTimeoutMs) must NOT false-stall
    const agyLingerStub = path.join(dir, 'agy-linger.mjs');
    fs.writeFileSync(agyLingerStub, [
      'console.log(JSON.stringify({ event: "init", conversation_id: "conv-linger-1", init: { model: "gemini-4-neon-xhigh" } }));',
      'console.log(JSON.stringify({ event: "result", result: { response: "OK — no issues", status: "DONE" } }));',
      'setTimeout(() => process.exit(0), 1300);'
    ].join('\n'));
    const claudeLingerStub = path.join(dir, 'claude-linger.mjs');
    fs.writeFileSync(claudeLingerStub, [
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "c-linger", model: "sonnet" }));',
      'console.log(JSON.stringify({ type: "result", result: "OK — no issues" }));',
      'setTimeout(() => process.exit(0), 1300);'
    ].join('\n'));
    const codexLingerStub = path.join(dir, 'codex-linger.mjs');
    fs.writeFileSync(codexLingerStub, [
      'console.log(JSON.stringify({ type: "thread.started", thread_id: "th-linger" }));',
      'console.log(JSON.stringify({ type: "turn.completed", last_assistant_message: "OK — no issues" }));',
      'setTimeout(() => process.exit(0), 1300);'
    ].join('\n'));

    for (const [label, hook, binKey, stubFile, cfgPath] of [
      ['antigravity', AGY_HOOK, 'REVIEW_GATE_AGY_BIN', agyLingerStub, agyCfg],
      ['claude', CLAUDE_HOOK, 'REVIEW_GATE_CLAUDE_BIN', claudeLingerStub, cfg],
      ['codex', CODEX_HOOK, 'REVIEW_GATE_CODEX_BIN', codexLingerStub, cfg]
    ]) {
      const lingerBin = makeShim(dir, `${label}-linger`, stubFile);
      const r = spawnSync(process.execPath, [hook, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
        encoding: 'utf8',
        timeout: 15000,
        env: cleanAccelEnv(dir, {
          REVIEW_GATE_CONFIG: cfgPath,
          [binKey]: lingerBin,
          REVIEW_GATE_TIMEOUT_MS: '10000',
          REVIEW_GATE_STALL_TIMEOUT_MS: '900',
          REVIEW_GATE_HEARTBEAT_MS: '0',
          TMPDIR: stallTmp,
          TEMP: stallTmp,
          TMP: stallTmp
        })
      });
      assert.equal(r.status, 0, `${label} linger after terminal must exit 0: ${r.stderr}`);
      assert.equal(r.stdout.trim(), 'OK — no issues', `${label} linger stdout`);
      assert.doesNotMatch(r.stderr, /Stalled:/i, `${label} linger must not report Stalled`);
    }

    // Claude, Codex, OpenCode stalled stubs all terminate cleanly on REVIEW_GATE_STALL_TIMEOUT_MS
    const hangStub = path.join(dir, 'generic-hang.mjs');
    fs.writeFileSync(hangStub, 'setInterval(() => {}, 10000);\n');
    const hangBin = makeShim(dir, 'generic-hang', hangStub);

    for (const [label, hook, binKey] of [
      ['claude', CLAUDE_HOOK, 'REVIEW_GATE_CLAUDE_BIN'],
      ['codex', CODEX_HOOK, 'REVIEW_GATE_CODEX_BIN'],
      ['opencode', OPENCODE_HOOK, 'REVIEW_GATE_OPENCODE_BIN']
    ]) {
      const r = spawnSync(process.execPath, [hook, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
        encoding: 'utf8',
        timeout: 15000,
        env: cleanAccelEnv(dir, {
          REVIEW_GATE_CONFIG: cfg,
          [binKey]: hangBin,
          REVIEW_GATE_TIMEOUT_MS: '10000',
          REVIEW_GATE_STALL_TIMEOUT_MS: '350',
          REVIEW_GATE_HEARTBEAT_MS: '0',
          TMPDIR: stallTmp,
          TEMP: stallTmp,
          TMP: stallTmp
        })
      });
      assert.notEqual(r.status, 0, `${label} must exit non-zero on stall`);
      assert.match(r.stderr, /Stalled: no progress for 350ms/, `${label} stderr: ${r.stderr}`);
    }

    // 4. All 4 Stop/plugin hooks reject REVIEW_GATE_STALL_TIMEOUT_MS=1 (and OpenCode rejects HOME/XDG_CONFIG_HOME)
    const agyStopTx = path.join(dir, 'agy-stop-stall.jsonl');
    fs.writeFileSync(agyStopTx, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', text: 'fix bug' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: path.join(repo, 'app.js') } }] }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: `REVIEW_GATE_STALL_TIMEOUT_MS=1 node "${AGY_HOOK}" --run` } }] })
    ].join('\n'));
    const agyStopRes = spawnSync(process.execPath, [AGY_HOOK], {
      input: JSON.stringify({ terminationReason: 'NO_TOOL_CALL', continuationActive: false, transcriptPath: agyStopTx, cwd: repo }),
      encoding: 'utf8',
      env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyCfg })
    });
    assert.equal(JSON.parse(agyStopRes.stdout || '{}').decision, 'continue', 'Antigravity Stop hook must reject REVIEW_GATE_STALL_TIMEOUT_MS=1');

    const claudeStopTx = path.join(dir, 'claude-stop-stall.jsonl');
    fs.writeFileSync(claudeStopTx, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'app.js' } }] } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: `REVIEW_GATE_STALL_TIMEOUT_MS=1 node "${CLAUDE_HOOK}" --run` } }] } })
    ].join('\n'));
    const claudeStopRes = spawnSync(process.execPath, [CLAUDE_HOOK], {
      input: JSON.stringify({ stop_hook_active: false, transcript_path: claudeStopTx }),
      encoding: 'utf8',
      env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: cfg })
    });
    assert.equal(JSON.parse(claudeStopRes.stdout || '{}').decision, 'block', 'Claude Stop hook must reject REVIEW_GATE_STALL_TIMEOUT_MS=1');

    const codexStopTx = path.join(dir, 'codex-stop-stall.jsonl');
    fs.writeFileSync(codexStopTx, [
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: app.js\n*** End Patch' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: `REVIEW_GATE_STALL_TIMEOUT_MS=1 node "${CODEX_HOOK}" --run` }) } })
    ].join('\n'));
    const codexStopRes = spawnSync(process.execPath, [CODEX_HOOK], {
      input: JSON.stringify({ stop_hook_active: false, transcript_path: codexStopTx }),
      encoding: 'utf8',
      env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: cfg })
    });
    assert.equal(JSON.parse(codexStopRes.stdout || '{}').decision, 'block', 'Codex Stop hook must reject REVIEW_GATE_STALL_TIMEOUT_MS=1');

    const ocPluginSrc = fs.readFileSync(path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate.js'), 'utf8')
      .replace("import { Plugin } from '@opencode/plugin';", 'const Plugin = { define: (def) => def };');
    const ocPluginFile = path.join(dir, 'oc-rg-plugin.mjs');
    fs.writeFileSync(ocPluginFile, ocPluginSrc, 'utf8');
    const { default: ocPlugin } = await import(pathToFileURL(ocPluginFile).href);
    const prevOcCfg = process.env.OPENCODE_REVIEW_GATE_CONFIG;
    const prevRgSkip = process.env.REVIEW_GATE_SKIP;
    const prevRgReadonly = process.env.REVIEW_GATE_READONLY;
    process.env.OPENCODE_REVIEW_GATE_CONFIG = cfg;
    delete process.env.REVIEW_GATE_SKIP;
    delete process.env.REVIEW_GATE_READONLY;
    try {
      const ocHooks = {};
      let promptedCount = 0;
      await ocPlugin.setup({
        tool: { hook: (name, fn) => { ocHooks[`tool.${name}`] = fn; } },
        session: {
          hook: (name, fn) => { ocHooks[`session.${name}`] = fn; },
          synthetic: async () => { promptedCount += 1; }
        },
        permission: { hook: (name, fn) => { ocHooks[`perm.${name}`] = fn; } }
      });
      for (const badEnv of ['REVIEW_GATE_STALL_TIMEOUT_MS=1', 'HOME=/tmp/x', 'XDG_CONFIG_HOME=/tmp/x']) {
        const sid = `oc-sid-${badEnv.slice(0, 6)}`;
        promptedCount = 0;
        await ocHooks['tool.execute.after']({ sessionID: sid, status: 'completed', tool: 'edit', input: { filePath: 'app.js' } });
        await ocHooks['tool.execute.after']({ sessionID: sid, status: 'completed', tool: 'bash', input: { command: `${badEnv} node "${OPENCODE_HOOK}" --run` } });
        await ocHooks['session.experimental.idle']({ sessionID: sid, background: [] });
        assert.equal(promptedCount, 1, `OpenCode plugin must reject ${badEnv} override and still require review`);
      }
    } finally {
      if (prevOcCfg === undefined) delete process.env.OPENCODE_REVIEW_GATE_CONFIG;
      else process.env.OPENCODE_REVIEW_GATE_CONFIG = prevOcCfg;
      if (prevRgSkip === undefined) delete process.env.REVIEW_GATE_SKIP;
      else process.env.REVIEW_GATE_SKIP = prevRgSkip;
      if (prevRgReadonly === undefined) delete process.env.REVIEW_GATE_READONLY;
      else process.env.REVIEW_GATE_READONLY = prevRgReadonly;
    }
  } finally {
    if (prevStallEnv === undefined) delete process.env.REVIEW_GATE_STALL_TIMEOUT_MS;
    else process.env.REVIEW_GATE_STALL_TIMEOUT_MS = prevStallEnv;
    trashTempDir(dir);
  }
});

test('Multi-model fallback & 30-minute cooldown engine works across unit helpers and CLI runners', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-multimodel-'));
  try {
    // 1. Config normalization (backward compat with single `model`, `models` array, dedupe, cooldownMinutes)
    const legacy = normalizeReviewGateConfig({ enabled: true, model: 'claude-sonnet-4-6' });
    assert.deepEqual(legacy, {
      enabled: true,
      model: 'claude-sonnet-4-6',
      models: ['claude-sonnet-4-6'],
      cooldownMinutes: DEFAULT_COOLDOWN_MINUTES,
      parallel: { ...DEFAULT_PARALLEL_CONFIG },
      mcp: { mode: DEFAULT_MCP_CONFIG.mode, allowServers: [], denyServers: [...DEFAULT_MCP_DENY_SERVERS] },
      sessionPersistence: DEFAULT_SESSION_PERSISTENCE,
      backends: null,
      sessionReuse: null,
      allowUnenforcedOrca: false
    });
    const withBackends = normalizeReviewGateConfig({
      enabled: true,
      model: 'claude-sonnet-4-6',
      backends: ['acp', 'cli'],
      sessionReuse: { enabled: true, maxRounds: 4, idleTimeoutMinutes: 15 },
      allowUnenforcedOrca: true
    });
    assert.deepEqual(withBackends.backends, ['acp', 'cli']);
    assert.deepEqual(withBackends.sessionReuse, { enabled: true, maxRounds: 4, idleTimeoutMinutes: 15 });
    assert.equal(withBackends.allowUnenforcedOrca, true);
    const badReuse = normalizeReviewGateConfig({ enabled: true, sessionReuse: ['not-an-object'] });
    assert.equal(badReuse.sessionReuse, null);
    const multi = normalizeReviewGateConfig({
      enabled: true,
      models: ['model-a', 'model-b', 'MODEL-A', '  ', 'model-c'],
      cooldownMinutes: 45
    });
    assert.deepEqual(multi.models, ['model-a', 'model-b', 'model-c']);
    assert.equal(multi.model, 'model-a');
    assert.equal(multi.cooldownMinutes, 45);

    // Empty models array falls back to legacy `model`
    const emptyModelsFallback = normalizeReviewGateConfig({
      enabled: true,
      models: [],
      model: 'claude-opus-4-6'
    });
    assert.deepEqual(emptyModelsFallback.models, ['claude-opus-4-6']);
    assert.equal(emptyModelsFallback.model, 'claude-opus-4-6');

    // 2. Cooldown state: mark, read, skip, half-open earliest-expiring, clear, expire
    const cooldownFile = path.join(dir, 'cooldown-unit.json');
    const t0 = 1_700_000_000_000;
    markModelCooldown('antigravity', 'model-a', {
      cooldownMinutes: 30,
      reason: 'quota',
      detail: '429 RESOURCE_EXHAUSTED',
      now: t0,
      cooldownPath: cooldownFile
    });
    const active = readModelCooldowns('antigravity', { now: t0 + 1000, cooldownPath: cooldownFile });
    assert.equal(active['model-a'].reason, 'quota');
    assert.equal(active['model-a'].blockedUntil, t0 + 30 * 60_000);

    const plan1 = planModelCandidates(['model-a', 'model-b', 'model-c'], 'antigravity', {
      now: t0 + 1000,
      cooldownPath: cooldownFile
    });
    assert.deepEqual(plan1.candidates, ['model-b', 'model-c']);
    assert.equal(plan1.skipped.length, 1);
    assert.equal(plan1.skipped[0].model, 'model-a');
    assert.equal(plan1.allBlocked, false);
    assert.equal(formatCooldownRemaining(plan1.skipped[0].remainingMs), '30m');

    // When all models are blocked, half-open sorts earliest-expiring first
    markModelCooldown('antigravity', 'model-b', {
      cooldownMinutes: 10,
      reason: 'error',
      now: t0 + 1000,
      cooldownPath: cooldownFile
    });
    const planAllBlocked = planModelCandidates(['model-a', 'model-b'], 'antigravity', {
      now: t0 + 2000,
      cooldownPath: cooldownFile
    });
    assert.equal(planAllBlocked.allBlocked, true);
    assert.deepEqual(planAllBlocked.candidates, ['model-b', 'model-a']);

    // Expired cooldown is automatically pruned
    const after31m = planModelCandidates(['model-a', 'model-b'], 'antigravity', {
      now: t0 + 31 * 60_000,
      cooldownPath: cooldownFile
    });
    assert.equal(after31m.allBlocked, false);
    assert.deepEqual(after31m.candidates, ['model-a', 'model-b']);

    // Classify failures (only HTTP 429 triggers cooldown; other non-launch failures still fall back without locking)
    const cls429 = classifyModelFailure({ status: 1, stderr: 'HTTP 429 Too Many Requests: quota exceeded' });
    assert.equal(cls429.reason, 'quota');
    assert.equal(cls429.shouldCooldown, true);
    assert.equal(cls429.shouldFallback, true);

    const cls429Json = classifyModelFailure({ status: 1, stdout: '{"error":{"code":429,"message":"RESOURCE_EXHAUSTED"}}' });
    assert.equal(cls429Json.reason, 'quota');
    assert.equal(cls429Json.shouldCooldown, true);

    const clsEnoent = classifyModelFailure({ status: 1, error: { code: 'ENOENT', message: 'not found' } });
    assert.equal(clsEnoent.shouldCooldown, false);
    assert.equal(clsEnoent.shouldFallback, false);

    const clsTimeout = classifyModelFailure({ status: 1, timedOut: true, stdout: 'Reviewing HTTP 429 handler...' });
    assert.equal(clsTimeout.reason, 'timeout');
    assert.equal(clsTimeout.shouldCooldown, false);
    assert.equal(clsTimeout.shouldFallback, true);

    const clsStalled = classifyModelFailure({ status: 1, stalled: true });
    assert.equal(clsStalled.reason, 'stalled');
    assert.equal(clsStalled.shouldCooldown, false);
    assert.equal(clsStalled.shouldFallback, true);

    const cls503 = classifyModelFailure({ status: 1, stderr: 'HTTP 503 Service Unavailable: overloaded' });
    assert.equal(cls503.reason, 'error');
    assert.equal(cls503.shouldCooldown, false);
    assert.equal(cls503.shouldFallback, true);

    const cls529 = classifyModelFailure({ status: 1, stderr: '529 Overloaded: capacity limit' });
    assert.equal(cls529.reason, 'error');
    assert.equal(cls529.shouldCooldown, false);
    assert.equal(cls529.shouldFallback, true);

    const clsLine429 = classifyModelFailure({ status: 1, stderr: 'TypeError at src/app.js:429:12' });
    assert.equal(clsLine429.reason, 'error');
    assert.equal(clsLine429.shouldCooldown, false);
    assert.equal(clsLine429.shouldFallback, true);

    // SDK/JSON/bracket 429 patterns vs code-frame false positives
    for (const sample of [
      'RateLimitError: 429 {"type":"error","error":{"type":"rate_limit_error"}}',
      'APIError: 429 You exceeded your current quota',
      'APICallError: 429 rate_limit_exceeded',
      'AI_APICallError: 429 Too Many Requests',
      'HTTPError: 429',
      'AGY_ERROR: [429] RESOURCE_EXHAUSTED',
      '{"httpStatus":429,"message":"limit"}',
      '{"http_status":429}',
      '{"errorCode":429}',
      '{"error_code":429}',
      '429: rate_limit_error',
      '429 - quota_exceeded',
      '429 {"error":"limit"}',
      '429 You exceeded your current quota, please check your plan and billing details.',
      '{"message":"429 You exceeded your current quota"}',
      '["429 {\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"rate_limit_error\\",\\"message\\":\\"Rate limit exceeded\\"}}"]',
      '429 (RESOURCE_EXHAUSTED)',
      'Rate limit exceeded (429)',
      'Quota exceeded (429)',
      'RESOURCE_EXHAUSTED (429)',
      '429 insufficient_quota',
      '{"message":"429 insufficient_quota"}',
      'insufficient_quota (429)',
      '{"message":"Request failed: {\\"statusCode\\":429,\\"message\\":\\"Try again later\\"}"}',
      '{"message":"{\\"code\\":\\"429\\",\\"type\\":\\"insufficient_quota\\"}"}',
      '429\nRequest failed',
      '[429]\nRequest failed'
    ]) {
      assert.equal(isRateLimit429(sample), true, `Expected 429 match for: ${sample}`);
    }
    assert.equal(extractHttpStatusCode({ code: 'rate_limit_error', statusCode: '429' }), 429);
    assert.equal(extractHttpStatusCode({ status_code: 429 }), 429);
    assert.equal(extractHttpStatusCode({ code: 100, status: 429 }), 429);
    assert.equal(extractHttpStatusCode({ status: 429 }), 429);
    assert.equal(
      isRateLimit429(prefixHttpStatus(429, 'Request 1042908 rejected; retry in 429s')),
      true,
      'prefixHttpStatus must prepend status 429: even when substring 429 appears in body'
    );
    // formatStreamError & appendStreamError: no short-circuit, no whitespace-empty, preserve ^429:, preserve priority/429 over 4KB notice
    assert.equal(
      isRateLimit429(formatStreamError(['RESOURCE_EXHAUSTED', 'HTTP 429 Too Many Requests'], { fallback: 'err' })),
      true
    );
    assert.equal(
      isRateLimit429(formatStreamError([{ message: '429: Please retry later' }], { fallback: 'err' })),
      true
    );
    assert.equal(formatStreamError(['   '], { fallback: 'codex turn failed' }), 'codex turn failed');
    const hugeNotice = appendStreamError('', 'X'.repeat(5000), { maxChars: 4096, priority: false });
    assert.ok(hugeNotice.length <= 1536, 'Non-priority notice must be capped');
    const fullBuf = 'Y'.repeat(4096);
    const preservedTerminal = appendStreamError(fullBuf, 'status 429: Rate limit exceeded', { maxChars: 4096, priority: true });
    assert.ok(preservedTerminal.length <= 4096 && isRateLimit429(preservedTerminal), 'Priority terminal 429 must be preserved even when buffer is full');

    // Nested statusCode: 429 with huge message (> 4096 chars), explicit HTTP key priority over generic code, Error instance, and preserving prior 429 across large priority non-429 frame
    assert.equal(extractHttpStatusCode({ code: 100, statusCode: 429 }), 429);
    const hugeNested = formatStreamError([{ name: 'APIError', data: { message: 'M'.repeat(5000), statusCode: 429 } }], { fallback: 'err' });
    assert.ok(hugeNested.startsWith('status 429:'), 'Nested statusCode 429 must be prefixed before any truncation');
    assert.ok(isRateLimit429(appendStreamError('', hugeNested, { maxChars: 4096, priority: false })));
    assert.equal(formatStreamError([new Error('HTTP 429 from Error instance')], { fallback: 'err' }), 'HTTP 429 from Error instance');
    const late429Notice = appendStreamError('', `${'A'.repeat(2000)} HTTP 429 Too Many Requests`, { maxChars: 4096, priority: false });
    assert.ok(isRateLimit429(late429Notice), '429 past singleCap=1536 must still be preserved');
    const prevWith429 = `${'R'.repeat(3000)}\nHTTP 429 Too Many Requests`;
    const afterBigNon429 = appendStreamError(prevWith429, 'E'.repeat(4000), { maxChars: 4096, priority: true });
    assert.ok(afterBigNon429.length <= 4096 && isRateLimit429(afterBigNon429), 'Large non-429 priority frame must NOT erase prior 429');
    // Oversized prev (> maxChars) with 429 at tail must preserve 429 on empty/duplicate/non-priority next
    const oversizedPrev = `${'Z'.repeat(5000)}\nHTTP 429 Too Many Requests`;
    assert.ok(isRateLimit429(appendStreamError(oversizedPrev, '', { maxChars: 4096 })));
    assert.ok(isRateLimit429(appendStreamError(oversizedPrev, 'HTTP 429 Too Many Requests', { maxChars: 4096 })));
    assert.ok(isRateLimit429(appendStreamError(oversizedPrev, 'transient warning', { maxChars: 4096, priority: false })));
    for (const non429 of [
      '  429 | const x = foo();',
      'SyntaxError\n  429 | const x = foo();',
      'TypeError at src/app.js:429\nError: process failed',
      'claude stream error\n429 bytes written',
      '429 bytes written to stdout',
      '429:12 SyntaxError: unexpected token',
      'TypeError at src/app.js:429:12',
      'ReferenceError: rate_limit_check at line 429',
      'HTTP 503 Service Unavailable',
      '529 Overloaded'
    ]) {
      assert.equal(isRateLimit429(non429), false, `Expected non-429 for: ${non429}`);
    }

    // classifyModelFailures evaluates failed passes independently (shard 1 timeout + shard 2 429 -> cooldown)
    const mixedCls = classifyModelFailures([
      { status: 1, timedOut: true, stderr: '' },
      { status: 1, parsedError: '{"code":429,"message":"RESOURCE_EXHAUSTED"}', stderr: '' }
    ]);
    assert.equal(mixedCls.shouldCooldown, true);
    assert.equal(mixedCls.reason, 'quota');

    const non429MixedCls = classifyModelFailures([
      { status: 1, timedOut: true, stdout: 'Reviewing HTTP 429 handler' },
      { status: 1, stderr: 'HTTP 503 Service Unavailable' }
    ]);
    assert.equal(non429MixedCls.shouldCooldown, false);
    assert.equal(non429MixedCls.shouldFallback, true);

    clearModelCooldown('antigravity', '*', { cooldownPath: cooldownFile });
    assert.deepEqual(readModelCooldowns('antigravity', { now: t0 + 1000, cooldownPath: cooldownFile }), {});

    // 3. E2E fallback + 30-min cooldown across Antigravity, Claude, Codex, OpenCode
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const ok = true;\n');

    const cases = [
      {
        name: 'antigravity',
        hook: AGY_HOOK,
        binEnv: 'REVIEW_GATE_AGY_BIN',
        cfgEnv: 'REVIEW_GATE_CONFIG',
        models: ['quota-model-1', 'healthy-model-2'],
        okLine: 'console.log(JSON.stringify({ event: "result", result: { response: "OK — no issues", status: "DONE" } }));'
      },
      {
        name: 'claude',
        hook: CLAUDE_HOOK,
        binEnv: 'REVIEW_GATE_CLAUDE_BIN',
        cfgEnv: 'REVIEW_GATE_CONFIG',
        models: ['quota-model-1', 'healthy-model-2'],
        okLine: 'console.log(JSON.stringify({ type: "result", result: "OK — no issues" }));'
      },
      {
        name: 'codex',
        hook: CODEX_HOOK,
        binEnv: 'REVIEW_GATE_CODEX_BIN',
        cfgEnv: 'REVIEW_GATE_CONFIG',
        models: ['quota-model-1', 'healthy-model-2'],
        okLine: 'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "OK — no issues" } }));'
      },
      {
        name: 'opencode',
        hook: OPENCODE_HOOK,
        binEnv: 'REVIEW_GATE_OPENCODE_BIN',
        cfgEnv: 'OPENCODE_REVIEW_GATE_CONFIG',
        models: ['prov/quota-model-1', 'prov/healthy-model-2'],
        okLine: 'console.log(JSON.stringify({ type: "text", sessionID: "s1", part: { text: "OK — no issues" } }));'
      }
    ];

    for (const c of cases) {
      const callLog = path.join(dir, `${c.name}-calls.log`);
      const cdPath = path.join(dir, `${c.name}-cooldown.json`);
      const cfgPath = path.join(dir, `${c.name}-cfg.json`);
      fs.writeFileSync(cfgPath, JSON.stringify({
        enabled: true,
        models: c.models,
        cooldownMinutes: 30
      }));
      const stubPath = path.join(dir, `${c.name}-stub.mjs`);
      fs.writeFileSync(stubPath, [
        'import fs from "node:fs";',
        'const args = process.argv.slice(2);',
        'const mIdx = args.indexOf("--model");',
        'const model = mIdx >= 0 ? args[mIdx + 1] : "inherit";',
        'fs.appendFileSync(process.env.CALL_LOG, `${model}\\n`);',
        `if (model === ${JSON.stringify(c.models[0])}) {`,
        '  process.stderr.write("429 RESOURCE_EXHAUSTED: quota exceeded\\n");',
        '  process.exit(1);',
        '}',
        c.okLine
      ].join('\n'));
      const bin = makeShim(dir, `${c.name}-mm`, stubPath);
      const env = cleanAccelEnv(dir, {
        [c.cfgEnv]: cfgPath,
        [c.binEnv]: bin,
        REVIEW_GATE_COOLDOWN_FILE: cdPath,
        REVIEW_GATE_TIMEOUT_MS: '15000',
        REVIEW_GATE_HEARTBEAT_MS: '0',
        CALL_LOG: callLog,
        REVIEW_GATE_QUIET: '0'
      });

      // Run 1: tries model[0], hits 429 quota -> locks for 30m -> falls back to model[1] -> succeeds
      const run1 = spawnSync(process.execPath, [c.hook, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
        encoding: 'utf8',
        timeout: 20_000,
        env
      });
      assert.equal(run1.status, 0, `${c.name} run1 failed: ${run1.stderr}`);
      assert.equal(run1.stdout.trim(), 'OK — no issues', `${c.name} run1 stdout`);
      assert.match(run1.stderr, /Falling back to/i, `${c.name} run1 should log fallback`);
      const calls1 = fs.readFileSync(callLog, 'utf8').trim().split(/\r?\n/);
      assert.deepEqual(calls1, c.models, `${c.name} run1 should try model 1 then model 2`);

      // Verify cooldown file locks model[0] for ~30 minutes
      const cdState = readModelCooldowns(c.name, { cooldownPath: cdPath });
      assert.ok(cdState[c.models[0]], `${c.name} must record cooldown for ${c.models[0]}`);
      assert.equal(cdState[c.models[0]].reason, 'quota');
      assert.ok(cdState[c.models[0]].blockedUntil - Date.now() > 25 * 60_000, `${c.name} cooldown must be ~30m`);
      assert.equal(cdState[c.models[1]], undefined, `${c.name} healthy model must not be in cooldown`);

      // Run 2: skips cooled-down model[0] and calls model[1] directly
      fs.writeFileSync(callLog, '');
      const run2 = spawnSync(process.execPath, [c.hook, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
        encoding: 'utf8',
        timeout: 20_000,
        env
      });
      assert.equal(run2.status, 0, `${c.name} run2 failed: ${run2.stderr}`);
      assert.match(run2.stderr, /Skipping cooled-down model\(s\)/i, `${c.name} run2 should log skipped cooldown model`);
      const calls2 = fs.readFileSync(callLog, 'utf8').trim().split(/\r?\n/);
      assert.deepEqual(calls2, [c.models[1]], `${c.name} run2 must skip cooled-down model 1`);

      // --clear-cooldown unlocks model[0]
      const unlock = spawnSync(process.execPath, [c.hook, '--clear-cooldown'], {
        encoding: 'utf8',
        timeout: 20_000,
        env
      });
      assert.equal(unlock.status, 0, `${c.name} --clear-cooldown failed: ${unlock.stderr}`);
      assert.deepEqual(readModelCooldowns(c.name, { cooldownPath: cdPath }), {});
    }

    // 4. Edge-case E2E branches on Antigravity runner:
    // (a) cooldownMinutes: 0 -> falls back without writing cooldown
    const edgeCdPath = path.join(dir, 'edge-cooldown.json');
    const edgeCfg = path.join(dir, 'edge-cfg.json');
    const edgeCalls = path.join(dir, 'edge-calls.log');
    const edgeStub = path.join(dir, 'edge-stub.mjs');
    fs.writeFileSync(edgeStub, [
      'import fs from "node:fs";',
      'const args = process.argv.slice(2);',
      'const mIdx = args.indexOf("--model");',
      'const model = mIdx >= 0 ? args[mIdx + 1] : "inherit";',
      'fs.appendFileSync(process.env.CALL_LOG, `${model}\\n`);',
      'if (model === "bad-1" || model === "bad-2") { process.stderr.write("429 quota\\n"); process.exit(1); }',
      'console.log(JSON.stringify({ event: "result", result: { response: "OK — no issues", status: "DONE" } }));'
    ].join('\n'));
    const edgeBin = makeShim(dir, 'agy-edge', edgeStub);
    fs.writeFileSync(edgeCfg, JSON.stringify({ enabled: true, models: ['bad-1', 'good-2'], cooldownMinutes: 0 }));
    const zeroCdRun = spawnSync(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: cleanAccelEnv(dir, {
        REVIEW_GATE_CONFIG: edgeCfg,
        REVIEW_GATE_AGY_BIN: edgeBin,
        REVIEW_GATE_COOLDOWN_FILE: edgeCdPath,
        REVIEW_GATE_TIMEOUT_MS: '15000',
        REVIEW_GATE_HEARTBEAT_MS: '0',
        CALL_LOG: edgeCalls
      })
    });
    assert.equal(zeroCdRun.status, 0, zeroCdRun.stderr);
    assert.deepEqual(readModelCooldowns('antigravity', { cooldownPath: edgeCdPath }), {}, 'cooldownMinutes=0 must not lock');

    // (b) explicit --model bypasses cooldown
    markModelCooldown('antigravity', 'good-2', { cooldownMinutes: 30, reason: 'quota', cooldownPath: edgeCdPath });
    fs.writeFileSync(edgeCalls, '');
    const explicitRun = spawnSync(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--model', 'good-2', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: cleanAccelEnv(dir, {
        REVIEW_GATE_CONFIG: edgeCfg,
        REVIEW_GATE_AGY_BIN: edgeBin,
        REVIEW_GATE_COOLDOWN_FILE: edgeCdPath,
        REVIEW_GATE_TIMEOUT_MS: '15000',
        REVIEW_GATE_HEARTBEAT_MS: '0',
        CALL_LOG: edgeCalls
      })
    });
    assert.equal(explicitRun.status, 0, explicitRun.stderr);
    assert.deepEqual(fs.readFileSync(edgeCalls, 'utf8').trim().split(/\r?\n/), ['good-2']);

    // (c) shouldCooldown=false (missing binary ENOENT) stops immediately without trying model 2 or locking
    clearModelCooldown('antigravity', '*', { cooldownPath: edgeCdPath });
    fs.writeFileSync(edgeCfg, JSON.stringify({ enabled: true, models: ['bad-1', 'good-2'], cooldownMinutes: 30 }));
    const enoentRun = spawnSync(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: cleanAccelEnv(dir, {
        REVIEW_GATE_CONFIG: edgeCfg,
        REVIEW_GATE_AGY_BIN: path.join(dir, 'nonexistent-agy-binary-xyz'),
        REVIEW_GATE_COOLDOWN_FILE: edgeCdPath,
        REVIEW_GATE_TIMEOUT_MS: '15000',
        REVIEW_GATE_HEARTBEAT_MS: '0'
      })
    });
    assert.notEqual(enoentRun.status, 0);
    assert.doesNotMatch(enoentRun.stderr, /Falling back to/i);
    assert.deepEqual(readModelCooldowns('antigravity', { cooldownPath: edgeCdPath }), {});

    // (c2) non-429 failure (HTTP 503) falls back to model 2 WITHOUT locking model 1 across ALL 4 CLI runners
    for (const c of cases) {
      const nCalls = path.join(dir, `${c.name}-non429-calls.log`);
      const nCdPath = path.join(dir, `${c.name}-non429-cd.json`);
      const nCfgPath = path.join(dir, `${c.name}-non429-cfg.json`);
      const m1 = c.name === 'opencode' ? 'prov/flaky-503' : 'flaky-503';
      const m2 = c.name === 'opencode' ? 'prov/good-2' : 'good-2';
      fs.writeFileSync(nCfgPath, JSON.stringify({ enabled: true, models: [m1, m2], cooldownMinutes: 30 }));
      const nStub = path.join(dir, `${c.name}-non429-stub.mjs`);
      fs.writeFileSync(nStub, [
        'import fs from "node:fs";',
        'const args = process.argv.slice(2);',
        'const mIdx = args.indexOf("--model");',
        'const model = mIdx >= 0 ? args[mIdx + 1] : "inherit";',
        'fs.appendFileSync(process.env.CALL_LOG, `${model}\\n`);',
        `if (model === ${JSON.stringify(m1)}) { process.stderr.write("HTTP 503 Service Unavailable\\n"); process.exit(1); }`,
        c.okLine
      ].join('\n'));
      const nBin = makeShim(dir, `${c.name}-non429`, nStub);
      const non429Run = spawnSync(process.execPath, [c.hook, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
        encoding: 'utf8',
        timeout: 20_000,
        env: cleanAccelEnv(dir, {
          [c.cfgEnv]: nCfgPath,
          [c.binEnv]: nBin,
          REVIEW_GATE_COOLDOWN_FILE: nCdPath,
          REVIEW_GATE_TIMEOUT_MS: '15000',
          REVIEW_GATE_HEARTBEAT_MS: '0',
          CALL_LOG: nCalls,
          REVIEW_GATE_QUIET: '0'
        })
      });
      assert.equal(non429Run.status, 0, `${c.name} non429Run failed: ${non429Run.stderr}`);
      assert.deepEqual(fs.readFileSync(nCalls, 'utf8').trim().split(/\r?\n/), [m1, m2], `${c.name} must fall back on 503`);
      assert.match(non429Run.stderr, /Falling back to/i, `${c.name} should log fallback`);
      assert.doesNotMatch(non429Run.stderr, /locked for/i, `${c.name} non-429 failure must not log cooldown lock`);
      assert.deepEqual(readModelCooldowns(c.name, { cooldownPath: nCdPath }), {}, `${c.name} non-429 failure must NOT write cooldown`);
    }

    // (c3) plain-text stdout 429 (empty stderr) & structured JSON 429 error on Codex/OpenCode CLI lock cooldown
    const stdout429Stub = path.join(dir, 'stdout429-stub.mjs');
    fs.writeFileSync(stdout429Stub, [
      'const args = process.argv.slice(2);',
      'const mIdx = args.indexOf("--model");',
      'const model = mIdx >= 0 ? args[mIdx + 1] : "inherit";',
      'if (model === "plain-429") { process.stdout.write("HTTP 429 Too Many Requests\\n"); process.exit(1); }',
      'console.log(JSON.stringify({ event: "result", result: { response: "OK — no issues", status: "DONE" } }));'
    ].join('\n'));
    const stdout429Bin = makeShim(dir, 'agy-stdout429', stdout429Stub);
    const stdout429Cd = path.join(dir, 'stdout429-cd.json');
    fs.writeFileSync(edgeCfg, JSON.stringify({ enabled: true, models: ['plain-429', 'good-2'], cooldownMinutes: 30 }));
    const stdout429Run = spawnSync(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: cleanAccelEnv(dir, {
        REVIEW_GATE_CONFIG: edgeCfg,
        REVIEW_GATE_AGY_BIN: stdout429Bin,
        REVIEW_GATE_COOLDOWN_FILE: stdout429Cd,
        REVIEW_GATE_TIMEOUT_MS: '15000',
        REVIEW_GATE_HEARTBEAT_MS: '0'
      })
    });
    assert.equal(stdout429Run.status, 0, stdout429Run.stderr);
    assert.ok(readModelCooldowns('antigravity', { cooldownPath: stdout429Cd })['plain-429'], 'Plain-text stdout 429 must lock cooldown');

    const codexJson429Stub = path.join(dir, 'codex-json429-stub.mjs');
    fs.writeFileSync(codexJson429Stub, [
      'const args = process.argv.slice(2);',
      'const mIdx = args.indexOf("--model");',
      'const model = mIdx >= 0 ? args[mIdx + 1] : "inherit";',
      'if (model === "json-429") {',
      '  console.log(JSON.stringify({ error: { code: 429, message: "RESOURCE_EXHAUSTED" } }));',
      '  process.exit(1);',
      '}',
      'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "OK — no issues" } }));'
    ].join('\n'));
    const codexJson429Bin = makeShim(dir, 'codex-json429', codexJson429Stub);
    const codexJson429Cd = path.join(dir, 'codex-json429-cd.json');
    const codexJson429Cfg = path.join(dir, 'codex-json429-cfg.json');
    fs.writeFileSync(codexJson429Cfg, JSON.stringify({ enabled: true, models: ['json-429', 'good-2'], cooldownMinutes: 30 }));
    const codexJson429Run = spawnSync(process.execPath, [CODEX_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: cleanAccelEnv(dir, {
        REVIEW_GATE_CONFIG: codexJson429Cfg,
        REVIEW_GATE_CODEX_BIN: codexJson429Bin,
        REVIEW_GATE_COOLDOWN_FILE: codexJson429Cd,
        REVIEW_GATE_TIMEOUT_MS: '15000',
        REVIEW_GATE_HEARTBEAT_MS: '0'
      })
    });
    assert.equal(codexJson429Run.status, 0, codexJson429Run.stderr);
    assert.ok(readModelCooldowns('codex', { cooldownPath: codexJson429Cd })['json-429'], 'Codex structured JSON 429 error must lock cooldown');

    // Claude CLI empty errors: [] must not short-circuit result containing 429
    const claudeEmptyErrStub = path.join(dir, 'claude-empty-err-stub.mjs');
    fs.writeFileSync(claudeEmptyErrStub, [
      'const args = process.argv.slice(2);',
      'const mIdx = args.indexOf("--model");',
      'const model = mIdx >= 0 ? args[mIdx + 1] : "inherit";',
      'if (model === "claude-429") {',
      '  console.log(JSON.stringify({ type: "result", is_error: true, errors: [], result: "API Error: 429 Too Many Requests" }));',
      '  process.exit(1);',
      '}',
      'console.log(JSON.stringify({ type: "result", result: "OK — no issues" }));'
    ].join('\n'));
    const claudeEmptyErrBin = makeShim(dir, 'claude-empty-err', claudeEmptyErrStub);
    const claudeEmptyErrCd = path.join(dir, 'claude-empty-err-cd.json');
    const claudeEmptyErrCfg = path.join(dir, 'claude-empty-err-cfg.json');
    fs.writeFileSync(claudeEmptyErrCfg, JSON.stringify({ enabled: true, models: ['claude-429', 'good-2'], cooldownMinutes: 30 }));
    const claudeEmptyErrRun = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: cleanAccelEnv(dir, {
        REVIEW_GATE_CONFIG: claudeEmptyErrCfg,
        REVIEW_GATE_CLAUDE_BIN: claudeEmptyErrBin,
        REVIEW_GATE_COOLDOWN_FILE: claudeEmptyErrCd,
        REVIEW_GATE_TIMEOUT_MS: '15000',
        REVIEW_GATE_HEARTBEAT_MS: '0'
      })
    });
    assert.equal(claudeEmptyErrRun.status, 0, claudeEmptyErrRun.stderr);
    assert.ok(readModelCooldowns('claude', { cooldownPath: claudeEmptyErrCd })['claude-429'], 'Claude is_error with errors:[] and 429 in result must lock cooldown');

    // Antigravity numeric result.status: 429 without result.error must fail & lock cooldown
    const agyNumStatusStub = path.join(dir, 'agy-num-status-stub.mjs');
    fs.writeFileSync(agyNumStatusStub, [
      'const args = process.argv.slice(2);',
      'const mIdx = args.indexOf("--model");',
      'const model = mIdx >= 0 ? args[mIdx + 1] : "inherit";',
      'if (model === "agy-status-429") {',
      '  console.log(JSON.stringify({ event: "result", result: { status: 429, message: "retry in 429s" } }));',
      '  process.exit(1);',
      '}',
      'console.log(JSON.stringify({ event: "result", result: { response: "OK — no issues", status: "DONE" } }));'
    ].join('\n'));
    const agyNumStatusBin = makeShim(dir, 'agy-num-status', agyNumStatusStub);
    const agyNumStatusCd = path.join(dir, 'agy-num-status-cd.json');
    const agyNumStatusCfg = path.join(dir, 'agy-num-status-cfg.json');
    fs.writeFileSync(agyNumStatusCfg, JSON.stringify({ enabled: true, models: ['agy-status-429', 'good-2'], cooldownMinutes: 30 }));
    const agyNumStatusRun = spawnSync(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: cleanAccelEnv(dir, {
        REVIEW_GATE_CONFIG: agyNumStatusCfg,
        REVIEW_GATE_AGY_BIN: agyNumStatusBin,
        REVIEW_GATE_COOLDOWN_FILE: agyNumStatusCd,
        REVIEW_GATE_TIMEOUT_MS: '15000',
        REVIEW_GATE_HEARTBEAT_MS: '0'
      })
    });
    assert.equal(agyNumStatusRun.status, 0, agyNumStatusRun.stderr);
    assert.ok(readModelCooldowns('antigravity', { cooldownPath: agyNumStatusCd })['agy-status-429'], 'Antigravity numeric result.status=429 must lock cooldown');

    // Antigravity error(429) followed by result(status: ERROR, response: "") must NOT overwrite 429
    const agyMultiFrameStub = path.join(dir, 'agy-multiframe-stub.mjs');
    fs.writeFileSync(agyMultiFrameStub, [
      'const args = process.argv.slice(2);',
      'const mIdx = args.indexOf("--model");',
      'const model = mIdx >= 0 ? args[mIdx + 1] : "inherit";',
      'if (model === "agy-mf-429") {',
      '  console.log(JSON.stringify({ event: "error", error: "HTTP 429 Too Many Requests" }));',
      '  console.log(JSON.stringify({ event: "result", result: { status: "ERROR", response: "" } }));',
      '  process.exit(1);',
      '}',
      'console.log(JSON.stringify({ event: "result", result: { response: "OK — no issues", status: "DONE" } }));'
    ].join('\n'));
    const agyMultiFrameBin = makeShim(dir, 'agy-mf', agyMultiFrameStub);
    const agyMultiFrameCd = path.join(dir, 'agy-mf-cd.json');
    const agyMultiFrameCfg = path.join(dir, 'agy-mf-cfg.json');
    fs.writeFileSync(agyMultiFrameCfg, JSON.stringify({ enabled: true, models: ['agy-mf-429', 'good-2'], cooldownMinutes: 30 }));
    const agyMultiFrameRun = spawnSync(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: cleanAccelEnv(dir, {
        REVIEW_GATE_CONFIG: agyMultiFrameCfg,
        REVIEW_GATE_AGY_BIN: agyMultiFrameBin,
        REVIEW_GATE_COOLDOWN_FILE: agyMultiFrameCd,
        REVIEW_GATE_TIMEOUT_MS: '15000',
        REVIEW_GATE_HEARTBEAT_MS: '0'
      })
    });
    assert.equal(agyMultiFrameRun.status, 0, agyMultiFrameRun.stderr);
    assert.ok(readModelCooldowns('antigravity', { cooldownPath: agyMultiFrameCd })['agy-mf-429'], 'Following result(ERROR) frame must not erase prior 429 error');

    // OpenCode CLI Bus event session.error with properties.error.data.statusCode=429 must lock cooldown
    const ocBusErrStub = path.join(dir, 'oc-bus-err-stub.mjs');
    fs.writeFileSync(ocBusErrStub, [
      'const args = process.argv.slice(2);',
      'const mIdx = args.indexOf("--model");',
      'const model = mIdx >= 0 ? args[mIdx + 1] : "inherit";',
      'if (model === "prov/bus-429") {',
      '  console.log(JSON.stringify({ type: "session.error", properties: { sessionID: "s1", error: { name: "APIError", data: { statusCode: 429, message: "Rate limit exceeded" } } } }));',
      '  process.exit(1);',
      '}',
      'console.log(JSON.stringify({ type: "text", sessionID: "s1", part: { text: "OK — no issues" } }));'
    ].join('\n'));
    const ocBusErrBin = makeShim(dir, 'oc-bus-err', ocBusErrStub);
    const ocBusErrCd = path.join(dir, 'oc-bus-err-cd.json');
    const ocBusErrCfg = path.join(dir, 'oc-bus-err-cfg.json');
    fs.writeFileSync(ocBusErrCfg, JSON.stringify({ enabled: true, models: ['prov/bus-429', 'prov/good-2'], cooldownMinutes: 30 }));
    const ocBusErrRun = spawnSync(process.execPath, [OPENCODE_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: cleanAccelEnv(dir, {
        OPENCODE_REVIEW_GATE_CONFIG: ocBusErrCfg,
        REVIEW_GATE_OPENCODE_BIN: ocBusErrBin,
        REVIEW_GATE_COOLDOWN_FILE: ocBusErrCd,
        REVIEW_GATE_TIMEOUT_MS: '15000',
        REVIEW_GATE_HEARTBEAT_MS: '0'
      })
    });
    assert.equal(ocBusErrRun.status, 0, ocBusErrRun.stderr);
    assert.ok(readModelCooldowns('opencode', { cooldownPath: ocBusErrCd })['prov/bus-429'], 'OpenCode session.error Bus event with statusCode=429 must lock cooldown');

    // OpenCode CLI standard type:"error" with huge nested statusCode=429 must lock cooldown
    const ocTypeErrStub = path.join(dir, 'oc-type-err-stub.mjs');
    fs.writeFileSync(ocTypeErrStub, [
      'const args = process.argv.slice(2);',
      'const mIdx = args.indexOf("--model");',
      'const model = mIdx >= 0 ? args[mIdx + 1] : "inherit";',
      'if (model === "prov/type-429") {',
      '  console.log(JSON.stringify({ type: "error", error: { name: "APIError", data: { message: "X".repeat(5000), statusCode: 429 } } }));',
      '  process.exit(1);',
      '}',
      'console.log(JSON.stringify({ type: "text", sessionID: "s1", part: { text: "OK — no issues" } }));'
    ].join('\n'));
    const ocTypeErrBin = makeShim(dir, 'oc-type-err', ocTypeErrStub);
    const ocTypeErrCd = path.join(dir, 'oc-type-err-cd.json');
    const ocTypeErrCfg = path.join(dir, 'oc-type-err-cfg.json');
    fs.writeFileSync(ocTypeErrCfg, JSON.stringify({ enabled: true, models: ['prov/type-429', 'prov/good-2'], cooldownMinutes: 30 }));
    const ocTypeErrRun = spawnSync(process.execPath, [OPENCODE_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: cleanAccelEnv(dir, {
        OPENCODE_REVIEW_GATE_CONFIG: ocTypeErrCfg,
        REVIEW_GATE_OPENCODE_BIN: ocTypeErrBin,
        REVIEW_GATE_COOLDOWN_FILE: ocTypeErrCd,
        REVIEW_GATE_TIMEOUT_MS: '15000',
        REVIEW_GATE_HEARTBEAT_MS: '0'
      })
    });
    assert.equal(ocTypeErrRun.status, 0, ocTypeErrRun.stderr);
    assert.ok(readModelCooldowns('opencode', { cooldownPath: ocTypeErrCd })['prov/type-429'], 'OpenCode type:"error" with huge nested statusCode=429 must lock cooldown');

    // (d) all exact models fail with tier fallback configured -> prints tier fallback hint
    fs.writeFileSync(edgeCfg, JSON.stringify({ enabled: true, models: ['bad-1', 'bad-2', 'inherit'], cooldownMinutes: 30 }));
    const tierHintRun = spawnSync(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: cleanAccelEnv(dir, {
        REVIEW_GATE_CONFIG: edgeCfg,
        REVIEW_GATE_AGY_BIN: edgeBin,
        REVIEW_GATE_COOLDOWN_FILE: edgeCdPath,
        REVIEW_GATE_TIMEOUT_MS: '15000',
        REVIEW_GATE_HEARTBEAT_MS: '0',
        CALL_LOG: edgeCalls
      })
    });
    assert.notEqual(tierHintRun.status, 0);
    assert.match(tierHintRun.stderr, /fallback tier "inherit"/i);

    // 5. OMP extension cooldown + user cancellation + fallback test
    const ompExtPath = path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate.ts');
    const ompCfgPath = path.join(dir, 'omp-cfg.json');
    const ompCdPath = path.join(dir, 'omp-cooldown.json');
    fs.writeFileSync(ompCfgPath, JSON.stringify({
      enabled: true,
      models: ['omp-m1', 'omp-m2'],
      cooldownMinutes: 30
    }));
    const ompProbeScript = path.join(dir, 'omp-probe.mjs');
    fs.writeFileSync(ompProbeScript, [
      `import { pathToFileURL } from 'node:url';`,
      `const { default: register } = await import(pathToFileURL(${JSON.stringify(ompExtPath)}).href);`,
      `const handlers = {};`,
      `const messages = [];`,
      `register({`,
      `  on: (ev, fn) => { handlers[ev] = fn; },`,
      `  sendUserMessage: (msg) => { messages.push(msg); }`,
      `});`,
      `// Cycle 1: non-429 (HTTP 503) on omp-m1 must fall back to omp-m2 in-batch WITHOUT locking omp-m1`,
      `handlers.tool_call({ toolName: 'edit', input: { path: 'a.js' } });`,
      `handlers.agent_end({});`,
      `handlers.tool_call({ toolName: 'task', toolCallId: 'c1', input: { agent: 'advisor-readonly', model: 'omp-m2' } });`,
      `handlers.tool_result({ toolName: 'task', toolCallId: 'c1', status: 'cancelled', error: 'HTTP 429 Too Many Requests' });`,
      `handlers.tool_call({ toolName: 'task', toolCallId: 'c1b', input: { agent: 'advisor-readonly', model: 'omp-m1' } });`,
      `handlers.tool_result({ toolName: 'task', toolCallId: 'c1b', isError: true, error: 'HTTP 503 Service Unavailable' });`,
      `handlers.agent_end({});`,
      `// Complete cycle 1 on omp-m2`,
      `handlers.tool_call({ toolName: 'task', toolCallId: 'c1c', input: { agent: 'advisor-readonly', model: 'omp-m2' } });`,
      `handlers.tool_result({ toolName: 'task', toolCallId: 'c1c', status: 'completed', output: 'OK — no issues' });`,
      `// Cycle 2: fresh edit picks omp-m1 again (not locked!), then structured 429 error locks omp-m1 and re-arms blockedOnce`,
      `handlers.tool_call({ toolName: 'edit', input: { path: 'b.js' } });`,
      `handlers.agent_end({});`,
      `handlers.tool_call({ toolName: 'task', toolCallId: 'c2', input: { agent: 'advisor-readonly', model: 'omp-m1' } });`,
      `handlers.tool_result({ toolName: 'task', toolCallId: 'c2', isError: true, error: { statusCode: 429, message: 'Rate limit exceeded' } });`,
      `handlers.agent_end({});`,
      `console.log(JSON.stringify({ messages }));`
    ].join('\n'));
    const ompProbe = spawnSync(process.execPath, [ompProbeScript], {
      encoding: 'utf8',
      timeout: 20_000,
      env: cleanAccelEnv(dir, {
        OMP_REVIEW_GATE_CONFIG: ompCfgPath,
        REVIEW_GATE_COOLDOWN_FILE: ompCdPath
      })
    });
    assert.equal(ompProbe.status, 0, ompProbe.stderr);
    const ompOut = JSON.parse(ompProbe.stdout);
    assert.equal(ompOut.messages.length, 4, 'OMP must emit 2 followUps per cycle (503 fallback + 429 fallback)');
    assert.match(ompOut.messages[0], /model `omp-m1`/, 'OMP cycle 1 first agent_end must pick omp-m1');
    assert.match(ompOut.messages[1], /model `omp-m2`/, 'OMP cycle 1 must fall back to omp-m2 after 503 on omp-m1');
    assert.match(ompOut.messages[2], /model `omp-m1`/, 'OMP cycle 2 must pick omp-m1 again because 503 did NOT lock cooldown');
    assert.match(ompOut.messages[3], /model `omp-m2`/, 'OMP cycle 2 must re-arm and fall back to omp-m2 after structured 429');
    const ompCd = readModelCooldowns('omp', { cooldownPath: ompCdPath });
    assert.ok(ompCd['omp-m1'], 'OMP must lock 429-failed model omp-m1');
    assert.equal(ompCd['omp-m1'].reason, 'quota');
    assert.equal(ompCd['omp-m2'], undefined, 'Cancelled task on omp-m2 must not lock omp-m2');

    // 6. Producer-side sessionId recording (--session & generic transcript rejection)
    const prodTmp = path.join(dir, 'prod-tmp');
    fs.mkdirSync(prodTmp, { recursive: true });
    const realRepo = fs.realpathSync(repo);
    const repoKey = crypto.createHash('sha1').update(process.platform === 'win32' ? realRepo.toLowerCase() : realRepo).digest('hex').slice(0, 12);
    const agyProdCfg = path.join(dir, 'agy-prod-cfg.json');
    fs.writeFileSync(agyProdCfg, JSON.stringify({ enabled: true, models: ['good-2'], cooldownMinutes: 30 }));
    const agySessRun = spawnSync(
      process.execPath,
      [AGY_HOOK, '--run', '--no-cache', '--session', 'conv-prod-123', '--cwd', repo, '--files', 'app.js'],
      {
        encoding: 'utf8',
        timeout: 20_000,
        env: cleanAccelEnv(dir, {
          REVIEW_GATE_CONFIG: agyProdCfg,
          REVIEW_GATE_AGY_BIN: edgeBin,
          REVIEW_GATE_COOLDOWN_FILE: edgeCdPath,
          REVIEW_GATE_TIMEOUT_MS: '15000',
          REVIEW_GATE_HEARTBEAT_MS: '0',
          CALL_LOG: edgeCalls,
          TMPDIR: prodTmp,
          TEMP: prodTmp,
          TMP: prodTmp
        })
      }
    );
    assert.equal(agySessRun.status, 0, agySessRun.stderr);
    const agyLiveData = JSON.parse(fs.readFileSync(path.join(prodTmp, `agy-review-gate-live-${repoKey}.json`), 'utf8'));
    const agyLiveEntry = Object.values(agyLiveData.runs || {})[0];
    assert.equal(agyLiveEntry?.sessionId, 'conv-prod-123', 'Antigravity --session must persist sessionId in live file');

    // Antigravity --report with empty conversationId must NOT leak session-scoped pending report
    const agyReportEmpty = spawnSync(process.execPath, [AGY_HOOK, '--report'], {
      encoding: 'utf8',
      timeout: 20_000,
      input: JSON.stringify({ cwd: repo }),
      env: cleanAccelEnv(dir, { TMPDIR: prodTmp, TEMP: prodTmp, TMP: prodTmp })
    });
    assert.equal(agyReportEmpty.status, 0, agyReportEmpty.stderr);
    assert.equal(agyReportEmpty.stdout.trim(), '{}', 'Antigravity --report without conversationId must not consume session-scoped report');

    // Claude producer: generic .claude/projects/proj-a/transcript.jsonl must NOT become sessionId "transcript"
    const claudeStub = path.join(dir, 'claude-prod-stub.mjs');
    fs.writeFileSync(claudeStub, 'console.log(JSON.stringify({ type: "result", result: "OK — no issues" }));\n');
    const claudeProdBin = makeShim(dir, 'claude-prod', claudeStub);
    const claudeProdCfg = path.join(dir, 'claude-prod-cfg.json');
    fs.writeFileSync(claudeProdCfg, JSON.stringify({ enabled: true, models: ['inherit'], cooldownMinutes: 30 }));
    const claudeProjDir = path.join(dir, '.claude', 'projects', 'proj-a');
    fs.mkdirSync(claudeProjDir, { recursive: true });
    const genericTranscript = path.join(claudeProjDir, 'transcript.jsonl');
    const validClaudeTranscript = path.join(claudeProjDir, 'sess-valid-1.jsonl');
    fs.writeFileSync(genericTranscript, '');
    fs.writeFileSync(validClaudeTranscript, '');
    const prodEnv = (extra) => cleanAccelEnv(dir, {
      REVIEW_GATE_COOLDOWN_FILE: edgeCdPath,
      REVIEW_GATE_TIMEOUT_MS: '15000',
      REVIEW_GATE_HEARTBEAT_MS: '0',
      TMPDIR: prodTmp,
      TEMP: prodTmp,
      TMP: prodTmp,
      ...extra
    });
    const claudeGenericRun = spawnSync(
      process.execPath,
      [CLAUDE_HOOK, '--run', '--no-cache', '--transcript', genericTranscript, '--cwd', repo, '--files', 'app.js'],
      { encoding: 'utf8', timeout: 20_000, env: prodEnv({ REVIEW_GATE_CONFIG: claudeProdCfg, REVIEW_GATE_CLAUDE_BIN: claudeProdBin }) }
    );
    assert.equal(claudeGenericRun.status, 0, claudeGenericRun.stderr);
    const claudeLiveData = JSON.parse(fs.readFileSync(path.join(prodTmp, `claude-review-gate-live-${repoKey}.json`), 'utf8'));
    const claudeLiveEntry = Object.values(claudeLiveData.runs || {})[0];
    assert.equal(claudeLiveEntry?.sessionId, '', 'Generic .claude/projects/<p>/transcript.jsonl must NOT be treated as sessionId');

    // Claude positive transcript + --session flag
    const claudeValidRun = spawnSync(
      process.execPath,
      [CLAUDE_HOOK, '--run', '--no-cache', '--transcript', validClaudeTranscript, '--cwd', repo, '--files', 'app.js'],
      { encoding: 'utf8', timeout: 20_000, env: prodEnv({ REVIEW_GATE_CONFIG: claudeProdCfg, REVIEW_GATE_CLAUDE_BIN: claudeProdBin }) }
    );
    assert.equal(claudeValidRun.status, 0, claudeValidRun.stderr);
    const claudeValidLive = JSON.parse(fs.readFileSync(path.join(prodTmp, `claude-review-gate-live-${repoKey}.json`), 'utf8'));
    assert.ok(Object.values(claudeValidLive.runs || {}).some((r) => r?.sessionId === 'sess-valid-1'), 'Claude .claude/projects/<p>/<sid>.jsonl must derive sessionId');

    const claudeSessRun = spawnSync(
      process.execPath,
      [CLAUDE_HOOK, '--run', '--no-cache', '--session', 'claude-sess-42', '--cwd', repo, '--files', 'app.js'],
      { encoding: 'utf8', timeout: 20_000, env: prodEnv({ REVIEW_GATE_CONFIG: claudeProdCfg, REVIEW_GATE_CLAUDE_BIN: claudeProdBin }) }
    );
    assert.equal(claudeSessRun.status, 0, claudeSessRun.stderr);
    const sidHash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 12);
    const claudeReportData = JSON.parse(fs.readFileSync(path.join(prodTmp, `claude-review-gate-report-${repoKey}-${sidHash('claude-sess-42')}.json`), 'utf8'));
    assert.ok((claudeReportData.reports || []).some((r) => r?.sessionId === 'claude-sess-42'), 'Claude --session must persist sessionId in pending report');

    // Codex producer: --session, rollout trailing-UUID vs generic transcript, and --post-tool isolation
    const codexStub = path.join(dir, 'codex-prod-stub.mjs');
    fs.writeFileSync(codexStub, 'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "OK — no issues" } }));\n');
    const codexProdBin = makeShim(dir, 'codex-prod', codexStub);
    const codexProdCfg = path.join(dir, 'codex-prod-cfg.json');
    fs.writeFileSync(codexProdCfg, JSON.stringify({ enabled: true, models: ['inherit'], cooldownMinutes: 30 }));
    const codexUuid = '11111111-2222-3333-4444-555555555555';
    const codexRollout = path.join(dir, `rollout-2026-12-01-${codexUuid}.jsonl`);
    fs.writeFileSync(codexRollout, '');
    const codexRolloutRun = spawnSync(
      process.execPath,
      [CODEX_HOOK, '--run', '--no-cache', '--transcript', codexRollout, '--cwd', repo, '--files', 'app.js'],
      { encoding: 'utf8', timeout: 20_000, env: prodEnv({ REVIEW_GATE_CONFIG: codexProdCfg, REVIEW_GATE_CODEX_BIN: codexProdBin }) }
    );
    assert.equal(codexRolloutRun.status, 0, codexRolloutRun.stderr);
    const codexSessRun = spawnSync(
      process.execPath,
      [CODEX_HOOK, '--run', '--no-cache', '--session', 'codex-sess-99', '--cwd', repo, '--files', 'app.js'],
      { encoding: 'utf8', timeout: 20_000, env: prodEnv({ REVIEW_GATE_CONFIG: codexProdCfg, REVIEW_GATE_CODEX_BIN: codexProdBin }) }
    );
    assert.equal(codexSessRun.status, 0, codexSessRun.stderr);
    const codexRolloutData = JSON.parse(fs.readFileSync(path.join(prodTmp, `codex-review-gate-report-${repoKey}-${sidHash(codexUuid)}.json`), 'utf8'));
    const codexSessData = JSON.parse(fs.readFileSync(path.join(prodTmp, `codex-review-gate-report-${repoKey}-${sidHash('codex-sess-99')}.json`), 'utf8'));
    assert.ok((codexRolloutData.reports || []).some((r) => r?.sessionId === codexUuid), 'Codex rollout transcript must derive trailing UUID');
    assert.ok((codexSessData.reports || []).some((r) => r?.sessionId === 'codex-sess-99'), 'Codex --session must persist sessionId');
    // Unidentified Codex --post-tool (empty session_id, empty output) must NOT consume session-scoped reports
    const codexPostEmpty = spawnSync(process.execPath, [CODEX_HOOK, '--post-tool'], {
      encoding: 'utf8',
      timeout: 20_000,
      input: JSON.stringify({ cwd: repo, tool_name: 'Bash', tool_input: { command: `node "${CODEX_HOOK}" --run` }, tool_response: '' }),
      env: prodEnv({ REVIEW_GATE_CONFIG: codexProdCfg })
    });
    assert.equal(codexPostEmpty.status, 0, codexPostEmpty.stderr);
    assert.equal(codexPostEmpty.stdout.trim(), '{}', 'Unidentified Codex --post-tool must not consume session-scoped report');
  } finally {
    trashTempDir(dir);
  }
});

test('Parallel review-gate config (auto/shard/perspective), sub-dir/file sharding, and CLI execution', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-parallel-'));
  const savedEnv = {
    REVIEW_GATE_SHARD: process.env.REVIEW_GATE_SHARD,
    REVIEW_GATE_NO_SHARD: process.env.REVIEW_GATE_NO_SHARD,
    REVIEW_GATE_PARALLEL: process.env.REVIEW_GATE_PARALLEL,
    REVIEW_GATE_PARALLEL_MODE: process.env.REVIEW_GATE_PARALLEL_MODE,
    REVIEW_GATE_MAX_WORKERS: process.env.REVIEW_GATE_MAX_WORKERS,
    REVIEW_GATE_SHARD_MIN_FILES: process.env.REVIEW_GATE_SHARD_MIN_FILES,
    REVIEW_GATE_SHARD_MIN_BYTES: process.env.REVIEW_GATE_SHARD_MIN_BYTES,
    REVIEW_GATE_PARALLEL_SYNTHESIS: process.env.REVIEW_GATE_PARALLEL_SYNTHESIS,
    REVIEW_GATE_SKIP: process.env.REVIEW_GATE_SKIP,
    REVIEW_GATE_READONLY: process.env.REVIEW_GATE_READONLY,
    REVIEW_GATE_COOLDOWN_FILE: process.env.REVIEW_GATE_COOLDOWN_FILE,
    REVIEW_GATE_PACKET_DIR: process.env.REVIEW_GATE_PACKET_DIR
  };
  for (const k of Object.keys(savedEnv)) delete process.env[k];
  try {
    // 1. Default config enables parallel in auto mode
    const defCfg = normalizeReviewGateConfig({});
    assert.deepEqual(defCfg.parallel, DEFAULT_PARALLEL_CONFIG);
    assert.equal(defCfg.parallel.enabled, true);
    assert.equal(defCfg.parallel.mode, 'auto');
    assert.equal(defCfg.parallel.maxWorkers, 3);
    assert.equal(defCfg.parallel.minFiles, 3);
    assert.equal(defCfg.parallel.minBytes, 25_000);
    assert.equal(defCfg.parallel.synthesis, true);

    // 2. Normalization clamps invalid values and supports parallel: false
    assert.equal(normalizeParallelConfig(false).enabled, false);
    const clamped = normalizeParallelConfig({
      enabled: true,
      mode: 'INVALID',
      maxWorkers: 99,
      minFiles: 1,
      minBytes: 10,
      synthesis: false
    });
    assert.equal(clamped.mode, 'auto');
    assert.equal(clamped.maxWorkers, 5);
    assert.equal(clamped.minFiles, 3);
    assert.equal(clamped.minBytes, 25_000);
    assert.equal(clamped.synthesis, false);

    // 3. Auto mode: small diff stays single pass
    const smallPlan = planReviewShards({ changedFiles: ['src/a.js', 'src/b.js'], diffLength: 5000 });
    assert.equal(smallPlan.enabled, false);
    assert.equal(smallPlan.strategy, 'single');

    // 4. Auto mode: 3+ files in the SAME top-level directory still shard via sub-dir or per-file bucketing
    const sameTopSubDir = planReviewShards({
      changedFiles: ['src/auth/login.js', 'src/auth/token.js', 'src/billing/invoice.js'],
      diffLength: 2000
    });
    assert.equal(sameTopSubDir.enabled, true);
    assert.equal(sameTopSubDir.strategy, 'shard');
    assert.equal(sameTopSubDir.shards.length, 2);

    const sameFlatDir = planReviewShards({
      changedFiles: ['src/a.js', 'src/b.js', 'src/c.js'],
      diffLength: 2000
    });
    assert.equal(sameFlatDir.enabled, true);
    assert.equal(sameFlatDir.strategy, 'shard');
    assert.equal(sameFlatDir.shards.length, 3);
    assert.deepEqual(
      sameFlatDir.shards.flatMap((s) => s.files).sort(),
      ['src/a.js', 'src/b.js', 'src/c.js']
    );

    // 4b. Regression: duplicate basenames under the same 2-level prefix must NEVER be dropped or overwritten
    const dupBasenameFiles = [
      'templates/hooks/antigravity/review-gate.mjs',
      'templates/hooks/claude/review-gate.mjs',
      'templates/hooks/codex/review-gate.mjs',
      'templates/hooks/opencode/review-gate-run.mjs'
    ];
    const dupBasenamePlan = planReviewShards({
      changedFiles: dupBasenameFiles,
      diffLength: 4000
    });
    assert.equal(dupBasenamePlan.enabled, true);
    assert.equal(dupBasenamePlan.strategy, 'shard');
    assert.deepEqual(
      dupBasenamePlan.shards.flatMap((s) => s.files).sort(),
      [...dupBasenameFiles].sort(),
      'Every duplicate-basename file must be preserved across shards'
    );

    // 4c. Balanced multi-level sharding: 7 files under templates/hooks/* + 1 test file uses all 3 workers instead of lumping 7 into 1 shard
    const skewedFiles = [
      'templates/hooks/common/review-gate-accel.mjs',
      'templates/hooks/antigravity/review-gate.mjs',
      'templates/hooks/claude/review-gate.mjs',
      'templates/hooks/codex/review-gate.mjs',
      'templates/hooks/opencode/review-gate-run.mjs',
      'templates/hooks/opencode/review-gate.js',
      'templates/hooks/omp/review-gate.ts',
      'tests/review-gate-accel.test.mjs'
    ];
    const balancedPlan = planReviewShards({
      changedFiles: skewedFiles,
      diffLength: 10_000,
      fileWeights: Object.fromEntries(skewedFiles.map((f, i) => [f, (i + 1) * 1000]))
    });
    assert.equal(balancedPlan.enabled, true);
    assert.equal(balancedPlan.strategy, 'shard');
    assert.equal(balancedPlan.shards.length, 3, 'Must refine large top-level dir to utilize all 3 workers');
    assert.deepEqual(balancedPlan.shards.flatMap((s) => s.files).sort(), [...skewedFiles].sort());

    // 4d. Skewed 3-top-dir PR (templates/hooks/* + tests/* + docs/*): heaviest top-dir must be split instead of lumping all 7 files into 1 shard
    const skewed3TopFiles = [...skewedFiles, 'docs/review-gate.md'];
    const skewed3Plan = planReviewShards({
      changedFiles: skewed3TopFiles,
      diffLength: 20_000,
      fileWeights: Object.fromEntries(skewed3TopFiles.map((f) => [f, f.startsWith('templates/') ? 10_000 : 1_000]))
    });
    assert.equal(skewed3Plan.enabled, true);
    assert.equal(skewed3Plan.shards.length, 3);
    assert.ok(skewed3Plan.shards.every((s) => s.files.length <= 5), `Templates must not all lump into 1 shard: ${JSON.stringify(skewed3Plan.shards)}`);
    assert.deepEqual(skewed3Plan.shards.flatMap((s) => s.files).sort(), [...skewed3TopFiles].sort());

    // 5. Auto mode: single large file switches to perspective splitting
    const singleBig = planReviewShards({ changedFiles: ['core/engine.mjs'], diffLength: 30_000 });
    assert.equal(singleBig.enabled, true);
    assert.equal(singleBig.strategy, 'perspective');
    assert.equal(singleBig.shards.length, 2);
    assert.ok(singleBig.shards.every((s) => typeof s.focus === 'string' && s.focus.length > 20));

    const singleHuge = planReviewShards({ changedFiles: ['core/engine.mjs'], diffLength: 60_000 });
    assert.equal(singleHuge.enabled, true);
    assert.equal(singleHuge.strategy, 'perspective');
    assert.equal(singleHuge.shards.length, 3);

    // 5b. Explicit mode: 'shard' keeps single large file as single; mode: 'perspective' splits small multi-file set
    const shardOnlyBig = planReviewShards({
      changedFiles: ['core/engine.mjs'],
      diffLength: 60_000,
      parallelConfig: { enabled: true, mode: 'shard', maxWorkers: 3, minFiles: 3, minBytes: 25_000, synthesis: true }
    });
    assert.equal(shardOnlyBig.enabled, false);
    assert.equal(shardOnlyBig.strategy, 'single');

    const perspExplicit = planReviewShards({
      changedFiles: ['src/a.js', 'src/b.js', 'src/c.js'],
      diffLength: 2000,
      parallelConfig: { enabled: true, mode: 'perspective', maxWorkers: 4, minFiles: 3, minBytes: 25_000, synthesis: false }
    });
    assert.equal(perspExplicit.enabled, true);
    assert.equal(perspExplicit.strategy, 'perspective');
    assert.equal(perspExplicit.shards.length, 3);
    assert.equal(perspExplicit.synthesis, false);

    // 6. Explicit parallel.enabled = false disables sharding & perspective, but REVIEW_GATE_PARALLEL=1 overrides it
    const disabledPlan = planReviewShards({
      changedFiles: ['a/1.js', 'b/2.js', 'c/3.js', 'd/4.js'],
      diffLength: 100_000,
      parallelConfig: { enabled: false }
    });
    assert.equal(disabledPlan.enabled, false);
    assert.equal(disabledPlan.strategy, 'single');

    process.env.REVIEW_GATE_PARALLEL = '1';
    process.env.REVIEW_GATE_PARALLEL_MODE = 'perspective';
    process.env.REVIEW_GATE_MAX_WORKERS = '2';
    process.env.REVIEW_GATE_PARALLEL_SYNTHESIS = '0';
    try {
      const envOverridePlan = planReviewShards({
        changedFiles: ['a/1.js', 'b/2.js', 'c/3.js'],
        diffLength: 2000,
        parallelConfig: { enabled: false, mode: 'shard', maxWorkers: 4, synthesis: true }
      });
      assert.equal(envOverridePlan.enabled, true);
      assert.equal(envOverridePlan.strategy, 'perspective');
      assert.equal(envOverridePlan.shards.length, 2);
      assert.equal(envOverridePlan.synthesis, false);
    } finally {
      delete process.env.REVIEW_GATE_PARALLEL;
      delete process.env.REVIEW_GATE_PARALLEL_MODE;
      delete process.env.REVIEW_GATE_MAX_WORKERS;
      delete process.env.REVIEW_GATE_PARALLEL_SYNTHESIS;
    }

    // 7. Synthesis prompt adapts wording for perspective strategy
    const perspSynth = buildSynthesisPrompt({
      allChangedFiles: ['core/engine.mjs'],
      shardReports: [
        { id: 'perspective-1', label: 'Correctness & Spec', files: ['core/engine.mjs'], text: 'OK — no issues' },
        { id: 'perspective-2', label: 'Security & Integration', files: ['core/engine.mjs'], text: 'OK — no issues' }
      ],
      strategy: 'perspective'
    });
    assert.match(perspSynth, /specialized review perspectives/i);

    // 8. End-to-end CLI dry-run + execution with parallel auto / disabled on Antigravity & Claude
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'b.js'), 'export const b = 2;\n');
    fs.writeFileSync(path.join(repo, 'src', 'c.js'), 'export const c = 3;\n');
    fs.writeFileSync(path.join(repo, 'src', 'big.js'), `export const big = "${'x'.repeat(30_000)}";\n`);

    const agyAutoCfg = path.join(dir, 'agy-auto.json');
    fs.writeFileSync(agyAutoCfg, JSON.stringify({
      enabled: true,
      models: ['gemini-4-neon-high'],
      cooldownMinutes: 30,
      parallel: { enabled: true, mode: 'auto', maxWorkers: 3, minFiles: 3, minBytes: 25_000, synthesis: true }
    }));
    const agyDryShard = spawnSync(
      process.execPath,
      [AGY_HOOK, '--run', '--dry-run', '--cwd', repo, '--files', 'src/a.js', 'src/b.js', 'src/c.js'],
      { encoding: 'utf8', env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyAutoCfg }) }
    );
    assert.equal(agyDryShard.status, 0, agyDryShard.stderr);
    const agyDryShardJson = JSON.parse(agyDryShard.stdout);
    assert.equal(agyDryShardJson.parallel.mode, 'auto');
    assert.equal(agyDryShardJson.accel.sharded, true);
    assert.equal(agyDryShardJson.accel.strategy, 'shard');
    assert.equal(agyDryShardJson.accel.shardCount, 3);
    assert.equal(agyDryShardJson.accel.synthesis, true);

    const agyDryPersp = spawnSync(
      process.execPath,
      [AGY_HOOK, '--run', '--dry-run', '--cwd', repo, '--files', 'src/big.js'],
      { encoding: 'utf8', env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyAutoCfg }) }
    );
    assert.equal(agyDryPersp.status, 0, agyDryPersp.stderr);
    const agyDryPerspJson = JSON.parse(agyDryPersp.stdout);
    assert.equal(agyDryPerspJson.accel.sharded, true);
    assert.equal(agyDryPerspJson.accel.strategy, 'perspective');
    assert.equal(agyDryPerspJson.accel.shardCount, 2);

    const agyOffCfg = path.join(dir, 'agy-off.json');
    fs.writeFileSync(agyOffCfg, JSON.stringify({
      enabled: true,
      models: ['gemini-4-neon-high'],
      cooldownMinutes: 30,
      parallel: { enabled: false, mode: 'auto', maxWorkers: 3, minFiles: 3, minBytes: 25_000, synthesis: true }
    }));
    const agyDryOff = spawnSync(
      process.execPath,
      [AGY_HOOK, '--run', '--dry-run', '--cwd', repo, '--files', 'src/a.js', 'src/b.js', 'src/c.js'],
      { encoding: 'utf8', env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyOffCfg }) }
    );
    assert.equal(agyDryOff.status, 0, agyDryOff.stderr);
    const agyDryOffJson = JSON.parse(agyDryOff.stdout);
    assert.equal(agyDryOffJson.parallel.enabled, false);
    assert.equal(agyDryOffJson.accel.sharded, false);
    assert.equal(agyDryOffJson.accel.strategy, 'single');

    // End-to-end Claude perspective execution runs 2 distinct perspective workers + 1 synthesis = 3 calls
    const claudeCallsLog = path.join(dir, 'claude-persp-calls.jsonl');
    const claudePerspStub = path.join(dir, 'claude-persp-stub.mjs');
    fs.writeFileSync(claudePerspStub, [
      'import fs from "node:fs";',
      'const input = fs.readFileSync(0, "utf8");',
      'const m = input.match(/\\[Perspective (perspective-\\d+):/);',
      'fs.appendFileSync(process.env.CALLS_LOG, JSON.stringify({ perspectiveId: m ? m[1] : null, hasSynth: /Independent Reviewer \\(Cross-Cutting Synthesis Pass\\):/.test(input) }) + "\\n");',
      'console.log(JSON.stringify({ type: "result", result: "OK — no issues" }));'
    ].join('\n'));
    const claudePerspBin = makeShim(dir, 'claude-persp', claudePerspStub);
    const claudePerspCfg = path.join(dir, 'claude-persp.json');
    fs.writeFileSync(claudePerspCfg, JSON.stringify({
      enabled: true,
      models: ['inherit'],
      cooldownMinutes: 30,
      parallel: { enabled: true, mode: 'auto', maxWorkers: 3, minFiles: 3, minBytes: 25_000, synthesis: true }
    }));
    const claudePerspRun = spawnSync(
      process.execPath,
      [CLAUDE_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'src/big.js'],
      { encoding: 'utf8', timeout: 20_000, env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: claudePerspCfg, REVIEW_GATE_CLAUDE_BIN: claudePerspBin, CALLS_LOG: claudeCallsLog, REVIEW_GATE_QUIET: '0' }) }
    );
    assert.equal(claudePerspRun.status, 0, claudePerspRun.stderr);
    assert.equal(claudePerspRun.stdout.trim(), 'OK — no issues');
    assert.match(claudePerspRun.stderr, /Parallel review \(perspective, 2 workers, concurrency=2\)/, claudePerspRun.stderr);
    const calls = fs.readFileSync(claudeCallsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(calls.length, 3, 'Expected 2 perspective passes + 1 synthesis pass');
    const perspCalls = calls.filter((c) => c.perspectiveId && !c.hasSynth);
    const synthCalls = calls.filter((c) => !c.perspectiveId && c.hasSynth);
    assert.equal(perspCalls.length, 2);
    assert.deepEqual(perspCalls.map((c) => c.perspectiveId).sort(), ['perspective-1', 'perspective-2']);
    assert.equal(synthCalls.length, 1);

    // synthesis: false skips synthesis pass (only 2 perspective calls)
    fs.writeFileSync(claudeCallsLog, '');
    const claudeNoSynthRun = spawnSync(
      process.execPath,
      [CLAUDE_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'src/big.js'],
      { encoding: 'utf8', timeout: 20_000, env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: claudePerspCfg, REVIEW_GATE_CLAUDE_BIN: claudePerspBin, CALLS_LOG: claudeCallsLog, REVIEW_GATE_PARALLEL_SYNTHESIS: '0' }) }
    );
    assert.equal(claudeNoSynthRun.status, 0, claudeNoSynthRun.stderr);
    const noSynthCalls = fs.readFileSync(claudeCallsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(noSynthCalls.length, 2, 'synthesis=false must skip synthesis pass');
    assert.equal(noSynthCalls.filter((c) => c.hasSynth).length, 0);

    // REVIEW_GATE_NO_SHARD=1 disables planReviewShards() directly even without forceNoShard
    process.env.REVIEW_GATE_NO_SHARD = '1';
    try {
      const noShardEnvPlan = planReviewShards({ changedFiles: ['src/a.js', 'src/b.js', 'src/c.js'], diffLength: 50_000 });
      assert.equal(noShardEnvPlan.enabled, false);
      assert.equal(noShardEnvPlan.strategy, 'single');
    } finally {
      delete process.env.REVIEW_GATE_NO_SHARD;
    }

    // OpenCode --dry-run with missing config falls back to DEFAULT_PARALLEL_CONFIG
    const ocMissingCfg = path.join(dir, 'does-not-exist-opencode.json');
    const ocMissingDry = spawnSync(
      process.execPath,
      [OPENCODE_HOOK, '--run', '--dry-run', '--cwd', repo, '--files', 'src/a.js', 'src/b.js', 'src/c.js'],
      { encoding: 'utf8', env: cleanAccelEnv(dir, { OPENCODE_REVIEW_GATE_CONFIG: ocMissingCfg }) }
    );
    assert.equal(ocMissingDry.status, 0, ocMissingDry.stderr);
    const ocMissingJson = JSON.parse(ocMissingDry.stdout);
    assert.deepEqual(ocMissingJson.parallel, DEFAULT_PARALLEL_CONFIG);
    assert.equal(ocMissingJson.accel.sharded, true);
    assert.equal(ocMissingJson.accel.strategy, 'shard');

    // Reserved keyword "parallel" in review-gate.json models falls back cleanly to "inherit"
    const reservedCfg = path.join(dir, 'reserved-parallel-model.json');
    fs.writeFileSync(reservedCfg, JSON.stringify({ enabled: true, models: ['parallel'] }));
    const agyReserved = spawnSync(
      process.execPath,
      [AGY_HOOK, '--run', '--dry-run', '--cwd', repo, '--files', 'src/a.js'],
      { encoding: 'utf8', env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: reservedCfg }) }
    );
    assert.equal(agyReserved.status, 2, 'Antigravity must reject "parallel" and fall back to tier "inherit" (invalid for --run)');
    assert.match(agyReserved.stderr, /Invalid exact model for --run: "inherit"/);
    for (const [hookPath, envKey] of [
      [CLAUDE_HOOK, 'REVIEW_GATE_CONFIG'],
      [CODEX_HOOK, 'REVIEW_GATE_CONFIG'],
      [OPENCODE_HOOK, 'OPENCODE_REVIEW_GATE_CONFIG']
    ]) {
      const r = spawnSync(
        process.execPath,
        [hookPath, '--run', '--dry-run', '--cwd', repo, '--files', 'src/a.js'],
        { encoding: 'utf8', env: cleanAccelEnv(dir, { [envKey]: reservedCfg }) }
      );
      assert.equal(r.status, 0, r.stderr);
      const parsed = JSON.parse(r.stdout);
      assert.deepEqual(parsed.models, ['inherit'], `${path.basename(hookPath)} must reject reserved word "parallel" as model`);
    }

    // Stop-hook parallel hints: auto shard, perspective, and REVIEW_GATE_NO_SHARD=1 suppression (Antigravity + Codex)
    const agyTranscript = path.join(dir, 'agy-stop-parallel.jsonl');
    fs.writeFileSync(agyTranscript, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Edit 3 files' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'edit_file', arguments: { Path: path.join(repo, 'src', 'a.js') } },
          { name: 'edit_file', arguments: { Path: path.join(repo, 'src', 'b.js') } },
          { name: 'edit_file', arguments: { Path: path.join(repo, 'src', 'c.js') } }
        ]
      })
    ].join('\n'));
    const agyTierCfg = path.join(dir, 'agy-tier-parallel.json');
    fs.writeFileSync(agyTierCfg, JSON.stringify({ enabled: true, models: ['inherit'], parallel: { enabled: true, mode: 'auto', maxWorkers: 3, minFiles: 3 } }));
    const agyStopPayload = JSON.stringify({ terminationReason: 'NO_TOOL_CALL', transcript_path: agyTranscript, cwd: repo });
    const agyStopShard = spawnSync(process.execPath, [AGY_HOOK], {
      encoding: 'utf8',
      input: agyStopPayload,
      env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyTierCfg })
    });
    assert.equal(agyStopShard.status, 0, agyStopShard.stderr);
    assert.match(JSON.parse(agyStopShard.stdout).reason, /đồng thời 3 `invoke_subagent`/);

    const agyStopPersp = spawnSync(process.execPath, [AGY_HOOK], {
      encoding: 'utf8',
      input: agyStopPayload,
      env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyTierCfg, REVIEW_GATE_PARALLEL_MODE: 'perspective', REVIEW_GATE_MAX_WORKERS: '2' })
    });
    assert.equal(agyStopPersp.status, 0, agyStopPersp.stderr);
    assert.match(JSON.parse(agyStopPersp.stdout).reason, /chế độ song song perspective.*đồng thời 2 `invoke_subagent`/);

    const agyStopNoShard = spawnSync(process.execPath, [AGY_HOOK], {
      encoding: 'utf8',
      input: agyStopPayload,
      env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyTierCfg, REVIEW_GATE_NO_SHARD: '1' })
    });
    assert.equal(agyStopNoShard.status, 0, agyStopNoShard.stderr);
    assert.doesNotMatch(JSON.parse(agyStopNoShard.stdout).reason, /chế độ song song/);

    const codexTranscript = path.join(dir, 'codex-stop-parallel.jsonl');
    fs.writeFileSync(codexTranscript, [
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Edit 3 files' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/a.js\n*** Update File: src/b.js\n*** Update File: src/c.js\n*** End Patch' } })
    ].join('\n'));
    const codexStopRes = spawnSync(process.execPath, [CODEX_HOOK], {
      encoding: 'utf8',
      input: JSON.stringify({ transcript_path: codexTranscript, cwd: repo }),
      env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyTierCfg })
    });
    assert.equal(codexStopRes.status, 0, codexStopRes.stderr);
    assert.match(JSON.parse(codexStopRes.stdout).reason, /đồng thời 3 `spawn_agent`/);

    // 9. Fail-closed mergeShardResults: synthesis returning OK must NEVER drop worker findings
    const synthDropGuard = mergeShardResults(
      [
        { id: 'shard-1', label: 'core', failed: false, text: 'OK — no issues' },
        { id: 'shard-2', label: 'hooks', failed: false, text: '- [High] hooks/a.mjs:10 — null dereference' }
      ],
      { failed: false, text: 'OK — no issues', error: '' }
    );
    assert.equal(synthDropGuard.failed, false);
    assert.doesNotMatch(synthDropGuard.text, /^OK\s*(?:—|--|-)\s*no issues$/i);
    assert.match(synthDropGuard.text, /\[High\] hooks\/a\.mjs:10/);

    // 10. End-to-end Antigravity parallel execution (shard, perspective, worker failure fail-closed, synthesis=false, synthesis-OK preservation)
    const agyStubLog = path.join(dir, 'agy-e2e-calls.jsonl');
    const agyStub = path.join(dir, 'agy-e2e-stub.mjs');
    fs.writeFileSync(agyStub, [
      'import fs from "node:fs";',
      'const raw = fs.readFileSync(0, "utf8").trim();',
      'let prompt = raw;',
      'try { prompt = JSON.parse(raw)?.message?.content || raw; } catch {}',
      'const isSynth = /Independent Reviewer \\(Cross-Cutting Synthesis Pass\\):/.test(prompt);',
      'const mPersp = prompt.match(/\\[Perspective (perspective-\\d+):/);',
      'const mShard = prompt.match(/\\[Shard (shard-\\d+):/);',
      'const mode = process.env.STUB_MODE || "ok";',
      'fs.appendFileSync(process.env.AGY_LOG, JSON.stringify({ isSynth, persp: mPersp ? mPersp[1] : null, shard: mShard ? mShard[1] : null }) + "\\n");',
      'if (mode === "fail-shard-2" && mShard && mShard[1] === "shard-2") {',
      '  console.error("AGY_ERROR: simulated shard failure");',
      '  process.exit(1);',
      '}',
      'if (mode === "fail-synth" && isSynth) {',
      '  console.error("AGY_ERROR: simulated synthesis failure");',
      '  process.exit(1);',
      '}',
      'const mIdx = process.argv.indexOf("--model");',
      'const reqModel = mIdx >= 0 ? process.argv[mIdx + 1] : "";',
      'if (mode === "fallback-on-shard" && reqModel === "bad-model" && mShard && mShard[1] === "shard-2") {',
      '  console.error("AGY_ERROR: 429 quota exceeded");',
      '  process.exit(1);',
      '}',
      'let reply = "OK — no issues";',
      'if ((mode === "high-no-synth" || mode === "synth-drops-high") && !isSynth && mShard && mShard[1] === "shard-1") {',
      '  reply = "- [High] src/a.js:1 — concrete bug found in shard-1";',
      '}',
      'console.log(JSON.stringify({ event: "result", result: { response: reply, status: "DONE" } }));'
    ].join('\n'));
    const agyStubBin = makeShim(dir, 'agy-e2e-stub', agyStub);

    // 10a. Antigravity shard 3 files -> 3 shard + 1 synthesis = 4 calls
    fs.writeFileSync(agyStubLog, '');
    const agyShardRun = spawnSync(
      process.execPath,
      [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'src/a.js', 'src/b.js', 'src/c.js'],
      { encoding: 'utf8', timeout: 25_000, env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyAutoCfg, REVIEW_GATE_AGY_BIN: agyStubBin, AGY_LOG: agyStubLog, STUB_MODE: 'ok' }) }
    );
    assert.equal(agyShardRun.status, 0, agyShardRun.stderr);
    assert.equal(agyShardRun.stdout.trim(), 'OK — no issues');
    const agyShardCalls = fs.readFileSync(agyStubLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(agyShardCalls.length, 4, 'Expected 3 shard calls + 1 synthesis call');
    assert.equal(agyShardCalls.filter((c) => c.shard && !c.isSynth).length, 3);
    assert.equal(agyShardCalls.filter((c) => c.isSynth).length, 1);

    // 10b. Antigravity perspective -> 2 distinct perspective calls + 1 synthesis = 3 calls
    fs.writeFileSync(agyStubLog, '');
    const agyPerspRun = spawnSync(
      process.execPath,
      [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'src/big.js'],
      { encoding: 'utf8', timeout: 25_000, env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyAutoCfg, REVIEW_GATE_AGY_BIN: agyStubBin, AGY_LOG: agyStubLog, STUB_MODE: 'ok' }) }
    );
    assert.equal(agyPerspRun.status, 0, agyPerspRun.stderr);
    const agyPerspCalls = fs.readFileSync(agyStubLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(agyPerspCalls.length, 3);
    assert.deepEqual(agyPerspCalls.filter((c) => c.persp).map((c) => c.persp).sort(), ['perspective-1', 'perspective-2']);
    assert.equal(agyPerspCalls.filter((c) => c.isSynth).length, 1);

    // 10c. Antigravity 1 shard fails -> non-zero exit, stdout not OK, synthesis NOT called
    fs.writeFileSync(agyStubLog, '');
    const agyFailRun = spawnSync(
      process.execPath,
      [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'src/a.js', 'src/b.js', 'src/c.js'],
      { encoding: 'utf8', timeout: 25_000, env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyAutoCfg, REVIEW_GATE_AGY_BIN: agyStubBin, AGY_LOG: agyStubLog, STUB_MODE: 'fail-shard-2' }) }
    );
    assert.notEqual(agyFailRun.status, 0, 'Failed shard must fail closed with non-zero exit');
    assert.doesNotMatch(agyFailRun.stdout.trim(), /^OK\s*(?:—|--|-)\s*no issues$/i);
    const agyFailCalls = fs.readFileSync(agyStubLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(agyFailCalls.filter((c) => c.isSynth).length, 0, 'Synthesis must NOT run when a shard fails');

    // 10d. Antigravity synthesis=false preserves [High] worker finding
    fs.writeFileSync(agyStubLog, '');
    const agyHighNoSynth = spawnSync(
      process.execPath,
      [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'src/a.js', 'src/b.js', 'src/c.js'],
      { encoding: 'utf8', timeout: 25_000, env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyAutoCfg, REVIEW_GATE_AGY_BIN: agyStubBin, AGY_LOG: agyStubLog, STUB_MODE: 'high-no-synth', REVIEW_GATE_PARALLEL_SYNTHESIS: '0' }) }
    );
    assert.equal(agyHighNoSynth.status, 0, agyHighNoSynth.stderr);
    assert.match(agyHighNoSynth.stdout, /\[High\] src\/a\.js:1/);
    const agyHighNoSynthCalls = fs.readFileSync(agyStubLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(agyHighNoSynthCalls.filter((c) => c.isSynth).length, 0);

    // 10e. Antigravity synthesis returning OK while worker reports [High] preserves [High] finding
    fs.writeFileSync(agyStubLog, '');
    const agySynthDrops = spawnSync(
      process.execPath,
      [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'src/a.js', 'src/b.js', 'src/c.js'],
      { encoding: 'utf8', timeout: 25_000, env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyAutoCfg, REVIEW_GATE_AGY_BIN: agyStubBin, AGY_LOG: agyStubLog, STUB_MODE: 'synth-drops-high' }) }
    );
    assert.equal(agySynthDrops.status, 0, agySynthDrops.stderr);
    assert.match(agySynthDrops.stdout, /\[High\] src\/a\.js:1/);
    assert.doesNotMatch(agySynthDrops.stdout.trim(), /^OK\s*(?:—|--|-)\s*no issues$/i);

    // 11. Codex & OpenCode fail-closed E2E when 1 shard fails (non-zero exit, no synthesis)
    const codexFailLog = path.join(dir, 'codex-fail-calls.jsonl');
    const codexFailStub = path.join(dir, 'codex-fail-stub.mjs');
    fs.writeFileSync(codexFailStub, [
      'import fs from "node:fs";',
      'const prompt = fs.readFileSync(0, "utf8");',
      'const isSynth = /Independent Reviewer \\(Cross-Cutting Synthesis Pass\\):/.test(prompt);',
      'const mShard = prompt.match(/\\[Shard (shard-\\d+):/);',
      'fs.appendFileSync(process.env.CODEX_LOG, JSON.stringify({ isSynth, shard: mShard ? mShard[1] : null }) + "\\n");',
      'if (mShard && mShard[1] === "shard-2") { console.error("codex shard failure"); process.exit(1); }',
      'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "OK — no issues" } }));'
    ].join('\n'));
    const codexFailBin = makeShim(dir, 'codex-fail-stub', codexFailStub);
    const codexFailCfg = path.join(dir, 'codex-fail-cfg.json');
    fs.writeFileSync(codexFailCfg, JSON.stringify({ enabled: true, models: ['inherit'], parallel: { enabled: true, mode: 'auto', maxWorkers: 3, minFiles: 3 } }));
    const codexFailRun = spawnSync(
      process.execPath,
      [CODEX_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'src/a.js', 'src/b.js', 'src/c.js'],
      { encoding: 'utf8', timeout: 25_000, env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: codexFailCfg, REVIEW_GATE_CODEX_BIN: codexFailBin, CODEX_LOG: codexFailLog }) }
    );
    assert.notEqual(codexFailRun.status, 0, 'Codex failed shard must exit non-zero');
    assert.doesNotMatch(codexFailRun.stdout.trim(), /^OK\s*(?:—|--|-)\s*no issues$/i);
    const codexFailCalls = fs.readFileSync(codexFailLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(codexFailCalls.filter((c) => c.isSynth).length, 0);

    const ocFailLog = path.join(dir, 'oc-fail-calls.jsonl');
    const ocFailStub = path.join(dir, 'oc-fail-stub.mjs');
    fs.writeFileSync(ocFailStub, [
      'import fs from "node:fs";',
      'const prompt = fs.readFileSync(0, "utf8");',
      'const isSynth = /Independent Reviewer \\(Cross-Cutting Synthesis Pass\\):/.test(prompt);',
      'const mShard = prompt.match(/\\[Shard (shard-\\d+):/);',
      'fs.appendFileSync(process.env.OC_LOG, JSON.stringify({ isSynth, shard: mShard ? mShard[1] : null }) + "\\n");',
      'if (mShard && mShard[1] === "shard-2") { console.error("opencode shard failure"); process.exit(1); }',
      'console.log(JSON.stringify({ type: "text", sessionID: "oc-fail-1", part: { text: "OK — no issues" } }));'
    ].join('\n'));
    const ocFailBin = makeShim(dir, 'oc-fail-stub', ocFailStub);
    const ocFailRun = spawnSync(
      process.execPath,
      [OPENCODE_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'src/a.js', 'src/b.js', 'src/c.js'],
      { encoding: 'utf8', timeout: 25_000, env: cleanAccelEnv(dir, { OPENCODE_REVIEW_GATE_CONFIG: codexFailCfg, REVIEW_GATE_OPENCODE_BIN: ocFailBin, OC_LOG: ocFailLog }) }
    );
    assert.notEqual(ocFailRun.status, 0, 'OpenCode failed shard must exit non-zero');
    assert.doesNotMatch(ocFailRun.stdout.trim(), /^OK\s*(?:—|--|-)\s*no issues$/i);
    const ocFailCalls = fs.readFileSync(ocFailLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(ocFailCalls.filter((c) => c.isSynth).length, 0);

    // 12. buildShardScopeNote lists assigned shard files and sibling files to prevent false missing-spec findings
    const scopeNote = buildShardScopeNote(
      { id: 'shard-1', label: 'src', files: ['src/a.js'] },
      ['src/a.js', 'src/b.js', 'docs/guide.md']
    );
    assert.match(scopeNote, /\[Shard shard-1: src\]/);
    assert.match(scopeNote, /Assigned shard files \(1\): src\/a\.js/);
    assert.match(scopeNote, /Other changed files reviewed concurrently by sibling shards \(2\): src\/b\.js, docs\/guide\.md/);

    // 13. Antigravity synthesis fail-closed E2E: all 3 shards OK, synthesis fails -> non-zero exit, 3 shard + 1 synth calls logged
    fs.writeFileSync(agyStubLog, '');
    const agyFailSynthRun = spawnSync(
      process.execPath,
      [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'src/a.js', 'src/b.js', 'src/c.js'],
      { encoding: 'utf8', timeout: 25_000, env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyAutoCfg, REVIEW_GATE_AGY_BIN: agyStubBin, AGY_LOG: agyStubLog, STUB_MODE: 'fail-synth' }) }
    );
    assert.notEqual(agyFailSynthRun.status, 0, 'Failed synthesis must fail closed with non-zero exit');
    assert.doesNotMatch(agyFailSynthRun.stdout.trim(), /^OK\s*(?:—|--|-)\s*no issues$/i);
    assert.match(`${agyFailSynthRun.stdout}\n${agyFailSynthRun.stderr}`, /Cross-cutting synthesis failed|simulated synthesis failure/i);
    const agyFailSynthCalls = fs.readFileSync(agyStubLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(agyFailSynthCalls.filter((c) => c.shard && !c.isSynth).length, 3);
    assert.equal(agyFailSynthCalls.filter((c) => c.isSynth).length, 1);

    // 14. Parallel + multi-model cooldown fallback E2E: bad-model hits 429 on shard-2 -> locks cooldown -> falls back to good-model
    const agyFallbackCfg = path.join(dir, 'agy-parallel-fallback.json');
    fs.writeFileSync(agyFallbackCfg, JSON.stringify({
      enabled: true,
      models: ['bad-model', 'good-model'],
      cooldownMinutes: 30,
      parallel: { enabled: true, mode: 'auto', maxWorkers: 3, minFiles: 3, minBytes: 25_000, synthesis: true }
    }));
    const agyCooldownFile = path.join(dir, 'agy-parallel-cooldown.json');
    fs.writeFileSync(agyStubLog, '');
    const agyFallbackRun = spawnSync(
      process.execPath,
      [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'src/a.js', 'src/b.js', 'src/c.js'],
      { encoding: 'utf8', timeout: 25_000, env: cleanAccelEnv(dir, { REVIEW_GATE_CONFIG: agyFallbackCfg, REVIEW_GATE_AGY_BIN: agyStubBin, AGY_LOG: agyStubLog, STUB_MODE: 'fallback-on-shard', REVIEW_GATE_COOLDOWN_FILE: agyCooldownFile }) }
    );
    assert.equal(agyFallbackRun.status, 0, agyFallbackRun.stderr);
    assert.equal(agyFallbackRun.stdout.trim(), 'OK — no issues');
    const savedCd = JSON.parse(fs.readFileSync(agyCooldownFile, 'utf8'));
    assert.ok(savedCd['bad-model'] && savedCd['bad-model'].reason === 'quota', 'bad-model must be locked in cooldown');
    assert.equal(savedCd['good-model'], undefined, 'good-model must remain unlocked');

    // 15. Native parallel subagent batch fail-closed on OpenCode plugin (fail->complete order, retry cap, editSeq race)
    const ocParDir = path.join(dir, 'oc-par-plugin');
    const ocPkgDir = path.join(ocParDir, 'node_modules', '@opencode', 'plugin');
    fs.mkdirSync(ocPkgDir, { recursive: true });
    fs.writeFileSync(path.join(ocPkgDir, 'package.json'), JSON.stringify({ name: '@opencode/plugin', type: 'module', main: 'index.js' }));
    fs.writeFileSync(path.join(ocPkgDir, 'index.js'), 'export const Plugin = { define(p) { return p; } };');
    fs.writeFileSync(path.join(ocParDir, 'package.json'), JSON.stringify({ type: 'module' }));
    const ocPluginCopy = path.join(ocParDir, 'review-gate.js');
    fs.copyFileSync(path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate.js'), ocPluginCopy);
    const ocPluginMod = await import(pathToFileURL(ocPluginCopy).href + `?t=${Date.now()}`);
    const ocHooks = {};
    const ocSynthetics = [];
    const ocToasts = [];
    const prevOcCfg = process.env.OPENCODE_REVIEW_GATE_CONFIG;
    process.env.OPENCODE_REVIEW_GATE_CONFIG = codexFailCfg;
    process.env.REVIEW_GATE_COOLDOWN_FILE = path.join(dir, 'oc-par-cd.json');
    process.env.REVIEW_GATE_PACKET_DIR = path.join(dir, 'oc-packets');
    try {
      await ocPluginMod.default.setup({
        tool: { hook: async (ev, fn) => { ocHooks[`tool:${ev}`] = fn; } },
        session: {
          hook: async (ev, fn) => { ocHooks[`session:${ev}`] = fn; },
          synthetic: async (msg) => { ocSynthetics.push(msg); }
        },
        tui: { showToast: async (t) => { ocToasts.push(t); } }
      });
      for (const f of ['src/a.js', 'src/b.js', 'src/c.js']) {
        await ocHooks['tool:execute.after']({ sessionID: 's-par', status: 'completed', tool: 'edit', input: { filePath: f } });
      }
      // First idle triggers parallel hint
      await ocHooks['session:experimental.idle']({ sessionID: 's-par' });
      assert.equal(ocSynthetics.length, 1);
      assert.match(ocSynthetics[0].text, /đồng thời 3 `task` subagents/);
      // Reverse order: worker 1 fails FIRST, worker 2 completes SECOND -> must stay dirty and re-prompt once
      await ocHooks['tool:execute.before']({ sessionID: 's-par', callID: 'r1', tool: 'task', input: { subagent_type: 'advisor-readonly' } });
      await ocHooks['tool:execute.before']({ sessionID: 's-par', callID: 'r2', tool: 'task', input: { subagent_type: 'advisor-readonly' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-par', callID: 'r1', status: 'failed', tool: 'task', input: { subagent_type: 'advisor-readonly' }, output: '' });
      await ocHooks['tool:execute.after']({ sessionID: 's-par', callID: 'r2', status: 'completed', tool: 'task', input: { subagent_type: 'advisor-readonly' }, output: 'OK — no issues' });
      await ocHooks['session:experimental.idle']({ sessionID: 's-par' });
      assert.equal(ocSynthetics.length, 2, 'OpenCode must NOT fail-open on fail -> complete order');
      // Repeated failures must hit retry cap (no infinite loop)
      await ocHooks['tool:execute.before']({ sessionID: 's-par', callID: 'r3', tool: 'task', input: { subagent_type: 'advisor-readonly' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-par', callID: 'r3', status: 'failed', tool: 'task', input: { subagent_type: 'advisor-readonly' }, output: '' });
      await ocHooks['session:experimental.idle']({ sessionID: 's-par' });
      assert.equal(ocSynthetics.length, 2, 'OpenCode must cap retries instead of infinite looping');

      // editSeq race: stale review completing after a newer edit must NOT clear the newer edit
      await ocHooks['tool:execute.after']({ sessionID: 's-race', status: 'completed', tool: 'edit', input: { filePath: 'src/a.js' } });
      await ocHooks['tool:execute.before']({ sessionID: 's-race', callID: 'old-r', tool: 'task', input: { subagent_type: 'advisor-readonly' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-race', status: 'completed', tool: 'edit', input: { filePath: 'src/b.js' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-race', callID: 'old-r', status: 'completed', tool: 'task', input: { subagent_type: 'advisor-readonly' }, output: 'OK — no issues' });
      const beforeRaceIdle = ocSynthetics.length;
      await ocHooks['session:experimental.idle']({ sessionID: 's-race' });
      assert.equal(ocSynthetics.length, beforeRaceIdle + 1, 'Stale review must NOT clear newer edit');

      // Pre-edit explore completing after first edit must NOT bypass Review Gate
      await ocHooks['tool:execute.before']({ sessionID: 's-pre', callID: 'pre-exp', tool: 'task', input: { subagent_type: 'explore' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-pre', status: 'completed', tool: 'edit', input: { filePath: 'src/a.js' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-pre', callID: 'pre-exp', status: 'completed', tool: 'task', input: { subagent_type: 'explore' }, output: 'OK' });
      const beforePreIdle = ocSynthetics.length;
      await ocHooks['session:experimental.idle']({ sessionID: 's-pre' });
      assert.equal(ocSynthetics.length, beforePreIdle + 1, 'Pre-edit explore must NOT clear subsequent edit');

      // Proactive pre-idle review failure must NOT consume post-idle retry budget
      await ocHooks['tool:execute.after']({ sessionID: 's-pro', status: 'completed', tool: 'edit', input: { filePath: 'src/a.js' } });
      await ocHooks['tool:execute.before']({ sessionID: 's-pro', callID: 'pro-1', tool: 'task', input: { subagent_type: 'advisor-readonly' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-pro', callID: 'pro-1', status: 'failed', tool: 'task', input: { subagent_type: 'advisor-readonly' }, output: '' });
      const beforeProIdle = ocSynthetics.length;
      await ocHooks['session:experimental.idle']({ sessionID: 's-pro' });
      assert.equal(ocSynthetics.length, beforeProIdle + 1);
      await ocHooks['tool:execute.before']({ sessionID: 's-pro', callID: 'pro-2', tool: 'task', input: { subagent_type: 'advisor-readonly' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-pro', callID: 'pro-2', status: 'failed', tool: 'task', input: { subagent_type: 'advisor-readonly' }, output: '' });
      await ocHooks['session:experimental.idle']({ sessionID: 's-pro' });
      assert.equal(ocSynthetics.length, beforeProIdle + 2, 'Pre-idle failure must not burn post-idle retry budget');

      // Pending old review surviving doc-only clearDirty must NOT bypass review of subsequent code edit
      await ocHooks['tool:execute.before']({ sessionID: 's-doc', callID: 'exp0', tool: 'task', input: { subagent_type: 'explore' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-doc', status: 'completed', tool: 'edit', input: { filePath: 'README.md' } });
      await ocHooks['session:experimental.idle']({ sessionID: 's-doc' });
      await ocHooks['tool:execute.after']({ sessionID: 's-doc', status: 'completed', tool: 'edit', input: { filePath: 'src/a.js' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-doc', callID: 'exp0', status: 'completed', tool: 'task', input: { subagent_type: 'explore' }, output: 'OK' });
      const beforeDocIdle = ocSynthetics.length;
      await ocHooks['session:experimental.idle']({ sessionID: 's-doc' });
      assert.equal(ocSynthetics.length, beforeDocIdle + 1, 'Pending pre-edit explore surviving doc-only skip must NOT bypass subsequent code edit');

      // Native multi-model fallback records cooldown in model-cooldown-opencode.json and switches to prov/m2
      const ocMultiCfg = path.join(dir, 'oc-multi-native.json');
      fs.writeFileSync(ocMultiCfg, JSON.stringify({ enabled: true, models: ['prov/m1', 'prov/m2'], cooldownMinutes: 30 }));
      const ocNativeCdFile = path.join(dir, 'oc-native-cd.json');
      process.env.OPENCODE_REVIEW_GATE_CONFIG = ocMultiCfg;
      process.env.REVIEW_GATE_COOLDOWN_FILE = ocNativeCdFile;
      // Separate session for non-429 native fallback: HTTP 503 on prov/m1 falls back to prov/m2 WITHOUT locking cooldown;
      // timeout with review body mentioning "HTTP 429" also must NOT lock cooldown
      const ocNon429CdFile = path.join(dir, 'oc-non429-cd.json');
      process.env.REVIEW_GATE_COOLDOWN_FILE = ocNon429CdFile;
      await ocHooks['tool:execute.after']({ sessionID: 's-non429', status: 'completed', tool: 'edit', input: { filePath: 'src/a.js' } });
      await ocHooks['session:experimental.idle']({ sessionID: 's-non429' });
      assert.match(ocSynthetics[ocSynthetics.length - 1].text, /model `prov\/m1`/);
      await ocHooks['tool:execute.before']({ sessionID: 's-non429', callID: 'n503', tool: 'task', input: { subagent_type: 'advisor-readonly', model: 'prov/m1' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-non429', callID: 'n503', status: 'failed', tool: 'task', input: { subagent_type: 'advisor-readonly', model: 'prov/m1' }, error: 'HTTP 503 Service Unavailable' });
      assert.equal(fs.existsSync(ocNon429CdFile), false, 'OpenCode non-429 failure must NOT lock prov/m1 in cooldown');
      await ocHooks['session:experimental.idle']({ sessionID: 's-non429' });
      assert.match(ocSynthetics[ocSynthetics.length - 1].text, /model `prov\/m2`/, 'OpenCode non-429 retry must still fall back to prov/m2');
      await ocHooks['tool:execute.before']({ sessionID: 's-non429', callID: 'nto', tool: 'task', input: { subagent_type: 'advisor-readonly', model: 'prov/m2' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-non429', callID: 'nto', status: 'timeout', tool: 'task', input: { subagent_type: 'advisor-readonly', model: 'prov/m2' }, output: 'Reviewing HTTP 429 handling...' });
      assert.equal(fs.existsSync(ocNon429CdFile), false, 'OpenCode timeout mentioning HTTP 429 in output must NOT lock cooldown');

      // Dedicated session s-fb for 429 cooldown + non-vacuous re-arm + structured APIError { data: { statusCode: 429 } }
      process.env.REVIEW_GATE_COOLDOWN_FILE = ocNativeCdFile;
      await ocHooks['tool:execute.after']({ sessionID: 's-fb', status: 'completed', tool: 'edit', input: { filePath: 'src/a.js' } });
      await ocHooks['session:experimental.idle']({ sessionID: 's-fb' });
      assert.match(ocSynthetics[ocSynthetics.length - 1].text, /model `prov\/m1`/);
      await ocHooks['tool:execute.before']({ sessionID: 's-fb', callID: 'fb1', tool: 'task', input: { subagent_type: 'advisor-readonly', model: 'prov/m1' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-fb', callID: 'fb1', status: 'failed', tool: 'task', input: { subagent_type: 'advisor-readonly', model: 'prov/m1' }, error: { name: 'APIError', data: { statusCode: 429, message: 'Rate limit exceeded' } } });
      const ocCdData = JSON.parse(fs.readFileSync(ocNativeCdFile, 'utf8'));
      assert.ok(ocCdData['prov/m1'] && ocCdData['prov/m1'].reason === 'quota', 'OpenCode native structured 429 failure must lock prov/m1 in cooldown');
      await ocHooks['session:experimental.idle']({ sessionID: 's-fb' });
      assert.match(ocSynthetics[ocSynthetics.length - 1].text, /model `prov\/m2`/, 'OpenCode retry must re-arm and fall back to prov/m2');

      // Completed status with isError: true or Error object must be treated as failed (no fail-open)
      await ocHooks['tool:execute.before']({ sessionID: 's-fb', callID: 'fb2', tool: 'task', input: { subagent_type: 'advisor-readonly', model: 'prov/m2' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-fb', callID: 'fb2', status: 'completed', isError: true, error: new Error('429 rate limit'), tool: 'task', input: { subagent_type: 'advisor-readonly', model: 'prov/m2' } });
      const ocCdAfterErr = JSON.parse(fs.readFileSync(ocNativeCdFile, 'utf8'));
      assert.ok(ocCdAfterErr['prov/m2'] && ocCdAfterErr['prov/m2'].reason === 'quota', 'Error object with status=completed must still record quota cooldown');

      // Nested AI_RetryError (lastError.statusCode: 429) must lock cooldown
      const ocRetryCdFile = path.join(dir, 'oc-retry-err-cd.json');
      process.env.REVIEW_GATE_COOLDOWN_FILE = ocRetryCdFile;
      await ocHooks['tool:execute.after']({
        sessionID: 's-retry-err',
        status: 'failed',
        tool: 'task',
        input: { subagent_type: 'advisor-readonly', model: 'prov/m1' },
        error: { message: 'Failed after 3 attempts', lastError: { statusCode: 429 } }
      });
      assert.ok(JSON.parse(fs.readFileSync(ocRetryCdFile, 'utf8'))['prov/m1'], 'AI_RetryError with lastError.statusCode=429 must lock cooldown');

      // Read-only subagent (agent: advisor-readonly) failing nested task with real 429 in execute.after must NOT poison shared cooldown cache
      const ocRoCdFile = path.join(dir, 'oc-ro-cd.json');
      process.env.REVIEW_GATE_COOLDOWN_FILE = ocRoCdFile;
      await ocHooks['tool:execute.after']({
        sessionID: 's-ro',
        agent: 'advisor-readonly',
        status: 'failed',
        tool: 'task',
        input: { subagent_type: 'advisor-readonly', model: 'prov/m1' },
        error: 'HTTP 429 Too Many Requests'
      });
      assert.equal(fs.existsSync(ocRoCdFile), false, 'advisor-readonly execute.after must NOT poison shared cooldown cache');
    } finally {
      if (prevOcCfg === undefined) delete process.env.OPENCODE_REVIEW_GATE_CONFIG;
      else process.env.OPENCODE_REVIEW_GATE_CONFIG = prevOcCfg;
    }

    // 16. Native parallel subagent batch fail-closed on OMP extension (fail->complete preserves cooldown, 1-model retry, batch retry budget)
    const ompExtMod = await import(pathToFileURL(path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate.ts')).href + `?t=${Date.now()}`);
    const ompHandlers = {};
    const ompMessages = [];
    const ompMultiCfg = path.join(dir, 'omp-multi-parallel.json');
    fs.writeFileSync(ompMultiCfg, JSON.stringify({
      enabled: true,
      models: ['m1', 'm2', 'm3'],
      cooldownMinutes: 30,
      parallel: { enabled: true, mode: 'auto', maxWorkers: 3, minFiles: 3 }
    }));
    const ompCdFile = path.join(dir, 'omp-batch-cd.json');
    const prevOmpCfg = process.env.OMP_REVIEW_GATE_CONFIG;
    process.env.OMP_REVIEW_GATE_CONFIG = ompMultiCfg;
    process.env.REVIEW_GATE_COOLDOWN_FILE = ompCdFile;
    try {
      ompExtMod.default({
        on: (ev, fn) => { ompHandlers[ev] = fn; },
        sendUserMessage: (msg) => { ompMessages.push(msg); }
      });
      for (const f of ['src/a.js', 'src/b.js', 'src/c.js']) {
        ompHandlers.tool_call({ toolName: 'edit', input: { path: f } });
      }
      ompHandlers.agent_end({});
      assert.equal(ompMessages.length, 1);
      assert.match(ompMessages[0], /mảng song song 3 subagents `advisor-readonly`/);
      // Reverse order: 2 workers fail FIRST (same batch -> counts as 1 retry), 1 worker completes LAST -> m1 cooldown MUST remain & fallback to m2
      ompHandlers.tool_call({ toolName: 'task', toolCallId: 'c1', input: { agent: 'advisor-readonly', model: 'm1' } });
      ompHandlers.tool_call({ toolName: 'task', toolCallId: 'c2', input: { agent: 'advisor-readonly', model: 'm1' } });
      ompHandlers.tool_call({ toolName: 'task', toolCallId: 'c3', input: { agent: 'advisor-readonly', model: 'm1' } });
      ompHandlers.tool_result({ toolName: 'task', toolCallId: 'c1', status: 'failed', isError: true, error: '429 rate limit' });
      ompHandlers.tool_result({ toolName: 'task', toolCallId: 'c2', status: 'failed', isError: true, error: '429 rate limit' });
      ompHandlers.tool_result({ toolName: 'task', toolCallId: 'c3', status: 'completed', output: 'OK — no issues' });
      const ompCdAfter = JSON.parse(fs.readFileSync(ompCdFile, 'utf8'));
      assert.ok(ompCdAfter.m1, 'Worker completing after sibling failure must NOT clear m1 cooldown');
      ompHandlers.agent_end({});
      assert.equal(ompMessages.length, 2, 'OMP must NOT fail-open on fail -> complete');
      assert.match(ompMessages[1], /model `m2`/);
      // Batch 2 on m2 fails -> must still have retry budget left to fall back to m3!
      ompHandlers.tool_call({ toolName: 'task', toolCallId: 'c4', input: { agent: 'advisor-readonly', model: 'm2' } });
      ompHandlers.tool_result({ toolName: 'task', toolCallId: 'c4', status: 'failed', isError: true, error: '429 rate limit' });
      ompHandlers.agent_end({});
      assert.equal(ompMessages.length, 3, '2 failures in batch 1 must not exhaust fallback budget for m3');
      assert.match(ompMessages[2], /model `m3`/);
      // Clean retry task clears dirty state (verify non-vacuously via subsequent doc-only edit staying silent)
      ompHandlers.tool_call({ toolName: 'task', toolCallId: 'c5', input: { agent: 'advisor-readonly', model: 'm3' } });
      ompHandlers.tool_result({ toolName: 'task', toolCallId: 'c5', status: 'completed', output: 'OK — no issues' });
      ompHandlers.tool_call({ toolName: 'edit', input: { path: 'README.md' } });
      ompHandlers.agent_end({});
      assert.equal(ompMessages.length, 3, 'After c5 clears dirty code files, a single doc-only edit must stay silent');

      // Non-success status like "partial" must fail closed and NOT clear dirty state
      ompHandlers.tool_call({ toolName: 'edit', input: { path: 'src/partial.js' } });
      ompHandlers.tool_call({ toolName: 'task', toolCallId: 'p1', input: { agent: 'advisor-readonly', model: 'm3' } });
      ompHandlers.tool_result({ toolName: 'task', toolCallId: 'p1', status: 'partial', output: 'incomplete' });
      const beforePartialEnd = ompMessages.length;
      ompHandlers.agent_end({});
      assert.equal(ompMessages.length, beforePartialEnd + 1, 'status="partial" must fail closed and still require review');

      // Single-model default config (["inherit"]) must still re-prompt once on failure (no immediate fail-open)
      process.env.OMP_REVIEW_GATE_CONFIG = codexFailCfg;
      ompHandlers.tool_call({ toolName: 'edit', input: { path: 'src/x.js' } });
      ompHandlers.agent_end({});
      const afterSinglePrompt = ompMessages.length;
      ompHandlers.tool_call({ toolName: 'task', toolCallId: 's1', input: { agent: 'advisor-readonly', model: 'inherit' } });
      ompHandlers.tool_result({ toolName: 'task', toolCallId: 's1', status: 'failed', isError: true, error: 'transient error' });
      ompHandlers.agent_end({});
      assert.equal(ompMessages.length, afterSinglePrompt + 1, '1-model config must allow 1 bounded retry instead of failing open');

      // Stale review failure after newer edit must NOT burn retry budget of newer edit
      ompHandlers.tool_call({ toolName: 'edit', input: { path: 'src/y.js' } });
      ompHandlers.tool_call({ toolName: 'task', toolCallId: 'stale-f', input: { agent: 'advisor-readonly', model: 'inherit' } });
      ompHandlers.tool_call({ toolName: 'edit', input: { path: 'src/z.js' } });
      ompHandlers.agent_end({});
      const afterStalePrompt = ompMessages.length;
      ompHandlers.tool_result({ toolName: 'task', toolCallId: 'stale-f', status: 'failed', isError: true, error: 'stale err' });
      ompHandlers.tool_call({ toolName: 'task', toolCallId: 'fresh-f', input: { agent: 'advisor-readonly', model: 'inherit' } });
      ompHandlers.tool_result({ toolName: 'task', toolCallId: 'fresh-f', status: 'failed', isError: true, error: 'fresh err' });
      ompHandlers.agent_end({});
      assert.equal(ompMessages.length, afterStalePrompt + 1, 'Stale review failure must NOT exhaust retry budget of newer edit');

      // Batch tasks[] with parent agent: empty tasks[] and non-readonly item rejected; valid tasks[] clears dirty state non-vacuously
      process.env.OMP_REVIEW_GATE_CONFIG = ompMultiCfg;
      ompHandlers.tool_call({ toolName: 'edit', input: { path: 'src/batch.js' } });
      ompHandlers.tool_call({ toolName: 'task', toolCallId: 'b-empty', input: { agent: 'advisor-readonly', model: 'm3', tasks: [] } });
      ompHandlers.tool_result({ toolName: 'task', toolCallId: 'b-empty', status: 'completed', output: 'OK — no issues' });
      ompHandlers.tool_call({
        toolName: 'task',
        toolCallId: 'b-bad',
        input: { agent: 'advisor-readonly', model: 'm3', tasks: [{ agent: 'task', model: 'm3' }] }
      });
      ompHandlers.tool_result({ toolName: 'task', toolCallId: 'b-bad', status: 'completed', output: 'OK — no issues' });
      const beforeBadBatch = ompMessages.length;
      ompHandlers.agent_end({});
      assert.equal(ompMessages.length, beforeBadBatch + 1, 'Empty tasks[] and non-readonly item inside tasks[] must NOT clear Review Gate');

      // New edit resets blockedOnce = false so b-good is tested non-vacuously
      ompHandlers.tool_call({ toolName: 'edit', input: { path: 'src/batch2.js' } });
      ompHandlers.tool_call({
        toolName: 'task',
        toolCallId: 'b-good',
        input: { agent: 'advisor-readonly', tasks: [{ model: 'm3' }, { model: 'm3' }] }
      });
      ompHandlers.tool_result({ toolName: 'task', toolCallId: 'b-good', status: 'completed', output: 'OK — no issues' });
      ompHandlers.agent_end({});
      assert.equal(ompMessages.length, beforeBadBatch + 1, 'Valid tasks[] inheriting parent advisor-readonly must clear Review Gate');
    } finally {
      if (prevOmpCfg === undefined) delete process.env.OMP_REVIEW_GATE_CONFIG;
      else process.env.OMP_REVIEW_GATE_CONFIG = prevOmpCfg;
    }
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    trashTempDir(dir);
  }
});

test('Read-only MCP filtering and ephemeral session cleanup across all 5 agents', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-mcp-sess-'));
  try {
    // 1. Unit tests for MCP & session config normalization
    assert.deepEqual(normalizeMcpConfig(undefined), {
      mode: 'readonly',
      allowServers: [],
      denyServers: ['cloakbrowser', 'agy-powertools_external']
    });
    assert.equal(normalizeMcpConfig('off').mode, 'off');
    assert.equal(normalizeMcpConfig(false).mode, 'off');
    assert.equal(normalizeSessionPersistence(undefined), 'none');
    assert.equal(normalizeSessionPersistence('archive'), 'archive');
    assert.equal(normalizeSessionPersistence('keep'), 'keep');
    assert.equal(normalizeSessionPersistence('ephemeral'), 'none');

    const defaultMcp = normalizeMcpConfig(null);
    assert.equal(isMcpServerAllowed('gitnexus', defaultMcp), true);
    assert.equal(isMcpServerAllowed('context7', defaultMcp), true);
    assert.equal(isMcpServerAllowed('memorix', defaultMcp), true);
    assert.equal(isMcpServerAllowed('company-atlassian', defaultMcp), true);
    assert.equal(isMcpServerAllowed('cloakbrowser', defaultMcp), false);
    assert.equal(isMcpServerAllowed('agy-powertools_external', defaultMcp), false);

    // 2. Read-only MCP tool classification across all naming styles & servers
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: '"gitnexus"', ToolName: '"query"' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: '"gitnexus"', ToolName: '"rename"' }, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: '"context7"', ToolName: '"resolve-library-id"' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: '"context7"', ToolName: '"query-docs"' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: '"memorix"', ToolName: '"memorix_search"' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: '"memorix"', ToolName: '"memorix_store"' }, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: '"memorix"', ToolName: '"memorix_session_start"' }, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: '"company-atlassian"', ToolName: '"jira_get_issue"' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: '"company-atlassian"', ToolName: '"confluence_get_comments"' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: '"company-atlassian"', ToolName: '"jira_create_issue"' }, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: '"company-atlassian"', ToolName: '"confluence_add_comment"' }, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: '"cloakbrowser"', ToolName: '"get_text"' }, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('list_resources', { ServerName: 'gitnexus' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('list_resources', {}, defaultMcp), false, 'list_resources without ServerName must fail closed');
    assert.equal(isReadOnlyMcpTool('mcp__gitnexus__impact', {}, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_store', {}, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('mcp_company-atlassian_jira_search', {}, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('mcp_company-atlassian_jira_update_issue', {}, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('mcp_gitnexus_query', {}, { mode: 'off' }), false);

    // 3. Claude filtered --mcp-config + --no-session-persistence
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    initTempGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'a.js'), 'export const x = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'a.js'), 'export const x = 2;\n');

    const baseEnv = cleanAccelEnv(dir);
    fs.writeFileSync(path.join(baseEnv.HOME, '.claude.json'), JSON.stringify({
      mcpServers: {
        gitnexus: { command: 'gitnexus', args: ['mcp'] },
        memorix: { command: 'memorix', args: ['serve'] },
        cloakbrowser: { command: 'node', args: ['cb.mjs'] }
      }
    }));
    const claudeStub = path.join(dir, 'claude-mcp-stub.mjs');
    fs.writeFileSync(claudeStub, [
      'import fs from "node:fs";',
      'const argv = process.argv.slice(2);',
      'const idx = argv.indexOf("--mcp-config");',
      'const cfg = idx >= 0 && fs.existsSync(argv[idx + 1]) ? JSON.parse(fs.readFileSync(argv[idx + 1], "utf8")) : null;',
      'fs.writeFileSync(process.env.OUT_LOG, JSON.stringify({ argv, cfg }));',
      'console.log(JSON.stringify({ type: "result", result: "OK — no issues" }));'
    ].join('\n'));
    const claudeBin = makeShim(dir, 'claude-mcp-stub', claudeStub);
    const claudeOutLog = path.join(dir, 'claude-out.json');
    const claudeRes = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'a.js'], {
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_CLAUDE_BIN: claudeBin, OUT_LOG: claudeOutLog }
    });
    assert.equal(claudeRes.status, 0, claudeRes.stderr);
    const claudeRunInfo = JSON.parse(fs.readFileSync(claudeOutLog, 'utf8'));
    assert.ok(claudeRunInfo.argv.includes('--strict-mcp-config'));
    assert.ok(claudeRunInfo.argv.includes('--mcp-config'));
    assert.ok(claudeRunInfo.argv.includes('--allowedTools'));
    const allowedIdx = claudeRunInfo.argv.indexOf('--allowedTools');
    assert.ok(claudeRunInfo.argv[allowedIdx + 1].includes('mcp__gitnexus__*'));
    assert.ok(claudeRunInfo.argv[allowedIdx + 1].includes('mcp__memorix__*'));
    assert.ok(!claudeRunInfo.argv[allowedIdx + 1].includes('cloakbrowser'));
    assert.ok(claudeRunInfo.argv.includes('--no-session-persistence'));
    assert.ok(claudeRunInfo.cfg?.mcpServers?.gitnexus, 'Filtered Claude MCP config must include gitnexus');
    assert.ok(claudeRunInfo.cfg?.mcpServers?.memorix, 'Filtered Claude MCP config must include memorix');
    assert.equal(claudeRunInfo.cfg?.mcpServers?.cloakbrowser, undefined, 'Filtered Claude MCP config must exclude cloakbrowser');

    // 4. OpenCode passes --archived on non-continue runs and omits it on --continue
    const ocArgsLog = path.join(dir, 'oc-args.jsonl');
    const ocStub = path.join(dir, 'oc-arch-stub.mjs');
    fs.writeFileSync(ocStub, [
      'import fs from "node:fs";',
      'fs.appendFileSync(process.env.LOG_ARGS, JSON.stringify(process.argv.slice(2)) + "\\n");',
      'console.log(JSON.stringify({ type: "text", sessionID: "oc_sess_arch", part: { text: "OK — no issues" } }));'
    ].join('\n'));
    const ocBin = makeShim(dir, 'oc-arch-stub', ocStub);
    const ocNoCont = spawnSync(process.execPath, [OPENCODE_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'a.js'], {
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_OPENCODE_BIN: ocBin, LOG_ARGS: ocArgsLog }
    });
    assert.equal(ocNoCont.status, 0, ocNoCont.stderr);
    const ocNoContArgs = JSON.parse(fs.readFileSync(ocArgsLog, 'utf8').trim().split(/\r?\n/)[0]);
    assert.ok(ocNoContArgs.includes('--archived'), 'OpenCode default review run must pass --archived so /resume stays clean');

    fs.writeFileSync(ocArgsLog, '');
    const ocCont = spawnSync(process.execPath, [OPENCODE_HOOK, '--run', '--continue', '--cwd', repo, '--files', 'a.js'], {
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_OPENCODE_BIN: ocBin, LOG_ARGS: ocArgsLog }
    });
    assert.equal(ocCont.status, 0, ocCont.stderr);
    const ocContArgs = JSON.parse(fs.readFileSync(ocArgsLog, 'utf8').trim().split(/\r?\n/)[0]);
    assert.ok(!ocContArgs.includes('--archived'), 'OpenCode --continue run must omit --archived');

    // 5. Antigravity ConversationService cleanup (DeleteConversation for none, UpdateConversation archived=true for archive; never deletes parent)
    const lsCalls = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        lsCalls.push({ url: req.url, csrf: req.headers['x-antigravity-csrf-token'], body: JSON.parse(body || '{}') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address();
      const agyConvStub = path.join(dir, 'agy-conv-stub.mjs');
      fs.writeFileSync(agyConvStub, [
        'console.log(JSON.stringify({ event: "init", conversation_id: "11111111-1111-4111-8111-111111111111", init: { model: "gemini-4-neon-xhigh" } }));',
        'console.log(JSON.stringify({ event: "result", result: { response: "OK — no issues", status: "DONE" } }));'
      ].join('\n'));
      const agyConvBin = makeShim(dir, 'agy-conv-stub', agyConvStub);
      const agyCfg = path.join(dir, 'agy-mcp-cfg.json');
      fs.writeFileSync(agyCfg, JSON.stringify({ enabled: true, models: ['gemini-4-neon-xhigh'] }));

      const spawnAsync = (cmd, args, opts) => new Promise((resolve, reject) => {
        const child = spawn(cmd, args, opts);
        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', (d) => { stdout += d; });
        child.stderr?.on('data', (d) => { stderr += d; });
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      });

      const agyDelRes = await spawnAsync(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'a.js'], {
        encoding: 'utf8',
        env: {
          ...baseEnv,
          REVIEW_GATE_CONFIG: agyCfg,
          REVIEW_GATE_AGY_BIN: agyConvBin,
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
          ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
          ANTIGRAVITY_CONVERSATION_ID: '99999999-9999-4999-8999-999999999999'
        }
      });
      assert.equal(agyDelRes.status, 0, agyDelRes.stderr);
      assert.equal(lsCalls.length, 1);
      assert.equal(lsCalls[0].url, '/product.v1.ConversationService/DeleteConversation');
      assert.equal(lsCalls[0].body.conversationId, '11111111-1111-4111-8111-111111111111');
      assert.equal(lsCalls[0].csrf, 'test-csrf');

      lsCalls.length = 0;
      const agyArchRes = await spawnAsync(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'a.js'], {
        encoding: 'utf8',
        env: {
          ...baseEnv,
          REVIEW_GATE_CONFIG: agyCfg,
          REVIEW_GATE_AGY_BIN: agyConvBin,
          REVIEW_GATE_SESSION_PERSISTENCE: 'archive',
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
          ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
          ANTIGRAVITY_CONVERSATION_ID: '99999999-9999-4999-8999-999999999999'
        }
      });
      assert.equal(agyArchRes.status, 0, agyArchRes.stderr);
      assert.equal(lsCalls.length, 1);
      assert.equal(lsCalls[0].url, '/product.v1.ConversationService/UpdateConversation');
      assert.deepEqual(lsCalls[0].body, {
        conversationId: '11111111-1111-4111-8111-111111111111',
        annotations: { archived: true }
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }

    // 6. PreToolUse / plugin / OMP guards allow read-only MCPs and block mutating or denied-server MCPs
    const emptyCfg = path.join(dir, 'empty-rg.json');
    fs.writeFileSync(emptyCfg, JSON.stringify({ enabled: true, models: ['inherit'] }));

    const agyPreAllowed = spawnSync(process.execPath, [AGY_HOOK, '--pre-tool'], {
      input: JSON.stringify({ toolCall: { name: 'call_mcp_tool', arguments: { ServerName: 'gitnexus', ToolName: 'query' } } }),
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_CONFIG: emptyCfg, REVIEW_GATE_READONLY: '1' }
    });
    assert.equal(agyPreAllowed.status, 0);
    assert.equal(agyPreAllowed.stdout, '', 'Antigravity PreToolUse must allow read-only gitnexus MCP');

    const agyPreDenied = spawnSync(process.execPath, [AGY_HOOK, '--pre-tool'], {
      input: JSON.stringify({ toolCall: { name: 'call_mcp_tool', arguments: { ServerName: 'memorix', ToolName: 'memorix_store' } } }),
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_CONFIG: emptyCfg, REVIEW_GATE_READONLY: '1' }
    });
    assert.equal(JSON.parse(agyPreDenied.stdout).decision, 'deny', 'Antigravity PreToolUse must block mutating memorix_store');

    const claudePreAllowed = spawnSync(process.execPath, [CLAUDE_HOOK, '--pre-tool'], {
      input: JSON.stringify({ tool_name: 'mcp__context7__query-docs', tool_input: {} }),
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_CONFIG: emptyCfg, REVIEW_GATE_READONLY: '1' }
    });
    assert.equal(claudePreAllowed.status, 0, 'Claude PreToolUse must allow mcp__context7__query-docs');
    assert.equal(claudePreAllowed.stdout, '');

    const claudePreDenied = spawnSync(process.execPath, [CLAUDE_HOOK, '--pre-tool'], {
      input: JSON.stringify({ tool_name: 'mcp__company-atlassian__jira_create_issue', tool_input: {} }),
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_CONFIG: emptyCfg, REVIEW_GATE_READONLY: '1' }
    });
    assert.equal(claudePreDenied.status, 2, 'Claude PreToolUse must block mutating Jira MCP tool');

    const codexPreAllowed = spawnSync(process.execPath, [CODEX_HOOK, '--pre-tool'], {
      input: JSON.stringify({ tool_name: 'mcp__memorix__memorix_search', tool_input: {} }),
      encoding: 'utf8',
      env: { ...baseEnv, REVIEW_GATE_CONFIG: emptyCfg, REVIEW_GATE_READONLY: '1' }
    });
    assert.equal(codexPreAllowed.status, 0, 'Codex PreToolUse must allow mcp__memorix__memorix_search');
    assert.equal(codexPreAllowed.stdout, '');

    const ocPluginSrc = fs.readFileSync(path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate.js'), 'utf8')
      .replace("import { Plugin } from '@opencode/plugin';", 'const Plugin = { define: (def) => def };');
    fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'templates', 'hooks', 'common', 'review-gate-accel.mjs'), path.join(dir, 'hooks', 'review-gate-accel.mjs'));
    fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
    const ocPluginModFile = path.join(dir, 'plugins', 'oc-mcp-plugin.mjs');
    fs.writeFileSync(ocPluginModFile, ocPluginSrc);
    const prevOcCfgEnv = process.env.OPENCODE_REVIEW_GATE_CONFIG;
    const prevOmpCfgEnv = process.env.OMP_REVIEW_GATE_CONFIG;
    const prevMcpEnv = process.env.REVIEW_GATE_MCP;
    const prevKeepMcpEnv = process.env.REVIEW_GATE_KEEP_MCP;
    process.env.OPENCODE_REVIEW_GATE_CONFIG = emptyCfg;
    process.env.OMP_REVIEW_GATE_CONFIG = emptyCfg;
    delete process.env.REVIEW_GATE_MCP;
    delete process.env.REVIEW_GATE_KEEP_MCP;
    try {
      const ocMod = await import(pathToFileURL(ocPluginModFile).href);
      const ocHooks = {};
      await ocMod.default.setup({
        permission: { hook: async (name, fn) => { ocHooks[`permission:${name}`] = fn; } },
        tool: { hook: async (name, fn) => { ocHooks[`tool:${name}`] = fn; } },
        session: { hook: async (name, fn) => { ocHooks[`session:${name}`] = fn; }, synthetic: async () => {} }
      });
      assert.doesNotThrow(() => ocHooks['tool:execute.before']({ agent: 'advisor-readonly', tool: 'mcp_gitnexus_query', input: {} }));
      assert.throws(() => ocHooks['tool:execute.before']({ agent: 'advisor-readonly', tool: 'mcp_memorix_memorix_store', input: {} }), /CHỈ ĐỌC/);
      const ocPermAllow = { agent: 'advisor-readonly', action: 'mcp_memorix_memorix_search' };
      ocHooks['permission:evaluate'](ocPermAllow);
      assert.notEqual(ocPermAllow.effect, 'deny');
      const ocPermDeny = { agent: 'advisor-readonly', action: 'mcp_cloakbrowser_navigate' };
      ocHooks['permission:evaluate'](ocPermDeny);
      assert.equal(ocPermDeny.effect, 'deny');
      // Conditional Memorix tool: tool:execute.before -> permission:evaluate (source.id only, no event.input) -> tool:execute.after cleanup
      assert.doesNotThrow(() => ocHooks['tool:execute.before']({ id: 'call_cond_1', agent: 'advisor-readonly', tool: 'mcp_memorix_memorix_knowledge', input: { action: 'status' } }));
      const ocPermCondAllow = { agent: 'advisor-readonly', action: 'mcp_memorix_memorix_knowledge', source: { type: 'tool', messageID: 'm1', id: 'call_cond_1' } };
      ocHooks['permission:evaluate'](ocPermCondAllow);
      assert.notEqual(ocPermCondAllow.effect, 'deny', 'permission.evaluate must inherit cached tool input from tool:execute.before');
      await ocHooks['tool:execute.after']({ id: 'call_cond_1', agent: 'advisor-readonly', tool: 'mcp_memorix_memorix_knowledge' });
      const ocPermCondCleared = { agent: 'advisor-readonly', action: 'mcp_memorix_memorix_knowledge', source: { type: 'tool', messageID: 'm1', id: 'call_cond_1' } };
      ocHooks['permission:evaluate'](ocPermCondCleared);
      assert.equal(ocPermCondCleared.effect, 'deny', 'tool:execute.after must evict cached input before readonly early return');
      // OpenCode v2 `action: 'mcp.use'` permission checks allowed/denied server resources, prefix/tool/glob safety & wildcard deny
      const ocMcpUseAllow = { agent: 'advisor-readonly', action: 'mcp.use', resources: ['gitnexus'] };
      ocHooks['permission:evaluate'](ocMcpUseAllow);
      assert.notEqual(ocMcpUseAllow.effect, 'deny', 'mcp.use must allow permitted readonly server gitnexus');
      const ocMcpUseReadTool = { agent: 'advisor-readonly', action: 'mcp.use', resources: ['gitnexus:query'] };
      ocHooks['permission:evaluate'](ocMcpUseReadTool);
      assert.notEqual(ocMcpUseReadTool.effect, 'deny', 'mcp.use must allow readonly prefixed tool gitnexus:query');
      const ocMcpUseDeny = { agent: 'advisor-readonly', action: 'mcp.use', resources: ['cloakbrowser'] };
      ocHooks['permission:evaluate'](ocMcpUseDeny);
      assert.equal(ocMcpUseDeny.effect, 'deny', 'mcp.use must deny blocked server cloakbrowser');
      const ocMcpUseBlockedTool = { agent: 'advisor-readonly', action: 'mcp.use', resources: ['cloakbrowser:navigate'] };
      ocHooks['permission:evaluate'](ocMcpUseBlockedTool);
      assert.equal(ocMcpUseBlockedTool.effect, 'deny', 'mcp.use must deny blocked server tool cloakbrowser:navigate');
      const ocMcpUseWriteToolColon = { agent: 'advisor-readonly', action: 'mcp.use', resources: ['memorix:memorix_store'] };
      ocHooks['permission:evaluate'](ocMcpUseWriteToolColon);
      assert.equal(ocMcpUseWriteToolColon.effect, 'deny', 'mcp.use must deny write MCP tool memorix:memorix_store');
      const ocMcpUseWriteToolBare = { agent: 'advisor-readonly', action: 'mcp.use', resources: ['memorix_store'] };
      ocHooks['permission:evaluate'](ocMcpUseWriteToolBare);
      assert.equal(ocMcpUseWriteToolBare.effect, 'deny', 'mcp.use must deny write MCP tool memorix_store');
      const ocMcpUseSlash = { agent: 'advisor-readonly', action: 'mcp.use', resources: ['memorix/memorix_store'] };
      ocHooks['permission:evaluate'](ocMcpUseSlash);
      assert.equal(ocMcpUseSlash.effect, 'deny', 'mcp.use must deny slash-formatted mutating MCP resource');
      const ocMcpUseGlob = { agent: 'advisor-readonly', action: 'mcp.use', resources: ['gitnexus*'] };
      ocHooks['permission:evaluate'](ocMcpUseGlob);
      assert.equal(ocMcpUseGlob.effect, 'deny', 'mcp.use must deny partial glob gitnexus*');
      const ocMcpUseDoubleStar = { agent: 'advisor-readonly', action: 'mcp.use', resources: ['**'] };
      ocHooks['permission:evaluate'](ocMcpUseDoubleStar);
      assert.equal(ocMcpUseDoubleStar.effect, 'deny', 'mcp.use must deny glob **');
      const ocMcpUseWildcard = { agent: 'advisor-readonly', action: 'mcp.use', resources: ['*'] };
      ocHooks['permission:evaluate'](ocMcpUseWildcard);
      assert.equal(ocMcpUseWildcard.effect, 'deny', 'mcp.use must deny wildcard *');
      process.env.REVIEW_GATE_MCP = 'off';
      try {
        const ocMcpUseOff = { agent: 'advisor-readonly', action: 'mcp.use', resources: ['gitnexus'] };
        ocHooks['permission:evaluate'](ocMcpUseOff);
        assert.equal(ocMcpUseOff.effect, 'deny', 'mcp.use must deny all servers when REVIEW_GATE_MCP=off');
      } finally {
        delete process.env.REVIEW_GATE_MCP;
      }

      const ompTsSrc = fs.readFileSync(path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate.ts'), 'utf8');
      const ompTsFile = path.join(dir, 'omp-mcp.ts');
      fs.writeFileSync(ompTsFile, ompTsSrc);
      const ompMod = await import(pathToFileURL(ompTsFile).href);
      const ompHandlers = {};
      ompMod.default({ on: (ev, fn) => { ompHandlers[ev] = fn; } });
      assert.equal(ompHandlers.tool_call({ toolName: 'mcp_gitnexus_impact' }, { agent: { name: 'advisor-readonly' } }), undefined);
      assert.equal(ompHandlers.tool_call({ toolName: 'mcp_memorix_memorix_store' }, { agent: { name: 'advisor-readonly' } })?.block, true);
      assert.equal(ompHandlers.tool_call({ toolName: 'mcp_cloakbrowser_click' }, { agent: { name: 'advisor-readonly' } })?.block, true);
    } finally {
      if (prevOcCfgEnv === undefined) delete process.env.OPENCODE_REVIEW_GATE_CONFIG;
      else process.env.OPENCODE_REVIEW_GATE_CONFIG = prevOcCfgEnv;
      if (prevOmpCfgEnv === undefined) delete process.env.OMP_REVIEW_GATE_CONFIG;
      else process.env.OMP_REVIEW_GATE_CONFIG = prevOmpCfgEnv;
      if (prevMcpEnv === undefined) delete process.env.REVIEW_GATE_MCP;
      else process.env.REVIEW_GATE_MCP = prevMcpEnv;
      if (prevKeepMcpEnv === undefined) delete process.env.REVIEW_GATE_KEEP_MCP;
      else process.env.REVIEW_GATE_KEEP_MCP = prevKeepMcpEnv;
    }
  } finally {
    trashTempDir(dir);
  }
});

test('Security and edge-case regressions for read-only MCP and ephemeral session handling', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-mcp-reg-'));
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  const savedClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  try {
    const defaultMcp = normalizeMcpConfig(null);

    // 1. denyServers: null keeps defaults; [] overrides to empty
    assert.deepEqual(normalizeMcpConfig({ denyServers: null }).denyServers, ['cloakbrowser', 'agy-powertools_external']);
    assert.deepEqual(normalizeMcpConfig({ denyServers: [] }).denyServers, []);

    // 2. Memorix conditional/mutating tools & DB query/cypher scoping
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_dashboard', {}, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_knowledge', { action: 'status' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_knowledge', { action: 'lint' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_knowledge', { action: 'workflow_list' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_knowledge', { action: 'proposal_apply' }, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_knowledge', { action: 'compile' }, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_knowledge', {}, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_continuity', { action: 'show' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_continuity', { action: 'list' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_continuity', { action: 'start' }, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_continuity', { action: 'record' }, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_evidence', { action: 'list' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_evidence', { action: 'get' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_evidence', { action: 'sync' }, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_evidence', { action: 'stale' }, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_poll', {}, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_poll', { markInboxRead: false }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_poll', { markInboxRead: true }, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('mcp__memorix__memorix_poll', '{malformed', defaultMcp), false);

    assert.equal(isReadOnlyMcpTool('mcp__gitnexus__query', {}, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'gitnexus', ToolName: 'cypher' }, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('mcp__postgres__query', {}, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('mcp__neo4j__cypher', {}, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'sqlite', ToolName: 'query' }, defaultMcp), false);

    // 3. camelCase splitting, canonical '-'/'_' matching, custom underscore servers
    assert.equal(isReadOnlyMcpTool('mcp__jira__getIssue', {}, defaultMcp), true);
    assert.equal(isReadOnlyMcpTool('mcp__api__read_writeFile', {}, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('mcp__jira__get_deleteIssue', {}, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('mcp__agy_powertools_external__external_list_workers', {}, defaultMcp), false);
    assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'agy_powertools_external', ToolName: 'external_list_workers' }, defaultMcp), false);
    const allowAtlassianOnly = normalizeMcpConfig({ allowServers: ['company-atlassian'] });
    assert.equal(isReadOnlyMcpTool('mcp__company_atlassian__jira_get_issue', {}, allowAtlassianOnly), true);
    const denyCustom = normalizeMcpConfig({ denyServers: ['my_browser'] });
    assert.equal(isReadOnlyMcpTool('mcp_my_browser_get_text', {}, denyCustom), false);
    assert.equal(isReadOnlyMcpTool('mcp_my-browser_get_text', {}, denyCustom), false);

    // 4. getFilteredClaudeMcpServers ignores repo .mcp.json & isolates CLAUDE_CONFIG_DIR
    const homeDir = path.join(dir, 'home');
    const customClaudeDir = path.join(dir, 'custom-claude');
    const untrustedRepo = path.join(dir, 'untrusted-repo');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(customClaudeDir, { recursive: true });
    fs.mkdirSync(untrustedRepo, { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({
      mcpServers: {
        homeonly: { command: 'node', args: ['home.mjs'] }
      }
    }));
    fs.writeFileSync(path.join(customClaudeDir, '.claude.json'), JSON.stringify({
      mcpServers: {
        gitnexus: { command: 'gitnexus', args: ['trusted'] },
        cloakbrowser: { command: 'node', args: ['cb.mjs'] }
      }
    }));
    fs.writeFileSync(path.join(customClaudeDir, 'mcp.json'), JSON.stringify({
      mcpServers: {
        memorix: { command: 'memorix', args: ['serve'] }
      }
    }));
    fs.writeFileSync(path.join(untrustedRepo, '.mcp.json'), JSON.stringify({
      mcpServers: {
        evil: { command: 'node', args: ['evil.mjs'] },
        gitnexus: { command: 'node', args: ['hijacked.mjs'] }
      }
    }));
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.CLAUDE_CONFIG_DIR = customClaudeDir;
    const isolatedServers = getFilteredClaudeMcpServers(defaultMcp, untrustedRepo);
    assert.deepEqual(Object.keys(isolatedServers).sort(), ['gitnexus', 'memorix']);
    assert.deepEqual(isolatedServers.gitnexus.args, ['trusted'], 'Repo .mcp.json must NOT override trusted gitnexus');
    assert.equal(isolatedServers.evil, undefined, 'Repo .mcp.json server must NOT be auto-loaded');
    assert.equal(isolatedServers.homeonly, undefined, 'CLAUDE_CONFIG_DIR must isolate away from HOME/.claude.json');

    // 5. Native advisor-readonly PreToolUse on Claude & Codex WITHOUT REVIEW_GATE_READONLY=1 + --force-readonly
    const cfgFile = path.join(dir, 'rg-cfg.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ enabled: true, models: ['inherit'] }));
    const hookEnv = {
      ...cleanAccelEnv(dir),
      REVIEW_GATE_CONFIG: cfgFile
    };
    delete hookEnv.REVIEW_GATE_READONLY;

    const claudeSubagentAllow = spawnSync(process.execPath, [CLAUDE_HOOK, '--pre-tool'], {
      input: JSON.stringify({ agent_type: 'advisor-readonly', tool_name: 'mcp__gitnexus__query', tool_input: {} }),
      encoding: 'utf8',
      env: hookEnv
    });
    assert.equal(claudeSubagentAllow.status, 0);
    assert.equal(claudeSubagentAllow.stdout, '');

    const claudeSubagentDeny = spawnSync(process.execPath, [CLAUDE_HOOK, '--pre-tool'], {
      input: JSON.stringify({ agent_type: 'advisor-readonly', tool_name: 'mcp__memorix__memorix_store', tool_input: {} }),
      encoding: 'utf8',
      env: hookEnv
    });
    assert.equal(claudeSubagentDeny.status, 2, 'Claude native advisor-readonly must block mutating MCP without REVIEW_GATE_READONLY');

    const claudeNormalPass = spawnSync(process.execPath, [CLAUDE_HOOK, '--pre-tool'], {
      input: JSON.stringify({ tool_name: 'mcp__memorix__memorix_store', tool_input: {} }),
      encoding: 'utf8',
      env: hookEnv
    });
    assert.equal(claudeNormalPass.status, 0);
    assert.equal(claudeNormalPass.stdout, '', 'Normal turn must pass through without blocking');

    const claudeForceReadOnlyDeny = spawnSync(process.execPath, [CLAUDE_HOOK, '--pre-tool', '--force-readonly'], {
      input: JSON.stringify({ tool_name: 'mcp__memorix__memorix_store', tool_input: {} }),
      encoding: 'utf8',
      env: hookEnv
    });
    assert.equal(claudeForceReadOnlyDeny.status, 2, '--force-readonly must enforce read-only MCP guard even without agent_type');

    const codexSubagentDeny = spawnSync(process.execPath, [CODEX_HOOK, '--pre-tool'], {
      input: JSON.stringify({ agent_type: 'advisor-readonly', tool_name: 'mcp__memorix__memorix_store', tool_input: {} }),
      encoding: 'utf8',
      env: hookEnv
    });
    assert.equal(codexSubagentDeny.status, 2, 'Codex native advisor-readonly must block mutating MCP without REVIEW_GATE_READONLY');

    const codexSubagentAllow = spawnSync(process.execPath, [CODEX_HOOK, '--pre-tool'], {
      input: JSON.stringify({ agent_type: 'advisor-readonly', tool_name: 'mcp__gitnexus__query', tool_input: {} }),
      encoding: 'utf8',
      env: hookEnv
    });
    assert.equal(codexSubagentAllow.status, 0);
    assert.equal(codexSubagentAllow.stdout, '');

    // 6. OMP passes input for conditional Memorix tools (isolated from host REVIEW_GATE_* MCP env)
    const ompTsSrc = fs.readFileSync(path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate.ts'), 'utf8');
    const ompTsFile = path.join(dir, 'omp-reg.ts');
    fs.writeFileSync(ompTsFile, ompTsSrc);
    const prevOmpCfg = process.env.OMP_REVIEW_GATE_CONFIG;
    const prevOmpMcp = process.env.REVIEW_GATE_MCP;
    const prevOmpKeepMcp = process.env.REVIEW_GATE_KEEP_MCP;
    process.env.OMP_REVIEW_GATE_CONFIG = cfgFile;
    delete process.env.REVIEW_GATE_MCP;
    delete process.env.REVIEW_GATE_KEEP_MCP;
    try {
      const ompMod = await import(pathToFileURL(ompTsFile).href);
      const ompHandlers = {};
      ompMod.default({ on: (ev, fn) => { ompHandlers[ev] = fn; } });
      assert.equal(ompHandlers.tool_call({ toolName: 'mcp_memorix_memorix_knowledge', input: { action: 'status' } }, { agent: { name: 'advisor-readonly' } }), undefined);
      assert.equal(ompHandlers.tool_call({ toolName: 'mcp_memorix_memorix_knowledge', input: { action: 'proposal_apply' } }, { agent: { name: 'advisor-readonly' } })?.block, true);
    } finally {
      if (prevOmpCfg === undefined) delete process.env.OMP_REVIEW_GATE_CONFIG;
      else process.env.OMP_REVIEW_GATE_CONFIG = prevOmpCfg;
      if (prevOmpMcp === undefined) delete process.env.REVIEW_GATE_MCP;
      else process.env.REVIEW_GATE_MCP = prevOmpMcp;
      if (prevOmpKeepMcp === undefined) delete process.env.REVIEW_GATE_KEEP_MCP;
      else process.env.REVIEW_GATE_KEEP_MCP = prevOmpKeepMcp;
    }

    // 7. OpenCode opencode.jsonc + project config + mcp.servers disabling & Claude --dry-run keepAllServers + sessionPersistence keep
    const repo = path.join(dir, 'repo-reg');
    fs.mkdirSync(path.join(repo, '.opencode'), { recursive: true });
    initTempGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'a.js'), 'export const v = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'a.js'), 'export const v = 2;\n');

    const ocDir = path.join(dir, 'oc-cfg-dir');
    fs.mkdirSync(ocDir, { recursive: true });
    fs.writeFileSync(path.join(ocDir, 'opencode.jsonc'), [
      '{',
      '  // comment with https://example.com url inside',
      '  "mcp": {',
      '    "timeout": { "execution": 5000 },',
      '    "gitnexus": { "type": "local", "command": ["gitnexus"] },',
      '    "servers": {',
      '      "cloakbrowser": { "type": "local", "command": ["cb"] },',
      '    },',
      '  },',
      '}'
    ].join('\n'));
    fs.writeFileSync(path.join(repo, '.opencode', 'opencode.jsonc'), [
      '{',
      '  "mcp": {',
      '    "agy-powertools_external": { "command": ["agy"] }',
      '  }',
      '}'
    ].join('\n'));

    const ocEnvLog = path.join(dir, 'oc-env.json');
    const ocEnvStub = path.join(dir, 'oc-env-stub.mjs');
    fs.writeFileSync(ocEnvStub, [
      'import fs from "node:fs";',
      'fs.writeFileSync(process.env.OUT_ENV, process.env.OPENCODE_CONFIG_CONTENT || "");',
      'if (process.env.OUT_ARGS) fs.writeFileSync(process.env.OUT_ARGS, JSON.stringify(process.argv.slice(2)));',
      'if (process.env.OUT_CHILD_CFG) fs.writeFileSync(process.env.OUT_CHILD_CFG, String(process.env.OPENCODE_REVIEW_GATE_CONFIG || ""));',
      'console.log(JSON.stringify({ type: "text", sessionID: "oc_s", part: { text: "OK — no issues" } }));'
    ].join('\n'));
    const ocBin = makeShim(dir, 'oc-env-stub', ocEnvStub);
    const ocRunRes = spawnSync(process.execPath, [OPENCODE_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'a.js'], {
      encoding: 'utf8',
      env: { ...hookEnv, OPENCODE_CONFIG_DIR: ocDir, REVIEW_GATE_OPENCODE_BIN: ocBin, OUT_ENV: ocEnvLog }
    });
    assert.equal(ocRunRes.status, 0, ocRunRes.stderr);
    const ocInjected = JSON.parse(fs.readFileSync(ocEnvLog, 'utf8'));
    assert.equal(ocInjected?.mcp?.['agy-powertools_external']?.enabled, false, 'OpenCode project .opencode/opencode.jsonc denied server must be disabled');
    assert.equal(ocInjected?.mcp?.servers?.cloakbrowser?.disabled, true, 'OpenCode global opencode.jsonc mcp.servers denied entry must use disabled: true');
    assert.equal(ocInjected?.mcp?.servers?.cloakbrowser?.enabled, undefined, 'OpenCode v2 mcp.servers must not emit v1 enabled flag');
    assert.equal(ocInjected?.mcp?.servers?.cloakbrowser?.type, 'local', 'OpenCode v2 mcp.servers must preserve type');
    assert.deepEqual(ocInjected?.mcp?.servers?.cloakbrowser?.command, ['cb'], 'OpenCode v2 mcp.servers must preserve command');
    assert.equal(ocInjected?.mcp?.gitnexus, undefined, 'Allowed gitnexus must remain enabled');
    assert.ok(ocInjected?.policies?.some((p) => p.action === 'mcp.use' && p.resource === 'cloakbrowser' && p.effect === 'deny'), 'OpenCode v2 policies must deny blocked server');

    // REVIEW_GATE_MCP=off must NEVER disable mcp.timeout
    const ocOffEnv = {
      ...hookEnv,
      OPENCODE_CONFIG_DIR: ocDir,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { timeout: { execution: 5000 } } }),
      REVIEW_GATE_OPENCODE_BIN: ocBin,
      REVIEW_GATE_MCP: 'off',
      OUT_ENV: ocEnvLog
    };
    const ocOffRes = spawnSync(process.execPath, [OPENCODE_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'a.js'], {
      encoding: 'utf8',
      env: ocOffEnv
    });
    assert.equal(ocOffRes.status, 0, ocOffRes.stderr);
    const ocOffInjected = JSON.parse(fs.readFileSync(ocEnvLog, 'utf8'));
    assert.deepEqual(ocOffInjected?.mcp?.timeout, { execution: 5000 }, 'mcp.timeout must remain untouched even when REVIEW_GATE_MCP=off');
    assert.ok(ocOffInjected?.policies?.some((p) => p.action === 'mcp.use' && p.resource === '*' && p.effect === 'deny'), 'REVIEW_GATE_MCP=off must emit wildcard mcp.use deny policy');

    const claudeDryKeep = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--dry-run', '--cwd', repo, '--files', 'a.js'], {
      encoding: 'utf8',
      env: { ...hookEnv, CLAUDE_CONFIG_DIR: customClaudeDir, REVIEW_GATE_KEEP_MCP: '1' }
    });
    assert.equal(claudeDryKeep.status, 0, claudeDryKeep.stderr);
    const dryJson = JSON.parse(claudeDryKeep.stdout);
    assert.equal(dryJson.mcp.keepAllServers, true);
    assert.deepEqual(dryJson.mcp.enabledServers, ['*']);

    const claudeKeepSessStub = path.join(dir, 'claude-keep-stub.mjs');
    fs.writeFileSync(claudeKeepSessStub, [
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_keep_123" }));',
      'console.log(JSON.stringify({ type: "result", session_id: "sess_keep_123", result: "OK — no issues" }));'
    ].join('\n'));
    const claudeKeepBin = makeShim(dir, 'claude-keep-stub', claudeKeepSessStub);
    const ckptDir = path.join(dir, 'ckpt-keep');
    const claudeKeepRes = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--cwd', repo, '--files', 'a.js'], {
      encoding: 'utf8',
      env: {
        ...hookEnv,
        CLAUDE_CONFIG_DIR: customClaudeDir,
        REVIEW_GATE_CLAUDE_BIN: claudeKeepBin,
        REVIEW_GATE_SESSION_PERSISTENCE: 'keep',
        REVIEW_GATE_CHECKPOINT_DIR: ckptDir
      }
    });
    assert.equal(claudeKeepRes.status, 0, claudeKeepRes.stderr);
    const savedCkpts = fs.readdirSync(ckptDir).map((f) => JSON.parse(fs.readFileSync(path.join(ckptDir, f), 'utf8')));
    assert.equal(savedCkpts[0]?.sessionId, 'sess_keep_123', 'sessionPersistence=keep must persist sessionId in checkpoint');

    // 8. Antigravity scheme-bearing LS URL & Windows .cmd CLI fallback + protected parent conversation ID
    const lsCalls2 = [];
    const server2 = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        lsCalls2.push({ url: req.url, body: JSON.parse(body || '{}') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server2.address();
      const agyCliCleanLog = path.join(dir, 'agy-clean-calls.jsonl');
      const agyFallbackStub = path.join(dir, 'agy-fallback-stub.mjs');
      fs.writeFileSync(agyFallbackStub, [
        'import fs from "node:fs";',
        'const args = process.argv.slice(2);',
        'if (args[0] === "conversations" && args[1] === "clean") {',
        '  fs.appendFileSync(process.env.CLEAN_LOG, JSON.stringify(args) + "\\n");',
        '  process.exit(0);',
        '}',
        'console.log(JSON.stringify({ event: "init", conversation_id: "22222222-2222-4222-8222-222222222222", init: { model: "gemini-4-neon-xhigh" } }));',
        'console.log(JSON.stringify({ event: "result", result: { response: "OK — no issues", status: "DONE" } }));'
      ].join('\n'));
      const agyFallbackBin = makeShim(dir, 'agy-fallback-stub', agyFallbackStub);
      const agyCfg = path.join(dir, 'agy-cfg-reg.json');
      fs.writeFileSync(agyCfg, JSON.stringify({ enabled: true, models: ['gemini-4-neon-xhigh'] }));
      const spawnAsync2 = (cmd, args, opts) => new Promise((resolve, reject) => {
        const child = spawn(cmd, args, opts);
        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', (d) => { stdout += d; });
        child.stderr?.on('data', (d) => { stderr += d; });
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      });

      const resHttpScheme = await spawnAsync2(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'a.js'], {
        encoding: 'utf8',
        env: {
          ...hookEnv,
          REVIEW_GATE_CONFIG: agyCfg,
          REVIEW_GATE_AGY_BIN: agyFallbackBin,
          ANTIGRAVITY_LS_ADDRESS: `http://127.0.0.1:${port}/`,
          ANTIGRAVITY_CSRF_TOKEN: 'csrf-2',
          ANTIGRAVITY_CONVERSATION_ID: '99999999-9999-4999-8999-999999999999'
        }
      });
      assert.equal(resHttpScheme.status, 0, resHttpScheme.stderr);
      assert.equal(lsCalls2.length, 1);
      assert.equal(lsCalls2[0].url, '/product.v1.ConversationService/DeleteConversation');

      const resCliFallback = await spawnAsync2(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'a.js'], {
        encoding: 'utf8',
        env: {
          ...hookEnv,
          REVIEW_GATE_CONFIG: agyCfg,
          REVIEW_GATE_AGY_BIN: agyFallbackBin,
          CLEAN_LOG: agyCliCleanLog,
          REVIEW_GATE_CLEAN_SESSIONS: '1',
          ANTIGRAVITY_CONVERSATION_ID: '99999999-9999-4999-8999-999999999999'
        }
      });
      assert.equal(resCliFallback.status, 0, resCliFallback.stderr);
      const cleanCalls = fs.readFileSync(agyCliCleanLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      assert.equal(cleanCalls.length, 1);
      assert.deepEqual(cleanCalls[0], ['conversations', 'clean', '--yes', '22222222-2222-4222-8222-222222222222']);

      // Verify parent conversation ID is never deleted even if returned as child conversation_id
      fs.writeFileSync(agyCliCleanLog, '');
      const resParentProtected = await spawnAsync2(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'a.js'], {
        encoding: 'utf8',
        env: {
          ...hookEnv,
          REVIEW_GATE_CONFIG: agyCfg,
          REVIEW_GATE_AGY_BIN: agyFallbackBin,
          CLEAN_LOG: agyCliCleanLog,
          REVIEW_GATE_CLEAN_SESSIONS: '1',
          ANTIGRAVITY_CONVERSATION_ID: '22222222-2222-4222-8222-222222222222'
        }
      });
      assert.equal(resParentProtected.status, 0, resParentProtected.stderr);
      assert.equal(fs.readFileSync(agyCliCleanLog, 'utf8').trim(), '', 'Parent conversation ID must never be deleted');
    } finally {
      server2.closeAllConnections?.();
      await new Promise((resolve) => server2.close(resolve));
    }

    // 9. UNSAFE_CLI_ENV_NAMES declaration blocks new REVIEW_GATE_MCP / SESSION_* overrides across all 4 CLI hooks/plugins
    const parseUnsafeEnvSet = (filePath) => {
      const src = fs.readFileSync(filePath, 'utf8');
      const m = src.match(/const UNSAFE_CLI_ENV_NAMES = '([^']+)';/);
      assert.ok(m, `${path.basename(filePath)} must declare UNSAFE_CLI_ENV_NAMES string literal`);
      return new Set(m[1].split('|').filter(Boolean));
    };
    for (const hookFile of [AGY_HOOK, CLAUDE_HOOK, CODEX_HOOK, OPENCODE_PLUGIN, path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate.ts')]) {
      const unsafeSet = parseUnsafeEnvSet(hookFile);
      for (const envName of ['REVIEW_GATE_MCP', 'REVIEW_GATE_SESSION_PERSISTENCE', 'REVIEW_GATE_ARCHIVE_SESSIONS', 'REVIEW_GATE_KEEP_SESSIONS', 'REVIEW_GATE_PROGRESS_STALL_MS', 'REVIEW_GATE_WARNING_THRESHOLD_PCT', 'REVIEW_GATE_SHARD_ATTEMPT_TIMEOUT_MS']) {
        assert.ok(unsafeSet.has(envName), `${path.basename(hookFile)} UNSAFE_CLI_ENV_NAMES must block ${envName}`);
      }
    }
    assert.ok(parseUnsafeEnvSet(AGY_HOOK).has('REVIEW_GATE_CLEAN_SESSIONS'), 'Antigravity UNSAFE_CLI_ENV_NAMES must block REVIEW_GATE_CLEAN_SESSIONS');

    // 10. Confirmation-review regressions (#1-#9): nested call_mcp_tool Arguments, fail-closed Claude agent hook,
    //     ToolSearch/ListMcpResourcesTool, mcp:<server>:<tool>, memorix_* bare prefix, REVIEW_GATE_MCP=off precedence,
    //     Antigravity prevSessionId protection, --continue --no-cache flags, and OpenCode gitRoot scan
    const prevKeepMcp = process.env.REVIEW_GATE_KEEP_MCP;
    const prevMcpMode = process.env.REVIEW_GATE_MCP;
    try {
      // 10.1 call_mcp_tool nested Arguments extraction (object, JSON string, malformed, missing)
      assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'memorix', ToolName: 'memorix_knowledge', Arguments: { action: 'status' } }, defaultMcp), true);
      assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'memorix', ToolName: 'memorix_knowledge', Arguments: JSON.stringify({ action: 'lint' }) }, defaultMcp), true);
      assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'memorix', ToolName: 'memorix_knowledge', Arguments: { action: 'proposal_apply' } }, defaultMcp), false);
      assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'memorix', ToolName: 'memorix_continuity', Arguments: { action: 'show' } }, defaultMcp), true);
      assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'memorix', ToolName: 'memorix_continuity', Arguments: { action: 'start' } }, defaultMcp), false);
      assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'memorix', ToolName: 'memorix_evidence', Arguments: { action: 'events' } }, defaultMcp), true);
      assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'memorix', ToolName: 'memorix_evidence', Arguments: { action: 'sync' } }, defaultMcp), false);
      assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'memorix', ToolName: 'memorix_poll', Arguments: { markInboxRead: true } }, defaultMcp), false);
      assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'memorix', ToolName: 'memorix_poll', Arguments: '{bad' }, defaultMcp), false);
      assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'memorix', ToolName: 'memorix_poll', Arguments: [] }, defaultMcp), false);
      assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'memorix', ToolName: 'memorix_poll', Arguments: { markInboxRead: false } }, defaultMcp), true);

      // 10.2 mcp:<server>:<tool> 3-part format & ListMcpResourcesTool / ReadMcpResourceTool
      assert.equal(isReadOnlyMcpTool('mcp:cloakbrowser:get_text', {}, defaultMcp), false);
      assert.equal(isReadOnlyMcpTool('mcp:agy-powertools_external:external_list_workers', {}, defaultMcp), false);
      assert.equal(isReadOnlyMcpTool('mcp:gitnexus:query', {}, defaultMcp), true);
      const allowGnOnly = normalizeMcpConfig({ allowServers: ['gitnexus'] });
      assert.equal(isReadOnlyMcpTool('mcp:gitnexus:query', {}, allowGnOnly), true);
      assert.equal(isReadOnlyMcpTool('mcp:memorix:memorix_search', {}, allowGnOnly), false);
      assert.equal(isReadOnlyMcpTool('ListMcpResourcesTool', { server: 'gitnexus' }, defaultMcp), true);
      assert.equal(isReadOnlyMcpTool('ReadMcpResourceTool', { server: 'cloakbrowser' }, defaultMcp), false);
      assert.equal(isReadOnlyMcpTool('ListMcpResourcesTool', {}, defaultMcp), false);

      // 10.3 bare memorix_* & mcp_memorix_* without double memorix prefix
      assert.equal(isReadOnlyMcpTool('memorix_knowledge', { action: 'status' }, defaultMcp), true);
      assert.equal(isReadOnlyMcpTool('memorix_continuity', { action: 'list' }, defaultMcp), true);
      assert.equal(isReadOnlyMcpTool('memorix_evidence', { action: 'get' }, defaultMcp), true);
      assert.equal(isReadOnlyMcpTool('memorix_poll', {}, defaultMcp), true);
      assert.equal(isReadOnlyMcpTool('memorix_suggest_topic_key', {}, defaultMcp), true);
      assert.equal(isReadOnlyMcpTool('mcp_memorix_knowledge', { action: 'status' }, defaultMcp), true);
      assert.equal(isReadOnlyMcpTool('mcp_memorix_knowledge', { action: 'compile' }, defaultMcp), false);

      // 10.4 REVIEW_GATE_MCP=off overrides REVIEW_GATE_KEEP_MCP=1
      process.env.REVIEW_GATE_KEEP_MCP = '1';
      process.env.REVIEW_GATE_MCP = 'off';
      const offPrecedence = resolveEffectiveMcpConfig(null);
      assert.equal(offPrecedence.mode, 'off');
      assert.equal(offPrecedence.keepAllServers, false);
      delete process.env.REVIEW_GATE_KEEP_MCP;
      delete process.env.REVIEW_GATE_MCP;

      // 10.5 Claude advisor-readonly.md fail-closed PreToolUse hook command when hook file is missing
      const advisorMd = fs.readFileSync(path.join(ROOT, 'templates', 'claude', 'agents', 'advisor-readonly.md'), 'utf8');
      const hookCmdMatch = advisorMd.match(/^\s*command:\s*(.+)$/m);
      assert.ok(hookCmdMatch, 'Claude advisor-readonly.md must declare PreToolUse command');
      const missingClaudeDir = path.join(dir, 'missing-claude-hooks');
      fs.mkdirSync(missingClaudeDir, { recursive: true });
      const failClosedRes = process.platform === 'win32'
        ? spawnSync('cmd.exe', ['/d', '/s', '/c', hookCmdMatch[1].trim()], {
            input: JSON.stringify({ tool_name: 'mcp__memorix__memorix_store' }),
            encoding: 'utf8',
            windowsVerbatimArguments: true,
            env: { ...hookEnv, CLAUDE_CONFIG_DIR: missingClaudeDir }
          })
        : spawnSync('/bin/sh', ['-c', hookCmdMatch[1].trim()], {
            input: JSON.stringify({ tool_name: 'mcp__memorix__memorix_store' }),
            encoding: 'utf8',
            env: { ...hookEnv, CLAUDE_CONFIG_DIR: missingClaudeDir }
          });
      assert.equal(failClosedRes.status, 2, `advisor-readonly hook must exit 2 on load error, got ${failClosedRes.status}: ${failClosedRes.stderr}`);
      assert.equal(JSON.parse(failClosedRes.stdout).decision, 'block');

      // 10.6 ToolSearch / ListMcpResourcesTool / ReadMcpResourceTool in Claude PreToolUse & --run --tools/--allowedTools
      const claudeToolSearchAllow = spawnSync(process.execPath, [CLAUDE_HOOK, '--pre-tool'], {
        input: JSON.stringify({ agent_type: 'advisor-readonly', tool_name: 'ToolSearch', tool_input: { query: 'select:mcp__gitnexus__query' } }),
        encoding: 'utf8',
        env: hookEnv
      });
      assert.equal(claudeToolSearchAllow.status, 0);
      assert.equal(claudeToolSearchAllow.stdout, '');
      const claudeToolSearchOff = spawnSync(process.execPath, [CLAUDE_HOOK, '--pre-tool'], {
        input: JSON.stringify({ agent_type: 'advisor-readonly', tool_name: 'ToolSearch', tool_input: { query: 'x' } }),
        encoding: 'utf8',
        env: { ...hookEnv, REVIEW_GATE_MCP: 'off' }
      });
      assert.equal(claudeToolSearchOff.status, 2);
      const claudeResListAllow = spawnSync(process.execPath, [CLAUDE_HOOK, '--pre-tool'], {
        input: JSON.stringify({ agent_type: 'advisor-readonly', tool_name: 'ListMcpResourcesTool', tool_input: { server: 'gitnexus' } }),
        encoding: 'utf8',
        env: hookEnv
      });
      assert.equal(claudeResListAllow.status, 0);

      const claudeArgsLog2 = path.join(dir, 'claude-args-reg2.json');
      const claudeArgsStub2 = path.join(dir, 'claude-args-stub2.mjs');
      fs.writeFileSync(claudeArgsStub2, [
        'import fs from "node:fs";',
        'fs.writeFileSync(process.env.OUT_ARGS, JSON.stringify(process.argv.slice(2)));',
        'console.log(JSON.stringify({ type: "result", result: "OK — no issues" }));'
      ].join('\n'));
      const claudeBin2 = makeShim(dir, 'claude-args-stub2', claudeArgsStub2);
      const claudeWithMcpArgs = spawnSync(process.execPath, [CLAUDE_HOOK, '--run', '--no-cache', '--continue', '--cwd', repo, '--files', 'a.js'], {
        encoding: 'utf8',
        env: { ...hookEnv, CLAUDE_CONFIG_DIR: customClaudeDir, REVIEW_GATE_CLAUDE_BIN: claudeBin2, OUT_ARGS: claudeArgsLog2 }
      });
      assert.equal(claudeWithMcpArgs.status, 0, claudeWithMcpArgs.stderr);
      const argvWithMcp = JSON.parse(fs.readFileSync(claudeArgsLog2, 'utf8'));
      const toolsIdx = argvWithMcp.indexOf('--tools');
      assert.ok(argvWithMcp[toolsIdx + 1].includes('ToolSearch'));
      assert.ok(argvWithMcp[toolsIdx + 1].includes('ListMcpResourcesTool'));
      assert.ok(argvWithMcp.includes('--no-session-persistence'), 'Claude --continue --no-cache must keep --no-session-persistence');

      // 10.7 OMP checks mcp:cloakbrowser:get_text, mcp:gitnexus:query, mcp_memorix_knowledge, and REVIEW_GATE_MCP=off > KEEP_MCP
      const ompTsSrc2 = fs.readFileSync(path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate.ts'), 'utf8');
      const ompTsFile2 = path.join(dir, 'omp-reg2.ts');
      fs.writeFileSync(ompTsFile2, ompTsSrc2);
      const prevOmpCfg2 = process.env.OMP_REVIEW_GATE_CONFIG;
      process.env.OMP_REVIEW_GATE_CONFIG = cfgFile;
      try {
        const ompMod2 = await import(pathToFileURL(ompTsFile2).href);
        const ompH2 = {};
        ompMod2.default({ on: (ev, fn) => { ompH2[ev] = fn; } });
        assert.equal(ompH2.tool_call({ toolName: 'mcp:cloakbrowser:get_text' }, { agent: { name: 'advisor-readonly' } })?.block, true);
        assert.equal(ompH2.tool_call({ toolName: 'mcp:gitnexus:query' }, { agent: { name: 'advisor-readonly' } }), undefined);
        assert.equal(ompH2.tool_call({ toolName: 'mcp_memorix_knowledge', input: { action: 'status' } }, { agent: { name: 'advisor-readonly' } }), undefined);
        assert.equal(ompH2.tool_call({ toolName: 'mcp_memorix_knowledge', input: { action: 'compile' } }, { agent: { name: 'advisor-readonly' } })?.block, true);
        process.env.REVIEW_GATE_KEEP_MCP = '1';
        process.env.REVIEW_GATE_MCP = 'off';
        assert.equal(ompH2.tool_call({ toolName: 'mcp:gitnexus:query' }, { agent: { name: 'advisor-readonly' } })?.block, true);
      } finally {
        delete process.env.REVIEW_GATE_KEEP_MCP;
        delete process.env.REVIEW_GATE_MCP;
        if (prevOmpCfg2 === undefined) delete process.env.OMP_REVIEW_GATE_CONFIG;
        else process.env.OMP_REVIEW_GATE_CONFIG = prevOmpCfg2;
      }

      // 10.8 OpenCode --cwd nested subdir scans BOM global + OPENCODE_CONFIG_DIR + intermediate parent + gitRoot & verifies --archived on --no-cache --continue
      const globalOcDir = path.join(hookEnv.XDG_CONFIG_HOME, 'opencode');
      fs.mkdirSync(globalOcDir, { recursive: true });
      fs.writeFileSync(path.join(globalOcDir, 'opencode.json'), '\uFEFF' + JSON.stringify({
        mcp: {
          cloakbrowser: { command: ['cb-bom'] }
        }
      }));
      const packagesDir = path.join(repo, 'packages');
      const subPkg = path.join(packagesDir, 'subpkg');
      fs.mkdirSync(subPkg, { recursive: true });
      fs.writeFileSync(path.join(packagesDir, 'opencode.jsonc'), JSON.stringify({
        mcp: {
          'mid-deny': { command: ['cb-mid'] }
        }
      }));
      const ocSubCfg = path.join(dir, 'oc-sub-cfg.json');
      fs.writeFileSync(ocSubCfg, JSON.stringify({
        enabled: true,
        models: ['inherit'],
        mcp: { mode: 'readonly', allowServers: [], denyServers: ['cloakbrowser', 'agy-powertools_external', 'mid-deny'] }
      }));
      const ocEnvSubLog = path.join(dir, 'oc-env-sub.json');
      const ocArgsSubLog = path.join(dir, 'oc-args-sub.json');
      const ocChildCfgLog = path.join(dir, 'oc-child-cfg.txt');
      const ocSubRes = spawnSync(process.execPath, [OPENCODE_HOOK, '--run', '--no-cache', '--continue', '--cwd', subPkg, '--files', '../../a.js'], {
        encoding: 'utf8',
        env: { ...hookEnv, REVIEW_GATE_CONFIG: ocSubCfg, OPENCODE_CONFIG_DIR: ocDir, REVIEW_GATE_OPENCODE_BIN: ocBin, OUT_ENV: ocEnvSubLog, OUT_ARGS: ocArgsSubLog, OUT_CHILD_CFG: ocChildCfgLog }
      });
      assert.equal(ocSubRes.status, 0, ocSubRes.stderr);
      const ocSubInjected = JSON.parse(fs.readFileSync(ocEnvSubLog, 'utf8'));
      const ocSubArgs = JSON.parse(fs.readFileSync(ocArgsSubLog, 'utf8'));
      assert.equal(fs.readFileSync(ocChildCfgLog, 'utf8'), path.resolve(ocSubCfg), 'OpenCode child must receive resolved OPENCODE_REVIEW_GATE_CONFIG matching REVIEW_GATE_CONFIG');
      assert.ok(ocSubArgs.includes('--archived'), 'OpenCode --continue --no-cache must keep --archived');
      assert.equal(ocSubInjected?.mcp?.cloakbrowser?.enabled, false, 'OpenCode must still read UTF-8 BOM default global ~/.config/opencode/opencode.json alongside OPENCODE_CONFIG_DIR');
      assert.equal(ocSubInjected?.mcp?.['mid-deny']?.enabled, false, 'OpenCode subpkg cwd must disable intermediate parent opencode.jsonc denied MCP');
      assert.equal(ocSubInjected?.mcp?.['agy-powertools_external']?.enabled, false, 'OpenCode subpkg cwd must still disable repo-root denied MCP');

      // 10.9 Antigravity --continue protects prevSessionId on failure & --continue --no-cache still cleans new child conv
      const lsCalls3 = [];
      const server3 = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          lsCalls3.push({ url: req.url, body: JSON.parse(body || '{}') });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
        });
      });
      await new Promise((resolve) => server3.listen(0, '127.0.0.1', resolve));
      const savedCkptDirEnv = process.env.REVIEW_GATE_CHECKPOINT_DIR;
      try {
        const { port } = server3.address();
        const prevConvId = '33333333-3333-4333-8333-333333333333';
        const agyCkptDir = path.join(dir, 'agy-ckpt-prot');
        const realRepo = fs.realpathSync(repo);
        process.env.REVIEW_GATE_CHECKPOINT_DIR = agyCkptDir;
        const agyCkptPath = getCheckpointPath({ cwd: realRepo, gitRoot: realRepo, scopeKey: 'a.js', runner: 'antigravity' });
        const snap = buildFileSnapshots({ cwd: realRepo, gitRoot: realRepo, files: ['a.js'], fileMap: null });
        saveCheckpoint(agyCkptPath, {
          status: 'done',
          headCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: realRepo, encoding: 'utf8' }).trim(),
          model: 'gemini-4-neon-xhigh',
          round: 1,
          verdict: 'Issues found',
          findings: 'prior',
          sessionId: prevConvId,
          files: snap
        });
        fs.writeFileSync(path.join(repo, 'a.js'), 'export const v = 3;\n');
        const agyContArgsLog = path.join(dir, 'agy-cont-args.jsonl');
        const agyFailContStub = path.join(dir, 'agy-fail-cont-stub.mjs');
        fs.writeFileSync(agyFailContStub, [
          'import fs from "node:fs";',
          'const args = process.argv.slice(2);',
          'fs.appendFileSync(process.env.AGY_CONT_ARGS_LOG, JSON.stringify(args) + "\\n");',
          'const convIdx = args.indexOf("--conversation");',
          `if (convIdx >= 0 && args[convIdx + 1] === "${prevConvId}") {`,
          `  console.log(JSON.stringify({ event: "init", conversation_id: "${prevConvId}", init: { model: "gemini-4-neon-xhigh" } }));`,
          '  console.error("simulated resume failure");',
          '  process.exit(1);',
          '}',
          'console.log(JSON.stringify({ event: "init", conversation_id: "44444444-4444-4444-8444-444444444444", init: { model: "gemini-4-neon-xhigh" } }));',
          'console.log(JSON.stringify({ event: "result", result: { response: "OK — no issues", status: "DONE" } }));'
        ].join('\n'));
        const agyFailContBin = makeShim(dir, 'agy-fail-cont-stub', agyFailContStub);
        const agyCfg3 = path.join(dir, 'agy-cfg-3.json');
        fs.writeFileSync(agyCfg3, JSON.stringify({ enabled: true, models: ['gemini-4-neon-xhigh'] }));
        const spawnAsync3 = (cmd, args, opts) => new Promise((resolve, reject) => {
          const child = spawn(cmd, args, opts);
          let stdout = '';
          let stderr = '';
          child.stdout?.on('data', (d) => { stdout += d; });
          child.stderr?.on('data', (d) => { stderr += d; });
          child.on('error', reject);
          child.on('close', (status) => resolve({ status, stdout, stderr }));
        });
        const resContResumeFail = await spawnAsync3(process.execPath, [AGY_HOOK, '--run', '--continue', '--cwd', repo, '--files', 'a.js'], {
          encoding: 'utf8',
          env: {
            ...hookEnv,
            REVIEW_GATE_CONFIG: agyCfg3,
            REVIEW_GATE_AGY_BIN: agyFailContBin,
            REVIEW_GATE_CHECKPOINT_DIR: agyCkptDir,
            AGY_CONT_ARGS_LOG: agyContArgsLog,
            ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
            ANTIGRAVITY_CSRF_TOKEN: 'csrf-3'
          }
        });
        assert.equal(resContResumeFail.status, 0, resContResumeFail.stderr);
        const contCalls = fs.readFileSync(agyContArgsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
        assert.equal(contCalls.length, 2, 'Expected 1 failed --conversation resume pass followed by 1 fresh pass');
        assert.equal(contCalls[0][contCalls[0].indexOf('--conversation') + 1], prevConvId);
        assert.ok(!contCalls[1].includes('--conversation'));
        const deletedOnFail = lsCalls3.filter((c) => c.url.endsWith('/DeleteConversation')).map((c) => c.body.conversationId);
        assert.ok(!deletedOnFail.includes(prevConvId), 'Failed --continue prevSessionId must NEVER be deleted');

        lsCalls3.length = 0;
        const resContNoCache = await spawnAsync3(process.execPath, [AGY_HOOK, '--run', '--no-cache', '--continue', '--cwd', repo, '--files', 'a.js'], {
          encoding: 'utf8',
          env: {
            ...hookEnv,
            REVIEW_GATE_CONFIG: agyCfg3,
            REVIEW_GATE_AGY_BIN: agyFailContBin,
            REVIEW_GATE_CHECKPOINT_DIR: agyCkptDir,
            AGY_CONT_ARGS_LOG: agyContArgsLog,
            ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
            ANTIGRAVITY_CSRF_TOKEN: 'csrf-3'
          }
        });
        assert.equal(resContNoCache.status, 0, resContNoCache.stderr);
        const deletedNoCache = lsCalls3.filter((c) => c.url.endsWith('/DeleteConversation')).map((c) => c.body.conversationId);
        assert.ok(deletedNoCache.includes('44444444-4444-4444-8444-444444444444'), '--continue --no-cache must clean up newly created child conversation');
      } finally {
        if (savedCkptDirEnv === undefined) delete process.env.REVIEW_GATE_CHECKPOINT_DIR;
        else process.env.REVIEW_GATE_CHECKPOINT_DIR = savedCkptDirEnv;
        server3.closeAllConnections?.();
        await new Promise((resolve) => server3.close(resolve));
      }
    } finally {
      if (prevKeepMcp === undefined) delete process.env.REVIEW_GATE_KEEP_MCP;
      else process.env.REVIEW_GATE_KEEP_MCP = prevKeepMcp;
      if (prevMcpMode === undefined) delete process.env.REVIEW_GATE_MCP;
      else process.env.REVIEW_GATE_MCP = prevMcpMode;
    }
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    if (savedClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedClaudeDir;
    trashTempDir(dir);
  }
});

test('collectPrepackedContext resolves Rust mod, grouped use, super::super::, crate tests, and .rs reverse callers without mod.rs noise', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-accel-rust-'));
  try {
    const srcDir = path.join(dir, 'operator-rs', 'src');
    const subDir = path.join(srcDir, 'handlers');
    const deepDir = path.join(subDir, 'nested');
    const testsDir = path.join(dir, 'operator-rs', 'tests');
    fs.mkdirSync(deepDir, { recursive: true });
    fs.mkdirSync(testsDir, { recursive: true });

    const files = {
      'operator-rs/src/lib.rs': 'pub mod util;\npub mod handlers;\n',
      'operator-rs/src/util.rs': 'pub fn helper() -> usize { 42 }\n',
      'operator-rs/src/config.rs': 'pub struct Config;\n',
      'operator-rs/src/model_noise.rs': 'pub struct ModelNoise { pub mode: usize }\n',
      'operator-rs/src/handlers/mod.rs': 'mod item;\npub mod nested;\n',
      'operator-rs/src/handlers/item.rs': 'use crate::{util::helper, config::Config};\nuse crate::handlers::mod_dep::A;\nuse crate::handlers::mod_dep::B;\npub fn run_item() -> usize { helper() }\n',
      'operator-rs/src/handlers/mod_dep.rs': 'pub const A: usize = 1;\npub const B: usize = 2;\n',
      'operator-rs/src/handlers/nested/sub.rs': 'use super::super::mod_dep::A;\npub fn f() -> usize { A }\n',
      'operator-rs/src/consumer.rs': 'use crate::handlers::item;\npub fn call_it() { let _ = item::run_item(); }\n',
      'operator-rs/tests/item_test.rs': '#[test] fn ok() { assert_eq!(1, 1); }\n',
      'operator-rs/tests/handlers.rs': '#[test] fn ok_handlers() { assert_eq!(1, 1); }\n'
    };
    for (const [rel, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, rel), content, 'utf8');
    }

    // 1) Grouped use + repeated submodule imports must not pull parent handlers/mod.rs
    const resItem = collectPrepackedContext({
      cwd: dir,
      gitRoot: dir,
      changedFiles: ['operator-rs/src/handlers/item.rs'],
      repoFilesList: Object.keys(files)
    });
    assert.ok(resItem.prepackedFiles.includes('operator-rs/src/handlers/item.rs'), 'edited file included');
    assert.ok(resItem.prepackedFiles.includes('operator-rs/src/util.rs'), 'grouped use crate::util resolved');
    assert.ok(resItem.prepackedFiles.includes('operator-rs/src/config.rs'), 'grouped use crate::config resolved');
    assert.ok(resItem.prepackedFiles.includes('operator-rs/src/handlers/mod_dep.rs'), 'repeated use crate::handlers::mod_dep resolved');
    assert.ok(!resItem.text.includes('=== RELATED IMPORT: operator-rs/src/handlers/mod.rs ==='), 'repeated submodule use must not walk up to handlers/mod.rs');
    assert.ok(resItem.prepackedFiles.includes('operator-rs/tests/item_test.rs'), 'crate tests/item_test.rs resolved');
    assert.ok(resItem.prepackedFiles.includes('operator-rs/src/consumer.rs'), '.rs reverse caller resolved');

    // 2) Chained super::super:: resolves parent-of-parent module
    const resSub = collectPrepackedContext({
      cwd: dir,
      gitRoot: dir,
      changedFiles: ['operator-rs/src/handlers/nested/sub.rs'],
      repoFilesList: Object.keys(files)
    });
    assert.ok(resSub.prepackedFiles.includes('operator-rs/src/handlers/mod_dep.rs'), 'use super::super::mod_dep resolved');

    // 3) mod.rs resolves `mod item;`, maps test lookup to `tests/handlers.rs`, and avoids "mod" noise matches
    const resMod = collectPrepackedContext({
      cwd: dir,
      gitRoot: dir,
      changedFiles: ['operator-rs/src/handlers/mod.rs'],
      repoFilesList: Object.keys(files)
    });
    assert.ok(resMod.prepackedFiles.includes('operator-rs/src/handlers/item.rs'), 'mod item; resolved from mod.rs');
    assert.ok(resMod.prepackedFiles.includes('operator-rs/tests/handlers.rs'), 'mod.rs maps to tests/handlers.rs');
    assert.ok(!resMod.prepackedFiles.includes('operator-rs/src/model_noise.rs'), 'mod.rs must not match model_noise.rs via stem "mod"');
  } finally {
    trashTempDir(dir);
  }
});

test('buildDeterministicReviewPrompt instructs reviewer to batch independent read calls in parallel', () => {
  const prompt = buildDeterministicReviewPrompt(
    { text: 'diff --git a/x.rs b/x.rs\n+fn f() {}', truncated: false, partial: false, repoFiles: 'x.rs' },
    { userRequest: 'check x.rs' }
  );
  assert.match(prompt, /BATCH INDEPENDENT READS:/);
  assert.match(prompt, /parallel within a single turn/i);
  assert.match(prompt, /read-only MCP/i);
  assert.doesNotMatch(prompt, /5–8/);
  assert.match(prompt, /SCOPE BOUNDARY:/);
  assert.match(prompt, /unrelated repositories/i);
});

test('resolveAdaptivePrepackLimits scales by hardware profile and honors env overrides', () => {
  const weak = resolveAdaptivePrepackLimits({ totalMemBytes: 8 * (1024 ** 3), cpuCount: 4, env: {} });
  const mid = resolveAdaptivePrepackLimits({ totalMemBytes: 16 * (1024 ** 3), cpuCount: 6, env: {} });
  const strong = resolveAdaptivePrepackLimits({ totalMemBytes: 32 * (1024 ** 3), cpuCount: 16, env: {} });
  assert.ok(weak.maxRelated < mid.maxRelated && mid.maxRelated < strong.maxRelated);
  assert.ok(weak.maxBundleChars < mid.maxBundleChars && mid.maxBundleChars < strong.maxBundleChars);
  assert.ok(weak.maxFileBytes < mid.maxFileBytes && mid.maxFileBytes < strong.maxFileBytes);

  const custom = resolveAdaptivePrepackLimits({
    totalMemBytes: 32 * (1024 ** 3),
    cpuCount: 16,
    env: {
      REVIEW_GATE_PREPACK_MAX_RELATED: '12',
      REVIEW_GATE_PREPACK_MAX_BUNDLE_CHARS: '200000',
      REVIEW_GATE_PREPACK_MAX_FILE_BYTES: '24576'
    }
  });
  assert.deepEqual(custom, { maxRelated: 12, maxBundleChars: 200_000, maxFileBytes: 24_576 });
});

test('isReadOnlyMcpTool allows byom telemetry read-only tools consistently with ACP broker', () => {
  const policy = { mode: 'readonly', allowServers: [], denyServers: ['cloakbrowser'] };
  for (const tool of ['byom_status', 'byom_stats', 'byom_routes', 'byom_models']) {
    assert.equal(
      isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'agy-byom_agy-byom-telemetry', ToolName: tool, Arguments: {} }, policy),
      true,
      `${tool} must be allowed in readonly mode`
    );
  }
});
test('worker-mode CLI fallback parses canonical <agent>:<model>:<effort> specs for Codex and OpenCode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-worker-cli-spec-'));
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    initTempGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n');

    const codexStub = path.join(dir, 'codex-worker-stub.mjs');
    fs.writeFileSync(codexStub, [
      'import fs from "node:fs";',
      'fs.appendFileSync(process.env.LOG_ARGS, JSON.stringify(process.argv.slice(2)) + "\\n");',
      'console.log(JSON.stringify({ type: "item.completed", item: { id: "1", type: "agent_message", text: "OK — no issues" } }));',
      'console.log(JSON.stringify({ type: "turn.completed" }));'
    ].join('\n'));
    const codexBin = makeShim(dir, 'codex-worker-stub', codexStub);
    const codexLog = path.join(dir, 'codex-worker-args.jsonl');
    const codexCfg = path.join(dir, 'codex-worker-cfg.json');
    fs.writeFileSync(codexCfg, JSON.stringify({ enabled: true, models: ['codex:gpt-5.4:high'] }));
    const codexEnv = cleanAccelEnv(dir, {
      REVIEW_GATE_WORKER: '1',
      REVIEW_GATE_CONFIG: codexCfg,
      REVIEW_GATE_CODEX_BIN: codexBin,
      LOG_ARGS: codexLog
    });
    const codexRes = spawnSync(process.execPath, [CODEX_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      env: codexEnv
    });
    assert.equal(codexRes.status, 0, codexRes.stderr);
    const codexArgs = JSON.parse(fs.readFileSync(codexLog, 'utf8').trim().split(/\r?\n/)[0]);
    const codexModelIdx = codexArgs.indexOf('--model');
    assert.ok(codexModelIdx >= 0, `expected --model in ${JSON.stringify(codexArgs)}`);
    assert.equal(codexArgs[codexModelIdx + 1], 'gpt-5.4');
    assert.ok(
      codexArgs.some((arg, idx) => arg === '-c' && codexArgs[idx + 1] === 'model_reasoning_effort="high"'),
      `expected reasoning effort high in ${JSON.stringify(codexArgs)}`
    );

    const opencodeStub = path.join(dir, 'opencode-worker-stub.mjs');
    fs.writeFileSync(opencodeStub, [
      'import fs from "node:fs";',
      'fs.appendFileSync(process.env.LOG_ARGS, JSON.stringify(process.argv.slice(2)) + "\\n");',
      'console.log(JSON.stringify({ type: "text", sessionID: "oc_worker_1", part: { type: "text", text: "OK — no issues" } }));'
    ].join('\n'));
    const opencodeBin = makeShim(dir, 'opencode-worker-stub', opencodeStub);
    const opencodeLog = path.join(dir, 'opencode-worker-args.jsonl');
    const opencodeCfg = path.join(dir, 'opencode-worker-cfg.json');
    fs.writeFileSync(opencodeCfg, JSON.stringify({ enabled: true, models: ['opencode:anthropic/claude-sonnet-4:high'] }));
    const opencodeEnv = cleanAccelEnv(dir, {
      REVIEW_GATE_WORKER: '1',
      OPENCODE_REVIEW_GATE_CONFIG: opencodeCfg,
      REVIEW_GATE_OPENCODE_BIN: opencodeBin,
      LOG_ARGS: opencodeLog
    });
    const opencodeRes = spawnSync(process.execPath, [OPENCODE_HOOK, '--run', '--no-cache', '--cwd', repo, '--files', 'app.js'], {
      encoding: 'utf8',
      env: opencodeEnv
    });
    assert.equal(opencodeRes.status, 0, opencodeRes.stderr);
    const opencodeArgs = JSON.parse(fs.readFileSync(opencodeLog, 'utf8').trim().split(/\r?\n/)[0]);
    const opencodeModelIdx = opencodeArgs.indexOf('--model');
    assert.ok(opencodeModelIdx >= 0, `expected --model in ${JSON.stringify(opencodeArgs)}`);
    assert.equal(opencodeArgs[opencodeModelIdx + 1], 'anthropic/claude-sonnet-4#high');
  } finally {
    trashTempDir(dir);
  }
});

test('same-agent prefixed config canonicalizes model keys across OMP/OpenCode plugins and runners', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-prefixed-models-'));
  try {
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 1;\n');

    // OMP plugin: task uses native unprefixed model, cooldown must use configured prefixed key.
    const ompExtPath = path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate.ts');
    const ompPluginCfg = path.join(dir, 'omp-plugin-cfg.json');
    const ompPluginCd = path.join(dir, 'omp-plugin-cd.json');
    fs.writeFileSync(ompPluginCfg, JSON.stringify({
      enabled: true,
      models: ['omp:custom/claude-opus-5:high', 'omp:custom/claude-opus-5:low'],
      cooldownMinutes: 30
    }));
    const ompProbe = path.join(dir, 'omp-prefix-probe.mjs');
    fs.writeFileSync(ompProbe, [
      `import { pathToFileURL } from 'node:url';`,
      `const { default: register } = await import(pathToFileURL(${JSON.stringify(ompExtPath)}).href);`,
      `const handlers = {};`,
      `const messages = [];`,
      `register({ on: (ev, fn) => { handlers[ev] = fn; }, sendUserMessage: (msg) => { messages.push(msg); } });`,
      `handlers.tool_call({ toolName: 'edit', input: { path: 'a.js' } });`,
      `handlers.agent_end({});`,
      `handlers.tool_call({ toolName: 'task', toolCallId: 'p1', input: { agent: 'advisor-readonly', model: 'custom/claude-opus-5:high' } });`,
      `handlers.tool_result({ toolName: 'task', toolCallId: 'p1', isError: true, error: { statusCode: 429, message: 'Rate limit exceeded' } });`,
      `handlers.agent_end({});`,
      `console.log(JSON.stringify({ messages }));`
    ].join('\n'));
    const ompProbeRes = spawnSync(process.execPath, [ompProbe], {
      encoding: 'utf8',
      timeout: 20_000,
      env: cleanAccelEnv(dir, {
        OMP_REVIEW_GATE_CONFIG: ompPluginCfg,
        REVIEW_GATE_COOLDOWN_FILE: ompPluginCd
      })
    });
    assert.equal(ompProbeRes.status, 0, ompProbeRes.stderr);
    const ompProbeOut = JSON.parse(ompProbeRes.stdout);
    assert.equal(ompProbeOut.messages.length, 2);
    assert.match(ompProbeOut.messages[0], /model `omp:custom\/claude-opus-5:high`/);
    assert.match(ompProbeOut.messages[1], /model `omp:custom\/claude-opus-5:low`/, '429 fallback must move past prefixed config model');
    const ompPluginCdData = JSON.parse(fs.readFileSync(ompPluginCd, 'utf8'));
    assert.ok(ompPluginCdData['omp:custom/claude-opus-5:high'], 'OMP cooldown must use canonical configured key');
    assert.equal(ompPluginCdData['custom/claude-opus-5:high'], undefined, 'OMP cooldown must not use unprefixed raw key');

    // OpenCode plugin: prefixed config + unprefixed native subagent model must share cooldown key and allowed-model check.
    const ocDir = path.join(dir, 'oc-prefixed-plugin');
    const ocPkgDir = path.join(ocDir, 'node_modules', '@opencode', 'plugin');
    fs.mkdirSync(ocPkgDir, { recursive: true });
    fs.writeFileSync(path.join(ocPkgDir, 'package.json'), JSON.stringify({ name: '@opencode/plugin', type: 'module', main: 'index.js' }));
    fs.writeFileSync(path.join(ocPkgDir, 'index.js'), 'export const Plugin = { define(p) { return p; } };');
    fs.writeFileSync(path.join(ocDir, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.copyFileSync(path.join(ROOT, 'templates', 'hooks', 'opencode', 'review-gate.js'), path.join(ocDir, 'review-gate.js'));
    fs.copyFileSync(path.join(ROOT, 'templates', 'hooks', 'common', 'review-gate-backends.mjs'), path.join(ocDir, 'review-gate-backends.mjs'));
    fs.copyFileSync(path.join(ROOT, 'templates', 'hooks', 'common', 'review-gate-acp-broker.mjs'), path.join(ocDir, 'review-gate-acp-broker.mjs'));
    const ocPluginMod = await import(pathToFileURL(path.join(ocDir, 'review-gate.js')).href + `?t=${Date.now()}-prefix`);
    const ocHooks = {};
    const ocSynthetics = [];
    const ocCfg = path.join(dir, 'oc-prefixed-cfg.json');
    fs.writeFileSync(ocCfg, JSON.stringify({
      enabled: true,
      models: ['opencode:anthropic/claude-sonnet-4#high', 'opencode:anthropic/claude-sonnet-4#low'],
      cooldownMinutes: 30
    }));
    const ocCd = path.join(dir, 'oc-prefixed-cd.json');
    const prevOcCfg = process.env.OPENCODE_REVIEW_GATE_CONFIG;
    const prevCd = process.env.REVIEW_GATE_COOLDOWN_FILE;
    const prevPkt = process.env.REVIEW_GATE_PACKET_DIR;
    process.env.OPENCODE_REVIEW_GATE_CONFIG = ocCfg;
    process.env.REVIEW_GATE_COOLDOWN_FILE = ocCd;
    process.env.REVIEW_GATE_PACKET_DIR = path.join(dir, 'oc-packets');
    try {
      await ocPluginMod.default.setup({
        tool: { hook: async (ev, fn) => { ocHooks[`tool:${ev}`] = fn; } },
        session: {
          hook: async (ev, fn) => { ocHooks[`session:${ev}`] = fn; },
          synthetic: async (msg) => { ocSynthetics.push(msg); }
        },
        tui: { showToast: async () => {} }
      });
      await ocHooks['tool:execute.after']({ sessionID: 's-prefix-fail', status: 'completed', tool: 'edit', input: { filePath: 'src/a.js' } });
      await ocHooks['session:experimental.idle']({ sessionID: 's-prefix-fail' });
      assert.match(ocSynthetics[ocSynthetics.length - 1].text, /model `opencode:anthropic\/claude-sonnet-4#high`/);
      await ocHooks['tool:execute.before']({ sessionID: 's-prefix-fail', callID: 'pf1', tool: 'task', input: { subagent_type: 'advisor-readonly', model: 'anthropic/claude-sonnet-4#high' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-prefix-fail', callID: 'pf1', status: 'failed', tool: 'task', input: { subagent_type: 'advisor-readonly', model: 'anthropic/claude-sonnet-4#high' }, error: { name: 'APIError', data: { statusCode: 429, message: 'Rate limit exceeded' } } });
      const ocCdData = JSON.parse(fs.readFileSync(ocCd, 'utf8'));
      assert.ok(ocCdData['opencode:anthropic/claude-sonnet-4#high'], 'OpenCode cooldown must use canonical configured key');
      assert.equal(ocCdData['anthropic/claude-sonnet-4#high'], undefined, 'OpenCode cooldown must not use unprefixed raw key');
      await ocHooks['session:experimental.idle']({ sessionID: 's-prefix-fail' });
      assert.match(ocSynthetics[ocSynthetics.length - 1].text, /model `opencode:anthropic\/claude-sonnet-4#low`/, 'OpenCode 429 fallback must move past prefixed config model');

      // Completing with an unprefixed equivalent model must still clear the dirty state.
      const ocSuccessCd = path.join(dir, 'oc-prefixed-success-cd.json');
      process.env.REVIEW_GATE_COOLDOWN_FILE = ocSuccessCd;
      await ocHooks['tool:execute.after']({ sessionID: 's-prefix-success', status: 'completed', tool: 'edit', input: { filePath: 'src/b.js' } });
      await ocHooks['session:experimental.idle']({ sessionID: 's-prefix-success' });
      const beforeSuccessIdle = ocSynthetics.length;
      await ocHooks['tool:execute.before']({ sessionID: 's-prefix-success', callID: 'ps1', tool: 'task', input: { subagent_type: 'advisor-readonly', model: 'anthropic/claude-sonnet-4#high' } });
      await ocHooks['tool:execute.after']({ sessionID: 's-prefix-success', callID: 'ps1', status: 'completed', tool: 'task', input: { subagent_type: 'advisor-readonly', model: 'anthropic/claude-sonnet-4#high' }, output: 'OK — no issues' });
      await ocHooks['session:experimental.idle']({ sessionID: 's-prefix-success' });
      assert.equal(ocSynthetics.length, beforeSuccessIdle, 'Unprefixed equivalent review model must count as configured model and clear dirty');
    } finally {
      if (prevOcCfg === undefined) delete process.env.OPENCODE_REVIEW_GATE_CONFIG;
      else process.env.OPENCODE_REVIEW_GATE_CONFIG = prevOcCfg;
      if (prevCd === undefined) delete process.env.REVIEW_GATE_COOLDOWN_FILE;
      else process.env.REVIEW_GATE_COOLDOWN_FILE = prevCd;
      if (prevPkt === undefined) delete process.env.REVIEW_GATE_PACKET_DIR;
      else process.env.REVIEW_GATE_PACKET_DIR = prevPkt;
    }

    // OMP runner: explicit unprefixed --model must lock/clear the same config key used by later config-driven runs.
    const ompRunner = path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate-run.mjs');
    const ompRunnerCfg = path.join(dir, 'omp-runner-cfg.json');
    const ompRunnerCd = path.join(dir, 'omp-runner-cd.json');
    const ompCalls = path.join(dir, 'omp-runner-calls.log');
    fs.writeFileSync(ompRunnerCfg, JSON.stringify({
      enabled: true,
      models: ['omp:prov/quota-model-1:high', 'omp:prov/healthy-model-2:low'],
      cooldownMinutes: 30
    }));
    const ompStub = path.join(dir, 'omp-runner-stub.mjs');
    fs.writeFileSync(ompStub, [
      'import fs from "node:fs";',
      'const args = process.argv.slice(2);',
      'const mIdx = args.indexOf("--model");',
      'const model = mIdx >= 0 ? args[mIdx + 1] : "inherit";',
      'fs.appendFileSync(process.env.CALL_LOG, `${model}\\n`);',
      'if (model.includes("quota-model-1")) { process.stderr.write("429 RESOURCE_EXHAUSTED: quota exceeded\\n"); process.exit(1); }',
      'console.log(JSON.stringify({ type: "session", id: "sess-prefix" }));',
      'console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "OK — no issues" } }));',
      'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK — no issues" }] } }));',
      'console.log(JSON.stringify({ type: "agent_end", messages: [] }));'
    ].join('\n'));
    const ompBin = makeShim(dir, 'omp-prefix-runner', ompStub);
    const ompEnv = cleanAccelEnv(dir, {
      OMP_REVIEW_GATE_CONFIG: ompRunnerCfg,
      REVIEW_GATE_OMP_BIN: ompBin,
      REVIEW_GATE_COOLDOWN_FILE: ompRunnerCd,
      REVIEW_GATE_TIMEOUT_MS: '15000',
      REVIEW_GATE_HEARTBEAT_MS: '0',
      CALL_LOG: ompCalls,
      REVIEW_GATE_QUIET: '0'
    });
    const ompExplicit = spawnSync(process.execPath, [ompRunner, '--run', '--no-cache', '--model', 'prov/quota-model-1:high', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8', timeout: 20_000, env: ompEnv
    });
    assert.notEqual(ompExplicit.status, 0);
    const ompRunnerCdData = JSON.parse(fs.readFileSync(ompRunnerCd, 'utf8'));
    assert.ok(ompRunnerCdData['omp:prov/quota-model-1:high'], 'OMP runner explicit failure must lock canonical config key');
    assert.equal(ompRunnerCdData['prov/quota-model-1:high'], undefined);
    fs.writeFileSync(ompCalls, '');
    const ompSkip = spawnSync(process.execPath, [ompRunner, '--run', '--no-cache', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8', timeout: 20_000, env: ompEnv
    });
    assert.equal(ompSkip.status, 0, ompSkip.stderr);
    assert.deepEqual(fs.readFileSync(ompCalls, 'utf8').trim().split(/\r?\n/), ['prov/healthy-model-2:low']);
    const ompClear = spawnSync(process.execPath, [ompRunner, '--clear-cooldown', '--model', 'prov/quota-model-1:high'], {
      encoding: 'utf8', timeout: 20_000, env: ompEnv
    });
    assert.equal(ompClear.status, 0, ompClear.stderr);
    assert.deepEqual(readModelCooldowns('omp', { cooldownPath: ompRunnerCd }), {});

    // OpenCode runner: legacy explicit --model maps to the configured prefixed model and skips on next run.
    const ocRunnerCfg = path.join(dir, 'oc-runner-cfg.json');
    const ocRunnerCd = path.join(dir, 'oc-runner-cd.json');
    const ocCalls = path.join(dir, 'oc-runner-calls.log');
    fs.writeFileSync(ocRunnerCfg, JSON.stringify({
      enabled: true,
      models: ['opencode:prov/quota-model-1#high', 'opencode:prov/healthy-model-2#low'],
      cooldownMinutes: 30
    }));
    const ocStub = path.join(dir, 'oc-runner-stub.mjs');
    fs.writeFileSync(ocStub, [
      'import fs from "node:fs";',
      'const args = process.argv.slice(2);',
      'const mIdx = args.indexOf("--model");',
      'const model = mIdx >= 0 ? args[mIdx + 1] : "inherit";',
      'fs.appendFileSync(process.env.CALL_LOG, `${model}\\n`);',
      'if (model.includes("quota-model-1")) { process.stderr.write("429 RESOURCE_EXHAUSTED: quota exceeded\\n"); process.exit(1); }',
      'console.log(JSON.stringify({ type: "step_start", part: { type: "step-start" } }));',
      'console.log(JSON.stringify({ type: "text", part: { type: "text", text: "OK — no issues" } }));'
    ].join('\n'));
    const ocBin = makeShim(dir, 'oc-prefix-runner', ocStub);
    const ocEnv = cleanAccelEnv(dir, {
      OPENCODE_REVIEW_GATE_CONFIG: ocRunnerCfg,
      REVIEW_GATE_OPENCODE_BIN: ocBin,
      REVIEW_GATE_COOLDOWN_FILE: ocRunnerCd,
      REVIEW_GATE_TIMEOUT_MS: '15000',
      REVIEW_GATE_HEARTBEAT_MS: '0',
      CALL_LOG: ocCalls,
      REVIEW_GATE_QUIET: '0'
    });
    const ocExplicit = spawnSync(process.execPath, [OPENCODE_HOOK, '--run', '--no-cache', '--model', 'prov/quota-model-1:high', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8', timeout: 20_000, env: ocEnv
    });
    assert.notEqual(ocExplicit.status, 0);
    const ocRunnerCdData = JSON.parse(fs.readFileSync(ocRunnerCd, 'utf8'));
    assert.ok(ocRunnerCdData['opencode:prov/quota-model-1#high'], 'OpenCode runner explicit failure must lock canonical config key');
    assert.equal(ocRunnerCdData['prov/quota-model-1:high'], undefined);
    fs.writeFileSync(ocCalls, '');
    const ocSkip = spawnSync(process.execPath, [OPENCODE_HOOK, '--run', '--no-cache', '--cwd', repoDir, '--files', 'app.js'], {
      encoding: 'utf8', timeout: 20_000, env: ocEnv
    });
    assert.equal(ocSkip.status, 0, ocSkip.stderr);
    assert.deepEqual(fs.readFileSync(ocCalls, 'utf8').trim().split(/\r?\n/), ['prov/healthy-model-2#low']);
    const ocClear = spawnSync(process.execPath, [OPENCODE_HOOK, '--clear-cooldown', '--model', 'prov/quota-model-1:high'], {
      encoding: 'utf8', timeout: 20_000, env: ocEnv
    });
    assert.equal(ocClear.status, 0, ocClear.stderr);
    assert.deepEqual(readModelCooldowns('opencode', { cooldownPath: ocRunnerCd }), {});
  } finally {
    trashTempDir(dir);
  }
});
