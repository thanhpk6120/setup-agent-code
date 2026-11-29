// @orca-managed-pi-extension
// Independent Reviewer (review-gate) extension for OMP (Oh My Pi):
// - tool_call: enforces runtime read-only tool lock when REVIEW_GATE_READONLY=1 or agent === 'advisor-readonly',
//   and tracks edited files until a read-only reviewer subagent runs.
// - agent_end: if non-trivial files were modified without a subsequent read-only review, sends one followUp reminder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface PiContext {
  agent?: { name?: string };
  ui?: { notify?(message: string, level?: 'info' | 'warning' | 'error'): void };
}
interface PiInstance {
  on(event: string, handler: (event: unknown, ctx?: PiContext) => unknown): void;
  sendMessage?(message: { customType: string; content: string; display?: boolean }, options?: { triggerTurn?: boolean }): void | Promise<void>;
  sendUserMessage?(content: string, options?: { deliverAs?: 'steer' | 'followUp' }): void | Promise<void>;
}

const DEFAULT_CONFIG = { enabled: true, model: 'inherit' };
const EDIT_TOOLS = new Set(['write', 'edit', 'multiedit', 'patch', 'apply_patch', 'write_file', 'edit_file', 'ast_edit']);
const DOC_ONLY_EXTS = new Set(['.md', '.txt', '.mdx']);
const READONLY_TOOLS = new Set([
  'read', 'find', 'grep', 'glob', 'ast_grep',
  'read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir', 'ls'
]);
const READONLY_AGENT_TYPES = new Set([
  'advisor-readonly', 'reviewer', 'security-reviewer', 'plan-reviewer'
]);
const READONLY_DENY_REASON = '[Review Gate Read-Only] Advisor/Independent Reviewer (CHỈ ĐỌC) chỉ được phép đọc file (`read`/`find`/`grep`/`glob`/`ast_grep`) để phân tích, đánh giá, nhận xét và review; TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, chạy `bash`/`eval`/`ast_edit` hay tạo subagent.';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));

function getConfigPath(): string {
  if (process.env.OMP_REVIEW_GATE_CONFIG) return process.env.OMP_REVIEW_GATE_CONFIG;
  if (process.env.REVIEW_GATE_CONFIG) return process.env.REVIEW_GATE_CONFIG;
  const siblingAgentCfg = path.join(SELF_DIR, '..', 'agent', 'review-gate.json');
  if (fs.existsSync(siblingAgentCfg)) return siblingAgentCfg;
  const parentCfg = path.join(SELF_DIR, '..', 'review-gate.json');
  if (fs.existsSync(parentCfg)) return parentCfg;
  return path.join(os.homedir(), '.omp', 'agent', 'review-gate.json');
}

function loadConfig(): { enabled: boolean; model: string } {
  try {
    const raw = fs.readFileSync(getConfigPath(), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_CONFIG };
    const enabled = typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_CONFIG.enabled;
    const rawModel = typeof parsed.model === 'string' ? parsed.model.trim() : '';
    const model = rawModel && !/\s/.test(rawModel) ? rawModel : DEFAULT_CONFIG.model;
    return { enabled, model };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function extractEditedPath(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const obj = input as Record<string, unknown>;
  return String(obj.file_path || obj.filePath || obj.path || obj.Path || obj.file || '');
}

function isReadOnlyTaskCall(input: unknown, config: { model: string }): boolean {
  if (!input || typeof input !== 'object') return false;
  const obj = input as Record<string, unknown>;
  const expectedModel = config.model && config.model !== 'inherit' ? config.model.trim().toLowerCase() : '';
  const directKind = String(obj.agent || obj.subagent_type || obj.agent_type || obj.type || '').trim().toLowerCase();
  if (directKind) {
    if (!READONLY_AGENT_TYPES.has(directKind)) return false;
    if (!expectedModel) return true;
    const directModel = String(obj.model || '').trim().toLowerCase();
    return directModel === expectedModel;
  }
  if (Array.isArray(obj.tasks) && obj.tasks.length > 0) {
    const parentModel = String(obj.model || '').trim().toLowerCase();
    return obj.tasks.every((item) => {
      if (!item || typeof item !== 'object') return false;
      const t = item as Record<string, unknown>;
      const kind = String(t.agent || t.subagent_type || t.agent_type || t.type || '').trim().toLowerCase();
      if (!READONLY_AGENT_TYPES.has(kind)) return false;
      if (!expectedModel) return true;
      const itemModel = String(t.model || parentModel || '').trim().toLowerCase();
      return itemModel === expectedModel;
    });
  }
  return false;
}

function isIndependentReviewerTask(input: unknown): boolean {
  if (!input || typeof input !== 'object') return false;
  const obj = input as Record<string, unknown>;
  const directKind = String(obj.agent || obj.subagent_type || obj.agent_type || obj.type || '').trim().toLowerCase();
  if (directKind === 'advisor-readonly' || directKind === 'reviewer' || directKind === 'security-reviewer' || directKind === 'plan-reviewer') {
    return true;
  }
  if (Array.isArray(obj.tasks) && obj.tasks.length > 0) {
    return obj.tasks.some((item) => isIndependentReviewerTask(item));
  }
  const desc = `${String(obj.description || '')}\n${String(obj.prompt || '')}`;
  return /\b(?:independent reviewer|review-gate|advisor-readonly|ok\s*—\s*no issues)\b/i.test(desc);
}

function extractReviewResultText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    const joined = raw.map((item) => extractReviewResultText(item)).filter((s) => s.trim()).join('\n');
    return joined;
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    for (const val of [obj.content, obj.output, obj.result, obj.text, obj.stdout]) {
      if (val !== undefined) {
        const txt = extractReviewResultText(val);
        if (txt.trim()) return txt;
      }
    }
  }
  return '';
}

function formatReviewSummaryMessage(rawText: string): { message: string; hasIssues: boolean } | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const isOk = /^`?OK\s*(?:—|--|-)\s*no issues`?[.!]?$/i.test(trimmed);
  if (isOk) {
    return { message: '🔍 [Review Gate] OK — no issues', hasIssues: false };
  }
  const clipped = trimmed.length > 6000 ? `${trimmed.slice(0, 6000)}\n... [truncated]` : trimmed;
  return { message: `🔍 [Review Gate] Kết quả review:\n${clipped}`, hasIssues: true };
}

export default function (pi: PiInstance) {
  let editedFiles = new Set<string>();
  let unknownEdit = false;
  let blockedOnce = false;
  let editSeq = 0;
  const pendingReviewById = new Map<string, { seq: number; report: boolean }>();
  const pendingAnonymousReviewSeqs: Array<{ seq: number; report: boolean }> = [];

  const resetDirty = (clearSession = false) => {
    editedFiles = new Set<string>();
    unknownEdit = false;
    blockedOnce = false;
    if (clearSession) {
      editSeq = 0;
      pendingReviewById.clear();
      pendingAnonymousReviewSeqs.length = 0;
    }
  };

  pi.on('session_start', () => {
    resetDirty(true);
  });

  pi.on('tool_call', (event: unknown, ctx?: PiContext) => {
    if (!event || typeof event !== 'object') return;
    const obj = event as Record<string, unknown>;
    const tool = String(obj.toolName || obj.name || '').trim().toLowerCase();
    if (!tool) return;

    const envReadOnly = process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true';
    const activeAgent = String(ctx?.agent?.name || obj.agent || '').trim().toLowerCase();
    if ((envReadOnly || activeAgent === 'advisor-readonly') && !READONLY_TOOLS.has(tool)) {
      return { block: true, reason: READONLY_DENY_REASON };
    }

    if (tool === 'task' && isReadOnlyTaskCall(obj.input, loadConfig())) {
      const callId = String(obj.toolCallId || obj.callId || obj.id || '').trim();
      const shouldReport = isIndependentReviewerTask(obj.input);
      if (callId) pendingReviewById.set(callId, { seq: editSeq, report: shouldReport });
      else pendingAnonymousReviewSeqs.push({ seq: editSeq, report: shouldReport });
      return;
    }

    if (EDIT_TOOLS.has(tool)) {
      editSeq += 1;
      blockedOnce = false;
      const p = extractEditedPath(obj.input);
      if (p) editedFiles.add(p);
      else unknownEdit = true;
    }
  });

  pi.on('tool_result', (event: unknown, ctx?: PiContext) => {
    if (!event || typeof event !== 'object') return;
    const obj = event as Record<string, unknown>;
    const tool = String(obj.toolName || obj.name || '').trim().toLowerCase();
    const callId = String(obj.toolCallId || obj.callId || obj.id || '').trim();
    let recorded: { seq: number; report: boolean } | undefined;
    if (callId && pendingReviewById.has(callId)) {
      recorded = pendingReviewById.get(callId);
      pendingReviewById.delete(callId);
    } else if ((!callId || pendingReviewById.size === 0) && (!tool || tool === 'task') && pendingAnonymousReviewSeqs.length > 0) {
      recorded = pendingAnonymousReviewSeqs.shift();
    }
    if (recorded === undefined) return;
    const statusStr = String(obj.status || '').trim().toLowerCase();
    const failed = obj.isError === true
      || obj.error != null
      || obj.ok === false
      || statusStr === 'error'
      || statusStr === 'failed'
      || statusStr === 'cancelled'
      || statusStr === 'aborted';
    if (!failed && recorded.seq === editSeq) {
      resetDirty();
    }
    if (!failed && recorded.report) {
      const formatted = formatReviewSummaryMessage(extractReviewResultText(obj));
      if (formatted) {
        if (typeof pi.sendMessage === 'function') {
          void Promise.resolve()
            .then(() => pi.sendMessage!({ customType: 'review-gate', content: formatted.message, display: true }, { triggerTurn: false }))
            .catch(() => {
              try { ctx?.ui?.notify?.(formatted.message, formatted.hasIssues ? 'warning' : 'info'); } catch {}
            });
        } else {
          try { ctx?.ui?.notify?.(formatted.message, formatted.hasIssues ? 'warning' : 'info'); } catch {}
        }
      }
    }
  });

  pi.on('agent_end', (event: unknown) => {
    if (process.env.REVIEW_GATE_SKIP === '1' || process.env.REVIEW_GATE_SKIP === 'true') return;
    if (event && typeof event === 'object' && (event as Record<string, unknown>).willContinue === true) return;
    if (editedFiles.size === 0 && !unknownEdit) return;

    const config = loadConfig();
    if (!config.enabled) {
      resetDirty();
      return;
    }

    const files = [...editedFiles];
    if (!unknownEdit && files.length === 1 && DOC_ONLY_EXTS.has(path.extname(files[0]).toLowerCase())) {
      resetDirty();
      return;
    }

    if (blockedOnce) {
      resetDirty();
      return;
    }
    blockedOnce = true;

    const targetHint = files.length ? ` (${files.map((f) => path.basename(f)).join(', ')})` : '';
    const modelHint = config.model === 'inherit' ? 'model mặc định (`inherit`)' : `model \`${config.model}\``;
    if (typeof pi.sendUserMessage === 'function') {
      return pi.sendUserMessage(
        [
          `[Review Gate] Bạn vừa sửa file${targetHint} nhưng chưa có review độc lập.`,
          `Hãy gọi \`task\` (\`agent: "advisor-readonly"\`, fallback \`"reviewer"\` ở chế độ CHỈ ĐỌC, ${modelHint}, tham chiếu tiêu chí tại \`~/.omp/agent/review-prompt.md\`, có thể đổi qua \`/advisor\`) để review thật kỹ và chuẩn (timeout 30 phút):`,
          '1) Advisor/Reviewer CHỈ ĐƯỢC đọc file (`read`/`find`/`grep`/`glob`/`ast_grep`), soi `git diff` và phân tích, đánh giá, nhận xét, review — TUYỆT ĐỐI KHÔNG sửa/tạo/xóa file, KHÔNG chạy `bash`/`eval`/`ast_edit`/test suite. Đọc không giới hạn số file liên quan theo dấu vết phụ thuộc và đối chiếu đúng/đủ với yêu cầu người dùng;',
          '2) Nếu ổn và đáp ứng đúng yêu cầu thì trả `OK — no issues`; nếu có lỗi/rủi ro/lệch yêu cầu thì liệt kê ĐẦY ĐỦ (không giới hạn số dòng) kèm mức `[Critical]`/`[High]`/`[Medium]`, `file:line`, nguyên nhân và hướng sửa;',
          '3) Chỉ agent chính mới sửa lại file nếu có lỗi thật rồi mới kết luận;',
          '4) Ngay sau khi có kết quả review, agent chính PHẢI hiển thị cho người dùng bằng ngôn ngữ tự nhiên: (a) tổng quan kết quả review (đạt `OK — no issues` hay phát hiện những lỗi/rủi ro nào), và (b) nếu phải sửa tiếp dựa vào kết quả review thì nêu rõ sẽ sửa/đã sửa những gì ở đâu và vì sao (không âm thầm sửa mà không báo).'
        ].join(' '),
        { deliverAs: 'followUp' }
      );
    }
  });
}
