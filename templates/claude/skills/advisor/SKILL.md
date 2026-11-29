---
name: advisor
description: Configure or inspect the Independent Reviewer (review-gate) model and enabled state. Use when the user runs /advisor [inherit|haiku|sonnet|opus|<model-id>|on|off|status] to switch reviewer speed/model or toggle review-gate.
---

# /advisor — Configure Independent Reviewer (`review-gate`)

Manage the Stop-hook Independent Reviewer configuration stored at `~/.claude/review-gate.json` (on Windows: `%USERPROFILE%\.claude\review-gate.json`).

## Valid Settings

- `model`: `"inherit"` | `"haiku"` | `"sonnet"` | `"opus"` (default: `"inherit"`, runs via strictly read-only `Agent` `subagent_type: "advisor-readonly"` fallback `Explore`) OR an exact model ID matching `^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,127}$` (runs via `review-gate.mjs --run` with `--tools Read,Grep,Glob`, `--permission-mode plan`, `PreToolUse` `REVIEW_GATE_READONLY=1` lock, customizable `~/.claude/review-prompt.md`, temp `--packet` + `--task-file` + multi-turn `16 KB` user context, `250 KB` inline / `10 MB` patch / `2,000` repo files, 30m timeout `1800s`, and live `stderr` thinking/tool/heartbeat progress configurable via `REVIEW_GATE_HEARTBEAT_MS` and `REVIEW_GATE_QUIET=1`).
- `enabled`: `true` | `false` (default: `true`)
- Acceleration flags (`--run`): `--full`, `--no-cache`, `--reset-checkpoint`, `--continue`, `--no-shard`, `--no-precheck` (`review-gate-accel.mjs`).
- Execution policy: Independent Reviewer / Advisor operates in strict read-only mode (unlimited dependency-tracing file reads, bug + spec compliance review, `[Critical]`/`[High]`/`[Medium]` findings; never edits files or runs commands/tests).
- Post-review reporting: After every review finishes, the main agent must display a natural-language review overview and explicitly explain any follow-up fixes applied based on the review findings.

## Behavior by Argument

Read the existing JSON file first (if missing or invalid, treat as `{"enabled": true, "model": "inherit"}`):

1. **No argument or `status`**:
   - Do not modify the file.
   - Report the current `enabled` and `model` values, plus valid options (`inherit`, `haiku`, `sonnet`, `opus`, `<model-id>`, `on`, `off`).
2. **`inherit`, `haiku`, `sonnet`, `opus`, or any valid exact model ID**:
   - Reject empty strings, spaces, or reserved keywords (`status`, `on`, `enable`, `off`, `disable`, `help`).
   - Set `model` to the requested value (keep existing `enabled`, or `true` if unset).
   - Write the updated JSON back to `review-gate.json` and confirm in 1-2 lines.
3. **`on` or `enable`**:
   - Set `enabled: true` (keep existing `model`, or `"inherit"` if unset).
   - Write the updated JSON back and confirm.
4. **`off` or `disable`**:
   - Set `enabled: false` (keep existing `model`, or `"inherit"` if unset).
   - Write the updated JSON back and confirm.
5. **Any other argument**:
   - Do not modify `review-gate.json`.
   - Show usage: `/advisor [inherit|haiku|sonnet|opus|<model-id>|on|off|status]`.
