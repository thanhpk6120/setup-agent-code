# Tinh chỉnh OpenAI Codex CLI (`codex`)

## 1. Kiến trúc & vị trí file cấu hình

- **Global config:** `~/.codex/config.toml`
- **Hooks config:** `~/.codex/hooks.json` (kèm `[hooks.state]` lưu hash tin cậy trong `config.toml`).
- **Instructions:** `~/.codex/AGENTS.md` (hỗ trợ cây phân cấp: global → repo root → thư mục con; có thể dùng `AGENTS.override.md` cho override cá nhân không commit). Repo cấm `~/.codex/CODEX.md`.
- **Agents & Skills:** `~/.codex/agents/advisor-readonly.toml`, `~/.codex/skills/`.
- **MCP config:** Khai báo trực tiếp `[mcp_servers.<name>]` trong `~/.codex/config.toml`.

## 2. Tinh chỉnh tốt nhất theo cộng đồng (2026)

- **Chỉnh `model_reasoning_effort` phù hợp:** `medium` cho code thường ngày, `high`/`xhigh` cho kiến trúc hoặc refactor lớn; không để mức tối đa cho mọi tác vụ nhỏ.
- **Chính sách sandbox & approval cho phiên chạy dài:** Khuyến nghị cộng đồng cho môi trường cần an toàn là `sandbox_mode = "workspace-write"` + `approval_policy = "on-request"` (hoặc `"untrusted"` với repo lạ) để vừa cân bằng an toàn vừa giới hạn phạm vi ghi file trong workspace. Với máy dev tin cậy có hook guard riêng, có thể dùng cấu hình tự chủ cao hơn.
- **Tối ưu `AGENTS.md`:** Giữ dưới 150–200 dòng (ngân sách 32 KiB); chỉ ghi lệnh build/test, kiến trúc, "tribal knowledge" và điều cấm — bỏ qua lời khuyên chung chung như "viết code sạch".
- **Bộ ba "Harness":** `AGENTS.md` (dự án cần gì), `config.toml` (được phép chạy gì), `.agents/skills/` (quy trình lặp lại).
- **Quản lý phiên dài:** Bật compaction/memories và dùng `/plan` chia phase trước khi thực thi feature lớn.

## 3. Đối chiếu với `setup-agent-code` hiện tại

**Điểm mạnh đã có:**
- Bật `[features] codex_hooks = true`, `memories = true`, `js_repl = false` (giảm rủi ro/tải không cần thiết).
- `tui.status_line` đầy đủ thông tin: `model-with-reasoning`, `current-dir`, `git-branch`, `context-used`, `five-hour-limit`, `weekly-limit`, `used-tokens`, `fast-mode`.
- Bộ hook đầy đủ: `pre-tool.mjs`, `check-in-guard.mjs`, `workspace-snapshot.mjs`, `memorix-gate.mjs`, `review-gate.mjs` cùng hash tin cậy trong `[hooks.state]`.
- `project_doc_fallback_filenames = ["AGENTS.md"]`.

**Ghi chú tinh chỉnh thêm (tùy nhu cầu):**
- Repo đang đặt `approval_policy = "never"` + `sandbox_mode = "danger-full-access"` (bù bằng hook guard). Nếu dùng cho repo lạ/không tin cậy, cân nhắc chuyển sang `workspace-write` / `on-request` (hoặc `untrusted`) trong config cục bộ.
- Có thể đổi `model_reasoning_effort` từ `medium` lên `high` khi xử lý refactor phức tạp.

## 4. Cấu hình áp dụng & Kết quả kiểm thử

- **Trạng thái cài đặt:** Đã cài (`codex-cli 0.172.0`).
- **Áp dụng:** Giữ nguyên `templates/codex/config.toml` và `~/.codex/config.toml` (đang ổn định và khớp với `[hooks.state]` + custom gateway).
- **Kết quả kiểm thử:**
  - `codex --version` → `codex-cli 0.172.0` (exit code `0`).
  - File `~/.codex/config.toml` đang có đầy đủ `[features]`, `[hooks.state]`, `[tui]`, `[model_providers.custom]` và MCP servers.
