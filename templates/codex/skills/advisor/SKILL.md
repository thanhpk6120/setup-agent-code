---
name: advisor
description: Configure or inspect the Independent Reviewer (review-gate) model, parallel mode, and enabled state. Use when the user runs /advisor [inherit|<model>[,<fallback>...]|parallel <on|off|auto|shard|perspective> [workers]|on|off|unlock|status] to switch reviewer model, toggle parallel multi-worker reviews, manage cooldowns, or toggle review-gate.
---

# /advisor — Configure Independent Reviewer (`review-gate`)

Manage the Stop-hook Independent Reviewer configuration stored at `~/.codex/review-gate.json` (on Windows: `%USERPROFILE%\.codex\review-gate.json`).

## Valid Settings

- `model`: `"inherit"` or a valid Codex model name with no spaces (default: `"inherit"`, runs via `spawn_agent` `advisor-readonly` / `explorer` in read-only sandbox or via `review-gate.mjs --run` with `--sandbox read-only`, `PreToolUse` `REVIEW_GATE_READONLY=1` read-only shell/tool lock, customizable `~/.codex/review-prompt.md`, temp `--packet` + `--task-file` + multi-turn `16 KB` user context, `250 KB` inline / `10 MB` patch / `2,000` repo files, 30m timeout `1800s`, and live `stderr` reasoning/activity/heartbeat telemetry configurable via `REVIEW_GATE_HEARTBEAT_MS` and `REVIEW_GATE_QUIET=1`)
- `enabled`: `true` | `false` (default: `true`)
- `models`: optional ordered array of fallback models (e.g., `["gpt-5.4", "gpt-5.3-codex", "inherit"]`). Backward-compatible with single `model`. When a model hits HTTP `429` rate-limit/quota, it is locked in cache (`model-cooldown-codex.json`) for `cooldownMinutes` (default: `30`) and review-gate automatically falls back to the next model (other errors still fall back without locking cooldown).
- `cooldownMinutes`: number of minutes to lock a `429` rate-limited model before retrying (default: `30`; `0` disables cooldown).
- `parallel`: multi-worker parallel review settings (default: `{"enabled": true, "mode": "auto", "maxWorkers": 3, "minFiles": 3, "minBytes": 25000, "synthesis": true}`): `enabled` (`true`|`false`), `mode` (`"auto"`|`shard`|`perspective`), `maxWorkers` (`1..5`), `minFiles`, `minBytes`, `synthesis` (`true` = fail-closed cross-cutting synthesis).
- Unlock command: `node ~/.codex/hooks/review-gate.mjs --clear-cooldown` (or `/advisor unlock`) clears active cooldowns immediately.
- Acceleration flags (`--run`): `--full`, `--no-cache`, `--reset-checkpoint`, `--continue`, `--no-shard`, `--no-precheck` (`review-gate-accel.mjs`).
- Execution policy: Independent Reviewer / Advisor operates in strict read-only mode (unlimited dependency-tracing file reads, bug + spec compliance review, `[Critical]`/`[High]`/`[Medium]` findings; never edits files or runs tests).
- Post-review reporting: After every review finishes, the main agent must display a natural-language review overview and explicitly explain any follow-up fixes applied based on the review findings.

## Behavior by Argument

Read the existing JSON file first (if missing or invalid, treat as `{"enabled": true, "models": ["inherit"], "cooldownMinutes": 30, "parallel": {"enabled": true, "mode": "auto", "maxWorkers": 3, "minFiles": 3, "minBytes": 25000, "synthesis": true}}`):

1. **No argument or `status`**:
   - Do not modify the file.
   - Report the current `enabled`, `models` (or fallback `model`), `cooldownMinutes`, `parallel` (`enabled`, `mode`, `maxWorkers`, `minFiles`, `minBytes`, `synthesis`), and any active locked models (`blockedUntil > Date.now()`) in `model-cooldown-codex.json` (Windows: `%LOCALAPPDATA%\review-gate\model-cooldown-codex.json`; macOS/Linux: `$XDG_CACHE_HOME` or `~/.cache/review-gate/model-cooldown-codex.json`; overridable via `REVIEW_GATE_COOLDOWN_FILE`), plus valid commands (`inherit`, `<model>`, comma-separated list, `parallel <on|off|auto|shard|perspective> [1..5]`, `on`, `off`, `unlock`).
2. **`on` or `enable`**:
   - Set `enabled: true` (preserve existing `models`/`model`, `cooldownMinutes`, and `parallel`).
   - Write the updated JSON back and confirm.
3. **`off` or `disable`**:
   - Set `enabled: false` (preserve existing `models`/`model`, `cooldownMinutes`, and `parallel`).
   - Write the updated JSON back and confirm.
4. **`parallel <on|off|auto|shard|perspective> [maxWorkers]`** (case-insensitive):
   - Start from existing `parallel` (or defaults). Support `parallel on|enable`, `parallel off|disable`, and `parallel auto|shard|perspective [1..5]`. Preserve `enabled`, `models`, and `cooldownMinutes`. Write back and confirm.
5. **`unlock`** (case-insensitive):
   - Do not modify `review-gate.json`.
   - Run `node ~/.codex/hooks/review-gate.mjs --clear-cooldown` (Windows PowerShell: `node "$env:USERPROFILE\.codex\hooks\review-gate.mjs" --clear-cooldown`) and confirm cooldowns are cleared.
6. **Any valid model name or comma-separated list (`inherit` or non-empty model strings without spaces, excluding reserved keywords `status`/`on`/`enable`/`off`/`disable`/`help`/`unlock`/`parallel`)**:
   - Split on `,`, trim each segment, and fail closed if any segment is empty (e.g. `a,,b` or trailing `,`), contains spaces, is a reserved keyword, or is duplicated.
   - If a comma-separated list was provided, set `models` to that validated list; if a single model was provided and `models` already has multiple entries, move it to the front and preserve remaining fallbacks. Remove stale top-level `model` if present; preserve `enabled`, `cooldownMinutes`, and `parallel`.
   - Write the updated JSON back and confirm.
7. **Invalid argument (contains spaces, empty segments, or empty)**:
   - Do not modify `review-gate.json`.
   - Show usage: `/advisor [inherit|<model>[,<fallback>...]|parallel <on|off|auto|shard|perspective> [1..5]|on|off|unlock|status]`.
