---
name: advisor
description: Configure or inspect the Independent Reviewer (review-gate) model, parallel mode, MCP policy, and enabled state. Use when the user runs /advisor [inherit|<model>[,<fallback>...]|parallel <on|off|auto|shard|perspective> [workers]|mcp <readonly|off>|on|off|unlock|status] to switch reviewer model, toggle parallel multi-worker reviews, configure read-only MCP, manage cooldowns, or toggle review-gate.
---

# /advisor — Configure Independent Reviewer (`review-gate`)

Manage the Independent Reviewer (`review-gate`) configuration stored at `~/.omp/agent/review-gate.json` (on Windows: `%USERPROFILE%\.omp\agent\review-gate.json`).

## Valid Settings

- `model`: `"inherit"` or a valid OMP model pattern/ID with no spaces (default: `"inherit"`, runs via strictly read-only `task` agent `~/.omp/agent/agents/advisor-readonly.md` enforced at runtime by `~/.omp/extensions/review-gate.ts`, using shared criteria `~/.omp/agent/review-prompt.md`, 30m review budget, unlimited dependency-tracing file reads)
- `enabled`: `true` | `false` (default: `true`)
- `models`: optional ordered array of fallback models. Backward-compatible with single `model`. When a review task hits HTTP `429` rate-limit/quota, that model is locked in cache (`model-cooldown-omp.json`) for `cooldownMinutes` (default: `30`) and review-gate automatically falls back to the next model (other errors do not lock cooldown).
- `cooldownMinutes`: number of minutes to lock a `429` rate-limited model before retrying (default: `30`; `0` disables cooldown).
- `mcp`: read-only MCP policy (`{"mode": "readonly", "allowServers": [], "denyServers": ["cloakbrowser", "agy-powertools_external"]}` by default; `"off"` disables all MCP tools in `advisor-readonly`).
- `parallel`: multi-worker parallel review settings (default: `{"enabled": true, "mode": "auto", "maxWorkers": 3, "minFiles": 3, "minBytes": 25000, "synthesis": true}`): controls spawning parallel `advisor-readonly` `task` subagents when changed files reach `minFiles`.
- Execution policy: Independent Reviewer / Advisor operates in strict read-only mode (unlimited dependency-tracing file reads, bug + spec compliance review, `[Critical]`/`[High]`/`[Medium]` findings; never edits files or runs commands/tests).
- Post-review reporting & auto-fix: After every review finishes, the main agent must display a concise natural-language review overview and planned fixes in the same turn alongside its first edit tool call, then immediately apply all valid fixes and re-verify without pausing to ask for user confirmation. Keep the final reply focused on the user's main session request, with only a brief 1–3 bullet recap of what Review Gate caught and fixed.

## Behavior by Argument

Read the existing JSON file first (if missing or invalid, treat as `{"enabled": true, "models": ["inherit"], "cooldownMinutes": 30, "parallel": {"enabled": true, "mode": "auto", "maxWorkers": 3, "minFiles": 3, "minBytes": 25000, "synthesis": true}}`):

1. **No argument or `status`**:
   - Do not modify the file.
   - Report the current `enabled`, `models` (or fallback `model`), `cooldownMinutes`, `mcp`, `parallel` (`enabled`, `mode`, `maxWorkers`, `minFiles`, `minBytes`, `synthesis`), and any active locked models (`blockedUntil > Date.now()`) in `model-cooldown-omp.json` (Windows: `%LOCALAPPDATA%\review-gate\model-cooldown-omp.json`; macOS/Linux: `$XDG_CACHE_HOME` or `~/.cache/review-gate/model-cooldown-omp.json`; overridable via `REVIEW_GATE_COOLDOWN_FILE`), plus valid options (`inherit`, `<model>`, comma-separated list, `parallel <on|off|auto|shard|perspective> [1..5]`, `mcp <readonly|off>`, `on`, `off`, `unlock`).
2. **`on` or `enable`**:
   - Set `enabled: true` (preserve existing `models`/`model`, `cooldownMinutes`, `mcp`, and `parallel`).
   - Write the updated JSON back and confirm.
3. **`off` or `disable`**:
   - Set `enabled: false` (preserve existing `models`/`model`, `cooldownMinutes`, `mcp`, and `parallel`).
   - Write the updated JSON back and confirm.
4. **`parallel <on|off|auto|shard|perspective> [maxWorkers]`** (case-insensitive):
   - Start from existing `parallel` (or defaults). Support `parallel on|enable`, `parallel off|disable`, and `parallel auto|shard|perspective [1..5]`. Preserve `enabled`, `models`, `cooldownMinutes`, and `mcp`. Write back and confirm.
5. **`mcp <readonly|off>`** (case-insensitive):
   - Update `mcp.mode` (`readonly` | `off`), preserve all other keys, write back, and confirm.
6. **`unlock`** (case-insensitive):
   - Do not modify `review-gate.json`.
   - Resolve the cooldown file the same way as `status` (`REVIEW_GATE_COOLDOWN_FILE` override first, otherwise `%LOCALAPPDATA%\review-gate\model-cooldown-omp.json` on Windows or `$XDG_CACHE_HOME` / `~/.cache/review-gate/model-cooldown-omp.json` on macOS/Linux), write `{}` to it, and confirm cooldowns are cleared.
7. **Any valid model name or comma-separated list (`inherit` or non-empty model strings without spaces, excluding reserved keywords `status`/`on`/`enable`/`off`/`disable`/`help`/`unlock`/`parallel`/`mcp`/`sessions`)**:
   - Split on `,`, trim each segment, and fail closed if any segment is empty (e.g. `a,,b` or trailing `,`), contains spaces, is a reserved keyword, or is duplicated.
   - If a comma-separated list was provided, set `models` to that validated list; if a single model was provided and `models` already has multiple entries, move it to the front and preserve remaining fallbacks. Remove stale top-level `model` if present; preserve `enabled`, `cooldownMinutes`, `mcp`, and `parallel`.
   - Write the updated JSON back and confirm.
8. **Invalid argument (contains spaces, empty segments, or empty)**:
   - Do not modify `review-gate.json`.
   - Show usage: `/advisor [inherit|<model>[,<fallback>...]|parallel <on|off|auto|shard|perspective> [1..5]|mcp <readonly|off>|on|off|unlock|status]`.
