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
const SYNTHETIC_PROMPT_RE = /^(?:<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|<system-reminder>|<command-name>|Stop hook blocked termination:|\[Review Gate\]|\[Memorix Gate\]|\[Memorix(?:\s+Recall)?\b|# Resuming from a compaction\b)/i;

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
        const text = extractText(m.content ?? m.text ?? m.parts);
        if (text) return { prompt: text, key: `m:${m.id ?? i}:${text}` };
      }
    }
  }
  return { prompt: '', key: '' };
}

export default Plugin.define({
  id: 'memorix-gate',
  async setup(ctx) {
    const loadedSessions = new Set();
    const remindedStart = new Set();
    const pendingCompact = new Set();
    const lastGapKey = new Map();
    const editState = new Map();

    // Official @opencode/plugin SessionHooks compaction event
    try {
      await ctx.session.hook('compaction', (event) => {
        if (event?.sessionID) {
          pendingCompact.add(event.sessionID);
          loadedSessions.delete(event.sessionID);
        }
      });
    } catch {}

    await ctx.session.hook('context', async (event) => {
      if (isReadOnlyAgent(event) || process.env.MEMORIX_GATE_ENABLED === '0' || process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true') return;
      if (!event?.sessionID) return;

      const recallMod = await loadRecallMod();
      const { prompt, key: promptKey } = extractPromptInfo(event);
      if (prompt && (recallMod?.isSyntheticPrompt ? recallMod.isSyntheticPrompt(prompt) : SYNTHETIC_PROMPT_RE.test(prompt.trim()))) {
        return;
      }
      const isTrivial = recallMod?.isTrivialPrompt ? recallMod.isTrivialPrompt(prompt) : false;
      const isContextGap = recallMod?.isContextGapPrompt ? recallMod.isContextGapPrompt(prompt) : false;

      if (!isContextGap && prompt) {
        lastGapKey.delete(event.sessionID);
      }

      let reason = '';
      if (pendingCompact.has(event.sessionID)) {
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
        return;
      }

      remindedStart.add(event.sessionID);
      const cwd = ctx?.location?.directory
        || ctx?.location?.project?.directory
        || event.cwd
        || event.directory
        || event.workspaceRoot
        || process.cwd();
      let text = '';
      if (recallMod?.recallProjectMemories && process.env.MEMORIX_AUTO_RECALL !== '0') {
        try {
          const recalled = await recallMod.recallProjectMemories({ cwd, prompt, reason });
          if (recalled?.ok && recalled.text) text = recalled.text;
        } catch {}
      }
      if (!text) {
        text = recallMod?.buildFallbackReminder
          ? recallMod.buildFallbackReminder({ reason, includeAppBindHint: false })
          : '[Memorix] Đầu session mới: hãy gọi MCP tool `memorix_search({ query: "<từ khóa task>" })` (hybrid semantic + FTS5; hoặc thêm `quality: "fast"` nếu chỉ cần tra từ khóa nhanh) để nạp ngữ cảnh dự án.';
      }
      if (Array.isArray(event.system)) {
        event.system.push({ type: 'text', text });
      }
    });

    await ctx.tool.hook('execute.after', async (event) => {
      if (isReadOnlyAgent(event) || process.env.MEMORIX_GATE_ENABLED === '0' || process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true') return;
      if (event.status !== 'completed' || !event.sessionID) return;
      const tool = String(event.tool || '').toLowerCase();
      if (MEMORIX_ANY_RE.test(tool)) {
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
      }
    });

    await ctx.session.hook('experimental.idle', async (event) => {
      if (isReadOnlyAgent(event) || process.env.MEMORIX_GATE_ENABLED === '0' || process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true') {
        editState.delete(event.sessionID);
        return;
      }
      if (Array.isArray(event.background) && event.background.length > 0) return;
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
