## Antigravity CLI-specific notes

- **Global rules:** Keep global instructions in `~/.gemini/AGENTS.md` only (do not duplicate across `GEMINI.md` or `~/.gemini/config/`).
- **Subagents & parallelism:** Batch independent native calls or `invoke_subagent` calls in one turn: `TypeName: "research"` for read-only *Explorer*/*Reviewer*, `TypeName: "self"` for *Worker* edits (`Workspace: "share"` or `"branch"` for concurrent edits), `image-generator` for media, and `define_subagent` / `run_workflow` / `swarm` for multi-agent orchestration.
- **Review Gate (`/advisor`):** Do not proactively call `invoke_subagent` for the post-edit *Independent Reviewer* step (neither in plans nor execution); let the `review-gate` Stop hook dispatch `/advisor` (or run `node ~/.gemini/antigravity-cli/hooks/review-gate.mjs --run` when an exact model ID is set). Exact models run under strict read-only lock (`--agent advisor-readonly`) — only the Main Agent edits files.
