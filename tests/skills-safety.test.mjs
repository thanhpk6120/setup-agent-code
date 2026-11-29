// Run with: node --test tests/skills-safety.test.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as U from '../core/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sac-skills-test-')));

after(() => {
  if (fs.existsSync(TMP_ROOT)) U.trash(TMP_ROOT);
});

test('P9 preserves user skills and adds missing canonical skills without memorix', () => {
  const home = fs.mkdtempSync(path.join(TMP_ROOT, 'skills-safety-home-'));
  const skills = path.join(home, '.omp', 'agent', 'skills');
  fs.writeFileSync(path.join(home, 'empty.env'), '');
  const fixtures = {
    'custom-user-skill': 'custom skill owned by user\n',
    'create-plan': 'user content in canonical name\n',
    'memorix-memory': 'user memorix content\n'
  };
  for (const [name, content] of Object.entries(fixtures)) {
    const dir = path.join(skills, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
    fs.writeFileSync(path.join(dir, 'user-extra.txt'), `extra: ${name}\n`);
  }

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: path.parse(home).root.slice(0, 2),
    HOMEPATH: home.slice(path.parse(home).root.length - 1),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    PATH: home,
    SETUP_RESUME_ENV_PATH: path.join(home, 'resume.env')
  };
  const result = spawnSync(process.execPath, [
    path.join(ROOT, 'core', 'engine.mjs'), '--target', 'omp', '--yes', '--skip-install',
    '--mcp', 'none', '--no-memorix', '--env-file', path.join(home, 'empty.env'), '--quiet'
  ], { cwd: home, env, encoding: 'utf8', timeout: 180000 });
  assert.equal(result.status, 0, `${result.error || ''}\n${result.stdout}\n${result.stderr}`);

  for (const [name, content] of Object.entries(fixtures)) {
    assert.equal(fs.readFileSync(path.join(skills, name, 'SKILL.md'), 'utf8'), content);
    assert.equal(fs.readFileSync(path.join(skills, name, 'user-extra.txt'), 'utf8'), `extra: ${name}\n`);
  }
  const missing = 'poka-yoke';
  assert.equal(
    fs.readFileSync(path.join(skills, missing, 'SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(ROOT, 'skills', missing, 'SKILL.md'), 'utf8')
  );
  assert.equal(fs.existsSync(path.join(skills, 'memorix-sessions')), false);
});

test('P9 preserves agentSkills without --force and refreshes them with --force without touching user skills', () => {
  const home = fs.mkdtempSync(path.join(TMP_ROOT, 'skills-agent-refresh-'));
  const claudeSkills = path.join(home, '.claude', 'skills');
  const advisorDir = path.join(claudeSkills, 'advisor');
  const customDir = path.join(claudeSkills, 'custom-user-skill');
  fs.mkdirSync(advisorDir, { recursive: true });
  fs.mkdirSync(customDir, { recursive: true });
  fs.writeFileSync(path.join(advisorDir, 'SKILL.md'), 'stale-advisor-skill\n');
  fs.writeFileSync(path.join(advisorDir, 'user-note.txt'), 'keep-note\n');
  fs.writeFileSync(path.join(customDir, 'SKILL.md'), 'keep-custom\n');
  fs.writeFileSync(path.join(home, 'empty.env'), '');

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: path.parse(home).root.slice(0, 2),
    HOMEPATH: home.slice(path.parse(home).root.length - 1),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    PATH: home,
    SETUP_RESUME_ENV_PATH: path.join(home, 'resume.env')
  };

  const first = spawnSync(process.execPath, [
    path.join(ROOT, 'core', 'engine.mjs'), '--target', 'claude-code', '--yes', '--skip-install',
    '--mcp', 'none', '--no-memorix', '--env-file', path.join(home, 'empty.env'), '--quiet'
  ], { cwd: home, env, encoding: 'utf8', timeout: 180000 });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(fs.readFileSync(path.join(advisorDir, 'SKILL.md'), 'utf8'), 'stale-advisor-skill\n');

  const forced = spawnSync(process.execPath, [
    path.join(ROOT, 'core', 'engine.mjs'), '--target', 'claude-code', '--yes', '--skip-install',
    '--force', '--mcp', 'none', '--no-memorix', '--env-file', path.join(home, 'empty.env'), '--quiet'
  ], { cwd: home, env, encoding: 'utf8', timeout: 180000 });
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(
    fs.readFileSync(path.join(advisorDir, 'SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(ROOT, 'templates', 'claude', 'skills', 'advisor', 'SKILL.md'), 'utf8')
  );
  assert.equal(fs.readFileSync(path.join(advisorDir, 'user-note.txt'), 'utf8'), 'keep-note\n');
  assert.equal(fs.readFileSync(path.join(customDir, 'SKILL.md'), 'utf8'), 'keep-custom\n');
});
