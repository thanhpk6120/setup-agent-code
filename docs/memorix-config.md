# Hướng dẫn cấu hình & tối ưu Memorix (`~/.memorix/config.toml`)

Tài liệu này hướng dẫn cấu hình Memorix với **`fastembed@^3.0.0` + Hybrid Search bền vững** (LanceDB vector 384d + SQLite FTS5 RRF), xử lý triệt để các lỗi thường gặp (`fastembed@2.1.0` GCS `AccessDenied`, `memorix@1.10.5` khóa `embeddingEnabled=false` khi `serve-http` khởi động, phình RAM `serve-http`, lỗi `scope: "project"` trả 0 kết quả) và cơ chế **Event-Driven Auto-Recall** để áp dụng nhanh trên máy mới sau khi chạy bộ cài `install.ps1` / `install.sh`.

---

## 1. Vị trí file cấu hình

Tạo hoặc cập nhật file cấu hình toàn cục của Memorix tại:

- **Windows:** `%USERPROFILE%\.memorix\config.toml` (ví dụ `C:\Users\<User>\.memorix\config.toml`)
- **macOS / Linux:** `~/.memorix/config.toml`

> [!CAUTION]
> **Không commit `config.toml` chứa `api_key` thật lên Git.** Luôn giữ file này trong thư mục cá nhân `~/.memorix/`.

---

## 2. Cấu hình khuyến nghị (OpenRouter `:free` + `fastembed@^3.0.0` Hybrid)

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
# Mặc định "fastembed" dùng fastembed@^3.0.0 (tải Qdrant/bge-small-en-v1.5-onnx-Q 384d từ HuggingFace Hub,
# cache tập trung tại ~/.memorix/models) kết hợp MEMORIX_ORAMA_HYDRATION_THRESHOLD=1 cho hybrid search
# bền vững (LanceDB vector + SQLite FTS5 RRF, ~200-300ms).
# Tùy chọn thay thế: "off" (thuần SQLite FTS5/BM25), "api" (base_url/api_key/model), hoặc "transformers".
provider = "fastembed"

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

Để **không làm chậm các lượt chat bình thường** nhưng **luôn chắc chắn nạp đủ memory khi cần**, các agent có hook (Antigravity CLI, Claude Code, Codex CLI, OpenCode, OMP, DSH) dùng chung module `memorix-recall.mjs`:

1. **Lượt chat bình thường:** không còn 0ms tuyệt đối như bản cũ — hook ghi state phiên (`sess-<hash>.json` + `.md`, lock `wx`) và có thể chạy background recall read-only ≤700 ký tự (không lưu `servedObsIds` khi block không được inject), rồi trả `{}` nếu không có compaction/context-gap. Cờ tắt: `MEMORIX_AUTO_RECALL=0`, `MEMORIX_GATE_ENABLED=0`; ledger tắt bằng `MEMORIX_LEDGER_ENABLED=0`.
2. **Chỉ tự động nạp ở đúng 3 thời điểm quan trọng:**
   - **Đầu session mới (`session-start`):** Tự nạp top ký ức khớp từ khóa prompt + ký ức gần nhất của dự án (bỏ qua lời chào ngắn kiểu `hi`/`ok` để vẫn nạp ở lượt hỏi thật kế tiếp).
   - **Ngay sau compaction (`post-compact`):** Tự phát hiện bước `CHECKPOINT` (Antigravity), `compact_boundary` / `SessionStart[compact]` (Claude Code), `compacted` (Codex), `compaction` (OpenCode), `session_compact` (OMP), `compaction/start` → `compaction/end` (DSH) và bơm lại bộ nhớ ngay lập tức. DSH dùng local Cordis plugin `memorix-gate.js` (nạp qua `~/.dsh/profiles/web/cordis.patch.yml`) thay cho hook JSON kiểu CLI.
     - **Checkpoint/state v2 theo session (`sess-<sha1(agent:sessionId)[:16]>.json` + `.md` cùng cặp, lock `wx`, prune >48h theo `updatedAt`):** lưu `sessionGoal`, `activeTask`, `ledger`, `goalEpoch`, `servedObsIds`, `stopBlockState`, `evidence`. Thiếu `sessionId` thì chỉ đọc, không ghi `proj-*`.
     - **Pointer mode mặc định sau compact:** lõi `### Trạng thái phiên (lõi)` ≤2000 ký tự + lớp nền (chỉ số ≤5 obs và tối đa 2 ký ức liên quan) ≤700 ký tự, tổng ngân sách 3400 ký tự; rollback bản đầy đủ ~12.5K bằng `MEMORIX_POST_COMPACT_FULL=1` (hoặc `true`).
     - **Anchor mỗi lượt:** dòng `[Memorix Goal] Mục tiêu: … · Ledger: còn N mục (Lx…)` ≤180 ký tự; Antigravity dedupe theo prompt hash (PreInvocation chạy mỗi step).
     - **Commitment Ledger + Stop cap:** `chốt:`/bullet/modal tạo mục `file_diff`/`cmd_evidence`/`manual_ack`/`root_evidence`; duyệt plan tạo mục `approved-plan`; passive verify từ tool evidence (edit tool thật + command exit 0 sau lần sửa cuối); Stop block tối đa 3 lần rồi nhả kèm bảng trạng thái; `MEMORIX_LEDGER_ENABLED=0` tắt toàn bộ. Review-gate yield chỉ khi memorix-gate đã thực sự block trong chu kỳ ledger đó và tự chạy lại sau khi ledger verify hoặc hết cap.
     - **Chế độ đầy đủ (`MEMORIX_POST_COMPACT_FULL=1` hoặc `true`):** giữ layout cũ (~12.5K ký tự, section "Ký ức đã lưu trong phiên hiện tại" ~5K, tối đa 8 mục mới nhất, narrative ≤360 ký tự, không lặp lại ở section matched); `context-gap` (~2.6K) cũng inject checkpoint + section này trong ngân sách giới hạn. Nhiều session song song trên cùng workspace được cô lập theo `session_id` + `agent`.
   - **Khi phát hiện thiếu context / hỏi quá khứ (`context-gap`):** Tự kích hoạt khi người dùng nhắc `compact xong`, `quên`, `thiếu context`, `lần trước`, `tiếp tục task`, `vì sao trước đây`...
3. **Siêu nhanh & Fail-open tuyệt đối (~50–100ms):**
   - Đọc trực tiếp `~/.memorix/data/memorix.db` ở chế độ **`readOnly: true` (`PRAGMA busy_timeout = 300`)** bằng `node:sqlite` built-in -> không chờ `serve-http`, không đụng lock ghi, không bị cắt sạch bởi giới hạn 180 token của `memorix_project_context`.
   - Nếu DB chưa có hoặc đang bận >300ms -> tự fallback về lời nhắc gọi MCP `memorix_search({ query })` (hybrid semantic + FTS5; hoặc thêm `quality: "fast"` để tra FTS5 thuần) và `memorix_detail({ typedRefs: ["obs:<id>"] })`, không bao giờ chặn hay làm treo phiên chat.
   - Luôn tắt hoàn toàn cho `REVIEW_GATE_READONLY=1` (`advisor-readonly`), và có thể tắt thủ công bằng `MEMORIX_AUTO_RECALL=0` hoặc `MEMORIX_GATE_ENABLED=0`.

---

## 4. Lưu ý vận hành `memorix-mcp-wrapper`, `serve-http` & tránh phình RAM/DB

1. **Wrapper mặc định, `MEMORIX_ORAMA_HYDRATION_THRESHOLD=1`, `MEMORIX_FASTEMBED_CACHE_DIR` & timeout riêng cho write tool:**
   - `ensure-serve-http.mjs` và `memorix-mcp-wrapper.mjs` mặc định truyền `MEMORIX_ORAMA_HYDRATION_THRESHOLD=1` và `MEMORIX_FASTEMBED_CACHE_DIR=~/.memorix/models` cho tiến trình Memorix.
   - `memorix-mcp-wrapper.mjs` dùng timeout mặc định `30s` cho read tool (`MEMORIX_HTTP_TIMEOUT_MS`) và **`60s`** cho write tool như `memorix_store`/`memorix_session_end` (`MEMORIX_HTTP_WRITE_TIMEOUT_MS`), tránh timeout khi ghi đồng thời với `git post-commit` hoặc LLM enrichment.
   - Điều này giúp `serve-http` luôn chạy **persistent hybrid search** (LanceDB `semantic-index` 384d + SQLite FTS5 RRF) cho cả `scope: "project"` lẫn `scope: "global"`, vừa **vá lỗi lệch ngưỡng `10,000`** (khi tổng DB >10k observations nhưng project hiện tại <10k làm `memorix_search` trả 0 kết quả), vừa **giữ RAM `serve-http` ổn định ~400–550 MB**, đồng thời không sinh thư mục rác `./local_cache/` trong repo dự án.
2. **Nạp lại cấu hình khi đang chạy `serve-http`:** Nếu sửa `~/.memorix/config.toml`, hãy khởi động lại tiến trình `memorix serve-http` để nạp config mới.
3. **Tự động cài `fastembed@3` + tự phục hồi patch (`~/.memorix/patch-memorix.mjs`):**
   - `fastembed@2.1.0` lỗi `TAR_BAD_ARCHIVE` do GCS bucket `qdrant-fastembed` trả `AccessDenied`. `setup-memorix.mjs` tự động cài/nâng cấp lên **`fastembed@3`** (tải chuẩn từ HuggingFace Hub `@huggingface/hub`, `--allow-scripts=onnxruntime-node`).
   - Module dùng chung **`~/.memorix/patch-memorix.mjs`** được gọi cả khi cài (`scripts/setup-memorix.mjs`) lẫn **tự động trước mỗi lần khởi động `serve-http`** (`ensure-serve-http.mjs`) nên vẫn tự phục hồi kể cả sau khi bạn chạy `npm i -g memorix@latest` hoặc `fastembed@latest` (tự bỏ qua an toàn nếu upstream đã sửa):
     - **`patchMemorixHybridSupport`:** đưa `cacheDir` về `~/.memorix/models`, cho phép `allowNetworkProbe: false` nạp model ONNX đã cache trên đĩa (0 network call), kích hoạt lazy hybrid trong `searchObservationsDetailed`, mở khóa ghi vector LanceDB trong `upgradeVectorSchemaAfterFirstEmbedding`, nâng SQLite `busy_timeout = 15000`, giãn nhịp `vector-backfill` (`delayMs: 2000`), chỉ backfill các observation `status = 'active'` không phải rác `hook` (kể cả bên trong `backfillVectorEmbeddings`, bật lại bằng `MEMORIX_BACKFILL_HOOK_TRACES=1`), giữ `largeCorpusLazyMode` trong `ensureFreshObservations` (không kích hoạt `reindexObservations` toàn bộ corpus mỗi khi SQLite đổi generation), chặn `reindexObservations` chạy ONNX `batchGenerateEmbeddings` đồng bộ trên corpus lớn (giới hạn `<= 64` cho local provider), và sửa `CodeGraphStore.compactStorage()` chỉ chạy `VACUUM` đồng bộ khi DB `<= 32 MB` kèm `wal_checkpoint(TRUNCATE)` sau cùng để tránh stall 12s+ và phình file WAL 500MB+.
     - **`patchFastembedMemory`:** đặt `enableCpuMemArena: false`, `enableMemPattern: false`, `intraOpNumThreads: 2` cho `onnxruntime-node` và `.dispose()` toàn bộ input/output tensor ngay trong `finally` trước `yield` (chặn leak RAM native >4 GB).
   - Nếu muốn chạy thuần FTS5 không cần ONNX, truyền `--skip-fastembed`.
4. **Tắt LLM Formation nếu muốn chạy 100% offline/nhanh hơn:** Đổi `formation = "passive"` hoặc xóa `[agent]` / `[memory.llm]`.

---

## 5. Cách áp dụng & kiểm tra trên máy mới (1 lệnh)

Chạy script tự động trong repo để cài đặt đầy đủ (`memorix` với `--allow-scripts=better-sqlite3`, `fastembed@^3.0.0` với `--allow-scripts=onnxruntime-node`, patch hybrid cho `memorix`, `memorix-mcp-wrapper.mjs`, `~/.memorix/config.toml`, `ensure-serve-http.mjs`, `prune-snapshots.mjs` và auto-start):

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
- **Dọn snapshot, codegraph rác, hook trace cũ & lịch bảo trì tự động (bảo vệ đa tầng, fail-closed cho mọi memory quan trọng hoặc đang được sử dụng):**
  Chạy `node ~/.memorix/prune-snapshots.mjs` (hỗ trợ `--mode auto|daily|weekly`, `--dry-run`, `--prune-hooks`, `--hook-min-age-days <N>`, `--trash-stale-files`, `--vacuum`/`--no-vacuum`, `--manage-service`, `--log-file <path>`, cùng `MEMORIX_KEEP_SNAPSHOTS` và `MEMORIX_HOOK_MIN_AGE_DAYS`):
  - **Chế độ `daily` (Thứ 2–Thứ 7):** giữ lại 3 snapshot mới nhất mỗi `projectId` (và bỏ qua mọi snapshot đang được `knowledge_pages` chưa archive tham chiếu), không động vào bảng `observations`, chỉ dọn `code_files`/`code_symbols`/`code_edges` thuộc `__unresolved__`, `stale = 1`, `.tmp-engine` hoặc `snapshotId` mồ côi, dọn `maintenance_jobs` bị `failed`/hết hạn lease/`completed` > 7 ngày, chạy `PRAGMA optimize` + `PRAGMA wal_checkpoint(TRUNCATE)` mà không cần dừng `serve-http`.
  - **Chế độ `weekly` (Chủ Nhật hoặc `--mode weekly`):** tự dừng tạm `serve-http`, chạy toàn bộ mục của `daily`, đồng thời chỉ dọn các `observations` rác thuộc `sourceDetail = 'hook'` (và `source = 'agent'`) đã `resolved`/`archived` **quá thời gian chờ** (`--hook-min-age-days`, mặc định **14 ngày**, fail-closed nếu thiếu/lỗi timestamp). **Tuyệt đối giữ nguyên** mọi ký ức thỏa bất kỳ điều kiện nào sau đây (kiểm tra lại bên trong transaction `BEGIN IMMEDIATE` + bất biến rollback nếu sai lệch):
    - Trạng thái `active` (hoặc khác `resolved`/`archived`), hoặc nguồn không phải `hook`/`agent` (`explicit`, `git-ingest`, `manual`, `user`).
    - Ký ức quan trọng/miễn dịch: `valueCategory = 'core'`, `type` thuộc `decision` / `gotcha` / `trade-off` / `reasoning` / `why-it-exists`, `entityName = 'user-profile'`, có `topicKey`, `revisionCount > 1`, hoặc có tag bảo vệ (`keep`, `important`, `pinned`, `critical`) trong `concepts`.
    - Ký ức đang được tham chiếu/sử dụng bởi: `sessions` đang `active`, `compaction_checkpoints` đang `active`, `knowledge_claim_evidence` (kể cả gián tiếp qua `evidence_cards.id`), `long_term_memory_evidence`, `evidence_cards` đã `verified` (fail-closed nếu thiếu cột `verification`), `memory_feedback_states` được tăng trọng số (`weight > 1.0`) hoặc `pinned`/`immune`, `mini_skills`, `media_asset_links`, hoặc `task_continuity_events`.
    - Sau đó tối ưu FTS5, chạy `VACUUM` + `PRAGMA wal_checkpoint(TRUNCATE)`, đưa các file `.bak`/cache cũ > 7 ngày trong `~/.memorix/data/` vào **Recycle Bin / Trash** (soft delete), rồi khởi động lại `serve-http`.
  - **Lịch chạy tự động (cài bởi `scripts/setup-memorix.mjs`, bỏ qua bằng `--no-schedule`):**
    - **Windows:** Scheduled Task **`MemorixMaintenance`** chạy ẩn `~/.memorix/memorix-maintenance.vbs` lúc **03:00 hàng ngày** (`--mode auto --log-file ~/.memorix/maintenance.log`).
    - **macOS:** `~/Library/LaunchAgents/com.memorix.maintenance.plist`.
    - **Linux:** `~/.config/systemd/user/memorix-maintenance.{service,timer}`.
