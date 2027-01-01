---
name: orchestrate
description: Delegate non-trivial coding tasks to isolated ACP worker sessions through the `orchestrator` MCP server. Use when a task is large, benefits from a fresh worker context/cache, or is better done independently; keep simple tasks direct.
---

# Orchestrate (Claude host)

Use the `mcp__orchestrator__orchestrate_*` tools to delegate work to isolated ACP worker sessions. The host session stays the decision-maker; the daemon keeps worker sessions and cache alive.

## When to delegate

- Delegate: multi-file implementation/refactor, independent investigation/research, work better isolated from the host context, or tasks where a persistent worker session saves tokens.
- Do not delegate: quick lookups, tiny single-file edits, or anything you can finish directly in 1–2 steps.
- Delegation is **ACP-only**. Never emulate delegation by spawning native subagents or other agent CLIs.
- **Gate nudge = auto-handoff:** when `[Orchestrator Gate]` reports the direct-edit threshold was crossed (multiple files / repeated edits), decide yourself — if the remaining work truly needs the orchestrator, call `orchestrate_dispatch` immediately in the same turn without asking the user for confirmation; if the remaining work is small or the orchestrator MCP is unavailable/fails, keep editing directly (the gate never blocks edits).

## Workflow

1. Call `orchestrate_dispatch` with:
   - `task` (clear goal + constraints), `role` (`implement` for writes, `research` for read-only), `cwd` (workspace root if not the host cwd), and `acceptance` when verification matters.
   - `hostSessionToken` is resolved server-side from the current Claude host session (via the installed session pointer hook); omit it rather than inventing a custom token.
   - Use a stable `clientRequestId` for safe retries.
2. If the tool returns `state: "queued"` or `"running"`, tell the user briefly which agent/role is working, then call `orchestrate_wait` with `taskId` and a wait chunk ≤ 45s. Repeat while still running; do not end the turn while a foreground job is active.
3. Terminal states: `done | failed | cancelled | stalled | interrupted | expired`.
   - On `done`: inspect `result.summary`, `result.changedFiles`, and `permissionDecisions`; verify files/diff yourself instead of trusting the summary.
   - On failure: read `error.code/retryable/hint`; retry once with a new `clientRequestId` only when safe, or fall back to doing the task directly with a short warning.
4. If the worker changed files, the orchestrator writes a delegated-edit marker; the Review Gate Stop hook triggers review. Follow its instructions, fix valid findings (in the host or by re-dispatching to the same worker session), then re-review until clean.
5. Final user summary: agent/role used, what changed, verification, remaining risk. If the orchestrator MCP/tool is unavailable, do the task directly and report the fallback.

## Health / recovery

- `orchestrate_health` shows daemon/ACP binary/agent cooldown/session state; use `{ action: "reset" }` after fixing quota/auth to clear cooldown/circuit, `{ action: "probe" }` to recheck binaries.
- `orchestrate_status` (taskId or sessionKey) and `orchestrate_jobs` help recover after restart/crash.
- `orchestrate_cancel` stops a queued/running job and closes its worker session safely.
