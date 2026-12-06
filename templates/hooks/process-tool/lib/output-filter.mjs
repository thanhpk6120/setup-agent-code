// Zero-dependency output hygiene utilities for process-tool MCP:
// - ANSI escape stripping
// - UTF-8 byte-safe Head-Tail folding (preserves initial root cause + final summary/stack)
// - Compact 1-line PASS summary extraction
// - FIFO-rotated spill files when output exceeds the inline byte budget

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_INLINE_MAX_BYTES = 8800;
const MAX_SPILL_BYTES = 2 * 1024 * 1024;
const MAX_SPILL_FILES = 20;

// Matches standard CSI, OSC, and single-char ESC sequences
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

export function stripAnsi(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(ANSI_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function sliceUtf8Start(str, maxBytes) {
  if (maxBytes <= 0 || !str) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const buf = Buffer.from(str, 'utf8');
  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (10xxxxxx)
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

export function sliceUtf8End(str, maxBytes) {
  if (maxBytes <= 0 || !str) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const buf = Buffer.from(str, 'utf8');
  let start = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx)
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString('utf8');
}

export function truncateHeadTail(text, maxBytes = DEFAULT_INLINE_MAX_BYTES) {
  const clean = stripAnsi(text);
  const totalBytes = Buffer.byteLength(clean, 'utf8');
  if (totalBytes <= maxBytes) {
    return { text: clean, truncated: false, totalBytes };
  }
  const markerReserve = 96;
  const usable = Math.max(128, maxBytes - markerReserve);
  const headBudget = Math.floor(usable * 0.55);
  const tailBudget = usable - headBudget;
  const head = sliceUtf8Start(clean, headBudget).replace(/\s+$/, '');
  const tail = sliceUtf8End(clean, tailBudget).replace(/^\s+/, '');
  const omitted = Math.max(0, totalBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'));
  const combined = `${head}\n... [truncated ${omitted} bytes] ...\n${tail}`;
  return { text: combined, truncated: true, totalBytes };
}

export function summarizeCompactPass(output) {
  const lines = stripAnsi(output)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return 'ok';
  // Prefer meaningful summary lines (test counts, build time, etc.) from the tail
  const summaryRe = /\b(\d+\s+(?:pass(?:ed|ing)?|tests?|specs?|files?|succeeded|ok)|pass\s+\d+|built in|compiled|done in|0 errors?)\b/i;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i -= 1) {
    if (summaryRe.test(lines[i])) {
      return lines[i].length > 160 ? `${lines[i].slice(0, 157)}...` : lines[i];
    }
  }
  const last = lines[lines.length - 1];
  return last.length > 160 ? `${last.slice(0, 157)}...` : last;
}

export function getSpillDir() {
  const base = (process.env.PROCESS_TOOL_DIR || process.env.JOB_MONITOR_DIR || '').trim()
    || path.join(os.tmpdir(), 'agent-process-tool');
  return path.join(base, 'spills');
}

function selectRingSpillSlot(dir, safePrefix) {
  let oldestPath = null;
  let oldestMtime = Infinity;
  for (let i = 0; i < MAX_SPILL_FILES; i += 1) {
    const slot = path.join(dir, `${safePrefix}-${String(i).padStart(2, '0')}.txt`);
    try {
      const st = fs.lstatSync(slot);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (st.mtimeMs < oldestMtime) {
        oldestMtime = st.mtimeMs;
        oldestPath = slot;
      }
    } catch {
      return slot;
    }
  }
  return oldestPath;
}

export function writeSpillFile(prefix, fullText) {
  const disabled = /^(?:0|off|false)$/i.test(String(process.env.PROCESS_TOOL_SPILL || '').trim());
  if (disabled) return null;
  try {
    const dir = getSpillDir();
    fs.mkdirSync(dir, { recursive: true });
    const safePrefix = String(prefix || 'output').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'output';
    const target = selectRingSpillSlot(dir, safePrefix);
    if (!target) return null;
    const clean = stripAnsi(fullText);
    const payload = Buffer.byteLength(clean, 'utf8') > MAX_SPILL_BYTES
      ? `${sliceUtf8Start(clean, MAX_SPILL_BYTES)}\n... [spill capped at 2 MiB]\n`
      : clean;
    fs.writeFileSync(target, payload, 'utf8');
    return target;
  } catch {
    return null;
  }
}

export function formatBoundedOutput(text, { maxBytes = DEFAULT_INLINE_MAX_BYTES, spillPrefix = 'proc' } = {}) {
  const budget = Math.max(500, Math.min(DEFAULT_INLINE_MAX_BYTES, Math.round(Number(maxBytes) || DEFAULT_INLINE_MAX_BYTES)));
  const clean = stripAnsi(text);
  if (Buffer.byteLength(clean, 'utf8') <= budget) {
    return { text: clean, truncated: false, spillPath: null };
  }
  const spillPath = writeSpillFile(spillPrefix, clean);
  const footer = spillPath ? `\nFull output saved: ${spillPath}` : '';
  const bodyBudget = Math.max(256, budget - Buffer.byteLength(footer, 'utf8'));
  const folded = truncateHeadTail(clean, bodyBudget);
  return {
    text: `${folded.text}${footer}`,
    truncated: true,
    spillPath
  };
}

export function computeWaterFillBudgets(sizes, totalBudget) {
  const n = sizes.length;
  if (n === 0) return [];
  const alloc = new Array(n).fill(0);
  const remaining = sizes.map((s, i) => ({ i, need: Math.max(0, s) }));
  let left = Math.max(0, totalBudget);

  while (remaining.length > 0 && left > 0) {
    const share = Math.floor(left / remaining.length);
    if (share <= 0) {
      for (let k = 0; k < remaining.length && left > 0; k += 1) {
        if (remaining[k].need > 0) {
          alloc[remaining[k].i] += 1;
          remaining[k].need -= 1;
          left -= 1;
        }
      }
      break;
    }
    let progressed = false;
    for (let k = remaining.length - 1; k >= 0; k -= 1) {
      const item = remaining[k];
      const give = Math.min(item.need, share);
      alloc[item.i] += give;
      item.need -= give;
      left -= give;
      if (give > 0) progressed = true;
      if (item.need <= 0) remaining.splice(k, 1);
    }
    if (!progressed) break;
  }
  return alloc;
}
