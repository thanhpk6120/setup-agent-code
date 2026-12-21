# Tham chiếu Setting/Config nội bộ — OpenAI Codex CLI (`codex-cli 0.172.0`)

- **Nơi lưu:** `~/.codex/config.toml` (global) hoặc `.codex/config.toml` (project-local).
- **Ghi đè nhanh qua CLI:** `codex -c key=value` (dạng dotted path TOML), `--enable <FEATURE>`, `--disable <FEATURE>`.
- **Xem toàn bộ feature flags trực tiếp:** `codex features list`.

---

## 1. Các key cấp cao (Core)

| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `model` | Tên model (vd: `"codex-5"`, `"claude-sonnet-5"`, `"o3"`) | Chọn model chính thực thi phiên. |
| `model_provider` | ID trong `[model_providers.*]` | Chọn backend API đang dùng để gọi model. |
| `model_reasoning_effort` *(mặc định: `"medium"`)* | `"none"` | Tắt suy luận mở rộng (phản hồi nhanh nhất, rẻ nhất). |
| | `"minimal"` / `"low"` | Suy luận rất nhẹ / nhẹ cho tác vụ đơn giản, sửa nhỏ. |
| | `"medium"` | Cân bằng giữa tốc độ, chi phí và độ chính xác (mặc định). |
| | `"high"` / `"xhigh"` / `"max"` | Suy luận sâu / rất sâu / tối đa cho kiến trúc và debug phức tạp. |
| `model_reasoning_summary` | `"none"` | Không xuất tóm tắt suy luận. |
| | `"concise"` / `"detailed"` / `"auto"` | Xuất tóm tắt suy luận ngắn gọn / chi tiết / tự động theo model. |
| `model_verbosity` | `"low"` / `"medium"` / `"high"` | Độ dài và mức độ chi tiết của câu trả lời văn bản. |
| `model_context_window` | Số token | Ghi đè kích thước context window mà Codex nhận diện cho model. |
| `model_auto_compact_token_limit` | Số token | Chạm ngưỡng này thì Codex tự động nén lịch sử hội thoại. |
| `sandbox_mode` | `"read-only"` | Chỉ được đọc repo và chạy lệnh không làm thay đổi file. |
| | `"workspace-write"` | Được ghi/sửa file **trong phạm vi workspace** (mặc định vẫn chặn mạng ngoài). |
| | `"danger-full-access"` | Tắt hoàn toàn sandbox (chỉ nên dùng khi đã có container cô lập hoặc hook guard). |
| `approval_policy` *(mặc định: `"on-request"`)* | `"untrusted"` | Hỏi xác nhận trước mọi lệnh không được đánh dấu tin cậy (an toàn nhất khi mở repo lạ). |
| | `"on-request"` | Dừng hỏi khi agent cần quyền vượt ranh giới sandbox hiện tại. |
| | `"never"` | Không bao giờ dừng hỏi (chỉ nên dùng khi `sandbox_mode` đã giới hạn an toàn hoặc có hook). |
| | `{ sandbox_approval, rules, skill_approval, request_permissions, mcp_elicitations }` | Dạng bảng `granular`: bật/tắt chi tiết từng loại hỏi xác nhận. *(Giá trị `"on-failure"` cũ đã deprecated.)* |
| `base_url` / `api_key` | URL / chuỗi key | *(Chỉ có trong `templates/codex/config.toml`, không thuộc schema chuẩn `0.172.0`.)* Trên chuẩn `0.172.0`, khai báo endpoint ở `[model_providers.<name>].base_url` và tên biến env ở `[model_providers.<name>].env_key`. |
| `notify` | `string[]` | Mảng lệnh shell được gọi tự động mỗi khi agent hoàn tất 1 lượt trả lời. |
| `project_doc_fallback_filenames` | `string[]` (vd `["AGENTS.md"]`) | Các tên file hướng dẫn dự phòng mà Codex tự tìm khi mở repo. |

### Các bảng cấu hình bổ sung thường dùng

| Bảng / Key | Giá trị | Tác dụng |
| --- | --- | --- |
| `[sandbox_workspace_write].writable_roots` | `string[]` | Cho phép ghi thêm vào các thư mục ngoài gốc workspace khi dùng `workspace-write`. |
| `[sandbox_workspace_write].network_access` | `true` / `false` (mặc định `false`) | `true`: cho phép lệnh trong sandbox truy cập mạng (vd `npm install`, `curl`). |
| `[shell_environment_policy].inherit` | `"all"` | Truyền toàn bộ biến môi trường từ shell cha vào lệnh con. |
| | `"core"` | Chỉ truyền các biến môi trường cơ bản của hệ điều hành. |
| | `"none"` | Không kế thừa biến môi trường nào (cô lập tối đa). |
| `[shell_environment_policy].exclude` / `include_only` | `string[]` | Loại trừ hoặc chỉ giữ lại các biến môi trường khớp danh sách. |
| `[profiles.<name>]` | Các key cấu hình | Tạo bộ cấu hình đặt tên, chọn nhanh khi chạy bằng `codex --profile <name>`. |
| `[history].persistence` | `"save-all"` / `"none"` | `"save-all"`: lưu toàn bộ lịch sử lệnh; `"none"`: không lưu lịch sử ra đĩa. |
| `[history].max_bytes` | `number` | Giới hạn dung lượng file lịch sử tối đa. |
| `[mcp_servers.<name>]` | `command`, `args`, `enabled`, `[...env]` | Khai báo tiến trình MCP server, bật/tắt bằng `enabled: true/false`, truyền secret qua bảng `.env`. |

## 2. `[model_providers.<name>]`

| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `name` | `string` | Tên hiển thị của provider. |
| `base_url` | URL | Endpoint API tương thích. |
| `env_key` | Tên biến env | *(Schema chuẩn `0.172.0`)* Tên biến môi trường chứa API key (tránh ghi secret plaintext trong file). |
| `wire_api` | `"responses"` *(mặc định)* | *(Schema chuẩn `0.172.0`)* Giao thức Responses API (`"chat"` đã bị gỡ trên `0.172.0` và gây lỗi `CHAT_WIRE_API_REMOVED_ERROR`). |
| `requires_openai_auth` | `true` / `false` | `true`: yêu cầu phiên đăng nhập OpenAI cho provider này. |
| `supports_websockets` | `true` / `false` | `true`: bật truyền tải WebSockets nếu endpoint hỗ trợ. |
| `http_headers` / `env_http_headers` / `query_params` | `table` | Gắn thêm HTTP header tĩnh, header lấy từ env, hoặc query param vào mọi request. |
| `request_max_retries` / `stream_max_retries` / `stream_idle_timeout_ms` | `number` | Số lần thử lại request/stream lỗi và thời gian chờ tối đa khi stream im lặng (ms). |
| `api_key` / `wire_specification` | `string` | *(Lưu ý: key đang có trong `templates/codex/config.toml`, không thuộc schema chuẩn `0.172.0`.)* |

## 3. `[tui]` — Giao diện terminal

| Key | Giá trị | Giá trị đó là gì & có tác dụng gì |
| --- | --- | --- |
| `notifications` *(mặc định: `true`)* | `true` / `false` / `string[]` | `true`: bật mọi thông báo; `false`: tắt; `string[]`: chỉ gửi các sự kiện nằm trong whitelist. |
| `notification_method` *(mặc định: `"auto"`)* | `"auto"` | Tự chọn giao thức thông báo tốt nhất theo terminal hiện tại. |
| | `"osc9"` / `"osc777"` | Dùng mã điều khiển OSC 9 (iTerm2/WezTerm/ConEmu) hoặc OSC 777 (rxvt/foot/kitty). |
| | `"bel"` | Phát ký tự chuông terminal (`\a`) cơ bản. |
| `notification_condition` *(mặc định: `"unfocused"`)* | `"unfocused"` | Chỉ gửi thông báo khi cửa sổ terminal không đang được focus. |
| | `"always"` | Luôn gửi thông báo kể cả khi bạn đang nhìn thẳng vào cửa sổ terminal. |
| `terminal_title` | `string[]` *(mặc định `["activity", "thread-name", "project-name"]`)* | Thứ tự các thông tin ghép thành tiêu đề cửa sổ terminal. |
| `max_conversation_width` | `20` – `65535` (cột) | Giới hạn độ rộng tối đa khung chat và ô nhập để dễ đọc trên màn hình rộng. |
| `status_line` | `string[]` | Danh sách chip hiển thị ở thanh trạng thái (vd `model-with-reasoning`, `current-dir`, `git-branch`, `context-used`, `five-hour-limit`, `weekly-limit`, `used-tokens`, `fast-mode`). |

## 4. `[hooks.state.<hook-id>]`

| Key | Giá trị | Tác dụng |
| --- | --- | --- |
| `enabled` | `true` / `false` | Bật/tắt hook cụ thể đã được đăng ký trong `hooks.json`. |
| `trusted_hash` | `"sha256:..."` | Mã băm xác nhận nội dung hook chưa bị thay đổi trái phép kể từ lúc bạn duyệt. |

## 5. Nhóm Feature Flags (`[features]`) — từ `codex features list` (`0.172.0`)

> **Lưu ý đối chiếu `templates/codex/config.toml`:** Template hiện đặt `codex_hooks = true` và `js_repl = false`. Trong `codex features list` (`0.172.0`) **không có** flag `codex_hooks` (flag chính thức đang là `hooks` ở nhóm `stable: true`), còn `js_repl` đã chuyển sang trạng thái `removed`.

- **`stable` (mặc định `true`):** `in_app_browser`, `in_app_chat`, `in_app_dictation`, `in_app_local_automation`, `in_app_updates`, `in_app_voice`, `tui_workspace`, `mentions_v2`, `view_image`, `shell_tool`, `shell_snapshot`, `unified_exec`, `unified_exec_tty`, `sleep_tool`, `write_stdin_approval`, `code_mode_host`, `code_mode_host_output_truncation`, `code_mode_interrupt`, `incremental_tools`, `incremental_tools_legacy`, `incremental_tools_legacy_gcp`, `deferred_tool_world_state`, `retain_client_tool_outputs`, `untrusted_as_tool_output`, `prediction_preserve_parent_tools`, `tool_suggest`, `tool_call_mcp_elicitation`, `computer_use`, `browser_use`, `browser_use_external`, `browser_use_full_cdp_access`, `browser_annotation_api`, `image_generation`, `fast_mode`, `ultrafast_mode`, `reasoning_effort_override`, `memories`, `goals`, `hooks`, `guardian_approval`, `guardian_include_additional_context`, `guardian_reuse_parent_compaction`, `api_key_model_discovery`, `api_key_cyber_access_programs`, `auth_elicitation`, `secret_auth_storage`, `cli_daybreak`, `compaction_image_budget`, `unified_image_budget`, `enable_request_compression`, `unbounded_connection_retries`, `system_proxy_fallback`, `daemon_auto_start`, `apps`, `plugins`, `plugin_sharing`, `remote_plugin`, `mcp_lazy_stdio_startup`, `mcp_oauth_refresh_coordination`, `skill_mcp_dependency_install`, `skill_search`, `workspace_dependencies`, `bedrock_setup_wizard`, `content_item_kinds`.
- **`stable` (mặc định `false` — tắt sẵn, có thể bật):** `gateway_setup_wizard` (hướng dẫn setup gateway), `gcp_setup_wizard` (hướng dẫn setup GCP), `multi_agent_v2` (multi-agent thế hệ 2), `recommended_plugins` (gợi ý plugin), `suppress_model_change_announcements` (ẩn thông báo đổi model).
- **`experimental` (mặc định `false`):** `analytics_plan_history`, `login_shell_package_path`, `network_proxy`, `prevent_idle_sleep`, `respect_system_proxy`, `tui_extensions_statusline`.
- **`deprecated`:** `multi_agent` (`true`, thay dần bằng `multi_agent_v2`), `use_legacy_landlock` (`false`), `web_search_cached` (`false`), `web_search_request` (`false`).
- **`under development` (tất cả `false`, trừ `instant_interrupt: true`):** xem trực tiếp danh sách mới nhất bằng `codex features list`.
- **`removed` (đã gỡ toggle):** đặt trong `config.toml` không còn tác dụng; các flag có kèm (`true`) như `collaboration_modes`, `item_ids`, `realtime_conversation`, `resize_all_images`, `sqlite`, `steer`, `terminal_resize_reflow`, `tool_search_always_defer_mcp_tools`, `tui_app_server`, `worktrees` nghĩa là tính năng đã trở thành **mặc định cố định luôn bật**.
