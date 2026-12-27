// core/lib/render.mjs - placeholder substitution + per-format config rendering.
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, exists, log, readText, writeFileAtomic } from './util.mjs';

export function substitutePlaceholders(text, vars, { json = false } = {}) {
  let out = text;
  for (const [key, value] of Object.entries(vars)) {
    const raw = value ?? '';
    // Inside JSON templates the value must not break string escaping (Windows paths!).
    const replacement = json ? JSON.stringify(String(raw)).slice(1, -1) : String(raw);
    out = out.split(`__${key}__`).join(replacement);
  }
  return out;
}

export function deepMerge(base, overlay) {
  if (Array.isArray(overlay)) return overlay.slice();
  if (overlay && typeof overlay === 'object') {
    const out = (base && typeof base === 'object' && !Array.isArray(base)) ? { ...base } : {};
    for (const [key, value] of Object.entries(overlay)) {
      out[key] = deepMerge(out[key], value);
    }
    return out;
  }
  return overlay;
}

/**
 * Merge a template config over a live one without destroying user data.
 * An empty template value never replaces a non-empty live value, so a missing
 * placeholder (no .env supplied) cannot erase a configured model key or token.
 */
export function mergeKeepExisting(base, overlay) {
  if (Array.isArray(overlay)) return overlay.length === 0 && Array.isArray(base) ? base.slice() : overlay.slice();
  if (overlay && typeof overlay === 'object') {
    const out = (base && typeof base === 'object' && !Array.isArray(base)) ? { ...base } : {};
    for (const [key, value] of Object.entries(overlay)) {
      out[key] = mergeKeepExisting(out[key], value);
    }
    return out;
  }
  // A value the installer could not fill must not clobber live config.
  if (typeof overlay === 'string' && (overlay === '' || overlay.includes('__'))) {
    if (typeof base === 'string' && base !== '') return base;
  }
  return overlay;
}

/**
 * Post-process a merged JSON config to preserve user choices that plain
 * mergeKeepExisting would overwrite:
 * - unionArrayKeys: merge existing + template string/primitive arrays (deduped, user order first).
 * - preserveDefaultKeys: keep existing defined value instead of template default.
 */
export function applyMergePreserveRules(existing, merged, { unionArrayKeys = [], preserveDefaultKeys = [] } = {}) {
  for (const dotted of unionArrayKeys) {
    const liveVal = getByPath(existing, dotted);
    const tplVal = getByPath(merged, dotted);
    if (!Array.isArray(liveVal) || !Array.isArray(tplVal)) continue;
    const seen = new Set();
    const out = [];
    for (const item of [...liveVal, ...tplVal]) {
      const key = typeof item === 'object' && item !== null ? JSON.stringify(item) : `${typeof item}:${String(item)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
    setByPath(merged, dotted, out);
  }
  for (const dotted of preserveDefaultKeys) {
    const liveVal = getByPath(existing, dotted);
    if (liveVal !== undefined) setByPath(merged, dotted, liveVal);
  }
  return merged;
}

export function getByPath(obj, dotted) {
  const parts = dotted.split('.');
  let cursor = obj;
  for (const part of parts) {
    if (!cursor || typeof cursor !== 'object') return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

export function setByPath(obj, dotted, value) {
  const parts = dotted.split('.');
  let cursor = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!cursor[part] || typeof cursor[part] !== 'object' || Array.isArray(cursor[part])) {
      cursor[part] = {};
    }
    cursor = cursor[part];
  }
  cursor[parts[parts.length - 1]] = value;
}

export function deleteByPath(obj, dotted) {
  const parts = dotted.split('.');
  let cursor = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!cursor || typeof cursor !== 'object') return;
    cursor = cursor[parts[i]];
  }
  if (cursor && typeof cursor === 'object') delete cursor[parts[parts.length - 1]];
}

/** Map selected servers to the shape each JSON adapter expects. */
export function jsonMcpObject(adapter, servers) {
  const out = {};
  for (const { id, spec, disabled } of servers) {
    if (adapter === 'opencode-json') {
      out[id] = {
        type: 'local',
        command: [spec.command, ...spec.args],
        enabled: !disabled,
        ...(Object.keys(spec.env).length ? { environment: spec.env } : {})
      };
    } else if (adapter === 'omp-json') {
      out[id] = {
        command: spec.command,
        args: spec.args,
        ...(disabled ? { enabled: false } : {}),
        ...(Object.keys(spec.env).length ? { env: spec.env } : {})
      };
    } else {
      out[id] = {
        command: spec.command,
        args: spec.args,
        ...(disabled ? { disabled: true } : {}),
        ...(Object.keys(spec.env).length ? { env: spec.env } : {})
      };
    }
  }
  return out;
}

const tomlString = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const tomlArray = (values) => `[${values.map(tomlString).join(', ')}]`;

export function tomlMcpBlocks(servers) {
  const blocks = [];
  for (const { id, spec, disabled } of servers) {
    const lines = [`[mcp_servers.${id}]`, `command = ${tomlString(spec.command)}`, `args = ${tomlArray(spec.args)}`, `enabled = ${disabled ? 'false' : 'true'}`];
    if (Object.keys(spec.env).length) {
      lines.push(`[mcp_servers.${id}.env]`);
      for (const [key, value] of Object.entries(spec.env)) lines.push(`${key} = ${tomlString(value)}`);
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}

const yamlScalar = (value) => {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(String(value));
};

/**
 * Render MCP servers as items of a loader `- insert:` block. The loader only
 * creates a plugin for insert items; a top-level `- id: mcp-*` entry targets an
 * id that does not exist in the bundle, so the loader warns and skips it.
 */
export function yamlMcpBlocks(servers, indent = 4) {
  const pad = ' '.repeat(indent);
  const blocks = [];
  for (const { id, spec, disabled } of servers) {
    const lines = [
      `- id: mcp-${id}`,
      '  name: "@deepseek-ai/dsh-mcp-client"',
      ...(disabled ? ['  disabled: true'] : []),
      '  config:',
      `    serverName: ${id}`,
      '    transport: stdio',
      `    command: ${yamlScalar(spec.command)}`
    ];
    if (spec.args.length) {
      lines.push('    args:');
      for (const arg of spec.args) lines.push(`      - ${yamlScalar(arg)}`);
    } else {
      lines.push('    args: []');
    }
    const envKeys = Object.keys(spec.env);
    if (envKeys.length) {
      lines.push('    env:');
      for (const key of envKeys) lines.push(`      ${key}: ${yamlScalar(spec.env[key])}`);
    }
    blocks.push(lines.map((line) => (line ? pad + line : line)).join('\n'));
  }
  return blocks.join('\n');
}
export function yamlGooseExtensions(servers) {
  const blocks = [];
  for (const { id, spec, disabled } of servers) {
    const lines = [
      `  ${id}:`,
      `    name: ${yamlScalar(id)}`,
      '    type: stdio',
      `    cmd: ${yamlScalar(spec.command)}`
    ];
    if (spec.args && spec.args.length) {
      lines.push('    args:');
      for (const arg of spec.args) lines.push(`      - ${yamlScalar(arg)}`);
    } else {
      lines.push('    args: []');
    }
    const envKeys = Object.keys(spec.env || {});
    if (envKeys.length) {
      lines.push('    envs:');
      for (const key of envKeys) lines.push(`      ${key}: ${yamlScalar(spec.env[key])}`);
    } else {
      lines.push('    envs: {}');
    }
    lines.push('    timeout: 300');
    lines.push(`    enabled: ${disabled ? 'false' : 'true'}`);
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n');
}

export function mergeGooseConfig(existingText, servers, managedIds = new Set()) {
  if (existingText.includes('# <<GOOSE_EXTENSIONS>>')) {
    const extBlock = servers.length ? `extensions:\n${yamlGooseExtensions(servers)}` : 'extensions: {}';
    return existingText.replace('# <<GOOSE_EXTENSIONS>>', () => extBlock);
  }
  const extMatch = existingText.match(/^extensions:\s*(?:\{\})?\s*(?:#.*)?$/m);
  if (!extMatch) {
    const extBlock = servers.length ? `extensions:\n${yamlGooseExtensions(servers)}` : 'extensions: {}';
    return `${existingText.trimEnd()}\n\n${extBlock}\n`;
  }
  const extIndex = extMatch.index;
  const before = existingText.slice(0, extIndex);
  const afterExt = existingText.slice(extIndex + extMatch[0].length);
  const lines = afterExt.split(/\r?\n/);
  const extLines = [];
  const restLines = [];
  let inExt = true;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (inExt && i > 0 && /^[^\s#]/.test(line)) {
      inExt = false;
    }
    if (inExt) extLines.push(line);
    else restLines.push(line);
  }
  const preservedEntries = [];
  let currentId = null;
  let currentLines = [];
  for (const line of extLines) {
    const m = line.match(/^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/);
    if (m) {
      if (currentId && !managedIds.has(currentId)) {
        preservedEntries.push(currentLines.join('\n'));
      }
      currentId = m[1];
      currentLines = [line];
    } else if (currentId) {
      currentLines.push(line);
    }
  }
  if (currentId && !managedIds.has(currentId)) {
    preservedEntries.push(currentLines.join('\n'));
  }
  const newExtBlock = yamlGooseExtensions(servers);
  const allExtParts = [...preservedEntries];
  if (newExtBlock.trim()) allExtParts.push(newExtBlock);
  const finalExtText = allExtParts.length ? `extensions:\n${allExtParts.join('\n')}` : 'extensions: {}';
  const restText = restLines.length ? `\n${restLines.join('\n')}` : '';
  return `${before.trimEnd()}\n\n${finalExtText}${restText}\n`;
}

function yamlId(value) {
  if (!value) return null;
  const text = value.trim();
  if (text.startsWith('"')) {
    const match = text.match(/^("(?:[^"\\]|\\.)*")(?:\s+#.*)?$/);
    if (!match) throw new Error('Unsupported YAML id');
    return JSON.parse(match[1]);
  }
  if (text.startsWith("'")) {
    const match = text.match(/^'((?:[^']|'')*)'(?:\s+#.*)?$/);
    if (!match) throw new Error('Unsupported YAML id');
    return match[1].replace(/''/g, "'");
  }
  return text.replace(/\s+#.*$/, '').trim() || null;
}

/**
 * Split a dsh-style patch layer (a top-level YAML array) into entries.
 * Entries start at column 0 with "- "; every indented line belongs to the entry.
 */
export function splitYamlEntries(text) {
  const preamble = [];
  const entries = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^-(?: |$)/.test(line)) {
      if (current) entries.push(current);
      current = { lines: [line] };
    } else if (current) current.lines.push(line);
    else preamble.push(line);
  }
  if (current) entries.push(current);
  return {
    preamble,
    entries: entries.map((entry) => ({
      text: entry.lines.join('\n').replace(/\s+$/, ''),
      id: yamlId((entry.lines[0].match(/^- id:\s*(.*?)\s*$/) || [])[1])
    }))
  };
}

/**
 * Normalize a patch layer into plain entries plus the items of its `- insert:` block.
 * Insert items are diffed by their own id, so a template can own `memory-memorix`
 * without disturbing other inserted plugins.
 */
function parseLayer(text) {
  const { preamble, entries } = splitYamlEntries(text);
  const plain = [];
  const inserts = [];
  for (const entry of entries) {
    const lines = entry.text.split('\n');
    if (/^- insert:\s*$/.test(lines[0])) {
      let item = null;
      let itemIndent = null;
      for (const line of lines.slice(1)) {
        const dash = /^(\s*)-(?:\s|$)/.exec(line);
        if (dash) {
          const indent = dash[1].length;
          if (itemIndent === null) itemIndent = indent;
          // Deeper dashes are content of the current item (e.g. `args:` lists).
          if (indent > itemIndent) {
            if (item) item.lines.push(line);
            continue;
          }
          if (indent < itemIndent) throw new Error('Cannot safely merge nested YAML insert');
          const match = line.match(/^ {2,}- (?:id:\s*(.*?)\s*)?$/);
          if (!match) throw new Error('Cannot safely merge unsupported YAML insert item');
          if (item) inserts.push(item);
          item = { id: yamlId(match[1]), lines: [line] };
          continue;
        }
        if (item) item.lines.push(line);
        else if (line.trim()) throw new Error('Cannot safely merge YAML insert preamble');
      }
      if (item) inserts.push(item);
      continue;
    }
    plain.push(entry);
  }
  return { preamble, plain, inserts: inserts.map((item) => ({ id: item.id, text: item.lines.join('\n').replace(/\s+$/, '') })) };
}

function reindentInsertItem(text, targetIndent = 4) {
  const lines = text.split('\n');
  const m = /^(\s*)-/.exec(lines[0]);
  if (!m) return text;
  const currentIndent = m[1].length;
  const delta = targetIndent - currentIndent;
  if (delta === 0) return text;
  return lines.map((line) => {
    if (!line.trim()) return line;
    if (delta > 0) return ' '.repeat(delta) + line;
    return line.slice(Math.min(-delta, line.match(/^\s*/)[0].length));
  }).join('\n');
}

/**
 * Merge a managed patch layer into an existing one without dropping user entries.
 * Entries listed in `ownIds` are template-owned: the template value replaces them.
 * Every other template entry is only a default, so an existing entry wins.
 * Installer-managed MCP entries and insert items are dropped first so de-selected
 * plugins disappear. An insert item the installer does not manage keeps its live
 * value, so a duplicate id is never emitted twice. Entries the template does not
 * know about are preserved verbatim.
 */
export function mergeYamlLayer(existingText, templateText, { managedMcpIds = [], managedInsertIds = [], ownIds = [] } = {}) {
  // ponytail: Reject block scalars until a lossless YAML parser is used; a block
  // scalar's blank lines are indistinguishable from entry separators here.
  for (const text of [existingText, templateText]) {
    if (/^\s*(?:-\s+|[^#\n]+:\s*)[|>][-+\d]*\s*(?:#.*)?$/m.test(text)) throw new Error('Cannot safely merge YAML block scalar');
  }
  const existing = parseLayer(existingText);
  const template = parseLayer(templateText);
  const own = new Set(ownIds);
  const dropMcp = new Set(managedMcpIds.map((id) => `mcp-${id}`));
  // MCP entries are installer-managed, so a stale one must not block the regenerated entry.
  const existingIds = new Set(existing.plain.map((entry) => entry.id).filter((id) => id && !dropMcp.has(id)));
  // MCP entries live inside `- insert:` too, so a stale one is dropped the same way.
  const dropInserts = new Set([...managedInsertIds, ...dropMcp]);
  const existingInsertIds = new Set(existing.inserts.map((item) => item.id).filter((id) => id && !dropInserts.has(id)));

  const keptPlain = existing.plain
    .filter((entry) => !(entry.id && own.has(entry.id)))
    .filter((entry) => !(entry.id && dropMcp.has(entry.id)))
    .map((entry) => entry.text);
  // Insert items belong to the user unless the installer declares them managed,
  // so an unmanaged duplicate keeps the live item and never doubles the id.
  const keptInserts = existing.inserts
    .filter((item) => !(item.id && dropInserts.has(item.id)))
    .map((item) => item.text);

  const templatePlain = template.plain
    .filter((entry) => !(entry.id && existingIds.has(entry.id) && !own.has(entry.id)))
    .map((entry) => entry.text)
    .filter(Boolean);
  const templateInserts = template.inserts
    .filter((item) => !(item.id && existingInsertIds.has(item.id)))
    .map((item) => item.text)
    .filter(Boolean);
  const inserts = [...keptInserts, ...templateInserts];
  const targetIndent = (inserts[0] && /^(\s*)-/.exec(inserts[0])?.[1]?.length) || 4;
  const normalizedInserts = inserts.map((text) => reindentInsertItem(text, targetIndent));

  const body = [...keptPlain, ...templatePlain];
  if (normalizedInserts.length) body.push(`- insert:\n${normalizedInserts.join('\n')}`);
  const preambleLines = existing.preamble.join('\n').trim() ? existing.preamble : template.preamble;
  const merged = body.join('\n').replace(/^# <<MCP_SERVERS>>$/gm, '').replace(/\n{3,}/g, '\n\n');
  const text = [preambleLines.join('\n').trim(), merged.trim()].filter(Boolean).join('\n');
  return text ? `${text.replace(/\s+$/, '')}\n` : '';
}

export function composeInstruction(parts, optionalSections = []) {
  const chunks = [...parts];
  for (const section of optionalSections) if (section) chunks.push(section);
  return `${chunks.map((c) => c.replace(/\r\n/g, '\n').trim()).join('\n\n---\n\n')}\n`;
}

/** Read a template and apply __PLACEHOLDER__ values. */
export function renderTemplate(root, templateRel, vars, options = {}) {
  const file = path.join(root, 'templates', ...templateRel.split('/'));
  return substitutePlaceholders(readText(file), vars, options);
}

/** Register a hook into a JSON settings object (idempotent). */
export function registerJsonHook(settings, hook) {
  const upsertHandlerInGroup = (group, newHandler) => {
    const prevHooks = Array.isArray(group?.hooks) ? group.hooks : [];
    const nextHooks = [];
    let replaced = false;
    for (const h of prevHooks) {
      if (h && h.command === hook.command) {
        if (!replaced) {
          nextHooks.push(newHandler);
          replaced = true;
        }
      } else {
        nextHooks.push(h);
      }
    }
    if (!replaced) nextHooks.push(newHandler);
    return nextHooks;
  };

  if (hook.shape === 'antigravity') {
    // agy's Go unmarshaler parses every top-level key in hooks.json as a JSONHookSpec;
    // a numeric `version` field causes it to reject the entire file.
    if (typeof settings.version === 'number') delete settings.version;
    const name = hook.name || 'trash-guard';
    const entry = (settings[name] && typeof settings[name] === 'object' && !Array.isArray(settings[name]))
      ? settings[name]
      : { enabled: true };
    if (!('enabled' in entry)) entry.enabled = true;
    let list = Array.isArray(entry[hook.event]) ? [...entry[hook.event]] : [];
    if (hook.matcher == null) {
      // Flat lifecycle events (Stop, SessionStart, PreInvocation, PostInvocation) have no matcher wrapper.
      const handler = { type: 'command', command: hook.command, timeout: hook.timeout ?? 15 };
      const existingIndex = list.findIndex((h) => h && h.command === hook.command);
      if (existingIndex >= 0) list[existingIndex] = handler;
      else list.push(handler);
    } else {
      const matchers = Array.isArray(hook.matcher) ? hook.matcher : [hook.matcher];
      const matcherSet = new Set(matchers);
      const newHandler = { type: 'command', command: hook.command, timeout: hook.timeout ?? 15 };
      list = list.flatMap((x) => {
        if (!x || typeof x !== 'object' || matcherSet.has(x.matcher)) return [x];
        if (!Array.isArray(x.hooks)) return x.command === hook.command ? [] : [x];
        const remaining = x.hooks.filter((h) => !(h && h.command === hook.command));
        if (remaining.length === x.hooks.length) return [x];
        if (remaining.length === 0) return [];
        return [{ ...x, hooks: remaining }];
      });
      for (const matcher of matchers) {
        const existingIndex = list.findIndex((x) => x && x.matcher === matcher && Array.isArray(x.hooks) && x.hooks.some((h) => h && h.command === hook.command));
        if (existingIndex >= 0) {
          list[existingIndex] = { ...list[existingIndex], matcher, hooks: upsertHandlerInGroup(list[existingIndex], newHandler) };
        } else {
          list.push({ matcher, hooks: [newHandler] });
        }
      }
    }
    entry[hook.event] = list;
    settings[name] = entry;
    return settings;
  }
  settings.hooks = settings.hooks || {};
  let list = Array.isArray(settings.hooks[hook.event]) ? [...settings.hooks[hook.event]] : [];
  // Claude Code nests the handler list; other agents accept a flat entry.
  const shape = hook.shape === 'claude' ? 'claude' : 'flat';
  const commandsOf = (entry) => {
    if (!entry) return [];
    if (Array.isArray(entry.hooks)) return entry.hooks.map((h) => h && h.command).filter(Boolean);
    return entry.command ? [entry.command] : [];
  };
  if (hook.matcher == null) {
    const newHandler = { type: 'command', command: hook.command, timeout: hook.timeout ?? 15 };
    const entry = shape === 'claude'
      ? { hooks: [newHandler] }
      : { command: hook.command, timeout: hook.timeout ?? 15 };
    const existingIndex = list.findIndex((item) => item && item.matcher == null && commandsOf(item).includes(hook.command));
    if (existingIndex >= 0) {
      list[existingIndex] = (shape === 'claude' && Array.isArray(list[existingIndex].hooks))
        ? { ...list[existingIndex], hooks: upsertHandlerInGroup(list[existingIndex], newHandler) }
        : entry;
    } else {
      list.push(entry);
    }
    settings.hooks[hook.event] = list;
    return settings;
  }
  const matchers = Array.isArray(hook.matcher) ? hook.matcher : [hook.matcher];
  const matcherSet = new Set(matchers);
  const newHandler = { type: 'command', command: hook.command, timeout: hook.timeout ?? 15 };
  list = list.flatMap((item) => {
    if (!item || typeof item !== 'object' || matcherSet.has(item.matcher)) return [item];
    if (!Array.isArray(item.hooks)) return item.command === hook.command ? [] : [item];
    const remaining = item.hooks.filter((h) => !(h && h.command === hook.command));
    if (remaining.length === item.hooks.length) return [item];
    if (remaining.length === 0) return [];
    return [{ ...item, hooks: remaining }];
  });
  for (const matcher of matchers) {
    const entry = shape === 'claude'
      ? { matcher, hooks: [newHandler] }
      : { matcher, command: hook.command, timeout: hook.timeout ?? 15 };
    const existingIndex = list.findIndex((item) => item && item.matcher === matcher && commandsOf(item).includes(hook.command));
    if (existingIndex >= 0) {
      list[existingIndex] = (shape === 'claude' && Array.isArray(list[existingIndex].hooks))
        ? { ...list[existingIndex], matcher, hooks: upsertHandlerInGroup(list[existingIndex], newHandler) }
        : entry;
    } else {
      list.push(entry);
    }
  }
  settings.hooks[hook.event] = list;
  return settings;
}

/**
 * Rewrite bare `<name>` or `<name>.cmd` hook commands to an explicit shim path
 * so GUI/ACP hosts with a minimal PATH still resolve Windows .cmd shims.
 */
export function resolveBareHookCommands(obj, bareName, resolvedPath) {
  if (!obj || typeof obj !== 'object' || !resolvedPath) return false;
  const quoted = /\s/.test(resolvedPath) ? `"${resolvedPath}"` : resolvedPath;
  const escaped = bareName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escaped}(?:\\.(?:cmd|bat))?(?=\\s|$)`, 'i');
  let changed = false;
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (typeof node.command === 'string' && pattern.test(node.command)) {
      const next = node.command.replace(pattern, () => quoted);
      if (next !== node.command) {
        node.command = next;
        changed = true;
      }
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(obj);
  return changed;
}

export function stripTomlInlineComment(line) {
  let out = '';
  let quote = '';
  let escaped = false;
  for (const ch of String(line || '')) {
    if (quote) {
      out += ch;
      if (escaped) escaped = false;
      else if (quote === '"' && ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
    } else {
      if (ch === '#') break;
      if (ch === '"' || ch === "'") quote = ch;
      out += ch;
    }
  }
  return out;
}

/**
 * Canonical table key for a TOML header line, or null when this line-based parser
 * cannot safely reason about the header. Quoted segments are legal TOML and are how
 * Codex writes ids such as [mcp_servers."9remote"], so they are unquoted before
 * comparison. An escape or an empty segment is refused rather than guessed.
 */
export function tomlHeaderSegments(headerText) {
  const m = String(headerText).trim().match(/^\[([^\]]*)\]$/);
  if (!m || !m[1].trim()) return null;
  // Split on unquoted dots only: quoted ids such as 'C:\\Users\\me\\.codex\\x.json:stop'
  // contain dots that belong to the key, not to the table path.
  const segs = [];
  let current = '';
  let quote = null;
  let escaped = false;
  for (const ch of m[1]) {
    if (quote) {
      current += ch;
      if (escaped) escaped = false;
      else if (quote === '"' && ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === '.') { segs.push(current); current = ''; continue; }
    current += ch;
  }
  if (quote) return null;
  segs.push(current);

  const parts = [];
  for (const raw of segs) {
    const seg = raw.trim();
    if (/^[A-Za-z0-9_-]+$/.test(seg)) { parts.push(seg); continue; }
    const basic = seg.match(/^"(.*)"$/);
    const literal = seg.match(/^'(.*)'$/);
    if (basic) {
      let out = '';
      for (let i = 0; i < basic[1].length; i += 1) {
        const ch = basic[1][i];
        if (ch !== '\\') { out += ch; continue; }
        const next = basic[1][i + 1];
        if (next === '\\' || next === '"') { out += next; i += 1; continue; }
        return null;
      }
      if (!out) return null;
      parts.push(out);
    } else if (literal) {
      if (!literal[1]) return null;
      parts.push(literal[1]);
    } else return null;
  }
  return parts;
}

export function tomlHeaderKey(headerText) {
  const segs = tomlHeaderSegments(headerText);
  return segs ? segs.join('.') : null;
}



/**
 * Merge a managed TOML config into a live one without losing user content.
 *
 * Ownership rules, in order of precedence:
 * 1. A table is installer-owned when the template declares it or `ownedHeaders`
 *    names it. Inside an owned table the template sets the shape, but a live
 *    value survives whenever the template still carries an empty placeholder.
 * 2. Any other table (user MCP servers, providers, hooks, projects) is copied
 *    verbatim.
 * 3. A top-level scalar already present in the live file keeps its live value;
 *    the template only fills keys the live file is missing. Re-running the
 *    installer therefore never rewrites a working configuration.
 */
export function mergeToml(existingText, templateText, { ownedHeaders = [], preserveTableKeys = [] } = {}) {
  // ponytail: Reject TOML outside this line-based parser's subset; use a lossless parser to expand it.
  for (const text of [existingText, templateText]) {
    const seen = new Set();
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('[')) {
        // Quoted segments are legal TOML and are how Codex writes ids such as
        // [mcp_servers."9remote"], so headers are compared by canonical segments.
        const segs = tomlHeaderSegments(stripTomlInlineComment(trimmed).trim());
        const key = segs ? JSON.stringify(segs) : null;
        if (!key || seen.has(key)) throw new Error('Cannot safely merge unsupported TOML table');
        seen.add(key);
      } else if (!/^(?:[A-Za-z_][\w-]*|"(?:[^"\\]|\\.)*"|'[^']*')\s*=/.test(trimmed) || /(?:"""|''')/.test(trimmed)) {
        throw new Error('Cannot safely merge unsupported TOML value');
      }
    }
  }
  // ponytail: Multiline arrays require a TOML parser; reject them rather than lose data.
  for (const text of [existingText, templateText]) {
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*[^#=]+\s*=\s*(\[.*)$/);
      if (!match) continue;
      let depth = 0;
      let quote = null;
      let escaped = false;
      for (const char of match[1]) {
        if (quote) {
          if (escaped) escaped = false;
          else if (quote === '"' && char === '\\') escaped = true;
          else if (char === quote) quote = null;
        } else if (char === '#' ) break;
        else if (char === '"' || char === "'") quote = char;
        else if (char === '[') depth += 1;
        else if (char === ']') depth -= 1;
      }
      if (depth !== 0 || quote) throw new Error('Cannot safely merge multiline TOML array');
    }
  }
  const headerOf = (line) => {
    const clean = stripTomlInlineComment(line).trim();
    return /^\[[^\]]+\]$/.test(clean) ? clean : null;
  };
  const split = (text) => {
    const top = [];
    const blocks = new Map();
    const segments = new Map();
    let current = null;
    for (const line of text.split(/\r?\n/)) {
      const header = headerOf(line);
      if (header) {
        const segs = tomlHeaderSegments(header);
        const id = segs ? JSON.stringify(segs) : null;
        if (!id) throw new Error('Cannot safely merge unsupported TOML table');
        current = id;
        blocks.set(id, [line]);
        segments.set(id, segs);
        continue;
      }
      if (current) blocks.get(current).push(line);
      else top.push(line);
    }
    return { top, blocks, segments };
  };
  const scalarOf = (line) => {
    const m = line.match(/^\s*([A-Za-z_][\w-]*)\s*=\s*(.*?)\s*$/);
    return m ? { key: m[1], value: m[2] } : null;
  };
  const isEmpty = (value) => {
    const clean = stripTomlInlineComment(value).trim();
    return clean === '""' || clean === "''" || clean === '';
  };

  const live = split(existingText);
  const tpl = split(templateText);
  // ownedHeaders accepts both spellings, so they are canonicalised the same way as live headers.
  const owned = new Set([...tpl.blocks.keys()]);
  const ownedMcpIds = new Set();
  for (const segs of tpl.segments.values()) {
    if (segs.length === 2 && segs[0] === 'mcp_servers') ownedMcpIds.add(segs[1]);
  }
  for (const header of ownedHeaders) {
    const segs = tomlHeaderSegments(header);
    if (!segs) continue;
    owned.add(JSON.stringify(segs));
    if (segs.length === 2 && segs[0] === 'mcp_servers') ownedMcpIds.add(segs[1]);
  }
  const isOwnedTable = (id, segs) => owned.has(id) || Boolean(segs && segs.length >= 2 && segs[0] === 'mcp_servers' && ownedMcpIds.has(segs[1]));
  const strip9RemoteMarkers = ownedMcpIds.has('9remote') && !tpl.blocks.has(JSON.stringify(['mcp_servers', '9remote']));
  const filterRetiredMarkers = (lines) => (
    strip9RemoteMarkers ? lines.filter((l) => !/^\s*#\s*\/?9Remote MCP\b/i.test(l)) : lines
  );
  const liveTopKeys = new Set();
  for (const line of live.top) {
    const s = scalarOf(line);
    if (s) liveTopKeys.add(s.key);
  }

  const top = [...filterRetiredMarkers(live.top).filter((line) => line.trim() !== '')];
  for (const line of tpl.top) {
    const s = scalarOf(line);
    if (!s || liveTopKeys.has(s.key)) continue;
    top.push(line);
  }

  const preserveSet = new Set(preserveTableKeys);

  const mergeBlock = (liveLines, tplLines, tableKey) => {
    const liveByKey = new Map();
    for (const line of liveLines) {
      const s = scalarOf(line);
      if (s) liveByKey.set(s.key, line);
    }
    const out = [tplLines[0]];
    const seen = new Set();
    for (const line of tplLines.slice(1)) {
      const s = scalarOf(line);
      if (!s) {
        if (line.trim() !== '') out.push(line);
        continue;
      }
      seen.add(s.key);
      const liveLine = liveByKey.get(s.key);
      const liveScalar = liveLine ? scalarOf(liveLine) : null;
      const liveNonEmpty = Boolean(liveScalar && !isEmpty(liveScalar.value));
      const shouldPreserve = liveNonEmpty && (isEmpty(s.value) || preserveSet.has(`${tableKey}.${s.key}`));
      out.push(shouldPreserve ? liveLine : line);
    }
    for (const [key, line] of liveByKey) if (!seen.has(key)) out.push(line);
    return out.join('\n');
  };

  const parts = [top.join('\n').replace(/\s+$/, '')];
  for (const [id, lines] of live.blocks) {
    const segs = live.segments.get(id);
    if (isOwnedTable(id, segs) && tpl.blocks.has(id)) parts.push(mergeBlock(lines, tpl.blocks.get(id), (segs || []).join('.')));
    else if (!isOwnedTable(id, segs)) parts.push(filterRetiredMarkers(lines).join('\n'));
  }
  for (const [id, lines] of tpl.blocks) {
    if (!live.blocks.has(id)) parts.push(lines.join('\n'));
  }
  return `${parts.map((p) => p.replace(/\s+$/, '')).filter(Boolean).join('\n\n')}\n`;
}

/** Register a plugin path into a JSON config array (idempotent). */
export function registerJsonArray(config, dottedKey, value) {
  const parts = dottedKey.split('.');
  let cursor = config;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cursor[parts[i]] = cursor[parts[i]] || {};
    cursor = cursor[parts[i]];
  }
  const key = parts[parts.length - 1];
  const list = Array.isArray(cursor[key]) ? cursor[key] : [];
  if (!list.includes(value)) list.push(value);
  cursor[key] = list;
  return config;
}

export function writeJson(file, obj, dryRun) {
  const content = `${JSON.stringify(obj, null, 2)}\n`;
  if (dryRun) return content;
  ensureDir(path.dirname(file));
  writeFileAtomic(file, content);
  return content;
}

export function writeText(file, content, dryRun) {
  if (dryRun) return content;
  ensureDir(path.dirname(file));
  writeFileAtomic(file, content);
  return content;
}

export function readJsonIfExists(file, { fallbackOnInvalid = false } = {}) {
  if (!exists(file)) return null;
  const text = readText(file).trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    if (fallbackOnInvalid) return null;
    throw err;
  }
}

export function fileHasMarker(file, marker) {
  return exists(file) && readText(file).includes(marker);
}

function parseYamlHeaderKey(line, indentSpaces) {
  const re = new RegExp(`^ {${indentSpaces}}(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+)):\\s*(?:#.*)?$`);
  const m = line.match(re);
  return m ? (m[1] || m[2] || m[3]) : null;
}

function parseOmpProvidersSection(yamlText) {
  const lines = String(yamlText || '').replace(/\r\n/g, '\n').split('\n');
  const providersIdx = lines.findIndex((line) => /^providers:\s*(?:#.*)?$/.test(line));
  if (providersIdx === -1) return null;

  let endIdx = lines.length;
  for (let i = providersIdx + 1; i < lines.length; i += 1) {
    if (/^[^\s#]/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }

  const providers = [];
  let cur = null;
  for (let i = providersIdx + 1; i < endIdx; i += 1) {
    const line = lines[i];
    if (/^ {2}[^\s#]/.test(line)) {
      const name = parseYamlHeaderKey(line, 2);
      if (!name) return null;
      if (cur) providers.push(cur);
      cur = { name, lines: [line] };
    } else if (cur) {
      cur.lines.push(line);
    } else if (!/^\s*(?:#.*)?$/.test(line)) {
      return null;
    }
  }
  if (cur) providers.push(cur);
  if (providers.length === 0) return null;

  return {
    before: lines.slice(0, providersIdx + 1),
    providers,
    after: lines.slice(endIdx)
  };
}

function splitOmpProviderModels(providerLines) {
  const firstChildLine = providerLines.slice(1).find((line) => !/^\s*(?:#.*)?$/.test(line));
  if (firstChildLine && (/^\t/.test(firstChildLine) || !/^ {4}[^\s]/.test(firstChildLine))) {
    return { beforeModels: providerLines, models: [], afterModels: [], hasModels: false, hasEmptyFlowModels: false, itemIndent: null, unparsed: true };
  }
  const modelsIdx = providerLines.findIndex((line) => /^ {4}(?:"models"|'models'|models):(.*)$/.test(line));
  if (modelsIdx === -1) {
    return { beforeModels: providerLines, models: [], afterModels: [], hasModels: false, hasEmptyFlowModels: false, itemIndent: null, unparsed: false };
  }
  const modelsHeaderRest = stripYamlInlineComment(providerLines[modelsIdx].replace(/^ {4}(?:"models"|'models'|models):/, ''));
  const hasEmptyFlowModels = modelsHeaderRest === '[]';
  if (modelsHeaderRest !== '' && !hasEmptyFlowModels) {
    return { beforeModels: providerLines, models: [], afterModels: [], hasModels: true, hasEmptyFlowModels: false, itemIndent: null, unparsed: true };
  }

  let endModelsIdx = providerLines.length;
  for (let i = modelsIdx + 1; i < providerLines.length; i += 1) {
    if (/^ {0,4}(?!-(?:\s|$))[^\s#]/.test(providerLines[i])) {
      endModelsIdx = i;
      break;
    }
  }
  const models = [];
  let cur = null;
  let itemIndent = null;
  let unparsed = false;

  const unquoteMatchedScalar = (raw) => {
    const cleaned = stripYamlInlineComment(raw);
    if ((cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2)
      || (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2)) {
      return cleaned.slice(1, -1);
    }
    return cleaned;
  };

  const extractInlineDashId = (line) => {
    const m = line.match(/^ +-\s+id:\s*(.*)$/);
    return m ? unquoteMatchedScalar(m[1]) : null;
  };

  const extractPropId = (line, propIndent) => {
    const re = new RegExp(`^ {${propIndent}}id:\\s*(.*)$`);
    const m = line.match(re);
    return m ? unquoteMatchedScalar(m[1]) : null;
  };

  for (let i = modelsIdx + 1; i < endModelsIdx; i += 1) {
    const line = providerLines[i];
    if (/^\s*(?:#.*)?$/.test(line)) {
      if (cur) cur.lines.push(line);
      continue;
    }
    const dashMatch = line.match(/^( +)-(?:\s+|$)/);
    if (dashMatch && (itemIndent === null || dashMatch[1].length === itemIndent)) {
      if (itemIndent === null) itemIndent = dashMatch[1].length;
      if (cur) models.push(cur);
      const inlineKey = /^ +-\s+[A-Za-z0-9_.-]+:/.test(line);
      cur = {
        id: extractInlineDashId(line),
        propIndent: inlineKey ? itemIndent + 2 : null,
        lines: [line]
      };
      continue;
    }
    if (!cur) {
      unparsed = true;
      break;
    }
    if (cur.propIndent === null) {
      const lead = (line.match(/^ */) || [''])[0].length;
      cur.propIndent = lead;
    }
    if (!cur.id) cur.id = extractPropId(line, cur.propIndent);
    cur.lines.push(line);
  }
  if (cur) models.push(cur);
  if (models.some((m) => !m.id)) unparsed = true;

  return {
    beforeModels: providerLines.slice(0, modelsIdx + 1),
    models,
    afterModels: providerLines.slice(endModelsIdx),
    hasModels: true,
    hasEmptyFlowModels,
    itemIndent,
    unparsed
  };
}

function shiftModelLines(lines, delta) {
  if (!delta) return lines;
  return lines.map((line) => {
    if (!line.trim()) return line;
    if (delta > 0) return `${' '.repeat(delta)}${line}`;
    const leading = (line.match(/^ */) || [''])[0].length;
    return line.slice(Math.min(-delta, leading));
  });
}

function stripYamlInlineComment(raw) {
  const s = String(raw || '').trim();
  let quote = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(s[i - 1]))) {
      return s.slice(0, i).trim();
    }
  }
  return s;
}

function isEmptyOrPlaceholderYamlScalar(value) {
  const cleaned = stripYamlInlineComment(value);
  if (!cleaned || cleaned === '""' || cleaned === "''" || cleaned === '~' || /^null$/i.test(cleaned)) {
    return true;
  }
  return /^['"]?__[A-Z0-9_]+__['"]?$/.test(cleaned);
}

function extractProviderScalar(lines, key) {
  const re = new RegExp(`^ {4}(?:"${key}"|'${key}'|${key}):\\s*(.*?)\\s*$`);
  for (const line of lines) {
    const m = line.match(re);
    if (m) return m[1];
  }
  return '';
}

function replaceProviderScalar(lines, key, value) {
  const re = new RegExp(`^( {4}(?:"${key}"|'${key}'|${key}):)\\s*.*$`);
  return lines.map((line) => (re.test(line) ? line.replace(re, (_, prefix) => `${prefix} ${value}`) : line));
}

function extractExtraProviderBlocks(liveLines, tplLines) {
  const keyRe = /^ {4}(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+)):/;
  const tplKeys = new Set();
  for (const line of tplLines) {
    const m = line.match(keyRe);
    if (m) tplKeys.add(m[1] || m[2] || m[3]);
  }
  const extraLines = [];
  let curKey = null;
  let curLines = [];
  const flush = () => {
    if (curKey && curKey !== 'models' && !tplKeys.has(curKey)) {
      extraLines.push(...curLines);
    }
    curKey = null;
    curLines = [];
  };
  for (const line of liveLines.slice(1)) {
    const m = line.match(keyRe);
    if (m) {
      flush();
      curKey = m[1] || m[2] || m[3];
      curLines = [line];
    } else if (curKey) {
      curLines.push(line);
    }
  }
  flush();
  return extraLines;
}

/**
 * Merge live OMP `models.yml` with a freshly rendered template so `--overwrite-all`
 * preserves `baseUrl`, `apiKey`, extra provider-level blocks absent from the template
 * (e.g. `headers`, `authHeader`), custom providers, and older user-added models.
 */
export function mergeOmpModelsYaml(existingText, templateText, { preserveBaseUrl = true, preserveApiKey = true } = {}) {
  const existing = parseOmpProvidersSection(existingText);
  const template = parseOmpProvidersSection(templateText);
  if (!existing || !template) return existingText || templateText;

  const existingMap = new Map(existing.providers.map((p) => [p.name, p]));
  const templateNames = new Set(template.providers.map((p) => p.name));
  const mergedProviders = [];

  for (const tplProv of template.providers) {
    const liveProv = existingMap.get(tplProv.name);
    if (!liveProv) {
      mergedProviders.push(...tplProv.lines);
      continue;
    }

    const liveParts = splitOmpProviderModels(liveProv.lines);
    if (liveParts.unparsed) {
      log.warn(`Khong the parse tron ven muc models cua provider '${tplProv.name}' trong models.yml -> giu nguyen cau hinh live.`);
      mergedProviders.push(...liveProv.lines);
      continue;
    }

    let tplLines = [...tplProv.lines];
    if (preserveBaseUrl) {
      const liveBase = extractProviderScalar(liveProv.lines, 'baseUrl');
      if (!isEmptyOrPlaceholderYamlScalar(liveBase)) tplLines = replaceProviderScalar(tplLines, 'baseUrl', liveBase);
    }
    if (preserveApiKey) {
      const liveKey = extractProviderScalar(liveProv.lines, 'apiKey');
      if (!isEmptyOrPlaceholderYamlScalar(liveKey)) tplLines = replaceProviderScalar(tplLines, 'apiKey', liveKey);
    }

    const tplParts = splitOmpProviderModels(tplLines);
    if (tplParts.unparsed) {
      log.warn(`Khong the parse tron ven template models cua provider '${tplProv.name}' -> giu nguyen cau hinh live.`);
      mergedProviders.push(...liveProv.lines);
      continue;
    }
    const tplIds = new Set(tplParts.models.map((m) => m.id));
    const indentDelta = (tplParts.itemIndent != null && liveParts.itemIndent != null)
      ? (tplParts.itemIndent - liveParts.itemIndent)
      : 0;
    const extraLiveModels = liveParts.models
      .filter((m) => !tplIds.has(m.id))
      .map((m) => ({ ...m, lines: shiftModelLines(m.lines, indentDelta) }));
    const combinedModels = [...tplParts.models, ...extraLiveModels].flatMap((m) => m.lines);

    const beforeModels = [...tplParts.beforeModels];
    if (combinedModels.length > 0) {
      if (!tplParts.hasModels) {
        beforeModels.push('    models:');
      } else if (tplParts.hasEmptyFlowModels) {
        beforeModels[beforeModels.length - 1] = '    models:';
      }
    }

    const extraBlocks = extractExtraProviderBlocks(liveProv.lines, tplLines);
    mergedProviders.push(...beforeModels, ...combinedModels, ...tplParts.afterModels, ...extraBlocks);
  }

  for (const liveProv of existing.providers) {
    if (!templateNames.has(liveProv.name)) {
      mergedProviders.push(...liveProv.lines);
    }
  }

  const outLines = [...existing.before, ...mergedProviders, ...existing.after];
  return `${outLines.join('\n').replace(/\n+$/, '')}\n`;
}

function splitTopLevelYamlBlocks(yamlText) {
  const lines = String(yamlText || '').replace(/\r\n/g, '\n').split('\n');
  const preamble = [];
  const blocks = [];
  let cur = null;
  for (const line of lines) {
    if (/^[^\s#]/.test(line)) {
      const m = line.match(/^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+)):/);
      if (!m) return { preamble: [], blocks: [], invalid: true };
      const key = m[1] || m[2] || m[3];
      if (cur) blocks.push(cur);
      cur = { key, lines: [line] };
    } else if (cur) {
      cur.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  if (cur) blocks.push(cur);
  return { preamble, blocks, invalid: false };
}

function extractFlatChildScalars(lines, parentKey, minParentIndent, maxParentIndent) {
  const headerRe = new RegExp(`^( {${minParentIndent},${maxParentIndent}})(?:"${parentKey}"|'${parentKey}'|${parentKey}):(.*)$`);
  let idx = -1;
  let parentIndent = 0;
  let headerRest = '';
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(headerRe);
    if (m) {
      idx = i;
      parentIndent = m[1].length;
      headerRest = stripYamlInlineComment(m[2]);
      break;
    }
  }
  if (idx === -1) return null;

  const stopRe = new RegExp(`^ {0,${parentIndent}}[^\\s#]`);
  let endIdx = lines.length;
  for (let i = idx + 1; i < lines.length; i += 1) {
    if (stopRe.test(lines[i])) {
      endIdx = i;
      break;
    }
  }

  if (headerRest !== '' && headerRest !== '{}') {
    return { idx, endIdx, parentIndent, hasEmptyFlow: false, entries: new Map(), unparsed: true };
  }
  const hasEmptyFlow = headerRest === '{}';

  const entries = new Map();
  let childIndent = null;
  let unparsed = false;

  for (let i = idx + 1; i < endIdx; i += 1) {
    const line = lines[i];
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const lead = (line.match(/^ */) || [''])[0].length;
    if (childIndent === null) childIndent = lead;
    if (lead !== childIndent) {
      unparsed = true;
      break;
    }
    const m = line.match(/^ *(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+)):(.*)$/);
    if (!m) {
      unparsed = true;
      break;
    }
    const key = m[1] || m[2] || m[3];
    const rawVal = m[4].trim();
    const cleaned = stripYamlInlineComment(rawVal);
    if (cleaned.startsWith('{') || cleaned.startsWith('[') || /^[|>][-+\d]*$/.test(cleaned)) {
      unparsed = true;
      break;
    }
    entries.set(key, rawVal);
  }
  return { idx, endIdx, parentIndent, hasEmptyFlow, entries, unparsed };
}

function mergeFlatChildScalars(tplLines, liveLines, parentKey, minParentIndent, maxParentIndent, tplChildIndent) {
  const live = extractFlatChildScalars(liveLines, parentKey, minParentIndent, maxParentIndent);
  const tpl = extractFlatChildScalars(tplLines, parentKey, minParentIndent, maxParentIndent);
  if (!live || !tpl || tpl.unparsed) return tplLines;

  if (live.unparsed) {
    log.warn(`Khong the parse tron ven muc '${parentKey}' trong config.yml -> giu nguyen cau hinh live.`);
    const shifted = shiftModelLines(liveLines.slice(live.idx, live.endIdx), tpl.parentIndent - live.parentIndent);
    return [
      ...tplLines.slice(0, tpl.idx),
      ...shifted,
      ...tplLines.slice(tpl.endIdx)
    ];
  }
  if (live.entries.size === 0) return tplLines;

  const tplKeys = new Set(tpl.entries.keys());
  const childRe = new RegExp(`^( {${tplChildIndent}}(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+)):)\\s*.*$`);
  const updated = tplLines.map((line, idx) => {
    if (idx <= tpl.idx || idx >= tpl.endIdx) return line;
    const m = line.match(childRe);
    if (!m) return line;
    const key = m[2] || m[3] || m[4];
    const liveVal = live.entries.get(key);
    return (liveVal !== undefined && !isEmptyOrPlaceholderYamlScalar(liveVal)) ? `${m[1]} ${liveVal}` : line;
  });

  const extraLines = [];
  for (const [key, val] of live.entries.entries()) {
    if (!tplKeys.has(key) && !isEmptyOrPlaceholderYamlScalar(val)) {
      const formattedKey = /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
      extraLines.push(`${' '.repeat(tplChildIndent)}${formattedKey}: ${val}`);
    }
  }
  if (extraLines.length === 0) return updated;
  if (tpl.hasEmptyFlow) {
    updated[tpl.idx] = `${' '.repeat(tpl.parentIndent)}${parentKey}:`;
  }
  let insertAt = tpl.endIdx;
  while (insertAt > tpl.idx + 1 && updated[insertAt - 1].trim() === '') insertAt -= 1;
  return [...updated.slice(0, insertAt), ...extraLines, ...updated.slice(insertAt)];
}

function canonicalYamlListValue(raw) {
  let value = stripYamlInlineComment(raw).trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  }
  return value.trim();
}

function extractYamlListItems(lines) {
  const items = [];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const m = line.match(/^\s*-\s+(.*)$/);
    if (!m) continue;
    const raw = stripYamlInlineComment(m[1]).trim();
    if (raw) items.push({ value: canonicalYamlListValue(raw), raw });
  }
  return items;
}

function yamlBlockHeaderValue(line) {
  const m = String(line || '').trimStart().match(/^(?:"[^"]+"|'[^']+'|[A-Za-z0-9_.-]+):(.*)$/);
  return m ? stripYamlInlineComment(m[1]).trim() : null;
}

function mergeTopLevelYamlList(tplLines, liveLines) {
  const liveHeader = yamlBlockHeaderValue(liveLines[0]);
  if (liveHeader === null || liveHeader !== '') {
    log.warn('Khong the parse tron ven muc extensions trong config.yml -> giu nguyen cau hinh live.');
    return liveLines;
  }
  const hasNonListBody = liveLines.slice(1).some((line) => {
    const trimmed = line.trim();
    return trimmed && !trimmed.startsWith('#') && !trimmed.startsWith('-');
  });
  if (hasNonListBody) {
    log.warn('Khong the parse tron ven muc extensions trong config.yml -> giu nguyen cau hinh live.');
    return liveLines;
  }
  const tplItems = extractYamlListItems(tplLines);
  const liveItems = extractYamlListItems(liveLines);
  const seen = new Set(tplItems.map((item) => item.value));
  const extras = liveItems.filter((item) => !seen.has(item.value));
  if (extras.length === 0) return tplLines;
  let insertAt = tplLines.length;
  while (insertAt > 1 && tplLines[insertAt - 1].trim() === '') insertAt -= 1;
  return [...tplLines.slice(0, insertAt), ...extras.map((item) => `  - ${item.raw}`), ...tplLines.slice(insertAt)];
}

function yamlIndent(line) {
  return (line.match(/^ */) || [''])[0].length;
}

function parseMappingChildren(lines, headerIndent) {
  let childIndent = null;
  const entries = [];
  const prefixLines = [];
  let current = null;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*(?:#.*)?$/.test(line)) {
      if (current) current.lines.push(line);
      else prefixLines.push(line);
      continue;
    }
    const indent = yamlIndent(line);
    if (indent <= headerIndent) break;
    if (childIndent === null) childIndent = indent;
    if (indent === childIndent) {
      const m = line.match(/^(\s*)(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+)):(.*)$/);
      if (m) {
        current = { key: m[2] || m[3] || m[4], indent, lines: [line] };
        entries.push(current);
        continue;
      }
    }
    if (current) current.lines.push(line);
    else prefixLines.push(line);
  }
  return { childIndent, entries, prefixLines };
}

function trimTrailingBlankLines(lines) {
  let end = lines.length;
  while (end > 1 && lines[end - 1].trim() === '') end -= 1;
  return lines.slice(0, end);
}

function hasMappingChildren(entry) {
  const parsed = parseMappingChildren(entry.lines, entry.indent);
  return parsed.childIndent !== null && parsed.entries.length > 0;
}

function reindentLines(lines, delta) {
  if (!delta) return lines;
  return lines.map((line) => {
    if (!line.trim()) return line;
    if (delta > 0) return `${' '.repeat(delta)}${line}`;
    return line.slice(Math.min(-delta, yamlIndent(line)));
  });
}

function mergeYamlMappingBlock(tplLines, liveLines, blockKey = 'providers') {
  const liveHeader = yamlBlockHeaderValue(liveLines[0]);
  if (liveHeader === null || (liveHeader !== '' && liveHeader !== '{}')) {
    log.warn(`Khong the parse tron ven muc ${blockKey} trong config.yml -> giu nguyen cau hinh live.`);
    return liveLines;
  }
  // Template prefix comments document template defaults; once the block exists in live,
  // live comments win so a stale "auto-review off" note never lands above `enabled: true`.

  const tplParsed = parseMappingChildren(tplLines, yamlIndent(tplLines[0]));
  const liveParsed = parseMappingChildren(liveLines, yamlIndent(liveLines[0]));
  if (tplParsed.childIndent === null && liveParsed.childIndent === null) return tplLines;
  if (liveParsed.childIndent === null) {
    if (tplParsed.childIndent === null) return tplLines;
    return [...tplLines.slice(0, 1), ...liveParsed.prefixLines, ...tplLines.slice(1)];
  }
  if (tplParsed.childIndent === null) return liveLines;
  const tplEntries = tplParsed.entries.map((entry) => ({ ...entry, lines: trimTrailingBlankLines(entry.lines) }));
  const liveEntries = liveParsed.entries.map((entry) => ({ ...entry, lines: trimTrailingBlankLines(entry.lines) }));
  const liveMap = new Map(liveEntries.map((entry) => [entry.key, entry]));
  const tplKeys = new Set(tplEntries.map((entry) => entry.key));
  const tplPrefix = tplParsed.prefixLines.filter((l) => !l.trim().startsWith('#'));
  const out = [tplLines[0], ...tplPrefix, ...liveParsed.prefixLines];
  for (const tplEntry of tplEntries) {
    const liveEntry = liveMap.get(tplEntry.key);
    if (liveEntry) {
      if (hasMappingChildren(tplEntry) && hasMappingChildren(liveEntry)) {
        out.push(...mergeYamlMappingBlock(tplEntry.lines, liveEntry.lines, tplEntry.key));
      } else {
        out.push(...reindentLines(liveEntry.lines, tplParsed.childIndent - liveEntry.indent));
      }
    } else {
      out.push(...tplEntry.lines);
    }
  }
  for (const liveEntry of liveEntries) {
    if (tplKeys.has(liveEntry.key)) continue;
    out.push(...reindentLines(liveEntry.lines, tplParsed.childIndent - liveEntry.indent));
  }
  return out;
}

// Template-owned blocks/scalars: always refreshed from the template. Every other
// key is live-wins (template only supplies keys the live file lacks), so user
// consent (`dev.autoqaConsent`), `computer.*`, `theme`, `task.*` siblings and
// custom keys survive every sync.
const TEMPLATE_OWNED_BLOCKS = new Set(['statusLine']);
const TEMPLATE_OWNED_SCALARS = new Set(['setupVersion']);
// The Windows Git Bash default the installer emits; only this stale value is dropped
// when the template no longer renders `shellPath` (Unix). A user-chosen shell survives.
const STALE_WINDOWS_SHELL_PATH = 'shellPath: C:\\Program Files\\Git\\bin\\bash.exe';

/** A top-level block with no children: `key: value` on a single line (comments ignored). */
function isScalarBlock(lines) {
  const body = trimTrailingBlankLines([...lines]).filter((l) => l.trim() && !l.trim().startsWith('#'));
  if (body.length !== 1) return false;
  return !/:\s*(?:#.*)?$/.test(body[0]);
}

function scalarBlockValue(line) {
  const m = String(line).match(/^(?:"[^"]*"|'[^']*'|[A-Za-z0-9_.-]+):(.*)$/);
  return m ? m[1] : '';
}

/**
 * Merge live OMP `config.yml` with a freshly rendered template: template-owned
 * keys (`setupVersion`, `statusLine`) are refreshed, `extensions` is unioned,
 * `modelRoles` is scalar-merged, and every other block/scalar is live-wins.
 */
export function mergeOmpConfigYaml(existingText, templateText) {
  const existing = splitTopLevelYamlBlocks(existingText);
  const template = splitTopLevelYamlBlocks(templateText);
  if (existing.invalid || template.invalid || existing.blocks.length === 0 || template.blocks.length === 0) {
    return existingText || templateText;
  }

  const liveMap = new Map(existing.blocks.map((b) => [b.key, b]));
  const tplKeys = new Set(template.blocks.map((b) => b.key));
  const mergedBlocks = [];

  for (const tplBlock of template.blocks) {
    const liveBlock = liveMap.get(tplBlock.key);
    if (!liveBlock) {
      mergedBlocks.push(...tplBlock.lines);
      continue;
    }
    let lines = [...tplBlock.lines];
    if (TEMPLATE_OWNED_BLOCKS.has(tplBlock.key) || TEMPLATE_OWNED_SCALARS.has(tplBlock.key)) {
      lines = [...tplBlock.lines];
    } else if (tplBlock.key === 'modelRoles') {
      lines = mergeFlatChildScalars(lines, liveBlock.lines, 'modelRoles', 0, 0, 2);
    } else if (tplBlock.key === 'extensions') {
      lines = mergeTopLevelYamlList(lines, liveBlock.lines);
    } else if (isScalarBlock(liveBlock.lines) && isScalarBlock(tplBlock.lines)) {
      lines = isEmptyOrPlaceholderYamlScalar(scalarBlockValue(liveBlock.lines[0])) ? [...tplBlock.lines] : [...liveBlock.lines];
    } else {
      lines = mergeYamlMappingBlock(lines, liveBlock.lines, tplBlock.key);
    }
    // An empty placeholder line (e.g. __OMP_MEMORIX_GATE_EXT__ when Memorix is off) renders
    // as a blank line; trailing blanks would otherwise accumulate between blocks.
    mergedBlocks.push(...trimTrailingBlankLines(lines));
  }

  for (const liveBlock of existing.blocks) {
    if (tplKeys.has(liveBlock.key)) continue;
    if (TEMPLATE_OWNED_SCALARS.has(liveBlock.key)) continue;
    if (liveBlock.key === 'shellPath') {
      // Trailing comments belong to the next block (splitTopLevelYamlBlocks keeps them here);
      // drop only the stale value line, keep any user-chosen shell path.
      const idx = liveBlock.lines.findIndex((l) => l.trim() && !l.trim().startsWith('#'));
      if (idx !== -1 && liveBlock.lines[idx].trim().replace(/\s+/g, ' ') === STALE_WINDOWS_SHELL_PATH) {
        // Comments trailing the dropped line belong to the next block; when the template
        // already carries the same lines (preamble or inside a block), drop them here.
        const tplCommentSet = new Set(
          [...template.preamble, ...template.blocks.flatMap((b) => b.lines)]
            .map((l) => l.trim())
            .filter((l) => l.startsWith('#'))
        );
        mergedBlocks.push(...liveBlock.lines.filter((line, i) => {
          if (i === idx) return false;
          const t = line.trim();
          if (t.startsWith('#') && tplCommentSet.has(t)) return false;
          return true;
        }));
        continue;
      }
    }
    // Invalid OMP value (warned every start); the template retired it. Drop only
    // this known-bad form so a user-provided snapcompact block still survives.
    if (liveBlock.key === 'snapcompact' && /^\s*systemPrompt:\s*["']?agents-md,rules-md["']?\s*$/m.test(liveBlock.lines.join('\n'))) continue;
    mergedBlocks.push(...liveBlock.lines);
  }

  const preamble = existing.preamble.some((l) => l.trim()) ? existing.preamble : template.preamble;
  return `${[...preamble, ...mergedBlocks].join('\n').replace(/\n+$/, '')}\n`;
}
