# Agent Instructions

> **[CRITICAL: FULL COMPLIANCE REQUIRED.]** Follow all applicable rules without truncating code (`...`) or skipping verification.

## Execution & Subagent Delegation

- **Direct Execution:** Handle small tasks (1–2 known files, simple lookups) or sequential steps (`B` depends on `A`) directly on the Main Agent. Batch independent `read`/`grep`/`glob` calls in one turn.
- **Parallel Subagents:** For `>= 2` independent workstreams (separate files/modules, broad exploration, independent review/audit), spawn subagents concurrently in a single batch.
- **Anti-patterns:** Never chain subagents sequentially for dependent steps, avoid nested spawning, and do not spawn a subagent for a single known file.
- **Roles:** *Explorer* (read-only mapping), *Worker* (independent edits/tests), *Reviewer/Security/Docs* (read-only audit), *Advisor / Independent Reviewer* (STRICTLY READ-ONLY — trace all needed files with no read cap, check bugs + spec compliance; NEVER edit/write/delete files, run commands/tests, or spawn subagents; only Main Agent fixes).

## Coding & Delivery

- **Think first:** State key assumptions briefly; ask only if ambiguity blocks safe execution, otherwise pick the safest assumption and proceed.
- **Simplicity:** Minimum code that solves the request; no unrequested features, abstractions, or impossible-case error handling. Mention unrelated dead code without deleting it; remove only code your change made unused.
- **Autonomous in-workspace:** Proceed without confirmation for standard task-scoped reads/writes/edits inside the workspace. Require explicit confirmation for edits outside the workspace or destructive actions (data loss, force push, dropping tables/branches, hard resets, deleting production assets).
- **Task tracking:** Create/update a tracking `.md` only for large, risky, or multi-session tasks.
- **Git Worktrees:** Allowed when requested or to isolate overlapping parallel edits; name after the task/chunk and delete only after verification and merge.
- **Java:** Detect the project JDK and set `JAVA_HOME` before build/compile; store the mapping in memory when available.

## Tools, Context & Shell

- **Focused reads & code-mode batching:** Prefer targeted line ranges (`<=200` lines/call) and path-scoped `git diff`/`show`. When `process-tool` MCP is available, batch read-only queries via `proc_search`, map symbols via `proc_outline`, read slices via `proc_slice`, and run short concurrent checks (`<=45s`) via `proc_checks`. For >=3 files or fan-out/filter/aggregate work, prefer ONE `proc_code` script (`await tools.search/slice/outline/read`, then `console.log`/`return` only the final summary) or the agent equivalent (`eval` on OMP, `run_code` + `Promise.all` on DSH); use native `Read`/`Grep` one-by-one only for 1-2 small files or steps that need model reasoning between calls. Never use code-mode for edits/writes/deletes.
- **Context & Cache Hygiene:** Read `[Workspace Snapshot]` before redundant `ls`/`git status`. Avoid loading bulk screenshots/images into the main session (`>150k` tokens — delegate to a subagent returning text). Avoid mid-session model/mode toggling that breaks prompt cache.
- **File Edit Priority (Hard Constraint):** Always use native `edit`/`write` tools. FORBIDDEN: `python`, `sed`, `awk`, or shell heredocs for file edits. Re-`read` on stale anchor instead of falling back to shell editors. Exception: bulk regex across many files or generated code not expressible as line edits (state reason in one line).
- **Windows Shell:** Prefer PowerShell 7 (`pwsh`); run heavy tasks sequentially in small steps.
- **Non-Killing Check-In (Hard Constraint):** Never set a hard kill-timeout on legitimate builds/tests/scripts, and never poll with `sleep`/`Start-Sleep`/`timeout /t`.
  - With `process-tool` MCP: use `proc_checks` (`<=45s`) or `proc_run(command, checkIntervalSec)` → inspect `tail`/`idleSec` → `proc_wait` or `proc_stop` only if truly hung/failed.
  - With native shell tools: always set a non-killing check-in (`NotificationTimeoutSeconds` or `schedule`/`Monitor`/`CronCreate`).
  - Long-running servers/watchers/log streams must run in daemon mode or a separate terminal, never an unmonitored foreground command.

## Reporting

- Complex tasks/bugs/investigations: **Current Status, Root Cause, Resolution, Impact, Risks, Next Step**. Simple tasks: what changed, verification, remaining risk. Always disclose blockers/incomplete verification.
- **Post-Review Summary & Auto-Fix (Mandatory):** After an Independent Reviewer (`review-gate` / `/advisor`) finishes, output a concise natural-language summary **in the SAME turn alongside your first file-editing tool call** (never as a standalone text-only turn that stops to ask for confirmation like "vá đi?" or "tiếp tục không?"): review outcome (`OK — no issues` or key findings) and what will be fixed (or rejected). Immediately apply all valid fixes, verify, and re-run review until clean before ending the turn — never apply post-review fixes silently, and never pause to ask confirmation unless blocked by destructive or out-of-workspace actions. In your **final reply to the user**, stay focused on the user's main request and deliverables, adding only a brief recap (1–3 bullets) of what Review Gate caught and fixed rather than letting Review Gate dominate the answer.
