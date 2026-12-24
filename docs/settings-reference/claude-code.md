# Tham chiếu Setting/Config nội bộ — Claude Code (`claude` `2.1.332`)

- **Nơi lưu:** `~/.claude/settings.json` (global), `.claude/settings.json` (shared project), `.claude/settings.local.json` (local project).
- **Schema chuẩn:** `https://json.schemastore.org/claude-code-settings.json`.
- **Cách chỉnh trong agent:** `/config`.

---

## 1. Quyền thực thi & Sandbox (`permissions`, `sandbox`)

| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `permissions.defaultMode` | `"default"` | Chế độ chuẩn: hỏi xác nhận theo các rule trong `allow`/`ask`/`deny`. |
| | `"acceptEdits"` | Tự động duyệt sửa/tạo file trong workspace; vẫn hỏi trước khi chạy lệnh shell chưa được allow. |
| | `"plan"` | Chỉ phân tích, đọc code và lập kế hoạch; không sửa file hay chạy lệnh thay đổi trạng thái. |
| | `"dontAsk"` | Không bao giờ bật prompt hỏi: thao tác nào chưa nằm trong `allow` sẽ tự động bị từ chối. |
| | `"auto"` *(chỉ user settings)* | Tự động duyệt các thao tác an toàn dựa trên bộ phân loại của Claude Code. |
| | `"bypassPermissions"` *(chỉ user settings)* | Bỏ qua toàn bộ prompt hỏi quyền (nguy hiểm nếu không có hook/sandbox bảo vệ). |
| `permissions.allow` / `deny` / `ask` | `Tool(pattern)` | `allow`: cho chạy luôn; `deny`: chặn cứng (luôn thắng `allow`); `ask`: luôn hỏi dù `allow` có khớp. **Lưu ý:** `Read(...)` chỉ chặn tool `Read`/`Grep`/`Glob`, **không** chặn lệnh shell (`cat`, `Get-Content`) khi bật `bypassPermissions`. |
| `permissions.additionalDirectories` | `string[]` | Cấp quyền cho agent truy cập thêm các thư mục nằm ngoài gốc repo hiện tại. |
| `sandbox.enabled` | `true` / `false` | `true`: cô lập lệnh shell trong sandbox OS; `false`: chạy trực tiếp trên host. |
| `sandbox.autoAllowBashIfSandboxed` | `true` / `false` | `true`: tự chạy lệnh Bash không cần hỏi nếu lệnh đã bị nhốt an toàn trong sandbox. |
| `sandbox.allowUnsandboxedCommands` | `true` / `false` | `true`: cho phép agent xin thoát ra ngoài sandbox khi cần; `false`: cấm hoàn toàn fallback ngoài sandbox. |
| `sandbox.excludedCommands` | `string[]` | Danh sách lệnh cụ thể luôn chạy ngoài sandbox (vd công cụ build cần quyền đặc biệt). |
| `sandbox.filesystem` / `sandbox.network` | `object` | Giới hạn chi tiết đường dẫn đọc/ghi và domain/mạng được phép kết nối bên trong sandbox. |
| `sandbox.enableWeakerNestedSandbox` | `true` / `false` | `true`: bật chế độ sandbox nhẹ hơn để chạy được bên trong container Docker bị hạn chế kernel. |

## 2. Hành vi phiên, Lịch sử, Commit & MCP

| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `version` | `1` | Phiên bản schema file `settings.json` hiện tại do template repo ghi ra. |
| `model` | `"sonnet[1m]"`, `"opus"`, ... | Model mặc định khi mở phiên mới (hậu tố `[1m]` mở rộng ngữ cảnh 1M token nếu gateway hỗ trợ). |
| `outputStyle` | Tên style | Điều chỉnh văn phong trình bày phản hồi (súc tích, hướng dẫn chi tiết, v.v.). |
| `alwaysThinkingEnabled` | `true` / `false` | `true`: luôn bật chế độ thinking mở rộng cho mọi lượt; `false`: chỉ bật khi cần. |
| `autoCompactEnabled` *(mặc định: `true`)* | `true` / `false` | `true`: tự động nén hội thoại khi sắp chạm giới hạn context; `false`: tắt tự nén (giữ nguyên toàn bộ lịch sử cho đến khi bạn tự `/compact` hoặc hết context). |
| `promptCacheTtl` *(cần v2.1.242+)* | `"5m"` / `"1h"` | TTL prompt cache cho hội thoại chính (lượt tương tác, `-p`, Agent SDK và helper inline). `"1h"` giữ cache nóng qua khoảng nghỉ dài hơn nhưng phí ghi cache cao hơn (2× so với 1,25× của 5m); `CLAUDE_CODE_PROMPT_CACHE_TTL` ghi đè key này. |
| `subagentPromptCacheTtl` *(cần v2.1.242+)* | `"5m"` / `"1h"` | TTL cho mọi request ngoài hội thoại chính (subagent, workflow, teammate, compaction, tiêu đề phiên). `"1h"` giúp ACP/subagent phiên rảnh vẫn hit cache; `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` ghi đè key này. |
| `idleCompaction` *(cần v2.1.290+, mặc định `true`)* | `true` / `false` | `true`: khi phiên dùng prompt cache TTL 1h, context ≥200k token và rảnh ~1 giờ, Claude Code tự nén hội thoại trước khi cache hết hạn (lần prompt sau dùng summary thay vì nguyên lịch sử). `false`: không tự nén khi idle/resume; `autoCompactEnabled: false` cũng tắt idle compaction. Đổi trực tiếp được trong `/config` (v2.1.302+). |
| `cleanupPeriodDays` *(mặc định: `30`)* | Số ngày nguyên dương | Số ngày giữ transcript/cache phiên trên đĩa trước khi tự xóa (vd `99999` = gần như không bao giờ tự xóa). |
| `attribution` | `false` | Tắt toàn bộ chữ ký `Co-authored-by` và link session khỏi git commit & PR *(cần v2.1.281+)*. |
| | `{ commit: "", pr: "", sessionUrl: false }` | Dạng object chi tiết: đặt chuỗi rỗng `""` để bỏ trailer commit/PR, `sessionUrl: false` để không gắn link phiên web. |
| `apiKeyHelper` | Lệnh shell | Chạy script/lệnh động mỗi khi cần lấy API token (dùng với vault/SSO thay vì lưu key tĩnh). |
| `enableAllProjectMcpServers` *(mặc định: `false`)* | `true` / `false` | `true`: tự động kích hoạt **mọi** MCP server khai báo trong `.mcp.json` của repo không cần duyệt từng server. |
| `enabledMcpjsonServers` / `disabledMcpjsonServers` | `string[]` | Chỉ định rõ danh sách server trong `.mcp.json` được bật hoặc bị chặn. |
| `disableAllHooks` *(mặc định: `false`)* | `true` / `false` | `true`: vô hiệu hóa toàn bộ hook đã cấu hình (tiện khi debug sự cố hook). |
| `enableWorkflows` | `true` / `false` | `true`: bật khả năng chạy workflow nội bộ của Claude Code. |
| `autoUpdatesChannel` | `"latest"` / `"stable"` | `"latest"`: nhận bản mới nhất sớm nhất; `"stable"`: chỉ nhận bản ổn định ít thay đổi. |
| `skipDangerousModePermissionPrompt` *(mặc định: `false`)* | `true` / `false` | `true`: bỏ qua màn hình cảnh báo xác nhận khi khởi chạy ở chế độ bỏ qua quyền nguy hiểm. |

## 3. Giao diện & Hooks

| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `theme` | `"dark"` / `"light"` | Bảng màu nền tối hoặc sáng trên terminal. |
| `prefersReducedMotion` | `true` / `false` | `true`: giảm hiệu ứng động/chuyển cảnh giúp TUI mượt và đỡ mỏi mắt. |
| `statusLine` | `{ type: "command", command, refreshInterval }` | Chạy lệnh ngoài theo chu kỳ `refreshInterval` (giây) để vẽ thanh trạng thái dưới cùng. |
| `hooks` handler `type` | `"command"` | Chạy 1 lệnh shell/script nhận payload JSON sự kiện qua stdin. |
| | `"prompt"` | Gửi 1 prompt đánh giá nhanh tới LLM để quyết định cho phép/chặn sự kiện. |
| | `"agent"` | Gọi subagent kiểm tra chuyên sâu trước khi quyết định kết quả hook. |
| `hooks` handler `timeout` / `async` | `number` (giây) / `boolean` | `timeout`: giới hạn thời gian chạy hook; `async: true`: chạy nền không chặn luồng chính của agent. |

## 4. Biến môi trường nội bộ (`env`)

| Biến `env` | Giá trị | Tác dụng thực tế |
| --- | --- | --- |
| `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` | URL / Token | Chuyển hướng request sang API gateway tùy biến kèm token xác thực. |
| `ANTHROPIC_MODEL` | Tên model | Ghi đè model chính ở cấp biến môi trường. |
| `ANTHROPIC_DEFAULT_{FABLE,OPUS,SONNET,HAIKU}_MODEL` | Tên model | Ánh xạ alias (`fable`, `opus`, `sonnet`, `haiku`) sang ID model thực tế trên gateway. |
| `CLAUDE_CODE_SUBAGENT_MODEL` | Tên model | Chỉ định model dùng riêng cho subagent (vd `sonnet[1m]`). |
| `CLAUDE_CODE_PROMPT_CACHE_TTL` / `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` | `"5m"` / `"1h"` | Ghi đè `promptCacheTtl` / `subagentPromptCacheTtl` (env thắng setting). Qua gateway cần gateway forward `anthropic-beta`/`cache_control` nguyên vẹn; `t-router` đã kiểm chứng nhận `cache_control.ttl: "1h"` (HTTP 200). |
| `MAX_THINKING_TOKENS` | Số (vd `"16000"`) | Giới hạn ngân sách token thinking tối đa cho mỗi lượt suy luận. |
| `CLAUDE_CODE_MAX_OUTPUT_TOKENS` | Số (vd `"32000"`) | Giới hạn số token đầu ra tối đa mỗi phản hồi. |
| `API_TIMEOUT_MS` | Số ms (vd `"3000000"`) | Thời gian chờ tối đa cho 1 request API trước khi báo lỗi timeout. |
| `MCP_TIMEOUT` / `MCP_TOOL_TIMEOUT` | Số ms (vd `"120000"`) | `MCP_TIMEOUT`: timeout kết nối server MCP; `MCP_TOOL_TIMEOUT`: timeout mỗi lần gọi tool MCP. |
| `BASH_MAX_OUTPUT_LENGTH` | Số ký tự (vd `"99999"`) | Tăng/giảm độ dài output shell tối đa đưa vào context (quá nhỏ sẽ mất stacktrace, quá lớn sẽ tốn context). |
| `DISABLE_TELEMETRY` | `"1"` / `"0"` | `"1"`: tắt gửi telemetry sử dụng; `"0"`: giữ mặc định. |
| `CLAUDE_DANGEROUSLY_SKIP_PERMISSIONS` | `"1"` / `"0"` | `"1"`: bỏ qua kiểm tra quyền ở cấp env (tương tự cờ CLI). |
| `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` | `"1"` / `"0"` | `"1"`: tắt gửi header beta thử nghiệm (giúp tránh lỗi 400 khi đi qua proxy/gateway). |
| `CLAUDE_CODE_NO_FLICKER` | `"1"` / `"0"` | `"1"`: bật chế độ vẽ lại màn hình chống nhấp nháy trên terminal. |
| `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN` | `"1"` / `"0"` | `"1"`: không dùng alternate screen, giữ lịch sử cuộn terminal thông thường. |
| `CLAUDE_CODE_USE_POWERSHELL_TOOL` | `"1"` / `"0"` | `"1"`: dùng PowerShell gốc làm shell tool trên Windows (tự bỏ trên macOS/Linux). |
| `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY` | `"1"` / `"0"` | `"1"`: tự hỏi danh sách model từ gateway tương thích để chọn trong picker. |
| `CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT` | `"1"` / `"0"` | `"1"`: không ép chặn kích thước context mặc định với tên model tùy biến từ gateway. |
| `CLAUDE_CODE_DISABLE_TERMINAL_TITLE` | `"1"` / `"0"` | `"1"`: ngăn Claude Code tự đổi tiêu đề cửa sổ terminal. |
