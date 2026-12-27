# Tinh chỉnh Goose (`goose`)

## 1. Kiến trúc & vị trí file cấu hình

- **Global config:**
  - Windows: `%APPDATA%\Block\goose\config\config.yaml`
  - macOS/Linux: `~/.config/goose/config.yaml`
- **Instructions:** `.goosehints` (trong thư mục config global hoặc gốc repo), hoặc `AGENTS.md`.
- **Skills:** `<dir>/skills/` (repo cài `skills/advisor/SKILL.md`).
- **MCP Extensions:** Khai báo trong `config.yaml` qua adapter `goose-yaml`.

## 2. Tinh chỉnh tốt nhất theo cộng đồng (2026)

- **Chế độ quyền (`GOOSE_MODE`):** Mặc định `auto` có thể tự sửa file không mong muốn khi prompt mơ hồ. Cộng đồng khuyến nghị **`smart_approve`** (hoặc `approve` với repo lạ): tự động chạy thao tác đọc vô hại nhưng dừng hỏi trước khi ghi file/chạy lệnh shell nguy hiểm.
- **Lựa chọn model tối ưu chi phí:**
  - Cloud: Anthropic hoặc OpenRouter qua `goose configure`.
  - Local: Ollama / LM Studio — nhớ đặt context length tối thiểu `8192`+ (khuyến nghị cao hơn nếu refactor nhiều file) để tránh cắt cụt context sớm.
- **Các MCP Extensions cốt lõi:** Developer Core/Shell (chạy test/lint), Memory (giữ quyết định kiến trúc qua các phiên), Git/GitHub (xem diff, quản lý commit).
- **Guardrails theo dự án:** Đặt `.goosehints` hoặc `AGENTS.md` ở gốc repo nêu rõ lệnh test, style guide, và thư mục bỏ qua (`node_modules`, build output, `.env`).

## 3. Đối chiếu với `setup-agent-code` hiện tại

**Điểm mạnh đã có:**
- Tích hợp `.goosehints` sinh tự động từ `common/global-rules.md`, `common/instructions.md`, `goose/extra.md`, và `sections/memorix.md`.
- Hỗ trợ merge MCP extensions từ `manifest/mcp.json` qua `goose-yaml`.
- Giữ nguyên config cá nhân (`preserve: true`).

**Ghi chú tinh chỉnh:**
- `templates/goose/config.yaml` hiện để `GOOSE_MODE: "auto"`. Với người dùng ưu tiên an toàn trên repo chưa quen, có thể đổi sang `smart_approve` hoặc chạy `goose session --mode smart_approve`.

## 4. Cấu hình áp dụng & Kết quả kiểm thử

- **Trạng thái cài đặt:** Hiện tại **chưa cài trên máy này** (`--doctor` báo thiếu binary `goose` và config); ghi nhận bên dưới là kết quả lịch sử lúc cài `goose 1.64.0` để tham khảo khi cài lại.
- **Áp dụng:** Bổ sung `GOOSE_CACHE_TTL: "1h"` vào `templates/goose/config.yaml` + `%APPDATA%/Block/goose/config/config.yaml` (giữ nguyên `preserve: true` cho config cá nhân).
- **Kết quả kiểm thử:** `goose --version` → `1.64.0`; xác nhận `GOOSE_CACHE_TTL: "1h"` trong config khớp giá trị hợp lệ `5m`/`1h` của binary; chưa chạy smoke test session.
