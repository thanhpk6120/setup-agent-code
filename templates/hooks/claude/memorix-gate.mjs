#!/usr/bin/env node
// Event-driven Memorix gate hook for Claude Code:
// - start (UserPromptSubmit): 0ms no-op on normal turns; auto-recalls compact SQLite FTS5 memories ONLY on:
//     (1) session start (skipping pure greetings so real turn 2 still recalls),
//     (2) post-compaction (new compact_boundary / isCompactSummary in transcript), or
//     (3) context-gap prompt (user reports lost context / asks about prior decisions).
// - pre-compact (PreCompact / /compact): persists bounded session checkpoint before compaction discards context.
// - compact (SessionStart matcher "compact" / PostCompact): immediately auto-recalls memories + checkpoint after Claude Code compaction.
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
const MEMORIX_REF_RE = /(?:^|[_:])memorix_(?:store|store_reasoning|session_start|session_end)$/i;
const SYNTHETIC_USER_PREFIX_RE = /^(?:<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|<system-reminder>|<command-message>|<command-name>|<local-command-[^>]*>|<task-notification>|The following system message was injected by a [^\n]*hook:|[A-Za-z0-9_.:-]+\s+hook\s+additional\s+context:|Stop hook blocked termination:|\[CHECK-IN REQUIRED\]|\[Review Gate\]|\[Memorix Gate\]|\[Memorix(?:\s+Recall)?\b)/i;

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

function isSyntheticText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return true;
  if (SYNTHETIC_USER_PREFIX_RE.test(trimmed)) return true;
  if (recallMod?.isSyntheticPrompt && recallMod.isSyntheticPrompt(trimmed)) return true;
  return false;
}

function extractUserText(step) {
  const content = step?.message?.content;
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return isSyntheticText(trimmed) ? '' : trimmed;
  }
  if (Array.isArray(content)) {
    return content
      .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text.trim())
      .filter((t) => t && !isSyntheticText(t))
      .join('\n');
  }
  return '';
}

function isRealUserTurnStart(step) {
  if (!step || step.type !== 'user') return false;
  if (step.isMeta === true || step.isCompactSummary === true || step.isSidechain === true) return false;
  const content = step.message?.content;
  if (Array.isArray(content) && content.length > 0 && content.some((item) => item && item.type === 'tool_result')) {
    return false;
  }
  const text = extractUserText(step);
  if (!text) return false;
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
  if (step.type === 'assistant') return false;
  const msgContent = step.message?.content;
  if (Array.isArray(msgContent) && msgContent.some((p) => p && (p.type === 'tool_result' || p.type === 'tool_use'))) {
    return false;
  }
  const allowedType = step.type === 'system' || step.type === 'attachment' || step.type === 'user';
  if (!allowedType) return false;
  const isNonMetaUser = step.type === 'user' && step.isMeta !== true;
  const re = isNonMetaUser ? WRAPPED_INJECTED_RECALL_MARKER_RE : INJECTED_RECALL_MARKER_RE;
  const candidates = [step.content, step.additionalContext, msgContent, step.attachment?.content];
  return candidates.some((c) => matchesInjectedRecallPayload(c, re));
}

function isCompactionStep(step) {
  if (!step) return false;
  if (step.isCompactSummary === true) return true;
  if (step.type === 'system' && (step.subtype === 'compact_boundary' || step.subtype === 'microcompact_boundary')) return true;
  if (step.type === 'summary') return true;
  return false;
}

function isAdjacentCompactionPair(prev, curr) {
  if (!prev || !curr) return false;
  const prevIsBoundary = prev.type === 'system' && (prev.subtype === 'compact_boundary' || prev.subtype === 'microcompact_boundary');
  const currIsSummary = curr.isCompactSummary === true || curr.type === 'summary';
  return prevIsBoundary && currIsSummary;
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
        out.push({ id: String(item.id || ''), name: String(item.name || ''), input: item.input || {} });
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

function getStepCompactSignature(step, idx) {
  if (!step) return '';
  if (recallMod?.getCompactionFingerprint) return recallMod.getCompactionFingerprint(step, idx);
  return `${step.uuid ?? step.id ?? idx}:${step.timestamp ?? ''}:${step.subtype ?? step.type ?? ''}`;
}

function extractEditedFile(call) {
  const inp = call?.input;
  if (!inp || typeof inp !== 'object') return '';
  return String(inp.file_path || inp.filePath || inp.notebook_path || inp.path || '').trim();
}

function extractAssistantNotes(step) {
  if (step?.type !== 'assistant' || !Array.isArray(step.message?.content)) return '';
  return step.message.content
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text.trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

function extractLastAssistantBefore(steps, beforeIdx) {
  for (let i = Math.min(beforeIdx - 1, steps.length - 1); i >= 0; i--) {
    const msg = extractAssistantNotes(steps[i]);
    if (msg && msg.length >= 20) return msg;
  }
  return '';
}

function collectTurnToolCalls(steps) {
  const calls = [];
  const byId = new Map();
  let seq = 0;
  for (const step of steps) {
    for (const call of extractToolCalls(step)) {
      seq += 1;
      const rec = { seq, name: call.name, input: call.input || {}, resultText: '', isError: false };
      calls.push(rec);
      if (call.id) byId.set(call.id, rec);
    }
    if (step?.type === 'user' && Array.isArray(step.message?.content)) {
      for (const item of step.message.content) {
        if (item && item.type === 'tool_result' && item.tool_use_id && byId.has(item.tool_use_id)) {
          const rec = byId.get(item.tool_use_id);
          rec.resultText = extractToolResponseText(item.content);
          rec.isError = item.is_error === true;
        }
      }
    }
  }
  return calls;
}

async function computePromptAnchor(payload, steps, lastUserIdx, lastUserText) {
  if (!recallMod?.captureRealPrompt) return '';
  try {
    const cwd = payload.cwd || payload.workspace_root || payload.project_root || process.cwd();
    const sessionId = String(payload.session_id || payload.sessionId || '');
    // The current prompt is not in the transcript yet; the pending plan is the last assistant message anywhere.
    const assistantText = extractLastAssistantBefore(steps, steps.length);
    const cap = recallMod.captureRealPrompt({ cwd, sessionId, agent: 'claude', prompt: lastUserText, assistantText });
    if (!cap) return '';
    let bg = '';
    if (recallMod.recallBackgroundForPrompt) {
      try {
        bg = await recallMod.recallBackgroundForPrompt({ cwd, sessionId, prompt: lastUserText, agent: 'claude', commit: false });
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
    if (st.type === 'user' && Array.isArray(st.message?.content) && recallMod?.extractMemorixRefsFromText) {
      for (const item of st.message.content) {
        if (item && item.type === 'tool_result' && item.tool_use_id && memorixCallNames.has(item.tool_use_id)) {
          const toolName = memorixCallNames.get(item.tool_use_id);
          const refs = recallMod.extractMemorixRefsFromText(extractToolResponseText(item.content), toolName);
          for (const idNum of refs.obsIds) {
            if (!savedObsIds.includes(idNum)) savedObsIds.push(idNum);
          }
          if (refs.memorixSessionId) memorixSessionId = refs.memorixSessionId;
        }
      }
    }
    if (i <= afterIdx) continue;
    const note = extractAssistantNotes(st);
    if (note && note.length >= 20) assistantNotes.push(note);
    for (const call of calls) {
      if (call.name) tools.push(call.name);
      if (EDIT_TOOLS.has(call.name)) {
        const fp = extractEditedFile(call);
        if (fp) editedFiles.push(fp);
      }
      if (call.name === 'Bash' || call.name === 'PowerShell') {
        const cmd = String(call.input?.command || '').trim();
        if (cmd) commandHighlights.push(cmd);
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
    memorixSessionId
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
  const sessionId = String(payload.session_id || payload.sessionId || '');
  const rawPrompt = String(prompt || '').trim();
  const isWeakPrompt = !rawPrompt
    || isSyntheticText(rawPrompt)
    || Boolean(recallMod?.isTrivialPrompt?.(rawPrompt))
    || Boolean(recallMod?.isContinuationPrompt?.(rawPrompt))
    || Boolean(recallMod?.isCompactCommandPrompt?.(rawPrompt));
  const compactGuidance = Boolean(recallMod?.isCompactCommandPrompt?.(rawPrompt))
    ? (recallMod?.extractCompactGuidance ? recallMod.extractCompactGuidance(rawPrompt) : '')
    : '';
  const effectivePrompt = reason === 'post-compact'
    ? (compactGuidance || (isWeakPrompt ? '' : rawPrompt))
    : rawPrompt;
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
        agent: 'claude'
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
      : '[Memorix] Hãy gọi MCP tool `memorix_search({ query: "<từ khóa task>" })` (hybrid semantic + FTS5; hoặc thêm `quality: "fast"` nếu chỉ cần tra từ khóa nhanh) để nạp ngữ cảnh dự án.';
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
    if (!isCmd && !isTriv && !isCont && !isSyntheticText(txt)) return true;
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

async function handlePreCompact(payload, sourceEvent = 'PreCompact') {
  if (!recallMod?.saveCompactionCheckpoint) return {};
  const transcriptPath = payload.transcript_path || payload.transcriptPath;
  const steps = readSteps(transcriptPath);
  const snap = extractPreCompactSnapshot(steps);
  const sessionStartedAt = extractSessionStartedAt(steps, transcriptPath);
  const cwd = payload.cwd || payload.workspace_root || payload.project_root || process.cwd();
  const sessionId = String(payload.session_id || payload.sessionId || '');
  const promptText = typeof payload.prompt === 'string' ? payload.prompt : '';
  const compactGuidance = recallMod?.extractCompactGuidance ? recallMod.extractCompactGuidance(promptText) : '';
  const customInstr = typeof payload.custom_instructions === 'string' ? payload.custom_instructions.trim() : '';
  const focusHint = compactGuidance || customInstr;
  await recallMod.saveCompactionCheckpoint({
    cwd,
    sessionId,
    agent: 'claude',
    reason: String(payload.trigger || payload.reason || 'pre-compact'),
    sourceEvent,
    task: snap.task,
    goal: snap.goal,
    userPrompts: snap.userPrompts,
    compactGuidance: focusHint,
    editedFiles: snap.editedFiles,
    tools: snap.tools,
    assistantNotes: snap.assistantNotes,
    commandHighlights: snap.commandHighlights,
    savedObsIds: snap.savedObsIds,
    memorixSessionId: snap.memorixSessionId,
    sessionStartedAt,
    mergeExisting: Boolean(sessionId) || !hasSnapshotActivity(snap),
    preserveTask: true
  });
  return {};
}

async function handlePostCompact(payload) {
  // PostCompact enriches saved checkpoint (if host exposes compact_summary) without emitting unsupported
  // hookSpecificOutput or mutating SessionStart/UserPromptSubmit recall state.
  if (!recallMod?.saveCompactionCheckpoint) return {};
  const hostSummary = typeof payload.compact_summary === 'string'
    ? payload.compact_summary.trim()
    : (typeof payload.summary === 'string' ? payload.summary.trim() : '');
  if (!hostSummary) return {};
  const transcriptPath = payload.transcript_path || payload.transcriptPath;
  const steps = readSteps(transcriptPath);
  let lastCompactIdx = -1;
  let lastCompactStep = null;
  let lastLoadIdx = -1;
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (isCompactionStep(st)) {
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
  const snap = extractPreCompactSnapshot(steps, { beforeLatestCompact: hasNewTranscriptCompact });
  const sessionStartedAt = extractSessionStartedAt(steps, transcriptPath);
  const cwd = payload.cwd || payload.workspace_root || payload.project_root || process.cwd();
  const sessionId = String(payload.session_id || payload.sessionId || '');
  await recallMod.saveCompactionCheckpoint({
    cwd,
    sessionId,
    agent: 'claude',
    reason: 'post-compact-summary',
    sourceEvent: 'PostCompact',
    task: snap.task,
    goal: snap.goal,
    userPrompts: snap.userPrompts,
    editedFiles: snap.editedFiles,
    tools: snap.tools,
    assistantNotes: [...snap.assistantNotes, hostSummary],
    commandHighlights: snap.commandHighlights,
    savedObsIds: snap.savedObsIds,
    memorixSessionId: snap.memorixSessionId,
    sessionStartedAt,
    mergeExisting: true
  });
  return {};
}

async function saveRecoveryCheckpointFromSteps(payload, steps, transcriptPath, reason, sourceEvent, preferMerge = true, beforeLatestCompact = (reason === 'checkpoint-recovery')) {
  if (!recallMod?.saveCompactionCheckpoint) return null;
  const snap = extractPreCompactSnapshot(steps, { beforeLatestCompact: Boolean(beforeLatestCompact) });
  if (!snap.task && !hasSnapshotActivity(snap) && snap.savedObsIds.length === 0 && !snap.memorixSessionId) {
    return snap;
  }
  const cwd = payload.cwd || payload.workspace_root || payload.project_root || process.cwd();
  const sessionId = String(payload.session_id || payload.sessionId || '');
  try {
    await recallMod.saveCompactionCheckpoint({
      cwd,
      sessionId,
      agent: 'claude',
      reason,
      sourceEvent,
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
      mergeExisting: Boolean(preferMerge) || !hasSnapshotActivity(snap),
      preserveTask: true
    });
  } catch {}
  return snap;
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
  const payloadPrompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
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
  const isMicroCompact = lastCompactStep?.subtype === 'microcompact_boundary';
  const sessionId = String(payload.session_id || payload.sessionId || '');
  const preSnap = await saveRecoveryCheckpointFromSteps(
    payload,
    steps,
    transcriptPath,
    'checkpoint-recovery',
    'SessionStart(compact)',
    Boolean(sessionId) || !isMicroCompact,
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

  const lastUserText = payloadPrompt || transcriptLastUserText;
  const isGateFollowUp = recallMod?.isGateFollowUpPrompt
    ? (recallMod.isGateFollowUpPrompt(payloadPrompt) || (!payloadPrompt && recallMod.isGateFollowUpPrompt(lastUserText)))
    : false;
  if (isGateFollowUp) return {};

  // Avoid duplicate post-compact recall if SessionStart(compact) already recalled for this exact boundary/turn,
  // while still letting compaction #2 or an explicit new context-gap user prompt trigger recall.
  const hasUnhandledCompact = (
    lastCompactIdx >= 0
    && compactChanged
    && lastLoadIdx < lastCompactIdx
    && !compactAlreadyHandledBySessionStart
  );

  const syntheticPrompt = (payloadPrompt && isSyntheticText(payloadPrompt)) || (!payloadPrompt && lastUserText && isSyntheticText(lastUserText));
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

  let fallbackTask = '';
  let postPrompt = syntheticPrompt ? transcriptLastUserText : lastUserText;
  if (reason === 'post-compact') {
    const isMicroCompact = lastCompactStep?.subtype === 'microcompact_boundary';
    const sessionId = String(payload.session_id || payload.sessionId || '');
    const preSnap = await saveRecoveryCheckpointFromSteps(
      payload,
      steps,
      transcriptPath,
      'checkpoint-recovery',
      'UserPromptSubmit:post-compact',
      Boolean(sessionId) || !isMicroCompact
    );
    fallbackTask = preSnap?.task || '';
    const postTranscriptTurn = lastUserIdx > lastCompactIdx && !isSyntheticText(transcriptLastUserText)
      ? transcriptLastUserText
      : '';
    postPrompt = (!syntheticPrompt && payloadPrompt) ? payloadPrompt : postTranscriptTurn;
  }
  const out = await buildRecallOutput(payload, {
    reason,
    prompt: postPrompt,
    hookEventName: 'UserPromptSubmit',
    fallbackTask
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
  const toolName = String(payload.tool_name || payload.toolName || '');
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
      const sessionId = String(payload.session_id || payload.sessionId || '');
      try {
        await recallMod.saveCompactionCheckpoint({
          cwd,
          sessionId,
          agent: 'claude',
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
  if (!call || call.name !== 'Bash') return false;
  const cmd = String(call.input?.command || '');
  return /\bmemorix\s+(?:store|remember|session)\b/i.test(cmd);
}

function handleStop(payload) {
  const transcriptPath = payload.transcript_path || payload.transcriptPath;
  const { turnStartIdx, steps } = getCurrentTurn(readSteps(transcriptPath));

  // Ledger enforcement runs before the stop_hook_active/save-reminder path so repeated blocks cannot be swallowed.
  if (recallMod?.evaluateLedgerStop) {
    try {
      const cwd = payload.cwd || payload.workspace_root || payload.project_root || process.cwd();
      const sessionId = String(payload.session_id || payload.sessionId || '');
      if (sessionId) {
        const toolCalls = collectTurnToolCalls(steps);
        const rawTurnText = steps.map((st) => JSON.stringify(st?.message?.content ?? st?.content ?? '')).join('\n').slice(0, 200000);
        const evidence = recallMod.extractEvidenceFromToolCalls
          ? recallMod.extractEvidenceFromToolCalls(toolCalls, { reviewOk: /OK\s*—\s*no issues/i.test(rawTurnText) })
          : null;
        const led = recallMod.evaluateLedgerStop({ cwd, sessionId, agent: 'claude', evidence, turnKey: `turn:${turnStartIdx}` });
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
          : event === 'post-compact'
            ? await handlePostCompact(payload)
            : event === 'post'
              ? await handlePost(payload)
              : handleStop(payload);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

main();
