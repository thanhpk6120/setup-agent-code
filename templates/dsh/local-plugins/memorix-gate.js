// DSH local Cordis plugin: Memorix Gate.
// Saves bounded checkpoints before compaction/edits and injects project memories
// on session start, after compaction, or when the prompt signals a context gap.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const name = 'memorix-gate';
export const inject = ['tools'];

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_CANDIDATE_DIRS = [
  path.join(PLUGIN_DIR, '..', 'hooks'),
  path.join(PLUGIN_DIR, '..', '..', 'hooks', 'common'),
  PLUGIN_DIR
];
const EDIT_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor']);
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'shell', 'run_command', 'powershell']);
const MEMORIX_SAVE_TOOLS = new Set([
  'store',
  'store_reasoning',
  'session_end',
  'resolve',
  'add_observations',
  'create_entities',
  'create_relations',
  'delete_entities',
  'delete_observations',
  'delete_relations'
]);
const MEMORIX_LOAD_TOOLS = new Set(['project_context', 'session_start', 'search', 'graph_context', 'context_pack']);
const CHECKPOINT_DEBOUNCE_MS = 45_000;
const POST_COMPACT_RECALL_MAX_CHARS = 12_500;
const MAX_RECALL_CHARS = 13_000;
const MAX_REMINDER_CHARS = 2_000;

let _recallPromise = null;

function findRecallModule() {
  for (const dir of MODULE_CANDIDATE_DIRS) {
    const candidate = path.join(dir, 'memorix-recall.mjs');
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

function loadRecallMod() {
  if (!_recallPromise) {
    const candidate = findRecallModule();
    if (!candidate) {
      _recallPromise = Promise.resolve(null);
    } else {
      _recallPromise = import(pathToFileURL(candidate).href).catch(() => null);
    }
  }
  return _recallPromise;
}

function envFlag(name) {
  const value = String(process.env[name] || '').trim().toLowerCase();
  return value === '1' || value === 'true';
}

function isDisabledGate() {
  return process.env.MEMORIX_GATE_ENABLED === '0'
    || envFlag('REVIEW_GATE_READONLY')
    || envFlag('REVIEW_GATE_WORKER')
    || envFlag('REVIEW_GATE_SKIP');
}

function getWorkingDirectory(ctx, agent) {
  try {
    const service = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : ctx.workingDirectory;
    if (service && typeof service.get === 'function' && agent?.session) {
      const dir = service.get(agent.session);
      if (typeof dir === 'string' && dir.trim()) return path.resolve(dir);
    }
    if (typeof agent?.session?.header?.cwd === 'string' && agent.session.header.cwd.trim()) {
      return path.resolve(agent.session.header.cwd);
    }
  } catch {}
  return process.cwd();
}

function extractText(raw) {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw.map((x) => extractText(x)).filter(Boolean).join('\n');
  if (raw && typeof raw === 'object') {
    if (raw.content !== undefined) return extractText(raw.content);
    if (raw.output !== undefined) return extractText(raw.output);
    if (typeof raw.text === 'string') return raw.text;
  }
  return '';
}

function extractUserPrompt(messages) {
  const parts = [];
  const keys = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role !== 'user') continue;
    const kind = message?.source?.kind;
    if (kind && kind !== 'user') continue;
    const text = extractText(message.content).trim();
    if (!text) continue;
    if (/^\[Memorix Recall\b/i.test(text)) continue;
    parts.push(text);
    keys.push(String(message.id || text));
  }
  return { prompt: parts.join('\n\n').trim(), key: keys.join('|') };
}

function extractAssistantNotes(messages) {
  const out = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role !== 'assistant') continue;
    const text = extractText(message.content).trim();
    if (text && text.length >= 20) out.push(text);
  }
  return out.slice(-6);
}

function mergeAssistantNotes(existing, incoming) {
  const out = [];
  for (const note of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    const clean = String(note || '').trim();
    if (!clean || out.includes(clean)) continue;
    out.push(clean);
  }
  return out.slice(-6);
}

function extractAssistantNotesFrom(value, depth = 0) {
  const out = [];
  if (!value || depth > 3) return out;
  if (Array.isArray(value)) {
    for (const item of value) out.push(...extractAssistantNotesFrom(item, depth + 1));
    return out;
  }
  if (typeof value !== 'object') return out;
  if (value.role === 'assistant') {
    const text = extractText(value.content ?? value.text).trim();
    if (text.length >= 20) out.push(text);
    return out.slice(-6);
  }
  for (const key of ['messages', 'message', 'assistantMessage', 'assistant', 'data', 'output']) {
    if (value[key] !== undefined && value[key] !== null) {
      out.push(...extractAssistantNotesFrom(value[key], depth + 1));
    }
  }
  return out.slice(-6);
}

function collectAssistantNotes(...sources) {
  const notes = [];
  for (const source of sources) notes.push(...extractAssistantNotesFrom(source));
  return mergeAssistantNotes([], notes);
}

function recordUserPrompt(state, prompt) {
  const clean = String(prompt || '').trim();
  if (!clean) return;
  if (!state.goal) state.goal = clean;
  if (!state.userPrompts.includes(clean)) state.userPrompts.push(clean);
  if (state.userPrompts.length > 6) state.userPrompts = state.userPrompts.slice(-6);
}

function extractPatchPaths(patchText) {
  const paths = [];
  for (const line of String(patchText || '').split(/\r?\n/)) {
    const m = line.match(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/);
    if (m && m[1]) paths.push(m[1].trim());
  }
  return paths;
}

function extractToolPaths(exec) {
  const toolName = String(exec?.name || '');
  if (!EDIT_TOOLS.has(toolName)) return [];
  const args = exec?.arguments && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)
    ? exec.arguments
    : {};
  const paths = [];
  for (const key of ['file_path', 'path']) {
    if (typeof args[key] === 'string' && args[key].trim()) paths.push(args[key].trim());
  }
  if (toolName === 'apply_patch' && typeof args.input === 'string') {
    paths.push(...extractPatchPaths(args.input));
  }
  return paths;
}

function normalizeMemorixToolName(rawName) {
  const low = String(rawName || '').trim().toLowerCase();
  const idx = low.lastIndexOf('memorix_');
  let tail = idx >= 0 ? low.slice(idx + 'memorix_'.length) : low;
  tail = tail.replace(/^_+/, '');
  if (tail.startsWith('memorix_')) tail = tail.slice('memorix_'.length);
  return tail;
}

function isMemorixTool(rawName) {
  return /(?:^|[_:])memorix(?:[_]|$)/i.test(String(rawName || ''));
}

function normalizeRelPath(rawPath, baseDir) {
  const clean = String(rawPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean) return '';
  if (baseDir) {
    const base = String(baseDir).trim().replace(/\\/g, '/').replace(/\/+$/, '');
    const isWin = process.platform === 'win32';
    const lhs = isWin ? clean.toLowerCase() : clean;
    const rhs = isWin ? `${base.toLowerCase()}/` : `${base}/`;
    if (base && lhs.startsWith(rhs)) return clean.slice(rhs.length);
  }
  return clean;
}

const states = new Map();

function getState(session) {
  const key = String(session?.id || '');
  let state = states.get(key);
  if (!state) {
    state = {
      task: '',
      goal: '',
      userPrompts: [],
      assistantNotes: [],
      cwd: '',
      startedAt: new Date().toISOString(),
      editedFiles: [],
      tools: [],
      savedObsIds: [],
      memorixSessionId: '',
      seenStart: false,
      pendingCompact: false,
      pendingEpochReset: false,
      epochMessageFloor: 0,
      epochAssistantCursor: 0,
      lastGapKey: '',
      checkpointPromise: null,
      lastCheckpointAt: 0,
      lastFilesSig: '',
      dirty: false,
      blockedOnce: false,
      hydrated: false
    };
    states.set(key, state);
  }
  return state;
}

function saveCheckpoint(state, reason, sourceEvent, extra = {}) {
  const resetActivity = Boolean(state.pendingResetActivity);
  const promise = (async () => {
    const recallMod = await loadRecallMod();
    if (!recallMod?.saveCompactionCheckpoint) return null;
    const cwd = state.cwd || process.cwd();
    const files = state.editedFiles.map((f) => normalizeRelPath(f, cwd)).filter(Boolean);
    return recallMod.saveCompactionCheckpoint({
      cwd,
      sessionId: extra.sessionId || state.sessionId || '',
      agent: 'dsh',
      reason,
      sourceEvent,
      task: state.task,
      goal: state.goal,
      userPrompts: state.userPrompts,
      editedFiles: files,
      tools: state.tools,
      assistantNotes: state.assistantNotes,
      savedObsIds: state.savedObsIds,
      memorixSessionId: state.memorixSessionId,
      sessionStartedAt: state.startedAt,
      mergeExisting: true,
      preserveTask: true,
      resetActivity,
      ...extra
    }).catch(() => null);
  })();
  state.checkpointPromise = promise;
  if (resetActivity) {
    promise.finally(() => { state.pendingResetActivity = false; });
  }
  return promise;
}

function makeNoticeMessage(text, reason) {
  const suffix = '\n... [Memorix recall truncated]';
  const clipped = text.length > MAX_RECALL_CHARS
    ? `${text.slice(0, Math.max(0, MAX_RECALL_CHARS - suffix.length))}${suffix}`
    : text;
  return {
    id: crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: clipped }],
    source: { kind: 'memorix-gate', form: 'notice', summary: `[Memorix Recall — ${reason}]` }
  };
}

function makeReminderMessage() {
  const text = '[Memorix Gate] Bạn vừa thay đổi file trong lượt này nhưng chưa cập nhật bộ nhớ phiên. Nếu có quyết định kỹ thuật, bugfix, thay đổi cấu hình hoặc kết quả quan trọng cần nhớ cho phiên sau, hãy gọi MCP `memorix_store` hoặc `memorix_session_end` trước khi kết thúc (nếu chỉ là sửa nhỏ không đáng lưu, hãy trả lời ngắn gọn để hoàn tất).';
  return makeNoticeMessage(text.slice(0, MAX_REMINDER_CHARS), 'save-reminder');
}

function preparePreStep(ctx, payload) {
  const agent = payload?.agent;
  const session = agent?.session;
  if (!session) return null;
  const state = getState(session);
  if (!state.sessionId && session.id) state.sessionId = String(session.id);
  const currentCwd = getWorkingDirectory(ctx, agent);
  if (currentCwd) state.cwd = currentCwd;
  const { prompt, key } = extractUserPrompt(payload.messages);
  return { state, session, prompt, key };
}

function collectNewAssistantNotes(state, payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const floor = Math.max(0, Number(state.epochMessageFloor) || 0);
  const cursor = Math.max(floor, Number(state.epochAssistantCursor) || 0);
  const startIdx = Math.min(cursor, messages.length);
  if (startIdx < cursor) state.epochMessageFloor = startIdx;
  const freshNotes = collectAssistantNotes(messages.slice(startIdx));
  if (freshNotes.length > 0) {
    state.assistantNotes = mergeAssistantNotes(state.assistantNotes, freshNotes);
  }
  state.epochAssistantCursor = messages.length;
}

async function maybeInjectRecall(state, session, decision, prompt, key) {
  if (decision?.kind !== 'enter') return decision;
  const recallMod = await loadRecallMod();
  const isGateFollowUp = recallMod?.isGateFollowUpPrompt
    ? recallMod.isGateFollowUpPrompt(prompt)
    : /^(?:Stop hook blocked termination:|\[CHECK-IN REQUIRED\]|\[Review Gate\]|\[Memorix Gate\])/i.test(String(prompt || '').trim());
  if (isGateFollowUp) return decision;

  const trimmedPrompt = String(prompt || '').trim();
  const isSynth = Boolean(trimmedPrompt && (recallMod?.isSyntheticPrompt ? recallMod.isSyntheticPrompt(trimmedPrompt) : /^(?:<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|<system-reminder>|# Resuming from a compaction\b)/i.test(trimmedPrompt)));
  const isTrivial = recallMod?.isTrivialPrompt ? recallMod.isTrivialPrompt(trimmedPrompt) : false;
  const isContinuation = recallMod?.isContinuationPrompt ? recallMod.isContinuationPrompt(trimmedPrompt) : false;
  const isCompactCommand = recallMod?.isCompactCommandPrompt ? recallMod.isCompactCommandPrompt(trimmedPrompt) : /^\/compact\b/i.test(trimmedPrompt);
  const isContextGap = !isSynth && Boolean(trimmedPrompt) && (recallMod?.isContextGapPrompt ? recallMod.isContextGapPrompt(trimmedPrompt) : false);

  if (trimmedPrompt && !isSynth && !isTrivial && !isContinuation && !isCompactCommand) {
    state.task = trimmedPrompt;
    recordUserPrompt(state, trimmedPrompt);
  }
  if (!isContextGap) state.lastGapKey = '';

  const cwdForAnchor = state.cwd || session?.header?.cwd || process.cwd();
  const sessionIdForAnchor = state.sessionId || String(session?.id || '');
  let anchorInfo = null;
  if (trimmedPrompt && !isSynth && sessionIdForAnchor && recallMod?.captureRealPrompt) {
    try {
      const lastAssistant = (state.assistantNotes || []).slice(-1)[0] || '';
      const cap = recallMod.captureRealPrompt({
        cwd: cwdForAnchor,
        sessionId: sessionIdForAnchor,
        agent: 'dsh',
        prompt: trimmedPrompt,
        assistantText: lastAssistant,
        perStepMode: true,
        turnKey: String(key || trimmedPrompt)
      });
      if (cap) {
        if (cap.state?.sessionGoal) state.goal = cap.state.sessionGoal;
        let bg = '';
        if (!cap.repeated && recallMod?.recallBackgroundForPrompt) {
          try {
            bg = await recallMod.recallBackgroundForPrompt({ cwd: cwdForAnchor, sessionId: sessionIdForAnchor, prompt: trimmedPrompt, agent: 'dsh', commit: false });
          } catch {}
        }
        anchorInfo = { anchor: cap.anchor, bg, repeated: Boolean(cap.repeated) };
      }
    } catch {}
  }

  let reason = '';
  if (state.pendingCompact) {
    state.pendingCompact = false;
    if (isContextGap && key) state.lastGapKey = key;
    reason = 'post-compact';
  } else if (!state.seenStart && !isSynth && !isTrivial && !isCompactCommand && trimmedPrompt) {
    if (isContextGap && key) state.lastGapKey = key;
    reason = 'session-start';
  } else if (isContextGap && key && state.lastGapKey !== key) {
    state.lastGapKey = key;
    reason = 'context-gap';
  } else {
    if (anchorInfo && !anchorInfo.repeated) {
      const anchorText = [anchorInfo.anchor, anchorInfo.bg].filter(Boolean).join('\n');
      if (anchorText) {
        return { ...decision, messages: [...decision.messages, makeNoticeMessage(anchorText, 'goal')] };
      }
    }
    return decision;
  }

  if (state.checkpointPromise) {
    try { await state.checkpointPromise; } catch {}
  }

  const cwd = state.cwd || session?.header?.cwd || process.cwd();
  let text = '';
  let recalled = null;
  if (recallMod?.recallProjectMemories && process.env.MEMORIX_AUTO_RECALL !== '0') {
    const compactGuidance = isCompactCommand && recallMod?.extractCompactGuidance ? (recallMod.extractCompactGuidance(trimmedPrompt) || '') : '';
    const isWeakPostPrompt = !trimmedPrompt || isSynth || isTrivial || isContinuation || isCompactCommand;
    const effectivePrompt = reason === 'post-compact'
      ? (isWeakPostPrompt ? compactGuidance : trimmedPrompt)
      : (isSynth ? state.task : trimmedPrompt);
    try {
      recalled = await recallMod.recallProjectMemories({
        cwd,
        prompt: effectivePrompt,
        fallbackTask: reason === 'post-compact' ? state.task : '',
        reason,
        sessionId: state.sessionId || String(session?.id || ''),
        agent: 'dsh',
        ...(reason === 'post-compact' && (process.env.MEMORIX_POST_COMPACT_FULL === '1' || process.env.MEMORIX_POST_COMPACT_FULL === 'true')
          ? { maxChars: POST_COMPACT_RECALL_MAX_CHARS }
          : {})
      });
      if (recalled?.ok && recalled.text) text = recalled.text;
    } catch {}
  }
  if (!text) {
    if (reason === 'post-compact' && recalled && !recalled.ok && recalled.reason === 'empty') {
      if (!(anchorInfo?.anchor && !anchorInfo.repeated)) return decision;
      text = anchorInfo.anchor;
      anchorInfo.anchor = '';
    } else {
      text = recallMod?.buildFallbackReminder
        ? recallMod.buildFallbackReminder({ reason, includeAppBindHint: false })
        : '[Memorix] Hãy gọi MCP tool `memorix_search` để nạp ngữ cảnh dự án.';
    }
  }
  if (anchorInfo?.anchor && !anchorInfo.repeated) text = `${text}\n\n${anchorInfo.anchor}`;
  state.seenStart = true;
  return { ...decision, messages: [...decision.messages, makeNoticeMessage(text, reason)] };
}

async function recordToolResult(ctx, exec, result) {
  const agent = exec?.agent;
  const session = agent?.session;
  if (!session) return;
  if (isDisabledGate()) return;
  const toolName = String(exec?.name || '');
  const state = getState(session);
  if (!state.sessionId && session.id) state.sessionId = String(session.id);
  const currentCwd = getWorkingDirectory(ctx, agent);
  if (currentCwd) state.cwd = currentCwd;
  if (!state.tools.includes(toolName)) state.tools.push(toolName);

  // Persist passive verification evidence (edits/commands + exit codes) for ALL tools, including shell failures.
  try {
    const recallMod = await loadRecallMod();
    const sessionId = state.sessionId || String(session.id || '');
    if (recallMod?.recordToolEvidence && sessionId) {
      recallMod.recordToolEvidence({
        cwd: state.cwd || process.cwd(),
        sessionId,
        agent: 'dsh',
        tool: toolName,
        input: exec?.arguments ?? exec?.input ?? exec?.args ?? exec?.parameters ?? null,
        resultText: extractText(result?.content ?? result?.value ?? result),
        isError: result?.isError === true
      });
    }
  } catch {}

  if (result?.isError) return;
  if (isMemorixTool(toolName)) {
    const normalized = normalizeMemorixToolName(toolName);
    if (MEMORIX_SAVE_TOOLS.has(normalized)) {
      state.dirty = false;
      state.blockedOnce = false;
    }
    if (MEMORIX_LOAD_TOOLS.has(normalized)) {
      state.seenStart = true;
    }
    const recallModPromise = loadRecallMod();
    recallModPromise.then((recallMod) => {
      if (!recallMod?.extractMemorixRefsFromText) return;
      const refs = recallMod.extractMemorixRefsFromText(extractText(result?.content ?? result?.value ?? result), toolName);
      let updated = false;
      for (const idNum of refs.obsIds || []) {
        if (!state.savedObsIds.includes(idNum)) {
          state.savedObsIds.push(idNum);
          updated = true;
        }
      }
      if (refs.memorixSessionId && refs.memorixSessionId !== state.memorixSessionId) {
        state.memorixSessionId = refs.memorixSessionId;
        updated = true;
      }
      if (updated) {
        void saveCheckpoint(state, 'memorix-ref', 'tools/result', { sessionId: String(session.id || '') });
      }
    }).catch(() => {});
    return;
  }

  const paths = extractToolPaths(exec);
  if (paths.length === 0) return;
  state.dirty = true;
  const cwd = state.cwd || process.cwd();
  for (const rawPath of paths) {
    const absPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);
    if (!state.editedFiles.includes(absPath)) state.editedFiles.push(absPath);
  }
  const filesSig = state.editedFiles.join('|');
  const now = Date.now();
  if (filesSig !== state.lastFilesSig || (now - state.lastCheckpointAt) >= CHECKPOINT_DEBOUNCE_MS) {
    state.lastFilesSig = filesSig;
    state.lastCheckpointAt = now;
    void saveCheckpoint(state, 'in-flight-checkpoint', 'tools/result', { sessionId: String(session.id || '') });
  }
}

function handleSessionEvent(ctx, session, event) {
  if (!session || !event || isDisabledGate()) return;
  const state = getState(session);
  if (!state.sessionId && session.id) state.sessionId = String(session.id);
  if (!state.cwd && session.header?.cwd) state.cwd = session.header.cwd;
  const eventNotes = collectAssistantNotes(event);
  if (eventNotes.length > 0) state.assistantNotes = mergeAssistantNotes(state.assistantNotes, eventNotes);
  if (event.type === 'compaction/start') {
    state.pendingCompact = true;
    void saveCheckpoint(state, 'pre-compact', 'session.compaction', { sessionId: String(session.id || '') });
    state.pendingEpochReset = true;
  } else if (event.type === 'compaction/end') {
    if (event.data?.error) {
      state.pendingCompact = false;
      state.pendingEpochReset = false;
    }
  } else if ((event.type === 'workspace-root/change' || event.type === 'working-directory/change') && typeof event.data?.cwd === 'string' && event.data.cwd.trim()) {
    state.cwd = path.resolve(event.data.cwd);
  }
}

async function remindUnsaved(state, agent) {
  if (!state.dirty) return;
  if (state.blockedOnce) {
    state.dirty = false;
    state.blockedOnce = false;
    return;
  }
  state.blockedOnce = true;
  try { agent?.steer?.(makeReminderMessage()); } catch {}
}

export function apply(ctx) {
  if (isDisabledGate()) return;
  ctx.on('agent/pre-step', async (payload, next) => {
    let prepared = null;
    try {
      prepared = preparePreStep(ctx, payload);
      if (prepared?.prompt) {
        const recallMod = await loadRecallMod();
        const prompt = prepared.prompt;
        const isRealTask = !recallMod?.isSyntheticPrompt?.(prompt)
          && !recallMod?.isTrivialPrompt?.(prompt)
          && !recallMod?.isContinuationPrompt?.(prompt)
          && !recallMod?.isCompactCommandPrompt?.(prompt)
          && !(recallMod?.isGateFollowUpPrompt?.(prompt));
        if (isRealTask) {
          if (prepared.state.pendingEpochReset) {
            // Post-compaction epoch reset must NOT erase the session goal or ledger.
            const messagesLen = Array.isArray(payload?.messages) ? payload.messages.length : 0;
            prepared.state.userPrompts = [];
            prepared.state.assistantNotes = [];
            prepared.state.epochMessageFloor = messagesLen;
            prepared.state.epochAssistantCursor = messagesLen;
            prepared.state.pendingEpochReset = false;
            prepared.state.pendingResetActivity = true;
          }
          prepared.state.task = prompt;
          recordUserPrompt(prepared.state, prompt);
        }
        if (!prepared.state.hydrated && recallMod?.readSessionState) {
          prepared.state.hydrated = true;
          try {
            const sessionId = prepared.state.sessionId || String(prepared.session?.id || '');
            const st = recallMod.readSessionState({ cwd: prepared.state.cwd || process.cwd(), sessionId, agent: 'dsh' });
            if (st) {
              if (st.sessionGoal) prepared.state.goal = st.sessionGoal;
              if (st.activeTask) prepared.state.task = st.activeTask;
              if (Array.isArray(st.userPrompts) && st.userPrompts.length > 0) prepared.state.userPrompts = st.userPrompts.slice(-6);
              if (Array.isArray(st.editedFiles)) prepared.state.editedFiles = st.editedFiles.slice(-15);
              if (Array.isArray(st.savedObsIds)) prepared.state.savedObsIds = st.savedObsIds.slice(-20);
              if (st.memorixSessionId) prepared.state.memorixSessionId = st.memorixSessionId;
              if (st.sessionStartedAt) prepared.state.startedAt = st.sessionStartedAt;
            }
          } catch {}
        }
      }
      if (prepared) collectNewAssistantNotes(prepared.state, payload);
    } catch {}
    const decision = await next();
    if (!prepared || isDisabledGate()) return decision;
    try {
      return await maybeInjectRecall(prepared.state, prepared.session, decision, prepared.prompt, prepared.key);
    } catch {
      return decision;
    }
  });
  ctx.on('tools/result', async (exec, result) => {
    try { await recordToolResult(ctx, exec, result); } catch {}
  });
  ctx.on('session/event', (session, event) => {
    try { handleSessionEvent(ctx, session, event); } catch {}
  });
  ctx.on('session/disposed', (session) => {
    try {
      const key = String(session?.id || '');
      if (key) states.delete(key);
    } catch {}
  });
  ctx.on('agent/turn-stopping', async (payload) => {
    try {
      if (!payload?.agent || isDisabledGate()) return;
      const state = getState(payload.agent.session);
      const turnNotes = collectAssistantNotes(payload);
      if (turnNotes.length > 0) state.assistantNotes = mergeAssistantNotes(state.assistantNotes, turnNotes);
      const recallMod = await loadRecallMod();
      const sessionId = state.sessionId || String(payload.agent.session?.id || '');
      const cwd = state.cwd || payload.agent.session?.header?.cwd || process.cwd();
      if (recallMod?.evaluateLedgerStop && sessionId) {
        try {
          const led = recallMod.evaluateLedgerStop({ cwd, sessionId, agent: 'dsh', turnKey: 'turn-stop' });
          if (led?.block) {
            try { payload.agent?.steer?.(makeNoticeMessage(led.reason, 'ledger')); } catch {}
            return;
          }
          if (led?.escalated && led.statusText) {
            try { payload.agent?.steer?.(makeNoticeMessage(led.statusText, 'ledger')); } catch {}
            return;
          }
        } catch {}
      }
      await remindUnsaved(state, payload.agent);
    } catch {}
  });
}

export const __testing = {
  extractUserPrompt,
  extractToolPaths,
  normalizeMemorixToolName,
  isMemorixTool,
  extractText
};
