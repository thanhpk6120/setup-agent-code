---
name: advisor
description: Configure or inspect the Independent Reviewer (review-gate) model, parallel mode, MCP policy, session persistence, and enabled state. Use when the user runs /advisor [inherit|<model>[,<fallback>...]|parallel <on|off|auto|shard|perspective> [workers]|mcp <readonly|off>|sessions <none|keep>|on|off|unlock|status] to switch reviewer model, toggle parallel multi-worker reviews, configure read-only MCP or /resume cleanup, manage cooldowns, or toggle review-gate.
---

# /advisor — Configure Independent Reviewer (`review-gate`)

Manage the Independent Reviewer (`review-gate`) configuration stored at `~/.omp/agent/review-gate.json` (on Windows: `%USERPROFILE%\.omp\agent\review-gate.json`).

## Valid Settings

- `model`: `"inherit"` or a valid OMP model pattern/ID with no spaces (default: `"inherit"`). With `backends` declared (default template: `["acp", "orca", "cli"]`), reviews run through headless `~/.omp/agent/hooks/review-gate-run.mjs --run` (strictly read-only OMP CLI `--no-tools --tools read,grep,glob` as `advisor-readonly`, shared criteria `~/.omp/agent/review-prompt.md`, 30m budget, live stderr progress); without explicit ACP/Orca backends, same-agent `inherit` falls back to the native strictly read-only `task` agent `~/.omp/agent/agents/advisor-readonly.md` enforced by `~/.omp/extensions/review-gate.ts`.
- `enabled`: `true` | `false` (default: `true`)
- `models`: optional ordered array of fallback models. Backward-compatible with single `model`. When a review task hits HTTP `429` rate-limit/quota, that model is locked in cache (`model-cooldown-omp.json`) for `cooldownMinutes` (default: `30`) and review-gate automatically falls back to the next model (other errors do not lock cooldown).
- `cooldownMinutes`: number of minutes to lock a `429` rate-limited model before retrying (default: `30`; `0` disables cooldown).
- `mcp`: read-only MCP policy (`{"mode": "readonly", "allowServers": [], "denyServers": ["cloakbrowser", "agy-powertools_external"]}` by default; `"off"` disables all MCP tools in `advisor-readonly`).
- `sessionPersistence`: `"none"` (default — passes `--no-session` to the OMP CLI runner so `/resume` stays clean; effective unless warm reuse is enabled) | `"keep"`. Precedence: `keep` > warm-reuse (`sessionReuse.enabled=true`, the template default) > `none`; disable `sessionReuse` to force immediate cleanup via `--no-session`.
- `backends`: `string[]` (runtime default `["acp", "cli"]`; template default `["acp", "orca", "cli"]`). Explicitly declaring `acp`/`orca` routes same-agent reviews through the headless runner and shared 3-tier backend chain; `orca` is opt-in and fail-closed unless `allowUnenforcedOrca: true`. Common model syntax `<agent>:<model>[:<effort>]` supports cross-agent models (e.g. `antigravity:gemini-helium:high`, `claude:claude-opus-5:high`, `opencode:anthropic/claude-sonnet-4:high`).
- `sessionReuse`: `{"enabled": true, "maxRounds": 20, "idleTimeoutMinutes": 20}` — persistent ACP/Orca session reuse when a real `sessionId` is available.
- `allowUnenforcedOrca`: `true` | `false` (default `false`) — explicitly opt in to Orca backend despite runtime read-only not being enforced on `--worktree current`.
- `parallel`: multi-worker parallel review settings (default: `{"enabled": true, "mode": "auto", "maxWorkers": 3, "minFiles": 3, "minBytes": 25000, "synthesis": true}`): controls spawning parallel `advisor-readonly` `task` subagents when changed files reach `minFiles` (and sharding inside the headless runner).
- Unlock command: `node ~/.omp/agent/hooks/review-gate-run.mjs --clear-cooldown` (or `/advisor unlock`) clears active cooldowns immediately.
- Acceleration flags (`--run`): `--full`, `--no-cache`, `--reset-checkpoint`, `--continue`, `--no-shard`, `--no-precheck` (`review-gate-accel.mjs`).
- Execution policy: Independent Reviewer / Advisor operates in strict read-only mode (unlimited dependency-tracing file reads, bug + spec compliance review, `[Critical]`/`[High]`/`[Medium]` findings; never edits files or runs commands/tests).
- Post-review reporting & auto-fix: After every review finishes, the main agent must display a concise natural-language review overview and planned fixes in the same turn alongside its first edit tool call, then immediately apply all valid fixes and re-verify without pausing to ask for user confirmation. Keep the final reply focused on the user's main session request, with only a brief 1–3 bullet recap of what Review Gate caught and fixed.

## Behavior by Argument

Read the existing JSON file first (if missing or invalid, treat as `{"enabled": true, "models": ["inherit"], "cooldownMinutes": 30, "parallel": {"enabled": true, "mode": "auto", "maxWorkers": 3, "minFiles": 3, "minBytes": 25000, "synthesis": true}}`):

1. **No argument or `status`**:
   - Do not modify the file.
   - Report the current `enabled`, `models` (or fallback `model`), `cooldownMinutes`, `mcp`, `sessionPersistence`, `backends`, `allowUnenforcedOrca`, `sessionReuse`, `parallel` (`enabled`, `mode`, `maxWorkers`, `minFiles`, `minBytes`, `synthesis`), and any active locked models (`blockedUntil > Date.now()`) in `model-cooldown-omp.json` (Windows: `%LOCALAPPDATA%\review-gate\model-cooldown-omp.json`; macOS/Linux: `$XDG_CACHE_HOME` or `~/.cache/review-gate/model-cooldown-omp.json`; overridable via `REVIEW_GATE_COOLDOWN_FILE`), plus valid options (`inherit`, `<model>`, comma-separated list, `parallel <on|off|auto|shard|perspective> [1..5]`, `mcp <readonly|off>`, `sessions <none|keep>`, `on`, `off`, `unlock`).
2. **`on` or `enable`**:
   - Set `enabled: true` (preserve existing `models`/`model`, `cooldownMinutes`, `mcp`, and `parallel`).
   - Write the updated JSON back and confirm.
3. **`off` or `disable`**:
   - Set `enabled: false` (preserve existing `models`/`model`, `cooldownMinutes`, `mcp`, and `parallel`).
   - Write the updated JSON back and confirm.
4. **`parallel <on|off|auto|shard|perspective> [maxWorkers]`** (case-insensitive):
   - Start from existing `parallel` (or defaults). Support `parallel on|enable`, `parallel off|disable`, and `parallel auto|shard|perspective [1..5]`. Preserve `enabled`, `models`, `cooldownMinutes`, and `mcp`. Write back and confirm.
5. **`mcp <readonly|off>` or `sessions <none|keep>`** (case-insensitive):
   - Update `mcp.mode` (`readonly` | `off`) or `sessionPersistence` (`none` | `keep`), preserve all other keys, write back, and confirm.
6. **`unlock`** (case-insensitive):
   - Do not modify `review-gate.json`.
   - Run `node ~/.omp/agent/hooks/review-gate-run.mjs --clear-cooldown` (Windows PowerShell: `node "$env:USERPROFILE\.omp\agent\hooks\review-gate-run.mjs" --clear-cooldown`) or clear the cooldown file the same way as `status`, and confirm cooldowns are cleared.
7. **Any valid model name or comma-separated list (`inherit` or non-empty model strings without spaces, excluding reserved keywords `status`/`on`/`enable`/`off`/`disable`/`help`/`unlock`/`parallel`/`mcp`/`sessions`)**:
   - Split on `,`, trim each segment, and fail closed if any segment is empty (e.g. `a,,b` or trailing `,`), contains spaces, is a reserved keyword, or is duplicated.
   - If a comma-separated list was provided, set `models` to that validated list; if a single model was provided and `models` already has multiple entries, move it to the front and preserve remaining fallbacks. Remove stale top-level `model` if present; preserve `enabled`, `cooldownMinutes`, `mcp`, `sessionPersistence`, `parallel`, and any other keys (including `backends`, `sessionReuse`, `allowUnenforcedOrca`).
   - Write the updated JSON back and confirm.
8. **Invalid argument (contains spaces, empty segments, or empty)**:
   - Do not modify `review-gate.json`.
   - Show usage: `/advisor [inherit|<model>[,<fallback>...]|parallel <on|off|auto|shard|perspective> [1..5]|mcp <readonly|off>|sessions <none|keep>|on|off|unlock|status]`.
