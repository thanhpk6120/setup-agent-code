import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCacheDir } from './config.mjs';

const _SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const brokerMod = await import(new URL('./review-gate-acp-broker.mjs', import.meta.url))
  .catch(() => import('../templates/hooks/common/review-gate-acp-broker.mjs'));
const { AcpStdioClient } = brokerMod;

export const WORKER_ISOLATION_ENV = Object.freeze({
  ORCHESTRATOR_WORKER: '1',
  REVIEW_GATE_SKIP: '1',
  REVIEW_GATE_WORKER: '1',
  MEMORIX_GATE_ENABLED: '0',
  WORKSPACE_SNAPSHOT_ENABLED: '0'
});

const WORKER_ENV_ALLOWLIST = [
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_BETAS', 'API_TIMEOUT_MS',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'AWS_PROFILE', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_*', 'GOOGLE_*', 'AZURE_*', 'VERTEX_*', 'CLOUD_ML_*',
  'CLAUDE_CODE_EXECUTABLE', 'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
  'CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY', 'CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT',
  'AGY_*', 'ANTIGRAVITY_*', 'GEMINI_*', 'CLOUD_CODE_URL', 'OPENAI_*', 'OPENCODE_*', 'CODEX_*', 'OMP_*', 'PI_*',
  'ORCHESTRATOR_CONFIG', 'ORCHESTRATOR_CACHE_DIR', 'ORCHESTRATOR_AGENTS_DIR'
];

const WORKER_AGENT_FILES = ['orchestrator-worker.md', 'orchestrator-researcher.md'];
const WORKER_DENY_PERMS = [
  'Read(**/.env)',
  'Read(**/.env.*)',
  'Read(**/*.pem)',
  'Read(**/id_rsa)',
  'Read(**/id_ed25519)',
  'Read(**/secrets.json)',
  'Read(**/secrets/**)',
  'Read(**/.ssh/**)',
  'Read(**/.git/**)',
  'Read(**/secrets/**)',
  'Read(**/.claude/settings*.json)',
  'Read(**/.mcp.json)',
  'Edit(**/.env)',
  'Edit(**/.env.*)',
  'Edit(**/*.pem)',
  'Edit(**/id_rsa)',
  'Edit(**/id_ed25519)',
  'Edit(**/secrets/**)',
  'Edit(**/.git/**)',
  'Edit(**/.claude/settings*.json)',
  'Edit(**/.mcp.json)',
  'Write(**/.env)',
  'Write(**/.env.*)',
  'Write(**/*.pem)',
  'Write(**/id_rsa)',
  'Write(**/id_ed25519)',
  'Write(**/secrets/**)',
  'Write(**/.git/**)',
  'Write(**/.claude/settings*.json)',
  'Write(**/.mcp.json)'
];

export function ensureWorkerClaudeConfigDir() {
  const dir = path.join(getCacheDir(), 'worker-claude-config');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const agentDir = path.join(dir, 'agents');
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const originalClaudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const candidates = [
    process.env.ORCHESTRATOR_AGENTS_DIR,
    path.join(originalClaudeDir, 'agents'),
    path.join(_SELF_DIR, 'agents'),
    path.resolve(_SELF_DIR, '..', 'templates', 'claude', 'agents')
  ].filter(Boolean);
  for (const fileName of WORKER_AGENT_FILES) {
    const srcDir = candidates.find((dirPath) => fs.existsSync(path.join(dirPath, fileName)));
    if (!srcDir) continue;
    const src = path.join(srcDir, fileName);
    const dest = path.join(agentDir, fileName);
    try {
      const content = fs.readFileSync(src, 'utf8');
      if (!fs.existsSync(dest) || fs.readFileSync(dest, 'utf8') !== content) {
        fs.writeFileSync(dest, content, { encoding: 'utf8', mode: 0o600 });
      }
    } catch { /* best effort copy; agent check below still fails closed */ }
  }
  const guardPath = path.join(_SELF_DIR, 'worker-guard.mjs');
  const workerEnv = {};
  try {
    const originalSettings = JSON.parse(fs.readFileSync(path.join(originalClaudeDir, 'settings.json'), 'utf8'));
    const rawEnv = originalSettings?.env && typeof originalSettings.env === 'object' ? originalSettings.env : {};
    for (const [key, value] of Object.entries(rawEnv)) {
      if (typeof value !== 'string') continue;
      if (/^(?:ANTHROPIC_.+|API_TIMEOUT_MS|CLAUDE_CODE_SUBAGENT_MODEL|CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY|CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT|CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS|CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY)|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_EXECUTABLE)$/.test(key)) {
        workerEnv[key] = value;
      }
    }
  } catch { /* missing/invalid original settings: rely on inherited allowlisted env */ }
  const settings = {
    env: workerEnv,
    permissions: { defaultMode: 'default', deny: WORKER_DENY_PERMS },
    hooks: {
      PreToolUse: [
        {
          matcher: 'Read|Glob|Grep|LS|Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell|WebFetch|WebSearch|Task|Agent',
          hooks: [{ type: 'command', command: `node "${guardPath}"`, timeout: 10 }]
        }
      ]
    }
  };
  const settingsPath = path.join(dir, 'settings.json');
  const desired = `${JSON.stringify(settings, null, 2)}\n`;
  try {
    if (!fs.existsSync(settingsPath) || fs.readFileSync(settingsPath, 'utf8') !== desired) {
      fs.writeFileSync(settingsPath, desired, { encoding: 'utf8', mode: 0o600 });
    }
  } catch { /* ignore settings write error; session enforcement still requires mode/agent */ }
  return dir;
}

export class OrchestratorAcpClient extends AcpStdioClient {
  constructor({
    command,
    args = [],
    cwd = process.cwd(),
    env = {},
    initTimeoutMs = 180_000,
    permissionPolicy,
    permissionProfile = 'workspace-write',
    sessionConfig = [],
    systemPrompt = '',
    expectedMode = 'default',
    expectedAgent = '',
    isolateClaudeConfig = true
  }) {
    const workerEnv = { ...WORKER_ISOLATION_ENV, ...env };
    if (typeof permissionPolicy !== 'function') {
      throw new Error('Orchestrator worker requires an explicit permissionPolicy callback');
    }
    if (isolateClaudeConfig) {
      workerEnv.CLAUDE_CONFIG_DIR = ensureWorkerClaudeConfigDir();
    }
    workerEnv.ORCHESTRATOR_WORKSPACE_ROOT = path.resolve(cwd);
    workerEnv.ORCHESTRATOR_PERMISSION_PROFILE = permissionProfile;
    super({
      command,
      args,
      cwd,
      env: workerEnv,
      initTimeoutMs,
      readOnly: false,
      mcpPolicy: { mode: 'off' },
      permissionPolicy,
      stripEnvKeys: ['CLAUDE_DANGEROUSLY_SKIP_PERMISSIONS', 'CLAUDE_CODE_PERMISSION_MODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_TOKEN'],
      envAllowlist: WORKER_ENV_ALLOWLIST
    });
    this.sessionConfig = Array.isArray(sessionConfig) ? sessionConfig : [];
    this.systemPrompt = String(systemPrompt || '');
    this.expectedMode = String(expectedMode || '');
    this.expectedAgent = String(expectedAgent || '');
    this.sessionMeta = undefined;
    this.sessionDiagnostics = null;
  }

  async ensureSession({ cwd, mcpServers = [], model = '', effort = '', deadline = null } = {}) {
    if (this.sessionId) return { sessionId: this.sessionId, reused: true };
    const stepCap = (cap) => {
      if (!deadline) return cap;
      const rem = deadline - Date.now();
      if (rem <= 0) throw new Error('ACP request timeout during ensureSession');
      return Math.min(cap, rem);
    };
    const readConfigValue = (res, id) => (Array.isArray(res?.configOptions) ? res.configOptions : []).find((o) => o.id === id)?.currentValue ?? '';
    const params = {
      cwd: cwd || this.cwd,
      mcpServers: Array.isArray(mcpServers) ? mcpServers : []
    };
    if (this.systemPrompt) {
      params.systemPrompt = { mode: 'append', content: [{ type: 'text', text: this.systemPrompt }] };
    }
    if (this.sessionConfig.length > 0) params.configOptions = this.sessionConfig;
    if (this.sessionMeta) params._meta = this.sessionMeta;
    const result = await this.request('session/new', params, stepCap(this.initTimeoutMs));
    const newSessionId = result?.sessionId || result?.session_id || '';
    if (!newSessionId) {
      throw new Error(`ACP session/new did not return sessionId: ${JSON.stringify(result)}`);
    }
    let currentMode = result?.modes?.currentModeId || readConfigValue(result, 'mode') || '';
    let currentAgent = readConfigValue(result, 'agent') || '';
    const forceConfig = async (configId, value, current) => {
      if (!value || current === value) return current;
      try {
        const setRes = await this.request('session/set_config_option', { sessionId: newSessionId, configId, value }, stepCap(this.initTimeoutMs));
        return configId === 'mode'
          ? (setRes?.modes?.currentModeId || readConfigValue(setRes, 'mode') || current)
          : (readConfigValue(setRes, 'agent') || current);
      } catch (err) {
        if (configId === 'mode') {
          try {
            const setModeRes = await this.request('session/set_mode', { sessionId: newSessionId, modeId: value }, stepCap(this.initTimeoutMs));
            return setModeRes?.currentModeId || setModeRes?.mode || current;
          } catch { /* fall through to verification failure */ }
        }
        return current;
      }
    };
    currentMode = await forceConfig('mode', this.expectedMode, currentMode);
    if (this.expectedAgent) currentAgent = await forceConfig('agent', this.expectedAgent, currentAgent);
    this.sessionDiagnostics = {
      mode: currentMode || null,
      availableModes: (result?.modes?.availableModes || []).map((m) => m.id),
      agent: currentAgent || null
    };
    if (this.expectedMode && currentMode !== this.expectedMode) {
      throw new Error(`Failed to enforce worker session mode "${this.expectedMode}" (actual: "${currentMode || 'unknown'}")`);
    }
    if (this.expectedAgent && currentAgent !== this.expectedAgent) {
      throw new Error(`Worker agent "${this.expectedAgent}" is not available in the isolated worker config (actual: "${currentAgent || 'default'}")`);
    }
    if (model && !this.modelAppliedViaCli) {
      const configOptions = Array.isArray(result?.configOptions) ? result.configOptions : [];
      const modelOption = configOptions.find((o) => o?.id === 'model' || o?.category === 'model');
      const currentModelId = result?.models?.currentModelId || result?.modelId || modelOption?.currentValue || '';
      if (currentModelId !== model) {
        try {
          await this.request('session/set_model', { sessionId: newSessionId, modelId: model }, stepCap(this.initTimeoutMs));
        } catch (err) {
          const msg = String(err?.message || '');
          const canUseConfigOption = Boolean(modelOption) && (/\(-32601\)|method not found|unknown model id|\(-32602\)/i.test(msg));
          if (canUseConfigOption) {
            try {
              await this.request('session/set_config_option', { sessionId: newSessionId, configId: modelOption.id || 'model', value: model }, stepCap(this.initTimeoutMs));
            } catch (configErr) {
              if (this.closed || /ACP quota\/429 fail-fast/i.test(configErr?.message || '')) throw configErr;
              throw err;
            }
          } else {
            throw err;
          }
        }
      }
    }
    if (effort) {
      try {
        await this.request('session/set_config_option', { sessionId: newSessionId, configId: 'effort', value: effort }, stepCap(this.initTimeoutMs));
      } catch (err) {
        if (this.closed || /ACP quota\/429 fail-fast/i.test(err?.message || '')) throw err;
      }
    }
    this.sessionId = newSessionId;
    return { sessionId: this.sessionId, reused: false };
  }

  async cancel() {
    if (!this.sessionId || this.closed) return false;
    try {
      this._send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } });
      return true;
    } catch {
      return false;
    }
  }
}
