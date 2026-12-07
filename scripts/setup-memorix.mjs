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
import { autostartNodeExe, spawnAdapter, trash } from '../core/lib/util.mjs';
import { patchFastembedMemory, patchMemorixHybridSupport } from '../templates/memorix/patch-memorix.mjs';

export { autostartNodeExe, patchFastembedMemory, patchMemorixHybridSupport };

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

function normalizeRootDir(p) {
  if (!p) return '';
  let resolved = path.resolve(p);
  if (fs.existsSync(resolved)) {
    try { resolved = fs.realpathSync(resolved); } catch {}
  }
  return resolved;
}

function samePath(a, b) {
  if (!a || !b) return false;
  const na = normalizeRootDir(a);
  const nb = normalizeRootDir(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function getEsmNodeModulesRoots(pkgDir) {
  if (!pkgDir) return [];
  const roots = [];
  const seen = new Set();
  let cur = normalizeRootDir(pkgDir);
  while (cur) {
    const base = path.basename(cur);
    const isNm = process.platform === 'win32' ? base.toLowerCase() === 'node_modules' : base === 'node_modules';
    const candidate = normalizeRootDir(isNm ? cur : path.join(cur, 'node_modules'));
    const key = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (candidate && !seen.has(key)) {
      seen.add(key);
      roots.push(candidate);
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return roots;
}

export function findPackageInRoots(pkgName, roots = [], markerRel = 'package.json') {
  const seen = new Set();
  for (const raw of roots) {
    const root = normalizeRootDir(raw);
    if (!root) continue;
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    if (seen.has(key)) continue;
    seen.add(key);
    const dir = path.join(root, pkgName);
    if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, markerRel))) {
      return dir;
    }
  }
  return '';
}

export function findGlobalModuleDir(pkgName, extraRoots = [], markerRel = 'package.json') {
  const candidates = [...extraRoots];
  const npmRoot = getNpmRootG();
  if (npmRoot) candidates.push(npmRoot);
  candidates.push(...getGlobalNodeModulesDirs());
  return findPackageInRoots(pkgName, candidates, markerRel);
}

export function resolvePostUpgradeFastembed({
  memorixPkgDir = '',
  fastembedRoots = null,
  dryRun = false,
  initialMajor = 0,
  findDir = null,
  trashFn = trash
} = {}) {
  if (dryRun && initialMajor < 3) {
    return { ready: true, dir: '', major: 3, skippedPatchReason: 'dry-run-pending-upgrade', trashedNested: '' };
  }
  const hasExplicitScope = Boolean(memorixPkgDir) || Array.isArray(fastembedRoots);
  const roots = Array.isArray(fastembedRoots)
    ? fastembedRoots
    : (memorixPkgDir ? getEsmNodeModulesRoots(memorixPkgDir) : []);
  const lookup = findDir || ((pkg, r) => (hasExplicitScope ? findPackageInRoots(pkg, r) : findGlobalModuleDir(pkg)));

  let resolvedDir = lookup('fastembed', roots);
  let resolvedMajor = getPackageMajorVersion(resolvedDir);
  let trashedNested = '';

  // If an outdated fastembed (<3) is nested directly inside memorix/node_modules, soft-delete it to Trash
  // ONLY when an ESM-reachable fastembed@3+ exists in the remaining ancestor node_modules roots.
  const nestedFastembed = memorixPkgDir ? path.join(memorixPkgDir, 'node_modules', 'fastembed') : '';
  if (!dryRun && resolvedDir && resolvedMajor < 3 && nestedFastembed && samePath(resolvedDir, nestedFastembed)) {
    const remainingRoots = roots.filter((r) => !samePath(r, path.dirname(nestedFastembed)));
    const fallbackDir = lookup('fastembed', remainingRoots);
    const fallbackMajor = getPackageMajorVersion(fallbackDir);
    if (fallbackDir && fallbackMajor >= 3) {
      let trashed = false;
      try {
        trashed = Boolean(trashFn(resolvedDir));
      } catch {
        trashed = false;
      }
      if (trashed) {
        trashedNested = resolvedDir;
        resolvedDir = lookup('fastembed', roots);
        resolvedMajor = getPackageMajorVersion(resolvedDir);
      }
    }
  }

  if (!resolvedDir || resolvedMajor < 3) {
    return { ready: false, dir: resolvedDir, major: resolvedMajor, shadowPath: resolvedDir, trashedNested };
  }
  return { ready: true, dir: resolvedDir, major: resolvedMajor, trashedNested };
}

export function applyPatchSafely(patchFn, pkgDir, { dryRun = false, label = '', warnFn = console.warn } = {}) {
  try {
    return patchFn(pkgDir, { dryRun });
  } catch (err) {
    warnFn(`[warn] failed to patch ${label || 'package'} under ${pkgDir}: ${err?.message || err}; continuing setup.`);
    return { checked: 0, patched: 0, files: [], error: err };
  }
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

  const memorixCliRel = path.join('dist', 'cli', 'index.js');

  if (!opts.skipInstall) {
    let memorixPkgDir = findGlobalModuleDir('memorix', [], memorixCliRel);
    if (!memorixPkgDir) {
      console.log('[step] Installing memorix globally...');
      if (!runNpm(['install', '-g', 'memorix', '--allow-scripts=better-sqlite3'], opts.dryRun)) {
        console.error('[error] Failed to install memorix.');
        process.exit(1);
      }
      memorixPkgDir = findGlobalModuleDir('memorix', [], memorixCliRel);
    } else {
      console.log('[ok] memorix already installed.');
    }

    if (memorixPkgDir) {
      const patchRes = applyPatchSafely(patchMemorixHybridSupport, memorixPkgDir, { dryRun: opts.dryRun, label: 'memorix' });
      if (patchRes.error) {
        // warning already logged by applyPatchSafely
      } else if (patchRes.checked === 0) {
        console.warn(`[warn] memorix dist files not found under ${memorixPkgDir}; skipped hybrid/stability patch.`);
      } else if (patchRes.patched > 0) {
        console.log(
          opts.dryRun
            ? `[dry-run] patch memorix hybrid/stability support in ${patchRes.patched} dist file(s)`
            : `[ok] patched memorix hybrid/stability support in ${patchRes.patched} dist file(s)`
        );
      } else {
        console.log('[ok] memorix hybrid/stability support already up to date.');
      }
    }

    if (fastembedReady) {
      const fastembedRoots = memorixPkgDir ? getEsmNodeModulesRoots(memorixPkgDir) : null;
      let fastembedDir = fastembedRoots
        ? findPackageInRoots('fastembed', fastembedRoots)
        : findGlobalModuleDir('fastembed');
      const fastembedMajor = getPackageMajorVersion(fastembedDir);
      let skipFastembedPatch = false;
      if (!fastembedDir || fastembedMajor < 3) {
        console.log(
          fastembedDir
            ? `[step] Upgrading fastembed (v${fastembedMajor || '?'} -> v3, HuggingFace Hub)...`
            : '[step] Installing fastembed@3 globally (with onnxruntime-node script)...'
        );
        if (!runNpm(['install', '-g', 'fastembed@3', '--allow-scripts=onnxruntime-node'], opts.dryRun)) {
          fastembedReady = false;
          console.warn('[warn] fastembed installation failed; continuing with SQLite FTS5 fallback (provider = "off").');
        } else {
          const resolved = resolvePostUpgradeFastembed({
            memorixPkgDir,
            fastembedRoots,
            dryRun: opts.dryRun,
            initialMajor: fastembedMajor
          });
          if (resolved.trashedNested) {
            console.log(`[ok] moved shadowed nested fastembed v2 to Trash: ${resolved.trashedNested}`);
          }
          if (resolved.skippedPatchReason === 'dry-run-pending-upgrade') {
            skipFastembedPatch = true;
            console.log('[dry-run] skipping fastembed ONNX patch until fastembed@3 is installed.');
          } else if (!resolved.ready) {
            fastembedReady = false;
            console.warn(
              resolved.shadowPath
                ? `[warn] fastembed still resolves to shadowed v${resolved.major || '?'} at ${resolved.shadowPath}; falling back to SQLite FTS5 (provider = "off").`
                : '[warn] fastembed@3 not found after installation; falling back to SQLite FTS5 (provider = "off").'
            );
          } else {
            fastembedDir = resolved.dir;
          }
        }
      } else {
        console.log(`[ok] fastembed v${fastembedMajor}.x already installed.`);
      }

      if (fastembedReady && fastembedDir && !skipFastembedPatch) {
        const fePatch = applyPatchSafely(patchFastembedMemory, fastembedDir, { dryRun: opts.dryRun, label: 'fastembed' });
        if (fePatch.error) {
          // warning already logged by applyPatchSafely
        } else if (fePatch.checked === 0) {
          console.warn(`[warn] fastembed lib files not found under ${fastembedDir}; skipped ONNX memory patch.`);
        } else if (fePatch.patched > 0) {
          console.log(
            opts.dryRun
              ? `[dry-run] patch fastembed ONNX memory/tensor disposal in ${fePatch.patched} file(s)`
              : `[ok] patched fastembed ONNX memory/tensor disposal in ${fePatch.patched} file(s)`
          );
        } else {
          console.log('[ok] fastembed ONNX memory/tensor disposal already up to date.');
        }
      }
    }
  } else {
    console.log('[ok] skipping global npm installation (--skip-install).');
  }

  const memorixDir = path.join(opts.home, '.memorix');
  const wrapperDest = path.join(opts.home, 'mcp-servers', 'memorix', 'memorix-mcp-wrapper.mjs');
  const patcherDest = path.join(memorixDir, 'patch-memorix.mjs');
  const ensureDest = path.join(memorixDir, 'ensure-serve-http.mjs');
  const pruneDest = path.join(memorixDir, 'prune-snapshots.mjs');

  copyFileSynced(path.join(ROOT, 'templates', 'hooks', 'memorix-mcp-wrapper.mjs'), wrapperDest, opts.dryRun);
  copyFileSynced(path.join(ROOT, 'templates', 'memorix', 'patch-memorix.mjs'), patcherDest, opts.dryRun);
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
    installAutostart(opts.home, autostartNodeExe(), ensureDest, opts.dryRun);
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
