import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as U from '../core/lib/util.mjs';
import {
  applyPatchSafely,
  autostartNodeExe,
  findGlobalModuleDir,
  findPackageInRoots,
  getEsmNodeModulesRoots,
  patchFastembedMemory,
  patchMemorixHybridSupport,
  resolvePostUpgradeFastembed
} from '../scripts/setup-memorix.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'memorix-setup-suite-'));
after(() => { U.trash(TMP_ROOT); });

test('memorix templates contain no real OpenRouter secrets and use resilient fastembed hybrid defaults', () => {
  const example = fs.readFileSync(path.join(ROOT, 'templates/memorix/config.toml.example'), 'utf8');
  assert.doesNotMatch(example, /sk-or-v1-[a-zA-Z0-9]{20,}/);
  assert.match(example, /<OPENROUTER_API_KEY>/);
  assert.match(example, /baidu\/ernie-5\.5-flash-preview:free/);
  assert.match(example, /provider\s*=\s*"fastembed"/);

  const ensureSrc = fs.readFileSync(path.join(ROOT, 'templates/memorix/ensure-serve-http.mjs'), 'utf8');
  assert.match(ensureSrc, /MEMORIX_ORAMA_HYDRATION_THRESHOLD/);
  assert.match(ensureSrc, /MEMORIX_FASTEMBED_CACHE_DIR/);

  const wrapperSrc = fs.readFileSync(path.join(ROOT, 'templates/hooks/memorix-mcp-wrapper.mjs'), 'utf8');
  assert.match(wrapperSrc, /MEMORIX_ORAMA_HYDRATION_THRESHOLD/);
  assert.match(wrapperSrc, /MEMORIX_FASTEMBED_CACHE_DIR/);
});

test('setup-memorix.mjs populates isolated home with --skip-install, escapes TOML safely, and preserves existing config.toml', () => {
  const fakeHome = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-setup-test-'));
  const trickyKey = 'sk-test-$&-\\"quote\\"-key';
  const res = spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'scripts/setup-memorix.mjs'),
      '--home', fakeHome,
      '--api-key', trickyKey,
      '--skip-install',
      '--no-autostart'
    ],
    { encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);

  assert.ok(fs.existsSync(path.join(fakeHome, 'mcp-servers/memorix/memorix-mcp-wrapper.mjs')));
  assert.ok(fs.existsSync(path.join(fakeHome, '.memorix/patch-memorix.mjs')));
  assert.ok(fs.existsSync(path.join(fakeHome, '.memorix/ensure-serve-http.mjs')));
  assert.ok(fs.existsSync(path.join(fakeHome, '.memorix/prune-snapshots.mjs')));

  const cfgPath = path.join(fakeHome, '.memorix/config.toml');
  assert.ok(fs.existsSync(cfgPath));
  const cfg1 = fs.readFileSync(cfgPath, 'utf8');
  // Must preserve $& literally (not regex backreference) and escape quotes/backslashes for TOML
  assert.match(cfg1, /api_key = "sk-test-\$&-\\\\\\"quote\\\\\\"-key"/);

  fs.writeFileSync(cfgPath, 'custom = true\n', 'utf8');
  const res2 = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts/setup-memorix.mjs'), '--home', fakeHome, '--skip-install', '--no-autostart'],
    { encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(res2.status, 0, res2.stderr || res2.stdout);
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), 'custom = true\n');
});

test('setup-memorix.mjs --dry-run exits 0 without creating files', () => {
  const fakeHome = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-setup-dry-'));
  const res = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts/setup-memorix.mjs'), '--home', fakeHome, '--skip-install', '--dry-run'],
    { encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(fs.existsSync(path.join(fakeHome, '.memorix/config.toml')), false);
});

test('setup-memorix.mjs --home --prune isolates DB to fakeHome, keeps active running lease, and respects [embedding] section comments', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const fakeHome = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-prune-test-'));
  const dataDir = path.join(fakeHome, '.memorix', 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'memorix.db');

  // Config with commented-out "off" and real provider = "api" must NOT prune pending vector-backfill jobs
  fs.writeFileSync(
    path.join(fakeHome, '.memorix', 'config.toml'),
    '[embedding]\n# provider = "off"\nprovider = "api"\n\n[other]\nprovider = "off"\n',
    'utf8'
  );

  const db = new DatabaseSync(dbPath);
  const now = Date.now();
  db.exec(`
    CREATE TABLE observations (id INTEGER PRIMARY KEY);
    CREATE TABLE code_state_snapshots (id TEXT PRIMARY KEY, projectId TEXT, indexedAt TEXT, previousSnapshotId TEXT);
    CREATE TABLE code_state_snapshot_files (snapshotId TEXT, path TEXT);
    CREATE TABLE code_files (id TEXT PRIMARY KEY, path TEXT, snapshotId TEXT);
    CREATE TABLE code_symbols (id TEXT PRIMARY KEY, fileId TEXT, snapshotId TEXT);
    CREATE TABLE code_edges (id TEXT PRIMARY KEY, fromFileId TEXT, toFileId TEXT, snapshotId TEXT);
    CREATE TABLE maintenance_jobs (id TEXT PRIMARY KEY, kind TEXT, status TEXT, lease_expires_at INTEGER, updated_at INTEGER);
  `);
  db.prepare('INSERT INTO observations (id) VALUES (1)').run();
  db.prepare("INSERT INTO code_state_snapshots VALUES ('s1', 'p1', '2026-11-30T00:00:00Z', NULL)").run();
  db.prepare("INSERT INTO code_files VALUES ('f-ok', 'src/app.mjs', 's1'), ('f-tmp', 'tests/.tmp-engine/a.py', 's1')").run();
  db.prepare('INSERT INTO maintenance_jobs VALUES (?, ?, ?, ?, ?)').run('j-active-run', 'codegraph-refresh', 'running', now + 600000, now);
  db.prepare('INSERT INTO maintenance_jobs VALUES (?, ?, ?, ?, ?)').run('j-expired-run', 'codegraph-refresh', 'running', now - 60000, now - 60000);
  db.prepare('INSERT INTO maintenance_jobs VALUES (?, ?, ?, ?, ?)').run('j-failed', 'codegraph-refresh', 'failed', null, now);
  db.prepare('INSERT INTO maintenance_jobs VALUES (?, ?, ?, ?, ?)').run('j-vec-pending', 'vector-backfill', 'pending', null, now);
  db.close();

  const res = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts/setup-memorix.mjs'), '--home', fakeHome, '--skip-install', '--no-autostart', '--prune'],
    { encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);

  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(checkDb.prepare('SELECT COUNT(*) AS n FROM observations').get().n, 1);
    const remainingFiles = checkDb.prepare('SELECT id FROM code_files ORDER BY id').all().map((r) => r.id);
    assert.deepEqual(remainingFiles, ['f-ok']);
    const remainingJobs = checkDb.prepare('SELECT id FROM maintenance_jobs ORDER BY id').all().map((r) => r.id);
    assert.deepEqual(remainingJobs, ['j-active-run', 'j-vec-pending']);
  } finally {
    checkDb.close();
  }
});

test('setup-memorix.mjs --skip-fastembed sets embedding provider = "off" in newly generated config.toml', () => {
  const fakeHome = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-skip-fe-'));
  const res = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts/setup-memorix.mjs'), '--home', fakeHome, '--skip-install', '--skip-fastembed', '--no-autostart'],
    { encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const cfg = fs.readFileSync(path.join(fakeHome, '.memorix/config.toml'), 'utf8');
  assert.match(cfg, /^provider\s*=\s*"off"/m);
});

test('patchMemorixHybridSupport applies all 7 hybrid/stability patches cleanly, produces valid JS, and is idempotent', () => {
  const fakePkg = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-patch-'));
  fs.mkdirSync(path.join(fakePkg, 'dist', 'cli'), { recursive: true });
  const sampleDist = `
async function create() {
  const model = await FlagEmbedding.init({
    model: EmbeddingModel.BGESmallENV15
  });
  return model;
}
async function getEmbeddingProvider(options = {}) {
  if (options.allowNetworkProbe === false) {
    const mode = getEmbeddingMode2();
    if (mode !== "api" && !(mode === "auto" && hasAPIEmbeddingConfig())) {
      return null;
    }
  }
}
async function searchObservationsDetailed() {
  if (quality !== "fast" && embeddingEnabled && hasQuery && tier !== "fast") {
    return true;
  }
}
async function upgradeVectorSchemaAfterFirstEmbedding() {
  if (getVectorDimensions() === null && observations.length > 0) await reindexObservations();
}
function openDb(db2) {
  db2.pragma("busy_timeout = 5000");
}
function nextBackfill(result) {
  return {
    action: "reschedule",
    delayMs: result.attempted === 0 ? VECTOR_RETRY_DELAY_MS : 0
  };
}
async function prepareSearchIndex(store2, projectId, persistedIds) {
  const projectObservations = await store2.loadByProject(projectId);
  for (const observation of projectObservations) {
    if (!persistedIds?.has(semanticVectorKey(observation.projectId, observation.id))) markVectorMissing(observation.id, observation.projectId);
  }
  if (projectObservations.some((observation) => !persistedIds?.has(semanticVectorKey(observation.projectId, observation.id)))) {
    queueVectorBackfill(projectId);
  }
}
`;
  const targetFile = path.join(fakePkg, 'dist', 'cli', 'index.js');
  fs.writeFileSync(targetFile, sampleDist, 'utf8');
  if (process.platform !== 'win32') {
    fs.chmodSync(targetFile, 0o755);
  }

  // Dry run must not mutate file
  const dryRes = patchMemorixHybridSupport(fakePkg, { dryRun: true });
  assert.equal(dryRes.patched, 1);
  assert.equal(fs.readFileSync(targetFile, 'utf8'), sampleDist);

  // Real patch applies all 7 fixes and preserves POSIX +x mode on dist/cli/index.js
  const res1 = patchMemorixHybridSupport(fakePkg);
  assert.equal(res1.patched, 1);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(targetFile).mode & 0o7777, 0o755, 'Atomic write must preserve POSIX +x executable bit on dist/cli/index.js');
  }
  const patcherSrc = fs.readFileSync(path.join(ROOT, 'templates/memorix/patch-memorix.mjs'), 'utf8');
  assert.match(patcherSrc, /fs\.chmodSync\(tmpPath,\s*origMode\)/, 'writeFileAtomic must preserve original POSIX mode before renameSync');
  const patched = fs.readFileSync(targetFile, 'utf8');
  assert.match(patched, /MEMORIX_FASTEMBED_CACHE_DIR/);
  assert.match(patched, /embeddingEnabled \|\| !isEmbeddingExplicitlyDisabled\(\)/);
  assert.match(patched, /await resetDb\(\); await getDb\(\);/);
  assert.match(patched, /Qdrant_bge-small-en-v1\.5-onnx-Q/);
  assert.match(patched, /busy_timeout = 15000/);
  assert.match(patched, /delayMs: result\.attempted === 0 \? VECTOR_RETRY_DELAY_MS : 2000/);
  assert.match(patched, /loadByProject\(projectId, \{ status: "active" \}\)/);
  assert.match(patched, /sourceDetail !== "hook"/);

  // Must remain syntactically valid JavaScript
  const syntaxCheck = spawnSync(process.execPath, ['--check', targetFile], { encoding: 'utf8' });
  assert.equal(syntaxCheck.status, 0, syntaxCheck.stderr);

  // Idempotent on second run
  const res2 = patchMemorixHybridSupport(fakePkg);
  assert.equal(res2.patched, 0);
});

test('patchFastembedMemory disables ONNX CPU memory arena, deterministically disposes tensors before yield (even for single .next() queryEmbed), and is idempotent', async () => {
  const fakeFe = fs.mkdtempSync(path.join(TMP_ROOT, 'fastembed-patch-'));
  fs.mkdirSync(path.join(fakeFe, 'lib', 'esm'), { recursive: true });
  fs.mkdirSync(path.join(fakeFe, 'lib', 'cjs'), { recursive: true });
  const sampleFastembed = `
export async function makeSession(ort, modelPath, executionProviders) {
  return await ort.InferenceSession.create(modelPath, {
    executionProviders,
    graphOptimizationLevel: "all",
  });
}
export class MockEmbedder {
  constructor(ort, session, poolEmbeddings, normalize) {
    this.ort = ort;
    this.session = session;
    this.poolEmbeddings = poolEmbeddings;
    this.normalize = normalize;
    this.pooling = "cls";
  }
  async *embed(textStrings) {
    const ort = this.ort;
    const poolEmbeddings = this.poolEmbeddings;
    const normalize = this.normalize;
    const maskArray = [[1n]];
    const batchInputIds = new ort.Tensor("int64", [1n], [1, 1]);
    const batchAttentionMask = new ort.Tensor("int64", [1n], [1, 1]);
    const batchTokenTypeId = new ort.Tensor("int64", [0n], [1, 1]);
    const inputs = { input_ids: batchInputIds, attention_mask: batchAttentionMask, token_type_ids: batchTokenTypeId };
    const output = await this.session.run(inputs);
    const embeddings = poolEmbeddings(output.last_hidden_state.data, output.last_hidden_state.dims, maskArray, this.pooling);
    yield embeddings.map(normalize);
  }
  async *embedInlineAndBlockScoped() {
    const ort = this.ort;
    const poolEmbeddings = this.poolEmbeddings;
    const normalize = this.normalize;
    const maskArray = [[1n]];
    const inputs = {
      input_ids: new ort.Tensor("int64", [1n], [1, 1]),
      attention_mask: new ort.Tensor("int64", [1n], [1, 1])
    };
    if (true) {
      const batchTokenTypeId = new ort.Tensor("int64", [0n], [1, 1]);
      inputs.token_type_ids = batchTokenTypeId;
    }
    const output = await this.session.run(inputs);
    const embeddings = poolEmbeddings(output.last_hidden_state.data, output.last_hidden_state.dims, maskArray, this.pooling);
    yield embeddings.map(normalize);
  }
}
`;
  const esmFile = path.join(fakeFe, 'lib', 'esm', 'fastembed.js');
  const cjsFile = path.join(fakeFe, 'lib', 'cjs', 'fastembed.js');
  fs.writeFileSync(path.join(fakeFe, 'lib', 'esm', 'package.json'), '{"type":"module"}\n', 'utf8');
  fs.writeFileSync(esmFile, sampleFastembed, 'utf8');
  fs.writeFileSync(cjsFile, sampleFastembed.replace(/^export /gm, ''), 'utf8');

  const res1 = patchFastembedMemory(fakeFe);
  assert.equal(res1.patched, 2);
  const patchedEsm = fs.readFileSync(esmFile, 'utf8');
  assert.match(patchedEsm, /enableCpuMemArena: false/);
  assert.match(patchedEsm, /enableMemPattern: false/);
  assert.match(patchedEsm, /intraOpNumThreads: 2/);
  assert.match(patchedEsm, /Object\.values\(inputs\)/);
  assert.match(patchedEsm, /typeof batchInputIds !== "undefined"/);
  assert.match(patchedEsm, /yield _normalized;/);

  // Syntax valid on both ESM and CJS
  assert.equal(spawnSync(process.execPath, ['--check', esmFile], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync(process.execPath, ['--check', cjsFile], { encoding: 'utf8' }).status, 0);

  // Behavioral check: calling .next() ONCE (exactly like queryEmbed) MUST already have disposed all 4 tensors exactly once
  const { pathToFileURL } = await import('node:url');
  const mod = await import(pathToFileURL(esmFile).href);
  const createdTensors = [];
  const fakeOrt = {
    Tensor: class {
      constructor() {
        this.disposeCount = 0;
        createdTensors.push(this);
      }
      dispose() { this.disposeCount++; }
    },
    InferenceSession: {
      create: async (_p, opts) => opts
    }
  };
  const sessionOpts = await mod.makeSession(fakeOrt, 'model.onnx', ['cpu']);
  assert.equal(sessionOpts.enableCpuMemArena, false);
  assert.equal(sessionOpts.enableMemPattern, false);
  assert.equal(sessionOpts.intraOpNumThreads, 2);

  const outTensor = { data: [1, 0], dims: [1, 1, 2], disposeCount: 0, dispose() { this.disposeCount++; } };
  const embedder = new mod.MockEmbedder(
    fakeOrt,
    { run: async () => ({ last_hidden_state: outTensor }) },
    () => [[1, 0]],
    (v) => v
  );
  const firstStep = await embedder.embed(['hello']).next();
  assert.deepEqual(firstStep.value, [[1, 0]]);
  assert.equal(createdTensors.length, 3);
  assert.ok(createdTensors.every((t) => t.disposeCount === 1), 'All 3 input tensors must be disposed exactly once before yield');
  assert.equal(outTensor.disposeCount, 1, 'Output tensor must be disposed exactly once before yield');

  // Inline tensors & block-scoped batchTokenTypeId must NOT throw ReferenceError in strict ESM and must still dispose all tensors once
  const inlineStart = createdTensors.length;
  const outTensor2 = { data: [1, 0], dims: [1, 1, 2], disposeCount: 0, dispose() { this.disposeCount++; } };
  const embedder2 = new mod.MockEmbedder(
    fakeOrt,
    { run: async () => ({ last_hidden_state: outTensor2 }) },
    () => [[1, 0]],
    (v) => v
  );
  const inlineStep = await embedder2.embedInlineAndBlockScoped(['hello']).next();
  assert.deepEqual(inlineStep.value, [[1, 0]]);
  const inlineTensors = createdTensors.slice(inlineStart);
  assert.equal(inlineTensors.length, 3);
  assert.ok(inlineTensors.every((t) => t.disposeCount === 1), 'Inline and block-scoped input tensors must be disposed exactly once without ReferenceError');
  assert.equal(outTensor2.disposeCount, 1);

  // Idempotent on second run
  const res2 = patchFastembedMemory(fakeFe);
  assert.equal(res2.patched, 0);
});

test('setup-memorix.mjs uses cmd-safe fastembed@3 spec without shell:true and handles lowercase Windows drive in argv[1]', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/setup-memorix.mjs'), 'utf8');
  assert.match(src, /'fastembed@3'/);
  assert.doesNotMatch(src, /'fastembed@\^3/);
  assert.doesNotMatch(src, /shell:\s*process\.platform/);

  // On Windows, invoke with lowercased drive letter to verify isDirectExec still runs main()
  const scriptPath = path.join(ROOT, 'scripts/setup-memorix.mjs');
  const altPath = process.platform === 'win32'
    ? scriptPath.replace(/^[A-Z]:/, (m) => m.toLowerCase())
    : scriptPath;
  const res = spawnSync(process.execPath, [altPath, '--help'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Usage: node scripts\/setup-memorix\.mjs/);
});

test('ensure-serve-http.mjs skips broken roots, prioritizes fastembed beside memorixPkgDir, and auto-heals before spawning', async () => {
  const sandbox = fs.mkdtempSync(path.join(TMP_ROOT, 'ensure-autoheal-'));
  const scriptsDir = path.join(sandbox, 'scripts');
  const rootA = path.join(sandbox, 'rootA_node_modules');
  const rootB = path.join(sandbox, 'rootB_node_modules');
  const markerPath = path.join(sandbox, 'spawned-marker.json');

  // Root A has a broken memorix (missing dist/cli/index.js) and an unrelated old fastembed
  fs.mkdirSync(path.join(rootA, 'memorix'), { recursive: true });
  fs.mkdirSync(path.join(rootA, 'fastembed', 'lib', 'esm'), { recursive: true });
  fs.writeFileSync(path.join(rootA, 'memorix', 'package.json'), JSON.stringify({ name: 'memorix', version: '1.0.0' }));
  fs.writeFileSync(path.join(rootA, 'fastembed', 'package.json'), JSON.stringify({ name: 'fastembed', version: '2.1.0' }));
  const staleFastembedA = path.join(rootA, 'fastembed', 'lib', 'esm', 'fastembed.js');
  const unpatchedFe = 'if (false) { ort.InferenceSession.create(modelPath, { executionProviders, graphOptimizationLevel: "all" }); }\n';
  fs.writeFileSync(staleFastembedA, unpatchedFe, 'utf8');

  // Root B has the real memorix CLI + sibling fastembed@3 inside a proper node_modules directory
  const rootBNm = path.join(rootB, 'node_modules');
  const fakeMemorixCli = path.join(rootBNm, 'memorix', 'dist', 'cli', 'index.js');
  const realFastembedB = path.join(rootBNm, 'fastembed', 'lib', 'esm', 'fastembed.js');
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(path.dirname(fakeMemorixCli), { recursive: true });
  fs.mkdirSync(path.dirname(realFastembedB), { recursive: true });

  fs.writeFileSync(path.join(rootBNm, 'memorix', 'package.json'), JSON.stringify({ name: 'memorix', version: '1.10.5' }));
  fs.writeFileSync(path.join(rootBNm, 'fastembed', 'package.json'), JSON.stringify({ name: 'fastembed', version: '3.0.0' }));
  // Mock CLI writes marker atomically (tmp + rename) with its PID; split target/legacy strings so unpatched file cannot self-match
  const markerTmp = `${markerPath}.tmp`;
  fs.writeFileSync(
    fakeMemorixCli,
    [
      'const fs = require("node:fs");',
      'if (false) { db2.pragma("busy_timeout = 5000"); }',
      'const selfText = fs.readFileSync(__filename, "utf8");',
      'const expectedTarget = "pragma(\\"busy_timeout = " + "15000\\")";',
      'const legacyTarget = "pragma(\\"busy_timeout = " + "5000\\")";',
      `fs.writeFileSync(${JSON.stringify(markerTmp)}, JSON.stringify({ pid: process.pid, cwd: process.cwd(), argv: process.argv.slice(2), patchedBeforeSpawn: selfText.includes(expectedTarget) && !selfText.includes(legacyTarget), cacheDir: process.env.MEMORIX_FASTEMBED_CACHE_DIR || "" }));`,
      `fs.renameSync(${JSON.stringify(markerTmp)}, ${JSON.stringify(markerPath)});`,
      'process.exit(0);'
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(realFastembedB, unpatchedFe, 'utf8');

  // Allocate a guaranteed-free port dynamically so parallel tests never collide
  const freePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

  fs.copyFileSync(path.join(ROOT, 'templates/memorix/patch-memorix.mjs'), path.join(scriptsDir, 'patch-memorix.mjs'));
  const origEnsure = fs.readFileSync(path.join(ROOT, 'templates/memorix/ensure-serve-http.mjs'), 'utf8');
  const needle = 'const roots = getCandidateNodeModulesRoots(nodeBin);';
  assert.ok(origEnsure.includes(needle), 'ensure-serve-http.mjs must contain expected roots lookup line');
  assert.match(origEnsure, /envWithNodeBinFirst\(nodeBin\)/, 'ensure-serve-http.mjs must prepend nodeBin dir to PATH for npm root -g');
  const ensureSrc = origEnsure.replace(needle, () => `const roots = ${JSON.stringify([rootA, rootBNm])};`);
  const ensureCopy = path.join(scriptsDir, 'ensure-serve-http.mjs');
  fs.writeFileSync(ensureCopy, ensureSrc, 'utf8');

  // Strip host MEMORIX_* env vars so MEMORIX_FASTEMBED_CACHE_DIR from host never leaks into test
  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) {
    if (k.startsWith('MEMORIX_')) delete cleanEnv[k];
  }

  const waitForPidExit = async (pid, timeoutMs = 2000) => {
    if (!Number.isInteger(pid) || pid <= 0) return;
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 25));
      } catch {
        break;
      }
    }
  };

  const res = spawnSync(process.execPath, [ensureCopy], {
    cwd: sandbox,
    env: {
      ...cleanEnv,
      HOME: sandbox,
      USERPROFILE: sandbox,
      MEMORIX_HTTP_PORT: String(freePort)
    },
    encoding: 'utf8',
    timeout: 10000
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);

  // Wait for atomic marker file, then wait for child PID to exit cleanly before teardown
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(markerPath) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(fs.existsSync(markerPath), 'Mock serve-http child must spawn and write atomic marker');
  const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  await waitForPidExit(marker.pid);
  assert.equal(marker.patchedBeforeSpawn, true, 'memorix CLI must be patched BEFORE serve-http is spawned');
  assert.deepEqual(marker.argv, ['background', 'start', '--port', String(freePort)], 'ensure-serve-http must prefer managed `background start --port <PORT>`');
  assert.equal(
    fs.realpathSync(marker.cwd).toLowerCase(),
    fs.realpathSync(path.join(sandbox, '.memorix')).toLowerCase(),
    'ensure-serve-http must NOT bind $HOME directly as cwd for memorix background start'
  );
  assert.equal(marker.cacheDir, path.join(sandbox, '.memorix', 'models'));

  const patchedCliText = fs.readFileSync(fakeMemorixCli, 'utf8');
  assert.match(patchedCliText, /pragma\("busy_timeout = 15000"\)/);
  assert.doesNotMatch(patchedCliText, /pragma\("busy_timeout = 5000"\)/);
  assert.match(fs.readFileSync(realFastembedB, 'utf8'), /enableCpuMemArena: false/, 'Must patch fastembed sibling to memorixPkgDir (rootB)');
  assert.equal(fs.readFileSync(staleFastembedA, 'utf8'), unpatchedFe, 'Must NOT mistakenly patch unrelated stale fastembed in rootA');

  // Verify zero cross-prefix leak even when rootB has NO fastembed at all (must still leave rootA/fastembed untouched)
  fs.renameSync(path.join(rootBNm, 'fastembed'), path.join(sandbox, 'removed-fastembed-b'));
  fs.renameSync(markerPath, path.join(sandbox, 'marker-run1.json'));
  const res2 = spawnSync(process.execPath, [ensureCopy], {
    env: { ...cleanEnv, HOME: sandbox, USERPROFILE: sandbox, MEMORIX_HTTP_PORT: String(freePort) },
    encoding: 'utf8',
    timeout: 10000
  });
  assert.equal(res2.status, 0, res2.stderr || res2.stdout);
  const deadline2 = Date.now() + 5000;
  while (!fs.existsSync(markerPath) && Date.now() < deadline2) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(fs.existsSync(markerPath));
  const marker2 = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  await waitForPidExit(marker2.pid);
  assert.equal(fs.readFileSync(staleFastembedA, 'utf8'), unpatchedFe, 'Must NOT leak across prefixes to rootA/fastembed when rootB has no fastembed');

  // Verify NO duplicate fallback when `background start` reports lock contention ("still in progress")
  const lockFallbackMarker = path.join(sandbox, 'lock-fallback-marker.json');
  fs.writeFileSync(
    fakeMemorixCli,
    [
      'const fs = require("node:fs");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "background") { console.error("Another Memorix background start is still in progress"); process.exit(1); }',
      `fs.writeFileSync(${JSON.stringify(lockFallbackMarker)}, "should-not-run");`,
      'process.exit(0);'
    ].join('\n') + '\n',
    'utf8'
  );
  const resLock = spawnSync(process.execPath, [ensureCopy], {
    cwd: sandbox,
    env: { ...cleanEnv, HOME: sandbox, USERPROFILE: sandbox, MEMORIX_HTTP_PORT: String(freePort) },
    encoding: 'utf8',
    timeout: 10000
  });
  assert.equal(resLock.status, 0, resLock.stderr || resLock.stdout);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(fs.existsSync(lockFallbackMarker), false, 'Must NOT spawn duplicate serve-http when background lock is held');

  // Verify fallback to direct `serve-http --port <PORT>` when `background start` fails (e.g. legacy memorix CLI)
  const fallbackMarker = path.join(sandbox, 'fallback-marker.json');
  const fallbackMarkerTmp = `${fallbackMarker}.tmp`;
  fs.writeFileSync(
    fakeMemorixCli,
    [
      'const fs = require("node:fs");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "background") { console.error("Unknown command: background"); process.exit(1); }',
      `fs.writeFileSync(${JSON.stringify(fallbackMarkerTmp)}, JSON.stringify({ pid: process.pid, argv: args }));`,
      `fs.renameSync(${JSON.stringify(fallbackMarkerTmp)}, ${JSON.stringify(fallbackMarker)});`,
      'process.exit(0);'
    ].join('\n') + '\n',
    'utf8'
  );
  const resFallback = spawnSync(process.execPath, [ensureCopy], {
    cwd: sandbox,
    env: { ...cleanEnv, HOME: sandbox, USERPROFILE: sandbox, MEMORIX_HTTP_PORT: String(freePort) },
    encoding: 'utf8',
    timeout: 10000
  });
  assert.equal(resFallback.status, 0, resFallback.stderr || resFallback.stdout);
  const fbDeadline = Date.now() + 5000;
  while (!fs.existsSync(fallbackMarker) && Date.now() < fbDeadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(fs.existsSync(fallbackMarker), 'ensure-serve-http must fall back to serve-http when background start fails');
  const fb = JSON.parse(fs.readFileSync(fallbackMarker, 'utf8'));
  await waitForPidExit(fb.pid);
  assert.deepEqual(fb.argv, ['serve-http', '--port', String(freePort)]);
});

test('autostartNodeExe preserves stable symlinks, resolves fnm_multishells, and rewrites fnm to aliases/default', () => {
  assert.equal(
    autostartNodeExe('C:\\nvm4w\\nodejs\\node.exe', {
      existsFn: () => true,
      realpathFn: () => 'C:\\Users\\Thanh\\AppData\\Local\\nvm\\v24.18.0\\node.exe',
      preferFnmFn: (p) => p
    }),
    'C:\\nvm4w\\nodejs\\node.exe'
  );
  assert.equal(
    autostartNodeExe('C:\\Users\\Thanh\\AppData\\Local\\fnm_multishells\\12345_6789\\node.exe', {
      existsFn: () => true,
      realpathFn: () => 'C:\\Users\\Thanh\\AppData\\Roaming\\fnm\\node-versions\\v24.18.0\\installation\\node.exe',
      preferFnmFn: (p) => p.replace(/node-versions\\[^\\]+\\installation/i, 'aliases\\default')
    }),
    'C:\\Users\\Thanh\\AppData\\Roaming\\fnm\\aliases\\default\\node.exe'
  );
  assert.equal(
    autostartNodeExe('C:\\Users\\Thanh\\AppData\\Roaming\\fnm\\node-versions\\v24.18.0\\installation\\node.exe', {
      existsFn: () => true,
      realpathFn: (p) => p,
      preferFnmFn: (p) => p.replace(/node-versions\\[^\\]+\\installation/i, 'aliases\\default')
    }),
    'C:\\Users\\Thanh\\AppData\\Roaming\\fnm\\aliases\\default\\node.exe'
  );
});

test('setup-memorix ESM fastembed resolution never leaks cross-prefix and handles nested shadows, dryRun, and EACCES safely', () => {
  const box = fs.mkdtempSync(path.join(TMP_ROOT, 'setup-shadow-'));
  const brokenRoot = path.join(box, 'broken', 'node_modules');
  const validRoot = path.join(box, 'prefixB', 'node_modules');
  const otherPrefixRoot = path.join(box, 'prefixC', 'node_modules');

  // Broken memorix (package.json only, missing dist/cli/index.js) in brokenRoot; valid memorix in validRoot
  fs.mkdirSync(path.join(brokenRoot, 'memorix'), { recursive: true });
  fs.writeFileSync(path.join(brokenRoot, 'memorix', 'package.json'), JSON.stringify({ name: 'memorix', version: '1.0.0' }));
  fs.mkdirSync(path.join(validRoot, 'memorix', 'dist', 'cli'), { recursive: true });
  fs.writeFileSync(path.join(validRoot, 'memorix', 'package.json'), JSON.stringify({ name: 'memorix', version: '1.10.5' }));
  fs.writeFileSync(path.join(validRoot, 'memorix', 'dist', 'cli', 'index.js'), '// cli\n');

  // Unrelated prefixC has fastembed@3.0.0 (NOT in prefixB/memorix ESM ancestor chain)
  fs.mkdirSync(path.join(otherPrefixRoot, 'fastembed'), { recursive: true });
  fs.writeFileSync(path.join(otherPrefixRoot, 'fastembed', 'package.json'), JSON.stringify({ name: 'fastembed', version: '3.0.0' }));

  const foundMemorix = findGlobalModuleDir('memorix', [brokenRoot, validRoot], path.join('dist', 'cli', 'index.js'));
  assert.equal(fs.realpathSync(foundMemorix), fs.realpathSync(path.join(validRoot, 'memorix')));

  // ESM roots of foundMemorix must include nested and sibling node_modules, NEVER unrelated prefixC
  const esmRoots = getEsmNodeModulesRoots(foundMemorix);
  assert.equal(esmRoots[0].toLowerCase(), fs.realpathSync(foundMemorix).toLowerCase() + path.sep + 'node_modules');
  assert.equal(esmRoots[1].toLowerCase(), fs.realpathSync(validRoot).toLowerCase());
  assert.equal(findPackageInRoots('fastembed', esmRoots), '', 'Must not resolve fastembed@3 from unrelated prefixC or host global roots');

  // Case 1: dryRun with initialMajor < 3 skips patching v2
  const dry = resolvePostUpgradeFastembed({ memorixPkgDir: foundMemorix, dryRun: true, initialMajor: 2 });
  assert.equal(dry.ready, true);
  assert.equal(dry.dir, '');
  assert.equal(dry.skippedPatchReason, 'dry-run-pending-upgrade');

  // Case 2: nested memorix/node_modules/fastembed@2.1.0 with NO ESM-reachable v3 (even though prefixC & possibly host global have v3)
  // MUST NOT delete nested v2 and MUST return ready: false (using real default findDir, no mock!)
  const nestedV2 = path.join(validRoot, 'memorix', 'node_modules', 'fastembed');
  fs.mkdirSync(nestedV2, { recursive: true });
  fs.writeFileSync(path.join(nestedV2, 'package.json'), JSON.stringify({ name: 'fastembed', version: '2.1.0' }));
  let crossPrefixTrashCalled = false;
  const resCrossPrefix = resolvePostUpgradeFastembed({
    memorixPkgDir: foundMemorix,
    dryRun: false,
    initialMajor: 2,
    trashFn: () => { crossPrefixTrashCalled = true; return true; }
  });
  assert.equal(crossPrefixTrashCalled, false, 'Must NOT trash nested v2 when no ESM-reachable v3 exists in remaining ancestor roots');
  assert.equal(resCrossPrefix.ready, false);
  assert.equal(resCrossPrefix.major, 2);
  assert.equal(fs.realpathSync(resCrossPrefix.shadowPath), fs.realpathSync(nestedV2));

  // Add sibling fastembed@3.0.0 in the SAME ESM prefix (validRoot)
  const siblingV3 = path.join(validRoot, 'fastembed');
  fs.mkdirSync(siblingV3, { recursive: true });
  fs.writeFileSync(path.join(siblingV3, 'package.json'), JSON.stringify({ name: 'fastembed', version: '3.0.0' }));

  // Case 3: dryRun=true with initialMajor=3 must NEVER call trashFn even when nested v2 shadows sibling v3
  let dryTrashCalled = false;
  const resDryGuard = resolvePostUpgradeFastembed({
    memorixPkgDir: foundMemorix,
    dryRun: true,
    initialMajor: 3,
    trashFn: () => { dryTrashCalled = true; return true; }
  });
  assert.equal(dryTrashCalled, false, 'dryRun must never call trashFn');
  assert.equal(resDryGuard.ready, false);

  // Case 4: trashFn throws EACCES (macOS/Linux root-owned prefix) -> caught cleanly, falls back ready=false without crashing
  const resEacces = resolvePostUpgradeFastembed({
    memorixPkgDir: foundMemorix,
    dryRun: false,
    initialMajor: 2,
    trashFn: () => {
      const err = new Error('EACCES: permission denied');
      err.code = 'EACCES';
      throw err;
    }
  });
  assert.equal(resEacces.ready, false);
  assert.equal(resEacces.major, 2);
  assert.equal(fs.realpathSync(resEacces.shadowPath), fs.realpathSync(nestedV2));

  // Case 5: trashFn succeeds -> moves nested v2 to Trash and resolves sibling v3 using REAL default ESM lookup
  const trashedPaths = [];
  const resNested = resolvePostUpgradeFastembed({
    memorixPkgDir: foundMemorix,
    dryRun: false,
    initialMajor: 2,
    trashFn: (p) => {
      trashedPaths.push(p);
      fs.renameSync(p, path.join(box, 'trashed-nested-fastembed'));
      return true;
    }
  });
  assert.equal(trashedPaths.length, 1);
  assert.equal(resNested.ready, true);
  assert.equal(resNested.major, 3);
  assert.equal(fs.realpathSync(resNested.dir), fs.realpathSync(siblingV3));

  // Case 6: non-nested v2 in sibling validRoot -> does NOT auto-delete, returns ready=false
  fs.writeFileSync(path.join(siblingV3, 'package.json'), JSON.stringify({ name: 'fastembed', version: '2.1.0' }));
  let siblingTrashCalled = false;
  const resSiblingV2 = resolvePostUpgradeFastembed({
    memorixPkgDir: foundMemorix,
    dryRun: false,
    initialMajor: 2,
    trashFn: () => { siblingTrashCalled = true; return true; }
  });
  assert.equal(siblingTrashCalled, false, 'Must not auto-delete non-nested fastembed');
  assert.equal(resSiblingV2.ready, false);
  assert.equal(resSiblingV2.major, 2);
  assert.equal(fs.realpathSync(resSiblingV2.shadowPath), fs.realpathSync(siblingV3));

  // Case 7: applyPatchSafely catches EACCES/EPERM on read-only global prefixes without crashing setup
  const warnings = [];
  const safeRes = applyPatchSafely(
    () => {
      const err = new Error('EACCES: permission denied, open /usr/local/lib/node_modules/memorix/dist/cli/index.js.tmp');
      err.code = 'EACCES';
      throw err;
    },
    '/usr/local/lib/node_modules/memorix',
    { label: 'memorix', warnFn: (msg) => warnings.push(msg) }
  );
  assert.equal(safeRes.checked, 0);
  assert.equal(safeRes.patched, 0);
  assert.equal(safeRes.error?.code, 'EACCES');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\[warn\] failed to patch memorix under \/usr\/local\/lib\/node_modules\/memorix:.*EACCES/);
});
