#!/usr/bin/env node
// Event-driven Memorix gate hook for OpenAI Codex CLI:
// - start (UserPromptSubmit): 0ms no-op on normal turns; auto-recalls compact SQLite FTS5 memories ONLY on:
//     (1) session start (skipping pure greetings so real turn 2 still recalls),
//     (2) post-compaction (new compacted / context_compacted step in transcript), or
//     (3) context-gap prompt (user reports lost context / asks about prior decisions).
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
  'apply_patch',
  'write_file',
  'edit_file',
  'create_file',
  'replace_file_content'
]);

const MEMORIX_ANY_RE = /(?:^|[_:])memorix_/;
const MEMORIX_LOAD_RE = /(?:^|[_:])memorix_(?:project_context|session_start|search|graph_context)$/;
const MEMORIX_SAVE_RE = /(?:^|[_:])memorix_(?:store|store_reasoning|session_end|resolve)$/;
const SYNTHETIC_USER_PREFIX_RE = /^(?:<SYSTEM_MESSAGE>|<system-reminder>|Stop hook blocked termination:|\[Review Gate\]|\[Memorix Gate\]|\[Memorix(?:\s+Recall)?\b|# Resuming from a compaction\b)/i;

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
  if (!step) return '';
  if (typeof step.content === 'string') return step.content.trim();
  if (step.type === 'event_msg' && step.payload?.type === 'user_message') {
    return String(step.payload.message || step.payload.text || '').trim();
  }
  if (step.type === 'response_item' && step.payload?.type === 'message' && step.payload?.role === 'user') {
    const content = step.payload.content;
    if (typeof content === 'string') return content.trim();
    if (Array.isArray(content)) {
      return content.map((c) => (typeof c === 'string' ? c : c?.text || '')).filter(Boolean).join('\n').trim();
    }
  }
  return '';
}

function isRealUserTurnStart(step) {
  if (!step) return false;
  if (step.isMeta === true || step.payload?.isMeta === true) return false;
  const isCandidate = step.source === 'USER_EXPLICIT'
    || (step.type === 'event_msg' && step.payload?.type === 'user_message')
    || (step.type === 'response_item' && step.payload?.type === 'message' && step.payload?.role === 'user');
  if (!isCandidate) return false;
  const text = extractUserText(step);
  if (text && SYNTHETIC_USER_PREFIX_RE.test(text)) return false;
  return true;
}

function isCompactionStep(step) {
  if (!step) return false;
  if (step.type === 'compacted') return true;
  if (step.type === 'event_msg' && (step.payload?.type === 'context_compacted' || step.payload?.type === 'compacted')) return true;
  if (step.type === 'response_item' && step.payload?.type === 'compacted') return true;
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
  if (Array.isArray(step?.tool_calls)) {
    for (const c of step.tool_calls) {
      out.push({ name: String(c?.name || c?.toolName || ''), raw: c?.args ?? c?.arguments ?? c?.input ?? '' });
    }
  }
  if (step?.type === 'response_item' && (step.payload?.type === 'function_call' || step.payload?.type === 'custom_tool_call')) {
    out.push({ name: String(step.payload.name || ''), raw: step.payload.arguments ?? step.payload.input ?? '' });
  }
  if (step?.type === 'function_call' || step?.type === 'custom_tool_call') {
    out.push({ name: String(step.name || ''), raw: step.arguments ?? step.input ?? '' });
  }
  return out;
}

function getSessionHash(payload, transcriptPath) {
  const sessionKey = String(
    payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || transcriptPath || ''
  );
  if (!sessionKey) return '';
  return crypto.createHash('sha1').update(`codex:${sessionKey}`).digest('hex').slice(0, 16);
}

function readGateState(hash) {
  if (!hash) return { seenStart: false, lastCompactIdx: -1, lastContextGapKey: '' };
  const statePath = path.join(os.tmpdir(), `memorix-gate-state-${hash}.json`);
  const legacyMarker = path.join(os.tmpdir(), `memorix-gate-${hash}.seen`);
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return {
        seenStart: Boolean(parsed?.seenStart),
        lastCompactIdx: Number.isInteger(parsed?.lastCompactIdx) ? parsed.lastCompactIdx : -1,
        lastContextGapKey: typeof parsed?.lastContextGapKey === 'string' ? parsed.lastContextGapKey : ''
      };
    }
  } catch {}
  return {
    seenStart: fs.existsSync(legacyMarker),
    lastCompactIdx: -1,
    lastContextGapKey: ''
  };
}

function writeGateState(hash, state) {
  if (!hash) return;
  const statePath = path.join(os.tmpdir(), `memorix-gate-state-${hash}.json`);
  try { fs.writeFileSync(statePath, JSON.stringify(state), 'utf8'); } catch {}
}

async function handleStart(payload) {
  const transcriptPath = payload.transcript_path || payload.transcriptPath;
  const steps = readSteps(transcriptPath);

  let lastUserIdx = -1;
  let transcriptLastUserText = '';
  let lastCompactIdx = -1;
  let lastLoadIdx = -1;

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (isRealUserTurnStart(st)) {
      lastUserIdx = i;
      transcriptLastUserText = extractUserText(st);
    }
    if (isCompactionStep(st)) {
      lastCompactIdx = i;
    }
    for (const call of extractToolCalls(st)) {
      if (MEMORIX_LOAD_RE.test(call.name)) lastLoadIdx = i;
    }
  }

  const payloadPrompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
  const isSynthetic = (text) => Boolean(
    text && (SYNTHETIC_USER_PREFIX_RE.test(text) || (recallMod?.isSyntheticPrompt && recallMod.isSyntheticPrompt(text)))
  );
  if (isSynthetic(payloadPrompt)) return {};
  const lastUserText = payloadPrompt || transcriptLastUserText;
  if (isSynthetic(lastUserText)) return {};

  const hash = getSessionHash(payload, transcriptPath);
  const state = readGateState(hash);
  const isTrivial = recallMod?.isTrivialPrompt ? recallMod.isTrivialPrompt(lastUserText) : false;
  const isContextGap = recallMod?.isContextGapPrompt ? recallMod.isContextGapPrompt(lastUserText) : false;

  const gapKey = payloadPrompt
    ? `p:${steps.length}:${crypto.createHash('sha1').update(payloadPrompt).digest('hex').slice(0, 12)}`
    : lastUserIdx >= 0
      ? `u:${lastUserIdx}`
      : '';

  let reason = '';
  if (lastCompactIdx >= 0 && lastCompactIdx > state.lastCompactIdx && lastLoadIdx < lastCompactIdx) {
    reason = 'post-compact';
  } else if (!state.seenStart && lastLoadIdx === -1) {
    if (isTrivial) return {};
    reason = 'session-start';
  } else if (isContextGap && gapKey && gapKey !== state.lastContextGapKey) {
    reason = 'context-gap';
  } else {
    if (!isContextGap && state.lastContextGapKey) {
      writeGateState(hash, { ...state, lastContextGapKey: '' });
    }
    return {};
  }

  writeGateState(hash, {
    seenStart: true,
    lastCompactIdx: Math.max(state.lastCompactIdx, lastCompactIdx),
    lastContextGapKey: isContextGap ? gapKey : ''
  });

  const cwd = payload.cwd || payload.workspace_root || payload.project_root || process.cwd();
  let additionalContext = '';
  let recalled = null;
  if (recallMod?.recallProjectMemories && process.env.MEMORIX_AUTO_RECALL !== '0') {
    try {
      recalled = await recallMod.recallProjectMemories({ cwd, prompt: lastUserText, reason });
      if (recalled?.ok && recalled.text) {
        additionalContext = recalled.text;
      }
    } catch {}
  }
  if (!additionalContext) {
    additionalContext = recallMod?.buildFallbackReminder
      ? recallMod.buildFallbackReminder({ reason, includeAppBindHint: false })
      : '[Memorix] Đầu session mới: hãy gọi MCP tool `memorix_search({ query: "<từ khóa task>" })` (hybrid semantic + FTS5; hoặc thêm `quality: "fast"` nếu chỉ cần tra từ khóa nhanh) để nạp ngữ cảnh dự án.';
  }

  const count = recalled?.totalCount ?? ((recalled?.matchedCount || 0) + (recalled?.recentCount || 0) + (recalled?.profileCount || 0));
  const sysMsg = recalled?.ok
    ? `[Memorix] ${reason} — đã tự động nạp ${count} ký ức (${recalled.elapsedMs}ms)`
    : `[Memorix] ${reason} — đã nhắc nạp ngữ cảnh dự án (memorix_search / memorix_project_context)`;

  return {
    systemMessage: sysMsg,
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext
    }
  };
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
  const toolName = String(payload.tool_name || payload.toolName || payload.name || '');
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
  if (!call || !/^(?:shell|exec_command|bash|run_command)$/i.test(call.name)) return false;
  const raw = typeof call.raw === 'string' ? call.raw : JSON.stringify(call.raw || '');
  return /\bmemorix\s+(?:store|remember|session)\b/i.test(raw);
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
      : event === 'post'
        ? handlePost(payload)
        : handleStop(payload);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

main();
