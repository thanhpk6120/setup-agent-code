import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as U from '../core/lib/util.mjs';
import {
  applyPatchSafely,
  autostartNodeExe,
  findGlobalModuleDir,
  findPackageInRoots,
  getEsmNodeModulesRoots,
  installMaintenanceSchedule,
  patchFastembedMemory,
  patchMemorixHybridSupport,
  resolvePostUpgradeFastembed
} from '../scripts/setup-memorix.mjs';
import {
  collectPrunableHookObservations,
  extractObsIdsFromRef,
  findStaleDataFiles,
  getEmbeddingProviderInConfig,
  parseConceptTags,
  parseTimestampMs,
  resolveEffectiveOptions,
  restartServiceViaEnsure
} from '../templates/memorix/prune-snapshots.mjs';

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
  assert.match(ensureSrc, /MEMORIX_MAX_HTTP_SESSIONS: process\.env\.MEMORIX_MAX_HTTP_SESSIONS \|\| '512'/);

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

test('patchMemorixHybridSupport applies all 11 hybrid/stability patches cleanly, produces valid JS, and is idempotent', async () => {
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
async function queueMissingVectorsNonLazy(persistedSemanticIds) {
  const projectsWithMissingVectors = new Set();
  for (const obs of observations) {
    if (!hasObservationVector(obs.projectId, obs.id) && !persistedSemanticIds?.has(semanticVectorKey(obs.projectId, obs.id))) {
      markVectorMissing(obs.id, obs.projectId);
      projectsWithMissingVectors.add(obs.projectId);
    }
  }
  return [...projectsWithMissingVectors];
}
async function ensureFreshObservations(options = {}) {
  if (!projectDir) return false;
  const loadCorpus = options.loadCorpus !== false;
  try {
    const store2 = getObservationStore();
    const wasStale = await store2.ensureFresh();
    if (!corpusLoaded && loadCorpus) {
      observations = await store2.loadAll();
      nextId = await store2.loadIdCounter();
      corpusLoaded = true;
      largeCorpusLazyMode = false;
      searchIndexPrepared = false;
      return true;
    }
    if (wasStale) {
      nextId = await store2.loadIdCounter();
      if (corpusLoaded) {
        observations = await store2.loadAll();
        await reindexObservations();
        searchIndexPrepared = true;
      }
      return true;
    }
  } catch {
  }
  return false;
}
async function reindexObservations() {
  if (observations.length === 0) return 0;
  await resetDb();
  const provider2 = await getEmbeddingProvider();
  const canBatchEmbedAtStartup = provider2 !== null && !provider2.name.startsWith("api-");
  return canBatchEmbedAtStartup ? 1 : 0;
}
async function backfillVectorEmbeddings(options = {}, observationById = new Map()) {
  const limit2 = Number.isFinite(options.limit) ? Math.max(1, Math.floor(options.limit)) : Number.POSITIVE_INFINITY;
  const ids = [...vectorMissingIds].filter((id) => !options.projectId || observationById.get(id)?.projectId === options.projectId).slice(0, limit2);
  const candidates = [];
  for (const id of ids) {
    const observation = observationById.get(id);
    if (!observation) {
      clearVectorMissing(id);
      continue;
    }
    candidates.push(observation);
  }
  return { attempted: ids.length, candidates };
}
class MockCodeGraphStore {
  constructor(db) { this.db = db; }
  compactStorage() {
    try {
      this.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
    }
    try {
      this.db.exec("VACUUM");
    } catch {
    }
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
  assert.match(patched, /_backfillEligibleNonLazy\(obs\)/);
  assert.match(patched, /sourceDetail !== "hook"/);
  assert.match(patched, /largeCorpusLazyMode = Boolean\(observations\.length >= resolveOramaHydrationThreshold\(\) && store2\.hasLexicalIndex\?\.\(\)\);/);
  assert.match(patched, /if \(!largeCorpusLazyMode\) \{\s*largeCorpusLazyMode = true;\s*await resetDb\(\);/);
  assert.match(patched, /if \(projectDir && observations\.length >= resolveOramaHydrationThreshold\(\) && getObservationStore\(\)\.hasLexicalIndex\?\.\(\)\)/);
  assert.match(patched, /canBatchEmbedAtStartup = provider2 !== null && !provider2\.name\.startsWith\("api-"\) && observations\.length <= 64;/);
  assert.match(patched, /const _eligibleIds = \[\];/);
  assert.match(patched, /if \(!observation \|\| \(observation\.status \?\? "active"\) !== "active"/);
  assert.match(patched, /_pc \* _ps <= 32 \* 1024 \* 1024/);

  // Must remain syntactically valid JavaScript
  const syntaxCheck = spawnSync(process.execPath, ['--check', targetFile], { encoding: 'utf8' });
  assert.equal(syntaxCheck.status, 0, syntaxCheck.stderr);

  // Idempotent on second run
  const res2 = patchMemorixHybridSupport(fakePkg);
  assert.equal(res2.patched, 0);

  // Runtime behavioral check on the patched non-lazy prepareSearchIndex, ensureFreshObservations, reindexObservations, backfillVectorEmbeddings, and compactStorage
  const runtimeHarness = path.join(fakePkg, 'runtime-check.mjs');
  const runtimeBlock = patched.slice(patched.indexOf('async function queueMissingVectorsNonLazy'));
  fs.writeFileSync(runtimeHarness, `
let projectDir = '/tmp/data';
let observations = [];
let nextId = 1;
let corpusLoaded = false;
let largeCorpusLazyMode = true;
let searchIndexPrepared = true;
let resetDbCalls = 0;
let getDbCalls = 0;
let staleFlag = false;
let threshold = 1;
const vectorMissingIds = new Set();
const vectorMissingProjectIds = new Map();
let cleared = [];
const rows = [
  { id: 1, projectId: 'pA', status: 'active', source: 'agent', sourceDetail: 'explicit' },
  { id: 2, projectId: 'pA', status: 'active', source: 'agent', sourceDetail: 'hook' },
  { id: 3, projectId: 'pA', status: 'resolved', source: 'agent', sourceDetail: 'explicit' },
  { id: 4, projectId: 'pA', status: 'archived', source: 'git', sourceDetail: 'git-ingest' }
];
const store = {
  hasLexicalIndex: () => true,
  ensureFresh: async () => staleFlag,
  loadAll: async () => rows.slice(),
  loadIdCounter: async () => rows.length + 1
};
const getObservationStore = () => store;
const resolveOramaHydrationThreshold = () => threshold;
const resetDb = async () => { resetDbCalls++; };
const getDb = async () => { getDbCalls++; return {}; };
const getEmbeddingProvider = async () => ({ name: 'fastembed-bge-small' });
const hasObservationVector = () => false;
const semanticVectorKey = (p, id) => p + ':' + id;
const markVectorMissing = (id, proj) => { vectorMissingIds.add(id); vectorMissingProjectIds.set(id, proj); };
const clearVectorMissing = (id) => { vectorMissingIds.delete(id); vectorMissingProjectIds.delete(id); cleared.push(id); };
${runtimeBlock}
export async function runCheck() {
  // 1) Initial loadCorpus=true on large corpus must preserve largeCorpusLazyMode and keep searchIndexPrepared=true
  await ensureFreshObservations({ loadCorpus: true });
  const afterLoad = { corpusLoaded, largeCorpusLazyMode, searchIndexPrepared, obsLen: observations.length };

  // 2) Stale reload while already in largeCorpusLazyMode must NOT call resetDb/reindexObservations
  staleFlag = true;
  await ensureFreshObservations({ loadCorpus: true });
  const afterStaleAlreadyLazy = { largeCorpusLazyMode, resetDbCalls, getDbCalls };

  // 2b) Stale reload transitioning false -> true (crossed threshold from hydrated Orama) MUST release Orama via resetDb()
  largeCorpusLazyMode = false;
  await ensureFreshObservations({ loadCorpus: true });
  const afterStaleTransition = { largeCorpusLazyMode, resetDbCalls, getDbCalls };

  // 3) Direct reindexObservations on large corpus must short-circuit with return 0
  const directLarge = await reindexObservations();
  const afterDirectLarge = { directLarge, resetDbCalls, getDbCalls };

  // 4) Non-lazy prepareSearchIndex path (forceCorpusLoad) must only queue active non-hook observations
  vectorMissingIds.clear();
  vectorMissingProjectIds.clear();
  observations = rows.slice();
  const nonLazyProjects = await queueMissingVectorsNonLazy(new Set());
  const nonLazyMissing = [...vectorMissingIds];

  // 5) Small corpus (>64 items without persistent threshold) must disable synchronous local ONNX batch embed
  threshold = 10000;
  observations = Array.from({ length: 65 }, (_, i) => ({ id: i + 1, status: 'active' }));
  const overCap = await reindexObservations();
  observations = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, status: 'active' }));
  const underCap = await reindexObservations();

  // 6) backfillVectorEmbeddings must clear >limit ineligible/orphan IDs BEFORE .slice(0, limit) and keep other projects intact
  vectorMissingIds.clear();
  vectorMissingProjectIds.clear();
  cleared = [];
  const byId = new Map();
  // 15 hook/resolved/archived IDs in pA + 1 resolved ID missing from observationById (active-only load) + 1 ID in pB
  for (let i = 100; i < 115; i++) {
    const item = { id: i, projectId: 'pA', status: i % 3 === 0 ? 'resolved' : 'active', source: 'agent', sourceDetail: i % 3 === 0 ? 'explicit' : 'hook' };
    byId.set(i, item);
    markVectorMissing(i, 'pA');
  }
  markVectorMissing(200, 'pA'); // stale resolved ID absent from active-only observationById
  markVectorMissing(300, 'pB'); // different project ID present in byId; must NOT be cleared during pA run
  byId.set(300, { id: 300, projectId: 'pB', status: 'resolved', source: 'agent', sourceDetail: 'explicit' });
  markVectorMissing(301, 'pB'); // different project ID ABSENT from byId; exercises vectorMissingProjectIds fallback
  const activeA1 = { id: 401, projectId: 'pA', status: 'active', source: 'agent', sourceDetail: 'explicit' };
  const activeA2 = { id: 402, projectId: 'pA', status: 'active', source: 'git', sourceDetail: 'git-ingest' };
  byId.set(401, activeA1);
  byId.set(402, activeA2);
  markVectorMissing(401, 'pA');
  markVectorMissing(402, 'pA');

  const backfillDefault = await backfillVectorEmbeddings({ projectId: 'pA', limit: 12 }, byId);
  const remainingAfterDefault = [...vectorMissingIds];

  // 6b) Opt-in MEMORIX_BACKFILL_HOOK_TRACES=1 keeps active hook observations eligible
  vectorMissingIds.clear();
  vectorMissingProjectIds.clear();
  const prevOptIn = process.env.MEMORIX_BACKFILL_HOOK_TRACES;
  let backfillOptIn;
  try {
    process.env.MEMORIX_BACKFILL_HOOK_TRACES = '1';
    const hookActive = { id: 501, projectId: 'pA', status: 'active', source: 'agent', sourceDetail: 'hook' };
    const hookResolved = { id: 502, projectId: 'pA', status: 'resolved', source: 'agent', sourceDetail: 'hook' };
    const optMap = new Map([[501, hookActive], [502, hookResolved]]);
    markVectorMissing(501, 'pA');
    markVectorMissing(502, 'pA');
    backfillOptIn = await backfillVectorEmbeddings({ projectId: 'pA', limit: 12 }, optMap);
  } finally {
    if (prevOptIn === undefined) delete process.env.MEMORIX_BACKFILL_HOOK_TRACES;
    else process.env.MEMORIX_BACKFILL_HOOK_TRACES = prevOptIn;
  }

  // 7) compactStorage runs VACUUM before wal_checkpoint for small DBs (<=32MB) and skips VACUUM for large DBs (>32MB)
  const makeMockDb = (pages) => {
    const ops = [];
    return {
      ops,
      prepare: (sql) => ({ get: () => (sql.includes('page_count') ? { page_count: pages } : { page_size: 4096 }) }),
      exec: (sql) => ops.push(sql),
      pragma: (p) => ops.push(p)
    };
  };
  const smallDb = makeMockDb(100);
  new MockCodeGraphStore(smallDb).compactStorage();
  const largeDb = makeMockDb(150000);
  new MockCodeGraphStore(largeDb).compactStorage();
  return {
    afterLoad,
    afterStaleAlreadyLazy,
    afterStaleTransition,
    afterDirectLarge,
    nonLazyProjects,
    nonLazyMissing,
    overCap,
    underCap,
    backfillDefaultIds: backfillDefault.candidates.map((r) => r.id),
    backfillDefaultAttempted: backfillDefault.attempted,
    remainingAfterDefault,
    backfillOptInIds: backfillOptIn.candidates.map((r) => r.id),
    smallOps: smallDb.ops,
    largeOps: largeDb.ops
  };
}
`, 'utf8');
  const prevHookEnv = process.env.MEMORIX_BACKFILL_HOOK_TRACES;
  delete process.env.MEMORIX_BACKFILL_HOOK_TRACES;
  let out;
  try {
    const { runCheck } = await import(pathToFileURL(runtimeHarness).href);
    out = await runCheck();
  } finally {
    if (prevHookEnv === undefined) delete process.env.MEMORIX_BACKFILL_HOOK_TRACES;
    else process.env.MEMORIX_BACKFILL_HOOK_TRACES = prevHookEnv;
  }
  assert.deepEqual(out.afterLoad, { corpusLoaded: true, largeCorpusLazyMode: true, searchIndexPrepared: true, obsLen: 4 });
  assert.deepEqual(out.afterStaleAlreadyLazy, { largeCorpusLazyMode: true, resetDbCalls: 0, getDbCalls: 0 });
  assert.deepEqual(out.afterStaleTransition, { largeCorpusLazyMode: true, resetDbCalls: 1, getDbCalls: 1 });
  assert.deepEqual(out.afterDirectLarge, { directLarge: 0, resetDbCalls: 2, getDbCalls: 2 });
  assert.deepEqual(out.nonLazyProjects, ['pA']);
  assert.deepEqual(out.nonLazyMissing, [1]);
  assert.equal(out.overCap, 0, 'Local ONNX startup batch embed must be disabled when observations.length > 64');
  assert.equal(out.underCap, 1, 'Small local corpus <= 64 may still startup batch embed');
  assert.deepEqual(out.backfillDefaultIds, [401, 402], 'Active IDs behind >limit ineligible IDs must still be selected in one pass');
  assert.equal(out.backfillDefaultAttempted, 2);
  assert.deepEqual(out.remainingAfterDefault, [300, 301, 401, 402], 'Must clear all ineligible/orphan pA IDs while preserving other project pB IDs (both in and absent from byId)');
  assert.deepEqual(out.backfillOptInIds, [501], 'Opt-in MEMORIX_BACKFILL_HOOK_TRACES=1 keeps active hook obs but still filters resolved');
  assert.deepEqual(out.smallOps, ['VACUUM', 'wal_checkpoint(TRUNCATE)']);
  assert.deepEqual(out.largeOps, ['wal_checkpoint(TRUNCATE)']);

  // 8) Migration regression: older patch #8 output (without resetDb() on false->true transition) upgrades cleanly & stays idempotent
  const legacyPkg = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-patch8-upgrade-'));
  fs.mkdirSync(path.join(legacyPkg, 'dist', 'cli'), { recursive: true });
  const legacyFile = path.join(legacyPkg, 'dist', 'cli', 'index.js');
  const legacyPatch8Dist = `
async function ensureFreshObservations(options = {}) {
  if (!projectDir) return false;
  const loadCorpus = options.loadCorpus !== false;
  try {
    const store2 = getObservationStore();
    const wasStale = await store2.ensureFresh();
    if (!corpusLoaded && loadCorpus) {
      observations = await store2.loadAll();
      nextId = await store2.loadIdCounter();
      corpusLoaded = true;
      largeCorpusLazyMode = Boolean(observations.length >= resolveOramaHydrationThreshold() && store2.hasLexicalIndex?.());
      if (!largeCorpusLazyMode) searchIndexPrepared = false;
      return true;
    }
    if (wasStale) {
      nextId = await store2.loadIdCounter();
      if (corpusLoaded) {
        observations = await store2.loadAll();
        if (observations.length >= resolveOramaHydrationThreshold() && store2.hasLexicalIndex?.()) {
          largeCorpusLazyMode = true;
        } else {
          await reindexObservations();
        }
        searchIndexPrepared = true;
      }
      return true;
    }
  } catch {
  }
  return false;
}
`;
  fs.writeFileSync(legacyFile, legacyPatch8Dist, 'utf8');
  const upgradeRes1 = patchMemorixHybridSupport(legacyPkg);
  assert.equal(upgradeRes1.patched, 1);
  const upgradedSrc = fs.readFileSync(legacyFile, 'utf8');
  assert.match(upgradedSrc, /if \(!largeCorpusLazyMode\) \{\s*largeCorpusLazyMode = true;\s*await resetDb\(\);\s*await getDb\(\)\.catch\(\(\) => void 0\);\s*\}/);
  const upgradeSyntax = spawnSync(process.execPath, ['--check', legacyFile], { encoding: 'utf8' });
  assert.equal(upgradeSyntax.status, 0, upgradeSyntax.stderr);
  const upgradeRes2 = patchMemorixHybridSupport(legacyPkg);
  assert.equal(upgradeRes2.patched, 0, 'Upgraded legacy patch #8 file must be idempotent on second run');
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

test('prune-snapshots.mjs resolveEffectiveOptions & findStaleDataFiles classify modes and stale cache/bak files safely', () => {
  const dailyAuto = resolveEffectiveOptions(['--mode', 'auto', '--day-of-week', '2'], { env: {} });
  assert.equal(dailyAuto.effectiveMode, 'daily');
  assert.equal(dailyAuto.pruneHooks, false);
  assert.equal(dailyAuto.trashStaleFiles, false);
  assert.equal(dailyAuto.vacuum, false);
  assert.equal(dailyAuto.manageService, false);
  assert.equal(dailyAuto.keepPerProject, 3);

  const weeklyAuto = resolveEffectiveOptions(['--mode', 'auto', '--day-of-week', '0'], { env: {} });
  assert.equal(weeklyAuto.effectiveMode, 'weekly');
  assert.equal(weeklyAuto.pruneHooks, true);
  assert.equal(weeklyAuto.trashStaleFiles, true);
  assert.equal(weeklyAuto.vacuum, true);
  assert.equal(weeklyAuto.manageService, true);
  assert.equal(weeklyAuto.keepPerProject, 3);
  assert.equal(weeklyAuto.hookMinAgeDays, 14);

  assert.equal(resolveEffectiveOptions(['--mode', 'weekly', '--hook-min-age-days', '30'], { env: {} }).hookMinAgeDays, 30);
  assert.equal(resolveEffectiveOptions(['--mode', 'weekly'], { env: { MEMORIX_HOOK_MIN_AGE_DAYS: '21' } }).hookMinAgeDays, 21);
  assert.equal(resolveEffectiveOptions(['--mode', 'weekly'], { env: { MEMORIX_HOOK_MIN_AGE_DAYS: '' } }).hookMinAgeDays, 14);
  assert.equal(resolveEffectiveOptions(['--mode', 'weekly'], { env: { MEMORIX_HOOK_MIN_AGE_DAYS: '   ' } }).hookMinAgeDays, 14);
  assert.equal(resolveEffectiveOptions(['--mode', 'weekly', '--hook-min-age-days', '   '], { env: {} }).hookMinAgeDays, 14);
  assert.equal(resolveEffectiveOptions(['--mode', 'weekly', '--hook-min-age-days', '-5'], { env: {} }).hookMinAgeDays, 14);

  // Reference & concept tag parsing helpers
  assert.deepEqual(parseConceptTags('["Memorix","Keep","KeepAliveThread"]'), ['memorix', 'keep', 'keepalivethread']);
  assert.deepEqual(parseConceptTags('pinned, architecture'), ['pinned', 'architecture']);
  assert.equal(parseTimestampMs('not-a-date'), null);
  assert.ok(parseTimestampMs('2026-10-01T00:00:00Z') > 0);
  const extracted = new Set();
  extractObsIdsFromRef('["observation:101","obs:102","evidence:observation:owner/repo:103"]', extracted, { allowBareNumeric: false });
  extractObsIdsFromRef('[{"kind":"observation","id":104,"note":"line:999"}]', extracted, { allowBareNumeric: false });
  extractObsIdsFromRef('{"observationId":105,"savedObsIds":[106,107],"otherCount":999}', extracted, { allowBareNumeric: false });
  extractObsIdsFromRef('evidence:observation:p1:108;evidence:observation:p2:109|evidence:observation:p3:110}', extracted, { allowBareNumeric: false });
  assert.deepEqual([...extracted].sort((a, b) => a - b), [101, 102, 103, 104, 105, 106, 107, 108, 109, 110]);

  assert.throws(() => resolveEffectiveOptions(['--mode', 'bogus'], { env: {} }), /Invalid --mode/);

  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'prune-stale-files-'));
  const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  const freshTime = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000);
  const mkFile = (name, mtime) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, 'x', 'utf8');
    fs.utimesSync(p, mtime, mtime);
  };
  mkFile('memorix.db', oldTime);
  mkFile('memorix.db.bak', oldTime);
  mkFile('.embedding-api-cache.json', oldTime);
  mkFile('.embedding-api-cache-meta.json', oldTime);
  mkFile('.embedding-cache.bge-small-384d-20260730.json', oldTime);
  mkFile('.embedding-cache.json', oldTime); // active cache — must NEVER be selected
  mkFile('.embedding-dims-cache.json', oldTime); // active dims — must NEVER be selected
  mkFile('.embedding-cache.e5-large-20261206.json', freshTime); // newer than 7 days

  const forFastembed = findStaleDataFiles(dir, { embeddingProvider: 'fastembed', minAgeDays: 7 }).map((f) => f.name).sort();
  assert.deepEqual(forFastembed, [
    '.embedding-api-cache-meta.json',
    '.embedding-api-cache.json',
    '.embedding-cache.bge-small-384d-20260730.json',
    'memorix.db.bak'
  ]);

  const forApi = findStaleDataFiles(dir, { embeddingProvider: 'api', minAgeDays: 7 }).map((f) => f.name).sort();
  assert.deepEqual(forApi, [
    '.embedding-cache.bge-small-384d-20260730.json',
    'memorix.db.bak'
  ]);

  // Fail-closed: provider = 'auto' or missing config ('') must NOT trash API embedding cache
  for (const ambiguousProvider of ['auto', '']) {
    const resAmbiguous = findStaleDataFiles(dir, { embeddingProvider: ambiguousProvider, minAgeDays: 7 }).map((f) => f.name).sort();
    assert.deepEqual(resAmbiguous, [
      '.embedding-cache.bge-small-384d-20260730.json',
      'memorix.db.bak'
    ], `provider="${ambiguousProvider}" must fail-closed and preserve API embedding cache`);
  }

  const cfgPath = path.join(dir, 'config.toml');
  fs.writeFileSync(cfgPath, '[agent]\nprovider = "openai"\n[embedding]\n# provider = "off"\nprovider = "fastembed"\n', 'utf8');
  assert.equal(getEmbeddingProviderInConfig(cfgPath), 'fastembed');
});

test('prune-snapshots.mjs --mode daily preserves all observations while --mode weekly protects important & in-use memories fail-closed', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const fakeHome = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-maint-modes-'));
  const dataDir = path.join(fakeHome, '.memorix', 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'memorix.db');
  const logPath = path.join(fakeHome, '.memorix', 'maintenance.log');

  fs.writeFileSync(path.join(fakeHome, '.memorix', 'config.toml'), '[embedding]\nprovider = "fastembed"\n', 'utf8');

  const db = new DatabaseSync(dbPath);
  const now = Date.now();
  const oldIso = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
  const recentIso = new Date(now - 3 * 24 * 60 * 60 * 1000).toISOString();
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE observations (
      id INTEGER PRIMARY KEY,
      entityName TEXT NOT NULL DEFAULT 'mod',
      type TEXT NOT NULL DEFAULT 'what-changed',
      title TEXT NOT NULL,
      concepts TEXT NOT NULL DEFAULT '[]',
      createdAt TEXT,
      updatedAt TEXT,
      topicKey TEXT,
      revisionCount INTEGER DEFAULT 1,
      sessionId TEXT,
      status TEXT NOT NULL,
      source TEXT DEFAULT 'agent',
      sourceDetail TEXT,
      valueCategory TEXT
    );
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT);
    CREATE TABLE knowledge_claim_evidence (id TEXT PRIMARY KEY, evidenceKind TEXT, evidenceId TEXT);
    CREATE TABLE long_term_memory_evidence (id TEXT PRIMARY KEY, kind TEXT, referenceId TEXT);
    CREATE TABLE evidence_cards (id TEXT PRIMARY KEY, candidate_kind TEXT, candidate_id TEXT, verification TEXT DEFAULT 'unverified');
    CREATE TABLE memory_feedback_states (project_id TEXT, candidate_kind TEXT, candidate_id TEXT, weight REAL DEFAULT 1.0, lifecycle_status TEXT DEFAULT 'active');
    CREATE TABLE mini_skills (id INTEGER PRIMARY KEY, sourceObservationIds TEXT);
    CREATE TABLE media_asset_links (id TEXT PRIMARY KEY, observation_id INTEGER);
    CREATE TABLE task_continuity_events (id TEXT PRIMARY KEY, source_ref TEXT, evidence_json TEXT);
    CREATE TABLE compaction_checkpoints (id TEXT PRIMARY KEY, status TEXT, details_json TEXT, summary TEXT);
    CREATE TABLE observation_code_refs (id TEXT PRIMARY KEY, observationId INTEGER);
    CREATE TABLE code_state_snapshots (id TEXT PRIMARY KEY, projectId TEXT, indexedAt TEXT, previousSnapshotId TEXT);
    CREATE TABLE code_state_snapshot_files (snapshotId TEXT, path TEXT);
    CREATE TABLE knowledge_pages (id TEXT PRIMARY KEY, snapshotId TEXT, status TEXT);
    CREATE TABLE code_files (id TEXT PRIMARY KEY, projectId TEXT, path TEXT, snapshotId TEXT);
    CREATE TABLE code_symbols (id TEXT PRIMARY KEY, projectId TEXT, fileId TEXT REFERENCES code_files(id), snapshotId TEXT, stale INTEGER DEFAULT 0);
    CREATE TABLE code_edges (
      id TEXT PRIMARY KEY,
      projectId TEXT,
      fromFileId TEXT REFERENCES code_files(id),
      toFileId TEXT REFERENCES code_files(id),
      fromSymbolId TEXT REFERENCES code_symbols(id),
      toSymbolId TEXT REFERENCES code_symbols(id),
      snapshotId TEXT
    );
    CREATE TABLE maintenance_jobs (id TEXT PRIMARY KEY, kind TEXT, status TEXT, lease_expires_at INTEGER, updated_at INTEGER);
  `);
  db.prepare("INSERT INTO meta VALUES ('storage_generation', '10')").run();
  const insObs = db.prepare(`
    INSERT INTO observations (id, entityName, type, title, concepts, createdAt, updatedAt, topicKey, revisionCount, sessionId, status, source, sourceDetail, valueCategory)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // Protected by status / source / sourceDetail
  insObs.run(1, 'mod', 'what-changed', 'explicit active', '[]', oldIso, null, null, 1, null, 'active', 'agent', 'explicit', null);
  insObs.run(2, 'mod', 'what-changed', 'explicit resolved', '[]', oldIso, null, null, 1, null, 'resolved', 'agent', 'explicit', null);
  insObs.run(3, 'mod', 'what-changed', 'git archived', '[]', oldIso, null, null, 1, null, 'archived', 'git', 'git-ingest', null);
  insObs.run(4, 'mod', 'what-changed', 'hook active', '[]', oldIso, null, null, 1, null, 'active', 'agent', 'hook', null);
  // Genuinely old, unreferenced, low-value resolved/archived hook traces -> ONLY these two (5, 6) should be pruned!
  insObs.run(5, 'mod', 'what-changed', 'old hook resolved junk', '["KeepAliveThread"]', oldIso, oldIso, null, 1, 'sess-done', 'resolved', 'agent', 'hook', 'ephemeral');
  insObs.run(6, 'mod', 'discovery', 'old hook archived junk', '[]', oldIso, null, null, 1, 'sess-done', 'archived', 'agent', 'hook', 'contextual');
  // Protected by immunity / high-value / grace-period / fail-closed rules
  insObs.run(7, 'mod', 'what-changed', 'hook core valueCategory', '[]', oldIso, null, null, 1, null, 'resolved', 'agent', 'hook', 'core');
  insObs.run(8, 'mod', 'decision', 'hook decision', '[]', oldIso, null, null, 1, null, 'archived', 'agent', 'hook', 'contextual');
  insObs.run(9, 'mod', 'gotcha', 'hook gotcha', '[]', oldIso, null, null, 1, null, 'resolved', 'agent', 'hook', 'contextual');
  insObs.run(10, 'user-profile', 'what-changed', 'hook user profile', '[]', oldIso, null, null, 1, null, 'archived', 'agent', 'hook', null);
  insObs.run(11, 'mod', 'what-changed', 'hook with topicKey', '[]', oldIso, null, 'arch/auth', 1, null, 'resolved', 'agent', 'hook', null);
  insObs.run(12, 'mod', 'what-changed', 'hook revised', '[]', oldIso, null, null, 2, null, 'archived', 'agent', 'hook', null);
  insObs.run(13, 'mod', 'what-changed', 'hook protected tag', '["security","Pinned"]', oldIso, null, null, 1, null, 'resolved', 'agent', 'hook', null);
  insObs.run(14, 'mod', 'what-changed', 'hook within 14d grace period', '[]', oldIso, recentIso, null, 1, null, 'resolved', 'agent', 'hook', null);
  insObs.run(15, 'mod', 'what-changed', 'hook unparseable timestamp', '[]', 'invalid-ts', null, null, 1, null, 'archived', 'agent', 'hook', null);
  insObs.run(16, 'mod', 'what-changed', 'hook non-agent source', '[]', oldIso, null, null, 1, null, 'resolved', 'manual', 'hook', null);
  // Protected by active cross-table references (in-use memories!)
  insObs.run(17, 'mod', 'what-changed', 'hook in active session', '[]', oldIso, null, null, 1, 'sess-live', 'resolved', 'agent', 'hook', null);
  insObs.run(18, 'mod', 'what-changed', 'hook backing knowledge claim', '[]', oldIso, null, null, 1, null, 'archived', 'agent', 'hook', null);
  insObs.run(19, 'mod', 'what-changed', 'hook backing long-term memory', '[]', oldIso, null, null, 1, null, 'resolved', 'agent', 'hook', null);
  insObs.run(20, 'mod', 'what-changed', 'hook with verified evidence card', '[]', oldIso, null, null, 1, null, 'archived', 'agent', 'hook', null);
  insObs.run(21, 'mod', 'what-changed', 'hook boosted by feedback', '[]', oldIso, null, null, 1, null, 'resolved', 'agent', 'hook', null);
  insObs.run(22, 'mod', 'what-changed', 'hook promoted to mini_skill', '[]', oldIso, null, null, 1, null, 'archived', 'agent', 'hook', null);
  insObs.run(23, 'mod', 'what-changed', 'hook linked to media asset', '[]', oldIso, null, null, 1, null, 'resolved', 'agent', 'hook', null);
  insObs.run(24, 'mod', 'what-changed', 'hook referenced by task continuity', '[]', oldIso, null, null, 1, null, 'archived', 'agent', 'hook', null);
  insObs.run(25, 'mod', 'what-changed', 'hook with malformed updatedAt despite old createdAt', '[]', oldIso, 'bad-updated-at', null, 1, null, 'resolved', 'agent', 'hook', null);
  insObs.run(26, 'mod', 'what-changed', 'hook indirectly referenced via evidence_cards.id', '[]', oldIso, null, null, 1, null, 'archived', 'agent', 'hook', null);
  insObs.run(27, 'mod', 'what-changed', 'hook saved in active compaction checkpoint', '[]', oldIso, null, null, 1, null, 'resolved', 'agent', 'hook', null);
  insObs.run(28, 'mod', 'what-changed', 'hook referenced via kind=card prefix', '[]', oldIso, null, null, 1, null, 'archived', 'agent', 'hook', null);
  insObs.run(29, 'mod', 'what-changed', 'hook referenced via custom kind obs prefix', '[]', oldIso, null, null, 1, null, 'resolved', 'agent', 'hook', null);

  db.prepare("INSERT INTO sessions VALUES ('sess-live', 'active'), ('sess-done', 'completed')").run();
  db.prepare("INSERT INTO knowledge_claim_evidence VALUES ('kce-18', 'observation', 'observation:18'), ('kce-26', 'evidence_card', 'ec-opaque-26'), ('kce-28', 'card', 'card:ec-card-28'), ('kce-29', 'custom', 'obs:29'), ('kce-bare-nonobs', 'code', '5')").run();
  db.prepare("INSERT INTO long_term_memory_evidence VALUES ('ltm-19', 'observation', 'obs:19')").run();
  db.prepare("INSERT INTO evidence_cards VALUES ('ec-1', 'observation', '1', 'unverified'), ('ec-5', 'observation', '5', 'unverified'), ('ec-6', 'observation', '6', 'unverified'), ('ec-20', 'observation', '20', 'verified'), ('ec-opaque-26', 'observation', '26', 'unverified'), ('ec-card-28', 'observation', '28', 'unverified'), ('ec-nonnum', 'observation', 'non-numeric', 'unverified')").run();
  db.prepare("INSERT INTO memory_feedback_states VALUES ('p1', 'observation', '21', 1.35, 'active')").run();
  db.prepare("INSERT INTO mini_skills VALUES (1, '[22]')").run();
  db.prepare("INSERT INTO media_asset_links VALUES ('mal-23', 23)").run();
  db.prepare("INSERT INTO task_continuity_events VALUES ('tce-24', NULL, '[\"observation:24\"]')").run();
  db.prepare("INSERT INTO compaction_checkpoints VALUES ('cc-active', 'active', '{\"savedObsIds\":[27]}', 'resume')").run();
  db.prepare("INSERT INTO observation_code_refs VALUES ('r-1', 1), ('r-5', 5), ('r-6', 6), ('r-18', 18)").run();

  // Snapshots & cross-FK edges: s0 pinned by active knowledge_pages -> kept; s1 unpinned -> pruned alongside cross-snapshot/NULL-snapshot/cross-project FK edges
  db.prepare("INSERT INTO code_state_snapshots VALUES ('s0', 'p1', '2026-11-30T00:00:00Z', NULL), ('s1', 'p1', '2026-12-01T00:00:00Z', 's0'), ('s2', 'p1', '2026-12-02T00:00:00Z', 's1'), ('s3', 'p1', '2026-12-03T00:00:00Z', 's2'), ('s4', 'p1', '2026-12-04T00:00:00Z', 's3'), ('su', '__unresolved__', '2026-12-04T00:00:00Z', NULL)").run();
  db.prepare("INSERT INTO knowledge_pages VALUES ('kp-1', 's0', 'active')").run();
  db.prepare("INSERT INTO code_files VALUES ('f-ok', 'p1', 'src/a.mjs', 's4'), ('f-old', 'p1', 'src/old.mjs', 's1'), ('f-tmp', 'p1', 'tests/.tmp-engine/t.mjs', 's4'), ('f-unres', '__unresolved__', 'x.mjs', 'su')").run();
  db.prepare("INSERT INTO code_symbols VALUES ('sym-ok', 'p1', 'f-ok', 's4', 0), ('sym-old', 'p1', 'f-old', 's1', 0), ('sym-tmp', 'p1', 'f-tmp', 's4', 0), ('sym-unres', '__unresolved__', 'f-unres', 'su', 0), ('sym-stale', 'p1', 'f-ok', 's4', 1)").run();
  db.prepare("INSERT INTO code_edges VALUES ('e-ok', 'p1', 'f-ok', 'f-ok', 'sym-ok', 'sym-ok', 's4'), ('e-old', 'p1', 'f-old', 'f-old', 'sym-old', 'sym-old', 's1'), ('e-old-nullsnap', 'p1', 'f-ok', 'f-ok', 'sym-old', 'sym-ok', NULL), ('e-tmp-cross', 'p1', 'f-ok', 'f-ok', 'sym-tmp', 'sym-ok', 's4'), ('e-unres-cross', 'p1', 'f-ok', 'f-ok', 'sym-ok', 'sym-unres', 's4'), ('e-unres', '__unresolved__', 'f-ok', 'f-ok', 'sym-ok', 'sym-ok', NULL), ('e-stale', 'p1', 'f-ok', 'f-ok', 'sym-stale', 'sym-ok', 's4')").run();
  db.prepare('INSERT INTO maintenance_jobs VALUES (?, ?, ?, ?, ?)').run('j-fail', 'claim-derive', 'failed', null, now);
  db.prepare('INSERT INTO maintenance_jobs VALUES (?, ?, ?, ?, ?)').run('j-pending', 'vector-backfill', 'pending', null, now);
  db.close();

  // Fail-closed unit checks:
  // (a) schema missing timestamp columns refuses to prune when hookMinAgeDays > 0
  const strippedDb = new DatabaseSync(':memory:');
  strippedDb.exec("CREATE TABLE observations (id INTEGER PRIMARY KEY, status TEXT, sourceDetail TEXT); INSERT INTO observations VALUES (1, 'archived', 'hook');");
  const strippedSel = collectPrunableHookObservations(strippedDb, { nowMs: now, hookMinAgeDays: 14 });
  assert.deepEqual(strippedSel.prunableIds, []);
  assert.equal(strippedSel.reasonCounts.missingTimestampSchema, 1);
  strippedDb.close();

  // (b) evidence_cards missing verification column fails closed and protects all observations in evidence_cards
  const noVerifyDb = new DatabaseSync(':memory:');
  noVerifyDb.exec(`
    CREATE TABLE observations (id INTEGER PRIMARY KEY, status TEXT, sourceDetail TEXT, createdAt TEXT);
    CREATE TABLE evidence_cards (id TEXT PRIMARY KEY, candidate_kind TEXT, candidate_id TEXT);
    INSERT INTO observations VALUES (10, 'archived', 'hook', '${oldIso}');
    INSERT INTO evidence_cards VALUES ('ec-10', 'observation', '10');
  `);
  const noVerifySel = collectPrunableHookObservations(noVerifyDb, { nowMs: now, hookMinAgeDays: 14 });
  assert.deepEqual(noVerifySel.prunableIds, []);
  assert.equal(noVerifySel.reasonCounts.referencedInUse, 1);
  noVerifyDb.close();

  const pruneScript = path.join(ROOT, 'templates', 'memorix', 'prune-snapshots.mjs');
  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
  for (const key of Object.keys(env)) {
    if (key.startsWith('MEMORIX_')) delete env[key];
  }

  // 0) Missing DB error is logged to --log-file before exiting non-zero
  const missingHome = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-missing-db-'));
  const missingLog = path.join(missingHome, 'missing.log');
  const resMissing = spawnSync(process.execPath, [pruneScript, '--mode', 'daily', '--log-file', missingLog], {
    encoding: 'utf8',
    env: { ...env, HOME: missingHome, USERPROFILE: missingHome },
    timeout: 15000
  });
  assert.equal(resMissing.status, 1);
  assert.ok(fs.existsSync(missingLog));
  assert.match(fs.readFileSync(missingLog, 'utf8'), /\[error\] Database not found:/);

  // 1) Daily mode: cleans codegraph garbage + failed jobs + unpinned old snapshots, keeps pinned s0 & ALL 24 observations untouched
  const resDaily = spawnSync(process.execPath, [pruneScript, '--mode', 'daily', '--log-file', logPath], { encoding: 'utf8', env, timeout: 15000 });
  assert.equal(resDaily.status, 0, resDaily.stderr || resDaily.stdout);
  assert.ok(fs.existsSync(logPath));
  assert.match(fs.readFileSync(logPath, 'utf8'), /Mode: daily/);

  const dbAfterDaily = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(dbAfterDaily.prepare('SELECT COUNT(*) AS n FROM observations').get().n, 29, 'Daily mode must leave all observations untouched');
    assert.deepEqual(dbAfterDaily.prepare('SELECT id FROM code_state_snapshots ORDER BY id').all().map((r) => r.id), ['s0', 's2', 's3', 's4']);
    assert.deepEqual(dbAfterDaily.prepare('SELECT id FROM code_files ORDER BY id').all().map((r) => r.id), ['f-ok']);
    assert.deepEqual(dbAfterDaily.prepare('SELECT id FROM code_symbols ORDER BY id').all().map((r) => r.id), ['sym-ok']);
    assert.deepEqual(dbAfterDaily.prepare('SELECT id FROM code_edges ORDER BY id').all().map((r) => r.id), ['e-ok']);
    assert.deepEqual(dbAfterDaily.prepare('SELECT id FROM maintenance_jobs ORDER BY id').all().map((r) => r.id), ['j-pending']);
  } finally {
    dbAfterDaily.close();
  }

  // 2) Weekly mode (--no-manage-service --no-trash-stale-files): prunes ONLY old, unreferenced, low-value hook obs (5, 6); preserves ALL 27 protected & in-use memories!
  const resWeekly = spawnSync(
    process.execPath,
    [pruneScript, '--mode', 'weekly', '--no-manage-service', '--no-trash-stale-files', '--log-file', logPath],
    { encoding: 'utf8', env, timeout: 15000 }
  );
  assert.equal(resWeekly.status, 0, resWeekly.stderr || resWeekly.stdout);
  assert.match(resWeekly.stdout, /VACUUM: OK/);
  assert.match(resWeekly.stdout, /eligible=2, protectedByGuards=23/);

  const dbAfterWeekly = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const remainingIds = dbAfterWeekly.prepare('SELECT id FROM observations ORDER BY id').all().map((r) => r.id);
    assert.deepEqual(
      remainingIds,
      [1, 2, 3, 4, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29],
      'Weekly mode must preserve every active, non-hook, immune, high-value, recent, and in-use observation'
    );
    assert.deepEqual(
      dbAfterWeekly.prepare('SELECT id FROM evidence_cards ORDER BY id').all().map((r) => r.id),
      ['ec-1', 'ec-20', 'ec-card-28', 'ec-nonnum', 'ec-opaque-26']
    );
    assert.deepEqual(
      dbAfterWeekly.prepare('SELECT id FROM observation_code_refs ORDER BY id').all().map((r) => r.id),
      ['r-1', 'r-18']
    );
    assert.equal(
      dbAfterWeekly.prepare("SELECT value FROM meta WHERE key = 'storage_generation'").get().value,
      '11',
      'Weekly hook pruning must bump storage_generation'
    );
  } finally {
    dbAfterWeekly.close();
  }
});

test('installMaintenanceSchedule generates Windows VBS + Scheduled Task (with schtasks fallback), macOS plist, and Linux systemd timer', () => {
  const box = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-sched-'));
  const pruneScript = path.join(box, '.memorix', 'prune-snapshots.mjs');

  // Windows: Register-ScheduledTask succeeds
  const calls = [];
  const winRes = installMaintenanceSchedule(box, 'C:\\nvm4w\\nodejs\\node.exe', pruneScript, false, {
    platform: 'win32',
    registerOsTask: true,
    spawnFn: (cmd, args, opts) => {
      calls.push({ cmd, args, vbsEnv: opts?.env?.MEMORIX_MAINT_VBS });
      return { status: 0, stdout: '', stderr: '' };
    }
  });
  assert.equal(winRes.registered, true);
  assert.ok(fs.existsSync(winRes.wrapperPath));
  const vbs = fs.readFileSync(winRes.wrapperPath, 'utf8');
  assert.match(vbs, /rc = WshShell\.Run\(.*--mode auto --log-file.*", 0, True\)/);
  assert.match(vbs, /WScript\.Quit rc/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'powershell');
  assert.equal(calls[0].vbsEnv, winRes.wrapperPath);
  assert.match(calls[0].args.join(' '), /\/\/B \/\/Nologo/);

  // Windows: Register-ScheduledTask fails -> falls back to schtasks
  const fbCalls = [];
  const fbRes = installMaintenanceSchedule(box, 'C:\\nvm4w\\nodejs\\node.exe', pruneScript, false, {
    platform: 'win32',
    registerOsTask: true,
    spawnFn: (cmd, args) => {
      fbCalls.push({ cmd, args });
      if (cmd === 'powershell') return { status: 1, stderr: 'access denied' };
      return { status: 0, stdout: 'SUCCESS', stderr: '' };
    }
  });
  assert.equal(fbRes.registered, true);
  assert.deepEqual(fbCalls.map((c) => c.cmd), ['powershell', 'schtasks']);
  assert.match(fbCalls[1].args.join(' '), /wscript\.exe \/\/B \/\/Nologo/);

  // restartServiceViaEnsure falls back to memorix background start when ensure-serve-http.mjs is absent
  const restartBox = fs.mkdtempSync(path.join(TMP_ROOT, 'memorix-restart-fb-'));
  const restartLogs = [];
  const restartSpawns = [];
  const prevHydrationThreshold = process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
  const prevFastembedCacheDir = process.env.MEMORIX_FASTEMBED_CACHE_DIR;
  let restarted;
  try {
    delete process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
    delete process.env.MEMORIX_FASTEMBED_CACHE_DIR;
    restarted = restartServiceViaEnsure(restartBox, 3219, (m) => restartLogs.push(m), {
      locateCliFn: () => '/fake/memorix/dist/cli/index.js',
      spawnFn: (cmd, args, opts) => {
        restartSpawns.push({ cmd, args, cwd: opts?.cwd, env: opts?.env });
        return { status: 0, stdout: '', stderr: '' };
      }
    });
  } finally {
    if (prevHydrationThreshold === undefined) delete process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
    else process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = prevHydrationThreshold;
    if (prevFastembedCacheDir === undefined) delete process.env.MEMORIX_FASTEMBED_CACHE_DIR;
    else process.env.MEMORIX_FASTEMBED_CACHE_DIR = prevFastembedCacheDir;
  }
  assert.equal(restarted, true);
  assert.equal(restartSpawns.length, 1);
  assert.deepEqual(restartSpawns[0].args, ['/fake/memorix/dist/cli/index.js', 'background', 'start', '--port', '3219']);
  assert.equal(restartSpawns[0].env.MEMORIX_HTTP_PORT, '3219');
  assert.equal(restartSpawns[0].env.MEMORIX_ORAMA_HYDRATION_THRESHOLD, '1');
  assert.equal(restartSpawns[0].env.MEMORIX_FASTEMBED_CACHE_DIR, path.join(restartBox, '.memorix', 'models'));

  const missingRestartLogs = [];
  const restartMissing = restartServiceViaEnsure(restartBox, 3219, (m) => missingRestartLogs.push(m), {
    locateCliFn: () => ''
  });
  assert.equal(restartMissing, false);
  assert.ok(missingRestartLogs.some((l) => l.includes('[warn] Cannot restart serve-http')));

  // macOS LaunchAgent: registerOsTask=false writes escaped XML plist without calling launchctl
  const macCalls = [];
  const macUnreg = installMaintenanceSchedule(box, '/opt/node&co/bin/node', pruneScript, false, {
    platform: 'darwin',
    registerOsTask: false,
    spawnFn: (cmd, args) => { macCalls.push([cmd, ...args]); return { status: 0 }; }
  });
  assert.equal(macUnreg.registered, false);
  assert.equal(macCalls.length, 0);
  assert.ok(fs.existsSync(macUnreg.wrapperPath));
  const macXml = fs.readFileSync(macUnreg.wrapperPath, 'utf8');
  assert.match(macXml, /com\.memorix\.maintenance/);
  assert.match(macXml, /\/opt\/node&amp;co\/bin\/node/);
  assert.match(macXml, /<key>AbandonProcessGroup<\/key><true\/>/);

  // macOS LaunchAgent: registerOsTask=true loads via launchctl bootout + bootstrap (with load -w fallback)
  const macReg = installMaintenanceSchedule(box, '/usr/local/bin/node', pruneScript, false, {
    platform: 'darwin',
    registerOsTask: true,
    uid: 501,
    spawnFn: (cmd, args) => { macCalls.push([cmd, ...args]); return { status: 0, stdout: '', stderr: '' }; }
  });
  assert.equal(macReg.registered, true);
  assert.deepEqual(macCalls.map((c) => c.slice(0, 2)), [['launchctl', 'bootout'], ['launchctl', 'bootstrap']]);

  // Linux systemd user timer: registerOsTask=false writes escaped ExecStart without calling systemctl
  const linCalls = [];
  const linUnreg = installMaintenanceSchedule(box, '/opt/100%/bin/node', pruneScript, false, {
    platform: 'linux',
    registerOsTask: false,
    spawnFn: (cmd, args) => { linCalls.push([cmd, ...args]); return { status: 0 }; }
  });
  assert.equal(linUnreg.registered, false);
  assert.equal(linCalls.length, 0);
  assert.ok(fs.existsSync(linUnreg.wrapperPath));
  const linService = fs.readFileSync(path.join(box, '.config', 'systemd', 'user', 'memorix-maintenance.service'), 'utf8');
  assert.match(linService, /\/opt\/100%%\/bin\/node/);
  assert.match(linService, /KillMode=process/);
  assert.match(fs.readFileSync(linUnreg.wrapperPath, 'utf8'), /OnCalendar=\*-\*-\* 03:00:00/);

  // Linux systemd user timer: registerOsTask=true runs daemon-reload + enable --now
  const linReg = installMaintenanceSchedule(box, '/usr/bin/node', pruneScript, false, {
    platform: 'linux',
    registerOsTask: true,
    spawnFn: (cmd, args) => { linCalls.push([cmd, ...args]); return { status: 0, stdout: '', stderr: '' }; }
  });
  assert.equal(linReg.registered, true);
  assert.deepEqual(linCalls, [
    ['systemctl', '--user', 'daemon-reload'],
    ['systemctl', '--user', 'enable', '--now', 'memorix-maintenance.timer']
  ]);

  // Linux systemd user timer: systemctl failure returns registered=false
  const linFail = installMaintenanceSchedule(box, '/usr/bin/node', pruneScript, false, {
    platform: 'linux',
    registerOsTask: true,
    spawnFn: () => ({ status: 1, stderr: 'Failed to connect to bus' })
  });
  assert.equal(linFail.registered, false);
});
