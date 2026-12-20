#!/usr/bin/env node
// Gate-driven GitNexus auto-indexer.
// Default: scan configured roots/repos, check `gitnexus status --json`, and run
// `gitnexus analyze --index-only` only for missing or HEAD-stale indexes.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  expandHome,
  findGitRoot,
  gateRepo,
  isExcluded,
  loadConfig,
  runGitnexus
} from './gitnexus-common.mjs';

const FTS_UNAVAILABLE_HINT = /(FTS extension was unavailable|extension-unavailable|Install it once with network access)/i;
const FTS_REPAIR_HINT = /(FTS indexes missing|keyword search degraded|Run `gitnexus analyze --repair-fts` to retry)/i;

export function parseArgs(argv) {
  const opts = {
    once: true,
    dryRun: false,
    json: false,
    quiet: false,
    help: false,
    config: '',
    bin: '',
    source: 'manual',
    repos: [],
    roots: []
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--once') opts.once = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--quiet' || arg === '-q') opts.quiet = true;
    else if (arg === '--config' || arg === '--bin' || arg === '--repo' || arg === '--root' || arg === '--source') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`Option ${arg} can gia tri.`);
      i += 1;
      if (arg === '--config') opts.config = value;
      else if (arg === '--bin') opts.bin = value;
      else if (arg === '--source') opts.source = value;
      else if (arg === '--repo') opts.repos.push(value);
      else if (arg === '--root') opts.roots.push(value);
    } else if (arg.startsWith('--config=')) opts.config = arg.slice('--config='.length);
    else if (arg.startsWith('--bin=')) opts.bin = arg.slice('--bin='.length);
    else if (arg.startsWith('--repo=')) opts.repos.push(arg.slice('--repo='.length));
    else if (arg.startsWith('--root=')) opts.roots.push(arg.slice('--root='.length));
    else if (arg.startsWith('--source=')) opts.source = arg.slice('--source='.length);
    else throw new Error(`Option khong hop le: ${arg}`);
  }
  return opts;
}

function printHelp() {
  console.log(`GitNexus auto-index (gate-driven)

Usage: node gitnexus-auto-index.mjs [options]

Options:
  --once                Run one scan pass (default)
  --config <path>       Config file (default: ~/.gitnexus/auto-index.json)
  --repo <path>         Check this repo explicitly (repeatable)
  --root <path>         Override roots to discover repos (repeatable)
  --bin <path>          GitNexus executable (default: resolve from PATH / npm prefix)
  --dry-run             Evaluate gates without running analyze
  --json                Print JSON summary
  --quiet               Suppress normal output (log file still updated)
  --source <name>       Label for log lines (manual, schedule, mcp-wrapper)
  -h, --help            Show this help`);
}

function isGitRepo(dir) {
  return Boolean(dir) && fs.existsSync(path.join(dir, '.git'));
}

function discoverRepos(config, opts) {
  const found = new Map();
  const add = (repo, root) => {
    if (!repo || !isGitRepo(repo)) return;
    if (isExcluded(repo, config.exclude, root)) return;
    if (!found.has(repo)) found.set(repo, root);
  };
  const explicit = [...opts.repos, ...config.repos].map((item) => path.resolve(expandHome(item)));
  for (const item of explicit) {
    const repo = findGitRoot(item) || item;
    add(repo, path.dirname(repo));
  }
  const roots = [...opts.roots, ...config.roots].map((item) => path.resolve(expandHome(item)));
  const walk = (dir, depth, root) => {
    if (depth >= config.maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (isExcluded(full, config.exclude, root)) continue;
      if (isGitRepo(full)) {
        add(full, root);
        continue;
      }
      walk(full, depth + 1, root);
    }
  };
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    if (isGitRepo(root)) {
      add(root, path.dirname(root));
      continue;
    }
    walk(root, 0, root);
  }
  return [...found.keys()].sort((a, b) => a.localeCompare(b));
}

function appendLog(config, line) {
  try {
    fs.mkdirSync(path.dirname(config.logFile), { recursive: true });
    fs.appendFileSync(config.logFile, `${new Date().toISOString()} ${line}\n`, 'utf8');
  } catch { /* logging must never break the gate */ }
}

function tail(text, max = 600) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(-max);
}

function processRepo(repo, { config, opts }) {
  const startedAt = Date.now();
  const gate = gateRepo({ bin: opts.bin, repo });
  if (gate.action === 'skip') {
    const result = {
      repo,
      action: 'skip',
      status: gate.status,
      reason: gate.reason,
      durationMs: Date.now() - startedAt
    };
    appendLog(config, `[${opts.source}] repo="${repo}" action=skip status=${result.status} reason=${result.reason}`);
    return result;
  }

  if (opts.dryRun) {
    const result = {
      repo,
      action: 'index',
      status: 'dry-run',
      reason: gate.reason,
      durationMs: Date.now() - startedAt
    };
    appendLog(config, `[${opts.source}] repo="${repo}" action=index status=dry-run reason=${result.reason}`);
    return result;
  }

  appendLog(config, `[${opts.source}] repo="${repo}" action=index start reason=${gate.reason}`);
  const analyze = runGitnexus(opts.bin, ['analyze', '--index-only'], { cwd: repo });
  const output = `${analyze.stdout}\n${analyze.stderr}`;
  let repaired = false;
  let repairError = '';
  if (analyze.status === 0 && FTS_REPAIR_HINT.test(output) && !FTS_UNAVAILABLE_HINT.test(output)) {
    const repair = runGitnexus(opts.bin, ['analyze', '--repair-fts'], { cwd: repo });
    repaired = repair.status === 0;
    if (!repaired) {
      const detail = String(repair.error?.message || repair.stderr || repair.stdout || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      repairError = (detail || 'fts-repair-failed').slice(0, 200);
    }
  }

  if (analyze.status !== 0) {
    const result = {
      repo,
      action: 'index',
      status: 'failed',
      reason: gate.reason,
      exitCode: analyze.status,
      repaired,
      detail: tail(analyze.error?.message || analyze.stderr || analyze.stdout),
      durationMs: Date.now() - startedAt
    };
    appendLog(config, `[${opts.source}] repo="${repo}" action=index status=failed exit=${result.exitCode} detail="${result.detail}"`);
    return result;
  }

  // The gate must now report up-to-date; anything else is a failed run, not a success.
  const post = gateRepo({ bin: opts.bin, repo });
  const verified = post.action === 'skip' && post.reason === 'up-to-date';
  const result = {
    repo,
    action: 'index',
    status: verified ? 'indexed' : 'failed',
    reason: verified ? gate.reason : `post-check:${post.reason}`,
    exitCode: analyze.status,
    repaired,
    ...(repairError ? { repairError } : {}),
    verified,
    durationMs: Date.now() - startedAt
  };
  appendLog(
    config,
    `[${opts.source}] repo="${repo}" action=index status=${result.status} reason=${result.reason} repaired=${repaired} durationMs=${result.durationMs}`
  );
  return result;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }
  const { config, file, exists } = loadConfig(opts.config);
  if (!config.enabled || process.env.GITNEXUS_AUTO_INDEX === '0' || process.env.GITNEXUS_AUTO_INDEX === 'false') {
    if (opts.json) console.log(JSON.stringify({ ok: true, enabled: false, config: file, configExists: exists, results: [] }));
    return 0;
  }
  const repos = discoverRepos(config, opts);
  if (!opts.quiet && !opts.json) {
    console.log(`[gitnexus-auto-index] config=${file}${exists ? '' : ' (default)'} repos=${repos.length} source=${opts.source}${opts.dryRun ? ' dry-run' : ''}`);
  }
  appendLog(config, `[${opts.source}] scan start repos=${repos.length}${opts.dryRun ? ' dry-run' : ''} config="${file}"`);
  const results = [];
  for (const repo of repos) {
    const row = processRepo(repo, { config, opts });
    results.push(row);
    if (!opts.quiet && !opts.json) {
      console.log(`  ${row.status.toUpperCase().padEnd(7)} ${row.repo} — ${row.action}:${row.reason}`);
    }
  }
  const failed = results.filter((row) => row.status === 'failed' || row.status === 'error').length;
  const summary = {
    ok: failed === 0,
    enabled: true,
    config: file,
    configExists: exists,
    source: opts.source,
    dryRun: opts.dryRun,
    scanned: repos.length,
    indexed: results.filter((row) => row.status === 'indexed').length,
    skipped: results.filter((row) => row.action === 'skip').length,
    wouldIndex: results.filter((row) => row.status === 'dry-run').length,
    failed,
    results
  };
  appendLog(config, `[${opts.source}] scan done scanned=${summary.scanned} indexed=${summary.indexed} skipped=${summary.skipped} failed=${summary.failed}`);
  if (opts.json) console.log(JSON.stringify(summary, null, 2));
  else if (!opts.quiet) console.log(`[gitnexus-auto-index] done: scanned=${summary.scanned} indexed=${summary.indexed} skipped=${summary.skipped} failed=${summary.failed}`);
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`[gitnexus-auto-index] ${err?.message || err}`);
    process.exitCode = 1;
  }
}
