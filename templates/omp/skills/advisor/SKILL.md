---
name: advisor
description: Configure or inspect the Independent Reviewer (review-gate) model and enabled state. Use when the user runs /advisor [inherit|<model>|on|off|status] to switch reviewer model or toggle review-gate.
---

# /advisor — Configure Independent Reviewer (`review-gate`)

Manage the Independent Reviewer (`review-gate`) configuration stored at `~/.omp/agent/review-gate.json` (on Windows: `%USERPROFILE%\.omp\agent\review-gate.json`).

## Valid Settings

- `model`: `"inherit"` or a valid OMP model pattern/ID with no spaces (default: `"inherit"`, runs via strictly read-only `task` agent `~/.omp/agent/agents/advisor-readonly.md` enforced at runtime by `~/.omp/extensions/review-gate.ts`, using shared criteria `~/.omp/agent/review-prompt.md`, 30m review budget, unlimited dependency-tracing file reads)
- `enabled`: `true` | `false` (default: `true`)
- Execution policy: Independent Reviewer / Advisor operates in strict read-only mode (unlimited dependency-tracing file reads, bug + spec compliance review, `[Critical]`/`[High]`/`[Medium]` findings; never edits files or runs commands/tests).
- Post-review reporting: After every review finishes, the main agent must display a natural-language review overview and explicitly explain any follow-up fixes applied based on the review findings.

## Behavior by Argument

Read the existing JSON file first (if missing or invalid, treat as `{"enabled": true, "model": "inherit"}`):

1. **No argument or `status`**:
   - Do not modify the file.
   - Report the current `enabled` and `model` values, plus valid options (`inherit`, `<model>`, `on`, `off`).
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
   - Show usage: `/advisor [inherit|<model>|on|off|status]`.
