# Memorix — Workspace Memory (MCP)

Use Memorix via **MCP** (event-driven auto-recall via `memorix-gate` hooks; explicit writes via MCP tools).

- **Use `[Memorix Recall]` first:** When injected at session start, post-compaction, or context-gap turns, treat recalled `obs:<id>` items and pre-compact checkpoint state as starting context before re-reading the codebase. Verify recalled file/symbol claims before relying on them; if the user says to ignore memory, treat it as empty.
- **Search when needed:** Call `memorix_search({ query: "<keywords>" })` (default hybrid vector+FTS5; add `quality: "fast"` for instant lexical FTS5) + `memorix_detail({ typedRefs: ["obs:<id>"] })` when:
  - Starting a non-trivial task without `[Memorix Recall]` (e.g., Goose/Roo Code) or after compaction.
  - Switching to a module/topic not covered by `[Memorix Recall]`, or investigating past decisions/rationale (`memorix_graph_context` for broad graph overview).
  - CLI fallback (only if MCP is unavailable): `memorix resume "<task>" --fallback --brief-json` or `memorix context "<task>" --fallback --brief-json`.
- **Subagents:** Pass relevant recalled decisions/`obs:<id>` summaries in subagent prompts. Subagents may call `memorix_search` read-only. For `advisor-readonly` / `review-gate`, NEVER call mutating Memorix tools (`memorix_store`, `memorix_store_reasoning`, `memorix_resolve`, `memorix_session_*`, `memorix_dashboard`, or write actions).
- **Store immediately during work:** Save durable knowledge right away (do not wait for session end) via `memorix_store` (`decision`, `problem-solution`, `gotcha`, `what-changed`, `trade-off`) or `memorix_store_reasoning` (for "why" rationale). Use concise titles (5–10 words), `filesModified`, and `topicKey` for evolving topics; record user preferences with `entityName: "user-profile"`, `visibility: "personal"`. Mark completed/outdated items with `memorix_resolve`.
- **Session end:** Before finishing a task that produced changes, findings, or decisions, call `memorix_session_end` (`Goal`, `Discoveries`, `Accomplished` + `Pending`, `Relevant Files`).
- **Skip writes:** Do not call `memorix_store` or `memorix_session_end` for trivial greetings, pure Q&A, or read-only audits unless asked.
- **Goal anchor + Commitment Ledger:** Mỗi lượt người dùng có thể nhận dòng `[Memorix Goal] Mục tiêu: … · Ledger: còn N mục (…)`. Mục ledger mở là cam kết đã chốt (sửa file đích, chạy lệnh test sau lần sửa cuối, trình bày kết quả); hoàn tất trước khi dừng. Mục `file_diff` cần edit thật vào file đích, `cmd_evidence` cần lệnh exit 0 SAU lần sửa cuối, `manual_ack` cần trình bày rõ ràng; huỷ một mục bằng `huỷ L<id>`.
