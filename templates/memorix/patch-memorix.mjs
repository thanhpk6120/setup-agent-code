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
 *  7. Limits prepareSearchIndex missing-vector scanning to active, non-hook observations (opt-in hook traces via
 *     MEMORIX_BACKFILL_HOOK_TRACES=1) so resolved/archived observations cannot trap vector-backfill in an infinite loop.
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

    // 7. Only scan active non-hook observations in prepareSearchIndex (prevents resolved/archived infinite backfill loop)
    next = next.replace(
      /const projectObservations = await (store\d*)\.loadByProject\(projectId\);\s*for \(const observation of projectObservations\) \{\s*if \(!persistedIds\?\.has\(semanticVectorKey\(observation\.projectId, observation\.id\)\)\) markVectorMissing\(observation\.id, observation\.projectId\);\s*\}\s*if \(projectObservations\.some\(\(observation\) => !persistedIds\?\.has\(semanticVectorKey\(observation\.projectId, observation\.id\)\)\)\) \{\s*queueVectorBackfill\(projectId\);\s*\}/g,
      'const projectObservations = await $1.loadByProject(projectId, { status: "active" });\n        const _backfillEligible = (o) => (o.status ?? "active") === "active" && (process.env.MEMORIX_BACKFILL_HOOK_TRACES === "1" || (o.source !== "hook" && o.sourceDetail !== "hook"));\n        for (const observation of projectObservations) {\n          if (_backfillEligible(observation) && !persistedIds?.has(semanticVectorKey(observation.projectId, observation.id))) markVectorMissing(observation.id, observation.projectId);\n        }\n        if (projectObservations.some((observation) => _backfillEligible(observation) && !persistedIds?.has(semanticVectorKey(observation.projectId, observation.id)))) {\n          queueVectorBackfill(projectId);\n        }'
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
