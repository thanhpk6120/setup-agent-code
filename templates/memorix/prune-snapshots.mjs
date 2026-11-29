import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const rawKeep = Number(process.env.MEMORIX_KEEP_SNAPSHOTS ?? 5);
const KEEP_PER_PROJECT = Number.isInteger(rawKeep) && rawKeep >= 1 ? rawKeep : 5;
const DRY_RUN = process.argv.includes('--dry-run');

const nodeBin = fs.realpathSync(process.execPath);
const nodeDir = path.dirname(nodeBin);
const sqliteCandidates = [
  path.join(nodeDir, 'node_modules', 'memorix', 'node_modules', 'better-sqlite3'),
  path.join(nodeDir, 'node_modules', 'better-sqlite3'),
  path.resolve(nodeDir, '..', 'lib', 'node_modules', 'memorix', 'node_modules', 'better-sqlite3')
];
const sqlitePath = sqliteCandidates.find((p) => fs.existsSync(p));
if (!sqlitePath) {
  console.error('Cannot find better-sqlite3 near', nodeDir);
  process.exit(1);
}

const require = createRequire(import.meta.url);
const Database = require(sqlitePath);

const dbPath = path.join(os.homedir(), '.memorix', 'data', 'memorix.db');
if (!fs.existsSync(dbPath)) {
  console.error('Database not found:', dbPath);
  process.exit(1);
}

const sizeMB = (p) => (fs.existsSync(p) ? +(fs.statSync(p).size / (1024 * 1024)).toFixed(2) : 0);
const beforeDbMB = sizeMB(dbPath);
const beforeWalMB = sizeMB(`${dbPath}-wal`);

const db = new Database(dbPath);
db.pragma('busy_timeout = 10000');
db.pragma('foreign_keys = ON');

const obsBefore = db.prepare('SELECT COUNT(*) AS n FROM observations').get().n;
const snapsBefore = db.prepare('SELECT COUNT(*) AS n FROM code_state_snapshots').get().n;
const filesBefore = db.prepare('SELECT COUNT(*) AS n FROM code_state_snapshot_files').get().n;

const hasTable = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const hasCodeFiles = hasTable('code_files');
const hasCodeSymbols = hasTable('code_symbols');
const hasCodeEdges = hasTable('code_edges');
const hasMaintenanceJobs = hasTable('maintenance_jobs');

const configPath = path.join(os.homedir(), '.memorix', 'config.toml');
let embeddingOff = false;
try {
  if (fs.existsSync(configPath)) {
    const cfgRaw = fs.readFileSync(configPath, 'utf8');
    embeddingOff = /\[embedding\][\s\S]*?provider\s*=\s*"off"/i.test(cfgRaw);
  }
} catch {}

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
const staleJobsCount = hasMaintenanceJobs
  ? db.prepare(`
      SELECT COUNT(*) AS n FROM maintenance_jobs
      WHERE status IN ('failed', 'running')
        OR (status = 'completed' AND updated_at < ?)
        ${embeddingOff ? "OR (kind = 'vector-backfill' AND status IN ('pending', 'retry'))" : ''}
    `).get(Date.now() - 7 * 24 * 60 * 60 * 1000).n
  : 0;

console.log(`Observations: ${obsBefore} (untouched)`);
console.log(`Snapshots: ${snapsBefore} | Snapshot files: ${filesBefore}`);
console.log(`Old snapshots to prune (keep latest ${KEEP_PER_PROJECT}/project): ${toDelete.length}`);
if (staleTempPathsCount > 0) console.log(`Stale temp code_files to prune (.tmp-engine): ${staleTempPathsCount}`);
if (staleJobsCount > 0) console.log(`Stale maintenance_jobs to prune: ${staleJobsCount}`);
console.log(`Size before: db=${beforeDbMB} MB, wal=${beforeWalMB} MB`);

try {
  if (!DRY_RUN) {
    const tx = db.transaction(() => {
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
        db.prepare(`
          DELETE FROM maintenance_jobs
          WHERE status IN ('failed', 'running')
            OR (status = 'completed' AND updated_at < ?)
            ${embeddingOff ? "OR (kind = 'vector-backfill' AND status IN ('pending', 'retry'))" : ''}
        `).run(Date.now() - 7 * 24 * 60 * 60 * 1000);
      }
    });
    tx();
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
        const ck = db.pragma('wal_checkpoint(TRUNCATE)');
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
