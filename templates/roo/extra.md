## Roo Code-specific notes

- Adhere strictly to the active mode role (Architect, Code, Ask, Debug, etc.).
- Utilize available MCP tools for specialized domain actions.
- Maintain minimal diffs, atomic edits, and strict verification before declaring success.
- Respect project-scoped rules and custom mode rules alongside global instructions.
- **Subagents & parallelism:** Roo Code orchestrates via Modes (`new_task` for Architect, Code, Ask, Debug) rather than bulk parallel worker arrays; batch read/search calls inside the active mode and delegate post-edit Independent Reviewer checks to `Ask` mode (`new_task`) in strict read-only mode without editing files.
