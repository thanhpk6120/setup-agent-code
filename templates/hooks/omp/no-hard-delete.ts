// @orca-managed-pi-extension
interface PiInstance {
  on(event: string, handler: (event: unknown) => unknown): void;
}

const WIN_SLASH_DEL = /^(?:"(?:[^"\r\n]*[/\\])?(?:del|erase|rd|rmdir)(?:\.exe)?"|'(?:[^'\r\n]*[/\\])?(?:del|erase|rd|rmdir)(?:\.exe)?'|(?:[^\s"';|&`(){}=<>]*[/\\])?(?:del|erase|rd|rmdir)(?:\.exe)?)(?:\/(?:[pfqs]|a(?::?[a-z-]+)?))+(?=$|\s|["'])/i;
const WIN_ARGV_SLASH_DEL = /^(?:[^\s"'`]*[/\\])?(?:del|erase|rd|rmdir)(?:\.exe)?(?:\/(?:[pfqs]|a(?::?[a-z-]+)?))+(?:$|["'])/i;
const DELETE_CMD_AT_START = /^(?:"(?:[^"\r\n]*[/\\])?(?:rm|rmdir|del|erase|rd|ri|Remove-Item|unlink|shred)(?:\.exe)?"|'(?:[^'\r\n]*[/\\])?(?:rm|rmdir|del|erase|rd|ri|Remove-Item|unlink|shred)(?:\.exe)?'|(?:[^\s"';|&`(){}=<>]*[/\\])?(?:rm|rmdir|del|erase|rd|ri|Remove-Item|unlink|shred)(?:\.exe)?)(?:\s+|["']?(?:$|\s))/i;
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'sh.exe', 'bash.exe', 'zsh.exe', 'dash.exe', 'ash.exe']);
const CMD_SHELLS = new Set(['cmd', 'cmd.exe']);
const PWSH_SHELLS = new Set(['powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);
const POSIX_SHELL_VALUE_FLAGS = new Set(['-o', '+o', '--rcfile', '--init-file']);
const PWSH_VALUE_FULL_FLAGS = [
  'workingdirectory', 'windowstyle', 'executionpolicy', 'inputformat',
  'outputformat', 'settingsfile', 'configurationname', 'configurationfile',
  'custompipename', 'version'
];
const PWSH_VALUE_ALIASES = new Set(['wd', 'ep', 'if', 'of', 'w', 'v', 'o']);
const POSIX_CMD_FLAG_RE = /^-[A-Za-z]*c[A-Za-z]*$/;
const POSIX_GLUED_CMD_FLAG_RE = /^(-[A-Za-z]*c[A-Za-z]*)(?=["'])/;
const CMD_FLAG_RE = /^(?:\/[a-z](?::[^\s/]+)?)*\/[ck]$/i;
const CMD_GLUED_CMD_FLAG_RE = /^((?:\/[a-z](?::[^\s/]+)?)*\/[ck])(?=\S)/i;
const PWSH_CMD_FLAG_RE = /^[/-](?:c|co(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?):?$/i;
const PWSH_COLON_CMD_RE = /^([/-](?:c|co(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?):)(.+)$/i;
const PWSH_GLUED_CMD_FLAG_RE = /^([/-](?:c|co(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?):?)(?=["'])/i;
const PWSH_ENC_FLAG_RE = /^[/-](?:e|ec|en(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?):?$/i;
const PWSH_COLON_ENC_RE = /^([/-](?:e|ec|en(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?):)(.+)$/i;
const PWSH_FILE_FLAG_RE = /^[/-](?:f|fi(?:l(?:e)?)?)(?::|$)/i;
const CMD_HEAD_GLUED_RE = /^(?:(?:[A-Za-z]:[/\\]|\\\\)[^\s]*[/\\]|[^\s]*[/\\](?=cmd\.exe\/))?cmd(?:\.exe)?((?:\/[a-z](?::[^\s/]+)?)*\/[ck][\s\S]*)$/i;
const PIPE_PRODUCERS = new Set(['echo', 'printf', 'write-output', 'write']);
const PREFIX_WRAPPERS = new Set(['sudo', 'env', 'command', 'builtin', 'nohup', 'time', 'nice', 'ionice', 'timeout', 'xargs', 'exec', 'call', 'start']);
const WRAPPER_VALUE_FLAGS = new Map<string, Set<string>>([
  ['sudo', new Set(['-u', '--user', '-g', '--group', '-C', '--close-from', '-h', '--host', '-p', '--prompt', '-r', '--role', '-R', '--chroot', '-t', '--type', '-U', '--other-user', '-D', '--chdir', '-T', '--command-timeout'])],
  ['env', new Set(['-u', '--unset', '-C', '--chdir', '--block-signal', '--default-signal', '--ignore-signal'])],
  ['time', new Set(['-o', '--output', '-f', '--format'])],
  ['nice', new Set(['-n', '--adjustment'])],
  ['ionice', new Set(['-c', '--class', '-n', '-p', '--classdata'])],
  ['timeout', new Set(['-k', '--kill-after', '-s', '--signal'])],
  ['xargs', new Set(['-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-J', '-L', '--max-lines', '-n', '--max-args', '-P', '--max-procs', '--process-slot-var', '-R', '-s', '--max-chars', '-S'])],
  ['exec', new Set(['-a'])],
  ['start', new Set(['/d', '/node', '/affinity'])]
]);
const EVAL_WRAPPERS = new Set(['eval', 'iex', 'invoke-expression']);
const PWSH_COMMON_VALUE_FLAGS = new Set([
  '-erroraction', '-ea', '-warningaction', '-wa', '-informationaction', '-infa',
  '-progressaction', '-errorvariable', '-ev', '-warningvariable', '-wv',
  '-informationvariable', '-iv', '-outvariable', '-ov', '-outbuffer', '-ob', '-pipelinevariable', '-pv'
]);
const PWSH_COMMON_SWITCH_FLAGS = new Set([
  '-verbose', '-vb', '-debug', '-db', '-whatif', '-wi', '-confirm', '-cf'
]);
const FIND_VALUE_FLAGS = new Set([
  '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-lname', '-ilname',
  '-regex', '-iregex', '-printf', '-fprint', '-fprint0', '-fls', '-newer', '-anewer', '-cnewer',
  '-samefile', '-type', '-user', '-group', '-perm', '-size', '-mtime', '-atime', '-ctime',
  '-mmin', '-amin', '-cmin', '-maxdepth', '-mindepth', '-inum', '-links', '-uid', '-gid'
]);
const DELETE_BIN_NAMES = new Set(['rm', 'rmdir', 'del', 'erase', 'rd', 'ri', 'remove-item', 'unlink', 'shred']);
const ENV_ASSIGN_RE = /^[A-Za-z_]\w*\+?=/;
const DURATION_ARG_RE = /^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/i;
const SAFE_STMT = /^(?:trash(?:-put)?|gio\s+trash|Recycle(?:-Item)?|Move-Item\s+.*-Destination\s+\$?env:TEMP)\b/i;

type QuotingMode = 'posix' | 'win' | 'cmd';
type ShellKind = 'posix' | 'cmd' | 'pwsh';

interface ShellWord {
  raw: string;
  value: string;
  wasQuoted: boolean;
  start: number;
  end: number;
}

interface CommandPayload {
  kind: 'string' | 'argv';
  value: string | string[];
}

function decodePowerShellBase64(b64: string): string {
  const clean = String(b64 || '').replace(/\s+/g, '');
  if (!clean || !/^[A-Za-z0-9+/=]+$/.test(clean) || clean.length % 4 !== 0) return '';
  try {
    const bin = atob(clean);
    if (bin.length % 2 !== 0) return '';
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-16le').decode(bytes).replace(/\0+$/, '');
  } catch {
    return '';
  }
}

function readShellWord(src: string, start = 0, mode: QuotingMode = 'posix'): ShellWord | null {
  let i = start;
  while (i < src.length && /\s/.test(src[i])) i += 1;
  if (i >= src.length) return null;
  const wordStart = i;
  const headSlice = src.slice(wordStart);
  const isUnquotedWinPath = /^(?:[A-Za-z]:\\|\\\\|\.{1,2}\\)/.test(headSlice) ||
    /^(?![-+/]|\\[-+/])[^\s"'`;&|<>()]+\\[^\s"'`;&|<>()]*\.(?:exe|cmd|bat|com|ps1)(?=[\s/]|$)/i.test(headSlice) ||
    /^(?![-+/]|\\[-+/])[^\s"'`;&|<>()]+\\[^\s"'`;&|<>()]+\\/.test(headSlice);
  let value = '';
  let wasQuoted = false;
  let quote = '';
  let ansiSingle = false;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (quote === "'") {
      if (ansiSingle && ch === '\\' && i + 1 < src.length) {
        const nxt = src[i + 1];
        if (nxt === 'n') { value += '\n'; i += 1; continue; }
        if (nxt === 'r') { value += '\r'; i += 1; continue; }
        if (nxt === 't') { value += '\t'; i += 1; continue; }
        const oct = src.slice(i + 1).match(/^[0-7]{1,3}/);
        if (oct) {
          value += String.fromCharCode(parseInt(oct[0], 8) & 0xff);
          i += oct[0].length;
          continue;
        }
        if (nxt === 'x') {
          const hex = src.slice(i + 2).match(/^[0-9a-fA-F]{1,2}/);
          if (hex) {
            value += String.fromCharCode(parseInt(hex[0], 16));
            i += 1 + hex[0].length;
            continue;
          }
        }
        if (nxt === 'u' || nxt === 'U') {
          const uMatch = src.slice(i + 2).match(nxt === 'u' ? /^[0-9a-fA-F]{1,4}/ : /^[0-9a-fA-F]{1,8}/);
          if (uMatch) {
            const cp = parseInt(uMatch[0], 16);
            if (cp >= 0 && cp <= 0x10ffff) value += String.fromCodePoint(cp);
            i += 1 + uMatch[0].length;
            continue;
          }
        }
        value += nxt;
        i += 1;
        continue;
      }
      if (ch === "'") {
        if (mode === 'win' && src[i + 1] === "'") {
          value += "'";
          i += 1;
        } else {
          quote = '';
          ansiSingle = false;
        }
      } else {
        value += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (mode === 'win') {
        if (ch === '`' && i + 1 < src.length) {
          value += src[i + 1];
          i += 1;
          continue;
        }
        if (ch === '"' && src[i + 1] === '"') {
          value += '"';
          i += 1;
          continue;
        }
        if (ch === '"') {
          quote = '';
          continue;
        }
        value += ch;
        continue;
      }
      if (mode === 'cmd') {
        if (ch === '"' && src[i + 1] === '"') {
          value += '"';
          i += 1;
          continue;
        }
        if (ch === '"') {
          quote = '';
          continue;
        }
        value += ch;
        continue;
      }
      if (ch === '\\' && (src[i + 1] === '\n' || (src[i + 1] === '\r' && src[i + 2] === '\n'))) {
        i += src[i + 1] === '\r' ? 2 : 1;
        continue;
      }
      if (ch === '\\' && i + 1 < src.length && (src[i + 1] === '"' || src[i + 1] === '\\' || src[i + 1] === '$' || src[i + 1] === '`')) {
        value += src[i + 1];
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = '';
        continue;
      }
      value += ch;
      continue;
    }
    if (/\s/.test(ch) || ch === '>' || ch === '<' || (ch === '&' && src[i + 1] === '>')) break;
    if (ch >= '0' && ch <= '9' && i === wordStart && /^\d+[<>]/.test(src.slice(i))) break;
    if (mode === 'posix' && ch === '$' && (src[i + 1] === "'" || src[i + 1] === '"')) {
      wasQuoted = true;
      quote = src[i + 1];
      ansiSingle = quote === "'";
      i += 1;
      continue;
    }
    if (mode === 'posix' && ch === '\\' && i + 1 < src.length) {
      if (src[i + 1] === '\n' || (src[i + 1] === '\r' && src[i + 2] === '\n')) {
        i += src[i + 1] === '\r' ? 2 : 1;
        continue;
      }
      if (isUnquotedWinPath && !/[\s'"&|;<>()]/.test(src[i + 1])) {
        value += ch;
        continue;
      }
      value += src[i + 1];
      i += 1;
      continue;
    }
    if ((mode !== 'cmd' && ch === "'") || ch === '"') {
      wasQuoted = true;
      quote = ch;
      continue;
    }
    value += ch;
  }
  return { raw: src.slice(wordStart, i), value, wasQuoted, start: wordStart, end: i };
}

function skipRedirection(src: string, start = 0, mode: QuotingMode = 'posix'): number {
  let i = start;
  while (i < src.length && /\s/.test(src[i])) i += 1;
  if (i >= src.length) return -1;
  const slice = src.slice(i);
  const dupMatch = slice.match(/^(?:\*|\d*)?[<>]&\s*(?:\d+|-)(?=$|[\s;&|<>()])/);
  if (dupMatch) return i + dupMatch[0].length;
  const opMatch = slice.match(/^(?:&>>?|>&|(?:\*|\d+)?(?:>>>|>>|>\||<<<|<<-|<<|<>|[<>]))/);
  if (!opMatch) return -1;
  const nextPos = i + opMatch[0].length;
  const target = readShellWord(src, nextPos, mode);
  return target && target.end > nextPos ? target.end : nextPos;
}

function readNextWordSkippingRedir(src: string, start = 0, mode: QuotingMode = 'posix'): ShellWord | null {
  let pos = start;
  while (pos < src.length) {
    const rEnd = skipRedirection(src, pos, mode);
    if (rEnd > pos) { pos = rEnd; continue; }
    break;
  }
  const tok = readShellWord(src, pos, mode);
  return tok && tok.end > pos ? tok : null;
}

function stripTrailingRedirectionsLinear(input: string, allowSingleQuote = false): string {
  const s = String(input || '').trimEnd();
  if (!s) return '';
  const rMode: QuotingMode = allowSingleQuote ? 'win' : 'cmd';
  let quote = '';
  let lastValidEnd = s.length;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) {
        if (s[i + 1] === quote) { i += 2; continue; }
        quote = '';
      }
      i += 1;
      continue;
    }
    if (ch === '"' || (allowSingleQuote && ch === "'")) {
      quote = ch;
      i += 1;
      continue;
    }
    const rEnd = skipRedirection(s, i, rMode);
    if (rEnd > i) {
      const candidateEnd = i;
      let j = rEnd;
      let onlyRedirs = true;
      while (j < s.length) {
        while (j < s.length && /\s/.test(s[j])) j += 1;
        if (j >= s.length) break;
        const nextR = skipRedirection(s, j, rMode);
        if (nextR > j) { j = nextR; continue; }
        onlyRedirs = false;
        break;
      }
      if (onlyRedirs) {
        lastValidEnd = candidateEnd;
        break;
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return s.slice(0, lastValidEnd).trimEnd();
}

function stripCmdCaretsOutsideQuotes(str: string): string {
  const s = String(str || '');
  let out = '';
  let inDq = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') {
      inDq = !inDq;
      out += ch;
      continue;
    }
    if (!inDq && ch === '^' && i + 1 < s.length) {
      if (s[i + 1] === '\r' && s[i + 2] === '\n') { i += 2; continue; }
      if (s[i + 1] === '\n') { i += 1; continue; }
      out += s[i + 1];
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function buildCmdCandidates(rawRest: string): string[] {
  const rest = String(rawRest || '').trim();
  const cands = new Set<string>();
  if (!rest) return [];
  const trimmedCmdRest = stripTrailingRedirectionsLinear(rest);
  for (const r of [rest, trimmedCmdRest]) {
    if (r.length >= 2 && r[0] === '"' && r[r.length - 1] === '"') {
      cands.add(r.slice(1, -1));
    }
  }
  const cmdTok = readShellWord(rest, 0, 'cmd');
  if (cmdTok && cmdTok.wasQuoted) {
    cands.add(cmdTok.value);
    const afterCmd = rest.slice(cmdTok.end).trim();
    if (afterCmd && !/^\d*[<>]/.test(afterCmd)) cands.add(rest);
  } else {
    cands.add(rest);
  }
  if (rest.includes('^')) {
    for (const c of [...cands]) cands.add(stripCmdCaretsOutsideQuotes(c));
  }
  return [...cands].filter(Boolean);
}

function splitShellWords(src: string, start = 0, mode: QuotingMode = 'posix'): string[] {
  const words: string[] = [];
  let pos = start;
  while (pos < src.length) {
    const redirEnd = skipRedirection(src, pos, mode);
    if (redirEnd > pos) {
      pos = redirEnd;
      continue;
    }
    const tok = readShellWord(src, pos, mode);
    if (!tok || tok.end <= pos) break;
    words.push(tok.value);
    pos = tok.end;
  }
  return words;
}

function getWordHeadCandidates(word: ShellWord | null): string[] {
  if (!word) return [];
  const out: string[] = [word.value];
  if (!word.wasQuoted && word.raw.includes('\\') && word.raw !== word.value) {
    out.push(word.raw);
  }
  if (!word.raw.startsWith('"') && !word.raw.startsWith("'") && !/^(?:[A-Za-z]:\\|\\\\|\.{1,2}\\)/.test(word.raw)) {
    if (word.value.includes('\\')) out.push(word.value.replace(/\\(.)/g, '$1'));
    if (word.raw.includes('^')) out.push(word.raw.replace(/\^(.)/g, '$1'));
  }
  return out;
}

function isDeleteHead(name: string): boolean {
  const s = String(name || '').trim();
  if (!s) return false;
  if (WIN_ARGV_SLASH_DEL.test(s)) return true;
  const base = s.replace(/^.*[/\\]/, '').replace(/\.exe$/i, '').toLowerCase();
  return DELETE_BIN_NAMES.has(base);
}

function countPosixShellValueArgs(flag: string): number {
  if (!flag || flag.includes('=')) return 0;
  const lower = flag.toLowerCase();
  if (lower === '--rcfile' || lower === '--init-file') return 1;
  if (/^[-+][A-Za-z]+$/.test(flag)) {
    return (flag.match(/[oO]/g) || []).length;
  }
  return 0;
}

function isPwshValueFlag(flag: string): boolean {
  if (flag.includes('=') || flag.includes(':')) return false;
  const m = flag.match(/^(?:--?|\/)([A-Za-z]+)$/);
  if (!m) return false;
  const name = m[1].toLowerCase();
  if (PWSH_VALUE_ALIASES.has(name)) return true;
  if (name.startsWith('co') && !name.startsWith('conf')) return false;
  return name.length >= 2 && PWSH_VALUE_FULL_FLAGS.some((full) => full.startsWith(name));
}

function wrapperFlagTakesValue(wrapper: string, flag: string, valueFlags: Set<string> | undefined): boolean {
  if (!valueFlags || flag.includes('=')) return false;
  if (valueFlags.has(flag) || ((flag.startsWith('--') || wrapper === 'start') && valueFlags.has(flag.toLowerCase()))) return true;
  if (/^-[A-Za-z0-9]{2,}$/.test(flag)) {
    for (let k = 1; k < flag.length - 1; k++) {
      if (valueFlags.has(`-${flag[k]}`)) return false;
    }
    return valueFlags.has(`-${flag[flag.length - 1]}`);
  }
  return false;
}

function getShellKind(cmdName: string): ShellKind | null {
  const base = String(cmdName || '').replace(/^.*[/\\]/, '').toLowerCase();
  if (POSIX_SHELLS.has(base)) return 'posix';
  if (CMD_SHELLS.has(base)) return 'cmd';
  if (PWSH_SHELLS.has(base)) return 'pwsh';
  return null;
}

function extractShellWrapperCandidates(stmt: string, allowBundled = true): { candidates: string[]; ignoreSingleQuote: boolean; winClosingSlash: boolean; posixOnly: boolean } | null {
  let workStmt = stmt;
  const first = readShellWord(workStmt, 0, 'posix');
  if (!first) return null;
  let shellKind: ShellKind | null = null;
  for (const cand of getWordHeadCandidates(first)) {
    shellKind = getShellKind(cand);
    if (shellKind) break;
  }
  let pos = first.end;
  if (!shellKind) {
    const headCands = first.wasQuoted ? getWordHeadCandidates(first) : [first.raw, ...getWordHeadCandidates(first)];
    for (const cand of headCands) {
      const gluedHead = String(cand || '').match(CMD_HEAD_GLUED_RE);
      if (gluedHead) {
        shellKind = 'cmd';
        workStmt = `cmd ${gluedHead[1]}${workStmt.slice(first.end)}`;
        pos = 3;
        break;
      }
    }
  }
  if (!shellKind) return null;
  const wordMode: QuotingMode = shellKind === 'posix' ? 'posix' : (shellKind === 'cmd' ? 'cmd' : 'win');

  let foundCmdFlag = false;
  while (pos < workStmt.length) {
    while (pos < workStmt.length && /\s/.test(workStmt[pos])) pos += 1;
    if (pos >= workStmt.length) break;

    const redirEnd = skipRedirection(workStmt, pos, wordMode);
    if (redirEnd > pos) {
      pos = redirEnd;
      continue;
    }

    const gluedRe = shellKind === 'posix' ? POSIX_GLUED_CMD_FLAG_RE : (shellKind === 'cmd' ? CMD_GLUED_CMD_FLAG_RE : PWSH_GLUED_CMD_FLAG_RE);
    const gluedMatch = workStmt.slice(pos).match(gluedRe);
    if (gluedMatch) {
      pos += gluedMatch[1].length;
      if (shellKind === 'posix') {
        const optCount = (gluedMatch[1].match(/[oO]/g) || []).length;
        for (let oi = 0; oi < optCount; oi++) {
          const oTok = readNextWordSkippingRedir(workStmt, pos, wordMode);
          if (!oTok) break;
          pos = oTok.end;
        }
        const nextTok = readNextWordSkippingRedir(workStmt, pos, wordMode);
        if (nextTok && nextTok.value === '--') pos = nextTok.end;
      }
      foundCmdFlag = true;
      break;
    }

    const tok = readShellWord(workStmt, pos, wordMode);
    if (!tok || tok.end <= pos) return null;
    const val = tok.value;

    if (shellKind === 'pwsh') {
      const colEnc = val.match(PWSH_COLON_ENC_RE);
      if (colEnc) {
        const decoded = decodePowerShellBase64(colEnc[2]);
        return { candidates: decoded ? [decoded] : [], ignoreSingleQuote: false, winClosingSlash: false, posixOnly: false };
      }
      if (PWSH_ENC_FLAG_RE.test(val)) {
        const encTok = readNextWordSkippingRedir(workStmt, tok.end, 'win');
        const decoded = encTok ? decodePowerShellBase64(encTok.value) : '';
        return { candidates: decoded ? [decoded] : [], ignoreSingleQuote: false, winClosingSlash: false, posixOnly: false };
      }
      const colCmd = val.match(PWSH_COLON_CMD_RE);
      if (colCmd) {
        const tail = workStmt.slice(tok.end).trim();
        const cands = new Set<string>([colCmd[2]]);
        if (tail) {
          cands.add(`${colCmd[2]} ${tail}`);
          if (!/\\"/.test(tail)) cands.add(`${colCmd[2]} ${splitShellWords(workStmt, tok.end, 'win').join(' ')}`);
          if (!/`"/.test(tail)) cands.add(`${colCmd[2]} ${splitShellWords(workStmt, tok.end, 'posix').join(' ')}`);
        }
        return { candidates: [...cands].filter(Boolean), ignoreSingleQuote: false, winClosingSlash: false, posixOnly: false };
      }
      if (PWSH_FILE_FLAG_RE.test(val)) return null;
    }

    if (allowBundled && tok.wasQuoted && /\s/.test(val)) {
      const tail = workStmt.slice(tok.end).trim();
      const synthShell = shellKind === 'cmd' ? 'cmd' : (shellKind === 'pwsh' ? 'pwsh' : 'bash');
      const subVal = shellKind === 'cmd' ? val.replace(/\^(.)/g, '$1') : val;
      const bundled = extractShellWrapperCandidates(`${synthShell} ${subVal}${tail ? ` ${tail}` : ''}`, false);
      if (bundled && bundled.candidates.length > 0) return bundled;
      if (shellKind === 'pwsh' && tok.raw.includes('\\"')) {
        const pTok = readShellWord(workStmt, pos, 'posix');
        if (pTok && pTok.value !== val) {
          const bundledPosix = extractShellWrapperCandidates(`pwsh ${pTok.value}${tail ? ` ${tail}` : ''}`, false);
          if (bundledPosix && bundledPosix.candidates.length > 0) return bundledPosix;
        }
      }
    }

    const cmdVal = shellKind === 'cmd' ? val.replace(/\^(.)/g, '$1') : val;
    if (shellKind === 'cmd') {
      const gluedCmdVal = cmdVal.match(CMD_GLUED_CMD_FLAG_RE);
      if (gluedCmdVal) {
        const innerRest = `${cmdVal.slice(gluedCmdVal[1].length)}${workStmt.slice(tok.end)}`;
        return { candidates: buildCmdCandidates(innerRest), ignoreSingleQuote: true, winClosingSlash: true, posixOnly: false };
      }
    }
    const cmdRe = shellKind === 'posix' ? POSIX_CMD_FLAG_RE : (shellKind === 'cmd' ? CMD_FLAG_RE : PWSH_CMD_FLAG_RE);
    if (cmdRe.test(cmdVal)) {
      pos = tok.end;
      if (shellKind === 'posix') {
        const optCount = (val.match(/[oO]/g) || []).length;
        for (let oi = 0; oi < optCount; oi++) {
          const oTok = readNextWordSkippingRedir(workStmt, pos, wordMode);
          if (!oTok) break;
          pos = oTok.end;
        }
      }
      const nextTok = readNextWordSkippingRedir(workStmt, pos, wordMode);
      if (nextTok && nextTok.value === '--') {
        pos = nextTok.end;
      }
      foundCmdFlag = true;
      break;
    }

    if (val === '--') return null;

    const isFlag = val.startsWith('-') ||
      (shellKind === 'posix' && val.startsWith('+')) ||
      (shellKind !== 'posix' && val.startsWith('/'));
    if (!isFlag) {
      if (shellKind === 'pwsh' && !(/\.ps1$/i.test(val) && !/[\s;&|()]/.test(val))) {
        foundCmdFlag = true;
        break;
      }
      return null;
    }

    pos = tok.end;
    let valCount = shellKind === 'posix'
      ? countPosixShellValueArgs(val)
      : (shellKind === 'pwsh' && isPwshValueFlag(val) ? 1 : 0);
    if (shellKind === 'pwsh' && valCount === 0 && /^[/-]i$/i.test(val)) {
      const peek = readNextWordSkippingRedir(workStmt, tok.end, wordMode);
      if (peek && /^(?:text|xml)$/i.test(peek.value)) valCount = 1;
    }
    for (let vi = 0; vi < valCount; vi++) {
      const valTok = readNextWordSkippingRedir(workStmt, pos, wordMode);
      if (!valTok) break;
      pos = valTok.end;
    }
  }

  if (!foundCmdFlag) return null;
  while (pos < workStmt.length) {
    const rEnd = skipRedirection(workStmt, pos, wordMode);
    if (rEnd <= pos) break;
    pos = rEnd;
  }
  const rest = workStmt.slice(pos).trim();
  if (!rest) return null;

  const candidates = new Set<string>();
  const cmdTok = readShellWord(rest, 0, wordMode);
  if (shellKind === 'posix') {
    if (cmdTok && (cmdTok.wasQuoted || cmdTok.value !== cmdTok.raw)) candidates.add(cmdTok.value);
    else candidates.add(rest);
  } else if (shellKind === 'cmd') {
    for (const c of buildCmdCandidates(rest)) candidates.add(c);
  } else {
    const posixTok = readShellWord(rest, 0, 'posix');
    if (posixTok?.wasQuoted && posixTok.end === rest.length && /\\"/.test(rest) && !/`"/.test(rest)) {
      candidates.add(posixTok.value);
    } else if (cmdTok?.wasQuoted && cmdTok.end === rest.length && /`"/.test(rest) && !/\\"/.test(rest)) {
      candidates.add(cmdTok.value);
    } else {
      if (cmdTok && cmdTok.wasQuoted) {
        if (!/\\"/.test(rest)) candidates.add(cmdTok.value);
        if (posixTok?.wasQuoted && !/`"/.test(rest)) candidates.add(posixTok.value);
        const afterCmd = rest.slice(cmdTok.end).trim();
        if (afterCmd && !/^\d*[<>]/.test(afterCmd)) {
          candidates.add(rest);
        }
      } else {
        candidates.add(rest);
      }
      if (!/\\"/.test(rest)) {
        const winJoined = splitShellWords(rest, 0, 'win').join(' ').trim();
        if (winJoined) candidates.add(winJoined);
      }
      if (!/`"/.test(rest)) {
        const posixJoined = splitShellWords(rest, 0, 'posix').join(' ').trim();
        if (posixJoined) candidates.add(posixJoined);
      }
      if (/\\"/.test(rest) && /`"/.test(rest)) {
        const posixJoined = splitShellWords(rest, 0, 'posix').join(' ').trim();
        if (posixJoined) candidates.add(posixJoined);
      }
    }
  }
  return {
    candidates: [...candidates].filter(Boolean),
    ignoreSingleQuote: shellKind === 'cmd',
    winClosingSlash: shellKind === 'cmd',
    posixOnly: shellKind === 'posix'
  };
}

function stepWrapperPrefix(stmt: string): { rest: string; subcommands: string[]; safeLookup: boolean } {
  const first = readShellWord(stmt, 0, 'posix');
  if (!first) return { rest: stmt, subcommands: [], safeLookup: false };
  let wrapper = '';
  for (const cand of getWordHeadCandidates(first)) {
    const b = cand.replace(/^.*[/\\]/, '').replace(/\.exe$/i, '').toLowerCase();
    if (PREFIX_WRAPPERS.has(b)) {
      wrapper = b;
      break;
    }
  }
  if (!wrapper) return { rest: stmt, subcommands: [], safeLookup: false };
  const valueFlags = WRAPPER_VALUE_FLAGS.get(wrapper);
  const subcommands: string[] = [];
  let skippedStartTitle = false;
  let pos = first.end;
  while (pos < stmt.length) {
    const redirEnd = skipRedirection(stmt, pos, 'posix');
    if (redirEnd > pos) {
      pos = redirEnd;
      continue;
    }
    const tok = readShellWord(stmt, pos, 'posix');
    if (!tok || tok.end <= pos) break;
    const r = tok.value;
    if (wrapper === 'start' && tok.wasQuoted && !skippedStartTitle && stmt.slice(tok.end).trim()) {
      const tokBase = r.replace(/^.*[/\\]/, '').replace(/\.exe$/i, '').toLowerCase();
      const tailAfterTitle = stmt.slice(tok.end).trim();
      if (r === '' || (!isDeleteHead(r) && tokBase !== 'find' && !EVAL_WRAPPERS.has(tokBase) && !getShellKind(r) && !PREFIX_WRAPPERS.has(tokBase))) {
        skippedStartTitle = true;
        pos = tok.end;
        continue;
      }
      subcommands.push(tailAfterTitle);
      if (/^\/[A-Za-z]/.test(tailAfterTitle)) subcommands.push(`start "" ${tailAfterTitle}`);
      skippedStartTitle = true;
    }
    if (r === '--') {
      pos = tok.end;
      if (wrapper === 'timeout') {
        const dTok = readNextWordSkippingRedir(stmt, pos, 'posix');
        if (dTok && DURATION_ARG_RE.test(dTok.value)) pos = dTok.end;
      }
      break;
    }
    if (wrapper === 'command' && /^-[A-Za-z]*[vV][A-Za-z]*$/.test(r)) {
      return { rest: stmt, subcommands: [], safeLookup: true };
    }
    if (wrapper === 'env') {
      let splitVal: string | null = null;
      if (r === '--split-string') {
        const sTok = readNextWordSkippingRedir(stmt, tok.end, 'posix');
        if (sTok) {
          splitVal = sTok.value;
          pos = sTok.end;
        }
      } else if (r.startsWith('--split-string=')) {
        splitVal = r.slice('--split-string='.length);
        pos = tok.end;
      } else if (/^-[A-Za-z]*S/.test(r)) {
        const sIdx = r.indexOf('S');
        let earlierConsumed = false;
        for (let k = 1; k < sIdx; k++) {
          if (valueFlags?.has(`-${r[k]}`)) { earlierConsumed = true; break; }
        }
        if (!earlierConsumed) {
          if (r.length > sIdx + 1) {
            splitVal = r.slice(sIdx + 1);
            pos = tok.end;
          } else {
            const sTok = readNextWordSkippingRedir(stmt, tok.end, 'posix');
            if (sTok) {
              splitVal = sTok.value;
              pos = sTok.end;
            }
          }
        }
      }
      if (splitVal !== null) {
        subcommands.push(splitVal);
        subcommands.push(`env ${splitVal}`);
        const tail = stmt.slice(pos).trim();
        if (tail) {
          subcommands.push(`${splitVal} ${tail}`);
          subcommands.push(`env ${splitVal} ${tail}`);
        }
        continue;
      }
    }
    const isWinFlag = (wrapper === 'call' || wrapper === 'start') && /^\/[A-Za-z]/.test(r);
    if (r.startsWith('-') || isWinFlag || (wrapper === 'timeout' && DURATION_ARG_RE.test(r)) || ENV_ASSIGN_RE.test(r)) {
      pos = tok.end;
      if (wrapperFlagTakesValue(wrapper, r, valueFlags)) {
        const valTok = readNextWordSkippingRedir(stmt, pos, 'posix');
        if (valTok) pos = valTok.end;
      }
      continue;
    }
    break;
  }
  return { rest: stmt.slice(pos).trimStart() || stmt, subcommands, safeLookup: false };
}

function extractFindExecSubcommands(stmt: string): { hasDelete: boolean; clauses: string[][] } {
  const first = readShellWord(stmt, 0, 'posix');
  if (!first) return { hasDelete: false, clauses: [] };
  const isFind = getWordHeadCandidates(first).some((cand) => cand.replace(/^.*[/\\]/, '').replace(/\.exe$/i, '').toLowerCase() === 'find');
  if (!isFind) return { hasDelete: false, clauses: [] };
  const clauses: string[][] = [];
  let hasDelete = false;
  let pos = first.end;
  let curClause: string[] | null = null;
  let curClauseUnesc: string[] | null = null;
  let curClauseHasEsc = false;
  while (pos < stmt.length) {
    const redirEnd = skipRedirection(stmt, pos, 'posix');
    if (redirEnd > pos) {
      pos = redirEnd;
      continue;
    }
    const tok = readShellWord(stmt, pos, 'posix');
    if (!tok || tok.end <= pos) break;
    pos = tok.end;
    if (curClause !== null && curClauseUnesc !== null) {
      if (tok.value === ';' || tok.value === '+') {
        if (curClause.length > 0) {
          clauses.push(curClause);
          if (curClauseHasEsc) clauses.push(curClauseUnesc);
        }
        curClause = null;
        curClauseUnesc = null;
        curClauseHasEsc = false;
        continue;
      }
      curClause.push(tok.value);
      if (!tok.raw.startsWith('"') && !tok.raw.startsWith("'") && tok.value.includes('\\') && !/^(?:[A-Za-z]:\\|\\\\|\.{1,2}\\)/.test(tok.raw)) {
        curClauseUnesc.push(tok.value.replace(/\\(.)/g, '$1'));
        curClauseHasEsc = true;
      } else {
        curClauseUnesc.push(tok.value);
      }
      continue;
    }
    const lower = tok.value.toLowerCase();
    if (lower === '-fprintf') {
      const a1 = readNextWordSkippingRedir(stmt, pos, 'posix');
      if (a1) pos = a1.end;
      const a2 = readNextWordSkippingRedir(stmt, pos, 'posix');
      if (a2) pos = a2.end;
      continue;
    }
    if (FIND_VALUE_FLAGS.has(lower)) {
      const a1 = readNextWordSkippingRedir(stmt, pos, 'posix');
      if (a1) pos = a1.end;
      continue;
    }
    if (lower === '-delete') {
      hasDelete = true;
      continue;
    }
    if (lower === '-exec' || lower === '-execdir' || lower === '-ok' || lower === '-okdir') {
      curClause = [];
      curClauseUnesc = [];
      curClauseHasEsc = false;
    }
  }
  if (curClause && curClauseUnesc && curClause.length > 0) {
    clauses.push(curClause);
    if (curClauseHasEsc) clauses.push(curClauseUnesc);
  }
  return { hasDelete, clauses };
}

function extractEvalCandidates(stmt: string): string[] | null {
  const first = readShellWord(stmt, 0, 'posix');
  if (!first) return null;
  let kind = '';
  for (const cand of getWordHeadCandidates(first)) {
    const b = cand.replace(/^.*[/\\]/, '').replace(/\.exe$/i, '').toLowerCase();
    if (EVAL_WRAPPERS.has(b)) {
      kind = b;
      break;
    }
  }
  if (!kind) return null;
  const mode: QuotingMode = kind === 'eval' ? 'posix' : 'win';
  let pos = first.end;
  const parts: string[] = [];
  let sawDashDash = false;
  while (pos < stmt.length) {
    const redirEnd = skipRedirection(stmt, pos, mode);
    if (redirEnd > pos) {
      pos = redirEnd;
      continue;
    }
    const tok = readShellWord(stmt, pos, mode);
    if (!tok || tok.end <= pos) break;
    pos = tok.end;
    if (!sawDashDash && parts.length === 0 && tok.value === '--') {
      sawDashDash = true;
      continue;
    }
    if (kind !== 'eval' && !sawDashDash && parts.length === 0) {
      const colCmd = tok.value.match(PWSH_COLON_CMD_RE);
      if (colCmd) {
        parts.push(colCmd[2]);
        continue;
      }
      if (PWSH_CMD_FLAG_RE.test(tok.value)) continue;
      if (/^-[A-Za-z]+(?::.*)?$/.test(tok.value)) {
        if (!tok.value.includes(':') && PWSH_COMMON_VALUE_FLAGS.has(tok.value.toLowerCase())) {
          const vTok = readNextWordSkippingRedir(stmt, pos, mode);
          if (vTok) pos = vTok.end;
        }
        continue;
      }
    }
    parts.push(tok.value);
  }
  const joined = parts.join(' ').trim();
  return joined ? [joined] : [];
}

function findCloseDoubleQuote(src: string, start: number): number {
  for (let j = start; j < src.length; j++) {
    const c = src[j];
    if (c === '\\' && j + 1 < src.length) {
      j += 1;
      continue;
    }
    if (c === '`' && (src[j + 1] === '"' || src[j + 1] === '`')) {
      j += 1;
      continue;
    }
    if (c === '"') return j;
  }
  return -1;
}

function matchParenSingleString(
  src: string,
  openIdx: number,
  opts: { ignoreSingleQuote?: boolean; winClosingSlash?: boolean; posixOnly?: boolean } = {}
): { literal: string; endIdx: number } | null {
  let j = openIdx + 1;
  while (j < src.length && /\s/.test(src[j])) j += 1;
  const q = src[j];
  if (q !== '"' && (opts?.ignoreSingleQuote || q !== "'")) return null;
  const qStart = j;
  j += 1;
  while (j < src.length) {
    const c = src[j];
    if (c === '\\' && j + 1 < src.length && q === '"') {
      if (src[j + 1] === '"') {
        if (opts?.winClosingSlash) { j += 1; continue; }
        if (!opts?.posixOnly && (src[j + 2] === undefined || /[\s;&|)}>\/,+.\[:=-]/.test(src[j + 2]))) return null;
      }
      j += 2;
      continue;
    }
    if (!opts?.posixOnly && c === '`' && j + 1 < src.length && q === '"') { j += 2; continue; }
    if (c === q) {
      if (!opts?.posixOnly && src[j + 1] === q) { j += 2; continue; }
      const qEnd = j + 1;
      let k = qEnd;
      while (k < src.length && /\s/.test(src[k])) k += 1;
      if (src[k] === ')') return { literal: src.slice(qStart, qEnd), endIdx: k };
      return null;
    }
    j += 1;
  }
  return null;
}

function scanDollarSubshell(
  src: string,
  start: number,
  ignoreSingleQuote: boolean,
  innerWinClosingSlash: boolean,
  posixOnly = false,
  recDepth = 0
): { sub: string; endPos: number; depth: number; sawInnerEscapedDq: boolean } {
  let depth = 1;
  let j = start;
  let inInnerQuote = '';
  let inInnerAnsiSingle = false;
  let sawInnerEscapedDq = false;
  const caseDepths: number[] = [];
  const closingInnerTicks = new Set<number>();
  let curWord = '';
  while (j < src.length && depth > 0) {
    const c = src[j];
    if (inInnerQuote) {
      if (inInnerQuote === "'" && inInnerAnsiSingle && c === '\\' && j + 1 < src.length) { j += 2; continue; }
      if (inInnerQuote === '"' && c === '$' && src[j + 1] === '(' && recDepth < 8) {
        let nested = scanDollarSubshell(src, j + 2, ignoreSingleQuote, innerWinClosingSlash, posixOnly, recDepth + 1);
        if (nested.depth > 0 && nested.sawInnerEscapedDq && !innerWinClosingSlash) {
          nested = scanDollarSubshell(src, j + 2, ignoreSingleQuote, true, posixOnly, recDepth + 1);
        }
        if (nested.sawInnerEscapedDq) sawInnerEscapedDq = true;
        j = nested.endPos + 1;
        continue;
      }
      if (inInnerQuote === '"' && c === '\\' && src[j + 1] === '"') {
        sawInnerEscapedDq = true;
        if (innerWinClosingSlash) {
          inInnerQuote = '';
          j += 2;
          continue;
        }
        j += 2;
        continue;
      }
      if (inInnerQuote === '"' && c === '`') {
        if (!posixOnly && (src[j + 1] === '"' || src[j + 1] === '`')) { j += 2; continue; }
        if (posixOnly || !/^[0abefnrtv'$](?![A-Za-z0-9_/-])/.test(src.slice(j + 1, j + 3))) {
          let closeBt = -1;
          for (let k = j + 1; k < src.length; k++) {
            if (src[k] === '\\' && k + 1 < src.length) { k += 1; continue; }
            if (src[k] === '`') { closeBt = k; break; }
          }
          if (closeBt !== -1) { j = closeBt + 1; continue; }
        }
      }
      if (inInnerQuote === '"' && c === '\\' && src[j + 1] === '\r' && src[j + 2] === '\n') { j += 3; continue; }
      if (inInnerQuote === '"' && c === '\\' && j + 1 < src.length) { j += 2; continue; }
      if (c === inInnerQuote) {
        inInnerQuote = '';
        inInnerAnsiSingle = false;
      }
      j += 1;
      continue;
    }
    if (!/[\s;&|(){}]/.test(c)) {
      curWord += c;
    } else {
      if (curWord === 'case' && /\besac\b/.test(src.slice(j))) caseDepths.push(depth);
      else if (curWord === 'esac' && caseDepths.length > 0 && caseDepths[caseDepths.length - 1] === depth) caseDepths.pop();
      curWord = '';
    }
    if (!ignoreSingleQuote && !posixOnly && c === '<' && src[j + 1] === '#') {
      const closeIdx = src.indexOf('#>', j + 2);
      if (closeIdx !== -1) {
        j = closeIdx + 2;
        continue;
      }
    }
    if (!ignoreSingleQuote && c === '#' && (j === start || /[\s;&|(){}]/.test(src[j - 1]))) {
      while (j + 1 < src.length && src[j + 1] !== '\r' && src[j + 1] !== '\n') j += 1;
      j += 1;
      continue;
    }
    if (!ignoreSingleQuote && !posixOnly && c === '`') {
      if (closingInnerTicks.has(j)) { j += 1; continue; }
      const nxt = src[j + 1] || '';
      if (nxt !== ')' && nxt !== '"' && nxt !== "'" && nxt !== '\r' && nxt !== '\n') {
        let tIdx = -1;
        let tQ = '';
        for (let k = j + 1; k < src.length; k++) {
          const kc = src[k];
          if (tQ) {
            if (tQ === '"' && (kc === '\\' || kc === '`') && k + 1 < src.length) { k += 1; continue; }
            if (kc === tQ) tQ = '';
            continue;
          }
          if (kc === '\\' && src[k + 1] === '`') { k += 1; continue; }
          if (kc === '#' && (k === j + 1 || /[\s;&|(){}]/.test(src[k - 1]))) {
            while (k + 1 < src.length && src[k + 1] !== '\r' && src[k + 1] !== '\n') k += 1;
            continue;
          }
          if (kc === '"' || kc === "'") { tQ = kc; continue; }
          if (kc === '`') { tIdx = k; break; }
        }
        if (tIdx !== -1) {
          closingInnerTicks.add(tIdx);
          j += 1;
          continue;
        }
      }
      j += (src[j + 1] === '\r' && src[j + 2] === '\n') ? 3 : (j + 1 < src.length ? 2 : 1);
      continue;
    }
    if (c === '\\' && j + 1 < src.length) {
      if (!posixOnly && (src[j + 1] === ')' || src[j + 1] === '"')) {
        const before = src.slice(start, j + 1);
        if (/(?:^|[\s(:="])(?:[A-Za-z]:\\|\\\\|\.{1,2}\\)[^\s"'`;&|<>()]*\\$/.test(before) ||
            /(?:^|[\s(:="])(?![-+/])[^\s"'`;&|<>()]+\\[^\s"'`;&|<>()]*\\$/.test(before)) {
          j += 1;
          continue;
        }
      }
      j += src[j + 1] === '\r' && src[j + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (!ignoreSingleQuote && c === '$' && src[j + 1] === "'") {
      inInnerQuote = "'";
      inInnerAnsiSingle = true;
      j += 2;
      continue;
    }
    if ((!ignoreSingleQuote && c === "'") || c === '"') {
      inInnerQuote = c;
      j += 1;
      continue;
    }
    if (c === '(') {
      depth += 1;
    } else if (c === ')') {
      if (caseDepths.length > 0 && caseDepths[caseDepths.length - 1] === depth) {
        j += 1;
        continue;
      }
      depth -= 1;
    }
    j += 1;
  }
  return {
    sub: src.slice(start, depth === 0 ? j - 1 : j),
    endPos: j - 1,
    depth,
    sawInnerEscapedDq
  };
}

function splitCommandSegmentsWithMeta(
  text: string,
  opts: { ignoreSingleQuote?: boolean; winClosingSlash?: boolean; posixOnly?: boolean; psBacktickEscape?: boolean; cmdCaretContinuation?: boolean } = {}
): { segments: string[]; pipePairs: Array<[string, string]> } {
  const src = String(text || '');
  const ignoreSingleQuote = Boolean(opts?.ignoreSingleQuote);
  const winClosingSlash = Boolean(opts?.winClosingSlash);
  const posixOnly = Boolean(opts?.posixOnly);
  const psBacktickEscape = Boolean(opts?.psBacktickEscape);
  const cmdCaretContinuation = Boolean(opts?.cmdCaretContinuation);
  const segments: string[] = [];
  const pipePairs: Array<[string, string]> = [];
  const closingTicks = new Set<number>();
  const midWordClosingTicks = new Set<number>();
  const groupStack: Array<{ segs: string[]; incomingPipeLhs: string[] }> = [];
  let lastClosedGroupSegs: string[] = [];
  let pipeLhsList: string[] = [];
  let buf = '';
  let dqContent = '';
  let quote = '';
  let ansiSingle = false;
  let sawEscapedDq = false;
  let sawUnquotedEscapedDq = false;
  let sawPathLikeClosingDq = false;
  let sawUnquotedBacktickPair = false;
  let sawUnquotedCaretNl = false;
  let paramBraceDepth = 0;
  let prevWasPipe = false;
  const flush = (kind: 'end' | 'pipe' | 'group-open' | 'group-close' | 'newline' = 'end') => {
    const trimmed = buf.trim();
    buf = '';
    if (trimmed) {
      segments.push(trimmed);
      if (prevWasPipe && pipeLhsList.length > 0) {
        for (const lhsSeg of pipeLhsList) pipePairs.push([lhsSeg, trimmed]);
      } else if (groupStack.length > 0 && groupStack[groupStack.length - 1].incomingPipeLhs.length > 0) {
        for (const lhsSeg of groupStack[groupStack.length - 1].incomingPipeLhs) pipePairs.push([lhsSeg, trimmed]);
      }
      if (groupStack.length > 0) groupStack[groupStack.length - 1].segs.push(trimmed);
      if (kind === 'pipe') {
        pipeLhsList = [trimmed];
        prevWasPipe = true;
        lastClosedGroupSegs = [];
      } else {
        pipeLhsList = [];
        prevWasPipe = false;
        lastClosedGroupSegs = [];
      }
    } else if (kind === 'pipe') {
      if (lastClosedGroupSegs.length > 0) {
        pipeLhsList = lastClosedGroupSegs;
        prevWasPipe = true;
        lastClosedGroupSegs = [];
      }
    } else if (kind === 'newline') {
      if (!prevWasPipe) {
        pipeLhsList = [];
        lastClosedGroupSegs = [];
      }
    } else if (kind === 'end') {
      prevWasPipe = false;
      pipeLhsList = [];
      lastClosedGroupSegs = [];
    }
    if (kind === 'group-open') {
      const inheritedLhs = prevWasPipe && pipeLhsList.length > 0
        ? [...pipeLhsList]
        : (groupStack.length > 0 ? [...groupStack[groupStack.length - 1].incomingPipeLhs] : []);
      groupStack.push({ segs: [], incomingPipeLhs: inheritedLhs });
      prevWasPipe = false;
      pipeLhsList = [];
    } else if (kind === 'group-close') {
      const popped = groupStack.pop();
      const poppedSegs = popped ? popped.segs : [];
      if (groupStack.length > 0) groupStack[groupStack.length - 1].segs.push(...poppedSegs);
      lastClosedGroupSegs = poppedSegs;
    }
  };
  const pushSub = (subText: string, subOpts: { ignoreSingleQuote?: boolean; winClosingSlash?: boolean; posixOnly?: boolean; psBacktickEscape?: boolean; cmdCaretContinuation?: boolean }) => {
    const subRes = splitCommandSegmentsWithMeta(subText, subOpts);
    segments.push(...subRes.segments);
    pipePairs.push(...subRes.pipePairs);
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote === "'") {
      if (ansiSingle && ch === '\\' && i + 1 < src.length) {
        buf += ch + src[i + 1];
        i += 1;
        continue;
      }
      buf += ch;
      if (ch === "'") {
        quote = '';
        ansiSingle = false;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && src[i + 1] === '"') {
        sawEscapedDq = true;
        const after = src[i + 2];
        const isBoundary = after === undefined || /[\s;&|)}>]/.test(after);
        const isWinPathAfter = isBoundary || /[\/,+.\[:=-]/.test(after);
        const dqWithSlash = dqContent + '\\';
        const isExplicitWinPath = !posixOnly && !dqContent.includes('\\"') && isWinPathAfter && /(?:^|[\s:=])(?:[A-Za-z]:\\|\\\\|\.{1,2}\\)/.test(dqWithSlash);
        const isWinClosingSlash = isExplicitWinPath || winClosingSlash;
        if (!posixOnly && !dqContent.includes('\\"') && !/\s$/.test(dqContent) && (isBoundary || (dqContent.includes('\\') && isWinPathAfter))) {
          sawPathLikeClosingDq = true;
        }
        if (isWinClosingSlash) {
          buf += '\\"';
          quote = '';
          dqContent = '';
          i += 1;
          continue;
        }
        buf += '\\"';
        dqContent += '\\"';
        i += 1;
        continue;
      }
      if (ch === '\\' && !winClosingSlash && (src[i + 1] === '\n' || (src[i + 1] === '\r' && src[i + 2] === '\n'))) {
        i += src[i + 1] === '\r' ? 2 : 1;
        continue;
      }
      if (ch === '\\' && !(src[i + 1] === '$' && src[i + 2] === '(') && i + 1 < src.length) {
        const pair = ch + src[i + 1];
        buf += pair;
        dqContent += pair;
        i += 1;
        continue;
      }
      if (ch === '`') {
        const nxt = src[i + 1] || '';
        const nxt2 = src[i + 2] || '';
        let end = -1;
        let balancedOuterBacktick = false;
        if (posixOnly) {
          for (let k = i + 1; k < src.length; k++) {
            if (src[k] === '\\' && k + 1 < src.length) { k += 1; continue; }
            if (src[k] === '`') { end = k; break; }
          }
        } else {
          const closeDq = findCloseDoubleQuote(src, i + 1);
          const limit = closeDq !== -1 ? closeDq : src.length;
          for (let k = i + 1; k < limit; k++) {
            if (src[k] === '\\' && k + 1 < limit) { k += 1; continue; }
            if (src[k] === '`') { end = k; break; }
          }
          const isSinglePsChar = /[0abefnrtv'$]/.test(nxt) && !(nxt === '$' && nxt2 === '(') && !/[A-Za-z0-9_/-]/.test(nxt2);
          const closeDqBeforeSep = closeDq !== -1 && /^\s*(?:&&|\|\||[;|&])/.test(src.slice(closeDq + 1));
          if (end === -1 && !closeDqBeforeSep && nxt !== '`') {
            let innerDq = false;
            let innerSq = false;
            for (let k = i + 1; k < src.length; k++) {
              if (!innerSq && src[k] === '\\' && k + 1 < src.length) { k += 1; continue; }
              if (!innerDq && src[k] === "'") { innerSq = !innerSq; continue; }
              if (innerSq) continue;
              if (src[k] === '"') { innerDq = !innerDq; continue; }
              if (!innerDq && src[k] === '#' && (k === i + 1 || /[\s;&|(){}]/.test(src[k - 1]))) {
                while (k + 1 < src.length && src[k + 1] !== '\r' && src[k + 1] !== '\n' && src[k + 1] !== '`') k += 1;
                continue;
              }
              if (src[k] === '`') {
                if (!innerDq) {
                  const afterEnd = src[k + 1] || '';
                  const endIsPsEscape = isSinglePsChar && /[0abefnrtv'`$]/.test(afterEnd);
                  const endIsPsQuote = isSinglePsChar && afterEnd === '"' && src[k + 2] !== undefined && !/[\s;&|)}]/.test(src[k + 2]) && findCloseDoubleQuote(src, k + 2) !== -1;
                  if (!endIsPsEscape && !endIsPsQuote) {
                    end = k;
                    balancedOuterBacktick = true;
                  }
                  break;
                }
                if (nxt === '"' && src[k + 1] === '"') break;
              }
            }
          }
        }
        let usePosixBacktick = false;
        if (end !== -1) {
          if (posixOnly || balancedOuterBacktick) {
            usePosixBacktick = true;
          } else if (nxt === '$' && nxt2 === '(') {
            usePosixBacktick = true;
          } else if (/[0abefnrtv'$]/.test(nxt) && !/[A-Za-z0-9_/-]/.test(nxt2)) {
            const afterEnd = src[end + 1] || '';
            const endIsPsEscape = /[0abefnrtv'`$]/.test(afterEnd);
            const endIsPsQuote = afterEnd === '"' && src[end + 2] !== undefined && !/[\s;&|)}]/.test(src[end + 2]) && findCloseDoubleQuote(src, end + 2) !== -1;
            usePosixBacktick = !endIsPsEscape && !endIsPsQuote;
          } else if (nxt !== '"' && nxt !== '`') {
            usePosixBacktick = true;
          }
        }
        if (usePosixBacktick) {
          const sub = src.slice(i + 1, end);
          if (sub.trim()) {
            pushSub(sub, opts);
            const unescapedSub = sub.replace(/\\(["\\`$])/g, '$1');
            if (unescapedSub !== sub) pushSub(unescapedSub, opts);
          }
          i = end;
          continue;
        }
        if (!posixOnly) {
          const isSimplePsEscape = (nxt === '"' && findCloseDoubleQuote(src, i + 2) !== -1) ||
            nxt === '`' ||
            (/[0abefnrtv'$]/.test(nxt) && !(nxt === '$' && nxt2 === '(') && !/[A-Za-z0-9_/-]/.test(nxt2));
          if (isSimplePsEscape) {
            const pair = ch + nxt;
            buf += pair;
            dqContent += pair;
            i += 1;
            continue;
          }
        }
        if (end !== -1) {
          const sub = src.slice(i + 1, end);
          if (sub.trim()) {
            pushSub(sub, opts);
            const unescapedSub = sub.replace(/\\(["\\`$])/g, '$1');
            if (unescapedSub !== sub) pushSub(unescapedSub, opts);
          }
          i = end;
          continue;
        }
      }
      if (ch === '"') {
        quote = '';
        dqContent = '';
        buf += ch;
        continue;
      }
      if (ch === '$' && src[i + 1] === '(') {
        let res = scanDollarSubshell(src, i + 2, ignoreSingleQuote, winClosingSlash, posixOnly);
        let subOpts = opts;
        if (res.depth > 0 && res.sawInnerEscapedDq && !winClosingSlash) {
          res = scanDollarSubshell(src, i + 2, ignoreSingleQuote, true, posixOnly);
          subOpts = { ...opts, winClosingSlash: true };
        }
        if (res.sub.trim()) pushSub(res.sub, subOpts);
        i = res.endPos;
        continue;
      }
      buf += ch;
      dqContent += ch;
      continue;
    }
    if (ch === '\\' && !winClosingSlash && (src[i + 1] === '\n' || (src[i + 1] === '\r' && src[i + 2] === '\n'))) {
      if (!posixOnly && (/(?:^|[\s(:="])(?:[A-Za-z]:\\|\\\\|\.{1,2}\\)[^\s"'`;&|<>()]*\\$/.test(buf + '\\') || /(?:^|[\s(:="])(?![-+/])[^\s"'`;&|<>()]+\\[^\s"'`;&|<>()]*\\$/.test(buf + '\\'))) {
        buf += ch;
        continue;
      }
      i += src[i + 1] === '\r' ? 2 : 1;
      continue;
    }
    if (ch === '\\' && i + 1 < src.length) {
      if (winClosingSlash) {
        buf += ch;
        continue;
      }
      if (src[i + 1] === '"') sawUnquotedEscapedDq = true;
      if (!posixOnly && /^[;&|)}"]$/.test(src[i + 1]) && (/(?:^|[\s(:="])(?:[A-Za-z]:\\|\\\\|\.{1,2}\\)[^\s"'`;&|<>()]*\\$/.test(buf + '\\') || /(?:^|[\s(:="])(?![-+/])[^\s"'`;&|<>()]+\\[^\s"'`;&|<>()]*\\$/.test(buf + '\\'))) {
        buf += ch;
        continue;
      }
      buf += ch + src[i + 1];
      i += 1;
      continue;
    }
    if (!posixOnly && ch === '^' && (src[i + 1] === '\n' || (src[i + 1] === '\r' && src[i + 2] === '\n'))) {
      sawUnquotedCaretNl = true;
      if (cmdCaretContinuation) {
        i += src[i + 1] === '\r' ? 2 : 1;
        continue;
      }
    }
    if (!ignoreSingleQuote && ch === '$' && src[i + 1] === "'") {
      quote = "'";
      ansiSingle = true;
      buf += "$'";
      i += 1;
      continue;
    }
    if ((!ignoreSingleQuote && ch === "'") || ch === '"') {
      quote = ch;
      if (ch === '"') dqContent = '';
      buf += ch;
      continue;
    }
    if (ch === '$' && src[i + 1] === '{') {
      paramBraceDepth += 1;
      buf += '${';
      i += 1;
      continue;
    }
    if (ch === '}' && paramBraceDepth > 0) {
      paramBraceDepth -= 1;
      buf += ch;
      continue;
    }
    if (ch === '$' && src[i + 1] === '(') {
      flush();
      i += 1;
      continue;
    }
    if (ch === '(' && buf.trim() !== '') {
      const m = matchParenSingleString(src, i, opts);
      if (m) {
        buf += ` ${m.literal}`;
        if (m.literal.startsWith('"') && (m.literal.includes('$(') || m.literal.includes('`'))) {
          pushSub(m.literal, opts);
        }
        i = m.endIdx;
        continue;
      }
    }
    if (ch === '&') {
      if (src[i + 1] === '&') {
        flush();
        i += 1;
        continue;
      }
      if (buf.endsWith('>') || buf.endsWith('<') || src[i + 1] === '>') {
        buf += ch;
        continue;
      }
      if (buf.trim() === '') {
        buf += ch;
        continue;
      }
      flush();
      continue;
    }
    if (ch === '{' && src[i + 1] === '}') {
      buf += '{}';
      i += 1;
      continue;
    }
    if (!posixOnly && !ignoreSingleQuote && ch === '<' && src[i + 1] === '#') {
      const closeIdx = src.indexOf('#>', i + 2);
      if (closeIdx !== -1) {
        buf += ' ';
        i = closeIdx + 1;
        continue;
      }
    }
    if (!ignoreSingleQuote && paramBraceDepth === 0 && ch === '#' && (i === 0 || /[\s;&|(){}]/.test(src[i - 1])) && !/(?:^|[\s/\\"'&|;(])cmd(?:\.exe)?(?:["']?(?:\s|\/[a-z]))/i.test(buf)) {
      while (i + 1 < src.length && src[i + 1] !== '\r' && src[i + 1] !== '\n') i += 1;
      continue;
    }
    if (ch === '`') {
      if (psBacktickEscape) {
        if (/(?:^|\s)[A-Za-z_]\w*\+?=$/.test(buf)) {
          flush('end');
          continue;
        }
        if (src[i + 1] === '\r' && src[i + 2] === '\n') {
          buf += ' ';
          i += 2;
          continue;
        }
        if (src[i + 1] === '\r' || src[i + 1] === '\n') {
          buf += ' ';
          i += 1;
          continue;
        }
        if (i + 1 < src.length) {
          buf += src[i + 1];
          i += 1;
          continue;
        }
        continue;
      }
      if (closingTicks.has(i)) {
        flush('end');
        continue;
      }
      if (midWordClosingTicks.has(i)) {
        continue;
      }
      if (!posixOnly) {
        let unquotedTick = -1;
        if (src[i + 1] !== '\r' && src[i + 1] !== '\n') {
          let inQ = '';
          for (let k = i + 1; k < src.length; k++) {
            const kc = src[k];
            if (inQ) {
              if (inQ === '"' && (kc === '\\' || kc === '`') && k + 1 < src.length) { k += 1; continue; }
              if (kc === inQ) inQ = '';
              continue;
            }
            if (kc === '\\' && src[k + 1] === '`') { k += 1; continue; }
            if (kc === '#' && (k === i + 1 || /[\s;&|(){}]/.test(src[k - 1]))) {
              while (k + 1 < src.length && src[k + 1] !== '\r' && src[k + 1] !== '\n') k += 1;
              continue;
            }
            if (kc === '"' || kc === "'") { inQ = kc; continue; }
            if (kc === '`') { unquotedTick = k; break; }
          }
        }
        if (unquotedTick === -1) {
          if (src[i + 1] === '\r' && src[i + 2] === '\n') {
            buf += ' ';
            i += 2;
            continue;
          }
          if (src[i + 1] === '\r' || src[i + 1] === '\n') {
            buf += ' ';
            i += 1;
            continue;
          }
          if (i + 1 < src.length) {
            buf += src[i + 1];
            i += 1;
            continue;
          }
          continue;
        }
        if (!/(?:^|\s)[A-Za-z_]\w*\+?=$/.test(buf)) sawUnquotedBacktickPair = true;
        if (/[A-Za-z0-9_.:\\/-]$/.test(buf)) {
          const sub = src.slice(i + 1, unquotedTick);
          if (/[\s;&|()]/.test(sub) || isDeleteHead(sub.trim())) {
            pushSub(sub, opts);
            i = unquotedTick;
            continue;
          }
          midWordClosingTicks.add(unquotedTick);
          continue;
        }
        closingTicks.add(unquotedTick);
      }
      flush('end');
      continue;
    }
    if (ch === '|') {
      if (src[i + 1] === '|') {
        flush('end');
        i += 1;
        continue;
      }
      if (buf.endsWith('>')) {
        buf += ch;
        continue;
      }
      if (src[i + 1] === '&') {
        flush('pipe');
        i += 1;
        continue;
      }
      flush('pipe');
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      flush('newline');
      continue;
    }
    if (ch === '(' || ch === '{') {
      flush('group-open');
      continue;
    }
    if (ch === ')' || ch === '}') {
      flush('group-close');
      continue;
    }
    if (ch === ';') {
      flush('end');
      continue;
    }
    buf += ch;
  }
  flush('end');
  if (!ignoreSingleQuote && quote === "'") {
    const retry = splitCommandSegmentsWithMeta(src, { ...opts, ignoreSingleQuote: true });
    for (const seg of retry.segments) {
      if (!segments.includes(seg)) segments.push(seg);
    }
    for (const pair of retry.pipePairs) pipePairs.push(pair);
  }
  if (!winClosingSlash && !posixOnly && ((sawEscapedDq && (quote === '"' || sawUnquotedEscapedDq || sawPathLikeClosingDq)) || (sawUnquotedEscapedDq && quote === '"'))) {
    const retry = splitCommandSegmentsWithMeta(src, { ...opts, winClosingSlash: true });
    for (const seg of retry.segments) {
      if (!segments.includes(seg)) segments.push(seg);
    }
    for (const pair of retry.pipePairs) pipePairs.push(pair);
  }
  if (!posixOnly && !psBacktickEscape && sawUnquotedBacktickPair) {
    const retry = splitCommandSegmentsWithMeta(src, { ...opts, psBacktickEscape: true });
    for (const seg of retry.segments) {
      if (!segments.includes(seg)) segments.push(seg);
    }
    for (const pair of retry.pipePairs) pipePairs.push(pair);
  }
  if (!posixOnly && !cmdCaretContinuation && sawUnquotedCaretNl) {
    const retry = splitCommandSegmentsWithMeta(src, { ...opts, cmdCaretContinuation: true });
    for (const seg of retry.segments) {
      if (!segments.includes(seg)) segments.push(seg);
    }
    for (const pair of retry.pipePairs) pipePairs.push(pair);
  }
  return { segments, pipePairs };
}

function splitCommandSegments(text: string, opts: { ignoreSingleQuote?: boolean; winClosingSlash?: boolean; posixOnly?: boolean; psBacktickEscape?: boolean; cmdCaretContinuation?: boolean } = {}): string[] {
  return splitCommandSegmentsWithMeta(text, opts).segments;
}

function isHardDeleteSegment(stmt: string, depth = 0): boolean {
  let cur = String(stmt || '').trim();
  for (let i = 0; i < 12 && cur; i++) {
    const rawCur = cur;
    let strippedPrefix = true;
    while (strippedPrefix && cur) {
      strippedPrefix = false;
      const redirEnd = skipRedirection(cur, 0, 'posix');
      if (redirEnd > 0) {
        const afterR = cur.slice(redirEnd).trimStart();
        if (!afterR) return false;
        if (afterR !== cur) {
          cur = afterR;
          strippedPrefix = true;
          continue;
        }
      }
      const psAssign = cur.match(/^\$[A-Za-z_][\w:]*\s*=\s*/);
      if (psAssign) {
        const afterPs = cur.slice(psAssign[0].length).trimStart();
        if (afterPs && !afterPs.startsWith('"') && !afterPs.startsWith("'") && afterPs !== cur) {
          cur = afterPs;
          strippedPrefix = true;
          continue;
        }
      }
      const envWord = readShellWord(cur, 0, 'posix');
      if (envWord && !envWord.raw.startsWith('"') && !envWord.raw.startsWith("'") && ENV_ASSIGN_RE.test(envWord.value)) {
        const afterEnv = cur.slice(envWord.end).trimStart();
        if (!afterEnv) return false;
        if (afterEnv !== cur) {
          cur = afterEnv;
          strippedPrefix = true;
        }
      }
    }
    const firstWord = readShellWord(cur, 0, 'posix');
    if (DELETE_CMD_AT_START.test(cur) || WIN_SLASH_DEL.test(cur)) return true;
    if (firstWord && getWordHeadCandidates(firstWord).some((cand) => isDeleteHead(cand))) return true;
    const findInfo = extractFindExecSubcommands(cur);
    if (findInfo.hasDelete) return true;
    if (depth < 4 && rawCur.includes('<<<')) {
      const hsSink = getPipeEvalSinkKind(cur);
      if (hsSink) {
        const hsOpts = {
          ignoreSingleQuote: hsSink === 'cmd',
          winClosingSlash: hsSink === 'cmd',
          posixOnly: hsSink === 'posix'
        };
        for (const hs of extractHereStringPayloads(rawCur, hsSink === 'posix' ? 'posix' : 'win')) {
          if (hasUnsafeHardDelete(hs, depth + 1, hsOpts)) return true;
        }
      }
    }
    if (depth < 4) {
      const evalCands = extractEvalCandidates(cur);
      if (evalCands && evalCands.some((inner) => hasUnsafeHardDelete(inner, depth + 1))) return true;
      if (findInfo.clauses.some((clause) => hasUnsafeHardDeleteArgv(clause, depth + 1))) return true;
      const wrapped = extractShellWrapperCandidates(cur);
      if (wrapped) {
        if (wrapped.candidates.some((inner) => hasUnsafeHardDelete(inner, depth + 1, {
          ignoreSingleQuote: wrapped.ignoreSingleQuote,
          winClosingSlash: wrapped.winClosingSlash,
          posixOnly: wrapped.posixOnly
        }))) return true;
        break;
      }
    }
    const baseCur = cur
      .replace(/^@(?=\S)/, '')
      .replace(/^if\s+(?:\/i\s+)?(?:not\s+)?(?:exist\s+(?:"[^"]*"|\S+)|defined\s+\S+|errorlevel\s+\d+|(?:"[^"]*"|[^\s=]+)\s*(?:==|equ|neq|lss|leq|gtr|geq)\s*(?:"[^"]*"|\S+))\s+/i, '')
      .replace(/^(?:then|do|else|elif|if|while|until|coproc|!)\s+/i, '')
      .replace(/^\.(?:\s+|(?=["']))/, '')
      .replace(/^&(?!>|&)\s*/, '');
    const { rest, subcommands, safeLookup } = stepWrapperPrefix(baseCur);
    if (safeLookup) return false;
    if (depth < 4 && subcommands.some((sub) => hasUnsafeHardDelete(sub, depth + 1))) return true;
    const next = rest.trimStart();
    if (next === cur) break;
    cur = next;
  }
  return false;
}

function hasUnsafeHardDeleteArgv(argv: string[], depth = 0): boolean {
  if (!Array.isArray(argv) || argv.length === 0 || depth >= 5) return false;
  let idx = 0;
  while (idx < argv.length) {
    const raw = String(argv[idx] ?? '').trim();
    if (!raw) { idx += 1; continue; }
    let unprefixed = raw.startsWith('@') && raw.length > 1 ? raw.slice(1) : raw;
    if (unprefixed.startsWith('&') && !unprefixed.startsWith('&>') && unprefixed.length > 1) {
      unprefixed = unprefixed.slice(1);
    }
    if (unprefixed === '&' || unprefixed === '.' || ENV_ASSIGN_RE.test(unprefixed)) { idx += 1; continue; }
    if (isDeleteHead(unprefixed) || (unprefixed.includes('^') && isDeleteHead(unprefixed.replace(/\^(.)/g, '$1')))) return true;
    const headBase = unprefixed.replace(/^.*[/\\]/, '').replace(/\.exe$/i, '').toLowerCase();
    if (headBase === 'trash' || headBase === 'trash-put' || headBase === 'recycle' || headBase === 'recycle-item') return false;

    if (headBase === 'find') {
      let j = idx + 1;
      while (j < argv.length) {
        const tok = String(argv[j] ?? '');
        const low = tok.toLowerCase();
        if (low === '-fprintf') { j += 3; continue; }
        if (FIND_VALUE_FLAGS.has(low)) { j += 2; continue; }
        if (low === '-delete') return true;
        if (low === '-exec' || low === '-execdir' || low === '-ok' || low === '-okdir') {
          j += 1;
          const clause: string[] = [];
          while (j < argv.length && argv[j] !== ';' && argv[j] !== '\\;' && argv[j] !== '+') {
            clause.push(String(argv[j]));
            j += 1;
          }
          if (hasUnsafeHardDeleteArgv(clause, depth + 1)) return true;
        }
        j += 1;
      }
      return false;
    }

    if (EVAL_WRAPPERS.has(headBase)) {
      let j = idx + 1;
      const parts: string[] = [];
      let sawDashDash = false;
      while (j < argv.length) {
        const tok = String(argv[j] ?? '');
        if (!sawDashDash && parts.length === 0 && tok === '--') { sawDashDash = true; j += 1; continue; }
        if (headBase !== 'eval' && !sawDashDash && parts.length === 0) {
          const colCmd = tok.match(PWSH_COLON_CMD_RE);
          if (colCmd) { parts.push(colCmd[2]); j += 1; continue; }
          if (PWSH_CMD_FLAG_RE.test(tok)) { j += 1; continue; }
          if (/^-[A-Za-z]+(?::.*)?$/.test(tok)) {
            if (!tok.includes(':') && PWSH_COMMON_VALUE_FLAGS.has(tok.toLowerCase())) j += 1;
            j += 1;
            continue;
          }
        }
        parts.push(tok);
        j += 1;
      }
      const inner = parts.join(' ').trim();
      return Boolean(inner && hasUnsafeHardDelete(inner, depth + 1));
    }

    const shellKind = getShellKind(unprefixed);
    if (!shellKind) {
      const rawHead = unprefixed.includes('^') ? unprefixed.replace(/\^(.)/g, '$1') : unprefixed;
      const gluedHead = rawHead.match(CMD_HEAD_GLUED_RE);
      if (gluedHead) {
        return hasUnsafeHardDeleteArgv(['cmd', gluedHead[1], ...argv.slice(idx + 1)], depth + 1);
      }
    }
    if (shellKind) {
      let j = idx + 1;
      while (j < argv.length) {
        const tok = String(argv[j] ?? '');
        if (shellKind === 'pwsh' && PWSH_FILE_FLAG_RE.test(tok)) return false;
        if (/\s/.test(tok)) {
          const synthShell = shellKind === 'cmd' ? 'cmd' : (shellKind === 'pwsh' ? 'pwsh' : 'bash');
          const tailArgs = argv.slice(j + 1).join(' ');
          const bundled = extractShellWrapperCandidates(`${synthShell} ${tok}${tailArgs ? ` ${tailArgs}` : ''}`, false);
          if (bundled && bundled.candidates.some((c) => hasUnsafeHardDelete(c, depth + 1, {
            ignoreSingleQuote: bundled.ignoreSingleQuote,
            winClosingSlash: bundled.winClosingSlash,
            posixOnly: bundled.posixOnly
          }))) return true;
        }
        if (shellKind === 'cmd') {
          const cmdTok = tok.replace(/\^(.)/g, '$1');
          const gluedCmd = cmdTok.match(CMD_GLUED_CMD_FLAG_RE);
          if (gluedCmd) {
            const restCmd = `${cmdTok.slice(gluedCmd[1].length)}${argv.length - j > 1 ? ` ${argv.slice(j + 1).join(' ')}` : ''}`;
            return buildCmdCandidates(restCmd).some((c) => hasUnsafeHardDelete(c, depth + 1, { ignoreSingleQuote: true, winClosingSlash: true }));
          }
        }
        if (shellKind === 'pwsh') {
          const colEnc = tok.match(PWSH_COLON_ENC_RE);
          if (colEnc) {
            const decoded = decodePowerShellBase64(colEnc[2]);
            return Boolean(decoded && hasUnsafeHardDelete(decoded, depth + 1));
          }
          if (PWSH_ENC_FLAG_RE.test(tok)) {
            const decoded = j + 1 < argv.length ? decodePowerShellBase64(argv[j + 1]) : '';
            return Boolean(decoded && hasUnsafeHardDelete(decoded, depth + 1));
          }
          const colCmd = tok.match(PWSH_COLON_CMD_RE);
          if (colCmd) {
            const restPw = `${colCmd[2]}${argv.length - j > 1 ? ` ${argv.slice(j + 1).join(' ')}` : ''}`;
            return hasUnsafeHardDelete(restPw, depth + 1);
          }
        }
        const cmdTokNorm = shellKind === 'cmd' ? tok.replace(/\^(.)/g, '$1') : tok;
        const cmdRe = shellKind === 'posix' ? POSIX_CMD_FLAG_RE : (shellKind === 'cmd' ? CMD_FLAG_RE : PWSH_CMD_FLAG_RE);
        if (cmdRe.test(cmdTokNorm)) {
          j += 1;
          if (shellKind === 'posix') {
            j += (tok.match(/[oO]/g) || []).length;
          }
          if (argv[j] === '--') j += 1;
          if (j >= argv.length) return false;
          if (shellKind === 'posix') return hasUnsafeHardDelete(String(argv[j]), depth + 1, { posixOnly: true });
          const restWin = argv.slice(j).join(' ');
          if (shellKind === 'cmd') {
            return buildCmdCandidates(String(argv[j])).some((c) => hasUnsafeHardDelete(c, depth + 1, { ignoreSingleQuote: true, winClosingSlash: true })) ||
              (argv.length - j > 1 && buildCmdCandidates(restWin).some((c) => hasUnsafeHardDelete(c, depth + 1, { ignoreSingleQuote: true, winClosingSlash: true })));
          }
          return hasUnsafeHardDelete(String(argv[j]), depth + 1) || (argv.length - j > 1 && hasUnsafeHardDelete(restWin, depth + 1));
        }
        if (tok === '--') return false;
        const isFlag = tok.startsWith('-') || (shellKind === 'posix' && tok.startsWith('+')) || (shellKind !== 'posix' && tok.startsWith('/'));
        if (!isFlag) {
          if (shellKind === 'pwsh' && !(/\.ps1$/i.test(tok) && !/[\s;&|()]/.test(tok))) {
            const restWin = argv.slice(j).join(' ');
            return hasUnsafeHardDelete(tok, depth + 1) || (argv.length - j > 1 && hasUnsafeHardDelete(restWin, depth + 1));
          }
          return false;
        }
        let valCount = shellKind === 'posix'
          ? countPosixShellValueArgs(tok)
          : (shellKind === 'pwsh' && isPwshValueFlag(tok) ? 1 : 0);
        if (shellKind === 'pwsh' && valCount === 0 && /^[/-]i$/i.test(tok) && j + 1 < argv.length && /^(?:text|xml)$/i.test(String(argv[j + 1] ?? ''))) {
          valCount = 1;
        }
        j += 1 + valCount;
      }
      return false;
    }

    if (PREFIX_WRAPPERS.has(headBase)) {
      const valueFlags = WRAPPER_VALUE_FLAGS.get(headBase);
      let skippedTitle = false;
      idx += 1;
      while (idx < argv.length) {
        const tok = String(argv[idx] ?? '');
        if (tok === '--') {
          idx += 1;
          if (headBase === 'timeout' && idx < argv.length && DURATION_ARG_RE.test(String(argv[idx] ?? ''))) idx += 1;
          break;
        }
        if (headBase === 'command' && /^-[A-Za-z]*[vV][A-Za-z]*$/.test(tok)) return false;
        if (headBase === 'start' && !skippedTitle && idx + 1 < argv.length && !tok.startsWith('/')) {
          const tokBase = tok.replace(/^.*[/\\]/, '').replace(/\.exe$/i, '').toLowerCase();
          if (tok === '' || (!isDeleteHead(tok) && tokBase !== 'find' && !EVAL_WRAPPERS.has(tokBase) && !getShellKind(tok) && !PREFIX_WRAPPERS.has(tokBase))) {
            skippedTitle = true;
            idx += 1;
            continue;
          }
          if (hasUnsafeHardDeleteArgv(argv.slice(idx + 1), depth + 1)) return true;
          if (/^\/[A-Za-z]/.test(String(argv[idx + 1] ?? '')) && hasUnsafeHardDeleteArgv(['start', '', ...argv.slice(idx + 1)], depth + 1)) return true;
          skippedTitle = true;
        }
        if (headBase === 'env') {
          let splitVal: string | null = null;
          let nextIdx = idx;
          if (tok === '--split-string' && idx + 1 < argv.length) {
            splitVal = String(argv[idx + 1]);
            nextIdx = idx + 2;
          } else if (tok.startsWith('--split-string=')) {
            splitVal = tok.slice('--split-string='.length);
            nextIdx = idx + 1;
          } else if (/^-[A-Za-z]*S/.test(tok)) {
            const sIdx = tok.indexOf('S');
            let earlierConsumed = false;
            for (let k = 1; k < sIdx; k++) {
              if (valueFlags?.has(`-${tok[k]}`)) { earlierConsumed = true; break; }
            }
            if (!earlierConsumed) {
              if (tok.length > sIdx + 1) {
                splitVal = tok.slice(sIdx + 1);
                nextIdx = idx + 1;
              } else if (idx + 1 < argv.length) {
                splitVal = String(argv[idx + 1]);
                nextIdx = idx + 2;
              }
            }
          }
          if (splitVal !== null) {
            const splitWords = splitShellWords(splitVal, 0, 'posix');
            if (hasUnsafeHardDelete(splitVal, depth + 1)) return true;
            if (splitWords.length > 0 && hasUnsafeHardDeleteArgv(['env', ...splitWords, ...argv.slice(nextIdx)], depth + 1)) return true;
            if (nextIdx < argv.length && hasUnsafeHardDeleteArgv([...splitWords, ...argv.slice(nextIdx)], depth + 1)) return true;
            idx = nextIdx;
            continue;
          }
        }
        const isWinFlag = (headBase === 'call' || headBase === 'start') && /^\/[A-Za-z]/.test(tok);
        if (tok.startsWith('-') || isWinFlag || (headBase === 'timeout' && DURATION_ARG_RE.test(tok)) || ENV_ASSIGN_RE.test(tok)) {
          if (wrapperFlagTakesValue(headBase, tok, valueFlags)) idx += 1;
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    return false;
  }
  return false;
}
const COMMAND_KEYS = ['CommandLine', 'command', 'cmd', 'script', 'Script'];
const SHELL_TOOLS = new Set(['bash', 'shell', 'powershell', 'pwsh', 'cmd', 'exec_command', 'run_command', 'terminal', 'execute_command']);

function isArgvScalar(item: unknown): item is string | number | boolean {
  return typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean';
}

function collectPayloads(value: unknown, out: CommandPayload[] = []): CommandPayload[] {
  if (typeof value === 'string') out.push({ kind: 'string', value });
  else if (Array.isArray(value)) {
    if (value.length > 0 && typeof value[0] === 'string' && value.every(isArgvScalar)) {
      out.push({ kind: 'argv', value: value.map(String) });
    } else {
      value.forEach((item) => collectPayloads(item, out));
    }
  } else if (value && typeof value === 'object') Object.values(value).forEach((item) => collectPayloads(item, out));
  return out;
}

function extractCommandPayloads(rawInput: unknown): CommandPayload[] {
  let toolArgs = rawInput;
  if (typeof toolArgs === 'string') {
    const trimmed = toolArgs.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { toolArgs = JSON.parse(trimmed); } catch {}
    }
  }
  if (typeof toolArgs === 'string' || Array.isArray(toolArgs)) {
    return collectPayloads(toolArgs);
  }
  if (!toolArgs || typeof toolArgs !== 'object') return [];
  const obj = toolArgs as Record<string, unknown>;
  const rawExtraArgs = Array.isArray(obj.args) && obj.args.every(isArgvScalar)
    ? obj.args.map(String)
    : (Array.isArray(obj.arguments) && obj.arguments.every(isArgvScalar) ? obj.arguments.map(String) : null);
  const selected: CommandPayload[] = [];
  for (const key of COMMAND_KEYS) {
    if (!(key in obj)) continue;
    const val = obj[key];
    if (typeof val === 'string' && rawExtraArgs && rawExtraArgs.length > 0 && !/[\r\n]/.test(val)) {
      selected.push({ kind: 'argv', value: [val, ...rawExtraArgs] });
      if (/[\s;&|<>()`{}]/.test(val)) {
        selected.push({ kind: 'string', value: val });
        const valWords = splitShellWords(val, 0, 'posix');
        if (valWords.length > 1) {
          selected.push({ kind: 'argv', value: [...valWords, ...rawExtraArgs] });
        }
      }
    } else {
      collectPayloads(val, selected);
    }
  }
  if (selected.length > 0) return selected;
  const rest = Object.entries(obj)
    .filter(([key]) => key !== 'toolSummary' && key !== 'description')
    .map(([, val]) => val);
  return collectPayloads(rest);
}

function decodePipeEscapes(str: string): string {
  return String(str || '').replace(/\\(?:0([0-7]{1,3})|([0-7]{1,3})|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([nrt\\]))/g, (_, o0, oct, hex, u4, u8, esc) => {
    if (o0) return String.fromCharCode(parseInt(o0, 8) & 0xff);
    if (oct) return String.fromCharCode(parseInt(oct, 8) & 0xff);
    if (hex) return String.fromCharCode(parseInt(hex, 16));
    if (u4 || u8) {
      const cp = parseInt(u4 || u8, 16);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    if (esc === 'n') return '\n';
    if (esc === 'r') return '\r';
    if (esc === 't') return '\t';
    return '\\';
  });
}

function interpolatePrintf(fmt: string, args: string[]): string {
  const formatStr = String(fmt || '');
  if (!formatStr) return '';
  let argIdx = 0;
  let out = '';
  const maxPasses = Math.max(1, args.length + 1);
  for (let pass = 0; pass < maxPasses; pass++) {
    const startIdx = argIdx;
    out += formatStr.replace(/%[-+ 0#]*\d*(?:\.(\d+))?([%sbc])/g, (_, prec, spec) => {
      if (spec === '%') return '%';
      let val = argIdx < args.length ? String(args[argIdx++]) : '';
      if (spec === 'b') val = decodePipeEscapes(val);
      else if (spec === 'c') return val.length > 0 ? val[0] : '';
      if (prec !== undefined) val = val.slice(0, Number(prec));
      return val;
    });
    if (argIdx >= args.length || argIdx === startIdx) break;
  }
  return out;
}

function extractHereStringPayloads(stmt: string, mode: QuotingMode = 'posix'): string[] {
  const src = String(stmt || '');
  const out: string[] = [];
  let pos = 0;
  while (pos < src.length) {
    while (pos < src.length && /\s/.test(src[pos])) pos += 1;
    if (pos >= src.length) break;
    const hsMatch = src.slice(pos).match(/^(?:\d+)?<<<(?!<)/);
    if (hsMatch) {
      const nextPos = pos + hsMatch[0].length;
      const tok = readShellWord(src, nextPos, mode);
      if (tok && tok.end > nextPos) {
        if (tok.value) out.push(tok.value);
        pos = tok.end;
      } else {
        pos = nextPos;
      }
      continue;
    }
    const rEnd = skipRedirection(src, pos, mode);
    if (rEnd > pos) { pos = rEnd; continue; }
    const tok = readShellWord(src, pos, mode);
    if (!tok || tok.end <= pos) break;
    pos = tok.end;
  }
  return out;
}

function getPipeEvalSinkKind(rhs: string, depth = 0): ShellKind | null {
  if (depth >= 4) return null;
  let cur = String(rhs || '').trim();
  for (let step = 0; step < 6 && cur; step++) {
    let stripped = true;
    while (stripped && cur) {
      stripped = false;
      const rEnd = skipRedirection(cur, 0, 'posix');
      if (rEnd > 0) {
        const afterR = cur.slice(rEnd).trimStart();
        if (afterR !== cur) { cur = afterR; stripped = true; continue; }
      }
      const w = readShellWord(cur, 0, 'posix');
      if (w && !w.raw.startsWith('"') && !w.raw.startsWith("'") && ENV_ASSIGN_RE.test(w.value)) {
        const afterE = cur.slice(w.end).trimStart();
        if (afterE !== cur) { cur = afterE; stripped = true; }
      }
    }
    const baseCur = cur.replace(/^@(?=\S)/, '').replace(/^\.(?:\s+|(?=["']))/, '').replace(/^&(?!>|&)\s*/, '');
    if (baseCur !== cur) { cur = baseCur; continue; }
    const first = readShellWord(cur, 0, 'posix');
    if (!first) return null;
    for (const cand of getWordHeadCandidates(first)) {
      const headBase = cand.replace(/^.*[/\\]/, '').replace(/\.exe$/i, '').toLowerCase();
      if (headBase === 'iex' || headBase === 'invoke-expression') return 'pwsh';
      const sk = getShellKind(cand);
      if (sk) {
        let pos = first.end;
        const wordMode: QuotingMode = sk === 'posix' ? 'posix' : (sk === 'cmd' ? 'cmd' : 'win');
        let sawStdin = false;
        while (pos < cur.length) {
          const rEnd = skipRedirection(cur, pos, wordMode);
          if (rEnd > pos) { pos = rEnd; continue; }
          while (pos < cur.length && /\s/.test(cur[pos])) pos += 1;
          if (pos >= cur.length) break;
          if (sk === 'posix' && POSIX_GLUED_CMD_FLAG_RE.test(cur.slice(pos))) return null;
          if (sk === 'pwsh') {
            const pwshGlued = cur.slice(pos).match(PWSH_GLUED_CMD_FLAG_RE);
            if (pwshGlued) {
              const gw = readShellWord(cur, pos + pwshGlued[1].length, wordMode);
              return gw && gw.value === '-' ? 'pwsh' : null;
            }
          }
          const tok = readShellWord(cur, pos, wordMode);
          if (!tok || tok.end <= pos) break;
          pos = tok.end;
          const val = tok.value;
          if (val === '-') { sawStdin = true; break; }
          if (sk === 'posix') {
            if (val === '--') {
              if (sawStdin) return 'posix';
              const nxt = readNextWordSkippingRedir(cur, pos, wordMode);
              return !nxt || nxt.value === '-' ? 'posix' : null;
            }
            if (val === '-s' || (/^-[A-Za-z]*s[A-Za-z]*$/.test(val) && !POSIX_CMD_FLAG_RE.test(val))) {
              sawStdin = true;
              const vc = countPosixShellValueArgs(val);
              for (let vi = 0; vi < vc; vi++) {
                const vt = readNextWordSkippingRedir(cur, pos, wordMode);
                if (vt) pos = vt.end;
              }
              continue;
            }
            if (val.startsWith('-') || val.startsWith('+')) {
              if (POSIX_CMD_FLAG_RE.test(val)) return null;
              const vc = countPosixShellValueArgs(val);
              for (let vi = 0; vi < vc; vi++) {
                const vt = readNextWordSkippingRedir(cur, pos, wordMode);
                if (vt) pos = vt.end;
              }
              continue;
            }
            return sawStdin ? 'posix' : null;
          }
          if (sk === 'pwsh') {
            if (PWSH_COLON_ENC_RE.test(val) || PWSH_ENC_FLAG_RE.test(val)) return null;
            const colCmd = val.match(PWSH_COLON_CMD_RE);
            if (colCmd) return colCmd[2] === '-' ? 'pwsh' : null;
            if (PWSH_FILE_FLAG_RE.test(val)) {
              if (/^[/-](?:f|fi(?:l(?:e)?)?):-$/i.test(val)) return 'pwsh';
              if (!val.includes(':')) {
                const nxt = readNextWordSkippingRedir(cur, pos, wordMode);
                if (nxt && nxt.value === '-') return 'pwsh';
              }
              return null;
            }
            if (PWSH_CMD_FLAG_RE.test(val)) {
              const nxt = readNextWordSkippingRedir(cur, pos, wordMode);
              return nxt && nxt.value === '-' ? 'pwsh' : null;
            }
            if (val.startsWith('-') || val.startsWith('/')) {
              if (isPwshValueFlag(val)) {
                const vt = readNextWordSkippingRedir(cur, pos, wordMode);
                if (vt) pos = vt.end;
              } else if (/^[/-]i$/i.test(val)) {
                const vt = readNextWordSkippingRedir(cur, pos, wordMode);
                if (vt && /^(?:text|xml)$/i.test(vt.value)) pos = vt.end;
              }
              continue;
            }
            return null;
          }
          if (sk === 'cmd') {
            const cmdVal = val.replace(/\^(.)/g, '$1');
            if (CMD_FLAG_RE.test(cmdVal) || CMD_GLUED_CMD_FLAG_RE.test(cmdVal)) return null;
            if (cmdVal.startsWith('/')) continue;
            return null;
          }
        }
        return sk;
      }
    }
    const { rest, subcommands, safeLookup } = stepWrapperPrefix(cur);
    if (safeLookup) return null;
    for (const sub of subcommands) {
      const subKind = getPipeEvalSinkKind(sub, depth + 1);
      if (subKind) return subKind;
    }
    const next = rest.trimStart();
    if (next === cur) break;
    cur = next;
  }
  return null;
}

function extractPipeProducerPayloads(lhs: string, sinkKind: ShellKind, depth = 0, rawHsSrc = ''): string[] {
  if (depth >= 4) return [];
  const rawLhs = String(lhs || '').trim();
  const hsSource = rawLhs.includes('<<<') ? rawLhs : rawHsSrc;
  let cur = rawLhs;
  const mode: QuotingMode = sinkKind === 'posix' ? 'posix' : 'win';
  const payloads = new Set<string>();
  for (let step = 0; step < 6 && cur; step++) {
    let stripped = true;
    while (stripped && cur) {
      stripped = false;
      const rEnd = skipRedirection(cur, 0, mode);
      if (rEnd > 0) {
        const afterR = cur.slice(rEnd).trimStart();
        if (afterR !== cur) { cur = afterR; stripped = true; continue; }
      }
      const psAssign = cur.match(/^\$[A-Za-z_][\w:]*\s*=\s*/);
      if (psAssign) {
        const afterPs = cur.slice(psAssign[0].length).trimStart();
        if (afterPs && afterPs !== cur) { cur = afterPs; stripped = true; continue; }
      }
      const w = readShellWord(cur, 0, mode);
      if (w && !w.raw.startsWith('"') && !w.raw.startsWith("'") && ENV_ASSIGN_RE.test(w.value)) {
        const afterE = cur.slice(w.end).trimStart();
        if (afterE !== cur) { cur = afterE; stripped = true; }
      }
    }
    const baseCur = cur.replace(/^@(?:(?=\S)|\s+(?=["'(]))/, '').replace(/^\.(?:\s+|(?=["']))/, '').replace(/^&(?!>|&)\s*/, '');
    if (baseCur !== cur) { cur = baseCur; continue; }
    const { rest, subcommands, safeLookup } = stepWrapperPrefix(cur);
    if (safeLookup) return [];
    for (const sub of subcommands) {
      for (const p of extractPipeProducerPayloads(sub, sinkKind, depth + 1, hsSource)) payloads.add(p);
    }
    const next = rest.trimStart();
    if (next === cur) break;
    cur = next;
  }
  if (!cur) return [...payloads];
  if (cur.startsWith('(')) {
    const m = matchParenSingleString(cur, 0, { ignoreSingleQuote: sinkKind === 'cmd', posixOnly: sinkKind === 'posix' });
    if (m && cur.slice(m.endIdx + 1).trim() === '') {
      const wWin = readShellWord(m.literal, 0, 'win');
      const wPos = readShellWord(m.literal, 0, 'posix');
      if (wWin?.value) payloads.add(wWin.value);
      if (wPos?.value) payloads.add(wPos.value);
      return [...payloads];
    }
  }
  const w0 = readShellWord(cur, 0, mode);
  if (!w0) return [...payloads];
  if (w0.wasQuoted && cur.slice(w0.end).trim() === '') {
    if (w0.value) payloads.add(w0.value);
    if (mode !== 'posix') {
      const wPos = readShellWord(cur, 0, 'posix');
      if (wPos?.wasQuoted && wPos.value) payloads.add(wPos.value);
    }
    return [...payloads];
  }
  const headCandidates = getWordHeadCandidates(w0).map((cand) => cand.replace(/^.*[/\\]/, '').replace(/\.exe$/i, '').toLowerCase());
  const headBase = headCandidates.find((b) => b === 'cat' || PIPE_PRODUCERS.has(b)) || '';
  if (headBase === 'cat' && hsSource.includes('<<<')) {
    for (const hs of extractHereStringPayloads(hsSource, mode)) payloads.add(hs);
    return [...payloads];
  }
  if (!PIPE_PRODUCERS.has(headBase)) return [...payloads];
  const words: string[] = [];
  let pos = w0.end;
  let parsingFlags = true;
  let echoDecode = false;
  while (pos < cur.length) {
    const rEnd = skipRedirection(cur, pos, mode);
    if (rEnd > pos) { pos = rEnd; continue; }
    const tok = readShellWord(cur, pos, mode);
    if (!tok || tok.end <= pos) break;
    pos = tok.end;
    if (parsingFlags && (headBase === 'write-output' || headBase === 'write') && !tok.raw.startsWith('"') && !tok.raw.startsWith("'")) {
      if (tok.value === '--') { parsingFlags = false; continue; }
      const colInObj = tok.value.match(/^-in(?:p(?:u(?:t(?:o(?:b(?:j(?:e(?:c(?:t)?)?)?)?)?)?)?)?)?:(.+)$/i);
      if (colInObj) {
        parsingFlags = false;
        words.push(colInObj[1]);
        continue;
      }
      if (/^-in(?:p(?:u(?:t(?:o(?:b(?:j(?:e(?:c(?:t)?)?)?)?)?)?)?)?)?$/i.test(tok.value)) continue;
      const lowerVal = tok.value.toLowerCase();
      const colonIdx = lowerVal.indexOf(':');
      const flagName = colonIdx === -1 ? lowerVal : lowerVal.slice(0, colonIdx);
      if (/^-no(?:e(?:n(?:u(?:m(?:e(?:r(?:a(?:t(?:e)?)?)?)?)?)?)?)?)?$/i.test(flagName) || PWSH_COMMON_SWITCH_FLAGS.has(flagName)) {
        continue;
      }
      if (PWSH_COMMON_VALUE_FLAGS.has(flagName)) {
        if (colonIdx === -1) {
          const vt = readNextWordSkippingRedir(cur, pos, mode);
          if (vt) pos = vt.end;
        }
        continue;
      }
    }
    if (parsingFlags && !tok.wasQuoted) {
      if (headBase === 'echo' && /^-[neE]+$/.test(tok.value)) {
        if (tok.value.includes('e')) echoDecode = true;
        continue;
      }
      if (headBase === 'printf' && tok.value === '--') { parsingFlags = false; continue; }
    }
    parsingFlags = false;
    words.push(tok.value);
  }
  if (words.length === 0) return [...payloads];
  const joined = words.join(' ').trim();
  if (joined) payloads.add(joined);
  if (headBase === 'printf') {
    const fmt = decodePipeEscapes(words[0]).trim();
    if (fmt) payloads.add(fmt);
    if (words.length > 1) {
      const interp = decodePipeEscapes(interpolatePrintf(words[0], words.slice(1))).trim();
      if (interp) payloads.add(interp);
      const restWords = words.slice(1).map((w) => decodePipeEscapes(w)).join(' ').trim();
      if (restWords) payloads.add(restWords);
    }
  } else if ((echoDecode || (headBase === 'echo' && sinkKind === 'posix')) && joined) {
    payloads.add(decodePipeEscapes(joined));
  }
  return [...payloads];
}

function hasUnsafeHardDelete(commandText: string, depth = 0, opts: { ignoreSingleQuote?: boolean; winClosingSlash?: boolean; posixOnly?: boolean; psBacktickEscape?: boolean; cmdCaretContinuation?: boolean } = {}): boolean {
  const { segments, pipePairs } = splitCommandSegmentsWithMeta(commandText, opts);
  if (segments.some((segment) => {
    const stmt = segment.trim();
    if (!stmt) return false;
    if (SAFE_STMT.test(stmt)) return false;
    return isHardDeleteSegment(stmt, depth);
  })) return true;
  if (depth < 4 && pipePairs.length > 0) {
    for (const [lhs, rhs] of pipePairs) {
      const sinkKind = getPipeEvalSinkKind(rhs);
      if (!sinkKind) continue;
      const sinkOpts = {
        ignoreSingleQuote: sinkKind === 'cmd',
        winClosingSlash: sinkKind === 'cmd',
        posixOnly: sinkKind === 'posix'
      };
      for (const inner of extractPipeProducerPayloads(lhs, sinkKind)) {
        if (hasUnsafeHardDelete(inner, depth + 1, sinkOpts)) return true;
      }
    }
  }
  return false;
}

function hasUnsafePayload(rawInput: unknown): boolean {
  return extractCommandPayloads(rawInput).some((p) => (
    p.kind === 'argv' ? hasUnsafeHardDeleteArgv(p.value as string[]) : hasUnsafeHardDelete(p.value as string)
  ));
}

export default function (pi: PiInstance) {
  pi.on('tool_call', async (event: unknown) => {
    if (!event || typeof event !== 'object') return;
    const ev = event as Record<string, unknown>;
    const toolName = String(ev.toolName || ev.name || '').trim().toLowerCase();
    if (!SHELL_TOOLS.has(toolName)) return;
    if (hasUnsafePayload(ev.input)) {
      return {
        block: true,
        reason: "[BLOCKED] Thao tác xóa cứng bị chặn! QUY TẮC TIÊN QUYẾT: TUYỆT ĐỐI KHÔNG ĐƯỢC xoá cứng file/thư mục. BẮT BUỘC dùng lệnh di chuyển vào thùng rác ('trash <path>')."
      };
    }
  });
}
