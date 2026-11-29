---
name: advisor
description: Configure or inspect the Independent Reviewer (review-gate) model and enabled state. Use when the user runs /advisor [inherit|flash_lite|flash|pro|<model-id>|on|off|status] to switch reviewer speed/model or toggle review-gate.
---

# /advisor — Configure Independent Reviewer (`review-gate`)

Manage the Stop-hook Independent Reviewer configuration stored at `~/.gemini/antigravity-cli/review-gate.json` (on Windows: `%USERPROFILE%\.gemini\antigravity-cli\review-gate.json`).

## Valid Settings

- `model`:
  - Subagent tiers (runs via read-only `invoke_subagent` with `TypeName: "research"` — unlimited dependency-tracing file reads, bug + spec compliance review; no file edits): `"inherit"` | `"flash_lite"` | `"flash"` | `"pro"` (default: `"inherit"`)
  - Exact model ID (runs via `review-gate.mjs --run` using `agy` `stdin` `stream-json` with `--agent advisor-readonly` when installed + inline `--settings` deny rules [temp file for `.cmd`/`.ps1` shims, fail-closed] + selective `PreToolUse` guard when `REVIEW_GATE_READONLY=1`, loading customizable `~/.gemini/antigravity-cli/review-prompt.md` [`REVIEW_GATE_PROMPT_FILE`], Stop-hook temp `--packet` + `--task-file` for overflow-safe context & multi-turn `--transcript` user request [`16 KB`] + `250 KB` inline / `10 MB` patch + prioritized repo file index [`2,000` files], auto-filtering lockfiles, unlimited read-only file tracing, `1800s` / 30m timeout, and live `stderr` tool/thinking/heartbeat telemetry configurable via `REVIEW_GATE_HEARTBEAT_MS` and `REVIEW_GATE_QUIET=1`): any model ID from `agy models` matching `^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$` (e.g., `"gemini-4-neon-high"`, `"gemini-4-neon-medium"`, `"claude-sonnet-5-5-high"`, `"claude-opus-5-5-medium"`)
- `enabled`: `true` | `false` (default: `true`)
- Acceleration flags (`--run`): `--full`, `--no-cache`, `--reset-checkpoint`, `--continue`, `--no-shard`, `--no-precheck` (`review-gate-accel.mjs`).
- Post-review reporting: After every review finishes, the main agent must display a natural-language review overview and explicitly explain any follow-up fixes applied based on the review findings.

## Behavior by Argument

Read the existing JSON file first (if missing or invalid, treat as `{"enabled": true, "model": "inherit"}`):

1. **No argument or `status`** (case-insensitive):
   - Do not modify the file.
   - Report the current `enabled` and `model` values, plus valid options (`inherit`, `flash_lite`, `flash`, `pro`, `<model-id>` from `agy models`, `on`, `off`).
2. **`on` or `enable`** (case-insensitive):
   - Set `enabled: true` (keep existing `model`, or `"inherit"` if unset).
   - Write the updated JSON back and confirm.
3. **`off` or `disable`** (case-insensitive):
   - Set `enabled: false` (keep existing `model`, or `"inherit"` if unset).
   - Write the updated JSON back and confirm.
4. **Tier (`inherit`, `flash_lite`, `flash`, `pro`, case-insensitive, normalizing `flash-lite` -> `flash_lite`) OR an exact model ID**:
   - First check fixed keywords (`status`, `on`, `enable`, `off`, `disable`, `flash-lite`, and the 4 tiers `inherit`, `flash_lite`, `flash`, `pro`) case-insensitively.
   - If the argument is not one of those keywords, validate it matches `^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$` AND appears as an exact first-column model ID on a model row in `agy models` output (ignore header/status lines). If `agy models` fails (non-zero exit, not logged in, or `agy` unavailable) or does not list the ID, fail closed: do NOT modify `review-gate.json` and report the error or usage.
   - Once validated, set `model` to the normalized lowercase tier (`"inherit"`, `"flash_lite"`, `"flash"`, or `"pro"`) for tiers, or the exact matched model ID from `agy models` for exact model IDs (keep existing `enabled`, or `true` if unset).
   - Write the updated JSON back to `review-gate.json`.
   - Confirm the new active configuration in 1-2 lines.
5. **Any other argument (whitespace-only, contains spaces, invalid characters, or unknown model ID)**:
   - Do not modify `review-gate.json`.
   - Show usage: `/advisor [inherit|flash_lite|flash|pro|<model-id>|on|off|status]`.
