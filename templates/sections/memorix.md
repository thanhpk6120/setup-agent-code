# Memorix — Memory Tools for Active Workspaces

Use Memorix via **MCP** (legacy per-tool CLI hooks are disabled to keep chat fast). Context loading is **event-driven** (zero overhead on steady turns, automatic when needed) and writes are explicit via MCP tools.

## Event-Driven Auto-Recall & Mandatory Lifecycle

1. **Auto-Recall & Pre-Compact Checkpoints (Hook-Managed Agents — Antigravity, Claude Code, Codex, OpenCode, OMP):**
   - `memorix-gate` runs with **0ms overhead on normal turns**, persists bounded pre-compact / in-flight edit checkpoints (`PreCompact`, `PostCompact`/`SessionStart(compact)`, `session.compaction`, `session_before_compact`, `/compact`, and debounced edit checkpoints), and automatically injects a `[Memorix Recall]` block (pre-compact checkpoint state + SQLite FTS5 memories, ~50–100ms, fail-open) ONLY when needed:
     - **Session start** (first non-trivial prompt)
     - **Post-compaction** (immediately after context compaction / `CHECKPOINT` / `compact_boundary`, even on system/continuation wake-ups and rewritten transcripts)
     - **Context-gap prompt** (when the user reports lost context, asks about prior decisions/history, or resumes earlier work)
   - Treat `[Memorix Recall]` items (`obs:<id>` and `### Trạng thái phiên trước lúc compact`) as your starting context before re-reading the codebase from scratch.
2. **When to Actively Call Memorix Read Tools:**
   - **No hook / missing recall (e.g., DSH, Goose, Roo Code, or fallback reminder):** On your first non-trivial turn, after compaction, or when resuming prior work, call `memorix_search({ query: "<task keywords>" })` (default persistent **hybrid** search: `fastembed` 384d LanceDB vector + SQLite FTS5 RRF, ~200–300ms; use `quality: "fast"` for instant pure lexical FTS5 ~100ms).
   - **Deepening or switching topics:** Whenever you switch to a different module/subsystem not covered by `[Memorix Recall]`, suspect missing history, or find `memorix_project_context` truncated `Project knowledge` / `Start here` (its default prompt budget is 180 tokens), call `memorix_search({ query: "<keywords>" })` (hybrid) and `memorix_detail({ typedRefs: ["obs:<id>"] })` for relevant records.
   - **Subagent handoff:** When delegating to a Worker/Explorer subagent (`invoke_subagent`), include relevant recalled decisions / `obs:<id>` summaries in the subagent prompt so it does not re-analyze the repo from scratch. Subagents may call `memorix_search` read-only if needed (for `advisor-readonly` / `review-gate`, never call mutating tools like `memorix_store`, `memorix_store_reasoning`, `memorix_resolve`, `memorix_session_*`, `memorix_dashboard`, or write actions on knowledge/continuity/evidence/poll; read-only lookups are permitted when MCP is enabled).
   - **CLI fallback (only if MCP is unavailable in this turn):** Run one command: `memorix resume "<task>" --fallback --brief-json` (continuing) or `memorix context "<task>" --fallback --brief-json` (new task).
3. **During work (save immediately & before compaction):** Whenever you reach a technical decision, fix a bug, change config/dependencies, hit a non-obvious pitfall, or before running `/compact` / after a long sequence of edits, call `memorix_store` (or `memorix_store_reasoning` for "why" decisions) right away—do not defer until session end in case compaction or early termination occurs.
4. **End of task / session:** Before finishing a task that produced changes, findings, or decisions, call `memorix_session_end` with a concise structured summary (`Goal`, `Discoveries`, `Accomplished` + `Pending`, `Relevant Files`).
5. **Exceptions:** Skip `memorix_store` / `memorix_session_end` for trivial greetings, pure Q&A, or read-only tasks (never write memory just to record an audit/assessment unless asked).

## When to Search Memory

Call `memorix_search({ query: "<keywords>" })` (persistent **hybrid** vector + FTS5; add `quality: "fast"` for pure lexical instant lookup) and `memorix_detail({ typedRefs: ["obs:<id>"] })` on matching hits when:
- You are starting a non-trivial task without a `[Memorix Recall]` block or after context compaction
- You switch to another area of the repo not yet covered by `[Memorix Recall]`
- The user asks about a past decision, bug, architecture rationale, or prior session
- You need to verify why something was designed a certain way before refactoring

Use `memorix_graph_context` for broad project memory graph overview questions. You do **not** need to search memory for trivial self-contained edits (e.g., "fix this typo").

## When to Store Memory

Use `memorix_store` when you learn something a future session should not have to rediscover:

| What happened | Type |
|---|---|
| Architecture or design decision | `decision` |
| Bug found and fixed | `problem-solution` |
| Non-obvious pitfall or gotcha | `gotcha` |
| Configuration or dependency changed | `what-changed` |
| Trade-off discussed with conclusion | `trade-off` |

**Tips for good memories:**
- Use concise titles (~5-10 words), include `filesModified`, and use `topicKey` for evolving topics to avoid duplicates.
- For "why" decisions, use `memorix_store_reasoning`.
- Record user preferences/role with `entityName: "user-profile"` and `visibility: "personal"`.
- **Don't store:** greetings, simple file reads, trivial commands, or facts already obvious from the current checkout/git diff alone.
- **Record what worked, not only what failed.** Store validated approaches and explicit user confirmations alongside corrections.
- **Verify recalled claims:** A memory describes the past at write time — check that referenced files/symbols still exist before relying on them. If the user says to ignore memory, treat memory as empty.
- Use `memorix_resolve` when a tracked bug/task is completed so active recall stays sharp.

## Tools Quick Reference

| Tool | Use when |
|---|---|
| `memorix_search` | Primary recall (default persistent **hybrid** LanceDB vector + SQLite FTS5; `quality: "fast"` for instant pure FTS5) when missing context, post-compaction, or switching topics |
| `memorix_detail` | Fetch full content of specific `obs:<id>` refs via `typedRefs: ["obs:<id>"]` surfaced by `[Memorix Recall]` or `memorix_search` |
| `memorix_project_context` | Quick current repo facts / worktree state (note: default prompt truncates at 180 tokens; pair with `memorix_search` if knowledge is empty) |
| `memorix_graph_context` | Broad memory graph packet (entities, relations, risks) |
| `memorix_store` / `memorix_store_reasoning` | Persist decisions, fixes, gotchas, config changes, and rationale |
| `memorix_resolve` | Mark completed/outdated memories |
| `memorix_session_start` / `memorix_session_end` | Bind workspace root (when needed) or save session handoff summary |
| `memorix_evidence` / `memorix_feedback` | Inspect provenance/freshness or record memory usefulness |
