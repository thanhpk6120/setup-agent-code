// @orca-managed-pi-extension
// Event-driven Memorix gate extension for OMP (Oh My Pi):
// - before_agent_start: 0ms no-op on normal turns; auto-recalls SQLite FTS5 memories ONLY on
//   session start, post-compaction (`session_compact`), or context-gap prompts.
// - tool_result: displays a compact UI/chat notification whenever a Memorix MCP tool completes.
// - agent_end: if files were edited without a subsequent Memorix save call, sends one followUp reminder.
interface PiContext {
  agent?: { name?: string };
  cwd?: string;
  ui?: { notify?(message: string, level?: 'info' | 'warning' | 'error'): void };
}
function isReadOnlyAgent(ctx?: PiContext): boolean {
  return String(ctx?.agent?.name || '').trim().toLowerCase() === 'advisor-readonly';
}
interface PiInstance {
  on(event: string, handler: (event: unknown, ctx?: PiContext) => unknown): void;
  sendMessage?(message: { customType: string; content: string; display?: boolean }, options?: { triggerTurn?: boolean }): void | Promise<void>;
  sendUserMessage?(content: string, options?: { deliverAs?: 'steer' | 'followUp' }): void | Promise<void>;
}

let recallModPromise: Promise<any> | null = null;
function loadRecallMod() {
  if (!recallModPromise) {
    recallModPromise = (async () => {
      for (const rel of ['../agent/hooks/memorix-recall.mjs', './memorix-recall.mjs', '../common/memorix-recall.mjs']) {
        try {
          return await import(new URL(rel, import.meta.url).href);
        } catch {}
      }
      return null;
    })();
  }
  return recallModPromise;
}

const EDIT_TOOLS = new Set(['write', 'edit', 'multiedit', 'patch', 'apply_patch', 'write_file', 'edit_file']);
const MEMORIX_ANY_RE = /(?:^|[_:])memorix_/;
const MEMORIX_LOAD_RE = /(?:^|[_:])memorix_(?:project_context|session_start|search|graph_context)$/;
const MEMORIX_SAVE_RE = /(?:^|[_:])memorix_(?:store|store_reasoning|session_end|resolve)$/;
const SYNTHETIC_PROMPT_RE = /^(?:<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|<system-reminder>|<command-name>|Stop hook blocked termination:|\[Review Gate\]|\[Memorix Gate\]|\[Memorix(?:\s+Recall)?\b|# Resuming from a compaction\b)/i;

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

export default function (pi: PiInstance) {
  let seenStart = false;
  let pendingCompact = false;
  let dirty = false;
  let blockedOnce = false;

  pi.on('session_start', () => {
    seenStart = false;
    pendingCompact = false;
    dirty = false;
    blockedOnce = false;
  });

  pi.on('session_compact', () => {
    pendingCompact = true;
  });

  pi.on('before_agent_start', async (event: unknown, ctx?: PiContext) => {
    if (isReadOnlyAgent(ctx) || process.env.MEMORIX_GATE_ENABLED === '0' || process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true') return;
    const obj = (event && typeof event === 'object' ? event : {}) as Record<string, unknown>;
    const prompt = typeof obj.prompt === 'string' ? obj.prompt : extractText(obj.message ?? obj.input);
    const recallMod = await loadRecallMod();
    if (prompt && (recallMod?.isSyntheticPrompt ? recallMod.isSyntheticPrompt(prompt) : SYNTHETIC_PROMPT_RE.test(prompt.trim()))) {
      return;
    }
    const isTrivial = recallMod?.isTrivialPrompt ? recallMod.isTrivialPrompt(prompt) : false;
    const isContextGap = recallMod?.isContextGapPrompt ? recallMod.isContextGapPrompt(prompt) : false;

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
      return;
    }

    seenStart = true;
    const cwd = ctx?.cwd || (typeof obj.cwd === 'string' ? obj.cwd : '') || process.cwd();
    let content = '';
    if (recallMod?.recallProjectMemories && process.env.MEMORIX_AUTO_RECALL !== '0') {
      try {
        const recalled = await recallMod.recallProjectMemories({ cwd, prompt, reason });
        if (recalled?.ok && recalled.text) content = recalled.text;
      } catch {}
    }
    if (!content) {
      content = recallMod?.buildFallbackReminder
        ? recallMod.buildFallbackReminder({ reason, includeAppBindHint: false })
        : '[Memorix] Đầu session mới: hãy gọi MCP tool `memorix_search({ query: "<từ khóa task>" })` (hybrid semantic + FTS5; hoặc thêm `quality: "fast"` nếu chỉ cần tra từ khóa nhanh) để nạp ngữ cảnh dự án.';
    }
    return {
      message: {
        customType: 'memorix-gate',
        content,
        display: false
      }
    };
  });

  pi.on('tool_call', (event: unknown) => {
    if (!event || typeof event !== 'object') return;
    const obj = event as Record<string, unknown>;
    const tool = String(obj.toolName || obj.name || '').toLowerCase();
    if (!tool) return;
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
    }
  });

  pi.on('tool_result', (event: unknown, ctx?: PiContext) => {
    if (isReadOnlyAgent(ctx) || process.env.MEMORIX_GATE_ENABLED === '0' || process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true' || !event || typeof event !== 'object') return;
    const obj = event as Record<string, unknown>;
    const tool = String(obj.toolName || obj.name || '');
    if (!MEMORIX_ANY_RE.test(tool.toLowerCase())) return;
    const shortName = tool.replace(/^.*?(memorix_)/i, '$1');
    const summary = summarizeToolResult(obj.content ?? obj.result ?? obj.output);
    const msg = `[Memorix] ${shortName}: ${summary}`;
    if (typeof pi.sendMessage === 'function') {
      void pi.sendMessage({ customType: 'memorix-gate', content: msg, display: true }, { triggerTurn: false });
    } else {
      ctx?.ui?.notify?.(msg, 'info');
    }
  });

  pi.on('agent_end', (_event: unknown, ctx?: PiContext) => {
    if (isReadOnlyAgent(ctx) || process.env.MEMORIX_GATE_ENABLED === '0' || process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true' || !dirty) return;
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
