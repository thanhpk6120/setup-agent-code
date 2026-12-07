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
    noSchedule: false,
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
    else if (a === '--no-schedule') opts.noSchedule = true;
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
  --no-autostart      Skip OS auto-start & maintenance schedule registration and starting serve-http
  --no-schedule       Skip registering the daily 03:00 DB maintenance scheduled job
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

function escapeXmlText(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeSystemdExecArg(val) {
  return String(val ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%');
}

export function installMaintenanceSchedule(homeDir, nodeExe, pruneScript, dryRun, { platform = process.platform, registerOsTask = samePath(homeDir, os.homedir()), spawnFn = spawnSync, uid = (typeof process.getuid === 'function' ? process.getuid() : null) } = {}) {
  const memorixDir = path.join(homeDir, '.memorix');
  const logPath = path.join(memorixDir, 'maintenance.log');

  if (platform === 'win32') {
    const vbsPath = path.join(memorixDir, 'memorix-maintenance.vbs');
    const vbs = [
      'Set FSO = CreateObject("Scripting.FileSystemObject")',
      'Set WshShell = CreateObject("WScript.Shell")',
      `nodeExe = "${nodeExe.replace(/"/g, '""')}"`,
      'If Not FSO.FileExists(nodeExe) Then nodeExe = "node"',
      `rc = WshShell.Run("""" & nodeExe & """ ""${pruneScript.replace(/"/g, '""')}"" --mode auto --log-file ""${logPath.replace(/"/g, '""')}""", 0, True)`,
      'WScript.Quit rc',
      ''
    ].join('\r\n');
    if (dryRun) {
      console.log(`[dry-run] write ${vbsPath}`);
      if (registerOsTask) console.log('[dry-run] register Windows Scheduled Task "MemorixMaintenance" (daily 03:00)');
      return { wrapperPath: vbsPath, registered: false };
    }
    fs.mkdirSync(memorixDir, { recursive: true });
    fs.writeFileSync(vbsPath, vbs, 'utf8');
    console.log(`[ok] maintenance launcher: ${vbsPath}`);
    if (!registerOsTask) {
      return { wrapperPath: vbsPath, registered: false };
    }

    const psScript = [
      '$ErrorActionPreference = "Stop"',
      '$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument ("//B //Nologo `"" + $env:MEMORIX_MAINT_VBS + "`"")',
      '$trigger = New-ScheduledTaskTrigger -Daily -At "03:00"',
      '$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew',
      'Register-ScheduledTask -TaskName "MemorixMaintenance" -Action $action -Trigger $trigger -Settings $settings -Description "Memorix daily lightweight DB optimization (03:00) and weekly Sunday deep cleanup + VACUUM" -Force | Out-Null'
    ].join('; ');
    const r = spawnFn('powershell', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000,
      env: { ...process.env, MEMORIX_MAINT_VBS: vbsPath }
    });
    if (!r.error && r.status === 0) {
      console.log('[ok] scheduled task (Windows): MemorixMaintenance (daily 03:00, deep VACUUM on Sundays)');
      return { wrapperPath: vbsPath, registered: true };
    }
    const fallback = spawnFn('schtasks', ['/Create', '/F', '/SC', 'DAILY', '/ST', '03:00', '/TN', 'MemorixMaintenance', '/TR', `wscript.exe //B //Nologo "${vbsPath}"`], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000
    });
    if (!fallback.error && fallback.status === 0) {
      console.log('[ok] scheduled task (Windows schtasks): MemorixMaintenance (daily 03:00, deep VACUUM on Sundays)');
      return { wrapperPath: vbsPath, registered: true };
    }
    console.warn(`[warn] Failed to register Windows Scheduled Task MemorixMaintenance: ${(r.stderr || fallback.stderr || r.error?.message || '').trim()}`);
    return { wrapperPath: vbsPath, registered: false };
  }

  if (platform === 'darwin') {
    const plistDir = path.join(homeDir, 'Library', 'LaunchAgents');
    const plistPath = path.join(plistDir, 'com.memorix.maintenance.plist');
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.memorix.maintenance</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXmlText(nodeExe)}</string>
    <string>${escapeXmlText(pruneScript)}</string>
    <string>--mode</string>
    <string>auto</string>
    <string>--log-file</string>
    <string>${escapeXmlText(logPath)}</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>3</integer>
    <key>Minute</key><integer>0</integer>
  </dict>
  <key>AbandonProcessGroup</key><true/>
</dict>
</plist>
`;
    if (dryRun) {
      console.log(`[dry-run] write ${plistPath}`);
      if (registerOsTask) console.log(`[dry-run] load macOS LaunchAgent ${plistPath}`);
      return { wrapperPath: plistPath, registered: false };
    }
    fs.mkdirSync(plistDir, { recursive: true });
    fs.writeFileSync(plistPath, plist, 'utf8');
    console.log(`[ok] maintenance schedule (macOS LaunchAgent): ${plistPath}`);
    if (!registerOsTask) {
      return { wrapperPath: plistPath, registered: false };
    }
    let loaded = false;
    let lastErr = '';
    if (Number.isInteger(uid)) {
      spawnFn('launchctl', ['bootout', `gui/${uid}`, plistPath], { encoding: 'utf8', timeout: 10000 });
      const bs = spawnFn('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { encoding: 'utf8', timeout: 10000 });
      if (!bs.error && bs.status === 0) loaded = true;
      else lastErr = (bs.stderr || bs.error?.message || '').trim();
    }
    if (!loaded) {
      const ld = spawnFn('launchctl', ['load', '-w', plistPath], { encoding: 'utf8', timeout: 10000 });
      if (!ld.error && ld.status === 0) loaded = true;
      else lastErr = (ld.stderr || ld.error?.message || lastErr || '').trim();
    }
    if (!loaded) {
      console.warn(`[warn] Wrote ${plistPath} but could not load LaunchAgent into launchd (${lastErr}). Run: launchctl load -w "${plistPath}"`);
    }
    return { wrapperPath: plistPath, registered: loaded };
  }

  const systemdDir = path.join(homeDir, '.config', 'systemd', 'user');
  const servicePath = path.join(systemdDir, 'memorix-maintenance.service');
  const timerPath = path.join(systemdDir, 'memorix-maintenance.timer');
  const service = `[Unit]
Description=Memorix DB Maintenance (daily light / Sunday deep VACUUM)

[Service]
Type=oneshot
KillMode=process
ExecStart="${escapeSystemdExecArg(nodeExe)}" "${escapeSystemdExecArg(pruneScript)}" --mode auto --log-file "${escapeSystemdExecArg(logPath)}"
`;
  const timer = `[Unit]
Description=Run Memorix DB Maintenance daily at 03:00

[Timer]
OnCalendar=*-*-* 03:00:00
Persistent=true

[Install]
WantedBy=timers.target
`;
  if (dryRun) {
    console.log(`[dry-run] write ${servicePath} & ${timerPath}`);
    if (registerOsTask) console.log('[dry-run] enable systemd user timer memorix-maintenance.timer');
    return { wrapperPath: timerPath, registered: false };
  }
  fs.mkdirSync(systemdDir, { recursive: true });
  fs.writeFileSync(servicePath, service, 'utf8');
  fs.writeFileSync(timerPath, timer, 'utf8');
  console.log(`[ok] maintenance schedule (Linux systemd user timer): ${timerPath}`);
  if (!registerOsTask) {
    return { wrapperPath: timerPath, registered: false };
  }
  const reload = spawnFn('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8', timeout: 10000 });
  const enable = (!reload.error && reload.status === 0)
    ? spawnFn('systemctl', ['--user', 'enable', '--now', 'memorix-maintenance.timer'], { encoding: 'utf8', timeout: 10000 })
    : reload;
  const enabled = !reload.error && reload.status === 0 && !enable.error && enable.status === 0;
  if (!enabled) {
    console.warn(`[warn] Wrote systemd timer units but could not enable memorix-maintenance.timer (${(enable.stderr || enable.error?.message || '').trim()}). Run: systemctl --user daemon-reload && systemctl --user enable --now memorix-maintenance.timer`);
  }
  return { wrapperPath: timerPath, registered: enabled };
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
    const stableAutostartNode = autostartNodeExe();
    installAutostart(opts.home, stableAutostartNode, ensureDest, opts.dryRun);
    if (!opts.noSchedule) {
      installMaintenanceSchedule(opts.home, stableAutostartNode, pruneDest, opts.dryRun);
    }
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
