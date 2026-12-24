---
name: advisor
description: Configure or inspect the Independent Reviewer (review-gate) model, parallel mode, MCP policy, session persistence, and enabled state. Use when the user runs /advisor [inherit|haiku|sonnet|opus|<model-id>[-<effort>][,<fallback>...]|parallel <on|off|auto|shard|perspective> [workers]|mcp <readonly|off>|sessions <none|keep>|on|off|unlock|status] to switch reviewer speed/model, toggle parallel multi-worker reviews, configure read-only MCP or /resume cleanup, manage cooldowns, or toggle review-gate.
---

# /advisor — Configure Independent Reviewer (`review-gate`)

Manage the Stop-hook Independent Reviewer configuration stored at `~/.claude/review-gate.json` (on Windows: `%USERPROFILE%\.claude\review-gate.json`).

## Valid Settings

- `model`: `"inherit"` | `"haiku"` | `"sonnet"` | `"opus"` (single-tier `inherit`/aliases run via strictly read-only `Agent` `subagent_type: "advisor-readonly"` fallback `Explore`) OR a model ID matching `^[A-Za-z0-9][A-Za-z0-9._:/[\]#-]{0,127}$` (runs via `review-gate.mjs --run` with `--tools Read,Grep,Glob`, `--permission-mode plan`, `PreToolUse` `REVIEW_GATE_READONLY=1` lock, customizable `~/.claude/review-prompt.md`, temp `--packet` + `--task-file` + multi-turn `16 KB` user context, `250 KB` inline / `10 MB` patch / `2,000` repo files, 30m timeout `1800s`, and live `stderr` thinking/tool/heartbeat progress configurable via `REVIEW_GATE_HEARTBEAT_MS` and `REVIEW_GATE_QUIET=1`). Claude template default: `models: ["claude:claude-opus-5:high", "inherit"]` (CLI).
- Effort uses the common spec `<agent>:<model>[:<effort>]` (`low` | `medium` | `high` | `xhigh` | `max`), e.g. `claude:claude-opus-5:high`; without a cross-agent prefix it defaults to the current agent (`claude-opus-5:high`). Legacy suffix `claude-opus-5-high` is still accepted. review-gate splits the Claude target into `--model claude-opus-5 --effort high` and always uses the CLI path. There is no separate `effort` field. The HUD badge shows the shortened configured name, preserving effort (e.g. `RG:opus-5-high`).
- `enabled`: `true` | `false` (default: `true`)
- `models`: optional ordered array of fallback models (e.g., `["claude:claude-opus-5:high", "inherit"]`; prefix is optional for same-agent). Backward-compatible with single `model`. When a model hits HTTP `429` rate-limit/quota, it is locked in cache (`model-cooldown-claude.json`) for `cooldownMinutes` (default: `30`) and review-gate automatically falls back to the next model (other errors still fall back without locking cooldown).
- `cooldownMinutes`: number of minutes to lock a `429` rate-limited model before retrying (default: `30`; `0` disables cooldown).
- `mcp`: read-only MCP policy (`{"mode": "readonly", "allowServers": [], "denyServers": []}` in the shipped Claude template — with `denyServers: []`, ALL MCP servers configured user-level in `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json` + `mcp.json`) are reachable for read-only query tools; CLI review uses `--strict-mcp-config`, so project `.mcp.json` is not merged; `"off"` disables all MCP servers; if `mcp` or `denyServers` is missing/non-array, the shared default deny list `["cloakbrowser", "agy-powertools_external"]` applies). Only read-only MCP query tools are permitted in `advisor-readonly` mode; mutating/write MCP tools remain blocked.
- `sessionPersistence`: `"none"` (default — uses `--no-session-persistence` so `/resume` stays clean; effective unless warm reuse is enabled) | `"keep"`. Precedence: `keep` > warm-reuse (`sessionReuse.enabled=true`, the template default) > `none`; disable `sessionReuse` to force immediate cleanup via `--no-session-persistence`.
- `backends`: `string[]` (runtime default `["acp", "cli"]`; template default `["acp", "orca", "cli"]`). Explicitly declaring `acp`/`orca` routes same-agent reviews through the headless runner and shared 3-tier backend chain; `orca` is opt-in and fail-closed unless `allowUnenforcedOrca: true`. Common model syntax `<agent>:<model>[:<effort>]` supports cross-agent models (e.g. `antigravity:gemini-helium:high`, `omp:custom/claude-opus-5:high`, `opencode:anthropic/claude-sonnet-4:high`).
- `sessionReuse`: `{"enabled": true, "maxRounds": 20, "idleTimeoutMinutes": 20}` — persistent ACP/Orca session reuse when a real `sessionId` is available.
- `allowUnenforcedOrca`: `true` | `false` (default `false`) — explicitly opt in to Orca backend despite runtime read-only not being enforced on `--worktree current`.
- `parallel`: multi-worker parallel review settings (default: `{"enabled": true, "mode": "auto", "maxWorkers": 3, "minFiles": 3, "minBytes": 25000, "synthesis": true}`): `enabled` (`true`|`false`), `mode` (`"auto"`|`shard`|`perspective`), `maxWorkers` (`1..5`), `minFiles`, `minBytes`, `synthesis` (`true` = fail-closed cross-cutting synthesis).
- Unlock command: `node ~/.claude/hooks/review-gate.mjs --clear-cooldown` (or `/advisor unlock`) clears active cooldowns immediately.
- Acceleration flags (`--run`): `--full`, `--no-cache`, `--reset-checkpoint`, `--continue`, `--no-shard`, `--no-precheck` (`review-gate-accel.mjs`).
- Execution policy: Independent Reviewer / Advisor operates in strict read-only mode (unlimited dependency-tracing file reads, bug + spec compliance review, `[Critical]`/`[High]`/`[Medium]` findings; never edits files or runs commands/tests).
- Post-review reporting & auto-fix: After every review finishes, the main agent must display a concise natural-language review overview and planned fixes in the same turn alongside its first edit tool call, then immediately apply all valid fixes and re-verify without pausing to ask for user confirmation. Keep the final reply focused on the user's main session request, with only a brief 1–3 bullet recap of what Review Gate caught and fixed.

## Behavior by Argument

Read the existing JSON file first (if missing or invalid, runtime falls back to `{"enabled": true, "models": ["inherit"], "cooldownMinutes": 30, "parallel": {"enabled": true, "mode": "auto", "maxWorkers": 3, "minFiles": 3, "minBytes": 25000, "synthesis": true}}`, with `mcp: null` → default deny list `["cloakbrowser", "agy-powertools_external"]` and `sessionPersistence: "none"`; the shipped Claude template uses `models: ["claude:claude-opus-5:high", "inherit"]` and `mcp.denyServers: []`):

1. **No argument or `status`**:
   - Do not modify the file.
   - Report the current `enabled`, `models` (or fallback `model`), `cooldownMinutes`, `mcp`, `sessionPersistence`, `backends`, `allowUnenforcedOrca`, `sessionReuse`, `parallel` (`enabled`, `mode`, `maxWorkers`, `minFiles`, `minBytes`, `synthesis`), and any active locked models (`blockedUntil > Date.now()`) in `model-cooldown-claude.json` (Windows: `%LOCALAPPDATA%\review-gate\model-cooldown-claude.json`; macOS/Linux: `$XDG_CACHE_HOME` or `~/.cache/review-gate/model-cooldown-claude.json`; overridable via `REVIEW_GATE_COOLDOWN_FILE`), plus valid options (`inherit`, `haiku`, `sonnet`, `opus`, `<model-id>[:<effort>]`, `<agent>:<model>[:<effort>]`, comma-separated list, `parallel <on|off|auto|shard|perspective> [1..5]`, `mcp <readonly|off>`, `sessions <none|keep>`, `on`, `off`, `unlock`).
2. **`parallel <on|off|auto|shard|perspective> [maxWorkers]`** (case-insensitive):
   - Start from existing `parallel` (or defaults). Support `parallel on|enable`, `parallel off|disable`, and `parallel auto|shard|perspective [1..5]`. Preserve `enabled`, `models`, `cooldownMinutes`, `mcp`, and `sessionPersistence`. Write back and confirm.
3. **`mcp <readonly|off>` or `sessions <none|keep>`** (case-insensitive):
   - Update `mcp.mode` (`readonly` | `off`) or `sessionPersistence` (`none` | `keep`), preserve all other keys, write back, and confirm.
4. **`unlock`** (case-insensitive):
   - Do not modify `review-gate.json`.
   - Run `node ~/.claude/hooks/review-gate.mjs --clear-cooldown` (Windows PowerShell: `node "$env:USERPROFILE\.claude\hooks\review-gate.mjs" --clear-cooldown`) and confirm cooldowns are cleared.
5. **`inherit`, `haiku`, `sonnet`, `opus`, any valid exact model ID, or comma-separated list**:
   - Split on `,`, trim each segment, and reject empty segments (e.g. `a,,b` or trailing `,`), spaces, duplicates, or reserved keywords (`status`, `on`, `enable`, `off`, `disable`, `help`, `unlock`, `parallel`, `mcp`, `sessions`). Fail closed if any item is invalid.
   - If a comma-separated list was provided, set `models` to that validated list; if a single model was provided and `models` already has multiple entries, move it to the front and preserve remaining fallbacks. Remove stale top-level `model` if present; preserve `enabled`, `cooldownMinutes`, `mcp`, `sessionPersistence`, `parallel`, and any other keys (including `backends`, `sessionReuse`, `allowUnenforcedOrca`).
   - Write the updated JSON back to `review-gate.json` and confirm in 1-2 lines.
6. **`on` or `enable`**:
   - Set `enabled: true` (preserve existing `models`/`model`, `cooldownMinutes`, `mcp`, `sessionPersistence`, and `parallel`).
   - Write the updated JSON back and confirm.
7. **`off` or `disable`**:
   - Set `enabled: false` (preserve existing `models`/`model`, `cooldownMinutes`, `mcp`, `sessionPersistence`, and `parallel`).
   - Write the updated JSON back and confirm.
8. **Any other argument**:
   - Do not modify `review-gate.json`.
   - Show usage: `/advisor [inherit|haiku|sonnet|opus|<agent>:<model>[:<effort>][,<fallback>...]|parallel <on|off|auto|shard|perspective> [1..5]|mcp <readonly|off>|sessions <none|keep>|on|off|unlock|status]`.
