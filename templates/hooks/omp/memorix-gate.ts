// @orca-managed-pi-extension
// Event-driven Memorix gate extension for OMP (Oh My Pi):
// - session_before_compact / session_shutdown: persists bounded session checkpoint before context is discarded.
// - before_agent_start: 0ms no-op on normal turns; auto-recalls SQLite FTS5 memories ONLY on
//   session start, post-compaction (`session_compact`), or context-gap prompts.
// - tool_result: displays a compact UI/chat notification whenever a Memorix MCP tool completes.
// - agent_end: if files were edited without a subsequent Memorix save call, sends one followUp reminder.
interface PiContext {
  agent?: { name?: string };
  cwd?: string;
  ui?: { notify?(message: string, level?: 'info' | 'warning' | 'error'): void };
}
function isReadOnlyAgent(ctx?: PiContext, event?: unknown): boolean {
  const ctxName = String(ctx?.agent?.name || '').trim().toLowerCase();
  if (ctxName === 'advisor-readonly') return true;
  if (event && typeof event === 'object') {
    const rawEvAgent = (event as Record<string, unknown>).agent;
    const evName = typeof rawEvAgent === 'object' && rawEvAgent
      ? String((rawEvAgent as Record<string, unknown>).id || (rawEvAgent as Record<string, unknown>).name || '')
      : String(rawEvAgent || '');
    if (evName.trim().toLowerCase() === 'advisor-readonly') return true;
  }
  return false;
}
function isDisabledGate(ctx?: PiContext, event?: unknown): boolean {
  return isReadOnlyAgent(ctx, event)
    || process.env.MEMORIX_GATE_ENABLED === '0'
    || process.env.REVIEW_GATE_READONLY === '1'
    || process.env.REVIEW_GATE_READONLY === 'true';
}
interface PiInstance {
  on(event: string, handler: (event: unknown, ctx?: PiContext) => unknown): void;
  sendMessage?(message: { customType: string; content: string; display?: boolean }, options?: { triggerTurn?: boolean }): void | Promise<void>;
  sendUserMessage?(content: string, options?: { deliverAs?: 'steer' | 'followUp' }): void | Promise<void>;
}

let recallModPromise: Promise<any> | null = null;
let recallModCached: any = null;
function loadRecallMod() {
  if (!recallModPromise) {
    recallModPromise = (async () => {
      for (const rel of ['../agent/hooks/memorix-recall.mjs', './memorix-recall.mjs', '../common/memorix-recall.mjs']) {
        try {
          const mod = await import(new URL(rel, import.meta.url).href);
          recallModCached = mod;
          return mod;
        } catch {}
      }
      return null;
    })();
  }
  return recallModPromise;
}

const EDIT_TOOLS = new Set(['write', 'edit', 'multiedit', 'ast_edit', 'patch', 'apply_patch', 'write_file', 'edit_file']);
const MEMORIX_ANY_RE = /(?:^|[_:])memorix_/;
const MEMORIX_LOAD_RE = /(?:^|[_:])memorix_(?:project_context|session_start|search|graph_context)$/;
const MEMORIX_SAVE_RE = /(?:^|[_:])memorix_(?:store|store_reasoning|session_end|resolve)$/;
const MEMORIX_REF_RE = /(?:^|[_:])memorix_(?:store|store_reasoning|session_start|session_end)$/i;
const SYNTHETIC_PROMPT_RE = /^(?:<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|<system-reminder>|<command-name>|Stop hook blocked termination:|\[CHECK-IN REQUIRED\]|\[Review Gate\]|\[Memorix Gate\]|\[Memorix(?:\s+Recall)?\b|# Resuming from a compaction\b)/i;

function extractText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw.map((x) => extractText(x)).filter(Boolean).join('\n');
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (obj.content !== undefined) return extractText(obj.content);
    if (obj.output !== undefined) return extractText(obj.output);
    if (typeof obj.text === 'string') return obj.text;
  }
  return '';
}

function summarizeToolResult(raw: unknown): string {
  const lines = extractText(raw).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 3);
  if (lines.length === 0) return 'executed';
  const joined = lines.join(' | ');
  return joined.length > 200 ? `${joined.slice(0, 197)}...` : joined;
}

function resolveOmpSessionId(ctx, event) {
  try {
    const fromMgr = ctx?.sessionManager?.getSessionId?.();
    if (typeof fromMgr === 'string' && fromMgr.trim()) return fromMgr.trim();
  } catch {}
  const envId = process.env.PI_SESSION_ID;
  if (typeof envId === 'string' && envId.trim()) return envId.trim();
  for (const v of [ctx?.sessionId, ctx?.session?.id, event?.sessionId, event?.session_id]) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function extractLastAssistantFromEvent(endObj) {
  if (!endObj || typeof endObj !== 'object') return '';
  if (Array.isArray(endObj.messages)) {
    for (let i = endObj.messages.length - 1; i >= 0; i--) {
      const m = endObj.messages[i];
      if (m && m.role === 'assistant') {
        const text = extractText(m.content ?? m.text ?? m.parts);
        if (text && text.length >= 20) return text;
      }
    }
  }
  return extractText(endObj.message ?? endObj.content ?? endObj.text ?? endObj.output ?? endObj.result);
}

export default function (pi: PiInstance) {
  const makeSessionId = () => `omp-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`}`;
  let sessionId = resolveOmpSessionId(undefined, undefined) || makeSessionId();
  let stableSessionResolved = false;
  let sessionStartedAt = new Date().toISOString();
  let seenStart = false;
  let pendingCompact = false;
  let pendingEpochReset = false;
  let pendingResetActivity = false;
  let dirty = false;
  let blockedOnce = false;
  let lastTask = '';
  let goal = '';
  let userPrompts: string[] = [];
  let assistantNotes: string[] = [];
  let lastCwd = '';
  let editedFiles: string[] = [];
  let usedTools: string[] = [];
  let savedObsIds: number[] = [];
  let memorixSessionId = '';
  let lastCheckpointAt = 0;
  const pendingToolInputs = new Map();
  const lastToolInputs = new Map();
  let pendingToolSeq = 0;
  let lastAssistantText = '';

  const applySessionId = (ctx, event) => {
    const resolved = resolveOmpSessionId(ctx, event);
    if (resolved) {
      if (resolved !== sessionId) {
        sessionId = resolved;
        stableSessionResolved = true;
      }
      stableSessionResolved = true;
    }
    return sessionId;
  };

  const hydrateFromDisk = async (ctx) => {
    const recallMod = recallModCached || (await loadRecallMod());
    if (!recallMod?.readSessionState || !sessionId) return;
    try {
      const cwd = ctx?.cwd || lastCwd || process.cwd();
      const st = recallMod.readSessionState({ cwd, sessionId, agent: 'omp' });
      if (!st) return;
      if (st.sessionGoal) goal = st.sessionGoal;
      if (st.activeTask) lastTask = st.activeTask;
      if (Array.isArray(st.userPrompts) && st.userPrompts.length > 0) userPrompts = st.userPrompts.slice(-6);
      if (Array.isArray(st.editedFiles) && st.editedFiles.length > 0) editedFiles = st.editedFiles.slice(-15);
      if (Array.isArray(st.savedObsIds)) savedObsIds = st.savedObsIds.slice(-20);
      if (st.memorixSessionId) memorixSessionId = st.memorixSessionId;
      if (st.sessionStartedAt) sessionStartedAt = st.sessionStartedAt;
    } catch {}
  };

  void loadRecallMod();

  const flushCheckpoint = async (reason: string, sourceEvent: string, ctx?: PiContext) => {
    lastCheckpointAt = Date.now();
    const snapSessionId = sessionId;
    const snapCwd = ctx?.cwd || lastCwd || process.cwd();
    const snapTask = lastTask;
    const snapGoal = goal;
    const snapUserPrompts = [...userPrompts];
    const snapAssistantNotes = [...assistantNotes];
    const snapFiles = [...editedFiles];
    const snapTools = [...usedTools];
    const snapObsIds = [...savedObsIds];
    const snapMemorixSessionId = memorixSessionId;
    const snapStartedAt = sessionStartedAt;
    const recallMod = recallModCached || (await loadRecallMod());
    if (!recallMod?.saveCompactionCheckpoint) return;
    await recallMod.saveCompactionCheckpoint({
      cwd: snapCwd,
      sessionId: snapSessionId,
      agent: 'omp',
      reason,
      sourceEvent,
      task: snapTask,
      goal: snapGoal,
      userPrompts: snapUserPrompts,
      assistantNotes: snapAssistantNotes,
      editedFiles: snapFiles,
      tools: snapTools,
      savedObsIds: snapObsIds,
      memorixSessionId: snapMemorixSessionId,
      sessionStartedAt: snapStartedAt,
      mergeExisting: true,
      preserveTask: true,
      resetActivity: pendingResetActivity
    });
    if (pendingResetActivity) pendingResetActivity = false;
  };

  pi.on('session_switch', async (event: unknown, ctx?: PiContext) => {
    if (isDisabledGate(ctx, event)) return;
    const before = sessionId;
    applySessionId(ctx, event);
    if (sessionId !== before) {
      sessionStartedAt = new Date().toISOString();
      seenStart = false;
      pendingCompact = false;
      pendingEpochReset = false;
      pendingResetActivity = false;
      dirty = false;
      blockedOnce = false;
      lastCheckpointAt = 0;
      lastAssistantText = '';
      pendingToolInputs.clear();
      lastToolInputs.clear();
      goal = '';
      lastTask = '';
      userPrompts = [];
      assistantNotes = [];
      usedTools = [];
      editedFiles = [];
      savedObsIds = [];
      memorixSessionId = '';
    }
    await hydrateFromDisk(ctx);
  });

  pi.on('session_clear', (_event: unknown, ctx?: PiContext) => {
    if (isDisabledGate(ctx, _event)) return;
    sessionId = makeSessionId();
    stableSessionResolved = false;
    sessionStartedAt = new Date().toISOString();
    seenStart = false;
    pendingCompact = false;
    pendingEpochReset = false;
    pendingResetActivity = false;
    dirty = false;
    blockedOnce = false;
    lastCheckpointAt = 0;
    lastAssistantText = '';
    pendingToolInputs.clear();
    lastToolInputs.clear();
    lastTask = '';
    goal = '';
    userPrompts = [];
    assistantNotes = [];
    editedFiles = [];
    usedTools = [];
    savedObsIds = [];
    memorixSessionId = '';
  });

  pi.on('session_start', (event: unknown, ctx?: PiContext) => {
    if (isDisabledGate(ctx, event)) return;
    const resolvedStartId = resolveOmpSessionId(ctx, event);
    sessionId = resolvedStartId || makeSessionId();
    stableSessionResolved = Boolean(resolvedStartId);
    // Reset all fields BEFORE hydrating, otherwise the fresh-session reset wipes the values just loaded from disk.
    sessionStartedAt = new Date().toISOString();
    seenStart = false;
    pendingCompact = false;
    pendingEpochReset = false;
    pendingResetActivity = false;
    dirty = false;
    blockedOnce = false;
    lastTask = '';
    goal = '';
    userPrompts = [];
    assistantNotes = [];
    lastCwd = ctx?.cwd || '';
    editedFiles = [];
    usedTools = [];
    savedObsIds = [];
    memorixSessionId = '';
    lastCheckpointAt = 0;
    lastAssistantText = '';
    pendingToolInputs.clear();
    lastToolInputs.clear();
    if (resolvedStartId) void hydrateFromDisk(ctx);
  });

  pi.on('session_before_compact', async (event: unknown, ctx?: PiContext) => {
    if (isDisabledGate(ctx, event)) return;
    await flushCheckpoint('pre-compact', 'omp.session_before_compact', ctx);
  });

  pi.on('session_shutdown', async (event: unknown, ctx?: PiContext) => {
    if (isDisabledGate(ctx, event) || !dirty) return;
    await flushCheckpoint('session-shutdown', 'omp.session_shutdown', ctx);
  });

  pi.on('session_compact', (event: unknown, ctx?: PiContext) => {
    if (isDisabledGate(ctx, event)) return;
    pendingCompact = true;
    pendingEpochReset = true;
    editedFiles = [];
    usedTools = [];
  });

  void hydrateFromDisk(undefined);

  pi.on('before_agent_start', async (event: unknown, ctx?: PiContext) => {
    if (isDisabledGate(ctx, event)) return;
    const obj = (event && typeof event === 'object' ? event : {}) as Record<string, unknown>;
    if (ctx?.cwd || typeof obj.cwd === 'string') lastCwd = ctx?.cwd || (obj.cwd as string) || lastCwd;
    const prompt = typeof obj.prompt === 'string' ? obj.prompt : extractText(obj.message ?? obj.input);
    const recallMod = await loadRecallMod();
    const isGateFollowUp = recallMod?.isGateFollowUpPrompt
      ? recallMod.isGateFollowUpPrompt(prompt)
      : /^(?:Stop hook blocked termination:|\[CHECK-IN REQUIRED\]|\[Review Gate\]|\[Memorix Gate\])/i.test(String(prompt || '').trim());
    if (isGateFollowUp) return;

    const isSynth = Boolean(prompt && (recallMod?.isSyntheticPrompt ? recallMod.isSyntheticPrompt(prompt) : SYNTHETIC_PROMPT_RE.test(prompt.trim())));
    if (isSynth && !pendingCompact) {
      return;
    }
    const isTrivial = recallMod?.isTrivialPrompt ? recallMod.isTrivialPrompt(prompt) : false;
    const isContinuation = recallMod?.isContinuationPrompt ? recallMod.isContinuationPrompt(prompt) : false;
    const isContextGap = !isSynth && (recallMod?.isContextGapPrompt ? recallMod.isContextGapPrompt(prompt) : false);
    const priorTask = lastTask;
    const trimmedPrompt = String(prompt || '').trim();
    if (trimmedPrompt && !isSynth && !isTrivial && !isContinuation && !recallMod?.isCompactCommandPrompt?.(trimmedPrompt)) {
      if (pendingEpochReset) {
        // Post-compaction epoch reset must NOT erase the session goal or ledger.
        userPrompts = [];
        assistantNotes = [];
        pendingEpochReset = false;
        pendingResetActivity = true;
      }
      lastTask = trimmedPrompt;
      if (!goal) goal = trimmedPrompt;
      if (!userPrompts.includes(trimmedPrompt)) userPrompts.push(trimmedPrompt);
      if (userPrompts.length > 6) userPrompts = userPrompts.slice(-6);
    }

    const cwd = ctx?.cwd || (typeof obj.cwd === 'string' ? obj.cwd : '') || lastCwd || process.cwd();
    let anchorInfo = null;
    if (trimmedPrompt && !isSynth && sessionId && recallMod?.captureRealPrompt) {
      try {
        const cap = recallMod.captureRealPrompt({
          cwd,
          sessionId,
          agent: 'omp',
          prompt: trimmedPrompt,
          assistantText: lastAssistantText
        });
        if (cap) {
          if (cap.state?.sessionGoal) goal = cap.state.sessionGoal;
          let bg = '';
          if (!cap.repeated && recallMod?.recallBackgroundForPrompt) {
            try {
              bg = await recallMod.recallBackgroundForPrompt({ cwd, sessionId, prompt: trimmedPrompt, agent: 'omp', commit: false });
            } catch {}
          }
          anchorInfo = { anchor: cap.anchor, bg, repeated: Boolean(cap.repeated) };
        }
      } catch {}
    }

    let reason = '';
    if (pendingCompact) {
      pendingCompact = false;
      reason = 'post-compact';
    } else if (!seenStart) {
      if (isTrivial) return;
      reason = 'session-start';
    } else if (isContextGap && prompt) {
      reason = 'context-gap';
    } else {
      if (anchorInfo && !anchorInfo.repeated) {
        const anchorText = [anchorInfo.anchor, anchorInfo.bg].filter(Boolean).join('\n');
        if (anchorText) {
          return {
            message: {
              customType: 'memorix-gate',
              content: anchorText,
              display: false
            }
          };
        }
      }
      return;
    }

    let content = '';
    let recalled: any = null;
    if (recallMod?.recallProjectMemories && process.env.MEMORIX_AUTO_RECALL !== '0') {
      const isEmptyOrCompactPrompt = !trimmedPrompt || Boolean(recallMod?.isCompactCommandPrompt?.(prompt));
      const compactGuidance = recallMod?.isCompactCommandPrompt?.(prompt)
        ? (recallMod?.extractCompactGuidance?.(prompt) || '')
        : '';
      const isWeakPostPrompt = isSynth || isEmptyOrCompactPrompt || isTrivial || isContinuation;
      const effectivePrompt = reason === 'post-compact'
        ? (isWeakPostPrompt ? compactGuidance : trimmedPrompt)
        : (isSynth ? priorTask : prompt);
      try {
        recalled = await recallMod.recallProjectMemories({
          cwd,
          prompt: effectivePrompt,
          fallbackTask: reason === 'post-compact' ? priorTask : '',
          reason,
          sessionId,
          agent: 'omp'
        });
        if (recalled?.ok && recalled.text) content = recalled.text;
      } catch {}
    }
    if (!content) {
      if (reason === 'post-compact' && recalled && !recalled.ok && recalled.reason === 'empty') {
        if (!(anchorInfo?.anchor && !anchorInfo.repeated)) return;
        content = anchorInfo.anchor;
        anchorInfo.anchor = '';
      } else {
        content = recallMod?.buildFallbackReminder
          ? recallMod.buildFallbackReminder({ reason, includeAppBindHint: false })
          : '[Memorix] Đầu session mới: hãy gọi MCP tool `memorix_search({ query: "<từ khóa task>" })` (hybrid semantic + FTS5; hoặc thêm `quality: "fast"` nếu chỉ cần tra từ khóa nhanh) để nạp ngữ cảnh dự án.';
      }
    }
    if (anchorInfo?.anchor && !anchorInfo.repeated) content = content ? `${content}\n\n${anchorInfo.anchor}` : anchorInfo.anchor;
    seenStart = true;
    return {
      message: {
        customType: 'memorix-gate',
        content,
        display: false
      }
    };
  });

  pi.on('tool_call', (event: unknown, ctx?: PiContext) => {
    if (isDisabledGate(ctx, event) || !event || typeof event !== 'object') return;
    const obj = event as Record<string, unknown>;
    const tool = String(obj.toolName || obj.name || '').toLowerCase();
    if (!tool) return;
    const callInput = (obj.input && typeof obj.input === 'object' ? obj.input : obj.args && typeof obj.args === 'object' ? obj.args : {});
    {
      const callKey = String(obj.callId ?? obj.id ?? obj.toolCallId ?? `${tool}#${++pendingToolSeq}`);
      pendingToolInputs.set(callKey, callInput);
      lastToolInputs.set(tool, callInput);
    }
    if (!usedTools.includes(tool)) usedTools.push(tool);
    if (MEMORIX_LOAD_RE.test(tool)) {
      seenStart = true;
      pendingCompact = false;
      return;
    }
    if (MEMORIX_SAVE_RE.test(tool)) {
      dirty = false;
      blockedOnce = false;
      return;
    }
    if (EDIT_TOOLS.has(tool)) {
      dirty = true;
      blockedOnce = false;
      const inp = (obj.input && typeof obj.input === 'object' ? obj.input : {}) as Record<string, unknown>;
      const paths = [];
      for (const k of ['file_path', 'filePath', 'path', 'file']) {
        if (typeof inp[k] === 'string' && String(inp[k]).trim()) paths.push(String(inp[k]).trim());
      }
      for (const listKey of ['edits', 'files']) {
        if (Array.isArray(inp[listKey])) {
          for (const item of inp[listKey] as unknown[]) {
            if (typeof item === 'string' && item.trim()) paths.push(item.trim());
            else if (item && typeof item === 'object') {
              const rec = item as Record<string, unknown>;
              for (const k of ['file_path', 'filePath', 'path', 'file']) {
                if (typeof rec[k] === 'string' && String(rec[k]).trim()) paths.push(String(rec[k]).trim());
              }
            }
          }
        }
      }
      for (const patchKey of ['patchText', 'patch']) {
        if (typeof inp[patchKey] === 'string') {
          for (const m of String(inp[patchKey]).matchAll(/^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move to):\s+(.+)$/gm)) {
            if (m[1] && m[1].trim()) paths.push(m[1].trim());
          }
        }
      }
      let addedFile = false;
      for (const fp of paths) {
        if (fp && !editedFiles.includes(fp)) {
          editedFiles.push(fp);
          addedFile = true;
        }
      }
      if (addedFile || (Date.now() - lastCheckpointAt) >= 45_000) {
        lastCheckpointAt = Date.now();
        void flushCheckpoint('in-flight-checkpoint', 'omp.tool_call', ctx).catch(() => {});
      }
    }
  });

  pi.on('tool_result', async (event: unknown, ctx?: PiContext) => {
    if (isDisabledGate(ctx, event) || !event || typeof event !== 'object') return;
    const obj = event as Record<string, unknown>;
    const tool = String(obj.toolName || obj.name || '');
    const lowerTool = tool.toLowerCase();
    const recallModForEvidence = recallModCached || (await loadRecallMod());
    if (recallModForEvidence?.recordToolEvidence && sessionId) {
      try {
        const callKey = String(obj.callId ?? obj.id ?? obj.toolCallId ?? '');
        let inp = (obj.input && typeof obj.input === 'object' ? obj.input : null)
          || (obj.arguments && typeof obj.arguments === 'object' ? obj.arguments : null);
        if (callKey && pendingToolInputs.has(callKey)) {
          if (!inp) inp = pendingToolInputs.get(callKey) || null;
          pendingToolInputs.delete(callKey);
        }
        if (!inp) inp = lastToolInputs.get(lowerTool) || null;
        const exitCode = Number(obj.exitCode ?? obj.exit_code ?? obj.metadata?.exitCode ?? obj.details?.exitCode);
        const isToolError = obj.isError === true || obj.ok === false || obj.status === 'failed' || obj.status === 'error'
          || (Number.isFinite(exitCode) && exitCode !== 0);
        await recallModForEvidence.recordToolEvidence({
          cwd: ctx?.cwd || lastCwd || process.cwd(),
          sessionId,
          agent: 'omp',
          tool,
          input: inp,
          resultText: extractText(obj.content ?? obj.result ?? obj.output ?? obj.error),
          isError: isToolError
        });
      } catch {}
    }
    if (!MEMORIX_ANY_RE.test(lowerTool)) return;
    const shortName = tool.replace(/^.*?(memorix_)/i, '$1');
    const summary = summarizeToolResult(obj.content ?? obj.result ?? obj.output);
    const msg = `[Memorix] ${shortName}: ${summary}`;
    if (typeof pi.sendMessage === 'function') {
      void pi.sendMessage({ customType: 'memorix-gate', content: msg, display: true }, { triggerTurn: false });
    } else {
      ctx?.ui?.notify?.(msg, 'info');
    }
    if (MEMORIX_REF_RE.test(tool)) {
      const rawOut = extractText(obj.content ?? obj.result ?? obj.output);
      const recallMod = recallModCached || (await loadRecallMod());
      if (recallMod?.extractMemorixRefsFromText) {
        const refs = recallMod.extractMemorixRefsFromText(rawOut, tool);
        let capturedRef = false;
        for (const idNum of refs.obsIds) {
          if (!savedObsIds.includes(idNum)) {
            savedObsIds.push(idNum);
            capturedRef = true;
          }
        }
        if (refs.memorixSessionId && refs.memorixSessionId !== memorixSessionId) {
          memorixSessionId = refs.memorixSessionId;
          capturedRef = true;
        }
        if (capturedRef) {
          await flushCheckpoint('memorix-ref', 'omp.tool_result', ctx).catch(() => {});
        }
      }
    }
  });

  pi.on('agent_end', (event: unknown, ctx?: PiContext) => {
    if (isDisabledGate(ctx, event)) return;
    const endObj = (event && typeof event === 'object' ? event : {}) as Record<string, unknown>;
    let noteText = '';
    if (Array.isArray(endObj.messages)) {
      for (let i = endObj.messages.length - 1; i >= 0; i--) {
        const m = endObj.messages[i] as Record<string, unknown> | null;
        if (m && m.role === 'assistant') {
          const text = extractText(m.content ?? m.text ?? m.parts);
          if (text && text.length >= 20) {
            noteText = text;
            break;
          }
        }
      }
    }
    if (!noteText) noteText = extractText(endObj.message ?? endObj.content ?? endObj.text ?? endObj.output ?? endObj.result);
    if (noteText) lastAssistantText = noteText;
    const noteAdded = Boolean(noteText && noteText.length >= 20 && !assistantNotes.includes(noteText));
    if (noteAdded) {
      assistantNotes.push(noteText);
      if (assistantNotes.length > 6) assistantNotes = assistantNotes.slice(-6);
    }
    if (noteAdded && endObj.willContinue !== true && (Date.now() - lastCheckpointAt) >= 45_000) {
      void flushCheckpoint('agent-end-note', 'omp.agent_end', ctx).catch(() => {});
    }
    if (endObj.willContinue !== true && sessionId && recallModCached?.evaluateLedgerStop) {
      try {
        const cwd = ctx?.cwd || lastCwd || process.cwd();
        const led = recallModCached.evaluateLedgerStop({ cwd, sessionId, agent: 'omp', turnKey: 'agent_end' });
        if (led?.block && typeof pi.sendUserMessage === 'function') {
          void pi.sendUserMessage(led.reason, { deliverAs: 'followUp' });
          return;
        }
        if (led?.escalated && led.statusText && typeof pi.sendMessage === 'function') {
          void pi.sendMessage({ customType: 'memorix-gate', content: led.statusText, display: true }, { triggerTurn: false });
          return;
        }
      } catch {}
    }
    if (!dirty) return;
    if (blockedOnce) {
      dirty = false;
      blockedOnce = false;
      return;
    }
    blockedOnce = true;
    if (typeof pi.sendUserMessage === 'function') {
      return pi.sendUserMessage(
        '[Memorix Gate] Bạn vừa thay đổi file trong lượt này nhưng chưa cập nhật bộ nhớ phiên. Nếu có quyết định kỹ thuật, bugfix, thay đổi cấu hình hoặc kết quả quan trọng cần nhớ cho phiên sau, hãy gọi MCP `memorix_store` hoặc `memorix_session_end` trước khi kết thúc (nếu chỉ là sửa nhỏ không đáng lưu, hãy trả lời ngắn gọn để hoàn tất).',
        { deliverAs: 'followUp' }
      );
    }
  });
}
