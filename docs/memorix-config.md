# Hướng dẫn cấu hình & tối ưu Memorix (`~/.memorix/config.toml`)

Tài liệu này hướng dẫn cấu hình Memorix, xử lý các lỗi thường gặp (`fastembed` GCS `AccessDenied`, phình RAM `serve-http`, lỗi `scope: "project"` hybrid search trả 0 kết quả) và cơ chế **Event-Driven Auto-Recall** để áp dụng nhanh trên máy mới sau khi chạy bộ cài `install.ps1` / `install.sh`.

---

## 1. Vị trí file cấu hình

Tạo hoặc cập nhật file cấu hình toàn cục của Memorix tại:

- **Windows:** `%USERPROFILE%\.memorix\config.toml` (ví dụ `C:\Users\<User>\.memorix\config.toml`)
- **macOS / Linux:** `~/.memorix/config.toml`

> [!CAUTION]
> **Không commit `config.toml` chứa `api_key` thật lên Git.** Luôn giữ file này trong thư mục cá nhân `~/.memorix/`.

---

## 2. Cấu hình khuyến nghị (OpenRouter `:free` + SQLite FTS5/BM25)

```toml
[agent]
provider = "openai"
model = "baidu/ernie-5.5-flash-preview:free"
base_url = "https://openrouter.ai/api/v1"
api_key = "<OPENROUTER_API_KEY>"

[memory.llm]
provider = "openai"
model = "baidu/ernie-5.5-flash-preview:free"
base_url = "https://openrouter.ai/api/v1"
api_key = "<OPENROUTER_API_KEY>"

[embedding]
# Mặc định "off" dùng SQLite FTS5/BM25 bền vững (nhanh <100ms, không tải model, không lỗi bucket GCS).
# Tránh "fastembed" khi bucket qdrant-fastembed trên GCS trả AccessDenied (TAR_BAD_ARCHIVE).
# Có thể đổi sang "api" (kèm base_url/api_key/model) hoặc "transformers" nếu cần semantic vector.
provider = "off"

[git]
auto_hook = true
ingest_on_commit = true
max_diff_size = 500
skip_merge_commits = true
# exclude_patterns = ["*.lock", "dist/**"]

[memory]
inject = "full"
sync_advisory = true
auto_cleanup = true
formation = "active"

[server]
transport = "stdio"
dashboard = true
dashboard_port = 3210
```

### Lựa chọn model `:free` trên OpenRouter
Memorix đặt `DEFAULT_FORMATION_TIMEOUT_MS = 12000` (12 giây) và yêu cầu model trả về JSON sạch ở `message.content`:

| Model `:free` | Ghi chú |
|---|---|
| `baidu/ernie-5.5-flash-preview:free` | **Khuyến nghị**: phản hồi nhanh (~0.9–3.4s), trả JSON ổn định, context 1M |
| `inclusionai/ling-3.2-flash:free` | Dự phòng tốt (~2.5s), trả JSON sạch, context 1M |
| `cohere/north-mini-code:free` | Dự phòng thiên về code (~2.8s), context 256K |

> [!NOTE]
> Tránh dùng các model reasoning-only mà phần suy luận ăn hết `max_tokens` khiến `message.content` bị rỗng.

---

## 3. Cơ chế Event-Driven Auto-Recall (`memorix-gate` + `memorix-recall.mjs`)

Để **không làm chậm các lượt chat bình thường** nhưng **luôn chắc chắn nạp đủ memory khi cần**, các agent có hook (Antigravity CLI, Claude Code, Codex CLI, OpenCode, OMP) dùng chung module `memorix-recall.mjs`:

1. **0ms overhead ở lượt chat bình thường:** Khi session đã có ngữ cảnh và không xảy ra compaction hay câu hỏi thiếu context, hook trả `{}` ngay mà không mở DB hay gọi MCP.
2. **Chỉ tự động nạp ở đúng 3 thời điểm quan trọng:**
   - **Đầu session mới (`session-start`):** Tự nạp top ký ức khớp từ khóa prompt + ký ức gần nhất của dự án (bỏ qua lời chào ngắn kiểu `hi`/`ok` để vẫn nạp ở lượt hỏi thật kế tiếp).
   - **Ngay sau compaction (`post-compact`):** Tự phát hiện bước `CHECKPOINT` (Antigravity), `compact_boundary` / `SessionStart[compact]` (Claude Code), `compacted` (Codex), `session.compacted` (OpenCode), `session_compact` (OMP) và bơm lại bộ nhớ ngay lập tức.
   - **Khi phát hiện thiếu context / hỏi quá khứ (`context-gap`):** Tự kích hoạt khi người dùng nhắc `compact xong`, `quên`, `thiếu context`, `lần trước`, `tiếp tục task`, `vì sao trước đây`...
3. **Siêu nhanh & Fail-open tuyệt đối (~50–100ms):**
   - Đọc trực tiếp `~/.memorix/data/memorix.db` ở chế độ **`readOnly: true` (`PRAGMA busy_timeout = 300`)** bằng `node:sqlite` built-in -> không chờ `serve-http`, không đụng lock ghi, không bị cắt sạch bởi giới hạn 180 token của `memorix_project_context`.
   - Nếu DB chưa có hoặc đang bận >300ms -> tự fallback về lời nhắc gọi MCP `memorix_search({ query, quality: "fast" })`, không bao giờ chặn hay làm treo phiên chat.
   - Luôn tắt hoàn toàn cho `REVIEW_GATE_READONLY=1` (`advisor-readonly`), và có thể tắt thủ công bằng `MEMORIX_AUTO_RECALL=0` hoặc `MEMORIX_GATE_ENABLED=0`.

---

## 4. Lưu ý vận hành `memorix-mcp-wrapper`, `serve-http` & tránh phình RAM/DB

1. **Wrapper mặc định & `MEMORIX_ORAMA_HYDRATION_THRESHOLD=1`:**
   - `ensure-serve-http.mjs` và `memorix-mcp-wrapper.mjs` mặc định truyền `MEMORIX_ORAMA_HYDRATION_THRESHOLD=1` cho tiến trình Memorix.
   - Điều này giúp `serve-http` luôn đi thẳng **SQLite FTS5 persistent** cho cả `scope: "project"` lẫn `scope: "global"`, vừa **vá lỗi lệch ngưỡng `10,000`** (khi tổng DB >10k observations nhưng project hiện tại <10k làm `memorix_search` trả 0 kết quả), vừa **giảm RAM của `serve-http` từ >3 GB xuống ~200 MB**.
2. **Nạp lại cấu hình khi đang chạy `serve-http`:** Nếu sửa `~/.memorix/config.toml`, hãy khởi động lại tiến trình `memorix serve-http` để nạp config mới.
3. **Vì sao tắt `fastembed` mặc định:** Gói `fastembed` tải `fast-bge-small-en-v1.5.tar.gz` từ GCS bucket `qdrant-fastembed` vốn đang trả `AccessDenied` (file XML 399 bytes -> lỗi `TAR_BAD_ARCHIVE`), làm tràn hàng trăm job `vector-backfill` và tạo thư mục rác `./local_cache`. Nếu vẫn muốn cài `fastembed`, chạy `node scripts/setup-memorix.mjs --with-fastembed`.
4. **Tắt LLM Formation nếu muốn chạy 100% offline/nhanh hơn:** Đổi `formation = "passive"` hoặc xóa `[agent]` / `[memory.llm]`.

---

## 5. Cách áp dụng & kiểm tra trên máy mới (1 lệnh)

Chạy script tự động trong repo để cài đặt đầy đủ (`memorix` với `--allow-scripts=better-sqlite3`, `memorix-mcp-wrapper.mjs`, `~/.memorix/config.toml`, `ensure-serve-http.mjs`, `prune-snapshots.mjs` và auto-start):

```powershell
# Chạy setup đầy đủ (thay <OPENROUTER_API_KEY> bằng key của bạn)
node scripts/setup-memorix.mjs --api-key "<OPENROUTER_API_KEY>"

# Hoặc qua npm script (có thể truyền -- --dry-run để xem trước):
npm run setup:memorix -- --api-key "<OPENROUTER_API_KEY>"
```

Sau đó gắn MCP, `memorix-gate` và `memorix-recall.mjs` cho tất cả coding agent:

```powershell
# Windows:
.\install.ps1 -EnableMemorix

# macOS / Linux:
./install.sh --memorix
```

Kiểm tra trạng thái:

```powershell
memorix status
memorix doctor
```

---

## 6. Tự động khởi động khi mở máy & dọn DB định kỳ

- **Auto-start `serve-http` (tự tạo bởi `scripts/setup-memorix.mjs`):**
  - **Windows:** `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\memorix-serve-http.vbs` gọi ẩn `~/.memorix/ensure-serve-http.mjs` (check port `3211`, idempotent, set `MEMORIX_ORAMA_HYDRATION_THRESHOLD=1`).
  - **macOS:** `~/Library/LaunchAgents/com.memorix.serve-http.plist`.
  - **Linux:** `~/.config/autostart/memorix-serve-http.desktop`.
- **Dọn snapshot, codegraph rác & job kẹt (giữ nguyên 100% observations):**
  Chạy `node ~/.memorix/prune-snapshots.mjs` (hỗ trợ `--dry-run` và biến `MEMORIX_KEEP_SNAPSHOTS=5`). Script:
  - Giữ lại 5 snapshot mới nhất mỗi `projectId` trong `code_state_snapshots`.
  - Dọn các bản ghi `code_files`/`code_symbols`/`code_edges` trỏ tới đường dẫn tạm `.tmp-engine` hoặc `snapshotId` mồ côi.
  - Dọn các `maintenance_jobs` bị `failed`/`running` kẹt, job `completed` cũ >7 ngày, và `vector-backfill` tồn đọng khi `embedding.provider = "off"`.
  - Chạy `VACUUM` + `PRAGMA wal_checkpoint(TRUNCATE)`, **không bao giờ chạm tới `observations`, `knowledge_claims` hay `evidence_cards`**.
