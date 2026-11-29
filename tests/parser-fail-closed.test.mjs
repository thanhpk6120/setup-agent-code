import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeToml, mergeYamlLayer } from '../core/lib/render.mjs';

test('unsafe TOML structures fail before merging', () => {
  const template = '[owned]\na = 2\n';
  for (const input of [
    '[owned]\na = 1\n[[user]]\nname = "keep"\n',
    '[owned]\na = 1\n[user] extra\nx = 1\n',
    '[owned]\nvalue = """first\nsecond\nthird"""\n',
    '[owned]\na = 1\n[owned]\na = 2\n'
  ]) assert.throws(() => mergeToml(input, template), /Cannot safely merge/);
});

test('TOML table headers with inline # comments merge safely and preserve comments', () => {
  const out1 = mergeToml('[user] # keep comment\nx = 1\n[owned] # old comment\na = 1\n', '[owned]\na = 2\n');
  assert.ok(out1.includes('[user] # keep comment\nx = 1'), out1);
  assert.equal(out1.match(/\[owned\]/g)?.length, 1, out1);
  assert.ok(out1.includes('a = 2'), out1);

  const out2 = mergeToml('[mcp_servers."9remote"] # retired\nurl = "x"\n', '', { ownedHeaders: ['[mcp_servers."9remote"]'] });
  assert.ok(!out2.includes('9remote'), out2);
});

test('quoted TOML table headers merge as the same table as bare ones', () => {
  // Codex writes [mcp_servers."9remote"], so a quoted id segment is supported.
  const bare = '[a.b]\nvalue = 1\n';
  for (const header of ['[a."b"]', "[a.'b']", '["a".b]']) {
    const quoted = `${header}\nvalue = 2\n`;
    // The owned table is rewritten in the template's spelling, not duplicated.
    assert.equal(mergeToml(bare, quoted), quoted);
    assert.equal(mergeToml(quoted, bare), bare);
  }
});

test('quoted TOML keys keep their literal dots and escapes', () => {
  // Codex writes [hooks.state.'C:\\Users\\me\\hooks.json:stop:0:0'], where the dots
  // belong to the key, so splitting on every dot would mis-own the table.
  const live = "[hooks.state.'C:\\Users\\me\\hooks.json:stop:0:0']\ntrusted = true\n";
  const out = mergeToml(live, 'model = "x"\n');
  assert.ok(out.includes('trusted = true'), 'table with dotted quoted key survives');
  assert.ok(mergeToml('[projects."i:\\\\a\\\\b"]\nx = 1\n', '').includes('x = 1'), 'escaped quoted id survives');
});

test('ambiguous quoted TOML table headers still fail closed', () => {
  const bare = '[a.b]\nvalue = 1\n';
  // An empty segment, or two spellings that collapse to one table, stay refused.
  for (const header of ['[a.""]', '["a"."b"]\n[a.b]']) {
    const quoted = `${header}\nvalue = 2\n`;
    assert.throws(() => mergeToml(quoted, bare), /Cannot safely merge unsupported TOML table/);
    assert.throws(() => mergeToml(bare, quoted), /Cannot safely merge unsupported TOML table/);
    assert.throws(() => mergeToml(`${bare}${quoted}`, ''), /Cannot safely merge unsupported TOML table/);
  }
});

test('bare dotted TOML table headers remain mergeable', () => {
  const existing = '[a.b]\nvalue = 1\n';
  assert.equal(mergeToml(existing, '[a.c]\nother = 2\n'), '[a.b]\nvalue = 1\n\n[a.c]\nother = 2\n');
});

test('nested content inside a YAML insert item is preserved verbatim', () => {
  const input = '- insert:\n  - id: user\n    config:\n      - id: nested\n        value: keep\n';
  const out = mergeYamlLayer(input, '');
  assert.ok(out.includes('- id: nested'), 'deeper sequence line survives');
  assert.ok(out.includes('value: keep'), 'deeper scalar survives');
  assert.equal(out.split('- id: user').length - 1, 1, 'sibling item is emitted once');
});

test('unsafe YAML structures fail before merging', () => {
  assert.throws(() => mergeYamlLayer('- insert:\n  # comment\n  - id: user\n', ''), /Cannot safely merge/);
  assert.throws(() => mergeYamlLayer('- id: user\n  value: |\n    a\n\n\n    b\n', ''), /Cannot safely merge/);
});

test('unsupported YAML insert items fail closed on both layers', () => {
  for (const item of ['  - name: user', '  - user', '  - {id: user}', '  -', '  -\tid: user']) {
    for (const prefix of ['', '  - id: prior\n']) {
      const input = `- insert:\n${prefix}${item}\n`;
      assert.throws(() => mergeYamlLayer(input, ''), /Cannot safely merge/);
      assert.throws(() => mergeYamlLayer('', input), /Cannot safely merge/);
    }
  }
});

test('supported YAML insert items remain mergeable', () => {
  const existing = '- insert:\n  - id: user\n    name: keep\n';
  const template = '- insert:\n  - id: managed\n    name: default\n';
  assert.equal(mergeYamlLayer(existing, template), `${existing}${template.slice('- insert:\n'.length)}`);
});

test('mergeToml treats empty quoted strings with inline comments as empty placeholders', () => {
  const existing = '[api]\nbase_url = "" # TODO\ntoken = "live-secret"\n';
  const template = '[api]\nbase_url = "https://default.local"\ntoken = "" # fill me\n';
  const merged = mergeToml(existing, template);
  assert.ok(merged.includes('base_url = "https://default.local"'), merged);
  assert.ok(merged.includes('token = "live-secret"'), merged);
});
