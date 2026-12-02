# Review Gate (`/advisor`) — Hướng Dẫn Cấu Hình & Chạy Song Song

`review-gate` là cơ chế **Independent Reviewer** chạy ở chế độ **CHỈ ĐỌC nghiêm ngặt (`advisor-readonly`)** trên 5 agent: **Antigravity CLI**, **Claude Code**, **Codex CLI**, **OMP**, và **OpenCode**. Mục tiêu là đảm bảo **độ chính xác + bao phủ tuyệt đối** (đối chiếu cả bug kỹ thuật lẫn yêu cầu gốc của người dùng) đồng thời **tối ưu tốc độ phản hồi**.

---

## 1. Cấu hình `review-gate.json`

Vị trí file cấu hình theo từng agent:
- **Antigravity CLI:** `~/.gemini/antigravity-cli/review-gate.json`
- **Claude Code:** `~/.claude/review-gate.json`
- **Codex CLI:** `~/.codex/review-gate.json`
- **OMP:** `~/.omp/agent/review-gate.json`
- **OpenCode:** `~/.config/opencode/review-gate.json`

Cấu hình mặc định:

```json
{
  "_comment": "Priority list of review models. If a model hits HTTP 429 rate-limit/quota, it is locked for cooldownMinutes and review-gate falls back to the next model (other errors still fall back without locking cooldown). Parallel mode runs multi-worker reviews with fail-closed synthesis for speed and full coverage.",
  "enabled": true,
  "models": [
    "inherit"
  ],
  "cooldownMinutes": 30,
  "parallel": {
    "enabled": true,
    "mode": "auto",
    "maxWorkers": 3,
    "minFiles": 3,
    "minBytes": 25000,
    "synthesis": true
  }
}
```

### Giải thích từng trường

| Trường | Kiểu | Mặc định | Ý nghĩa |
|---|---|---|---|
| `enabled` | `boolean` | `true` | Bật/tắt toàn bộ Stop-hook `review-gate`. |
| `models` | `string[]` | `["inherit"]` | Danh sách model ưu tiên theo thứ tự. Tương thích ngược với `model` cũ. Khi model đầu gặp lỗi HTTP `429` (rate-limit/quota), nó bị khóa `cooldownMinutes` và tự fallback sang model kế tiếp (các lỗi khác vẫn fallback trong lượt chạy hiện tại nhưng không khóa cooldown). |
| `cooldownMinutes` | `number` | `30` | Thời gian khóa model khi gặp lỗi `429` (phút). Đặt `0` để tắt cooldown. |
| `parallel.enabled` | `boolean` | `true` | Bật/tắt chạy nhiều worker/subagent song song. |
| `parallel.mode` | `"auto" \| "shard" \| "perspective"` | `"auto"` | Chiến lược phân tách công việc song song (xem Mục 2). |
| `parallel.maxWorkers` | `integer (1..5)` | `3` | Số worker/subagent chạy song song tối đa. |
| `parallel.minFiles` | `integer (2..50)` | `3` | Số file thay đổi tối thiểu để kích hoạt chia `shard`. |
| `parallel.minBytes` | `integer (1000..500000)` | `25000` | Kích thước diff tối thiểu (bytes) để kích hoạt song song khi ít file. |
| `parallel.synthesis` | `boolean` | `true` | Chạy pass **Cross-Cutting Synthesis** sau khi các worker xong để kiểm tra hợp đồng liên-module và gom trùng findings (**fail-closed**). |

---

## 2. Chế độ Song Song (`parallel`) — Tốc độ & Độ bao phủ tuyệt đối

### 3 chế độ chọn chiến lược

1. **`auto` (mặc định):**
   - **Diff nhỏ** (`< minFiles` và `< minBytes`): chạy **1 worker duy nhất** (tránh overhead synthesis).
   - **Nhiều file** (`>= minFiles`, hoặc `>= 2` file với `>= minBytes`): tự động dùng **`shard`** (chia nhóm file cân bằng theo thư mục gốc → thư mục con 2 cấp → từng file nếu chung thư mục).
   - **1 file lớn/phức tạp** (`diff >= minBytes`): tự động dùng **`perspective`** (chạy song song các góc nhìn chuyên biệt: *Correctness & Spec*, *Security & Integration*, và *Reliability & Edge Cases* khi diff rất lớn).
2. **`shard`:** Chỉ chia theo file/module (tối ưu token: tổng token gần ngang 1 worker nhờ tránh phình context $O(K^2)$ khi đọc nhiều file).
3. **`perspective`:** Luôn chia theo góc nhìn chuyên biệt trên cùng tập diff khi đạt ngưỡng `minFiles` hoặc `minBytes`.

### Cơ chế đảm bảo không sót lỗi (Fail-Closed)
- Bất kỳ worker nào lỗi, timeout, stall, hoặc trả về rỗng → **toàn bộ lượt review fail (không cho pass)**.
- Khi `synthesis: true` (mặc định), một pass **Cross-Cutting Synthesis** đọc báo cáo của tất cả worker để kiểm tra tương tác liên-module (imports, schemas, shared contracts, spec tổng thể) và loại trùng findings. Nếu synthesis fail → **fail-closed**.
- Ở chế độ **native subagent** (`inherit`/`flash`/`pro` trên Antigravity, Claude Code, Codex CLI, OpenCode, OMP), Stop hook tự hướng dẫn spawn đồng thời nhiều `advisor-readonly` subagent trong cùng 1 batch khi số file đạt `minFiles` (không tốn cold-start CLI).

---

## 3. Lệnh `/advisor`

| Lệnh | Tác dụng |
|---|---|
| `/advisor` hoặc `/advisor status` | Xem trạng thái `enabled`, `models`, `cooldownMinutes`, `parallel`, và danh sách model đang bị cooldown. |
| `/advisor on` / `/advisor off` | Bật hoặc tắt `review-gate`. |
| `/advisor <model1>,<model2>,inherit` | Cấu hình danh sách model ưu tiên + fallback. |
| `/advisor unlock` | Xóa ngay khóa cooldown của tất cả model. |
| `/advisor parallel on` / `/advisor parallel off` | Bật hoặc tắt chế độ chạy song song. |
| `/advisor parallel auto [1..5]` | Chọn chế độ `auto` (kèm tùy chọn `maxWorkers`). |
| `/advisor parallel shard [1..5]` | Chỉ dùng chia theo file/module (`shard`). |
| `/advisor parallel perspective [1..5]` | Chỉ dùng chia theo góc độ (`perspective`). |

---

## 4. Biến môi trường & Cờ CLI (`--run`)

Các cờ chạy trực tiếp cho CLI runner (`review-gate.mjs --run` / `review-gate-run.mjs --run`):
- `--dry-run`: Xuất JSON kế hoạch chạy (model, `parallel`, `accel.strategy`, `accel.shardCount`, prompt) mà không gọi LLM.
- `--no-shard`: Tắt song song cho duy nhất lượt chạy này.
- `--full` / `--no-cache` / `--reset-checkpoint`: Bỏ qua incremental checkpoint, chạy full review.
- `--no-precheck`: Bỏ qua local static pre-checks.
- `--clear-cooldown`: Xóa cache cooldown.

Biến môi trường override (ưu tiên cao hơn `review-gate.json`):
- `REVIEW_GATE_PARALLEL=0|false|1|true` hoặc `REVIEW_GATE_SHARD=0`: Tắt hoặc ép bật song song (ghi đè `parallel.enabled` trong `review-gate.json`).
- `REVIEW_GATE_PARALLEL_MODE=auto|shard|perspective`: Ghi đè chế độ song song.
- `REVIEW_GATE_MAX_WORKERS=1..5`: Ghi đè số worker tối đa.
- `REVIEW_GATE_SHARD_MIN_FILES=<n>`: Ghi đè ngưỡng số file tối thiểu.
- `REVIEW_GATE_SHARD_MIN_BYTES=<n>`: Ghi đè ngưỡng kích thước diff tối thiểu.
- `REVIEW_GATE_PARALLEL_SYNTHESIS=0|1`: Bật/tắt synthesis pass.
