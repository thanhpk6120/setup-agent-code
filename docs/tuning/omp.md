# Tinh chỉnh Oh My Pi (`omp`)

## 1. Kiến trúc & vị trí file cấu hình

- **Global config:** `~/.omp/agent/config.yml`, `~/.omp/agent/models.yml`
- **Project-local config:** `<cwd>/.omp/config.yml` (override theo từng repo)
- **Instructions:** `~/.omp/agent/AGENTS.md` và `~/.omp/agent/RULES.md` (repo cấm `SYSTEM.md` cũ).
- **MCP config:** `~/.omp/agent/mcp.json`
- **Extensions / Hooks:** `~/.omp/agent/extensions/*.ts` (auto-discovered, vd `hud-activity.ts`) và `~/.omp/extensions/*.ts` (khai báo qua `extensions:` trong `config.yml`). OMP 19.8.12 merge danh sách `extensions:` với auto-discovery, không thay thế; template vẫn liệt kê `hud-activity.ts` tường minh để an toàn trên bản có semantics thay thế. `disabledExtensions`/`enabledExtensions` dùng để lọc.
- **CLI hỗ trợ:** `omp config --help`, `omp config set <key> <val>`.

## 2. Tinh chỉnh tốt nhất theo cộng đồng (2026)

- **Chiến lược Multi-Model Roles (`modelRoles`):** Thay vì 1 model cho mọi việc:
  - `default` / `task`: model nhanh, cân bằng cho code hằng ngày & subagent song song.
  - `plan` / `slow`: model reasoning mạnh nhất cho kiến trúc, debug khó.
  - `smol` / `tiny` / `commit`: model nhẹ/rẻ cho commit message, đặt tên, tóm tắt nhỏ.
  - `advisor`: model review độc lập phát hiện bug logic/bảo mật.
- **Thinking levels theo vai trò:** Ghép hậu tố `:low` / `:medium` / `:high` / `:xhigh` tùy độ phức tạp của từng role và từng subagent (`task.agentModelOverrides`).
- **Memory backend (`memory.backend`):** `off` cho script ngắn, `local` cho tóm tắt markdown, `hindsight` cho production semantic recall dài hạn.
- **Chống treo TUI:** Tránh bật các segment status line cập nhật mỗi tick (như `token_rate`, `time_spent`) nếu gặp lag/repaint cao; giới hạn `tui.maxFps`.
- **Workspace hygiene:** `omp` tự đọc rules từ `.claude`, `.cursor`, `.windsurf`, `.github/copilot`, nên tránh nhân bản rules gây loãng ngữ cảnh.

## 3. Đối chiếu với `setup-agent-code` hiện tại

**Điểm mạnh đã có:**
- `templates/omp/config.yml` đã phân tầng `modelRoles` và `task.agentModelOverrides` rất bài bản (`maxConcurrency: 8`, `maxRecursionDepth: 1`, `agentAdvisor`, `agentPrewalk`).
- `statusLine` dùng `segmentOptions` cho model/path/git; template hiện bật `token_rate` + `time_spent` trong `rightSegments` (nếu TUI bị lag/repaint do segment live-tick, bỏ 2 segment này khỏi template/live).
- Extensions đầy đủ: `no-hard-delete.ts`, `check-in-guard.ts`, `review-gate.ts`, `workspace-snapshot.ts`; `memorix-gate.ts` chỉ được thêm khi chọn MCP Memorix.
- Trên máy hiện tại có thêm: `snapcompact.systemPrompt: "agents-md,rules-md"`, `tui.maxFps: 30`, `display.subagentLivePreview: true`, `autoResume: true`, `memory.backend: sharpshooter`, `autolearn.enabled: true`.

**Lưu ý cần kiểm chứng:**
- Trên template có ghi chú đã bỏ `snapcompact.systemPrompt` vì từng cảnh báo mỗi lần khởi động; trong khi config live trên máy vẫn đang bật `snapcompact.systemPrompt: "agents-md,rules-md"` và `update.auto: true`. Cần kiểm tra khi chạy `omp` thực tế xem bản `omp/19.8.6` còn cảnh báo không.

## 4. Cấu hình áp dụng & Kết quả kiểm thử

- **Trạng thái cài đặt:** Đã cài (`omp/19.8.12`; bản kiểm thử lịch sử bên dưới ghi `19.8.6`).
- **Áp dụng:** Thêm `providers` cache warming/TTL vào `templates/omp/config.yml` + config live; giữ nguyên phần còn lại của config. Kiểm tra cảnh báo schema/runtime trên config live hiện tại.
- **Kết quả kiểm thử:**
  - `omp --version` → `omp/19.8.12` (đã xác nhận key `extensions` và semantics merge trên 19.8.12).
  - `omp config list --scope=global` → Exit code `0`, đọc được đầy đủ cấu hình global.
  - **Phát hiện thực tế:** Giá trị hiện tại trên máy `snapcompact.systemPrompt = agents-md,rules-md` **không khớp enum** mà `omp/19.8.6` chấp nhận (`none|agents-md|all`). Khuyến nghị đổi sang `"agents-md"` hoặc bỏ key này (giống ghi chú trong `templates/omp/config.yml`).
