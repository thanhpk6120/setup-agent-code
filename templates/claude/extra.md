## Claude Code-specific notes

- **Memory file:** `~/.claude/CLAUDE.md` (user scope). Project scope uses `./CLAUDE.md` or `./.claude/CLAUDE.md`. `AGENTS.md` is only read at project scope (v2.1.277+) — do not duplicate it at the user scope.
- **Modular rules:** `~/.claude/rules/*.md` loads with the same priority as `CLAUDE.md`; path-scoped rules use `paths:` frontmatter.
- **Skills:** `~/.claude/skills/<name>/SKILL.md` (also read by OpenCode when Claude compatibility is enabled).
- **MCP:** `~/.claude.json` (`mcpServers`). Optional pre-installed global MCP servers (`rea`, `fast-anything`, `rust-anything`) are stored in `~/.claude/mcp_optional.json` (not auto-loaded; copy into `<project>/.mcp.json` or pass via `--mcp-config` when needed). Settings, permissions, model aliases and env live in `~/.claude/settings.json`.
- **Hooks:** `PreToolUse` in `settings.json` (`Bash|PowerShell` trash-guard `pre-tool.mjs`, `review-gate.mjs`, and `memorix-gate.mjs`).
- **Size:** keep `CLAUDE.md` under ~200 lines; move task-specific procedures into skills or rules to preserve adherence.
- **Subagents & parallelism:** Spawn multiple `Agent`/`Task` calls in one turn for independent exploration or non-overlapping edits/tests; subagents use `CLAUDE_CODE_SUBAGENT_MODEL` (`sonnet[1m]`). Use `subagent_type: "advisor-readonly"` (strictly read-only `Read`/`Grep`/`Glob`, `model: inherit`, no `Bash`/edits) for post-edit Independent Reviewer checks.
- **Batch reads & code-mode:** Claude defaults to one tool call per turn; for >=3 files or read/search/filter fan-out, use one `proc_search`/`proc_outline`/`proc_slice` call or one `proc_code` script (tools.search/slice/outline/read) and return only the summary instead of serial large `Read` calls; keep edits/writes/deletes on native tools.
