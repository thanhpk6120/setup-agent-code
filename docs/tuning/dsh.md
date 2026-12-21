# Tinh chỉnh DeepSeek Harness (`dsh`)

## 1. Kiến trúc & vị trí file cấu hình

`dsh` (`@deepseek-ai/dsh`) quản lý cấu hình theo kiến trúc lớp plugin **Cordis** (thứ tự áp dụng từ dưới lên):
1. Empty root → Profile bundles (`package.json`)
2. Profile patch: `~/.dsh/profiles/web/cordis.patch.yml` (hoặc `%APPDATA%\dsh-desktop\harness\profiles\web\cordis.patch.yml`)
3. Harness home patch: `~/.dsh/cordis.patch.yml`
4. CLI `--patch` overlay tạm thời

- **Instructions:** `~/.dsh/AGENTS.md`
- **Credentials:** `%APPDATA%\dsh-desktop\harness\.credentials.yaml` (fallback `~/.dsh/.credentials.yaml`)
- **MCP config:** Khai báo qua `@deepseek-ai/dsh-mcp-client` trong khối `insert` của `cordis.patch.yml`.

## 2. Tinh chỉnh tốt nhất theo cộng đồng (2026)

- **Hiểu rõ Override vs Merge theo `id`:** Khi patch một row đã có bằng `id`, một số layer thay thế toàn bộ `config` block — cần kiểm tra kết quả sau khi merge thay vì đoán.
- **Tắt plugin thay vì xóa:** Dùng `disabled: true` (hoặc biểu thức `!!js` có điều kiện theo `ctx`) để tắt telemetry/plugin nặng trong môi trường tối giản hoặc headless.
- **Thêm plugin cục bộ qua `insert`:** Luôn dùng đường dẫn tuyệt đối hoặc `file:///` hợp lệ cho local plugin.
- **Luôn kiểm chứng cấu hình sau merge:** Chạy lệnh `dsh --profile web --dump-config` trước khi chạy thật để phát hiện sớm lỗi schema (Schemastery sẽ fail ồn khi sai kiểu).
- **Cô lập thử nghiệm:** Dùng `dsh web --patch ./test.patch.yml` khi thử nghiệm plugin/prompt mới thay vì sửa thẳng profile chính.

## 3. Đối chiếu với `setup-agent-code` hiện tại

**Điểm mạnh đã có:**
- Cấu hình sẵn `permission` presets (`read-only`, `workspace-write`, `danger-full-access`).
- `ui-chat.transcriptView: compact` và `ui-theme.fontSize: 12` giúp màn hình gọn gàng.
- `llm-pi-ai` có `retryPolicy` (`maxRetries: 5`, backoff + jitter) và khai báo đầy đủ `deepseek-flash`, `deepseek-v4-pro` (1M context window).
- Có `llm-retry` plugin và local plugin `safe-fs-replace.js` chống treo app khi gặp file lock trên Windows (`ReplaceFileW`).
- Cấu hình `subagent` (`maxDepth: 6`, `maxActiveSubagents: 32`) và `agent-default-model` (`deepseek-flash`, `reasoningEffort: max`).
- Trên máy hiện tại có 2 file profile tồn tại (`~/.dsh/profiles/web/cordis.patch.yml` và `%APPDATA%\dsh-desktop\harness\profiles\web\cordis.patch.yml`).

**Lưu ý cần theo dõi:**
- Khi dùng `cc-safety-net` plugin, nhớ kiểm tra `cc-safety-net status`.

## 4. Cấu hình áp dụng & Kết quả kiểm thử

- **Trạng thái cài đặt:** Đã cài (`0.3.0-rc.1`).
- **Áp dụng:** Giữ nguyên `templates/dsh/cordis.patch.yml` đang ổn định.
- **Kết quả kiểm thử:**
  - `dsh --version` → `0.3.0-rc.1`.
  - `dsh --profile web --dump-config` → Exit code `0`, merge Cordis thành công không báo lỗi schema.
