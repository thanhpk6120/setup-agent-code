// Batched targeted line-range reader (proc_slice) for process-tool MCP:
// Reads 1..20 [startLine, endLine] slices across files in one call with line numbers,
// strict cwd containment, binary/size guards, Water-Fill byte budgeting (<=8.8 KB UTF-8),
// and FIFO spill file on overflow.

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { assertInsideCwd } from '../lib/exec-utils.mjs';
import {
  DEFAULT_INLINE_MAX_BYTES,
  computeWaterFillBudgets,
  formatBoundedOutput,
  truncateHeadTail
} from '../lib/output-filter.mjs';

const MAX_SLICES = 20;
const DEFAULT_SLICE_LINES = 80;
const MAX_LINES_PER_SLICE = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function isLikelyBinary(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function handleProcSlice(args = {}) {
  const slices = Array.isArray(args.slices) ? args.slices : null;
  if (!slices || slices.length === 0) {
    throw new Error('Missing required parameter: slices (non-empty array of { path, startLine?, endLine? })');
  }
  if (slices.length > MAX_SLICES) {
    throw new Error(`Too many slices (${slices.length} > ${MAX_SLICES})`);
  }

  const baseCwd = args.cwd ? path.resolve(String(args.cwd)) : process.cwd();
  if (!fs.existsSync(baseCwd)) {
    throw new Error(`Working directory does not exist: ${baseCwd}`);
  }
  const maxBytes = Math.max(
    500,
    Math.min(DEFAULT_INLINE_MAX_BYTES, Math.round(Number(args.maxChars) || DEFAULT_INLINE_MAX_BYTES))
  );

  // Cache file reads within a single call when multiple slices hit the same file
  const fileCache = new Map();
  const blocks = [];

  for (let idx = 0; idx < slices.length; idx += 1) {
    const item = slices[idx] || {};
    const rawPath = String(item.path || '').trim();
    if (!rawPath) {
      blocks.push(`[S${idx + 1}] [error] missing path`);
      continue;
    }

    const abs = path.resolve(baseCwd, rawPath);
    const rel = path.relative(baseCwd, abs).replace(/\\/g, '/') || rawPath;
    try {
      assertInsideCwd(baseCwd, abs, rawPath);
    } catch (err) {
      blocks.push(`=== ${rawPath} ===\n  [error] ${err.message}`);
      continue;
    }

    let cached = fileCache.get(abs);
    if (!cached) {
      try {
        if (!fs.existsSync(abs)) {
          cached = { error: 'File not found' };
        } else {
          const st = fs.statSync(abs);
          if (!st.isFile()) {
            cached = { error: 'Not a regular file' };
          } else if (st.size > MAX_FILE_BYTES) {
            cached = { error: `File too large (${st.size} bytes > ${MAX_FILE_BYTES})` };
          } else {
            const buf = fs.readFileSync(abs);
            if (isLikelyBinary(buf)) {
              cached = { error: 'Binary file skipped' };
            } else {
              const text = buf.toString('utf8').replace(/\r\n/g, '\n');
              const lines = text.length === 0 ? [] : text.split('\n');
              cached = { lines };
            }
          }
        }
      } catch (err) {
        cached = { error: err?.message || 'Read error' };
      }
      fileCache.set(abs, cached);
    }

    if (cached.error) {
      blocks.push(`=== ${rel} ===\n  [error] ${cached.error}`);
      continue;
    }

    const totalLines = cached.lines.length;
    if (totalLines === 0) {
      blocks.push(`=== ${rel} (empty file) ===`);
      continue;
    }

    const rawStart = Number(item.startLine);
    const startLine = Number.isFinite(rawStart) && rawStart >= 1 ? Math.floor(rawStart) : 1;
    if (startLine > totalLines) {
      blocks.push(`=== ${rel}:L${startLine} (of ${totalLines}) ===\n  [error] startLine ${startLine} exceeds file length (${totalLines})`);
      continue;
    }

    const hasExplicitEnd = item.endLine !== undefined && item.endLine !== null && item.endLine !== '';
    let requestedEnd;
    if (hasExplicitEnd) {
      const rawEnd = Number(item.endLine);
      if (!Number.isFinite(rawEnd) || Math.floor(rawEnd) < startLine) {
        blocks.push(`=== ${rel}:L${startLine} (of ${totalLines}) ===\n  [error] invalid endLine (${item.endLine}) for startLine ${startLine}`);
        continue;
      }
      requestedEnd = Math.floor(rawEnd);
    } else {
      requestedEnd = startLine + DEFAULT_SLICE_LINES - 1;
    }
    const cappedEnd = Math.min(totalLines, startLine + MAX_LINES_PER_SLICE - 1, requestedEnd);
    const wasCapped = requestedEnd > cappedEnd && cappedEnd < totalLines;

    const width = String(cappedEnd).length;
    const rendered = [];
    for (let ln = startLine; ln <= cappedEnd; ln += 1) {
      rendered.push(`${String(ln).padStart(width, ' ')} | ${cached.lines[ln - 1]}`);
    }
    const capNote = wasCapped ? ` [capped to ${MAX_LINES_PER_SLICE} lines]` : '';
    blocks.push(`=== ${rel}:L${startLine}-${cappedEnd} (of ${totalLines})${capNote} ===\n${rendered.join('\n')}`);
  }

  const joined = blocks.join('\n\n');
  if (Buffer.byteLength(joined, 'utf8') <= maxBytes) {
    return { text: joined, isError: false };
  }

  const sizes = blocks.map((b) => Buffer.byteLength(b, 'utf8'));
  const shares = computeWaterFillBudgets(sizes, Math.max(400, maxBytes - 160));
  const folded = blocks.map((b, i) => truncateHeadTail(b, Math.max(120, shares[i])).text).join('\n\n');
  const spill = formatBoundedOutput(joined, { maxBytes, spillPrefix: 'slice' });
  const footer = spill.spillPath ? `\nFull output saved: ${spill.spillPath}` : '';
  const finalText = `${truncateHeadTail(folded, Math.max(256, maxBytes - Buffer.byteLength(footer, 'utf8'))).text}${footer}`;
  return { text: finalText, isError: false };
}
