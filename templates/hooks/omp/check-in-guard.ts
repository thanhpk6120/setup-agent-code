// @orca-managed-pi-extension
// Check-in guard for OMP: never kills processes; blocks pure sleep-polling,
// tracks running process-tool jobs, and prompts once per job for check-in on agent_end.
interface PiInstance {
  on(event: string, handler: (event: unknown, ctx?: unknown) => unknown): void;
  sendUserMessage?(text: string, opts?: { deliverAs?: string }): unknown;
}

const SHELL_TOOLS = new Set(['bash', 'shell', 'powershell', 'run_command', 'exec_command', 'shell_command']);
const PURE_SLEEP_RE = /^\s*(?:sleep\s+\d+(?:\.\d+)?[smhd]?|start-sleep(?:\s+-(?:s|seconds|m|milliseconds))?\s+\d+|timeout\s+\/t\s+\d+(?:\s+\/nobreak)?)\s*$/i;
const JOB_RUN_RE = /(?:^|[_:])(?:proc|job)_run$/i;
const JOB_CHECK_RE = /(?:^|[_:])(?:proc|job)_(?:wait|status)$/i;
const JOB_STOP_RE = /(?:^|[_:])(?:proc|job)_stop$/i;
const JOB_LIST_RE = /(?:^|[_:])(?:proc|job)_list$/i;
const JOB_ANY_RE = /(?:^|[_:])(?:proc|job)_(?:run|wait|status|stop|list)$/i;
const NOT_FOUND_RE = /job not found/i;
const GATE_FOLLOWUP_RE = /^(?:Stop hook blocked termination:|\[CHECK-IN REQUIRED\]|\[Review Gate\]|\[Memorix Gate\])/i;

function readAgentId(val: unknown): string {
  if (!val) return '';
  if (typeof val === 'string') return val.trim().toLowerCase();
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    return String(obj.id || obj.name || '').trim().toLowerCase();
  }
  return '';
}

function isDisabled(ctx?: unknown, event?: unknown): boolean {
  if (process.env.REVIEW_GATE_READONLY === '1' || process.env.REVIEW_GATE_READONLY === 'true') return true;
  const ctxObj = ctx && typeof ctx === 'object' ? (ctx as Record<string, unknown>) : null;
  const evObj = event && typeof event === 'object' ? (event as Record<string, unknown>) : null;
  return readAgentId(ctxObj?.agent) === 'advisor-readonly' || readAgentId(evObj?.agent) === 'advisor-readonly';
}

function getCommandText(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const obj = input as Record<string, unknown>;
  for (const key of ['command', 'CommandLine', 'cmd', 'script', 'Script']) {
    if (typeof obj[key] === 'string' && (obj[key] as string).trim()) return obj[key] as string;
  }
  return '';
}

function extractText(val: unknown, depth = 0): string {
  if (val == null || depth > 5) return '';
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) {
    return val.map((item) => extractText(item, depth + 1)).filter(Boolean).join('\n');
  }
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.content === 'string') return obj.content;
    if (Array.isArray(obj.content)) return extractText(obj.content, depth + 1);
    if (obj.output != null) return extractText(obj.output, depth + 1);
    if (obj.result != null) return extractText(obj.result, depth + 1);
    try { return JSON.stringify(val); } catch { return ''; }
  }
  return '';
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (!text) return null;
  const trimmed = text.trim();
  try {
    const obj = JSON.parse(trimmed);
    if (obj && typeof obj === 'object') return obj as Record<string, unknown>;
  } catch {}
  const m = trimmed.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const obj = JSON.parse(m[0]);
      if (obj && typeof obj === 'object') return obj as Record<string, unknown>;
    } catch {}
  }
  return null;
}

export default function (pi: PiInstance) {
  let pendingJobs: string[] = [];
  const warnedJobs = new Set<string>();

  pi.on('session_start', (event: unknown, ctx?: unknown) => {
    if (isDisabled(ctx, event)) return;
    pendingJobs = [];
    warnedJobs.clear();
  });

  pi.on('before_agent_start', (event: unknown, ctx?: unknown) => {
    if (isDisabled(ctx, event)) return;
    const ev = event && typeof event === 'object' ? (event as Record<string, unknown>) : null;
    const prompt = (typeof ev?.prompt === 'string' ? ev.prompt : extractText(ev?.message ?? ev?.input)).trim();
    if (prompt && !GATE_FOLLOWUP_RE.test(prompt)) {
      warnedJobs.clear();
    }
  });

  pi.on('tool_call', async (event: unknown) => {
    if (!event || typeof event !== 'object') return;
    const ev = event as Record<string, unknown>;
    const toolName = String(ev.toolName || ev.name || '').trim().toLowerCase();
    if (!SHELL_TOOLS.has(toolName)) return;

    const cmd = getCommandText(ev.input);
    if (cmd && PURE_SLEEP_RE.test(cmd)) {
      return {
        block: true,
        reason: '[CHECK-IN REQUIRED] Khong dung lenh sleep de cho/poll tien trinh! Hay dung MCP process-tool (proc_run / proc_wait) de kiem tra theo chu ky ma khong kill tien trinh.'
      };
    }
  });

  pi.on('tool_result', async (event: unknown, ctx?: unknown) => {
    if (isDisabled(ctx, event) || !event || typeof event !== 'object') return;
    const ev = event as Record<string, unknown>;
    const toolName = String(ev.toolName || ev.name || '').trim();
    if (!JOB_ANY_RE.test(toolName)) return;

    const rawResp = ev.content ?? ev.result ?? ev.output;
    const rawRespObj = rawResp && typeof rawResp === 'object' && !Array.isArray(rawResp) ? (rawResp as Record<string, unknown>) : null;
    const text = extractText(rawResp);
    const isErr = ev.isError === true || ev.error != null || ev.ok === false || rawRespObj?.isError === true || rawRespObj?.error != null || /^Error:/i.test(text.trim());
    const parsed = isErr ? null : parseJsonObject(text);
    const inp = ev.input && typeof ev.input === 'object' ? (ev.input as Record<string, unknown>) : {};

    if (JOB_RUN_RE.test(toolName)) {
      const jid = typeof parsed?.jobId === 'string' ? parsed.jobId : '';
      if (!isErr && jid && parsed?.status === 'running') {
        if (!pendingJobs.includes(jid)) pendingJobs.push(jid);
        warnedJobs.delete(jid);
      }
      return;
    }
    if (JOB_CHECK_RE.test(toolName)) {
      const jid = (typeof parsed?.jobId === 'string' ? parsed.jobId : '') || (typeof inp.jobId === 'string' ? inp.jobId : '');
      if (!jid) return;
      if ((isErr || parsed === null) && NOT_FOUND_RE.test(text)) {
        pendingJobs = pendingJobs.filter((id) => id !== jid);
        warnedJobs.delete(jid);
      } else if (!isErr && parsed !== null && typeof parsed.status === 'string') {
        if (parsed.status === 'running') {
          if (!pendingJobs.includes(jid)) pendingJobs.push(jid);
        } else {
          pendingJobs = pendingJobs.filter((id) => id !== jid);
          warnedJobs.delete(jid);
        }
      }
      return;
    }
    if (JOB_STOP_RE.test(toolName)) {
      const jid = (typeof parsed?.jobId === 'string' ? parsed.jobId : '') || (typeof inp.jobId === 'string' ? inp.jobId : '');
      const hasJobShape = parsed !== null && (typeof parsed.jobId === 'string' || typeof parsed.stopped === 'boolean');
      const stillRunning = parsed?.status === 'running' && parsed?.stopped === false;
      if (jid && (((isErr || parsed === null) && NOT_FOUND_RE.test(text)) || (!isErr && hasJobShape && !stillRunning))) {
        pendingJobs = pendingJobs.filter((id) => id !== jid);
        warnedJobs.delete(jid);
      }
      return;
    }
    if (JOB_LIST_RE.test(toolName) && !isErr && Array.isArray(parsed?.jobs)) {
      const runningIds = new Set(
        (parsed.jobs as Array<Record<string, unknown>>)
          .filter((j) => j?.status === 'running' && typeof j?.jobId === 'string')
          .map((j) => j.jobId as string)
      );
      pendingJobs = pendingJobs.filter((id) => runningIds.has(id));
      for (const id of [...warnedJobs]) {
        if (!runningIds.has(id)) warnedJobs.delete(id);
      }
    }
  });

  pi.on('agent_end', (event: unknown, ctx?: unknown) => {
    if (isDisabled(ctx, event) || pendingJobs.length === 0) return;
    const ev = event && typeof event === 'object' ? (event as Record<string, unknown>) : null;
    if (ev?.willContinue === true) return;
    const unwarned = pendingJobs.filter((id) => !warnedJobs.has(id));
    if (unwarned.length === 0) return;
    for (const id of unwarned) warnedJobs.add(id);
    if (typeof pi.sendUserMessage === 'function') {
      return pi.sendUserMessage(
        `[CHECK-IN REQUIRED] Con process-tool dang chay chua kiem tra (${unwarned.join(', ')}). Khong kill tien trinh, nhung hay goi proc_wait / proc_status de kiem tra truoc khi ket thuc turn.`,
        { deliverAs: 'followUp' }
      );
    }
  });
}
