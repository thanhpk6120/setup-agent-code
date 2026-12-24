import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as R from '../core/lib/render.mjs';
import * as U from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE = path.join(ROOT, 'core', 'engine.mjs');
const TMP_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sac-preserve-models-')));

after(() => {
  if (fs.existsSync(TMP_ROOT)) U.trash(TMP_ROOT);
});

function tempHome() {
  return fs.mkdtempSync(path.join(TMP_ROOT, 'home-'));
}

function runEngine(args, home) {
  const temp = path.join(home, 'temp');
  fs.mkdirSync(temp, { recursive: true });
  const envFile = path.join(home, 'empty.env');
  if (!fs.existsSync(envFile)) fs.writeFileSync(envFile, '');
  const env = {
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    PATH: path.join(home, 'bin'),
    SETUP_RESUME_ENV_PATH: path.join(home, 'resume.env')
  };
  return spawnSync(
    process.execPath,
    ['--require', path.join(ROOT, 'tests', 'engine-process-guard.cjs'), ENGINE, ...args, ...(args.includes('--env-file') ? [] : ['--env-file', envFile])],
    { env, encoding: 'utf8', timeout: 180000 }
  );
}

test('mergeOmpModelsYaml preserves baseUrl, apiKey, older models, and custom providers', () => {
  const existing = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20126/v1',
    '    api: openai-completions',
    '    apiKey: sk-live-secret',
    '    models:',
    '      - id: claude-fable-5',
    '        contextWindow: 1000000',
    '      - id: legacy-custom-model',
    '        contextWindow: 200000',
    '    disableStrictTools: true',
    '  openai:',
    '    baseUrl: https://api.openai.com/v1',
    '    apiKey: sk-openai-user',
    '    models:',
    '      - id: gpt-5-codex',
    '        contextWindow: 400000',
    ''
  ].join('\n');

  const template = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20128/v1',
    '    api: openai-completions',
    '    apiKey: ',
    '    models:',
    '      - id: claude-fable-5',
    '        contextWindow: 1000000',
    '        reasoning: true',
    '      - id: claude-opus-5',
    '        contextWindow: 1000000',
    '    disableStrictTools: true',
    ''
  ].join('\n');

  const merged = R.mergeOmpModelsYaml(existing, template);
  assert.match(merged, /baseUrl: http:\/\/localhost:20126\/v1/);
  assert.match(merged, /apiKey: sk-live-secret/);
  assert.match(merged, /- id: claude-fable-5[\s\S]*reasoning: true/);
  assert.equal((merged.match(/- id: claude-fable-5\b/g) || []).length, 1);
  assert.match(merged, /- id: claude-opus-5/);
  assert.match(merged, /- id: legacy-custom-model[\s\S]*contextWindow: 200000/);
  assert.match(merged, /  openai:[\s\S]*- id: gpt-5-codex/);
});

test('mergeOmpModelsYaml respects preserveBaseUrl:false, preserveApiKey:false, and filters empty/null/comment scalars', () => {
  const existing = [
    'providers:',
    '  custom:',
    '    baseUrl: "" # unset',
    '    apiKey: null',
    '    models:',
    '      - id: claude-fable-5',
    ''
  ].join('\n');
  const template = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20128/v1',
    '    apiKey: sk-from-env',
    '    models:',
    '      - id: claude-fable-5',
    ''
  ].join('\n');

  const mergedEmpty = R.mergeOmpModelsYaml(existing, template);
  assert.match(mergedEmpty, /baseUrl: http:\/\/localhost:20128\/v1/);
  assert.match(mergedEmpty, /apiKey: sk-from-env/);

  const liveReal = existing.replace('"" # unset', 'http://localhost:20126/v1').replace('null', 'sk-old');
  const mergedOverride = R.mergeOmpModelsYaml(liveReal, template, { preserveBaseUrl: false, preserveApiKey: false });
  assert.match(mergedOverride, /baseUrl: http:\/\/localhost:20128\/v1/);
  assert.match(mergedOverride, /apiKey: sk-from-env/);
});

test('mergeOmpModelsYaml handles flow models, quoted providers, multiline dash items, and template without models block', () => {
  const flowExisting = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20126/v1',
    '    models: [{ id: legacy-flow }]',
    ''
  ].join('\n');
  const tplNormal = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20128/v1',
    '    models:',
    '      - id: claude-fable-5',
    ''
  ].join('\n');
  assert.match(R.mergeOmpModelsYaml(flowExisting, tplNormal), /models: \[\{ id: legacy-flow \}\]/);

  const quotedAndSplit = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20126/v1',
    '    models:',
    '      -',
    '        id: split-dash-model',
    '  "azure/openai":',
    '    baseUrl: https://azure.example/v1',
    ''
  ].join('\n');
  const tplNoModels = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20128/v1',
    ''
  ].join('\n');
  const mergedNoModels = R.mergeOmpModelsYaml(quotedAndSplit, tplNoModels);
  assert.match(mergedNoModels, /    models:\n      -\n        id: split-dash-model/);
  assert.match(mergedNoModels, /  "azure\/openai":\n    baseUrl: https:\/\/azure\.example\/v1/);
});

test('mergeOmpModelsYaml fails safe when existing YAML has no providers section', () => {
  const existing = '# custom user file\nfoo: bar\n';
  const template = 'providers:\n  custom:\n    baseUrl: http://localhost:20128/v1\n';
  assert.equal(R.mergeOmpModelsYaml(existing, template), existing);
});

test('mergeOmpModelsYaml handles dollar signs in secrets, top-level keys/comments, and non-6-space or name-first models', () => {
  const existing = [
    '# user header comment',
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20126/v1',
    '    api: openai-completions',
    '    apiKey: sk-a$$b$&c',
    '    models:',
    '    - id: indent4-model',
    '      contextWindow: 128000',
    '    - name: Legacy Name First',
    '      id: name-first-model',
    '    disableStrictTools: true',
    'defaultModel: indent4-model',
    ''
  ].join('\n');

  const template = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20128/v1',
    '    api: openai-completions',
    '    apiKey: ',
    '    models:',
    '      - id: claude-fable-5',
    '        contextWindow: 1000000',
    '    disableStrictTools: true',
    ''
  ].join('\n');

  const merged = R.mergeOmpModelsYaml(existing, template);
  assert.match(merged, /^# user header comment\nproviders:/);
  assert.match(merged, /apiKey: sk-a\$\$b\$&c/);
  assert.match(merged, /^ {6}- id: indent4-model/m);
  assert.match(merged, /^ {6}- name: Legacy Name First\n {8}id: name-first-model/m);
  assert.match(merged, /\ndefaultModel: indent4-model\n$/);
});

test('mergeOmpModelsYaml preserves real API keys containing double underscores', () => {
  const existing = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20126/v1',
    '    apiKey: sk-proj-ab__cd',
    '    models:',
    '      - id: claude-fable-5',
    ''
  ].join('\n');

  const template = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20128/v1',
    '    apiKey: ',
    '    models:',
    '      - id: claude-fable-5',
    ''
  ].join('\n');

  const merged = R.mergeOmpModelsYaml(existing, template);
  assert.match(merged, /apiKey: sk-proj-ab__cd/);
});

test('mergeOmpModelsYaml preserves extra provider-level blocks like headers absent from template', () => {
  const existing = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20126/v1',
    '    apiKey: sk-keep',
    '    headers:',
    '      X-Custom-Header: my-value',
    '    models:',
    '      - id: claude-fable-5',
    '    disableStrictTools: true',
    ''
  ].join('\n');

  const template = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20128/v1',
    '    apiKey: ',
    '    models:',
    '      - id: claude-fable-5',
    '    disableStrictTools: true',
    ''
  ].join('\n');

  const merged = R.mergeOmpModelsYaml(existing, template);
  assert.match(merged, /    headers:\n      X-Custom-Header: my-value/);
});

test('mergeOmpModelsYaml preserves live provider block when models section cannot be parsed cleanly', () => {
  const existing = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20126/v1',
    '    models:',
    '      unparsed_scalar_item',
    '    disableStrictTools: true',
    ''
  ].join('\n');

  const template = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20128/v1',
    '    models:',
    '      - id: claude-fable-5',
    '    disableStrictTools: true',
    ''
  ].join('\n');

  const merged = R.mergeOmpModelsYaml(existing, template);
  assert.match(merged, /unparsed_scalar_item/);
  assert.match(merged, /baseUrl: http:\/\/localhost:20126\/v1/);
});

test('overwrite-all preserves omp models.yml entries and review-gate.json models list', () => {
  const home = tempHome();
  const ompAgentDir = path.join(home, '.omp', 'agent');
  fs.mkdirSync(ompAgentDir, { recursive: true });

  fs.writeFileSync(
    path.join(ompAgentDir, 'models.yml'),
    [
      'providers:',
      '  custom:',
      '    baseUrl: http://localhost:20126/v1',
      '    api: openai-completions',
      '    apiKey: sk-keep-me',
      '    models:',
      '      - id: claude-fable-5',
      '        contextWindow: 1000000',
      '      - id: my-legacy-model',
      '        contextWindow: 128000',
      '    disableStrictTools: true',
      ''
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(ompAgentDir, 'config.yml'),
    [
      'shellPath: C:\\Program Files\\Git\\bin\\bash.exe',
      'modelRoles:',
      '  default: custom/my-legacy-model:high',
      '  customRole: custom/my-legacy-model:low',
      'task:',
      '  agentModelOverrides:',
      '    reviewer: custom/my-legacy-model:medium',
      'customTopLevelSetting: keep-me',
      ''
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(ompAgentDir, 'review-gate.json'),
    JSON.stringify({ enabled: true, models: ['custom-reviewer', 'pro', 'inherit'] }, null, 2),
    'utf8'
  );

  const res = runEngine(['--target', 'omp', '--skip-install', '--overwrite-all', '--preset', 'minimal', '--yes'], home);
  assert.equal(res.status, 0, res.stderr || res.stdout);

  const modelsYml = fs.readFileSync(path.join(ompAgentDir, 'models.yml'), 'utf8');
  assert.match(modelsYml, /baseUrl: http:\/\/localhost:20126\/v1/);
  assert.match(modelsYml, /apiKey: sk-keep-me/);
  assert.match(modelsYml, /- id: my-legacy-model/);
  assert.match(modelsYml, /- id: claude-opus-5/);

  const configYml = fs.readFileSync(path.join(ompAgentDir, 'config.yml'), 'utf8');
  assert.match(configYml, /^  default: custom\/my-legacy-model:high$/m);
  assert.match(configYml, /^  customRole: custom\/my-legacy-model:low$/m);
  assert.match(configYml, /^    reviewer: custom\/my-legacy-model:medium$/m);
  assert.match(configYml, /^customTopLevelSetting: keep-me$/m);
  assert.match(configYml, /^setupVersion: 3$/m);
  assert.match(configYml, /^  advisor: custom\/claude-opus-5:high$/m);

  const reviewGate = JSON.parse(fs.readFileSync(path.join(ompAgentDir, 'review-gate.json'), 'utf8'));
  assert.deepEqual(reviewGate.models, ['custom-reviewer', 'pro', 'inherit']);
  assert.equal(reviewGate.cooldownMinutes, 30);
  assert.equal(reviewGate.parallel?.enabled, true);
});

test('overwrite-all respects explicit --env-file overrides for omp models.yml', () => {
  const home = tempHome();
  const ompAgentDir = path.join(home, '.omp', 'agent');
  fs.mkdirSync(ompAgentDir, { recursive: true });
  fs.writeFileSync(
    path.join(ompAgentDir, 'models.yml'),
    'providers:\n  custom:\n    baseUrl: http://localhost:20126/v1\n    apiKey: sk-old\n    models:\n      - id: my-legacy-model\n',
    'utf8'
  );
  const customEnv = path.join(home, 'override.env');
  fs.writeFileSync(customEnv, 'AI_BASE_URL=http://localhost:29999/v1\nAI_API_KEY=sk-explicit\n', 'utf8');

  const res = runEngine(['--target', 'omp', '--skip-install', '--overwrite-all', '--preset', 'minimal', '--yes', '--env-file', customEnv], home);
  assert.equal(res.status, 0, res.stderr || res.stdout);

  const modelsYml = fs.readFileSync(path.join(ompAgentDir, 'models.yml'), 'utf8');
  assert.match(modelsYml, /baseUrl: http:\/\/localhost:29999\/v1/);
  assert.match(modelsYml, /apiKey: sk-explicit/);
  assert.match(modelsYml, /- id: my-legacy-model/);
});

test('mergeOmpConfigYaml unit tests: empty/null/placeholder scalars, fail-closed, and template siblings', () => {
  const existing = [
    'modelRoles:',
    '  default: "" # unset',
    '  smol: null',
    '  slow: __OLD_MODEL__',
    '  plan: custom/keep-plan:high',
    'customKey: keep-value',
    ''
  ].join('\n');
  const template = [
    'setupVersion: 3',
    'modelRoles:',
    '  default: custom/claude-sonnet-5:high',
    '  smol: custom/claude-sonnet-5:medium',
    '  slow: custom/claude-fable-5:xhigh',
    '  plan: custom/claude-fable-5:high',
    '  advisor: custom/claude-opus-5:high',
    ''
  ].join('\n');

  const merged = R.mergeOmpConfigYaml(existing, template);
  assert.match(merged, /^setupVersion: 3$/m);
  assert.match(merged, /^  default: custom\/claude-sonnet-5:high$/m);
  assert.match(merged, /^  smol: custom\/claude-sonnet-5:medium$/m);
  assert.match(merged, /^  slow: custom\/claude-fable-5:xhigh$/m);
  assert.match(merged, /^  plan: custom\/keep-plan:high$/m);
  assert.match(merged, /^  advisor: custom\/claude-opus-5:high$/m);
  assert.match(merged, /^customKey: keep-value$/m);

  const invalid = '---\nnot-a-key-line\n';
  assert.equal(R.mergeOmpConfigYaml(invalid, template), invalid);
});

test('mergeOmpConfigYaml unions extensions and preserves live providers scalars and live-only children', () => {
  const existing = [
    'extensions:',
    '  - ~/.omp/extensions/custom-extra.ts',
    '  - ~/.omp/extensions/review-gate.ts',
    'providers:',
    '  cacheRetention: short',
    '  cacheWarming: off',
    '  customProvider:',
    '    baseUrl: http://localhost:1234/v1',
    '  anthropic:',
    '    cacheKeepalive: false',
    '    extraFlag: true',
    ''
  ].join('\n');
  const template = [
    'extensions:',
    '  - ~/.omp/agent/extensions/hud-activity.ts',
    '  - ~/.omp/extensions/review-gate.ts',
    'providers:',
    '  cacheRetention: long',
    '  cacheWarming: idle',
    '  anthropic:',
    '    cacheKeepalive: true',
    '    nestedDefault: on',
    ''
  ].join('\n');
  const merged = R.mergeOmpConfigYaml(existing, template);
  assert.match(merged, /^  - ~\/\.omp\/agent\/extensions\/hud-activity\.ts$/m);
  assert.match(merged, /^  - ~\/\.omp\/extensions\/custom-extra\.ts$/m);
  assert.equal((merged.match(/^  - ~\/\.omp\/extensions\/review-gate\.ts$/gm) || []).length, 1);
  assert.match(merged, /^  cacheRetention: short$/m);
  assert.match(merged, /^  cacheWarming: off$/m);
  assert.match(merged, /^  customProvider:\n    baseUrl: http:\/\/localhost:1234\/v1$/m);
  assert.match(merged, /^  anthropic:\n    cacheKeepalive: false\n    nestedDefault: on\n    extraFlag: true$/m);
});

test('mergeOmpConfigYaml fails closed for flow/scalar live blocks and keeps provider comments', () => {
  const template = 'extensions:\n  - ~/.omp/extensions/review-gate.ts\nproviders:\n  cacheRetention: long\n  cacheWarming: idle\n';

  const flowExt = R.mergeOmpConfigYaml('extensions: ["~/custom.ts"]\n', template);
  assert.match(flowExt, /^extensions: \["~\/custom\.ts"\]$/m);
  assert.doesNotMatch(flowExt, /review-gate\.ts/);
  assert.match(flowExt, /^providers:\n  cacheRetention: long$/m);

  const scalarExt = R.mergeOmpConfigYaml('extensions: ./my-ext.ts\n', template);
  assert.match(scalarExt, /^extensions: \.\/my-ext\.ts$/m);

  const flowProviders = R.mergeOmpConfigYaml('providers: { cacheRetention: short, custom: { baseUrl: http://localhost:9000 } }\n', template);
  assert.match(flowProviders, /^providers: \{ cacheRetention: short, custom: \{ baseUrl: http:\/\/localhost:9000 \} \}$/m);
  assert.doesNotMatch(flowProviders, /^  cacheRetention: long$/m);

  const commented = 'providers:\n  # keep my provider note\n  cacheRetention: short\n';
  const mergedComments = R.mergeOmpConfigYaml(commented, template);
  assert.match(mergedComments, /^  # keep my provider note$/m);
  assert.match(mergedComments, /^  cacheRetention: short$/m);
});

test('mergeOmpConfigYaml drops retired invalid snapcompact.systemPrompt but keeps a custom snapcompact block', () => {
  const template = 'setupVersion: 3\nupdate:\n  auto: false\n';
  const retired = `setupVersion: 2\nsnapcompact:\n  systemPrompt: "agents-md,rules-md"\nupdate:\n  auto: true\n`;
  const cleaned = R.mergeOmpConfigYaml(retired, template);
  assert.doesNotMatch(cleaned, /snapcompact:/);
  assert.match(cleaned, /^  auto: false$/m);

  const custom = 'snapcompact:\n  systemPrompt: "custom-value"\n';
  const kept = R.mergeOmpConfigYaml(custom, template);
  assert.match(kept, /^snapcompact:\n  systemPrompt: "custom-value"$/m);
});

test('mergeOmpModelsYaml preserves IDs containing # and ignores nested id fields', () => {
  const existing = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20126/v1',
    '    models:',
    '      - id: claude-fable-5#custom',
    '        contextWindow: 128000',
    '      - name: Nested Object Before ID',
    '        meta:',
    '          id: claude-fable-5',
    '        id: "model#v2"',
    '      - name: Nested Wrong ID Should Dedupe Top ID',
    '        meta:',
    '          id: nested-wrong-id',
    '        id: claude-fable-5',
    ''
  ].join('\n');
  const template = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20128/v1',
    '    models:',
    '      - id: claude-fable-5',
    ''
  ].join('\n');

  const merged = R.mergeOmpModelsYaml(existing, template);
  assert.match(merged, /- id: claude-fable-5#custom/);
  assert.match(merged, /id: "model#v2"/);
  assert.equal((merged.match(/(?:- | {8})id: claude-fable-5(?:\s|$)/g) || []).length, 2);
  assert.doesNotMatch(merged, /Nested Wrong ID Should Dedupe Top ID/);
});

test('mergeOmpModelsYaml supports quoted provider child keys and fails closed on non-4-space child indent', () => {
  const quotedLive = [
    'providers:',
    '  custom:',
    '    "baseUrl": http://localhost:20126/v1',
    '    "apiKey": sk-quoted',
    '    "headers":',
    '      X-Test: 1',
    '    "models":',
    '      - id: quoted-model',
    ''
  ].join('\n');
  const template = [
    'providers:',
    '  custom:',
    '    baseUrl: http://localhost:20128/v1',
    '    apiKey: ',
    '    models:',
    '      - id: claude-fable-5',
    ''
  ].join('\n');

  const mergedQuoted = R.mergeOmpModelsYaml(quotedLive, template);
  assert.match(mergedQuoted, /baseUrl: http:\/\/localhost:20126\/v1/);
  assert.match(mergedQuoted, /apiKey: sk-quoted/);
  assert.match(mergedQuoted, /- id: quoted-model/);
  assert.match(mergedQuoted, /"headers":\n      X-Test: 1/);

  const sixSpaceLive = [
    'providers:',
    '  custom:',
    '      baseUrl: http://localhost:20126/v1',
    '      models:',
    '        - id: six-space-model',
    ''
  ].join('\n');
  const mergedSix = R.mergeOmpModelsYaml(sixSpaceLive, template);
  assert.match(mergedSix, /- id: six-space-model/);
  assert.match(mergedSix, /baseUrl: http:\/\/localhost:20126\/v1/);
});

test('mergeOmpConfigYaml handles 4-space indent, quoted keys, empty template scalars, empty flow template, and shifted live.unparsed', () => {
  const existing4Space = [
    'modelRoles:',
    '    "default": custom/my-4space:high',
    'task:',
    '    agentModelOverrides:',
    '        reviewer: custom/my-rev:medium',
    ''
  ].join('\n');
  const template = [
    'modelRoles:',
    '  default:',
    '  smol: custom/claude-sonnet-5:medium',
    'task:',
    '  agentModelOverrides:',
    '    reviewer: custom/claude-opus-5:medium',
    '  batch: true',
    ''
  ].join('\n');

  const merged = R.mergeOmpConfigYaml(existing4Space, template);
  assert.match(merged, /^  default: custom\/my-4space:high$/m);
  assert.equal((merged.match(/^  default:/gm) || []).length, 1);
  assert.match(merged, /^    reviewer: custom\/my-rev:medium$/m);
  assert.match(merged, /^  batch: true$/m);

  const flowExisting = [
    'modelRoles: { default: custom/flow-model:high }',
    'task:',
    '    agentModelOverrides: { reviewer: custom/flow-rev:medium }',
    ''
  ].join('\n');
  const mergedFlow = R.mergeOmpConfigYaml(flowExisting, template);
  assert.match(mergedFlow, /^modelRoles: \{ default: custom\/flow-model:high \}$/m);
  assert.match(mergedFlow, /^  agentModelOverrides: \{ reviewer: custom\/flow-rev:medium \}$/m);
  assert.match(mergedFlow, /^  batch: true$/m);

  const emptyFlowTpl = 'modelRoles: {}\n';
  const mergedEmptyFlowTpl = R.mergeOmpConfigYaml('modelRoles:\n  default: custom/my:high\n', emptyFlowTpl);
  assert.match(mergedEmptyFlowTpl, /^modelRoles:\n  default: custom\/my:high\n$/);
});

test('overwrite-all preserves antigravity review-gate.json models array', () => {
  const home = tempHome();
  const agyDir = path.join(home, '.gemini', 'antigravity-cli');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.writeFileSync(
    path.join(agyDir, 'review-gate.json'),
    JSON.stringify({ enabled: true, models: ['claude-opus-5-5-high', 'gemini-4-neon-high', 'pro', 'inherit'] }, null, 2),
    'utf8'
  );

  const res = runEngine(['--target', 'antigravity-cli', '--skip-install', '--overwrite-all', '--preset', 'minimal', '--yes'], home);
  assert.equal(res.status, 0, res.stderr || res.stdout);

  const reviewGate = JSON.parse(fs.readFileSync(path.join(agyDir, 'review-gate.json'), 'utf8'));
  assert.deepEqual(reviewGate.models, ['claude-opus-5-5-high', 'gemini-4-neon-high', 'pro', 'inherit']);
  assert.equal(reviewGate.sessionPersistence, 'none');
  assert.equal(reviewGate.cooldownMinutes, 30);
});
