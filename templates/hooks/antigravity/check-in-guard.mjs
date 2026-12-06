#!/usr/bin/env node
// PreToolUse check-in guard for Antigravity CLI & App.
// Enforces non-killing check-in timers on run_command (NotificationTimeoutSeconds)
// and blocks pure sleep-polling commands in favor of schedule / MCP process-tool.
import fs from 'node:fs';
import process from 'node:process';

const MAX_NOTIFICATION_TIMEOUT_SEC = 180;

const MISSING_CHECKIN_REASON = [
  '[CHECK-IN REQUIRED] Thieu NotificationTimeoutSeconds tren run_command!',
  'Khong kill tien trinh, nhung BAT BUOC dat moc kiem tra (1..180s, vd NotificationTimeoutSeconds: 60 hoac 120) de he thong bao thuc neu lenh chay lau/treo.',
  'Neu la daemon/server chay lien tuc, dat IsDaemon: true; hoac dung MCP process-tool (proc_run / proc_wait).'
].join('\n');

const TOO_LARGE_CHECKIN_REASON = [
  `[CHECK-IN REQUIRED] NotificationTimeoutSeconds vuot qua muc tran ${MAX_NOTIFICATION_TIMEOUT_SEC}s!`,
  `Dat NotificationTimeoutSeconds <= ${MAX_NOTIFICATION_TIMEOUT_SEC} (vd 60, 120 hoac 180) de check-in dinh ky som thay vi im lang qua lau.`,
  'Voi tien trinh chay dai (> 3 phut), khuyen nghi dung MCP process-tool (proc_run / proc_wait) hoac tool schedule.'
].join('\n');

const SLEEP_POLL_REASON = [
  '[CHECK-IN REQUIRED] Khong dung lenh sleep de cho/poll tien trinh!',
  'Hay dung tool schedule (timer) hoac MCP process-tool (proc_wait) de kiem tra theo chu ky ma khong treo turn.'
].join('\n');

const PURE_SLEEP_RE = /^\s*(?:sleep\s+\d+(?:\.\d+)?[smhd]?|start-sleep(?:\s+-(?:s|seconds|m|milliseconds))?\s+\d+|timeout\s+\/t\s+\d+(?:\s+\/nobreak)?)\s*$/i;

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function deny(reason) {
  fs.writeSync(1, `${JSON.stringify({ decision: 'deny', reason })}\n`);
}

function getCommandText(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['CommandLine', 'command', 'cmd', 'script', 'Script']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key];
  }
  return '';
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) return;

  let payload;
  try { payload = JSON.parse(raw); } catch { return; }

  const toolName = String(
    payload?.toolCall?.name ?? payload?.tool_name ?? payload?.toolName ?? payload?.name ?? ''
  ).trim();

  let toolArgs = payload?.toolCall?.args ?? payload?.toolCall?.arguments ?? payload?.tool_input ?? payload?.input;
  if (typeof toolArgs === 'string') {
    const trimmed = toolArgs.trim();
    if (trimmed.startsWith('{')) {
      try { toolArgs = JSON.parse(trimmed); } catch {}
    }
  }
  if (!toolArgs || typeof toolArgs !== 'object') return;

  const cmd = getCommandText(toolArgs);
  if (cmd && PURE_SLEEP_RE.test(cmd)) {
    deny(SLEEP_POLL_REASON);
    return;
  }

  const isRunCommand = toolName === 'run_command' || Object.prototype.hasOwnProperty.call(toolArgs, 'CommandLine');
  if (!isRunCommand) return;

  if (toolArgs.IsDaemon === true) return;

  const nts = Number(toolArgs.NotificationTimeoutSeconds);
  if (!Number.isFinite(nts) || nts <= 0) {
    deny(MISSING_CHECKIN_REASON);
  } else if (nts > MAX_NOTIFICATION_TIMEOUT_SEC) {
    deny(TOO_LARGE_CHECKIN_REASON);
  }
}

await main();
