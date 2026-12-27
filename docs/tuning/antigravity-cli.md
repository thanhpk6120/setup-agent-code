# Tinh chỉnh Google Antigravity CLI (`agy`)

## 1. Kiến trúc & vị trí file cấu hình

- **Global config:** `~/.gemini/antigravity-cli/settings.json`
- **Global instructions:** `~/.gemini/AGENTS.md` (repo cấm trùng lặp `GEMINI.md` hoặc `AGENTS.md` ở `~/.gemini/config/` hay `~/.gemini/antigravity-cli/`).
- **MCP config:** `~/.gemini/config/mcp_config.json`
- **Hooks config:** `~/.gemini/config/hooks.json`
- **Agents & Skills:** `~/.gemini/config/agents/advisor-readonly/agent.md`, `~/.gemini/config/skills/`
- **Override tạm theo phiên:** `agy --settings ./session-settings.json` (không ghi đè xuống đĩa).
- **Chỉnh trực tiếp trong phiên:** `/config` hoặc `/settings`.

## 2. Tinh chỉnh tốt nhất theo cộng đồng (2026)

- **Permission (`toolPermission`):** Mặc định là `request-review`. Trong môi trường sandbox/repo tin cậy, cộng đồng khuyến nghị `proceed-in-sandbox` hoặc `accept-edits` (tùy mức độ tự chủ mong muốn).
- **Giảm nhiễu terminal:** Đặt `"verbosity": "low"` để tránh in quá nhiều log tool background, `"showTips": false` để bớt nhiễu màn hình, `"copyOnSelect": true` để thao tác copy nhanh hơn.
- **Tin cậy workspace (`trustedWorkspaces`):** Khai báo sẵn các thư mục dự án chính để không bị hỏi lại trust prompt mỗi lần mở.
- **Quản lý model / orchestrator:** Với chế độ Orchestrator, ghép planner model reasoning tốt hơn và executor model nhanh hơn để cân bằng chất lượng và tốc độ.
- **Tránh lỗi syntax JSON:** `agy` parse `settings.json` lúc cold-start; lỗi dấu phẩy/ngoặc sẽ chặn khởi động CLI.
- **Tách biệt CLI và IDE/Desktop:** Cấu hình UI không tự đồng bộ sang `agy` CLI.

## 3. Đối chiếu với `setup-agent-code` hiện tại

**Điểm mạnh đã có:**
- Quy hoạch chuẩn `AGENTS.md` một nguồn duy nhất, có `forbiddenFiles` chặn trùng lặp `GEMINI.md`.
- Bộ hook đầy đủ: `trash-guard`, `check-in-guard`, `workspace-snapshot`, `memorix-gate`, `review-gate` (kèm `review-gate-readonly` matcher phủ rộng).
- StatusLine HUD tùy biến (`~/.gemini/antigravity-cli/hud/hud.mjs`), ẩn process-tool job của Review Gate để không lặp dòng job cạnh badge RG.
- Trên máy hiện tại đã cấu hình sẵn `model: "Orchestrator (Neon)"`, `orchestrator` (`planner: "Gemini Neon (Low)"`, `executor: "Gemini Helium (Medium)"`), `agentMode: "accept-edits"`, `artifactReviewPolicy: "always-proceed"`, `pickerGrouping: "grouped"`, `trustedWorkspaces` và Orca `title` hook.

**Trước khi tinh chỉnh (đã bổ sung):**
- `templates/antigravity/settings.json` trước đó chưa có `"verbosity": "low"`, `"showTips": false`, `"copyOnSelect": true` (nay đã bổ sung và bảo toàn lựa chọn người dùng khi chạy lại installer).

## 4. Cấu hình áp dụng & Kết quả kiểm thử

- **Trạng thái cài đặt:** Đã cài (`agy 1.6.1`).
- **Áp dụng:** Bổ sung `verbosity: "low"`, `showTips: false`, `copyOnSelect: true` (giữ nguyên toàn bộ `model`, `orchestrator`, `statusLine`, `title`, `trustedWorkspaces`).
- **Kết quả kiểm thử:**
  - `agy --settings '{"verbosity":"low","showTips":false,"copyOnSelect":true}' agents` → Exit code `0`, hiển thị `advisor-readonly` sạch sẽ, không lỗi schema.
  - Đã áp dụng `verbosity: "low"`, `showTips: false`, `copyOnSelect: true` vào `~/.gemini/antigravity-cli/settings.json` (giữ nguyên `model`, `orchestrator`, `statusLine`, `title`, `trustedWorkspaces`).
