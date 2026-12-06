// Fast multi-language symbol outline extractor (proc_outline) for process-tool MCP:
// Zero-dependency lexical/regex outline producing [startLine, endLine] maps for 1..40 files
// within <=8.8 KB UTF-8 budget.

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

const MAX_FILES = 40;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SYMBOLS_PER_FILE = 120;

function resolveSafeFile(baseCwd, rawPath) {
  const abs = path.resolve(baseCwd, String(rawPath || ''));
  assertInsideCwd(baseCwd, abs, rawPath);
  return abs;
}

function canStartRegex(prevNonSpace) {
  return !prevNonSpace || '(=,:;!?&|[{+-*%^~>'.includes(prevNonSpace);
}

function findBraceBlockEnd(lines, startIdx, opts = {}) {
  const {
    callBlock = false,
    hashComments = false,
    backtickTemplate = true,
    regexLiterals = false,
    rustLifetimes = false,
    singleQuoteEscape = '\\',
    doubleQuoteEscape = '\\',
    templateEscape = '\\'
  } = opts;

  let depth = 0;
  let parenDepth = 0;
  let seenOpen = false;
  let bodyClosed = false;
  let inBlockComment = false;
  let inTemplate = false;
  const maxBraceParenDepth = callBlock ? 1 : 0;

  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i];
    let quote = null;
    let inRegex = false;
    let inRegexClass = false;
    let prevNonSpace = '';

    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      const next = line[j + 1] || '';

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          j += 1;
        }
        continue;
      }
      if (inTemplate) {
        if (templateEscape && ch === templateEscape) { j += 1; continue; }
        if (ch === '`') inTemplate = false;
        continue;
      }
      if (quote) {
        const esc = quote === "'" ? singleQuoteEscape : doubleQuoteEscape;
        if (esc && ch === esc) { j += 1; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (inRegex) {
        if (ch === '\\') { j += 1; continue; }
        if (ch === '[') { inRegexClass = true; continue; }
        if (ch === ']') { inRegexClass = false; continue; }
        if (ch === '/' && !inRegexClass) inRegex = false;
        continue;
      }

      if (hashComments && ch === '#' && (j === 0 || /[\s;|&()]/.test(line[j - 1]))) break;
      if (!hashComments && ch === '/' && next === '/') break;
      if (!hashComments && ch === '/' && next === '*') {
        inBlockComment = true;
        j += 1;
        continue;
      }
      if (ch === '"') {
        quote = '"';
        prevNonSpace = ch;
        continue;
      }
      if (ch === "'") {
        if (rustLifetimes) {
          // Match Rust char literals ('x', '\n', '\x7f', '\u{1F600}') without treating lifetimes ('a) as strings
          const charMatch = line.slice(j).match(/^'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|.)|[^'\\])'/);
          if (charMatch) {
            j += charMatch[0].length - 1;
            prevNonSpace = "'";
          }
          continue;
        }
        quote = "'";
        prevNonSpace = ch;
        continue;
      }
      if (backtickTemplate && ch === '`') {
        inTemplate = true;
        prevNonSpace = ch;
        continue;
      }
      if (regexLiterals && ch === '/' && canStartRegex(prevNonSpace)) {
        inRegex = true;
        inRegexClass = false;
        prevNonSpace = ch;
        continue;
      }

      if (ch === '(') {
        parenDepth += 1;
      } else if (ch === ')') {
        if (parenDepth > 0) parenDepth -= 1;
      } else if (ch === '{') {
        if (parenDepth <= maxBraceParenDepth) {
          depth += 1;
          seenOpen = true;
        }
      } else if (ch === '}') {
        if (parenDepth <= maxBraceParenDepth) {
          if (!seenOpen) return startIdx + 1;
          depth -= 1;
          if (depth <= 0) bodyClosed = true;
        }
      }
      if (!/\s/.test(ch)) prevNonSpace = ch;
    }

    if (bodyClosed && depth <= 0) {
      if (callBlock && parenDepth > 0 && i + 1 < lines.length && /^\s*\)\s*;?\s*$/.test(lines[i + 1])) {
        return i + 2;
      }
      return i + 1;
    }
    if (!seenOpen && !inBlockComment && !inTemplate) {
      const trimmed = line.trimEnd();
      if (parenDepth === 0 && (trimmed.endsWith(';') || i > startIdx + 3)) return startIdx + 1;
      if (parenDepth > 0 && i > startIdx + 20) return startIdx + 1;
    }
  }
  return seenOpen ? lines.length : startIdx + 1;
}

function findIndentBlockEnd(lines, startIdx) {
  const baseIndent = (lines[startIdx].match(/^\s*/) || [''])[0].length;
  let parenDepth = 0;
  let headerEnded = false;
  let headerEndIdx = startIdx;

  // Scan multi-line Python header (e.g. def foo(\n  a: int,\n) -> None:) until outer `:`
  for (let i = startIdx; i < Math.min(lines.length, startIdx + 25); i += 1) {
    const line = lines[i];
    let quote = null;
    let lastNonSpace = '';
    let sawOuterColon = false;
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      if (quote) {
        if (ch === '\\') { j += 1; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '#') break;
      if (ch === '"' || ch === "'") { quote = ch; lastNonSpace = ch; continue; }
      if (ch === '(' || ch === '[' || ch === '{') parenDepth += 1;
      else if ((ch === ')' || ch === ']' || ch === '}') && parenDepth > 0) parenDepth -= 1;
      else if (ch === ':' && parenDepth === 0) sawOuterColon = true;
      if (!/\s/.test(ch)) lastNonSpace = ch;
    }
    headerEndIdx = i;
    if (parenDepth === 0 && sawOuterColon) {
      if (lastNonSpace !== ':') return i + 1; // single-line suite (e.g. def noop(): pass)
      headerEnded = true;
      break;
    }
  }

  let end = headerEnded ? headerEndIdx + 1 : startIdx + 1;
  const bodyStart = headerEnded ? headerEndIdx + 1 : startIdx + 1;
  for (let i = bodyStart; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const indent = (line.match(/^\s*/) || [''])[0].length;
    if (indent <= baseIndent) break;
    end = i + 1;
  }
  return end;
}

function extractBraceLang(lines, patterns, lexOpts = {}) {
  const syms = [];
  for (let i = 0; i < lines.length && syms.length < MAX_SYMBOLS_PER_FILE; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    for (const pat of patterns) {
      const m = line.match(pat.re);
      if (m) {
        const endLine = pat.singleLine
          ? i + 1
          : findBraceBlockEnd(lines, i, { ...lexOpts, callBlock: Boolean(pat.callBlock) });
        const label = pat.format ? pat.format(m) : `${pat.kind} ${m[1]}`;
        syms.push({ start: i + 1, end: endLine, label });
        break;
      }
    }
  }
  return syms;
}

function extractPython(lines) {
  const syms = [];
  for (let i = 0; i < lines.length && syms.length < MAX_SYMBOLS_PER_FILE; i += 1) {
    const line = lines[i];
    const m = line.match(/^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/);
    if (m) {
      const end = findIndentBlockEnd(lines, i);
      syms.push({ start: i + 1, end, label: `${m[2]} ${m[3]}` });
    }
  }
  return syms;
}

function extractMarkdown(lines) {
  const syms = [];
  let inFence = false;
  for (let i = 0; i < lines.length && syms.length < MAX_SYMBOLS_PER_FILE; i += 1) {
    const t = lines[i].trimStart();
    if (/^(`{3,}|~{3,})/.test(t)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = t.match(/^(#{1,4})\s+(.+)$/);
    if (m) {
      syms.push({ start: i + 1, end: i + 1, label: `${m[1]} ${m[2].trim().slice(0, 70)}` });
    }
  }
  return syms;
}

function extractJsonYaml(lines, isJson) {
  const syms = [];
  const re = isJson
    ? /^(\s{0,2})"([^"]+)"\s*:/
    : /^([A-Za-z0-9_.-]+)\s*:/;
  for (let i = 0; i < lines.length && syms.length < MAX_SYMBOLS_PER_FILE; i += 1) {
    const m = lines[i].match(re);
    if (m) {
      const key = isJson ? m[2] : m[1];
      syms.push({ start: i + 1, end: i + 1, label: key });
    }
  }
  return syms;
}

function extractOutlineForFile(absPath) {
  const st = fs.statSync(absPath);
  if (!st.isFile()) throw new Error('Not a regular file');
  if (st.size > MAX_FILE_BYTES) throw new Error(`File too large (${st.size} bytes)`);
  const content = fs.readFileSync(absPath, 'utf8');
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const ext = path.extname(absPath).toLowerCase();

  let syms = [];
  if (['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
    syms = extractBraceLang(lines, [
      { kind: 'class', re: /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/ },
      { kind: 'interface', re: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/ },
      { kind: 'type', re: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/, singleLine: true },
      { kind: 'enum', re: /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/ },
      { kind: 'fn', re: /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/ },
      { kind: 'const', re: /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/ },
      { kind: 'test', callBlock: true, re: /^\s*(?:describe|it|test)\s*\(\s*(['"`])([^'"`]+)\1/, format: (m) => `test ${m[1]}${m[2].slice(0, 60)}${m[1]}` }
    ], { regexLiterals: true, backtickTemplate: true });
  } else if (ext === '.py') {
    syms = extractPython(lines);
  } else if (['.java', '.kt', '.cs'].includes(ext)) {
    syms = extractBraceLang(lines, [
      { kind: 'type', re: /^\s*(?:public|private|protected|internal|abstract|final|static|sealed|partial|record|\s)*\b(class|interface|enum|record|struct)\s+([A-Za-z_][\w]*)/, format: (m) => `${m[1]} ${m[2]}` },
      { kind: 'method', re: /^\s*(?:public|private|protected|internal)\s+(?:static\s+|async\s+|override\s+|virtual\s+|final\s+)*[A-Za-z_][\w<>[\], ?]*\s+([A-Za-z_][\w]*)\s*\(/, format: (m) => `method ${m[1]}` }
    ], { backtickTemplate: false });
  } else if (ext === '.go') {
    syms = extractBraceLang(lines, [
      { kind: 'type', re: /^\s*type\s+([A-Za-z_][\w]*)\s+(?:struct|interface)\b/ },
      { kind: 'fn', re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)\s*\(/ }
    ], { backtickTemplate: true, templateEscape: null });
  } else if (ext === '.rs') {
    syms = extractBraceLang(lines, [
      { kind: 'item', re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|impl|mod)\s+([A-Za-z_][\w<>]*)/, format: (m) => `${m[1]} ${m[2]}` },
      { kind: 'fn', re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)/ }
    ], { backtickTemplate: false, rustLifetimes: true });
  } else if (['.sh', '.bash', '.zsh', '.ps1'].includes(ext)) {
    syms = extractBraceLang(lines, [
      { kind: 'fn', re: /^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{/ },
      { kind: 'fn', re: /^\s*function\s+([A-Za-z_][\w-]*)\b/ }
    ], {
      hashComments: true,
      backtickTemplate: ext !== '.ps1',
      singleQuoteEscape: null,
      doubleQuoteEscape: ext === '.ps1' ? '`' : '\\'
    });
  } else if (['.md', '.mdx'].includes(ext)) {
    syms = extractMarkdown(lines);
  } else if (ext === '.json') {
    syms = extractJsonYaml(lines, true);
  } else if (['.yml', '.yaml'].includes(ext)) {
    syms = extractJsonYaml(lines, false);
  } else if (['.html', '.vue', '.svelte', '.css', '.scss', '.less'].includes(ext)) {
    syms = extractBraceLang(lines, [
      { kind: 'tag', re: /^\s*<(script|template|style)\b[^>]*>/i, singleLine: true, format: (m) => `<${m[1]}>` },
      { kind: 'rule', re: /^([.#@][A-Za-z0-9_-][^{]{0,50})\{/, format: (m) => m[1].trim() }
    ]);
  }

  return { totalLines: lines.length, syms };
}

export function handleProcOutline(args = {}) {
  const paths = Array.isArray(args.paths) ? args.paths : null;
  if (!paths || paths.length === 0) {
    throw new Error('Missing required parameter: paths (non-empty array of file paths)');
  }
  if (paths.length > MAX_FILES) {
    throw new Error(`Too many paths (${paths.length} > ${MAX_FILES})`);
  }

  const baseCwd = args.cwd ? path.resolve(String(args.cwd)) : process.cwd();
  if (!fs.existsSync(baseCwd)) {
    throw new Error(`Working directory does not exist: ${baseCwd}`);
  }
  const maxBytes = Math.max(500, Math.min(DEFAULT_INLINE_MAX_BYTES, Math.round(Number(args.maxChars) || DEFAULT_INLINE_MAX_BYTES)));

  const blocks = paths.map((rawPath) => {
    try {
      const abs = resolveSafeFile(baseCwd, rawPath);
      const rel = path.relative(baseCwd, abs).replace(/\\/g, '/') || path.basename(abs);
      const { totalLines, syms } = extractOutlineForFile(abs);
      if (syms.length === 0) {
        return `## ${rel} (${totalLines} lines)\n  (no top-level symbols detected)`;
      }
      const lines = syms.map((s) => {
        const range = s.start === s.end ? `L${s.start}` : `L${s.start}-${s.end}`;
        return `  ${range}: ${s.label}`;
      });
      return `## ${rel} (${totalLines} lines)\n${lines.join('\n')}`;
    } catch (err) {
      return `## ${String(rawPath)}\n  [error] ${err.message}`;
    }
  });

  const joined = blocks.join('\n\n');
  if (Buffer.byteLength(joined, 'utf8') <= maxBytes) {
    return { text: joined, isError: false };
  }

  const sizes = blocks.map((b) => Buffer.byteLength(b, 'utf8'));
  const shares = computeWaterFillBudgets(sizes, Math.max(400, maxBytes - 160));
  const folded = blocks.map((b, i) => truncateHeadTail(b, Math.max(120, shares[i])).text).join('\n\n');
  const spill = formatBoundedOutput(joined, { maxBytes, spillPrefix: 'outline' });
  const footer = spill.spillPath ? `\nFull output saved: ${spill.spillPath}` : '';
  const finalText = `${truncateHeadTail(folded, Math.max(256, maxBytes - Buffer.byteLength(footer, 'utf8'))).text}${footer}`;
  return { text: finalText, isError: false };
}
