# Tham chiếu Setting/Config nội bộ — Goose (Block / AAIF)

- **Nơi lưu:**
  - Windows: `%APPDATA%\Block\goose\config\config.yaml`
  - macOS/Linux: `~/.config/goose/config.yaml`
- **File đi kèm trong cùng thư mục:** `secrets.yaml` (lưu API key khi không dùng OS keyring), `permission.yaml` (quy tắc tĩnh do người dùng khai báo), và `permissions/tool_permissions.json` (quyết định quyền runtime do Goose tự quản lý).
- **Cách chỉnh tương tác:** `goose configure`.
- **Thứ tự ưu tiên:** Biến môi trường `GOOSE_*` ghi đè `config.yaml` trong phiên chạy đó.

---

## 1. Provider, Model & Tham số sinh văn bản

| Key / Biến | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `active_provider` / `GOOSE_PROVIDER` | `"anthropic"`, `"openai"`, `"openrouter"`, `"ollama"`, ... | Chọn dịch vụ LLM sẽ xử lý các yêu cầu (`GOOSE_PROVIDER` qua env ghi đè `active_provider`). |
| `providers.<name>.enabled` | `true` / `false` | `true`: cho phép sử dụng provider này; `false`: ẩn/tắt khỏi danh sách chạy. |
| `providers.<name>.configured` | `true` / `false` | Cờ nội bộ đánh dấu provider đã nhập xong thông tin xác thực/model. |
| `providers.<name>.model` / `GOOSE_MODEL` | Tên model | Chỉ định phiên bản model cụ thể gửi tới provider. |
| `GOOSE_TEMPERATURE` | `0.0` – `1.0` | `0.0`: trả lời nhất quán, bám sát thực tế (tốt cho code); tiến về `1.0`: sáng tạo/ngẫu nhiên hơn. |
| `GOOSE_MAX_TOKENS` | Số nguyên dương | Giới hạn độ dài đầu ra tối đa mỗi lượt (vd `4096`, `8192`). |
| `GOOSE_CACHE_TTL` *(mặc định: `"5m"`, chỉ Anthropic)* | `"5m"` | Giữ prompt cache trên server Anthropic trong 5 phút (phí ghi cache 1,25× input). |
| | `"1h"` | Giữ prompt cache trong 1 giờ (phù hợp phiên làm việc ngắt quãng dài; phí ghi cache 2× input). Template/live config đặt `"1h"`. |

## 2. Chế độ tự chủ, Nén ngữ cảnh & Giới hạn vòng lặp

| Key / Biến | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `GOOSE_MODE` *(mặc định: `"auto"`)* | `"auto"` | Tự động chạy **mọi** tool và lệnh shell không hỏi xác nhận (nhanh nhất, rủi ro cao nếu prompt mơ hồ). |
| | `"smart_approve"` | Tự động chạy các thao tác đọc/an toàn, nhưng dừng hỏi trước thao tác nhạy cảm/ghi/phá hủy. |
| | `"approve"` | Luôn dừng hỏi xác nhận người dùng trước **mọi** lần gọi tool. |
| `GOOSE_MAX_TURNS` *(mặc định: `1000`)* | Số nguyên dương | Số lượt gọi tool liên tiếp tối đa cho 1 yêu cầu (chống agent chạy lặp vô tận). |
| `GOOSE_AUTO_COMPACT_THRESHOLD` *(mặc định: `0.8`)* | `0.0` – `1.0` | Tỷ lệ đầy context window kích hoạt tự động nén (`0.8` = 80%). **Đặt `0.0` sẽ tắt hoàn toàn tự động nén.** |
| `GOOSE_AUTO_COMPACT_TOKEN_LIMIT` *(mặc định: `225000`)* | Số token | Ngưỡng token trần kết hợp: Goose dùng `min(GOOSE_AUTO_COMPACT_THRESHOLD × context window, GOOSE_AUTO_COMPACT_TOKEN_LIMIT)` khi `threshold > 0.0` *(nếu `threshold = 0.0` thì auto-compaction vẫn tắt)*. |
| `GOOSE_INPUT_LIMIT` | Số nguyên dương (token) | Giới hạn số token đầu vào — dùng riêng để ghi đè **`num_ctx`** trên provider **Ollama**. |
| `GOOSE_TOOLSHIM` *(mặc định: `false`)* | `true` / `false` | `true`: bật lớp chuyển đổi (toolshim) giúp model không hỗ trợ native tool calling vẫn gọi được tool. |
| `GOOSE_TOOLSHIM_OLLAMA_MODEL` | Tên model Ollama | Chỉ định model phụ (Ollama) chuyên làm nhiệm vụ chuyển đổi lời gọi tool cho toolshim. |

## 3. Ghi đè kết nối provider, Bảo mật & CLI

*(Các biến `GOOSE_PROVIDER__*` và `GOOSE_DISABLE_KEYRING` dùng qua env; các key còn lại đặt được cả trong `config.yaml` lẫn env.)*

| Key / Biến | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `GOOSE_PROVIDER__TYPE` | ID driver | Ép dùng một driver provider nội bộ cụ thể thay vì suy ra từ tên `GOOSE_PROVIDER`. |
| `GOOSE_PROVIDER__HOST` | URL | Đổi endpoint API sang proxy doanh nghiệp hoặc server local (Ollama/LM Studio). |
| `GOOSE_PROVIDER__API_KEY` | Chuỗi key | Cấp trực tiếp API key qua env (ghi đè keyring/`secrets.yaml`). |
| `GOOSE_DISABLE_KEYRING` *(mặc định: **unset**)* | Presence flag (vd `1`) | **Cảnh báo bảo mật:** chỉ cần biến này tồn tại (kể cả `=false` hay `=0`), Goose sẽ **tắt OS keyring** và lưu khóa plaintext vào `secrets.yaml`. Muốn giữ keyring phải **unset** biến. |
| `GOOSE_TELEMETRY_ENABLED` *(mặc định: `false`)* | `true` / `false` | `false`: không gửi telemetry (mặc định opt-in); `true`: đồng ý gửi dữ liệu ẩn danh. |
| `GOOSE_ALLOWLIST` | URL/nguồn | Giới hạn danh sách nguồn/extension được phép cài (chặn extension lạ ngoài allowlist). |
| `GOOSE_RECIPE_GITHUB_REPO` | `owner/repo` | Repo GitHub mặc định để tìm và tải các recipe tái sử dụng. |
| `SECURITY_PROMPT_ENABLED` *(mặc định: `false`)* | `true` / `false` | `true`: bật bộ kiểm tra phát hiện prompt injection trong dữ liệu tool/tài liệu. |
| `SECURITY_PROMPT_THRESHOLD` *(mặc định: `0.8`)* | `0.01` – `1.0` | Điểm tin cậy tối thiểu để cảnh báo/chặn prompt injection (càng thấp càng nhạy). |
| `GOOSE_CLI_THEME` *(mặc định: `"ansi"`)* | `"light"` / `"dark"` / `"ansi"` | `"light"`/`"dark"`: bảng màu sáng/tối cố định; `"ansi"`: theo màu sẵn có của terminal. |
| `GOOSE_CLI_SHOW_COST` *(mặc định: `false`)* | `true` / `false` | `true`: hiển thị ước tính chi phí token trực tiếp trên Goose CLI. |
| `GOOSE_CLI_MIN_PRIORITY` *(mặc định: `0.0`)* | `0.0` – `1.0` | Lọc output tool: chỉ hiện nội dung có độ ưu tiên `>=` ngưỡng (tăng lên để giảm log rườm rà). |

## 4. `permission.yaml` — Chính sách quyền theo từng tool

| Trường | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `always_allow` | `string[]` | Các tool luôn được chạy tự động không bao giờ hỏi xác nhận. |
| `ask_before` | `string[]` | Các tool luôn buộc phải hỏi bạn trước khi thực thi. |
| `never_allow` | `string[]` | Các tool bị khóa hoàn toàn, agent không được phép gọi. |

## 5. `extensions.<id>` — Cấu hình Extensions / MCP

| Trường | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `enabled` | `true` / `false` | `true`: nạp và cho agent dùng extension này; `false`: giữ cấu hình nhưng tạm tắt. |
| `name` / `display_name` | `string` | Tên định danh kỹ thuật và tên dễ đọc hiển thị trong giao diện Goose. |
| `type` | `"builtin"` | Extension tích hợp sẵn trong binary Goose (vd: `developer`, `memory`). |
| | `"stdio"` | Khởi chạy tiến trình con local giao tiếp qua stdin/stdout (dùng kèm `cmd`, `args`, `envs`). |
| | `"streamable_http"` | Kết nối MCP server từ xa qua HTTP streaming (dùng kèm `uri`, `headers`). *(Không dùng `"sse"` đã ngừng hỗ trợ.)* |
| | `"platform"` | Extension cấp nền tảng nội bộ của Goose. |
| `cmd` / `args` | `string` / `string[]` | Lệnh thực thi và mảng tham số cho extension `stdio`. |
| `envs` / `env_keys` | `object` / `string[]` | `envs`: biến môi trường truyền thẳng; `env_keys`: tên khóa đọc từ keyring/`secrets.yaml`. |
| `timeout` *(repo mặc định: `300`)* | `number` (giây) | Thời gian chờ tối đa khi khởi chạy hoặc gọi tool của extension. |
| `uri` / `headers` | `string` / `object` | Địa chỉ endpoint và HTTP header (vd Authorization) cho `streamable_http`. |
| `bundled` | `true` / `false` | Đánh dấu extension đi kèm sẵn với bộ cài Goose. |
| `available_tools` | `string[]` | Giới hạn chỉ lộ ra đúng các tool trong danh sách này (ẩn các tool còn lại để thu hẹp quyền). |
