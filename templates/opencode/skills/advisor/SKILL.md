---
name: advisor
description: Configure or inspect the Independent Reviewer (review-gate) model, parallel mode, MCP policy, session persistence, and enabled state. Use when the user runs /advisor [inherit|<provider/model>[,<fallback>...]|parallel <on|off|auto|shard|perspective> [workers]|mcp <readonly|off>|sessions <none|keep>|on|off|unlock|status] to switch reviewer model, toggle parallel multi-worker reviews, configure read-only MCP or /resume cleanup, manage cooldowns, or toggle review-gate.
---

# /advisor — Configure Independent Reviewer (`review-gate`)

Manage the OpenCode Independent Reviewer plugin configuration stored at `~/.config/opencode/review-gate.json` (on Windows: `%USERPROFILE%\.config\opencode\review-gate.json`).

## Valid Settings

- `model`: `"inherit"` or a valid `<provider/model>` / model ID with no spaces (default: `"inherit"`, runs via strictly read-only `task` `subagent_type: "advisor-readonly"` with runtime `permission.evaluate` + `tool.execute.before` deny lock; headless `--run` runner `~/.config/opencode/hooks/review-gate-run.mjs --run` loads customizable `~/.config/opencode/review-prompt.md`, supports temp `--packet` + `--task-file` + multi-turn `16 KB` user context, `250 KB` inline / `10 MB` patch / `2,000` repo files, 30m timeout `1800s`, and live `stderr` thinking/tool/heartbeat telemetry configurable via `REVIEW_GATE_HEARTBEAT_MS` and `REVIEW_GATE_QUIET=1`)
- `enabled`: `true` | `false` (default: `true`)
- `models`: optional ordered array of fallback models (e.g., `["anthropic/claude-sonnet-4-6", "google/gemini-2.5-pro", "inherit"]`). Backward-compatible with single `model`. When a model hits HTTP `429` rate-limit/quota, it is locked in cache (`model-cooldown-opencode.json`) for `cooldownMinutes` (default: `30`) and review-gate automatically falls back to the next model (other errors still fall back without locking cooldown).
- `cooldownMinutes`: number of minutes to lock a `429` rate-limited model before retrying (default: `30`; `0` disables cooldown).
- `mcp`: read-only MCP policy (`{"mode": "readonly", "allowServers": [], "denyServers": ["cloakbrowser", "agy-powertools_external"]}` by default; `"off"` disables all MCP servers). Only read-only MCP query tools are permitted in `advisor-readonly` mode; mutating/write MCP tools remain blocked.
- `sessionPersistence`: `"none"` (default — passes `--archived` on `opencode run` so `/resume` stays clean; effective unless warm reuse is enabled) | `"keep"`. Precedence: `keep` > warm-reuse (`sessionReuse.enabled=true`, the template default) > `none`; disable `sessionReuse` to force immediate cleanup via `--archived`.
- `backends`: `string[]` (runtime default `["acp", "cli"]`; template default `["acp", "orca", "cli"]`). Explicitly declaring `acp`/`orca` routes same-agent reviews through the headless runner and shared 3-tier backend chain; `orca` is opt-in and fail-closed unless `allowUnenforcedOrca: true`. Common model syntax `<agent>:<model>[:<effort>]` supports cross-agent models (e.g. `antigravity:gemini-helium:high`, `claude:claude-opus-5:high`, `omp:custom/claude-opus-5:high`).
- `sessionReuse`: `{"enabled": true, "maxRounds": 20, "idleTimeoutMinutes": 20}` — persistent ACP/Orca session reuse when a real `sessionId` is available.
- `allowUnenforcedOrca`: `true` | `false` (default `false`) — explicitly opt in to Orca backend despite runtime read-only not being enforced on `--worktree current`.
- `parallel`: multi-worker parallel review settings (default: `{"enabled": true, "mode": "auto", "maxWorkers": 3, "minFiles": 3, "minBytes": 25000, "synthesis": true}`): `enabled` (`true`|`false`), `mode` (`"auto"`|`shard`|`perspective`), `maxWorkers` (`1..5`), `minFiles`, `minBytes`, `synthesis` (`true` = fail-closed cross-cutting synthesis).
- Unlock command: `node ~/.config/opencode/hooks/review-gate-run.mjs --clear-cooldown` (or `/advisor unlock`) clears active cooldowns immediately.
- Acceleration flags (`--run`): `--full`, `--no-cache`, `--reset-checkpoint`, `--continue`, `--no-shard`, `--no-precheck` (`review-gate-accel.mjs`).
- Execution policy: Independent Reviewer / Advisor operates in strict read-only mode (unlimited dependency-tracing file reads, bug + spec compliance review, `[Critical]`/`[High]`/`[Medium]` findings; never edits files or runs tests).
- Post-review reporting & auto-fix: After every review finishes, the main agent must display a concise natural-language review overview and planned fixes in the same turn alongside its first edit tool call, then immediately apply all valid fixes and re-verify without pausing to ask for user confirmation. Keep the final reply focused on the user's main session request, with only a brief 1–3 bullet recap of what Review Gate caught and fixed.

## Behavior by Argument

Read the existing JSON file first (if missing or invalid, treat as `{"enabled": true, "models": ["inherit"], "cooldownMinutes": 30, "parallel": {"enabled": true, "mode": "auto", "maxWorkers": 3, "minFiles": 3, "minBytes": 25000, "synthesis": true}}`):

1. **No argument or `status`**:
   - Do not modify the file.
   - Report the current `enabled`, `models` (or fallback `model`), `cooldownMinutes`, `mcp`, `sessionPersistence`, `backends`, `allowUnenforcedOrca`, `sessionReuse`, `parallel` (`enabled`, `mode`, `maxWorkers`, `minFiles`, `minBytes`, `synthesis`), and any active locked models (`blockedUntil > Date.now()`) in `model-cooldown-opencode.json` (Windows: `%LOCALAPPDATA%\review-gate\model-cooldown-opencode.json`; macOS/Linux: `$XDG_CACHE_HOME` or `~/.cache/review-gate/model-cooldown-opencode.json`; overridable via `REVIEW_GATE_COOLDOWN_FILE`), plus valid commands (`inherit`, `<model>`, comma-separated list, `parallel <on|off|auto|shard|perspective> [1..5]`, `mcp <readonly|off>`, `sessions <none|keep>`, `on`, `off`, `unlock`).
2. **`on` or `enable`**:
   - Set `enabled: true` (preserve existing `models`/`model`, `cooldownMinutes`, `mcp`, `sessionPersistence`, and `parallel`).
   - Write the updated JSON back and confirm.
3. **`off` or `disable`**:
   - Set `enabled: false` (preserve existing `models`/`model`, `cooldownMinutes`, `mcp`, `sessionPersistence`, and `parallel`).
   - Write the updated JSON back and confirm.
4. **`parallel <on|off|auto|shard|perspective> [maxWorkers]`** (case-insensitive):
   - Start from existing `parallel` (or defaults). Support `parallel on|enable`, `parallel off|disable`, and `parallel auto|shard|perspective [1..5]`. Preserve `enabled`, `models`, `cooldownMinutes`, `mcp`, and `sessionPersistence`. Write back and confirm.
5. **`mcp <readonly|off>` or `sessions <none|keep>`** (case-insensitive):
   - Update `mcp.mode` (`readonly` | `off`) or `sessionPersistence` (`none` | `keep`), preserve all other keys, write back, and confirm.
6. **`unlock`** (case-insensitive):
   - Do not modify `review-gate.json`.
   - Run `node ~/.config/opencode/hooks/review-gate-run.mjs --clear-cooldown` (Windows PowerShell: `node "$env:USERPROFILE\.config\opencode\hooks\review-gate-run.mjs" --clear-cooldown`) and confirm cooldowns are cleared.
7. **Any valid model name or comma-separated list (`inherit` or non-empty model strings without spaces, excluding reserved keywords `status`/`on`/`enable`/`off`/`disable`/`help`/`unlock`/`parallel`/`mcp`/`sessions`)**:
   - Split on `,`, trim each segment, and fail closed if any segment is empty (e.g. `a,,b` or trailing `,`), contains spaces, is a reserved keyword, or is duplicated.
   - If a comma-separated list was provided, set `models` to that validated list; if a single model was provided and `models` already has multiple entries, move it to the front and preserve remaining fallbacks. Remove stale top-level `model` if present; preserve `enabled`, `cooldownMinutes`, `mcp`, `sessionPersistence`, `parallel`, and any other keys (including `backends`, `sessionReuse`, `allowUnenforcedOrca`).
   - Write the updated JSON back and confirm.
8. **Invalid argument (contains spaces, empty segments, or empty)**:
   - Do not modify `review-gate.json`.
   - Show usage: `/advisor [inherit|<provider/model>[,<fallback>...]|parallel <on|off|auto|shard|perspective> [1..5]|mcp <readonly|off>|sessions <none|keep>|on|off|unlock|status]`.
