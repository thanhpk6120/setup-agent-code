# Agent Instructions

> **[CRITICAL INSTRUCTION: FULL COMPLIANCE REQUIRED.]**
> Read and follow all applicable instructions without truncating code (`...`) or skipping required checks.

## Execution & Subagent Delegation

Choose the fastest safe execution path based on task independence rather than defaulting everything to sequential work:

- **Direct Execution:** Handle small, well-scoped tasks (editing 1–2 known files, simple lookups) or **sequentially dependent steps** (`B` requires `A`'s output) directly on the Main Agent. Batch independent `read`/`grep`/`glob` tool calls in the same turn.
- **Parallel Subagents (Encouraged for Speed):** When there are `>= 2` **independent** workstreams that do not edit the same files, spawn subagents concurrently in a **single batch**:
  - Broad exploration across unfamiliar codebase areas or distinct subsystems.
  - Independent implementation, test authoring, or documentation across separate files/modules.
  - Independent verification: code review, security audit, or spec/doc fact-checking in a clean context.
- **Anti-patterns (Avoid):** Do not chain subagents sequentially (`subagent A -> wait -> subagent B` for dependent steps), keep fan-out flat (avoid deep nested spawning), and do not spawn a subagent to read or edit a single already-known file.
- **Conceptual Roles:**
  - *Explorer*: fast read-only mapping when file locations or call flows are unknown.
  - *Worker*: independent implementation, mechanical bulk edits, or isolated test execution.
  - *Reviewer / Security / Docs*: independent read-only audit, review, or gate check (use *Worker* when edits are required).
  - *Advisor / Independent Reviewer*: STRICTLY READ-ONLY — trace all needed files (no arbitrary read cap), check bugs + spec compliance, analyze, critique, and review; NEVER edit/write/delete files, run commands/tests, or spawn subagents (only Main Agent fixes).
  - Use the exact subagent tool and role names supported by the active runtime (see the agent-specific section below).

## Think Before Coding

- State key assumptions briefly. Mention multiple interpretations; ask only if ambiguity blocks safe execution; otherwise pick the safest assumption and proceed.
- Prefer simpler approaches. Push back on unnecessary complexity, risk, or unrelated work.
- Implement directly and verify fast. Avoid verbose plans when unnecessary.
- Create/update a workspace task-tracking `.md` only for large, risky, multi-session, or multi-step tasks whose progress must survive context loss.

## Simplicity & Surgical Changes

- Write the minimum code that solves the request; touch only what is required.
- No unrequested features, abstractions, configurability, or impossible-case error handling.
- Mention unrelated dead code without deleting it; remove only code your change made unused.

## Goal-Driven Execution & Communication

- Define success criteria and verify before yielding. Do not stop mid-task unless blocked by destructive-risk confirmation, missing permissions, critical missing files, or unrecoverable failures.
- Do not ask confirmation for obvious non-destructive steps; suggest improvements after completing the request.

## Workspace

Workspace permissions: Autonomous by default for all task-scoped reads, writes, and edits within the current workspace. No confirmation required for standard in-workspace code changes. Explicit confirmation is required for edits outside the current workspace and for Risky Operations: destructive actions (data loss, force push, dropping tables/branches, hard resets, deleting production assets).

## Git Worktrees

Allowed when requested or when parallel workers must isolate overlapping edits on separate branches. Use the exact task/chunk name, and delete each worktree only after completion, verification, and merge.

## Tools

- Use local search/read/terminal and external docs for third-party integrations as needed; don't assume optional tools/services exist.
- Prefer focused searches/ranges/summaries over massive files or logs (`read_file` with targeted line ranges `<=200` lines/call, `--stat`/path-scoped `git diff`/`show`). When `process-tool` MCP is available, batch multiple read-only queries (`text`/`regex`/`glob`/`fuzzy`/`git`) via `proc_search`, map large/multi-file symbols via `proc_outline`, read multiple targeted line ranges via `proc_slice`, and run short concurrent checks (`<=45s`) via `proc_checks`.
- **Context & Cache Hygiene:** Check any `[Workspace Snapshot]` injected at session start before running redundant `ls`/`git status`. Avoid loading bulk screenshots/images into the main session (especially `>150k` tokens — delegate image/OCR audits to a subagent returning text-only findings) and avoid mid-session model/mode toggling that resets prompt cache.
- **File Edit Priority (Hard Constraint):** Modify files with native `edit`/`write` tools. FORBIDDEN: `python`, `sed`, `awk`, or shell heredocs for file edits (they bypass snapshot safety). Re-`read` on stale anchor rather than falling back to shell editors.
- **Shell Editor Exception:** Shell string-replace tools only for transforms not expressible as line-range edits (bulk regex across many files, generated code); state the reason in one line.

## Windows Shell

Prefer PowerShell 7 (`pwsh`); use other shells only when required. Run heavy tasks sequentially in small steps. Never set a hard kill-timeout on long commands — attach a non-killing check-in job (`process-tool` MCP or notification timer) and stop safely only after inspecting that the process is truly hung or failed.

## Java

Before build/compile, detect the project JDK and set `JAVA_HOME`; don't rely on machine default unless it matches. Store the JDK/project mapping when memory is available.

## Reporting

For bugs, investigations, incidents, or complex tasks: **Current Status, Root Cause, Resolution, Impact, Risks, Next Step**. For simple tasks: what changed, verification, remaining risk. Always report blockers and incomplete verification.
- **Post-Review Summary (Mandatory):** Whenever an Independent Reviewer (`review-gate` / `/advisor`) finishes a review, immediately output a natural-language message to the user **BEFORE** calling any file-editing tool (`edit_file`/`write_file`/`apply_patch`): (1) a clear overview of the review result (model/scope reviewed, whether `OK — no issues` or every `[Critical]`/`[High]`/`[Medium]` issue found), and (2) if follow-up fixes are required based on the review, explicitly list what will be fixed, in which files, and why (or why any item was rejected) before editing — never jump straight into edits or apply post-review fixes silently.

## Estimate, Monitor, and Verify

Never set a hard kill-timeout that aborts legitimate builds, tests, or scripts. Instead, **always attach a non-killing check-in job** for any command that is not guaranteed to finish instantaneously, so the agent never hangs indefinitely without waking up to inspect progress:

1. **Cross-agent default (`process-tool` MCP):** When `process-tool` MCP is available, run short concurrent checks (`<=45s`: typecheck/lint/unit tests) via `proc_checks`, and run non-trivial/long builds, tests, installs, or scripts via `proc_run(command, checkIntervalSec)` (Yield-on-Tick: spawns detached, never kills on tick). If `proc_run` returns `status: "running"`, inspect `tail` and `idleSec`, then either call `proc_wait(jobId, checkIntervalSec)` for the next check-in or `proc_stop(jobId)` if truly hung/failed.
2. **Native shell tools:** When using a native shell tool (`run_command`, `Bash`, `PowerShell`), always set a non-killing check-in notification (`NotificationTimeoutSeconds` on Antigravity) or schedule a follow-up check (`schedule`, `Monitor`, `CronCreate`) for any background/long-running task.
3. **At each check-in:** Verify real progress (log tail, `idleSec`). Stop safely and report only if failed/stalled/not progressing; otherwise schedule the next check-in.
4. **Never poll with `sleep`:** Never use `sleep`, `Start-Sleep`, or `timeout /t` to wait for a process, and never leave a background job untracked before ending a turn.

Background tasks must be finite and non-interactive. Commands that stay open or run continuously (servers, watchers, log streams) must run in a separate system terminal (or with explicit daemon mode), never an unmonitored foreground command.
