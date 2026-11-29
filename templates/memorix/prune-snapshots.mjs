import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const rawKeep = Number(process.env.MEMORIX_KEEP_SNAPSHOTS ?? 5);
const KEEP_PER_PROJECT = Number.isInteger(rawKeep) && rawKeep >= 1 ? rawKeep : 5;
const DRY_RUN = process.argv.includes('--dry-run');

function locateBetterSqlite3() {
  let realNode = process.execPath;
  try { realNode = fs.realpathSync(process.execPath); } catch {}
  const roots = new Set();
  for (const bin of [process.execPath, realNode]) {
    const d = path.dirname(bin);
    roots.add(path.join(d, 'node_modules'));
    roots.add(path.resolve(d, '..', 'lib', 'node_modules'));
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    roots.add(path.join(appData, 'npm', 'node_modules'));
  } else {
    roots.add('/opt/homebrew/lib/node_modules');
    roots.add('/usr/local/lib/node_modules');
  }
  const probeRoots = (rootList) => {
    for (const root of rootList) {
      for (const rel of [path.join('memorix', 'node_modules', 'better-sqlite3'), 'better-sqlite3']) {
        const p = path.join(root, rel);
        if (fs.existsSync(p)) return p;
      }
    }
    return '';
  };
  const found = probeRoots(roots);
  if (found) return found;
  try {
    const res = process.platform === 'win32'
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd root -g'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
      : spawnSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 5000 });
    const out = (res.stdout || '').trim();
    if (res.status === 0 && out) {
      return probeRoots([out]);
    }
  } catch {}
  return '';
}

async function openDatabase(dbPath) {
  const sqlitePath = locateBetterSqlite3();
  if (sqlitePath) {
    let db = null;
    try {
      const require = createRequire(import.meta.url);
      const Database = require(sqlitePath);
      db = new Database(dbPath);
      db.pragma('busy_timeout = 10000');
      db.pragma('foreign_keys = ON');
      return {
        prepare: (sql) => db.prepare(sql),
        exec: (sql) => db.exec(sql),
        runTransaction: (fn) => db.transaction(fn)(),
        walCheckpointTruncate: () => db.pragma('wal_checkpoint(TRUNCATE)'),
        close: () => db.close()
      };
    } catch {
      try { db?.close?.(); } catch {}
    }
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON;');
  return {
    prepare: (sql) => db.prepare(sql),
    exec: (sql) => db.exec(sql),
    runTransaction: (fn) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        fn();
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        throw err;
      }
    },
    walCheckpointTruncate: () => db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all(),
    close: () => db.close()
  };
}

function isEmbeddingOffInConfig(configPath) {
  try {
    if (!fs.existsSync(configPath)) return false;
    const raw = fs.readFileSync(configPath, 'utf8');
    let inEmbedding = false;
    for (const line of raw.split(/\r?\n/)) {
      const noComment = line.replace(/#.*$/, '').trim();
      if (!noComment) continue;
      const header = noComment.match(/^\[([^\]]+)\]$/);
      if (header) {
        inEmbedding = header[1].trim().toLowerCase() === 'embedding';
        continue;
      }
      if (inEmbedding && /^provider\s*=\s*["']off["']$/i.test(noComment)) {
        return true;
      }
    }
  } catch {}
  return false;
}

const homeDir = process.platform === 'win32'
  ? (process.env.USERPROFILE || process.env.HOME || os.homedir())
  : (process.env.HOME || os.homedir());
const dbPath = path.join(homeDir, '.memorix', 'data', 'memorix.db');
if (!fs.existsSync(dbPath)) {
  console.error('Database not found:', dbPath);
  process.exit(1);
}

const sizeMB = (p) => (fs.existsSync(p) ? +(fs.statSync(p).size / (1024 * 1024)).toFixed(2) : 0);
const beforeDbMB = sizeMB(dbPath);
const beforeWalMB = sizeMB(`${dbPath}-wal`);

const db = await openDatabase(dbPath);

const obsBefore = db.prepare('SELECT COUNT(*) AS n FROM observations').get().n;
const snapsBefore = db.prepare('SELECT COUNT(*) AS n FROM code_state_snapshots').get().n;
const filesBefore = db.prepare('SELECT COUNT(*) AS n FROM code_state_snapshot_files').get().n;

const hasTable = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const hasCodeFiles = hasTable('code_files');
const hasCodeSymbols = hasTable('code_symbols');
const hasCodeEdges = hasTable('code_edges');
const hasMaintenanceJobs = hasTable('maintenance_jobs');

const configPath = path.join(homeDir, '.memorix', 'config.toml');
const embeddingOff = isEmbeddingOffInConfig(configPath);
const nowMs = Date.now();
const completedCutoffMs = nowMs - 7 * 24 * 60 * 60 * 1000;

const toDelete = db.prepare(`
  WITH ranked AS (
    SELECT id, projectId,
      ROW_NUMBER() OVER (PARTITION BY projectId ORDER BY indexedAt DESC, rowid DESC) AS rn
    FROM code_state_snapshots
  )
  SELECT id FROM ranked WHERE rn > ?
`).all(KEEP_PER_PROJECT).map((r) => r.id);

const staleTempPathsCount = hasCodeFiles
  ? db.prepare("SELECT COUNT(*) AS n FROM code_files WHERE path LIKE '%/.tmp-engine/%' OR path LIKE '%\\.tmp-engine\\%' OR path LIKE 'tests/.tmp-engine/%'").get().n
  : 0;

const staleJobsWhere = `
  status = 'failed'
  OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < ?))
  OR (status = 'completed' AND updated_at < ?)
  ${embeddingOff ? "OR (kind = 'vector-backfill' AND status IN ('pending', 'retry'))" : ''}
`;
const staleJobsCount = hasMaintenanceJobs
  ? db.prepare(`SELECT COUNT(*) AS n FROM maintenance_jobs WHERE ${staleJobsWhere}`).get(nowMs, completedCutoffMs).n
  : 0;

console.log(`Observations: ${obsBefore} (untouched)`);
console.log(`Snapshots: ${snapsBefore} | Snapshot files: ${filesBefore}`);
console.log(`Old snapshots to prune (keep latest ${KEEP_PER_PROJECT}/project): ${toDelete.length}`);
if (staleTempPathsCount > 0) console.log(`Stale temp code_files to prune (.tmp-engine): ${staleTempPathsCount}`);
if (staleJobsCount > 0) console.log(`Stale maintenance_jobs to prune: ${staleJobsCount}`);
console.log(`Size before: db=${beforeDbMB} MB, wal=${beforeWalMB} MB`);

try {
  if (!DRY_RUN) {
    db.runTransaction(() => {
      if (toDelete.length > 0) {
        const delSet = new Set(toDelete);
        const clearStmt = db.prepare('UPDATE code_state_snapshots SET previousSnapshotId = NULL WHERE previousSnapshotId = ?');
        for (const id of delSet) clearStmt.run(id);
        const delStmt = db.prepare('DELETE FROM code_state_snapshots WHERE id = ?');
        for (const id of toDelete) delStmt.run(id);
      }
      if (hasCodeFiles && staleTempPathsCount > 0) {
        db.exec('CREATE TEMP TABLE IF NOT EXISTS _prune_tmp_fids (id TEXT PRIMARY KEY)');
        db.exec('DELETE FROM _prune_tmp_fids');
        db.exec("INSERT OR IGNORE INTO _prune_tmp_fids (id) SELECT id FROM code_files WHERE path LIKE '%/.tmp-engine/%' OR path LIKE '%\\.tmp-engine\\%' OR path LIKE 'tests/.tmp-engine/%'");
        if (hasCodeEdges) {
          db.exec('DELETE FROM code_edges WHERE fromFileId IN (SELECT id FROM _prune_tmp_fids) OR toFileId IN (SELECT id FROM _prune_tmp_fids)');
        }
        if (hasCodeSymbols) {
          db.exec('DELETE FROM code_symbols WHERE fileId IN (SELECT id FROM _prune_tmp_fids)');
        }
        db.exec('DELETE FROM code_files WHERE id IN (SELECT id FROM _prune_tmp_fids)');
        db.exec('DROP TABLE IF EXISTS _prune_tmp_fids');
      }
      if (hasCodeSymbols) {
        db.prepare('DELETE FROM code_symbols WHERE snapshotId IS NOT NULL AND snapshotId NOT IN (SELECT id FROM code_state_snapshots)').run();
      }
      if (hasCodeEdges) {
        db.prepare('DELETE FROM code_edges WHERE snapshotId IS NOT NULL AND snapshotId NOT IN (SELECT id FROM code_state_snapshots)').run();
      }
      if (hasCodeFiles) {
        db.prepare('DELETE FROM code_files WHERE snapshotId IS NOT NULL AND snapshotId NOT IN (SELECT id FROM code_state_snapshots)').run();
      }
      if (hasMaintenanceJobs && staleJobsCount > 0) {
        db.prepare(`DELETE FROM maintenance_jobs WHERE ${staleJobsWhere}`).run(nowMs, completedCutoffMs);
      }
    });
  }

  const obsAfter = db.prepare('SELECT COUNT(*) AS n FROM observations').get().n;
  const snapsAfter = db.prepare('SELECT COUNT(*) AS n FROM code_state_snapshots').get().n;
  const filesAfter = db.prepare('SELECT COUNT(*) AS n FROM code_state_snapshot_files').get().n;
  if (obsAfter < obsBefore) {
    console.error(`SAFETY CHECK FAILED: observations decreased ${obsBefore} -> ${obsAfter}`);
    process.exitCode = 2;
  } else {
    console.log(`After prune: observations=${obsAfter}, snapshots=${snapsAfter}, snapshot_files=${filesAfter}`);

    if (!DRY_RUN) {
      try {
        db.exec('VACUUM');
        console.log('VACUUM: OK');
      } catch (e) {
        console.warn('VACUUM skipped (DB busy — close running memorix/agent processes and re-run):', e.message);
      }
      try {
        const ck = db.walCheckpointTruncate();
        console.log('WAL checkpoint:', JSON.stringify(ck));
      } catch (e) {
        console.warn('WAL checkpoint skipped:', e.message);
      }
    }
  }
} finally {
  db.close();
}

console.log(`Size after: db=${sizeMB(dbPath)} MB, wal=${sizeMB(`${dbPath}-wal`)} MB`);
