---
name: advisor
description: Configure or inspect the Independent Reviewer (review-gate) model, parallel mode, MCP policy, session persistence, and enabled state. Use when the user runs /advisor [inherit|flash_lite|flash|pro|<agent>:<model>[:<effort>][,<fallback>...]|parallel <on|off|auto|shard|perspective> [workers]|mcp <readonly|off>|sessions <none|archive|keep>|on|off|unlock|status] to switch reviewer speed/model, toggle parallel multi-worker reviews, configure read-only MCP or /resume cleanup, manage cooldowns, or toggle review-gate.
---

# /advisor — Configure Independent Reviewer (`review-gate`)

Manage the Stop-hook Independent Reviewer configuration stored at `~/.gemini/antigravity-cli/review-gate.json` (on Windows: `%USERPROFILE%\.gemini\antigravity-cli\review-gate.json`).

## Valid Settings

- `model`:
  - Subagent tiers (runs via read-only `invoke_subagent` with `TypeName: "research"` — unlimited dependency-tracing file reads, bug + spec compliance review; no file edits): `"inherit"` | `"flash_lite"` | `"flash"` | `"pro"` (default: `"inherit"`)
  - Exact model ID (runs via `review-gate.mjs --run` using `agy` `stdin` `stream-json` with `--agent advisor-readonly` when installed + inline `--settings` deny rules [temp file for `.cmd`/`.ps1` shims, fail-closed] + selective `PreToolUse` guard when `REVIEW_GATE_READONLY=1`, loading customizable `~/.gemini/antigravity-cli/review-prompt.md` [`REVIEW_GATE_PROMPT_FILE`], Stop-hook temp `--packet` + `--task-file` for overflow-safe context & multi-turn `--transcript` user request [`16 KB`] + `250 KB` inline / `10 MB` patch + prioritized repo file index [`2,000` files], auto-filtering lockfiles, unlimited read-only file tracing, `1800s` / 30m timeout, and live `stderr` tool/thinking/heartbeat telemetry configurable via `REVIEW_GATE_HEARTBEAT_MS` and `REVIEW_GATE_QUIET=1`): any model ID from `agy models` (or cross-agent `<agent>:<model>`) matching `^[A-Za-z0-9][A-Za-z0-9._:/[\]#-]{0,127}$` (e.g., `"gemini-helium-high"`, `"gemini-4-hydrogen-high"`, `"byom/claude-opus-5-high"`, `"byom/claude-sonnet-5-high"`)
- `enabled`: `true` | `false` (default: `true`)
- `models`: optional ordered array of fallback models using the common spec `<agent>:<model>[:<effort>]` (e.g., `["antigravity:byom/claude-sonnet-5:high", "antigravity:gemini-helium:high", "inherit"]`; prefix is optional for same-agent). Backward-compatible with single `model`. Automatic cooldown locking (`model-cooldown-antigravity.json`) triggers only on HTTP `429` rate-limit/quota errors for exact model IDs run via `--run` (other errors still fall back without locking); subagent tiers (`inherit`, `flash_lite`, `flash`, `pro`) do not auto-lock and should only be placed at the end as a final fallback.
- `cooldownMinutes`: number of minutes to lock a `429` rate-limited model before retrying (default: `30`; `0` disables cooldown).
- `mcp`: read-only MCP policy (`{"mode": "readonly", "allowServers": [], "denyServers": ["cloakbrowser", "agy-powertools_external"]}` by default; `"off"` disables all MCP servers). Only read-only MCP query tools are permitted in `advisor-readonly` mode; mutating/write MCP tools remain blocked.
- `sessionPersistence`: `"none"` (default — auto-deletes ephemeral `--run` review conversations so `/resume` stays clean; effective unless warm reuse is enabled) | `"archive"` (hides from `/resume` while keeping transcripts) | `"keep"`. Precedence: `keep` > warm-reuse (`sessionReuse.enabled=true`, the template default) > `none`/`archive`; disable `sessionReuse` to force immediate cleanup. Warm Antigravity conversations stay in the orphan ledger until their idle expiry, then are swept.
- `backends`: `string[]` (runtime default `["acp", "cli"]`; template default `["acp", "orca", "cli"]`). Explicitly declaring `acp`/`orca` routes same-agent reviews through the headless runner and shared 3-tier backend chain; `orca` is opt-in and fail-closed unless `allowUnenforcedOrca: true`. Common model syntax `<agent>:<model>[:<effort>]` supports cross-agent models (e.g. `claude:claude-opus-5:high`, `omp:custom/claude-opus-5:high`, `opencode:anthropic/claude-sonnet-4:high`).
- `sessionReuse`: `{"enabled": true, "maxRounds": 20, "idleTimeoutMinutes": 60}` — persistent ACP/Orca session reuse when a real `sessionId` is available.
- `allowUnenforcedOrca`: `true` | `false` (default `false`) — explicitly opt in to Orca backend despite runtime read-only not being enforced on `--worktree current`.
- `parallel`: multi-worker parallel review settings (default: `{"enabled": true, "mode": "auto", "maxWorkers": 3, "minFiles": 3, "minBytes": 25000, "synthesis": true}`):
  - `enabled`: `true` | `false` — toggle parallel subagent/worker execution.
  - `mode`: `"auto"` (file/module `shard` when multiple files qualify, `perspective` splitting for single-file large diffs) | `"shard"` (module/file sharding only) | `"perspective"` (specialized parallel angles on the same diff).
  - `maxWorkers`: integer `1..5` (default `3`).
  - `minFiles` / `minBytes`: minimum changed files (default `3`) or diff bytes (default `25000`) to activate parallel mode.
  - `synthesis`: `true` | `false` (default `true`, fail-closed cross-cutting synthesis pass for 100% contract coverage).
- Unlock command: `node ~/.gemini/antigravity-cli/hooks/review-gate.mjs --clear-cooldown` (or `/advisor unlock`) clears active cooldowns immediately.
- Acceleration flags (`--run`): `--full`, `--no-cache`, `--reset-checkpoint`, `--continue`, `--no-shard`, `--no-precheck` (`review-gate-accel.mjs`).
- Execution policy: Independent Reviewer / Advisor operates in strict read-only mode (unlimited dependency-tracing file reads, bug + spec compliance review, `[Critical]`/`[High]`/`[Medium]` findings; never edits files or runs commands/tests).
- Post-review reporting & auto-fix: After every review finishes, the main agent must display a concise natural-language review overview and planned fixes in the same turn alongside its first edit tool call, then immediately apply all valid fixes and re-verify without pausing to ask for user confirmation. Keep the final reply focused on the user's main session request, with only a brief 1–3 bullet recap of what Review Gate caught and fixed.

## Behavior by Argument

Read the existing JSON file first (if missing or invalid, treat as `{"enabled": true, "models": ["inherit"], "cooldownMinutes": 30, "parallel": {"enabled": true, "mode": "auto", "maxWorkers": 3, "minFiles": 3, "minBytes": 25000, "synthesis": true}}`):

1. **No argument or `status`** (case-insensitive):
   - Do not modify the file.
   - Report the current `enabled`, `models` (or fallback `model`), `cooldownMinutes`, `mcp`, `sessionPersistence`, `backends`, `allowUnenforcedOrca`, `sessionReuse`, `parallel` (`enabled`, `mode`, `maxWorkers`, `minFiles`, `minBytes`, `synthesis`), and any active locked models (`blockedUntil > Date.now()`) in `model-cooldown-antigravity.json` (Windows: `%LOCALAPPDATA%\review-gate\model-cooldown-antigravity.json`; macOS/Linux: `$XDG_CACHE_HOME` or `~/.cache/review-gate/model-cooldown-antigravity.json`; overridable via `REVIEW_GATE_COOLDOWN_FILE`), plus valid options (`inherit`, `flash_lite`, `flash`, `pro`, `<model-id>`, comma-separated list, `parallel <on|off|auto|shard|perspective> [1..5]`, `mcp <readonly|off>`, `sessions <none|archive|keep>`, `on`, `off`, `unlock`).
2. **`on` or `enable`** (case-insensitive):
   - Set `enabled: true` (preserve existing `models`/`model`, `cooldownMinutes`, `mcp`, `sessionPersistence`, and `parallel`).
   - Write the updated JSON back and confirm.
3. **`off` or `disable`** (case-insensitive):
   - Set `enabled: false` (preserve existing `models`/`model`, `cooldownMinutes`, `mcp`, `sessionPersistence`, and `parallel`).
   - Write the updated JSON back and confirm.
4. **`parallel <on|off|auto|shard|perspective> [maxWorkers]`** (case-insensitive):
   - Start from existing `parallel` (or default `{"enabled": true, "mode": "auto", "maxWorkers": 3, "minFiles": 3, "minBytes": 25000, "synthesis": true}`).
   - `parallel on` / `parallel enable`: set `parallel.enabled = true`.
   - `parallel off` / `parallel disable`: set `parallel.enabled = false`.
   - `parallel auto|shard|perspective [1..5]`: set `parallel.enabled = true`, `parallel.mode = <mode>`, and if an integer `1..5` is given, set `parallel.maxWorkers`.
   - Preserve `enabled`, `models`, `cooldownMinutes`, `mcp`, and `sessionPersistence`. Write the updated JSON back and confirm.
5. **`mcp <readonly|off>` or `sessions <none|archive|keep>`** (case-insensitive):
   - `mcp readonly` (or `mcp on`): set `mcp.mode = "readonly"`; `mcp off`: set `mcp.mode = "off"`.
   - `sessions none|archive|keep`: set `sessionPersistence` to that value.
   - Preserve all other keys, write back, and confirm.
6. **`unlock`** (case-insensitive):
   - Do not modify `review-gate.json`.
   - Run `node ~/.gemini/antigravity-cli/hooks/review-gate.mjs --clear-cooldown` (Windows PowerShell: `node "$env:USERPROFILE\.gemini\antigravity-cli\hooks\review-gate.mjs" --clear-cooldown`) and confirm cooldowns are cleared.
7. **Tier (`inherit`, `flash_lite`, `flash`, `pro`, case-insensitive, normalizing `flash-lite` -> `flash_lite`), exact model ID, or comma-separated list**:
   - First check single fixed keywords (`status`, `on`, `enable`, `off`, `disable`, `unlock`) and `parallel ...` / `mcp ...` / `sessions ...` case-insensitively.
   - Otherwise split the argument on `,`, trim each segment, and fail closed if any segment is empty (e.g. `a,,b` or trailing `,`), contains spaces, is a reserved keyword, or is duplicated (case-insensitive).
   - Validate **each** item: either one of the 4 tiers (`inherit`, `flash_lite`, `flash`, `pro`, normalizing `flash-lite` -> `flash_lite`) OR `inherit` with an effort suffix (optional same-agent prefix `antigravity:` / `antigravity-cli:` / `agy:` followed by `inherit:<effort>`, `inherit-<effort>`, or `inherit#<effort>`, e.g. `inherit:high`, `inherit-high`, `antigravity:inherit:high`, `agy:inherit:high`, `antigravity-cli:inherit:high`; effort ∈ `low/medium/high/xhigh/max`; treat as exact/CLI-capable and do NOT require `agy models` membership), OR matching `^[A-Za-z0-9][A-Za-z0-9._:/[\]#-]{0,127}$` AND (cross-agent prefixes `claude:`/`codex:`/`omp:`/`dsh:`/`opencode:` skip `agy models` validation; same-agent prefixes `antigravity:`/`agy:`/`antigravity-cli:` or no prefix strip the prefix and optional `:<effort>` suffix, then require the matching first-column model ID in `agy models` output, ignoring header/status lines: if `:<effort>` is present accept the base or native `${base}-${effort}` ID such as `gemini-helium:high` -> `gemini-helium-high`; without `:<effort>` require the full model ID such as `gemini-helium-high` or `byom/claude-opus-5-high`). If `agy models` fails for a same-agent model or any item is invalid, fail closed without modifying `review-gate.json`.
   - For a comma-separated list, if a tier appears before the last position, reject (or warn) because tiers do not auto-lock/fallback; set `models` to the validated list.
   - For a single value: if it is a tier, replace `models` with `[<tier>]` (and note if previous fallbacks were replaced); if it is an exact model ID and `models` already has multiple entries, move it to the front and preserve remaining fallbacks. Remove stale top-level `model` if present; preserve `enabled`, `cooldownMinutes`, `mcp`, `sessionPersistence`, `parallel`, and any other keys (including `backends`, `sessionReuse`, `allowUnenforcedOrca`).
   - Write the updated JSON back to `review-gate.json` and confirm in 1-2 lines.
8. **Any other argument (whitespace-only, contains spaces, invalid characters, empty list segment, or unknown model ID)**:
   - Do not modify `review-gate.json`.
   - Show usage: `/advisor [inherit|flash_lite|flash|pro|<agent>:<model>[:<effort>][,<fallback>...]|parallel <on|off|auto|shard|perspective> [1..5]|mcp <readonly|off>|sessions <none|archive|keep>|on|off|unlock|status]`.
