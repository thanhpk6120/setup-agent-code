// @opencode-plugin: memorix-gate
// OpenCode v2 plugin (event-driven Memorix auto-recall & save gate):
// - compaction: marks session for automatic post-compaction memory recall.
// - context: 0ms no-op on normal turns; auto-recalls SQLite FTS5 memories ONLY on
//   session start, post-compaction (`compaction`), or context-gap prompts.
// - experimental.idle: if the session edited files without a subsequent Memorix save call, sends one synthetic reminder.
import { Plugin } from '@opencode/plugin';

let recallModPromise = null;
function loadRecallMod() {
  if (!recallModPromise) {
    recallModPromise = (async () => {
      for (const rel of ['../hooks/memorix-recall.mjs', './memorix-recall.mjs', '../common/memorix-recall.mjs']) {
        try {
          return await import(new URL(rel, import.meta.url).href);
        } catch {}
      }
      return null;
    })();
  }
  return recallModPromise;
}

const EDIT_TOOLS = new Set(['write', 'edit', 'multiedit', 'patch', 'apply_patch']);
const MEMORIX_ANY_RE = /(?:^|[_:])memorix_/;
const MEMORIX_LOAD_RE = /(?:^|[_:])memorix_(?:project_context|session_start|search|graph_context)$/;
const MEMORIX_SAVE_RE = /(?:^|[_:])memorix_(?:store|store_reasoning|session_end|resolve)$/;
const MEMORIX_REF_RE = /(?:^|[_:])memorix_(?:store|store_reasoning|session_start|session_end)$/i;
const SYNTHETIC_PROMPT_RE = /^(?:<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|<system-reminder>|<command-name>|Stop hook blocked termination:|\[CHECK-IN REQUIRED\]|\[Review Gate\]|\[Memorix Gate\]|\[Memorix(?:\s+Recall)?\b|# Resuming from a compaction\b)/i;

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

function summarizeOutput(raw) {
  const lines = extractText(raw).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 3);
  if (lines.length === 0) return 'executed';
  const joined = lines.join(' | ');
  return joined.length > 200 ? `${joined.slice(0, 197)}...` : joined;
}

function isReadOnlyAgent(event) {
  const raw = event?.agent;
  const name = typeof raw === 'object' && raw ? (raw.id || raw.name || '') : (raw || '');
  return String(name).trim().toLowerCase() === 'advisor-readonly';
}

function extractLastAssistantText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'assistant') {
      const t = extractText(m.content ?? m.text ?? m.parts).trim();
      if (t.length >= 20) return t;
    }
  }
  return '';
}

function extractLastRealTaskFromMessages(event, recallMod) {
  if (!Array.isArray(event?.messages)) return '';
  for (let i = event.messages.length - 1; i >= 0; i--) {
    const m = event.messages[i];
    if (!m || m.role !== 'user') continue;
    const text = extractText(m.content ?? m.text ?? m.parts).trim();
    if (!text) continue;
    const isSynth = recallMod?.isSyntheticPrompt
      ? recallMod.isSyntheticPrompt(text)
      : SYNTHETIC_PROMPT_RE.test(String(text).trim());
    if (isSynth) continue;
    if (recallMod?.isCompactCommandPrompt?.(text)) continue;
    if (recallMod?.isTrivialPrompt?.(text)) continue;
    if (recallMod?.isContinuationPrompt?.(text)) continue;
    return text;
  }
  return '';
}

function extractPromptInfo(event) {
  if (typeof event?.prompt === 'string' && event.prompt.trim()) {
    return { prompt: event.prompt, key: `p:${event.prompt}` };
  }
  if (typeof event?.userMessage === 'string' && event.userMessage.trim()) {
    return { prompt: event.userMessage, key: `u:${event.userMessage}` };
  }
  if (Array.isArray(event?.messages)) {
    for (let i = event.messages.length - 1; i >= 0; i--) {
      const m = event.messages[i];
      if (m && m.role === 'user') {
        const text = extractText(m.content ?? m.text ?? m.parts).trim();
        if (text) return { prompt: text, key: `m:${m.id ?? i}:${text}` };
      }
    }
  }
  return { prompt: '', key: '' };
}

function collectUserPromptsFromMessages(event, recallMod, max = 6) {
  if (!Array.isArray(event?.messages)) return [];
  const out = [];
  for (const m of event.messages) {
    if (!m || m.role !== 'user') continue;
    const text = extractText(m.content ?? m.text ?? m.parts).trim();
    if (!text) continue;
    const isSynth = recallMod?.isSyntheticPrompt ? recallMod.isSyntheticPrompt(text) : SYNTHETIC_PROMPT_RE.test(text);
    if (isSynth || recallMod?.isCompactCommandPrompt?.(text) || recallMod?.isTrivialPrompt?.(text) || recallMod?.isContinuationPrompt?.(text)) continue;
    if (!out.includes(text)) out.push(text);
  }
  return out.slice(-max);
}

export default Plugin.define({
  id: 'memorix-gate',
  async setup(ctx) {
    const loadedSessions = new Set();
    const remindedStart = new Set();
    const pendingCompact = new Set();
    const lastGapKey = new Map();
    const editState = new Map();
    const sessionMeta = new Map();
    const CHECKPOINT_DEBOUNCE_MS = 45_000;

    const normalizeRelPath = (rawPath, baseDir = '') => {
      const clean = String(rawPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (!clean) return '';
      if (baseDir) {
        const cleanBase = String(baseDir).trim().replace(/\\/g, '/').replace(/\/+$/, '');
        if (cleanBase) {
          const isWin = process.platform === 'win32';
          const lhs = isWin ? clean.toLowerCase() : clean;
          const rhs = isWin ? `${cleanBase.toLowerCase()}/` : `${cleanBase}/`;
          if (lhs.startsWith(rhs)) return clean.slice(rhs.length);
        }
      }
      return clean;
    };

    const getMeta = (sessionID) => {
      let m = sessionMeta.get(sessionID);
      if (!m) {
        m = { task: '', goal: '', userPrompts: [], assistantNotes: [], epochMessageFloor: 0, epochAssistantCursor: 0, files: [], tools: [], savedObsIds: [], memorixSessionId: '', startedAt: new Date().toISOString(), lastCheckpointAt: 0, lastFilesSig: '', pendingEpochReset: false };
        sessionMeta.set(sessionID, m);
      }
      return m;
    };

    const extractEditPaths = (input) => {
      const out = [];
      if (!input || typeof input !== 'object') return out;
      for (const k of ['filePath', 'file_path', 'path', 'file', 'TargetFile', 'Path']) {
        if (typeof input[k] === 'string' && input[k].trim()) out.push(input[k].trim());
      }
      for (const listKey of ['edits', 'files']) {
        if (Array.isArray(input[listKey])) {
          for (const item of input[listKey]) {
            if (typeof item === 'string' && item.trim()) out.push(item.trim());
            else if (item && typeof item === 'object') {
              for (const k of ['filePath', 'file_path', 'path', 'file']) {
                if (typeof item[k] === 'string' && item[k].trim()) out.push(item[k].trim());
              }
            }
          }
        }
      }
      for (const patchKey of ['patchText', 'patch']) {
        if (typeof input[patchKey] === 'string') {
          for (const m of input[patchKey].matchAll(/^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move to):\s+(.+)$/gm)) {
            if (m[1] && m[1].trim()) out.push(m[1].trim());
          }
        }
      }
      return [...new Set(out)];
    };

    // Official @opencode/plugin SessionHooks compaction event (runs BEFORE compaction completes)
    try {
      await ctx.session.hook('compaction', async (event) => {
        if (isReadOnlyAgent(event) || process.env.MEMORIX_GATE_ENABLED === '0' || process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true') {
          return;
        }
        if (!event?.sessionID) return;
        pendingCompact.add(event.sessionID);
        loadedSessions.delete(event.sessionID);
        const recallMod = await loadRecallMod();
        const meta = getMeta(event.sessionID);
        const promptInfo = extractPromptInfo(event);
        const isPromptSynth = recallMod?.isSyntheticPrompt
          ? recallMod.isSyntheticPrompt(promptInfo.prompt)
          : SYNTHETIC_PROMPT_RE.test(String(promptInfo.prompt || '').trim());
        const promptIsReal = Boolean(
          String(promptInfo.prompt || '').trim()
          && !isPromptSynth
          && !recallMod?.isCompactCommandPrompt?.(promptInfo.prompt)
          && !recallMod?.isTrivialPrompt?.(promptInfo.prompt)
          && !recallMod?.isContinuationPrompt?.(promptInfo.prompt)
        );
        const task = meta.task || (promptIsReal ? promptInfo.prompt : '') || extractLastRealTaskFromMessages(event, recallMod);
        const epochEvent = Array.isArray(event?.messages)
          ? { ...event, messages: event.messages.slice(meta.epochMessageFloor || 0) }
          : event;
        const msgPrompts = collectUserPromptsFromMessages(epochEvent, recallMod, 6);
        if (promptIsReal && promptInfo.prompt.trim() && !msgPrompts.includes(promptInfo.prompt.trim())) {
          msgPrompts.push(promptInfo.prompt.trim());
        }
        for (const p of msgPrompts) {
          if (p && !meta.userPrompts.includes(p)) meta.userPrompts.push(p);
        }
        if (meta.userPrompts.length > 6) meta.userPrompts = meta.userPrompts.slice(-6);
        if (!meta.goal) meta.goal = meta.userPrompts[0] || task;
        if (!meta.goal) meta.goal = task;
        const cwd = ctx?.location?.directory
          || ctx?.location?.project?.directory
          || event.cwd
          || event.directory
          || event.workspaceRoot
          || process.cwd();
        const assistantNotes = [];
        if (Array.isArray(epochEvent?.messages)) {
          for (let i = epochEvent.messages.length - 1; i >= 0 && assistantNotes.length < 4; i--) {
            const m = epochEvent.messages[i];
            if (m && m.role === 'assistant') {
              const t = extractText(m.content ?? m.text ?? m.parts);
              if (t && t.length >= 20) assistantNotes.unshift(t);
            }
          }
        }
        for (const n of assistantNotes) {
          if (!meta.assistantNotes.includes(n)) meta.assistantNotes.push(n);
        }
        if (meta.assistantNotes.length > 6) meta.assistantNotes = meta.assistantNotes.slice(-6);
        let savedFiles = meta.files.map((f) => normalizeRelPath(f, cwd));
        if (recallMod?.saveCompactionCheckpoint) {
          const cpRes = await recallMod.saveCompactionCheckpoint({
            cwd,
            sessionId: event.sessionID,
            agent: 'opencode',
            reason: 'compaction',
            sourceEvent: 'session.compaction',
            task,
            goal: meta.goal,
            userPrompts: meta.userPrompts,
            editedFiles: meta.files,
            tools: meta.tools,
            assistantNotes: meta.assistantNotes,
            savedObsIds: meta.savedObsIds,
            memorixSessionId: meta.memorixSessionId,
            sessionStartedAt: meta.startedAt,
            mergeExisting: true
          });
          if (Array.isArray(cpRes?.editedFiles)) {
            savedFiles = cpRes.editedFiles;
          }
        }
        if (Array.isArray(event.system) && (task || savedFiles.length > 0)) {
          const noteLines = ['## Continuation Context (Memorix)'];
          if (task) noteLines.push(`- Active task: ${task.slice(0, 240)}`);
          if (meta.goal && meta.goal !== task) noteLines.push(`- Goal: ${meta.goal.slice(0, 240)}`);
          if (savedFiles.length > 0) noteLines.push(`- Modified files: ${savedFiles.slice(-12).join(', ')}`);
          event.system.push({ type: 'text', text: noteLines.join('\n') });
        }
        meta.files = [];
        meta.tools = [];
        meta.lastFilesSig = '';
        // Compaction rebuilds event.messages into a shorter list; positional cursors from
        // the previous message array would exceed its length and silently drop post-compaction notes.
        meta.epochMessageFloor = 0;
        meta.epochAssistantCursor = 0;
        meta.pendingEpochReset = true;
      });
    } catch {}

    await ctx.session.hook('context', async (event) => {
      if (isReadOnlyAgent(event) || process.env.MEMORIX_GATE_ENABLED === '0' || process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true') return;
      if (!event?.sessionID) return;

      const recallMod = await loadRecallMod();
      const { prompt, key: promptKey } = extractPromptInfo(event);
      const isGateFollowUp = recallMod?.isGateFollowUpPrompt
        ? recallMod.isGateFollowUpPrompt(prompt)
        : /^(?:Stop hook blocked termination:|\[CHECK-IN REQUIRED\]|\[Review Gate\]|\[Memorix Gate\])/i.test(String(prompt || '').trim());
      if (isGateFollowUp) return;

      const cwd = ctx?.location?.directory
        || ctx?.location?.project?.directory
        || event.cwd
        || event.directory
        || event.workspaceRoot
        || process.cwd();
      const meta = getMeta(event.sessionID);
      if (!meta.hydrated && recallMod?.readSessionState) {
        meta.hydrated = true;
        try {
          const st = recallMod.readSessionState({ cwd, sessionId: event.sessionID, agent: 'opencode' });
          if (st) {
            if (st.sessionGoal) meta.goal = st.sessionGoal;
            if (st.activeTask) meta.task = st.activeTask;
            if (Array.isArray(st.userPrompts) && st.userPrompts.length > 0) meta.userPrompts = st.userPrompts.slice(-6);
            if (Array.isArray(st.savedObsIds)) meta.savedObsIds = st.savedObsIds.slice(-20);
            if (st.memorixSessionId) meta.memorixSessionId = st.memorixSessionId;
            if (Array.isArray(st.editedFiles)) meta.files = st.editedFiles.slice(-15);
            if (st.sessionStartedAt) meta.startedAt = st.sessionStartedAt;
          }
        } catch {}
      }
      const isCompactPending = pendingCompact.has(event.sessionID);
      const isSynth = Boolean(prompt && (recallMod?.isSyntheticPrompt ? recallMod.isSyntheticPrompt(prompt) : SYNTHETIC_PROMPT_RE.test(prompt.trim())));
      if (isSynth && !isCompactPending) return;

      const isTrivial = recallMod?.isTrivialPrompt ? recallMod.isTrivialPrompt(prompt) : false;
      const isContinuation = recallMod?.isContinuationPrompt ? recallMod.isContinuationPrompt(prompt) : false;
      const isContextGap = !isSynth && (recallMod?.isContextGapPrompt ? recallMod.isContextGapPrompt(prompt) : false);

      const priorTask = meta.task;
      const trimmedPrompt = String(prompt || '').trim();
      if (trimmedPrompt && !isSynth && !recallMod?.isCompactCommandPrompt?.(trimmedPrompt) && !isTrivial && !isContinuation) {
        if (meta.pendingEpochReset) {
          // Post-compaction epoch reset must NOT erase the session goal or ledger.
          meta.userPrompts = [];
          meta.assistantNotes = [];
          meta.epochMessageFloor = Array.isArray(event?.messages) ? event.messages.length : 0;
          meta.epochAssistantCursor = meta.epochMessageFloor;
          meta.pendingEpochReset = false;
          meta.pendingResetActivity = true;
        }
        meta.task = trimmedPrompt;
        if (!meta.goal) meta.goal = trimmedPrompt;
        if (!meta.userPrompts.includes(trimmedPrompt)) meta.userPrompts.push(trimmedPrompt);
        if (meta.userPrompts.length > 6) meta.userPrompts = meta.userPrompts.slice(-6);
      }
      if (Array.isArray(event?.messages)) {
        const cursor = Math.max(meta.epochAssistantCursor || 0, meta.epochMessageFloor || 0);
        const startIdx = Math.min(cursor, event.messages.length);
        if (startIdx < cursor) meta.epochMessageFloor = startIdx;
        const newMessages = event.messages.slice(startIdx);
        for (const m of newMessages) {
          if (m && m.role === 'assistant') {
            const t = extractText(m.content ?? m.text ?? m.parts);
            if (t && t.length >= 20 && !meta.assistantNotes.includes(t)) meta.assistantNotes.push(t);
          }
        }
        if (meta.assistantNotes.length > 6) meta.assistantNotes = meta.assistantNotes.slice(-6);
        meta.epochAssistantCursor = event.messages.length;
      }
      if (!isContextGap && prompt && !isSynth) {
        lastGapKey.delete(event.sessionID);
      }

      let anchorInfo = null;
      if (trimmedPrompt && !isSynth && recallMod?.captureRealPrompt) {
        try {
          const lastUserMsg = (Array.isArray(event.messages) ? event.messages : [])
            .slice()
            .reverse()
            .find((m) => m && m.role === 'user');
          const stepTurnKey = String(lastUserMsg?.id || lastUserMsg?.info?.id || trimmedPrompt);
          const cap = recallMod.captureRealPrompt({
            cwd,
            sessionId: event.sessionID,
            agent: 'opencode',
            prompt: trimmedPrompt,
            assistantText: extractLastAssistantText(event.messages),
            perStepMode: true,
            turnKey: stepTurnKey
          });
          if (cap) {
            let bg = '';
            if (!cap.repeated && recallMod?.recallBackgroundForPrompt) {
              try {
                bg = await recallMod.recallBackgroundForPrompt({ cwd, sessionId: event.sessionID, prompt: trimmedPrompt, agent: 'opencode', commit: false });
              } catch {}
            }
            anchorInfo = { anchor: cap.anchor, bg, repeated: Boolean(cap.repeated) };
          }
        } catch {}
      }

      let reason = '';
      if (isCompactPending) {
        pendingCompact.delete(event.sessionID);
        if (isContextGap && promptKey) lastGapKey.set(event.sessionID, promptKey);
        reason = 'post-compact';
      } else if (!loadedSessions.has(event.sessionID) && !remindedStart.has(event.sessionID)) {
        if (isTrivial) return;
        if (isContextGap && promptKey) lastGapKey.set(event.sessionID, promptKey);
        reason = 'session-start';
      } else if (isContextGap && promptKey && lastGapKey.get(event.sessionID) !== promptKey) {
        lastGapKey.set(event.sessionID, promptKey);
        reason = 'context-gap';
      } else {
        if (anchorInfo && !anchorInfo.repeated) {
          const anchorText = [anchorInfo.anchor, anchorInfo.bg].filter(Boolean).join('\n');
          if (anchorText && Array.isArray(event.system)) {
            event.system.push({ type: 'text', text: anchorText });
          }
        }
        return;
      }

      let text = '';
      let recalled = null;
      if (recallMod?.recallProjectMemories && process.env.MEMORIX_AUTO_RECALL !== '0') {
        const compactGuidance = recallMod?.isCompactCommandPrompt?.(prompt)
          ? (recallMod?.extractCompactGuidance?.(prompt) || '')
          : '';
        const isWeakPostPrompt = !trimmedPrompt || isSynth || isTrivial || isContinuation || Boolean(recallMod?.isCompactCommandPrompt?.(prompt));
        const effectivePrompt = reason === 'post-compact'
          ? (isWeakPostPrompt ? compactGuidance : trimmedPrompt)
          : (isSynth ? priorTask : prompt);
        try {
          recalled = await recallMod.recallProjectMemories({
            cwd,
            prompt: effectivePrompt,
            fallbackTask: reason === 'post-compact' ? priorTask : '',
            reason,
            sessionId: event.sessionID,
            agent: 'opencode'
          });
          if (recalled?.ok && recalled.text) text = recalled.text;
        } catch {}
      }
      if (!text) {
        if (reason === 'post-compact' && recalled && !recalled.ok && recalled.reason === 'empty') {
          if (!(anchorInfo?.anchor && !anchorInfo.repeated)) return;
          text = anchorInfo.anchor;
          anchorInfo.anchor = '';
        } else {
          text = recallMod?.buildFallbackReminder
            ? recallMod.buildFallbackReminder({ reason, includeAppBindHint: false })
            : '[Memorix] Đầu session mới: hãy gọi MCP tool `memorix_search({ query: "<từ khóa task>" })` (hybrid semantic + FTS5; hoặc thêm `quality: "fast"` nếu chỉ cần tra từ khóa nhanh) để nạp ngữ cảnh dự án.';
        }
      }
      if (anchorInfo?.anchor && !anchorInfo.repeated) text = text ? `${text}\n\n${anchorInfo.anchor}` : anchorInfo.anchor;
      remindedStart.add(event.sessionID);
      if (Array.isArray(event.system)) {
        event.system.push({ type: 'text', text });
      }
    });

    await ctx.tool.hook('execute.after', async (event) => {
      if (isReadOnlyAgent(event) || process.env.MEMORIX_GATE_ENABLED === '0' || process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true') return;
      if (event.status !== 'completed' || !event.sessionID) return;
      const tool = String(event.tool || '').toLowerCase();
      {
        const recallMod = await loadRecallMod();
        const cwd = ctx?.location?.directory || ctx?.location?.project?.directory || event.cwd || process.cwd();
        if (recallMod?.recordToolEvidence) {
          try {
            recallMod.recordToolEvidence({
              cwd,
              sessionId: event.sessionID,
              agent: 'opencode',
              tool: String(event.tool || ''),
              input: event.input || event.args || event.arguments || null,
              resultText: extractText(event.output ?? event.result ?? event.metadata?.output ?? event.error),
              isError: event.isError === true || event.ok === false || event.status === 'failed' || event.status === 'error'
                || (Number.isFinite(Number(event.exitCode)) && Number(event.exitCode) !== 0)
                || (Number.isFinite(Number(event.metadata?.exitCode)) && Number(event.metadata.exitCode) !== 0)
            });
          } catch {}
        }
      }
      if (MEMORIX_ANY_RE.test(tool)) {
        if (MEMORIX_REF_RE.test(tool)) {
          const meta = getMeta(event.sessionID);
          const recallMod = await loadRecallMod();
          const rawText = extractText(event.output ?? event.result ?? event.metadata?.output);
          if (recallMod?.extractMemorixRefsFromText) {
            const refs = recallMod.extractMemorixRefsFromText(rawText, event.tool);
            let updated = false;
            for (const idNum of refs.obsIds) {
              if (!meta.savedObsIds.includes(idNum)) {
                meta.savedObsIds.push(idNum);
                updated = true;
              }
            }
            if (refs.memorixSessionId && refs.memorixSessionId !== meta.memorixSessionId) {
              meta.memorixSessionId = refs.memorixSessionId;
              updated = true;
            }
            if (updated && recallMod.saveCompactionCheckpoint) {
              const cwd = ctx?.location?.directory || ctx?.location?.project?.directory || event.cwd || process.cwd();
              await recallMod.saveCompactionCheckpoint({
                cwd,
                sessionId: event.sessionID,
                agent: 'opencode',
                reason: 'memorix-ref',
                sourceEvent: 'tool.execute.after',
                task: meta.task,
                goal: meta.goal,
                userPrompts: meta.userPrompts,
                editedFiles: meta.files,
                tools: meta.tools,
                assistantNotes: meta.assistantNotes,
                savedObsIds: meta.savedObsIds,
                memorixSessionId: meta.memorixSessionId,
                sessionStartedAt: meta.startedAt,
                mergeExisting: true,
                resetActivity: Boolean(meta.pendingResetActivity)
              });
              if (meta.pendingResetActivity) meta.pendingResetActivity = false;
            }
          }
        }
        const shortName = String(event.tool || '').replace(/^.*?(memorix_)/i, '$1');
        const msg = `[Memorix] ${shortName}: ${summarizeOutput(event.output ?? event.result ?? event.metadata?.output)}`;
        try {
          if (typeof ctx?.tui?.showToast === 'function') {
            await ctx.tui.showToast({ message: msg, variant: 'info' });
          } else if (typeof ctx?.client?.tui?.showToast === 'function') {
            await ctx.client.tui.showToast({ body: { message: msg, variant: 'info' } });
          } else if (typeof ctx?.ui?.notify === 'function') {
            await ctx.ui.notify(msg, 'info');
          }
        } catch {}
      }
      if (MEMORIX_LOAD_RE.test(tool)) {
        loadedSessions.add(event.sessionID);
        pendingCompact.delete(event.sessionID);
        return;
      }
      if (MEMORIX_SAVE_RE.test(tool)) {
        editState.delete(event.sessionID);
        return;
      }
      if (EDIT_TOOLS.has(tool)) {
        editState.set(event.sessionID, { dirty: true, blockedOnce: false });
        const meta = getMeta(event.sessionID);
        if (!meta.tools.includes(tool)) meta.tools.push(tool);
        const cwd = ctx?.location?.directory || ctx?.location?.project?.directory || event.cwd || process.cwd();
        const editedPaths = extractEditPaths(event.input);
        for (const rawEditedPath of editedPaths) {
          const editedPath = String(rawEditedPath || '').trim();
          if (editedPath && !meta.files.includes(editedPath)) meta.files.push(editedPath);
        }
        const filesSig = meta.files.join('|');
        const now = Date.now();
        if (filesSig !== meta.lastFilesSig || (now - meta.lastCheckpointAt) >= CHECKPOINT_DEBOUNCE_MS) {
          meta.lastFilesSig = filesSig;
          meta.lastCheckpointAt = now;
          const recallMod = await loadRecallMod();
          if (recallMod?.saveCompactionCheckpoint) {
            await recallMod.saveCompactionCheckpoint({
              cwd,
              sessionId: event.sessionID,
              agent: 'opencode',
              reason: 'in-flight-checkpoint',
              sourceEvent: 'tool.execute.after',
              task: meta.task,
              goal: meta.goal,
              userPrompts: meta.userPrompts,
              editedFiles: meta.files,
              tools: meta.tools,
              assistantNotes: meta.assistantNotes,
              savedObsIds: meta.savedObsIds,
              memorixSessionId: meta.memorixSessionId,
              sessionStartedAt: meta.startedAt,
              mergeExisting: true,
              resetActivity: Boolean(meta.pendingResetActivity)
            });
            if (meta.pendingResetActivity) meta.pendingResetActivity = false;
          }
        }
      }
    });

    await ctx.session.hook('experimental.idle', async (event) => {
      if (isReadOnlyAgent(event) || process.env.MEMORIX_GATE_ENABLED === '0' || process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true') {
        editState.delete(event.sessionID);
        return;
      }
      if (Array.isArray(event.background) && event.background.length > 0) return;
      {
        const recallMod = await loadRecallMod();
        const cwd = ctx?.location?.directory || ctx?.location?.project?.directory || event.cwd || process.cwd();
        if (recallMod?.evaluateLedgerStop && event.sessionID) {
          try {
            const led = recallMod.evaluateLedgerStop({ cwd, sessionId: event.sessionID, agent: 'opencode', turnKey: 'idle' });
            if (led?.block) {
              await ctx.session.synthetic({ sessionID: event.sessionID, text: led.reason });
              return;
            }
            if (led?.escalated && led.statusText) {
              await ctx.session.synthetic({ sessionID: event.sessionID, text: led.statusText });
              return;
            }
          } catch {}
        }
      }
      const st = editState.get(event.sessionID);
      if (!st || !st.dirty) return;
      if (st.blockedOnce) {
        editState.delete(event.sessionID);
        return;
      }

      st.blockedOnce = true;
      await ctx.session.synthetic({
        sessionID: event.sessionID,
        text: '[Memorix Gate] Bạn vừa thay đổi file trong lượt này nhưng chưa cập nhật bộ nhớ phiên. Nếu có quyết định kỹ thuật, bugfix, thay đổi cấu hình hoặc kết quả quan trọng cần nhớ cho phiên sau, hãy gọi MCP `memorix_store` hoặc `memorix_session_end` trước khi kết thúc (nếu chỉ là sửa nhỏ không đáng lưu, hãy trả lời ngắn gọn để hoàn tất).'
      });
    });
  }
});
