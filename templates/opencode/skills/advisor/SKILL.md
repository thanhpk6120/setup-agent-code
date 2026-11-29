---
name: advisor
description: Configure or inspect the Independent Reviewer (review-gate) model and enabled state. Use when the user runs /advisor [inherit|<provider/model>|on|off|status] to switch reviewer model or toggle review-gate.
---

# /advisor — Configure Independent Reviewer (`review-gate`)

Manage the OpenCode Independent Reviewer plugin configuration stored at `~/.config/opencode/review-gate.json` (on Windows: `%USERPROFILE%\.config\opencode\review-gate.json`).

## Valid Settings

- `model`: `"inherit"` or a valid `<provider/model>` / model ID with no spaces (default: `"inherit"`, runs via strictly read-only `task` `subagent_type: "advisor-readonly"` with runtime `permission.evaluate` + `tool.execute.before` deny lock; headless `--run` runner `~/.config/opencode/hooks/review-gate-run.mjs --run` loads customizable `~/.config/opencode/review-prompt.md`, supports temp `--packet` + `--task-file` + multi-turn `16 KB` user context, `250 KB` inline / `10 MB` patch / `2,000` repo files, 30m timeout `1800s`, and live `stderr` thinking/tool/heartbeat telemetry configurable via `REVIEW_GATE_HEARTBEAT_MS` and `REVIEW_GATE_QUIET=1`)
- `enabled`: `true` | `false` (default: `true`)
- Acceleration flags (`--run`): `--full`, `--no-cache`, `--reset-checkpoint`, `--continue`, `--no-shard`, `--no-precheck` (`review-gate-accel.mjs`).
- Execution policy: Independent Reviewer / Advisor operates in strict read-only mode (unlimited dependency-tracing file reads, bug + spec compliance review, `[Critical]`/`[High]`/`[Medium]` findings; never edits files or runs tests).
- Post-review reporting: After every review finishes, the main agent must display a natural-language review overview and explicitly explain any follow-up fixes applied based on the review findings.

## Behavior by Argument

Read the existing JSON file first (if missing or invalid, treat as `{"enabled": true, "model": "inherit"}`):

1. **No argument or `status`**:
   - Do not modify the file.
   - Report the current `enabled` and `model` values, plus valid commands (`inherit`, `<model>`, `on`, `off`).
2. **`on` or `enable`**:
   - Set `enabled: true` (keep existing `model`, or `"inherit"` if unset).
   - Write the updated JSON back and confirm.
3. **`off` or `disable`**:
   - Set `enabled: false` (keep existing `model`, or `"inherit"` if unset).
   - Write the updated JSON back and confirm.
4. **Any valid model name (`inherit` or a non-empty model string without spaces)**:
   - Set `model` to the requested value (keep existing `enabled`, or `true` if unset).
   - Write the updated JSON back and confirm.
5. **Invalid argument (contains spaces or empty)**:
   - Do not modify `review-gate.json`.
   - Show usage: `/advisor [inherit|<provider/model>|on|off|status]`.
