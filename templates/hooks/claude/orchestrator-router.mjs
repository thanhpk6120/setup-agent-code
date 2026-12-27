#!/usr/bin/env node
// UserPromptSubmit hook: ask a fast classifier whether the prompt should be delegated and nudge the host to use the orchestrator.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULTS = Object.freeze({
  enabled: true,
  endpoint: '',
  model: 'oc/jev-1.13-free',
  threshold: 0.4,
  timeoutMs: 2500,
  minChars: 30,
  instructions: 'Should this user request be delegated to an isolated coding worker? Delegate only for substantial work: multi-file code edits, refactors, repo-wide research, long multi-step tasks. Answer low for greetings, simple questions/explanations, tiny single-file edits, or slash commands.'
});

function claudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function orchestratorConfigPath() {
  if (process.env.ORCHESTRATOR_CONFIG) return path.resolve(process.env.ORCHESTRATOR_CONFIG);
  return path.join(claudeDir(), 'orchestrator', 'orchestrator.json');
}

function readRouterFileConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(orchestratorConfigPath(), 'utf8'));
    const router = data?.router;
    return router && typeof router === 'object' && !Array.isArray(router) ? router : {};
  } catch {
    return {};
  }
}

const envStr = (name) => {
  const raw = process.env[name];
  return raw == null || String(raw).trim() === '' ? undefined : String(raw).trim();
};
const envNum = (name) => {
  const raw = envStr(name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
};
const fileStr = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);
const fileNum = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
};

function loadRouterSettings() {
  const file = readRouterFileConfig();
  const threshold = envNum('ORCHESTRATOR_ROUTER_THRESHOLD') ?? fileNum(file.threshold) ?? DEFAULTS.threshold;
  const timeoutMs = envNum('ORCHESTRATOR_ROUTER_TIMEOUT_MS') ?? fileNum(file.timeoutMs) ?? DEFAULTS.timeoutMs;
  const minChars = envNum('ORCHESTRATOR_ROUTER_MIN_CHARS') ?? fileNum(file.minChars) ?? DEFAULTS.minChars;
  const fileEnabled = typeof file.enabled === 'boolean' ? file.enabled : DEFAULTS.enabled;
  return {
    enabled: fileEnabled && process.env.ORCHESTRATOR_ROUTER_DISABLED !== '1',
    endpoint: envStr('ORCHESTRATOR_ROUTER_URL') ?? fileStr(file.endpoint) ?? DEFAULTS.endpoint,
    model: envStr('ORCHESTRATOR_ROUTER_MODEL') ?? fileStr(file.model) ?? DEFAULTS.model,
    threshold,
    // Keep the classifier budget under the 5s UserPromptSubmit hook timeout, even if configured higher.
    timeoutMs: Math.min(Math.max(timeoutMs, 100), 4000),
    minChars: Math.max(minChars, 0),
    instructions: envStr('ORCHESTRATOR_ROUTER_INSTRUCTIONS') ?? fileStr(file.instructions) ?? DEFAULTS.instructions
  };
}

const SETTINGS = loadRouterSettings();

function claudeEnv() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(claudeDir(), 'settings.json'), 'utf8'));
    return data && typeof data.env === 'object' && data.env ? data.env : {};
  } catch {
    return {};
  }
}

function canDeriveSystemone(base) {
  try {
    const host = new URL(base).hostname.toLowerCase();
    return host !== 'api.anthropic.com' && !host.endsWith('.anthropic.com');
  } catch {
    return false;
  }
}

function routerConfig() {
  const env = claudeEnv();
  const base = String(env.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_BASE_URL || '').trim();
  const url = SETTINGS.endpoint
    || (base && canDeriveSystemone(base) ? `${base.replace(/\/+$/, '').replace(/\/v1$/i, '')}/v1/systemone` : '');
  const token = String(env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY || '').trim();
  return { url, token, model: SETTINGS.model };
}

function shouldSkip(prompt) {
  const p = String(prompt || '').trim();
  if (!p || p.length < SETTINGS.minChars) return true;
  if (p.startsWith('/') || p.startsWith('!') || p.startsWith('<')) return true;
  // Only skip explicit "use orchestrator" instructions; mentioning orchestrator as the subject/file must still classify.
  if (/(?:^|\s)(?:use|using|dùng|bằng|via|through)\s+(?:the\s+)?orchestrator\b/i.test(p)) return true;
  return false;
}

function parseScore(json) {
  const answer = json?.answers?.delegate ?? json?.delegate ?? json?.answer;
  if (answer == null) return null;
  const raw = typeof answer === 'object' ? (answer.noul ?? answer.value ?? answer.score ?? answer.probability) : answer;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) return Number(raw);
  return null;
}

async function classify(prompt, cfg) {
  const headers = { 'content-type': 'application/json' };
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
  const body = {
    model: cfg.model,
    state: prompt.slice(0, 4000),
    questions: { delegate: { type: 'noul', instructions: SETTINGS.instructions } }
  };
  let res;
  try {
    res = await fetch(cfg.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SETTINGS.timeoutMs)
    });
  } catch (err) {
    return { score: null, error: `${err?.name || 'fetch'}: ${err?.message || err}` };
  }
  let text = '';
  try { text = await res.text(); } catch (err) {
    return { score: null, status: res.status, error: `body read: ${err?.message || err}` };
  }
  if (!res.ok) return { score: null, status: res.status, error: text.slice(0, 200) };
  let json;
  try { json = JSON.parse(text); } catch {
    return { score: null, status: res.status, error: 'invalid JSON response' };
  }
  const score = parseScore(json);
  if (score == null) {
    const keys = json?.answers && typeof json.answers === 'object' ? Object.keys(json.answers) : Object.keys(json || {});
    return { score: null, status: res.status, error: 'unrecognized score shape', keys };
  }
  return { score, status: res.status };
}

function cacheDir() {
  if (process.env.ORCHESTRATOR_CACHE_DIR) return path.resolve(process.env.ORCHESTRATOR_CACHE_DIR);
  const base = process.platform === 'win32'
    ? (process.env.LOCALAPPDATA || process.env.APPDATA || os.tmpdir())
    : (process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'));
  return path.join(base, 'agent-orchestrator');
}

function logDecision(entry) {
  try {
    const dir = cacheDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'orchestrator-router.log');
    try {
      if (fs.statSync(file).size > 512 * 1024) fs.writeFileSync(file, '');
    } catch { /* no log yet */ }
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  } catch { /* fail-open */ }
}

async function main() {
  if (process.env.ORCHESTRATOR_WORKER === '1') return;
  if (process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_SKIP === '1') return;
  if (!SETTINGS.enabled) return;

  let input;
  try {
    const raw = fs.readFileSync(0, 'utf8');
    input = JSON.parse(raw);
  } catch {
    return;
  }
  const prompt = String(input?.prompt || '');
  if (shouldSkip(prompt)) return;

  const cfg = routerConfig();
  if (!cfg.url) return;

  const result = await classify(prompt, cfg);
  if (result.score == null) {
    logDecision({ score: null, delegate: false, status: result.status, error: result.error, keys: result.keys, cwd: input.cwd, prompt: prompt.slice(0, 120) });
    return;
  }
  const score = result.score;
  const delegate = score >= SETTINGS.threshold;
  logDecision({ score, threshold: SETTINGS.threshold, delegate, cwd: input.cwd, prompt: prompt.slice(0, 120) });
  if (!delegate) return;

  const additionalContext = `[Orchestrator Router] This request looks like substantial delegated work (classifier score ${score.toFixed(2)}). Use the orchestrate skill and call mcp__orchestrator__orchestrate_dispatch (role "implement" for code changes, "research"/"plan" for read-only investigation) instead of doing the work directly or using native Agent subagents. Then poll with mcp__orchestrator__orchestrate_wait in chunks <=45s until the job reaches a terminal state.`;
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } })}\n`);
}

main().catch(() => { /* fail-open: hook errors must not block the host */ });
