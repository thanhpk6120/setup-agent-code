# Kế hoạch: Review Gate — budget-aware, progress-aware, fail-closed

> Trạng thái: **đã triển khai code + tests**; auto-history throughput/worker scaling chưa bật (xem §7).
> Phạm vi: 5 CLI hooks (Claude Code, Codex CLI, Antigravity CLI, OMP, OpenCode) + shared backend (ACP/Orca) + DSH plugin + docs/tests.

## 1. Mục tiêu

1. Không để một lần review treo tiêu tốn 30 phút (`timeoutSec` mặc định 1800s) rồi fail không fallback.
2. Stall/treo được phát hiện theo **tiến độ có nghĩa** (reads/file mới/tool call/thinking/output tokens), không phải "có byte là reset".
3. Cảnh báo sớm ở 70% attempt budget để main agent/người dùng/HUD biết trước.
4. Scope lớn được tự động thu nhỏ **có kiểm soát**: giảm context phụ trước, giữ 100% diff; vượt budget mới shard theo ưu tiên; còn lại khai báo `partial` + fail-closed.
5. Mỗi attempt có budget hữu hạn + phần dự phòng fallback; không attempt nào ăn hết 30 phút.
6. Giữ tương thích ngược với checkpoint/packet cũ và hành vi single-pass khi diff nhỏ.

## 2. Quyết định đã chốt

| # | Hạng mục | Giá trị chốt |
|---|---|---|
| 1 | `progressStallSec` (plateau không tiến độ có nghĩa) | **120s**; tool grace `2× = 240s`; tool-loop 4 lần cùng signature trong 120s; riêng ACP probe `$/ping` khi hết plateau, adapter còn sống thì gia hạn (không kill oan model đang thinking) |
| 2 | `ttftTimeout` (không có event đầu tiên) | **120s** |
| 3 | Attempt timeout | **1800s** single-pass, **1800s** mỗi shard (mặc định dùng trọn budget 30 phút khi còn tiến độ; cấu hình lại qua `attemptTimeoutSec` / `shardAttemptTimeoutSec`); luôn `min(cap, remainingBudget − reserve)` |
| 4 | `fallbackReserveRatio` | **0.25** tổng budget; floor **180s**; cap 50%; = 0 khi không còn model/backend fallback |
| 5 | Coverage rounds | `maxBatchesPerRun = 2`; `maxPartialStopBlocks = 1`; checkpoint lưu `reviewed/deferred/round` |
| 6 | Shard sizing | **Adaptive hoàn toàn** (không fix số file/char); clamp an toàn 8k–120k chars; file đơn lẻ vượt budget được tách theo hunk/line range (`extractFileDiffMap` + `restrictChangesToShard`), mỗi shard chỉ nhận diff hunk của mình |
| 7 | Cảnh báo sớm | **70%** effective attempt budget; dedupe 1 lần/attempt; ghi warning event + stderr (+ live state ở Claude/Antigravity/OpenCode/OMP) |
| 8 | Partial Stop hook | Block có giới hạn rồi fail-open cảnh báo rõ `INCOMPLETE — reviewed X/N; deferred ...`; `OK — no issues` trên coverage <100% bị downgrade thành invalid |
| 9 | DSH | **Áp dụng đầy đủ**, test thật kỹ (unit + integration + e2e thực tế) |
| 10 | Antigravity `--print-timeout` | Giữ **1800** (budget nội bộ tự quản); không nới validation Stop hook AGY |
| 11 | Tổng timeout mặc định | Giữ **1800s** (hard timeout runner mặc định `timeoutSec + 10s` = 1810s; override qua `review-gate.json`/env) |

## 3. Thiết kế chi tiết

### 3.1. Shared progress tracker (module dùng chung)

Đặt trong `templates/hooks/common/review-gate-accel.mjs` (hoặc module mới `review-gate-budget.mjs` cạnh nó), dùng chung cho 5 runner CLI; ACP broker có tracker nội bộ tương đương (`_resetProgress`/`_noteToolSignature`), còn Orca dùng `waitForOrcaVerdict`.

Tín hiệu "tiến độ có nghĩa" (reset plateau):
- `reads`/unique file mới đọc
- tool call mới **khác signature** (`tool + target normalize + offset/range` nếu có)
- `thinkingTokens`/`thinkingChars` tăng
- `outputTokens`/text mới
- `step_start`/`step_finish` mới, NDJSON progress từ ACP/Orca

Không reset plateau: chunk stdout/stderr lặp, heartbeat, byte rỗng.

Watchdog:
- `progressStallSec = 120`: không tín hiệu mới → kill + record `no_meaningful_progress` → fallback model/backend.
- `ttftTimeout = 120`: chưa có event đầu tiên sau khi process/session sẵn sàng (loại trừ spawn + ACP `session/new` handshake) → kill + `no_first_progress`.
- ACP liveness-aware: khi hết plateau/TTFT, broker gửi JSON-RPC `$/ping` tới adapter; nếu adapter trả lời (kể cả `-32601 method not found`) thì process còn sống, coi như model đang thinking/chờ provider và gia hạn thay vì kill oan; chỉ kill khi ping timeout hoặc process exit/error. Adapter Claude nhận `CLAUDE_CODE_THINKING_DISPLAY=summarized` để thinking stream `agent_thought_chunk` làm tín hiệu tiến độ thật; hard attempt timeout + fallback reserve vẫn là chốt cuối.
- `toolLoop`: 4 lần cùng signature trong 120s → kill + `repeated_tool_loop`.
- Tool đang chạy (`tool_start` có, `tool_end` chưa) được grace 240s trước khi tính plateau.
- Live state lưu `lastActivity` + các counter (reads/thinking/output); các field `lastMeaningfulProgressAt`, `progressSignature`, `stallReason` chưa triển khai.

### 3.2. Orca backend stall watchdog

- `runViaOrca` nhận `progressStallMs` + `onProgress`; poll `orchestration worker-read`/`worker-show` (output signature) mỗi 2–5s.
- Signature/state không đổi quá N phút hoặc tool-loop → `orchestration worker-stop --dispatch <id>`, dọn lock/session, `recordWatchdogTimeout(runner, { reason: 'orca_no_progress' })`, trả lỗi model-level để `runBackendChain` fallback.
- Truyền `stallTimeoutMs` xuống cả `acpRunner` và `orcaRunner` trong `runBackendChain`.

### 3.3. Cảnh báo mốc sớm (70%)

- Tại 70% effective attempt budget: in `[Review Gate] Warning: approaching timeout (70%) ...` (stderr, 1 lần/attempt), ghi event `reason: warning_70` vào `watchdog-<runner>.json` kèm `phase`, `elapsedMs`, `warningPct`, `lastActivity`, `coverageReviewed`/`coverageTotal`, `deferredCount`; Claude/Antigravity/OpenCode/OMP có live state thì cập nhật thêm field `warning` (HUD hiện chưa render field này), Codex không có live state nên chỉ event + stderr.
- Không kill ở warning; kill thuộc stall/TTFT/hard timeout.
- Không ghi thinking text vào file, chỉ metadata.

### 3.4. Timeout/budget math

- Fix `resolveStallTimeoutMs`: bỏ điều kiện trả `0` khi `hardTimeoutMs <= 300s` (hiện làm tắt stall watchdog khi timeout nhỏ).
- Per-attempt budget:
  - `totalBudgetMs = timeoutSec * 1000` (mặc định 1800s; hard timeout runner mặc định `timeoutSec + 10s` = 1810s nếu không cấu hình `timeoutSec`)
  - `reserve = min(cap50%, max(180s, 0.25 * remainingBudget))`, `= 0` nếu không còn fallback candidate
  - `attemptBudget = min(attemptCapMs, remainingBudget - reserve)` (cap mặc định 1800s cả single-pass và shard; cấu hình được bằng `attemptTimeoutSec`/`shardAttemptTimeoutSec`)
  - Fallback attempt dùng phần `remainingBudget` còn lại (vẫn giữ reserve nếu còn candidate sau)
- Internal hard timeout phải nhỏ hơn timeout caller (Bash/Stop hook 1800s) ít nhất 15–30s để kịp kill + ghi watchdog + trả kết quả sạch.
- Cấu hình được trong `review-gate.json` cho đủ agent: `timeoutSec`, `attemptTimeoutSec`, `shardAttemptTimeoutSec`, `progressStallSec`, `ttftSec`, `toolGraceSec`, `toolLoopRepeat`, `warningThresholdPct`, `fallbackReserveRatio`, `maxBatchesPerRun`, `maxPartialStopBlocks`, `partialCoverage`; env `REVIEW_GATE_*` vẫn override.
- DSH plugin đã có `timeoutSec`; áp cùng ngữ nghĩa budget/warning/stall.

### 3.5. Adaptive scope planner (điểm 6)

Không fix cứng số file/char. Mỗi lần review, tính lại theo tình trạng thực tế:

Inputs:
- `fixedOverheadChars`: prompt template + instructions + wrapper (đo thực từ prompt đã build, ví dụ ~24k chars)
- `inlineDiffChars`, `fileCount`, weight từng file (diff chars/số hunk; bỏ generated/lock)
- `attemptBudgetMs` còn lại (sau reserve)
- `observedTokPerSec` (đọc từ arg/env `REVIEW_GATE_OBSERVED_TOK_PER_SEC`; cache lịch sử theo model chưa bật; mặc định 80 tok/s cho budget clamp 8k–120k chars, với 1800s đạt trần 120k)
- `remainingTotalBudget`, số model/backend fallback còn lại, `maxWorkers`

Công thức:
1. `promptTokenBudget = attemptBudgetSec × 0.5 × observedTokPerSec` (clamp an toàn)
2. `diffCharBudget = clamp(promptTokenBudget × 4 − fixedOverheadChars − prepackChars, 8_000, 120_000)`
3. Prepack context tự co theo `computeAdaptivePrepackBudget` (25% diff budget, clamp 4k–30k, giảm trước khi đụng diff)
4. Bin-pack file theo weight tới `diffCharBudget`, thứ tự ưu tiên:
   - liên quan `userRequest`/`taskNotes` của session (path/tên/symbol)
   - đường dẫn rủi ro: `core/`, `templates/hooks/`, `manifest/`, config/auth/security/env
   - độ lớn thay đổi
   - tie-break path (deterministic)
5. File đơn lẻ lớn hơn budget → shard riêng (hoặc split theo hunk có giữ header/context nếu cực lớn); không cắt mất nội dung.
6. `maxWorkers` adaptive (chưa bật tự động): hiện giữ theo config/env `REVIEW_GATE_MAX_WORKERS`.
7. Sau mỗi shard/round cập nhật `observedTokPerSec` (chưa bật tự động; hiện đọc từ arg/env `REVIEW_GATE_OBSERVED_TOK_PER_SEC`).
8. Nếu budget còn lại không đủ shard nhỏ nhất → dừng batch, phần còn lại vào `deferredFiles`, ghi `scope: partial`; lưu `coverage` metadata (`reviewedFiles`, `reviewedParts`, `deferredFiles`, `totalFiles`, `round`) để audit/test deterministic (clock/history cố định).

### 3.6. Partial coverage — khai báo + fail-closed

- Prompt partial: ghi rõ `scope: partial — reviewed X/N files`, `reviewedFiles`, `deferredFiles`; yêu cầu output bắt buộc:
  `PARTIAL — reviewed X/N; deferred: <files>`; không được trả `OK — no issues` khi `< N`.
- Runner/Stop hook tự tính `coverage` từ metadata shard/partial (không tin lời reviewer): reviewer trả `OK — no issues` khi coverage <100% → downgrade thành `PARTIAL — reviewed X/N; deferred ...`.
- `summarizeReviewVerdict`, render post-tool/report, Stop hook cả 5 CLI agents + DSH plugin:
  - `OK — no issues` chỉ pass khi coverage = 100%;
  - partial còn deferred: Stop hook block kèm hướng dẫn review deferred, tối đa `maxPartialStopBlocks` (mặc định 1, cấu hình tới 2); checkpoint ghi nhận để không block lặp vô hạn;
  - hết lượt: fail-open, in rõ `[Review Gate] INCOMPLETE — reviewed X/N files; deferred: ...`; main agent báo người dùng chưa review hết.
- Coverage = 100% khi mọi file thay đổi (trừ generated/lock) đã nằm trong shard review thành công; checkpoint lưu `coverage: { reviewedFiles, reviewedParts, deferredFiles, totalFiles, round }` (với file bị tách hunk, `reviewedParts` là key `file#part/total:hunkRanges`); checkpoint legacy không có coverage → coi là full (tương thích ngược).

### 3.7. Antigravity `--print-timeout`

- Giữ `--print-timeout 1800` ở lệnh CLI; không nới validation Stop hook AGY.
- Budget nội bộ (attempt cap/reserve/stall/TTFT) do runner tự quản lý.
- Cập nhật `templates/antigravity/review-gate.json` (nếu cần key mới) theo schema chung.

### 3.8. DSH

- DSH plugin (`templates/dsh/local-plugins/review-gate.js`) tham gia đầy đủ: shared progress tracker (ACP), stall/TTFT, warning 70%, timeout budget (`timeoutSec` mặc định 1800s; chỉ config đúng dạng legacy cũ `timeoutSec: 300` và không có key budget mới mới được remap trong bộ nhớ kèm log cảnh báo; config đã cài không bị ghi đè; `shardAttemptTimeoutSec` cap runtime từng vòng shard; `maxPartialStopBlocks` tường minh làm cap cứng kể cả `0`, bỏ trống thì partial steer tối đa `maxAttempts - 1` vòng; checkpoint lưu cả `reviewedParts`/`reviewedPartFiles` và invalidate phần đã đổi).
- Partial coverage: DSH flow là `agent.steer`/`maxAttempts` (khác Stop hook prompt của 5 CLI agent) → thiết kế wrapper tương ứng: kết quả partial không được coi là "OK" trong steering; giới hạn vòng; sau giới hạn fail-open cảnh báo rõ.
- Test thật: plugin load, ACP broker thật, stream progress/stall/warning/partial qua DSH profile.

## 4. Phân pha & tasks

### Phase 1 — Shared progress tracker + timeout math + warnings
- [x] Thêm module/shared helpers trong `review-gate-accel.mjs`: progress tracker (fake-clock testable), TTFT, tool-loop, warning 70%.
- [x] Sửa timeout math: `resolveStallTimeoutMs`, per-attempt budget, reserve fallback, internal < external timeout.
- [x] Áp dụng vào 5 runner: `templates/hooks/{claude,codex,antigravity}/review-gate.mjs`, `templates/hooks/omp/review-gate-run.mjs`, `templates/hooks/opencode/review-gate-run.mjs`.
- [x] Ghi warning event `warning_70` vào `watchdog-<runner>.json`; cập nhật live state field `warning` ở các runner có live state (Claude/Antigravity/OpenCode/OMP), Codex chỉ event + stderr (HUD chưa đọc field này).
- [x] Config keys mới + env override; cập nhật `docs/review-gate.md`.

### Phase 2 — Orca watchdog + DSH shared
- [x] `runViaOrca`/`waitForOrcaVerdict`: poll worker-read/worker-show signature, stall/TTFT, stop worker, release lock/session, watchdog diagnostics.
- [x] `runBackendChain` truyền `stallTimeoutMs`/`progress` xuống Orca; `onProgress` cho Orca.
- [x] DSH plugin dùng shared tracker/warning; giữ `timeoutSec` semantics; test ACP/DSH path.

### Phase 3 — Adaptive scope planner
- [x] `planScope`/adaptive budget trong accel; bin-pack file theo weight + priority theo goal + rủi ro; file lớn → shard riêng/hunk có ngữ cảnh.
- [x] Lưu `coverage` (`reviewedFiles`, `reviewedParts`, `deferredFiles`, `totalFiles`, `round`) vào checkpoint; tiếp tục vòng sau; bỏ qua shard/part đã review (validate theo sha256).
- [x] Áp dụng cho single-pass/shard/perspective hiện có; giữ `synthesis` fail-closed.
- [ ] Tích hợp tiếp nhận tốc độ model (`observedTokPerSec`) + giảm worker khi chậm (đã có hook đọc arg/env; chưa bật auto-history/giảm worker).

### Phase 4 — Partial coverage contract + Stop hooks/DSH
- [x] Prompt contract `scope: partial — reviewed X/N files` + `PARTIAL — reviewed X/N; deferred ...`; cập nhật `templates/common/review-prompt.md` (rule FAIL-CLOSED; các advisor `SKILL.md` hiện không chứa rule này).
- [x] `summarizeReviewVerdict`/render + Stop hook 5 agent + DSH: downgrade `OK` trên partial; block giới hạn + fail-open cảnh báo; docs.
- [x] Cập nhật tests hiện assert `100% complete inline diff`/`OK — no issues`.

### Phase 5 — Tests & verify
- [x] Unit fake-clock: plateau 120s, TTFT 120s, tool grace 240s, tool-loop, warning 70% dedupe, budget/reserve math.
- [x] Integration mock stream: Claude runner phủ chatty stall (spam byte, reads không đổi; assert reason `no_first_progress` hoặc `no_meaningful_progress` vì startup handshake có thể chưa ready), tool loop, TTFT no-first-event, warning, adaptive-partial, PARTIAL-preamble, shard attempt deadline + fallback reserve (2 models); slow TTFT/no-progress unit test shared tracker (`waitForReady`, startup grace); hard timeout thực tế phủ ở `tests/review-gate-backend-loop.test.mjs`; các runner còn lại được phủ bằng unit test shared tracker + CLI runner/Stop-hook/plugin tests (chưa có mock-stream integration riêng cho từng runner).
- [x] Orca mock worker treo → stop + fallback + diagnostics.
- [x] Adaptive sharding deterministic (clock/history cố định), priority theo goal, file lớn, deferred/checkpoint continuation.
- [x] Stop hook accept/reject partial cho đủ 5 agent + DSH.
- [x] DSH e2e thật; `npm run validate`; `npm test` full; sync/doctor 6 agent; sửa test timing flaky nếu gặp.

## 5. Tiêu chí chấp nhận

1. Provider treo/không progress: bị kill trong ~120–240s (TTFT 120s + startup grace tối đa 120s khi chờ process/session sẵn sàng; không chờ 30 phút), ghi `watchdog-*.json` với reason tương ứng, fallback xảy ra nếu còn candidate.
2. Model chậm nhưng có tiến độ: attempt tối đa 1800s, bị chặn bởi `attemptDeadline` (gồm cả shard + synthesis). Với `timeoutSec=1800`: deadline thực thi 1770s (safety margin 30s), attempt đầu ~1327s ≈ 22.1 phút khi còn fallback candidate (trừ reserve ~443s ≈ 7.4 phút tính trên remaining budget), tổng thực thi vẫn còn ~443s cho fallback; mặc định không cấu hình `timeoutSec`: hard timeout 1810s, deadline 1780s, attempt đầu ~1335s, reserve ~445s. Không đốt hết budget vào attempt đầu.
3. Có cảnh báo `[Review Gate] Warning: approaching timeout (70%) ...` + live state warning trước khi timeout.
4. Scope lớn: prepack giảm trước; vượt ngưỡng động thì shard theo ưu tiên; không file nào bị bỏ không khai báo.
5. Partial: không bao giờ trả `OK — no issues`; Stop hook block giới hạn rồi fail-open `INCOMPLETE` với deferred rõ ràng.
6. Không hồi quy hành vi single-pass diff nhỏ, checkpoint/packet cũ tương thích.
7. Full tests pass (không còn test flaky song song) và DSH test thật pass.

## 6. Rủi ro & giảm thiểu

- **False-positive stall** do tool dài/thinking lâu → tool grace 240s, config override, log lý do rõ để chẩn đoán.
- **Shard nhỏ quá** mất ngữ cảnh/gây findings trùng → clamp tối thiểu 8k chars, file đơn lẻ = shard riêng, synthesis fail-closed.
- **Partial loop/Stop hook treo** → `maxPartialStopBlocks = 1`, checkpoint coverage, fail-open cảnh báo.
- **Thay đổi rải rác 5 runner lệch nhau** → logic dùng chung trong accel, test chung fake clock.
- **AGY validation** → giữ `--print-timeout 1800`, budget nội bộ.

## 7. Ghi chú triển khai

- Shared logic: `templates/hooks/common/review-gate-accel.mjs` (`createProgressTracker`, `createTimeoutWarningWatcher`, budget math, adaptive planner, partial-coverage helpers `parsePartialCoverage`/`evaluatePartialStop`/`clearPartialStopState`, `applyCoverageToVerdict`).
- Orca stall watchdog: `templates/hooks/common/review-gate-backends.mjs` (`waitForOrcaVerdict`/`runViaOrca`).
- Partial Stop hook đã áp dụng cho Claude, Codex, Antigravity, OMP, OpenCode và DSH: block tối đa `maxPartialStopBlocks` (mặc định 1), hết lượt fail-open với thông báo `[Review Gate] INCOMPLETE — reviewed X/N files; deferred: ...`; `OK — no issues` trên coverage <100% luôn bị downgrade thành PARTIAL.
- Adaptive shard budget tự co theo `attemptBudgetMs`/overhead/prepack và đọc `observedTokPerSec` hoặc env `REVIEW_GATE_OBSERVED_TOK_PER_SEC`; việc tự lưu lịch sử throughput theo model chưa bật (dùng default thận trọng 80 tok/s, env override khi cần). Worker count vẫn theo config/env `REVIEW_GATE_MAX_WORKERS`.
- Tests: `tests/review-gate-budget-watchdog.test.mjs` (unit fake clock), `tests/review-gate-meaningful-progress.test.mjs` (Claude runner integration), `tests/review-gate.test.mjs` (partial Stop 5 agent), `tests/dsh-review-gate.test.mjs` (DSH partial + fail-open).
