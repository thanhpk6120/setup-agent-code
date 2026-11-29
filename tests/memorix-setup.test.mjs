import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as U from '../core/lib/util.mjs';
import { patchMemorixHybridSupport } from '../scripts/setup-memorix.mjs';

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

test('patchMemorixHybridSupport applies all 4 fastembed/hybrid patches cleanly, produces valid JS, and is idempotent', () => {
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
`;
  const targetFile = path.join(fakePkg, 'dist', 'cli', 'index.js');
  fs.writeFileSync(targetFile, sampleDist, 'utf8');

  // Dry run must not mutate file
  const dryRes = patchMemorixHybridSupport(fakePkg, { dryRun: true });
  assert.equal(dryRes.patched, 1);
  assert.equal(fs.readFileSync(targetFile, 'utf8'), sampleDist);

  // Real patch applies all 4 fixes
  const res1 = patchMemorixHybridSupport(fakePkg);
  assert.equal(res1.patched, 1);
  const patched = fs.readFileSync(targetFile, 'utf8');
  assert.match(patched, /MEMORIX_FASTEMBED_CACHE_DIR/);
  assert.match(patched, /embeddingEnabled \|\| !isEmbeddingExplicitlyDisabled\(\)/);
  assert.match(patched, /await resetDb\(\); await getDb\(\);/);
  assert.match(patched, /Qdrant_bge-small-en-v1\.5-onnx-Q/);

  // Must remain syntactically valid JavaScript
  const syntaxCheck = spawnSync(process.execPath, ['--check', targetFile], { encoding: 'utf8' });
  assert.equal(syntaxCheck.status, 0, syntaxCheck.stderr);

  // Idempotent on second run
  const res2 = patchMemorixHybridSupport(fakePkg);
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
