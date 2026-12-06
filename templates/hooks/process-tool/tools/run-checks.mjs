// Concurrent check runner (proc_checks) for process-tool MCP:
// Runs 1..12 independent short commands in a bounded worker pool with:
// - Shared hard-delete guard (hasUnsafeHardDelete)
// - Windows PowerShell unwrapping for fast allowlisted binaries
// - Compact 1-line PASS summaries & Head-Tail FAIL folding within <=8.8 KB UTF-8

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  HARD_DELETE_BLOCK_MSG,
  execBinaryAsync,
  hasUnsafeHardDelete,
  resolveShell,
  withNonInteractiveGitEnv
} from '../lib/exec-utils.mjs';
import {
  DEFAULT_INLINE_MAX_BYTES,
  computeWaterFillBudgets,
  formatBoundedOutput,
  stripAnsi,
  summarizeCompactPass,
  truncateHeadTail
} from '../lib/output-filter.mjs';

const MAX_COMMANDS = 12;
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;
const DEFAULT_TIMEOUT_SEC = 45;
const MAX_CALL_BUDGET_MS = 150_000;

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function loop() {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }
  const count = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: count }, () => loop()));
  return results;
}

export async function handleProcChecks(args = {}) {
  const rawCommands = Array.isArray(args.commands) ? args.commands : null;
  if (!rawCommands || rawCommands.length === 0) {
    throw new Error('Missing required parameter: commands (non-empty array of strings or { name?, command, cwd?, timeoutSec? })');
  }
  if (rawCommands.length > MAX_COMMANDS) {
    throw new Error(`Too many commands (${rawCommands.length} > ${MAX_COMMANDS})`);
  }

  const baseCwd = args.cwd ? path.resolve(String(args.cwd)) : process.cwd();
  if (!fs.existsSync(baseCwd)) {
    throw new Error(`Working directory does not exist: ${baseCwd}`);
  }

  const concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Math.round(Number(args.concurrency) || DEFAULT_CONCURRENCY)));
  const defaultTimeoutSec = Math.max(1, Math.min(150, Math.round(Number(args.timeoutSec) || DEFAULT_TIMEOUT_SEC)));
  const outputMode = String(args.outputMode || 'compact').toLowerCase() === 'full' ? 'full' : 'compact';
  const maxBytes = Math.max(500, Math.min(DEFAULT_INLINE_MAX_BYTES, Math.round(Number(args.maxChars) || DEFAULT_INLINE_MAX_BYTES)));

  const normalized = rawCommands.map((item, idx) => {
    const isStr = typeof item === 'string';
    const command = isStr ? item.trim() : String(item?.command || '').trim();
    if (!command) throw new Error(`commands[${idx}] is missing a non-empty command`);
    if (hasUnsafeHardDelete(command)) {
      throw new Error(`${HARD_DELETE_BLOCK_MSG} (commands[${idx}])`);
    }
    const name = (!isStr && item?.name ? String(item.name).trim() : '') || `check-${idx + 1}`;
    const cwd = (!isStr && item?.cwd) ? path.resolve(baseCwd, String(item.cwd)) : baseCwd;
    if (!fs.existsSync(cwd)) throw new Error(`commands[${idx}] cwd does not exist: ${cwd}`);
    const timeoutSec = Math.max(1, Math.min(150, Math.round(Number(!isStr ? item?.timeoutSec : undefined) || defaultTimeoutSec)));
    return { idx, name, command, cwd, timeoutMs: timeoutSec * 1000 };
  });

  const callDeadline = Date.now() + MAX_CALL_BUDGET_MS;
  const env = withNonInteractiveGitEnv(process.env);

  const outcomes = await mapWithConcurrency(normalized, concurrency, async (spec) => {
    const remainMs = callDeadline - Date.now();
    if (remainMs <= 200) {
      return { spec, result: null, passed: false, skipped: true };
    }
    const { file, argv, windowsVerbatimArguments } = resolveShell('auto', spec.command);
    const result = await execBinaryAsync(file, argv, {
      cwd: spec.cwd,
      timeoutMs: Math.min(spec.timeoutMs, remainMs),
      env,
      windowsVerbatimArguments
    });
    const passed = !result.timedOut && !result.error && result.exitCode === 0;
    return { spec, result, passed, skipped: false };
  });

  const passedCount = outcomes.filter((o) => o.passed).length;
  const failedCount = outcomes.length - passedCount;
  const header = `proc_checks: ${passedCount}/${outcomes.length} passed (${failedCount} failed)`;

  // Build raw section blocks for each command
  const rawBlocks = outcomes.map((o) => {
    if (o.skipped || !o.result) {
      return `[SKIP] ${o.spec.name} (${o.spec.command}): call budget exhausted`;
    }
    const secs = (o.result.durationMs / 1000).toFixed(1);
    const combined = stripAnsi([o.result.stdout, o.result.stderr].filter(Boolean).join('\n')).trim();
    if (o.passed) {
      if (outputMode === 'full' && combined) {
        return `[PASS] ${o.spec.name} (${secs}s):\n${combined}`;
      }
      return `[PASS] ${o.spec.name} (${secs}s): ${summarizeCompactPass(combined)}`;
    }
    const reason = o.result.timedOut
      ? 'TIMEOUT'
      : (o.result.error ? `ERROR: ${o.result.error}` : `exit ${o.result.exitCode}`);
    return `[FAIL] ${o.spec.name} (${reason}, ${secs}s) \`${o.spec.command}\`:\n${combined || '(no output)'}`;
  });

  // Water-fill byte allocation so one huge failure doesn't starve other checks
  const contentBudget = Math.max(400, maxBytes - Buffer.byteLength(header, 'utf8') - 160);
  const blockSizes = rawBlocks.map((b) => Buffer.byteLength(b, 'utf8'));
  const totalBlockBytes = blockSizes.reduce((a, b) => a + b, 0);

  let renderedBlocks;
  if (totalBlockBytes <= contentBudget) {
    renderedBlocks = rawBlocks;
  } else {
    const shares = computeWaterFillBudgets(blockSizes, contentBudget);
    renderedBlocks = rawBlocks.map((b, i) => truncateHeadTail(b, Math.max(120, shares[i])).text);
  }

  const fullRaw = `${header}\n\n${rawBlocks.join('\n\n')}`;
  const rendered = `${header}\n\n${renderedBlocks.join('\n\n')}`;
  const bounded = formatBoundedOutput(
    totalBlockBytes > contentBudget ? fullRaw : rendered,
    { maxBytes, spillPrefix: 'checks' }
  );

  // If we already folded per-block cleanly and want the spill path from fullRaw
  let finalText = rendered;
  if (totalBlockBytes > contentBudget) {
    const footer = bounded.spillPath ? `\nFull output saved: ${bounded.spillPath}` : '';
    const fit = truncateHeadTail(rendered, Math.max(256, maxBytes - Buffer.byteLength(footer, 'utf8'))).text;
    finalText = `${fit}${footer}`;
  }

  return {
    text: finalText,
    isError: failedCount > 0
  };
}
