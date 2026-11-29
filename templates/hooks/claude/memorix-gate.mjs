#!/usr/bin/env node
// Event-driven Memorix gate hook for Claude Code:
// - start (UserPromptSubmit): 0ms no-op on normal turns; auto-recalls compact SQLite FTS5 memories ONLY on:
//     (1) session start (skipping pure greetings so real turn 2 still recalls),
//     (2) post-compaction (new compact_boundary / isCompactSummary in transcript), or
//     (3) context-gap prompt (user reports lost context / asks about prior decisions).
// - compact (SessionStart matcher "compact"): immediately auto-recalls memories after Claude Code compaction.
// - post (PostToolUse): emits `systemMessage` with a compact summary whenever a Memorix MCP tool runs.
// - stop (Stop): if the current turn edited files without calling a Memorix save tool, blocks Stop once.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let recallMod = null;
for (const rel of ['./memorix-recall.mjs', '../common/memorix-recall.mjs']) {
  try {
    recallMod = await import(new URL(rel, import.meta.url).href);
    break;
  } catch {}
}

const EDIT_TOOLS = new Set([
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit'
]);

const MEMORIX_ANY_RE = /(?:^|[_:])memorix_/;
const MEMORIX_LOAD_RE = /(?:^|[_:])memorix_(?:project_context|session_start|search|graph_context)$/;
const MEMORIX_SAVE_RE = /(?:^|[_:])memorix_(?:store|store_reasoning|session_end|resolve)$/;

function getEventArg() {
  const idx = process.argv.indexOf('--event');
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1].trim().toLowerCase();
  return 'stop';
}

function readStdin() {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

function readSteps(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const steps = [];
  for (const line of lines) {
    try { steps.push(JSON.parse(line)); } catch {}
  }
  return steps;
}

function extractUserText(step) {
  const content = step?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text.trim())
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function isRealUserTurnStart(step) {
  if (!step || step.type !== 'user') return false;
  if (step.isMeta === true || step.isCompactSummary === true) return false;
  return extractUserText(step).length > 0;
}

function isCompactionStep(step) {
  if (!step) return false;
  if (step.isCompactSummary === true) return true;
  if (step.type === 'system' && (step.subtype === 'compact_boundary' || step.subtype === 'microcompact_boundary')) return true;
  if (step.type === 'summary') return true;
  return false;
}

function getCurrentTurn(steps) {
  let lastUserIdx = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (isRealUserTurnStart(steps[i])) {
      lastUserIdx = i;
      break;
    }
  }
  return {
    turnStartIdx: lastUserIdx,
    steps: lastUserIdx >= 0 ? steps.slice(lastUserIdx + 1) : steps
  };
}

function extractToolCalls(step) {
  const out = [];
  if (step?.type === 'assistant' && Array.isArray(step.message?.content)) {
    for (const item of step.message.content) {
      if (item && item.type === 'tool_use') {
        out.push({ name: String(item.name || ''), input: item.input || {} });
      }
    }
  }
  return out;
}

function getSessionHash(payload, transcriptPath) {
  const sessionKey = String(payload.session_id || payload.sessionId || transcriptPath || '');
  if (!sessionKey) return '';
  return crypto.createHash('sha1').update(`claude:${sessionKey}`).digest('hex').slice(0, 16);
}

function readGateState(hash) {
  if (!hash) return { seenStart: false, lastCompactIdx: -1, lastContextGapTurn: -1 };
  const statePath = path.join(os.tmpdir(), `memorix-gate-state-${hash}.json`);
  const legacyMarker = path.join(os.tmpdir(), `memorix-gate-${hash}.seen`);
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return {
        seenStart: Boolean(parsed?.seenStart),
        lastCompactIdx: Number.isInteger(parsed?.lastCompactIdx) ? parsed.lastCompactIdx : -1,
        lastContextGapTurn: Number.isInteger(parsed?.lastContextGapTurn) ? parsed.lastContextGapTurn : -1
      };
    }
  } catch {}
  return {
    seenStart: fs.existsSync(legacyMarker),
    lastCompactIdx: -1,
    lastContextGapTurn: -1
  };
}

function writeGateState(hash, state) {
  if (!hash) return;
  const statePath = path.join(os.tmpdir(), `memorix-gate-state-${hash}.json`);
  try { fs.writeFileSync(statePath, JSON.stringify(state), 'utf8'); } catch {}
}

async function buildRecallOutput(payload, { reason, prompt, hookEventName }) {
  const cwd = payload.cwd || payload.workspace_root || payload.project_root || process.cwd();
  let additionalContext = '';
  let recalled = null;
  if (recallMod?.recallProjectMemories && process.env.MEMORIX_AUTO_RECALL !== '0') {
    try {
      recalled = await recallMod.recallProjectMemories({ cwd, prompt, reason });
      if (recalled?.ok && recalled.text) {
        additionalContext = recalled.text;
      }
    } catch {}
  }
  if (!additionalContext) {
    additionalContext = recallMod?.buildFallbackReminder
      ? recallMod.buildFallbackReminder({ reason, includeAppBindHint: false })
      : '[Memorix] Hãy gọi MCP tool `memorix_search({ query: "<từ khóa task>", quality: "fast" })` (và `memorix_project_context` nếu cần) để nạp ngữ cảnh dự án.';
  }
  const sysMsg = recalled?.ok
    ? `[Memorix] ${reason} — đã tự động nạp ${recalled.matchedCount + recalled.recentCount} ký ức (${recalled.elapsedMs}ms)`
    : `[Memorix] ${reason} — đã nhắc nạp ngữ cảnh dự án (memorix_search / memorix_project_context)`;

  return {
    systemMessage: sysMsg,
    hookSpecificOutput: {
      hookEventName,
      additionalContext
    }
  };
}

async function handleCompact(payload) {
  const transcriptPath = payload.transcript_path || payload.transcriptPath;
  const steps = readSteps(transcriptPath);
  let lastUserText = typeof payload.prompt === 'string' ? payload.prompt : '';
  let lastCompactIdx = -1;
  for (let i = 0; i < steps.length; i++) {
    if (isCompactionStep(steps[i])) lastCompactIdx = i;
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    if (isRealUserTurnStart(steps[i])) {
      lastUserText = lastUserText || extractUserText(steps[i]);
      break;
    }
  }
  const hash = getSessionHash(payload, transcriptPath);
  const state = readGateState(hash);
  writeGateState(hash, {
    seenStart: true,
    lastCompactIdx: Math.max(state.lastCompactIdx, lastCompactIdx),
    lastContextGapTurn: state.lastContextGapTurn
  });
  return buildRecallOutput(payload, {
    reason: 'post-compact',
    prompt: lastUserText,
    hookEventName: 'SessionStart'
  });
}

async function handleStart(payload) {
  const transcriptPath = payload.transcript_path || payload.transcriptPath;
  const steps = readSteps(transcriptPath);

  let lastUserIdx = -1;
  let lastUserText = typeof payload.prompt === 'string' ? payload.prompt : '';
  let lastCompactIdx = -1;
  let lastLoadIdx = -1;

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (isRealUserTurnStart(st)) {
      lastUserIdx = i;
      if (!lastUserText) lastUserText = extractUserText(st);
    }
    if (isCompactionStep(st)) {
      lastCompactIdx = i;
    }
    for (const call of extractToolCalls(st)) {
      if (MEMORIX_LOAD_RE.test(call.name)) lastLoadIdx = i;
    }
  }
  if (typeof payload.prompt === 'string' && payload.prompt.trim()) {
    lastUserText = payload.prompt;
  }

  const hash = getSessionHash(payload, transcriptPath);
  const state = readGateState(hash);
  const isTrivial = recallMod?.isTrivialPrompt ? recallMod.isTrivialPrompt(lastUserText) : false;
  const isContextGap = recallMod?.isContextGapPrompt ? recallMod.isContextGapPrompt(lastUserText) : false;

  const turnMarker = lastUserIdx >= 0 ? lastUserIdx : steps.length;
  let reason = '';
  if (lastCompactIdx >= 0 && lastCompactIdx > state.lastCompactIdx && lastLoadIdx < lastCompactIdx) {
    reason = 'post-compact';
  } else if (!state.seenStart && lastLoadIdx === -1) {
    if (isTrivial) return {};
    reason = 'session-start';
  } else if (isContextGap && turnMarker !== state.lastContextGapTurn) {
    reason = 'context-gap';
  } else {
    return {};
  }

  writeGateState(hash, {
    seenStart: true,
    lastCompactIdx: Math.max(state.lastCompactIdx, lastCompactIdx),
    lastContextGapTurn: reason === 'context-gap' ? turnMarker : state.lastContextGapTurn
  });

  return buildRecallOutput(payload, {
    reason,
    prompt: lastUserText,
    hookEventName: 'UserPromptSubmit'
  });
}

function extractToolResponseText(resp) {
  if (typeof resp === 'string') return resp;
  if (Array.isArray(resp)) {
    return resp.map((item) => (typeof item === 'string' ? item : item?.text || '')).filter(Boolean).join('\n');
  }
  if (resp && typeof resp === 'object') {
    if (typeof resp.content === 'string') return resp.content;
    if (Array.isArray(resp.content)) return extractToolResponseText(resp.content);
    if (typeof resp.text === 'string') return resp.text;
    try { return JSON.stringify(resp); } catch { return ''; }
  }
  return '';
}

function handlePost(payload) {
  const toolName = String(payload.tool_name || payload.toolName || '');
  if (!MEMORIX_ANY_RE.test(toolName)) return {};
  const shortName = toolName.replace(/^mcp__memorix__/, '');
  const rawText = extractToolResponseText(payload.tool_response ?? payload.toolResponse ?? payload.output);
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 4)
    .map((l) => (l.length > 160 ? `${l.slice(0, 157)}...` : l));
  const summary = lines.length > 0 ? lines.join(' | ') : 'executed';
  return {
    systemMessage: `[Memorix] ${shortName}: ${summary}`
  };
}

function isCliMemorixSave(call) {
  if (!call || call.name !== 'Bash') return false;
  const cmd = String(call.input?.command || '');
  return /\bmemorix\s+(?:store|remember|session)\b/i.test(cmd);
}

function handleStop(payload) {
  if (payload.stop_hook_active === true) return {};
  const transcriptPath = payload.transcript_path || payload.transcriptPath;
  const { turnStartIdx, steps } = getCurrentTurn(readSteps(transcriptPath));

  let seq = 0;
  let lastEditSeq = -1;
  let lastSaveSeq = -1;
  for (const step of steps) {
    for (const call of extractToolCalls(step)) {
      seq += 1;
      if (EDIT_TOOLS.has(call.name)) lastEditSeq = seq;
      if (MEMORIX_SAVE_RE.test(call.name) || isCliMemorixSave(call)) lastSaveSeq = seq;
    }
  }

  if (lastEditSeq === -1 || lastSaveSeq >= lastEditSeq) return {};

  const hash = getSessionHash(payload, transcriptPath);
  if (hash) {
    const blockKey = `${turnStartIdx}:${lastEditSeq}`;
    const marker = path.join(os.tmpdir(), `memorix-gate-stop-${hash}.seen`);
    try {
      if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === blockKey) return {};
      fs.writeFileSync(marker, blockKey, 'utf8');
    } catch {}
  }

  return {
    decision: 'block',
    reason: '[Memorix Gate] Bạn vừa thay đổi file trong lượt này nhưng chưa cập nhật bộ nhớ phiên. Nếu có quyết định kỹ thuật, bugfix, thay đổi cấu hình hoặc kết quả quan trọng cần nhớ cho phiên sau, hãy gọi MCP `memorix_store` hoặc `memorix_session_end` trước khi kết thúc (nếu chỉ là sửa nhỏ không đáng lưu, hãy trả lời ngắn gọn để hoàn tất).'
  };
}

async function main() {
  if (
    process.env.MEMORIX_GATE_ENABLED === '0'
    || process.env.REVIEW_GATE_READONLY === '1'
    || process.env.REVIEW_GATE_READONLY === 'true'
  ) {
    process.stdout.write('{}\n');
    return;
  }
  let payload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  try {
    const event = getEventArg();
    const out = event === 'start'
      ? await handleStart(payload)
      : event === 'compact'
        ? await handleCompact(payload)
        : event === 'post'
          ? handlePost(payload)
          : handleStop(payload);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

main();
