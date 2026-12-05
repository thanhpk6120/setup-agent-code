import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as M from '../core/lib/manifest.mjs';
import * as U from '../core/lib/util.mjs';
import * as V from '../core/lib/verify.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_PATH = path.join(ROOT, 'templates', 'hooks', 'job-monitor', 'mcp-server.mjs');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sac-jm-test-'));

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
    this.child = spawn(process.execPath, [SERVER_PATH], {
      env: { ...process.env, JOB_MONITOR_DIR: jobsDir },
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

  async callToolRaw(name, args = {}) {
    return await this.request('tools/call', { name, arguments: args });
  }

  async callTool(name, args = {}) {
    const res = await this.callToolRaw(name, args);
    assert.equal(res.isError, false, `Tool ${name} returned error: ${res.content?.[0]?.text}`);
    return JSON.parse(res.content[0].text);
  }

  close() {
    try { this.child.stdin.end(); } catch {}
    try { this.child.kill(); } catch {}
  }
}

test('job-monitor passes verify.handshake and manifest spec resolution', async () => {
  const manifests = M.loadManifests(ROOT);
  const server = manifests.mcp.servers.find((s) => s.id === 'job-monitor');
  assert.ok(server, 'job-monitor must exist in manifest/mcp.json');
  assert.equal(server.default, true);

  const spec = M.buildServerSpec(server, {
    bin: (n) => n,
    npmPath: () => '',
    cloakbrowser: '',
    memorixWrapper: '',
    jobMonitor: SERVER_PATH
  });
  assert.equal(spec.command, 'node');
  assert.deepEqual(spec.args, [SERVER_PATH]);

  const hs = await V.handshake(spec, 8000);
  assert.equal(hs.status, 'PASS', `Handshake failed: ${hs.detail}`);
});

test('job-monitor supports Content-Length framing and lists 5 tools', async () => {
  const tmpDir = makeCaseDir('cl');
  const client = new McpClient(tmpDir, { contentLength: true });
  try {
    const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal(init.serverInfo.name, 'job-monitor');
    const listed = await client.request('tools/list');
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['job_list', 'job_run', 'job_status', 'job_stop', 'job_wait']);
  } finally {
    client.close();
  }
});

test('job_run blocks hard-delete commands including control blocks and subshells (Soft Delete Only)', async () => {
  const tmpDir = makeCaseDir('soft-delete');
  const client = new McpClient(tmpDir);
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const badCmds = [
      'rm -rf ./temp',
      'Remove-Item -Force foo.txt',
      'echo ok && del /f bar.txt',
      'if [ -d dist ]; then rm -rf dist; fi',
      'for f in *.tmp; do rm "$f"; done',
      'if (Test-Path dist) { rm -r dist }',
      'find . -name "*.tmp" -exec rm -f {} +',
      'find . -name "*.tmp" | xargs rm -f',
      'bash -c "rm -rf dist"',
      'cmd /c del /f foo.txt',
      'cd dist & del /f foo.txt',
      '& rm -rf dist',
      'trash a & rm -rf b',
      'node -e "fs.promises.rm(\'tmp\', { recursive: true })"'
    ];
    for (const badCmd of badCmds) {
      const res = await client.callToolRaw('job_run', { command: badCmd, checkIntervalSec: 5 });
      assert.equal(res.isError, true, `Expected hard delete blocked for: ${badCmd}`);
      assert.match(res.content[0].text, /xoa cung/i);
    }

    // Quoted strings containing delete-like text must NOT trigger false positives
    const nodeCmd = process.platform === 'win32' ? `& "${process.execPath}"` : `"${process.execPath}"`;
    const safeRes = await client.callTool('job_run', {
      command: `${nodeCmd} -e "console.log('pattern: foo|rm -rf bar')"`,
      checkIntervalSec: 10
    });
    assert.equal(safeRes.status, 'completed');
    assert.match(safeRes.tail, /foo\|rm -rf bar/);
  } finally {
    client.close();
  }
});

test('job_run completes fast commands immediately with exitCode 0 and output tail', async () => {
  const tmpDir = makeCaseDir('fast');
  const client = new McpClient(tmpDir);
  const nodeCmd = process.platform === 'win32' ? `& "${process.execPath}"` : `"${process.execPath}"`;
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const res = await client.callTool('job_run', {
      command: `${nodeCmd} -e "console.log('hello-job-monitor')"`,
      checkIntervalSec: 10,
      tailLines: null
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.exitCode, 0);
    assert.match(res.tail, /hello-job-monitor/);

    // Calling job_stop on an already completed job must NOT overwrite status or signal a reused live PID
    const metaFile = path.join(tmpDir, `${res.jobId}.meta.json`);
    const savedMeta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    savedMeta.pid = process.pid; // simulate OS PID reuse by our own live test process
    fs.writeFileSync(metaFile, JSON.stringify(savedMeta, null, 2), 'utf8');

    const stopFinished = await client.callTool('job_stop', { jobId: res.jobId });
    assert.equal(stopFinished.stopped, false);
    assert.equal(stopFinished.status, 'completed');
  } finally {
    client.close();
  }
});

test('job_run works with shell="cmd" and quoted arguments on Windows', { skip: process.platform !== 'win32' }, async () => {
  const tmpDir = makeCaseDir('cmd-quotes');
  const client = new McpClient(tmpDir);
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const res = await client.callTool('job_run', {
      shell: 'cmd',
      command: `"${process.execPath}" -e "console.log('cmd-quote-ok')"`,
      checkIntervalSec: 10
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.exitCode, 0);
    assert.match(res.tail, /cmd-quote-ok/);
  } finally {
    client.close();
  }
});

test('job_run yields on tick WITHOUT killing process and job_wait finishes it cleanly', async () => {
  const tmpDir = makeCaseDir('yield');
  const client = new McpClient(tmpDir);
  const nodeCmd = process.platform === 'win32' ? `& "${process.execPath}"` : `"${process.execPath}"`;
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const runRes = await client.callTool('job_run', {
      command: `${nodeCmd} -e "console.log('step-1'); setTimeout(() => { console.log('step-2'); }, 1800);"`,
      checkIntervalSec: 1
    });
    assert.equal(runRes.status, 'running', 'must yield while still running instead of killing');
    assert.ok(runRes.jobId);
    assert.ok(runRes.nextAction.includes('NOT killed'));
    assert.match(runRes.nextAction, /checkIntervalSec:\s*45/);

    const waitRes = await client.callTool('job_wait', {
      jobId: runRes.jobId,
      checkIntervalSec: 6
    });
    assert.equal(waitRes.status, 'completed');
    assert.equal(waitRes.exitCode, 0);
    assert.match(waitRes.tail, /step-1/);
    assert.match(waitRes.tail, /step-2/);
  } finally {
    client.close();
  }
});

test('job_list ignores malformed meta filenames and job_stop terminates running jobs with status="stopped"', async () => {
  const tmpDir = makeCaseDir('stop');
  fs.writeFileSync(path.join(tmpDir, 'bad name!.meta.json'), '{}', 'utf8');
  const client = new McpClient(tmpDir);
  const nodeCmd = process.platform === 'win32' ? `& "${process.execPath}"` : `"${process.execPath}"`;
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const runRes = await client.callTool('job_run', {
      command: `${nodeCmd} -e "console.log('alive'); setTimeout(() => {}, 20000);"`,
      checkIntervalSec: 1
    });
    assert.equal(runRes.status, 'running');

    const listRes = await client.callTool('job_list', { onlyRunning: true });
    assert.ok(listRes.jobs.some((j) => j.jobId === runRes.jobId && j.status === 'running'));

    const stopRes = await client.callTool('job_stop', { jobId: runRes.jobId });
    assert.equal(stopRes.stopped, true);
    assert.equal(stopRes.status, 'stopped');

    const statusRes = await client.callTool('job_status', { jobId: runRes.jobId });
    assert.equal(statusRes.status, 'stopped');
  } finally {
    client.close();
  }
});
