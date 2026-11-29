import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { preferFnmDefaultAlias, trash } from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRE_TOOL = path.join(ROOT, 'templates/hooks/antigravity/pre-tool.mjs');

async function loadOmpNoHardDelete(tmpDir, filename = 'no-hard-delete.mjs') {
  const tsSrc = fs.readFileSync(path.join(ROOT, 'templates/hooks/omp/no-hard-delete.ts'), 'utf8');
  const jsSrc = tsSrc
    .replace(/interface (?:PiInstance|ShellWord|CommandPayload) \{[\s\S]*?\}\r?\n\r?\n/g, '')
    .replace(/type (?:QuotingMode|ShellKind) = .*;\r?\n/g, '')
    .replace(/new Map<string, Set<string>>/g, 'new Map')
    .replace(/const COMMAND_KEYS = .*;/, 'const COMMAND_KEYS = ["CommandLine", "command", "cmd", "script", "Script"];')
    .replace(/function decodePowerShellBase64\(b64: string\): string/g, 'function decodePowerShellBase64(b64)')
    .replace(/function readShellWord\(src: string, start = 0, mode: QuotingMode = 'posix'\): ShellWord \| null/g, 'function readShellWord(src, start = 0, mode = "posix")')
    .replace(/function skipRedirection\(src: string, start = 0, mode: QuotingMode = 'posix'\): number/g, 'function skipRedirection(src, start = 0, mode = "posix")')
    .replace(/function readNextWordSkippingRedir\(src: string, start = 0, mode: QuotingMode = 'posix'\): ShellWord \| null/g, 'function readNextWordSkippingRedir(src, start = 0, mode = "posix")')
    .replace(/function stripTrailingRedirectionsLinear\(input: string, allowSingleQuote = false\): string/g, 'function stripTrailingRedirectionsLinear(input, allowSingleQuote = false)')
    .replace(/const rMode: QuotingMode =/g, 'const rMode =')
    .replace(/function stripCmdCaretsOutsideQuotes\(str: string\): string/g, 'function stripCmdCaretsOutsideQuotes(str)')
    .replace(/function buildCmdCandidates\(rawRest: string\): string\[\]/g, 'function buildCmdCandidates(rawRest)')
    .replace(/function splitShellWords\(src: string, start = 0, mode: QuotingMode = 'posix'\): string\[\]/g, 'function splitShellWords(src, start = 0, mode = "posix")')
    .replace(/const words: string\[\] = \[\];/g, 'const words = [];')
    .replace(/function getWordHeadCandidates\(word: ShellWord \| null\): string\[\]/g, 'function getWordHeadCandidates(word)')
    .replace(/const out: string\[\] = \[word\.value\];/g, 'const out = [word.value];')
    .replace(/const out: string\[\] = \[\];/g, 'const out = [];')
    .replace(/function isDeleteHead\(name: string\): boolean/g, 'function isDeleteHead(name)')
    .replace(/function countPosixShellValueArgs\(flag: string\): number/g, 'function countPosixShellValueArgs(flag)')
    .replace(/function isPwshValueFlag\(flag: string\): boolean/g, 'function isPwshValueFlag(flag)')
    .replace(/function wrapperFlagTakesValue\(wrapper: string, flag: string, valueFlags: Set<string> \| undefined\): boolean/g, 'function wrapperFlagTakesValue(wrapper, flag, valueFlags)')
    .replace(/function getShellKind\(cmdName: string\): ShellKind \| null/g, 'function getShellKind(cmdName)')
    .replace(/function extractShellWrapperCandidates\(stmt: string, allowBundled = true\): \{ candidates: string\[\]; ignoreSingleQuote: boolean; winClosingSlash: boolean; posixOnly: boolean \} \| null/g, 'function extractShellWrapperCandidates(stmt, allowBundled = true)')
    .replace(/let shellKind: ShellKind \| null = null;/g, 'let shellKind = null;')
    .replace(/const wordMode: QuotingMode =/g, 'const wordMode =')
    .replace(/new Set<string>/g, 'new Set')
    .replace(/new Set<number>/g, 'new Set')
    .replace(/const caseDepths: number\[\] = \[\];/g, 'const caseDepths = [];')
    .replace(/function stepWrapperPrefix\(stmt: string\): \{ rest: string; subcommands: string\[\]; safeLookup: boolean \}/g, 'function stepWrapperPrefix(stmt)')
    .replace(/const subcommands: string\[\] = \[\];/g, 'const subcommands = [];')
    .replace(/let splitVal: string \| null = null;/g, 'let splitVal = null;')
    .replace(/function extractFindExecSubcommands\(stmt: string\): \{ hasDelete: boolean; clauses: string\[\]\[\] \}/g, 'function extractFindExecSubcommands(stmt)')
    .replace(/function extractEvalCandidates\(stmt: string\): string\[\] \| null/g, 'function extractEvalCandidates(stmt)')
    .replace(/const mode: QuotingMode =/g, 'const mode =')
    .replace(/const parts: string\[\] = \[\];/g, 'const parts = [];')
    .replace(/const clauses: string\[\]\[\] = \[\];/g, 'const clauses = [];')
    .replace(/let curClause: string\[\] \| null = null;/g, 'let curClause = null;')
    .replace(/let curClauseUnesc: string\[\] \| null = null;/g, 'let curClauseUnesc = null;')
    .replace(/function findCloseDoubleQuote\(src: string, start: number\): number/g, 'function findCloseDoubleQuote(src, start)')
    .replace(/function matchParenSingleString\([\s\S]*?\): \{ literal: string; endIdx: number \} \| null/g, 'function matchParenSingleString(src, openIdx, opts = {})')
    .replace(/function scanDollarSubshell\([\s\S]*?\): \{ sub: string; endPos: number; depth: number; sawInnerEscapedDq: boolean \}/g, 'function scanDollarSubshell(src, start, ignoreSingleQuote, innerWinClosingSlash, posixOnly = false, recDepth = 0)')
    .replace(/function splitCommandSegmentsWithMeta\([\s\S]*?\): \{ segments: string\[\]; pipePairs: Array<\[string, string\]> \}/g, 'function splitCommandSegmentsWithMeta(text, opts = {})')
    .replace(/const pipePairs: Array<\[string, string\]> = \[\];/g, 'const pipePairs = [];')
    .replace(/const groupStack: Array<\{ segs: string\[\]; incomingPipeLhs: string\[\] \}> = \[\];/g, 'const groupStack = [];')
    .replace(/const groupStack: string\[\]\[\] = \[\];/g, 'const groupStack = [];')
    .replace(/let lastClosedGroupSegs: string\[\] = \[\];/g, 'let lastClosedGroupSegs = [];')
    .replace(/let pipeLhsList: string\[\] = \[\];/g, 'let pipeLhsList = [];')
    .replace(/const flush = \(kind: 'end' \| 'pipe' \| 'group-open' \| 'group-close' \| 'newline' = 'end'\) =>/g, 'const flush = (kind = "end") =>')
    .replace(/const pushSub = \(subText: string, subOpts: \{ ignoreSingleQuote\?: boolean; winClosingSlash\?: boolean; posixOnly\?: boolean; psBacktickEscape\?: boolean; cmdCaretContinuation\?: boolean \}\) =>/g, 'const pushSub = (subText, subOpts) =>')
    .replace(/function splitCommandSegments\(text: string, opts: \{ ignoreSingleQuote\?: boolean; winClosingSlash\?: boolean; posixOnly\?: boolean; psBacktickEscape\?: boolean; cmdCaretContinuation\?: boolean \} = \{\}\): string\[\]/g, 'function splitCommandSegments(text, opts = {})')
    .replace(/function decodePipeEscapes\(str: string\): string/g, 'function decodePipeEscapes(str)')
    .replace(/function interpolatePrintf\(fmt: string, args: string\[\]\): string/g, 'function interpolatePrintf(fmt, args)')
    .replace(/function extractHereStringPayloads\(stmt: string, mode: QuotingMode = 'posix'\): string\[\]/g, 'function extractHereStringPayloads(stmt, mode = "posix")')
    .replace(/function getPipeEvalSinkKind\(rhs: string, depth = 0\): ShellKind \| null/g, 'function getPipeEvalSinkKind(rhs, depth = 0)')
    .replace(/function extractPipeProducerPayloads\(lhs: string, sinkKind: ShellKind, depth = 0, rawHsSrc = ''\): string\[\]/g, 'function extractPipeProducerPayloads(lhs, sinkKind, depth = 0, rawHsSrc = "")')
    .replace(/const payloads = new Set<string>\(\);/g, 'const payloads = new Set();')
    .replace(/function hasUnsafeHardDelete\(commandText: string, depth = 0, opts: \{ ignoreSingleQuote\?: boolean; winClosingSlash\?: boolean; posixOnly\?: boolean; psBacktickEscape\?: boolean; cmdCaretContinuation\?: boolean \} = \{\}\): boolean/g, 'function hasUnsafeHardDelete(commandText, depth = 0, opts = {})')
    .replace(/const segments: string\[\] = \[\];/g, 'const segments = [];')
    .replace(/function isHardDeleteSegment\(stmt: string, depth = 0\): boolean/g, 'function isHardDeleteSegment(stmt, depth = 0)')
    .replace(/function hasUnsafeHardDeleteArgv\(argv: string\[\], depth = 0\): boolean/g, 'function hasUnsafeHardDeleteArgv(argv, depth = 0)')
    .replace(/const clause: string\[\] = \[\];/g, 'const clause = [];')
    .replace(/function isArgvScalar\(item: unknown\): item is string \| number \| boolean/g, 'function isArgvScalar(item)')
    .replace(/function collectPayloads\(value: unknown, out: CommandPayload\[\] = \[\]\): CommandPayload\[\]/g, 'function collectPayloads(value, out = [])')
    .replace(/value: value as string\[\]/g, 'value')
    .replace(/function extractCommandPayloads\(rawInput: unknown\): CommandPayload\[\]/g, 'function extractCommandPayloads(rawInput)')
    .replace(/const obj = toolArgs as Record<string, unknown>;/g, 'const obj = toolArgs;')
    .replace(/\(obj\.args as string\[\]\)/g, 'obj.args')
    .replace(/\(obj\.arguments as string\[\]\)/g, 'obj.arguments')
    .replace(/const selected: CommandPayload\[\] = \[\];/g, 'const selected = [];')
    .replace(/function hasUnsafeHardDelete\(commandText: string, depth = 0, opts: \{ ignoreSingleQuote\?: boolean \} = \{\}\): boolean/g, 'function hasUnsafeHardDelete(commandText, depth = 0, opts = {})')
    .replace(/function hasUnsafePayload\(rawInput: unknown\): boolean/g, 'function hasUnsafePayload(rawInput)')
    .replace(/hasUnsafeHardDeleteArgv\(p\.value as string\[\]\)/g, 'hasUnsafeHardDeleteArgv(p.value)')
    .replace(/hasUnsafeHardDelete\(p\.value as string\)/g, 'hasUnsafeHardDelete(p.value)')
    .replace(/\(pi: PiInstance\)/g, '(pi)')
    .replace(/\(event: unknown\)/g, '(event)')
    .replace(/const ev = event as Record<string, unknown>;/g, 'const ev = event;');
  const extFile = path.join(tmpDir, filename);
  fs.writeFileSync(extFile, jsSrc, 'utf8');
  const { default: register } = await import(pathToFileURL(extFile).href);
  let handler = null;
  register({ on: (ev, fn) => { if (ev === 'tool_call') handler = fn; } });
  return handler;
}

function runPreTool(payloadOrRaw) {
  const input = typeof payloadOrRaw === 'string' ? payloadOrRaw : JSON.stringify(payloadOrRaw);
  const res = spawnSync(process.execPath, [PRE_TOOL], {
    input,
    encoding: 'utf8',
    timeout: 10000
  });
  assert.equal(res.status, 0, `pre-tool.mjs exited ${res.status}: ${res.stderr}`);
  const trimmed = res.stdout.trim();
  return trimmed ? JSON.parse(trimmed) : null;
}

test('antigravity pre-tool denies hard delete in toolCall.args using Antigravity PreToolUse schema', () => {
  const out = runPreTool({
    toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'rm -rf foo' } },
    lastUserInput: 'delete foo',
    hookEventName: 'PreToolUse'
  });
  assert.equal(out.decision, 'deny');
  assert.match(out.reason || '', /xoa cung bi chan/i);
});

test('antigravity pre-tool ignores rm -rf in lastUserInput when CommandLine is safe', () => {
  const out = runPreTool({
    toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'git status' } },
    lastUserInput: 'please do not run rm -rf anywhere',
    hookEventName: 'PreToolUse'
  });
  assert.equal(out, null);
});

test('antigravity pre-tool allows safe trash / Recycle commands', () => {
  const out = runPreTool({
    toolCall: { id: 't3', name: 'run_command', args: { CommandLine: 'trash temp-dir' } },
    hookEventName: 'PreToolUse'
  });
  assert.equal(out, null);
});

test('antigravity pre-tool denies chained, subshell, and trash-named bypass attempts', () => {
  for (const cmd of [
    'trash a && rm -rf b',
    'rm -rf trash',
    'Remove-Item Recycle',
    'rm -rf foo # trash',
    'trash a $(rm -rf b)',
    'trash a `rm -rf b`'
  ]) {
    const out = runPreTool({
      toolCall: { id: 't-bypass', name: 'run_command', args: { CommandLine: cmd } },
      hookEventName: 'PreToolUse'
    });
    assert.equal(out?.decision, 'deny', `Expected deny for: ${cmd}`);
  }

  const spoofedSummary = runPreTool({
    toolCall: {
      id: 't5',
      name: 'run_command',
      args: { CommandLine: 'rm -rf foo', toolSummary: 'Move to trash safely' }
    },
    hookEventName: 'PreToolUse'
  });
  assert.equal(spoofedSummary?.decision, 'deny');
});

test('antigravity pre-tool supports legacy tool_input fallback', () => {
  const out = runPreTool({
    tool_input: { command: 'Remove-Item -Recurse foo' }
  });
  assert.equal(out.decision, 'deny');
});

test('antigravity pre-tool passes through (empty stdout) for empty, invalid JSON, or payloads without tool args', () => {
  assert.equal(runPreTool(''), null);
  assert.equal(runPreTool('{broken'), null);
  assert.equal(runPreTool({ lastUserInput: 'rm -rf something', workspacePaths: ['/tmp'] }), null);
});

test('preferFnmDefaultAlias rewrites default versioned fnm paths to aliases/default', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnm-alias-test-'));
  try {
    const fnmRoot = path.join(tmp, 'fnm');
    const v24Inst = path.join(fnmRoot, 'node-versions', 'v24.21.0', 'installation');
    const v14Inst = path.join(fnmRoot, 'node-versions', 'v14.21.3', 'installation');
    const aliasDir = path.join(fnmRoot, 'aliases');
    const defaultAlias = path.join(aliasDir, 'default');
    fs.mkdirSync(v24Inst, { recursive: true });
    fs.mkdirSync(v14Inst, { recursive: true });
    fs.mkdirSync(aliasDir, { recursive: true });

    const bin24 = path.join(v24Inst, 'gitnexus.cmd');
    const bin14 = path.join(v14Inst, 'gitnexus.cmd');
    fs.writeFileSync(bin24, '@echo off\n', 'utf8');
    fs.writeFileSync(bin14, '@echo off\n', 'utf8');

    fs.symlinkSync(v24Inst, defaultAlias, process.platform === 'win32' ? 'junction' : 'dir');

    assert.equal(preferFnmDefaultAlias(bin24), path.join(defaultAlias, 'gitnexus.cmd'));
    assert.equal(preferFnmDefaultAlias(bin14), bin14);
    assert.equal(preferFnmDefaultAlias('C:\\Program Files\\nodejs\\node.exe'), 'C:\\Program Files\\nodejs\\node.exe');
  } finally {
    trash(tmp);
  }
});

test('claude/codex pre-tool denies chained and spoofed-description hard deletes while allowing pure trash', () => {
  const CLAUDE_PRE_TOOL = path.join(ROOT, 'templates/hooks/claude/pre-tool.mjs');
  const runClaudePreTool = (payload) => spawnSync(process.execPath, [CLAUDE_PRE_TOOL], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 5000
  });

  const chained = runClaudePreTool({ tool_input: { command: 'trash a && rm -rf b' } });
  assert.equal(chained.status, 2);
  assert.equal(JSON.parse(chained.stdout).decision, 'block');

  const spoofedDesc = runClaudePreTool({ tool_input: { command: 'rm -rf foo', description: 'Move to trash safely' } });
  assert.equal(spoofedDesc.status, 2);
  assert.equal(JSON.parse(spoofedDesc.stdout).decision, 'block');

  const safe = runClaudePreTool({ tool_input: { command: 'trash foo', description: 'Safe delete' } });
  assert.equal(safe.status, 0);
  assert.equal(safe.stdout, '');

  for (const bypassPayload of [
    { tool_input: JSON.stringify({ command: 'rm -rf src' }) },
    { toolCall: { arguments: { command: 'rm -rf src' } } },
    { tool_input: { command: '/bin/rm -rf src' } },
    { tool_input: { command: '"rm" -rf src' } },
    { tool_input: { command: "& 'Remove-Item' -Recurse -Force src" } }
  ]) {
    const agyOut = runPreTool(bypassPayload);
    assert.equal(agyOut?.decision, 'deny', `Expected Antigravity deny for ${JSON.stringify(bypassPayload)}`);
    const r = runClaudePreTool(bypassPayload);
    assert.equal(r.status, 2, `Expected block for ${JSON.stringify(bypassPayload)}`);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
  }
});

test('omp no-hard-delete extension blocks shell hard-deletes while allowing non-shell tools', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-nhd-test-'));
  try {
    const handler = await loadOmpNoHardDelete(tmpDir);
    assert.ok(handler);

    const blockedBash = await handler({ toolName: 'bash', input: { command: 'rm -rf dist' } });
    assert.equal(blockedBash?.block, true);
    const blockedPs = await handler({ toolName: 'powershell', input: { CommandLine: 'Remove-Item -Recurse dist' } });
    assert.equal(blockedPs?.block, true);
    const allowedEdit = await handler({ toolName: 'edit', input: { new_text: 'rm -rf dist' } });
    assert.equal(allowedEdit, undefined);
    const allowedGrep = await handler({ toolName: 'grep', input: { pattern: 'Remove-Item' } });
    assert.equal(allowedGrep, undefined);
    const allowedMemorix = await handler({ toolName: 'memorix_store', input: { content: 'Blocked rm -rf' } });
    assert.equal(allowedMemorix, undefined);
    const allowedPathArg = await handler({ toolName: 'bash', input: { command: 'git diff packages/ri' } });
    assert.equal(allowedPathArg, undefined);
    const blockedShellWrapper = await handler({ toolName: 'bash', input: { command: 'bash -lc "rm -rf dist"' } });
    assert.equal(blockedShellWrapper?.block, true);
  } finally {
    trash(tmpDir);
  }
});

test('hard-delete guards allow path arguments ending in /ri, /del, /rm, /rd and block command-position bypasses', () => {
  const CLAUDE_PRE_TOOL = path.join(ROOT, 'templates/hooks/claude/pre-tool.mjs');
  for (const safeCmd of [
    'git diff packages/ri',
    'cat src/del',
    'git show origin/rm',
    'ls docs/rd',
    'pwsh -NoProfile -Command "git diff packages/ri"'
  ]) {
    const agyOut = runPreTool({
      toolCall: { id: 't-safe-arg', name: 'run_command', args: { CommandLine: safeCmd } },
      hookEventName: 'PreToolUse'
    });
    assert.equal(agyOut, null, `Antigravity must allow safe path arg: ${safeCmd}`);
    const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: safeCmd } }),
      encoding: 'utf8',
      timeout: 10000
    });
    assert.equal(claudeRes.status, 0, `Claude pre-tool must allow safe path arg: ${safeCmd}`);
  }

  for (const badCmd of [
    '"C:\\\\Program Files\\\\Git\\\\usr\\\\bin\\\\rm.exe" -rf foo',
    '& "C:\\\\Program Files\\\\Git\\\\usr\\\\bin\\\\rm.exe" -rf foo',
    'sudo /usr/bin/rm -rf foo',
    'env FOO=1 command rm -rf foo',
    'xargs -I {} rm {}',
    'find . -name "*.tmp" -exec rm -f {} +',
    'find . -name "*.tmp" -delete',
    'sudo find /tmp -delete',
    '/bin/sh -c "rm -rf foo"',
    '/usr/bin/bash -lc "rm -rf foo"',
    'C:\\\\Windows\\\\System32\\\\cmd.exe /c del foo',
    'bash -lc "rm -rf foo"',
    'cmd /d /s /c "del foo"',
    'pwsh -NoProfile -Command "Remove-Item foo"'
  ]) {
    const agyOut = runPreTool({
      toolCall: { id: 't-bad-cmd', name: 'run_command', args: { CommandLine: badCmd } },
      hookEventName: 'PreToolUse'
    });
    assert.equal(agyOut?.decision, 'deny', `Antigravity must block command-position delete: ${badCmd}`);
    const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: badCmd } }),
      encoding: 'utf8',
      timeout: 10000
    });
    assert.equal(claudeRes.status, 2, `Claude pre-tool must block command-position delete: ${badCmd}`);
  }
});

test('all 4 hard-delete guards block control-flow, brace-block, and long-flag shell wrappers while allowing safe variants', async () => {
  const CLAUDE_PRE_TOOL = path.join(ROOT, 'templates/hooks/claude/pre-tool.mjs');
  const ocSrc = fs.readFileSync(path.join(ROOT, 'templates/hooks/opencode/no-hard-delete.js'), 'utf8')
    .replace('import { Plugin } from "@opencode/plugin"', 'const Plugin = { define: (def) => def };');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nhd-4guards-'));
  try {
    const ocFile = path.join(tmpDir, 'oc-nhd.mjs');
    fs.writeFileSync(ocFile, ocSrc, 'utf8');
    const { default: ocPlugin } = await import(pathToFileURL(ocFile).href);
    const ompHandler = await loadOmpNoHardDelete(tmpDir, 'omp-nhd.mjs');
    let ocHandler = null;
    await ocPlugin.setup({ permission: { hook: (_ev, fn) => { ocHandler = fn; } } });

    const runOc = (cmd) => {
      const ev = { action: 'shell', resources: [cmd], effect: 'allow' };
      ocHandler(ev);
      return ev.effect === 'deny';
    };

    const blockedCmds = [
      'if (Test-Path dist) { Remove-Item -Recurse -Force dist }',
      'Get-ChildItem *.tmp | ForEach-Object { Remove-Item $_ }',
      'try { Remove-Item foo } catch {}',
      '{ rm -rf foo; }',
      'if [ -d build ]; then rm -rf build; fi',
      'for f in *.tmp; do rm -f "$f"; done',
      '! rm -rf foo',
      'if exist foo del /q foo',
      'cmd /c if exist foo del /q foo',
      'bash --norc -c "rm -rf foo"',
      'bash --login -c "rm -rf foo"',
      'sh --posix -c "rm -rf foo"',
      'cmd /e:on /c del foo',
      'del/f/q foo',
      'rd/s/q build',
      'rmdir/s/q dist',
      'cmd /c del/q foo',
      '/usr/bin/find /tmp -delete',
      '"/usr/bin/find" /tmp -delete',
      '/usr/bin/find . -exec /bin/rm -f {} +',
      'bash --rcfile /dev/null -c "rm -rf foo"',
      'bash -c -- "rm -rf foo"',
      'echo "ok $(rm -rf foo)"',
      'bash -lc "echo ok && rm -rf dist"',
      'sh -c \'rm -rf "$1"\' _ foo',
      'find . -name \'*.tmp\' -exec sh -c \'rm -rf "$@"\' _ {} +',
      'bash -c "rm -rf dist" 2>&1',
      'bash -c "rm -rf dist" >/dev/null',
      'bash -c "rm -rf dist">/dev/null',
      'cmd /c "del /q foo" >nul',
      'pwsh -NoProfile -Command "Remove-Item foo" 2>$null',
      'bash -c \'echo \'\\\'\'hi\'\\\'\' && rm -rf foo\'',
      'bash -c"rm -rf foo"',
      'cmd /c"del /q foo"',
      'pwsh -WorkingDirectory "C:\\a b" -Command "Remove-Item foo"',
      '&\'Remove-Item\' foo',
      '&"C:\\Program Files\\Git\\usr\\bin\\rm.exe" -rf foo',
      'sudo -n rm -rf foo',
      'if (Test-Path "C:\\temp\\build\\") { Remove-Item -Recurse -Force "C:\\temp\\build\\" }',
      'dir "C:\\temp\\" && del /f /q foo',
      'Write-Host "Cleaning `"dist`"..." ; Remove-Item -Recurse dist',
      'cmd /c ""C:\\Program Files\\Git\\usr\\bin\\rm.exe" -rf foo"',
      'cmd /c "if exist "C:\\my dir" rd /s /q "C:\\my dir""',
      'cmd /c "echo "hi there" && del /q foo"',
      'cmd /cdel foo',
      'env -S "rm -rf foo"',
      '/usr/bin/sudo rm -rf foo',
      '/usr/bin/env rm -rf foo',
      '/usr/bin/xargs rm -f',
      '"sudo" rm -rf foo',
      'xargs.exe rm -f',
      'start "" cmd /c del /q foo',
      'start /b "" rm -rf foo',
      'timeout 1.5 rm -rf foo',
      'sudo --user root rm -rf foo',
      'env --chdir /tmp rm -rf foo',
      'find . -name "*.tmp" -exec echo {} + -exec rm -f {} +',
      '@del /f /q foo',
      '@rd /s /q dist',
      '@cmd /c del foo',
      'bash -c rm\\ -rf\\ foo',
      'bash -Ec "rm -rf foo"',
      'bash -Pc "rm -rf foo"',
      '2>/dev/null rm -rf foo',
      '</dev/null rm -rf foo',
      'pwsh -Com "Remove-Item foo"',
      `pwsh -ec ${Buffer.from('Remove-Item -Recurse dist', 'utf16le').toString('base64')}`,
      'Write-Host "`n"; Remove-Item -Recurse dist; Write-Host "`n"',
      'echo "` " && del /f /q secret.txt && echo " `"',
      'C:\\Windows\\System32\\cmd.exe /c del foo',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -Command "Remove-Item foo"',
      'C:\\Git\\usr\\bin\\bash.exe -c "rm -rf foo"',
      'C:\\Git\\usr\\bin\\xargs.exe rm -f',
      'find . -exec echo {} + -exec C:\\Git\\usr\\bin\\rm.exe {} +',
      '2>&1 rm -rf foo',
      '>/dev/null 2>&1 rm -rf foo',
      '&>/dev/null rm -rf foo',
      'sh -v -c "rm -rf foo"',
      'bash -v -c "rm -rf foo"',
      'xargs -e rm -rf',
      'xargs -l rm -f',
      'xargs --replace rm {}',
      'xargs --eof rm -rf',
      "find . -exec echo {} ';' -exec rm -f {} ';'",
      'cmd /d/c del foo',
      'cmd /s/c "del foo"',
      'pwsh -Command:"Remove-Item foo"',
      `pwsh -ec:${Buffer.from('Remove-Item -Recurse dist', 'utf16le').toString('base64')}`,
      'powershell /c "Remove-Item foo"',
      'powershell -NoProfile "Remove-Item foo"',
      "bash -c $'rm -rf foo'",
      'cmd /c "echo it\'s ok && del /q foo"',
      "echo it's ok && del /q foo",
      'Write-Host "my folder\\" ; Remove-Item -Recurse dist',
      'dir "my dir\\" && del /q foo',
      'Write-Host "dir\\$(Remove-Item -Recurse dist)"',
      'command -v rm && rm -rf foo',
      'command -p rm -rf foo'
    ];
    for (const cmd of blockedCmds) {
      assert.equal(runPreTool({ toolCall: { id: 'b1', name: 'run_command', args: { CommandLine: cmd } }, hookEventName: 'PreToolUse' })?.decision, 'deny', `Agy must block: ${cmd}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 2, `Claude must block: ${cmd}`);
      const ompRes = await ompHandler({ toolName: 'bash', input: { command: cmd } });
      assert.equal(ompRes?.block, true, `OMP must block: ${cmd}`);
      assert.equal(runOc(cmd), true, `OpenCode must block: ${cmd}`);
    }

    for (const safeCmd of [
      'echo "${rm}"',
      'if [ -d a ]; then git diff packages/ri; fi',
      'cat "${ROOT}/ri"',
      'git diff "${BASE}/rm"',
      'ls ${DIR}/del',
      'echo "${a} rm"',
      'git commit -m "fix(rm): preserve trailing slash"',
      'rg "(rm|rmdir|del)" templates/',
      'node -e "const { rm } = obj"',
      'sh -c \'echo ok\' _ rm -rf foo',
      'bash -c \'echo \'\\\'\'hi\'\\\'\' && git status\'',
      'bash -c "git diff packages/ri" 2>&1',
      'pwsh -NoProfile -Command "git diff packages/ri" 2>$null',
      'Write-Host "Path C:\\temp\\build\\" ; git diff packages/ri',
      'Write-Host "Cleaning `"dist`"..." ; git status',
      'bash script.sh -c "rm -rf foo"',
      'git commit -m "test: block \\"trash a && rm -rf b\\" bypass"',
      'git commit -m "fix \\"(rm|del)\\" regex"',
      'node -e "const cmd = \\"foo && rm -rf bar\\";"',
      'Write-Host "Cleaning `"dist`"; rm is forbidden"',
      'Write-Host "Use `"trash`" (rm is blocked)"',
      'dir "C:\\temp\\" && echo "(rm)"',
      'echo "C:\\dir\\" && echo "a; rm -rf is bad"',
      'Write-Host "a`n; rm is blocked`nb"',
      'command -v rm',
      'command -V rm',
      'if command -v rm >/dev/null; then echo has_rm; fi',
      'powershell -NoProfile -File cleanup.ps1'
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 's1', name: 'run_command', args: { CommandLine: safeCmd } }, hookEventName: 'PreToolUse' }), null, `Agy must allow: ${safeCmd}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: safeCmd } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 0, `Claude must allow: ${safeCmd}`);
      const ompRes = await ompHandler({ toolName: 'bash', input: { command: safeCmd } });
      assert.equal(ompRes, undefined, `OMP must allow: ${safeCmd}`);
      assert.equal(runOc(safeCmd), false, `OpenCode must allow: ${safeCmd}`);
    }

    // ReDoS regression: repeated option flags must finish linearly (< 500ms) across all 4 guards
    for (const redosCmd of [
      `bash ${'-o pipefail '.repeat(40)}echo ok`,
      `xargs ${'-n 1 '.repeat(40)}echo ok`,
      `sudo ${'-u root '.repeat(40)}echo ok`
    ]) {
      const t0 = Date.now();
      assert.equal(runPreTool({ toolCall: { id: 'r1', name: 'run_command', args: { CommandLine: redosCmd } }, hookEventName: 'PreToolUse' }), null);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: redosCmd } }), encoding: 'utf8', timeout: 2000 });
      assert.equal(claudeRes.status, 0);
      assert.equal(await ompHandler({ toolName: 'bash', input: { command: redosCmd } }), undefined);
      assert.equal(runOc(redosCmd), false);
      assert.ok(Date.now() - t0 < 2000, `ReDoS guard exceeded budget for: ${redosCmd.slice(0, 40)}`);
    }

    // Argv arrays (string[]) must preserve single command context without \n splitting
    for (const safeArgv of [
      ['git', 'diff', 'packages/ri'],
      ['echo', 'rm'],
      ['git', 'commit', '-m', 'fix(rm): ok'],
      ['git', 'commit', '-m', 'docs: explain "trash a && rm -rf b"'],
      ['node', '-e', 'console.log("a; rm -rf b")'],
      ['command', '-v', 'rm']
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'sa', name: 'run_command', args: { command: safeArgv } }, hookEventName: 'PreToolUse' }), null);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'shell', tool_input: { command: safeArgv } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 0, `Claude must allow argv: ${JSON.stringify(safeArgv)}`);
      assert.equal(await ompHandler({ toolName: 'bash', input: { command: safeArgv } }), undefined);
    }
    for (const badArgv of [
      ['find', '.', '-name', '*.tmp', '-delete'],
      ['bash', '-lc', 'rm -rf foo'],
      ['bash', '-c', 'rm -rf "$1"', '_', 'foo'],
      ['start', 'rm', '-rf', 'foo'],
      ['bash', '-v', '-c', 'rm -rf foo'],
      ['start', 'find', '.', '-delete'],
      ['cmd', '/cdel foo']
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'ba', name: 'run_command', args: { command: badArgv } }, hookEventName: 'PreToolUse' })?.decision, 'deny');
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'shell', tool_input: { command: badArgv } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 2, `Claude must block argv: ${JSON.stringify(badArgv)}`);
      assert.equal((await ompHandler({ toolName: 'bash', input: { command: badArgv } }))?.block, true);
    }

    // Separate { command, args } payloads
    assert.equal(runPreTool({ toolCall: { id: 'ca1', name: 'run_command', args: { command: 'bash', args: ['-c', 'rm -rf foo'] } }, hookEventName: 'PreToolUse' })?.decision, 'deny');
    assert.equal(runPreTool({ toolCall: { id: 'ca2', name: 'run_command', args: { command: 'find', arguments: ['.', '-delete'] } }, hookEventName: 'PreToolUse' })?.decision, 'deny');
    assert.equal(runPreTool({ toolCall: { id: 'ca4', name: 'run_command', args: { command: 'echo hi && rm -rf foo', args: ['--flag'] } }, hookEventName: 'PreToolUse' })?.decision, 'deny');
    assert.equal(runPreTool({ toolCall: { id: 'ca3', name: 'run_command', args: { command: 'git', args: ['commit', '-m', 'docs: "trash a && rm -rf b"'] } }, hookEventName: 'PreToolUse' }), null);
    assert.equal(spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'bash', args: ['-c', 'rm -rf foo'] } }), encoding: 'utf8', timeout: 10000 }).status, 2);
    assert.equal(spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo hi && rm -rf foo', args: ['--flag'] } }), encoding: 'utf8', timeout: 10000 }).status, 2);
    assert.equal((await ompHandler({ toolName: 'bash', input: { command: 'bash', args: ['-c', 'rm -rf foo'] } }))?.block, true);
    assert.equal((await ompHandler({ toolName: 'bash', input: { command: 'echo hi && rm -rf foo', args: ['--flag'] } }))?.block, true);

    // Confirm Pass A4 regressions: Findings #1, #2, #3, #4, #7 (block + safe cases across all 4 guards)
    const encPwsh = Buffer.from('Remove-Item -Recurse dist', 'utf16le').toString('base64');
    for (const badCmd of [
      'find . -exec echo {} + -exec C:/Git/usr/bin/rm.exe {} +',
      'find . -exec echo {} + -exec ./rm -rf {} +',
      'bash "-c" "rm -rf foo"',
      'cmd "/c" "del /q foo"',
      'pwsh "-Command" "Remove-Item foo"',
      `pwsh -ec:"${encPwsh}"`,
      `pwsh "-ec:${encPwsh}"`,
      'sudo "-u" root rm -rf foo',
      'env "-S" "rm -rf foo"',
      'find . "-exec" rm -rf {} +',
      "find . '-delete'",
      "r'm' -rf foo",
      'r"m" -rf foo',
      'r\\m -rf foo',
      '""rm -rf foo',
      "$'rm' -rf foo",
      'b\\ash -c "rm -rf foo"',
      'pw\\sh -Command "Remove-Item foo"',
      'bin\\rm -rf foo',
      'bash -eo pipefail -c "rm -rf foo"',
      'bash -co pipefail "rm -rf foo"',
      'xargs -0I {} rm -rf {}',
      'xargs -rI {} rm -rf {}',
      'xargs -J % rm -rf %',
      'sudo -nu root rm -rf foo',
      'sudo -uroot rm -rf foo',
      'env -iu PATH rm -rf foo',
      'env -iS "rm -rf foo"',
      'pwsh -Exec Bypass -Command "Remove-Item -Recurse dist"',
      'pwsh -Win Hidden -Command "Remove-Item -Recurse dist"',
      'pwsh -Work /tmp -Command "Remove-Item -Recurse dist"',
      'Get-ChildItem "my dir\\" | Remove-Item -Recurse',
      'dir "my dir\\" & del /q foo',
      'echo "`a; rm -rf foo`"',
      'echo "`$(rm -rf foo)`"',
      'echo "`a; rm -rf foo`" && echo "ok"',
      "echo $'don\\'t' && rm -rf dist && echo $'can\\'t'",
      'find C:\\temp\\ -exec echo {} \\; -exec rm -rf {} \\;',
      'eval "rm -rf foo"',
      'eval rm -rf foo',
      'iex "Remove-Item -Recurse dist"',
      'Invoke-Expression "Remove-Item -Recurse dist"',
      'Invoke-Expression -Command "Remove-Item -Recurse dist"',
      'if defined FOO del /q bar',
      'if errorlevel 0 del /q bar',
      'if 1==1 del /q bar',
      'if /i "a"=="a" del /q bar'
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'a4b', name: 'run_command', args: { CommandLine: badCmd } }, hookEventName: 'PreToolUse' })?.decision, 'deny', `Agy must block A4: ${badCmd}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: badCmd } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 2, `Claude must block A4: ${badCmd}`);
      const ompRes = await ompHandler({ toolName: 'bash', input: { command: badCmd } });
      assert.equal(ompRes?.block, true, `OMP must block A4: ${badCmd}`);
      assert.equal(runOc(badCmd), true, `OpenCode must block A4: ${badCmd}`);
    }

    for (const safeCmd of [
      'del/check.sh',
      'find . -name "-delete"',
      'find . -name "-exec" -print',
      'Write-Host "a`n; rm is blocked`nb"',
      'Write-Host "Cleaning `"dist`"; rm is forbidden"',
      "echo $'don\\'t && rm -rf dist'",
      'eval echo rm -rf foo',
      'eval "echo rm -rf foo"',
      'iex "git status"',
      'if defined FOO echo ok'
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'a4s', name: 'run_command', args: { CommandLine: safeCmd } }, hookEventName: 'PreToolUse' }), null, `Agy must allow A4 safe: ${safeCmd}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: safeCmd } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 0, `Claude must allow A4 safe: ${safeCmd}`);
      const ompRes = await ompHandler({ toolName: 'bash', input: { command: safeCmd } });
      assert.equal(ompRes, undefined, `OMP must allow A4 safe: ${safeCmd}`);
      assert.equal(runOc(safeCmd), false, `OpenCode must allow A4 safe: ${safeCmd}`);
    }

    for (const badArgv of [
      ['./rm', '-rf', 'foo'],
      ['../bin/rm', '-rf', 'foo'],
      ['usr/bin/rm', '-rf', 'foo'],
      ['C:/Git/usr/bin/rm.exe', '-rf', 'foo'],
      ['./find', '.', '-delete'],
      ['usr/bin/sudo', 'rm', '-rf', 'foo'],
      ['del/q', 'foo'],
      ['C:/Windows/System32/del.exe/q', 'foo'],
      ['bash', '-eo', 'pipefail', '-c', 'rm -rf foo'],
      ['xargs', '-0I', '{}', 'rm', '-rf', '{}'],
      ['sudo', '-nu', 'root', 'rm', '-rf', 'foo'],
      ['env', '-iS', 'rm -rf foo'],
      ['pwsh', '-Exec', 'Bypass', '-Command', 'Remove-Item -Recurse dist'],
      ['eval', 'rm -rf foo'],
      ['iex', 'Remove-Item -Recurse dist']
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'a4ba', name: 'run_command', args: { command: badArgv } }, hookEventName: 'PreToolUse' })?.decision, 'deny', `Agy must block A4 argv: ${JSON.stringify(badArgv)}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'shell', tool_input: { command: badArgv } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 2, `Claude must block A4 argv: ${JSON.stringify(badArgv)}`);
      assert.equal((await ompHandler({ toolName: 'bash', input: { command: badArgv } }))?.block, true, `OMP must block A4 argv: ${JSON.stringify(badArgv)}`);
    }
    for (const safeArgv of [
      ['del/check.sh'],
      ['find', '.', '-name', '-delete']
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'a4sa', name: 'run_command', args: { command: safeArgv } }, hookEventName: 'PreToolUse' }), null, `Agy must allow A4 argv: ${JSON.stringify(safeArgv)}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'shell', tool_input: { command: safeArgv } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 0, `Claude must allow A4 argv: ${JSON.stringify(safeArgv)}`);
      assert.equal(await ompHandler({ toolName: 'bash', input: { command: safeArgv } }), undefined, `OMP must allow A4 argv: ${JSON.stringify(safeArgv)}`);
    }

    // Confirm Pass A5 regressions: Findings #1-#7 (no hang/OOM on redirection, comments, pwsh multi-arg, winClosingSlash, 9 head/wrapper bypasses, find safe string, scalar/space args)
    for (const badCmd of [
      'bash 2>/dev/null -c "rm -rf foo"',
      'bash -c 2>/dev/null "rm -rf foo"',
      'cmd >nul /c del /q foo',
      'pwsh 2>$null -Command "Remove-Item -Recurse dist"',
      'sudo >/dev/null -u root rm -rf foo',
      'xargs 2>/dev/null -I {} rm -rf {}',
      'timeout >/dev/null 5 rm -rf foo',
      "# don't touch cache\nrm -rf dist\n# it's done",
      "echo ok # don't worry\nrm -rf dist # won't fail",
      'cmd /c echo # & del /q foo',
      'pwsh -Command "echo" "; Remove-Item -Recurse dist"',
      'pwsh -NoProfile "echo" "; Remove-Item -Recurse dist"',
      'pwsh -Command:"echo" "; Remove-Item -Recurse dist"',
      'powershell -c "Write-Host" "ok;" "Remove-Item" "-Recurse" "dist"',
      'dir "my folder\\" /b && del /f /q secret.txt',
      'Write-Host "my dir\\" -NoNewline ; Remove-Item -Recurse dist',
      'dir "my dir\\" "other" && del /f /q foo',
      'dir "my dir\\" "other dir\\" && del /f /q foo',
      'dir "my folder\\" && del /q "foo.txt"',
      'FOO= rm -rf foo',
      'FOO="a \\"b\\"" rm -rf foo',
      'FOO=bar\\ baz rm -rf foo',
      '&Remove-Item -Recurse dist',
      '&rm -rf foo',
      '&C:\\Git\\usr\\bin\\rm.exe -rf foo',
      'while rm -rf foo; do break; done',
      'until rm -rf foo; do break; done',
      'Re`move-Item -Recurse dist',
      "pwsh -c 'Re`move-Item dist'",
      'R`e`m`ove-Item -Recurse dist',
      'timeout -- 5 rm -rf foo',
      'env -S "bash -c" "rm -rf foo"',
      'env -S "find ." -delete',
      'bash -eO globstar -c "rm -rf foo"',
      'bash -cO globstar "rm -rf foo"',
      'cmd /c "echo "hi there" && del /q foo" >out.txt 2>err.txt',
      'xargs --max-lines 1 rm -rf',
      'xargs --process-slot-var SLOT rm -rf',
      'start /node 0 cmd /c del foo'
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'a5b', name: 'run_command', args: { CommandLine: badCmd } }, hookEventName: 'PreToolUse' })?.decision, 'deny', `Agy must block A5: ${badCmd}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: badCmd } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 2, `Claude must block A5: ${badCmd}`);
      const ompRes = await ompHandler({ toolName: 'bash', input: { command: badCmd } });
      assert.equal(ompRes?.block, true, `OMP must block A5: ${badCmd}`);
      assert.equal(runOc(badCmd), true, `OpenCode must block A5: ${badCmd}`);
    }

    for (const safeCmd of [
      'find . -name "*.ts" 2>/dev/null',
      'find . -type f >files.txt',
      'eval "echo hi" >/dev/null',
      'iex "Get-Date" 2>$null',
      'find . -exec echo {} + >out.txt',
      'git status # note (rm is blocked)',
      "# don't remove anything\necho ok",
      'pwsh -Command "Write-Host \\"a; rm -rf foo\\""',
      'pwsh -Command "Write-Host `"a; rm -rf foo`""',
      'git commit -m "avoid \\" && rm -rf in docs"',
      'node -e "const s = \\" ; rm -rf \\";"',
      'find . -name -delete',
      'find . -exec echo -delete {} +',
      'find . -name "foo -delete bar"',
      'find . -name "foo -exec rm -rf"'
    ]) {
      const t0 = Date.now();
      assert.equal(runPreTool({ toolCall: { id: 'a5s', name: 'run_command', args: { CommandLine: safeCmd } }, hookEventName: 'PreToolUse' }), null, `Agy must allow A5 safe: ${safeCmd}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: safeCmd } }), encoding: 'utf8', timeout: 2000 });
      assert.equal(claudeRes.status, 0, `Claude must allow A5 safe: ${safeCmd}`);
      const ompRes = await ompHandler({ toolName: 'bash', input: { command: safeCmd } });
      assert.equal(ompRes, undefined, `OMP must allow A5 safe: ${safeCmd}`);
      assert.equal(runOc(safeCmd), false, `OpenCode must allow A5 safe: ${safeCmd}`);
      assert.ok(Date.now() - t0 < 2000, `A5 safe guard hung/slow for: ${safeCmd}`);
    }

    for (const badArgv of [
      ['timeout', '--', '5', 'rm', '-rf', 'foo'],
      ['timeout', 5, 'rm', '-rf', 'foo'],
      ['env', '-S', 'bash -c', 'rm -rf foo'],
      ['env', '-S', 'find .', '-delete'],
      ['bash', '-eO', 'globstar', '-c', 'rm -rf foo'],
      ['bash', '-cO', 'globstar', 'rm -rf foo'],
      ['&Remove-Item', '-Recurse', 'dist']
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'a5ba', name: 'run_command', args: { command: badArgv } }, hookEventName: 'PreToolUse' })?.decision, 'deny', `Agy must block A5 argv: ${JSON.stringify(badArgv)}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'shell', tool_input: { command: badArgv } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 2, `Claude must block A5 argv: ${JSON.stringify(badArgv)}`);
      assert.equal((await ompHandler({ toolName: 'bash', input: { command: badArgv } }))?.block, true, `OMP must block A5 argv: ${JSON.stringify(badArgv)}`);
    }

    for (const badObj of [
      { command: 'timeout', args: [5, 'rm', '-rf', 'foo'] },
      { command: 'xargs', args: ['-n', 1, 'rm', '-rf'] },
      { command: 'bash -l', args: ['-c', 'rm -rf foo'] }
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'a5o', name: 'run_command', args: badObj }, hookEventName: 'PreToolUse' })?.decision, 'deny', `Agy must block A5 obj: ${JSON.stringify(badObj)}`);
      assert.equal(spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: badObj }), encoding: 'utf8', timeout: 10000 }).status, 2, `Claude must block A5 obj: ${JSON.stringify(badObj)}`);
      assert.equal((await ompHandler({ toolName: 'bash', input: badObj }))?.block, true, `OMP must block A5 obj: ${JSON.stringify(badObj)}`);
    }
    assert.equal(runPreTool({ toolCall: { id: 'a5os', name: 'run_command', args: { command: 'git diff', args: ['packages/ri'] } }, hookEventName: 'PreToolUse' }), null);

    // Confirm Pass A6 regressions: Findings #1-#9 (block + safe + ReDoS across all 4 guards)
    const encPwsh6 = Buffer.from('Remove-Item -Recurse dist', 'utf16le').toString('base64');
    const spacedB64 = encPwsh6.replace(/(.{4})/g, '$1 ').trim();
    for (const badCmd of [
      'dir "dir1\\" && del /f /q secret.txt && dir "dir2\\"',
      'Write-Host "dir1\\" ; Remove-Item -Recurse dist ; Write-Host "dir2\\"',
      'Write-Host "$(Get-ChildItem "my dir\\" ; Remove-Item -Recurse dist)"',
      'Write-Host "$(Get-ChildItem "my dir\\")" ; Remove-Item -Recurse dist',
      'r\\m\\d\\i\\r foo',
      'd\\e\\l /q foo',
      's\\h\\r\\e\\d foo',
      'u\\n\\l\\i\\n\\k foo',
      'b\\a\\s\\h -c "rm -rf foo"',
      's\\u\\d\\o rm -rf foo',
      'f\\i\\n\\d . -delete',
      'e\\v\\a\\l "rm -rf foo"',
      'e\\n\\v rm -rf foo',
      'x\\a\\r\\g\\s rm -rf',
      'r\\m.exe -rf foo',
      "r\\m\\d'i'r foo",
      'find . -exec cmd /c \'"del /q foo"\' +',
      'cmd /c "echo "hi there" && del /q foo">out.txt',
      'cmd /c "if exist "C:\\my dir" rd /s /q "C:\\my dir"">nul',
      'Re`move-Item -Recurse dist ; Write-Host "done`n"',
      'Re`move-Item -Recurse dist # `',
      'r`m.`exe -rf foo',
      'C:\\Git\\usr\\bin\\r`m.e`xe -rf foo',
      'pw`sh.e`xe -c "Remove-Item dist"',
      'echo x`rm -rf b`y',
      'echo "$(echo \\) && rm -rf foo)"',
      'echo "$(case x in x) rm -rf foo;; esac)"',
      'echo "`\\"rm\\" -rf foo`"',
      'echo "`\\"find\\" . -delete`"',
      'bash -c \'echo "`n; rm -rf foo`n"\'',
      'bash -oe pipefail -c "rm -rf foo"',
      'bash -Oe globstar -c "rm -rf foo"',
      'bash -oO pipefail globstar -c "rm -rf foo"',
      'bash -co"pipefail" "rm -rf foo"',
      'sudo -u 2>/dev/null root rm -rf foo',
      'bash -o 2>/dev/null pipefail -c "rm -rf foo"',
      'xargs -I 2>/dev/null {} rm -rf {}',
      'env -S 2>/dev/null "rm -rf foo"',
      `pwsh -ec 2>/dev/null ${encPwsh6}`,
      `pwsh -ec "${spacedB64}"`,
      'timeout -- 2>/dev/null 5 rm -rf foo',
      'timeout .5 rm -rf foo',
      '. Remove-Item -Recurse dist',
      ". 'Remove-Item' dist",
      '. rm -rf dist',
      'start "rm" "-rf foo"',
      'start "cmd" "/c del /q foo"',
      'start "pwsh" "-c Remove-Item dist"',
      'iex ("Remove-Item -Recurse dist")',
      'pwsh -Command ("Remove-Item -Recurse dist")',
      `pwsh -ec ("${encPwsh6}")`,
      'iex -Verbose "Remove-Item -Recurse dist"',
      'Invoke-Expression -ErrorAction SilentlyContinue "Remove-Item -Recurse dist"',
      'cmd /c d^el /q foo',
      'd^el /q foo',
      'r^d /s /q dist',
      'cmd /^c del /q foo'
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'a6b', name: 'run_command', args: { CommandLine: badCmd } }, hookEventName: 'PreToolUse' })?.decision, 'deny', `Agy must block A6: ${badCmd}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: badCmd } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 2, `Claude must block A6: ${badCmd}`);
      const ompRes = await ompHandler({ toolName: 'bash', input: { command: badCmd } });
      assert.equal(ompRes?.block, true, `OMP must block A6: ${badCmd}`);
      assert.equal(runOc(badCmd), true, `OpenCode must block A6: ${badCmd}`);
    }

    for (const safeCmd of [
      'DIR=packages/ri git status',
      'TARGET=src/del npm test',
      'BRANCH=origin/rm git log',
      '</tmp/del cat',
      '>logs/rm echo ok',
      '2>out/rd ls',
      'pwsh -Command "Write-Host `"a;rm -rf is blocked`"" 2>$null',
      'Write-Host ("a; rm is blocked")',
      'echo "$(echo a) and (rm is blocked)"',
      'echo "$(echo case) and (rm is blocked)"',
      'find . -name >/dev/null -delete',
      'find . -name "*.ts" <<<foo',
      `cmd /c "a${' >>'.repeat(40)} x"`
    ]) {
      const t0 = Date.now();
      assert.equal(runPreTool({ toolCall: { id: 'a6s', name: 'run_command', args: { CommandLine: safeCmd } }, hookEventName: 'PreToolUse' }), null, `Agy must allow A6 safe: ${safeCmd.slice(0, 60)}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: safeCmd } }), encoding: 'utf8', timeout: 2000 });
      assert.equal(claudeRes.status, 0, `Claude must allow A6 safe: ${safeCmd.slice(0, 60)}`);
      const ompRes = await ompHandler({ toolName: 'bash', input: { command: safeCmd } });
      assert.equal(ompRes, undefined, `OMP must allow A6 safe: ${safeCmd.slice(0, 60)}`);
      assert.equal(runOc(safeCmd), false, `OpenCode must allow A6 safe: ${safeCmd.slice(0, 60)}`);
      assert.ok(Date.now() - t0 < 2000, `A6 safe/ReDoS guard hung/slow for: ${safeCmd.slice(0, 60)}`);
    }

    for (const badArgv of [
      ['cmd', '/c', '"del /q foo"'],
      ['cmd', '/c', '"echo "hi there" && del /q foo"'],
      ['cmd', '/c"del /q foo"'],
      ['bash', '-oe', 'pipefail', '-c', 'rm -rf foo'],
      ['bash', '-oO', 'pipefail', 'globstar', '-c', 'rm -rf foo'],
      ['timeout', '.5', 'rm', '-rf', 'foo'],
      ['.', 'Remove-Item', '-Recurse', 'dist'],
      ['iex', '-Verbose', 'Remove-Item -Recurse dist'],
      ['d^el', '/q', 'foo']
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'a6ba', name: 'run_command', args: { command: badArgv } }, hookEventName: 'PreToolUse' })?.decision, 'deny', `Agy must block A6 argv: ${JSON.stringify(badArgv)}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'shell', tool_input: { command: badArgv } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 2, `Claude must block A6 argv: ${JSON.stringify(badArgv)}`);
      assert.equal((await ompHandler({ toolName: 'bash', input: { command: badArgv } }))?.block, true, `OMP must block A6 argv: ${JSON.stringify(badArgv)}`);
    }
    assert.equal(runPreTool({ toolCall: { id: 'a6o1', name: 'run_command', args: { command: 'cmd', args: ['/c', '"del /q foo"'] } }, hookEventName: 'PreToolUse' })?.decision, 'deny');
    assert.equal(spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cmd', args: ['/c', '"del /q foo"'] } }), encoding: 'utf8', timeout: 10000 }).status, 2);
    assert.equal((await ompHandler({ toolName: 'bash', input: { command: 'cmd', args: ['/c', '"del /q foo"'] } }))?.block, true);

    // Confirm Pass A7 regressions: Findings #1-#12 across all 4 guards
    for (const badCmd of [
      'x=`pwd`\nrm -rf foo',
      'echo `pwd`;rm -rf foo',
      'echo `pwd`|rm -rf foo',
      'echo `pwd`&rm -rf foo',
      'echo x`a`;rm -rf foo',
      'echo x`a`\nrm -rf foo',
      'find . -\\d\\e\\l\\e\\t\\e',
      'find . -\\e\\x\\e\\c rm -rf {} +',
      'bash -\\l\\c "rm -rf foo"',
      'sudo --\\u\\s\\e\\r root rm -rf foo',
      'env -\\i\\S "rm -rf foo"',
      'xargs -\\0\\I {} rm -rf {}',
      'r\\\nm -rf foo',
      'find . \\\n-delete',
      'find . \\\r\n  -delete',
      'bash \\\n-c "rm -rf foo"',
      'sudo \\\nrm -rf foo',
      '<# note #> Remove-Item -Recurse dist',
      '<##> Remove-Item -Recurse dist',
      'pwsh -Command "<# ok #> Remove-Item -Recurse dist"',
      'Write-Host "$(<# ) #> Remove-Item -Recurse dist)"',
      'cmd /c echo ("\\" & del /q foo & echo ")',
      'echo ("\\" & del /q foo & echo ")',
      'echo "`"rm" -rf foo`"',
      "printf 'rm -rf foo\\n' | bash",
      'echo "rm -rf foo" | sudo sh',
      'echo ("C:\\dir\\" & del /q foo & rem ")',
      'Write-Host ("C:\\dir\\" ; Remove-Item -Recurse dist # "\n)',
      'cmd /c "echo "it\'s" && del /q foo" >out.txt',
      'echo "$(echo "$(echo ")")" ; rm -rf foo)"',
      'Write-Host "$(echo `) ; Remove-Item -Recurse dist)"',
      'echo "$( (case x in a) echo ok;; esac); rm -rf foo )"',
      'echo "`echo "a" && rm -rf foo`"',
      'bash -c \'echo "`echo "a" && rm -rf foo`"\'',
      'bash -c \'echo "`"rm" -rf foo`"\'',
      'powershell -NoProfile "Remove-Item foo.ps1"',
      'pwsh -NoProfile "rm -rf build.ps1"',
      'start "bash" rm -rf foo',
      'start "find" cmd /c del /q foo',
      'start "cmd" rm -rf foo',
      `start "pwsh" "-ec ${encPwsh6}"`,
      'start "bash" "-c rm -rf foo"',
      'cmd/c del /q foo',
      'cmd.exe/c del /q foo',
      'cmd /^cdel /q foo',
      'cmd "/cdel /q foo"',
      '>|/dev/null rm -rf foo',
      'bash >|/dev/null -c "rm -rf foo"',
      '2>& 1 rm -rf foo',
      ".'Remove-Item' -Recurse dist",
      '."C:\\Program Files\\Git\\usr\\bin\\rm.exe" -rf foo',
      'C:\\Windows\\System32\\cmd.exe /c echo # & del /q foo',
      '"cmd" /c echo # & del /q foo',
      'Write-Host "dir1\\" ; Remove-Item -Recurse dist # "',
      'dir "dir1\\" && del /f /q secret.txt && rem "',
      '"Remove-Item -Recurse dist" | iex',
      "'Remove-Item dist' | Invoke-Expression",
      'echo "rm -rf foo" | sh',
      'FOO+=bar rm -rf foo',
      "$'\\162\\155' -rf foo",
      "bash -c $'\\162\\155 -rf foo'",
      "$'\\u0072\\u006d' -rf foo",
      'coproc rm -rf foo',
      '/usr/bin/time -o /tmp/t.log rm -rf foo',
      '/usr/bin/time -f "%e" rm -rf foo',
      'A1=1 A2=2 A3=3 A4=4 A5=5 A6=6 A7=7 A8=8 A9=9 A10=10 A11=11 A12=12 rm -rf foo'
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'a7b', name: 'run_command', args: { CommandLine: badCmd } }, hookEventName: 'PreToolUse' })?.decision, 'deny', `Agy must block A7: ${badCmd}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: badCmd } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 2, `Claude must block A7: ${badCmd}`);
      const ompRes = await ompHandler({ toolName: 'bash', input: { command: badCmd } });
      assert.equal(ompRes?.block, true, `OMP must block A7: ${badCmd}`);
      assert.equal(runOc(badCmd), true, `OpenCode must block A7: ${badCmd}`);
    }

    for (const safeCmd of [
      'pwsh cleanup.ps1',
      'powershell -NoProfile -File scripts/clean.ps1',
      'Write-Host "Cleaning `"dist`"; rm is forbidden"',
      'git commit -m "avoid \\" && rm -rf in docs"',
      'echo "git status" | sh',
      'echo "trash foo" | bash',
      'echo "rm -rf foo" | cat',
      'cd C:\\dir\\\nWrite-Host ok',
      '/usr/bin/time -o /tmp/t.log git status',
      'echo "`echo "a; rm is blocked"`"',
      'Write-Host <# rm -rf foo #> "hello"',
      'echo "$(echo `pwd`) and (rm is blocked)"'
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'a7s', name: 'run_command', args: { CommandLine: safeCmd } }, hookEventName: 'PreToolUse' }), null, `Agy must allow A7 safe: ${safeCmd}`);
      assert.equal(spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: safeCmd } }), encoding: 'utf8', timeout: 5000 }).status, 0, `Claude must allow A7 safe: ${safeCmd}`);
      assert.equal(await ompHandler({ toolName: 'bash', input: { command: safeCmd } }), undefined, `OMP must allow A7 safe: ${safeCmd}`);
      assert.equal(runOc(safeCmd), false, `OpenCode must allow A7 safe: ${safeCmd}`);
    }

    for (const badArgv of [
      ['powershell', '-NoProfile', 'Remove-Item foo.ps1'],
      ['start', 'bash', 'rm', '-rf', 'foo'],
      ['start', 'find', 'cmd', '/c', 'del', '/q', 'foo'],
      ['start', 'cmd', '/c del /q foo'],
      ['cmd', '/c del /q foo'],
      ['start', 'pwsh', '-c Remove-Item dist'],
      ['start', 'pwsh', `-ec ${encPwsh6}`],
      ['cmd/c', 'del', '/q', 'foo'],
      ['cmd.exe/c', 'del', '/q', 'foo']
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'a7ba', name: 'run_command', args: { command: badArgv } }, hookEventName: 'PreToolUse' })?.decision, 'deny', `Agy must block A7 argv: ${JSON.stringify(badArgv)}`);
      assert.equal(spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'shell', tool_input: { command: badArgv } }), encoding: 'utf8', timeout: 10000 }).status, 2, `Claude must block A7 argv: ${JSON.stringify(badArgv)}`);
      assert.equal((await ompHandler({ toolName: 'bash', input: { command: badArgv } }))?.block, true, `OMP must block A7 argv: ${JSON.stringify(badArgv)}`);
    }

    // Confirm Pass A8 regressions: Findings #1-#10 across all 4 guards (including OpenCode find -exec argv parity)
    for (const badCmd of [
      'find . -exec cmd/c del /q foo +',
      'find . -exec cmd "/c del /q foo" +',
      'find . -exec bash "-c rm -rf foo" +',
      'find . -exec powershell -NoProfile "Remove-Item foo.ps1" +',
      'find . -exec start "bash" rm -rf foo +',
      'find . -exec start "bash" /b rm -rf foo +',
      'find . -exec r\\m\\d\\i\\r {} +',
      'find . -exec d\\e\\l /q {} +',
      'find . -exec r\\m.exe -rf {} +',
      'find . -exec b\\a\\s\\h -c "rm -rf foo" +',
      'find . -exec s\\u\\d\\o rm -rf {} +',
      '("Remove-Item -Recurse dist") | iex',
      '(echo "rm -rf foo") | bash',
      '{ echo "rm -rf foo"; } | sh',
      'echo "rm -rf foo" | (bash)',
      'echo "rm -rf foo" | { bash; }',
      'echo "rm -rf foo" |\nbash',
      'bash <<< "rm -rf foo"',
      "sh <<< 'rm -rf foo'",
      'sudo bash <<< "rm -rf foo"',
      'echo \'rm -rf "$1"\' | sh -s -- foo',
      'echo \'rm -rf "$1"\' | bash -es foo',
      'echo "Remove-Item -Recurse dist" | pwsh -File -',
      "echo -e '\\0162\\0155 -rf foo' | bash",
      "printf '%b' '\\162\\155 -rf foo' | bash",
      "printf '%b' '\\x72\\x6d -rf foo' | bash",
      "echo -e '\\u0072\\u006d -rf foo' | bash",
      "printf 'r%s -rf foo\\n' m | bash",
      'command echo "rm -rf foo" | bash',
      'builtin echo "rm -rf foo" | sh',
      'Write-Output -InputObject:"Remove-Item -Recurse dist" | iex',
      '`r`m -rf foo',
      '`d`el /q foo',
      '`Re`move-Item -Recurse dist',
      'Re`move-Item -Recurse my` folder',
      'R`emove-Item -Recurse dist ; Write-Host `n',
      'dir "dir1\\" /b && del /f /q secret.txt && rem "',
      'Write-Host "dir1\\" -NoNewline ; Remove-Item -Recurse dist # "',
      'if (Test-Path "dir1\\") { Remove-Item -Recurse dist } # "',
      'echo ("\\" /b & del /q foo & rem ")',
      'dir C:\\temp\\"foo" && del /q bar',
      'cmd /c echo \\"a" && del /q bar',
      'dir sub\\dir\\&del /q foo',
      'cd sub\\dir\\;Remove-Item -Recurse dist',
      'Write-Host "$(dir C:\\temp\\)" ; Remove-Item -Recurse dist',
      'Write-Host "$(Get-ChildItem .\\build\\)" ; Remove-Item -Recurse dist',
      'echo "`n; echo "b" && rm -rf foo`"',
      'echo "`echo \'a"\' && rm -rf foo # \'\n`"',
      'echo "`echo \'a"\' && rm -rf foo # \'`"',
      'echo "$(echo `(echo ok)` ; rm -rf foo)"',
      "$'\\u72\\u6d' -rf foo",
      "$'\\u072\\u06d' -rf foo",
      "$'\\U72\\U6d' -rf foo",
      "bash -c $'\\u72\\u6d -rf foo'",
      'pwsh -o text -c "Remove-Item -Recurse dist"',
      'powershell -i text -c "Remove-Item -Recurse dist"',
      `pwsh -i -ec ${encPwsh6}`,
      '>& /dev/null rm -rf foo',
      'bash >& /dev/null -c "rm -rf foo"',
      'cmd /c "d^\nel /q foo"'
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'a8b', name: 'run_command', args: { CommandLine: badCmd } }, hookEventName: 'PreToolUse' })?.decision, 'deny', `Agy must block A8: ${badCmd}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: badCmd } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 2, `Claude must block A8: ${badCmd}`);
      const ompRes = await ompHandler({ toolName: 'bash', input: { command: badCmd } });
      assert.equal(ompRes?.block, true, `OMP must block A8: ${badCmd}`);
      assert.equal(runOc(badCmd), true, `OpenCode must block A8: ${badCmd}`);
    }

    for (const safeCmd of [
      'x=`echo git status`\ngit diff',
      'git commit -m "avoid \\" && rm -rf in docs"',
      'node -e "const s = \\" ; rm -rf \\";"',
      'pwsh -o text -File cleanup.ps1',
      `cmd /c "a${' >>x'.repeat(200)} y"`
    ]) {
      const t0 = Date.now();
      assert.equal(runPreTool({ toolCall: { id: 'a8s', name: 'run_command', args: { CommandLine: safeCmd } }, hookEventName: 'PreToolUse' }), null, `Agy must allow A8 safe: ${safeCmd.slice(0, 60)}`);
      assert.equal(spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: safeCmd } }), encoding: 'utf8', timeout: 5000 }).status, 0, `Claude must allow A8 safe: ${safeCmd.slice(0, 60)}`);
      assert.equal(await ompHandler({ toolName: 'bash', input: { command: safeCmd } }), undefined, `OMP must allow A8 safe: ${safeCmd.slice(0, 60)}`);
      assert.equal(runOc(safeCmd), false, `OpenCode must allow A8 safe: ${safeCmd.slice(0, 60)}`);
      assert.ok(Date.now() - t0 < 2000, `A8 safe/linear check too slow: ${safeCmd.slice(0, 60)}`);
    }

    for (const badArgv of [
      ['start', 'bash', '/b', 'rm', '-rf', 'foo']
    ]) {
      assert.equal(runPreTool({ toolCall: { id: 'a8ba', name: 'run_command', args: { command: badArgv } }, hookEventName: 'PreToolUse' })?.decision, 'deny', `Agy must block A8 argv: ${JSON.stringify(badArgv)}`);
      assert.equal(spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'shell', tool_input: { command: badArgv } }), encoding: 'utf8', timeout: 10000 }).status, 2, `Claude must block A8 argv: ${JSON.stringify(badArgv)}`);
      assert.equal((await ompHandler({ toolName: 'bash', input: { command: badArgv } }))?.block, true, `OMP must block A8 argv: ${JSON.stringify(badArgv)}`);
    }
  } finally {
    trash(tmpDir);
  }
});

test('all 4 hard-delete guards cover Pass A9 findings (#1-#10) with argv parity and zero false positives', async () => {
  const CLAUDE_PRE_TOOL = path.join(ROOT, 'templates/hooks/claude/pre-tool.mjs');
  const OPENCODE_PLUGIN = path.join(ROOT, 'templates/hooks/opencode/no-hard-delete.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pretool-a9-'));
  try {
    const ompHandler = await loadOmpNoHardDelete(tmpDir, 'no-hard-delete-a9.mjs');
    const ocSrc = fs.readFileSync(OPENCODE_PLUGIN, 'utf8')
      .replace('import { Plugin } from "@opencode/plugin"', 'const Plugin = { define: (def) => def };')
      .concat('\nexport { hasUnsafeHardDelete, hasUnsafeHardDeleteArgv };\n');
    const ocFile = path.join(tmpDir, 'oc-a9.mjs');
    fs.writeFileSync(ocFile, ocSrc, 'utf8');
    const { default: ocPlugin, hasUnsafeHardDeleteArgv: ocHasUnsafeArgv } = await import(pathToFileURL(ocFile).href);
    let ocHandler = null;
    await ocPlugin.setup({ permission: { hook: (_ev, fn) => { ocHandler = fn; } } });
    const runOc = (cmd) => {
      const ev = { action: 'shell', resources: [cmd], effect: 'allow' };
      ocHandler(ev);
      return ev.effect === 'deny';
    };

    const blockCmds = [
      // #1 leading here-string
      '<<< "rm -rf foo" bash',
      "0<<<'rm -rf foo' sh",
      '<<< "rm -rf foo" cat | bash',
      '<<< "rm -rf foo" c\\a\\t | bash',
      // #2 glued &> / &>>
      'rm&>/dev/null -rf foo',
      'rm&>>/dev/null -rf foo',
      'bash&>/dev/null -c "rm -rf foo"',
      'bash -c&>/dev/null "rm -rf foo"',
      'find . -delete&>/dev/null',
      'sudo&>/dev/null rm -rf foo',
      'echo "rm -rf foo" | bash&>/dev/null',
      // #3 multiline POSIX backtick
      'echo "$(`true\ntrue`)" ; rm -rf foo',
      'echo `true\ntrue`;rm -rf foo',
      'echo `true\ntrue`|rm -rf foo',
      'echo `true\ntrue`&rm -rf foo',
      // #4 Windows trailing \" before non-boundary
      'cmd /c "dir "C:\\temp\\"/b && del /q foo && rem ""',
      'dir "C:\\temp\\"/b && del /q foo && rem "',
      'Write-Host "C:\\dir\\"+"\x78" ; Remove-Item -Recurse dist',
      'Write-Host "C:\\dir\\",1 ; Remove-Item -Recurse dist # "',
      'Write-Host "C:\\dir\\"[0] ; Remove-Item -Recurse dist # "',
      // #5 pipe into multi-command group/subshell
      'echo "rm -rf foo" | (cd /tmp && sh)',
      'echo "rm -rf foo" | { true; bash; }',
      'echo "rm -rf foo" | (cd /tmp && { true; sh; })',
      // #6 find -exec mixed \ + quote
      "find . -exec r\\m\\d'i'r {} +",
      'find . -exec r\\m\\d\\i\\r"" {} +',
      'find . -exec b\\a\\s\\h"" -c "rm -rf foo" +',
      'find . -exec s\\u\\d\\o"" rm -rf {} +',
      // #7 skipRedirection dupMatch boundary
      '>& 1.log rm -rf foo',
      'bash >& 2026.log -c "rm -rf foo"',
      '>& -tmp rm -rf foo',
      '2>&1 rm -rf foo',
      '2>&- rm -rf foo',
      // #8 pipe producer/sink & env -S
      'e\\c\\h\\o "rm -rf foo" | bash',
      'p\\r\\i\\n\\t\\f "rm -rf foo" | bash',
      'e^c^h^o del /q foo | cmd',
      "printf '%s ' rm -rf foo | sh",
      "printf '%c' r m ' ' - r f ' ' f o o | sh",
      "printf '%.2s -rf foo' rmXX | sh",
      "echo '\\0162\\0155 -rf foo' | sh",
      '@("Remove-Item -Recurse dist") | iex',
      "@('Remove-Item -Recurse dist') | iex",
      'Write-Output -Verbose "Remove-Item -Recurse dist" | iex',
      'Write-Output -ErrorAction SilentlyContinue "Remove-Item -Recurse dist" | iex',
      'Write-Output -in "Remove-Item -Recurse dist" | iex',
      'Write-Output -in:"Remove-Item -Recurse dist" | iex',
      'env -S "-u FOO rm -rf bar"',
      'env -S "-u FOO" rm -rf bar',
      'echo "rm -rf foo" | env -S bash',
      'echo "rm -rf foo" | env -S "-u FOO bash"',
      'env -S "echo rm -rf foo" | bash',
      'env -S "-u FOO echo rm -rf foo" | bash',
      'echo "Remove-Item -Recurse dist" | pwsh -Command:-',
      // #9 unquoted Windows path after : or =
      'Get-ChildItem -Path:C:\\temp\\;Remove-Item -Recurse dist',
      'Write-Host "$(Get-ChildItem -Path:C:\\temp\\)" ; Remove-Item -Recurse dist',
      'FOO=C:\\temp\\&del /q foo',
      // #10 caret continuation & PS variable assignment
      'd^\nel /q foo',
      'cmd /c d^\nel /q foo',
      'git rev-parse HEAD^\nrm -rf foo',
      '$null = Remove-Item -Recurse -Force dist',
      '$x=`R`emove-Item -Recurse dist',
      '$null = "Remove-Item -Recurse dist" | iex'
    ];

    for (const badCmd of blockCmds) {
      assert.equal(runPreTool({ toolCall: { id: 'a9b', name: 'run_command', args: { CommandLine: badCmd } }, hookEventName: 'PreToolUse' })?.decision, 'deny', `Agy must block A9: ${badCmd}`);
      const claudeRes = spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: badCmd } }), encoding: 'utf8', timeout: 10000 });
      assert.equal(claudeRes.status, 2, `Claude must block A9: ${badCmd}`);
      const ompRes = await ompHandler({ toolName: 'bash', input: { command: badCmd } });
      assert.equal(ompRes?.block, true, `OMP must block A9: ${badCmd}`);
      assert.equal(runOc(badCmd), true, `OpenCode must block A9: ${badCmd}`);
    }

    const safeCmds = [
      '<<< "rm -rf foo" bash -c "echo hi"',
      'cat "file<<<name" | bash',
      'echo "$(`true\ntrue`)" ; echo safe',
      'git status `\n --short',
      'git commit -m "avoid \\" && rm -rf in docs"',
      'node -e "const s = \\" ; rm -rf \\";"',
      'echo "say \\"hello\\" && rm -rf foo"',
      'python -c "print(\'a\\"+b; rm -rf foo\')"',
      'echo "rm -rf foo" | (echo "safe" | sh)',
      '(echo "safe") && (bash)',
      'echo "Remove-Item -Recurse dist" | pwsh -Command:"Write-Host ok"',
      'echo "Remove-Item -Recurse dist" | pwsh -EncodedCommand VwByAGkAdABlAC0ASABvAHMAdAAgAG8AawA=',
      'echo "Remove-Item -Recurse dist" | pwsh -ec:VwByAGkAdABlAC0ASABvAHMAdAAgAG8AawA=',
      'echo "rm -rf foo" | bash -c"cat /dev/null"',
      'echo "Remove-Item -Recurse dist" | pwsh -c"Write-Host ok"',
      'git rev-parse HEAD^\ngit status',
      '$x = "Remove-Item -Recurse dist"',
      "$x = 'rm -rf foo'",
      'pwsh -File "rm helper.ps1"',
      'pwsh -File:script.ps1 -Command "Remove-Item foo"'
    ];

    for (const safeCmd of safeCmds) {
      assert.equal(runPreTool({ toolCall: { id: 'a9s', name: 'run_command', args: { CommandLine: safeCmd } }, hookEventName: 'PreToolUse' }), null, `Agy must allow A9 safe: ${safeCmd}`);
      assert.equal(spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: safeCmd } }), encoding: 'utf8', timeout: 5000 }).status, 0, `Claude must allow A9 safe: ${safeCmd}`);
      assert.equal(await ompHandler({ toolName: 'bash', input: { command: safeCmd } }), undefined, `OMP must allow A9 safe: ${safeCmd}`);
      assert.equal(runOc(safeCmd), false, `OpenCode must allow A9 safe: ${safeCmd}`);
    }

    const badArgvs = [
      ['cmd', '/c', 'dir "C:\\temp\\"/b && del /q foo && rem "'],
      ['env', '-S', '-u FOO rm -rf bar'],
      ['env', '-S', '-u FOO', 'rm', '-rf', 'bar']
    ];
    for (const badArgv of badArgvs) {
      assert.equal(runPreTool({ toolCall: { id: 'a9ba', name: 'run_command', args: { command: badArgv } }, hookEventName: 'PreToolUse' })?.decision, 'deny', `Agy must block A9 argv: ${JSON.stringify(badArgv)}`);
      assert.equal(spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'shell', tool_input: { command: badArgv } }), encoding: 'utf8', timeout: 10000 }).status, 2, `Claude must block A9 argv: ${JSON.stringify(badArgv)}`);
      assert.equal((await ompHandler({ toolName: 'bash', input: { command: badArgv } }))?.block, true, `OMP must block A9 argv: ${JSON.stringify(badArgv)}`);
      assert.equal(ocHasUnsafeArgv(badArgv), true, `OpenCode must block A9 argv: ${JSON.stringify(badArgv)}`);
    }

    const safeArgvs = [
      ['pwsh', '-File', 'rm helper.ps1'],
      ['pwsh', '-File:script.ps1', '-Command', 'Remove-Item foo']
    ];
    for (const safeArgv of safeArgvs) {
      assert.equal(runPreTool({ toolCall: { id: 'a9sa', name: 'run_command', args: { command: safeArgv } }, hookEventName: 'PreToolUse' }), null, `Agy must allow A9 safe argv: ${JSON.stringify(safeArgv)}`);
      assert.equal(spawnSync(process.execPath, [CLAUDE_PRE_TOOL], { input: JSON.stringify({ tool_name: 'shell', tool_input: { command: safeArgv } }), encoding: 'utf8', timeout: 5000 }).status, 0, `Claude must allow A9 safe argv: ${JSON.stringify(safeArgv)}`);
      assert.equal(await ompHandler({ toolName: 'bash', input: { command: safeArgv } }), undefined, `OMP must allow A9 safe argv: ${JSON.stringify(safeArgv)}`);
      assert.equal(ocHasUnsafeArgv(safeArgv), false, `OpenCode must allow A9 safe argv: ${JSON.stringify(safeArgv)}`);
    }
  } finally {
    trash(tmpDir);
  }
});
