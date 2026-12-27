# Tinh chỉnh OpenCode (`opencode`)

## 1. Kiến trúc & vị trí file cấu hình

- **Global config:** `~/.config/opencode/opencode.json` (hoặc `opencode.jsonc`)
- **Project-level config:** `.opencode/opencode.json` (override rule, plugin, model riêng cho dự án)
- **Instructions:** `~/.config/opencode/AGENTS.md`
- **Plugins / Hooks:** `~/.config/opencode/plugins/*.js` (server plugins) và plugin directory `~/.config/opencode/plugins/<name>/` — `tui.tsx` cho TUI plugin (vd `plugins/hud-activity/tui.tsx` + `live-core.mjs` hiển thị RG live trên `session.composer.top`)
- **Agents & Skills:** `~/.config/opencode/agents/advisor-readonly.md`, `~/.config/opencode/skills/`
- **MCP config:** Khai báo trong mục `mcp` của `opencode.json`.

## 2. Tinh chỉnh tốt nhất theo cộng đồng (2026)

- **Nguyên tắc "đừng cấu hình thừa sớm":** Cộng đồng `r/opencodeCLI` khuyên giữ config tối giản, chỉ thêm plugin/skill/subagent khi thật sự cần để tránh phình system prompt và tốn context token.
- **Bật quản lý compaction rõ ràng:** Đặt `"compaction": { "auto": true }` để OpenCode tự nén ngữ cảnh khi làm việc trên repo lớn. (Nếu dùng proxy quản lý ngữ cảnh bên ngoài mới tắt `auto: false` để tránh 2 bộ compaction xung đột).
- **Bảo vệ lệnh nguy hiểm (`permissions`):** Đặt default `"ask"` và liệt kê `deny` cho các lệnh phá hủy (`rm -rf /`, `git reset --hard`, v.v.).
- **Khai báo `tool_call: true` cho model local:** Khi dùng Ollama/LM Studio, bắt buộc khai báo `"tool_call": true` (và `"reasoning": true` nếu có) để model gọi tool đọc/sửa file ổn định.
- **Tận dụng chính OpenCode để sửa config:** Mở OpenCode trong `~/.config/opencode` khi cần cập nhật `opencode.json` phức tạp để tránh lỗi JSON schema.

## 3. Đối chiếu với `setup-agent-code` hiện tại

**Điểm mạnh đã có:**
- Khai báo đầy đủ `providers.custom` (`@opencode/ai/providers/openai-compatible`) với giới hạn `context`/`output` chính xác cho các model (`claude-sonnet-5`, `claude-opus-5`, `claude-fable-5`, `claude-haiku-4-5`, `deepseek-v4-pro`, `deepseek-flash`).
- Rule `permissions` chặn lệnh xóa cứng (`rm *`, `rmdir *`, `del *`, `Remove-Item *`, `unlink *`, `shred *`...).
- Bộ plugin/hook đầy đủ: `no-hard-delete.js`, `check-in-guard.js`, `review-gate.js`, `workspace-snapshot.js`, `memorix-gate.js`, và TUI plugin `hud-activity/tui.tsx` (+ `live-core.mjs`) hiển thị trạng thái Review Gate live với timer từng giây.
- Lưu ý trong `manifest/agents.json`: có `stripKeys: ["plugin", "permission"]` khi sync.

**Trước khi tinh chỉnh (đã bổ sung):**
- `templates/opencode/opencode.json` trước đó chưa khai báo `"compaction": { "auto": true }` (nay đã bổ sung).

## 4. Cấu hình áp dụng & Kết quả kiểm thử

- **Trạng thái cài đặt:** Đã cài (`opencode v2.6.6`).
- **Áp dụng:** Bổ sung `"compaction": { "auto": true }` và `"warming": { "interval": "4 minutes", "duration": "1 hour" }` vào `templates/opencode/opencode.json` + `~/.config/opencode/opencode.json`.
- **Kết quả kiểm thử:** `opencode models` → exit `0`; `opencode reload` → `Configuration reloaded`; `opencode debug config` → `warming.interval = 240000 millis`, `warming.duration = 3600000 millis`; `node scripts/validate.mjs` và test template OpenCode đều pass.
