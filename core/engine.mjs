#!/usr/bin/env node
// core/engine.mjs - single cross-platform setup engine (Windows + macOS + Linux).
// One pipeline, one option surface, one prompt order. Agent differences live in manifest/ + templates/.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import * as U from './lib/util.mjs';
import * as M from './lib/manifest.mjs';
import * as R from './lib/render.mjs';
import * as V from './lib/verify.mjs';
import * as D from './lib/deps.mjs';

const ROOT = M.ROOT;
const ENGINE_VERSION = '1.0.0';
const RESUME_FILE = process.env.SETUP_RESUME_ENV_PATH || path.join(os.tmpdir(), 'setup-agent-code', '.env');

let ctx;
let gitnexusScheduleState = null;

async function main() {
  const manifests = M.loadManifests(ROOT);
  const manifestErrors = M.validateManifests(manifests);
  if (manifestErrors.length) {
    manifestErrors.forEach((e) => U.log.error(`manifest: ${e}`));
    process.exit(2);
  }
  const opts = parseArgs(process.argv.slice(2), manifests.options);
  if (opts.help) return printHelp(manifests);
  if (opts.version) return console.log(`setup-agent-code ${ENGINE_VERSION}`);

  U.log.quiet = Boolean(opts.quiet) || Boolean(opts.json);
  U.log.verbose = Boolean(opts.verbose);

  const mode = opts['dry-run'] ? 'dry-run' : opts.doctor ? 'doctor' : 'install';
  ctx = await createContext(opts, manifests, mode);

  const plan = { phases: M.PHASES.map((p) => p.id), targets: ctx.targets, mode, options: opts };
  if (mode === 'dry-run') {
    const preview = await runAll(manifests, { previewOnly: true });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ...plan, prompts: ctx.promptOrder, mcp: [...ctx.selectedMcp], preview }, null, 2)}\n`);
    } else {
      U.log.info(`Dry-run: ${ctx.targets.join(', ')} | MCP: ${[...ctx.selectedMcp].join(', ') || 'none'}`);
      U.log.info(`Phases: ${plan.phases.join(' -> ')}`);
    }
    return;
  }
  if (mode === 'doctor') {
    const report = await runAll(manifests, { verifyOnly: true });
    finish(report, opts, manifests, mode);
    return;
  }
  const report = await runAll(manifests, {});
  finish(report, opts, manifests, mode);
}

// ---------------------------------------------------------------- options
function parseArgs(argv, optionsManifest) {
  const defs = new Map();
  for (const option of optionsManifest.options) {
    if (option.long) defs.set(option.long, option);
    if (option.short) defs.set(option.short, option);
    if (option.ps) defs.set(option.ps.toLowerCase(), option);
  }
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    let token = argv[i];
    if (token === '--') break;
    let inlineValue;
    if (token.includes('=')) {
      const [flag, ...rest] = token.split('=');
      token = flag;
      inlineValue = rest.join('=');
    }
    const key = token.toLowerCase();
    const def = defs.get(key) || defs.get(token);
    if (!def) {
      if (/^[-/]/.test(token)) {
        U.log.error(`Option khong hop le: ${token}`);
        U.log.error('Dung --help de xem danh sach option.');
        process.exit(2);
      }
      continue;
    }
    if (def.type === 'boolean') out[def.id] = true;
    else {
      const value = inlineValue ?? argv[i + 1];
      if (value === undefined || (/^-/.test(value) && def.id !== 'mcp')) {
        U.log.error(`Option ${token} can gia tri.`);
        process.exit(2);
      }
      out[def.id] = value;
      if (inlineValue === undefined) i += 1;
    }
  }
  out.target = (out.target || 'all').toLowerCase().replace(/_/g, '-');
  if (out.target === 'antigravity') out.target = 'antigravity-cli';
  if (out.target === 'roo') out.target = 'roo-code';
  if (out.memorix && out['no-memorix']) fail('Khong dung dong thoi --memorix va --no-memorix.');
  return out;
}

function fail(message) {
  U.log.error(message);
  process.exit(2);
}

function printHelp(manifests) {
  console.log(`setup-agent-code ${ENGINE_VERSION} - cai dat & cau hinh AI coding agents\n`);
  console.log('Usage: install.ps1 -Target <agent> [options]   |   install.sh --target <agent> [options]\n');
  console.log('Agents:');
  for (const agent of manifests.agents.agents) console.log(`  ${agent.id.padEnd(18)} ${agent.name}`);
  console.log('\nOptions:');
  for (const option of manifests.options.options) {
    const names = [option.ps, option.long].filter(Boolean).join(' / ');
    console.log(`  ${names.padEnd(34)} ${option.description || ''}`);
  }
  console.log('\nVi du:');
  console.log('  install.sh --target omp --dry-run --json');
  console.log('  install.ps1 -Target claude-code -EnableMemorix -OverwriteAll');
  console.log('  install.sh --mcp gitnexus,context7 --yes');
}

// ---------------------------------------------------------------- context
async function createContext(opts, manifests, mode) {
  const targets = M.sortTargets(manifests, opts.target);
  if (!targets.length || (opts.target !== 'all' && !M.agentById(manifests, opts.target))) {
    fail(`Target khong hop le: ${opts.target}. Hop le: all, ${manifests.agents.agents.map((a) => a.id).join(', ')}`);
  }
  const envFile = opts['env-file'] || path.join(ROOT, '.env');
  const env = { ...U.parseEnvFile(envFile) };
  const resume = U.parseEnvFile(RESUME_FILE);
  const prompt = U.createPrompt({ yes: Boolean(opts.yes) || mode === 'dry-run' });
  const interactive = prompt.interactive && !opts.force && !opts.yes;

  let reuse = false;
  if (interactive && Object.keys(resume).length) {
    U.log.info(`\n[?] Phat hien cau hinh tu lan chay truoc (${RESUME_FILE}):`);
    for (const [key, value] of Object.entries(resume)) {
      U.log.info(`    ${key} = ${/(KEY|TOKEN|SECRET|PASSWORD)/i.test(key) ? '***' : value}`);
    }
    const answer = await prompt.ask('[?] Su dung lai cau hinh cu? [Y/n]: ');
    reuse = !answer || /^y/i.test(answer);
  }
  const vars = reuse ? { ...resume, ...env } : { ...Object.fromEntries(Object.keys(resume).map((k) => [k, ''])), ...env };
  // Values the operator actually supplied (.env file or remembered answers), as opposed
  // to prompt defaults. Used to decide whether a re-run may rewrite a live config value.
  const explicitVars = new Set(Object.entries(vars).filter(([, value]) => value !== '' && value != null).map(([key]) => key));

  return {
    opts,
    manifests,
    mode,
    targets,
    prompt,
    interactive,
    vars,
    explicitVars,
    phases: [],
    results: [],
    warnings: [],
    errors: [],
    selectedMcp: new Set(),
    blockedMcp: new Set(),
    guidance: [],
    promptOrder: [],
    choices: {},
    reuse,
    username: os.userInfo().username,
    home: os.homedir(),
    isWin: U.isWin
  };
}

// ---------------------------------------------------------------- pipeline
async function runAll(manifests, { verifyOnly = false, previewOnly = false } = {}) {
  const report = { targets: [], results: [] };
  // Doctor has no P2/P3, so seed the selection from flags/defaults to know what to verify.
  if (verifyOnly && ctx.selectedMcp.size === 0) seedSelection(manifests);
  for (const target of ctx.targets) {
    const agent = M.agentById(manifests, target);
    const paths = M.resolvePaths(agent);
    const tokens = { ...paths.tokens };
    if (agent.credentialFile) tokens.credentials = tokens.credentials || tokens.dir;
    const agentCtx = { agent, paths, tokens, rows: [] };
    await runPhases(agentCtx, { verifyOnly, previewOnly });
    report.targets.push({ id: agent.id, rows: agentCtx.rows });
    report.results.push(...agentCtx.rows.map((r) => ({ ...r, agent: agent.id })));
  }
  return report;
}

async function runPhases(agentCtx, { verifyOnly, previewOnly }) {
  const phases = M.PHASES;
  const list = verifyOnly ? phases.filter((p) => ['P0', 'P11'].includes(p.id)) : phases;
  for (const phase of list) {
    if (previewOnly && !['P0', 'P1', 'P2', 'P3'].includes(phase.id)) continue;
    U.log.phase(phase.id, `${phase.title} [${agentCtx.agent.id}]`);
    ctx.phases.push({ id: phase.id, agent: agentCtx.agent.id });
    try {
      await PHASE_IMPL[phase.id](agentCtx);
    } catch (error) {
      U.log.error(`${phase.id} that bai: ${error.message}`);
      agentCtx.rows.push(V.result(`phase:${phase.id}`, 'FAIL', error.message));
      ctx.errors.push({ agent: agentCtx.agent.id, phase: phase.id, message: error.message });
      if (!verifyOnly) break;
    }
  }
}

async function ensureAgentBinary(c, binary) {
  const check = () => D.assessCommand(binary.command, binary.versionArgs || ['--version'], {
    version: binary.version,
    minVersion: binary.minVersion
  });
  const ensureBinInPath = async () => {
    const rawDir = binary.binDir?.[U.osKey];
    if (!rawDir) return;
    const dir = U.expand(rawDir);
    const candidates = U.isWin
      ? ['.exe', '.cmd', '.bat', ''].map((ext) => path.join(dir, `${binary.command}${ext}`))
      : [path.join(dir, binary.command)];
    if (!candidates.some((p) => D.fileExists(p))) return;
    await D.ensurePathRequirements(ctx, [{
      id: `${c.agent.id}-bin`,
      label: `${binary.command} bin`,
      path: dir,
      why: `chua ${binary.command}`
    }]);
  };

  let assess = check();
  if (assess.state === 'missing' && ctx.mode === 'install' && !ctx.opts['skip-install']) {
    await ensureBinInPath();
    assess = check();
  }

  // Check first: only ask for (re)install when the current state is not acceptable.
  if (assess.state === 'ok') {
    U.log.skip(`${binary.command} da cai dung: ${assess.detail}`);
    c.rows.push(V.result(`binary:${binary.command}`, 'PASS', assess.detail));
    return;
  }
  U.log.warn(`${binary.command}: ${assess.detail} [${assess.state}]`);

  const guidance = () => {
    if (!binary.installGuidance?.length) return;
    U.log.info('    Huong xu ly:');
    for (const step of binary.installGuidance) U.log.info(`      - ${step}`);
    ctx.guidance.push({ scope: `agent:${c.agent.id}`, steps: binary.installGuidance });
  };

  if (ctx.opts['skip-install']) {
    U.log.skip('skip-install: khong cai lai binary agent');
    c.rows.push(V.result(`binary:${binary.command}`, binary.optional ? 'WARN' : 'SKIP', assess.detail));
    return;
  }

  const question = assess.state === 'missing'
    ? `[?] Cai ${binary.command}? [Y/n]: `
    : `[?] ${binary.command} hien khong phu hop (${assess.state}). Cai lai/cap nhat? [Y/n]: `;
  const consent = await D.askConsent(ctx, question, true);
  if (!consent) {
    const status = binary.optional ? 'WARN' : 'FAIL';
    U.log.warn(`Khong cai lai ${binary.command}.`);
    c.rows.push(V.result(`binary:${binary.command}`, status, `nguoi dung tu choi (${assess.detail})`));
    guidance();
    return;
  }

  for (const action of binary.install?.[U.osKey] || []) {
    if (action.type === 'note') { U.log.warn(action.message); continue; }
    executeInstallAction(action, binary);
    D.refreshPath();
    await ensureBinInPath();
    if (check().state === 'ok') break;
  }
  assess = check();
  if (assess.state === 'ok') {
    U.log.ok(`${binary.command} san sang: ${assess.detail}`);
    c.rows.push(V.result(`binary:${binary.command}`, 'PASS', assess.detail));
  } else {
    const status = binary.optional ? 'WARN' : 'FAIL';
    if (status === 'FAIL') U.log.error(`${binary.command} van khong dung: ${assess.detail}`);
    else U.log.warn(`${binary.command} van khong dung: ${assess.detail}`);
    c.rows.push(V.result(`binary:${binary.command}`, status, assess.detail));
    guidance();
  }
}

// ACP adapter (e.g. claude-agent-acp, codex-acp) is auxiliary: missing/failed only WARNs
// because Review Gate still falls back to the next backend (orca/cli).
async function ensureAcpAdapter(c, adapter) {
  const check = () => D.assessCommand(adapter.command, adapter.versionArgs || ['--version'], {
    version: adapter.version,
    minVersion: adapter.minVersion
  });
  let assess = check();
  if (assess.state === 'ok') {
    U.log.skip(`${adapter.command} da cai dung: ${assess.detail}`);
    c.rows.push(V.result(`acp:${adapter.command}`, 'PASS', assess.detail));
    return;
  }
  U.log.warn(`${adapter.command}: ${assess.detail} [${assess.state}]`);

  const guidance = () => {
    if (!adapter.installGuidance?.length) return;
    U.log.info('    Huong xu ly:');
    for (const step of adapter.installGuidance) U.log.info(`      - ${step}`);
    ctx.guidance.push({ scope: `acp:${c.agent.id}`, steps: adapter.installGuidance });
  };

  if (ctx.opts['skip-install']) {
    U.log.skip('skip-install: khong cai ACP adapter');
    c.rows.push(V.result(`acp:${adapter.command}`, 'SKIP', assess.detail));
    return;
  }

  const question = assess.state === 'missing'
    ? `[?] Cai ACP adapter ${adapter.command}? [Y/n]: `
    : `[?] ACP adapter ${adapter.command} hien khong phu hop (${assess.state}). Cai lai/cap nhat? [Y/n]: `;
  const consent = await D.askConsent(ctx, question, true);
  if (!consent) {
    U.log.warn(`Khong cai ACP adapter ${adapter.command}.`);
    c.rows.push(V.result(`acp:${adapter.command}`, 'WARN', `nguoi dung tu choi (${assess.detail})`));
    guidance();
    return;
  }

  for (const action of adapter.install?.[U.osKey] || []) {
    if (action.type === 'note') { U.log.warn(action.message); continue; }
    executeInstallAction(action, adapter);
    D.refreshPath();
    if (check().state === 'ok') break;
  }
  assess = check();
  if (assess.state === 'ok') {
    U.log.ok(`${adapter.command} san sang: ${assess.detail}`);
    c.rows.push(V.result(`acp:${adapter.command}`, 'PASS', assess.detail));
  } else {
    U.log.warn(`${adapter.command} van khong dung: ${assess.detail}`);
    c.rows.push(V.result(`acp:${adapter.command}`, 'WARN', assess.detail));
    guidance();
  }
}

const PHASE_IMPL = {
  P0: async (c) => {
    U.log.info(`  OS: ${process.platform}/${process.arch} | Node: ${process.version} | Shell: ${process.env.SHELL || process.env.ComSpec || 'n/a'}`);
    U.log.info(`  Agent dir: ${c.paths.dir}`);
    const major = Number(process.versions.node.split('.')[0]);
    if (major < 22) U.log.warn(`Node ${process.version} < 22.18.0 - mot so MCP co the khong chay.`);
    if (ctx.mode === 'install') U.ensureDir(c.paths.dir);
  },

  P1: async (c) => {
    U.log.info(`  Target: ${c.agent.id} | Mode: ${ctx.mode} | Force: ${Boolean(ctx.opts.force)} | OverwriteAll: ${Boolean(ctx.opts['overwrite-all'])}`);
  },

  P2: async (c) => {
    const servers = ctx.manifests.mcp.servers;
    const explicit = parseMcpSelection(ctx.opts, servers);
    ctx.selectedMcp.clear();
    for (const server of servers) {
      if (explicit) {
        if (explicit.has(server.id)) ctx.selectedMcp.add(server.id);
        continue;
      }
      const saved = ctx.vars[`SETUP_MCP_${server.id.toUpperCase().replace(/-/g, '_')}`];
      const def = ctx.reuse && /^(true|false)$/.test(saved || '') ? saved === 'true' : server.default !== false;
      if (!ctx.interactive) {
        if (def) ctx.selectedMcp.add(server.id);
        continue;
      }
      const answer = await ctx.prompt.ask(`[?] Cai MCP '${server.id}' (${server.label})? [${def ? 'Y/n' : 'y/N'}]: `);
      const enabled = answer ? /^y/i.test(answer) : def;
      if (enabled) ctx.selectedMcp.add(server.id);
      U.saveEnvValue(RESUME_FILE, `SETUP_MCP_${server.id.toUpperCase().replace(/-/g, '_')}`, String(enabled));
    }
    if (ctx.opts.memorix) ctx.selectedMcp.add('memorix');
    if (ctx.opts['no-memorix']) ctx.selectedMcp.delete('memorix');
    U.log.info(`  MCP da chon: ${[...ctx.selectedMcp].join(', ') || 'none'}`);
  },

  P3: async (c) => {
    // Only ask for variables that the chosen MCP servers / target actually need.
    const all = ctx.manifests.prompts.prompts;
    const applicable = all.filter((p) => {
      if (p.when?.target && !ctx.targets.includes(p.when.target)) return false;
      if (p.when?.mcp && !ctx.selectedMcp.has(p.when.mcp)) return false;
      return true;
    });
    ctx.promptOrder = applicable.map((p) => p.key);
    for (const promptDef of applicable) {
      const { key } = promptDef;
      const current = ctx.vars[key];
      const shown = /(KEY|TOKEN|SECRET|PASSWORD)/i.test(key) ? (current ? '***' : '') : current;
      if (current) {
        U.log.skip(`Reuse ${key} = ${shown}`);
        continue;
      }
      if (promptDef.required && ctx.mode === 'dry-run') {
        ctx.vars[key] = promptDef.default || `<${key}>`;
        continue;
      }
      if (!ctx.interactive) {
        ctx.vars[key] = promptDef.default || '';
        if (promptDef.required && !ctx.vars[key] && ctx.mode !== 'dry-run') {
          U.log.warn(`Thieu ${key} (bat buoc) nhung dang chay non-interactive -> dung gia tri rong.`);
        }
        continue;
      }
      const suffix = promptDef.default ? ` [${promptDef.default}]` : '';
      const answer = await ctx.prompt.ask(`[?] ${promptDef.label}${suffix}: `);
      const trimmed = (answer || '').trim();
      if (trimmed) {
        ctx.explicitVars.add(key);
        U.saveEnvValue(RESUME_FILE, key, trimmed);
      }
      ctx.vars[key] = trimmed || promptDef.default || '';
    }
  },

  P4: async (c) => {
    const prereqs = D.loadPrerequisites(ROOT);
    // Map dependency -> MCP servers that need it, so a missing dep blocks only those servers.
    const consumersByDep = new Map();
    for (const id of ctx.selectedMcp) {
      if (ctx.blockedMcp.has(id)) continue;
      const server = ctx.manifests.mcp.servers.find((s) => s.id === id);
      for (const depId of server?.requires || []) {
        if (!consumersByDep.has(depId)) consumersByDep.set(depId, new Set());
        consumersByDep.get(depId).add(id);
      }
    }
    for (const dep of D.listDeps(prereqs)) {
      const consumers = new Set([...(consumersByDep.get(dep.id) || [])].filter((id) => !ctx.blockedMcp.has(id)));
      if (consumers.size === 0) continue;
      const requiredBy = [...consumers];
      const outcome = await D.ensureDependency(dep, ctx, { requiredBy });
      if (outcome.guidance?.length) ctx.guidance.push({ scope: `dep:${dep.id}`, steps: outcome.guidance });
      if (outcome.status === 'present' || outcome.status === 'installed') {
        c.rows.push(V.result(`dep:${dep.id}`, 'PASS', outcome.detail));
      } else if (outcome.status === 'skipped') {
        c.rows.push(V.result(`dep:${dep.id}`, 'SKIP', outcome.detail));
      } else {
        // declined / failed -> do not set up the MCP servers that depend on this.
        for (const mcpId of consumers) ctx.blockedMcp.add(mcpId);
        const status = outcome.status === 'failed' ? 'FAIL' : 'WARN';
        c.rows.push(V.result(`dep:${dep.id}`, status, `${outcome.detail} -> bo qua: ${requiredBy.join(', ')}`));
        U.log.warn(`MCP bi bo qua vi thieu ${dep.id}: ${requiredBy.join(', ')}`);
      }
    }
    if (ctx.opts['skip-install']) {
      U.log.skip('skip-install: bo qua kiem tra/cai prerequisites va PATH');
    } else {
      const pathResults = await D.ensurePathRequirements(ctx, prereqs.pathRequirements || []);
      for (const row of pathResults) {
        if (row.status === 'added') c.rows.push(V.result(`path:${row.id}`, 'PASS', `da them: ${row.detail}`));
        else if (row.status === 'declined') c.rows.push(V.result(`path:${row.id}`, 'WARN', `chua co trong PATH: ${row.detail}`));
      }
    }
    D.refreshPath();
    c.tokens.node = U.which('node') || 'node';
    c.tokens.npm = U.which('npm') || 'npm';
  },

  P5: async (c) => {
    if (c.agent.binary) await ensureAgentBinary(c, c.agent.binary);
    if (c.agent.acpAdapter) await ensureAcpAdapter(c, c.agent.acpAdapter);
  },

  P6: async (c) => {
    if (ctx.opts['skip-install']) { U.log.skip('skip-install: bo qua cai MCP'); return; }
    const processToolFile = path.join(ctx.home, 'mcp-servers', 'process-tool', 'mcp-server.mjs');
    const resolveFile = (value) => String(value)
      .replace(/<npm:([^>]+)>/g, (_, rel) => U.resolveNpmPath(rel))
      .replace(/<processTool>/g, processToolFile)
      .replace(/<jobMonitor>/g, processToolFile);
    for (const id of ctx.selectedMcp) {
      const server = ctx.manifests.mcp.servers.find((s) => s.id === id);
      if (!server) continue;
      if (ctx.blockedMcp.has(id)) {
        U.log.skip(`${id}: bo qua vi thieu dependency (xem huong xu ly o P4)`);
        c.rows.push(V.result(`install:${id}`, 'SKIP', 'thieu dependency'));
        continue;
      }
      if (id === 'cloakbrowser') {
        const ok = await installCloakbrowser(c, server);
        if (!ok) ctx.blockedMcp.add(id);
        c.rows.push(V.result(`install:${id}`, ok ? 'PASS' : 'FAIL', ok ? 'da cai' : 'copy/npm install that bai'));
        continue;
      }
      if (id === 'process-tool') {
        const ok = installProcessTool();
        if (!ok) ctx.blockedMcp.add(id);
        c.rows.push(V.result(`install:${id}`, ok ? 'PASS' : 'FAIL', ok ? processToolFile : 'khong copy duoc process-tool'));
        continue;
      }
      if (id === 'memorix') installMemorixWrapper();
      if (id === 'gitnexus') {
        const ok = installGitnexusTooling();
        if (!ok) {
          U.log.error('gitnexus: khong copy duoc wrapper/auto-index');
          ctx.blockedMcp.add(id);
          c.rows.push(V.result(`install:${id}`, 'FAIL', 'khong copy duoc wrapper/auto-index'));
          continue;
        }
      }

      const check = () => D.assessVerify(server.verify, resolveFile);
      let assess = check();
      // Check first: a healthy, correct-version MCP never triggers a reinstall prompt.
      if (assess.state === 'ok') {
        if (id === 'gitnexus') ensureGitnexusSchedule(c);
        U.log.skip(`${id}: da cai dung (${assess.detail})`);
        c.rows.push(V.result(`install:${id}`, 'PASS', assess.detail));
        continue;
      }
      U.log.warn(`${id}: ${assess.detail} [${assess.state}]`);

      const guidance = () => {
        if (!server.installGuidance?.length) return;
        U.log.info('    Huong xu ly:');
        for (const step of server.installGuidance) U.log.info(`      - ${step}`);
        ctx.guidance.push({ scope: `mcp:${id}`, steps: server.installGuidance });
      };

      const question = assess.state === 'missing'
        ? `[?] Cai MCP '${id}'? [Y/n]: `
        : `[?] '${id}' hien khong phu hop (${assess.state}). Cai lai/cap nhat? [Y/n]: `;
      const consent = await D.askConsent(ctx, question, true);
      if (!consent) {
        U.log.warn(`Khong cai lai ${id}.`);
        ctx.blockedMcp.add(id);
        c.rows.push(V.result(`install:${id}`, 'WARN', `nguoi dung tu choi (${assess.detail})`));
        guidance();
        continue;
      }

      for (const action of server.install?.[U.osKey] || []) {
        if (action.when && !evalWhen(action.when)) continue;
        executeInstallAction(action, server.verify);
        D.refreshPath();
        if (check().state === 'ok') break;
      }
      assess = check();
      if (assess.state === 'ok') {
        if (id === 'gitnexus') ensureGitnexusSchedule(c);
        U.log.ok(`${id} da cai dung: ${assess.detail}`);
        c.rows.push(V.result(`install:${id}`, 'PASS', assess.detail));
      } else {
        // A selected tool that did not install correctly is a failure, not a warning.
        U.log.error(`${id}: cai dat khong dung (${assess.detail})`);
        ctx.blockedMcp.add(id);
        c.rows.push(V.result(`install:${id}`, 'FAIL', assess.detail));
        guidance();
      }
    }
  },

  P7: async (c) => {
    const policy = await chooseWritePolicy();
    const activeServers = buildSelectedSpecs(c);
    const servers = [...activeServers, ...buildDisabledSpecs(c)];
    const vars = buildVars(c);
    const writes = [];

    for (const cfg of c.agent.configs || []) {
      const dest = M.resolveToken(cfg.dest, c.tokens);
      // Optional config: only written when the MCP server it belongs to is selected.
      if (cfg.whenMcp && (!ctx.selectedMcp.has(cfg.whenMcp) || ctx.blockedMcp.has(cfg.whenMcp))) {
        if (cfg.layerMerge && U.exists(dest) && (cfg.managedInserts || []).length) {
          let next = U.readText(dest);
          let removedAny = false;
          for (const insertId of cfg.managedInserts || []) {
            const stripped = stripYamlInsertEntry(next, insertId);
            if (stripped.removed) {
              next = stripped.text;
              removedAny = true;
            }
          }
          if (removedAny) {
            const hasYamlContent = next.split(/\r?\n/).some((line) => {
              const trimmed = line.trim();
              return trimmed && !trimmed.startsWith('#');
            });
            if (!hasYamlContent) {
              if (!U.trash(dest, false) && U.exists(dest)) {
                U.log.warn(`Khong xoa duoc ${dest} sau khi go ${cfg.managedInserts.join(', ')}`);
              }
            } else {
              U.backupFile(dest);
              U.writeFileAtomic(dest, next);
            }
          }
        }
        continue;
      }
      const rendered = R.renderTemplate(ROOT, cfg.template, vars, { json: cfg.kind === 'json' });
      if (cfg.kind === 'json') {
        let obj;
        try { obj = JSON.parse(rendered); } catch (e) { throw new Error(`template JSON loi (${cfg.template}): ${e.message}`); }
        const existing = R.readJsonIfExists(dest, { fallbackOnInvalid: policy === 'overwrite' || policy === 'skip' });
        // Merge whenever a live file exists: `--overwrite-all` must not delete
        // user data (hooks, MCP servers) the template does not know about.
        if (existing) obj = R.mergeKeepExisting(existing, obj);
        if (existing && (cfg.unionArrayKeys?.length || cfg.preserveDefaultKeys?.length)) {
          R.applyMergePreserveRules(existing, obj, {
            unionArrayKeys: cfg.unionArrayKeys,
            preserveDefaultKeys: cfg.preserveDefaultKeys
          });
        }
        if (existing && cfg.preserveFromExisting) {
          for (const [dotted, varName] of Object.entries(cfg.preserveFromExisting)) {
            if (ctx.explicitVars.has(varName)) continue;
            const liveVal = R.getByPath(existing, dotted);
            if ((typeof liveVal === 'string' && liveVal !== '') || (Array.isArray(liveVal) && liveVal.length > 0)) {
              R.setByPath(obj, dotted, Array.isArray(liveVal) ? [...liveVal] : liveVal);
            } else if (dotted === 'models' && typeof existing.model === 'string' && existing.model.trim()) {
              // Legacy single-key config ({ "model": "..." }): keep the user's model instead of template defaults.
              R.setByPath(obj, dotted, [existing.model.trim()]);
              R.deleteByPath(obj, 'model');
            }
          }
        }
        // `stripKeys` always applies (keys a new config version retired);
        // `stripKeysUnix` only drops settings that make no sense off Windows.
        for (const dotted of cfg.stripKeys || []) R.deleteByPath(obj, dotted);
        for (const dotted of (!isWindows() ? cfg.stripKeysUnix || [] : [])) R.deleteByPath(obj, dotted);
        if (cfg.hooks) applyHookRegistrations(obj, c);
        if (cfg.mcpMerge) {
          if (existing) {
            const mcpKey = c.agent.mcp.adapter === 'opencode-json' ? 'mcp' : 'mcpServers';
            obj[mcpKey] = (existing[mcpKey] && typeof existing[mcpKey] === 'object' && !Array.isArray(existing[mcpKey]))
              ? { ...existing[mcpKey] }
              : {};
          }
          attachMcp(obj, c.agent.mcp.adapter, servers, knownMcpIds(c), ctx.explicitVars, c.agent.id);
        }
        writes.push({ dest, kind: 'json', content: `${JSON.stringify(obj, null, 2)}\n`, preserve: cfg.preserve });
      } else if (cfg.kind === 'toml') {
        let text = rendered;
        if (cfg.mcpMerge) text = text.replace('# <<MCP_SERVERS>>', () => R.tomlMcpBlocks(servers));
        if (U.exists(dest)) {
          // The installer owns the MCP tables it can generate, so a de-selected
          // server disappears; every other table stays the user's.
          const headers = [];
          for (const id of knownMcpIds(c)) headers.push(`[mcp_servers.${id}]`, `[mcp_servers."${id}"]`);
          const preserveTableKeys = Object.entries(cfg.preserveFromExisting || {})
            .filter(([, varName]) => !ctx.explicitVars.has(varName))
            .map(([key]) => key);
          if (cfg.mcpMerge) {
            for (const srv of servers) {
              for (const [envKey, varName] of (srv.configurableEnv || new Map()).entries()) {
                if (!ctx.explicitVars.has(varName)) preserveTableKeys.push(`mcp_servers.${srv.id}.env.${envKey}`);
              }
            }
          }
          text = R.mergeToml(U.readText(dest), ensureTrailingNewline(text), {
            ownedHeaders: [...(cfg.ownedHeaders || []), ...headers],
            preserveTableKeys
          });
        }
        writes.push({ dest, kind: 'toml', content: ensureTrailingNewline(text), preserve: false });
      } else if (cfg.kind === 'yaml') {
        let text = rendered;
        if (cfg.mcpMerge) {
          if (c.agent.mcp?.adapter === 'goose-yaml') {
            const liveText = U.exists(dest) ? U.readText(dest) : text;
            const gooseServers = preserveServerEnvSecrets(servers, extractGooseMcpEnvs(liveText));
            text = R.mergeGooseConfig(liveText, gooseServers, knownMcpIds(c));
          } else {
            const liveYaml = U.exists(dest) ? U.readText(dest) : '';
            const dshServers = preserveServerEnvSecrets(servers, extractDshMcpEnvs(liveYaml));
            text = text.replace(/^[ \t]*# <<MCP_SERVERS>>[ \t]*$/m, (match) => {
              const pad = (match.match(/^[ \t]*/) || [''])[0];
              // A server the home layer owns (memorix) must not be duplicated here.
              const exclude = new Set(cfg.mcpExclude || []);
              return R.yamlMcpBlocks(dshServers.filter((server) => !exclude.has(server.id)), pad.length);
            });
          }
        }
        // A patch layer is merged entry-by-entry so user entries survive every write.
        if (cfg.layerMerge && U.exists(dest)) {
          const previous = U.readText(dest);
          // Preserve live values the operator did not explicitly re-supply.
          for (const [placeholder, varName] of Object.entries(cfg.preserveFromExisting || {})) {
            if (ctx.explicitVars.has(varName)) continue;
            text = preserveYamlScalar(previous, text, placeholder);
          }
          text = R.mergeYamlLayer(previous, text, {
            managedMcpIds: cfg.mcpMerge ? [...knownMcpIds(c)] : [],
            managedInsertIds: cfg.managedInserts || [],
            ownIds: cfg.ownIds || []
          });
        }
        writes.push({ dest, kind: 'yaml', content: ensureTrailingNewline(text), preserve: false });
      } else {
        let text = rendered;
        if (cfg.template === 'omp/models.yml' && U.exists(dest)) {
          text = R.mergeOmpModelsYaml(U.readText(dest), rendered, {
            preserveBaseUrl: !ctx.explicitVars.has('AI_BASE_URL'),
            preserveApiKey: !ctx.explicitVars.has('AI_API_KEY')
          });
        } else if (cfg.template === 'omp/config.yml' && U.exists(dest)) {
          text = R.mergeOmpConfigYaml(U.readText(dest), rendered);
        }
        writes.push({ dest, kind: 'yaml', content: ensureTrailingNewline(text), preserve: cfg.preserve });
      }
    }

    // MCP-only JSON files (omp mcp.json, claude.json)
    const mcpFile = M.resolveToken(c.agent.mcp.file, c.tokens);
    const coveredByConfig = (c.agent.configs || []).some((cfg) => M.resolveToken(cfg.dest, c.tokens) === mcpFile);
    if (!coveredByConfig && c.agent.mcp.adapter !== 'codex-toml' && c.agent.mcp.adapter !== 'dsh-yaml' && c.agent.mcp.adapter !== 'goose-yaml') {
      const parsedExisting = R.readJsonIfExists(mcpFile, { fallbackOnInvalid: policy === 'overwrite' || policy === 'skip' });
      if (parsedExisting !== null && (typeof parsedExisting !== 'object' || Array.isArray(parsedExisting))) {
        if (policy === 'overwrite' || policy === 'skip') {
          U.log.warn(`File JSON khong phai object (${mcpFile}) -> dung {} moi.`);
        } else {
          throw new Error(`File JSON khong hop le (khong phai object): ${mcpFile}`);
        }
      }
      const existing = (parsedExisting && typeof parsedExisting === 'object' && !Array.isArray(parsedExisting)) ? parsedExisting : {};
      attachMcp(existing, c.agent.mcp.adapter, servers, knownMcpIds(c), ctx.explicitVars, c.agent.id);
      writes.push({ dest: mcpFile, kind: 'json', content: `${JSON.stringify(existing, null, 2)}\n`, preserve: false });
    }

    // DSH credentials: never clobber an existing file (it holds real secrets + OAuth records).
    if (c.agent.credentialFile) {
      const dest = M.resolveToken(c.agent.credentialFile.dest, c.tokens);
      const content = R.renderTemplate(ROOT, c.agent.credentialFile.template, vars);
      writes.push({ dest, kind: 'yaml', content: ensureTrailingNewline(content), preserve: c.agent.credentialFile.preserve === false ? false : 'sealed' });
    }

    for (const write of writes) {
      await writeConfig(c, write, policy);
      // Windows DSH parity: sync web profile cordis.patch.yml to DSH Desktop app profile when present
      const isDshWebProfilePatch = U.isWin && c.agent.id === 'dsh' && write.dest.endsWith('cordis.patch.yml')
        && path.resolve(write.dest).toLowerCase() === path.resolve(M.resolveToken('<profile>/cordis.patch.yml', c.tokens)).toLowerCase();
      if (isDshWebProfilePatch) {
        const desktopProfileDir = path.join(process.env.APPDATA || '', 'dsh-desktop', 'harness', 'profiles', 'web');
        const desktopPatch = path.join(desktopProfileDir, 'cordis.patch.yml');
        if (U.exists(desktopProfileDir) && path.resolve(desktopPatch).toLowerCase() !== path.resolve(write.dest).toLowerCase()) {
          let desktopText = write.content;
          if (U.exists(desktopPatch)) {
            const rawDesktop = U.readText(desktopPatch);
            const marker = '# dsh-desktop legacy presets begin';
            const markerIdx = rawDesktop.indexOf(marker);
            const baseText = markerIdx !== -1 ? rawDesktop.slice(0, markerIdx) : rawDesktop;
            const legacyPresets = markerIdx !== -1 ? rawDesktop.slice(markerIdx) : '';
            const desktopCfg = (c.agent.configs || []).find((one) => one.mcpMerge);
            if (desktopCfg) {
              const cliEnvs = extractDshMcpEnvs(write.content);
              const desktopEnvs = extractDshMcpEnvs(baseText);
              const mergedEnvs = new Map(cliEnvs);
              for (const [id, envMap] of desktopEnvs) {
                mergedEnvs.set(id, { ...(mergedEnvs.get(id) || {}), ...envMap });
              }
              const desktopServers = preserveServerEnvSecrets(servers, mergedEnvs);
              const exclude = new Set(desktopCfg.mcpExclude || []);
              const renderedDesktop = R.renderTemplate(ROOT, desktopCfg.template, vars, { json: false });
              desktopText = ensureTrailingNewline(renderedDesktop.replace(/^[ \t]*# <<MCP_SERVERS>>[ \t]*$/m, (match) => {
                const pad = (match.match(/^[ \t]*/) || [''])[0];
                return R.yamlMcpBlocks(desktopServers.filter((server) => !exclude.has(server.id)), pad.length);
              }));
              for (const [placeholder, varName] of Object.entries(desktopCfg.preserveFromExisting || {})) {
                if (ctx.explicitVars.has(varName)) continue;
                const sourceText = extractYamlScalar(baseText, placeholder) !== null ? baseText : write.content;
                desktopText = preserveYamlScalar(sourceText, desktopText, placeholder);
              }
            }
            try {
              const mergedBase = R.mergeYamlLayer(baseText, desktopText, {
                managedMcpIds: [...knownMcpIds(c)],
                managedInsertIds: desktopCfg?.managedInserts || [],
                ownIds: desktopCfg?.ownIds || []
              });
              desktopText = legacyPresets ? `${mergedBase.trimEnd()}\n\n${legacyPresets}` : mergedBase;
            } catch (err) {
              U.log.warn(`Bo qua dong bo DSH Desktop ${desktopPatch} (fail-closed): ${err.message}`);
              continue;
            }
          }
          await writeConfig(c, { dest: desktopPatch, kind: 'yaml', content: ensureTrailingNewline(desktopText), preserve: false }, policy);
        }
      }
    }
    c.tokens.servers = activeServers;
  },

  P8: async (c) => {
    const policy = await chooseWritePolicy();
    const sections = {};
    for (const file of c.agent.instructionFiles) {
      const parts = (file.content || []).map((rel) => R.renderTemplate(ROOT, rel, buildVars(c)));
      const optional = [];
      for (const [key, rel] of Object.entries(file.optionalSections || {})) {
        const enabled = ctx.selectedMcp.has(key) && !ctx.blockedMcp.has(key);
        if (enabled) optional.push(R.renderTemplate(ROOT, rel, buildVars(c)));
      }
      const content = R.composeInstruction(parts, optional);
      const dest = M.resolveToken(file.dest, c.tokens);
      sections[dest] = content.length;
      await writeConfig(c, { dest, kind: 'markdown', content, preserve: false }, policy);
    }
    for (const forbidden of c.agent.forbiddenFiles || []) {
      const dest = M.resolveToken(forbidden.dest, c.tokens);
      if (!U.exists(dest)) continue;
      U.log.warn(`File di san khong con dung: ${dest} (${forbidden.code}) -> chuyen vao Thung rac`);
      U.trash(dest, ctx.mode !== 'install');
    }
  },

  P9: async (c) => {
    const source = path.join(ROOT, 'skills');
    if (!U.exists(source)) { U.log.warn('Khong tim thay thu muc skills/ canonical.'); return; }
    const withMemorix = ctx.selectedMcp.has('memorix') && !ctx.blockedMcp.has('memorix');
    const withGitnexus = ctx.selectedMcp.has('gitnexus') && !ctx.blockedMcp.has('gitnexus');
    const dests = [c.agent.skillsDir, ...(c.agent.extraSkillsDirs || [])]
      .map((d) => M.resolveToken(d, c.tokens));
    for (const dest of dests) {
      for (const name of U.listDirs(source)) {
        if (!withMemorix && name.startsWith('memorix-')) continue;
        if (!withGitnexus && name.startsWith('gitnexus-')) continue;
        const target = path.join(dest, name);
        // Existing skill ownership is unknown, even when its name matches canonical.
        if (fs.existsSync(target)) continue;
        U.copyDir(path.join(source, name), target);
      }
      const refreshManagedAgentSkills = Boolean(ctx.opts.force || ctx.opts['overwrite-all']);
      for (const relSkill of c.agent.agentSkills || []) {
        const srcSkill = path.join(ROOT, 'templates', relSkill);
        const target = path.join(dest, path.basename(srcSkill));
        if (!U.exists(srcSkill)) continue;
        if (fs.existsSync(target) && !refreshManagedAgentSkills) continue;
        U.copyDir(srcSkill, target);
      }
      U.log.ok(`skills -> ${dest} (${U.listDirs(dest).length} skills)`);
    }
  },

  P10: async (c) => {
    const hooks = c.agent.hooks || [];
    const policy = hooks.length ? await chooseWritePolicy() : 'skip';
    for (const hook of hooks) {
      if (hook.whenMcp && (!ctx.selectedMcp.has(hook.whenMcp) || ctx.blockedMcp.has(hook.whenMcp))) continue;
      const dest = M.resolveToken(hook.dest, c.tokens);
      if (hook.template) {
        const content = R.renderTemplate(ROOT, hook.template, buildVars(c));
        await writeConfig(c, { dest, kind: 'script', content, preserve: false }, 'overwrite');
        if (!U.isWin) { try { fs.chmodSync(dest, 0o755); } catch {} }
      }
      if (hook.register) {
        const file = M.resolveToken(hook.register.file, c.tokens);
        if (ctx.mode === 'install' && policy === 'skip') {
          U.log.skip(`giu nguyen ${file}`);
          continue;
        }
        let obj = {};
        try {
          obj = R.readJsonIfExists(file) || {};
        } catch (err) {
          if (policy === 'overwrite' || ctx.mode !== 'install') {
            if (ctx.mode === 'install' && U.exists(file)) U.backupFile(file);
            obj = {};
          } else {
            throw err;
          }
        }
        if (hook.register.key) {
          R.registerJsonArray(obj, hook.register.key, hook.register.value);
        } else {
          const command = M.resolveToken(hook.register.command, { ...c.tokens, dirPath: c.paths.dir.split(path.sep).join('/') });
          R.registerJsonHook(obj, { name: hook.register.name, event: hook.register.event, matcher: hook.register.matcher, command, shape: hook.register.shape, timeout: hook.register.timeout });
        }
        stripRetiredHooks(obj);
        R.writeJson(file, obj, ctx.mode !== 'install');
        U.log.ok(`hook ${hook.register.event || hook.register.key} -> ${file}`);
      }
    }
    for (const plugin of c.agent.plugins || []) {
      await ensurePlugin(c, plugin);
    }
    for (const localPlugin of c.agent.localPlugins || []) {
      const selected = !localPlugin.whenMcp
        || (ctx.selectedMcp.has(localPlugin.whenMcp) && !ctx.blockedMcp.has(localPlugin.whenMcp));
      if (!selected) {
        removeLocalPlugin(c, localPlugin);
        continue;
      }
      await ensureLocalPlugin(c, localPlugin);
    }
    await ensureAgentNpmDeps(c);
    // Memorix runs MCP-only across all agents; do not install CLI lifecycle hooks
    // because spawning `memorix hook` per prompt/tool adds multi-second latency.
  },

  P11: async (c) => {
    const rows = [];
    const isDoctor = ctx.mode === 'doctor';
    // Doctor verifies what is actually configured; install verifies what we just selected.
    let activeMcp = [...ctx.selectedMcp].filter((id) => !ctx.blockedMcp.has(id));
    if (isDoctor) {
      const configuredMcp = inferConfiguredMcp(c);
      activeMcp = configuredMcp || [];
      if (configuredMcp && !configuredMcp.length) rows.push(V.result('mcp', 'SKIP', 'chua co MCP nao duoc cau hinh'));
      const retiredSet = new Set(ctx.manifests?.mcp?.retired || []);
      for (const rId of activeMcp) {
        if (retiredSet.has(rId)) {
          rows.push(V.result(`mcp-retired:${rId}`, 'WARN', 'con ton tai MCP da go bo — chay lai installer de don sach'));
        }
      }
      activeMcp = activeMcp.filter((id) => !retiredSet.has(id));
    }
    rows.push(...V.verifyFiles(c.agent, c.tokens));
    rows.push(...V.verifyBinary(c.agent, { skipInstall: Boolean(ctx.opts["skip-install"]), mode: ctx.mode }));
    rows.push(...V.verifyAcpAdapter(c.agent, { skipInstall: Boolean(ctx.opts["skip-install"]) }));
    rows.push(...V.verifyConfigEntries(c.agent, c.tokens, activeMcp));
    if (isDoctor) {
      for (const plugin of c.agent.plugins || []) rows.push(verifyPlugin(c, plugin));
    }
    if (U.isWin && c.agent.id === 'dsh') {
      const desktopProfileDir = path.join(process.env.APPDATA || '', 'dsh-desktop', 'harness', 'profiles', 'web');
      const desktopPatch = path.join(desktopProfileDir, 'cordis.patch.yml');
      if (U.exists(desktopPatch)) {
        const text = U.readText(desktopPatch);
        const hasMock = /acc-mock/i.test(text);
        rows.push(V.result('desktop:cordis.patch.yml', hasMock ? 'FAIL' : 'PASS', hasMock ? 'chua test artifact acc-mock' : desktopPatch));
        const desktopExcluded = new Set((c.agent.configs || []).find((cfg) => cfg.mcpMerge)?.mcpExclude || []);
        for (const id of activeMcp.filter((one) => !desktopExcluded.has(one))) {
          const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const present = new RegExp(`^\\s*-\\s+id:\\s*["']?mcp-${escapedId}["']?\\s*(?:#.*)?$`, 'm').test(text);
          rows.push(V.result(`desktop-mcp:${id}`, present ? 'PASS' : 'FAIL', 'desktop/cordis.patch.yml'));
        }
        const hasSafeFs = text.includes('- id: safe-fs-replace');
        rows.push(V.result('desktop:plugin:safe-fs-replace', hasSafeFs ? 'PASS' : 'WARN', hasSafeFs ? 'da cai trong desktop patch' : 'chua cai trong desktop patch'));
      }
    }
    if (!isDoctor) {
      for (const id of ctx.blockedMcp) {
        rows.push(V.result(`mcp:${id}`, 'WARN', 'khong duoc cau hinh (thieu dependency) - xem huong xu ly'));
      }
    }
    // Version pin check (e.g. mcp-atlassian==0.23.1) even when the MCP was already installed.
    const processToolFile = `${ctx.home || ''}/mcp-servers/process-tool/mcp-server.mjs`;
    const resolveFile = (value) => String(value)
      .replace(/<npm:([^>]+)>/g, (_, rel) => U.resolveNpmPath(rel))
      .replace(/<processTool>/g, processToolFile)
      .replace(/<jobMonitor>/g, processToolFile);
    const serversForVerify = isDoctor
      ? (ctx.manifests?.mcp?.servers || []).filter((server) => activeMcp.includes(server.id)).map((server) => ({ id: server.id, server }))
      : (c.tokens.servers || buildSelectedSpecs(c));
    for (const row of serversForVerify) {
      const verify = row.server?.verify;
      if (!verify?.version && !verify?.minVersion) continue;
      const assess = D.assessVerify(verify, resolveFile);
      rows.push(V.result(`version:${row.id}`, assess.state === 'ok' ? 'PASS' : 'FAIL', assess.detail));
    }
    if (ctx.mode === 'install' && !ctx.opts['skip-install'] && c.tokens.servers) {
      for (const server of c.tokens.servers) {
        if (!U.which(server.spec.command === 'node' ? 'node' : server.spec.command.split(/[\\/]/).pop())) continue;
        const row = await V.handshake(server.spec);
        rows.push({ ...row, check: `handshake:${server.id}` });
      }
    }
    c.rows.push(...rows);
    U.log.info(`\n${V.formatTable(rows)}`);
    const counts = V.summarize(rows);
    U.log.info(`  Tong: PASS=${counts.PASS} WARN=${counts.WARN} FAIL=${counts.FAIL} SKIP=${counts.SKIP}`);
  },

  P12: async (c) => {
    U.log.ok(`Hoan tat ${c.agent.id}`);
  }
};

// ---------------------------------------------------------------- helpers
function ensureTrailingNewline(text) {
  return text.endsWith('\n') ? text : `${text}\n`;
}

function parseMcpSelection(opts, servers) {
  if (opts.preset) {
    if (opts.preset === 'minimal') return new Set();
    if (opts.preset === 'standard') return new Set(servers.filter((s) => s.default !== false).map((s) => s.id));
    if (opts.preset === 'full') return new Set(servers.map((s) => s.id));
    fail(`Preset khong hop le: ${opts.preset}`);
  }
  if (!opts.mcp) return null;
  if (opts.mcp === 'all') return new Set(servers.map((s) => s.id));
  if (opts.mcp === 'none') return new Set();
  const wanted = opts.mcp.split(',').map((s) => s.trim()).filter(Boolean);
  for (const id of wanted) if (!servers.some((s) => s.id === id)) fail(`MCP khong ton tai: ${id}`);
  return new Set(wanted);
}

function seedSelection(manifests) {
  const servers = manifests.mcp.servers;
  const explicit = parseMcpSelection(ctx.opts, servers);
  if (explicit) for (const id of explicit) ctx.selectedMcp.add(id);
  else for (const server of servers) if (server.default !== false) ctx.selectedMcp.add(server.id);
  if (ctx.opts.memorix) ctx.selectedMcp.add('memorix');
  if (ctx.opts['no-memorix']) ctx.selectedMcp.delete('memorix');
}

/** Read which MCP servers a rendered config actually contains (used by --doctor). */
function inferConfiguredMcp(c) {
  const file = M.resolveToken(c.agent.mcp.file, c.tokens);
  if (!U.exists(file)) return null;
  const text = U.readText(file);
  const adapter = c.agent.mcp.adapter;
  if (adapter === 'codex-toml') {
    const names = [];
    const state = new Map();
    let current = null;
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (trimmed.startsWith('[')) {
        const segs = R.tomlHeaderSegments(R.stripTomlInlineComment(trimmed).trim());
        if (segs && segs.length === 2 && segs[0] === 'mcp_servers' && segs[1]) {
          current = segs[1];
          if (!state.has(current)) { state.set(current, true); names.push(current); }
        } else {
          current = null;
        }
        continue;
      }
      if (current && /^enabled\s*=\s*false\b/.test(R.stripTomlInlineComment(trimmed))) {
        state.set(current, false);
      }
    }
    return names.filter((name) => state.get(name) !== false);
  }
  if (adapter === 'dsh-yaml') {
    const names = [];
    const seen = new Set();
    let current = null;
    let disabled = false;
    const flush = () => {
      if (current && !disabled && !seen.has(current)) {
        seen.add(current);
        names.push(current);
      }
      current = null;
      disabled = false;
    };
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*-\s+id:\s*["']?mcp-([A-Za-z0-9_-]+)["']?\s*(?:#.*)?$/);
      if (m) {
        flush();
        current = m[1];
        continue;
      }
      if (current && /^\s+disabled:\s*true\s*(?:#.*)?$/.test(line)) disabled = true;
    }
    flush();
    return names;
  }
  if (adapter === 'goose-yaml') {
    const extMatch = text.match(/^extensions:\s*(?:\{\})?\s*(?:#.*)?$/m);
    if (!extMatch) return [];
    const after = text.slice(extMatch.index + extMatch[0].length);
    const names = [];
    const known = knownMcpIds(c);
    let current = null;
    let disabled = false;
    const flush = () => {
      if (current && !disabled && known.has(current)) names.push(current);
      current = null;
      disabled = false;
    };
    for (const line of after.split(/\r?\n/)) {
      if (/^[^\s#]/.test(line)) break;
      const m = line.match(/^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/);
      if (m) {
        flush();
        current = m[1];
        continue;
      }
      if (current && /^    enabled:\s*false\s*(?:#.*)?$/.test(line)) disabled = true;
    }
    flush();
    return names;
  }
  try {
    const obj = JSON.parse(text);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const servers = obj[adapter === 'opencode-json' ? 'mcp' : 'mcpServers'];
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return null;
    const isDisabled = (entry) => Boolean(
      entry && typeof entry === 'object' && !Array.isArray(entry)
      && (entry.disabled === true || entry.enabled === false)
    );
    if (adapter !== 'opencode-json') {
      return Object.keys(servers).filter((key) => !isDisabled(servers[key]));
    }
    const names = new Set();
    for (const key of Object.keys(servers)) {
      if (key !== 'servers' && !isDisabled(servers[key])) names.add(key);
    }
    if (servers.servers && typeof servers.servers === 'object' && !Array.isArray(servers.servers)) {
      for (const key of Object.keys(servers.servers)) {
        if (!isDisabled(servers.servers[key]) && !isDisabled(servers[key])) names.add(key);
      }
    }
    return [...names];
  } catch { return null; }
}

function evalWhen(condition) {
  if (!condition) return true;
  if (condition.startsWith('!')) return !U.which(condition.slice(1));
  return Boolean(U.which(condition));
}

function executeInstallAction(action, meta) {
  if (action.type === 'npm') {
    U.log.info(`  npm install -g ${action.package} ...`);
    let r = U.run('npm', ['install', '-g', action.package], { allowFail: true });
    if (!r.ok) {
      U.log.warn(`npm install that bai, thu lai voi --force: ${(r.stderr || '').slice(0, 200)}`);
      r = U.run('npm', ['install', '-g', action.package, '--force'], { allowFail: true });
    }
    return r.ok;
  }
  if (action.type === 'powershell') {
    return U.run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', action.script], { allowFail: true }).ok;
  }
  if (action.type === 'shell') {
    return U.run('bash', ['-lc', action.script], { allowFail: true }).ok;
  }
  if (action.type === 'note') { U.log.warn(action.message); return false; }
  if (action.cmd) {
    const bin = U.which(action.cmd) || action.cmd;
    U.log.info(`  ${action.cmd} ${(action.args || []).join(' ')}`);
    return U.run(bin, action.args || [], { allowFail: true }).ok;
  }
  return false;
}

function buildVars(c) {
  const servers = c.tokens.servers || buildSelectedSpecs(c);
  const gitnexus = servers.find((s) => s.id === 'gitnexus');
  const context7 = servers.find((s) => s.id === 'context7');
  const gitnexusBinIndex = gitnexus?.spec?.args?.indexOf('--bin') ?? -1;
  const gitnexusPath = gitnexus
    ? (gitnexus.spec.command === 'cmd'
      ? gitnexus.spec.args[1]
      : (gitnexusBinIndex >= 0 && gitnexus.spec.args[gitnexusBinIndex + 1])
        || (gitnexus.spec.command === 'node' ? (U.resolveStableBin?.('gitnexus') || 'gitnexus') : gitnexus.spec.command))
    : 'gitnexus';
  const cloak = servers.find((s) => s.id === 'cloakbrowser');
  const processTool = servers.find((s) => s.id === 'process-tool');
  return {
    ...ctx.vars,
    AI_BASE_URL: ctx.vars.AI_BASE_URL || 'http://localhost:20128/v1',
    AI_API_KEY: ctx.vars.AI_API_KEY || '',
    JIRA_URL: ctx.vars.JIRA_URL || 'https://jira.cybertech.vn',
    JIRA_PERSONAL_TOKEN: ctx.vars.JIRA_PERSONAL_TOKEN || '',
    CONFLUENCE_URL: ctx.vars.CONFLUENCE_URL || 'https://conf.cybertech.vn',
    CONFLUENCE_PERSONAL_TOKEN: ctx.vars.CONFLUENCE_PERSONAL_TOKEN || '',
    CONTEXT7_API_KEY: ctx.vars.CONTEXT7_API_KEY || '',
    AGY_MODEL: ctx.vars.AGY_MODEL || 'custom/claude-sonnet-5',
    AGY_AGENT_MODE: ctx.vars.AGY_AGENT_MODE || 'accept-edits',
    AGY_PICKER_GROUPING: ctx.vars.AGY_PICKER_GROUPING || 'grouped',
    GITNEXUS_PATH: gitnexusPath,
    CONTEXT7_PATH: context7 ? context7.spec.args[0] : '',
    CLOAKBROWSER_SCRIPT: cloak ? cloak.spec.args[0] : '',
    PROCESS_TOOL_SCRIPT: processTool ? processTool.spec.args[0] : '',
    JOB_MONITOR_SCRIPT: processTool ? processTool.spec.args[0] : '',
    OMP_EXT_DIR: c.paths.extra.ompExt || '',
    // memorix-gate.ts is installed only when the Memorix MCP is selected (whenMcp: memorix),
    // so its extensions: entry must be conditional too or OMP tries to load a missing file.
    OMP_MEMORIX_GATE_EXT: ctx.selectedMcp.has('memorix') && !ctx.blockedMcp.has('memorix')
      ? '  - ~/.omp/extensions/memorix-gate.ts'
      : '',
    // Git Bash is Windows-only; on Unix the line would point at a nonexistent path.
    OMP_SHELL_PATH: isWindows() ? 'shellPath: C:\\Program Files\\Git\\bin\\bash.exe' : '',
    CLAUDE_DIR: c.paths.dir,
    CLAUDE_HUD_PATH: path.join(c.paths.dir, 'hud', 'hud.mjs').split(path.sep).join('/'),
    // Do not quote AGY_HUD_PATH: agy's statusline_runner splits on whitespace without unquoting.
    AGY_HUD_PATH: path.join(c.paths.dir, 'hud', 'hud.mjs').split(path.sep).join('/'),
    MEMORIX_WRAPPER: path.join(ctx.home, 'mcp-servers', 'memorix', 'memorix-mcp-wrapper.mjs').split(path.sep).join('/'),
    MEMORIX_BIN: (U.resolveStableBin?.('memorix') || U.which('memorix') || 'memorix').split(path.sep).join('/'),
    HOME: ctx.home,
    USERPROFILE: ctx.home,
    OS: process.platform
  };
}

const YAML_SCALAR_PATTERN = '"(?:[^"\\\\]|\\\\.)*"|\'(?:[^\']|\'\')*\'|[^\\s#]+';

function extractYamlScalar(text, placeholder) {
  const escaped = String(placeholder).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = String(text || '').match(new RegExp(`^[ \\t]*${escaped}:[ \\t]*(${YAML_SCALAR_PATTERN})[ \\t]*(?:#.*)?$`, 'm'));
  if (!match) return null;
  const val = match[1];
  return unquoteYamlScalar(val) === '' ? null : val;
}

function preserveYamlScalar(previousText, targetText, placeholder) {
  const val = extractYamlScalar(previousText, placeholder);
  if (val === null) return targetText;
  const escaped = String(placeholder).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return String(targetText || '').replace(
    new RegExp(`^([ \\t]*${escaped}:[ \\t]*)(?:${YAML_SCALAR_PATTERN})`, 'm'),
    (_, prefix) => `${prefix}${val}`
  );
}

function configurableEnvVarMap(server) {
  const out = new Map();
  const promptEnv = new Set(Array.isArray(server?.env) ? server.env : []);
  for (const [envKey, rawVal] of Object.entries(server?.spec?.env || {})) {
    const m = String(rawVal || '').match(/^\$\{([A-Z0-9_]+)\}$/);
    if (m && (promptEnv.size === 0 || promptEnv.has(m[1]))) {
      out.set(envKey, m[1]);
    }
  }
  return out;
}

function mcpResolvers() {
  return {
    bin: (name) => U.resolveStableBin?.(name) ?? U.which(name),
    npmPath: (rel) => U.resolveNpmPath(rel),
    cloakbrowser: path.join(ctx.home, 'mcp-servers', 'cloakbrowser', 'mcp-server-full.mjs'),
    memorixWrapper: path.join(ctx.home, 'mcp-servers', 'memorix', 'memorix-mcp-wrapper.mjs'),
    gitnexusWrapper: path.join(ctx.home, 'mcp-servers', 'gitnexus', 'gitnexus-mcp-wrapper.mjs'),
    processTool: path.join(ctx.home, 'mcp-servers', 'process-tool', 'mcp-server.mjs'),
    jobMonitor: path.join(ctx.home, 'mcp-servers', 'process-tool', 'mcp-server.mjs')
  };
}

function materializeMcpSpec(server, resolvers) {
  const spec = M.buildServerSpec(server, resolvers);
  const configurableEnv = configurableEnvVarMap(server);
  for (const [key, value] of Object.entries(spec.env)) {
    spec.env[key] = String(value).replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => ctx.vars[name] ?? '');
  }
  return { id: server.id, spec, server, configurableEnv };
}

function buildSelectedSpecs(c) {
  if (ctx.selectedMcp.has('memorix') && !ctx.blockedMcp.has('memorix') && ctx.mode === 'install') {
    installMemorixWrapper();
  }
  if (ctx.selectedMcp.has('process-tool') && !ctx.blockedMcp.has('process-tool') && ctx.mode === 'install') {
    installProcessTool();
  }
  if (ctx.selectedMcp.has('gitnexus') && !ctx.blockedMcp.has('gitnexus') && ctx.mode === 'install') {
    installGitnexusTooling();
  }
  const resolvers = mcpResolvers();
  const specs = [];
  for (const id of ctx.selectedMcp) {
    if (ctx.blockedMcp.has(id)) continue; // dependency missing: never write a broken MCP entry
    const server = ctx.manifests.mcp.servers.find((s) => s.id === id);
    if (!server) continue;
    specs.push(materializeMcpSpec(server, resolvers));
  }
  return specs;
}

function buildDisabledSpecs() {
  const resolvers = mcpResolvers();
  const specs = [];
  for (const server of ctx.manifests.mcp.servers) {
    if (!server.keepDisabled) continue;
    if (ctx.selectedMcp.has(server.id) || ctx.blockedMcp.has(server.id)) continue;
    specs.push({ ...materializeMcpSpec(server, resolvers), disabled: true });
  }
  return specs;
}

function knownMcpIds(c) {
  // Include retired server IDs so re-running the installer strips deprecated/problematic entries.
  return new Set([
    ...ctx.manifests.mcp.servers.map((s) => s.id),
    ...(ctx.manifests.mcp.retired || [])
  ]);
}

/**
 * Replace the manifest-owned MCP entries and keep user-added servers untouched.
 * `knownIds` are the ids the installer manages: only those can be removed.
 */
function attachMcp(obj, adapter, servers, knownIds, explicitVars = ctx.explicitVars, agentId = '') {
  const generated = R.jsonMcpObject(adapter, servers);
  const serverById = new Map(servers.map((s) => [s.id, s]));
  const managed = knownIds || new Set(Object.keys(generated));
  const key = adapter === 'opencode-json' ? 'mcp' : 'mcpServers';
  const envKey = adapter === 'opencode-json' ? 'environment' : 'env';
  const rawCurrent = obj[key];
  const current = (rawCurrent && typeof rawCurrent === 'object' && !Array.isArray(rawCurrent)) ? rawCurrent : {};
  const merged = {};
  for (const [id, spec] of Object.entries(generated)) {
    const legacyEntry = (adapter === 'opencode-json' && current.servers && typeof current.servers === 'object' && !Array.isArray(current.servers))
      ? current.servers[id]
      : null;
    const prevEnvSources = adapter === 'opencode-json'
      ? [legacyEntry?.env, legacyEntry?.environment, current[id]?.env, current[id]?.[envKey]]
      : [current[id]?.[envKey]];
    const prevEnv = {};
    for (const src of prevEnvSources) {
      if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
      for (const [k, val] of Object.entries(src)) {
        if (typeof val === 'string' && val !== '') prevEnv[k] = val;
      }
    }
    const nextEnv = spec?.[envKey];
    if (Object.keys(prevEnv).length > 0 && nextEnv && typeof nextEnv === 'object') {
      const configurableEnv = serverById.get(id)?.configurableEnv;
      const preservedEnv = { ...nextEnv };
      for (const [k, v] of Object.entries(preservedEnv)) {
        const varName = configurableEnv?.get(k);
        if (typeof prevEnv[k] === 'string' && prevEnv[k] !== '' && (v === '' || (varName && !explicitVars.has(varName)))) {
          preservedEnv[k] = prevEnv[k];
        }
      }
      merged[id] = { ...spec, [envKey]: preservedEnv };
    } else {
      merged[id] = spec;
    }
  }
  const next = { ...current, ...merged };
  for (const id of Object.keys(next)) {
    if (managed.has(id) && !(id in generated)) delete next[id];
  }
  if (adapter === 'opencode-json' && next.servers && typeof next.servers === 'object' && !Array.isArray(next.servers)) {
    const nextServers = { ...next.servers };
    for (const [id, legacySpec] of Object.entries(nextServers)) {
      if (managed.has(id)) {
        delete nextServers[id];
      } else if (legacySpec && typeof legacySpec === 'object' && !Array.isArray(legacySpec)) {
        if (!(id in next)) {
          const migrated = { ...legacySpec };
          if (migrated.env && typeof migrated.env === 'object' && !Array.isArray(migrated.env)) {
            const existingEnv = (migrated.environment && typeof migrated.environment === 'object' && !Array.isArray(migrated.environment))
              ? migrated.environment
              : {};
            migrated.environment = { ...migrated.env, ...existingEnv };
            delete migrated.env;
          }
          next[id] = migrated;
        }
        delete nextServers[id];
      }
    }
    if (Object.keys(nextServers).length === 0) delete next.servers;
    else next.servers = nextServers;
  }
  obj[key] = next;
  if (agentId === 'claude-code') syncClaudeDisabledProjects(obj, servers);
  return obj;
}

/**
 * Claude Code has no per-entry disable flag; `/mcp disable` records the name
 * under each project's `disabledMcpServers`. Mirror that for every known
 * project so the retained entry stays disabled instead of silently enabled.
 */
function syncClaudeDisabledProjects(obj, servers) {
  const managed = (servers || []).filter((entry) => entry.server?.keepDisabled);
  if (!managed.length) return;
  const disabledIds = managed.filter((entry) => entry.disabled).map((entry) => entry.id);
  const activeIds = new Set(managed.filter((entry) => !entry.disabled).map((entry) => entry.id));
  const projects = obj.projects;
  if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return;
  for (const project of Object.values(projects)) {
    if (!project || typeof project !== 'object' || Array.isArray(project)) continue;
    const hadList = Array.isArray(project.disabledMcpServers);
    const existing = hadList ? project.disabledMcpServers.filter((id) => typeof id === 'string') : [];
    const next = existing.filter((id) => !activeIds.has(id));
    for (const id of disabledIds) if (!next.includes(id)) next.push(id);
    if (!hadList && next.length === 0) continue;
    project.disabledMcpServers = next;
  }
}

function unquoteYamlScalar(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const dbl = s.match(/^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/);
  if (dbl) {
    try { return JSON.parse(`"${dbl[1]}"`); } catch { return dbl[1]; }
  }
  const sgl = s.match(/^'((?:[^']|'')*)'(?:\s+#.*)?$/);
  if (sgl) return sgl[1].replace(/''/g, "'");
  const bare = s.replace(/\s+#.*$/, '').trim();
  if (!bare || bare === '{}' || bare === 'null' || bare === '~') return '';
  return bare;
}

function extractDshMcpEnvs(yamlText) {
  const out = new Map();
  if (!yamlText) return out;
  let curId = null;
  let curIdIndent = -1;
  let envIndent = -1;
  for (const line of String(yamlText).split(/\r?\n/)) {
    const idMatch = line.match(/^(\s*)-\s+id:\s*["']?mcp-([A-Za-z0-9_-]+)["']?\s*(?:#.*)?$/);
    if (idMatch) {
      curId = idMatch[2];
      curIdIndent = idMatch[1].length;
      envIndent = -1;
      if (!out.has(curId)) out.set(curId, {});
      continue;
    }
    if (!curId) continue;
    if (line.trim() && !/^\s*#/.test(line)) {
      const indent = (line.match(/^(\s*)/) || ['', ''])[1].length;
      if (indent <= curIdIndent) {
        curId = null;
        curIdIndent = -1;
        envIndent = -1;
        continue;
      }
    }
    const envHeader = line.match(/^(\s+)env:\s*(?:#.*)?$/);
    if (envHeader) {
      envIndent = envHeader[1].length;
      continue;
    }
    if (envIndent >= 0) {
      if (!line.trim() || /^\s*#/.test(line)) continue;
      const indent = (line.match(/^(\s*)/) || ['', ''])[1].length;
      if (indent <= envIndent) {
        envIndent = -1;
        continue;
      }
      const kv = line.match(/^\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
      if (kv) {
        const val = unquoteYamlScalar(kv[2]);
        if (val !== '') out.get(curId)[kv[1]] = val;
      }
    }
  }
  return out;
}

function extractGooseMcpEnvs(yamlText) {
  const out = new Map();
  if (!yamlText) return out;
  const extMatch = String(yamlText).match(/^extensions:\s*(?:\{\})?\s*(?:#.*)?$/m);
  if (!extMatch) return out;
  const after = String(yamlText).slice(extMatch.index + extMatch[0].length);
  let curId = null;
  let envIndent = -1;
  for (const line of after.split(/\r?\n/)) {
    if (/^[^\s#]/.test(line)) break;
    const idMatch = line.match(/^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/);
    if (idMatch) {
      curId = idMatch[1];
      envIndent = -1;
      if (!out.has(curId)) out.set(curId, {});
      continue;
    }
    if (!curId) continue;
    const envHeader = line.match(/^(\s+)envs:\s*(?:#.*)?$/);
    if (envHeader) {
      envIndent = envHeader[1].length;
      continue;
    }
    if (envIndent >= 0) {
      if (!line.trim() || /^\s*#/.test(line)) continue;
      const indent = (line.match(/^(\s*)/) || ['', ''])[1].length;
      if (indent <= envIndent) {
        envIndent = -1;
        continue;
      }
      const kv = line.match(/^\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
      if (kv) {
        const val = unquoteYamlScalar(kv[2]);
        if (val !== '') out.get(curId)[kv[1]] = val;
      }
    }
  }
  return out;
}

function preserveServerEnvSecrets(servers, existingEnvById, explicitVars = ctx.explicitVars) {
  if (!existingEnvById || existingEnvById.size === 0) return servers;
  return servers.map((srv) => {
    const prevEnv = existingEnvById.get(srv.id);
    const nextEnv = srv.spec?.env;
    if (!prevEnv || !nextEnv || typeof nextEnv !== 'object') return srv;
    let changed = false;
    const mergedEnv = { ...nextEnv };
    for (const [k, v] of Object.entries(mergedEnv)) {
      const varName = srv.configurableEnv?.get(k);
      if (typeof prevEnv[k] === 'string' && prevEnv[k] !== '' && (v === '' || (varName && !explicitVars.has(varName)))) {
        mergedEnv[k] = prevEnv[k];
        changed = true;
      }
    }
    if (!changed) return srv;
    return { ...srv, spec: { ...srv.spec, env: mergedEnv } };
  });
}

const RETIRED_HOOK_CMD_RE = /NINE_REMOTE_SESSION_ID|(?:localhost|127\.0\.0\.1):2208\/api\/notify|\b9remote\b|(?:^|[\s"'\\/])memorix(?:\.(?:cmd|bat|exe|ps1))?["']?\s+hook\b/i;

function stripRetiredHookEntries(eventsMap) {
  if (!eventsMap || typeof eventsMap !== 'object' || Array.isArray(eventsMap)) return false;
  let removed = false;
  for (const [evName, list] of Object.entries(eventsMap)) {
    if (!Array.isArray(list)) continue;
    let removedInEvent = false;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const group = list[i];
      if (!group || typeof group !== 'object') continue;
      if (Array.isArray(group.hooks)) {
        const before = group.hooks.length;
        group.hooks = group.hooks.filter((h) => !RETIRED_HOOK_CMD_RE.test(String(h?.command || '')));
        if (group.hooks.length !== before) {
          removedInEvent = true;
          if (group.hooks.length === 0) list.splice(i, 1);
        }
      } else if (typeof group.command === 'string' && RETIRED_HOOK_CMD_RE.test(group.command)) {
        list.splice(i, 1);
        removedInEvent = true;
      }
    }
    if (removedInEvent) {
      removed = true;
      if (list.length === 0) delete eventsMap[evName];
    }
  }
  return removed;
}

function stripRetiredHooks(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  if (obj.hooks && typeof obj.hooks === 'object' && !Array.isArray(obj.hooks)) {
    stripRetiredHookEntries(obj.hooks);
  }
  for (const [key, val] of Object.entries(obj)) {
    if (key === 'hooks') continue;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const removed = stripRetiredHookEntries(val);
      if (removed) {
        const hasRemaining = Object.values(val).some((v) => Array.isArray(v) && v.length > 0);
        if (!hasRemaining) delete obj[key];
      }
    }
  }
  return obj;
}

function applyHookRegistrations(obj, c) {
  for (const hook of c.agent.hooks || []) {
    if (hook.whenMcp && (!ctx.selectedMcp.has(hook.whenMcp) || ctx.blockedMcp.has(hook.whenMcp))) continue;
    if (!hook.register || hook.register.key) continue;
    const command = M.resolveToken(hook.register.command, {
      ...c.tokens,
      dirPath: c.paths.dir.split(path.sep).join('/'),
      trashGuardPath: (c.paths.extra.trashGuard || '').split(path.sep).join('/')
    });
    R.registerJsonHook(obj, { name: hook.register.name, event: hook.register.event, matcher: hook.register.matcher, command, shape: hook.register.shape, timeout: hook.register.timeout });
  }
  stripRetiredHooks(obj);
}

let writePolicyPromise = null;
async function chooseWritePolicy() {
  if (ctx.mode !== 'install') return 'skip';
  if (ctx.opts['overwrite-all'] || ctx.opts.force) return 'overwrite';
  if (!ctx.interactive) return 'overwrite';
  if (writePolicyPromise) return writePolicyPromise;
  writePolicyPromise = (async () => {
    const answer = await ctx.prompt.ask('[?] File cau hinh da ton tai: [O]verwrite / [M]erge / [S]kip? [M]: ');
    if (/^o/i.test(answer)) return 'overwrite';
    if (/^s/i.test(answer)) return 'skip';
    return 'merge';
  })();
  return writePolicyPromise;
}

async function writeConfig(c, { dest, content, preserve }, policy) {
  const target = String(dest);
  if (ctx.mode === 'dry-run') {
    U.log.debug(`[dry-run] write ${target} (${content.length} bytes)`);
    return;
  }
  if (policy === 'skip') { U.log.skip(`giu nguyen ${target}`); return; }
  if (U.exists(target)) {
    // 'preserve' protects files that hold user state. 'sealed' is stronger: even
    // --overwrite-all must not replace a file with real secrets (credentials store).
    if (preserve === 'sealed') {
      U.log.skip(`giu nguyen (sealed, chua secret): ${target}`);
      return;
    }
    if (preserve && !ctx.opts['overwrite-all']) { U.log.skip(`giu nguyen (preserve): ${target}`); return; }
    const current = U.readText(target);
    if (current === content) { U.log.skip(`khong doi: ${target}`); return; }
    U.backupFile(target);
  }
  U.ensureDir(path.dirname(target));
  U.writeFileAtomic(target, content);
  U.log.ok(`ghi ${target}`);
}

function copyTemplateIfChanged(src, dest) {
  if (!U.exists(src)) return;
  const content = U.readText(src);
  if (U.exists(dest) && U.readText(dest) === content) return;
  U.ensureDir(path.dirname(dest));
  U.writeFileAtomic(dest, content);
}

function copyTemplateTree(srcDir, destDir) {
  U.ensureDir(destDir);
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(destDir, ent.name);
    if (ent.isDirectory()) {
      copyTemplateTree(s, d);
    } else if (ent.isFile()) {
      copyTemplateIfChanged(s, d);
    }
  }
}

function installProcessTool() {
  const srcDir = path.join(ROOT, 'templates', 'hooks', 'process-tool');
  const destDir = path.join(ctx.home, 'mcp-servers', 'process-tool');
  const entry = path.join(destDir, 'mcp-server.mjs');
  if (!U.exists(path.join(srcDir, 'mcp-server.mjs'))) {
    U.log.warn('Khong co source process-tool trong templates/hooks/process-tool.');
    return false;
  }
  copyTemplateTree(srcDir, destDir);
  return U.exists(entry);
}

function installMemorixWrapper() {
  copyTemplateIfChanged(
    path.join(ROOT, 'templates', 'hooks', 'memorix-mcp-wrapper.mjs'),
    path.join(ctx.home, 'mcp-servers', 'memorix', 'memorix-mcp-wrapper.mjs')
  );
  const memorixDir = path.join(ctx.home, '.memorix');
  const ensureDest = path.join(memorixDir, 'ensure-serve-http.mjs');
  copyTemplateIfChanged(path.join(ROOT, 'templates', 'memorix', 'patch-memorix.mjs'), path.join(memorixDir, 'patch-memorix.mjs'));
  copyTemplateIfChanged(path.join(ROOT, 'templates', 'memorix', 'ensure-serve-http.mjs'), ensureDest);
  copyTemplateIfChanged(path.join(ROOT, 'templates', 'memorix', 'prune-snapshots.mjs'), path.join(memorixDir, 'prune-snapshots.mjs'));

  if (U.isWin && ctx.mode === 'install' && ctx.home === os.homedir()) {
    const startupDir = path.join(ctx.home, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const vbsPath = path.join(startupDir, 'memorix-serve-http.vbs');
    const nodeExe = U.autostartNodeExe();
    const vbs = [
      'Set FSO = CreateObject("Scripting.FileSystemObject")',
      'Set WshShell = CreateObject("WScript.Shell")',
      `nodeExe = "${nodeExe.replace(/"/g, '""')}"`,
      'If Not FSO.FileExists(nodeExe) Then nodeExe = "node"',
      `WshShell.Run """" & nodeExe & """ ""${ensureDest.replace(/"/g, '""')}""", 0, False`,
      ''
    ].join('\r\n');
    const existingVbs = U.exists(vbsPath) ? U.readText(vbsPath) : null;
    const isManagedVbs = existingVbs === null
      || /ensure-serve-http\.mjs/i.test(existingVbs)
      || Boolean(ctx.opts?.force || ctx.opts?.['overwrite-all']);
    if (isManagedVbs && existingVbs !== vbs) {
      U.ensureDir(startupDir);
      U.writeFileAtomic(vbsPath, vbs);
    }
  }
}

function parseListEnv(value) {
  return String(value || '')
    .split(/[;,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function ensureGitnexusAutoConfig() {
  const dir = path.join(ctx.home, '.gitnexus');
  const file = path.join(dir, 'auto-index.json');
  if (U.exists(file)) return file;
  const roots = parseListEnv(process.env.GITNEXUS_AUTO_INDEX_ROOTS).map((item) => path.resolve(U.expand(item)));
  const repos = parseListEnv(process.env.GITNEXUS_AUTO_INDEX_REPOS).map((item) => path.resolve(U.expand(item)));
  const rawDepth = Number(process.env.GITNEXUS_AUTO_INDEX_MAX_DEPTH);
  const maxDepth = Number.isInteger(rawDepth) && rawDepth >= 0 ? rawDepth : 2;
  const config = {
    enabled: true,
    roots,
    repos,
    maxDepth,
    exclude: [
      '**/node_modules/**',
      '**/.git/**',
      '**/vendor/**',
      '**/dist/**',
      '**/build/**',
      '**/.venv/**',
      '**/target/**'
    ],
    logFile: path.join(dir, 'auto-index.log')
  };
  U.ensureDir(dir);
  U.writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`);
  return file;
}

function installGitnexusTooling() {
  const srcDir = path.join(ROOT, 'templates', 'hooks', 'gitnexus');
  const destDir = path.join(ctx.home, 'mcp-servers', 'gitnexus');
  const files = ['gitnexus-common.mjs', 'gitnexus-auto-index.mjs', 'gitnexus-mcp-wrapper.mjs'];
  for (const name of files) {
    const src = path.join(srcDir, name);
    if (!U.exists(src)) {
      U.log.warn(`Khong co ${name} trong templates/hooks/gitnexus.`);
      return false;
    }
    copyTemplateIfChanged(src, path.join(destDir, name));
  }
  ensureGitnexusAutoConfig();
  return files.every((name) => U.exists(path.join(destDir, name)));
}

function sameFsPath(a, b) {
  const left = path.resolve(String(a || ''));
  const right = path.resolve(String(b || ''));
  return U.isWin ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function writeGitnexusAutoVbs(vbsPath, nodeExe, scriptPath, bin) {
  const esc = (value) => String(value || '').replace(/"/g, '""');
  const vbs = [
    'Set FSO = CreateObject("Scripting.FileSystemObject")',
    'Set WshShell = CreateObject("WScript.Shell")',
    `nodeExe = "${esc(nodeExe)}"`,
    'If Not FSO.FileExists(nodeExe) Then nodeExe = "node"',
    `script = "${esc(scriptPath)}"`,
    `bin = "${esc(bin)}"`,
    'cmd = Chr(34) & nodeExe & Chr(34) & " " & Chr(34) & script & Chr(34) & " --once --quiet --source schedule"',
    'If Len(bin) > 0 And InStr(bin, "\\") > 0 Then cmd = cmd & " --bin " & Chr(34) & bin & Chr(34)',
    'rc = WshShell.Run(cmd, 0, True)',
    'WScript.Quit rc',
    ''
  ].join('\r\n');
  if (U.exists(vbsPath) && U.readText(vbsPath) === vbs) return;
  U.ensureDir(path.dirname(vbsPath));
  U.writeFileAtomic(vbsPath, vbs);
}

function registerWindowsGitnexusTask(vbsPath) {
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    '$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument ("//B //Nologo `"" + $env:GITNEXUS_AUTO_VBS + "`"")',
    '$trigger = New-ScheduledTaskTrigger -Daily -At "02:30"',
    '$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew',
    'Register-ScheduledTask -TaskName "GitNexusAutoIndex" -Action $action -Trigger $trigger -Settings $settings -Description "GitNexus gate-driven incremental auto-index (status --json; analyze --index-only)" -Force | Out-Null'
  ].join('; ');
  const ps = U.run('powershell', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    allowFail: true,
    env: { ...process.env, GITNEXUS_AUTO_VBS: vbsPath }
  });
  if (ps.ok) return true;
  const fallback = U.run('schtasks', ['/Create', '/F', '/SC', 'DAILY', '/ST', '02:30', '/TN', 'GitNexusAutoIndex', '/TR', `wscript.exe //B //Nologo "${vbsPath}"`], { allowFail: true });
  return fallback.ok;
}

function ensureGitnexusSchedule(c) {
  if (gitnexusScheduleState) return gitnexusScheduleState;
  const skipReason = ctx.mode !== 'install'
    ? 'not-install'
    : ctx.opts['skip-install']
      ? 'skip-install'
      : !sameFsPath(ctx.home, os.homedir())
        ? 'test-home'
        : '';
  if (skipReason) {
    gitnexusScheduleState = { registered: false, skipped: true, reason: skipReason };
    return gitnexusScheduleState;
  }
  const toolDir = path.join(ctx.home, 'mcp-servers', 'gitnexus');
  const scriptPath = path.join(toolDir, 'gitnexus-auto-index.mjs');
  const nodeExe = U.autostartNodeExe();
  const bin = U.resolveStableBin?.('gitnexus') || U.which('gitnexus') || 'gitnexus';
  if (U.isWin) {
    const vbsPath = path.join(toolDir, 'gitnexus-auto-index.vbs');
    writeGitnexusAutoVbs(vbsPath, nodeExe, scriptPath, bin);
    const registered = registerWindowsGitnexusTask(vbsPath);
    if (registered) U.log.ok('gitnexus auto-index -> Windows Scheduled Task "GitNexusAutoIndex" (daily 02:30)');
    else U.log.warn('gitnexus auto-index: khong dang ky duoc Windows Scheduled Task "GitNexusAutoIndex".');
    gitnexusScheduleState = { registered, skipped: false, launcher: vbsPath };
    return gitnexusScheduleState;
  }
  if (process.platform === 'darwin') {
    const plistDir = path.join(ctx.home, 'Library', 'LaunchAgents');
    const plistPath = path.join(plistDir, 'com.gitnexus.auto-index.plist');
    const xml = (value) => String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.gitnexus.auto-index</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(nodeExe)}</string>
    <string>${xml(scriptPath)}</string>
    <string>--once</string>
    <string>--quiet</string>
    <string>--source</string>
    <string>schedule</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>2</integer>
    <key>Minute</key><integer>30</integer>
  </dict>
</dict>
</plist>
`;
    U.ensureDir(plistDir);
    if (!U.exists(plistPath) || U.readText(plistPath) !== plist) U.writeFileAtomic(plistPath, plist);
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    let registered = false;
    if (Number.isInteger(uid)) {
      U.run('launchctl', ['bootout', `gui/${uid}`, plistPath], { allowFail: true });
      registered = U.run('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { allowFail: true }).ok;
    }
    if (!registered) registered = U.run('launchctl', ['load', '-w', plistPath], { allowFail: true }).ok;
    if (registered) U.log.ok('gitnexus auto-index -> macOS LaunchAgent com.gitnexus.auto-index (daily 02:30)');
    else U.log.warn('gitnexus auto-index: da ghi LaunchAgent nhung chua load duoc (launchctl load -w).');
    gitnexusScheduleState = { registered, skipped: false, launcher: plistPath };
    return gitnexusScheduleState;
  }
  const systemdDir = path.join(ctx.home, '.config', 'systemd', 'user');
  const servicePath = path.join(systemdDir, 'gitnexus-auto-index.service');
  const timerPath = path.join(systemdDir, 'gitnexus-auto-index.timer');
  const quoteSystemd = (value) => String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  const service = `[Unit]
Description=GitNexus gate-driven incremental auto-index

[Service]
Type=oneshot
ExecStart="${quoteSystemd(nodeExe)}" "${quoteSystemd(scriptPath)}" --once --quiet --source schedule
`;
  const timer = `[Unit]
Description=Run GitNexus auto-index daily at 02:30

[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true

[Install]
WantedBy=timers.target
`;
  U.ensureDir(systemdDir);
  if (!U.exists(servicePath) || U.readText(servicePath) !== service) U.writeFileAtomic(servicePath, service);
  if (!U.exists(timerPath) || U.readText(timerPath) !== timer) U.writeFileAtomic(timerPath, timer);
  const reload = U.run('systemctl', ['--user', 'daemon-reload'], { allowFail: true });
  const enabled = reload.ok && U.run('systemctl', ['--user', 'enable', '--now', 'gitnexus-auto-index.timer'], { allowFail: true }).ok;
  if (enabled) U.log.ok('gitnexus auto-index -> systemd user timer gitnexus-auto-index.timer (daily 02:30)');
  else U.log.warn('gitnexus auto-index: da ghi systemd units nhung chua enable duoc (systemctl --user enable --now gitnexus-auto-index.timer).');
  gitnexusScheduleState = { registered: enabled, skipped: false, launcher: timerPath };
  return gitnexusScheduleState;
}

async function installCloakbrowser(c, server) {
  const destDir = path.join(ctx.home, 'mcp-servers', 'cloakbrowser');
  const srcDir = path.join(ROOT, 'templates', 'hooks', 'cloakbrowser');
  if (!U.exists(srcDir)) { U.log.warn('Khong co source cloakbrowser trong templates/hooks/cloakbrowser.'); return false; }

  const required = [
    'mcp-server-full.mjs',
    path.join('node_modules', 'playwright-core', 'package.json'),
    path.join('node_modules', 'cloakbrowser', 'package.json')
  ];
  const isReady = () => required.every((rel) => U.exists(path.join(destDir, rel)));

  // Check first: refresh the source only when it is missing or differs from the template.
  const srcPkg = path.join(srcDir, 'package.json');
  const destPkg = path.join(destDir, 'package.json');
  const sourceChanged = !U.exists(destPkg) || (U.exists(srcPkg) && U.readText(srcPkg) !== U.readText(destPkg));
  if (!isReady() || sourceChanged) U.copyDir(srcDir, destDir);

  if (isReady()) {
    U.log.skip(`cloakbrowser: da cai day du (${destDir})`);
    return true;
  }

  const post = server?.postInstall;
  if (post) {
    const consent = await D.askConsent(ctx, `[?] Thieu dependencies cho CloakBrowser (playwright-core/cloakbrowser). Chay npm install? [Y/n]: `, true);
    if (!consent) {
      U.log.warn('Khong cai dependencies cho CloakBrowser -> MCP nay se khong chay duoc.');
      U.log.info('    Huong xu ly:');
      U.log.info(`      - cd "${destDir}" && npm install`);
      ctx.guidance.push({ scope: 'mcp:cloakbrowser', steps: [`cd "${destDir}" && npm install`, 'Sau do chay lai installer voi --mcp cloakbrowser.'] });
      return false;
    }
    const r = U.run('npm', ['install', '--omit=dev', '--silent'], { cwd: destDir, allowFail: true });
    if (!r.ok) {
      U.log.error(`npm install cho CloakBrowser that bai: ${(r.stderr || '').slice(0, 200)}`);
      U.log.info(`    Huong xu ly: cd "${destDir}" && npm install  (kiem tra mang/proxy roi chay lai)`);
      ctx.guidance.push({ scope: 'mcp:cloakbrowser', steps: [`cd "${destDir}" && npm install`, 'Kiem tra mang/proxy roi chay lai installer.'] });
      return false;
    }
    U.log.ok(`cloakbrowser dependencies -> ${destDir}`);
  }
  return isReady();
}

/** Locate pnpm (dsh forwards `dsh plugin` to it, and it must be on PATH for that child). */
function pnpmPath() {
  const found = U.which('pnpm');
  if (found) return found;
  const candidates = U.isWin
    ? [path.join(process.env.LOCALAPPDATA || '', 'pnpm', 'bin', 'pnpm.cmd'), path.join(ctx.home, 'AppData', 'Local', 'pnpm', 'bin', 'pnpm.cmd')]
    : [path.join(ctx.home, '.local', 'share', 'pnpm', 'pnpm'), '/usr/local/bin/pnpm'];
  return candidates.find((item) => U.exists(item)) || null;
}

function profileDirOf(plugin, agentCtx) {
  // `paths` is per-agent context, not the global one; falling back to ctx.paths resolved
  // a non-existent directory and made every spawn fail with ENOENT.
  const base = agentCtx?.paths?.extra?.profile || path.join(ctx.home, '.dsh', 'profiles');
  return plugin.profile ? path.join(path.dirname(base), plugin.profile) : base;
}

function pluginInstalled(dir, name) {
  const pkg = R.readJsonIfExists(path.join(dir, 'package.json'));
  if (!pkg) return false;
  const dep = Boolean(pkg.dependencies?.[name]);
  const bundle = (pkg.dsh?.profile?.bundles || []).includes(name);
  return dep && bundle;
}

/** Plugin CLIs live in the profile's own node_modules/.bin, not on the global PATH. */
function pluginBin(dir, name) {
  const local = path.join(dir, 'node_modules', '.bin', U.isWin ? `${name}.cmd` : name);
  return U.exists(local) ? local : null;
}

function pluginStatus(dir, plugin) {
  if (!plugin.verifyCmd) return { ok: false, detail: 'chua cau hinh lenh kiem tra' };
  const bin = pluginBin(dir, plugin.verifyCmd);
  if (!bin) return { ok: false, detail: 'khong tim thay CLI trong profile' };
  const r = U.run(bin, plugin.verifyArgs || [], { allowFail: true, timeout: 60000, cwd: dir });
  return r.ok && r.status === 0
    ? { ok: true, detail: 'kiem tra thanh cong (exit 0)' }
    : { ok: false, detail: `kiem tra that bai (exit ${r.status})` };
}

function verifyPlugin(c, plugin) {
  const dir = profileDirOf(plugin, c);
  if (!pluginInstalled(dir, plugin.package)) return V.result(`plugin:${plugin.id}`, 'WARN', 'chua cai hoac chua cau hinh bundle');
  const status = pluginStatus(dir, plugin);
  return V.result(`plugin:${plugin.id}`, status.ok ? 'PASS' : 'FAIL', status.detail);
}

/**
 * Agent-level npm dependencies that live inside the agent config dir (e.g. the
 * OpenCode v2 plugin SDK). A marker file decides "installed", so a partial
 * install is retried instead of trusted.
 */
async function ensureAgentNpmDeps(c) {
  for (const dep of c.agent.npmDeps || []) {
    const cwd = M.resolveToken(dep.cwd, c.tokens);
    const marker = path.join(cwd, dep.check);
    const rowId = `npm:${dep.package}`;
    if (U.exists(marker)) {
      U.log.skip(`${dep.package}: da cai (${cwd})`);
      c.rows.push(V.result(rowId, 'PASS', 'da cai'));
      continue;
    }
    if (ctx.mode !== 'install' || ctx.opts['skip-install']) {
      U.log.warn(`${dep.package}: chua cai (${cwd})`);
      c.rows.push(V.result(rowId, 'WARN', 'chua cai'));
      ctx.guidance.push({ scope: `npm:${dep.package}`, steps: [`cd "${cwd}" && npm install`] });
      continue;
    }
    const consent = await D.askConsent(ctx, `[?] ${c.agent.name} can ${dep.package} cho plugin cua no. Cai ngay? [Y/n]: `, true);
    if (!consent) {
      U.log.warn(`${dep.package}: nguoi dung tu choi -> plugin cua ${c.agent.id} se khong load.`);
      c.rows.push(V.result(rowId, 'WARN', 'nguoi dung tu choi'));
      ctx.guidance.push({ scope: `npm:${dep.package}`, steps: [`cd "${cwd}" && npm install`] });
      continue;
    }
    U.log.info(`  npm install ${dep.package} (${cwd}) ...`);
    U.ensureDir(cwd);
    const r = U.run('npm', ['install', dep.package, '--no-fund', '--no-audit'], { cwd, allowFail: true });
    const ok = r.ok && U.exists(marker);
    if (ok) U.log.ok(`${dep.package} -> ${cwd}`);
    else U.log.error(`${dep.package}: npm install that bai: ${(r.stderr || '').slice(0, 200)}`);
    c.rows.push(V.result(rowId, ok ? 'PASS' : 'FAIL', ok ? 'da cai' : 'npm install that bai'));
    if (!ok) ctx.guidance.push({ scope: `npm:${dep.package}`, steps: [`cd "${cwd}" && npm install`] });
  }
}

/**
 * DSH guard plugins (e.g. cc-safety-net) are profile bundles: they hook the tool
 * registry instead of using a hook command, so they are installed through pnpm.
 * Check first, ask consent, install, then verify before moving on.
 */
async function ensurePlugin(c, plugin) {
  const dir = profileDirOf(plugin, c);
  if (pluginInstalled(dir, plugin.package)) {
    const row = verifyPlugin(c, plugin);
    if (row.status === 'PASS') U.log.skip(`${plugin.id}: ${row.detail}`);
    else {
      U.log.error(`${plugin.id}: ${row.detail}`);
      ctx.guidance.push({ scope: `plugin:${plugin.id}`, steps: plugin.installGuidance || [] });
    }
    c.rows.push(row);
    return;
  }
  if (ctx.opts['skip-install']) {
    U.log.warn(`${plugin.id}: chua cai (bo qua theo --skip-install)`);
    c.rows.push(V.result(`plugin:${plugin.id}`, 'WARN', 'bo qua theo --skip-install'));
    ctx.guidance.push({ scope: `plugin:${plugin.id}`, steps: plugin.installGuidance || [] });
    return;
  }
  const consent = await D.askConsent(ctx, `[?] Chua co plugin chan xoa cung '${plugin.label}'. Cai ngay? [Y/n]: `, true);
  if (!consent) {
    U.log.warn(`${plugin.id}: nguoi dung tu choi cai -> lop bao ve xoa cung se khong hoat dong.`);
    c.rows.push(V.result(`plugin:${plugin.id}`, 'WARN', 'nguoi dung tu choi cai'));
    ctx.guidance.push({ scope: `plugin:${plugin.id}`, steps: plugin.installGuidance || [] });
    return;
  }
  const pnpm = pnpmPath();
  if (!pnpm) {
    U.log.error(`${plugin.id}: khong tim thay pnpm (dsh plugin can pnpm).`);
    c.rows.push(V.result(`plugin:${plugin.id}`, 'FAIL', 'thieu pnpm'));
    ctx.guidance.push({ scope: `plugin:${plugin.id}`, steps: plugin.installGuidance || [] });
    return;
  }
  const env = { ...process.env, PATH: `${path.dirname(pnpm)}${path.delimiter}${process.env.PATH || ''}` };
  U.log.info(`  cai plugin ${plugin.package} vao profile '${plugin.profile}' ...`);
  // dsh forwards to pnpm and must run from the profile directory.
  U.ensureDir(dir);
  const target = U.which('dsh') || 'dsh';
  const args = ['plugin', '--profile', plugin.profile, 'add', plugin.package];
  const r = U.run(target, args, { cwd: dir, allowFail: true, timeout: 600000, env });
  if (!r.ok || r.status !== 0 || !pluginInstalled(dir, plugin.package)) {
    const detail = !r.ok || r.status !== 0 ? `cai dat that bai (exit ${r.status})` : 'cai dat thieu metadata';
    U.log.error(`${plugin.id}: ${detail}`);
    c.rows.push(V.result(`plugin:${plugin.id}`, 'FAIL', detail));
    ctx.guidance.push({ scope: `plugin:${plugin.id}`, steps: plugin.installGuidance || [] });
    return;
  }
  const row = verifyPlugin(c, plugin);
  if (row.status === 'PASS') U.log.ok(`${plugin.id} -> ${row.detail}`);
  else {
    U.log.error(`${plugin.id}: ${row.detail}`);
    ctx.guidance.push({ scope: `plugin:${plugin.id}`, steps: plugin.installGuidance || [] });
  }
  c.rows.push(row);
}

function stripYamlInsertEntry(text, id) {
  const lines = String(text || '').match(/[^\r\n]*(?:\r\n|\n|\r|$)/g) || [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const bodyOf = (line) => line.replace(/\r\n$|\n$|\r$/, '');
  const escaped = String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const insertRe = /^(\s*)- insert:\s*(?:#.*)?$/;
  const itemRe = new RegExp(`^\\s*-\\s+id:\\s*["']?${escaped}["']?\\s*(?:#.*)?$`);
  const blockScalarRe = /^\s*(?:-\s+|[^#\n]+:\s*)[|>][-+\d]*\s*(?:#.*)?$/;
  const indentOf = (line) => (line.match(/^\s*/) || [''])[0].length;
  const out = [];
  let removed = false;
  let insertIndent = null;
  let itemIndent = null;
  let scalarIndent = null;
  let insertHeaderIndex = -1;
  let insertHasContent = false;
  const finalizeInsert = () => {
    if (insertHeaderIndex >= 0 && !insertHasContent) out.splice(insertHeaderIndex, 1);
    insertHeaderIndex = -1;
    insertHasContent = false;
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const body = bodyOf(raw);
    const trimmed = body.trim();
    const indent = indentOf(body);
    if (scalarIndent !== null) {
      if (!trimmed || indent > scalarIndent) {
        out.push(raw);
        continue;
      }
      scalarIndent = null;
    }
    if (trimmed.startsWith('#')) {
      out.push(raw);
      continue;
    }
    if (insertIndent !== null && trimmed && indent <= insertIndent) {
      finalizeInsert();
      insertIndent = null;
      itemIndent = null;
    }
    if (insertIndent === null) {
      const ins = body.match(insertRe);
      if (ins) {
        insertIndent = ins[1].length;
        itemIndent = null;
        insertHeaderIndex = out.length;
        insertHasContent = false;
      } else if (blockScalarRe.test(body)) {
        scalarIndent = indent;
      }
      out.push(raw);
      continue;
    }
    const dash = body.match(/^(\s*)-(?:\s|$)/);
    if (dash) {
      if (itemIndent === null) itemIndent = dash[1].length;
      if (dash[1].length === itemIndent && itemRe.test(body)) {
        removed = true;
        while (out.length > insertHeaderIndex + 1) {
          const prevBody = bodyOf(out[out.length - 1]);
          const prevTrim = prevBody.trim();
          if (!prevTrim) {
            out.pop();
            continue;
          }
          if (prevTrim.startsWith('#') && indentOf(prevBody) <= itemIndent) {
            out.pop();
            continue;
          }
          break;
        }
        while (i + 1 < lines.length) {
          const nextBody = bodyOf(lines[i + 1]);
          if (!nextBody.trim()) {
            let j = i + 2;
            while (j < lines.length && !bodyOf(lines[j]).trim()) j++;
            if (j < lines.length && indentOf(bodyOf(lines[j])) > itemIndent) {
              i += 1;
              continue;
            }
            break;
          }
          if (indentOf(nextBody) <= itemIndent) break;
          i += 1;
        }
        continue;
      }
    }
    if (blockScalarRe.test(body)) scalarIndent = indent;
    if (trimmed) insertHasContent = true;
    out.push(raw);
  }
  finalizeInsert();
  return { text: out.join(''), removed };
}

function removeLocalPlugin(c, lp) {
  const rowId = `plugin:${lp.id}`;
  if (ctx.mode === 'dry-run') {
    U.log.info(`[dry-run] se go ${lp.id}`);
    c.rows.push(V.result(rowId, 'SKIP', 'dry-run'));
    return;
  }
  const patch = M.resolveToken(lp.patch, c.tokens);
  const targets = [patch];
  if (U.isWin && c.agent.id === 'dsh') {
    const desktopPatch = path.join(process.env.APPDATA || '', 'dsh-desktop', 'harness', 'profiles', 'web', 'cordis.patch.yml');
    if (path.resolve(desktopPatch).toLowerCase() !== path.resolve(patch).toLowerCase()) targets.push(desktopPatch);
  }
  let changed = false;
  const failed = [];
  for (const file of targets) {
    if (!U.exists(file)) continue;
    const stripped = stripYamlInsertEntry(U.readText(file), lp.id);
    if (!stripped.removed) continue;
    U.backupFile(file);
    U.writeFileAtomic(file, stripped.text);
    changed = true;
  }
  for (const rel of [lp.dest, ...(lp.cleanup || [])]) {
    const file = M.resolveToken(rel, c.tokens);
    if (!file || !U.exists(file)) continue;
    if (!U.trash(file, false) && U.exists(file)) {
      failed.push(file);
      U.log.warn(`${lp.id}: khong go duoc ${file} (van con tren dia)`);
    } else {
      changed = true;
      U.log.ok(`${lp.id}: da go ${file}`);
    }
  }
  if (failed.length) {
    const detail = `khong go duoc: ${failed.join(', ')}`;
    U.log.error(`${lp.id}: ${detail}`);
    c.rows.push(V.result(rowId, 'WARN', detail));
  } else if (changed) {
    U.log.ok(`${lp.id}: da go vi bo chon ${lp.whenMcp}`);
    c.rows.push(V.result(rowId, 'PASS', `da go vi bo chon ${lp.whenMcp}`));
  } else {
    U.log.skip(`${lp.id}: khong co de go`);
    c.rows.push(V.result(rowId, 'PASS', 'khong co de go'));
  }
}

/**
 * Local DSH plugins are a single .js file plus an `- insert:` entry in the
 * profile patch layer. They are not npm bundles, so nothing to install; we copy
 * the file and append the entry once (idempotent by plugin id).
 */
async function ensureLocalPlugin(c, lp) {  const dest = M.resolveToken(lp.dest, c.tokens);
  const patch = M.resolveToken(lp.patch, c.tokens);
  const rowId = `plugin:${lp.id}`;
  const content = R.renderTemplate(ROOT, lp.template, buildVars(c));
  await writeConfig(c, { dest, kind: 'script', content, preserve: false }, 'overwrite');

  const url = pathToFileUrl(dest);
  const banner = lp.comment ? `# ${lp.comment.replace(/^#\s*/, '')}\n` : '';

  // Synchronize to DSH Desktop app profile when present on Windows (independent of CLI registration state)
  if (U.isWin && c.agent.id === 'dsh' && ctx.mode !== 'dry-run') {
    const desktopProfileDir = path.join(process.env.APPDATA || '', 'dsh-desktop', 'harness', 'profiles', 'web');
    const desktopPatch = path.join(desktopProfileDir, 'cordis.patch.yml');
    if (U.exists(desktopPatch) && path.resolve(desktopPatch).toLowerCase() !== path.resolve(patch).toLowerCase()) {
      const dText = U.readText(desktopPatch);
      if (!stripYamlInsertEntry(dText, lp.id).removed) {
        const marker = '# dsh-desktop legacy presets begin';
        const mIdx = dText.indexOf(marker);
        const insertBlock = `\n${banner}- insert:\n  - id: ${lp.id}\n    name: "${url}"\n`;
        const updated = mIdx !== -1
          ? `${dText.slice(0, mIdx).trimEnd()}\n${insertBlock}\n${dText.slice(mIdx)}`
          : `${dText.trimEnd()}\n${insertBlock}`;
        U.backupFile(desktopPatch);
        U.writeFileAtomic(desktopPatch, updated);
        U.log.ok(`${lp.id}: da them vao desktop ${desktopPatch}`);
      }
    }
  }

  if (!U.exists(patch)) {
    U.log.warn(`${lp.id}: chua co ${patch} -> khong dang ky duoc`);
    c.rows.push(V.result(rowId, 'WARN', `thieu ${patch}`));
    return;
  }
  const text = U.readText(patch);
  if (stripYamlInsertEntry(text, lp.id).removed) {
    U.log.skip(`${lp.id}: da dang ky trong patch`);
    c.rows.push(V.result(rowId, 'PASS', 'da dang ky'));
    return;
  }
  if (ctx.mode === 'dry-run') {
    U.log.info(`[dry-run] se them ${lp.id} vao ${patch}`);
    c.rows.push(V.result(rowId, 'SKIP', 'dry-run'));
    return;
  }
  // Merge instead of appending a second `- insert:` block, so the layer keeps one
  // insert list and the item lands next to the MCP clients.
  const itemText = `- insert:\n    - id: ${lp.id}\n      name: "${url}"\n`;
  U.backupFile(patch);
  U.writeFileAtomic(patch, R.mergeYamlLayer(text, itemText));
  U.log.ok(`${lp.id}: da them vao ${patch}`);
  c.rows.push(V.result(rowId, 'PASS', `da them vao ${patch}`));
}

function pathToFileUrl(p) {
  let u = p.split(path.sep).join('/');
  if (!u.startsWith('/')) u = '/' + u;
  return `file://${encodeURI(u).replace(/[?#]/g, (ch) => encodeURIComponent(ch))}`;
}

function finish(report, opts, manifests, mode) {
  const rows = report.results;
  const counts = V.summarize(rows);
  const payload = {
    engine: ENGINE_VERSION, mode, platform: process.platform,
    targets: report.targets.map((t) => t.id),
    phases: [...new Set(ctx.phases.map((p) => p.id))],
    counts,
    blockedMcp: [...ctx.blockedMcp],
    guidance: ctx.guidance,
    results: rows, warnings: ctx.warnings, errors: ctx.errors
  };
  if (opts.report) {
    U.writeFileAtomic(opts.report, `${JSON.stringify(payload, null, 2)}\n`);
    U.log.info(`\nBao cao: ${opts.report}`);
  }
  if (!opts.json && (ctx.blockedMcp.size || ctx.guidance.length)) {
    U.log.info('\n----------------------------------------------------------------');
    U.log.info('HUONG XU LY CHO CAC MUC CHUA CAI DUOC');
    U.log.info('----------------------------------------------------------------');
    if (ctx.blockedMcp.size) U.log.info(`  MCP bi bo qua: ${[...ctx.blockedMcp].join(', ')}`);
    for (const item of ctx.guidance) {
      U.log.info(`  [${item.scope}]`);
      for (const step of item.steps) U.log.info(`      - ${step}`);
    }
    U.log.info('  Sau khi xu ly xong: chay lai installer (hoac --doctor) de kiem tra lai.');
  }
  if (opts.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  U.log.info(`\n${'='.repeat(64)}`);
  U.log.info(` KET QUA: PASS=${counts.PASS} WARN=${counts.WARN} FAIL=${counts.FAIL} SKIP=${counts.SKIP} (${mode})`);
  U.log.info(`${'='.repeat(64)}`);
  ctx.prompt.close();
  if (counts.FAIL > 0) process.exit(1);
  if (counts.WARN > 0 && opts.strict) process.exit(1);
}

main().catch((error) => {
  U.log.error(error.stack || error.message);
  process.exit(1);
});






function isWindows() { return process.platform === 'win32'; }

