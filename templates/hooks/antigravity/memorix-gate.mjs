#!/usr/bin/env node
// Event-driven Memorix gate hook for Antigravity CLI:
// - start (PreInvocation): 0ms no-op on normal turns; auto-recalls compact SQLite FTS5 memories ONLY on:
//     (1) session start (skipping pure greetings so real turn 2 still recalls),
//     (2) post-compaction (new CHECKPOINT step in transcript), or
//     (3) context-gap prompt (user reports lost context / asks about prior decisions).
// - post (PostInvocation): emits inline summary whenever a Memorix MCP tool ran.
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
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'sed_file',
  'notebook_edit'
]);

const MEMORIX_LOAD_RE = /(?:^|[_:])memorix_(?:project_context|session_start|search|graph_context)$/;
const MEMORIX_SAVE_RE = /(?:^|[_:])memorix_(?:store|store_reasoning|session_end|resolve)$/;
const MEMORIX_REF_RE = /(?:^|[_:])memorix_(?:store|store_reasoning|session_start|session_end)$/i;
const SYNTHETIC_USER_PREFIX_RE = /^(?:<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|Stop hook blocked termination:|\[CHECK-IN REQUIRED\]|\[Review Gate\]|\[Memorix Gate\]|\[Memorix(?:\s+Recall)?\b|# Resuming from a compaction\b)/i;
const CHECKPOINT_DEBOUNCE_MS = 45_000;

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
  const c = step?.content;
  if (typeof c === 'string') return c.trim();
  if (Array.isArray(c)) {
    return c
      .map((part) => (typeof part === 'string' ? part : part?.text || part?.content || ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return '';
}

function isRealUserTurnStart(step) {
  if (!step || step.type !== 'USER_INPUT') return false;
  if (step.source && step.source !== 'USER_EXPLICIT') return false;
  const text = extractUserText(step);
  if (!text) return false;
  if (recallMod?.isSyntheticPrompt ? recallMod.isSyntheticPrompt(text) : SYNTHETIC_USER_PREFIX_RE.test(text)) return false;
  return true;
}

const INJECTED_RECALL_MARKER_RE = /^(?:(?:<SYSTEM_MESSAGE>|<system-reminder>)\s*)*(?:(?:The following system message was injected by a [^\n]*hook:|[A-Za-z0-9_.:-]+\s+hook\s+additional\s+context:)\s*)?\[Memorix Recall\s*[—-]\s*(?:session-start|post-compact|context-gap)\b/i;

function isInjectedMemorixRecallStep(step) {
  if (!step || step.type !== 'SYSTEM_MESSAGE') return false;
  if (typeof step.content === 'string') return INJECTED_RECALL_MARKER_RE.test(step.content.trimStart());
  if (Array.isArray(step.content)) {
    return step.content.some((p) => {
      const txt = typeof p === 'string' ? p : String(p?.text || p?.content || '');
      return INJECTED_RECALL_MARKER_RE.test(txt.trimStart());
    });
  }
  return false;
}

function isCompactionStep(step) {
  if (!step) return false;
  if (isInjectedMemorixRecallStep(step)) return false;
  if (step.type === 'CHECKPOINT' || step.type === 'CONTEXT_SUMMARY' || step.isCompactSummary === true) return true;
  if (step.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string' && /(?:# Resuming from a compaction|<CONTEXT_SUMMARY>)/i.test(step.content)) return true;
  return false;
}

function getStepCompactSignature(step, idx) {
  if (!step) return '';
  if (recallMod?.getCompactionFingerprint) return recallMod.getCompactionFingerprint(step, idx);
  const raw = typeof step.content === 'string' ? step.content.slice(0, 120) : '';
  return `${step.step_index ?? idx}:${step.created_at ?? ''}:${raw}`;
}

function extractEditedFileFromArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object') return '';
  for (const key of ['Path', 'TargetFile', 'file_path', 'filePath', 'path']) {
    const val = rawArgs[key];
    if (typeof val === 'string') {
      const cleaned = unquoteArg(val).trim();
      if (cleaned) return cleaned;
    }
  }
  return '';
}

function extractAssistantText(step) {
  if (!step || step.type !== 'PLANNER_RESPONSE') return '';
  if (typeof step.content === 'string') return step.content.trim();
  if (Array.isArray(step.content)) {
    return step.content
      .map((p) => (typeof p === 'string' ? p : p?.text || ''))
      .filter(Boolean)
      .join(' ')
      .trim();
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

function normalizeAgyInput(args) {
  const inp = {};
  if (!args || typeof args !== 'object') return inp;
  for (const k of ['Path', 'TargetFile', 'file_path', 'filePath', 'path']) {
    if (typeof args[k] === 'string' && args[k].trim()) {
      inp.file_path = unquoteArg(args[k]);
      break;
    }
  }
  const cmd = args.CommandLine ?? args.command ?? args.cmd;
  if (typeof cmd === 'string' && cmd.trim()) inp.command = unquoteArg(cmd);
  return inp;
}

function collectAgyToolCalls(fullSteps, fromIdx) {
  const calls = [];
  let seq = 0;
  for (let i = Math.max(0, fromIdx); i < fullSteps.length; i++) {
    const st = fullSteps[i];
    const tcs = extractToolCalls(st);
    for (let pos = 0; pos < tcs.length; pos++) {
      seq += 1;
      const call = tcs[pos];
      const rawResp = String(findToolResponseRaw(fullSteps, i, pos) || '');
      calls.push({
        seq,
        name: call.name,
        input: normalizeAgyInput(call.args),
        resultText: rawResp,
        isError: /(?:^|\n)\s*(?:Exit code|exit status|Command failed):[^\n]*\b[1-9]\d*\b/i.test(rawResp)
      });
    }
  }
  return calls;
}

async function computePromptAnchorInfo(payload, steps, lastUserIdx, lastUserText, sessionId, turnKey) {
  if (!recallMod?.captureRealPrompt || !sessionId) return null;
  try {
    const cwd = resolvePayloadCwd(payload, []);
    // The current prompt is not in the transcript yet; the pending plan is the last assistant message anywhere.
    const assistantText = extractLastAssistantBefore(steps, steps.length);
    const cap = recallMod.captureRealPrompt({ cwd, sessionId, agent: 'antigravity', prompt: lastUserText, assistantText, perStepMode: true, turnKey });
    if (!cap) return null;
    let bg = '';
    if (!cap.repeated && recallMod.recallBackgroundForPrompt) {
      try {
        bg = await recallMod.recallBackgroundForPrompt({ cwd, sessionId, prompt: lastUserText, agent: 'antigravity', commit: false });
      } catch {}
    }
    return { anchor: cap.anchor, bg, repeated: Boolean(cap.repeated) };
  } catch {
    return null;
  }
}

function agyInject(text) {
  return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
}

function extractSessionStartedAt(steps, transcriptPath) {
  for (const st of steps) {
    if (!st) continue;
    const rawTs = st.created_at || st.timestamp;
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

function findToolResponseRaw(steps, plannerIdx, toolPos) {
  let seenGeneric = 0;
  for (let j = plannerIdx + 1; j < steps.length; j++) {
    const st = steps[j];
    if (!st) continue;
    if (st.type === 'PLANNER_RESPONSE' || st.type === 'USER_INPUT') break;
    if (st.type === 'GENERIC') {
      if (seenGeneric === toolPos) return typeof st.content === 'string' ? st.content : '';
      seenGeneric += 1;
    }
  }
  return '';
}

function extractSessionSnapshot(steps, afterIdx = -1) {
  let lastRealTask = '';
  let goal = '';
  const userPrompts = [];
  const editedFiles = [];
  const tools = [];
  const commandHighlights = [];
  const assistantNotes = [];
  const savedObsIds = [];
  let memorixSessionId = '';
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
        lastRealTask = txt;
        if (i > afterIdx) {
          if (!goal) goal = txt;
          if (!userPrompts.includes(txt)) userPrompts.push(txt);
        }
      }
    }
    const calls = extractToolCalls(st);
    if (recallMod?.extractMemorixRefsFromText) {
      for (let pos = 0; pos < calls.length; pos++) {
        const call = calls[pos];
        if (!call.isMemorix || !MEMORIX_REF_RE.test(call.name)) continue;
        const rawResp = findToolResponseRaw(steps, i, pos);
        if (rawResp) {
          const refs = recallMod.extractMemorixRefsFromText(rawResp, call.name);
          for (const idNum of refs.obsIds) {
            if (!savedObsIds.includes(idNum)) savedObsIds.push(idNum);
          }
          if (refs.memorixSessionId) memorixSessionId = refs.memorixSessionId;
        }
      }
    }
    if (i <= afterIdx) continue;
    const note = extractAssistantText(st);
    if (note && note.length >= 20) assistantNotes.push(note);
    for (const call of calls) {
      seq += 1;
      if (call.name) tools.push(call.name);
      if (EDIT_TOOLS.has(call.name)) {
        lastEditSeq = seq;
        const fp = extractEditedFileFromArgs(call.args);
        if (fp) editedFiles.push(fp);
      }
      if (/^(?:run_command|bash|powershell)$/i.test(call.name)) {
        const cmd = unquoteArg(String(call.args?.CommandLine || call.args?.command || call.args?.cmd || ''));
        if (cmd) commandHighlights.push(cmd);
      }
      if (MEMORIX_SAVE_RE.test(call.name) || isCliMemorixSave(call)) {
        lastSaveSeq = seq;
      }
    }
  }

  return {
    task: lastRealTask,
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
    const isSynth = recallMod?.isSyntheticPrompt ? recallMod.isSyntheticPrompt(txt) : SYNTHETIC_USER_PREFIX_RE.test(txt);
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

function unquoteArg(val) {
  if (typeof val !== 'string') return '';
  try {
    const parsed = JSON.parse(val);
    return typeof parsed === 'string' ? parsed : val;
  } catch {
    return val.replace(/^"|"$/g, '');
  }
}

function extractToolCalls(step) {
  if (!step || !Array.isArray(step.tool_calls)) return [];
  return step.tool_calls.map((c) => {
    const rawName = String(c?.name || c?.toolName || '');
    const rawArgs = c?.args ?? c?.arguments ?? c?.input ?? {};
    if (rawName === 'call_mcp_tool') {
      const serverName = unquoteArg(rawArgs.ServerName);
      const toolName = unquoteArg(rawArgs.ToolName);
      if (toolName) {
        return {
          name: toolName,
          isMemorix: serverName === 'memorix' || /^memorix_/.test(toolName),
          args: rawArgs
        };
      }
    }
    return {
      name: rawName,
      isMemorix: /(?:^|[_:])memorix_/.test(rawName),
      args: rawArgs
    };
  });
}

function getSessionHash(payload, transcriptPath) {
  const sessionKey = String(
    payload.conversationId || payload.session_id || payload.sessionId || payload.conversation_id || transcriptPath || ''
  );
  if (!sessionKey) return '';
  return crypto.createHash('sha1').update(`antigravity:${sessionKey}`).digest('hex').slice(0, 16);
}

function readGateState(hash) {
  if (!hash) {
    return {
      seenStart: false,
      lastCompactIdx: -1,
      lastCompactSig: '',
      lastContextGapUserIdx: -2,
      lastContextGapPromptHash: '',
      lastContextGapPendingFlush: false,
      lastAnchorPromptHash: '',
      lastAnchorUserIdx: -2
    };
  }
  const statePath = path.join(os.tmpdir(), `memorix-gate-state-${hash}.json`);
  const legacyMarker = path.join(os.tmpdir(), `memorix-gate-${hash}.seen`);
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return {
        seenStart: Boolean(parsed?.seenStart),
        lastCompactIdx: Number.isInteger(parsed?.lastCompactIdx) ? parsed.lastCompactIdx : -1,
        lastCompactSig: typeof parsed?.lastCompactSig === 'string' ? parsed.lastCompactSig : '',
        lastContextGapUserIdx: Number.isInteger(parsed?.lastContextGapUserIdx) ? parsed.lastContextGapUserIdx : -2,
        lastContextGapPromptHash: typeof parsed?.lastContextGapPromptHash === 'string' ? parsed.lastContextGapPromptHash : '',
        lastContextGapPendingFlush: Boolean(parsed?.lastContextGapPendingFlush),
        lastAnchorPromptHash: typeof parsed?.lastAnchorPromptHash === 'string' ? parsed.lastAnchorPromptHash : '',
        lastAnchorUserIdx: Number.isInteger(parsed?.lastAnchorUserIdx) ? parsed.lastAnchorUserIdx : -2
      };
    }
  } catch {}
  return {
    seenStart: fs.existsSync(legacyMarker),
    lastCompactIdx: -1,
    lastCompactSig: '',
    lastContextGapUserIdx: -2,
    lastContextGapPromptHash: '',
    lastContextGapPendingFlush: false,
    lastAnchorPromptHash: '',
    lastAnchorUserIdx: -2
  };
}

function writeGateState(hash, state) {
  if (!hash) return;
  const statePath = path.join(os.tmpdir(), `memorix-gate-state-${hash}.json`);
  try { fs.writeFileSync(statePath, JSON.stringify(state), 'utf8'); } catch {}
}

function cleanToolResponse(content) {
  if (typeof content !== 'string' || !content.trim()) return [];
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(?:Created|Completed) At:\s/i.test(l));
  return lines.slice(0, 4).map((l) => (l.length > 160 ? `${l.slice(0, 157)}...` : l));
}

function findToolResponseLines(steps, plannerIdx, toolPos) {
  let seenGeneric = 0;
  for (let j = plannerIdx + 1; j < steps.length; j++) {
    const st = steps[j];
    if (!st) continue;
    if (st.type === 'PLANNER_RESPONSE' || st.type === 'USER_INPUT') break;
    if (st.type === 'GENERIC') {
      if (seenGeneric === toolPos) return cleanToolResponse(st.content);
      seenGeneric += 1;
    }
  }
  return [];
}

async function handlePost(payload) {
  const transcriptPath = payload.transcriptPath || payload.transcript_path;
  const steps = readSteps(transcriptPath);
  if (steps.length === 0) return {};

  const hash = getSessionHash(payload, transcriptPath);
  const cursorFile = hash ? path.join(os.tmpdir(), `memorix-gate-post-${hash}.cursor`) : '';

  let startIdx = 0;
  if (cursorFile && fs.existsSync(cursorFile)) {
    const prev = Number.parseInt(fs.readFileSync(cursorFile, 'utf8').trim(), 10);
    if (Number.isFinite(prev) && prev >= 0 && prev <= steps.length) startIdx = prev;
  } else {
    for (let i = steps.length - 1; i >= 0; i--) {
      if (isRealUserTurnStart(steps[i])) {
        startIdx = i + 1;
        break;
      }
    }
  }

  if (cursorFile) {
    try { fs.writeFileSync(cursorFile, String(steps.length), 'utf8'); } catch {}
  }

  // In-flight bounded checkpoint capture so auto-compact mid-turn never discards unsaved edits/progress.
  if (recallMod?.saveCompactionCheckpoint) {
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
    if (snap.hasUnsavedEdits && snap.lastEditSeq > 0) {
      const ckptMetaPath = hash ? path.join(os.tmpdir(), `memorix-gate-ckpt-${hash}.json`) : '';
      let prevMeta = { lastEditSeq: -1, lastFilesSig: '', lastAt: 0, lastCompactIdx: -1, lastCompactSig: '' };
      if (ckptMetaPath && fs.existsSync(ckptMetaPath)) {
        try { prevMeta = JSON.parse(fs.readFileSync(ckptMetaPath, 'utf8')) || prevMeta; } catch {}
      }
      const compactionReset = lastCompactIdx !== (prevMeta.lastCompactIdx ?? -1)
        || (compactSig && prevMeta.lastCompactSig && compactSig !== prevMeta.lastCompactSig)
        || snap.lastEditSeq < (prevMeta.lastEditSeq ?? -1);
      if (compactionReset) {
        prevMeta = { lastEditSeq: -1, lastFilesSig: '', lastAt: 0, lastCompactIdx, lastCompactSig: compactSig };
      }
      const filesSig = snap.editedFiles.join('|');
      const now = Date.now();
      const shouldFlush = snap.lastEditSeq > prevMeta.lastEditSeq
        && (filesSig !== prevMeta.lastFilesSig || (now - (prevMeta.lastAt || 0)) >= CHECKPOINT_DEBOUNCE_MS);
      if (shouldFlush) {
        const hasNewTaskInEpoch = lastCompactIdx >= 0 && hasEpochRealTask(steps.slice(lastCompactIdx + 1));
        const resetForNewTask = compactionReset && hasNewTaskInEpoch;
        const sessionId = String(payload.conversationId || payload.session_id || payload.sessionId || payload.conversation_id || '');
        const cwd = resolvePayloadCwd(payload, snap.editedFiles);
        await recallMod.saveCompactionCheckpoint({
          cwd,
          sessionId,
          agent: 'antigravity',
          reason: 'in-flight-checkpoint',
          sourceEvent: 'PostInvocation',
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
              lastEditSeq: snap.lastEditSeq,
              lastFilesSig: filesSig,
              lastAt: now,
              lastCompactIdx,
              lastCompactSig: compactSig
            }), 'utf8');
          } catch {}
        }
      }
    }
  }

  const entries = [];
  let turnHasMemorixRef = false;
  for (let i = startIdx; i < steps.length; i++) {
    const calls = extractToolCalls(steps[i]);
    for (let pos = 0; pos < calls.length; pos++) {
      const call = calls[pos];
      if (!call.isMemorix) continue;
      if (MEMORIX_REF_RE.test(call.name)) turnHasMemorixRef = true;
      const respLines = findToolResponseLines(steps, i, pos);
      const shortName = call.name.replace(/^mcp_memorix_/, '');
      const header = `> **Memorix** \`${shortName}\``;
      const body = respLines.length > 0 ? respLines.map((l) => `> ${l}`).join('\n') : '> *(executed)*';
      entries.push(`${header}\n${body}`);
    }
  }
  if (turnHasMemorixRef && recallMod?.saveCompactionCheckpoint) {
    let lastCompactIdx = -1;
    for (let i = steps.length - 1; i >= 0; i--) {
      if (isCompactionStep(steps[i])) {
        lastCompactIdx = i;
        break;
      }
    }
    const fullSnap = extractSessionSnapshot(steps, lastCompactIdx);
    const hasRealNewTaskTurn = lastCompactIdx >= 0 && hasEpochRealTask(steps.slice(lastCompactIdx + 1));
    const hasNewEpochContext = hasRealNewTaskTurn;
    if (fullSnap.savedObsIds.length > 0 || fullSnap.memorixSessionId) {
      const sessionId = String(payload.conversationId || payload.session_id || payload.sessionId || payload.conversation_id || '');
      const cwd = resolvePayloadCwd(payload, fullSnap.editedFiles);
      try {
        await recallMod.saveCompactionCheckpoint({
          cwd,
          sessionId,
          agent: 'antigravity',
          reason: 'memorix-ref',
          sourceEvent: 'PostInvocation',
          task: fullSnap.task,
          goal: fullSnap.goal,
          userPrompts: fullSnap.userPrompts,
          editedFiles: fullSnap.editedFiles,
          tools: fullSnap.tools,
          assistantNotes: fullSnap.assistantNotes,
          commandHighlights: fullSnap.commandHighlights,
          savedObsIds: fullSnap.savedObsIds,
          memorixSessionId: fullSnap.memorixSessionId,
          sessionStartedAt: extractSessionStartedAt(steps, transcriptPath),
          mergeExisting: !hasNewEpochContext,
          preserveTask: hasNewEpochContext
        });
      } catch {}
    }
  }

  if (entries.length === 0) return {};
  const useLegacyUserMarkdown = process.env.MEMORIX_GATE_AGY_USER_MARKDOWN === '1' || process.env.MEMORIX_GATE_AGY_USER_MARKDOWN === 'true';
  return {
    injectSteps: [{
      systemMessage: useLegacyUserMarkdown
        ? { systemMessage: '', metadata: { user_markdown: entries.join('\n>\n') } }
        : { systemMessage: entries.join('\n\n') }
    }]
  };
}

function getFallbackStartText(reason) {
  if (recallMod?.buildFallbackReminder) {
    return recallMod.buildFallbackReminder({ reason, includeAppBindHint: true });
  }
  return '[Memorix] Đầu session mới: hãy gọi MCP tool `memorix_search({ query: "<từ khóa task>" })` (hybrid semantic + FTS5; hoặc thêm `quality: "fast"` nếu chỉ cần tra từ khóa nhanh; nếu chạy trên Antigravity App và báo lỗi chưa nhận diện được git project/workspace root, gọi `memorix_session_start({ projectRoot: "<workspace>" })` trước).';
}

function resolvePayloadCwd(payload, editedFiles = []) {
  if (typeof payload.cwd === 'string' && payload.cwd.trim()) return payload.cwd.trim();
  if (typeof payload.workspaceRoot === 'string' && payload.workspaceRoot.trim()) return payload.workspaceRoot.trim();
  if (typeof payload.projectRoot === 'string' && payload.projectRoot.trim()) return payload.projectRoot.trim();
  if (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string' && payload.workspacePaths[0].trim()) {
    return payload.workspacePaths[0].trim();
  }
  for (let i = editedFiles.length - 1; i >= 0; i--) {
    const fp = editedFiles[i];
    if (fp && path.isAbsolute(fp)) {
      let cur = path.dirname(fp);
      for (let d = 0; d < 10; d++) {
        if (fs.existsSync(path.join(cur, '.git'))) return cur;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      if (fs.existsSync(path.dirname(fp))) return path.dirname(fp);
    }
  }
  return process.cwd();
}

async function handleStart(payload) {
  const transcriptPath = payload.transcriptPath || payload.transcript_path;
  const steps = readSteps(transcriptPath);

  let lastUserIdx = -1;
  const realUserTurnIndices = [];
  let transcriptLastUserText = '';
  let lastCompactIdx = -1;
  let lastCompactStep = null;
  let lastLoadIdx = -1;

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (isRealUserTurnStart(st)) {
      lastUserIdx = i;
      realUserTurnIndices.push(i);
      transcriptLastUserText = extractUserText(st);
    }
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

  const cleanText = (raw) => (recallMod?.cleanUserPromptText ? recallMod.cleanUserPromptText(raw) : String(raw || '').trim());
  const payloadPrompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
  const cleanPayloadPrompt = cleanText(payloadPrompt);
  const cleanTranscriptPrompt = cleanText(transcriptLastUserText);
  const tailStepAfterUser = lastUserIdx >= 0 && lastUserIdx < steps.length - 1 ? steps[steps.length - 1] : null;
  const lastUserTurnEnded = Boolean(
    cleanPayloadPrompt
    && tailStepAfterUser
    && tailStepAfterUser.type === 'PLANNER_RESPONSE'
    && extractToolCalls(tailStepAfterUser).length === 0
  );
  const hasFreshPayloadPrompt = Boolean(cleanPayloadPrompt && (cleanPayloadPrompt !== cleanTranscriptPrompt || lastUserTurnEnded));
  const lastUserText = payloadPrompt || transcriptLastUserText;
  const cleanCurrentPrompt = hasFreshPayloadPrompt ? cleanPayloadPrompt : (cleanTranscriptPrompt || cleanPayloadPrompt);

  const sessionId = String(payload.conversationId || payload.session_id || payload.sessionId || payload.conversation_id || '');
  const hash = getSessionHash(payload, transcriptPath);
  const state = readGateState(hash);
  const compactSig = lastCompactIdx >= 0 ? getStepCompactSignature(lastCompactStep, lastCompactIdx) : '';
  const isTruncatedCompact = lastCompactIdx >= 0 && state.lastCompactIdx >= 0 && (state.lastCompactIdx >= steps.length || lastCompactIdx < state.lastCompactIdx);
  const compactChanged = Boolean(
    lastCompactIdx > state.lastCompactIdx
    || isTruncatedCompact
    || (compactSig && state.lastCompactSig && compactSig !== state.lastCompactSig)
  );
  const hasUnhandledCompact = Boolean(
    lastCompactIdx >= 0
    && lastLoadIdx < lastCompactIdx
    && compactChanged
  );

  const isCompactText = (val) => Boolean(
    val && (recallMod?.isCompactCommandPrompt ? recallMod.isCompactCommandPrompt(val) : /^\/compact(?:\s|$)/i.test(cleanText(val)))
  );
  const isFreshCompactCommand = isCompactText(payloadPrompt)
    || (!payloadPrompt && lastUserIdx > lastCompactIdx && isCompactText(transcriptLastUserText));
  if (!hasUnhandledCompact && isFreshCompactCommand && recallMod?.saveCompactionCheckpoint) {
    const snap = extractPreCompactSnapshot(steps);
    const guidance = recallMod?.extractCompactGuidance ? recallMod.extractCompactGuidance(lastUserText) : '';
    if (snap.task || guidance || hasSnapshotActivity(snap) || snap.savedObsIds.length > 0 || snap.memorixSessionId) {
      const cwd = resolvePayloadCwd(payload, snap.editedFiles);
      await recallMod.saveCompactionCheckpoint({
        cwd,
        sessionId,
        agent: 'antigravity',
        reason: 'manual-compact',
        sourceEvent: 'PreInvocation:/compact',
        task: snap.task,
        goal: snap.goal,
        userPrompts: snap.userPrompts,
        compactGuidance: guidance,
        editedFiles: snap.editedFiles,
        tools: snap.tools,
        assistantNotes: snap.assistantNotes,
        commandHighlights: snap.commandHighlights,
        savedObsIds: snap.savedObsIds,
        memorixSessionId: snap.memorixSessionId,
        sessionStartedAt: extractSessionStartedAt(steps, transcriptPath),
        mergeExisting: Boolean(sessionId) || !hasSnapshotActivity(snap),
        preserveTask: true
      });
    }
    return {};
  }

  const isGateFollowUp = recallMod?.isGateFollowUpPrompt
    ? recallMod.isGateFollowUpPrompt(lastUserText)
    : /^(?:Stop hook blocked termination:|\[CHECK-IN REQUIRED\]|\[Review Gate\]|\[Memorix Gate\])/i.test(lastUserText);
  if (isGateFollowUp) return {};

  const isSynthetic = recallMod?.isSyntheticPrompt ? recallMod.isSyntheticPrompt(lastUserText) : SYNTHETIC_USER_PREFIX_RE.test(lastUserText);
  if (isSynthetic && !hasUnhandledCompact) return {};

  const isTrivial = recallMod?.isTrivialPrompt ? recallMod.isTrivialPrompt(lastUserText) : false;
  const isContextGap = !isSynthetic && (recallMod?.isContextGapPrompt ? recallMod.isContextGapPrompt(lastUserText) : false);
  const anchorTurnKey = `u${lastUserIdx + (hasFreshPayloadPrompt ? 1 : 0)}`;
  const anchorInfo = (!isSynthetic && lastUserText && sessionId)
    ? await computePromptAnchorInfo(payload, steps, lastUserIdx, lastUserText, sessionId, anchorTurnKey)
    : null;
  // Antigravity PreInvocation fires on every model step of a turn; keep the goal anchor to once per user prompt.
  const anchorTurnIdx = lastUserIdx >= 0 ? lastUserIdx : -1;

  const promptHash = cleanCurrentPrompt
    ? crypto.createHash('sha1').update(cleanCurrentPrompt).digest('hex').slice(0, 12)
    : '';
  const shouldInjectAnchor = Boolean(anchorInfo && (promptHash ? state.lastAnchorPromptHash !== promptHash : anchorTurnIdx >= 0 && state.lastAnchorUserIdx !== anchorTurnIdx));

  const alreadyLoadedThisTurn = !hasFreshPayloadPrompt && lastUserIdx >= 0 && lastLoadIdx > lastUserIdx;
  const realUserTurnsAfterLastGap = state.lastContextGapUserIdx >= -1
    ? realUserTurnIndices.filter((idx) => idx > state.lastContextGapUserIdx).length
    : 0;
  const samePendingGap = Boolean(
    isContextGap
    && state.lastContextGapPendingFlush
    && promptHash
    && promptHash === state.lastContextGapPromptHash
    && realUserTurnsAfterLastGap <= 1
    && !lastUserTurnEnded
  );
  const sameFlushedGap = Boolean(
    isContextGap
    && !hasFreshPayloadPrompt
    && lastUserIdx >= 0
    && state.lastContextGapUserIdx === lastUserIdx
    && promptHash
    && promptHash === state.lastContextGapPromptHash
  );
  const alreadyHandledGap = samePendingGap || sameFlushedGap;

  let reason = '';
  if (hasUnhandledCompact) {
    reason = 'post-compact';
  } else if (!state.seenStart && lastLoadIdx === -1) {
    if (isTrivial) return {};
    reason = 'session-start';
  } else if (isContextGap && promptHash && !alreadyHandledGap && !alreadyLoadedThisTurn) {
    reason = 'context-gap';
  } else {
    const compactAlreadyHandledInTranscript = Boolean(
      lastCompactIdx >= 0 && compactChanged && lastLoadIdx >= lastCompactIdx
    );
    const nextSeenStart = state.seenStart || lastLoadIdx >= 0;
    const needsSigBackfill = Boolean(compactSig && !state.lastCompactSig && lastCompactIdx === state.lastCompactIdx);
    const nextCompactIdx = (compactAlreadyHandledInTranscript || isTruncatedCompact) && lastCompactIdx >= 0
      ? lastCompactIdx
      : (lastCompactIdx >= 0 && state.lastCompactIdx === -1 && compactAlreadyHandledInTranscript ? lastCompactIdx : state.lastCompactIdx);
    const nextCompactSig = (compactAlreadyHandledInTranscript || needsSigBackfill || isTruncatedCompact)
      ? (compactSig || state.lastCompactSig)
      : state.lastCompactSig;
    if (samePendingGap && !hasFreshPayloadPrompt && lastUserIdx >= 0) {
      // Transition pre-flush payload dedup lock to the flushed USER_INPUT transcript index
      writeGateState(hash, {
        ...state,
        seenStart: nextSeenStart,
        lastCompactIdx: lastCompactIdx >= 0 ? lastCompactIdx : state.lastCompactIdx,
        lastCompactSig: compactSig || state.lastCompactSig,
        lastContextGapUserIdx: lastUserIdx,
        lastContextGapPendingFlush: false
      });
    } else if (
      nextSeenStart !== state.seenStart
      || nextCompactIdx !== state.lastCompactIdx
      || nextCompactSig !== state.lastCompactSig
      || (!isContextGap && (state.lastContextGapPromptHash || state.lastContextGapPendingFlush || needsSigBackfill || isTruncatedCompact))
    ) {
      writeGateState(hash, {
        ...state,
        seenStart: nextSeenStart,
        lastCompactIdx: nextCompactIdx,
        lastCompactSig: nextCompactSig,
        lastContextGapUserIdx: !isContextGap ? -2 : state.lastContextGapUserIdx,
        lastContextGapPromptHash: !isContextGap ? '' : state.lastContextGapPromptHash,
        lastContextGapPendingFlush: !isContextGap ? false : state.lastContextGapPendingFlush
      });
    }
    if (shouldInjectAnchor) {
      const text = [anchorInfo.anchor, anchorInfo.bg].filter(Boolean).join('\n');
      if (text) {
        writeGateState(hash, { ...readGateState(hash), lastAnchorPromptHash: promptHash, lastAnchorUserIdx: anchorTurnIdx });
        return agyInject(text);
      }
    }
    return {};
  }

  const nextState = {
    seenStart: reason !== 'post-compact' ? true : state.seenStart,
    lastCompactIdx: lastCompactIdx >= 0 ? lastCompactIdx : state.lastCompactIdx,
    lastCompactSig: compactSig || state.lastCompactSig,
    lastContextGapUserIdx: isContextGap ? lastUserIdx : -2,
    lastContextGapPromptHash: isContextGap ? promptHash : '',
    lastContextGapPendingFlush: Boolean(isContextGap && hasFreshPayloadPrompt),
    lastAnchorPromptHash: shouldInjectAnchor ? promptHash : state.lastAnchorPromptHash,
    lastAnchorUserIdx: shouldInjectAnchor ? anchorTurnIdx : state.lastAnchorUserIdx
  };
  writeGateState(hash, nextState);

  const snapForCwd = extractSessionSnapshot(steps, -1);
  const cwd = resolvePayloadCwd(payload, snapForCwd.editedFiles);
  const preSnap = reason === 'post-compact' ? extractPreCompactSnapshot(steps, { beforeLatestCompact: true }) : null;
  const preSnapTask = preSnap?.task || '';
  if (reason === 'post-compact' && recallMod?.saveCompactionCheckpoint && preSnap) {
    if (preSnap.task || hasSnapshotActivity(preSnap) || preSnap.savedObsIds.length > 0 || preSnap.memorixSessionId) {
      try {
        await recallMod.saveCompactionCheckpoint({
          cwd,
          sessionId,
          agent: 'antigravity',
          reason: 'checkpoint-recovery',
          sourceEvent: 'PreInvocation:CHECKPOINT',
          task: preSnap.task,
          goal: preSnap.goal,
          userPrompts: preSnap.userPrompts,
          editedFiles: preSnap.editedFiles,
          tools: preSnap.tools,
          assistantNotes: preSnap.assistantNotes,
          commandHighlights: preSnap.commandHighlights,
          savedObsIds: preSnap.savedObsIds,
          memorixSessionId: preSnap.memorixSessionId,
          sessionStartedAt: extractSessionStartedAt(steps, transcriptPath),
          mergeExisting: Boolean(sessionId) || !hasSnapshotActivity(preSnap),
          preserveTask: true
        });
      } catch {}
    }
  }
  const compactGuidance = isCompactText(lastUserText)
    ? (recallMod?.extractCompactGuidance ? recallMod.extractCompactGuidance(lastUserText) : '')
    : '';
  const isContPrompt = recallMod?.isContinuationPrompt ? recallMod.isContinuationPrompt(lastUserText) : false;
  const hasPostCompactTranscriptTurn = lastUserIdx > lastCompactIdx;
  const freshPostCompactTranscriptPrompt = (
    hasPostCompactTranscriptTurn
    && cleanTranscriptPrompt
    && !isCompactText(cleanTranscriptPrompt)
    && !recallMod?.isContinuationPrompt?.(cleanTranscriptPrompt)
    && !recallMod?.isTrivialPrompt?.(cleanTranscriptPrompt)
    && !recallMod?.isSyntheticPrompt?.(cleanTranscriptPrompt)
  ) ? cleanTranscriptPrompt : '';
  const isWeakPostPrompt = isSynthetic || isCompactText(lastUserText) || isTrivial || isContPrompt;
  const recallPrompt = reason === 'post-compact'
    ? (compactGuidance || (!isWeakPostPrompt && (hasFreshPayloadPrompt || hasPostCompactTranscriptTurn) ? cleanCurrentPrompt : freshPostCompactTranscriptPrompt))
    : lastUserText;
  const recallFallbackTask = reason === 'post-compact' ? preSnapTask : '';
  let messageText = '';
  let recalled = null;
  if (recallMod?.recallProjectMemories && process.env.MEMORIX_AUTO_RECALL !== '0') {
    try {
      recalled = await recallMod.recallProjectMemories({
        cwd,
        prompt: recallPrompt,
        fallbackTask: recallFallbackTask,
        reason,
        sessionId,
        agent: 'antigravity'
      });
      if (recalled?.ok && recalled.text) {
        messageText = recalled.text;
      }
    } catch {}
  }

  if (!messageText) {
    if (reason === 'post-compact' && recalled && !recalled.ok && recalled.reason === 'empty') {
      messageText = anchorInfo?.anchor ? agyInject(anchorInfo.anchor) : {};
      if (anchorInfo?.anchor) return messageText;
      return {};
    }
    messageText = getFallbackStartText(reason);
  }
  if (shouldInjectAnchor && anchorInfo?.anchor) messageText = `${messageText}\n\n${anchorInfo.anchor}`;
  if (!nextState.seenStart) {
    writeGateState(hash, { ...nextState, seenStart: true });
  }

  const useLegacyUserMarkdown = process.env.MEMORIX_GATE_AGY_USER_MARKDOWN === '1' || process.env.MEMORIX_GATE_AGY_USER_MARKDOWN === 'true';
  const count = recalled?.totalCount ?? ((recalled?.matchedCount || 0) + (recalled?.recentCount || 0) + (recalled?.profileCount || 0));
  const legacyBanner = recalled?.ok
    ? `> **Memorix** \`${reason}\` — đã tự động nạp ${count} ký ức (${recalled.elapsedMs}ms)`
    : reason === 'post-compact'
      ? '> **Memorix** `post-compact` — đã nhắc tra lại ký ức đúng task (`memorix_search`)'
      : `> **Memorix** \`${reason}\` — đã nhắc nạp ngữ cảnh dự án (\`memorix_search\` / \`memorix_project_context\`)`;

  return {
    injectSteps: [{
      systemMessage: useLegacyUserMarkdown
        ? { systemMessage: messageText, metadata: { user_markdown: legacyBanner } }
        : { systemMessage: messageText }
    }]
  };
}

function isCliMemorixSave(call) {
  if (!call || !/^(?:run_command|bash|powershell)$/i.test(call.name)) return false;
  const cmd = String(call.args?.CommandLine || call.args?.command || call.args?.cmd || '');
  return /\bmemorix\s+(?:store|remember|session)\b/i.test(cmd);
}

function handleStop(payload) {
  const transcriptPath = payload.transcriptPath || payload.transcript_path;
  const fullSteps = readSteps(transcriptPath);
  const { turnStartIdx, steps } = getCurrentTurn(fullSteps);

  if (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') {
    return {};
  }
  // Ledger enforcement runs before the continuationActive/save-reminder path so repeated blocks cannot be swallowed.
  if (recallMod?.evaluateLedgerStop) {
    try {
      const sessionId = String(payload.conversationId || payload.session_id || payload.sessionId || payload.conversation_id || '');
      if (sessionId) {
        const cwd = resolvePayloadCwd(payload, extractSessionSnapshot(steps, -1).editedFiles);
        const toolCalls = collectAgyToolCalls(fullSteps, turnStartIdx >= 0 ? turnStartIdx : 0);
        const rawTurnText = fullSteps.slice(Math.max(0, turnStartIdx))
          .map((st) => String(st?.content ?? JSON.stringify(st?.tool_calls ?? '')))
          .join('\n')
          .slice(0, 200000);
        const evidence = recallMod.extractEvidenceFromToolCalls
          ? recallMod.extractEvidenceFromToolCalls(toolCalls, { reviewOk: /OK\s*—\s*no issues/i.test(rawTurnText) })
          : null;
        const led = recallMod.evaluateLedgerStop({ cwd, sessionId, agent: 'antigravity', evidence, turnKey: `turn:${turnStartIdx}` });
        if (led?.block) return { decision: 'continue', reason: led.reason };
        if (led?.escalated && led.statusText) return agyInject(led.statusText);
      }
    } catch {}
  }
  if (payload.continuationActive === true) {
    return {};
  }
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
    decision: 'continue',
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
        ? await handlePost(payload)
        : handleStop(payload);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

main();
