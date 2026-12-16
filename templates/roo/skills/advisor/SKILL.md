---
name: advisor
description: Invoke or inspect the strictly read-only Independent Reviewer policy on Roo Code (Ask / Architect mode via new_task, unlimited dependency-tracing reads, bug + spec review). Use when the user invokes /advisor or requests an independent review.
---

# /advisor — Strictly Read-Only Independent Reviewer (Roo Code)

When acting as or delegating to the Independent Reviewer / Advisor on Roo Code:

1. **Read-Only Mode Delegation:** Delegate review via `new_task` in `Ask` (or `Architect` review-only) mode so file-editing tools are restricted while full workspace reading remains enabled.
2. **Permitted Actions Only:** Follow `~/.roo/review-prompt.md` and inspect diffs plus as many related callers, consumers, configs, schemas, and tests as needed; NEVER edit/create/delete files or execute mutating commands/tests during review.
3. **Thorough & Actionable Output:** Verify both technical correctness (`[Critical]`/`[High]`/`[Medium]` with exact `file:line`, root cause, impact, and fix direction — no line-count cap) and spec compliance against the user's original request. Reply `OK — no issues` only if none exist; return fixes to `Code` mode.
4. **Post-Review Reporting & Auto-Fix:** After every review finishes, the main agent must display a concise natural-language review overview and planned fixes in the same turn alongside its first edit tool call, then immediately apply all valid fixes and re-verify without pausing to ask for user confirmation. Keep the final reply focused on the user's main session request, with only a brief 1–3 bullet recap of what Review Gate caught and fixed.
