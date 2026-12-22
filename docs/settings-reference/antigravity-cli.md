# Tham chiếu Setting/Config nội bộ — Antigravity CLI (`agy` `1.6.1`)

- **Nơi lưu:** `~/.gemini/antigravity-cli/settings.json` (lưu kiểu *sparse*: chỉ ghi key khác mặc định). File phím tắt riêng: `keybindings.json` (cùng thư mục).
  - **Cảnh báo strict-schema (`agy 1.6.1`):** CLI kiểm tra chặt `settings.json` khi khởi động và báo `Settings Error: invalid settings` nếu chứa key lạ/cũ hoặc đặt nhầm key thuộc file khác (`mcpServers` phải ở `~/.gemini/config/mcp_config.json`, `hooks` ở `~/.gemini/config/hooks.json`; không đặt `env`, `sandbox`, `telemetry`; riêng `customModelsConfig` hợp lệ khi `customModels` dạng object/map như `agy-byom >= v1.5.13`, chỉ lỗi với schema mảng cũ của `agy-byom < v1.5.13`).
- **Cách chỉnh trong agent:** `/config` hoặc `/settings` (kèm `/effort` chỉnh reasoning effort, `/permissions` chỉnh allow/deny/ask).
- **Ghi đè tạm theo phiên (không lưu đĩa):** `agy --settings <json-or-path>`.

---

## 1. Quyền thực thi & Chế độ làm việc

| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `agentMode` *(xoay nhanh bằng `Shift+Tab`)* | `""` / `"default"` | **Chế độ mặc định:** dừng hiển thị diff để bạn duyệt trước khi tạo/sửa file, và tuân thủ chặt `toolPermission` cho lệnh shell. |
| | `"auto"` | **Chế độ tự động:** tự duyệt sửa file trong workspace và các thao tác an toàn/có thể hoàn tác; chạy lệnh trong sandbox và chỉ hỏi khi lệnh cần vượt ranh giới. |
| | `"accept-edits"` | **Tự duyệt sửa file:** tạo/sửa file trong workspace không hỏi, nhưng **vẫn dừng hỏi** trước khi chạy lệnh shell. |
| | `"plan"` | **Chế độ lập kế hoạch:** tự động gắn `/plan` để agent phân tích kiến trúc và đưa kế hoạch trước khi chỉnh sửa code. |
| `toolPermission` *(mặc định: `"request-review"`)* | `"request-review"` | Hỏi xác nhận tương tác trước khi ghi file, chạy lệnh shell hoặc gọi công cụ web. |
| | `"proceed-in-sandbox"` | Tự động chạy các lệnh shell nằm trong sandbox; chỉ dừng hỏi khi lệnh/file cần vượt ra ngoài sandbox. |
| | `"strict"` | Hỏi xác nhận trước **mọi** thao tác không phải chỉ đọc (an toàn tối đa). |
| `artifactReviewPolicy` | `"always-proceed"` *(hoặc chế độ hỏi duyệt mặc định trong `/config`)* | `"always-proceed"`: không dừng chờ bạn bấm duyệt khi agent tạo artifact (plan, báo cáo, tài liệu), tiếp tục thực thi ngay. |
| `trustedWorkspaces` | `string[]` | Mảng đường dẫn thư mục dự án đã tin cậy; giúp bỏ qua cảnh báo xác nhận tin cậy mỗi lần mở `agy` trong thư mục đó. |
| `permissions.allow` / `deny` / `ask` | `read_file(...)` | Cho phép / chặn / hỏi khi agent đọc file theo pattern target. |
| | `write_file(...)` | Cho phép / chặn / hỏi khi agent tạo hoặc sửa file. |
| | `command(...)` | Cho phép / chặn / hỏi khi agent chạy lệnh shell *(lưu ý: trong `settings.json` dùng `command(...)`, không dùng `run_command(...)`)*. |
| | `unsandboxed(...)` | Cho phép / chặn / hỏi các lệnh cần thoát ra ngoài sandbox. |
| | `mcp(...)` | Cho phép / chặn / hỏi lời gọi công cụ từ MCP server. |
| | `execute_url(...)` / `read_url(...)` | Cho phép / chặn / hỏi thao tác thực thi hoặc đọc nội dung URL bên ngoài. |

> **Quy tắc ưu tiên:** `deny` luôn thắng `allow`. Quyền được lưu ở 3 scope: user, workspace, và local.

## 2. Model & Orchestrator

| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `model` | Chuỗi tên model (từ `agy models`) | Chọn model hoặc orchestrator mặc định khi mở phiên mới (vd: `"Orchestrator (Neon)"`). |
| `modelProvider` | `"gemini"` (hoặc provider hỗ trợ) | Chỉ định backend API dùng kèm `GEMINI_API_KEY` / `GOOGLE_GEMINI_BASE_URL` trong shell. |
| `orchestrator.planner` | Tên model planner | Model dùng riêng cho pha lập kế hoạch và review tiến độ trong chế độ Orchestrator. |
| `orchestrator.executor` | Tên model executor | Model dùng riêng cho pha thực thi code/lệnh theo kế hoạch (thường chọn model nhanh hơn để tiết kiệm thời gian). |

## 3. Hiển thị & TUI

| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `colorScheme` | `"dark"` / `"light"` | Bảng màu nền tối hoặc sáng cho TUI. |
| `altScreenMode` *(mặc định: `"default"`)* | `"default"` | Khung hội thoại in trực tiếp vào terminal (inline); các menu/view toàn màn hình mới dùng alternate screen buffer. |
| | `"always"` | Chạy toàn bộ giao diện `agy` trong alternate screen buffer như một app TUI độc lập. |
| | `"never"` | Ép **mọi** view và log hiển thị inline trong lịch sử cuộn (scrollback) của terminal. |
| `verbosity` *(mặc định: `"medium"`)* | `"high"` | In đầy đủ từng lời gọi tool, lệnh thô và dòng suy nghĩ nội bộ của agent. |
| | `"medium"` | Gom nhóm các tool call/suy nghĩ thành tóm tắt ngắn, vẫn hiện rõ lệnh shell quan trọng và câu trả lời cuối. |
| | `"low"` | Chỉ hiện phản hồi văn bản chính; thu gọn toàn bộ hoạt động tool trung gian thành 1 dòng tóm tắt gọn (giảm nhiễu tối đa). |
| `copyOnSelect` | `true` / `false` | `true`: tự động chép vào clipboard ngay khi bôi đen văn bản trong TUI. |
| `showTips` | `true` / `false` | `true`: hiện các dòng mẹo dùng phím tắt/lệnh; `false`: ẩn cho gọn màn hình. |
| `hideActiveItems` | `true` / `false` | `true`: ẩn danh sách các mục/tác vụ đang chạy trên khu vực phụ của TUI. |
| `notifications` *(mặc định: `false`)* | `true` / `false` | `true`: gửi thông báo hệ thống khi tác vụ hoàn tất hoặc cần bạn duyệt. |
| `pickerGrouping` | `"grouped"` *(hoặc phẳng mặc định)* | `"grouped"`: gom nhóm danh sách model theo dòng/họ trong giao diện chọn model (dễ tìm hơn danh sách phẳng). |
| `enableTelemetry` *(mặc định: `true`)* | `true` / `false` | `true`: gửi dữ liệu telemetry sử dụng; `false`: tắt gửi. |
| `statusLine.enabled` | `true` / `false` | Bật hoặc tắt hiển thị thanh trạng thái tùy chỉnh dưới cùng. |
| `statusLine.type` | `"default"` / `"command"` | `"default"`: thanh trạng thái có sẵn; `"command"`: chạy script ngoài (`statusLine.command`) nhận JSON trạng thái qua stdin. |
| `statusLine.command` | Chuỗi lệnh shell | Lệnh sinh nội dung cho thanh trạng thái khi `type: "command"`. |
| `statusLine.padding` *(mặc định: `0`)* | `number` | Số khoảng đệm trên thanh trạng thái. |
| `statusLine.stack_with_default` | `true` / `false` | `true`: hiển thị chồng thanh trạng thái tùy chỉnh cùng thanh mặc định. |
| `title` | `{ type, command }` *(hoặc `/title on\|off`)* | `type`: chế độ tiêu đề (vd `"command"` chạy lệnh ngoài); `command`: script cập nhật tiêu đề cửa sổ terminal theo trạng thái phiên. |

## 4. Cờ CLI ghi đè theo phiên

| Flag | Giá trị | Tác dụng khi chạy |
| --- | --- | --- |
| `--effort` | `none` | Tắt thinking/reasoning để phản hồi nhanh nhất. |
| | `low` / `medium` | Mức suy luận nhẹ / cân bằng cho việc đọc/sửa code hằng ngày. |
| | `high` / `xhigh` / `max` | Mức suy luận sâu / rất sâu / tối đa cho kiến trúc và bug khó (chậm hơn, tốn token hơn). |
| `--mode` | `accept-edits` / `auto` / `plan` | Ghi đè `agentMode` chỉ cho phiên hiện tại. |
| `--sandbox` | (flag) | Ép bật sandbox hạn chế lệnh terminal trong phiên. |
| `--dangerously-skip-permissions` | (flag) | Tự duyệt mọi quyền tool không hỏi (chỉ dùng trong môi trường cô lập/tin cậy). |
| `--output-format` | `text` / `json` / `stream-json` | `text`: văn bản thường; `json`: 1 object JSON cuối; `stream-json`: NDJSON theo từng sự kiện (phục vụ automation/hook). |
| `--input-format` | `text` / `stream-json` | `text`: 1 prompt thường; `stream-json`: đọc nhiều lượt NDJSON qua stdin. |
| `--print-timeout` | `0s` hoặc duration | `0s` = chờ tới khi hoàn tất; vd `120s` = giới hạn tối đa 2 phút cho lệnh `--print`. |
| `--no-server` / `--server` | (flag) | `--no-server`: chạy language server nhúng riêng; `--server`: bắt buộc gắn vào shared server đang chạy. |
| `--remote-agent` / `--remote-control` | (flag) | Chạy agent trên môi trường remote hoặc mở kết nối điều khiển phiên từ web/mobile. |
| `--disable-slash-commands` | (flag) | Không mở rộng `/command` và skill khi chạy `--print`. |
