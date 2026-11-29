#!/usr/bin/env node
/**
 * Full Memorix setup helper for a new machine (Windows / macOS / Linux):
 * - Installs `memorix` (--allow-scripts=better-sqlite3) and `fastembed@^3.0.0` (--allow-scripts=onnxruntime-node)
 *   for fast local 384d hybrid search (LanceDB vector + SQLite FTS5 RRF); pass `--skip-fastembed` to opt out
 * - Applies idempotent hybrid/cacheDir compatibility patch to `memorix` dist files when needed
 * - Installs `memorix-mcp-wrapper.mjs`, `ensure-serve-http.mjs`, `prune-snapshots.mjs`
 * - Initializes `~/.memorix/config.toml` from `templates/memorix/config.toml.example` (never overwrites existing unless --force-config)
 * - Installs OS auto-start for `memorix serve-http` (port 3211) and starts it immediately
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnAdapter } from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = {
    apiKey: process.env.OPENROUTER_API_KEY || '',
    model: 'baidu/ernie-5.5-flash-preview:free',
    home: os.homedir(),
    withFastembed: true,
    skipFastembed: false,
    skipInstall: false,
    noAutostart: false,
    forceConfig: false,
    prune: false,
    dryRun: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--api-key' && argv[i + 1]) opts.apiKey = argv[++i];
    else if (a === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (a === '--home' && argv[i + 1]) opts.home = path.resolve(argv[++i]);
    else if (a === '--with-fastembed') { opts.withFastembed = true; opts.skipFastembed = false; }
    else if (a === '--skip-fastembed') { opts.withFastembed = false; opts.skipFastembed = true; }
    else if (a === '--skip-install') opts.skipInstall = true;
    else if (a === '--no-autostart') opts.noAutostart = true;
    else if (a === '--force-config') opts.forceConfig = true;
    else if (a === '--prune') opts.prune = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h') opts.help = true;
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node scripts/setup-memorix.mjs [options]

Options:
  --api-key <key>     OpenRouter API key for ~/.memorix/config.toml (or set OPENROUTER_API_KEY)
  --model <slug>      LLM model slug (default: baidu/ernie-5.5-flash-preview:free)
  --home <dir>        Target home directory (default: os.homedir())
  --with-fastembed    Install/upgrade fastembed@^3.0.0 for local hybrid vector + FTS5 search (default)
  --skip-fastembed    Skip installing fastembed@^3.0.0 (pure SQLite FTS5/BM25 only)
  --skip-install      Skip global npm package installation (memorix / fastembed)
  --no-autostart      Skip OS auto-start registration and starting serve-http
  --force-config      Overwrite existing ~/.memorix/config.toml
  --prune             Run prune-snapshots.mjs after setup
  --dry-run           Show actions without writing files or running npm
`);
}

function stableNodeExe() {
  try {
    return fs.realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
}

function getGlobalNodeModulesDirs() {
  const dirs = new Set();
  const rawNodeDir = path.dirname(process.execPath);
  const realNodeDir = path.dirname(stableNodeExe());
  for (const d of [rawNodeDir, realNodeDir]) {
    dirs.add(path.join(d, 'node_modules'));
    dirs.add(path.resolve(d, '..', 'lib', 'node_modules'));
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    dirs.add(path.join(appData, 'npm', 'node_modules'));
  } else {
    dirs.add('/opt/homebrew/lib/node_modules');
    dirs.add('/usr/local/lib/node_modules');
  }
  return [...dirs];
}

let cachedNpmRootG;
function getNpmRootG() {
  if (cachedNpmRootG !== undefined) return cachedNpmRootG;
  try {
    const cmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const { file, argv, windowsVerbatimArguments } = spawnAdapter(cmd, ['root', '-g']);
    const res = spawnSync(file, argv, {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      ...(windowsVerbatimArguments ? { windowsVerbatimArguments } : {})
    });
    const out = (res.stdout || '').trim();
    cachedNpmRootG = res.status === 0 && out ? out : '';
  } catch {
    cachedNpmRootG = '';
  }
  return cachedNpmRootG;
}

function findGlobalModuleDir(pkgName) {
  const npmRoot = getNpmRootG();
  if (npmRoot) {
    const dir = path.join(npmRoot, pkgName);
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
  }
  for (const root of getGlobalNodeModulesDirs()) {
    const dir = path.join(root, pkgName);
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
  }
  return '';
}

function getPackageMajorVersion(pkgDir) {
  if (!pkgDir) return 0;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    const m = String(pkg?.version || '').match(/^(\d+)/);
    return m ? Number.parseInt(m[1], 10) : 0;
  } catch {
    return 0;
  }
}

const MEMORIX_DIST_REL_FILES = [
  'dist/index.js',
  'dist/cli/index.js',
  'dist/maintenance-runner.js',
  'dist/vector-backfill-runner.js',
  'dist/sdk.js',
  'dist/media-audio-runner.js',
  'dist/media-video-runner.js'
];

/**
 * Idempotent compatibility patch for memorix (e.g. v1.10.5) so fastembed@^3.0.0 + persistent hybrid search
 * work reliably with MEMORIX_ORAMA_HYDRATION_THRESHOLD=1:
 *  1. Centralizes fastembed cacheDir to MEMORIX_FASTEMBED_CACHE_DIR || ~/.memorix/models (never ./local_cache in repos).
 *  2. Allows searchObservationsDetailed to lazily initialize fastembed when startup used allowNetworkProbe: false.
 *  3. Fixes upgradeVectorSchemaAfterFirstEmbedding under largeCorpusLazyMode (observations.length === 0) so new
 *     observations persist 384d vectors into LanceDB.
 *  4. Allows getEmbeddingProvider({ allowNetworkProbe: false }) to load already-cached local fastembed ONNX without network.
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

    next = next.replace(
      /FlagEmbedding\.init\(\{\s*model: EmbeddingModel\.BGESmallENV15\s*\}\)/g,
      'FlagEmbedding.init({\n          model: EmbeddingModel.BGESmallENV15,\n          cacheDir: process.env.MEMORIX_FASTEMBED_CACHE_DIR || (await import("node:path")).default.join((await import("node:os")).default.homedir(), ".memorix", "models")\n        })'
    );
    next = next.replace(
      /if \(quality !== "fast" && embeddingEnabled && hasQuery && tier !== "fast"\)/g,
      'if (quality !== "fast" && (embeddingEnabled || !isEmbeddingExplicitlyDisabled()) && hasQuery && tier !== "fast")'
    );
    next = next.replace(
      /if \(getVectorDimensions\(\) === null && observations\.length > 0\) await reindexObservations\(\);/g,
      'if (getVectorDimensions() === null) { if (observations.length > 0) await reindexObservations(); else { await resetDb(); await getDb(); } }'
    );
    next = next.replace(
      /if \(options\.allowNetworkProbe === false\) \{\s*const mode = (getEmbeddingMode\d*)\(\);\s*if \(mode !== "api" && !\(mode === "auto" && hasAPIEmbeddingConfig\(\)\)\) \{\s*return null;\s*\}/g,
      'if (options.allowNetworkProbe === false) {\n    const mode = $1();\n    if (mode !== "api" && !(mode === "auto" && hasAPIEmbeddingConfig())) {\n      if (mode === "fastembed" || mode === "auto") {\n        const _fs = (await import("node:fs")).default;\n        const _path = (await import("node:path")).default;\n        const _os = (await import("node:os")).default;\n        const _cacheDir = process.env.MEMORIX_FASTEMBED_CACHE_DIR || _path.join(_os.homedir(), ".memorix", "models");\n        if (_fs.existsSync(_path.join(_cacheDir, "Qdrant_bge-small-en-v1.5-onnx-Q", "model_optimized.onnx"))) {\n          const _init = await createFastEmbedProvider();\n          if (_init) {\n            provider = markProviderReady(_init);\n            warnOnce(`[memorix] Embedding provider: ${provider.name} (${provider.dimensions}d)`);\n            return provider;\n          }\n        }\n      }\n      return null;\n    }'
    );

    if (next !== orig) {
      result.patched++;
      result.files.push(rel);
      if (!dryRun) {
        fs.writeFileSync(full, next, 'utf8');
      }
    }
  }
  return result;
}

function escapeTomlStringValue(val, label) {
  const str = String(val ?? '');
  if (/[\r\n]/.test(str)) {
    throw new Error(`Invalid multiline value for ${label}`);
  }
  return JSON.stringify(str).slice(1, -1);
}

function runNpm(args, dryRun) {
  const cmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  if (dryRun) {
    console.log(`[dry-run] ${cmd} ${args.join(' ')}`);
    return true;
  }
  const { file, argv, windowsVerbatimArguments } = spawnAdapter(cmd, args);
  const res = spawnSync(file, argv, {
    stdio: 'inherit',
    ...(windowsVerbatimArguments ? { windowsVerbatimArguments } : {})
  });
  return !res.error && res.status === 0;
}

function copyFileSynced(src, dest, dryRun) {
  const content = fs.readFileSync(src, 'utf8');
  if (fs.existsSync(dest) && fs.readFileSync(dest, 'utf8') === content) {
    console.log(`[ok] unchanged: ${dest}`);
    return;
  }
  if (dryRun) {
    console.log(`[dry-run] write ${dest}`);
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, content, 'utf8');
  console.log(`[ok] wrote ${dest}`);
}

function installAutostart(homeDir, nodeExe, ensureScript, dryRun) {
  if (process.platform === 'win32') {
    const startupDir = path.join(homeDir, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const vbsPath = path.join(startupDir, 'memorix-serve-http.vbs');
    const vbs = [
      'Set FSO = CreateObject("Scripting.FileSystemObject")',
      'Set WshShell = CreateObject("WScript.Shell")',
      `nodeExe = "${nodeExe.replace(/"/g, '""')}"`,
      'If Not FSO.FileExists(nodeExe) Then nodeExe = "node"',
      `WshShell.Run """" & nodeExe & """ ""${ensureScript.replace(/"/g, '""')}""", 0, False`,
      ''
    ].join('\r\n');
    if (dryRun) {
      console.log(`[dry-run] write ${vbsPath}`);
      return;
    }
    fs.mkdirSync(startupDir, { recursive: true });
    fs.writeFileSync(vbsPath, vbs, 'utf8');
    console.log(`[ok] autostart (Windows Startup): ${vbsPath}`);
    return;
  }

  if (process.platform === 'darwin') {
    const plistDir = path.join(homeDir, 'Library', 'LaunchAgents');
    const plistPath = path.join(plistDir, 'com.memorix.serve-http.plist');
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.memorix.serve-http</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeExe}</string>
    <string>${ensureScript}</string>
  </array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
`;
    if (dryRun) {
      console.log(`[dry-run] write ${plistPath}`);
      return;
    }
    fs.mkdirSync(plistDir, { recursive: true });
    fs.writeFileSync(plistPath, plist, 'utf8');
    console.log(`[ok] autostart (macOS LaunchAgent): ${plistPath}`);
    return;
  }

  const autostartDir = path.join(homeDir, '.config', 'autostart');
  const desktopPath = path.join(autostartDir, 'memorix-serve-http.desktop');
  const desktop = `[Desktop Entry]
Type=Application
Name=Memorix HTTP Server
Exec="${nodeExe}" "${ensureScript}"
Hidden=false
NoDisplay=true
X-GNOME-Autostart-enabled=true
`;
  if (dryRun) {
    console.log(`[dry-run] write ${desktopPath}`);
    return;
  }
  fs.mkdirSync(autostartDir, { recursive: true });
  fs.writeFileSync(desktopPath, desktop, 'utf8');
  console.log(`[ok] autostart (Linux XDG): ${desktopPath}`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const nodeExe = stableNodeExe();
  console.log(`[info] Node: ${nodeExe}`);
  console.log(`[info] Home: ${opts.home}`);

  let fastembedReady = opts.withFastembed && !opts.skipFastembed;

  if (!opts.skipInstall) {
    let memorixPkgDir = findGlobalModuleDir('memorix');
    if (!memorixPkgDir) {
      console.log('[step] Installing memorix globally...');
      if (!runNpm(['install', '-g', 'memorix', '--allow-scripts=better-sqlite3'], opts.dryRun)) {
        console.error('[error] Failed to install memorix.');
        process.exit(1);
      }
      memorixPkgDir = findGlobalModuleDir('memorix');
    } else {
      console.log('[ok] memorix already installed.');
    }

    if (fastembedReady) {
      const fastembedDir = findGlobalModuleDir('fastembed');
      const fastembedMajor = getPackageMajorVersion(fastembedDir);
      if (!fastembedDir || fastembedMajor < 3) {
        console.log(
          fastembedDir
            ? `[step] Upgrading fastembed (v${fastembedMajor || '?'} -> v3, HuggingFace Hub)...`
            : '[step] Installing fastembed@3 globally (with onnxruntime-node script)...'
        );
        if (!runNpm(['install', '-g', 'fastembed@3', '--allow-scripts=onnxruntime-node'], opts.dryRun)) {
          fastembedReady = false;
          console.warn('[warn] fastembed installation failed; continuing with SQLite FTS5 fallback (provider = "off").');
        }
      } else {
        console.log(`[ok] fastembed v${fastembedMajor}.x already installed.`);
      }

      if (fastembedReady && memorixPkgDir) {
        const patchRes = patchMemorixHybridSupport(memorixPkgDir, { dryRun: opts.dryRun });
        if (patchRes.patched > 0) {
          console.log(
            opts.dryRun
              ? `[dry-run] patch memorix hybrid/fastembed support in ${patchRes.patched} dist file(s)`
              : `[ok] patched memorix hybrid/fastembed support in ${patchRes.patched} dist file(s)`
          );
        } else {
          console.log('[ok] memorix hybrid/fastembed support already up to date.');
        }
      }
    }
  } else {
    console.log('[ok] skipping global npm installation (--skip-install).');
  }

  const memorixDir = path.join(opts.home, '.memorix');
  const wrapperDest = path.join(opts.home, 'mcp-servers', 'memorix', 'memorix-mcp-wrapper.mjs');
  const ensureDest = path.join(memorixDir, 'ensure-serve-http.mjs');
  const pruneDest = path.join(memorixDir, 'prune-snapshots.mjs');

  copyFileSynced(path.join(ROOT, 'templates', 'hooks', 'memorix-mcp-wrapper.mjs'), wrapperDest, opts.dryRun);
  copyFileSynced(path.join(ROOT, 'templates', 'memorix', 'ensure-serve-http.mjs'), ensureDest, opts.dryRun);
  copyFileSynced(path.join(ROOT, 'templates', 'memorix', 'prune-snapshots.mjs'), pruneDest, opts.dryRun);

  const configDest = path.join(memorixDir, 'config.toml');
  if (!fs.existsSync(configDest) || opts.forceConfig) {
    let tpl = fs.readFileSync(path.join(ROOT, 'templates', 'memorix', 'config.toml.example'), 'utf8');
    if (opts.apiKey) {
      const escapedKey = escapeTomlStringValue(opts.apiKey, '--api-key');
      tpl = tpl.replace(/<OPENROUTER_API_KEY>/g, () => escapedKey);
    }
    if (opts.model) {
      const escapedModel = escapeTomlStringValue(opts.model, '--model');
      tpl = tpl.replace(/baidu\/ernie-5\.5-flash-preview:free/g, () => escapedModel);
    }
    if (!fastembedReady) {
      tpl = tpl.replace(/^provider\s*=\s*"fastembed"/m, 'provider = "off"');
    }
    if (opts.dryRun) {
      console.log(`[dry-run] write ${configDest}`);
    } else {
      fs.mkdirSync(memorixDir, { recursive: true });
      fs.writeFileSync(configDest, tpl, 'utf8');
      console.log(`[ok] wrote ${configDest}${opts.apiKey ? '' : ' (remember to replace <OPENROUTER_API_KEY>)'}`);
    }
  } else {
    console.log(`[ok] keeping existing ${configDest}`);
  }

  const childEnv = {
    ...process.env,
    HOME: opts.home,
    USERPROFILE: opts.home
  };

  if (!opts.noAutostart) {
    installAutostart(opts.home, nodeExe, ensureDest, opts.dryRun);
    if (!opts.dryRun) {
      const res = spawnSync(nodeExe, [ensureDest], { stdio: 'inherit', env: childEnv });
      if (res.error || res.status !== 0) {
        console.error(`[error] ensure-serve-http failed (exit=${res.status ?? 1})${res.error ? `: ${res.error.message}` : ''}`);
        process.exit(res.status || 1);
      }
    } else {
      console.log(`[dry-run] ${nodeExe} ${ensureDest}`);
    }
  }

  if (opts.prune) {
    if (opts.dryRun) {
      console.log(`[dry-run] ${nodeExe} ${pruneDest}`);
    } else {
      const res = spawnSync(nodeExe, [pruneDest], { stdio: 'inherit', env: childEnv });
      if (res.error || res.status !== 0) {
        console.error(`[error] prune-snapshots failed (exit=${res.status ?? 1})${res.error ? `: ${res.error.message}` : ''}`);
        process.exit(res.status || 1);
      }
    }
  }

  console.log('\nDone. Next: run `memorix doctor` (or `.\\install.ps1 -EnableMemorix` / `./install.sh --memorix` to attach MCP & hooks to all coding agents).');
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
  main();
}
