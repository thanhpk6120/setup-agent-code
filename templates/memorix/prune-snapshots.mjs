import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROTECTED_CONCEPT_TAGS = new Set(['keep', 'important', 'pinned', 'critical']);
export const PROTECTED_OBS_TYPES = new Set(['decision', 'gotcha', 'trade-off', 'reasoning', 'why-it-exists']);

const parseNonEmptyNumber = (v) => (v != null && String(v).trim() !== '' ? Number(v) : NaN);

function parseArgs(argv) {
  const opts = {
    mode: '',
    dryRun: false,
    pruneHooks: null,
    trashStaleFiles: null,
    vacuum: null,
    manageService: null,
    logFile: '',
    keepSnapshots: null,
    minAgeDays: 7,
    hookMinAgeDays: null,
    dayOfWeek: null
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--mode' && argv[i + 1]) opts.mode = String(argv[++i]).toLowerCase();
    else if (a === '--prune-hooks') opts.pruneHooks = true;
    else if (a === '--no-prune-hooks') opts.pruneHooks = false;
    else if (a === '--trash-stale-files') opts.trashStaleFiles = true;
    else if (a === '--no-trash-stale-files') opts.trashStaleFiles = false;
    else if (a === '--vacuum') opts.vacuum = true;
    else if (a === '--no-vacuum') opts.vacuum = false;
    else if (a === '--manage-service') opts.manageService = true;
    else if (a === '--no-manage-service') opts.manageService = false;
    else if (a === '--log-file' && argv[i + 1]) opts.logFile = argv[++i];
    else if (a === '--keep-snapshots' && argv[i + 1] !== undefined) opts.keepSnapshots = parseNonEmptyNumber(argv[++i]);
    else if (a === '--min-age-days' && argv[i + 1] !== undefined) opts.minAgeDays = parseNonEmptyNumber(argv[++i]);
    else if (a === '--hook-min-age-days' && argv[i + 1] !== undefined) opts.hookMinAgeDays = parseNonEmptyNumber(argv[++i]);
    else if (a === '--day-of-week' && argv[i + 1] !== undefined) opts.dayOfWeek = parseNonEmptyNumber(argv[++i]);
  }
  return opts;
}

export function resolveEffectiveOptions(argv, { now = new Date(), env = process.env } = {}) {
  const parsed = parseArgs(argv);
  const rawMode = parsed.mode || 'legacy';
  if (!['legacy', 'auto', 'daily', 'weekly'].includes(rawMode)) {
    throw new Error(`Invalid --mode "${parsed.mode}". Expected one of: auto, daily, weekly.`);
  }
  const dow = Number.isInteger(parsed.dayOfWeek) && parsed.dayOfWeek >= 0 && parsed.dayOfWeek <= 6
    ? parsed.dayOfWeek
    : now.getDay();
  const effectiveMode = rawMode === 'auto' ? (dow === 0 ? 'weekly' : 'daily') : rawMode;
  const isWeekly = effectiveMode === 'weekly';
  const isDaily = effectiveMode === 'daily';

  const rawKeepEnv = env.MEMORIX_KEEP_SNAPSHOTS != null && String(env.MEMORIX_KEEP_SNAPSHOTS).trim() !== ''
    ? Number(env.MEMORIX_KEEP_SNAPSHOTS)
    : (isDaily || isWeekly ? 3 : 5);
  const rawKeep = parsed.keepSnapshots ?? rawKeepEnv;
  const keepPerProject = Number.isInteger(rawKeep) && rawKeep >= 1 ? rawKeep : 3;
  const minAgeDays = Number.isFinite(parsed.minAgeDays) && parsed.minAgeDays >= 0 ? parsed.minAgeDays : 7;
  const rawHookAgeEnv = env.MEMORIX_HOOK_MIN_AGE_DAYS != null && String(env.MEMORIX_HOOK_MIN_AGE_DAYS).trim() !== ''
    ? Number(env.MEMORIX_HOOK_MIN_AGE_DAYS)
    : 14;
  const rawHookAge = parsed.hookMinAgeDays ?? rawHookAgeEnv;
  const hookMinAgeDays = Number.isFinite(rawHookAge) && rawHookAge >= 0 ? rawHookAge : 14;

  return {
    requestedMode: rawMode,
    effectiveMode,
    dryRun: parsed.dryRun,
    keepPerProject,
    minAgeDays,
    hookMinAgeDays,
    pruneHooks: parsed.pruneHooks ?? isWeekly,
    trashStaleFiles: parsed.trashStaleFiles ?? isWeekly,
    vacuum: parsed.vacuum ?? !isDaily,
    manageService: parsed.manageService ?? isWeekly,
    logFile: parsed.logFile
  };
}

export function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw >= 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) && n > 0 ? (n >= 1e12 ? n : n * 1000) : null;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function parseConceptTags(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  }
  const s = String(raw).trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) {
        return arr.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
      }
    } catch {}
  }
  return s.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
}

const OBS_SPECIFIC_OBJECT_KEYS = new Set([
  'observationId',
  'observation_id',
  'observationIds',
  'observation_ids',
  'sourceObservationIds',
  'savedObsIds'
]);

export function extractObsIdsFromRef(raw, outSet, { allowBareNumeric = true } = {}) {
  if (raw == null) return;
  if (typeof raw === 'number') {
    if (allowBareNumeric && Number.isInteger(raw) && raw > 0) outSet.add(raw);
    return;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) extractObsIdsFromRef(item, outSet, { allowBareNumeric });
    return;
  }
  if (typeof raw === 'object') {
    const k = String(raw.kind ?? raw.evidenceKind ?? raw.candidateKind ?? raw.candidate_kind ?? raw.type ?? '').toLowerCase();
    const isObsObj = k === 'observation' || k === 'obs';
    for (const [key, val] of Object.entries(raw)) {
      if (val == null) continue;
      if (OBS_SPECIFIC_OBJECT_KEYS.has(key)) {
        extractObsIdsFromRef(val, outSet, { allowBareNumeric: true });
      } else if (isObsObj && ['id', 'candidateId', 'candidate_id', 'evidenceId', 'referenceId'].includes(key)) {
        extractObsIdsFromRef(val, outSet, { allowBareNumeric: true });
      } else {
        extractObsIdsFromRef(val, outSet, { allowBareNumeric: false });
      }
    }
    return;
  }
  if (typeof raw !== 'string') return;
  const s = raw.trim();
  if (!s) return;
  if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object') {
        extractObsIdsFromRef(parsed, outSet, { allowBareNumeric });
        return;
      }
    } catch {}
  }
  if (allowBareNumeric && /^\d+$/.test(s)) {
    const n = Number(s);
    if (Number.isSafeInteger(n) && n > 0) outSet.add(n);
    return;
  }
  const directRe = /(?:^|[^a-z0-9_])(?:observation|obs):(\d+)(?!\d)/gi;
  let m;
  while ((m = directRe.exec(s)) !== null) {
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && n > 0) outSet.add(n);
  }
  const evCardRe = /(?:^|[^a-z0-9_])evidence:observation:[^"'\s,\]};)|]+?:(\d+)(?!\d)/gi;
  while ((m = evCardRe.exec(s)) !== null) {
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && n > 0) outSet.add(n);
  }
}

function getTableColumnSet(db, tableName) {
  const exists = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName));
  if (!exists) return null;
  return new Set(db.prepare(`PRAGMA table_info("${tableName}")`).all().map((c) => c.name));
}

/**
 * Multi-layer fail-closed selector for prunable hook observations.
 * NEVER selects:
 * - active (or unknown status) observations
 * - non-hook or non-agent observations (explicit, git-ingest, manual, user, etc.)
 * - immune / high-value memories: valueCategory='core', types decision/gotcha/trade-off/reasoning/why-it-exists,
 *   entityName='user-profile', non-empty topicKey, revisionCount > 1, or protected concept tags (keep/important/pinned/critical)
 * - memories newer than hookMinAgeDays (or with missing/unparseable timestamps when hookMinAgeDays > 0)
 * - memories actively referenced by sessions (status='active'), knowledge_claim_evidence, long_term_memory_evidence,
 *   verified evidence_cards, boosted/pinned memory_feedback_states, mini_skills, media_asset_links, or task_continuity_events
 */
export function collectPrunableHookObservations(db, { nowMs = Date.now(), hookMinAgeDays = 14 } = {}) {
  const obsCols = getTableColumnSet(db, 'observations');
  if (!obsCols || !obsCols.has('id') || !obsCols.has('sourceDetail') || !obsCols.has('status')) {
    return { candidateCount: 0, prunableIds: [], protectedByGuards: 0, reasonCounts: {} };
  }

  const hasCreatedAt = obsCols.has('createdAt');
  const hasUpdatedAt = obsCols.has('updatedAt');
  const hasTimestampCols = hasCreatedAt || hasUpdatedAt;
  const ageCutoffMs = hookMinAgeDays > 0 ? nowMs - hookMinAgeDays * 24 * 60 * 60 * 1000 : null;

  const selectCols = ['id'];
  for (const col of ['source', 'type', 'valueCategory', 'entityName', 'topicKey', 'revisionCount', 'concepts', 'sessionId', 'createdAt', 'updatedAt']) {
    if (obsCols.has(col)) selectCols.push(col);
  }

  const candidates = db.prepare(
    `SELECT ${selectCols.join(', ')} FROM observations WHERE sourceDetail = 'hook' AND status IN ('resolved', 'archived')`
  ).all();

  if (candidates.length === 0) {
    return { candidateCount: 0, prunableIds: [], protectedByGuards: 0, reasonCounts: {} };
  }

  // Fail-closed: if grace period is active but schema lacks timestamp columns, protect all candidates
  if (ageCutoffMs !== null && !hasTimestampCols) {
    return {
      candidateCount: candidates.length,
      prunableIds: [],
      protectedByGuards: candidates.length,
      reasonCounts: { missingTimestampSchema: candidates.length }
    };
  }

  // Gather active/in-use cross-table references (fail-closed: propagate any DB query error)
  const activeSessionIds = new Set();
  const sessionsCols = getTableColumnSet(db, 'sessions');
  if (sessionsCols && sessionsCols.has('id') && sessionsCols.has('status') && obsCols.has('sessionId')) {
    for (const r of db.prepare("SELECT id FROM sessions WHERE LOWER(COALESCE(status, '')) = 'active'").all()) {
      if (r.id) activeSessionIds.add(String(r.id));
    }
  }

  const referencedObsIds = new Set();
  const referencedCardIds = new Set();
  const recordCardRef = (raw) => {
    if (raw == null) return;
    const s = String(raw).trim();
    if (!s) return;
    referencedCardIds.add(s);
    const stripped = s.replace(/^(?:evidence_card|card):/i, '');
    if (stripped) referencedCardIds.add(stripped);
  };

  const OBS_EVIDENCE_KINDS = new Set(['observation', 'obs', 'evidence_card', 'evidence-card', 'evidence', 'card']);

  const kceCols = getTableColumnSet(db, 'knowledge_claim_evidence');
  if (kceCols && kceCols.has('evidenceId')) {
    const kceSql = kceCols.has('evidenceKind')
      ? 'SELECT evidenceKind, evidenceId FROM knowledge_claim_evidence WHERE evidenceId IS NOT NULL'
      : 'SELECT NULL AS evidenceKind, evidenceId FROM knowledge_claim_evidence WHERE evidenceId IS NOT NULL';
    for (const r of db.prepare(kceSql).all()) {
      const kind = String(r.evidenceKind ?? '').trim().toLowerCase();
      const allowBareNumeric = OBS_EVIDENCE_KINDS.has(kind);
      extractObsIdsFromRef(r.evidenceId, referencedObsIds, { allowBareNumeric });
      recordCardRef(r.evidenceId);
    }
  }

  const ltmCols = getTableColumnSet(db, 'long_term_memory_evidence');
  if (ltmCols && ltmCols.has('referenceId')) {
    const ltmSql = ltmCols.has('kind')
      ? 'SELECT kind, referenceId FROM long_term_memory_evidence WHERE referenceId IS NOT NULL'
      : 'SELECT NULL AS kind, referenceId FROM long_term_memory_evidence WHERE referenceId IS NOT NULL';
    for (const r of db.prepare(ltmSql).all()) {
      const kind = String(r.kind ?? '').trim().toLowerCase();
      const allowBareNumeric = OBS_EVIDENCE_KINDS.has(kind);
      extractObsIdsFromRef(r.referenceId, referencedObsIds, { allowBareNumeric });
      recordCardRef(r.referenceId);
    }
  }

  const ecCols = getTableColumnSet(db, 'evidence_cards');
  if (ecCols && ecCols.has('candidate_kind') && ecCols.has('candidate_id')) {
    if (!ecCols.has('verification')) {
      // Fail-closed: without a verification column we cannot distinguish verified cards, so protect all observations present in evidence_cards
      for (const r of db.prepare("SELECT candidate_id FROM evidence_cards WHERE LOWER(COALESCE(candidate_kind, '')) = 'observation'").all()) {
        extractObsIdsFromRef(r.candidate_id, referencedObsIds, { allowBareNumeric: true });
      }
    } else {
      for (const r of db.prepare("SELECT candidate_id FROM evidence_cards WHERE LOWER(COALESCE(candidate_kind, '')) = 'observation' AND LOWER(COALESCE(verification, '')) = 'verified'").all()) {
        extractObsIdsFromRef(r.candidate_id, referencedObsIds, { allowBareNumeric: true });
      }
      if (ecCols.has('id') && referencedCardIds.size > 0) {
        for (const r of db.prepare("SELECT id, candidate_id FROM evidence_cards WHERE LOWER(COALESCE(candidate_kind, '')) = 'observation'").all()) {
          if (r.id != null && referencedCardIds.has(String(r.id).trim())) {
            extractObsIdsFromRef(r.candidate_id, referencedObsIds, { allowBareNumeric: true });
          }
        }
      }
    }
  }

  const fbCols = getTableColumnSet(db, 'memory_feedback_states');
  if (fbCols && fbCols.has('candidate_kind') && fbCols.has('candidate_id')) {
    const conds = [];
    if (fbCols.has('weight')) conds.push('COALESCE(weight, 1.0) > 1.0');
    if (fbCols.has('lifecycle_status')) conds.push("LOWER(COALESCE(lifecycle_status, '')) IN ('pinned', 'immune')");
    if (conds.length > 0) {
      for (const r of db.prepare(`SELECT candidate_id FROM memory_feedback_states WHERE LOWER(COALESCE(candidate_kind, '')) = 'observation' AND (${conds.join(' OR ')})`).all()) {
        extractObsIdsFromRef(r.candidate_id, referencedObsIds, { allowBareNumeric: true });
      }
    }
  }

  const msCols = getTableColumnSet(db, 'mini_skills');
  if (msCols && msCols.has('sourceObservationIds')) {
    for (const r of db.prepare('SELECT sourceObservationIds FROM mini_skills WHERE sourceObservationIds IS NOT NULL').all()) {
      extractObsIdsFromRef(r.sourceObservationIds, referencedObsIds, { allowBareNumeric: true });
    }
  }

  const malCols = getTableColumnSet(db, 'media_asset_links');
  if (malCols && malCols.has('observation_id')) {
    for (const r of db.prepare('SELECT observation_id FROM media_asset_links WHERE observation_id IS NOT NULL').all()) {
      extractObsIdsFromRef(r.observation_id, referencedObsIds, { allowBareNumeric: true });
    }
  }

  const tceCols = getTableColumnSet(db, 'task_continuity_events');
  if (tceCols && (tceCols.has('source_ref') || tceCols.has('evidence_json'))) {
    const tceSelect = [];
    if (tceCols.has('source_ref')) tceSelect.push('source_ref');
    if (tceCols.has('evidence_json')) tceSelect.push('evidence_json');
    for (const r of db.prepare(`SELECT ${tceSelect.join(', ')} FROM task_continuity_events`).all()) {
      if (r.source_ref) extractObsIdsFromRef(r.source_ref, referencedObsIds, { allowBareNumeric: false });
      if (r.evidence_json) extractObsIdsFromRef(r.evidence_json, referencedObsIds, { allowBareNumeric: false });
    }
  }

  const ccCols = getTableColumnSet(db, 'compaction_checkpoints');
  if (ccCols && (ccCols.has('details_json') || ccCols.has('summary'))) {
    const ccSelect = [];
    if (ccCols.has('details_json')) ccSelect.push('details_json');
    if (ccCols.has('summary')) ccSelect.push('summary');
    const ccWhere = ccCols.has('status')
      ? "WHERE status IS NULL OR LOWER(TRIM(status)) = 'active'"
      : '';
    for (const r of db.prepare(`SELECT ${ccSelect.join(', ')} FROM compaction_checkpoints ${ccWhere}`).all()) {
      if (r.details_json) extractObsIdsFromRef(r.details_json, referencedObsIds, { allowBareNumeric: false });
      if (r.summary) extractObsIdsFromRef(r.summary, referencedObsIds, { allowBareNumeric: false });
    }
  }

  const prunableIds = [];
  const reasonCounts = {};
  const recordProtected = (reason) => {
    reasonCounts[reason] = (reasonCounts[reason] || 0) + 1;
  };

  for (const row of candidates) {
    const id = Number(row.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      recordProtected('invalidId');
      continue;
    }
    if (obsCols.has('source') && row.source != null && String(row.source).trim().toLowerCase() !== 'agent') {
      recordProtected('nonAgentSource');
      continue;
    }
    if (obsCols.has('valueCategory') && String(row.valueCategory ?? '').trim().toLowerCase() === 'core') {
      recordProtected('coreValueCategory');
      continue;
    }
    if (obsCols.has('type') && PROTECTED_OBS_TYPES.has(String(row.type ?? '').trim().toLowerCase())) {
      recordProtected('highImportanceType');
      continue;
    }
    if (obsCols.has('entityName') && String(row.entityName ?? '').trim().toLowerCase() === 'user-profile') {
      recordProtected('userProfile');
      continue;
    }
    if (obsCols.has('topicKey') && row.topicKey != null && String(row.topicKey).trim() !== '') {
      recordProtected('trackedTopicKey');
      continue;
    }
    if (obsCols.has('revisionCount') && Number(row.revisionCount ?? 1) > 1) {
      recordProtected('revisedMemory');
      continue;
    }
    if (obsCols.has('concepts') && parseConceptTags(row.concepts).some((t) => PROTECTED_CONCEPT_TAGS.has(t))) {
      recordProtected('protectedTag');
      continue;
    }
    if (obsCols.has('sessionId') && row.sessionId != null && activeSessionIds.has(String(row.sessionId))) {
      recordProtected('activeSession');
      continue;
    }
    if (referencedObsIds.has(id)) {
      recordProtected('referencedInUse');
      continue;
    }
    if (ageCutoffMs !== null) {
      const hasUpdatedVal = obsCols.has('updatedAt') && row.updatedAt != null && String(row.updatedAt).trim() !== '';
      let tsMs;
      if (hasUpdatedVal) {
        tsMs = parseTimestampMs(row.updatedAt);
        if (tsMs === null) {
          recordProtected('unparseableTimestamp');
          continue;
        }
      } else {
        tsMs = parseTimestampMs(row.createdAt);
      }
      if (tsMs === null) {
        recordProtected('unparseableTimestamp');
        continue;
      }
      if (tsMs > ageCutoffMs) {
        recordProtected('withinGracePeriod');
        continue;
      }
    }
    prunableIds.push(id);
  }

  return {
    candidateCount: candidates.length,
    prunableIds,
    protectedByGuards: candidates.length - prunableIds.length,
    reasonCounts
  };
}

function envWithNodeBinFirst(nodeBin) {
  const binDir = path.dirname(nodeBin);
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const current = env[pathKey] || '';
  env[pathKey] = current ? `${binDir}${path.delimiter}${current}` : binDir;
  return env;
}

function getLocalNodeModulesRoots() {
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
  return { roots: [...roots], realNode };
}

let cachedNpmRootG;
function getCachedNpmRootG(realNode) {
  if (cachedNpmRootG !== undefined) return cachedNpmRootG;
  cachedNpmRootG = '';
  try {
    const npmEnv = envWithNodeBinFirst(realNode);
    const res = process.platform === 'win32'
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd root -g'], { encoding: 'utf8', timeout: 5000, windowsHide: true, env: npmEnv })
      : spawnSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 5000, env: npmEnv });
    const out = (res.stdout || '').trim();
    if (res.status === 0 && out) cachedNpmRootG = out;
  } catch {}
  return cachedNpmRootG;
}

function findInRoots(roots, relPaths) {
  for (const root of roots) {
    for (const rel of relPaths) {
      const p = path.join(root, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  return '';
}

function locateBetterSqlite3() {
  const rels = [path.join('memorix', 'node_modules', 'better-sqlite3'), 'better-sqlite3'];
  const { roots, realNode } = getLocalNodeModulesRoots();
  const local = findInRoots(roots, rels);
  if (local) return local;
  const npmRoot = getCachedNpmRootG(realNode);
  return npmRoot ? findInRoots([npmRoot], rels) : '';
}

function locateMemorixCli() {
  const rels = [path.join('memorix', 'dist', 'cli', 'index.js')];
  const { roots, realNode } = getLocalNodeModulesRoots();
  const local = findInRoots(roots, rels);
  if (local) return local;
  const npmRoot = getCachedNpmRootG(realNode);
  return npmRoot ? findInRoots([npmRoot], rels) : '';
}

async function openDatabase(dbPath) {
  const sqlitePath = locateBetterSqlite3();
  if (sqlitePath) {
    let db = null;
    try {
      const require = createRequire(import.meta.url);
      const Database = require(sqlitePath);
      db = new Database(dbPath);
      db.pragma('busy_timeout = 15000');
      db.pragma('foreign_keys = ON');
      return {
        prepare: (sql) => db.prepare(sql),
        exec: (sql) => db.exec(sql),
        runTransaction: (fn) => db.transaction(fn).immediate(),
        walCheckpointTruncate: () => db.pragma('wal_checkpoint(TRUNCATE)'),
        close: () => db.close()
      };
    } catch {
      try { db?.close?.(); } catch {}
    }
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 15000; PRAGMA foreign_keys = ON;');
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

export function getEmbeddingProviderInConfig(configPath) {
  try {
    if (!fs.existsSync(configPath)) return '';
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
      if (inEmbedding) {
        const m = noComment.match(/^provider\s*=\s*["']([^"']+)["']$/i);
        if (m) return m[1].trim().toLowerCase();
      }
    }
  } catch {}
  return '';
}

function isPortListening(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const sock = net.createConnection({ port, host });
    const done = (ok) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(300);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function acquireMaintenanceLock(lockPath, nowMs) {
  const STALE_MS = 2 * 60 * 60 * 1000;
  try {
    if (fs.existsSync(lockPath)) {
      const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (existing && !existing.finishedAt && Number.isInteger(existing.pid) && existing.pid !== process.pid) {
        const age = nowMs - Number(existing.startedAt || 0);
        if (age < STALE_MS && isPidAlive(existing.pid)) {
          return false;
        }
      }
    }
  } catch {}
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: nowMs, finishedAt: null }), 'utf8');
  } catch {}
  return true;
}

function releaseMaintenanceLock(lockPath) {
  try {
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, finishedAt: Date.now() }), 'utf8');
  } catch {}
}

/** Soft-delete only: move stale backup/cache files to OS Recycle Bin / Trash. Never permanently deletes. */
export function trashFile(target, { dryRun = false } = {}) {
  if (!target || !fs.existsSync(target)) return true;
  if (dryRun) return true;
  if (process.platform === 'win32') {
    const script = [
      'Add-Type -AssemblyName Microsoft.VisualBasic',
      '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:MEMORIX_TRASH_TARGET,' +
      '[Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,' +
      '[Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)'
    ].join('; ');
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      env: { ...process.env, MEMORIX_TRASH_TARGET: target },
      windowsHide: true,
      timeout: 15000
    });
    return !r.error && r.status === 0;
  }
  const trashDir = process.platform === 'darwin'
    ? path.join(os.homedir(), '.Trash')
    : path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Trash', 'files');
  try {
    fs.mkdirSync(trashDir, { recursive: true });
    const suffix = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
    const dest = path.join(trashDir, `${path.basename(target)}.${suffix}`);
    fs.renameSync(target, dest);
    return true;
  } catch (err) {
    if (err?.code !== 'EXDEV') return false;
    for (const [cmd, args] of [['gio', ['trash', '--', target]], ['trash-put', ['--', target]]]) {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 10000 });
      if (!r.error && r.status === 0) return true;
    }
    return false;
  }
}

export function findStaleDataFiles(dataDir, { embeddingProvider = '', minAgeDays = 7, nowMs = Date.now() } = {}) {
  const candidates = [];
  if (!dataDir || !fs.existsSync(dataDir)) return candidates;
  const cutoffMs = nowMs - minAgeDays * 24 * 60 * 60 * 1000;
  const allowApiCacheTrash = ['fastembed', 'off', 'transformers'].includes(embeddingProvider);

  let entries = [];
  try {
    entries = fs.readdirSync(dataDir, { withFileTypes: true });
  } catch {
    return candidates;
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    let reason = '';
    if (name === 'memorix.db.bak') {
      reason = 'old-db-backup';
    } else if (allowApiCacheTrash && (name === '.embedding-api-cache.json' || name === '.embedding-api-cache-meta.json')) {
      reason = 'unused-api-embedding-cache';
    } else if (/^\.embedding-cache\.[a-z0-9._-]+-\d{8}\.json$/i.test(name)) {
      reason = 'old-timestamped-embedding-cache';
    }
    if (!reason) continue;
    const full = path.join(dataDir, name);
    try {
      const st = fs.statSync(full);
      if (st.mtimeMs <= cutoffMs) {
        candidates.push({ path: full, name, bytes: st.size, reason });
      }
    } catch {}
  }
  return candidates;
}

function appendTrimmedLog(logFile, lines, maxLines = 400) {
  if (!logFile) return;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    let existing = [];
    if (fs.existsSync(logFile)) {
      existing = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean);
    }
    const stamp = new Date().toISOString();
    const block = [`[${stamp}] --- memorix maintenance ---`, ...lines];
    const combined = [...existing, ...block];
    const trimmed = combined.length > maxLines ? combined.slice(combined.length - maxLines) : combined;
    fs.writeFileSync(logFile, `${trimmed.join('\n')}\n`, 'utf8');
  } catch {}
}

async function stopServiceIfRunning(port, homeDir, log) {
  if (!(await isPortListening(port))) return { stopped: false, stopRequested: false };
  const cliJs = locateMemorixCli();
  if (!cliJs) {
    log('[warn] memorix CLI not found; skipping managed service pause.');
    return { stopped: false, stopRequested: false };
  }
  let nodeBin = process.execPath;
  try { nodeBin = fs.realpathSync(process.execPath); } catch {}
  log(`[service] Stopping serve-http on port ${port} for offline optimization...`);
  spawnSync(nodeBin, [cliJs, 'background', 'stop'], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir }
  });
  for (let i = 0; i < 15; i++) {
    if (!(await isPortListening(port))) {
      log('[service] serve-http stopped cleanly.');
      return { stopped: true, stopRequested: true };
    }
    await sleep(350);
  }
  log('[warn] serve-http port still open after stop request; continuing online.');
  return { stopped: false, stopRequested: true };
}

export function restartServiceViaEnsure(homeDir, httpPort, log, { spawnFn = spawnSync, locateCliFn = locateMemorixCli } = {}) {
  let nodeBin = process.execPath;
  try { nodeBin = fs.realpathSync(process.execPath); } catch {}
  const baseEnv = {
    ...envWithNodeBinFirst(nodeBin),
    HOME: homeDir,
    USERPROFILE: homeDir,
    MEMORIX_HTTP_PORT: String(httpPort),
    MEMORIX_ORAMA_HYDRATION_THRESHOLD: process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD || '1',
    MEMORIX_FASTEMBED_CACHE_DIR: process.env.MEMORIX_FASTEMBED_CACHE_DIR || path.join(homeDir, '.memorix', 'models')
  };
  const ensureScript = path.join(homeDir, '.memorix', 'ensure-serve-http.mjs');
  if (fs.existsSync(ensureScript)) {
    log('[service] Restarting serve-http via ensure-serve-http.mjs...');
    const res = spawnFn(nodeBin, [ensureScript], {
      encoding: 'utf8',
      timeout: 70000,
      windowsHide: true,
      env: baseEnv
    });
    if (res.error || res.status !== 0) {
      log(`[warn] ensure-serve-http exited with ${res.status ?? 1}: ${(res.stderr || res.error?.message || '').trim()}`);
      return false;
    }
    log('[service] serve-http restarted.');
    return true;
  }

  const cliJs = locateCliFn();
  if (!cliJs) {
    log('[warn] Cannot restart serve-http: neither ~/.memorix/ensure-serve-http.mjs nor memorix CLI found.');
    return false;
  }
  const workDir = path.join(homeDir, '.memorix');
  try { fs.mkdirSync(workDir, { recursive: true }); } catch {}
  log(`[service] ensure-serve-http.mjs not found; restarting via memorix background start --port ${httpPort}...`);
  const res = spawnFn(nodeBin, [cliJs, 'background', 'start', '--port', String(httpPort)], {
    encoding: 'utf8',
    timeout: 65000,
    windowsHide: true,
    cwd: workDir,
    env: baseEnv
  });
  if (res.error || res.status !== 0) {
    log(`[warn] memorix background start exited with ${res.status ?? 1}: ${(res.stderr || res.error?.message || '').trim()}`);
    return false;
  }
  log('[service] serve-http restarted via fallback CLI.');
  return true;
}

async function main() {
  const opts = resolveEffectiveOptions(process.argv.slice(2));
  const homeDir = process.platform === 'win32'
    ? (process.env.USERPROFILE || process.env.HOME || os.homedir())
    : (process.env.HOME || os.homedir());
  const memorixDir = path.join(homeDir, '.memorix');
  const dataDir = path.join(memorixDir, 'data');
  const dbPath = path.join(dataDir, 'memorix.db');
  const lockPath = path.join(memorixDir, 'maintenance.lock');

  const logLines = [];
  const log = (msg) => {
    logLines.push(msg);
    console.log(msg);
  };

  if (!fs.existsSync(dbPath)) {
    const msg = `Database not found: ${dbPath}`;
    logLines.push(`[error] ${msg}`);
    console.error(msg);
    appendTrimmedLog(opts.logFile, logLines);
    process.exit(1);
  }

  const nowMs = Date.now();
  if (!opts.dryRun && !acquireMaintenanceLock(lockPath, nowMs)) {
    log('Another memorix maintenance run is already active; skipping.');
    appendTrimmedLog(opts.logFile, logLines);
    return;
  }

  const rawPort = Number(process.env.MEMORIX_HTTP_PORT ?? 3211);
  const httpPort = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 3211;
  let serviceStopState = { stopped: false, stopRequested: false };

  try {
    const sizeMB = (p) => (fs.existsSync(p) ? +(fs.statSync(p).size / (1024 * 1024)).toFixed(2) : 0);
    const beforeDbMB = sizeMB(dbPath);
    const beforeWalMB = sizeMB(`${dbPath}-wal`);

    const configPath = path.join(memorixDir, 'config.toml');
    const embeddingProvider = getEmbeddingProviderInConfig(configPath);
    const embeddingOff = embeddingProvider === 'off';
    const staleDataFiles = opts.trashStaleFiles
      ? findStaleDataFiles(dataDir, { embeddingProvider, minAgeDays: opts.minAgeDays, nowMs })
      : [];

    if (!opts.dryRun && opts.manageService && (opts.vacuum || opts.pruneHooks)) {
      serviceStopState = await stopServiceIfRunning(httpPort, homeDir, log);
    }

    const db = await openDatabase(dbPath);
    try {
      const hasTable = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
      const hasColumn = (table, col) => {
        const cols = getTableColumnSet(db, table);
        return Boolean(cols && cols.has(col));
      };

      const hasCodeFiles = hasTable('code_files');
      const hasCodeSymbols = hasTable('code_symbols');
      const hasCodeEdges = hasTable('code_edges');
      const hasCodeSnapshots = hasTable('code_state_snapshots');
      const hasCodeSnapshotFiles = hasTable('code_state_snapshot_files');
      const hasMaintenanceJobs = hasTable('maintenance_jobs');
      const hasEvidenceCards = hasTable('evidence_cards') && hasColumn('evidence_cards', 'candidate_kind') && hasColumn('evidence_cards', 'candidate_id');
      const hasEvidenceCardVerification = hasEvidenceCards && hasColumn('evidence_cards', 'verification');
      const hasKnowledgePagesSnap = hasTable('knowledge_pages') && hasColumn('knowledge_pages', 'snapshotId');
      const hasKnowledgePagesStatus = hasKnowledgePagesSnap && hasColumn('knowledge_pages', 'status');
      const hasObsCodeRefs = hasTable('observation_code_refs') && hasColumn('observation_code_refs', 'observationId');
      const hasObsFts = hasTable('observations_fts');
      const hasMeta = hasTable('meta');

      const canPruneHooks = opts.pruneHooks && hasColumn('observations', 'sourceDetail') && hasColumn('observations', 'status');
      const hasUnresolvedCodeEdges = hasCodeEdges && hasColumn('code_edges', 'projectId');
      const hasUnresolvedCodeSymbols = hasCodeSymbols && hasColumn('code_symbols', 'projectId');
      const hasUnresolvedCodeFiles = hasCodeFiles && hasColumn('code_files', 'projectId');
      const hasUnresolvedSnapshots = hasCodeSnapshots && hasColumn('code_state_snapshots', 'projectId');
      const hasStaleCodeSymbols = hasCodeSymbols && hasColumn('code_symbols', 'stale');
      const hasEdgeSymbolCols = hasCodeEdges && hasColumn('code_edges', 'fromSymbolId') && hasColumn('code_edges', 'toSymbolId');
      const hasEdgeFileCols = hasCodeEdges && hasColumn('code_edges', 'fromFileId') && hasColumn('code_edges', 'toFileId');
      const hasSymbolFileCol = hasCodeSymbols && hasColumn('code_symbols', 'fileId');
      const hasEdgeSnapCol = hasCodeEdges && hasColumn('code_edges', 'snapshotId');
      const hasSymbolSnapCol = hasCodeSymbols && hasColumn('code_symbols', 'snapshotId');
      const hasFileSnapCol = hasCodeFiles && hasColumn('code_files', 'snapshotId');

      const obsBefore = db.prepare('SELECT COUNT(*) AS n FROM observations').get().n;
      const coreActiveNonHookSql = "SELECT COUNT(*) AS n FROM observations WHERE status NOT IN ('resolved', 'archived') OR COALESCE(sourceDetail, '') != 'hook'";
      const hookPreview = canPruneHooks
        ? collectPrunableHookObservations(db, { nowMs, hookMinAgeDays: opts.hookMinAgeDays })
        : { candidateCount: 0, prunableIds: [], protectedByGuards: 0, reasonCounts: {} };
      const protectedObsBefore = canPruneHooks ? obsBefore - hookPreview.prunableIds.length : obsBefore;

      const snapsBefore = hasCodeSnapshots ? db.prepare('SELECT COUNT(*) AS n FROM code_state_snapshots').get().n : 0;
      const filesBefore = hasCodeSnapshotFiles ? db.prepare('SELECT COUNT(*) AS n FROM code_state_snapshot_files').get().n : 0;

      const completedCutoffMs = nowMs - 7 * 24 * 60 * 60 * 1000;
      const getPrunableSnapIds = () => {
        if (!hasCodeSnapshots) return [];
        const pinnedPageSnapIds = new Set();
        if (hasKnowledgePagesSnap) {
          const pageSql = hasKnowledgePagesStatus
            ? "SELECT DISTINCT snapshotId FROM knowledge_pages WHERE snapshotId IS NOT NULL AND LOWER(COALESCE(status, 'active')) != 'archived'"
            : 'SELECT DISTINCT snapshotId FROM knowledge_pages WHERE snapshotId IS NOT NULL';
          for (const r of db.prepare(pageSql).all()) {
            if (r.snapshotId) pinnedPageSnapIds.add(String(r.snapshotId));
          }
        }
        return db.prepare(`
          WITH ranked AS (
            SELECT id, projectId,
              ROW_NUMBER() OVER (PARTITION BY projectId ORDER BY indexedAt DESC, rowid DESC) AS rn
            FROM code_state_snapshots
          )
          SELECT id FROM ranked WHERE rn > ?
        `).all(opts.keepPerProject).map((r) => r.id).filter((id) => !pinnedPageSnapIds.has(String(id)));
      };
      const toDeleteSnaps = getPrunableSnapIds();

      const staleTempPathsCount = hasCodeFiles
        ? db.prepare("SELECT COUNT(*) AS n FROM code_files WHERE path LIKE '%/.tmp-engine/%' OR path LIKE '%\\.tmp-engine\\%' OR path LIKE 'tests/.tmp-engine/%'").get().n
        : 0;
      const unresolvedEdgesCount = hasUnresolvedCodeEdges
        ? db.prepare("SELECT COUNT(*) AS n FROM code_edges WHERE projectId = '__unresolved__'").get().n
        : 0;
      const unresolvedSymbolsCount = hasUnresolvedCodeSymbols
        ? db.prepare("SELECT COUNT(*) AS n FROM code_symbols WHERE projectId = '__unresolved__'").get().n
        : 0;
      const unresolvedFilesCount = hasUnresolvedCodeFiles
        ? db.prepare("SELECT COUNT(*) AS n FROM code_files WHERE projectId = '__unresolved__'").get().n
        : 0;
      const unresolvedSnapsCount = hasUnresolvedSnapshots
        ? db.prepare("SELECT COUNT(*) AS n FROM code_state_snapshots WHERE projectId = '__unresolved__'").get().n
        : 0;
      const staleSymbolsCount = hasStaleCodeSymbols
        ? db.prepare('SELECT COUNT(*) AS n FROM code_symbols WHERE stale = 1').get().n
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

      log(`Mode: ${opts.effectiveMode}${opts.requestedMode === 'auto' ? ' (auto)' : ''}${opts.dryRun ? ' [DRY-RUN]' : ''}`);
      log(`Observations: ${obsBefore} (protected: ${protectedObsBefore})`);
      if (canPruneHooks) {
        const guardSummary = Object.entries(hookPreview.reasonCounts).map(([k, v]) => `${k}=${v}`).join(', ');
        log(`Resolved/archived hook observations: eligible=${hookPreview.prunableIds.length}, protectedByGuards=${hookPreview.protectedByGuards} (gracePeriod=${opts.hookMinAgeDays}d${guardSummary ? `; ${guardSummary}` : ''})`);
      }
      log(`Snapshots: ${snapsBefore} | Snapshot files: ${filesBefore}`);
      log(`Old snapshots to prune (keep latest ${opts.keepPerProject}/project): ${toDeleteSnaps.length}`);
      if (unresolvedEdgesCount + unresolvedSymbolsCount + unresolvedFilesCount + unresolvedSnapsCount > 0) {
        log(`Unresolved codegraph rows to prune: edges=${unresolvedEdgesCount}, symbols=${unresolvedSymbolsCount}, files=${unresolvedFilesCount}, snapshots=${unresolvedSnapsCount}`);
      }
      if (staleSymbolsCount > 0) log(`Stale code_symbols (stale=1) to prune: ${staleSymbolsCount}`);
      if (staleTempPathsCount > 0) log(`Stale temp code_files to prune (.tmp-engine): ${staleTempPathsCount}`);
      if (staleJobsCount > 0) log(`Stale maintenance_jobs to prune: ${staleJobsCount}`);
      if (staleDataFiles.length > 0) {
        const totalBytes = staleDataFiles.reduce((s, f) => s + f.bytes, 0);
        log(`Stale backup/cache files to move to Trash: ${staleDataFiles.length} (${(totalBytes / (1024 * 1024)).toFixed(2)} MB) -> ${staleDataFiles.map((f) => f.name).join(', ')}`);
      }
      log(`Size before: db=${beforeDbMB} MB, wal=${beforeWalMB} MB`);

      let prunedObsCount = 0;
      if (!opts.dryRun) {
        db.runTransaction(() => {
          const deleteCodeSymbolsWhere = (whereSql) => {
            if (!hasCodeSymbols) return;
            db.exec('CREATE TEMP TABLE IF NOT EXISTS _prune_cg_sids (id TEXT PRIMARY KEY)');
            db.exec('DELETE FROM _prune_cg_sids');
            db.exec(`INSERT OR IGNORE INTO _prune_cg_sids (id) SELECT id FROM code_symbols WHERE ${whereSql}`);
            if (hasEdgeSymbolCols) {
              db.exec('DELETE FROM code_edges WHERE fromSymbolId IN (SELECT id FROM _prune_cg_sids) OR toSymbolId IN (SELECT id FROM _prune_cg_sids)');
            }
            db.exec('DELETE FROM code_symbols WHERE id IN (SELECT id FROM _prune_cg_sids)');
            db.exec('DROP TABLE IF EXISTS _prune_cg_sids');
          };
          const deleteCodeFilesWhere = (whereSql) => {
            if (!hasCodeFiles) return;
            db.exec('CREATE TEMP TABLE IF NOT EXISTS _prune_cg_fids (id TEXT PRIMARY KEY)');
            db.exec('DELETE FROM _prune_cg_fids');
            db.exec(`INSERT OR IGNORE INTO _prune_cg_fids (id) SELECT id FROM code_files WHERE ${whereSql}`);
            if (hasEdgeFileCols) {
              db.exec('DELETE FROM code_edges WHERE fromFileId IN (SELECT id FROM _prune_cg_fids) OR toFileId IN (SELECT id FROM _prune_cg_fids)');
            }
            if (hasSymbolFileCol) {
              deleteCodeSymbolsWhere('fileId IN (SELECT id FROM _prune_cg_fids)');
            }
            db.exec('DELETE FROM code_files WHERE id IN (SELECT id FROM _prune_cg_fids)');
            db.exec('DROP TABLE IF EXISTS _prune_cg_fids');
          };

          const txDeleteSnaps = getPrunableSnapIds();
          if (txDeleteSnaps.length > 0) {
            const delSet = new Set(txDeleteSnaps);
            const clearStmt = db.prepare('UPDATE code_state_snapshots SET previousSnapshotId = NULL WHERE previousSnapshotId = ?');
            for (const id of delSet) clearStmt.run(id);
            const delStmt = db.prepare('DELETE FROM code_state_snapshots WHERE id = ?');
            for (const id of txDeleteSnaps) delStmt.run(id);
          }
          if (hasUnresolvedSnapshots && unresolvedSnapsCount > 0) {
            db.prepare("UPDATE code_state_snapshots SET previousSnapshotId = NULL WHERE previousSnapshotId IN (SELECT id FROM code_state_snapshots WHERE projectId = '__unresolved__')").run();
            db.prepare("DELETE FROM code_state_snapshots WHERE projectId = '__unresolved__'").run();
          }
          if (hasUnresolvedCodeEdges && unresolvedEdgesCount > 0) {
            db.prepare("DELETE FROM code_edges WHERE projectId = '__unresolved__'").run();
          }
          if (hasUnresolvedCodeSymbols && unresolvedSymbolsCount > 0) {
            deleteCodeSymbolsWhere("projectId = '__unresolved__'");
          }
          if (hasUnresolvedCodeFiles && unresolvedFilesCount > 0) {
            deleteCodeFilesWhere("projectId = '__unresolved__'");
          }
          if (hasStaleCodeSymbols && staleSymbolsCount > 0) {
            deleteCodeSymbolsWhere('stale = 1');
          }
          if (hasCodeFiles && staleTempPathsCount > 0) {
            deleteCodeFilesWhere("path LIKE '%/.tmp-engine/%' OR path LIKE '%\\.tmp-engine\\%' OR path LIKE 'tests/.tmp-engine/%'");
          }
          if (hasEdgeSnapCol && hasCodeSnapshots) {
            db.prepare('DELETE FROM code_edges WHERE snapshotId IS NOT NULL AND snapshotId NOT IN (SELECT id FROM code_state_snapshots)').run();
          }
          if (hasSymbolSnapCol && hasCodeSnapshots) {
            deleteCodeSymbolsWhere('snapshotId IS NOT NULL AND snapshotId NOT IN (SELECT id FROM code_state_snapshots)');
          }
          if (hasFileSnapCol && hasCodeSnapshots) {
            deleteCodeFilesWhere('snapshotId IS NOT NULL AND snapshotId NOT IN (SELECT id FROM code_state_snapshots)');
          }
          if (hasMaintenanceJobs && staleJobsCount > 0) {
            db.prepare(`DELETE FROM maintenance_jobs WHERE ${staleJobsWhere}`).run(nowMs, completedCutoffMs);
          }

          if (canPruneHooks) {
            // Re-evaluate full protection & in-use reference checks INSIDE the IMMEDIATE write transaction (zero TOCTOU race)
            const totalBeforeTx = db.prepare('SELECT COUNT(*) AS n FROM observations').get().n;
            const coreActiveNonHookBeforeTx = db.prepare(coreActiveNonHookSql).get().n;
            const txSelection = collectPrunableHookObservations(db, { nowMs, hookMinAgeDays: opts.hookMinAgeDays });
            if (txSelection.prunableIds.length > 0) {
              const expectedAfterTx = totalBeforeTx - txSelection.prunableIds.length;
              db.exec('CREATE TEMP TABLE IF NOT EXISTS _prune_hook_obs (id INTEGER PRIMARY KEY)');
              db.exec('DELETE FROM _prune_hook_obs');
              const insStmt = db.prepare('INSERT OR IGNORE INTO _prune_hook_obs (id) VALUES (?)');
              for (const id of txSelection.prunableIds) insStmt.run(id);
              if (hasObsCodeRefs) {
                db.exec('DELETE FROM observation_code_refs WHERE observationId IN (SELECT id FROM _prune_hook_obs)');
              }
              if (hasEvidenceCards && hasEvidenceCardVerification) {
                db.exec(`
                  DELETE FROM evidence_cards
                  WHERE LOWER(COALESCE(candidate_kind, '')) = 'observation'
                    AND LOWER(COALESCE(verification, '')) != 'verified'
                    AND (
                      candidate_id IN (SELECT CAST(id AS TEXT) FROM _prune_hook_obs)
                      OR candidate_id IN (SELECT 'observation:' || id FROM _prune_hook_obs)
                      OR candidate_id IN (SELECT 'obs:' || id FROM _prune_hook_obs)
                    )
                `);
              }
              const delInfo = db.prepare('DELETE FROM observations WHERE id IN (SELECT id FROM _prune_hook_obs)').run();
              prunedObsCount = Number(delInfo?.changes ?? 0);
              db.exec('DROP TABLE IF EXISTS _prune_hook_obs');

              // Hard safety invariants inside the same transaction: roll back immediately if any protected observation disappeared
              const totalAfterTx = db.prepare('SELECT COUNT(*) AS n FROM observations').get().n;
              const coreActiveNonHookAfterTx = db.prepare(coreActiveNonHookSql).get().n;
              if (
                totalAfterTx !== expectedAfterTx ||
                prunedObsCount !== txSelection.prunableIds.length ||
                coreActiveNonHookAfterTx !== coreActiveNonHookBeforeTx
              ) {
                throw new Error(
                  `SAFETY ABORT: unexpected observation count after prune (before=${totalBeforeTx}, after=${totalAfterTx}, expected=${expectedAfterTx}, pruned=${prunedObsCount}, coreBefore=${coreActiveNonHookBeforeTx}, coreAfter=${coreActiveNonHookAfterTx})`
                );
              }
              if (hasMeta && prunedObsCount > 0) {
                db.prepare("UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'storage_generation'").run();
              }
            }
          }
        });
      }

      const obsAfter = db.prepare('SELECT COUNT(*) AS n FROM observations').get().n;
      const protectedObsAfter = canPruneHooks
        ? obsAfter - collectPrunableHookObservations(db, { nowMs, hookMinAgeDays: opts.hookMinAgeDays }).prunableIds.length
        : obsAfter;
      const snapsAfter = hasCodeSnapshots ? db.prepare('SELECT COUNT(*) AS n FROM code_state_snapshots').get().n : 0;
      const filesAfter = hasCodeSnapshotFiles ? db.prepare('SELECT COUNT(*) AS n FROM code_state_snapshot_files').get().n : 0;

      log(`After prune: observations=${obsAfter} (protected=${protectedObsAfter}, prunedHooks=${prunedObsCount}), snapshots=${snapsAfter}, snapshot_files=${filesAfter}`);

      if (!opts.dryRun) {
        if (hasObsFts && prunedObsCount > 0) {
          try {
            db.exec("INSERT INTO observations_fts(observations_fts) VALUES ('optimize')");
            log('FTS5 optimize: OK');
          } catch (e) {
            log(`FTS5 optimize skipped: ${e.message}`);
          }
        }
        try {
          db.exec('PRAGMA optimize');
        } catch {}
        if (opts.vacuum) {
          try {
            db.exec('VACUUM');
            log('VACUUM: OK');
          } catch (e) {
            log(`VACUUM skipped (DB busy — close running memorix/agent processes and re-run): ${e.message}`);
          }
        }
        try {
          const ck = db.walCheckpointTruncate();
          log(`WAL checkpoint: ${JSON.stringify(ck)}`);
        } catch (e) {
          log(`WAL checkpoint skipped: ${e.message}`);
        }
      }
    } finally {
      db.close();
    }

    if (!opts.dryRun && staleDataFiles.length > 0) {
      let trashedCount = 0;
      let trashedBytes = 0;
      for (const f of staleDataFiles) {
        if (trashFile(f.path)) {
          trashedCount++;
          trashedBytes += f.bytes;
          log(`[trash] Moved to Recycle Bin / Trash: ${f.name} (${(f.bytes / (1024 * 1024)).toFixed(2)} MB, ${f.reason})`);
        } else {
          log(`[warn] Could not move to Trash: ${f.name}`);
        }
      }
      log(`Trashed stale files: ${trashedCount}/${staleDataFiles.length} (${(trashedBytes / (1024 * 1024)).toFixed(2)} MB)`);
    }

    log(`Size after: db=${sizeMB(dbPath)} MB, wal=${sizeMB(`${dbPath}-wal`)} MB`);
  } catch (err) {
    log(`[error] ${err instanceof Error ? err.message : err}`);
    throw err;
  } finally {
    if (serviceStopState.stopped || (serviceStopState.stopRequested && !(await isPortListening(httpPort)))) {
      restartServiceViaEnsure(homeDir, httpPort, log);
    }
    if (!opts.dryRun) {
      releaseMaintenanceLock(lockPath);
    }
    appendTrimmedLog(opts.logFile, logLines);
  }
}

function normalizeExecPath(p) {
  if (!p) return '';
  let resolved = path.resolve(p);
  try { resolved = fs.realpathSync(resolved); } catch {}
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const isDirectExec = Boolean(
  process.argv[1] && normalizeExecPath(process.argv[1]) === normalizeExecPath(fileURLToPath(import.meta.url))
);
if (isDirectExec) {
  main().catch((err) => {
    console.error('[memorix-maintenance] Fatal error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
