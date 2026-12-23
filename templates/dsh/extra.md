## DSH-specific notes

- **Instructions:** `~/.dsh/AGENTS.md` (user scope). Workspace `AGENTS.md` files add project-level context.
- **Skills:** `~/.dsh/skills/<name>/SKILL.md`.
- **Profile config:** `~/.dsh/profiles/<profile>/cordis.patch.yml` (default profile: `web`). The MCP clients are `@deepseek-ai/dsh-mcp-client` entries with `serverName`, `transport: stdio`, `command`, `args`, `env`.
- **Review Gate:** local Cordis plugin `~/.dsh/local-plugins/review-gate.js` (registered in the `web` profile patch), config `~/.dsh/review-gate.json`, shared hooks in `~/.dsh/hooks/`, and read-only ACP reviewer profile patch `~/.dsh/profiles/acp/cordis.patch.yml` (`defaultPreset: read-only`).
- **Credentials:** `%APPDATA%\dsh-desktop\harness\.credentials.yaml` on Windows, `~/.dsh/.credentials.yaml` elsewhere. Schema: `version`, `refs`, `apiKey`, `records`. Never print secret values.
- **Memory:** Memorix runs via MCP (`memory-memorix` in `cordis.patch.yml`) and local Cordis plugin `~/.dsh/local-plugins/memorix-gate.js` (registered in the `web` profile patch, using shared `~/.dsh/hooks/memorix-recall.mjs`). The plugin saves bounded checkpoints before compaction and in-flight edits, injects `[Memorix Recall]` on session start / post-compact / context-gap, and reminds once on unsaved edits.
- **Subagents & parallelism:** `cordis.patch.yml` allows high concurrency (`maxActiveSubagents: 32`, `maxDepth: 6`); fan out independent streams in parallel at shallow depth (prefer 1 level) and match model to difficulty (`deepseek-flash` for fast search/mechanical work, `deepseek-v4-pro` + `read-only` preset for deep strictly read-only Independent Reviewer checks).
