import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as M from '../core/lib/manifest.mjs';
import * as U from '../core/lib/util.mjs';
import * as V from '../core/lib/verify.mjs';
import { isReadOnlyMcpTool } from '../templates/hooks/common/review-gate-accel.mjs';
import { tokenizeSimpleArgs } from '../templates/hooks/process-tool/lib/exec-utils.mjs';
import { handleProcSearch, scoreFuzzyPath } from '../templates/hooks/process-tool/tools/batch-search.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_PATH = path.join(ROOT, 'templates', 'hooks', 'process-tool', 'mcp-server.mjs');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sac-pt-test-'));

after(() => {
  if (fs.existsSync(TMP_ROOT)) {
    try { U.trash(TMP_ROOT); } catch {}
  }
});

function makeCaseDir(name) {
  const dir = path.join(TMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

class McpClient {
  constructor(jobsDir, { contentLength = false } = {}) {
    this.contentLength = contentLength;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    const cleanEnv = { ...process.env, PROCESS_TOOL_DIR: jobsDir };
    delete cleanEnv.PROCESS_TOOL_ALLOW_OUTSIDE_CWD;
    delete cleanEnv.PROCESS_TOOL_SPILL;
    this.child = spawn(process.execPath, [SERVER_PATH], {
      env: cleanEnv,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.child.stdout.on('data', (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.#drain();
    });
  }

  #drain() {
    while (this.buf.length > 0) {
      if (this.contentLength) {
        const sep = this.buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const header = this.buf.subarray(0, sep).toString('ascii');
        const m = header.match(/Content-Length:\s*(\d+)/i);
        if (!m) return;
        const len = parseInt(m[1], 10);
        const start = sep + 4;
        if (this.buf.length < start + len) return;
        const body = this.buf.subarray(start, start + len).toString('utf8');
        this.buf = this.buf.subarray(start + len);
        this.#dispatch(JSON.parse(body));
      } else {
        const nl = this.buf.indexOf(0x0a);
        if (nl === -1) return;
        const line = this.buf.subarray(0, nl).toString('utf8').trim();
        this.buf = this.buf.subarray(nl + 1);
        if (!line) continue;
        this.#dispatch(JSON.parse(line));
      }
    }
  }

  #dispatch(msg) {
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
    else entry.resolve(msg.result);
  }

  request(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      if (this.contentLength) {
        const len = Buffer.byteLength(payload, 'utf8');
        this.child.stdin.write(`Content-Length: ${len}\r\n\r\n${payload}`);
      } else {
        this.child.stdin.write(`${payload}\n`);
      }
    });
  }

  async callToolRaw(name, args = {}, timeoutMs = 15000) {
    return await this.request('tools/call', { name, arguments: args }, timeoutMs);
  }

  async callToolJson(name, args = {}, timeoutMs = 15000) {
    const res = await this.callToolRaw(name, args, timeoutMs);
    assert.equal(res.isError, false, `Tool ${name} returned error: ${res.content?.[0]?.text}`);
    return JSON.parse(res.content[0].text);
  }

  async callToolText(name, args = {}) {
    const res = await this.callToolRaw(name, args);
    return { text: res.content?.[0]?.text || '', isError: Boolean(res.isError) };
  }

  close() {
    try { this.child.stdin.end(); } catch {}
    try { this.child.kill(); } catch {}
  }
}

test('process-tool passes verify.handshake, manifest resolution, and retires job-monitor', async () => {
  const manifests = M.loadManifests(ROOT);
  assert.ok(manifests.mcp.retired.includes('job-monitor'), 'job-monitor must be in retired list');
  const server = manifests.mcp.servers.find((s) => s.id === 'process-tool');
  assert.ok(server, 'process-tool must exist in manifest/mcp.json');
  assert.equal(server.default, true);

  const spec = M.buildServerSpec(server, {
    bin: (n) => n,
    npmPath: () => '',
    cloakbrowser: '',
    memorixWrapper: '',
    processTool: SERVER_PATH
  });
  assert.equal(spec.command, 'node');
  assert.deepEqual(spec.args, [SERVER_PATH]);

  const hs = await V.handshake(spec, 8000);
  assert.equal(hs.status, 'PASS', `Handshake failed: ${hs.detail}`);
});

test('process-tool supports Content-Length framing and lists all 10 proc_* tools', async () => {
  const tmpDir = makeCaseDir('cl');
  const client = new McpClient(tmpDir, { contentLength: true });
  try {
    const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal(init.serverInfo.name, 'process-tool');
    const listed = await client.request('tools/list');
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'proc_checks',
      'proc_code',
      'proc_list',
      'proc_outline',
      'proc_run',
      'proc_search',
      'proc_slice',
      'proc_status',
      'proc_stop',
      'proc_wait'
    ]);
  } finally {
    client.close();
  }
});

test('proc_run and proc_checks block hard-delete commands (Soft Delete Only)', async () => {
  const tmpDir = makeCaseDir('soft-delete');
  const client = new McpClient(tmpDir);
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const badCmds = [
      'rm -rf ./temp',
      'Remove-Item -Force foo.txt',
      'echo ok && del /f bar.txt',
      'if [ -d dist ]; then rm -rf dist; fi',
      'find . -name "*.tmp" -exec rm -f {} +',
      'cd "C:\\work\\" && rm -rf dist',
      'CI=1 rm -rf coverage',
      'timeout 30 rm -rf build',
      'sudo -E rm -rf dist',
      'env -i rm -rf dist',
      'sudo -- rm -rf dist',
      'timeout --signal=KILL 30 -- rm -rf build'
    ];
    for (const cmd of badCmds) {
      const res = await client.callToolRaw('proc_run', { command: cmd, checkIntervalSec: 2 });
      assert.equal(res.isError, true, `proc_run should block: ${cmd}`);
      assert.match(res.content[0].text, /xoa cung/i);
    }
    const chk = await client.callToolText('proc_checks', { commands: ['echo safe', 'rm -rf ./nope'] });
    assert.equal(chk.isError, true);
    assert.match(chk.text, /xoa cung/i);
  } finally {
    client.close();
  }
});

test('proc_run Yield-on-Tick never kills running process; proc_wait and proc_stop work', async () => {
  const tmpDir = makeCaseDir('yield');
  const client = new McpClient(tmpDir);
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const run = await client.callToolJson('proc_run', {
      command: `node -e "console.log('tick1'); setTimeout(() => { console.log('tick2'); }, 1800);"`,
      checkIntervalSec: 1
    });
    assert.equal(run.status, 'running');
    assert.ok(run.jobId);
    assert.match(run.nextAction, /proc_wait/);

    const listed = await client.callToolJson('proc_list', { onlyRunning: true });
    assert.ok(listed.jobs.some((j) => j.jobId === run.jobId));

    // 30s budget + 45s RPC timeout: child spawn can take several seconds under parallel full-suite load
    const waited = await client.callToolJson('proc_wait', { jobId: run.jobId, checkIntervalSec: 30 }, 45000);
    assert.equal(waited.status, 'completed');
    assert.equal(waited.exitCode, 0);
    assert.match(waited.tail, /tick2/);

    // Spawn a longer finite job and stop it explicitly with guaranteed finally cleanup
    let longJobId = '';
    try {
      const longJob = await client.callToolJson('proc_run', {
        command: `node -e "setTimeout(() => {}, 30000)"`,
        checkIntervalSec: 1
      });
      longJobId = longJob.jobId;
      assert.equal(longJob.status, 'running');
      const stopped = await client.callToolJson('proc_stop', { jobId: longJobId });
      assert.equal(stopped.stopped, true);
      assert.equal(stopped.status, 'stopped');
      longJobId = '';
    } finally {
      if (longJobId) {
        await client.callToolRaw('proc_stop', { jobId: longJobId }).catch(() => {});
      }
    }
  } finally {
    client.close();
  }
});

test('proc_checks runs concurrent commands with compact PASS and Head-Tail FAIL', async () => {
  const tmpDir = makeCaseDir('checks');
  const client = new McpClient(tmpDir);
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const res = await client.callToolText('proc_checks', {
      cwd: tmpDir,
      commands: [
        { name: 'ok-1', command: `node -e "console.log('12 passed')"` },
        { name: 'fail-1', command: `node -e "console.log('FIRST_' + 'ERR'); for (let i=0;i<200;i++) console.log('noise-' + i); console.error('LAST_' + 'ERR'); process.exit(2);"` }
      ],
      maxChars: 1200
    });
    assert.equal(res.isError, true);
    assert.match(res.text, /1\/2 passed \(1 failed\)/);
    assert.match(res.text, /\[PASS\] ok-1.*12 passed/);
    assert.match(res.text, /\[FAIL\] fail-1 \(exit [12]/);
    assert.match(res.text, /FIRST_ERR/);
    assert.match(res.text, /LAST_ERR/);
    assert.match(res.text, /truncated \d+ bytes/);
    assert.doesNotMatch(res.text, /noise-100\b/);
    assert.ok(Buffer.byteLength(res.text, 'utf8') <= 1300);
  } finally {
    client.close();
  }
});

test('proc_search runs mixed text/regex/glob/git queries and blocks mutating git flags', async () => {
  const tmpDir = makeCaseDir('search');
  fs.writeFileSync(path.join(tmpDir, 'alpha.ts'), 'export function helloWorld() {\n  return 42;\n}\n');
  fs.writeFileSync(path.join(tmpDir, 'beta.py'), 'def compute_value(x):\n    return x * 2\n');

  const client = new McpClient(tmpDir);
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const res = await client.callToolText('proc_search', {
      cwd: tmpDir,
      queries: [
        { type: 'text', pattern: 'helloWorld' },
        { type: 'text', pattern: 'helloWorld', path: 'alpha.ts' },
        { type: 'text', pattern: 'x', path: '../outside' },
        { type: 'regex', pattern: 'def\\s+compute_\\w+' },
        { type: 'glob', pattern: '{*.ts,*.py}' },
        { type: 'git', pattern: 'push origin main' },
        { type: 'git', pattern: 'status -c core.pager=evil' },
        { type: 'git', pattern: 'branch new-branch' },
        { type: 'git', pattern: 'branch -df foo' },
        { type: 'git', pattern: 'branch --contains --unset-upstream' },
        { type: 'git', pattern: 'tag v1.0.0' },
        { type: 'git', pattern: 'remote -v add origin https://example.com/a.git' }
      ]
    });
    assert.equal(res.isError, false);
    const sections = new Map(
      res.text.split(/\n\n(?=\[Q\d+ )/).map((blk) => [blk.match(/^\[(Q\d+)\b/)?.[1] || '', blk])
    );
    assert.match(sections.get('Q1') || '', /alpha\.ts/);
    const q2Body = (sections.get('Q2') || '').split('\n').slice(1).join('\n');
    assert.match(q2Body, /export function helloWorld/);
    assert.doesNotMatch(q2Body, /\[error\]|\(no matches\)/);
    assert.match(sections.get('Q3') || '', /path escapes cwd/i);
    assert.match(sections.get('Q4') || '', /compute_value/);
    assert.doesNotMatch(sections.get('Q4') || '', /\[error\]/);
    assert.match(sections.get('Q5') || '', /alpha\.ts/);
    assert.match(sections.get('Q5') || '', /beta\.py/);
    assert.doesNotMatch(sections.get('Q5') || '', /\[error\]/);
    assert.match(sections.get('Q6') || '', /Disallowed git subcommand 'push'/);
    assert.match(sections.get('Q7') || '', /Forbidden git flag/);
    assert.match(sections.get('Q8') || '', /Positional git branch argument blocked/);
    assert.match(sections.get('Q9') || '', /Disallowed git branch flag.*-df/);
    assert.match(sections.get('Q10') || '', /Disallowed git branch flag.*--unset-upstream/);
    assert.match(sections.get('Q11') || '', /Positional git tag argument blocked/);
    assert.match(sections.get('Q12') || '', /Mutating git remote subcommand blocked/);
  } finally {
    client.close();
  }
});

test('proc_outline extracts symbols across TS, Python, and Markdown and blocks cwd escape', async () => {
  const tmpDir = makeCaseDir('outline');
  fs.writeFileSync(
    path.join(tmpDir, 'sample.ts'),
    [
      'export interface Foo {',
      '  a: number;',
      '}',
      '',
      'export async function runTask(',
      '  opts: { retry?: boolean } = {}',
      ') {',
      '  const braceStr = "{"; // {',
      '  const braceRe = /[^{]+\\{/;',
      '  const x = opts.retry && braceStr && braceRe ? 1 : 0;',
      '  return x;',
      '}',
      '',
      'test("a very long test title exceeding sixty characters to ensure outline never drops long test names", () => {',
      '  return 1;',
      '}',
      ');',
      ''
    ].join('\n')
  );
  fs.writeFileSync(
    path.join(tmpDir, 'sample.py'),
    [
      'class Worker:',
      '    def execute(',
      '        self,',
      '        items: list[str],',
      '    ) -> bool:',
      '        return bool(items)',
      '',
      'class CustomErr(Exception): pass',
      'def after_err():',
      '    return 1',
      ''
    ].join('\n')
  );
  fs.writeFileSync(
    path.join(tmpDir, 'sample.rs'),
    "pub fn parse<'a>(s: &'a str) -> &'a str {\n    s\n}\n"
  );
  fs.writeFileSync(
    path.join(tmpDir, 'sample.tsx'),
    'export function View() {\n  return (<span>Hello</span>);\n}\nexport function Next() {\n  return 1;\n}\n'
  );
  fs.writeFileSync(
    path.join(tmpDir, 'sample.ps1'),
    "function Trim-Path($p) {\n  return $p.TrimEnd([char[]]@('\\', '/'))\n}\nfunction Next-Fn() {\n  return 1\n}\n"
  );
  fs.writeFileSync(path.join(tmpDir, 'README.md'), '# Title\n\n## Section A\nHello\n');

  const client = new McpClient(tmpDir);
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const res = await client.callToolText('proc_outline', {
      cwd: tmpDir,
      paths: ['sample.ts', 'sample.py', 'sample.rs', 'sample.tsx', 'sample.ps1', 'README.md', '../outside.txt']
    });
    assert.equal(res.isError, false);
    assert.match(res.text, /interface Foo/);
    assert.match(res.text, /L5-12: fn runTask/);
    assert.match(res.text, /L14-17: test "a very long test title/);
    assert.match(res.text, /L1-6: class Worker/);
    assert.match(res.text, /L2-6: def execute/);
    assert.match(res.text, /L8: class CustomErr/);
    assert.match(res.text, /L9-10: def after_err/);
    assert.match(res.text, /L1-3: fn parse/);
    assert.match(res.text, /L1-3: fn View/);
    assert.match(res.text, /L4-6: fn Next/);
    assert.match(res.text, /L1-3: fn Trim-Path/);
    assert.match(res.text, /L4-6: fn Next-Fn/);
    assert.match(res.text, /# Title/);
    assert.match(res.text, /## Section A/);
    assert.match(res.text, /Path escapes cwd/);
  } finally {
    client.close();
  }
});

test('review-gate-accel allows only proc_search, proc_outline, and proc_slice in readonly mode (fail-closed)', () => {
  assert.equal(isReadOnlyMcpTool('mcp_process-tool_proc_search', {}), true);
  assert.equal(isReadOnlyMcpTool('mcp_process-tool_proc_outline', {}), true);
  assert.equal(isReadOnlyMcpTool('mcp_process-tool_proc_slice', {}), true);
  assert.equal(isReadOnlyMcpTool('mcp_process-tool_proc_run', {}), false);
  assert.equal(isReadOnlyMcpTool('mcp_process-tool_proc_checks', {}), false);
  assert.equal(isReadOnlyMcpTool('mcp_process-tool_proc_stop', {}), false);
  assert.equal(isReadOnlyMcpTool('mcp_process-tool_proc_list', {}), false);
  assert.equal(isReadOnlyMcpTool('mcp_process-tool_proc_status', {}), false);
  assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'process-tool', ToolName: 'proc_search' }), true);
  assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'process-tool', ToolName: 'proc_slice' }), true);
  assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'process-tool', ToolName: 'proc_checks' }), false);
  assert.equal(isReadOnlyMcpTool('call_mcp_tool', { ServerName: 'process-tool', ToolName: 'proc_list' }), false);
  // Parity check: OMP review-gate.ts maintains its own copy of READONLY_MCP_EXACT_TOOLS_BY_SERVER
  const ompGateSrc = fs.readFileSync(path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate.ts'), 'utf8');
  assert.match(ompGateSrc, /'process-tool':\s*new Set\(\['proc_search',\s*'proc_outline',\s*'proc_slice'\]\)/);
  assert.deepEqual(
    tokenizeSimpleArgs('git -C "C:\\Program Files\\repo" status'),
    ['git', '-C', 'C:\\Program Files\\repo', 'status']
  );
});

test('proc_search Node.js fallback handles text, single-file, regex/glob, and outputModes', async () => {
  const tmpDir = makeCaseDir('search-fallback');
  fs.writeFileSync(path.join(tmpDir, 'alpha.ts'), 'export function helloWorld() {\r\n  return 42;\r\n}\r\n');
  fs.writeFileSync(path.join(tmpDir, 'beta.py'), 'x = 1\r\ndef compute_value(x):\r\n    return x * 2\r\n');

  const fb = await handleProcSearch({
    cwd: tmpDir,
    queries: [
      { type: 'text', pattern: 'helloWorld', outputMode: 'files_with_matches' },
      { type: 'text', pattern: 'helloWorld', path: 'alpha.ts' },
      { type: 'regex', pattern: '^def\\s+compute_\\w+', glob: '*.py', outputMode: 'count' }
    ]
  }, { forceNodeFallback: true });
  assert.equal(fb.isError, false);
  const fbSections = new Map(
    fb.text.split(/\n\n(?=\[Q\d+ )/).map((blk) => [blk.match(/^\[(Q\d+)\b/)?.[1] || '', blk])
  );
  assert.match((fbSections.get('Q1') || '').split('\n').slice(1).join('\n'), /alpha\.ts/);
  assert.match((fbSections.get('Q2') || '').split('\n').slice(1).join('\n'), /export function helloWorld/);
  assert.match((fbSections.get('Q3') || '').split('\n').slice(1).join('\n'), /beta\.py:1/);
});

test('proc_search fuzzy query ranks basename matches, supports multi-token, subsequence, and glob filter', async () => {
  const tmpDir = makeCaseDir('fuzzy');
  fs.mkdirSync(path.join(tmpDir, 'src', 'tools'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'src', 'mcp-server.mjs'), '// server\n');
  fs.writeFileSync(path.join(tmpDir, 'src', 'tools', 'read-slices.mjs'), '// slices\n');
  fs.writeFileSync(path.join(tmpDir, 'docs', 'mcp-notes.md'), '# notes\n');

  const baseScore = scoreFuzzyPath('mcp-server', 'docs/mcp-server.mjs');
  const dirScore = scoreFuzzyPath('mcp-server', 'mcp-server/notes.md');
  assert.ok(baseScore > 0 && dirScore > 0, 'both paths must match mcp-server');
  assert.ok(baseScore > dirScore, 'basename match must rank above directory-only match');
  const longFilename = `src/${'a'.repeat(150)}-spec.ts`;
  assert.ok(scoreFuzzyPath('spec', longFilename) > 0, 'long filename basename match must stay positive');
  assert.ok(scoreFuzzyPath('tools\\read-slices', 'src/tools/read-slices.mjs') > 0, 'Windows backslash pattern must normalize');
  assert.equal(scoreFuzzyPath('nonexistent-xyz', 'src/mcp-server.mjs'), -1);

  const client = new McpClient(tmpDir);
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const res = await client.callToolText('proc_search', {
      cwd: tmpDir,
      queries: [
        { type: 'fuzzy', pattern: 'mcp server' },
        { type: 'fuzzy', pattern: 'rdsl' },
        { type: 'fuzzy', pattern: 'mcp', glob: '*.md' }
      ]
    });
    assert.equal(res.isError, false);
    const sections = new Map(
      res.text.split(/\n\n(?=\[Q\d+ )/).map((blk) => [blk.match(/^\[(Q\d+)\b/)?.[1] || '', blk])
    );
    assert.match(sections.get('Q1') || '', /src\/mcp-server\.mjs/);
    assert.match(sections.get('Q2') || '', /src\/tools\/read-slices\.mjs/);
    const q3Body = (sections.get('Q3') || '').split('\n').slice(1).join('\n');
    assert.match(q3Body, /docs\/mcp-notes\.md/);
    assert.doesNotMatch(q3Body, /mcp-server\.mjs/);
  } finally {
    client.close();
  }
});

test('proc_slice reads batched line ranges, blocks cwd escape/binary, and enforces maxChars budget', async () => {
  const tmpDir = makeCaseDir('slice');
  const linesA = Array.from({ length: 30 }, (_, i) => `alpha-line-${i + 1}`).join('\n') + '\n';
  const linesB = Array.from({ length: 250 }, (_, i) => `beta-line-${i + 1}`).join('\n') + '\n';
  fs.writeFileSync(path.join(tmpDir, 'a.txt'), linesA);
  fs.writeFileSync(path.join(tmpDir, 'b.txt'), linesB);
  fs.writeFileSync(path.join(tmpDir, 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

  const client = new McpClient(tmpDir);
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const res = await client.callToolText('proc_slice', {
      cwd: tmpDir,
      slices: [
        { path: 'a.txt', startLine: 2, endLine: 4 },
        { path: 'a.txt', startLine: 28, endLine: 30 },
        { path: 'a.txt', startLine: 10, endLine: 5 },
        { path: 'a.txt', startLine: 1, endLine: 'abc' },
        { path: 'a.txt', startLine: 99 },
        { path: 'bin.dat', startLine: 1, endLine: 5 },
        { path: '../outside.txt', startLine: 1, endLine: 5 }
      ]
    });
    assert.equal(res.isError, false);
    assert.match(res.text, /=== a\.txt:L2-4 \(of 31\) ===/);
    assert.match(res.text, /2 \| alpha-line-2/);
    assert.match(res.text, /4 \| alpha-line-4/);
    assert.match(res.text, /28 \| alpha-line-28/);
    assert.match(res.text, /invalid endLine \(5\) for startLine 10/);
    assert.match(res.text, /invalid endLine \(abc\) for startLine 1/);
    assert.match(res.text, /startLine 99 exceeds file length/);
    assert.match(res.text, /Binary file skipped/);
    assert.match(res.text, /Path escapes cwd/);

    // Verify 200-line per-slice cap & maxChars truncation + spill
    const big = await client.callToolText('proc_slice', {
      cwd: tmpDir,
      slices: [{ path: 'b.txt', startLine: 1, endLine: 250 }],
      maxChars: 900
    });
    assert.equal(big.isError, false);
    assert.match(big.text, /capped to 200 lines/);
    assert.match(big.text, /truncated \d+ bytes/);
    assert.ok(Buffer.byteLength(big.text, 'utf8') <= 1000);
  } finally {
    client.close();
  }
});

test('proc_code runs read-only JS/TS helpers in one program and caps output', async () => {
  const tmpDir = makeCaseDir('code-mode');
  fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'alpha needle\nbeta\n');
  fs.writeFileSync(path.join(tmpDir, 'b.txt'), 'gamma needle\n');
  const client = new McpClient(tmpDir);
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const js = await client.callToolText('proc_code', {
      cwd: tmpDir,
      code: 'const r = await tools.search({ queries: [{ type: "text", pattern: "needle", outputMode: "files_with_matches" }] }); const s = await tools.read({ path: "a.txt", startLine: 1, endLine: 1 }); console.log(r); console.log(s); return { ok: true };'
    });
    assert.equal(js.isError, false, js.text);
    assert.match(js.text, /a\.txt/);
    assert.match(js.text, /b\.txt/);
    assert.match(js.text, /1 \| alpha needle/);
    assert.match(js.text, /"ok":true/);

    const ts = await client.callToolText('proc_code', {
      cwd: tmpDir,
      language: 'ts',
      code: 'const n: number = 2; const out = await tools.read({ path: "b.txt", startLine: 1, endLine: 1 }); console.log(out); return { doubled: n * 2 };'
    });
    assert.equal(ts.isError, false, ts.text);
    assert.match(ts.text, /gamma needle/);
    assert.match(ts.text, /"doubled":4/);

    const consoleFns = await client.callToolText('proc_code', {
      cwd: tmpDir,
      code: 'console.dir({ a: 1 }); console.table([{ b: 2 }]); console.time("t"); console.timeEnd("t"); console.count("c"); console.assert(true, "ok"); return "CONSOLE_OK";'
    });
    assert.equal(consoleFns.isError, false, consoleFns.text);
    assert.match(consoleFns.text, /CONSOLE_OK/);
    assert.match(consoleFns.text, /a: 1/);

    const capped = await client.callToolText('proc_code', {
      cwd: tmpDir,
      maxChars: 900,
      code: 'for (let i = 0; i < 3000; i += 1) console.log("x".repeat(40)); return "END_MARKER";'
    });
    assert.equal(capped.isError, false, capped.text);
    assert.match(capped.text, /truncated \d+ bytes/);
    assert.match(capped.text, /END_MARKER/);
    assert.ok(Buffer.byteLength(capped.text, 'utf8') <= 1200);
  } finally {
    client.close();
  }
});

test('proc_code blocks fs writes/reads and respects cwd containment and timeout', async () => {
  const tmpDir = makeCaseDir('code-mode-guards');
  fs.writeFileSync(path.join(tmpDir, 'inside.txt'), 'INSIDE_DATA\n');
  const outside = path.join(tmpDir, '..', 'proc-code-outside.txt');
  fs.writeFileSync(outside, 'OUTSIDE_DATA\n');
  const client = new McpClient(tmpDir);
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const writeAttempt = await client.callToolText('proc_code', {
      cwd: tmpDir,
      code: 'try { const fs = await import("node:fs"); fs.writeFileSync("pwn.txt", "x"); return "WROTE"; } catch (e) { return "blocked:" + (e.code || e.message); }'
    });
    assert.equal(writeAttempt.isError, false, writeAttempt.text);
    assert.match(writeAttempt.text, /blocked:ERR_ACCESS_DENIED/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'pwn.txt')), false);

    const directRead = await client.callToolText('proc_code', {
      cwd: tmpDir,
      code: 'try { const fs = await import("node:fs"); return fs.readFileSync("inside.txt", "utf8"); } catch (e) { return "blocked:" + (e.code || e.message); }'
    });
    assert.match(directRead.text, /blocked:ERR_ACCESS_DENIED/);
    assert.doesNotMatch(directRead.text, /INSIDE_DATA/);

    const escape = await client.callToolText('proc_code', {
      cwd: tmpDir,
      code: 'const r = await tools.read({ path: "../proc-code-outside.txt", startLine: 1, endLine: 1 }); return r;'
    });
    assert.equal(escape.isError, false, escape.text);
    assert.match(escape.text, /Path escapes cwd/);
    assert.doesNotMatch(escape.text, /OUTSIDE_DATA/);

    const slow = await client.callToolText('proc_code', {
      cwd: tmpDir,
      timeoutSec: 1,
      code: 'await new Promise((r) => setTimeout(r, 5000)); return "late";'
    });
    assert.equal(slow.isError, true);
    assert.match(slow.text, /timed out after 1s/);

    const noResult = await client.callToolText('proc_code', {
      cwd: tmpDir,
      code: 'process.exit(0);'
    });
    assert.equal(noResult.isError, true);
    assert.match(noResult.text, /proc_code runner exited without result/);

    const thrown = await client.callToolText('proc_code', {
      cwd: tmpDir,
      maxChars: 900,
      code: 'throw new Error("y".repeat(20000));'
    });
    assert.equal(thrown.isError, true);
    assert.match(thrown.text, /^Error:/);
    assert.match(thrown.text, /truncated \d+ bytes/);
    assert.ok(Buffer.byteLength(thrown.text, 'utf8') <= 1200);
  } finally {
    client.close();
    if (fs.existsSync(outside)) U.trash(outside);
  }
});

test('Direct CLI mode (--cli) supports search, outline, slice, check, and --stdin', () => {
  const tmpDir = makeCaseDir('cli');
  fs.writeFileSync(path.join(tmpDir, 'demo.js'), 'export function greet() {\n  return "hi";\n}\n');
  const env = { ...process.env, PROCESS_TOOL_DIR: tmpDir };

  const runCli = (args, input) => spawnSync(process.execPath, [SERVER_PATH, '--cli', ...args], {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    ...(input !== undefined ? { input } : {})
  });

  const fuzzyRes = runCli(['search', '--cwd', tmpDir, '--type', 'fuzzy', '--pattern', 'demo']);
  assert.equal(fuzzyRes.status, 0, fuzzyRes.stderr);
  assert.match(fuzzyRes.stdout, /demo\.js/);

  const outlineRes = runCli(['outline', '--cwd', tmpDir, 'demo.js']);
  assert.equal(outlineRes.status, 0, outlineRes.stderr);
  assert.match(outlineRes.stdout, /L1-3: fn greet/);

  const sliceRes = runCli(['slice', '--cwd', tmpDir, 'demo.js:1-2']);
  assert.equal(sliceRes.status, 0, sliceRes.stderr);
  assert.match(sliceRes.stdout, /1 \| export function greet/);
  assert.match(sliceRes.stdout, /2 \|   return "hi";/);

  const checkOk = runCli(['check', '--cwd', tmpDir, 'node -e "console.log(\'3 passed\')"']);
  assert.equal(checkOk.status, 0, checkOk.stderr);
  assert.match(checkOk.stdout, /\[PASS\].*3 passed/);

  const checkFull = runCli(['check', '--cwd', tmpDir, '--output-mode', 'full', 'node -e "console.log(\'FULL_ONLY_LINE\'); console.log(\'3 passed\')"']);
  assert.equal(checkFull.status, 0, checkFull.stderr);
  assert.match(checkFull.stdout, /FULL_ONLY_LINE/);

  const checkBad = runCli(['check', '--cwd', tmpDir, 'rm -rf ./nope']);
  assert.equal(checkBad.status, 1);
  assert.match(checkBad.stdout + checkBad.stderr, /xoa cung/i);

  const stdinRes = runCli(['search', '--stdin'], JSON.stringify({
    cwd: tmpDir,
    queries: [{ type: 'text', pattern: 'greet' }]
  }));
  assert.equal(stdinRes.status, 0, stdinRes.stderr);
  assert.match(stdinRes.stdout, /demo\.js/);

  // Literal JSON search pattern (with and without --) must not be swallowed as tool JSON args
  fs.writeFileSync(path.join(tmpDir, 'json-lit.js'), 'const obj = {};\n');
  const litWithDash = runCli(['search', '--cwd', tmpDir, '--', '{}']);
  assert.equal(litWithDash.status, 0, litWithDash.stderr);
  assert.match(litWithDash.stdout, /json-lit\.js/);
  const litNoDash = runCli(['search', '--cwd', tmpDir, '{}']);
  assert.equal(litNoDash.status, 0, litNoDash.stderr);
  assert.match(litNoDash.stdout, /json-lit\.js/);

  // Positional brace-glob must NOT be mistakenly parsed as JSON
  const braceGlobRes = runCli(['search', '--cwd', tmpDir, '--type', 'glob', '{*.js,*.ts}']);
  assert.equal(braceGlobRes.status, 0, braceGlobRes.stderr);
  assert.match(braceGlobRes.stdout, /demo\.js/);

  // Valid --json object works; non-object JSON or missing flag value fails with exit 2
  const jsonFlagRes = runCli(['search', '--json', JSON.stringify({ cwd: tmpDir, queries: [{ type: 'text', pattern: 'greet' }] })]);
  assert.equal(jsonFlagRes.status, 0, jsonFlagRes.stderr);
  assert.match(jsonFlagRes.stdout, /demo\.js/);

  const nonObjJson = runCli(['search', '--json', '[]']);
  assert.equal(nonObjJson.status, 2);
  assert.match(nonObjJson.stderr, /plain object/i);

  const missingVal = runCli(['search', '--cwd', tmpDir, '--pattern']);
  assert.equal(missingVal.status, 2);
  assert.match(missingVal.stderr, /Missing value for --pattern/i);

  const unknownRes = runCli(['does-not-exist']);
  assert.equal(unknownRes.status, 2);

  const codeJsonRes = runCli(['code', '--json', JSON.stringify({ cwd: tmpDir, code: 'return { cli: true };' })]);
  assert.equal(codeJsonRes.status, 0, codeJsonRes.stderr);
  assert.match(codeJsonRes.stdout, /"cli":true/);

  const codePosRes = runCli(['code', JSON.stringify({ cwd: tmpDir, code: 'return 42;' })]);
  assert.equal(codePosRes.status, 0, codePosRes.stderr);
  assert.match(codePosRes.stdout, /42/);

  const codeMissingRes = runCli(['code']);
  assert.equal(codeMissingRes.status, 2);
  assert.match(codeMissingRes.stderr, /Missing proc_code JSON payload/i);
});
