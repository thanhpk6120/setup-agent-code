# Orchestrator nâng cấp: role cấu hình agent/model, failover bền, handoff context, warm cache

> Trạng thái: **ĐÃ TRIỂN KHAI Phase 1–3 (code + test); Phase 0 đồng bộ bản cài xong, spike TTL chưa chạy** (2026-12-27).
> Phạm vi: `orchestrator/` (daemon + config + mcp-server + prompts), `orchestrator/orchestrator.json`, test.
>
> **Ghi chú triển khai:**
> - Đã có: `roles.<role>.candidates[{agent, model, effort}]` (model bắt buộc, `"inherit"` cho default; role cũ tương thích ngược), sticky `(hostSessionToken, role, workspaceRoot)` lưu `sticky.json`, failover xoay vòng đủ 1 vòng + `ALL_AGENTS_FAILED` + `attempts[]`, handoff packet (task + attempts + file đã đổi + partial output + tool gần nhất), role readonly kiểm tra worker definition, warm scheduler 1 timer/1 warm đồng thời/giới hạn giờ/tiến trình/backoff/không tính warm vào `maxRounds`, MCP `role` nhận role tùy chỉnh.
> - Test: `tests/orchestrator.test.mjs` 18/18 pass; full suite `npm test` (2026-12-27): 513 tests, 510 pass, 2 skip, 1 fail ngoài phạm vi orchestrator (`tests/memorix-wrapper.test.mjs` — SSE error code -32001 vs -32000; chạy riêng lẻ pass, có dấu hiệu flaky khi chạy đầy đủ); các test orchestrator đều pass trong lần chạy đầy đủ.
> - Giới hạn test: `maxHours` và `maxConcurrentWarm` chưa có test hồi quy riêng (`maxHours` bị clamp tối thiểu 0.01 giờ = 36s; `maxConcurrentWarm` clamp tối thiểu 1); các guard `enabled:false`, active-job yield, `maxWarmRounds`, `maxWarmSessions`, `minFreeMemMB`, backoff timing đã có test.
> - Bản cài `~/.claude/orchestrator/` đã đồng bộ code; **`orchestrator.json` bản cài được installer giữ nguyên** (role legacy 1 candidate `claude`, còn `CODEX_CONFIG.approval_policy: "never"`) → muốn dùng candidates/warm đầy đủ trên máy cần cập nhật config bản cài (ví dụ `--force`, có backup) hoặc sửa tay.
> - Spike TTL cache thực tế từng agent chưa chạy; `warmCache` đã được người dùng bật (`enabled: true`) với profile duy nhất `claude` (TTL 5 phút, warm 3.5 phút, tối đa 8 giờ, `maxWarmRounds: 120`) — giá trị là placeholder, cần đo lại TTL thực tế và thêm profile cho agent khác trước khi bật agent đó; tắt bằng `warmCache.enabled: false`.

---

## 0. Mục tiêu và không mục tiêu

### Mục tiêu

1. **Hành vi điều phối nằm trong daemon/config, không phụ thuộc skill hay model host nhớ lệnh.** Skill chỉ còn là gợi ý, không phải nguồn thực thi.
2. **Role cấu hình rõ agent + model** sẽ dùng cho role đó; một agent có thể đóng nhiều role bằng nhiều phiên ACP riêng (tách context, tránh phình context), đổi model theo role hoặc giữ nguyên model.
3. **Failover tự động trong daemon:**
   - Giao việc cho agent thất bại → chuyển sang agent kế tiếp.
   - Đã chuyển thành công sang agent X → **sticky**: các job sau cùng host session + role + workspace dùng lại X và **giữ nguyên phiên** của X.
   - X lỗi tiếp → chuyển agent kế tiếp, **xoay vòng đủ 1 vòng qua toàn bộ danh sách candidate** (kể cả agent đã từng lỗi trước đó). Chỉ khi cả 1 vòng không ai chạy được mới dừng và báo lỗi tổng hợp về host.
   - Khi đổi agent giữa chừng phải **chuyển context/session-đang-xử-lý** để luồng công việc liên tục.
4. **Giữ ấm cache tự động** (không chờ người dùng), kéo dài tối đa theo cơ chế cache từng agent, đồng thời **không chiếm tài nguyên** (máy yếu không đơ).
5. **Không làm chậm việc đơn giản, không kéo dài việc phức tạp**: giữ direct cho việc nhỏ, 1 job/workspace, không thêm round-trip không cần thiết.

### Không mục tiêu

- Không viết lại Review Gate; không thay `advisor-readonly`.
- Không triển khai worktree song song trong đợt này (giữ tuần tự 1 write job/workspace).
- Không migrate phiên ACP giữa các agent khác nhau (không khả thi về giao thức — xem §2.3.4).
- Không thêm giao diện/TUI mới.

---

## 1. Hiện trạng (đã kiểm chứng trong code)

| Hạng mục | Hiện tại | Vị trí |
|---|---|---|
| Role mặc định | `implement`, `research`, `plan` | `config.mjs:33-37` |
| Role tùy chỉnh | Cho phép thêm key vào `config.roles`; daemon validate theo `getRoles` | `config.mjs:189-191`, `daemon.mjs:861-864` |
| Giới hạn role ở MCP | Tool `orchestrate_dispatch` enum cứng `implement \| research \| plan` | `mcp-server.mjs:104` |
| Trường trong role | Chỉ `agent` (tên worker definition như `orchestrator-worker`/`orchestrator-researcher`) + `permissionProfile` | `orchestrator.json:68-72` |
| Chọn agent | Không truyền `agent` → agent enabled đầu tiên (`claude`) | `config.mjs:274-295` |
| Model theo role | Chưa có; chỉ có `dispatch(model, effort)` từng lần hoặc `agents.<name>.model` | `mcp-server.mjs:111-112`, `config.mjs` |
| Failover/routing | Không có trong daemon (chỉ có trong design doc) | grep `orchestrator/` = 0 |
| Sticky agent | Không có | — |
| Session reuse | Key gồm `hostSessionToken, agent, model, effort, workerAgent, role, permissionProfile, workspaceRoot, worktreeId, policyHash, mcpHash, contractVersion`; điều kiện: reuse bật, process mở, `rounds < 20`, idle < 30 phút | `daemon.mjs:501-521`, `daemon.mjs:1177` |
| Trạng thái phiên | Chỉ map trong bộ nhớ daemon; daemon tự thoát khi không còn job/session | `daemon.mjs:1171-1172` |
| Job | Async, 1 job/workspace, snapshot trước/sau, marker cho RG | `daemon.mjs:786-813` |
| Context worker khi lỗi | Chỉ lấy snapshot workspace + thông báo lỗi; chưa lưu partial output/progress của worker | `daemon.mjs:711-735` |
| Health/cooldown | Quota → cooldown 30 phút; auth → 120 phút; spawn/protocol lỗi đếm tới ngưỡng 3; job sau fail nhanh `AGENT_UNAVAILABLE` | `daemon.mjs:438-453`, `daemon.mjs:602-623` |
| Bản cài hiện tại | Lệch repo 4 file (`config.mjs`, `daemon.mjs`, `permission-policy.mjs`, `orchestrator.json`) | đã kiểm tra 2026-12-27 |

**Hệ quả:**
- Muốn agent không phải `claude` phải truyền `agent` ở từng lần gọi — không deterministic.
- Khi agent lỗi, job dừng; host phải tự xử lý. Không giữ phiên/context sang agent khác.
- Chưa có cơ chế warm cache; daemon thoát khi rảnh.

---

## 2. Thiết kế

### 2.1 Role schema: agent + model theo role

Tên `agent` hiện trong `roles.*` thực chất là **worker definition** (file agent của worker). Để tránh nhầm với coding agent (`claude`, `codex`, …), schema mới:

```json
"roles": {
  "implement": {
    "workerAgent": "orchestrator-worker",
    "permissionProfile": "workspace-write",
    "candidates": [
      { "agent": "claude", "model": "claude-opus-5-6", "effort": "high" },
      { "agent": "codex",  "model": "gpt-5.4" },
      { "agent": "omp",    "model": "inherit" }
    ]
  },
  "research": {
    "workerAgent": "orchestrator-researcher",
    "permissionProfile": "readonly",
    "candidates": [
      { "agent": "antigravity", "model": "byom/claude-sonnet-5" },
      { "agent": "claude",      "model": "claude-sonnet-5-6" }
    ]
  },
  "plan": {
    "workerAgent": "orchestrator-researcher",
    "permissionProfile": "readonly",
    "candidates": [
      { "agent": "antigravity", "model": "byom/claude-sonnet-5" },
      { "agent": "codex",       "model": "gpt-5.4" }
    ]
  }
}
```

Quy tắc:

- **`candidates[0]` là chính**, phần còn lại là fallback theo thứ tự. Mỗi candidate **bắt buộc có `agent` và `model`**; `model: "inherit"` là giá trị rõ ràng để dùng default của agent đó (không bỏ trống mơ hồ).
- Validate khi load config: role phải có ít nhất 1 candidate; `agent` phải tồn tại; `model` là chuỗi không rỗng; candidate có agent `enabled !== false` bị lọc bỏ (role fail khi không còn candidate enabled). Role readonly chỉ fallback trong agent có worker definition `orchestrator-researcher`; candidate thiếu definition bị coi là unavailable và skip sang candidate kế tiếp (failover), không abort cả job.
- **Tương thích ngược:** role cũ `{ agent, permissionProfile }` (không có `candidates`) tự suy ra `candidates: [{ agent: <agent mặc định đầu tiên enabled>, model: "inherit" }]`; key cũ `agent` hiểu là `workerAgent`. Ghi cảnh báo deprecation trong doctor/health.
- `dispatch` vẫn có thể truyền `agent`/`model`/`effort` để override từng job (dùng như candidate đầu cho riêng job đó, không ghi đè sticky).
- **Role tùy chỉnh:** daemon đã chấp nhận role bất kỳ có trong `config.roles`. Cần bỏ enum cứng ở `mcp-server.mjs:104` → đổi thành `type: 'string'` kèm mô tả; validation vẫn ở daemon (`daemon.mjs:861`). Khi đó thêm role mới chỉ cần sửa `orchestrator.json`.
- **Một agent nhiều role:** không cần cơ chế mới. `role` đã nằm trong session key (`daemon.mjs:508`) nên cùng `claude` chạy `plan` và `implement` sẽ có 2 phiên ACP riêng, context tách biệt. Model theo role chỉ là chọn model trong candidate; tạo phiên mới (đúng ý: đổi model/role thì tách context).
- **Session key hash:** `model` + `role` + `agent` vẫn nằm trong key nên đổi candidate/model tự động sinh phiên mới đúng context. Không cần đổi `canonicalSessionKey`.

### 2.2 Multi-role trên một agent

- Đã đạt bằng thiết kế hiện tại (role trong key). Bổ sung phần cấu hình + tài liệu.
- Không đổi model nếu muốn dùng chung model: mọi candidate cùng `model` → cùng provider cache tiềm năng, vẫn tách context theo role.
- Cảnh báo hiệu năng: mỗi role là một phiên riêng → thêm 1 lần khởi tạo khi dùng role mới. Chỉ gọi `plan`/`research` khi task thực sự cần (giữ direct cho việc nhỏ — skill chỉ là gợi ý, daemon không ép plan).

### 2.3 Failover tự động: sticky, xoay vòng đủ 1 vòng, handoff context

#### 2.3.1 Trạng thái sticky

Thêm store trong daemon (persist ra file state cùng `daemon.json` hoặc file riêng `sticky.json` trong cache dir):

```
stickyKey = (hostSessionToken, role, workspaceRoot)
stickyValue = { agent, model, effort, updatedAt, lastTaskId }
```

- Khi job thành công với candidate C → `sticky[stickyKey] = C`.
- Job mới cùng `stickyKey` không truyền `agent/model/effort` → khởi đầu ở C (thay vì `candidates[0]`).
- Sticky được **giữ nguyên** khi agent lỗi trong 1 job nhưng một candidate khác thành công → sticky = candidate thắng cuối.
- Nếu cả vòng fail → giữ sticky cũ và trả lỗi tổng hợp (host quyết định reset bằng `orchestrate_health action=reset` hoặc gọi lại với candidate khác).
- Sticky vô hiệu khi: candidate không còn trong config (đổi config/role), `permissionProfile`/`workerAgent` của role đổi (policyHash đổi), host session kết thúc (dọn theo host token stale), hoặc agent bị `enabled: false`.
- **Giữ nguyên phiên khi đã fallback sang X:** vì session key gồm `agent + model + role`, job sau với sticky X sẽ `getOrCreateSession` đúng phiên X đang sống (nếu chưa quá `maxRounds`/idle) → `reused: true`. Đây là phần "giữ nguyên phiên của agent đó".
- Sticky scope: `hostSessionToken` theo Claude session id → mỗi cuộc chat có sticky riêng; đảm bảo không đổi agent giữa các chat khác nhau.

#### 2.3.2 Thứ tự candidate và xoay vòng

Candidate list của job = `candidates` của role (sau khi resolve sticky):

1. Nếu job có `agent`/`model`/`effort` truyền từ host → candidate đầu tiên là override này, sau đó là các candidate của role (loại trùng nếu trùng cả agent+model).
2. Nếu không có override → bắt đầu tại sticky (nếu hợp lệ), nếu chưa có sticky → `candidates[0]`.
3. Xoay vòng tròn theo thứ tự trong danh sách. **Mỗi job thử tối đa đúng 1 vòng = số candidate**: mỗi candidate tối đa 1 lần trong job đó, thứ tự bắt đầu từ candidate vừa thất bại rồi kế tiếp, quấn vòng về trước.
4. Không loại trừ vĩnh viễn agent từng lỗi: nếu nó nằm trong danh sách và còn trong vòng, vẫn được thử lại (đúng yêu cầu "xoay vòng đủ 1 vòng kể cả agent trước đó đã failed"). Agent đang cooldown/circuit open vẫn được tính là 1 lần thử thất bại nhanh (`AGENT_UNAVAILABLE`, không spawn) — nếu hết vòng mà tất cả đều fail → dừng và báo lỗi tổng hợp.
5. **Khi nào đổi agent:** mọi lỗi agent cấp job (`AGENT_QUOTA`, `AGENT_AUTH_REQUIRED`, `ACP_STALLED`, `ACP_TIMEOUT`, `ACP_PROTOCOL_ERROR`, `ACP_SPAWN_ERROR`, `ACP_ERROR`, `AGENT_UNAVAILABLE`, candidate readonly thiếu worker definition, lỗi nội bộ worker). **Không** đổi khi: host chủ động `cancel`, `ROLE_CONFIG` ở cấp cấu hình role/candidate (ví dụ role/candidate không resolve được), job đã bị huỷ, hoặc hết 1 vòng.
6. Sau khi thử hết 1 vòng không thành công → job `failed` với:
   ```json
   {
     "code": "ALL_AGENTS_FAILED",
     "message": "All candidate agents failed for role implement",
     "attempts": [
       { "agent": "claude", "model": "claude-opus-5-6", "code": "AGENT_QUOTA", "message": "..." },
       { "agent": "codex",  "model": "gpt-5.4",       "code": "ACP_SPAWN_ERROR", "message": "..." }
     ],
     "retryable": false,
     "hint": "Kiểm tra health/cooldown từng agent, chạy orchestrate_health action=reset sau khi khắc phục."
   }
   ```
   Đây là "báo lỗi về agent chính".

#### 2.3.3 Handoff context khi đổi agent giữa job

Thực tế ACP: phiên (`sessionId`) thuộc process của agent đó, **không thể chuyển sessionId sang agent khác**. Cách giữ luồng liên tục:

1. **Tái sử dụng phiên sẵn có của agent đích** (nếu đã từng dùng cho cùng role/workspace/host): session key trùng → `reused: true`, agent đích đã có lịch sử của chính nó.
2. **Chuyển context qua handoff packet** trong prompt của lần thử kế tiếp. Daemon cần thu thập được:
   - Task gốc, `acceptance`, `context` (đã có).
   - **Partial output/progress của worker lỗi** — hiện daemon chưa lưu. Cần bổ sung ở `OrchestratorAcpClient`/`AcpStdioClient`: lưu phần text cuối cùng nhận được, tên tool/update gần nhất, lỗi cuối (bounded, ví dụ 4–8 KB) trên job (`job.progress`), cập nhật qua `onUpdate` và giữ cả khi prompt ném lỗi.
   - Danh sách `changedFiles`/`deletedFiles` đã sửa (từ snapshot sau lỗi) + ghi chú snapshot incomplete nếu có.
   - Lịch sử các attempt trước (agent/model/lỗi).
   - Hướng dẫn: kiểm tra trạng thái workspace hiện tại trước khi sửa (`git status`/`git diff` được phép), tiếp tục thay vì làm lại từ đầu, không revert thay đổi trước nếu không thấy sai, báo rõ nếu bị chặn.
3. Handoff đặt ở **cuối prompt** sau phần `Task/Acceptance/Context` ổn định để không phá prefix cache của phiên mới.
4. Nếu candidate kế tiếp là agent đã có phiên sống: gửi handoff như một prompt mới trong phiên đó (giữ cache/context của agent đó); nếu chưa có → tạo phiên mới với prompt kèm handoff.
5. Ghi `job.attempts`, `job.activeCandidate`, `job.handoffApplied`; marker Review Gate vẫn ghi một lần ở cuối job (không ghi theo từng attempt) để không kích hoạt review trùng.

**Rủi ro cần chấp nhận có kiểm soát:** đổi agent giữa chừng khi workspace đã có thay đổi dở dang có thể gây sửa đè. Giảm thiểu: handoff liệt kê chính xác file đã đổi + hướng dẫn agent sau kiểm tra diff trước; snapshot baseline cho attempt mới được lấy lại để `changedFiles` cuối cùng phản ánh đúng toàn bộ thay đổi của job; Review Gate review kết quả cuối.

#### 2.3.4 Giới hạn kỹ thuật (phải nêu rõ)

- Không có ACP API để di trú `sessionId`/conversation state giữa 2 agent khác nhau; "giữ nguyên session/context" = **reuse phiên của agent đích nếu có + handoff packet**.
- Cache prefix của agent mới sẽ lạnh ở lần đầu; các lần sau (sticky) mới nóng.
- Readonly role chỉ fallback trong các agent có `orchestrator-researcher`; candidate thiếu definition bị skip (ghi attempt `ROLE_CONFIG`) và chuyển candidate kế tiếp; nếu mọi candidate đều fail thì job trả `ALL_AGENTS_FAILED`/`ROLE_CONFIG` theo đúng vòng failover.

### 2.4 Warm cache scheduler (tự động, dài hạn, tiết kiệm tài nguyên)

#### 2.4.1 Phase 0 spike bắt buộc (đo trước khi chốt default)

Không giả định TTL/cách warm cho từng agent — cần đo thực tế qua ACP adapter:

- Xác định TTL prompt cache thực tế từng agent (`claude`, `codex`, `antigravity`, `omp`, `opencode`) và agent có mở cờ extended cache (ví dụ Claude extended cache 1h nếu adapter/env hỗ trợ).
- Kiểm tra ACP response có trả usage/cached-token không (để xác nhận warm có tác dụng); nếu không có, đo gián tiếp qua latency/usage provider logs.
- Xác định warm prompt tối thiểu có thực sự làm mới cache hay không, và chi phí mỗi lần warm.
- Kết quả ghi vào `docs/orchestrator-upgrade-plan.md` (mục cập nhật) hoặc profile mặc định trong config.

#### 2.4.2 Cơ chế

- Mỗi agent có profile cấu hình (default suy ra từ spike):
  ```json
  "warmCache": {
    "enabled": true,
    "maxWarmSessions": 1,
    "maxConcurrentWarm": 1,
    "minIntervalSeconds": 60,
    "hostActiveMinutes": 120,
    "agents": {
      "claude": { "enabled": true, "ttlMinutes": 5, "warmIntervalMinutes": 3.5, "maxHours": 8 },
      "codex":  { "enabled": true, "ttlMinutes": 10, "warmIntervalMinutes": 7, "maxHours": 4 },
      "antigravity": { "enabled": false, "ttlMinutes": 5, "warmIntervalMinutes": 4, "maxHours": 4 }
    }
  }
  ```
  (giá trị trên là placeholder; chốt sau spike).
- **Điều kiện eligible** của một session: `sessionReuse.enabled`, client còn mở, agent `enabled`, agent không cooldown/circuit, không có job `starting/running/waiting_permission` trên daemon (ưu tiên job thật), host session còn active (`host-pointer` tươi trong `hostActiveMinutes`), chưa quá `maxHours` kể từ lần dùng thật gần nhất/hoặc từ `createdAt`, session nằm trong tập được chọn theo `maxWarmSessions` (ưu tiên sticky/mới dùng gần nhất).
- **Lịch chạy:** một timer duy nhất toàn daemon, đặt `setTimeout` tới `nextDueAt` gần nhất — **không polling**; khi đến hạn, gọi tuần tự tối đa `maxConcurrentWarm` warm request (mặc định 1). Bỏ qua nếu có job thật vừa được dispatch (job ưu tiên trước).
- **Warm prompt:** cố định, ngắn, ổn định prefix (`"Warm-up check: reply with OK only."`), gửi qua đúng client/session đang giữ; **không tính vào `sessionReuse.maxRounds`** (đếm riêng `warmRounds`, cap `maxWarmRounds` mặc định 120 để chắn phình context); cập nhật `lastWarmAt`, `lastUsedAt` chỉ cho mục đích chọn lịch (không reset idle timeout mãi mãi theo nghĩa vô hạn — giới hạn bởi `maxHours`).
- **Thất bại warm:** backoff nhân đôi interval (tối đa 4×), ghi lỗi vào health agent nếu là quota/auth; không retry dồn.
- **Máy yếu:** mặc định `maxWarmSessions: 1`, `maxConcurrentWarm: 1`, `minIntervalSeconds: 60`; guard optional `minFreeMemMB` (bỏ qua warm nếu `os.freemem()` dưới ngưỡng); không spawn thêm process (chỉ dùng phiên đã có); stop toàn bộ warm khi `enabled: false` hoặc host hết active. Không có vòng lặp busy.
- **Daemon sống lâu hơn:** hiện daemon tự thoát khi `sessions.size === 0`; cần sửa điều kiện exit để không thoát khi còn session eligible warm (trong `maxHours`), vẫn thoát bình thường khi warm tắt/hết hạn.
- **Opt-out:** `warmCache.enabled: false` hoặc theo agent; doctor/health hiển thị trạng thái warm (`lastWarmAt`, `nextWarmAt`, `warmRounds`).
- **TTL dài nhất:** ưu tiên bật extended cache nếu agent hỗ trợ (spike xác nhận) vì vừa kéo dài TTL vừa giảm tần suất warm → rẻ hơn nhiều về token. Nếu không, dùng TTL mặc định với `warmIntervalMinutes ≈ 0.7 × ttl`.

### 2.5 Không làm giảm hiệu năng / không làm việc đơn giản phức tạp

- Việc đơn giản vẫn do host làm trực tiếp; daemon không tự chèn `plan` trước `implement`. Chỉ cấu hình role + sticky/failover/warm là mặc định chạy nền khi được bật.
- Failover chỉ kích hoạt khi lỗi ≥1 agent; job bình thường không thêm round-trip.
- Warm scheduler chạy trên timer riêng, nhường việc thật (skip khi có job), tối đa 1 request/timer tick.
- Giữ 1 job/workspace; không mở worktree song song.
- Mọi thay đổi đều tương thích ngược: config cũ (không có `candidates`, không có `warmCache`) chạy như hiện tại.

---

## 3. Cấu hình mẫu đầy đủ (draft)

```json
{
  "version": 1,
  "enabled": true,
  "roles": {
    "implement": {
      "workerAgent": "orchestrator-worker",
      "permissionProfile": "workspace-write",
      "candidates": [
        { "agent": "claude", "model": "claude-opus-5-6", "effort": "high" },
        { "agent": "codex",  "model": "gpt-5.4" },
        { "agent": "omp",    "model": "inherit" }
      ]
    },
    "research": {
      "workerAgent": "orchestrator-researcher",
      "permissionProfile": "readonly",
      "candidates": [
        { "agent": "antigravity", "model": "byom/claude-sonnet-5" },
        { "agent": "claude",      "model": "claude-sonnet-5-6" }
      ]
    },
    "plan": {
      "workerAgent": "orchestrator-researcher",
      "permissionProfile": "readonly",
      "candidates": [
        { "agent": "antigravity", "model": "byom/claude-sonnet-5" },
        { "agent": "codex",       "model": "gpt-5.4" }
      ]
    }
  },
  "failover": {
    "enabled": true,
    "maxAttemptsPerJob": "candidates",
    "handoffEnabled": true,
    "handoffMaxChars": 6000
  },
  "sessionReuse": {
    "enabled": true,
    "maxRounds": 20,
    "idleTimeoutMinutes": 30,
    "sticky": true
  },
  "warmCache": {
    "enabled": true,
    "maxWarmSessions": 1,
    "maxConcurrentWarm": 1,
    "minIntervalSeconds": 60,
    "hostActiveMinutes": 120,
    "agents": {
      "claude": { "enabled": true, "ttlMinutes": 5, "warmIntervalMinutes": 3.5, "maxHours": 8 }
    }
  }
}
```

Các giá trị warm là placeholder sau spike.

---

## 4. Phân pha triển khai

### Phase 0 — Đồng bộ & khảo sát
- Chạy lại `npm run install:orchestrator` để đồng bộ bản cài (hiện lệch 4 file, gồm `CODEX_CONFIG.approval_policy: never`).
- Spike TTL cache/warm cho 5 agent qua ACP; ghi kết quả + chốt default `warmCache.agents.*`.
- Kiểm tra role tùy chỉnh có chạy end-to-end không khi bỏ enum ở MCP.

### Phase 1 — Role schema + model theo role + sticky session
- `config.mjs`: parse/validate `roles.<role>.candidates` (agent bắt buộc, model bắt buộc/`inherit`), backward compat role cũ, helper `resolveRoleCandidates(config, role, {sticky, override})`.
- `mcp-server.mjs`: `role` nhận chuỗi bất kỳ (validate ở daemon).
- `daemon.mjs`: lưu sticky (`sticky.json` trong cache dir, atomic ghi), chọn candidate đầu theo sticky/override, cập nhật sticky khi job `done`; dùng session key hiện có để tái sử dụng phiên của agent sticky.
- Test: role candidate đúng agent/model; đổi model/role tạo phiên mới; sticky giữ phiên agent đã chọn giữa các job; role readonly chỉ nhận researcher.

### Phase 2 — Failover xoay vòng + handoff context
- `acp-client.mjs`/`daemon.mjs`: thu thập partial output/progress bounded khi worker lỗi; `buildHandoffPrompt()`.
- `daemon.mjs`: vòng failover trong `runJob` (tách thành attempt loop), xoay vòng đủ 1 vòng, `attempts[]`, lỗi tổng hợp `ALL_AGENTS_FAILED`, không đổi agent khi `cancel` hoặc `ROLE_CONFIG` cấp cấu hình (candidate readonly thiếu definition được coi là unavailable và skip); snapshot/cấu trúc lại `changedFiles` theo tổng job; marker ghi 1 lần.
- Tôn trọng health cooldown/circuit: candidate cooldown fail nhanh và vẫn tính trong vòng.
- Test: quota → candidate kế tiếp; sticky success; lỗi liên tiếp xoay đủ 1 vòng; tất cả fail → `ALL_AGENTS_FAILED` + attempts; handoff chứa changed files + partial output; cancel không failover; agent cooldown trong vòng.

### Phase 3 — Warm cache scheduler
- `config.mjs`: schema `warmCache` + validate.
- `daemon.mjs`: scheduler 1 timer, chọn session eligible, warm prompt qua client, counters `warmRounds`, backoff, giới hạn `maxWarmSessions`/`maxConcurrentWarm`/`maxHours`/`minIntervalSeconds`/`minFreeMemMB`; sửa điều kiện daemon idle-exit.
- Test: timer không chạy khi có job active; không vượt `maxWarmSessions`; không đếm warm vào `maxRounds`; backoff khi lỗi; dừng sau `maxHours`; tắt khi `enabled:false`.

### Phase 4 — Cài đặt/mặc định, tài liệu, kiểm thử e2e
- Cập nhật `orchestrator/orchestrator.json` mẫu, installer giữ custom config, doctor/health hiển thị sticky + warm state.
- Cập nhật skill `orchestrate` (chỉ mô tả, không bắt buộc), README/design docs.
- Chạy `tests/orchestrator.test.mjs` + e2e với ít nhất 2 agent thật (failover thật, sticky, warm).

---

## 5. Tiêu chí nghiệm thu

1. Đổi `roles.implement.candidates` trong config → dispatch không truyền `agent` chạy đúng agent+model của candidate đầu; không phụ thuộc skill/host model.
2. Agent đầu lỗi (giả lập quota/spawn) → job tự chạy agent kế tiếp, kết quả `done`; `job.attempts` ghi rõ 2 lần; sticky chuyển sang agent thắng.
3. Dispatch tiếp theo cùng host session + role → dùng agent thắng, `reused: true` nếu phiên còn sống (giữ nguyên phiên).
4. Agent thắng lỗi tiếp → xoay sang agent kế; nếu đi hết 1 vòng (gồm cả agent từng lỗi trước) mà không ai chạy được → job `failed` với `ALL_AGENTS_FAILED` + `attempts`, host nhận lỗi.
5. Handoff: khi agent đổi giữa job, prompt cho agent mới có task + partial output + danh sách file đã sửa; `changedFiles` cuối phản ánh toàn bộ thay đổi của job.
6. Warm cache tự chạy không cần người dùng khi có session eligible; ≤1 warm/concurrent; không chạy khi có job active; không vượt giới hạn giờ; tắt được bằng config; daemon không thoát khi còn session warm.
7. Config cũ không có `candidates`/`warmCache` vẫn chạy đúng hành vi hiện tại; toàn bộ test cũ pass.
8. Việc đơn giản không bị thêm bước `plan`/failover/warm vào đường xử lý trực tiếp của host.

---

## 6. Rủi ro và quyết định cần chốt

| Rủi ro | Mức | Giảm thiểu |
|---|---|---|
| Failover khi workspace đã sửa dở → agent mới sửa đè | Trung bình | Handoff nêu file đã đổi + yêu cầu kiểm tra diff trước; review gate ở cuối; có thể thêm opt-out `failover.onDirtyWorkspace: false` nếu thực tế gây hỏng |
| Warm ping làm phình context / tốn token | Trung bình | Warm prompt tối thiểu; cap `maxWarmRounds`/`maxHours`; chỉ 1 session; ưu tiên extended cache để giảm tần suất |
| TTL/cách warm khác nhau, chưa rõ per agent | Trung bình | Phase 0 spike; default `enabled` theo agent chỉ bật khi có bằng chứng; còn lại tắt |
| Sticky ghim agent chết | Thấp | Sticky vô hiệu khi candidate bị xoá/disabled; failover vẫn chạy khi sticky lỗi; health reset |
| Daemon sống lâu do warm gây tốn RAM | Thấp | 1 session, 1 process sẵn có; giới hạn `maxHours`; guard free mem; opt-out |
| Xoay vòng gọi lại agent đang cooldown gây chậm | Thấp | Cooldown trả lỗi tức thì (không chờ spawn), vẫn tính trong vòng |
| Context handoff dài vượt giới hạn | Thấp | Cắt bounded `handoffMaxChars` |

**Quyết định mặc định đề xuất (cần user xác nhận trước khi code):**
- Sticky scope = `(hostSessionToken, role, workspaceRoot)`; persist qua restart.
- `model` trong candidate bắt buộc (dùng `"inherit"` nếu muốn default của agent).
- Role readonly chỉ fallback trong agent có `orchestrator-researcher`.
- Warm mặc định: bật theo agent sau khi spike; `maxWarmSessions: 1`, `maxConcurrentWarm: 1`, `maxHours: 8` (Claude) / 4 (khác), tắt ở agent chưa có bằng chứng warm hiệu quả.
- Mặc định vẫn 1 job/workspace; worktree song song để đợt sau.
