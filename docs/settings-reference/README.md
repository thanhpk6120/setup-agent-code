# Tham chiếu Setting/Config nội bộ của 8 Coding Agents

Bộ tài liệu này tổng hợp và giải thích **các nhóm setting/config cốt lõi bên trong bản thân từng agent code** (kiểu dữ liệu, các giá trị hợp lệ/enum đã xác minh, mặc định, ý nghĩa và cách chỉnh trực tiếp bên trong agent). Tài liệu **không** đi sâu vào các file ngữ cảnh dự án bên ngoài (`AGENTS.md`, `CLAUDE.md`, `.goosehints`, `.roorules`).

> **Ghi chú phạm vi:** Các bảng trong từng file tập trung vào nhóm setting người dùng hay chỉnh và các key mà `setup-agent-code` đang dùng. Với agent hỗ trợ dump schema trực tiếp (`omp config list --json`, `codex features list`, `dsh --profile web --dump-config-schema`), xem lệnh tra cứu ở đầu mỗi file để lấy danh sách đầy đủ theo phiên bản đang cài.

## 1. Mục lục 8 Agent

| Agent | Phiên bản tham chiếu | Lệnh/UI tra cứu đầy đủ bên trong agent | Tài liệu chi tiết |
| --- | --- | --- | --- |
| `antigravity-cli` (`agy`) | `1.6.1` | `/config`, `/settings`, `--settings` | [antigravity-cli.md](./antigravity-cli.md) |
| `claude-code` (`claude`) | `2.1.332` | `/config`, JSON schema `claude-code-settings.json` | [claude-code.md](./claude-code.md) |
| `omp` (`omp`) | `omp/19.8.12` | `omp config list --json` / `get` / `set` / `reset` | [omp.md](./omp.md) |
| `codex-cli` (`codex`) | `0.172.0` | `codex features list`, `codex -c key=value` | [codex-cli.md](./codex-cli.md) |
| `dsh` (`dsh`) | `0.3.0-rc.1` | `dsh --profile web --dump-config`, `dsh --profile web --dump-config-schema` | [dsh.md](./dsh.md) |
| `opencode` | V2 | `opencode.json` + `cli.json` (TUI) | [opencode.md](./opencode.md) |
| `goose` | Block / AAIF | `goose configure`, `config.yaml`, biến `GOOSE_*` | [goose.md](./goose.md) |
| `roo-code` | VS Code extension | Bảng Settings của extension Roo Code | [roo-code.md](./roo-code.md) |

## 2. Bản đồ so sánh nhanh các nhóm setting cốt lõi

| Nhóm setting | `agy` | `claude` | `omp` | `codex` | `dsh` | `opencode` | `goose` | `roo-code` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Model / Reasoning** | `model`, `orchestrator`, `--effort` | `model`, `env.ANTHROPIC_*`, `alwaysThinkingEnabled` | `modelRoles`, `defaultThinkingLevel`, `thinkingBudgets.*` | `model`, `model_reasoning_effort` | `agent-default-model` | `model`, `providers`, `agents.*.model` | `GOOSE_PROVIDER`, `GOOSE_MODEL` | Per-Mode Model |
| **Quyền / Sandbox** | `agentMode`, `toolPermission`, `permissions.{allow,deny,ask}`, `--sandbox` | `permissions.defaultMode/allow/deny/ask`, `sandbox.*` | `tools.approvalMode`, `tools.approvalKeys` | `sandbox_mode`, `approval_policy` | `permission.defaultPreset` | `permissions[]` (last-match wins) | `GOOSE_MODE` | Auto-Approve toggles |
| **Context / Nén ngữ cảnh** | — | `autoCompactEnabled` | `compaction.*`, `snapcompact.*`, `extendedContext` | `model_context_window`, `model_auto_compact_token_limit`, `[features] async_compaction` | `compaction-basic`, `tool-result-pruner`, `image-offload` | `compaction.auto`, `compaction.keep.tokens`, `compaction.buffer` | `GOOSE_AUTO_COMPACT_THRESHOLD`, `GOOSE_AUTO_COMPACT_TOKEN_LIMIT` | Context Condensing threshold & limits |
| **TUI / Hiển thị** | `altScreenMode`, `verbosity`, `showTips`, `copyOnSelect`, `statusLine`, `hideActiveItems` | `prefersReducedMotion`, `theme`, `statusLine` | `tui.*`, `display.*`, `statusLine.*`, `composer.*` | `[tui]` (`status_line`, `notifications`, `max_conversation_width`) | `ui-chat`, `ui-theme` | `~/.config/opencode/cli.json` | `GOOSE_CLI_*` | Terminal & Browser UI |
| **Subagent / Điều phối** | — | `enableWorkflows`, `CLAUDE_CODE_SUBAGENT_MODEL` | `task.*`, `plan.*`, `goal.*`, `advisor.*` | `[features] multi_agent_v2` | `subagent`, `agent-preset-registry`, `agent-team` | `agents.*` | — | Orchestrator Mode, Mode Switching / Subtasks |

## 3. Liên kết tài liệu liên quan
- Kinh nghiệm tinh chỉnh cộng đồng & kết quả smoke test thực tế: [../tuning/README.md](../tuning/README.md).
