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

function isRealUserTurnStart(step) {
  if (!step || step.type !== 'USER_INPUT') return false;
  if (step.source && step.source !== 'USER_EXPLICIT') return false;
  const text = typeof step.content === 'string' ? step.content.trim() : '';
  if (text.startsWith('<SYSTEM_MESSAGE>')) return false;
  return true;
}

function isCompactionStep(step) {
  if (!step) return false;
  if (step.type === 'CHECKPOINT') return true;
  if (step.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string' && /# Resuming from a compaction/i.test(step.content)) return true;
  return false;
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
  if (!hash) return { seenStart: false, lastCompactIdx: -1, lastContextGapTurn: -1 };
  const statePath = path.join(os.tmpdir(), `memorix-gate-state-${hash}.json`);
  const legacyMarker = path.join(os.tmpdir(), `memorix-gate-${hash}.seen`);
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return {
        seenStart: Boolean(parsed?.seenStart),
        lastCompactIdx: Number.isInteger(parsed?.lastCompactIdx) ? parsed.lastCompactIdx : -1,
        lastContextGapTurn: Number.isInteger(parsed?.lastContextGapTurn) ? parsed.lastContextGapTurn : -1
      };
    }
  } catch {}
  return {
    seenStart: fs.existsSync(legacyMarker),
    lastCompactIdx: -1,
    lastContextGapTurn: -1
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

function handlePost(payload) {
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

  const entries = [];
  for (let i = startIdx; i < steps.length; i++) {
    const calls = extractToolCalls(steps[i]);
    for (let pos = 0; pos < calls.length; pos++) {
      const call = calls[pos];
      if (!call.isMemorix) continue;
      const respLines = findToolResponseLines(steps, i, pos);
      const shortName = call.name.replace(/^mcp_memorix_/, '');
      const header = `> **Memorix** \`${shortName}\``;
      const body = respLines.length > 0 ? respLines.map((l) => `> ${l}`).join('\n') : '> *(executed)*';
      entries.push(`${header}\n${body}`);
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
  return '[Memorix] Đầu session mới: hãy gọi MCP tool `memorix_search({ query: "<từ khóa task>", quality: "fast" })` (và `memorix_project_context` nếu cần tóm tắt repo; nếu chạy trên Antigravity App và báo lỗi chưa nhận diện được git project/workspace root, gọi `memorix_session_start({ projectRoot: "<workspace>" })` trước).';
}

async function handleStart(payload) {
  const transcriptPath = payload.transcriptPath || payload.transcript_path;
  const steps = readSteps(transcriptPath);

  let lastUserIdx = -1;
  let lastUserText = typeof payload.prompt === 'string' ? payload.prompt : '';
  let lastCompactIdx = -1;
  let lastLoadIdx = -1;

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (isRealUserTurnStart(st)) {
      lastUserIdx = i;
      if (typeof st.content === 'string') lastUserText = st.content;
    }
    if (isCompactionStep(st)) {
      lastCompactIdx = i;
    }
    for (const call of extractToolCalls(st)) {
      if (MEMORIX_LOAD_RE.test(call.name)) lastLoadIdx = i;
    }
  }

  const hash = getSessionHash(payload, transcriptPath);
  const state = readGateState(hash);
  const isTrivial = recallMod?.isTrivialPrompt ? recallMod.isTrivialPrompt(lastUserText) : false;
  const isContextGap = recallMod?.isContextGapPrompt ? recallMod.isContextGapPrompt(lastUserText) : false;

  let reason = '';
  if (lastCompactIdx >= 0 && lastCompactIdx > state.lastCompactIdx && lastLoadIdx < lastCompactIdx) {
    reason = 'post-compact';
  } else if (!state.seenStart && lastLoadIdx === -1) {
    if (isTrivial) return {};
    reason = 'session-start';
  } else if (isContextGap && lastUserIdx !== state.lastContextGapTurn && lastLoadIdx < lastUserIdx) {
    reason = 'context-gap';
  } else {
    return {};
  }

  const nextState = {
    seenStart: true,
    lastCompactIdx: Math.max(state.lastCompactIdx, lastCompactIdx),
    lastContextGapTurn: reason === 'context-gap' ? lastUserIdx : state.lastContextGapTurn
  };
  writeGateState(hash, nextState);

  const cwd = payload.cwd || payload.workspaceRoot || payload.projectRoot || process.cwd();
  let messageText = '';
  let recalled = null;
  if (recallMod?.recallProjectMemories && process.env.MEMORIX_AUTO_RECALL !== '0') {
    try {
      recalled = await recallMod.recallProjectMemories({ cwd, prompt: lastUserText, reason });
      if (recalled?.ok && recalled.text) {
        messageText = recalled.text;
      }
    } catch {}
  }

  if (!messageText) {
    messageText = getFallbackStartText(reason);
  }

  const useLegacyUserMarkdown = process.env.MEMORIX_GATE_AGY_USER_MARKDOWN === '1' || process.env.MEMORIX_GATE_AGY_USER_MARKDOWN === 'true';
  const legacyBanner = recalled?.ok
    ? `> **Memorix** \`${reason}\` — đã tự động nạp ${recalled.matchedCount + recalled.recentCount} ký ức (${recalled.elapsedMs}ms)`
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
  if (payload.continuationActive === true || (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL')) {
    return {};
  }
  const transcriptPath = payload.transcriptPath || payload.transcript_path;
  const { turnStartIdx, steps } = getCurrentTurn(readSteps(transcriptPath));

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
        ? handlePost(payload)
        : handleStop(payload);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

main();
