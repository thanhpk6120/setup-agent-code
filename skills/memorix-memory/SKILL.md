---
name: memorix-memory
description: Use when prior workspace context, past decisions, solved bugs, handoff state, or durable project knowledge would help a coding task.
---

# Memorix Memory

Use Memorix as the shared memory layer for the active workspace when Memorix tools are available.

## Tool Router

| Situation | Prefer | CLI fallback |
|---|---|---|
| Recall decisions, fixes, gotchas, or post-compaction context | `memorix_search({ query: "<keywords>" })` (hybrid vector + FTS5; add `quality: "fast"` for instant pure FTS5) | `memorix memory search --query "<topic>"` |
| Need the full source for a recalled `obs:<id>` hit | `memorix_detail({ typedRefs: ["obs:<id>"] })` | `memorix memory detail --id <id>` |
| Quick current repo facts / worktree state | `memorix_project_context` (pair with `memorix_search` if `Project knowledge` is truncated) | `memorix context "<task>" --fallback --brief-json` |
| Continuing prior project work | `memorix_search({ query: "<keywords>" })` | `memorix resume "<task>" --fallback --brief-json` |
| Need structured refs/freshness for code-bound memories | `memorix_context_pack` | `memorix codegraph context-pack --task "<topic>"` |
| Explicit memory graph question | `memorix_graph_context` | `memorix memory graph-context --query "<topic>"` |
| Need the sequence around one memory | `memorix_timeline` | `memorix memory timeline --id <id>` |
| Check source and freshness for a memory | `memorix_evidence` | `memorix evidence list\|get\|events` |
| Record whether a memory helped, conflicted, or was corrected | `memorix_feedback` | `memorix feedback record\|show\|audit` |
| Inspect or import controlled media | `memorix_media` | `memorix media import\|attach\|list\|show\|status` |
| Learned reusable project knowledge | `memorix_store` | `memorix memory store --type <type> --entity <name> --title "<title>" "<text>"` |
| Task or bug is complete/outdated | `memorix_resolve` | `memorix memory resolve --ids <ids>` |

## Search Rules

- **Event-driven auto-recall & pre-compact checkpoints:** On hook-managed agents (Antigravity, Claude Code, Codex, OpenCode, OMP), `memorix-gate` persists bounded pre-compact / in-flight edit checkpoints before compaction and automatically injects `[Memorix Recall]` (pre-compact checkpoint + SQLite FTS5 read-only, ~50–100ms) on session start, post-compaction (including system resumptions and truncated transcripts), and context-gap prompts with 0ms overhead on normal turns. Treat those `obs:<id>` and checkpoint entries as your starting context.
- **Actively query when missing or switching topics:** On agents without hooks (DSH, Goose, Roo Code), after compaction if `[Memorix Recall]` was not injected, when switching to a different module/subsystem, or when `memorix_project_context` truncates `Project knowledge` / `Start here` (its default prompt budget is 180 tokens), call `memorix_search({ query: "<keywords>" })` (default persistent hybrid search: `fastembed` 384d LanceDB vector + SQLite FTS5; add `quality: "fast"` for pure lexical lookup) and `memorix_detail({ typedRefs: ["obs:<id>"] })`.
- **Subagent handoff:** When delegating to Worker/Explorer subagents, pass relevant recalled decisions and `obs:<id>` summaries in the subagent prompt. In `advisor-readonly` / `review-gate`, never call mutating Memorix tools (`memorix_store`, `memorix_store_reasoning`, `memorix_resolve`, `memorix_session_*`, `memorix_dashboard`, or write actions); read-only lookup tools are permitted when MCP is enabled.
- **CLI fallback (when MCP is unavailable):** Run `memorix resume "<task>" --fallback --brief-json` (continuing) or `memorix context "<task>" --fallback --brief-json` (new task) once before broad git/file archaeology.
- **Read-only tasks:** If the user asks for read-only work or says not to modify files, do not call `memorix_store` just to record an assessment unless explicitly asked.
- **Verify past claims:** Treat recalled memory as a lead about the past — verify referenced files/symbols still exist in the current checkout before relying on them.
- Skip memory lookup for pure greetings, tiny one-off edits, or questions fully answered by the current file.

## Store Rules

| What to store | Type |
|---|---|
| Architecture or product decision | `decision` |
| Bug and fix that may recur | `problem-solution` |
| Non-obvious pitfall | `gotcha` |
| How a subsystem works | `how-it-works` |
| Important implementation change | `what-changed` |
| Accepted compromise | `trade-off` |

- Use concise titles, stable entity names, relevant `filesModified`, and `topicKey` for evolving topics.
- Do not store secrets, credentials, raw private transcripts, trivial commands, or routine file reads.
- Resolve completed or obsolete memories with `memorix_resolve` so future recalls stay focused.
