// Pure helpers for the OpenCode TUI HUD (no JSX/Solid imports so tests can import them directly).
// Reads `<tmp>/opencode-review-gate-live-<workspaceHash>.json` written by hooks/review-gate-run.mjs.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const LIVE_PREFIX = "opencode-review-gate-live-";
export const LIVE_STALE_MS = 60_000;
export const LIVE_FINISHED_TTL_MS = 20_000;

export function oneLine(value, max = 48) {
  const text = String(value ?? "").replace(/[\x00-\x1f\x7f]/g, "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

export function fmtElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return seconds ? `${minutes}m${String(seconds).padStart(2, "0")}s` : `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function preferRun(candidate, best, isRunning) {
  if (!best) return candidate;
  const bestRun = best.status === "running" ? 1 : 0;
  const entryRun = isRunning ? 1 : 0;
  if (entryRun !== bestRun) return entryRun > bestRun ? candidate : best;
  if (entryRun) {
    return (Number(candidate.startedAt) || 0) > (Number(best.startedAt) || 0) ? candidate : best;
  }
  return (Number(candidate.finishedAt) || 0) > (Number(best.finishedAt) || 0) ? candidate : best;
}

export function selectLiveRun(files, sessionId = "", { now = Date.now(), isAlive = pidAlive } = {}) {
  let best = undefined;
  for (const parsed of files) {
    const runsObj = parsed && typeof parsed === "object" ? parsed.runs : null;
    if (!runsObj || typeof runsObj !== "object" || Array.isArray(runsObj)) continue;
    for (const entry of Object.values(runsObj)) {
      if (!entry || typeof entry !== "object") continue;
      const sid = typeof entry.sessionId === "string" ? entry.sessionId.trim() : "";
      if (sessionId && sid !== sessionId) continue;
      if (!sessionId && sid) continue;
      const pid = Number(entry.pid) || 0;
      const isRunning = entry.status === "running"
        && Number.isFinite(entry.updatedAt)
        && now - Number(entry.updatedAt) < LIVE_STALE_MS
        && isAlive(pid);
      const isFinished = entry.status !== "running"
        && (entry.status === "done" || entry.status === "error")
        && Number.isFinite(entry.finishedAt)
        && now - Number(entry.finishedAt) <= LIVE_FINISHED_TTL_MS;
      if (!isRunning && !isFinished) continue;
      best = preferRun(entry, best, isRunning);
    }
  }
  return best;
}

export function formatLiveLine(live, now = Date.now()) {
  if (!live || typeof live !== "object") return "";
  const backend = (typeof live.backend === "string" && live.backend.trim() ? live.backend.trim() : "cli").toUpperCase();
  const model = typeof live.model === "string" && live.model && live.model !== "inherit" ? live.model : "review";
  if (live.status === "running") {
    const elapsed = fmtElapsed(Math.max(0, now - (Number(live.startedAt) || now)));
    const pulse = Math.floor(now / 1000) % 2 === 0 ? "♥" : "♡";
    const meta = [`reads:${Number(live.reads) || 0}`];
    if (Number(live.thinkingTokens) > 0) meta.push(`think:${live.thinkingTokens}`);
    else if (Number(live.thinkingChars) > 0) meta.push(`think:${live.thinkingChars}c`);
    const activity = oneLine(live.lastActivity, 40);
    if (activity && activity !== "starting") meta.push(activity);
    return `🔍 RG ${model}[${backend}] ${elapsed} ${pulse} ${meta.join(" │ ")}`;
  }
  const dur = fmtElapsed(Math.max(0, (Number(live.finishedAt) || now) - (Number(live.startedAt) || now)));
  const verdict = oneLine(live.verdict || (live.status === "error" ? "Error" : "Done"), 80);
  return `🔍 RG ${model}[${backend}] ${dur} ${verdict}`;
}

export function liveLineFromDir(dir, sessionId = "", opts = {}) {
  const files = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(LIVE_PREFIX) || !name.endsWith(".json")) continue;
      try {
        files.push(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
      } catch {
        // Partial/empty file while the runner is writing: try again next tick.
      }
    }
  } catch {
    return "";
  }
  return formatLiveLine(selectLiveRun(files, sessionId, opts), opts.now ?? Date.now());
}

/**
 * Mount the HUD slot on an OpenCode v2 TUI context. Returns a disposer, or a no-op
 * when the host context lacks the slot/storage capabilities.
 * `renderText` is injected by the JSX wrapper in tui.tsx so this stays testable.
 */
export function mountHudSlot(context, renderText, liveDir = os.tmpdir()) {
  const noop = () => {};
  if (typeof context?.ui?.slot !== "function" || typeof context?.storage?.memory !== "function") return noop;
  let disposeSlot;
  let timer;
  try {
    const [store, mutate] = context.storage.memory("hud-activity", { initial: { tick: 0 } });
    timer = setInterval(() => {
      try {
        mutate((draft) => {
          draft.tick = (Number(draft.tick) || 0) + 1;
        });
      } catch {
        // Store may be disposed during plugin unload.
      }
    }, 1000);
    timer?.unref?.();
    disposeSlot = context.ui.slot({
      append: "session.composer.top",
      render: (input) => {
        Number(store.tick);
        const sessionID = typeof input?.sessionID === "string" ? input.sessionID : "";
        const text = liveLineFromDir(liveDir, sessionID);
        return text ? renderText(text) : null;
      },
    });
  } catch {
    // HUD is best-effort; never break the OpenCode TUI startup.
  }
  return () => {
    try {
      clearInterval(timer);
    } catch {
      // Timer already cleared.
    }
    try {
      if (typeof disposeSlot === "function") disposeSlot();
    } catch {
      // Slot already disposed.
    }
  };
}
