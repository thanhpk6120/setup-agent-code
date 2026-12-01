---
name: advisor
description: Configure or inspect the Independent Reviewer (review-gate) model and enabled state. Use when the user runs /advisor [inherit|haiku|sonnet|opus|<model-id>[,<fallback>...]|on|off|unlock|status] to switch reviewer speed/model, manage cooldowns, or toggle review-gate.
---

# /advisor — Configure Independent Reviewer (`review-gate`)

Manage the Stop-hook Independent Reviewer configuration stored at `~/.claude/review-gate.json` (on Windows: `%USERPROFILE%\.claude\review-gate.json`).

## Valid Settings

- `model`: `"inherit"` | `"haiku"` | `"sonnet"` | `"opus"` (default: `"inherit"`, runs via strictly read-only `Agent` `subagent_type: "advisor-readonly"` fallback `Explore`) OR an exact model ID matching `^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,127}$` (runs via `review-gate.mjs --run` with `--tools Read,Grep,Glob`, `--permission-mode plan`, `PreToolUse` `REVIEW_GATE_READONLY=1` lock, customizable `~/.claude/review-prompt.md`, temp `--packet` + `--task-file` + multi-turn `16 KB` user context, `250 KB` inline / `10 MB` patch / `2,000` repo files, 30m timeout `1800s`, and live `stderr` thinking/tool/heartbeat progress configurable via `REVIEW_GATE_HEARTBEAT_MS` and `REVIEW_GATE_QUIET=1`).
- `enabled`: `true` | `false` (default: `true`)
- `models`: optional ordered array of fallback models (e.g., `["opus", "sonnet", "inherit"]`). Backward-compatible with single `model`. When a model fails or hits quota/rate-limit, it is locked in cache (`model-cooldown-claude.json`) for `cooldownMinutes` (default: `30`) and review-gate automatically falls back to the next model.
- `cooldownMinutes`: number of minutes to lock a failed/rate-limited model before retrying (default: `30`; `0` disables cooldown).
- Unlock command: `node ~/.claude/hooks/review-gate.mjs --clear-cooldown` (or `/advisor unlock`) clears active cooldowns immediately.
- Acceleration flags (`--run`): `--full`, `--no-cache`, `--reset-checkpoint`, `--continue`, `--no-shard`, `--no-precheck` (`review-gate-accel.mjs`).
- Execution policy: Independent Reviewer / Advisor operates in strict read-only mode (unlimited dependency-tracing file reads, bug + spec compliance review, `[Critical]`/`[High]`/`[Medium]` findings; never edits files or runs commands/tests).
- Post-review reporting: After every review finishes, the main agent must display a natural-language review overview and explicitly explain any follow-up fixes applied based on the review findings.

## Behavior by Argument

Read the existing JSON file first (if missing or invalid, treat as `{"enabled": true, "models": ["inherit"], "cooldownMinutes": 30}`):

1. **No argument or `status`**:
   - Do not modify the file.
   - Report the current `enabled`, `models` (or fallback `model`), `cooldownMinutes`, and any active locked models (`blockedUntil > Date.now()`) in `model-cooldown-claude.json` (Windows: `%LOCALAPPDATA%\review-gate\model-cooldown-claude.json`; macOS/Linux: `$XDG_CACHE_HOME` or `~/.cache/review-gate/model-cooldown-claude.json`; overridable via `REVIEW_GATE_COOLDOWN_FILE`), plus valid options (`inherit`, `haiku`, `sonnet`, `opus`, `<model-id>`, comma-separated list, `on`, `off`, `unlock`).
2. **`unlock`** (case-insensitive):
   - Do not modify `review-gate.json`.
   - Run `node ~/.claude/hooks/review-gate.mjs --clear-cooldown` (Windows PowerShell: `node "$env:USERPROFILE\.claude\hooks\review-gate.mjs" --clear-cooldown`) and confirm cooldowns are cleared.
3. **`inherit`, `haiku`, `sonnet`, `opus`, any valid exact model ID, or comma-separated list**:
   - Split on `,`, trim each segment, and reject empty segments (e.g. `a,,b` or trailing `,`), spaces, duplicates, or reserved keywords (`status`, `on`, `enable`, `off`, `disable`, `help`, `unlock`). Fail closed if any item is invalid.
   - If a comma-separated list was provided, set `models` to that validated list; if a single model was provided and `models` already has multiple entries, move it to the front and preserve remaining fallbacks. Remove stale top-level `model` if present; preserve `enabled` and `cooldownMinutes`.
   - Write the updated JSON back to `review-gate.json` and confirm in 1-2 lines.
4. **`on` or `enable`**:
   - Set `enabled: true` (preserve existing `models`/`model` and `cooldownMinutes`).
   - Write the updated JSON back and confirm.
5. **`off` or `disable`**:
   - Set `enabled: false` (preserve existing `models`/`model` and `cooldownMinutes`).
   - Write the updated JSON back and confirm.
6. **Any other argument**:
   - Do not modify `review-gate.json`.
   - Show usage: `/advisor [inherit|haiku|sonnet|opus|<model-id>[,<fallback>...]|on|off|unlock|status]`.
