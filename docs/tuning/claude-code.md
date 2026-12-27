# Tinh chỉnh Claude Code (`claude`)

## 1. Kiến trúc & vị trí file cấu hình

- **User Global:** `~/.claude/settings.json`
- **Project Shared:** `.claude/settings.json` (nên commit vào Git cho team)
- **Project Local:** `.claude/settings.local.json` (git-ignored, dùng cho override cá nhân)
- **Instructions:** `~/.claude/CLAUDE.md` (repo cấm tạo `~/.claude/AGENTS.md` để tránh trùng lặp).
- **MCP config:** `~/.claude.json` (`mcpServers`).
- **Agents & Skills:** `~/.claude/agents/advisor-readonly.md`, `~/.claude/skills/`.

## 2. Tinh chỉnh tốt nhất theo cộng đồng (2026)

- **Tách vai trò `settings.json` vs `CLAUDE.md`:**
  - `settings.json` xử lý ranh giới cứng do ứng dụng ép: `permissions.allow`, `permissions.deny`, `env`, `hooks`.
  - `CLAUDE.md` giữ cực gọn (< 8.000 ký tự, khoảng 1 trang) để tránh "context rot" khi các chỉ dẫn giữa file bị bỏ qua. Quy trình chi tiết đẩy sang `skills/` hoặc `.claude/rules/`.
- **Bảo vệ file nhạy cảm bằng `permissions.deny`:** Dùng pattern thu hẹp để chặn tool `Read`/`Grep`/`Glob` truy cập trực tiếp file credential mà không làm hỏng skill hoặc file mẫu (`.env.example`): `Read(**/.env)`, `Read(**/.env.local)`, `Read(**/.env.*.local)`, `Read(**/*.pem)`, `Read(**/id_rsa)`, `Read(**/id_ed25519)`, `Read(**/secrets.json)`, `Read(**/secrets/**)`. *(Lưu ý: `Read(...)` không chặn lệnh shell như `cat`/`Get-Content` khi bật `bypassPermissions` hoặc `CLAUDE_DANGEROUSLY_SKIP_PERMISSIONS=1`; nếu cần chặn cả shell phải dùng thêm `PreToolUse` hook.)*
- **Commit Git sạch (`attribution`):** Đặt `"attribution": { "commit": "", "pr": "" }` để ngừng tự chèn trailer chữ ký AI vào commit/PR.
- **Tối ưu terminal & output:**
  - `"prefersReducedMotion": true` giảm giật/nhấp nháy UI.
  - `"env": { "BASH_MAX_OUTPUT_LENGTH": "99999" }` tránh cắt cụt log build/test dài.
- **Hooks & quy tắc sửa sai:** Dùng `PostToolUse` hook để auto-format/lint nếu cần; áp dụng "quy tắc 2 lần sửa" (nếu model lặp lỗi 2 lần, reset phiên thay vì kéo dài context bị nhiễu).

## 3. Đối chiếu với `setup-agent-code` hiện tại

**Điểm mạnh đã có:**
- Tích hợp gateway linh hoạt (`ANTHROPIC_BASE_URL`, `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY`, `API_TIMEOUT_MS: "3000000"`).
- `CLAUDE_CODE_NO_FLICKER: "1"`, `CLAUDE_CODE_USE_POWERSHELL_TOOL: "1"` (tự strip trên Unix). Installer không ghi đè `autoCompactEnabled` nữa: template không đặt key này và `preserveDefaultKeys` giữ giá trị live (Claude mặc định `true`; muốn tắt tự nén thì tự đặt `autoCompactEnabled: false` trong `~/.claude/settings.json`).
- Bộ hook đầy đủ: `pre-tool.mjs` (trash guard), `check-in-guard.mjs`, `workspace-snapshot.mjs`, `memorix-gate.mjs` (kể cả `PreCompact`/`PostCompact`), `review-gate.mjs`, và HUD status line.
- HUD `req` đo **thời gian xử lý request hiện tại**: reset khi có prompt mới, cộng liên tục gồm cả thời gian chờ tool/script/Review Gate, dừng khi `end_turn`/`turn_duration`/interrupt (interrupt không bị entry muộn làm chạy tiếp); job process-tool của Review Gate được ẩn khỏi dòng job-monitor để không lặp badge RG.
- Phân tách rõ model mặc định (`sonnet[1m]`) và subagent model (`CLAUDE_CODE_SUBAGENT_MODEL: "sonnet[1m]"`).

**Trước khi tinh chỉnh (đã bổ sung):**
- `permissions.deny` trước đó rỗng (`[]`), thiếu deny rule thu hẹp cho file credential (`.env`, `.env.local`, `.env.*.local`, `*.pem`, `id_rsa`, `id_ed25519`, `secrets.json`, `secrets/**`). *(Lưu ý: rule này chỉ chặn `Read`/`Grep`/`Glob`, không chặn lệnh shell.)*
- Đã bổ sung `"attribution": { "commit": "", "pr": "" }`.
- Đã bổ sung `"prefersReducedMotion": true`.
- Đã bổ sung `"BASH_MAX_OUTPUT_LENGTH": "99999"` trong `env`.

## 4. Cấu hình áp dụng & Kết quả kiểm thử

- **Trạng thái cài đặt:** Đã cài (`2.1.332 (Claude Code)`).
- **Áp dụng:** Thêm `attribution`, `prefersReducedMotion`, `env.BASH_MAX_OUTPUT_LENGTH`, và `permissions.deny` cho file secret vào `templates/claude/settings.json` và `~/.claude/settings.json` (giữ nguyên toàn bộ `env` gateway/token, `hooks`, `statusLine`, `defaultMode: "bypassPermissions"`).
- **Kết quả kiểm thử:**
  - `claude --version` → `2.1.332 (Claude Code)` (exit code `0`).
  - Parse JSON `~/.claude/settings.json` sau khi cập nhật → `CLAUDE_JSON_OK` (hợp lệ hoàn toàn, giữ nguyên `env` gateway/token, `hooks`, `statusLine`, `defaultMode: "bypassPermissions"`).
