# Tham chiếu Setting/Config nội bộ — OpenCode (V2)

- **Nơi lưu:**
  - `~/.config/opencode/opencode.json` (global) hoặc `./opencode.jsonc` / `./.opencode/opencode.json` (project-local; schema: `https://opencode.ai/config.json`): cấu hình core/server.
  - `~/.config/opencode/cli.json` (schema: `https://opencode.ai/v2/cli.json`): cấu hình TUI/client cục bộ (chỉ global; bản V1 `tui.json` được tự migrate).

---

## 1. Các key cấp cao trong `opencode.json`

| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `$schema` | URL schema | Giúp editor autocomplete và kiểm tra lỗi cú pháp JSON/JSONC. |
| `model` | `<provider>/<model-id>` (hoặc kèm `#variant`) | Chọn model mặc định cho phiên mới. |
| `instructions` | `string[]` | Danh sách file Markdown hướng dẫn được nạp kèm mọi phiên. |
| `share` | `"manual"` | Chỉ chia sẻ phiên ra link ngoài khi bạn chủ động yêu cầu. |
| | `"auto"` | Tự động tạo link chia sẻ cho các phiên mới. |
| | `"disabled"` | Tắt hoàn toàn tính năng chia sẻ phiên (khuyên dùng trong doanh nghiệp). |
| `update` *(mặc định: `"notify"`, chỉ global)* | `"disable"` | Không kiểm tra và không cập nhật phiên bản mới. |
| | `"notify"` | Kiểm tra và chỉ hiển thị thông báo khi có bản mới. |
| | `"auto"` | Tự động tải và cập nhật phiên bản mới. |
| `plugins` | `array` | Danh sách plugin (tên package / đường dẫn / file URL / `{ package, options }`) được nạp vào OpenCode. |
| `policies` | `array` | Mảng rule `{ action, resource, effect }` (`effect`: `"allow"` \| `"deny"`) cấp tổ chức (vd `action`: `"provider.use"`, `"tool.use"`, `"mcp.use"`, `"skill.use"`, `"plugin.use"`). |
| `formatter` | `true` / `false` / `object` | *(Mặc định tắt khi bỏ trống.)* `true`: bật toàn bộ built-in formatter khả dụng (reset cấu hình kế thừa về built-in); `false`: tắt và ghi đè tầng thấp hơn; `{}`: giữ nguyên cấu hình kế thừa; `object` chi tiết: bật/ghi đè từng formatter hoặc khai báo custom formatter. |
| `lsp` | `false` / `object` | *(Trên OpenCode V2 chỉ giữ để tương thích ngược — **no-op**, không khởi chạy Language Server và không trả diagnostics; hãy chạy lint/typecheck của dự án.)* |
| `watcher.ignore` | `string[]` | Các glob pattern thư mục/file bỏ qua khi theo dõi thay đổi (giảm tải CPU/RAM). |
| `snapshots` | `true` / `false` | `true`: tự lưu snapshot hoàn tác sau mỗi bước sửa đổi. |
| `websearch` | `false` / `object` | `false`: gỡ hoàn toàn tool tìm kiếm web khỏi request gửi model; `object`: cấu hình provider và tham số tìm kiếm web. |
| `warming` *(mặc định: `false`)* | `true` / `{ prompt, interval, duration }` | Bật keep-alive ping cho phiên top-level đang rảnh: `"auto"` ping ở 90% `cache.ttl` của model (hoặc 4 phút khi không khai báo ttl), kéo dài `duration` (mặc định `"30 minutes"`) tính từ request thật cuối; ping làm miss cache → dừng warming phiên đó. Với gateway có TTL cố định (vd cache 5m), đặt `interval` tường minh (`"4 minutes"`) để không phụ thuộc metadata `cache.ttl` của model catalog. |

## 2. `compaction` — Nén ngữ cảnh tự động

| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `compaction.auto` *(mặc định: `true`)* | `true` / `false` | `true`: tự nén lịch sử hội thoại khi sắp đầy context window; `false`: tắt tự nén (không xóa checkpoint đã lưu). |
| `compaction.keep.tokens` *(mặc định: `15000`)* | `number` | Số token gần nhất được giữ **nguyên văn** bên cạnh bản tóm tắt (giúp agent không mất chi tiết vừa làm). |
| `compaction.buffer` *(mặc định: `"15%"`, tối thiểu `16k` token)* | `"1%"`–`"99%"` | Khoảng đệm phần trăm chừa trống trước giới hạn context để kích hoạt nén sớm hơn (an toàn xuyên suốt nhiều model có context khác nhau). |
| | Số nguyên token | Khoảng đệm token cố định (tự bỏ qua nếu `>=` context window của model). |

## 3. `permissions` — Luật quyền theo thứ tự (last-match wins)

`permissions` là mảng có thứ tự; nếu nhiều rule cùng khớp, **rule cuối cùng sẽ thắng**:

| Trường | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `action` | `"shell"`, `"read"`, `"edit"`, `"subagent"`, ... | Loại hành động công cụ bị kiểm soát. |
| `resource` | Glob/pattern (vd `"*"`, `"git status *"`, `"*.env"`) | Đối tượng lệnh hoặc đường dẫn áp dụng luật. |
| `effect` | `"allow"` | Cho phép thực thi ngay không hỏi. |
| | `"deny"` | Chặn cứng không cho agent thực thi. |
| | `"ask"` | Dừng hiển thị prompt xin phép người dùng. |

## 4. `providers` — Cấu hình provider & model (V2)

| Trường | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `providers.<id>.name` | `string` | Tên hiển thị của provider. |
| `providers.<id>.env` | `string[]` | Tên biến môi trường chứa API key. |
| `providers.<id>.package` | `string` | Adapter SDK V2 (vd `@opencode/ai/providers/openai-compatible`). |
| `providers.<id>.settings.baseURL` / `apiKey` | URL / string | Endpoint API (Ollama/LM Studio/gateway) và khóa xác thực. |
| `providers.<id>.settings.cache.ttl` / `.warming` | Duration (`5m`/`1h`…) / `boolean` \| `{ interval, duration }` | `ttl`: TTL cache provider gửi/khai báo cho model (model-level `settings.cache` ghi đè provider). `warming`: bật/tắt hoặc tùy chỉnh warming riêng cho provider/model; object con kế thừa phần thiếu từ `warming` top-level. |
| `providers.<id>.models.<mid>.settings.cache` | `{ ttl?, warming? }` | Override `cache.ttl` / `cache.warming` theo từng model (ưu tiên cao nhất). **Lưu ý:** chỉ đặt `ttl` khi provider thật sự nhận TTL đó; với provider `openai-compatible` sau gateway, để trống để warming chạy interval mặc định 4 phút khớp cache 5m phía gateway. |
| `providers.<id>.settings.compaction` / `models.<mid>.settings.compaction` | `{ type: "native" \| "summary" }` | `native`: dùng cơ chế nén gốc của provider; `summary`: dùng cơ chế tóm tắt nội bộ của OpenCode. |
| `providers.<id>.models.<mid>.limit.context` / `output` | `number` | Giới hạn token đầu vào (context window) và tối đa đầu ra mỗi lượt. |
| `providers.<id>.models.<mid>.capabilities` | `{ tools, input, output }` | Khai báo model có gọi được tool (`tools: true`) và nhận/xuất định dạng nào (`text`/`image`). |

> **Migrate V1 → V2:** `npm` → `package`, `options.baseURL` → `settings.baseURL`, `models.<id>.tool_call`/`reasoning` → `capabilities`, `autoupdate` → `update`, `plugin` → `plugins`, `permission` → `permissions`, `provider` → `providers`, `small_model` → `agents.title.model`.

## 5. `agents` — Khai báo agent/subagent nội bộ

| Trường | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `agents.<name>.mode` | `"primary"` | Chỉ dùng làm agent chính trao đổi trực tiếp với người dùng. |
| | `"subagent"` | Chỉ dùng khi được agent chính gọi ủy quyền công việc con. |
| | `"all"` | Dùng được cả vai trò agent chính lẫn subagent. |
| `agents.<name>.disabled` | `true` / `false` | `true`: tạm ẩn/tắt agent mà không xóa cấu hình. |
| `agents.<name>.steps` | Số nguyên dương | Giới hạn số bước thực thi tối đa của agent (tránh chạy lặp). |
| `agents.<name>.model` | `<provider>/<model>` (hoặc `#variant`) | Model riêng dành cho agent này. |
| `agents.<name>.system` | `string` | System prompt định nghĩa vai trò riêng. |
| `agents.<name>.permissions` | `array` | **Nối thêm vào sau** `permissions` global; nhờ quy tắc *last-match wins*, luật đặt ở đây ưu tiên hơn luật global khớp trước đó. |

## 6. `mcp` — Cấu hình MCP Server

- **Schema V2 (`mcp.servers.<name>`):**
  - `disabled` (`true`/`false`): **ngược nghĩa với `enabled`** (`true` = tắt server, `false` = bật).
  - `type`: `"local"` (chạy tiến trình con với `command`, `cwd`, `environment`) hoặc `"remote"` (kết nối URL từ xa với `url`, `headers`, `oauth`).
  - `timeout`: `{ startup, catalog, execution }` (ms — `startup`: timeout khởi tạo kết nối transport, mặc định `30000`; `catalog`: timeout lấy danh sách tool; `execution`: timeout gọi tool).
  - `codemode`: `true` *(mặc định)* thực thi tool MCP qua Code Mode; `false` lộ trực tiếp từng tool vào danh sách tool native của provider.
  - `protocol`: `"auto"` *(mặc định từ `v2.5.1+`)* thăm dò `server/discover` bản `2026-07-28` rồi fallback về `legacy` nếu server chưa hỗ trợ; `"legacy"` *(mặc định ở bản V2 cũ hơn)* bỏ thăm dò, dùng thẳng `initialize` cổ điển đến `2025-11-25` (tránh overhead với server local cũ); `"2026-07-28"` bắt buộc chuẩn mới, báo lỗi nếu server cũ.
- **Tương thích repo hiện tại (Cảnh báo):** `core/lib/verify.mjs` sẽ báo **`FAIL`** khi chạy `--doctor` nếu MCP nằm trong `mcp.servers.<id>` (coi là legacy), và installer sẽ tự migrate sang shape phẳng `mcp.<id>` (`type: "local"`, `command`, `enabled`, `environment`). Nếu dùng `setup-agent-code` quản lý OpenCode, hãy giữ cấu trúc `mcp.<id>`.

## 7. TUI (`~/.config/opencode/cli.json`)

| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `theme.name` | `string` | Tên bảng màu TUI. |
| `theme.mode` | `"system"` / `"dark"` / `"light"` | Theo giao diện hệ điều hành / cố định tối / cố định sáng. |
| `animations` | `true` / `false` | `true`: bật hiệu ứng chuyển động; `false`: tắt cho nhẹ và đỡ giật. |
| `cursor.style` | `"block"` / `"line"` / `"underline"` / `"default"` | Khối chữ nhật / vạch đứng / gạch chân / giữ nguyên con trỏ terminal. |
| `cursor.blinking` | `true` / `false` | Bật/tắt nhấp nháy con trỏ *(bị bỏ qua khi `cursor.style: "default"`)*. |
| `mouse` | `true` / `false` | `true`: hỗ trợ cuộn và click bằng chuột trong TUI. |
| `scroll.speed` / `scroll.acceleration` | `number` / `boolean` | Tốc độ cuộn mỗi nấc và tăng tốc khi cuộn nhanh liên tục. |
| `prompt.editor` | `true` / `false` | `true`: tự đính kèm file hoặc vùng văn bản đang chọn trong editor làm ngữ cảnh cho prompt. |
| `prompt.paste` | `"compact"` | Thu gọn nội dung dán lớn thành 1 chip ngắn gọn trong ô nhập. |
| | `"full"` | Hiển thị nguyên văn toàn bộ nội dung vừa dán vào ô nhập. |
| `prompt.image_preview` / `prompt.hints` | `true` / `false` | Hiện/ẩn bản xem trước ảnh và dòng gợi ý phím tắt trong ô nhập. |
| `diffs.source` | `"branch"` | So sánh diff toàn bộ thay đổi của nhánh hiện tại so với nhánh gốc. |
| | `"committed"` | Chỉ hiển thị diff các thay đổi đã commit. |
| | `"working"` | Chỉ hiển thị diff chưa commit trong working tree. |
| | `"turn"` | Chỉ hiển thị diff phát sinh trong lượt trả lời gần nhất. |
| `keybinds.*` / `leader.timeout` | `object` / `number` (ms) | Gán lại tổ hợp phím tắt và thời gian chờ phím kế tiếp sau phím `leader`. |
