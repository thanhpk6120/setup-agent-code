# Review Gate (`/advisor`) — Hướng Dẫn Cấu Hình & Chạy Song Song

`review-gate` là cơ chế **Independent Reviewer** chạy ở chế độ **CHỈ ĐỌC nghiêm ngặt (`advisor-readonly`)** trên 5 agent: **Antigravity CLI**, **Claude Code**, **Codex CLI**, **OMP**, và **OpenCode**. Mục tiêu là đảm bảo **độ chính xác + bao phủ tuyệt đối** (đối chiếu cả bug kỹ thuật lẫn yêu cầu gốc của người dùng) đồng thời **tối ưu tốc độ phản hồi**. **DSH (DeepSeek Harness)** có thêm plugin Cordis cục bộ cùng cơ chế (xem mục *DSH plugin* bên dưới).

---

## 1. Cấu hình `review-gate.json`

Vị trí file cấu hình theo từng agent:
- **Antigravity CLI:** `~/.gemini/antigravity-cli/review-gate.json`
- **Claude Code:** `~/.claude/review-gate.json`
- **Codex CLI:** `~/.codex/review-gate.json`
- **OMP:** `~/.omp/agent/review-gate.json`
- **OpenCode:** `~/.config/opencode/review-gate.json`
- **DSH (DeepSeek Harness):** `~/.dsh/review-gate.json`

Cấu hình mặc định:

```json
{
  "_comment": "Priority list of review models using the common syntax `inherit` or `<agent>:<model>[:<effort>]` with effort low/medium/high/xhigh/max (agent prefix optional for same-agent; legacy suffix forms like claude-opus-5-high are still accepted). If a model hits HTTP 429 rate-limit/quota, it is locked for cooldownMinutes and review-gate falls back to the next model (other errors still fall back without locking cooldown). Parallel mode runs multi-worker reviews with fail-closed synthesis. mcp.mode='readonly' enables read-only MCP tools; sessionPersistence='none' cleans/archives temporary review sessions so /resume stays uncluttered.",
  "enabled": true,
  "models": [
    "inherit"
  ],
  "cooldownMinutes": 30,
  "mcp": {
    "mode": "readonly",
    "allowServers": [],
    "denyServers": ["cloakbrowser", "agy-powertools_external"]
  },
  "sessionPersistence": "none",
  "backends": ["acp", "orca", "cli"],
  "allowUnenforcedOrca": true,
  "sessionReuse": {
    "enabled": true,
    "maxRounds": 20,
    "idleTimeoutMinutes": 20
  },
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

> Template Claude Code (`templates/claude/review-gate.json`) mặc định dùng `models: ["claude:claude-opus-5:high", "inherit"]` (model cụ thể + effort ⇒ chạy CLI) và `mcp.denyServers: []` (mở mọi MCP server cấu hình user-level trong `~/.claude.json` hoặc `$CLAUDE_CONFIG_DIR/.claude.json` + `mcp.json` bằng tool chỉ đọc; CLI review dùng `--strict-mcp-config` nên `.mcp.json` của project không được gộp); Antigravity dùng `["antigravity:gemini-helium:high", "antigravity:byom/claude-opus-5:high", "inherit"]`, OMP dùng `["omp:custom/claude-opus-5:high", "inherit"]`, Codex giữ `["inherit"]`, OpenCode dùng `["opencode:custom/claude-opus-5:high", "inherit"]`, DSH dùng `["dsh:inherit"]`; deny list mặc định `["cloakbrowser", "agy-powertools_external"]` (Antigravity có danh sách model riêng).

### Giải thích từng trường

| Trường | Kiểu | Mặc định | Ý nghĩa |
|---|---|---|---|
| `enabled` | `boolean` | `true` | Bật/tắt toàn bộ Stop-hook `review-gate`. |
| `models` | `string[]` | `["inherit"]` | Danh sách model ưu tiên theo thứ tự. Tương thích ngược với `model` cũ. Cú pháp chung cho **mọi agent**: `inherit` hoặc `<agent>:<model>[:<effort>]` với `effort` ∈ `low/medium/high/xhigh/max`; bỏ prefix `<agent>:` thì mặc định dùng agent hiện tại. `parseAgentModelSpec` (`review-gate-backends.mjs`) chuẩn hóa sang dạng native của agent đích: Claude `--model <model> --effort <effort>`, OMP `<provider>/<model>:<effort>`, Antigravity `<model>-<effort>`, OpenCode `<provider>/<model>#<effort>`, Codex `--model <model> -c model_reasoning_effort="<effort>"`. Effort cho `inherit` được thực thi trên CLI có tham số effort: Claude (`inherit:high` / `inherit-high` → `--effort`), Antigravity (`inherit:high` / `inherit-high` → `--effort`), OMP (`inherit:high` → `--thinking=high`), Codex (`codex:inherit:high` → `-c model_reasoning_effort`); OpenCode/DSH CLI chỉ hỗ trợ `inherit` không kèm effort; ACP nhận effort qua trường riêng, còn Orca nhận effort cho Claude/Codex/OMP/Antigravity và fail-closed (fallback CLI) với OpenCode/DSH khi không có model tường minh. Dạng `inherit-<effort>` chỉ được nhận cho Claude/Antigravity; các agent khác dùng `inherit` hoặc `inherit:<effort>` nếu CLI tương ứng hỗ trợ. Vẫn nhận dạng cũ (`claude-opus-5-high`, `gemini-4-neon-high`, `anthropic/claude-sonnet-4#high`). Khi model đầu gặp lỗi HTTP `429` (rate-limit/quota), nó bị khóa `cooldownMinutes` và tự fallback sang model kế tiếp (các lỗi khác vẫn fallback trong lượt chạy hiện tại nhưng không khóa cooldown). |
| `cooldownMinutes` | `number` | `30` | Thời gian khóa model khi gặp lỗi `429` (phút). Đặt `0` để tắt cooldown. |
| `mcp.mode` | `"readonly" \| "off"` | `"readonly"` | Cho phép gọi MCP tool chỉ đọc (`gitnexus`, `context7`, `memorix` search/detail, Atlassian get/search...) trong chế độ `advisor-readonly`, đồng thời chặn cứng MCP ghi/sửa/xóa. |
| `mcp.allowServers` | `string[]` | `[]` | Danh sách trắng tên MCP server được phép (rỗng = mọi server trừ `denyServers`). |
| `mcp.denyServers` | `string[]` | Claude template: `[]`; các agent/template khác: `["cloakbrowser", "agy-powertools_external"]` | Danh sách MCP server tắt mặc định trong review-gate. Với template Claude (`mcp.denyServers: []`), mọi MCP server cấu hình user-level (`~/.claude.json` hoặc `$CLAUDE_CONFIG_DIR/.claude.json` + `mcp.json`) đều dùng được bằng tool chỉ đọc (kể cả read-only browser tools); CLI review dùng `--strict-mcp-config` nên `.mcp.json` của project không được gộp; tool ghi/xóa MCP vẫn bị chặn. Nếu config thiếu key `mcp` hoặc `denyServers` không phải array, effective deny fallback về `["cloakbrowser", "agy-powertools_external"]` (kể cả Claude). |
| `sessionPersistence` | `"none" \| "archive" \| "keep"` | `"none"` | `"none"`: không lưu / tự dọn phiên review tạm (Claude `--no-session-persistence`, Codex `--ephemeral`, OpenCode `--archived`, Antigravity tự dọn `childConvId`) để không làm rác `/resume`; `"archive"`: ẩn khỏi `/resume` nhưng giữ transcript; `"keep"`: giữ nguyên. **Thứ tự ưu tiên khi `sessionReuse.enabled=true` (mặc định template):** `keep` > warm-reuse > `none`/`archive` — phiên phải persistence để `--resume`/`--session` còn ấm; đặt `sessionReuse.enabled:false` nếu muốn `none`/`archive` có hiệu lực ngay. Antigravity giữ warm conversation trong orphan-ledger tới `expiresAt` rồi tự dọn khi hết hạn. |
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
- Ở chế độ **native subagent** (`inherit`/`flash`/`pro` trên Antigravity, Claude Code, Codex CLI, OpenCode, OMP), Stop hook tự hướng dẫn spawn đồng thời nhiều `advisor-readonly` subagent trong cùng 1 batch khi số file đạt `minFiles` (không tốn cold-start CLI). Với Claude Code, khi cấu hình model cụ thể hoặc có effort (vd `claude:claude-opus-5:high`, tương thích cũ `claude-opus-5-high`) hoặc nhiều model fallback, review bắt buộc chạy qua CLI `--run`; subagent `Agent` không được tính là đã review.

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
| `/advisor mcp <readonly\|off>` | Bật MCP chỉ đọc (`readonly`, mặc định) hoặc tắt toàn bộ MCP (`off`) cho `advisor-readonly` / `--run`. |
| `/advisor sessions <none\|archive\|keep>` | Kiểm soát lưu lịch sử `/resume` cho phiên review (`none` tự xóa/bỏ lưu, `archive` ẩn khỏi danh sách chính trên Antigravity, `keep` giữ lại). |

### DSH plugin (Cordis)

DSH không dùng hook JSON kiểu CLI mà nạp local Cordis plugin `~/.dsh/local-plugins/review-gate.js` qua `~/.dsh/profiles/web/cordis.patch.yml`; plugin nạp các module dùng chung từ `~/.dsh/hooks/review-gate-{accel,backends,acp-broker}.mjs` (installer tự copy). Plugin:

- Bắt đầu bộ theo dõi mỗi turn ở `agent/pre-step` (snapshot `git status` + request người dùng) và ghi nhận file bị sửa từ các tool `write`/`edit`/`apply_patch`/`str_replace_editor` ở `tools/result`; các lệnh shell (`bash`/`pwsh`) đánh dấu turn có shell chạy và plugin đưa toàn bộ file dirty hiện tại vào phạm vi review (bao gồm cả file đã dirty trước turn), nên thay đổi qua shell không bị bỏ sót.
- Ở `agent/turn-stopping`, nếu turn có file thay đổi (bỏ qua file generated/lock và 1 file docs-only), plugin dựng prompt Review Gate đầy đủ (`review-gate-accel.mjs`: expanded diff, local static pre-checks, `review-prompt.md`) rồi gọi reviewer qua shared backend `review-gate-backends.mjs` (`backends: ["acp"]`, mặc định `models: ["dsh:inherit"]` → DSH ACP profile).
- Reviewer chạy read-only thật: `~/.dsh/profiles/acp/cordis.patch.yml` đặt permission preset `read-only` (`sandbox: read-only`, `approval: ask`), nên ACP broker từ chối mọi yêu cầu ghi của reviewer. Profile ACP cũng dùng chung nhà cung cấp DeepSeek với profile web.
- Nếu reviewer trả `OK — no issues`, turn được dừng. Nếu có findings, plugin `agent.steer` feedback vào main agent để sửa và tự động review lại ở lần stop kế tiếp (tối đa `maxAttempts`, mặc định 3 vòng; `timeoutSec` mặc định 1800s). Lỗi hạ tầng reviewer được fail-open (ghi cảnh báo, không khoá phiên).
- `models` nhận cú pháp chung `<agent>:<model>[:<effort>]` (vd `claude:claude-opus-5:high`) khi muốn reviewer khác agent; `REVIEW_GATE_CONFIG` / `REVIEW_GATE_PROMPT_FILE` / `REVIEW_GATE_TIMEOUT_MS` dùng để override đường dẫn/thời gian.

---

## 4. Biến môi trường & Cờ CLI (`--run`)

Các cờ chạy trực tiếp cho CLI runner (`review-gate.mjs --run` / `review-gate-run.mjs --run`):
- `--dry-run`: Xuất JSON kế hoạch chạy (`model`, `parallel`, `accel.strategy`, `accel.shardCount`, prompt) mà không gọi LLM; riêng Claude runner có thêm `resolvedModel` và `effort` (sau khi tách effort từ spec model).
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
- `REVIEW_GATE_MCP=readonly|off`: Ghi đè chế độ MCP trong `review-gate.json`.
- `REVIEW_GATE_KEEP_MCP=1`: Giữ bật toàn bộ MCP server (vẫn qua bộ lọc read-only khi `REVIEW_GATE_READONLY=1`).
- `REVIEW_GATE_SESSION_PERSISTENCE=none|archive|keep`: Ghi đè chính sách lưu/dọn phiên review tạm (`REVIEW_GATE_ARCHIVE_SESSIONS=1` / `REVIEW_GATE_KEEP_SESSIONS=1`).
- `REVIEW_GATE_ACP_BROKER_STATE=<path>`: Tùy chọn chỉ định file state riêng cho ACP broker (dùng để cô lập hoàn toàn khi test hoặc chạy nhiều môi trường riêng biệt; chỉ khi đặt biến này broker mới nhận `REVIEW_GATE_ACP_BIN_<AGENT>`).
- `REVIEW_GATE_ACP_BIN_<AGENT>=<path>`: Override đường dẫn binary ACP cho từng agent (vd `REVIEW_GATE_ACP_BIN_ANTIGRAVITY`, `REVIEW_GATE_ACP_BIN_OMP`) khi chạy với isolated broker (`REVIEW_GATE_ACP_BROKER_STATE`).
- `REVIEW_GATE_ORCA_SESSIONS=<dir|file>`: Override thư mục shard registry (mặc định `<cacheDir>/orca-sessions/<sha1>.json`) hoặc file JSON đơn legacy cho Orca backend.
- `REVIEW_GATE_PROGRESS_STALL_MS` / `REVIEW_GATE_STALL_TIMEOUT_MS`: Plateau không tiến độ có nghĩa (mặc định 120000ms; `0` tắt stall watchdog kể cả `repeated_tool_loop`).
- `REVIEW_GATE_TTFT_TIMEOUT_MS`, `REVIEW_GATE_TOOL_GRACE_MS`, `REVIEW_GATE_TOOL_LOOP_REPEAT`, `REVIEW_GATE_TOOL_LOOP_WINDOW_MS`: tinh chỉnh progress tracker (`REVIEW_GATE_TOOL_LOOP_REPEAT=0` tắt riêng loop-kill).
- `REVIEW_GATE_WARNING_THRESHOLD_PCT`, `REVIEW_GATE_ATTEMPT_TIMEOUT_MS`, `REVIEW_GATE_SHARD_ATTEMPT_TIMEOUT_MS`, `REVIEW_GATE_FALLBACK_RESERVE_RATIO`, `REVIEW_GATE_FALLBACK_RESERVE_FLOOR_MS`, `REVIEW_GATE_MAX_BATCHES_PER_RUN`, `REVIEW_GATE_MAX_PARTIAL_STOP_BLOCKS`, `REVIEW_GATE_SHARD_MAX_CHARS`, `REVIEW_GATE_OBSERVED_TOK_PER_SEC`: ngân sách attempt/fallback, mốc cảnh báo, số batch/block partial, trần diff shard và throughput ước lượng override.

---

## 5. Kiến trúc 3 tầng đa agent (`ACP → Orca (opt-in) → CLI`) & Chạy song song cùng workspace

Review Gate hỗ trợ định tuyến chéo agent (vd **Claude Code** gọi **Antigravity** hoặc **OMP** review) thông qua 2 module dùng chung:
- `templates/hooks/common/review-gate-acp-broker.mjs` — Persistent ACP stdio broker chạy cục bộ (`127.0.0.1`, token xác thực).
- `templates/hooks/common/review-gate-backends.mjs` — Bộ định tuyến 3 tầng, quản lý session reuse, lock đa tiến trình và registry Orca theo shard.

Đã tích hợp đầy đủ trên 5 host runner: **Claude Code**, **Antigravity CLI**, **Codex CLI**, **OMP**, và **OpenCode** (`review-gate-run.mjs`).

### Thứ tự ưu tiên backend (`backends`) và model
- **Mặc định:** `["acp", "cli"]` (tự động chạy qua `runBackendChain` cho model cross-agent `<otherAgent>:<model>`; với model same-agent, cần khai báo tường minh `"backends": ["acp", "cli"]` hoặc `["acp"]` để đi qua ACP thay vì CLI/subagent gốc).
- **Thứ tự thực thi backend → model:** Mỗi backend theo đúng thứ tự cấu hình thử lần lượt **từng model** trong `models`. Lỗi cấp model (quota/429, timeout, stall, RPC/model error) → thử model kế tiếp trong **cùng backend** và ghi cooldown nếu là quota. Chỉ khi backend không tồn tại hoặc lỗi cấp phương thức/khởi chạy (không có binary, broker không start, `session/new`/method not found, Orca runtime chưa sẵn sàng, CLI `ENOENT`) mới fallback sang backend kế tiếp; khi đó bắt đầu lại từ model đầu tiên. Nếu tất cả model đều lỗi cấp model ở một backend thì dừng, không fallback backend vì lỗi model.
  1. **`acp` (ưu tiên số 1):** Giữ phiên ACP sống theo `(agent, cwd, parentSessionId, model, effort, mcpHash)` trong broker cục bộ để tái sử dụng context/cache giữa các vòng review mà không tốn cold-start. Hỗ trợ native ACP cho `agy` (`agy acp --stdio --agent advisor-readonly`), `omp` (`omp --mode acp --tools read,grep,glob`), `dsh`, `opencode`; và adapter ACP rời cho `claude` (`claude-agent-acp` từ `@agentclientprotocol/claude-agent-acp`) và `codex` (`codex-acp` từ `@agentclientprotocol/codex-acp`). Cài adapter (một lần, global): `npm install -g @agentclientprotocol/claude-agent-acp @agentclientprotocol/codex-acp` — installer tự kiểm tra và cài trong P5 cho `claude-code`/`codex-cli` (manifest `acpAdapter`, lỗi/thiếu chỉ WARN vì còn fallback `orca`/`cli`), và P11/`--doctor` báo cáo mục `acp:<binary>`.
  2. **`orca` (opt-in, fail-closed):** Tầng **Orca Orchestration** bị từ chối mặc định vì daemon của Orca hiện chưa thể ép sandbox read-only/`mcpPolicy` runtime cho worker chạy trực tiếp trên `--worktree current`. Chỉ kích hoạt khi người dùng bật rõ cả `"backends": ["acp", "orca", "cli"]` **và** `"allowUnenforcedOrca": true`.
  3. **`cli` (fallback cuối):** Quay về CLI runner gốc của chính host agent (bỏ qua nếu model là cross-agent `<otherAgent>:...`).

### Cú pháp model chung (`<agent>:<model>[:<effort>]`)
Trong trường `models` của `review-gate.json` (mọi agent), dùng cùng một dạng: `inherit` hoặc `<agent>:<model>[:<effort>]`. Prefix agent có thể bỏ qua (mặc định là agent hiện tại); dùng prefix khi muốn review chéo agent. Lưu ý: `inherit` kèm effort được hỗ trợ trên Claude, Antigravity, OMP, Codex CLI (và ACP/Orca cho các target tương ứng); OpenCode/DSH CLI chỉ hỗ trợ `inherit` không kèm effort, còn `inherit-<effort>` chỉ dành cho Claude/Antigravity:
- `claude:claude-opus-5:high`
- `antigravity:gemini-helium:high`
- `antigravity:byom/claude-opus-5:high`
- `omp:custom/claude-opus-5:high`
- `opencode:anthropic/claude-sonnet-4:high`
- `codex:gpt-5.4:high`

Cùng-agent có thể bỏ prefix: `custom/claude-opus-5:high` (OMP), `claude-opus-5:high` (Claude). Dạng native cũ `claude-opus-5-high`, `gemini-4-neon-high`, `anthropic/claude-sonnet-4#high` vẫn được chấp nhận.

> Các model cross-agent dùng `SAFE_MODEL_RE` hỗ trợ đầy đủ ký tự `.`, `_`, `:`, `/`, `[`, `]`, `#`, `-`.
> OMP CLI dùng `--thinking=<level>` (đã đối chiếu `omp --help`: `off/minimal/low/medium/high/xhigh/max/persistent/auto`) cho `inherit:<effort>`.

### Trường cấu hình mới trong `review-gate.json`

| Trường | Kiểu | Mặc định | Ý nghĩa |
|---|---|---|---|
| `backends` | `string[]` | `["acp", "cli"]` | Thứ tự thử backend (`acp`, `orca`, `cli`). Mặc định tự áp dụng cho model cross-agent; với same-agent cần khai báo tường minh để bật ACP. |
| `sessionReuse.enabled` | `boolean` | `true` | Tái sử dụng phiên ACP/Orca/CLI đã dùng trước đó. ACP/Orca map `parentSessionId` rỗng hoặc `"default"` sang khóa ấm ổn định theo workspace (`resolveWarmParentId`). CLI lưu session id thành công trong `model-sessions-<runner>.json` (`REVIEW_GATE_WARM_SESSION_FILE`) theo `(cwd, parent, model, effort, agent)` và tự `--resume`/`--session` ở lần chạy sau; khi bật (template mặc định), cờ ephemeral/no-persistence/archived bị bỏ để phiên còn ấm — precedence `keep` > warm-reuse > `none`/`archive`; tắt `sessionReuse` để `sessionPersistence` có hiệu lực ngay. |
| `sessionReuse.maxRounds` | `integer` | `20` | Số vòng review tối đa trên 1 phiên trước khi xoay vòng phiên mới. |
| `sessionReuse.idleTimeoutMinutes` | `number` | `20` | Thời gian chờ tối đa trước khi broker đóng phiên rảnh / warm CLI session hết hạn. |
| `allowUnenforcedOrca` | `boolean` | `false` | Cho phép opt-in backend `orca` dù Orca daemon không ép được read-only/`mcpPolicy` runtime trên `--worktree current`. |
| `timeoutSec` / `attemptTimeoutSec` / `shardAttemptTimeoutSec` | `number` | `1800` / `1800` / `1800` | Tổng ngân sách thời gian; timeout tối đa mỗi attempt single-pass / mỗi shard. Với **5 runner CLI** (`Claude/Codex/Antigravity/OMP/OpenCode`): `timeoutSec` mặc định 1800s; runner mặc định lấy hard timeout `timeoutSec + 10s` (1810s) nếu không cấu hình `timeoutSec`; cap attempt/shard mặc định 1800s để dùng gần trọn budget 30 phút khi còn tiến độ. Internal deadline trừ safety margin 0.5–30s (`timeoutSec=1800` → deadline 1770s ≈ 29.5 phút; mặc định không cấu hình `timeoutSec` → hard timeout 1810s, deadline 1780s). Nếu còn candidate fallback thì attempt đầu bị trừ `fallbackReserve` tính trên remaining budget tại thời điểm bắt đầu attempt (với `timeoutSec=1800`: attempt đầu ~1327s ≈ 22.1 phút, dự phòng ~443s ≈ 7.4 phút; mặc định không đặt `timeoutSec`: attempt đầu ~1335s, dự phòng ~445s); toàn bộ shard + synthesis bị chặn bởi attempt deadline để không đốt phần dự phòng. **DSH plugin** dùng mặc định `timeoutSec=1800` (deadline 1770s; attempt đầu ~1327s, dự phòng ~443s khi còn fallback, không cộng thêm 10s); template DSH cũ có `timeoutSec: 300` không kèm budget keys được migrate ngầm lên 1800s trong memory (không sửa file config), còn `timeoutSec: 300` đi kèm key budget mới thì giữ nguyên. Stall/TTFT watchdog của CLI runners vẫn kill khi không có tiến độ trong ~120s; ACP broker dùng liveness probe `$/ping` (adapter còn trả lời thì gia hạn thay vì kill, xem mục Watchdog). Attempt luôn bị giới hạn `min(cap, remaining − fallbackReserve)`. |
| `fallbackReserveRatio` / `fallbackReserveFloorMs` | `number` | `0.25` / `180000` | Phần remaining budget giữ lại cho model/backend fallback (cap 50% remaining; `0` nếu không còn fallback candidate), tính lại ở mỗi attempt để fallback cuối vẫn có ngân sách hữu ích. |
| `progressStallSec` / `ttftSec` / `toolGraceSec` / `toolLoopRepeat` / `toolLoopWindowMs` | `number` | `120` / `120` / `240` / `4` / `120000` | Watchdog tiến độ **có nghĩa**: plateau 120s không có reads/file mới/tool signature mới/thinking-output tokens tăng thì kill; TTFT 120s không event đầu tiên; tool đang chạy được grace 240s; cùng tool signature lặp 4 lần trong 120s ⇒ `repeated_tool_loop`. `toolLoopRepeat: 0` tắt riêng loop-kill; `progressStallSec: 0` tắt toàn bộ watchdog stall/loop. Với ACP, khi hết plateau/TTFT broker probe `$/ping`: adapter còn trả lời thì coi là đang thinking/chờ model và gia hạn, chỉ kill khi ping timeout hoặc process exit; adapter Claude được đặt `CLAUDE_CODE_THINKING_DISPLAY=summarized` để thinking phát `agent_thought_chunk`. |
| `warningThresholdPct` | `number` | `70` | In `[Review Gate] Warning: approaching timeout (70%) ...` + ghi event `warning_70` vào `watchdog-<runner>.json` (mỗi attempt 1 lần); các runner có live state (Claude, Antigravity, OpenCode, OMP) cập nhật field `warning` vào live state JSON ở nhánh CLI (nhánh ACP/Orca chỉ ghi event + stderr; HUD hiện chưa đọc field này). |
| `maxBatchesPerRun` / `maxPartialStopBlocks` | `integer` | `2` / `1` | Giới hạn số batch shard trong một lần `--run` và số lần Stop hook block vì partial trước khi fail-open cảnh báo `INCOMPLETE`. DSH: nếu đặt tường minh thì làm cap cứng (kể cả `0` = fail-open INCOMPLETE ngay); nếu bỏ trống thì DSH cho partial steer tới `maxAttempts - 1` vòng để các batch shard có thể hoàn tất coverage. |
| `partialCoverage` | `boolean` | `true` | Khi diff vượt ngân sách động (`computeAdaptiveDiffCharBudget`, clamp 8k–120k chars): shard theo ưu tiên goal/risk; file đơn lẻ vượt budget được tách theo hunk/line range và mỗi shard chỉ nhận phần diff hunk của mình (`extractFileDiffMap` + `restrictChangesToShard`); kết quả partial bị downgrade `OK — no issues` → `PARTIAL — reviewed X/N; deferred: ...` (fail-closed, không bao giờ báo OK khi coverage <100%). |

### Watchdog tiến trình Review Gate
- 5 runner CLI (`Claude/Codex/Antigravity/OMP/OpenCode`) dùng **progress tracker dùng chung** (`createProgressTracker` trong `review-gate-accel.mjs`): chỉ reset plateau khi có tiến độ có nghĩa (reads/file mới/tool signature mới/thinking hoặc output tokens tăng/step mới/NDJSON progress); byte stdout/stderr lặp hoặc heartbeat **không** reset. Hết 120s plateau (hoặc 240s khi tool đang chạy) → kill cây tiến trình (`killProcessTree`/`close`), ghi `watchdog-<runner>.json` (`REVIEW_GATE_WATCHDOG_FILE`, reason `no_first_progress` / `no_meaningful_progress` / `repeated_tool_loop` / `orca_no_first_progress` / `orca_no_progress`), rồi fallback model/backend theo phân loại lỗi. ACP broker có tracker nội bộ tương đương (`_resetProgress`/`_noteToolSignature`), nhưng liveness-aware: khi hết plateau/TTFT, broker gửi JSON-RPC `$/ping` tới adapter; adapter trả lời (kể cả `-32601 method not found`) thì process còn sống, coi như model đang thinking/chờ provider và gia hạn; chỉ kill khi ping timeout hoặc process exit/error; hard attempt timeout + fallback reserve là chốt cuối. Adapter Claude nhận `CLAUDE_CODE_THINKING_DISPLAY=summarized` để thinking phát `agent_thought_chunk` làm progress thật; Orca dùng `waitForOrcaVerdict`.
- **Orca backend:** `waitForOrcaVerdict` poll `orchestration worker-show`; signature/state không đổi quá `progressStallMs` → `orchestration worker-stop --dispatch <id>`, dọn lock/session, ghi watchdog `orca_no_progress` (hoặc `orca_no_first_progress` khi chưa có event đầu) rồi fallback.
- **Cảnh báo sớm 70%:** `createTimeoutWarningWatcher` ghi event `warning_70` (action `warning`, kèm `warningPct`, `phase`, `elapsedMs`) + stderr; Claude/Antigravity/OpenCode/OMP cập nhật thêm field `warning` trong live state JSON ở nhánh CLI (nhánh ACP/Orca chỉ ghi event + stderr; HUD chưa render field này), Codex chỉ ghi event + stderr; không kill ở warning.
- **Budget & fallback reserve:** mỗi attempt dùng `computeAttemptTimeoutMs` (cap mặc định 1800s single / 1800s shard, dùng gần trọn budget 30 phút sau safety margin, giữ `fallbackReserve = min(50% remaining, max(180s, 25% remaining))` nếu còn candidate), nên model treo/unresponsive vẫn fail-over sớm nhờ stall watchdog; riêng ACP adapter còn sống nhưng im lặng (thinking) sẽ được `$/ping` gia hạn tới hard attempt timeout rồi fallback, vẫn giữ nguyên reserve. Toàn bộ phase shard + synthesis dùng chung `attemptDeadline` (không vượt `overallDeadline`) để phần reserve còn nguyên cho fallback candidate.
- **Adaptive scope planner:** `computeAdaptiveDiffCharBudget` ước lượng từ overhead prompt/prepack + `attemptBudgetMs` + throughput model quan sát (mặc định thận trọng 80 tok/s, clamp 8k–120k chars); prepack context bị co trước (`computeAdaptivePrepackBudget`), giữ 100% diff; vượt budget, với **5 runner CLI** adaptive shard chỉ bật khi cấu hình `backends` có `cli` (bất kỳ vị trí nào, giữ nguyên thứ tự ACP → Orca → CLI; ACP/Orca vẫn dùng full prompt riêng, còn khi fallback sang CLI thì CLI dùng adaptive shard plan) và `attemptBudgetMs` đã trừ `fallbackReserve`; riêng **DSH plugin** có adaptive shard riêng trong `runReview` chạy cả khi `backends` chỉ có `acp` (vẫn tôn trọng `partialCoverage: false`); rồi shard theo `rankChangedFilesByPriority` (goal `userRequest/taskNotes` + đường dẫn rủi ro core/hooks/manifest/auth/security + weight thay đổi, tie-break path), mỗi batch tối đa `maxWorkers × maxBatchesPerRun` shard, phần còn lại vào `deferredFiles`; checkpoint coverage lưu cả `reviewedParts` (key `file#part/total:hunkRanges` cho file bị tách hunk) để batch sau chỉ review phần chưa phủ và validate lại theo sha256; `applyCoverageToVerdict` downgrade OK → `PARTIAL — reviewed X/N; deferred: ...` và prompt/synthesis có `=== COVERAGE / PARTIAL SCOPE ===` với luật fail-closed (reviewer không được trả `OK — no issues` khi coverage <100%; DSH plugin steer partial thay vì coi là OK).
- `createReviewWatchdog()` và `recordWatchdogWarning()` là API dùng lại cho runner/Orca (kill + ghi diagnosis + callback khi hết hạn; warning không kill).

### Bảo vệ khi nhiều phiên / session chạy song song trên cùng workspace
- **Khởi động broker an toàn (cold-start election):** Dùng `tryAcquireFileLock` (`wx` + `.reap` guard chống TOCTOU); nếu nhiều tiến trình cùng khởi chạy broker một lúc, chỉ đúng 1 tiến trình thắng và các tiến trình còn lại kết nối vào broker đó.
- **Exclusive lease trong ACP broker:** Hai lời gọi song song có cùng `(cwd, parentSessionId)` không ghi đè lẫn nhau; broker giữ `maxSessions = 8` (LRU eviction chỉ dọn entry rảnh, không bao giờ đóng `activeEntries`), hỗ trợ `draining`/`stopping` trả HTTP `503` để client tự retry sang broker mới.
- **Sharded Orca registry & deadline chung:** Trạng thái Orca lưu theo shard `<sha1>.json` (thay vì 1 file chung), giới hạn dọn tombstone (`maxPrune = 5`, `deadlineMs`, tách `trashFileSafe` khỏi lock), và cô lập worker phụ khi slot đang `inFlight`.
- **File ghi nguyên tử & report theo session:** `writeFileAtomic` dùng `flag: 'wx'`, kiểm tra `lstatSync` (chặn symlink, kiểm tra chủ sở hữu), và chỉ fallback ghi trực tiếp trên Windows khi `EPERM`/`EBUSY`. Report file được tách theo `sessionId` (có fallback đọc định dạng cũ).
- **Ranh giới bảo mật của shared broker:** Mặc định `allowCustomCommand: false`; shared broker bỏ qua `body.acpBin` từ HTTP client và `runViaAcp` bỏ qua `opts.acpBin` / `REVIEW_GATE_ACP_BIN_*` trừ khi chạy isolated broker (`REVIEW_GATE_ACP_BROKER_STATE`).
- **Template mặc định & HUD hiển thị trực tiếp:**
  - `templates/{antigravity,claude,codex,omp,opencode}/review-gate.json` bật sẵn `"backends": ["acp", "orca", "cli"]`, `"allowUnenforcedOrca": true` và `"sessionReuse": { "enabled": true, "maxRounds": 20, "idleTimeoutMinutes": 20 }` (mặc định runtime nếu bỏ trống `backends` vẫn là `["acp", "cli"]` và `allowUnenforcedOrca: false`). Riêng Antigravity template dùng `idleTimeoutMinutes: 60`, còn `templates/dsh/review-gate.json` giữ `"backends": ["acp"]` + `"allowUnenforcedOrca": false` (reviewer DSH chỉ chạy qua ACP broker read-only) và `models: ["dsh:inherit"]`.
  - HUD (`~/.gemini/antigravity-cli/hud/hud.mjs`, `~/.claude/hud/hud.mjs`) hiển thị chính xác phương thức trên cả badge và dòng live (`[ACP]`, `[Orca]`, `[CLI]`, `[sub]`, `[blocked]`), đồng thời hiển thị cả dòng thinking (`💭`) lẫn stream message (`💬`) từ reviewer agent khác. Cả hai HUD bỏ qua process-tool job có command `review-gate*.mjs/js` trong job-monitor để không lặp dòng job bên cạnh badge RG.
  - Widget OMP (`~/.omp/agent/extensions/hud-activity.ts`) hiển thị badge + dòng live (`[ACP]`/`[Orca]`/`[CLI]`), tiến độ (`reads`, `think`), dòng thinking (`💭`) và stream message (`💬`) real-time từ ACP broker hoặc CLI.
  - HUD OpenCode (`~/.config/opencode/plugins/hud-activity/tui.tsx`, auto-discover dạng plugin directory v2) đọc file live `opencode-review-gate-live-<workspaceHash>.json` trong tmp (do `hooks/review-gate-run.mjs` ghi) và render dòng `🔍 RG <model>[backend] <elapsed> ♥/♡ reads:… │ think:… │ activity` phía trên composer (`session.composer.top`), ticker 1s; giữ dòng verdict ~20s sau khi xong; HUD Claude chạy lại mỗi giây (`statusLine.refreshInterval: 1` trong `templates/claude/settings.json`), Antigravity HUD chạy theo cơ chế statusline của `agy` (không có key `refreshInterval`).
  - ACP broker (`protocolVersion: 8`, `capabilities: { streamProgress: true, messageStream: true, quotaDetect: true, stallTimeout: true, noHttpRequestTimeout: true, emptyTurnNudge: true, quotaStderrFailFast: true, mcpExecuteReadonly: true, progressTrackerConfig: true }`) stream tiến độ **NDJSON real-time** (`reads`, `lastActivity`, `lastThinking`, `lastMessage`) lên HUD, kể cả khi reviewer chạy bằng agent code khác với session hiện tại; tắt HTTP `requestTimeout` mặc định 5 phút của Node.js; `ensureBroker()` tự phát hiện và nâng cấp các daemon cũ chạy nền thiếu capability này.

## 6. Nâng cấp máy đã cài / setup máy khác

1. Pull code mới nhất rồi chạy lại installer với cùng `--target` và MCP đã chọn. Ví dụ tương tác: `./install.sh --target all` (Windows: `.\install.ps1 -Target all`); non-interactive cần truyền rõ MCP, vd `./install.sh --target all --mcp all --yes` (`.\install.ps1 -Target all -Mcp all -Yes`). Nếu agent/binary/MCP đã cài đủ, có thể dùng `--skip-install` (`-SkipInstall`) để chỉ đồng bộ config + hook/plugin. Lưu ý `--yes`/`-Yes` dùng bộ MCP mặc định, không đọc lại lựa chọn cũ, nên phải truyền `--mcp`/`--memorix` nếu máy đang chọn MCP không mặc định. Installer vẫn copy các file máy khác (hooks, HUD, DSH local plugin) và merge config theo cơ chế giữ giá trị user.
2. Không cần sửa tay `review-gate.json`, `settings.json` hay `autoCompactEnabled`; template không ép các giá trị này. Các thay đổi watchdog/HUD nằm trong code hook nên tự có sau khi installer copy.
3. Nếu máy đang chạy DSH/agent có ACP broker cũ từ trước: broker quá cũ thiếu capability (protocol <8 hoặc thiếu `progressTrackerConfig`) bị `ensureBroker()` nhận diện `outdated` và tự thay bằng broker mới; riêng broker đã có protocol 8 + đủ capability nhưng chạy code trước bản cập nhật này (chưa có liveness `$/ping`) vẫn có thể được tái sử dụng nếu còn sống, nên restart agent/DSH hoặc chờ idle 20–60 phút để chắc chắn nạp code mới. HUD cache kiểu cũ (`requestMode: "api"`) tự bị bỏ qua khi render lại.
4. Kiểm tra sau khi cài: `./install.sh --target all --doctor --json` (Windows: `.\install.ps1 -Target all -Doctor -Json`). Các agent chưa cài (`goose`, `roo-code` trên máy hiện tại) sẽ báo thiếu file/binary là bình thường; cài binary/extension của chúng rồi chạy lại installer nếu muốn dùng.
5. Máy khác không cần cấu hình thêm env cho các thay đổi này: `CLAUDE_CODE_THINKING_DISPLAY=summarized` và liveness `$/ping` được áp dụng nội bộ cho reviewer; có thể override bằng env nếu muốn.

