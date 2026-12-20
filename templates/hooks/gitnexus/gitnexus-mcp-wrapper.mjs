#!/usr/bin/env node
// Stdio MCP wrapper for GitNexus.
// - Triggers the gate-driven auto-indexer in a detached background process for
//   the current repository (never blocks MCP startup, never writes to stdout).
// - Proxies stdio transparently to the real `gitnexus mcp` process.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findGitRoot, resolveGitnexusBin, spawnAdapter } from './gitnexus-common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const opts = { bin: '', autoIndex: true, args: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--bin') {
      opts.bin = argv[i + 1] || '';
      i += 1;
    } else if (arg.startsWith('--bin=')) {
      opts.bin = arg.slice('--bin='.length);
    } else if (arg === '--auto-index') {
      opts.autoIndex = true;
    } else if (arg === '--no-auto-index') {
      opts.autoIndex = false;
    } else if (arg === '--') {
      opts.args.push(...argv.slice(i + 1));
      break;
    } else {
      opts.args.push(arg);
    }
  }
  if (opts.args.length === 0) opts.args.push('mcp');
  return opts;
}

function autoIndexDisabled() {
  return process.env.GITNEXUS_AUTO_INDEX === '0' || process.env.GITNEXUS_AUTO_INDEX === 'false';
}

function triggerAutoIndex(bin, cwd) {
  const script = path.join(HERE, 'gitnexus-auto-index.mjs');
  if (!fs.existsSync(script)) return;
  if (!findGitRoot(cwd)) return;
  try {
    const child = spawn(
      process.execPath,
      [script, '--once', '--quiet', '--repo', cwd, '--bin', bin, '--source', 'mcp-wrapper'],
      { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env } }
    );
    child.on('error', () => {});
    child.unref();
  } catch (err) {
    if (process.env.GITNEXUS_AUTO_INDEX_DEBUG === '1') {
      process.stderr.write(`[gitnexus-mcp-wrapper] auto-index spawn failed: ${err?.message || err}\n`);
    }
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const bin = resolveGitnexusBin(opts.bin);
  if (opts.autoIndex && !autoIndexDisabled()) triggerAutoIndex(bin, process.cwd());

  const { file, argv, windowsVerbatimArguments } = spawnAdapter(bin, opts.args, process.cwd());
  const child = spawn(file, argv, {
    stdio: 'inherit',
    env: process.env,
    windowsHide: false,
    ...(windowsVerbatimArguments ? { windowsVerbatimArguments } : {})
  });
  child.on('error', (err) => {
    process.stderr.write(`[gitnexus-mcp-wrapper] failed to start GitNexus MCP: ${err?.message || err}\n`);
    process.exit(1);
  });
  child.on('exit', (code) => {
    process.exit(typeof code === 'number' ? code : 0);
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    try {
      process.on(signal, () => {
        try { child.kill(signal); } catch { /* child already gone */ }
      });
    } catch { /* signal unsupported */ }
  }
}

main();
