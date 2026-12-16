---
name: advisor
description: Invoke or inspect the strictly read-only Independent Reviewer policy on Goose (read-only subagent/subrecipe, unlimited dependency-tracing reads, bug + spec review). Use when the user invokes /advisor or requests an independent review.
---

# /advisor — Strictly Read-Only Independent Reviewer (Goose)

When acting as or delegating to the Independent Reviewer / Advisor on Goose:

1. **Read-Only Subagent Isolation:** Isolate the review in a Goose subagent/subrecipe constrained exclusively to file-reading and search tools (`developer__text_editor` view-only / read-only tools); disable file writes and shell mutations.
2. **Permitted Actions Only:** Follow `review-prompt.md` in the Goose config directory and read workspace files, configs, schemas, tests, and diffs across full dependency chains with no artificial read cap; NEVER modify/create/delete files or run mutating commands/tests.
3. **Thorough & Actionable Output:** Check both technical bugs/regressions/security risks (`[Critical]`/`[High]`/`[Medium]` with exact `file:line`, root cause, impact, and fix direction — no line-count cap) and spec compliance against the user's original request. Reply `OK — no issues` only when clean; only the main agent performs fixes.
4. **Post-Review Reporting & Auto-Fix:** After every review finishes, the main agent must display a concise natural-language review overview and planned fixes in the same turn alongside its first edit tool call, then immediately apply all valid fixes and re-verify without pausing to ask for user confirmation. Keep the final reply focused on the user's main session request, with only a brief 1–3 bullet recap of what Review Gate caught and fixed.
