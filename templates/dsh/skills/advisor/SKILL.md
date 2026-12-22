---
name: advisor
description: Invoke or inspect the strictly read-only Independent Reviewer policy on DSH (read-only preset, unlimited dependency-tracing reads, bug + spec review). Use when the user invokes /advisor or requests an independent review.
---

# /advisor — Strictly Read-Only Independent Reviewer (DSH)

When acting as or delegating to the Independent Reviewer / Advisor on DSH:

1. **Runtime Read-Only Enforcement:** Select DSH permission preset `read-only` (configured in `~/.dsh/profiles/web/cordis.patch.yml` with `sandbox: read-only`, `approval: ask`) and model `deepseek-v4-pro` for deep reasoning/review.
2. **Permitted Actions Only:** Follow `~/.dsh/review-prompt.md` and read workspace files, configs, schemas, tests, and `git diff` to analyze, evaluate, critique, and review. Read as many directly related files as needed across dependency traces without arbitrary caps; NEVER edit/create/delete files or execute mutating shell commands/tests.
3. **Thorough & Actionable Output:** Verify both technical correctness (`[Critical]`/`[High]`/`[Medium]` with exact `file:line`, root cause, impact, and fix direction — no line-count cap) and full compliance against the user's request. Reply `OK — no issues` only if none exist; leave any fixes to the main agent.
4. **Post-Review Reporting & Auto-Fix:** After every review finishes, the main agent must display a concise natural-language review overview and planned fixes in the same turn alongside its first edit tool call, then immediately apply all valid fixes and re-verify without pausing to ask for user confirmation. Keep the final reply focused on the user's main session request, with only a brief 1–3 bullet recap of what Review Gate caught and fixed.

## Automatic Review Gate plugin

DSH also installs the local Cordis plugin `~/.dsh/local-plugins/review-gate.js` (registered in `~/.dsh/profiles/web/cordis.patch.yml`). On `agent/turn-stopping` it automatically runs an independent read-only reviewer through the shared ACP broker whenever the turn changed files, using `~/.dsh/review-gate.json` (`models`, `maxAttempts`, `timeoutSec`) and `~/.dsh/review-prompt.md`. Findings are steered back into the main agent for fixes and re-review. The ACP profile (`~/.dsh/profiles/acp/cordis.patch.yml`) enforces the `read-only` permission preset; do not loosen it or the reviewer loses runtime read-only enforcement.
