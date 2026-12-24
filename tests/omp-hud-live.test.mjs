import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as U from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HUD = path.join(ROOT, 'templates', 'hooks', 'omp', 'hud-activity.ts');
const RUNNER = path.join(ROOT, 'templates', 'hooks', 'omp', 'review-gate-run.mjs');

const stripAnsi = (str) => String(str).replace(/\x1b\[[0-9;]*m/g, '');

test('omp hud: ticks via ctx timer and scopes live RG to current session', async () => {
	const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-hud-test-'));
	const oldEnv = {
		LOCALAPPDATA: process.env.LOCALAPPDATA,
		TEMP: process.env.TEMP,
		TMP: process.env.TMP,
		TMPDIR: process.env.TMPDIR,
		PI_SESSION_ID: process.env.PI_SESSION_ID,
		REVIEW_GATE_PACKET_DIR: process.env.REVIEW_GATE_PACKET_DIR,
	};
	process.env.LOCALAPPDATA = tmpBase;
	process.env.TEMP = path.join(tmpBase, 'tmp');
	process.env.TMP = process.env.TEMP;
	process.env.TMPDIR = process.env.TEMP;
	process.env.PI_SESSION_ID = 'sess-mine';
	// Packet-dir override is honored on every platform (win32/linux/macos liveDirs branches).
	process.env.REVIEW_GATE_PACKET_DIR = path.join(tmpBase, 'omp-review-gate', 'packets');
	const liveDir = path.join(tmpBase, 'omp-review-gate', 'live');
	fs.mkdirSync(liveDir, { recursive: true });
	fs.mkdirSync(path.dirname(process.env.REVIEW_GATE_PACKET_DIR), { recursive: true });
	const liveFile = path.join(liveDir, `live-${process.pid}.json`);
	const workspace = path.join(tmpBase, 'ws');
	fs.mkdirSync(workspace, { recursive: true });

	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const writeLive = (patch = {}) => fs.writeFileSync(liveFile, JSON.stringify({
		pid: process.pid,
		startedAt: Date.now() - 5000,
		updatedAt: Date.now(),
		cwd: workspace,
		sessionId: 'sess-mine',
		model: 'custom/claude-opus-5:high',
		backend: 'acp',
		status: 'running',
		reads: 7,
		lastActivity: 'grep: foo.ts',
		...patch,
	}));

	try {
		const mod = await import(pathToFileURL(HUD).href);
		const handlers = {};
		mod.default({ on: (name, handler) => { handlers[name] = handler; } });
		let widget = null;
		let renders = 0;
		let cleared = 0;
		const tui = { requestRender: () => { renders++; } };
		handlers.session_start({}, {
			cwd: workspace,
			sessionManager: { getSessionId: () => 'sess-mine' },
			setInterval: (fn, ms) => setInterval(fn, ms),
			clearTimer: (handle) => { cleared++; clearInterval(handle); },
			ui: { setWidget: (_id, factory) => { widget = factory(tui); } },
		});
		assert.ok(widget && typeof widget.render === 'function', 'rows object registered');
		const raw = () => widget.render().join('\n');
		const view = () => stripAnsi(raw());

		writeLive({ sessionId: 'other-session', reads: 99 });
		assert.doesNotMatch(view(), /reads:99|●/, 'other session live run hidden');

		await sleep(850);
		writeLive({ sessionId: '', reads: 98 });
		assert.doesNotMatch(view(), /reads:98/, 'legacy live run without sessionId hidden');

		await sleep(850);
		writeLive({ status: 'done', reads: 97 });
		assert.doesNotMatch(view(), /reads:97/, 'finished run hidden');

		await sleep(850);
		writeLive({ reads: 7, lastActivity: 'evil\x1b[31mX' });
		assert.match(view(), /●.*reads:7/, 'own live run shown');
		assert.ok(!raw().includes('evil\x1b'), 'control chars stripped from model text');

		renders = 0;
		await sleep(1300);
		assert.ok(renders > 0, `ticker refreshed without events (renders=${renders})`);

		handlers.session_shutdown();
		assert.equal(cleared, 1, 'ctx.clearTimer called on shutdown');
		const after = renders;
		await sleep(1200);
		assert.equal(renders, after, 'ticker stopped on session shutdown');
	} finally {
		for (const [key, value] of Object.entries(oldEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		U.trash(tmpBase);
	}
});

test('omp review-gate runner: stamps PI_SESSION_ID while running and retires live file on exit', () => {
	const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-rg-live-test-'));
	const repo = path.join(tmpBase, 'repo');
	fs.mkdirSync(repo, { recursive: true });
	fs.writeFileSync(path.join(repo, 'a.js'), 'export const x = 1;\n');
	execFileSync('git', ['init', '-q'], { cwd: repo });
	execFileSync('git', ['add', 'a.js'], { cwd: repo });
	execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-qm', 'init'], { cwd: repo });
	fs.writeFileSync(path.join(repo, 'a.js'), 'export const x = 2;\n');
	const cfgPath = path.join(tmpBase, 'review-gate.json');
	fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, models: ['omp:custom/claude-opus-5:high'], backends: ['cli'] }));
	const liveDir = path.join(tmpBase, 'omp-review-gate', 'live');
	const mockScript = path.join(tmpBase, 'mock-omp.mjs');
	fs.writeFileSync(mockScript, [
		'import fs from "node:fs";',
		'import path from "node:path";',
		'const dir = process.env.LIVE_STATE_DIR;',
		'let snap = null;',
		'try {',
		'  for (const f of fs.readdirSync(dir)) {',
		'    if (!f.startsWith("live-") || !f.endsWith(".json")) continue;',
		'    const rec = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));',
		'    if (rec.status === "running") { snap = { sessionId: rec.sessionId, status: rec.status, hasMessage: Boolean(rec.message) }; break; }',
		'  }',
		'} catch {}',
		'fs.writeFileSync(process.env.LIVE_SNAPSHOT, JSON.stringify(snap));',
		'try { fs.readFileSync(0, "utf8"); } catch {}',
		'console.log(JSON.stringify({ type: "session", id: "mock-backend-session" }));',
		'console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "OK — no issues" } }));',
		'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK — no issues" }] } }));',
		'console.log(JSON.stringify({ type: "agent_end", messages: [] }));',
	].join('\n'));
	const shim = path.join(tmpBase, process.platform === 'win32' ? 'mock-omp.cmd' : 'mock-omp.sh');
	if (process.platform === 'win32') {
		fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);
	} else {
		fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`);
		fs.chmodSync(shim, 0o755);
	}
	const snapshotPath = path.join(tmpBase, 'live-snapshot.json');
	const env = {
		...process.env,
		OMP_REVIEW_GATE_CONFIG: cfgPath,
		REVIEW_GATE_PACKET_DIR: path.join(tmpBase, 'omp-review-gate', 'packets'),
		REVIEW_GATE_COOLDOWN_FILE: path.join(tmpBase, 'cooldowns.json'),
		REVIEW_GATE_NO_CACHE: '1',
		REVIEW_GATE_OMP_BIN: shim,
		PI_SESSION_ID: 'sess-runner',
		LIVE_SNAPSHOT: snapshotPath,
		LIVE_STATE_DIR: liveDir,
		HOME: path.join(tmpBase, 'home'),
		USERPROFILE: path.join(tmpBase, 'home'),
		XDG_DATA_HOME: path.join(tmpBase, 'home', '.local', 'share'),
		XDG_CACHE_HOME: path.join(tmpBase, 'home', '.cache'),
		LOCALAPPDATA: tmpBase,
		TEMP: path.join(tmpBase, 'tmp'),
		TMP: path.join(tmpBase, 'tmp'),
		TMPDIR: path.join(tmpBase, 'tmp'),
	};
	delete env.REVIEW_GATE_SKIP;
	delete env.REVIEW_GATE_READONLY;
	delete env.REVIEW_GATE_CONFIG;
	try {
		const res = spawnSync(process.execPath, [RUNNER, '--run', '--cwd', repo, '--files', 'a.js'], {
			encoding: 'utf8',
			env,
			timeout: 30000,
		});
		assert.equal(res.status, 0, res.stderr);
		assert.equal(res.stdout.trim(), 'OK — no issues');
		const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
		assert.equal(snap?.sessionId, 'sess-runner', 'runner must stamp PI_SESSION_ID into the live record');
		assert.equal(snap?.status, 'running');
		assert.equal(snap?.hasMessage, true);
		const left = fs.existsSync(liveDir) ? fs.readdirSync(liveDir).filter((f) => f.startsWith('live-')) : [];
		assert.deepEqual(left, [], 'runner must retire its live file on exit');
	} finally {
		U.trash(tmpBase);
	}
});
