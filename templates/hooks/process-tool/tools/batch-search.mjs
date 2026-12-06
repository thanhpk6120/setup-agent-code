// Concurrent batched code, glob, fuzzy & read-only git search (proc_search) for process-tool MCP:
// - Up to 20 mixed queries (text | regex | glob | fuzzy | git) in one call
// - Uses ripgrep (rg) when available, automatic zero-dependency Node.js fallback
// - Strict read-only git allowlist (blocks -c, --config, --exec, --ext-diff, write subcommands)
// - Bounded inline output (<=8.8 KB UTF-8) with spill file on overflow

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  assertInsideCwd,
  execBinaryAsync,
  findRipgrep,
  tokenizeSimpleArgs,
  withNonInteractiveGitEnv
} from '../lib/exec-utils.mjs';
import {
  DEFAULT_INLINE_MAX_BYTES,
  computeWaterFillBudgets,
  formatBoundedOutput,
  stripAnsi,
  truncateHeadTail
} from '../lib/output-filter.mjs';

const MAX_QUERIES = 20;
const DEFAULT_MAX_RESULTS = 50;
const MAX_RESULTS_CAP = 200;
const DEFAULT_WALK_MAX_DIRS = 15_000;
const DEFAULT_WALK_TIMEOUT_MS = 12_000;
const DEFAULT_CALL_TIMEOUT_MS = 45_000;
const MAX_NODE_READ_BYTES = 1024 * 1024;

const DEFAULT_IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'target', '.next', '.nuxt',
  'coverage', '__pycache__', '.venv', 'venv', 'bin', 'obj', '.idea', '.vs'
]);

const READONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'rev-parse',
  'ls-files', 'blame', 'shortlog', 'describe', 'tag', 'remote'
]);

const FORBIDDEN_GIT_GLOBAL_FLAGS = new Set([
  '-c', '--config', '--config-env', '--exec-path', '--ext-diff',
  '--textconv', '--output', '--exec', '--upload-pack', '--git-dir', '--work-tree',
  '--no-index', '--contents'
]);

const ALLOWED_BRANCH_BOOL_FLAGS = new Set([
  '--all', '--remotes', '--verbose', '--list', '--show-current',
  '--no-abbrev', '--no-color', '--ignore-case', '--omit-empty', '--no-column', '--quiet'
]);
const ALLOWED_BRANCH_VALUE_FLAGS = new Set([
  '--abbrev', '--color', '--column', '--merged', '--no-merged',
  '--contains', '--no-contains', '--points-at', '--sort', '--format'
]);
const ALLOWED_BRANCH_SHORT_RE = /^-[arvlqi]+$/;

const ALLOWED_TAG_BOOL_FLAGS = new Set([
  '--list', '--no-color', '--ignore-case', '--omit-empty', '--no-column'
]);
const ALLOWED_TAG_VALUE_FLAGS = new Set([
  '--color', '--column', '--merged', '--no-merged',
  '--contains', '--no-contains', '--points-at', '--sort', '--format'
]);
const ALLOWED_TAG_SHORT_RE = /^-[lin]+$/;

function compileGlobPart(src) {
  let re = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '*') {
      if (src[i + 1] === '*') {
        if (src[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else if (ch === '{') {
      const close = src.indexOf('}', i + 1);
      if (close !== -1) {
        const parts = src.slice(i + 1, close).split(',').map((p) => compileGlobPart(p));
        re += `(?:${parts.join('|')})`;
        i = close + 1;
      } else {
        re += '\\{';
        i += 1;
      }
    } else if (/[.+^$|()[\]\\]/.test(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  return re;
}

export function globToRegExp(pattern) {
  const norm = String(pattern || '*').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  return new RegExp(`^${compileGlobPart(norm)}$`, 'i');
}

function isLikelyBinary(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function walkFiles(rootDir, { maxDirs = DEFAULT_WALK_MAX_DIRS, timeoutMs = DEFAULT_WALK_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  const files = [];
  const stack = [rootDir];
  let visitedDirs = 0;
  let truncated = false;

  while (stack.length > 0) {
    if (visitedDirs >= maxDirs || Date.now() > deadline) {
      truncated = true;
      break;
    }
    const dir = stack.pop();
    visitedDirs += 1;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (!DEFAULT_IGNORE_DIRS.has(ent.name)) {
          stack.push(path.join(dir, ent.name));
        }
      } else if (ent.isFile()) {
        const abs = path.join(dir, ent.name);
        const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
        files.push({ abs, rel });
      }
    }
  }
  return { files, truncated };
}

export function validateReadOnlyGitArgs(pattern) {
  const tokens = tokenizeSimpleArgs(String(pattern || '').trim());
  if (!tokens || tokens.length === 0) {
    throw new Error('git query requires a non-empty subcommand (e.g. "status --short")');
  }
  const sub = tokens[0].toLowerCase();
  if (!READONLY_GIT_SUBCOMMANDS.has(sub)) {
    throw new Error(`Disallowed git subcommand '${tokens[0]}'. Allowed read-only: ${[...READONLY_GIT_SUBCOMMANDS].join(', ')}`);
  }

  let hasListFlag = false;
  let expectRequiredValue = false;
  let expectOptionalValue = false;
  let seenRemoteSub = false;

  const OPTIONAL_COMMIT_FLAGS = new Set(['--contains', '--no-contains', '--points-at', '--merged', '--no-merged']);
  const REQUIRED_VALUE_FLAGS = new Set(['--sort', '--format']);

  for (let i = 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    const eqIdx = t.indexOf('=');
    const flagHead = eqIdx !== -1 ? t.slice(0, eqIdx) : t;
    if (FORBIDDEN_GIT_GLOBAL_FLAGS.has(flagHead)) {
      throw new Error(`Forbidden git flag in read-only query: ${t}`);
    }

    if (sub === 'branch' || sub === 'tag') {
      if (expectRequiredValue) { expectRequiredValue = false; continue; }
      if (expectOptionalValue) {
        expectOptionalValue = false;
        if (!t.startsWith('-')) continue;
      }
      const boolSet = sub === 'branch' ? ALLOWED_BRANCH_BOOL_FLAGS : ALLOWED_TAG_BOOL_FLAGS;
      const valSet = sub === 'branch' ? ALLOWED_BRANCH_VALUE_FLAGS : ALLOWED_TAG_VALUE_FLAGS;
      const shortRe = sub === 'branch' ? ALLOWED_BRANCH_SHORT_RE : ALLOWED_TAG_SHORT_RE;
      if (t.startsWith('-')) {
        if (flagHead === '--list' || (shortRe.test(t) && t.includes('l'))) hasListFlag = true;
        if (boolSet.has(flagHead) || shortRe.test(t)) continue;
        if (valSet.has(flagHead)) {
          if (eqIdx === -1) {
            if (REQUIRED_VALUE_FLAGS.has(flagHead)) expectRequiredValue = true;
            else if (OPTIONAL_COMMIT_FLAGS.has(flagHead)) expectOptionalValue = true;
          }
          continue;
        }
        throw new Error(`Disallowed git ${sub} flag in read-only query: ${t}`);
      }
      if (!hasListFlag) {
        throw new Error(`Positional git ${sub} argument blocked without --list: ${t}`);
      }
    } else if (sub === 'remote') {
      if (t.startsWith('-')) {
        if (t !== '-v' && t !== '--verbose' && t !== '--all' && t !== '--push' && t !== '-n') {
          throw new Error(`Disallowed git remote flag in read-only query: ${t}`);
        }
        continue;
      }
      if (!seenRemoteSub) {
        seenRemoteSub = true;
        if (t !== 'show' && t !== 'get-url') {
          throw new Error(`Mutating git remote subcommand blocked: ${t}`);
        }
      }
    }
  }
  return tokens;
}

async function runGitQuery(q, searchRoot, remainMs) {
  const argv = validateReadOnlyGitArgs(q.pattern);
  const res = await execBinaryAsync('git', argv, {
    cwd: searchRoot,
    timeoutMs: Math.min(15_000, remainMs),
    env: withNonInteractiveGitEnv(process.env)
  });
  if (res.error) throw new Error(res.error);
  if (res.timedOut) throw new Error('git query timed out');
  const out = stripAnsi([res.stdout, res.stderr].filter(Boolean).join('\n')).trim();
  if (res.exitCode !== 0) {
    throw new Error(out || `git exited with code ${res.exitCode}`);
  }
  return out || '(empty)';
}

function runGlobQuery(q, searchRoot, remainMs = DEFAULT_WALK_TIMEOUT_MS) {
  const maxResults = Math.max(1, Math.min(MAX_RESULTS_CAP, Math.round(Number(q.maxResults) || DEFAULT_MAX_RESULTS)));
  const re = globToRegExp(q.pattern || '*');
  const { files, truncated } = walkFiles(searchRoot, { timeoutMs: Math.min(DEFAULT_WALK_TIMEOUT_MS, remainMs) });
  let matched = files.filter((f) => re.test(f.rel) || re.test(path.basename(f.rel)));

  if (q.sortBy === 'mtime') {
    matched = matched
      .map((f) => {
        try { return { ...f, mtime: fs.statSync(f.abs).mtimeMs }; } catch { return { ...f, mtime: 0 }; }
      })
      .sort((a, b) => b.mtime - a.mtime);
  } else {
    matched.sort((a, b) => a.rel.localeCompare(b.rel));
  }

  const total = matched.length;
  const sliced = matched.slice(0, maxResults).map((f) => f.rel);
  const notes = [];
  if (total > maxResults) notes.push(`showing ${maxResults}/${total}`);
  if (truncated) notes.push('walk budget reached');
  const suffix = notes.length ? `\n(${notes.join('; ')})` : '';
  return (sliced.length ? sliced.join('\n') : '(no matches)') + suffix;
}

function scoreSingleFuzzyToken(token, text, baseStart) {
  if (!token) return 0;
  const tLen = token.length;
  const nLen = text.length;
  if (tLen > nLen) return -1;

  // Fast exact substring bonus (prefer basename match)
  const baseIdx = text.indexOf(token, baseStart);
  if (baseIdx !== -1) {
    let bonus = 120 + tLen * 6;
    if (baseIdx === baseStart) bonus += 40;
    if (baseIdx === baseStart && tLen === nLen - baseStart) bonus += 60;
    return Math.max(1, bonus - Math.min(40, baseIdx - baseStart));
  }
  const fullIdx = text.indexOf(token);
  if (fullIdx !== -1) {
    const boundary = fullIdx === 0 || '/\\-_ .'.includes(text[fullIdx - 1]);
    return 70 + tLen * 4 + (boundary ? 20 : 0) - Math.min(30, fullIdx);
  }

  // Greedy subsequence scoring with boundary & consecutive-run bonuses
  let score = 0;
  let ti = 0;
  let prevMatch = -2;
  for (let i = 0; i < nLen && ti < tLen; i += 1) {
    if (text[i] === token[ti]) {
      score += 4;
      if (i >= baseStart) score += 3;
      if (i === prevMatch + 1) score += 8;
      if (i === 0 || i === baseStart || '/\\-_ .'.includes(text[i - 1])) score += 10;
      prevMatch = i;
      ti += 1;
    }
  }
  if (ti < tLen) return -1;
  return Math.max(1, score - Math.floor((nLen - tLen) * 0.25));
}

export function scoreFuzzyPath(pattern, relPath, caseSensitive = false) {
  const rawTokens = String(pattern || '').replace(/\\/g, '/').trim().split(/\s+/).filter(Boolean);
  if (rawTokens.length === 0) return -1;
  const normPath = String(relPath || '').replace(/\\/g, '/');
  const target = caseSensitive ? normPath : normPath.toLowerCase();
  const lastSlash = target.lastIndexOf('/');
  const baseStart = lastSlash === -1 ? 0 : lastSlash + 1;

  let total = 0;
  for (const rawTok of rawTokens) {
    const tok = caseSensitive ? rawTok : rawTok.toLowerCase();
    const s = scoreSingleFuzzyToken(tok, target, baseStart);
    if (s < 0) return -1;
    total += s;
  }
  return total;
}

function runFuzzyQuery(q, searchRoot, remainMs = DEFAULT_WALK_TIMEOUT_MS) {
  const maxResults = Math.max(1, Math.min(MAX_RESULTS_CAP, Math.round(Number(q.maxResults) || DEFAULT_MAX_RESULTS)));
  const caseSensitive = q.caseSensitive === true;
  const globFilter = q.glob ? String(q.glob).trim() : '';
  const globRe = globFilter ? globToRegExp(globFilter) : null;
  const { files, truncated } = walkFiles(searchRoot, { timeoutMs: Math.min(DEFAULT_WALK_TIMEOUT_MS, remainMs) });

  const scored = [];
  for (const f of files) {
    if (globRe && !globRe.test(f.rel) && !globRe.test(path.basename(f.rel))) continue;
    const score = scoreFuzzyPath(q.pattern, f.rel, caseSensitive);
    if (score >= 0) {
      scored.push({ rel: f.rel, score });
    }
  }

  scored.sort((a, b) => (b.score - a.score) || (a.rel.length - b.rel.length) || a.rel.localeCompare(b.rel));
  const total = scored.length;
  const sliced = scored.slice(0, maxResults).map((s) => s.rel);
  const notes = [];
  if (total > maxResults) notes.push(`showing ${maxResults}/${total}`);
  if (truncated) notes.push('walk budget reached');
  const suffix = notes.length ? `\n(${notes.join('; ')})` : '';
  return (sliced.length ? sliced.join('\n') : '(no matches)') + suffix;
}

async function runTextOrRegexQuery(q, searchRoot, remainMs, forceNodeFallback = false) {
  const isRegex = String(q.type || '').toLowerCase() === 'regex';
  const caseSensitive = q.caseSensitive === true;
  const outputMode = ['files_with_matches', 'count'].includes(q.outputMode) ? q.outputMode : 'content';
  const maxResults = Math.max(1, Math.min(MAX_RESULTS_CAP, Math.round(Number(q.maxResults) || DEFAULT_MAX_RESULTS)));
  const globFilter = q.glob ? String(q.glob).trim() : '';
  const rootStat = fs.statSync(searchRoot);
  const isSingleFile = rootStat.isFile();

  const rg = forceNodeFallback ? null : findRipgrep();
  if (rg) {
    const argv = ['--no-heading', '--color', 'never'];
    if (!isRegex) argv.push('--fixed-strings');
    if (!caseSensitive) argv.push('--ignore-case');
    if (outputMode === 'files_with_matches') argv.push('--files-with-matches');
    else if (outputMode === 'count') argv.push('--count');
    else argv.push('--line-number');
    if (globFilter && !isSingleFile) argv.push('--glob', globFilter);
    if (!isSingleFile) {
      for (const ig of DEFAULT_IGNORE_DIRS) argv.push('--glob', `!${ig}/**`);
    }
    argv.push('--', String(q.pattern), isSingleFile ? path.basename(searchRoot) : '.');

    const res = await execBinaryAsync(rg, argv, {
      cwd: isSingleFile ? path.dirname(searchRoot) : searchRoot,
      timeoutMs: Math.min(20_000, remainMs),
      env: process.env
    });
    if (res.timedOut) throw new Error('rg search timed out');
    if (res.exitCode === 1) return '(no matches)';
    const stdoutText = stripAnsi(res.stdout).trim();
    if (res.exitCode !== 0 && res.exitCode !== 1 && !(res.exitCode === 2 && stdoutText)) {
      throw new Error(stripAnsi(res.stderr || res.error || `rg exit ${res.exitCode}`).trim());
    }
    const lines = stdoutText.split('\n').filter(Boolean);
    const sliced = lines.slice(0, maxResults);
    const notes = [];
    if (lines.length > maxResults) notes.push(`showing ${maxResults}/${lines.length}`);
    if (res.exitCode === 2 && res.stderr) {
      const firstWarn = stripAnsi(res.stderr).split('\n').find(Boolean);
      if (firstWarn) notes.push(`rg warning: ${firstWarn.slice(0, 120)}`);
    }
    const suffix = notes.length ? `\n(${notes.join('; ')})` : '';
    return sliced.join('\n') + suffix;
  }

  // Zero-dependency Node.js fallback
  let matcher;
  if (isRegex) {
    matcher = new RegExp(String(q.pattern), caseSensitive ? 'gm' : 'gim');
  } else {
    const escaped = String(q.pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    matcher = new RegExp(escaped, caseSensitive ? 'gm' : 'gim');
  }
  const globRe = globFilter && !isSingleFile ? globToRegExp(globFilter) : null;
  const fallbackDeadline = Date.now() + Math.min(20_000, remainMs);
  const walkRes = isSingleFile
    ? { files: [{ abs: searchRoot, rel: path.basename(searchRoot) }], truncated: false }
    : walkFiles(searchRoot, { timeoutMs: Math.min(DEFAULT_WALK_TIMEOUT_MS, remainMs) });
  const files = walkRes.files;
  const hits = [];
  let budgetExceeded = walkRes.truncated;

  for (const f of files) {
    if (hits.length >= maxResults) break;
    if (Date.now() > fallbackDeadline) {
      budgetExceeded = true;
      break;
    }
    if (globRe && !globRe.test(f.rel) && !globRe.test(path.basename(f.rel))) continue;
    let buf;
    try {
      const st = fs.statSync(f.abs);
      if (st.size > MAX_NODE_READ_BYTES) continue;
      buf = fs.readFileSync(f.abs);
    } catch {
      continue;
    }
    if (isLikelyBinary(buf)) continue;
    const text = buf.toString('utf8').replace(/\r\n/g, '\n');
    if (outputMode === 'files_with_matches') {
      matcher.lastIndex = 0;
      if (matcher.test(text)) hits.push(f.rel);
    } else if (outputMode === 'count') {
      matcher.lastIndex = 0;
      const m = text.match(matcher);
      if (m && m.length > 0) hits.push(`${f.rel}:${m.length}`);
    } else {
      const lines = text.split('\n');
      for (let i = 0; i < lines.length && hits.length < maxResults; i += 1) {
        matcher.lastIndex = 0;
        if (matcher.test(lines[i])) {
          const preview = lines[i].trim().slice(0, 180);
          hits.push(`${f.rel}:${i + 1}:${preview}`);
        }
      }
    }
  }
  const suffix = budgetExceeded ? '\n(search budget reached)' : '';
  return (hits.length ? hits.join('\n') : '(no matches)') + suffix;
}

export async function handleProcSearch(args = {}, runtimeOpts = {}) {
  const queries = Array.isArray(args.queries) ? args.queries : null;
  if (!queries || queries.length === 0) {
    throw new Error('Missing required parameter: queries (non-empty array of { type, pattern, path?, glob?, outputMode?, caseSensitive?, maxResults?, sortBy? })');
  }
  if (queries.length > MAX_QUERIES) {
    throw new Error(`Too many queries (${queries.length} > ${MAX_QUERIES})`);
  }

  const baseCwd = args.cwd ? path.resolve(String(args.cwd)) : process.cwd();
  if (!fs.existsSync(baseCwd)) {
    throw new Error(`Working directory does not exist: ${baseCwd}`);
  }
  const maxBytes = Math.max(500, Math.min(DEFAULT_INLINE_MAX_BYTES, Math.round(Number(args.maxChars) || DEFAULT_INLINE_MAX_BYTES)));
  const callDeadline = Date.now() + DEFAULT_CALL_TIMEOUT_MS;

  const blocks = await Promise.all(queries.map(async (q, idx) => {
    const type = String(q?.type || 'text').toLowerCase();
    const pattern = String(q?.pattern || '').trim();
    const label = `[Q${idx + 1} ${type}] ${pattern || '(empty)'}`;
    if (!pattern && type !== 'glob') {
      return `${label}\n  [error] missing pattern`;
    }
    const searchRoot = q?.path ? path.resolve(baseCwd, String(q.path)) : baseCwd;
    try {
      assertInsideCwd(baseCwd, searchRoot, q?.path || searchRoot);
    } catch (err) {
      return `${label}\n  [error] ${err.message}`;
    }
    if (!fs.existsSync(searchRoot)) {
      return `${label}\n  [error] path does not exist: ${q.path}`;
    }
    const remainMs = Math.max(1000, callDeadline - Date.now());
    try {
      let body;
      if (type === 'git') {
        body = await runGitQuery(q, searchRoot, remainMs);
      } else if (type === 'glob') {
        body = runGlobQuery(q, searchRoot, remainMs);
      } else if (type === 'fuzzy') {
        body = runFuzzyQuery(q, searchRoot, remainMs);
      } else if (type === 'text' || type === 'regex') {
        body = await runTextOrRegexQuery(q, searchRoot, remainMs, Boolean(runtimeOpts.forceNodeFallback));
      } else {
        throw new Error(`Unsupported query type: ${type} (use text | regex | glob | fuzzy | git)`);
      }
      return `${label}\n${body}`;
    } catch (err) {
      return `${label}\n  [error] ${err.message}`;
    }
  }));

  const joined = blocks.join('\n\n');
  if (Buffer.byteLength(joined, 'utf8') <= maxBytes) {
    return { text: joined, isError: false };
  }

  const sizes = blocks.map((b) => Buffer.byteLength(b, 'utf8'));
  const shares = computeWaterFillBudgets(sizes, Math.max(400, maxBytes - 160));
  const folded = blocks.map((b, i) => truncateHeadTail(b, Math.max(120, shares[i])).text).join('\n\n');
  const spill = formatBoundedOutput(joined, { maxBytes, spillPrefix: 'search' });
  const footer = spill.spillPath ? `\nFull output saved: ${spill.spillPath}` : '';
  const finalText = `${truncateHeadTail(folded, Math.max(256, maxBytes - Buffer.byteLength(footer, 'utf8'))).text}${footer}`;
  return { text: finalText, isError: false };
}
