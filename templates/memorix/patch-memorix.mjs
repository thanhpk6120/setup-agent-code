// Shared idempotent compatibility & stability patcher for memorix and fastembed@3.
// Imported by both scripts/setup-memorix.mjs (install time) and ~/.memorix/ensure-serve-http.mjs
// (auto-heal before launching serve-http, surviving future `npm i -g memorix`/`fastembed` upgrades).
import fs from 'node:fs';
import path from 'node:path';

export const MEMORIX_DIST_REL_FILES = [
  'dist/index.js',
  'dist/cli/index.js',
  'dist/maintenance-runner.js',
  'dist/vector-backfill-runner.js',
  'dist/sdk.js',
  'dist/media-audio-runner.js',
  'dist/media-video-runner.js'
];

export const FASTEMBED_LIB_REL_FILES = [
  'lib/esm/fastembed.js',
  'lib/cjs/fastembed.js'
];

function writeFileAtomic(targetPath, content) {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let origMode = null;
  if (process.platform !== 'win32') {
    try {
      if (fs.existsSync(targetPath)) origMode = fs.statSync(targetPath).mode & 0o7777;
    } catch {}
  }
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    if (origMode !== null) {
      fs.chmodSync(tmpPath, origMode);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

/**
 * Idempotent compatibility & stability patch for memorix (e.g. v1.10.5):
 *  1. Centralizes fastembed cacheDir to MEMORIX_FASTEMBED_CACHE_DIR || ~/.memorix/models (never ./local_cache in repos).
 *  2. Allows getEmbeddingProvider({ allowNetworkProbe: false }) to load already-cached local ONNX without network.
 *  3. Allows searchObservationsDetailed to lazily initialize fastembed when startup ran with allowNetworkProbe: false.
 *  4. Fixes upgradeVectorSchemaAfterFirstEmbedding under largeCorpusLazyMode (observations.length === 0) so new
 *     observations persist 384d vectors into LanceDB.
 *  5. Raises SQLite busy_timeout from 5000ms -> 15000ms to prevent write-lock timeouts during concurrent git post-commit.
 *  6. Paces in-process vector-backfill batches (delayMs: 2000 instead of 0) to prevent HTTP event-loop stalls.
 *  7. Limits prepareSearchIndex missing-vector scanning (both lazy and non-lazy/forceCorpusLoad paths) to active,
 *     non-hook observations (opt-in hook traces via MEMORIX_BACKFILL_HOOK_TRACES=1) so resolved/archived/hook
 *     observations cannot trap vector-backfill in an infinite loop.
 *  8. Preserves largeCorpusLazyMode in ensureFreshObservations() (releasing stale Orama DB via resetDb() when
 *     transitioning false -> true) and skips full Orama reindexObservations() on stale reloads when SQLite
 *     lexical/persistent search is active.
 *  9. Guards reindexObservations() to return early under persistent large-corpus mode and caps local startup
 *     batch-embedding to <= 64 observations so local ONNX providers never stall serve-http event loops.
 * 10. Filters and clears orphan/resolved/archived/hook IDs in backfillVectorEmbeddings() BEFORE .slice(0, limit)
 *     so ineligible IDs never exhaust maintenance job max_attempts or leave stale vectorMissingIds entries.
 * 11. Fixes CodeGraphStore.compactStorage() ordering (runs wal_checkpoint(TRUNCATE) AFTER VACUUM, and skips
 *     synchronous VACUUM when DB > 32MB) so codegraph refreshes never stall for 12s+ or leave a 500MB+ WAL file.
 */
export function patchMemorixHybridSupport(memorixPkgDir, { dryRun = false } = {}) {
  const result = { checked: 0, patched: 0, files: [] };
  if (!memorixPkgDir || !fs.existsSync(memorixPkgDir)) return result;

  for (const rel of MEMORIX_DIST_REL_FILES) {
    const full = path.join(memorixPkgDir, rel);
    if (!fs.existsSync(full)) continue;
    result.checked++;
    const orig = fs.readFileSync(full, 'utf8');
    let next = orig;

    // 1. Centralized fastembed cacheDir
    next = next.replace(
      /FlagEmbedding\.init\(\{\s*model: EmbeddingModel\.BGESmallENV15\s*\}\)/g,
      'FlagEmbedding.init({\n          model: EmbeddingModel.BGESmallENV15,\n          cacheDir: process.env.MEMORIX_FASTEMBED_CACHE_DIR || (await import("node:path")).default.join((await import("node:os")).default.homedir(), ".memorix", "models")\n        })'
    );

    // 2. Cached-local fastembed allowed when allowNetworkProbe === false
    next = next.replace(
      /if \(options\.allowNetworkProbe === false\) \{\s*const mode = (getEmbeddingMode\d*)\(\);\s*if \(mode !== "api" && !\(mode === "auto" && hasAPIEmbeddingConfig\(\)\)\) \{\s*return null;\s*\}/g,
      'if (options.allowNetworkProbe === false) {\n    const mode = $1();\n    if (mode !== "api" && !(mode === "auto" && hasAPIEmbeddingConfig())) {\n      if (mode === "fastembed" || mode === "auto") {\n        const _fs = (await import("node:fs")).default;\n        const _path = (await import("node:path")).default;\n        const _os = (await import("node:os")).default;\n        const _cacheDir = process.env.MEMORIX_FASTEMBED_CACHE_DIR || _path.join(_os.homedir(), ".memorix", "models");\n        if (_fs.existsSync(_path.join(_cacheDir, "Qdrant_bge-small-en-v1.5-onnx-Q", "model_optimized.onnx"))) {\n          const _init = await createFastEmbedProvider();\n          if (_init) {\n            provider = markProviderReady(_init);\n            warnOnce(`[memorix] Embedding provider: ${provider.name} (${provider.dimensions}d)`);\n            return provider;\n          }\n        }\n      }\n      return null;\n    }'
    );

    // 3. Lazy hybrid activation in searchObservationsDetailed
    next = next.replace(
      /if \(quality !== "fast" && embeddingEnabled && hasQuery && tier !== "fast"\)/g,
      'if (quality !== "fast" && (embeddingEnabled || !isEmbeddingExplicitlyDisabled()) && hasQuery && tier !== "fast")'
    );

    // 4. LanceDB vector schema upgrade under largeCorpusLazyMode (observations.length === 0)
    next = next.replace(
      /if \(getVectorDimensions\(\) === null && observations\.length > 0\) await reindexObservations\(\);/g,
      'if (getVectorDimensions() === null) { if (observations.length > 0) await reindexObservations(); else { await resetDb(); await getDb(); } }'
    );

    // 5. Higher SQLite busy_timeout for concurrent git post-commit + MCP writes
    next = next.replace(
      /\.pragma\("busy_timeout = 5000"\)/g,
      '.pragma("busy_timeout = 15000")'
    );

    // 6. Pace in-process vector-backfill batches so serve-http event loop stays responsive
    next = next.replace(
      /delayMs: result\.attempted === 0 \? VECTOR_RETRY_DELAY_MS : 0/g,
      'delayMs: result.attempted === 0 ? VECTOR_RETRY_DELAY_MS : 2000'
    );

    // 7a. Only scan active non-hook observations in prepareSearchIndex lazy path
    next = next.replace(
      /const projectObservations = await (store\d*)\.loadByProject\(projectId\);\s*for \(const observation of projectObservations\) \{\s*if \(!persistedIds\?\.has\(semanticVectorKey\(observation\.projectId, observation\.id\)\)\) markVectorMissing\(observation\.id, observation\.projectId\);\s*\}\s*if \(projectObservations\.some\(\(observation\) => !persistedIds\?\.has\(semanticVectorKey\(observation\.projectId, observation\.id\)\)\)\) \{\s*queueVectorBackfill\(projectId\);\s*\}/g,
      'const projectObservations = await $1.loadByProject(projectId, { status: "active" });\n        const _backfillEligible = (o) => (o.status ?? "active") === "active" && (process.env.MEMORIX_BACKFILL_HOOK_TRACES === "1" || (o.source !== "hook" && o.sourceDetail !== "hook"));\n        for (const observation of projectObservations) {\n          if (_backfillEligible(observation) && !persistedIds?.has(semanticVectorKey(observation.projectId, observation.id))) markVectorMissing(observation.id, observation.projectId);\n        }\n        if (projectObservations.some((observation) => _backfillEligible(observation) && !persistedIds?.has(semanticVectorKey(observation.projectId, observation.id)))) {\n          queueVectorBackfill(projectId);\n        }'
    );

    // 7b. Also filter active non-hook observations in prepareSearchIndex non-lazy path (e.g. vector-backfill-runner forceCorpusLoad)
    next = next.replace(
      /for \(const obs of observations\) \{\s*if \(!hasObservationVector\(obs\.projectId, obs\.id\) && !persistedSemanticIds\?\.has\(semanticVectorKey\(obs\.projectId, obs\.id\)\)\) \{\s*markVectorMissing\(obs\.id, obs\.projectId\);\s*projectsWithMissingVectors\.add\(obs\.projectId\);\s*\}\s*\}/g,
      'const _backfillEligibleNonLazy = (o) => (o.status ?? "active") === "active" && (process.env.MEMORIX_BACKFILL_HOOK_TRACES === "1" || (o.source !== "hook" && o.sourceDetail !== "hook"));\n      for (const obs of observations) {\n        if (_backfillEligibleNonLazy(obs) && !hasObservationVector(obs.projectId, obs.id) && !persistedSemanticIds?.has(semanticVectorKey(obs.projectId, obs.id))) {\n          markVectorMissing(obs.id, obs.projectId);\n          projectsWithMissingVectors.add(obs.projectId);\n        }\n      }'
    );

    // 8. Preserve largeCorpusLazyMode in ensureFreshObservations() and skip full Orama reindex on stale reloads
    //    (releasing any prior hydrated Orama instance via resetDb() when transitioning false -> true)
    next = next.replace(
      /if \(!corpusLoaded && loadCorpus\) \{\s*observations = await (store\d*)\.loadAll\(\);\s*nextId = await \1\.loadIdCounter\(\);\s*corpusLoaded = true;\s*largeCorpusLazyMode = false;\s*searchIndexPrepared = false;\s*return true;\s*\}\s*if \(wasStale\) \{\s*nextId = await \1\.loadIdCounter\(\);\s*if \(corpusLoaded\) \{\s*observations = await \1\.loadAll\(\);\s*await reindexObservations\(\);\s*searchIndexPrepared = true;\s*\}\s*return true;\s*\}/g,
      'if (!corpusLoaded && loadCorpus) {\n      observations = await $1.loadAll();\n      nextId = await $1.loadIdCounter();\n      corpusLoaded = true;\n      largeCorpusLazyMode = Boolean(observations.length >= resolveOramaHydrationThreshold() && $1.hasLexicalIndex?.());\n      if (!largeCorpusLazyMode) searchIndexPrepared = false;\n      return true;\n    }\n    if (wasStale) {\n      nextId = await $1.loadIdCounter();\n      if (corpusLoaded) {\n        observations = await $1.loadAll();\n        if (observations.length >= resolveOramaHydrationThreshold() && $1.hasLexicalIndex?.()) {\n          if (!largeCorpusLazyMode) {\n            largeCorpusLazyMode = true;\n            await resetDb();\n            await getDb().catch(() => void 0);\n          }\n        } else {\n          await reindexObservations();\n        }\n        searchIndexPrepared = true;\n      }\n      return true;\n    }'
    );
    // Upgrade older patch #8 installs that set largeCorpusLazyMode = true without releasing hydrated Orama DB
    next = next.replace(
      /if \(observations\.length >= resolveOramaHydrationThreshold\(\) && (store\d*)\.hasLexicalIndex\?\.\(\)\) \{\s*largeCorpusLazyMode = true;\s*\} else \{\s*await reindexObservations\(\);\s*\}/g,
      'if (observations.length >= resolveOramaHydrationThreshold() && $1.hasLexicalIndex?.()) {\n          if (!largeCorpusLazyMode) {\n            largeCorpusLazyMode = true;\n            await resetDb();\n            await getDb().catch(() => void 0);\n          }\n        } else {\n          await reindexObservations();\n        }'
    );

    // 9a. Short-circuit reindexObservations() when persistent SQLite/LanceDB search is active
    next = next.replace(
      /async function reindexObservations\(\) \{\s*if \(observations\.length === 0\) return 0;\s*await resetDb\(\);/g,
      'async function reindexObservations() {\n  if (observations.length === 0) return 0;\n  if (projectDir && observations.length >= resolveOramaHydrationThreshold() && getObservationStore().hasLexicalIndex?.()) {\n    largeCorpusLazyMode = true;\n    searchIndexPrepared = true;\n    await resetDb();\n    await getDb().catch(() => void 0);\n    return 0;\n  }\n  await resetDb();'
    );

    // 9b. Cap synchronous startup batch-embedding for local ONNX providers in reindexObservations()
    next = next.replace(
      /const canBatchEmbedAtStartup = (provider\d*) !== null && !\1\.name\.startsWith\("api-"\);/g,
      'const canBatchEmbedAtStartup = $1 !== null && !$1.name.startsWith("api-") && observations.length <= 64;'
    );

    // 10a. Filter & clear orphan/resolved/archived/hook IDs BEFORE .slice(0, limit) in backfillVectorEmbeddings()
    next = next.replace(
      /const ids = \[\.\.\.vectorMissingIds\]\.filter\(\(id\) => !options\.projectId \|\| observationById\.get\(id\)\?\.projectId === options\.projectId\)\.slice\(0, (limit\d*)\);/g,
      'const _eligibleIds = [];\n  for (const id of [...vectorMissingIds]) {\n    const _obs = observationById.get(id);\n    if (options.projectId) {\n      const _proj = _obs?.projectId ?? vectorMissingProjectIds.get(id);\n      if (_proj && _proj !== options.projectId) continue;\n    }\n    if (!_obs || (_obs.status ?? "active") !== "active" || (process.env.MEMORIX_BACKFILL_HOOK_TRACES !== "1" && (_obs.source === "hook" || _obs.sourceDetail === "hook"))) {\n      clearVectorMissing(id);\n      continue;\n    }\n    if (_eligibleIds.length < $1) _eligibleIds.push(id);\n  }\n  const ids = _eligibleIds;'
    );

    // 10b. Defensive guard inside backfillVectorEmbeddings() candidate loop
    next = next.replace(
      /for \(const id of ids\) \{\s*const observation = observationById\.get\(id\);\s*if \(!observation\) \{\s*clearVectorMissing\(id\);\s*continue;\s*\}/g,
      'for (const id of ids) {\n    const observation = observationById.get(id);\n    if (!observation || (observation.status ?? "active") !== "active" || (process.env.MEMORIX_BACKFILL_HOOK_TRACES !== "1" && (observation.source === "hook" || observation.sourceDetail === "hook"))) {\n      clearVectorMissing(id);\n      continue;\n    }'
    );

    // 11. Fix CodeGraphStore.compactStorage() so large DBs (>32MB) don't run synchronous VACUUM on every sweep
    //     and wal_checkpoint(TRUNCATE) always runs AFTER VACUUM instead of before it.
    next = next.replace(
      /compactStorage\(\) \{\s*try \{\s*this\.db\.pragma\("wal_checkpoint\(TRUNCATE\)"\);\s*\} catch \{\s*\}\s*try \{\s*this\.db\.exec\("VACUUM"\);\s*\} catch \{\s*\}\s*\}/g,
      'compactStorage() {\n        try {\n          const _pc = Number(this.db.prepare("PRAGMA page_count").get()?.page_count ?? 0);\n          const _ps = Number(this.db.prepare("PRAGMA page_size").get()?.page_size ?? 4096);\n          if (_pc * _ps > 0 && _pc * _ps <= 32 * 1024 * 1024) {\n            this.db.exec("VACUUM");\n          }\n        } catch {\n        }\n        try {\n          this.db.pragma("wal_checkpoint(TRUNCATE)");\n        } catch {\n        }\n      }'
    );

    if (next !== orig) {
      result.patched++;
      result.files.push(rel);
      if (!dryRun) {
        writeFileAtomic(full, next);
      }
    }
  }
  return result;
}

/**
 * Idempotent memory-leak fix for fastembed@3 (lib/esm/fastembed.js + lib/cjs/fastembed.js):
 *  1. Disables ONNX Runtime's unbounded CPU memory arena (`enableCpuMemArena: false`, `enableMemPattern: false`,
 *     `intraOpNumThreads: 2`) so native RSS stays bounded (~400-550MB instead of climbing to 4+ GB).
 *  2. Deterministically disposes input and output ONNX tensors in `finally` BEFORE `yield`, ensuring even
 *     single-step generators like `queryEmbed()` free native tensors immediately.
 */
export function patchFastembedMemory(fastembedPkgDir, { dryRun = false } = {}) {
  const result = { checked: 0, patched: 0, files: [] };
  if (!fastembedPkgDir || !fs.existsSync(fastembedPkgDir)) return result;

  for (const rel of FASTEMBED_LIB_REL_FILES) {
    const full = path.join(fastembedPkgDir, rel);
    if (!fs.existsSync(full)) continue;
    result.checked++;
    const orig = fs.readFileSync(full, 'utf8');
    let next = orig;

    // 1. Disable unbounded ONNX CPU memory arena & cap intra-op threads
    next = next.replace(
      /ort\.InferenceSession\.create\(modelPath,\s*\{\s*executionProviders,\s*graphOptimizationLevel:\s*"all",?\s*\}\)/g,
      'ort.InferenceSession.create(modelPath, {\n            executionProviders,\n            graphOptimizationLevel: "all",\n            enableCpuMemArena: false,\n            enableMemPattern: false,\n            intraOpNumThreads: 2,\n        })'
    );

    // 2. Dispose input + output tensors deterministically BEFORE yield (covers queryEmbed single .next() too)
    // Uses Object.values(inputs) + guarded typeof checks with a Set so inline or block-scoped tensors never ReferenceError or double-dispose.
    next = next.replace(
      /const output = await this\.session\.run\(inputs\);\s*const embeddings = poolEmbeddings\(output\.last_hidden_state\.data, output\.last_hidden_state\.dims, maskArray, this\.pooling\);\s*yield embeddings\.map\(normalize\);/g,
      'let _normalized;\n            let output;\n            try {\n                output = await this.session.run(inputs);\n                const embeddings = poolEmbeddings(output.last_hidden_state.data, output.last_hidden_state.dims, maskArray, this.pooling);\n                _normalized = embeddings.map(normalize);\n            }\n            finally {\n                const _disposed = new Set();\n                const _disposeTensor = (_t) => {\n                    if (_t && typeof _t.dispose === "function" && !_disposed.has(_t)) {\n                        _disposed.add(_t);\n                        _t.dispose();\n                    }\n                };\n                if (inputs && typeof inputs === "object") {\n                    for (const _t of Object.values(inputs)) _disposeTensor(_t);\n                }\n                if (typeof batchInputIds !== "undefined") _disposeTensor(batchInputIds);\n                if (typeof batchAttentionMask !== "undefined") _disposeTensor(batchAttentionMask);\n                if (typeof batchTokenTypeId !== "undefined") _disposeTensor(batchTokenTypeId);\n                if (output && typeof output === "object") {\n                    for (const _t of Object.values(output)) _disposeTensor(_t);\n                }\n            }\n            yield _normalized;'
    );

    if (next !== orig) {
      result.patched++;
      result.files.push(rel);
      if (!dryRun) {
        writeFileAtomic(full, next);
      }
    }
  }
  return result;
}
