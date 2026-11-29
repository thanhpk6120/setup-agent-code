## Codex CLI-specific notes

- **Instructions:** `~/.codex/AGENTS.md` (user scope) plus a project `AGENTS.md`. `CODEX.md` is not a global instruction filename — do not create it.
- **Config:** `~/.codex/config.toml` holds the model provider and `[mcp_servers.<name>]` blocks.
- **Skills:** `~/.codex/skills/<name>/SKILL.md`; the skill list is injected automatically.
- **Sandboxing:** Codex runs commands inside its sandbox — write operations outside the workspace fail by design. Report the sandbox limitation instead of retrying with elevated flags.
- **Approval modes:** respect the configured approval policy; never assume unattended execution.
- **Hooks:** `~/.codex/hooks.json` registers `pre-tool.mjs` (`PreToolUse` trash-guard), `review-gate.mjs` (`PreToolUse`/`PostToolUse`/`Stop`), and `memorix-gate.mjs` (MCP-only Memorix — legacy slow `memorix hook` CLI entries are stripped).
- **Subagents & parallelism:** Fan out independent exploration or non-overlapping tasks when subagent tools are available in the active Codex session; use `advisor-readonly` (`~/.codex/agents/advisor-readonly.toml`, `sandbox_mode = "read-only"` + `PreToolUse` read-only shell/tool guard) or `explorer` for post-edit Independent Reviewer checks.
