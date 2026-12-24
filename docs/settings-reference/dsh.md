# Tham chiếu Setting/Config nội bộ — DeepSeek Harness (`dsh 0.3.0-rc.1`)

DSH hoạt động theo kiến trúc **Cordis**: mọi thành phần bên trong agent đều là một plugin entry có `id`, `name`, `disabled` (tùy chọn, hỗ trợ biểu thức `!!js`), và `config`.

## 0. Nơi lưu, Thứ tự lớp & Cú pháp Patch

Thứ tự áp dụng từ dưới lên:
1. Empty root → Profile bundles (`package.json`)
2. Profile patch: `~/.dsh/profiles/web/cordis.patch.yml` (hoặc `%APPDATA%\dsh-desktop\harness\profiles\web\cordis.patch.yml`)
3. Harness home patch: `~/.dsh/cordis.patch.yml`
4. CLI `--patch <file>` overlay tạm thời

- Credentials lưu riêng tại `%APPDATA%\dsh-desktop\harness\.credentials.yaml` (fallback `~/.dsh/.credentials.yaml`).
- **Ghi đè theo `id`:** **Cảnh báo:** khi override `config` theo `id`, Cordis **thay thế nguyên khối `config`** (không deep-merge từng key con) — cần khai báo lại đủ trường cần giữ. File patch rỗng hoặc chỉ chứa comment sẽ lỗi boot (muốn vô hiệu hóa layer hãy ghi `[]`).
- **Chèn mới bằng `insert`:** thêm plugin entry mới (MCP client, local plugin).
- **Lệnh kiểm chứng:** `dsh --profile web --dump-config` | `dsh --profile web --dump-config-schema` | `dsh --profile web --dump-default-config`.

---

## 1. Quyền & Preset (`id: permission`)

| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `config.defaultPreset` | Tên preset trong `config.presets` | Chọn preset quyền mặc định (áp dụng cả `sandbox` lẫn `approval` của preset đó). **Cảnh báo:** khi override phải khai báo kèm đủ `config.presets` (Cordis thay nguyên khối `config`), và không dùng 2 tên reserved `"custom"` / `"auto"`. |
| `config.presets.<name>.sandbox` | `"read-only"` | Chỉ đọc repo, chặn ghi/sửa file. |
| | `"workspace-write"` | Cho phép ghi/sửa trong phạm vi thư mục workspace. |
| | `"danger-full-access"` | Tắt giới hạn sandbox, truy cập toàn hệ thống. |
| `config.presets.<name>.approval` | `"ask"` | Dừng hỏi xác nhận người dùng trước khi thực thi thao tác. |
| | `"never"` | Không hỏi xác nhận (tự động thực thi theo `sandbox`). |

## 2. Model, Provider & Retry

### `id: agent-default-model` (`@deepseek-ai/dsh-agent-default-model`)
| Key | Giá trị | Tác dụng |
| --- | --- | --- |
| `provider` | `string` (vd `"deepseek"`) | Provider mặc định khi mở phiên mới. |
| `model` | `string` (vd `"deepseek-flash"`) | ID model mặc định. |
| `reasoningEffort` | Chuỗi tự do | Adapter của provider tự diễn giải mức suy luận (vd `"max"`); để trống = dùng mặc định của provider. |

### `id: llm-pi-ai` (`@deepseek-ai/dsh-llm-pi-ai`)
| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `providers.<id>.baseURL` | URL | Endpoint API/gateway của provider. |
| `providers.<id>.apiKeyEnv` | Tên biến env | Tên biến môi trường chứa API key (vd `DEEPSEEK_API_KEY`). |
| `providers.<id>.cacheRetention` | `"short"` / `"long"` / `"none"` | Thiên hướng giữ prompt cache của pi-ai cho mọi model trên route. `"long"` gửi `prompt_cache_retention` (`24h` cho OpenAI-completions, `ttl:"1h"` cho Anthropic-messages nếu `compat.supportsLongCacheRetention`) và bật `prompt_cache_key` (session affinity); `"none"` tắt cache/session key. Mặc định `auto`/unset. |
| `providers.<id>.compat.promptCacheKeyMode` | `"auto"` / `"enabled"` / `"disabled"` | `enabled`: luôn gửi `prompt_cache_key` khi cache bật; `auto` chỉ gửi với `api.openai.com` hoặc khi `cacheRetention: long` + `supportsLongCacheRetention`. `supportsLongCacheRetention: false` để chặn field `prompt_cache_retention` với gateway không hỗ trợ. |
| `providers.<id>.retryPolicy.mode` | `"normal"` | Chỉ retry các lỗi tạm thời hợp lệ (rate limit, lỗi mạng/5xx) trong giới hạn `maxRetries`. |
| | `"always"` | **Unbounded retry:** bỏ qua cả `retryableCodes` **lẫn giới hạn `maxRetries`** (thử lại vô hạn cho tới khi thành công hoặc bạn hủy — cẩn thận vòng lặp vô tận khi sai key/hết quota). |
| `retryPolicy.maxRetries` | `number` (vd `5`) | Số lần thử lại tối đa trước khi báo lỗi. |
| `retryPolicy.backoff.initialDelayMs` / `maxDelayMs` | `number` (ms) | Độ trễ retry lần đầu và trần độ trễ tối đa (exponential backoff). |
| `retryPolicy.backoff.jitterRatio` | `0.0` – `1.0` (vd `0.2`) | Tỷ lệ cộng/trừ ngẫu nhiên vào độ trễ để tránh các request đồng loạt đụng lại server. |
| `providers.<id>.models[].input` | `["text"]` hoặc `["text", "image"]` | Khai báo model chỉ nhận text hay nhận thêm ảnh. |
| `contextWindow` / `maxTokens` | `number` (token) | Kích thước ngữ cảnh tối đa và số token output tối đa mỗi lượt. |

### `id: llm-retry` (`@deepseek-ai/dsh-llm-retry`)
**Không nhận bất kỳ key `config` nào** (`Config = z.object({})` trên `0.3.0-rc.1`). Truyền key vào `config` (như `retryPolicy`) sẽ gây lỗi khởi động; chỉ bật/tắt bằng `disabled: true|false`.

## 3. MCP Client (`@deepseek-ai/dsh-mcp-client`)

Khai báo trong khối `insert` với `id: mcp-<serverName>`:

| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `config.serverName` | `string` | Tên định danh duy nhất của MCP server trong agent. |
| `config.transport` | `"stdio"` | Khởi chạy tiến trình con local giao tiếp qua stdin/stdout (`command`, `args`, `env`). |
| | `"streamable-http"` | Kết nối MCP server từ xa qua HTTP streaming (`url`, `headers`). |
| `config.toolCallTimeoutMs` / `startupTimeoutMs` | `number` (ms) | Timeout cho mỗi lần gọi tool và timeout lúc khởi động kết nối MCP. |
| `config.toolLoading` | `"eager"` | Nạp sẵn toàn bộ schema tool ngay khi kết nối (gọi nhanh, tốn context hơn). |
| | `"on-demand"` | Chỉ nạp schema tool khi cần dùng (tiết kiệm context khi có nhiều MCP server). |

## 4. Agent Preset & Subagent

| Plugin `id` / Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `agent-preset-registry.selectedDefault` | `"standard"` / `"ptc"` / `"chat"` / `"minimal"` / `"cordis"` | **Ưu tiên cao hơn `default`** (`selectedDefault ?? default`): preset do UI/người dùng chọn. Nếu template đặt cả 2, chỉ sửa `default` sẽ không có tác dụng. |
| `agent-preset-registry.default` | `"standard"` / `"ptc"` / `"chat"` / `"minimal"` / `"cordis"` | Preset dự phòng khi chưa có `selectedDefault`. Ý nghĩa 5 preset trên `web`: `standard` (vòng gọi tool chuẩn), `ptc` (programmatic tool calling), `chat` (hội thoại thuần gọn nhẹ), `minimal` (bộ công cụ tối giản), `cordis` (chuyên thao tác/cấu hình plugin Cordis). |
| `subagent.maxDepth` | `number` (vd `6`) | Độ sâu tối đa khi subagent gọi lồng subagent con (chống đệ quy vô hạn). |
| `subagent.maxActiveSubagents` | `number` (vd `32`) | Số lượng subagent được phép chạy đồng thời tối đa. |
| `subagent-model-selection-settings.enabled` | `true` / `false` | `true`: cho phép chọn model riêng cho subagent từ danh sách `allowedModels[]`. |

## 5. Context, Compaction, Token & Bảo vệ vòng lặp

| Plugin `id` | Key & Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `spill-policy` | `maxInlineTokens` (`12500`) | Output tool `<=` ngưỡng này giữ inline; vượt quá sẽ ghi ra file tạm (`spill-local`) để tránh phình context. |
| `tool-result-pruner` | `thresholdChars` (`8192`), `headChars` (`4096`), `tailChars` (`1024`) | *(Bật ở `dsh-base`; ở `web` tắt tại top-level để mount trong từng preset.)* Khi output vượt `thresholdChars`, chỉ giữ phần đầu và phần đuôi, cắt giữa. |
| `compaction-basic` | Xem bảng con ngay dưới | *(Bật ở `dsh-base`; ở `web` tắt tại top-level để mount trong từng preset.)* Tự nén lịch sử hội thoại bằng LLM tóm tắt khi gần đầy context. |
| `image-offload` | `disabled: false` | Tự đẩy ảnh cũ ra khỏi context khi hội thoại kéo dài để tiết kiệm token. |
| `repeat-tool-reminder` | `thresholds` (`[3, 5, 8]`), `exclude`, `restartCountAfter`, `argumentsPreviewChars` (`500`) | Nhắc agent khi gọi lặp cùng 1 tool đủ 3/5/8 lần liên tiếp; `exclude` được miễn, `restartCountAfter` reset bộ đếm, `argumentsPreviewChars` giới hạn số ký tự xem trước tham số tool trong lời nhắc. |
| `session-title` | `fallbackMaxWords` (`5`), `fallbackMaxBytes` (`40`), `maxTitleBytes` (`80`) | `fallbackMaxWords`/`fallbackMaxBytes`: giới hạn số từ và byte khi tự cắt prompt đầu làm tiêu đề dự phòng; `maxTitleBytes`: trần byte tổng cho tiêu đề cuối cùng (kể cả khi sinh bằng LLM). |
| `timeout-policy` / `session-checkpoint-policy` | Không nhận `config` key | Chỉ bật/tắt bằng `disabled: true\|false`. Timeout thực tế đặt ở từng plugin: `bash-sandbox.config.timeoutMs`, `pwsh-sandbox.config.timeoutMs` (Windows), `mcp-<serverName>.config.toolCallTimeoutMs` (riêng `tool-web.config.searchTimeoutMs` trên `web` đặt trong `config.plugins` của từng preset). |

### Các tham số con của `compaction-basic`

| Key | Mặc định | Tác dụng |
| --- | --- | --- |
| `auto` | `true` | Tự động kích hoạt nén khi chạm ngưỡng token. |
| `thresholdRatio` | `0.8` | Tỷ lệ đầy context window bắt đầu nén (`0.8` = 80%). |
| `headroomTokens` | `65536` | Phần token chừa trống cho phản hồi và bản tóm tắt. |
| `retainRatio` | `0.16` (`< thresholdRatio`) | Tỷ lệ lịch sử gần nhất được giữ nguyên văn. *(Loại trừ lẫn nhau với `retainTokens` — không đặt cả 2.)* |
| `retainTokens` | — | Số token lịch sử gần nhất cố định được giữ nguyên văn. *(Loại trừ lẫn nhau với `retainRatio`.)* |
| `summarizationProvider` / `summarizationModel` | `""` / `""` | Để rỗng cả 2 để tái dùng model hiện tại và tận dụng KV cache. *(Bắt buộc đặt theo cặp — cùng rỗng hoặc cùng khác rỗng.)* |
| `maxTokens` | `= headroomTokens` | Giới hạn số token tối đa của bản tóm tắt. |
| `compactionRetries` | `1` | Số lần thử lại khi bước tóm tắt compaction bị lỗi. |
| `maxOverflowRetries` | `1` | Số lần thử lại sau khi gặp lỗi tràn context (overflow). |
| `modelPolicies[]` | `[]` | Ghi đè chính sách compaction riêng theo từng model. |

## 6. Giao diện (`ui-chat`, `ui-theme`)

| Plugin `id` / Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `ui-chat.transcriptView` | `"compact"` | Hiển thị luồng chat gọn gàng nhất (gộp chi tiết tool). |
| | `"standard"` | Hiển thị cân bằng giữa nội dung chính và thông tin tool. |
| | `"detailed"` | Hiển thị thêm thông tin tham số/kết quả tool. |
| | `"verbose"` | Hiển thị tối đa chi tiết toàn bộ luồng thực thi. |
| `ui-chat.collapseTiming` *(mặc định: `"completion"`)* | `"completion"` / `"next-input"` | **Thời điểm tự thu gọn chi tiết của turn đã xong:** `"completion"` thu gọn ngay khi xong turn; `"next-input"` chỉ thu gọn khi bạn gửi lượt nhập tiếp theo. |
| `ui-chat.foldedReplies` *(mặc định: `"all"`)* | `"all"` / `"final"` | **Phản hồi nào của Assistant vẫn hiện khi turn bị thu gọn:** `"all"` giữ hiện mọi phản hồi; `"final"` chỉ giữ câu trả lời cuối cùng. |
| `ui-chat.performanceUsage` *(mặc định: `"detailed"`)* | `"detailed"` / `"compact"` | Mức độ chi tiết của thống kê hiệu năng/token hiển thị trong giao diện chat. |
| `ui-chat.linkOpening` *(mặc định: `"sidebar"`)* | `"sidebar"` / `"new-tab"` | Mở link tài liệu/file ngay trong thanh bên (`sidebar`) hay mở sang tab mới (`new-tab`). |
| `ui-theme.preference` | `"light"` / `"dark"` / `"system"` | Chọn nền sáng, nền tối, hoặc tự động theo giao diện hệ điều hành. |
| `ui-theme.fontSize` | `10`–`22` (mặc định `14`, template đặt `12`) | Cỡ chữ nội dung chat chính (pixel). |
| `ui-theme.codeFontSize` / `terminalFontSize` | `10`–`16` (mặc định `11`) / `10`–`20` (mặc định `13`) | Cỡ chữ riêng cho code block và khung terminal (pixel), kèm `*FontFamily`. |

## 7. Các nhóm plugin hệ thống

- **Host-plane (bật/tắt trực tiếp ở top-level bằng `disabled: true|false`):** `sandbox`, `sandbox-policy`, `bash-sandbox` (tắt trên Windows), `pwsh-sandbox` (chỉ bật trên Windows), `fs-observation-policy`, `skill`, `upstream-skills`, `goal`, `goal-round-driver`, `agent-team`, `tool-agent-team`, `subagent-spawn-in-process`, `subagent-fork-in-process`, `web`, `web-search-deepseek`, `web-deepseek-api`, `web-fetch-http`, `plugin-manager`, `hmr`, `config-editor`, `settings`, `otel`, `session-telemetry-otel`, `session-persistence-jsonl`, `session-query-sqlite`.
- **Thuộc preset trên profile `web` (bị đặt `disabled: true` ở top-level; chỉnh trong `config.plugins` của `preset-standard`, `preset-ptc`, ...):** `tool-bash`, `tool-pwsh`, `tool-jobs`, `tool-fs`, `tool-fs-search`, `agent-instructions`, `skill-filesystem`, `tool-skill`, `command-goal`, `tool-goal`, `plan-mode`, `tool-todo`, `workflow-ptc`, `tool-workflow`, `tool-web`, `compaction-basic`, `tool-result-pruner`.
