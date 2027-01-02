#!/usr/bin/env node
// Event-driven Memorix gate hook for OpenAI Codex CLI:
// - start (UserPromptSubmit): 0ms no-op on normal turns; auto-recalls compact SQLite FTS5 memories ONLY on:
//     (1) session start (skipping pure greetings so real turn 2 still recalls),
//     (2) post-compaction (new compacted / context_compacted step in transcript), or
//     (3) context-gap prompt (user reports lost context / asks about prior decisions).
// - pre-compact (/compact or checkpoint): persists bounded session checkpoint before compaction discards context.
// - compact (SessionStart matcher "compact"): immediately auto-recalls memories + checkpoint after compaction.
// - post (PostToolUse): emits `systemMessage` with a compact summary whenever a Memorix MCP tool runs,
//   and debounces in-flight edit checkpoints so auto-compact mid-turn never drops active work.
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
const MEMORIX_REF_RE = /(?:^|[_:])memorix_(?:store|store_reasoning|session_start|session_end)$/i;
const SYNTHETIC_USER_PREFIX_RE = /^(?:<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|<system-reminder>|<command-name>|<local-command-[^>]*>|<task-notification>|<(?:environment_context|user_instructions|permissions instructions|collaboration_mode|INSTRUCTIONS)\b|# AGENTS\.md instructions for\b|The following system message was injected by a [^\n]*hook:|[A-Za-z0-9_.:-]+\s+hook\s+additional\s+context:|Stop hook blocked termination:|\[CHECK-IN REQUIRED\]|\[Review Gate\]|\[Memorix Gate\]|\[Memorix(?:\s+Recall)?\b|# Resuming from a compaction\b)/i;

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
  if (!text) return false;
  if (SYNTHETIC_USER_PREFIX_RE.test(text)) return false;
  if (recallMod?.isSyntheticPrompt && recallMod.isSyntheticPrompt(text)) return false;
  return true;
}

const INJECTED_RECALL_MARKER_RE = /^(?:(?:<SYSTEM_MESSAGE>|<system-reminder>)\s*)*(?:(?:The following system message was injected by a [^\n]*hook:|[A-Za-z0-9_.:-]+\s+hook\s+additional\s+context:)\s*)?\[Memorix Recall\s*[—-]\s*(?:session-start|post-compact|context-gap)\b/i;
const WRAPPED_INJECTED_RECALL_MARKER_RE = /^(?:(?:<SYSTEM_MESSAGE>|<system-reminder>)\s*)+(?:(?:The following system message was injected by a [^\n]*hook:|[A-Za-z0-9_.:-]+\s+hook\s+additional\s+context:)\s*)?\[Memorix Recall\s*[—-]\s*(?:session-start|post-compact|context-gap)\b|^(?:The following system message was injected by a [^\n]*hook:|[A-Za-z0-9_.:-]+\s+hook\s+additional\s+context:)\s*\[Memorix Recall\s*[—-]\s*(?:session-start|post-compact|context-gap)\b/i;

function matchesInjectedRecallPayload(raw, re) {
  if (typeof raw === 'string') return re.test(raw.trimStart());
  if (Array.isArray(raw)) {
    return raw.some((p) => {
      if (p && typeof p === 'object' && (p.type === 'tool_result' || p.type === 'tool_use')) return false;
      const txt = typeof p === 'string' ? p : String(p?.text || p?.content || '');
      return re.test(txt.trimStart());
    });
  }
  return false;
}

function isInjectedMemorixRecallStep(step) {
  if (!step) return false;
  const pType = String(step.payload?.type || '');
  const pRole = String(step.payload?.role || step.role || step.message?.role || '');
  if (
    step.type === 'assistant'
    || pRole === 'assistant'
    || step.type === 'reasoning'
    || step.type === 'function_call'
    || step.type === 'custom_tool_call'
    || step.type === 'function_call_output'
    || step.type === 'custom_tool_call_output'
    || pType === 'agent_message'
    || pType === 'agent_reasoning'
    || pType === 'reasoning'
    || pType === 'function_call'
    || pType === 'custom_tool_call'
    || pType === 'function_call_output'
    || pType === 'custom_tool_call_output'
  ) {
    return false;
  }
  const isMeta = step.isMeta === true || step.payload?.isMeta === true;
  const isUserStep = !isMeta && (
    step.source === 'USER_EXPLICIT'
    || step.type === 'user'
    || pRole === 'user'
    || (step.type === 'event_msg' && pType === 'user_message')
  );
  const re = isUserStep ? WRAPPED_INJECTED_RECALL_MARKER_RE : INJECTED_RECALL_MARKER_RE;
  const candidates = [
    step.content,
    step.payload?.content,
    step.payload?.message,
    step.payload?.text,
    step.payload?.additionalContext,
    step.additionalContext,
    step.message?.content
  ];
  return candidates.some((c) => matchesInjectedRecallPayload(c, re));
}

function isCompactionStep(step) {
  if (!step) return false;
  if (step.type === 'compacted') return true;
  if (step.type === 'event_msg' && (step.payload?.type === 'context_compacted' || step.payload?.type === 'compacted')) return true;
  if (step.type === 'response_item' && step.payload?.type === 'compacted') return true;
  return false;
}

function isAdjacentCompactionPair(prev, curr) {
  if (!prev || !curr) return false;
  const isEventCompact = (s) => s.type === 'event_msg' && (s.payload?.type === 'context_compacted' || s.payload?.type === 'compacted');
  const isPayloadCompact = (s) => s.type === 'compacted' || (s.type === 'response_item' && s.payload?.type === 'compacted');
  return (isEventCompact(prev) && isPayloadCompact(curr)) || (isPayloadCompact(prev) && isEventCompact(curr));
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
      out.push({ id: String(c?.call_id || c?.id || ''), name: String(c?.name || c?.toolName || ''), raw: c?.args ?? c?.arguments ?? c?.input ?? '' });
    }
  }
  if (step?.type === 'response_item' && (step.payload?.type === 'function_call' || step.payload?.type === 'custom_tool_call')) {
    out.push({ id: String(step.payload.call_id || step.payload.id || ''), name: String(step.payload.name || ''), raw: step.payload.arguments ?? step.payload.input ?? '' });
  }
  if (step?.type === 'function_call' || step?.type === 'custom_tool_call') {
    out.push({ id: String(step.call_id || step.id || ''), name: String(step.name || ''), raw: step.arguments ?? step.input ?? '' });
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

const CHECKPOINT_DEBOUNCE_MS = 45_000;

function getStepCompactSignature(step, idx) {
  if (!step) return '';
  if (recallMod?.getCompactionFingerprint) return recallMod.getCompactionFingerprint(step, idx);
  return `${step.timestamp ?? idx}:${step.type ?? ''}:${step.payload?.type ?? ''}`;
}

function extractFilesFromObject(obj, out) {
  if (!obj || typeof obj !== 'object') return;
  for (const k of ['file_path', 'filePath', 'path', 'TargetFile', 'Path', 'file']) {
    if (typeof obj[k] === 'string' && obj[k].trim()) out.push(obj[k].trim());
  }
  for (const listKey of ['edits', 'files']) {
    if (Array.isArray(obj[listKey])) {
      for (const item of obj[listKey]) {
        if (typeof item === 'string' && item.trim()) out.push(item.trim());
        else extractFilesFromObject(item, out);
      }
    }
  }
  for (const patchKey of ['patch', 'patchText', 'input']) {
    if (typeof obj[patchKey] === 'string') {
      for (const m of obj[patchKey].matchAll(/^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move to):\s+(.+)$/gm)) {
        if (m[1] && m[1].trim()) out.push(m[1].trim());
      }
    }
  }
}

function extractEditedFilesFromRaw(call) {
  const out = [];
  if (!call) return out;
  const raw = call.raw;
  if (raw && typeof raw === 'object') {
    extractFilesFromObject(raw, out);
    return [...new Set(out)];
  }
  const s = typeof raw === 'string' ? raw : '';
  for (const m of s.matchAll(/^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move to):\s+(.+)$/gm)) {
    if (m[1] && m[1].trim()) out.push(m[1].trim());
  }
  if (s.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(s);
      extractFilesFromObject(parsed, out);
    } catch {}
  }
  return [...new Set(out)];
}

function extractShellCommandFromRaw(raw) {
  if (!raw) return '';
  if (typeof raw === 'object') {
    const val = raw.command ?? raw.cmd;
    if (Array.isArray(val)) return val.map(String).join(' ').trim();
    return String(val || '').trim();
  }
  const s = String(raw).trim();
  if (!s) return '';
  if (s.startsWith('{')) {
    try {
      const parsed = JSON.parse(s);
      const val = parsed?.command ?? parsed?.cmd;
      if (Array.isArray(val)) return val.map(String).join(' ').trim();
      if (typeof val === 'string' && val.trim()) return val.trim();
    } catch {}
  }
  return s;
}

function extractAssistantText(step) {
  if (!step) return '';
  if (step.type === 'event_msg' && step.payload?.type === 'agent_message') {
    return String(step.payload.message || step.payload.text || '').trim();
  }
  if (step.type === 'response_item' && step.payload?.type === 'message' && step.payload?.role === 'assistant') {
    const c = step.payload.content;
    if (typeof c === 'string') return c.trim();
    if (Array.isArray(c)) {
      return c.map((x) => (typeof x === 'string' ? x : x?.text || '')).filter(Boolean).join(' ').trim();
    }
  }
  return '';
}

function extractLastAssistantBefore(steps, beforeIdx) {
  for (let i = Math.min(beforeIdx - 1, steps.length - 1); i >= 0; i--) {
    const msg = extractAssistantText(steps[i]);
    if (msg && msg.length >= 20) return msg;
  }
  return '';
}

function rawCallToObject(raw) {
  if (raw && typeof raw === 'object') return raw;
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return {};
  if (s.startsWith('{')) {
    try { return JSON.parse(s); } catch {}
  }
  return { patchText: s, input: s };
}

function collectTurnToolCalls(steps) {
  const calls = [];
  const byId = new Map();
  let seq = 0;
  for (const step of steps) {
    for (const call of extractToolCalls(step)) {
      seq += 1;
      const rec = { seq, name: call.name, input: rawCallToObject(call.raw), resultText: '', isError: false };
      calls.push(rec);
      if (call.id) byId.set(call.id, rec);
    }
    const out = extractToolOutputItem(step);
    if (out && out.callId && byId.has(out.callId)) {
      const rec = byId.get(out.callId);
      rec.resultText = extractToolResponseText(out.output);
      rec.isError = rec.isError || /(?:^|\n)\s*(?:Exit code|exit status|Command failed):[^\n]*\b[1-9]\d*\b/i.test(rec.resultText);
    }
  }
  return calls;
}

async function computePromptAnchor(payload, steps, lastUserIdx, lastUserText) {
  if (!recallMod?.captureRealPrompt) return '';
  try {
    const cwd = payload.cwd || payload.workspace_root || payload.project_root || process.cwd();
    const sessionId = String(payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || '');
    // The current prompt is not in the transcript yet; the pending plan is the last assistant message anywhere.
    const assistantText = extractLastAssistantBefore(steps, steps.length);
    const cap = recallMod.captureRealPrompt({ cwd, sessionId, agent: 'codex', prompt: lastUserText, assistantText });
    if (!cap) return '';
    let bg = '';
    if (recallMod.recallBackgroundForPrompt) {
      try {
        bg = await recallMod.recallBackgroundForPrompt({ cwd, sessionId, prompt: lastUserText, agent: 'codex', commit: false });
      } catch {}
    }
    return [cap.anchor, bg].filter(Boolean).join('\n');
  } catch {
    return '';
  }
}

function extractSessionStartedAt(steps, transcriptPath) {
  for (const st of steps) {
    if (!st) continue;
    const rawTs = st.timestamp || st.created_at;
    if (typeof rawTs === 'string' && rawTs.trim()) {
      const ms = Date.parse(rawTs);
      if (Number.isFinite(ms)) return new Date(ms).toISOString();
    }
  }
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    try {
      const st = fs.statSync(transcriptPath);
      const ms = Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
      if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
    } catch {}
  }
  return '';
}

function extractToolOutputItem(step) {
  if (!step || typeof step !== 'object') return null;
  if (step.type === 'response_item' && (step.payload?.type === 'function_call_output' || step.payload?.type === 'custom_tool_call_output')) {
    return { callId: String(step.payload.call_id || ''), output: step.payload.output };
  }
  if (step.type === 'function_call_output' || step.type === 'custom_tool_call_output') {
    return { callId: String(step.call_id || ''), output: step.output };
  }
  return null;
}

function extractSessionSnapshot(steps, afterIdx = -1) {
  let task = '';
  let goal = '';
  const userPrompts = [];
  const editedFiles = [];
  const tools = [];
  const commandHighlights = [];
  const assistantNotes = [];
  const savedObsIds = [];
  let memorixSessionId = '';
  const memorixCallNames = new Map();
  let seq = 0;
  let lastEditSeq = -1;
  let lastSaveSeq = -1;

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (!st) continue;
    if (isRealUserTurnStart(st)) {
      const txt = extractUserText(st);
      const isCmd = recallMod?.isCompactCommandPrompt ? recallMod.isCompactCommandPrompt(txt) : /^\/compact\b/i.test(txt);
      const isTriv = recallMod?.isTrivialPrompt ? recallMod.isTrivialPrompt(txt) : false;
      const isCont = recallMod?.isContinuationPrompt ? recallMod.isContinuationPrompt(txt) : false;
      if (txt && !isCmd && !isTriv && !isCont) {
        task = txt;
        if (i > afterIdx) {
          if (!goal) goal = txt;
          if (!userPrompts.includes(txt)) userPrompts.push(txt);
        }
      }
    }
    const calls = extractToolCalls(st);
    for (const call of calls) {
      if (call.id && MEMORIX_REF_RE.test(call.name)) {
        memorixCallNames.set(call.id, call.name);
      }
    }
    const outItem = extractToolOutputItem(st);
    if (outItem && outItem.callId && memorixCallNames.has(outItem.callId) && recallMod?.extractMemorixRefsFromText) {
      const refs = recallMod.extractMemorixRefsFromText(extractToolResponseText(outItem.output), memorixCallNames.get(outItem.callId));
      for (const idNum of refs.obsIds) {
        if (!savedObsIds.includes(idNum)) savedObsIds.push(idNum);
      }
      if (refs.memorixSessionId) memorixSessionId = refs.memorixSessionId;
    }
    if (i <= afterIdx) continue;
    const note = extractAssistantText(st);
    if (note && note.length >= 20) assistantNotes.push(note);
    for (const call of calls) {
      seq += 1;
      if (call.name) tools.push(call.name);
      if (EDIT_TOOLS.has(call.name)) {
        lastEditSeq = seq;
        for (const fp of extractEditedFilesFromRaw(call)) editedFiles.push(fp);
      }
      if (/^(?:shell|exec_command|bash|run_command)$/i.test(call.name)) {
        const rawCmd = extractShellCommandFromRaw(call.raw);
        if (rawCmd) commandHighlights.push(rawCmd);
      }
      if (MEMORIX_SAVE_RE.test(call.name) || isCliMemorixSave(call)) {
        lastSaveSeq = seq;
      }
    }
  }

  return {
    task,
    goal,
    userPrompts,
    editedFiles: [...new Set(editedFiles)],
    tools: [...new Set(tools)],
    commandHighlights: [...new Set(commandHighlights)],
    assistantNotes: assistantNotes.slice(-6),
    savedObsIds,
    memorixSessionId,
    lastEditSeq,
    lastSaveSeq,
    hasUnsavedEdits: lastEditSeq > lastSaveSeq
  };
}

function readGateState(hash) {
  if (!hash) return { seenStart: false, lastCompactIdx: -1, lastCompactSig: '', compactCount: 0, awaitingCompactBoundary: false, compactHandledAtUserIdx: -2, lastContextGapKey: '' };
  const statePath = path.join(os.tmpdir(), `memorix-gate-state-${hash}.json`);
  const legacyMarker = path.join(os.tmpdir(), `memorix-gate-${hash}.seen`);
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return {
        seenStart: Boolean(parsed?.seenStart),
        lastCompactIdx: Number.isInteger(parsed?.lastCompactIdx) ? parsed.lastCompactIdx : -1,
        lastCompactSig: typeof parsed?.lastCompactSig === 'string' ? parsed.lastCompactSig : '',
        compactCount: Number.isInteger(parsed?.compactCount) ? parsed.compactCount : 0,
        awaitingCompactBoundary: Boolean(parsed?.awaitingCompactBoundary),
        compactHandledAtUserIdx: Number.isInteger(parsed?.compactHandledAtUserIdx) ? parsed.compactHandledAtUserIdx : -2,
        lastContextGapKey: typeof parsed?.lastContextGapKey === 'string' ? parsed.lastContextGapKey : ''
      };
    }
  } catch {}
  return {
    seenStart: fs.existsSync(legacyMarker),
    lastCompactIdx: -1,
    lastCompactSig: '',
    compactCount: 0,
    awaitingCompactBoundary: false,
    compactHandledAtUserIdx: -2,
    lastContextGapKey: ''
  };
}

function writeGateState(hash, state) {
  if (!hash) return;
  const statePath = path.join(os.tmpdir(), `memorix-gate-state-${hash}.json`);
  try { fs.writeFileSync(statePath, JSON.stringify(state), 'utf8'); } catch {}
}

async function buildRecallOutput(payload, { reason, prompt, fallbackTask = '', hookEventName }) {
  const cwd = payload.cwd || payload.workspace_root || payload.project_root || process.cwd();
  const sessionId = String(payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || '');
  const rawPrompt = String(prompt || '').trim();
  const isWeakPrompt = !rawPrompt
    || SYNTHETIC_USER_PREFIX_RE.test(rawPrompt)
    || Boolean(recallMod?.isSyntheticPrompt?.(rawPrompt))
    || Boolean(recallMod?.isTrivialPrompt?.(rawPrompt))
    || Boolean(recallMod?.isContinuationPrompt?.(rawPrompt))
    || Boolean(recallMod?.isCompactCommandPrompt?.(rawPrompt));
  const compactGuidance = Boolean(recallMod?.isCompactCommandPrompt?.(rawPrompt))
    ? (recallMod?.extractCompactGuidance ? recallMod.extractCompactGuidance(rawPrompt) : '')
    : '';
  const effectivePrompt = reason === 'post-compact'
    ? (compactGuidance || (isWeakPrompt ? '' : rawPrompt))
    : (compactGuidance || rawPrompt);
  let additionalContext = '';
  let recalled = null;
  if (recallMod?.recallProjectMemories && process.env.MEMORIX_AUTO_RECALL !== '0') {
    try {
      recalled = await recallMod.recallProjectMemories({
        cwd,
        prompt: effectivePrompt,
        fallbackTask: reason === 'post-compact' ? fallbackTask : '',
        reason,
        sessionId,
        agent: 'codex'
      });
      if (recalled?.ok && recalled.text) {
        additionalContext = recalled.text;
      }
    } catch {}
  }
  if (!additionalContext) {
    if (reason === 'post-compact' && recalled && !recalled.ok && recalled.reason === 'empty') {
      return {};
    }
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
      hookEventName,
      additionalContext
    }
  };
}

function hasSnapshotActivity(snap) {
  return Boolean(
    snap
    && (snap.editedFiles.length > 0
      || snap.tools.length > 0
      || snap.commandHighlights.length > 0
      || snap.assistantNotes.length > 0)
  );
}

function hasEpochRealTask(epochSteps) {
  for (const st of epochSteps || []) {
    if (!st || !isRealUserTurnStart(st)) continue;
    const txt = extractUserText(st);
    if (!txt) continue;
    const isCmd = recallMod?.isCompactCommandPrompt ? recallMod.isCompactCommandPrompt(txt) : /^\/compact\b/i.test(txt);
    const isTriv = recallMod?.isTrivialPrompt ? recallMod.isTrivialPrompt(txt) : false;
    const isCont = recallMod?.isContinuationPrompt ? recallMod.isContinuationPrompt(txt) : false;
    const isSynth = SYNTHETIC_USER_PREFIX_RE.test(txt) || Boolean(recallMod?.isSyntheticPrompt && recallMod.isSyntheticPrompt(txt));
    if (!isCmd && !isTriv && !isCont && !isSynth) return true;
  }
  return false;
}

function extractPreCompactSnapshot(steps, { beforeLatestCompact = false } = {}) {
  let endBoundary = steps.length;
  if (beforeLatestCompact) {
    for (let j = steps.length - 1; j >= 0; j--) {
      if (isCompactionStep(steps[j])) {
        endBoundary = j;
        break;
      }
    }
  }
  for (let i = endBoundary - 1; i >= 0; i--) {
    if (isCompactionStep(steps[i])) {
      const snap = extractSessionSnapshot(steps.slice(0, endBoundary), i);
      if (hasSnapshotActivity(snap) || hasEpochRealTask(steps.slice(i + 1, endBoundary))) return snap;
      endBoundary = i;
    }
  }
  return extractSessionSnapshot(steps.slice(0, endBoundary), -1);
}

async function saveRecoveryCheckpointFromSteps(payload, steps, transcriptPath, reason, sourceEvent, preferMerge = false, focusGuidance = '', beforeLatestCompact = (reason === 'checkpoint-recovery')) {
  if (!recallMod?.saveCompactionCheckpoint) return null;
  const snap = extractPreCompactSnapshot(steps, { beforeLatestCompact: Boolean(beforeLatestCompact) });
  const cleanFocus = String(focusGuidance || '').trim();
  const task = snap.task || cleanFocus;
  if (!snap.task && !cleanFocus && !hasSnapshotActivity(snap) && snap.savedObsIds.length === 0 && !snap.memorixSessionId) {
    return snap;
  }
  const cwd = payload.cwd || payload.workspace_root || payload.project_root || process.cwd();
  const sessionId = String(payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || '');
  try {
    await recallMod.saveCompactionCheckpoint({
      cwd,
      sessionId,
      agent: 'codex',
      reason,
      sourceEvent,
      task: snap.task,
      goal: snap.goal,
      userPrompts: snap.userPrompts,
      compactGuidance: cleanFocus,
      editedFiles: snap.editedFiles,
      tools: snap.tools,
      assistantNotes: snap.assistantNotes,
      commandHighlights: snap.commandHighlights,
      savedObsIds: snap.savedObsIds,
      memorixSessionId: snap.memorixSessionId,
      sessionStartedAt: extractSessionStartedAt(steps, transcriptPath),
      mergeExisting: Boolean(preferMerge) || Boolean(sessionId) || !hasSnapshotActivity(snap),
      preserveTask: true
    });
  } catch {}
  return { ...snap, task };
}

async function handlePreCompact(payload, sourceEvent = 'PreCompact') {
  const transcriptPath = payload.transcript_path || payload.transcriptPath;
  const steps = readSteps(transcriptPath);
  const promptText = typeof payload.prompt === 'string' ? payload.prompt : '';
  const guidance = recallMod?.extractCompactGuidance ? recallMod.extractCompactGuidance(promptText) : '';
  const customInstr = typeof payload.custom_instructions === 'string' ? payload.custom_instructions.trim() : '';
  await saveRecoveryCheckpointFromSteps(
    payload,
    steps,
    transcriptPath,
    String(payload.trigger || payload.reason || 'pre-compact'),
    sourceEvent,
    false,
    guidance || customInstr
  );
  return {};
}

async function handleCompact(payload) {
  const transcriptPath = payload.transcript_path || payload.transcriptPath;
  const steps = readSteps(transcriptPath);
  let lastUserIdx = -1;
  let transcriptLastUserText = '';
  let lastCompactIdx = -1;
  let lastCompactStep = null;
  let compactCount = 0;
  let lastLoadIdx = -1;
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (isCompactionStep(st)) {
      const prevCompact = i > 0 && isCompactionStep(steps[i - 1]) ? steps[i - 1] : null;
      if (!prevCompact || !isAdjacentCompactionPair(prevCompact, st)) {
        compactCount++;
      }
      lastCompactIdx = i;
      lastCompactStep = st;
    } else if (isInjectedMemorixRecallStep(st)) {
      lastLoadIdx = i;
    }
    if (isRealUserTurnStart(st)) {
      lastUserIdx = i;
      transcriptLastUserText = extractUserText(st);
    }
    for (const call of extractToolCalls(st)) {
      if (MEMORIX_LOAD_RE.test(call.name)) lastLoadIdx = i;
    }
  }
  const sourceReason = String(payload.source || payload.sessionStartReason || payload.session_start_reason || payload.reason || '').trim().toLowerCase();
  const hash = getSessionHash(payload, transcriptPath);
  const state = readGateState(hash);
  const compactSig = lastCompactIdx >= 0 ? getStepCompactSignature(lastCompactStep, lastCompactIdx) : '';
  const isTruncatedCompact = lastCompactIdx >= 0 && state.lastCompactIdx >= 0 && (state.lastCompactIdx >= steps.length || lastCompactIdx < state.lastCompactIdx);
  const compactAlreadyHandledInTranscript = lastCompactIdx >= 0 && lastLoadIdx >= lastCompactIdx;
  const hasNewTranscriptCompact = Boolean(
    lastCompactIdx >= 0
    && !compactAlreadyHandledInTranscript
    && (
      lastCompactIdx > state.lastCompactIdx
      || isTruncatedCompact
      || (compactSig && state.lastCompactSig && compactSig !== state.lastCompactSig)
    )
  );
  if (sourceReason !== 'compact' && !hasNewTranscriptCompact) {
    return {};
  }
  const payloadPrompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
  const postCompactPrompt = payloadPrompt || (hasNewTranscriptCompact && lastCompactIdx >= 0 && lastUserIdx > lastCompactIdx ? transcriptLastUserText : '');
  const nextState = {
    seenStart: state.seenStart || lastLoadIdx >= 0,
    lastCompactIdx: lastCompactIdx >= 0 ? lastCompactIdx : state.lastCompactIdx,
    lastCompactSig: compactSig || state.lastCompactSig,
    compactCount,
    awaitingCompactBoundary: !hasNewTranscriptCompact,
    compactHandledAtUserIdx: hasNewTranscriptCompact ? -2 : lastUserIdx,
    lastContextGapKey: ''
  };
  writeGateState(hash, nextState);
  const preSnap = await saveRecoveryCheckpointFromSteps(
    payload,
    steps,
    transcriptPath,
    'checkpoint-recovery',
    'SessionStart(compact)',
    false,
    '',
    hasNewTranscriptCompact
  );
  const out = await buildRecallOutput(payload, {
    reason: 'post-compact',
    prompt: postCompactPrompt,
    hookEventName: 'SessionStart',
    fallbackTask: preSnap?.task || ''
  });
  if (!state.seenStart && Object.keys(out).length > 0) {
    writeGateState(hash, { ...nextState, seenStart: true });
  }
  return out;
}

async function handleStart(payload) {
  const transcriptPath = payload.transcript_path || payload.transcriptPath;
  const steps = readSteps(transcriptPath);

  let lastUserIdx = -1;
  let transcriptLastUserText = '';
  let lastCompactIdx = -1;
  let lastCompactStep = null;
  let compactCount = 0;
  let lastLoadIdx = -1;

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (isRealUserTurnStart(st)) {
      lastUserIdx = i;
      transcriptLastUserText = extractUserText(st);
    }
    if (isCompactionStep(st)) {
      const prevCompact = i > 0 && isCompactionStep(steps[i - 1]) ? steps[i - 1] : null;
      if (!prevCompact || !isAdjacentCompactionPair(prevCompact, st)) {
        compactCount++;
      }
      lastCompactIdx = i;
      lastCompactStep = st;
    } else if (isInjectedMemorixRecallStep(st)) {
      lastLoadIdx = i;
    }
    for (const call of extractToolCalls(st)) {
      if (MEMORIX_LOAD_RE.test(call.name)) lastLoadIdx = i;
    }
  }

  const hash = getSessionHash(payload, transcriptPath);
  const state = readGateState(hash);
  const payloadPrompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
  const compactSig = lastCompactIdx >= 0 ? getStepCompactSignature(lastCompactStep, lastCompactIdx) : '';
  const isTruncatedCompact = lastCompactIdx >= 0 && state.lastCompactIdx >= 0 && (state.lastCompactIdx >= steps.length || lastCompactIdx < state.lastCompactIdx);
  const compactChanged = Boolean(
    lastCompactIdx > state.lastCompactIdx
    || isTruncatedCompact
    || (compactSig && state.lastCompactSig && compactSig !== state.lastCompactSig)
  );
  const handledAwaitingBoundary = Boolean(
    state.awaitingCompactBoundary
    && compactCount === state.compactCount + 1
    && lastCompactIdx > state.lastCompactIdx
  );
  const compactAlreadyHandledBySessionStart = handledAwaitingBoundary || (
    state.compactHandledAtUserIdx === lastUserIdx
    && compactChanged
    && lastCompactIdx >= lastUserIdx
  );

  const isCompactCmd = recallMod?.isCompactCommandPrompt
    ? recallMod.isCompactCommandPrompt(payloadPrompt)
    : /^\/compact(?:\s|$)/i.test(payloadPrompt);
  if (isCompactCmd) {
    const handledInTr = lastCompactIdx >= 0 && lastLoadIdx >= lastCompactIdx;
    const syncedCompact = handledInTr || compactAlreadyHandledBySessionStart;
    const nextSeen = state.seenStart || lastLoadIdx >= 0;
    const nextIdx = syncedCompact && lastCompactIdx >= 0 ? lastCompactIdx : state.lastCompactIdx;
    const nextSig = syncedCompact ? (compactSig || state.lastCompactSig) : state.lastCompactSig;
    const nextCount = syncedCompact ? compactCount : state.compactCount;
    if (
      hash
      && (
        state.compactHandledAtUserIdx !== -2
        || state.awaitingCompactBoundary
        || nextSeen !== state.seenStart
        || nextIdx !== state.lastCompactIdx
        || nextSig !== state.lastCompactSig
        || nextCount !== state.compactCount
      )
    ) {
      writeGateState(hash, {
        ...state,
        seenStart: nextSeen,
        lastCompactIdx: nextIdx,
        lastCompactSig: nextSig,
        compactCount: nextCount,
        compactHandledAtUserIdx: -2,
        awaitingCompactBoundary: false
      });
    }
    await handlePreCompact({ ...payload, trigger: 'manual-compact' }, 'UserPromptSubmit:/compact');
    return {};
  }

  const isSynthetic = (text) => Boolean(
    text && (SYNTHETIC_USER_PREFIX_RE.test(text) || (recallMod?.isSyntheticPrompt && recallMod.isSyntheticPrompt(text)))
  );
  const lastUserText = payloadPrompt || transcriptLastUserText;
  const isGateFollowUp = recallMod?.isGateFollowUpPrompt
    ? (recallMod.isGateFollowUpPrompt(payloadPrompt) || (!payloadPrompt && recallMod.isGateFollowUpPrompt(lastUserText)))
    : false;
  if (isGateFollowUp) return {};
  const hasUnhandledCompact = Boolean(
    lastCompactIdx >= 0
    && compactChanged
    && lastLoadIdx < lastCompactIdx
    && !compactAlreadyHandledBySessionStart
  );

  const syntheticPrompt = isSynthetic(payloadPrompt) || (!payloadPrompt && isSynthetic(lastUserText));
  if (syntheticPrompt && !hasUnhandledCompact) return {};

  const isTrivial = recallMod?.isTrivialPrompt ? recallMod.isTrivialPrompt(lastUserText) : false;
  const isContextGap = !syntheticPrompt && (recallMod?.isContextGapPrompt ? recallMod.isContextGapPrompt(lastUserText) : false);
  const anchorText = (!syntheticPrompt && lastUserText)
    ? await computePromptAnchor(payload, steps, lastUserIdx, lastUserText)
    : '';

  const gapKey = payloadPrompt
    ? `p:${steps.length}:${crypto.createHash('sha1').update(payloadPrompt).digest('hex').slice(0, 12)}`
    : lastUserIdx >= 0
      ? `u:${lastUserIdx}`
      : '';

  let reason = '';
  if (hasUnhandledCompact) {
    reason = 'post-compact';
  } else if (!state.seenStart && lastLoadIdx === -1) {
    if (isTrivial) return {};
    reason = 'session-start';
  } else if (isContextGap && gapKey && gapKey !== state.lastContextGapKey) {
    reason = 'context-gap';
  } else {
    const compactAlreadyHandledInTranscript = Boolean(
      lastCompactIdx >= 0 && compactChanged && lastLoadIdx >= lastCompactIdx
    );
    const compactAlreadyHandled = compactAlreadyHandledBySessionStart || compactAlreadyHandledInTranscript;
    const nextSeenStart = state.seenStart || lastLoadIdx >= 0;
    const nextCompactIdx = compactAlreadyHandled && lastCompactIdx >= 0
      ? lastCompactIdx
      : state.lastCompactIdx;
    const nextCompactSig = compactSig || state.lastCompactSig;
    const nextCompactCount = compactAlreadyHandled ? compactCount : state.compactCount;
    const nextAwaiting = compactAlreadyHandled ? false : state.awaitingCompactBoundary;
    const nextCompactUserIdx = (compactAlreadyHandled || !isContextGap)
      ? -2
      : state.compactHandledAtUserIdx;
    const nextGapKey = !isContextGap ? '' : state.lastContextGapKey;
    if (
      nextSeenStart !== state.seenStart
      || nextCompactIdx !== state.lastCompactIdx
      || nextCompactSig !== state.lastCompactSig
      || nextCompactCount !== state.compactCount
      || nextAwaiting !== state.awaitingCompactBoundary
      || nextCompactUserIdx !== state.compactHandledAtUserIdx
      || nextGapKey !== state.lastContextGapKey
    ) {
      writeGateState(hash, {
        ...state,
        seenStart: nextSeenStart,
        lastCompactIdx: nextCompactIdx,
        lastCompactSig: nextCompactSig,
        compactCount: nextCompactCount,
        awaitingCompactBoundary: nextAwaiting,
        compactHandledAtUserIdx: nextCompactUserIdx,
        lastContextGapKey: nextGapKey
      });
    }
    if (anchorText) {
      return {
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: anchorText
        }
      };
    }
    return {};
  }

  const nextState = {
    seenStart: reason !== 'post-compact' ? true : state.seenStart,
    lastCompactIdx: lastCompactIdx >= 0 ? lastCompactIdx : state.lastCompactIdx,
    lastCompactSig: compactSig || state.lastCompactSig,
    compactCount,
    awaitingCompactBoundary: false,
    compactHandledAtUserIdx: -2,
    lastContextGapKey: isContextGap ? gapKey : ''
  };
  writeGateState(hash, nextState);

  let recoverySnap = null;
  let postPrompt = syntheticPrompt ? transcriptLastUserText : lastUserText;
  if (reason === 'post-compact') {
    recoverySnap = await saveRecoveryCheckpointFromSteps(
      payload,
      steps,
      transcriptPath,
      'checkpoint-recovery',
      'UserPromptSubmit:post-compact',
      false
    );
    const postTranscriptTurn = lastUserIdx > lastCompactIdx && !isSynthetic(transcriptLastUserText)
      ? transcriptLastUserText
      : '';
    postPrompt = (!syntheticPrompt && payloadPrompt) ? payloadPrompt : postTranscriptTurn;
  }
  const out = await buildRecallOutput(payload, {
    reason,
    prompt: postPrompt,
    hookEventName: 'UserPromptSubmit',
    fallbackTask: recoverySnap?.task || ''
  });
  if (anchorText) {
    const anchorLine = anchorText.split('\n')[0];
    if (out?.hookSpecificOutput) {
      out.hookSpecificOutput.additionalContext = `${out.hookSpecificOutput.additionalContext || ''}\n\n${anchorLine}`;
    } else if (Object.keys(out || {}).length === 0) {
      return {
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: anchorText
        }
      };
    }
  }
  if (!nextState.seenStart && Object.keys(out).length > 0) {
    writeGateState(hash, { ...nextState, seenStart: true });
  }
  return out;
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

async function handlePost(payload) {
  const toolName = String(payload.tool_name || payload.toolName || payload.name || '');
  if (EDIT_TOOLS.has(toolName) && recallMod?.saveCompactionCheckpoint) {
    const transcriptPath = payload.transcript_path || payload.transcriptPath;
    const steps = readSteps(transcriptPath);
    let lastCompactIdx = -1;
    let lastCompactStep = null;
    for (let i = steps.length - 1; i >= 0; i--) {
      if (isCompactionStep(steps[i])) {
        lastCompactIdx = i;
        lastCompactStep = steps[i];
        break;
      }
    }
    const compactSig = lastCompactIdx >= 0 ? getStepCompactSignature(lastCompactStep, lastCompactIdx) : '';
    const snap = extractSessionSnapshot(steps, lastCompactIdx);
    for (const inputFile of extractEditedFilesFromRaw({ raw: payload.tool_input ?? payload.input ?? payload.arguments })) {
      if (inputFile && !snap.editedFiles.includes(inputFile)) snap.editedFiles.push(inputFile);
    }
    if (snap.editedFiles.length > 0 || snap.task) {
      const hash = getSessionHash(payload, transcriptPath);
      const ckptMetaPath = hash ? path.join(os.tmpdir(), `memorix-gate-ckpt-${hash}.json`) : '';
      let prevMeta = { lastFilesSig: '', lastAt: 0, lastCompactIdx: -1, lastCompactSig: '', lastEditSeq: -1 };
      if (ckptMetaPath && fs.existsSync(ckptMetaPath)) {
        try { prevMeta = JSON.parse(fs.readFileSync(ckptMetaPath, 'utf8')) || prevMeta; } catch {}
      }
      const compactionReset = lastCompactIdx !== (prevMeta.lastCompactIdx ?? -1)
        || (compactSig && prevMeta.lastCompactSig && compactSig !== prevMeta.lastCompactSig)
        || snap.lastEditSeq < (prevMeta.lastEditSeq ?? -1);
      if (compactionReset) {
        prevMeta = { lastFilesSig: '', lastAt: 0, lastCompactIdx, lastCompactSig: compactSig, lastEditSeq: -1 };
      }
      const filesSig = snap.editedFiles.join('|');
      const now = Date.now();
      if (compactionReset || filesSig !== prevMeta.lastFilesSig || (now - (prevMeta.lastAt || 0)) >= CHECKPOINT_DEBOUNCE_MS) {
        const hasNewTaskInEpoch = lastCompactIdx >= 0 && hasEpochRealTask(steps.slice(lastCompactIdx + 1));
        const resetForNewTask = compactionReset && hasNewTaskInEpoch;
        const cwd = payload.cwd || payload.workspace_root || payload.project_root || process.cwd();
        const sessionId = String(payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || '');
        await recallMod.saveCompactionCheckpoint({
          cwd,
          sessionId,
          agent: 'codex',
          reason: 'in-flight-checkpoint',
          sourceEvent: 'PostToolUse',
          task: snap.task,
          goal: snap.goal,
          userPrompts: snap.userPrompts,
          editedFiles: snap.editedFiles,
          tools: snap.tools,
          assistantNotes: snap.assistantNotes,
          commandHighlights: snap.commandHighlights,
          savedObsIds: snap.savedObsIds,
          memorixSessionId: snap.memorixSessionId,
          sessionStartedAt: extractSessionStartedAt(steps, transcriptPath),
          mergeExisting: !resetForNewTask,
          preserveTask: compactionReset
        });
        if (ckptMetaPath) {
          try {
            fs.writeFileSync(ckptMetaPath, JSON.stringify({
              lastFilesSig: filesSig,
              lastAt: now,
              lastCompactIdx,
              lastCompactSig: compactSig,
              lastEditSeq: snap.lastEditSeq
            }), 'utf8');
          } catch {}
        }
      }
    }
    return {};
  }
  if (!MEMORIX_ANY_RE.test(toolName)) return {};
  const shortName = toolName.replace(/^mcp__memorix__/, '');
  const rawText = extractToolResponseText(payload.tool_response ?? payload.toolResponse ?? payload.output);
  if (MEMORIX_REF_RE.test(toolName) && recallMod?.extractMemorixRefsFromText && recallMod?.saveCompactionCheckpoint) {
    const refs = recallMod.extractMemorixRefsFromText(rawText, toolName);
    if (refs.obsIds.length > 0 || refs.memorixSessionId) {
      const transcriptPath = payload.transcript_path || payload.transcriptPath;
      const steps = readSteps(transcriptPath);
      let lastCompactIdx = -1;
      for (let i = steps.length - 1; i >= 0; i--) {
        if (isCompactionStep(steps[i])) {
          lastCompactIdx = i;
          break;
        }
      }
      const snap = extractSessionSnapshot(steps, lastCompactIdx);
      const hasRealNewTaskTurn = lastCompactIdx >= 0 && hasEpochRealTask(steps.slice(lastCompactIdx + 1));
      const hasNewEpochContext = hasRealNewTaskTurn;
      const cwd = payload.cwd || payload.workspace_root || payload.project_root || process.cwd();
      const sessionId = String(payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || '');
      try {
        await recallMod.saveCompactionCheckpoint({
          cwd,
          sessionId,
          agent: 'codex',
          reason: 'memorix-ref',
          sourceEvent: 'PostToolUse',
          task: snap.task,
          goal: snap.goal,
          userPrompts: snap.userPrompts,
          editedFiles: snap.editedFiles,
          tools: snap.tools,
          assistantNotes: snap.assistantNotes,
          commandHighlights: snap.commandHighlights,
          savedObsIds: [...new Set([...(snap.savedObsIds || []), ...refs.obsIds])],
          memorixSessionId: refs.memorixSessionId || snap.memorixSessionId,
          sessionStartedAt: extractSessionStartedAt(steps, transcriptPath),
          mergeExisting: !hasNewEpochContext,
          preserveTask: hasNewEpochContext
        });
      } catch {}
    }
  }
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
  const transcriptPath = payload.transcript_path || payload.transcriptPath;
  const { turnStartIdx, steps } = getCurrentTurn(readSteps(transcriptPath));

  // Ledger enforcement runs before the stop_hook_active/save-reminder path so repeated blocks cannot be swallowed.
  if (recallMod?.evaluateLedgerStop) {
    try {
      const cwd = payload.cwd || payload.workspace_root || payload.project_root || process.cwd();
      const sessionId = String(payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || '');
      if (sessionId) {
        const toolCalls = collectTurnToolCalls(steps);
        const rawTurnText = steps.map((st) => JSON.stringify(st?.payload ?? st?.message?.content ?? st?.content ?? '')).join('\n').slice(0, 200000);
        const evidence = recallMod.extractEvidenceFromToolCalls
          ? recallMod.extractEvidenceFromToolCalls(toolCalls, { reviewOk: /OK\s*—\s*no issues/i.test(rawTurnText) })
          : null;
        const led = recallMod.evaluateLedgerStop({ cwd, sessionId, agent: 'codex', evidence, turnKey: `turn:${turnStartIdx}` });
        if (led?.block) return { decision: 'block', reason: led.reason };
        if (led?.escalated && led.statusText) return { systemMessage: led.statusText };
      }
    } catch {}
  }

  if (payload.stop_hook_active === true) return {};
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
      : event === 'pre-compact'
        ? await handlePreCompact(payload)
        : event === 'compact'
          ? await handleCompact(payload)
          : event === 'post'
            ? await handlePost(payload)
            : handleStop(payload);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

main();
