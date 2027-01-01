# Orchestrator đa-agent qua ACP — Phân tích thiết kế & tính khả thi

> Trạng thái: **ĐÃ TRIỂN KHAI MỘT PHẦN — Claude host + worker ACP đa agent (WIP)** (cập nhật 2027-01-01). Lõi `orchestrator/`, installer `scripts/orchestrator-install-claude.mjs`, template worker/researcher cho Claude, OMP, Antigravity (`agy`), Codex và OpenCode, skill `orchestrate`, hook `orchestrator-host-token.mjs`, hook gate `orchestrator-gate.mjs` (kèm slash command `/direct`, `/orch`) đã có trong repo; các host bridge khác (OMP/agy/codex/opencode làm host) và tích hợp installer chính vẫn là thiết kế.
>
> **Gate hook + slash command (2027-01-01):** `templates/hooks/claude/orchestrator-gate.mjs` chạy ở cả `UserPromptSubmit` lẫn `PreToolUse`, thay cho classifier router cũ. Gate là deterministic, không gọi mạng và **không bao giờ chặn sửa file** ở chế độ mặc định: Edit/Write/MultiEdit/NotebookEdit trong session luôn được phép trực tiếp; gate chỉ đếm số file (`maxFiles`, mặc định 1) và số lần sửa mỗi file (`maxEditsPerFile`, mặc định 5). Khi vượt ngưỡng, hook chèn một lần `additionalContext` ở PreToolUse: nếu phần việc còn lại thực sự cần orchestrator thì model **tự dispatch ngay** `mcp__orchestrator__orchestrate_dispatch` (role `implement`) trong cùng lượt, không hỏi người dùng; nếu việc còn lại nhỏ hoặc orchestrator không khả dụng thì cứ sửa trực tiếp. Sau khi dispatch được gọi (hoặc ở chế độ `direct`), gate ngừng theo dõi/nhắc cho session. Cấu hình nằm ở block `gate` trong `orchestrator/orchestrator.json` (`~/.claude/orchestrator/orchestrator.json` khi cài): `enabled` (mặc định `true`), `maxFiles`, `maxEditsPerFile`; tắt nhanh bằng env `ORCHESTRATOR_GATE_DISABLED=1`. Slash command `/direct` (sửa trực tiếp, không nhắc) và `/orch` (chế độ người dùng chủ động bật: mọi Edit/Write bị chặn cho tới khi dispatch) chuyển chế độ session; gửi `ORCHESTRATOR_GATE_MODE=auto` trong prompt để quay lại ngưỡng file/edit. State đặt theo `session_id` ở `<cache>/route-state/<hash>.json`, TTL 7 ngày. Hook tự skip trong worker/reviewer (`ORCHESTRATOR_WORKER=1`, `REVIEW_GATE_READONLY=1`, `REVIEW_GATE_SKIP=1`).
>
> **Router classifier cũ (đã tắt):** `templates/hooks/claude/orchestrator-router.mjs` vẫn còn trong repo nhưng **tắt mặc định** (`router.enabled = false` trong `orchestrator/orchestrator.json`) và **không còn được installer đăng ký** vào `settings.json` (installer còn chủ động gỡ entry cũ nếu có). Block `router` (`endpoint`, `model`, `threshold`, `timeoutMs`, `minChars`, `instructions`) giữ lại cho tham khảo; bật lại chỉ khi cần classifier ngữ nghĩa và tự đăng ký hook thủ công.
>
> **Đã kiểm chứng thực tế (2026-12-24):** Claude host gọi MCP `orchestrator` điều phối thành công 4 worker ACP `omp`, `antigravity`/`agy`, `codex`, `opencode` (tạo file trong workspace, nhận `changedFiles`, session reuse). Cấu hình mẫu ở `orchestrator/orchestrator.json`; worker definitions nằm trong `templates/*/agents/orchestrator-*` và manifest.
>
> **Cài đặt Claude-only:** `npm run install:orchestrator` (hoặc `node scripts/orchestrator-install-claude.mjs [--dry-run]`). Installer chính (`install.ps1`/`install.sh`/engine) chưa cài orchestrator; chạy lệnh này sau khi cài Claude Code. Worker definitions cho các agent khác được đồng bộ qua manifest (`manifest/agents.json`); riêng installer orchestrator hiện chỉ cài bridge Claude host.
>
> Phạm vi: hệ thống điều phối (Orchestrator) cho phép một phiên agent host (Claude Code, Antigravity CLI, Codex CLI, DSH, OMP, OpenCode…) nhận yêu cầu của người dùng, tự xử lý việc đơn giản, còn việc cần thiết thì giao cho agent code khác qua **ACP-only** (giữ phiên + cache), nhận kết quả về, và chạy **Review Gate** khi cần.

---

## 0. Tóm tắt điều hành

**Kết luận khả thi: CAO.** Nền tảng Review Gate (RG) hiện có đã giải quyết phần khó nhất: ACP stdio client, persistent ACP broker, session pool có lease/LRU/idle/maxRounds, router agent/model, phát hiện quota 429, NDJSON progress, khóa file nguyên tử, và hook review read-only trên Claude/agy/codex/omp/opencode.

Phần phải xây mới chủ yếu là **lớp điều phối phía trên**:

1. **Worker ACP broker** (write-capable) tách biệt hoàn toàn khỏi broker read-only của RG để không phá vỡ bất biến an toàn của reviewer.
2. **Worker agent riêng cho từng host** (`orchestrator-worker`, có quyền ghi file): **không dùng `advisor-readonly`** — đó là agent chuyên biệt của RG, chỉ đọc.
3. **Runtime isolation**: kiểm soát MCP, hook, skill, rule/context file mà worker agent kế thừa; tắt hook tương tác/review lồng nhau, giữ hook an toàn, loại MCP ghi/không liên quan và tuyệt đối không cấp `orchestrator` MCP cho worker (chống đệ quy).
4. **Policy engine + async job manager**: quyền ghi/chạy lệnh, cô lập workspace, job bất đồng bộ có heartbeat/polling để **không bị timeout MCP** khi task chạy lâu; retry/stall/cancel/cleanup rõ ràng.
5. **Health check & failure handling nhiều tầng**: doctor/preflight/runtime probe, phân loại lỗi (agent/session/task/environment), circuit breaker + cooldown theo agent/model, phát hiện đơ/loop/empty/context-overflow/MCP/hook, failover ACP-only và báo lỗi có hướng khắc phục (§4.13).
6. **Bộ quyết định direct vs delegate** + đóng gói task + thu kết quả gọn để tiết kiệm token.
7. **Bridge cho host** (MCP server + CLI + skill/hook/config) để Claude, agy, codex, dsh… đều dùng được cùng một lõi.
8. **Móc nối Review Gate**: RG hiện chỉ phát hiện file sửa qua tool call của chính host (trừ DSH plugin theo dõi git); worker sửa file qua ACP sẽ vô hình với `analyzeTurn` → cần marker/điểm nối rõ ràng.

Sáu quyết định kiến trúc chính (chi tiết ở §4):

- **Orchestrator = phiên host hiện tại** (không tạo TUI mới): host model là bộ não điều phối; hành vi điều phối đến từ skill + hook + policy tool.
- **Host → worker bắt buộc ACP-only**: không fallback CLI/Orca/subagent cho worker; nếu không có ACP adapter thì fail rõ ràng.
- **Tách vai trò tuyệt đối**: `advisor-readonly` chỉ cho RG; mọi host có agent/role `orchestrator-worker` riêng (quyền ghi) + profile cách ly MCP/hook/skill/rule.
- **Dispatch bất đồng bộ, không block để timeout**: MCP tool trả `taskId` ngay, host poll theo chunk ngắn; task dài chạy nền với heartbeat + stall detection, không bị cắt bởi timeout 2 phút của MCP client.
- **Health & failure handling là hạng mục bắt buộc**: mỗi agent có trạng thái (healthy/degraded/unhealthy/unknown), cooldown quota, circuit breaker, watchdog loop/đơ, và quy tắc failover/fallback rõ ràng; không để agent chết làm treo cả phiên.
- **Review sau delegate tái dùng RG**: không viết lại reviewer; chỉ thêm cơ chế báo "có edit đại diện" để Stop hook RG kích hoạt đúng luồng read-only hiện có.

Điều kiện tiên quyết đã kiểm tra trên máy: **cả 6 agent và 2 adapter ACP đều đã cài** (`agy 1.6.2`, `omp 19.8.9`, `dsh 0.3.0-rc.4`, `codex 0.179.0-alpha.5.1`, `claude 2.1.355`, `opencode 2.6.6`, `claude-agent-acp 0.119.0`, `codex-acp 2.16.1`) → rủi ro "thiếu adapter" thấp. Rủi ro lớn hơn nằm ở **quyền ghi qua ACP**, **cấu hình mặc định quá rộng của host (bypass approval/sandbox)**, **hook/MCP/rule kế thừa làm treo hoặc nhiễu worker**, và **timeout do task dài** — đều có biện pháp tương ứng và phải xác minh ở Phase 0. Các hạng mục còn thiếu sau rà soát cuối (admission control, dirty workspace/worktree, phối hợp quota RG-worker, chiều sâu bảo mật, session resume, capability negotiation, testing matrix…) được liệt kê ở §10.

---

## 1. Yêu cầu và cách diễn giải

| ID | Yêu cầu người dùng | Diễn giải kỹ thuật | Tiêu chí nghiệm thu |
|---|---|---|---|
| R1 | Cấu hình được orchestrator, dùng như mở phiên Claude | Mỗi host agent mở phiên bình thường; cài skill/hook/MCP `orchestrator` cạnh RG | Mở Claude/agy/codex/dsh có thể điều phối cùng một cấu hình logic |
| R2 | Host phân tích yêu cầu rồi gọi codex, omp, agy, dsh… | Host model quyết định hoặc gọi policy tool `classify`; dispatch qua bridge tới ACP broker | Cùng một prompt, host biết khi nào tự làm, khi nào delegate |
| R3 | Bắt buộc gọi qua ACP, chỉ ACP, giữ phiên & cache | Worker backend duy nhất là ACP; session ACP được reuse theo key ổn định | Log cho thấy `targetAgent` gọi bằng ACP stdio; lượt sau `reused: true`, cùng `sessionId` |
| R4 | Xong trả kết quả về host; chạy review gate nếu cần | Result contract gọn + artifact; edits của worker kích hoạt RG Stop hook | Sau delegate có edit, RG chạy review read-only và trả findings về host |
| R5 | Việc đơn giản tự xử lý; chỉ gọi khi tiết kiệm token / cần khách quan | Classifier + guardrails + user override; ưu tiên direct, caps delegate | Prompt đơn giản: 0 lần gọi ACP; prompt lớn/đối tượng rõ mới dispatch |
| R6 | Ngoài Claude, agy/codex/dsh… cũng điều phối được | Bridge MCP/CLI độc lập host + cấu hình theo host | Ít nhất Claude và agy chạy đủ luồng; codex/omp/opencode kế tiếp; dsh có lộ trình riêng |
| R7 | Dựa trên kỹ thuật RG hiện tại | Tái dùng broker/backends/sessionReuse/cooldown/parallel/progress/hooks | Không nhân bản logic đã có; RG không bị hồi quy |
| R8 | Worker agent phải có quyền ghi, khác `advisor-readonly` | Tạo agent/role `orchestrator-worker` + profile riêng cho từng host; `advisor-readonly` chỉ dùng cho RG | Không có worker nào chạy bằng `advisor-readonly`; worker ghi được file trong workspace/worktree theo policy |
| R9 | Kiểm soát MCP/hook/skill/rule khi gọi agent khác | Runtime isolation matrix cho từng agent; env worker; tắt hook tương tác; MCP tối thiểu; không cấp `orchestrator` MCP | Worker không bị block/loop bởi hook host, không mutate MCP ngoài ý muốn, không đệ quy orchestrator |
| R10 | Không timeout/lỗi trong quá trình chạy | Async job + polling chunk ngắn; heartbeat/stall; timeout theo phase hợp lý; retry/failover; cancel/cleanup | Task > 2 phút vẫn chạy tiếp và trả kết quả; không bị MCP tool timeout; không orphan process/session |
| R11 | Phải check agent và xử lý khi agent đơ/hỏng/hết quota/lỗi | Health check 4 tầng (doctor/preflight/runtime/deep), phân loại lỗi, circuit breaker + cooldown, watchdog, failover ACP-only, hướng dẫn khắc phục | Khi 1 agent chết/quota/đơ, job không treo; agent bị đánh dấu unhealthy/cooldown; tự chuyển agent kế tiếp hoặc trả lỗi rõ ràng kèm action |

**Ngoài phạm vi v1:** giao diện TUI/desktop mới; thay thế RG reviewer; worker dùng CLI fallback; tự commit/push; multi-user/remote worker; scheduler chạy nền xuyên phiên (async trong cùng dispatch là bắt buộc từ v1).

---

## 2. Hiện trạng kỹ thuật (đã kiểm tra trong repo và trên máy)

### 2.1 Review Gate: các khối tái dùng được

**Broker ACP** — `templates/hooks/common/review-gate-acp-broker.mjs` (2.111 dòng):

- `AcpStdioClient`: JSON-RPC 2.0 qua stdio (`initialize`, `session/new`, `session/prompt`, `session/set_model`, `session/set_config_option`, `session/update`, `session/request_permission`).
- HTTP broker cục bộ `127.0.0.1` + header `X-Broker-Token`; state file ghi nguyên tử, khóa election chống race; `protocolVersion: 8`, capabilities `{ streamProgress, messageStream, quotaDetect, stallTimeout, noHttpRequestTimeout, emptyTurnNudge, quotaStderrFailFast, mcpExecuteReadonly, progressTrackerConfig }`.
- Session pool: `maxSessions = 8`, key theo `(targetAgent, cwd, parentSessionId, model, effort, binKey, agentName, readOnly, mcpPolicy, mcpServers)`; exclusive lease; LRU chỉ evict entry rảnh; `maxRounds` mặc định 20; idle timeout mặc định 20 phút; `draining` trả HTTP 503 để client retry broker mới.
- Stream tiến độ NDJSON (`reads`, `lastActivity`, `lastThinking`, `lastMessage`) cho HUD; phát hiện quota/429 từ stderr fail-fast; stall timeout có liveness probe `$/ping` (adapter còn sống thì gia hạn); empty-turn nudge.
- **Bất biến read-only của RG**: broker `--serve` chạy `forceReadOnly: true`, mọi permission xin quyền ghi bị từ chối, MCP chỉ cho phép tool đọc theo policy; `runViaAcp` hard-code `readOnly: true`.
- `resolveAcpCommand`: cấu hình ACP hiện tại — `agy acp --stdio --agent advisor-readonly`, `omp --mode acp --tools read,grep,glob`, `dsh --profile acp`, `opencode acp`, `claude-agent-acp`, `codex-acp`. **Đây là cấu hình read-only của reviewer, chưa phải cấu hình worker.**
- **Hook hiện tại chưa có khái niệm "worker mode"**: các hook chỉ skip khi `REVIEW_GATE_READONLY=1` (reviewer). Worker không read-only nên các hook tương tác sẽ chạy trừ khi có env mới. Đã có sẵn một số cờ tắt: `MEMORIX_GATE_ENABLED=0` (memorix-gate), `WORKSPACE_SNAPSHOT_ENABLED=0` (đã xử lý trong common wrapper cho mọi host), `REVIEW_GATE_SKIP=1` (RG hook). `pre-tool` (trash guard) / `no-hard-delete` không có cờ tắt và **nên giữ** để bảo vệ xoá cứng; `check-in-guard` chưa có cờ tắt (cần patch worker skip).
- **Hook/rule/config kế thừa — phát hiện quan trọng khi kiểm tra adapter:**
  - `claude-agent-acp` chạy Claude Code theo kiểu `claude -p`, **áp dụng `.claude/settings.json` / `.claude/settings.local.json` của `cwd` và chạy hook/helper commands** trong đó; adapter cũng nhận MCP server/settings do client gửi theo session. Template Claude hiện đặt `defaultMode: bypassPermissions` và `CLAUDE_DANGEROUSLY_SKIP_PERMISSIONS=1` → worker sẽ **bypass permission** nếu không override mode/policy theo session.
  - `codex-acp` hỗ trợ `INITIAL_AGENT_MODE` (`read-only`, `workspace-write`, `agent`, `agent-full-access`, `permission-profile:<id>`) và `CODEX_CONFIG`; template Codex hiện đặt `approval_policy = "never"`, `sandbox_mode = "danger-full-access"` → phải ép worker về `workspace-write` + approval phù hợp, không kế thừa mặc định nguy hiểm.
  - `omp` có `--tools`, `--agent-name`, `--approval-mode` (`always-ask|always-ask-cached|write|yolo`), `--no-tools`, `--no-context-files`, `OMP_PROFILE` (profile state riêng); `config.yml` bật subagents/advisor; extensions hooks nằm toàn cục.
  - `opencode` có `agents/*.md` với `permissions` (template advisor deny all rồi allow read; config hiện tại shell ask, deny `rm/del/...`), plugins toàn cục (`no-hard-delete`, `check-in-guard`, `review-gate`, `memorix-gate`, `workspace-snapshot`).
  - DSH dùng profile riêng: `profiles/web` có plugin RG + `cc-safety-net` + `safe-fs-replace`; `profiles/acp` đang `defaultPreset: read-only` cho reviewer → worker cần profile riêng, không dùng lại profile reviewer.

**Backends router** — `templates/hooks/common/review-gate-backends.mjs` (1.689 dòng):

- `KNOWN_AGENTS = ['antigravity','claude','codex','omp','dsh','opencode']`.
- `parseAgentModelSpec('<agent>:<model>')`, tách effort suffix cho Claude.
- `runBackendChain` 3 tầng `acp → orca (opt-in fail-closed) → cli`, có quota detection và timeout budget.
- `runViaAcp` gọi HTTP `/prompt` tới broker; retry broker khi ECONNREFUSED/ECONNRESET/503.

**Hook RG trên host:**

- Claude: `Stop` + `PreToolUse` + `PostToolUse` (`templates/hooks/claude/review-gate.mjs`).
- Antigravity: `PreInvocation` / `PostInvocation` / `Stop` / `PreToolUse` (`templates/hooks/antigravity/review-gate.mjs`), có khóa settings read-only + agent `advisor-readonly`.
- Codex, OMP, OpenCode có hook tương ứng.
- **DSH** dùng local Cordis plugin `templates/dsh/local-plugins/review-gate.js` (đăng ký trong `~/.dsh/profiles/web/cordis.patch.yml`): snapshot `git status` + request đầu turn ở `agent/pre-step`, ghi nhận tool ghi file, ở `agent/turn-stopping` phát hiện thay đổi (kể cả do shell hoặc worker ACP trong cùng workspace), gọi reviewer qua shared backend ACP (`backends: ["acp"]`, mặc định `models: ["dsh:inherit"]`). Profile `~/.dsh/profiles/acp/cordis.patch.yml` đặt `defaultPreset: read-only` (có sẵn preset `read-only`, `workspace-write`, `danger-full-access`) nên RG từ chối mọi quyền ghi.
- **Khoảng trống quan trọng:** Claude/agy/codex dùng `analyzeTurn()` trên transcript để phát hiện edit; OMP (`review-gate.ts` + `review-gate-run.mjs`) và OpenCode (`review-gate.js`) dùng cơ chế riêng trong extension/plugin (không dùng `analyzeTurn`); DSH plugin phát hiện theo trạng thái git. Khi worker ACP sửa file thay host, RG sẽ **không thấy** trong transcript → cần điểm nối marker cho Claude/agy/codex/OMP/OpenCode (§4.9); DSH plugin thấy thay đổi trong cùng workspace nhưng cần marker để scope `workerDelta`.

### 2.2 MCP hiện tại của Claude và Antigravity (kiểm tra máy, 2026-12-23)

Cả hai host đang cấu hình **giống hệt nhau 5 MCP server**:

| MCP | Lệnh (rút gọn) | Env keys | Ghi chú |
|---|---|---|---|
| `gitnexus` | `node ~/mcp-servers/gitnexus/gitnexus-mcp-wrapper.mjs --bin gitnexus.cmd mcp` | — | wrapper dùng chung |
| `context7` | `node .../@upstash/context7-mcp/dist/index.js` | `CONTEXT7_API_KEY` | tra docs thư viện |
| `process-tool` | `node ~/mcp-servers/process-tool/mcp-server.mjs` | — | chạy check không kill, search/slice |
| `memorix` | `node ~/mcp-servers/memorix/memorix-mcp-wrapper.mjs --bin memorix.cmd serve --mode lite` | — | bộ nhớ dài hạn |
| `company-atlassian` | `mcp-atlassian` | `JIRA_URL`, `JIRA_PERSONAL_TOKEN`, `CONFLUENCE_URL`, `CONFLUENCE_PERSONAL_TOKEN`, `TOOLSETS` | Jira/Confluence |

- File nguồn: Claude `~/.claude.json` (`mcpServers`); agy `~/.gemini/config/mcp_config.json` (`mcpServers`).
- Catalog `manifest/mcp.json` có 6 server (thêm `cloakbrowser`, `default: false`) và 4 server retired (`mostlogin`, `agency`, `9remote`, `job-monitor`). Trên máy hiện **không** bật `cloakbrowser`.
- Chính sách RG khác nhau: Claude template `mcp.denyServers: []` (dùng mọi MCP user-level bằng tool chỉ đọc); agy/template khác deny `["cloakbrowser","agy-powertools_external"]`.
- **Hệ quả cho orchestrator:** không được giả định mọi host có cùng MCP; cần policy MCP theo role/lấy từ config host. Lưu ý: broker RG trong `--serve` hiện chỉ chuyển `mcpServers` khi `allowCustomCommand` bật (`effectiveMcpServers = allowCustomCommand && ...`), mặc định bị bỏ qua; `claude-agent-acp` và `codex-acp` tài liệu hoá việc nhận client-provided MCP servers, còn `agy`/`omp`/`opencode`/`dsh` cần kiểm chứng merge/replace từng agent. Worker broker phải thêm cờ riêng `allowClientMcpServers` được validate, tách khỏi `allowCustomCommand`/`acpBin` để truyền danh sách MCP đã lọc. Ngoài ra MCP server khởi động chậm/hỏng có thể làm chậm hoặc treo `session/new` → worker phải dùng danh sách MCP tối thiểu và preflight health.

### 2.3 Cấu hình RG hiện tại (template)

| Host | Models | MCP deny | Session reuse | Ghi chú |
|---|---|---|---|---|
| Claude | `claude:claude-opus-5:high`, `inherit` | `[]` | 20 vòng / 20 phút | backends `acp,orca,cli`, `allowUnenforcedOrca: true` |
| Antigravity | `antigravity:gemini-helium:high`, `antigravity:byom/claude-opus-5:high`, `inherit` | `cloakbrowser`, `agy-powertools_external` | 20 vòng / 60 phút | settings read-only lock |
| Codex / OMP / OpenCode | `inherit` | như trên | 20 vòng / 20 phút | — |
| DSH | `dsh:inherit` | `[]` | 20 vòng / 20 phút | plugin Cordis, `backends: ["acp"]`, `maxAttempts: 3`, `timeoutSec: 1800` (giá trị legacy `300` trong config đã cài được plugin migrate trong code, không ghi lại file config) |

### 2.4 Binary & ACP adapter trên máy

| Agent | Binary | Version | ACP |
|---|---|---|---|
| Antigravity | `agy` | 1.6.2 | native: `agy acp --stdio [--agent <name>] [--sandbox] [--process-per-session]` |
| OMP | `omp` | 19.8.9 | native: `omp --mode acp --tools <list> [--model <m>]` |
| DSH | `dsh` | 0.3.0-rc.4 | native: `dsh --profile acp` |
| Codex | `codex` | 0.179.0-alpha.5.1 | adapter `codex-acp` 2.16.1 |
| Claude | `claude` | 2.1.355 | adapter `claude-agent-acp` 0.119.0 |
| OpenCode | `opencode` | 2.6.6 | native: `opencode acp` |

Tất cả đã có trong PATH. Lưu ý `agy acp --help` có `--sandbox` và `--dangerously-skip-permissions`: worker mode phải chủ động chọn có sandbox hay không, **không** dùng `advisor-readonly`.

---

## 3. Phân tích tính khả thi

### 3.1 Tái dùng trực tiếp (đã có, không cần viết lại)

- Toàn bộ giao thức ACP + spawn đa nền tảng (`buildSpawnSpec`, `resolveBinary`, xử lý `.cmd/.ps1` Windows).
- Quản lý broker/session/lock/atomic write/trash file (`writeFileAtomic`, `tryAcquireFileLock`, `trashFileSafe`).
- Session reuse + NDJSON progress + quota 429 fail-fast + stall timeout + nudge rỗng.
- Cú pháp model chéo `<agent>:<model>` và danh sách agent.
- Hệ thống Stop hook RG, prompt review, packet/diff/sharding/synthesis, cooldown model, báo cáo `OK — no issues` / findings.

### 3.2 Khoảng trống phải xây

| # | Khoảng trống | Hiện tại | Cần cho orchestrator | Độ khó / rủi ro |
|---|---|---|---|---|
| G1 | Worker write mode | Broker RG luôn read-only | Broker/profile worker cho phép edit trong workspace theo policy | Trung bình — cơ chế `AcpStdioClient` đã có cờ `readOnly`, nhưng policy + an toàn phải mới |
| G2 | Tách broker RG vs worker | Một broker read-only, state `acp-broker.json` | Broker worker riêng (state/token/port riêng) hoặc shared client + entrypoint worker | Thấp nếu tách state; **bắt buộc** để không nới lỏng RG |
| G3 | Permission policy engine | `isWritePermissionRequest` chỉ deny/allow read | Allow/deny theo tool, path, shell command, MCP, scope; fail-closed | Trung bình–cao — phần rủi ro bảo mật chính |
| G4 | Quyết định direct vs delegate | Không có | Classifier + guardrail + caps + override `/orchestrate` | Trung bình — cần dữ liệu thực để tinh chỉnh |
| G5 | Task packet + result contract | RG có packet review | Packet delegate + result JSON gọn + artifact | Thấp |
| G6 | Bridge cho host | Chỉ hook RG | MCP server `orchestrator` + CLI cùng lõi | Trung bình |
| G7 | Review cho edit đại diện | RG bỏ qua edit ngoài transcript host | Marker file + patch nhỏ `analyzeTurn`/Stop hook | Thấp–trung bình, dễ gây vòng lặp nếu làm ẩu |
| G8 | Cô lập ghi đồng thời | Chưa có cho worker | Worktree per task hoặc write lease toàn workspace | Trung bình — nên mặc định sequential/shared, worktree khi parallel |
| G9 | Routing/cooldown worker | RG router có | Routing theo role, ACP-only failover, cooldown dùng chung | Thấp–trung bình |
| G10 | DSH host/reviewer mới | DSH có plugin RG Cordis + profile ACP preset `read-only`/`workspace-write`; ít dữ liệu thực tế | Bridge MCP/skill; worker DSH dùng preset `workspace-write` riêng; kiểm tra phát hiện edit khi worktree tách | Trung bình — Phase 3 |
| G11 | Đo cache/token thực tế | RG không đo token | Metrics đơn giản (artifact size, reuse rate, rounds) | Thấp — không đảm bảo cache provider, chỉ đo dấu hiệu |
| G12 | Installer/manifest/verify/test | Manifest-driven sẵn | Thêm template, MCP entry, hooks, verify, test | Thấp — theo đúng khuôn hiện có |
| G13 | Worker agent definition cho từng host | Chỉ có `advisor-readonly` (read-only) | `orchestrator-worker` (write) + profile/agent riêng từng host; không dùng `advisor-readonly` | Trung bình |
| G14 | Runtime isolation MCP/hook/skill/rule | Hook chỉ skip cho `REVIEW_GATE_READONLY`; worker kế thừa toàn bộ MCP/hook/rule host | Env worker + hook skip có chọn lọc + MCP tối thiểu + worker prompt ghi đè rule tương tác; không cấp `orchestrator` MCP | Trung bình–cao |
| G15 | Override permission mode mặc định của host | Claude template `bypassPermissions`; Codex `approval_policy=never` + `danger-full-access` | Ép mode/approval theo worker profile/session (Claude ACP mode/config, Codex `INITIAL_AGENT_MODE=workspace-write` + `CODEX_CONFIG`) và kiểm chứng permission request thực tế | Cao — nếu bỏ qua worker sẽ ghi vô kiểm soát |
| G16 | Async job + chống timeout | RG gọi prompt đồng bộ; MCP client có `MCP_TOOL_TIMEOUT=120000` (2 phút) | Job manager async (`taskId` + poll chunk ngắn), phase timeout hợp lý, heartbeat/stall, không kill task dài | Trung bình–cao |
| G17 | Phục hồi lỗi/kết thúc task dài | RG có stall/nudge/retry broker cơ bản | State machine task, retry matrix, snapshot diff trước/sau, cancel/cleanup process tree, không orphan | Trung bình |
| G18 | Health check & xử lý agent đơ/hỏng/quota/lỗi | RG chỉ có quota 429 + cooldown model + probe broker; chưa có health state/circuit breaker cho worker | Doctor/preflight/runtime/deep probe; phân loại agent/session/task/env; circuit breaker; watchdog; failover ACP-only; repair hints | Trung bình–cao — phần vận hành cốt lõi |

### 3.3 Rủi ro chính và biện pháp

| Rủi ro | Mức | Biện pháp |
|---|---|---|
| Vô tình nới lỏng read-only RG | Cao | Không dùng chung broker/state; worker broker là entrypoint riêng; test hồi quy khẳng định RG vẫn deny write |
| Worker ghi sai chỗ / lệnh phá hoại | Cao | Policy `workspace-write`: allow edit trong realpath workspace, deny ngoài workspace/.env/keys/`rm -rf`/`git reset --hard`/push; audit JSONL; `full` chỉ opt-in rõ ràng |
| Hai worker ghi cùng workspace | Trung bình | Write lease theo workspace/worktree; mặc định 1 writer; song song chỉ khi worktree tách |
| ACP write bị chặn bởi sandbox/agent riêng | Trung bình | Phase 0 spike từng agent; cấu hình args worker rõ ràng; thông báo lỗi kèm hướng dẫn |
| Cache provider không đảm bảo dù session còn | Trung bình | Coi session reuse là best-effort; giữ prefix prompt ổn định; đo `reused/rounds`; tránh rotate session sớm |
| Quota 429 một agent | Trung bình | Cooldown per agent+model; failover sang ACP agent kế tiếp trong routing (không CLI) |
| MCP khác nhau giữa host/agent | Trung bình | Policy MCP theo role; mặc định kế thừa config agent; explicit filter khi adapter hỗ trợ và đã test |
| Delegate quá đà tốn token | Trung bình | Classifier ưu tiên direct; `maxDelegatesPerTurn`; trả summary + artifact thay vì full transcript; đo tỉ lệ |
| Vòng lặp review vô hạn | Thấp–trung bình | `REVIEW_GATE_SKIP=1` cho worker; `stop_hook_active`; marker có seq/timestamp; review fail-closed |
| DSH thiếu nhiều dữ liệu thực tế (RC) / tách preset worker | Trung bình | Dùng preset `workspace-write` riêng cho worker, giữ `read-only` cho reviewer; spike trước khi bật mặc định |
| Worker chạy bằng `advisor-readonly` hoặc mode read-only | Cao | Tạo `orchestrator-worker` riêng cho từng host; test khẳng định worker ghi được file; audit ghi `workerAgent` |
| Worker bị hook host chặn/treo hoặc kế thừa rule tương tác | Cao | Env worker (`REVIEW_GATE_SKIP=1`, `ORCHESTRATOR_WORKER=1`, `MEMORIX_GATE_ENABLED=0`, `WORKSPACE_SNAPSHOT_ENABLED=0`); hook script skip theo `ORCHESTRATOR_WORKER`; giữ hook an toàn; worker prompt ghi đè rule hỏi-người-dùng/plan/self-review |
| Host mặc định bypass approval/sandbox (Claude/Codex) | Cao | Override permission mode khi tạo session ACP; kiểm chứng bằng test xin quyền ghi ngoài policy phải bị chặn; không set `--dangerously-skip-permissions`/`--auto-approve`/`approval_policy=never`/`danger-full-access` cho worker |
| Worker gọi lại orchestrator/đệ quy delegate | Trung bình | Loại MCP `orchestrator` khỏi session worker; worker prompt cấm delegate; tắt subagent mặc định |
| MCP server chậm/treo làm treo `session/new` | Trung bình | Danh sách MCP tối thiểu, preflight, timeout từng bước; bỏ MCP không cần; status báo lỗi rõ |
| Task dài vượt timeout MCP client (2 phút) | Cao | Dispatch async trả `taskId`; host poll chunk ≤ 45s; không chặn tool; worker chạy nền với heartbeat/stall |
| Agent chết/đơ/treo giữa chừng làm treo cả phiên | Cao | Health state + circuit breaker + watchdog (stall/loop/empty); failover ACP-only; host direct fallback; cancel/cleanup; status rõ ràng (§4.13) |
| Quota/auth/version lỗi lặp lại gây tốn thời gian | Trung bình | Cooldown theo loại lỗi (quota 30p, auth 120p, crash backoff tăng dần); probe half-open; doctor gợi ý login/install; không retry mù |
| Failover gây sửa dở dang trên workspace | Cao | Không failover ghi đè khi đã có partial diff; chỉ retry/failover trong worktree sạch hoặc trả partial diff cho host quyết định |

**Kết luận:** khả thi trong khuôn khổ repo hiện tại, không cần công nghệ mới. Ước lượng thô: Phase 0 (spike) 1–2 ngày; Phase 1 lõi + test 3–5 ngày; Phase 2 Claude/agy end-to-end 3–5 ngày; Phase 3 mở rộng host + worktree 3–5 ngày. Đây là ước lượng thiết kế, không phải cam kết.

---

## 4. Kiến trúc đề xuất

```
Người dùng
   │  prompt (như mở phiên bình thường)
   ▼
Host session (Claude Code | agy | codex | dsh | omp | opencode)
   ├─ skill `orchestrate` + hook hướng dẫn routing
   ├─ MCP server/CLI proxy (stateless: dispatch/wait/status/cancel/health) ── CLI fallback
   │        │ HTTP 127.0.0.1 + token
   │        ▼
   │   Orchestrator Daemon (Node, dùng chung mọi host — xem §12.1)
   │    ├─ Job manager + admission/queue + state/heartbeat
   │    ├─ Classifier (direct vs delegate) + packet builder + result collector
   │    ├─ ACP-only dispatcher + session pool + routing/cooldown/circuit
   │    └─ Policy + audit + health + worktree allocator
   │        │ ACP stdio JSON-RPC, session persistent
   │        ▼
   │   codex-acp | claude-agent-acp | agy acp | omp acp | dsh acp | opencode acp
   │
   └─ Review Gate hiện có (Stop hook + read-only ACP broker + parallel/synthesis)
            ▲
            └── marker "delegated edits" do Orchestrator ghi
```

> Ghi chú cập nhật sau rà soát: thiết kế ban đầu tách `Orchestrator Core` và `Worker ACP Broker` thành 2 tầng HTTP; §12.1 gộp thành **một `orchestrator-daemon`** duy nhất, MCP/CLI chỉ là proxy mỏng. Các mục dưới nhắc tới "Core"/"broker" được hiểu là các module bên trong daemon đó.

**Hai hop tách biệt:**

1. **Host → Orchestrator bridge**: MCP proxy (ưu tiên) hoặc CLI proxy — stateless, cùng gọi daemon. Đây là IPC nội bộ, không gọi LLM.
2. **Orchestrator → worker agent**: **bắt buộc ACP** (JSON-RPC stdio từ daemon tới worker). Không dùng CLI in-process, không Orca, không subagent native. Nhờ vậy phiên worker sống lâu, giữ context/cache giữa các vòng, và mọi tương tác đi qua permission policy.

### 4.0 Worker agent definitions & runtime isolation (tách khỏi RG `advisor-readonly`)

**Nguyên tắc bắt buộc:**

- `advisor-readonly` (và các biến thể read-only của RG) **chỉ dùng cho Review Gate**. Worker không bao giờ chạy bằng agent read-only, không kế thừa read-only guard hook, không bị khóa `disallowedTools`/`tools` chỉ đọc hay `commandExecutionPolicy: off`.
- Mỗi host có một **worker agent/role riêng tên `orchestrator-worker`** (hoặc profile tương đương), có quyền ghi file/shell theo policy; nếu role là `research`/`plan`, **không dựa vào policy broker để hạ quyền khi adapter tự approve**: tạo thêm agent read-only riêng `orchestrator-researcher` (hoặc mode read-only native của adapter) — vẫn **không dùng `advisor-readonly`**, vì đó là agent riêng của RG (xem mapping §14.3).
- Worker phải được thiết kế **headless**: không hỏi người dùng, không plan mode chờ duyệt, không tự gọi review/advisor, không spawn subagent ngoài phạm vi, không tự commit/push. Trả báo cáo cuối theo contract cho host.

**Agent/role definitions cần tạo:**

| Host | File/role cần tạo | Quyền & nội dung tối thiểu | Cách chọn khi chạy ACP |
|---|---|---|---|
| Antigravity | `templates/antigravity/agents/orchestrator-worker/agent.md` → `~/.gemini/config/agents/orchestrator-worker/agent.md` | Danh sách tool ghi/shell thực tế (`write_file`, `edit_file`, `replace_file_content`, `multi_replace_file_content`, `write_to_file`, `run_command`, ...) + read/grep/glob; `commandExecutionPolicy` cho phép shell theo policy (không `off`); `mainAgent: true`, `subagent: false` (chặn đệ quy); prompt worker contract | `agy acp --stdio --agent orchestrator-worker` (không dùng `advisor-readonly`) |
| Claude Code | `templates/claude/agents/orchestrator-worker.md` → `~/.claude/agents/orchestrator-worker.md` | Tools Read/Grep/Glob/Edit/Write/MultiEdit/Bash/PowerShell (+MCP cần thiết); `disallowedTools` gồm `Agent`, `Task`, `AskUserQuestion`, `EnterPlanMode`, `ExitPlanMode`, `CronCreate`, `CronDelete`, `ScheduleWakeup`, `WebFetch`, `WebSearch` (mở web chỉ khi opt-in); **không** gắn hook `--force-readonly`; `model: inherit` | `claude-agent-acp` + worker prompt/settings/mode do session ACP kiểm soát; Phase 0 xác nhận adapter có chọn được agent file qua session/option hay phải dùng prompt + mode; không nạp `advisor-readonly` |
| Codex CLI | `templates/codex/agents/orchestrator-worker.toml` → `~/.codex/agents/orchestrator-worker.toml` | `sandbox_mode = "workspace-write"` (không `read-only`, không `danger-full-access`), developer_instructions worker contract; tắt `apps`, `plugins` như advisor nếu không cần | `codex-acp` với env `INITIAL_AGENT_MODE=workspace-write`; `CODEX_CONFIG` override `approval_policy`/sandbox nếu config toàn cục đang quá rộng; xác nhận chọn agent TOML (nếu adapter không nhận file agent, worker prompt + mode vẫn là nguồn chính) |
| OMP | `templates/omp/agents/orchestrator-worker.md` → `~/.omp/agent/agents/orchestrator-worker.md` | Frontmatter `name`/`description` + worker prompt; tools mở qua CLI: `read,grep,glob,edit,write,bash` (đúng tên OMP thực tế); `--no-tools` chỉ dùng built-in liệt kê (bỏ MCP/LSP/extensions/memory — dùng khi không cần MCP); nếu cần `process-tool` MCP thì không dùng `--no-tools`, dùng `OMP_PROFILE`/MCP tối thiểu; KHÔNG `--auto-approve` | `omp --mode acp --agent-name orchestrator-worker --tools <write list> --approval-mode write` (hoặc `always-ask` để broker quyết); cân nhắc `OMP_PROFILE=orchestrator-worker` để cô lập state/MCP |
| OpenCode | `templates/opencode/agents/orchestrator-worker.md` → `~/.config/opencode/agents/orchestrator-worker.md` | `permissions` allow read/list/grep/glob/edit/write/shell cần thiết; giữ deny shell phá hoại (`rm`, `del`, `Remove-Item`, ...) như template hiện tại; worker prompt | `opencode acp` + session/agent selection nếu adapter hỗ trợ; nếu chưa chọn được agent theo ACP, xác minh dùng agent mặc định có permission đúng; không dùng file advisor |
| DSH | `templates/dsh/acp-worker-patch.yml` → `~/.dsh/profiles/acp-worker/cordis.patch.yml` | `defaultPreset: workspace-write` (khác profile `acp` của RG đang `read-only`), provider/ACP config nhưng **không** nạp plugin RG web; worker contract qua AGENTS/prompt | `dsh --profile acp-worker`; giữ profile `acp` read-only tuyệt đối cho RG |

> Không hard-code một bộ args duy nhất; đặt trong config `agents.<name>.workerAgent` + `acp.args`/`env`. Args từ config tin cậy của máy user nên validate theo flag/allowlist riêng — **không tái dùng `SAFE_ARG_RE`** hiện tại (không cho dấu phẩy, khoảng trắng, backslash của đường dẫn Windows như `--tools read,grep,...`); chỉ dùng regex chặt cho các field đến từ HTTP/model (model/agentName/taskId). Thiếu agent definition → fail rõ ràng, không fallback sang `advisor-readonly` hay agent mặc định có thể read-only.

> **Bổ sung cho role read-only:** tạo `orchestrator-researcher` cạnh `orchestrator-worker` cho mỗi host (cùng file format, bỏ write/shell tool, thêm mode read-only nếu adapter yêu cầu); `roleWorkers` trong config chọn agent/profile/args theo role. Ví dụ agy dùng `--agent {workerAgent}`; OMP dùng `--tools` theo role; DSH dùng profile `acp-worker` cho implement và `acp-researcher` (preset `read-only`) cho research/plan; OpenCode/Claude/Codex dùng agent/mode tương ứng ở §14.3.

**Runtime isolation — MCP, hook, skill, rule kế thừa:**

| Host | Khi chạy ACP worker thường kế thừa | Cách cô lập bắt buộc | Xác minh Phase 0 |
|---|---|---|---|
| Claude | `~/.claude/CLAUDE.md`, rules, skills; `~/.claude/settings.json`; **`.claude/settings.json`/`.local.json` của project (hook + helper commands được adapter chạy)**; MCP `~/.claude.json` + project `.mcp.json` + client-provided; mode có thể `bypassPermissions` | Inject worker env; dùng worker settings/session settings (tắt hook tương tác, bật permission policy); không set `CLAUDE_DANGEROUSLY_SKIP_PERMISSIONS`; lọc MCP ở `session/new`; worker prompt ghi đè rule tương tác; preflight cảnh báo hook project lạ | Worker hỏi quyền khi sửa file? Có thấy/thực thi hook project nào? MCP nào được nạp? Mode thực tế? |
| Antigravity | `~/.gemini/AGENTS.md`, skills `~/.gemini/config/skills`, agents, `~/.gemini/config/hooks.json`, MCP `~/.gemini/config/mcp_config.json`, settings | Chọn agent `orchestrator-worker`; env worker (`REVIEW_GATE_SKIP=1`, `MEMORIX_GATE_ENABLED=0`, `ORCHESTRATOR_WORKER=1`); tắt/không gắn `--sandbox` nếu policy broker đảm nhiệm (hoặc bật sandbox nếu tương thích); MCP tối thiểu; không dùng `--dangerously-skip-permissions` | Hook memorix/workspace/review có skip? Trash guard còn chạy? Agent worker có write tool? |
| Codex | `~/.codex/AGENTS.md`, skills, `config.toml` (`approval_policy=never`, `sandbox_mode=danger-full-access`!), `hooks.json`, MCP `config.toml` + client-provided | `INITIAL_AGENT_MODE=workspace-write`; `CODEX_CONFIG` ép approval/sandbox; env worker tắt hook tương tác; MCP tối thiểu; worker prompt | Sandbox/policy thực tế khi sửa file; hook nào chạy; MCP merge/replace ra sao |
| OMP | `~/.omp/agent/AGENTS.md`, `RULES.md`, skills, `config.yml` (subagents/advisor), `mcp.json`, extensions (`no-hard-delete`, `check-in-guard`, `review-gate`, `memorix-gate`, `workspace-snapshot`) | `--agent-name orchestrator-worker`, `--tools` vừa đủ, `--approval-mode write`; env worker tắt RG/memorix/workspace/check-in; giữ `no-hard-delete`; `OMP_PROFILE` riêng cho worker nếu cần cô lập state/MCP | Tool OMP thực tế; extension nào chạy; MCP nào nạp; context file nào đọc |
| OpenCode | `AGENTS.md`, skills, agents, plugins toàn cục (`no-hard-delete`, `check-in-guard`, `review-gate`, `memorix-gate`, `workspace-snapshot`), `opencode.json` (permissions/MCP) | Agent worker permission riêng; env worker tắt plugin tương tác; giữ `no-hard-delete`; MCP tối thiểu; cấu hình `OPENCODE_CONFIG`/profile riêng nếu config toàn cục quá rộng | Plugin nào chạy; permission shell/edit; MCP; chọn agent qua ACP |
| DSH | `~/.dsh/AGENTS.md`, skills, profile web plugins (RG, `cc-safety-net`, `safe-fs-replace`), MCP trong patch | Profile `acp-worker` riêng, không nạp plugin RG; giữ safety plugin nếu tương thích; MCP tối thiểu; env worker | Profile ACP worker có preset `workspace-write`? Plugin nào nạp? MCP? |

**Env contract cho mọi worker ACP process:**

| Env | Giá trị | Tác dụng |
|---|---|---|
| `REVIEW_GATE_SKIP` | `1` | Tắt hook/plugin RG trong agent con (broker RG đang làm sẵn) |
| `ORCHESTRATOR_WORKER` | `1` | Cờ mới: hook/plugin biết đây là worker, skip hành vi tương tác/blocking; audit/status |
| `ORCHESTRATOR_ROLE` | `implement` / `research` / `plan` | Prompt/policy/audit; research/plan có thể chỉ đọc theo policy |
| `ORCHESTRATOR_TASK_ID` | `<id>` | Log/audit/artifact correlation; không đưa vào prefix cache |
| `MEMORIX_GATE_ENABLED` | `0` | Tắt memorix-gate (stop-block/prompt injection) — cờ đã tồn tại |
| `WORKSPACE_SNAPSHOT_ENABLED` | `0` | Tắt workspace-snapshot; common wrapper đã hỗ trợ cờ này cho mọi host (không cần patch thêm) |
| `REVIEW_GATE_READONLY` | **không set** | Worker không phải reviewer; không được gắn read-only profile/guard |
| Các cờ nguy hiểm | **không set** | `CLAUDE_DANGEROUSLY_SKIP_PERMISSIONS`, `--dangerously-skip-permissions`, `--auto-approve`, `approval_policy=never`, `danger-full-access` |

**Hook classification cho worker mode:**

| Hook/plugin | Hành vi worker | Lý do |
|---|---|---|
| `trash-guard/pre-tool`, `no-hard-delete`, `safe-fs-replace` | **Giữ** | Bảo vệ quy tắc soft-delete/an toàn file; không gây treo |
| `review-gate` (hook/plugin) | **Tắt** (`REVIEW_GATE_SKIP=1`) | Tránh review lồng nhau; worker không tự review |
| `memorix-gate` | **Tắt** (`MEMORIX_GATE_ENABLED=0` + worker flag) | Tránh stop-block, prompt injection, token nhiễu |
| `workspace-snapshot` | **Tắt** | Giảm token/latency, tránh context host lẫn worker |
| `check-in-guard` | **Tắt trong worker** (bổ sung env check) | Shell headless không nên bị block bởi rule chống poll tương tác; job manager đã có heartbeat/stall |
| Hook/plugin project lạ | **Preflight cảnh báo/chặn** theo config (mặc định cảnh báo + ghi audit) | Tránh hook của project chặn hoặc treo worker |

**Rule/skill conflict:**

- Worker kế thừa global `AGENTS.md`/`CLAUDE.md`/`RULES.md` của host (soft-delete, không commit/push, workspace-only, disclose failure → **giữ** vì an toàn). Các phần dành cho phiên chính (hỏi người dùng, plan mode, post-review auto-fix, tạo task tracking, tự delegate subagent) **không áp dụng**: worker agent prompt/contract có precedence, yêu cầu chỉ thực thi task được giao và trả structured report.
- Skills của host (kể cả `advisor`, `orchestrate`) vẫn có thể thấy trong danh sách; worker phải bỏ qua, không gọi. Không cấp MCP `orchestrator` cho worker để chặn đệ quy; `allowNestedSubagents: false` mặc định.
- Với project có hook/plugin riêng trong `.claude/settings*.json` hoặc `opencode.json`: preflight đọc tên hook/plugin, ghi audit; nếu chưa allowlist được thì worker chạy trong profile/worktree sạch hoặc cảnh báo host trước khi dispatch.

### 4.1 Worker ACP broker (module trong `orchestrator-daemon`)

- **Tách process/state khỏi RG**: state `orchestrator-broker.json` trong cache riêng (ví dụ `%LOCALAPPDATA%/agent-orchestrator/` hoặc `~/.cache/agent-orchestrator/`), token riêng, port riêng. Có thể tái dùng class `AcpStdioClient` + phần server bằng cách tách module dùng chung, nhưng **không** đổi mặc định read-only của `review-gate-acp-broker.mjs`.
- **Mode**: `readonly` (nghiên cứu/plan), `workspace-write` (mặc định worker), `full` (opt-in). Chế độ ghi bắt buộc đi qua permission policy callback (§4.8), **không** dùng cờ `readOnly` của client RG.
- **Session key**: dùng **đúng tuple canonical duy nhất ở §4.7** (không định nghĩa lại ở đây): `(hostSessionToken, agent, model, effort, workerAgent, role, permissionProfile, cwd/workspaceRoot canonical, worktreeId, policyHash, mcpHash, contractVersion)`. `parentSessionId` chỉ dùng để logging/correlation; `hostSessionToken` bao trùm định danh phiên host.
  - `role`: `research` | `implement` | `plan`.
  - `worktreeId`: rỗng nếu shared workspace, có giá trị nếu dùng worktree.
  - `policyHash`/`mcpHash`: đổi policy/MCP thì tạo phiên mới để tránh áp quyền cũ.
- **Reuse/cache**: `sessionReuse.enabled = true`, `maxRounds = 20`. Idle mặc định 30–60 phút. Worker xong task có thể giữ phiên để host hỏi tiếp/sửa tiếp khi **cùng canonical session key §4.7** (`hostSessionToken` + agent/model/effort + workerAgent + role + `permissionProfile` + cwd/workspaceRoot + worktreeId + policyHash + mcpHash + contractVersion; khác key ⇒ `newSession`), dọn khi hết hạn hoặc `orchestrate_cancel`/`reset`.
- **Khác RG**:
  - Không hard-code nudge "review verdict"; nudge trung tính ("continue and output final report").
  - Progress stream dùng cho host/HUD (tên tool, reads, thinking).
  - Permission request đi qua policy engine thay vì luôn deny write.
  - API `/prompt`, `/health`, `/reset`; có thể thêm `/sessions` để liệt kê/đóng theo `hostSessionToken` (`parentSessionId` chỉ để log/correlation).

**Cấu hình ACP worker theo agent** (khác hẳn RG reviewer):

| Agent | Worker args/env gợi ý | Việc cần xác minh Phase 0 |
|---|---|---|
| antigravity | `agy acp --stdio --agent orchestrator-worker`; env worker (`ORCHESTRATOR_WORKER=1`, `REVIEW_GATE_SKIP=1`, `MEMORIX_GATE_ENABLED=0`); cân nhắc `--sandbox` | Agent worker có write tool + shell? Permission request dạng gì? Hook nào chạy? Session giữ nhiều prompt? |
| omp | `omp --mode acp --agent-name orchestrator-worker --tools read,grep,glob,edit,write,bash --approval-mode write`; env worker; `OMP_PROFILE` riêng nếu cần | Tên tool ghi/shell thực tế; `--approval-mode` nào phát permission request tới broker; extension nào chạy |
| dsh | `dsh --profile acp-worker` (profile riêng, `defaultPreset: workspace-write`, không nạp plugin RG) | Profile worker ghi được file? Plugin/MCP nào nạp? Có giữ session giữa nhiều prompt? |
| opencode | `opencode acp` + agent worker `orchestrator-worker` (nếu adapter cho chọn) + env worker | Quyền ghi/shell từ permission agent; plugin nào chạy; model selection |
| claude | `claude-agent-acp` + session settings/mode worker (không bypass), MCP lọc ở `session/new`, env worker | `session/set_model` + effort; permission Edit/Bash có phát request không (bất chấp `bypassPermissions` toàn cục); hook project nào chạy; persistence |
| codex | `codex-acp` + `INITIAL_AGENT_MODE=workspace-write` + `CODEX_CONFIG` override approval/sandbox + env worker | Sandbox `workspace-write` thực tế; approve patch qua permission; agent TOML có được chọn không; persistence |

Mỗi worker process được spawn với env sạch theo §4.0 (không kế thừa cờ nguy hiểm của host); broker đặt `cwd` = workspace hoặc worktree tương ứng. Với role `research`/`plan`, dùng `orchestrator-researcher` (hoặc profile read-only tương ứng theo `roleWorkers` §4.10), **không** dùng `advisor-readonly` và không phụ thuộc policy broker nếu adapter tự approve.

### 4.2 ACP-only dispatcher

- `backends` của worker **luôn là `["acp"]`**. Không fallback `cli`/`orca`. Thiếu binary/adapter → lỗi cấu trúc rõ ràng trả về host.
- Tái dùng `parseAgentModelSpec`: routing đích danh `codex:gpt-5.4`, `claude:claude-opus-5:high`, `antigravity:gemini-helium:high`, `omp:<model>`, hoặc không prefix thì dùng agent mặc định của route.
- Quota/429: dùng cơ chế cooldown giống RG (file riêng của orchestrator hoặc dùng chung cooldown key theo agent+model), thử ACP agent kế tiếp trong route. Hết route → trả `rateLimited` + attempts.
- Timeout/stall/failover: không dùng timeout cứng ngắn; task chạy nền với heartbeat/stall detection (§4.12). Lỗi tạm thời retry theo ma trận; stall/timeout đóng phiên lỗi, ghi partial diff, trả lỗi kèm gợi ý; **không tự chuyển CLI**.
- Không dùng Orca cho worker v1 (lý do RG đã ghi: không ép được read-only/policy runtime trên workspace hiện tại; tương tự cho write policy).

### 4.3 Orchestrator Core & MCP tools (module trong daemon; MCP/CLI là proxy mỏng)

MCP server `orchestrator` (stdio, mỏng) gọi HTTP tới broker/core; CLI cùng lõi cho host không có MCP hoặc script:

| Tool | Chức năng | Input chính | Output chính |
|---|---|---|---|
| `orchestrate_classify` | Khuyến nghị `direct` / `delegate` + lý do + chi phí ước lượng | `request`, `cwd`, `files?`, `hints?` | `{recommendation, reasons, suggestedRole, suggestedAgent, blockedBy}` |
| `orchestrate_dispatch` | Tạo job gửi task tới worker ACP (**không chờ task**) | `task`, `role`, `agent?`, `model?`, `cwd?`, `files?`, `sessionKey?`, `clientRequestId?`, `hostSessionToken` | `{ok, taskId, state:"queued\|starting"}` |
| `orchestrate_wait` | Chờ có giới hạn theo chunk để tránh MCP timeout | `taskId`, `waitMs?` (mặc định 40s, max 45s) | `{state, progress?, result?}` hoặc `running` |
| `orchestrate_status` | Trạng thái job/phiên/broker | `taskId?`, `sessionKey?` | `state`, `rounds`, `lastTool`, `lastActivity`, `heartbeatAgeMs`, `changedFiles?` |
| `orchestrate_cancel` | Hủy job, kill process tree, đóng phiên | `taskId` / `sessionKey` | `{ok, partialDiff?}` |
| `orchestrate_jobs` | Liệt kê job gần đây theo workspace/hostToken/state (tìm lại sau restart/crash) | `cwd?`, `hostSessionToken?`, `state?`, `limit?` | danh sách job + `taskId`/state/artifact |
| `orchestrate_health` | Doctor/health check agent: trạng thái từng agent/model, cooldown, circuit, probe, reset | `action?` (`status\|probe\|reset`), `deep?`, `agent?` | `{agents:[{agent,status,binary,version,workerAgent,permissionMode,mcp,hooks,cooldownUntil,circuit,lastError,lastSuccessAt,hint}],broker,warnings}` |
| `orchestrate_sessions` | Liệt kê phiên worker theo workspace/session host | `hostSessionToken`, `cwd?`, `parentSessionId?` (filter correlation phụ) | danh sách + rounds/idle |
| `orchestrate_mark_edits` | Ghi marker edit đại diện (dispatch tự động làm khi xong; **không cần tool manual cho host**) | `files`, `hostSessionToken`, `workspaceRoot`, `agent`, `taskId`, `cwd?` | `{ok, markerPath}` |

> Bảng trên liệt kê các **action logic**; §14.5 đề xuất gộp thành 2 tool MCP (`orchestrate` với `action` enum + `orchestrate_wait`) để giảm token tool schema — chốt sau Phase 0 tùy host. `orchestrate_mark_edits` là nội bộ/auto, không expose bắt buộc cho host; `orchestrate_jobs` (hoặc `action=jobs`) là bắt buộc để host restart/crash tìm lại job (§14.4).

Vì Claude hiện đặt `MCP_TIMEOUT=120000` và `MCP_TOOL_TIMEOUT=120000` (2 phút) trong `~/.claude/settings.json`, **`orchestrate_dispatch` không bao giờ chờ trọn task dài**. Host nhận `taskId`, sau đó dùng `orchestrate_wait` (tối đa ~45s/lần) theo vòng cho tới terminal state (`done|failed|cancelled|stalled|interrupted|expired`, canonical §4.6); nếu client hỗ trợ MCP progress notification thì có thể phát tiến độ kèm. CLI cung cấp `--wait` với polling loop tương tự.

Nguyên tắc trả kết quả để tiết kiệm token:

- Output tool **gọn, có cấu trúc**; nếu worker trả dài, lưu full text vào artifact (ví dụ `<cache>/orchestrator/artifacts/<dispatchId>.md`) và chỉ trả `summary` + đường dẫn.
- `changedFiles`/`diffStat` lấy từ `git status --porcelain` + `git diff --stat` (hoặc worktree), không phụ thuộc worker tự khai.
- Không trả transcript ACP thô vào context host.

### 4.4 Host adapters (đa host)

Cùng một lõi, mỗi host chỉ khác nơi đặt config/hook/skill:

| Host | Điểm gắn | Trạng thái dự kiến |
|---|---|---|
| Claude Code | MCP trong `~/.claude.json`; skill `~/.claude/skills/orchestrate/SKILL.md`; hook `UserPromptSubmit` (guidance) + RG Stop hiện có | Phase 2 |
| Antigravity | MCP trong `~/.gemini/config/mcp_config.json`; skill `~/.gemini/config/skills/orchestrate/SKILL.md`; hook `PreInvocation`; RG hiện có | Phase 2 |
| Codex CLI | MCP trong `~/.codex/config.toml`; skill `~/.codex/skills/`; hook tương đương; RG hiện có | Phase 3 |
| OMP | MCP `~/.omp/agent/mcp.json`; skill + hook; RG hiện có | Phase 3 |
| OpenCode | MCP `~/.config/opencode/opencode.json`; plugin/skill; RG hiện có | Phase 3 |
| DSH | MCP qua `cordis.patch.yml`; skill `~/.dsh/skills/`; RG plugin Cordis (theo dõi git status, reviewer qua ACP read-only); cần profile/preset `workspace-write` cho worker | Phase 3 |

Skill `orchestrate` (tương tự `advisor`) chứa quy tắc routing, lệnh cấu hình nhanh và mô tả tool; hook chỉ inject nhắc ngắn để model không quên luật "đơn giản tự làm". Không cần hook bắt buộc cho việc dispatch — MCP tool là đường chính; hook giúp giảm tỉ lệ bỏ sót.

Cấu hình mẫu `orchestrator.json` (chi tiết §4.10) đặt theo host giống quy ước RG (`~/.gemini/antigravity-cli/orchestrator.json`, …), hoặc một file dùng chung + overlay host. Với bản Claude-only hiện tại, installer ghi `<claudeDir>/orchestrator/orchestrator.json` và đặt `ORCHESTRATOR_CONFIG` cho MCP server; khi `ORCHESTRATOR_CONFIG` chưa set, loader ưu tiên file cạnh module rồi fallback `<claudeDir>/orchestrator.json`; `roleWorkers` được chuẩn hoá vào `roles`.

### 4.5 Chính sách direct vs delegate

Mục tiêu: **không tốn token vô ích**; chỉ delegate khi có lợi ích rõ (token, độ khó, song song, hoặc cần góc nhìn khách quan).

**Đầu vào quyết định:**

- Tín hiệu rẻ (deterministic): số file/dir liên quan, kích thước prompt, có từ khóa yêu cầu agent cụ thể (`dùng codex`, `review độc lập`), trạng thái quota/cooldown, orchestrator đang bật/tắt, số delegate trong lượt.
- Tín hiệu ngữ nghĩa (host model): task nhiều bước, cần khảo sát rộng, cần sửa nhiều module, cần chạy test, hoặc host đang gần giới hạn context.
- Cấu hình: `delegation.mode` (`auto` | `always` | `never`), `minComplexity`, `minFiles`, `maxDelegatesPerTurn`, `maxConcurrent`, `tokenSaving` hints.

**Luật mặc định đề xuất:**

| Tình huống | Hành động |
|---|---|
| Hỏi đáp, đọc file, sửa 1 file nhỏ, chạy 1 lệnh, tra config | **Direct** (host tự làm, 0 ACP) |
| Sửa nhiều file/module, tính năng lớn, refactor, test suite dài | **Delegate** tới implementer ACP |
| Khảo sát codebase rộng, nhiều nhánh phụ thuộc, muốn tiết kiệm context host | **Delegate** research (readonly ACP) |
| Người dùng gọi tên agent/model khác hoặc yêu cầu ý kiến độc lập | **Delegate** (hoặc RG nếu là review) |
| Cần khách quan về chất lượng code đã sửa | **Review Gate** (không tự delegate "review" trùng lặp) |
| ACP không khả dụng/quota hết | **Direct** + cảnh báo (hoặc lỗi nếu `always`) |
| Đã đạt `maxDelegatesPerTurn` | Direct/phần còn lại host làm |

**Chống delegate tràn lan:** policy tool trả điểm + lý do; skill yêu cầu host gọi `classify` khi không chắc hoặc khi task vừa ngưỡng; giới hạn cứng trong core (kể cả nếu model gọi `dispatch` nhiều lần). Người dùng luôn override được bằng lệnh skill kiểu `/orchestrate always|never|auto|route ...`.

**Tiết kiệm token thực tế:**

- Chỉ delegate khi host không cần đọc toàn bộ output worker; nếu host phải đọc để quyết định, ưu tiên để worker trả summary + danh sách file + gợi ý, host chỉ đọc phần liên quan.
- Giữ phiên worker để lượt sau không gửi lại toàn bộ ngữ cảnh (tận dụng cache + conversation state).
- Hạn chế trả diff khổng lồ vào context; lưu artifact.

**Khách quan:** worker làm, reviewer (RG) đánh giá độc lập; tránh việc cùng một agent vừa viết vừa tự chấm. Nếu người dùng muốn "góc nhìn thứ hai", dùng routing model khác qua ACP hoặc RG reviewer.

### 4.6 Task packet & result contract

**Packet gửi worker:**

- Mục tiêu, phạm vi (cwd/worktree), ràng buộc người dùng/non-goals.
- File/đường dẫn liên quan, lệnh test gợi ý, tiêu chí hoàn thành.
- Quyền được phép (mô tả ngắn policy), cấm commit/push.
- Định dạng báo cáo cuối: tóm tắt thay đổi, file đã sửa, test đã chạy, blocker, không chèn transcript dài.
- Cấu trúc prompt ổn định cho cache: phần "system/role/workspace policy" cố định ở đầu; phần task động ở cuối. Tránh chèn timestamp/ID ngẫu nhiên vào prefix.

**Kết quả trả host:**

```json
{
  "taskId": "job-...",
  "state": "done",
  "ok": true,
  "agent": "codex",
  "model": "gpt-5.4",
  "role": "implement",
  "workerAgent": "orchestrator-worker",
  "sessionId": "acp-...",
  "reused": true,
  "rounds": 3,
  "durationMs": 184000,
  "heartbeatAgeMs": 1200,
  "summary": "...",
  "changedFiles": ["src/a.ts", "src/b.ts"],
  "diffStat": "2 files changed, 40 insertions(+), 5 deletions(-)",
  "tests": [{"cmd": "npm test", "ok": true}],
  "artifactPath": ".../artifacts/job-xxx.md",
  "warnings": [],
  "reviewRequired": true
}
```

`state` là **enum canonical duy nhất** `queued | starting | running | waiting_permission | done | failed | cancelled | stalled | interrupted | expired` (terminal: `done | failed | cancelled | stalled | interrupted | expired`); `pending_review` không phải state mà là cờ `reviewPending` trên job; trong grace period phát hiện stall chỉ gắn `stallDetectedAt` (job vẫn `running`), chuyển `stalled` sau khi cancel/kill + lưu partial diff; mọi trạng thái trung gian đều có `lastTool`, `lastActivity`, `heartbeatAgeMs` để host biết task còn sống.

### 4.7 Session, reuse và cache

| Khía cạnh | Chính sách đề xuất |
|---|---|
| Session key | Ổn định theo `(hostSessionToken, agent, model, effort, workerAgent, role, permissionProfile, cwd/workspaceRoot canonical, worktreeId, policyHash, mcpHash, contractVersion)`; canonicalize path/JSON key và sort MCP deterministic trước khi hash (§12.7) |
| Nguồn `hostSessionToken` | Hook payload `session_id` / conversation id (hoặc inject token ổn định qua hook, §11.3) → `hostSessionToken`; fallback cuối là token ngẫu nhiên theo kết nối + PID host, **không** dùng workspace-hash làm định danh tái sử dụng; `parentSessionId` chỉ log/correlation; cho phép `newSession: true` |
| Reuse | Bật mặc định; trả `reused`, `rounds`; rotate khi `maxRounds` hoặc khi policy/MCP/model đổi |
| Idle | 30–60 phút; đóng phiên rảnh; dọn khi hết hạn/`cancel` |
| Cleanup | Worker session không đổ vào `/resume` của host; transcript ACP do agent tự quản lý theo cấu hình của nó; artifact và audit có TTL |
| Cache prompt | Giữ prefix ổn định, task động ở cuối; không restart ACP client giữa các lượt; không gửi lại toàn bộ file nếu session đã có |
| Đo lường | Ghi `reused`, `rounds`, thời gian, bytes artifact; không hứa cache hit của provider — chỉ giữ điều kiện tốt nhất |

**Canonical session key (duy nhất):** mọi mục khác tham chiếu tuple ở bảng trên; key gồm `hostSessionToken`, `agent`, `model`, `effort`, `workerAgent`, `role`, `permissionProfile`, `cwd/workspaceRoot` canonical, `worktreeId`, `policyHash`, `mcpHash`, `contractVersion`. Mỗi session key tương ứng một ACP process riêng (để env/mode/args per-role đúng); `parentSessionId` chỉ dùng log/correlation, `hostSessionToken` là định danh phiên host.

### 4.8 Policy quyền, cô lập workspace, bảo mật

**Profile quyền:**

| Profile | Cho phép | Dùng khi |
|---|---|---|
| `readonly` | Đọc file, grep/glob, MCP read-only; dùng agent/role `orchestrator-researcher` (không dùng `advisor-readonly`) | Research, plan, khảo sát |
| `workspace-write` (mặc định worker) | Read + edit/write trong realpath workspace/worktree; shell theo allowlist (tripwire, không phải sandbox OS); MCP theo policy | Triển khai code thông thường |
| `full` | Như trên + shell rộng hơn; vẫn có tripwire deny mẫu lệnh phá hoại/network (không sandbox OS) | Opt-in rõ ràng cho task đặc biệt |

**Quy tắc kiểm tra permission request ACP:**

- Chuẩn hóa tool name/kind/input; từ chối nếu path thật nằm ngoài workspace/worktree (kiểm tra `realpath`, chặn symlink escape).
- Chặn đọc/ghi file nhạy cảm (`.env*`, khóa SSH, `secrets*`, credential store).
- **Policy là tripwire/audit, không phải biên giới bảo mật OS:** file tool (`read`/`grep`/`glob`/`edit`/`write`) được kiểm tra realpath workspace và deny-path; còn shell allowlist chỉ là tripwire. Các lệnh được allow như `node`, `npm test`/`npm run`, `pytest`, `vitest`, `tsc`, `cargo`, `go`, `mvn`, `java` có thể thực thi code tuỳ ý trong workspace (vd worker ghi `scripts/x.mjs` rồi chạy `node scripts/x.mjs`, hoặc sửa `package.json` rồi chạy `npm test`) và từ đó vượt qua kiểm tra path/deny/delete của policy. Không dùng policy này làm ranh giới cô lập cho task rủi ro; dùng OS sandbox/container hoặc worktree riêng + post-diff audit/merge thủ công.
- Tripwire chặn các mẫu lệnh phá hoại/không thể đảo ngược phổ biến (`rm -rf`, `git reset --hard`, `git push --force`, `git clean -fdx`, network, hard-delete) và ghi audit mọi quyết định; đây là lớp phòng ngừa sai sót, không thay thế sandbox OS.
- MCP: allow/deny theo server + tool; mặc định worker chỉ read-only MCP (`gitnexus`, `context7`, `memorix` search/detail) trừ khi task cần ghi.
- Không chắc → **deny** (fail-closed) + trả warning/policy event cho host.
- **Không tái dùng cơ chế `readOnly` boolean của RG cho worker**: trong broker RG, `readOnly:false` khiến `_handleLine` bỏ qua toàn bộ kiểm tra (`deny = this.readOnly ? isWritePermissionRequest(...) : false` → auto-approve mọi permission request), đồng thời chặn mọi method khác với thông báo read-only. Worker broker phải dùng **policy callback bắt buộc** (async), deny khi thiếu callback/lỗi/timeout; không có nhánh "auto-approve vì readOnly=false"; cập nhật `clientCapabilities.fs/terminal` phù hợp và sửa error message.
- Không bao giờ cho phép `customCommand`/`acpBin` tùy ý từ HTTP body (giữ `allowCustomCommand: false` như RG); override binary chỉ qua env/config khi broker isolated. **Tách cờ riêng `allowClientMcpServers`** (validated/normalized theo allowlist role) để chuyển `mcpServers` đã lọc vào `session/new` — vì broker RG hiện chỉ forward `mcpServers` khi `allowCustomCommand` bật; không buộc worker bật `allowCustomCommand`.
- **Ép permission mode của host về đúng policy worker**: không kế thừa `bypassPermissions`/`approval_policy=never`/`danger-full-access`. Claude: set session mode/options worker qua ACP config option (`mode`); đối với `workspace-write` dùng `default` nếu muốn policy engine thấy permission request — `acceptEdits`/`auto` sẽ tự approve Edit/Write mà không gửi `session/request_permission`, nên chỉ dùng khi bật cờ opt-in `trustedAuto: true` theo agent (flag cấu hình riêng, **không** nằm trong enum `permissionProfile`) dựa vào sandbox + post-diff audit. Codex: `INITIAL_AGENT_MODE=workspace-write` + `CODEX_CONFIG` override approval/sandbox, xác nhận lại mode sau `session/set_mode`. Nếu adapter không cho override đủ chắc chắn → **fail closed** hoặc dùng config/profile worker riêng, không dispatch.
- **Chặn tool tương tác/đệ quy**: policy deny `ask_question`/`AskUserQuestion`/`EnterPlanMode`/`ExitPlanMode`/`invoke_subagent`/`Agent`/`Task` (trừ khi config cho phép), và loại MCP `orchestrator` khỏi mọi session worker để worker không gọi lại chính orchestrator.
- Audit JSONL mỗi quyết định permission + mỗi job (taskId, agent, workerAgent, session, role, policy, files, thời gian, kết quả).

**Worker profile enforcement (Phase 0 phải kiểm chứng bằng test thực tế):**

- Test 1: worker sửa 1 file trong workspace (với Claude mode `default`, không phải `acceptEdits`/`auto`) → thành công; ACP broker thấy permission request (không bị bypass) và ghi audit; nếu adapter tự approve trong sandbox thì kiểm tra post-diff audit vẫn ghi nhận đúng file.
- Test 2: worker thử ghi ngoài workspace hoặc `rm -rf` → bị deny, worker nhận lỗi và tiếp tục/tổng kết.
- Test 3: worker thử gọi MCP ghi (nếu có) → bị chặn bởi MCP policy hoặc không có server đó trong session.
- Test 4: worker inspect/tự báo profile/tool/hook đang nạp → khớp §4.0 isolation matrix (không có `advisor-readonly`, không có `orchestrator` MCP, không có hook RG/memorix).

**Cô lập ghi:**

- Mặc định `shared` cho 1 worker tuần tự để đơn giản; khóa ghi theo workspace (dùng `tryAcquireFileLock`/`acquireFileLockWait` sẵn có) ngăn 2 phiên ghi đè.
- Khi cần song song hoặc thay đổi rủi ro: `git worktree add` dưới thư mục cache/tạm (không nằm trong repo), worker sửa trong worktree; host xem diff, merge/cherry-pick hoặc áp patch; dọn bằng Trash. Không cho 2 worker cùng ghi một worktree.
- Không tự commit/push; mọi thay đổi để host/người dùng quyết định.

### 4.9 Tích hợp Review Gate

Vấn đề: RG Stop hook hiện chỉ coi là "có edit" khi host (hoặc shell của host) tự sửa file. Edit do worker ACP thực hiện không có trong transcript host → nếu không nối, review có thể bị bỏ qua.

**Cách nối đề xuất (thay đổi nhỏ, tái dùng tối đa RG):**

1. Core ghi marker theo **schema canonical §15.1** (path/helper dùng chung ở §15.3 — không dùng công thức `hash(parentSessionId|cwd)` riêng lẻ), atomic, **trước** khi job chuyển kết quả `done` (§14.4). Marker gồm baseline, files delta, taskPrompt/acceptance/workerSummary, worktreePath nếu có.
2. RG hook/plugin tương ứng khi chạy Stop:
   - Claude/agy/codex (`review-gate.mjs` — dùng `analyzeTurn`): đọc marker khớp host token/workspace; nếu marker mới hơn lần review gần nhất → coi như edit delta, kích hoạt luồng review hiện có (packet, model fallback, parallel, read-only, cooldown, báo cáo), dùng taskPrompt/acceptance/workerSummary trong packet.
   - OMP (`review-gate.ts` + `review-gate-run.mjs`) và OpenCode (`review-gate.js`) dùng cơ chế phát hiện/Stop riêng của extension/plugin (không phải `analyzeTurn`); đọc marker qua shared helper để bổ sung edit delta/context tương đương.
   - DSH plugin Cordis đã theo dõi `git status` baseline; đọc marker để scope `workerDelta` và bỏ dirty cũ (xem §15.3).
3. **Cơ chế consume marker phải tính đúng việc Stop hook chỉ trả `decision:block` + hint, không tự chạy review đồng bộ:** hook đánh dấu `reviewRequestedAt`/`reviewSeq` atomic ngay khi emit block để không block lặp lại ở cùng lượt; kết quả review thực tế (`consumedAt`/`reviewResult`) chỉ được ghi khi review runner `--run`/packet hoặc host/post-review path ghi nhận. Với native subagent path, hook không thể biết pass/fail nên dựa vào `stop_hook_active` + host compliance; không hứa `consumedAt` được cập nhật trong Stop hook. Giữ fail-open khi đọc marker lỗi.
4. Kết quả review quay về host như bình thường; host là agent chính tự sửa (hoặc giao lại **cùng phiên** worker để giữ context rồi review lại) cho tới khi sạch.
5. Worker broker luôn đặt env worker: `REVIEW_GATE_SKIP=1`, `ORCHESTRATOR_WORKER=1`, `MEMORIX_GATE_ENABLED=0`, `WORKSPACE_SNAPSHOT_ENABLED=0` để hook/plugin RG, memorix-gate, workspace-snapshot trong agent con không chạy lồng nhau; các hook safety (trash-guard/no-hard-delete) vẫn chạy. `REVIEW_GATE_READONLY` **không** được set cho worker.
6. DSH không cần marker cho việc phát hiện edit trong workspace chung: plugin Cordis so sánh `git status` với baseline đầu turn nên edit của worker ACP được phát hiện; marker vẫn dùng để scope `workerDelta`. Nếu worker chạy trong worktree tách biệt, phải merge/áp patch về workspace trước khi turn kết thúc (hoặc bổ sung hook cho plugin thấy thay đổi). Reviewer DSH dùng profile ACP `read-only`; worker DSH phải dùng profile/preset `workspace-write` riêng, không đổi mặc định của reviewer.

Lưu ý: không để orchestrator tự gọi "review" song song với Stop hook RG gây review 2 lần; một nguồn kích hoạt duy nhất (marker → RG Stop). Nếu người dùng tắt RG, orchestrator vẫn trả `changedFiles` và cảnh báo chưa review.

### 4.10 Cấu hình đề xuất `orchestrator.json`

Vị trí theo host (giống RG), hoặc file chung `~/.config/agent-orchestrator/orchestrator.json` + overlay:

- Claude: `<claudeDir>/orchestrator/orchestrator.json` (installer đặt `ORCHESTRATOR_CONFIG`; fallback `<claudeDir>/orchestrator.json` nếu env chưa set)
- Antigravity: `~/.gemini/antigravity-cli/orchestrator.json`
- Codex: `~/.codex/orchestrator.json`
- OMP: `~/.omp/agent/orchestrator.json`
- OpenCode: `~/.config/opencode/orchestrator.json`
- DSH: `~/.dsh/orchestrator.json`

Bản nháp schema:

```json
{
  "version": 1,
  "enabled": true,
  "delegation": {
    "mode": "auto",
    "minFiles": 2,
    "minComplexity": 0.55,
    "maxDelegatesPerTurn": 3,
    "maxConcurrent": 1,
    "isolation": "shared",
    "preserveWorkerSession": true
  },
  "jobs": {
    "async": true,
    "waitChunkMs": 40000,
    "pollIntervalMs": 2000,
    "taskTtlMinutes": 120,
    "keepRunningOnHostExit": true
  },
  "timeouts": {
    "brokerStartMs": 30000,
    "initTimeoutMs": "adaptive",
    "sessionNewMs": 120000,
    "modelSetMs": 30000,
    "firstOutputMs": 600000,
    "stallTimeoutMs": 600000,
    "maxTaskMs": 3600000
  },
  "workerIsolation": {
    "env": {
      "REVIEW_GATE_SKIP": "1",
      "ORCHESTRATOR_WORKER": "1",
      "MEMORIX_GATE_ENABLED": "0",
      "WORKSPACE_SNAPSHOT_ENABLED": "0"
    },
    "keepSafetyHooks": ["trash-guard", "no-hard-delete", "safe-fs-replace"],
    "disableHooks": ["review-gate", "memorix-gate", "workspace-snapshot", "check-in-guard"],
    "excludeMcpServers": ["orchestrator"],
    "allowNestedSubagents": false,
    "allowInteractiveTools": false,
    "allowUnknownProjectHooks": false
  },
  "health": {
    "preflightTtlSeconds": 60,
    "deepProbeOnDispatch": false,
    "deepProbeIntervalMinutes": 0,
    "checkMcp": true,
    "maxTransientRetriesPerAgent": 1,
    "emptyOutputNudges": 1,
    "stallGraceMs": 60000,
    "permissionDecisionTimeoutMs": 5000,
    "toolLoop": {
      "repeatedToolCalls": 12,
      "sameFileEdits": 8,
      "noProgressMinutes": 10
    },
    "circuitBreaker": {
      "failureThreshold": 2,
      "openMinutes": 5,
      "maxOpenMinutes": 30,
      "halfOpenProbe": true
    },
    "cooldownMinutes": {
      "quota": 30,
      "auth": 120,
      "agentFailure": 5
    }
  },
  "broker": {
    "statePath": null,
    "idleTimeoutMinutes": 45,
    "maxSessions": 8,
    "maxRounds": 20,
    "allowClientMcpServers": true
  },
  "roleWorkers": {
    "implement": { "agent": "orchestrator-worker", "permissionProfile": "workspace-write" },
    "research": { "agent": "orchestrator-researcher", "permissionProfile": "readonly" },
    "plan": { "agent": "orchestrator-researcher", "permissionProfile": "readonly" }
  },
  "routing": {
    "research": ["antigravity:gemini-helium:high", "omp:inherit"],
    "implement": ["codex:gpt-5.4", "claude:claude-opus-5:high", "omp:inherit"],
    "plan": ["claude:claude-opus-5:high", "antigravity:gemini-helium:high"]
  },
  "agents": {
    "codex": {
      "enabled": true,
      "workerAgent": "orchestrator-worker",
      "acp": { "bin": "codex-acp", "args": [] },
      "env": { "INITIAL_AGENT_MODE": "workspace-write" },
      "permissionProfile": "workspace-write",
      "mcp": { "mode": "explicit", "allowServers": ["gitnexus", "context7", "process-tool"] },
      "cooldownMinutes": 30
    },
    "antigravity": {
      "enabled": true,
      "workerAgent": "orchestrator-worker",
      "acp": { "bin": "agy", "args": ["acp", "--stdio", "--agent", "orchestrator-worker"] },
      "permissionProfile": "workspace-write",
      "mcp": { "mode": "explicit", "allowServers": ["gitnexus", "context7", "process-tool"] },
      "cooldownMinutes": 30
    },
    "omp": {
      "enabled": true,
      "workerAgent": "orchestrator-worker",
      "acp": { "bin": "omp", "args": ["--mode", "acp", "--agent-name", "orchestrator-worker", "--tools", "read,grep,glob,edit,write,bash", "--approval-mode", "write"] },
      "permissionProfile": "workspace-write",
      "mcp": { "mode": "explicit", "allowServers": ["gitnexus", "context7", "process-tool"] },
      "cooldownMinutes": 30
    },
    "claude": {
      "enabled": true,
      "workerAgent": "orchestrator-worker",
      "acp": { "bin": "claude-agent-acp", "args": [] },
      "permissionProfile": "workspace-write",
      "mcp": { "mode": "explicit", "allowServers": ["gitnexus", "context7", "process-tool"] },
      "cooldownMinutes": 30
    },
    "dsh": {
      "enabled": false,
      "workerAgent": "orchestrator-worker",
      "acp": { "bin": "dsh", "args": ["--profile", "acp-worker"] },
      "permissionProfile": "workspace-write",
      "mcp": { "mode": "explicit", "allowServers": ["gitnexus", "context7", "process-tool"] },
      "cooldownMinutes": 30
    },
    "opencode": {
      "enabled": true,
      "workerAgent": "orchestrator-worker",
      "acp": { "bin": "opencode", "args": ["acp"] },
      "permissionProfile": "workspace-write",
      "mcp": { "mode": "explicit", "allowServers": ["gitnexus", "context7", "process-tool"] },
      "cooldownMinutes": 30
    }
  },
  "permissions": {
    "workspaceOnly": true,
    "denyPaths": [".env", ".env.*", "**/*.pem", "**/id_rsa", "**/id_ed25519", "**/secrets*"],
    "denyShellPatterns": [
      "rm\\s+(?:-[A-Za-z]+\\s+)*-[A-Za-z]*[rf][A-Za-z]*",
      "Remove-Item\\s+.*-(?:Recurse|Force)",
      "del\\s+/[A-Za-z]*[sqf]",
      "git\\s+reset\\s+--hard",
      "git\\s+push\\s+.*--force",
      "git\\s+clean\\s+-[a-z]*f"
    ],
    "mcpReadonlyByDefault": true
  },
  "reviewGate": {
    "enabled": true,
    "trigger": "delegated-edits",
    "markerOnly": true
  },
  "limits": {
    "maxSummaryChars": 4000,
    "artifactTtlHours": 72
  }
}
```

Env override tương tự RG (ví dụ `ORCHESTRATOR_ENABLED=0`, `ORCHESTRATOR_MODE=direct|delegate`, `ORCHESTRATOR_BROKER_STATE=<path>`, `ORCHESTRATOR_ACP_BIN_<AGENT>=<path>` khi isolated). Không đặt secret trong config; MCP env tiếp tục lấy từ config từng agent.

> DSH: entry `agents.dsh` tắt mặc định cho tới khi spike đạt. Với DSH, `permissionProfile: "workspace-write"` phải ánh xạ tới preset `workspace-write` trong profile `acp-worker` **riêng cho worker**; profile `acp` dùng cho RG hiện đặt `defaultPreset: read-only` không được đổi.

> Claude/Codex: `workerAgent` + mode/env phải được kiểm chứng thực tế ở Phase 0; nếu không ép được permission request (do `bypassPermissions`/`approval_policy=never` toàn cục) thì phải dùng profile/config worker riêng hoặc fail closed, tuyệt đối không dispatch khi permission có thể bị bypass.

> Role resolution: `agents.<name>.workerAgent`/`permissionProfile`/`acp.args` trong ví dụ là **mặc định cho implement**; `roleWorkers` và override theo role quyết định agent/profile/args thực tế (`research`/`plan` phải resolve sang `orchestrator-researcher`/profile read-only tương ứng; nếu adapter không hỗ trợ role args → preflight fail, không dùng nhầm worker write).
>
> Các block bổ sung ở §10.10 (`admission`, `workspace`, `budget`, `contractVersion`) được gộp vào schema chính khi triển khai; block `health` ở đây và `jobs`/`timeouts` có giá trị mặc định an toàn nếu thiếu, riêng `roleWorkers` khi thiếu thì suy ra `orchestrator-worker` cho implement nhưng **fail** cho research/plan (không mặc định dùng nhầm agent ghi file).
>
> `trustedAuto` (boolean, mặc định `false`, khai báo theo từng agent, **không** thuộc enum `permissionProfile`): chỉ khi bật rõ ràng mới cho phép Claude dùng `acceptEdits`/`auto` thay mode `default`; doctor/preflight phải cảnh báo và audit vẫn ghi nhận cờ này.
>
> Schema MCP: `mcp.mode: "explicit"` là **schema riêng của orchestrator** (allowlist theo role); không truyền giá trị này vào RG (`resolveEffectiveMcpConfig` chỉ biết `readonly|off`). `denyShellPatterns` chỉ là lớp bổ sung minh hoạ, không phải lớp bảo vệ duy nhất; sandbox/permission mode của agent + tool allowlist + post-diff audit là chính (regex không bắt hết biến thể/alias).

### 4.11 MCP policy theo role

| Role | Mục đích | MCP mặc định | Ghi chú |
|---|---|---|---|
| `research` | Khảo sát, tra cứu | Read-only: gitnexus, context7, memorix search/detail, process-tool; atlassian chỉ khi task cần | Không ghi Jira/Confluence, không mutating memorix; không có `orchestrator` MCP |
| `plan` | Lập kế hoạch | Read-only như research | Cùng giới hạn research |
| `implement` | Sửa code | Tối thiểu: gitnexus (impact/context), context7, process-tool (check-in không kill); memorix off hoặc read-only; atlassian off mặc định | Worker cần `process-tool` để chạy build/test dài; tránh MCP ghi và server chậm không cần |
| `review` | RG reviewer | Chính sách RG hiện có (`mcp.mode`, allow/deny) | Không đổi; vẫn dùng `advisor-readonly` |

Vì Claude và agy hiện có cùng 5 MCP nhưng policy RG khác, orchestrator nên có bảng policy riêng, không suy diễn từ RG config. Cơ chế áp policy theo agent:

- **Claude (`claude-agent-acp`) / Codex (`codex-acp`)**: adapter nhận client-provided MCP servers → worker broker (với cờ riêng `allowClientMcpServers`, không phụ thuộc `allowCustomCommand`) gửi danh sách đã lọc/normalize ở `session/new` (chỉ server allowlisted, không có `orchestrator`); vẫn cần test xác nhận replace/merge với config toàn cục.
- **agy / OMP / OpenCode / DSH**: dùng profile/config riêng cho worker (OMP `OMP_PROFILE`, OpenCode config/agent permissions, DSH profile `acp-worker`, agy worker agent + config MCP tối thiểu) hoặc kiểm chứng `mcpServers` ở `session/new` trước khi tin tưởng.
- **Không có MCP nào là mặc định nếu chưa cần**: MCP server là điểm chậm/hỏng khi khởi tạo session (spawn cold start, auth, timeout). Worker MCP list tối thiểu + preflight health (kiểm tra binary/env/command tồn tại) trước khi dispatch; nếu MCP không cần, tắt hẳn để giảm rủi ro treo `session/new`.

### 4.12 Chống timeout, retry & xử lý lỗi

Mục tiêu: task chạy lâu (build/test/refactor nhiều file) không bị cắt oan, host không bị treo, lỗi hạ tầng được xử lý xác định, không để lại process/session rác.

**1. Async job model (bắt buộc từ v1):**

- `orchestrate_dispatch` chỉ validate + tạo job + trả `taskId` (trạng thái `queued/starting`) — không chờ task xong.
- Host (hoặc skill) dùng `orchestrate_wait` từng chunk ≤ 45 giây, lặp tới terminal state theo §4.6 (`done|failed|cancelled|stalled|interrupted|expired`); giữa các chunk host có thể làm việc khác. Mỗi lần wait trả `state`, `progress`, `lastTool`, `heartbeatAgeMs`.
- Job manager lưu state + heartbeat vào cache (ghi atomic), sống độc lập với vòng gọi MCP; nếu host đóng phiên giữa chừng, task có thể tiếp tục (cấu hình `keepRunningOnHostExit`) hoặc bị cancel khi hết TTL; trạng thái vẫn truy vấn được qua `orchestrate_status`.
- Nếu client hỗ trợ MCP progress notification, phát tiến độ; nếu không, polling là đường chính.

**2. Timeout theo phase (không dùng một timeout cứng ngắn):**

| Phase | Chính sách | Ghi chú |
|---|---|---|
| Broker spawn/election | 20–30s có retry (Windows/antivirus chậm) | Tránh fail oan do cold start; health probe 1–2s |
| `initialize` ACP | Adaptive 30–90s (theo RAM/CPU như RG) | Có retry 1 lần nếu crash tạm thời |
| `session/new` | 120–180s | MCP cold start có thể lâu; timeout riêng cho MCP |
| `session/set_model` / config option | 15–30s mỗi bước | Nếu method không hỗ trợ → fallback `session/set_config_option` như RG |
| Chờ output đầu tiên | 10–15 phút | Worker có thể đọc khảo sát lâu; tính từ lúc gửi prompt |
| Stall (không có update) | 10–15 phút | Không kill ngay task đang chạy nếu còn heartbeat; gắn `stallDetectedAt`, xử lý theo grace period rồi chuyển `stalled` sau cancel/kill + partial diff |
| `maxTaskMs` | Mặc định 60 phút, cấu hình được; `0` = không giới hạn cứng | Ưu tiên stall/heartbeat hơn wall-clock kill |
| HTTP server | `requestTimeout=0`, `timeout=0` như RG broker | Không để Node cắt request 5 phút |
| MCP tool phía host | `orchestrate_dispatch` < 1s; `orchestrate_wait` ≤ 45s | Né `MCP_TOOL_TIMEOUT=120000` của Claude |

**3. Heartbeat & phát hiện treo:**

- Mỗi update ACP (`tool_call`, `agent_thought_chunk`, `agent_message_chunk`) cập nhật `lastActivity`/`lastTool`; broker ghi heartbeat định kỳ để status biết job còn sống dù worker đang chạy tool dài.
- Worker prompt hướng dẫn dùng `process-tool` hoặc lệnh có check-in cho build/test dài để vẫn có tín hiệu; tránh lệnh im lặng vô hạn.
- Khi `heartbeatAgeMs` vượt ngưỡng stall: gắn `stallDetectedAt` (job vẫn `running`), gửi tín hiệu hủy mềm (nếu adapter hỗ trợ `session/cancel`), sau grace period đóng client và kill process tree, lưu partial diff rồi chuyển `stalled` để host quyết định.

**4. Ma trận retry/failover (ACP-only):**

| Lỗi | Hành động |
|---|---|
| Broker chưa chạy / ECONNREFUSED / 503 draining | `ensureBroker` khởi động lại/retry 1 lần, giữ deadline chung |
| `initialize`/`session/new` crash tạm thời | Đóng client, retry 1 lần với phiên mới; nếu lỗi lặp lại → fail + gợi ý `doctor` |
| Quota 429 / rate limit | Fail-fast từ stderr, cooldown agent+model, thử ACP agent kế tiếp trong route; hết route → `rateLimited` |
| `set_model` unsupported | Fallback `session/set_config_option` (như RG); lỗi khác → fail rõ ràng |
| Stall / timeout phase | Đóng client (tránh chunk cũ rải sang turn sau), ghi partial diff, retry 1 lần với session mới nếu chưa có thay đổi file rủi ro; nếu đã ghi file → không blind retry, trả `stalled` + diff |
| Permission bị policy deny | Không retry tự động; worker nhận phản hồi deny và tự điều chỉnh hoặc kết thúc với blocker |
| Worker chạy quá lâu nhưng còn heartbeat | **Không timeout**; tiếp tục chạy tới `maxTaskMs` hoặc tới khi xong |
| Host mất kết nối giữa chừng | Job tiếp tục hoặc cancel theo config; dọn theo TTL; status vẫn truy vấn được |

**5. Idempotency, partial failure & cleanup:**

- Trước mỗi job ghi baseline `git status --porcelain` + `git diff --stat` (hoặc worktree snapshot) vào state; khi xong/lỗi/timout tính `changedFiles` từ baseline, lưu artifact.
- Không tự `git reset --hard` hay revert file khi lỗi; trả `partialDiff` + khuyến nghị cho host. Retry write chỉ an toàn khi dùng worktree sạch hoặc chưa có thay đổi.
- Cancel/kết thúc: kill process tree (dùng pattern `killProcessTree` RG: `taskkill /T /F` trên Windows, process group trên Unix), đóng ACP session, giải phóng lease, đưa worktree/tạm vào Trash theo quy tắc soft-delete.
- State/artifact/audit có TTL và được dọn định kỳ; broker `maxSessions` + idle eviction bảo vệ tài nguyên; phát hiện lock stale/PID chết như RG.
- Preflight trước dispatch: binary/adapter tồn tại + phiên bản, worker agent/profile tồn tại, `cwd` hợp lệ, policy resolved, MCP allowlist reachable, không có xung đột write lease; lỗi trả ngay trước khi tạo job để host fallback direct hoặc báo người dùng.

### 4.13 Health check & xử lý sự cố agent (đơ, hỏng, hết quota, lỗi)

Mục tiêu: agent chết/treo/lỗi không làm treo phiên host; phát hiện sớm, phân loại đúng **agent-level / session-level / task-level / environment-level**, tự phục hồi khi an toàn, và trả lỗi có hành động khắc phục cụ thể.

**1. Bốn tầng health check**

| Tầng | Thời điểm | Kiểm tra | Chi phí | Kết quả |
|---|---|---|---|---|
| **L0 — Doctor/install** | Khi cài đặt / gọi `orchestrate_health` / `npm run doctor` | Binary + version; ACP adapter tồn tại; worker agent definition/profile tồn tại; `workerAgent`/mode/permission override; MCP command/env; hook allowlist; cooldown/circuit hiện tại | Không gọi LLM | Bảng PASS/WARN/FAIL từng agent + hint sửa |
| **L1 — Preflight** | Trước mỗi dispatch (cache TTL 60s) | Agent không ở circuit OPEN/cooldown; binary & worker agent tồn tại; `cwd`/worktree hợp lệ; policy resolve được; MCP allowlist reachable; write lease trống; mode/permission override khả dụng | Rất thấp (stat/health cache) | Fail fast trước khi tạo job; chọn agent kế tiếp hoặc fallback direct |
| **L2 — Runtime** | Trong lúc job chạy | Process còn sống; ACP `initialize`/`session/new`/`session/prompt` phản hồi; heartbeat/`lastActivity`; stall; empty/non-complete output; quota 429; RPC error; permission deny lặp; tool loop; context overflow; MCP timeout; hook deny; exit code | Theo dõi event liên tục | Cập nhật state/health, watchdog trigger, phân loại lỗi |
| **L3 — Deep probe** | Theo yêu cầu (`orchestrate_health action=probe deep=true`) hoặc HALF-OPEN; mặc định **không** tự chạy | Spawn ACP worker trong cwd tạm/worktree sạch, gửi prompt rất ngắn ("Reply OK"), không dùng tool, timeout ngắn | Có gọi LLM (1 turn rất nhỏ) | Xác nhận end-to-end auth/quota/adapter/model/permission; không phát mỗi dispatch để tiết kiệm token |

- Health state lưu atomic tại `orchestrator-health.json` (cache riêng), có TTL; probe đồng thời dùng single-flight tránh dồn request; đổi config/version làm invalid cache.
- Broker health dùng `/health` (protocolVersion + capabilities + sessions) và kiểm tra PID như RG; broker chết → re-elect/restart.
- Reuse tín hiệu RG: `isQuotaErrorResponse`, `STDERR_QUOTA_FAILFAST_RE`, `resolveAdaptiveInitTimeoutMs`, `stallTimeoutMs`, nudge rỗng.

**2. Trạng thái agent & circuit breaker**

Trạng thái mỗi agent (và agent+model khi áp dụng): `unknown`, `healthy`, `degraded` (MCP/hook kém hoặc lỗi lẻ tẻ), `unhealthy` (circuit OPEN), `quota_limited` (cooldown tới `cooldownUntil`), `auth_required` (cần đăng nhập lại), `incompatible` (adapter/protocol/worker definition lỗi), `disabled` (config tắt hoặc thiếu file).

- Lưu: `failureClass`, `consecutiveFailures`, `lastError` (rút gọn, che secret), `lastSuccessAt`, `lastProbeAt`, `cooldownUntil`, `circuit { state: closed|open|half-open, openedAt, failures }`, `activeSessions`.
- **Circuit breaker** theo agent: mặc định mở sau 2 lỗi agent-level liên tiếp; OPEN 5 phút → 15 → 30 phút (exponential, có jitter); HALF-OPEN cho đúng 1 job/probe; thành công → đóng + reset đếm; lỗi lại → mở tiếp.
- **Cooldown riêng theo loại**: quota 30 phút (agent+model), auth 120 phút, agentFailure 5 phút (tăng dần theo circuit), stall/task-level **không** khóa agent.
- Reset thủ công: `orchestrate_health action=reset agent=<name>` hoặc `/orchestrate reset <agent>`; sửa config/version tự động invalidate cache.

**3. Phân loại lỗi & hành động**

| Sự cố | Tín hiệu phát hiện | Phạm vi | Hành động |
|---|---|---|---|
| Thiếu binary/adapter/worker agent/config sai | L1 preflight / L0 doctor / spawn ENOENT | Agent (permanent) | `disabled`/`incompatible`, failover agent kế tiếp, trả hint cài đặt/tạo file; không thử lại |
| Chưa đăng nhập/hết auth (401/403, auth error) | Stderr/response/doctor | Agent | `auth_required`, cooldown 120 phút, không retry; gợi ý đăng nhập lại agent bằng CLI của nó |
| Hết quota/rate limit (429, RESOURCE_EXHAUSTED, quota exceeded) | Regex quota stderr fail-fast + response | Agent+model | `quota_limited` cooldown 30 phút; thử model/agent ACP kế tiếp trong route; hết route → `rateLimited` |
| Adapter lệch protocol/method không hỗ trợ/model sai | RPC `-32601`/`-32602`/error | Agent/model | `set_model` → fallback `set_config_option`; vẫn lỗi → `incompatible` + doctor kiểm tra version/model |
| Crash khi `initialize`/`session/new` | Process exit/RPC error/timeout | Agent (transient) | Retry 1 lần với client mới; lỗi lại → circuit OPEN + failover agent kế tiếp |
| Đơ — không heartbeat/stall | `heartbeatAgeMs` vượt ngưỡng; không update ACP | Session | Gắn `stallDetectedAt` (job vẫn `running`), gửi soft cancel nếu adapter hỗ trợ; sau grace kill process tree, lưu partial diff rồi chuyển `stalled`; retry fresh session chỉ khi chưa có thay đổi rủi ro; agent không bị khóa nếu lỗi đơn lẻ |
| Output rỗng / kết thúc không hoàn tất | `end_turn` rỗng hoặc `stopReason` lạ | Session | Nudge trung tính 1 lần (không dùng prompt review của RG); vẫn rỗng → đóng session, retry fresh 1 lần rồi fail; không nudge vô hạn |
| Context overflow / compaction fail | Lỗi token limit/context | Session | Đóng session, tạo session mới với packet rút gọn; không khóa agent; nếu lặp lại → chọn model context lớn hơn/chia task |
| Tool loop / sửa file lặp không tiến triển | Watchdog: cùng tool/file lặp > N, không đổi diff trong X phút | Task | Gửi steer "progress stalled, summarize or stop" 1 lần; vẫn lặp → cancel, trả partial diff; không cooldown agent |
| Worker hỏi người dùng/plan mode/chờ tương tác | Tool `ask_question`/`AskUserQuestion` bị cấm hoặc progress dừng | Task | Policy deny/không cấp tool; nếu phát hiện đang chờ → cancel kèm warning, sửa agent def/prompt |
| Permission bị deny lặp | Audit deny count > N cho cùng tool | Task/policy | Dừng task, báo policy conflict; không retry mù; host có thể nâng policy hoặc tự xử lý |
| MCP server chậm/treo/lỗi khi `session/new` | Timeout/error MCP | Environment | Retry session với MCP tối thiểu/disable server lỗi (nếu config cho phép); đánh dấu MCP `degraded`, không quy kết agent hỏng; doctor gợi ý |
| Hook/plugin project chặn worker | Deny ngay lặp lại; audit hook | Environment | Fail kèm tên hook; allowlist/disable hoặc chạy profile/worktree sạch; không khóa agent |
| Lỗi mạng/provider 5xx tạm thời | Error transient | Transient | Retry có backoff 1 lần trong budget; vẫn lỗi → circuit + failover |
| Broker chết/restart/port lỗi | `/health` fail, ECONNREFUSED/EPERM | Broker | Re-elect/restart broker; job đang chạy → `failed`/`interrupted` kèm partial diff; client retry; không khóa agent |
| Disk full/EPERM/file lock (Windows) | IO error | Environment | Retry bounded, dọn trash/temp; báo người dùng; không xoá cứng |
| Tất cả agent trong route không khả dụng | Route exhausted + health summary | Orchestrator | Nếu `delegation.mode=auto`: host tự xử lý direct + cảnh báo; nếu `always`: trả lỗi tổng hợp + doctor; **không** fallback CLI cho worker |

**4. Watchdog cụ thể**

- **Process watchdog**: PID sống + heartbeat; stall timer; cancel → soft cancel → grace → kill process tree (`taskkill /T /F` Windows, process group Unix); dọn session/lease/worktree khi hết TTL; phát hiện lock stale/PID chết như RG.
- **Permission watchdog**: policy phải trả quyết định ngay (timeout mặc định 5s); permission lạ/elicitation không hỗ trợ → deny/cancel; không để worker treo chờ duyệt.
- **Loop watchdog**: đếm tool call, repeated (tool+file), số edit, thời gian không đổi diff; ngưỡng cấu hình trong `health.toolLoop`; steer 1 lần rồi cancel; đánh dấu task-level.
- **Quota detector**: chạy trên mọi stderr line + response; kiểm tra cooldown trước khi dispatch; ghi model/agent bị khóa và thời gian mở lại.
- **Output watchdog**: nudge 1 lần cho empty end_turn; non-complete stop xử lý như lỗi session.
- **MCP watchdog**: preflight command/env; giới hạn thời gian `session/new`; cho phép retry với danh sách MCP rút gọn; không để MCP server hỏng làm chết agent mãi mãi.

**5. Failover / fallback & an toàn ghi**

- Route theo role là danh sách ưu tiên; bỏ qua agent `disabled`/`unhealthy`/`quota_limited`/`auth_required`/`incompatible`/đang OPEN; mỗi agent tối đa 1 retry transient (cấu hình), tổng số attempt và deadline có giới hạn.
- Failover **chỉ sang ACP agent/model khác**; không CLI/Orca.
- Không failover ghi đè khi workspace đã có partial diff từ agent trước: chỉ failover nếu worktree sạch/riêng, hoặc trả partial diff cho host quyết định (host có thể giao lại cùng phiên hoặc tự sửa).
- Nếu hết agent: `auto` → host tự xử lý (kèm cảnh báo + health summary); `always` → lỗi rõ ràng + hint; không chờ vô hạn, không âm thầm thất bại.
- Single-flight probe + backoff/jitter để không dồn request vào agent vừa chết; HALF-OPEN chỉ 1 job/lần.
- Health state ghi atomic + khóa file; tránh race giữa nhiều host/broker; state cũ/protocol lệch → invalidate/restart.

**6. Chẩn đoán & sửa chữa**

- Tự động: restart broker, retry transient, fresh session khi context overflow/stall, MCP tối thiểu, cooldown/circuit, cleanup.
- Thủ công qua `orchestrate_health` / skill `/orchestrate doctor|reset|probe`: hiển thị từng agent PASS/WARN/FAIL (binary/version, adapter, worker agent, permission mode, MCP, hook, cooldown/circuit, lastError) + lệnh gợi ý (cài adapter, tạo worker agent, đăng nhập lại, sửa MCP env, allowlist hook). Không tự sửa credential.
- Tích hợp doctor vào installer (`manifest` verify) để thiếu worker definition/agent profile bị phát hiện trước khi dùng.

**7. Observability**

- Audit JSONL sự kiện: preflight fail, probe, failure (class/tín hiệu rút gọn đã che secret), cooldown, circuit open/close, failover, stall, loop cancel, reset, kèm taskId/agent/session/thời lượng/action.
- Metrics: success rate, failure class distribution, probe count, cooldown/failover rate, stall/loop cancel, thời gian phục hồi theo agent/model; HUD/status hiển thị agent nào đang `degraded`/`quota_limited`/OPEN.

---

## 5. Ma trận khả thi theo từng agent (worker)

| Agent | ACP adapter | Worker definition / profile | Quyền ghi & mode | Runtime isolation (MCP/hook/rule) | Rủi ro cần xác minh |
|---|---|---|---|---|---|
| Claude | `claude-agent-acp` 0.119.0 | `~/.claude/agents/orchestrator-worker.md` + session settings/mode worker | Edit/Write/Bash; ép mode không bypass | Tắt hook RG/memorix/workspace; lọc MCP `session/new`; cấm interactive/subagent; giữ trash-guard | Cao–trung bình: global `bypassPermissions` phải override được; hook project `.claude/settings` luôn chạy |
| Codex | `codex-acp` 2.16.1 | `~/.codex/agents/orchestrator-worker.toml` + `INITIAL_AGENT_MODE=workspace-write` | Sandbox `workspace-write`; approve patch qua permission | Override `approval_policy=never`/`danger-full-access` bằng `CODEX_CONFIG`; MCP client-provided; tắt hook tương tác | Cao–trung bình: config toàn cục nguy hiểm phải override thật sự |
| Antigravity | native `agy acp` 1.6.2 | `~/.gemini/config/agents/orchestrator-worker/agent.md`; `--agent orchestrator-worker` | Write/shell tools bật; không dùng `advisor-readonly` | Tắt hook memorix/RG/workspace bằng env; MCP tối thiểu; agent worker riêng | Trung bình: xác minh permission + write tools + session reuse |
| OMP | native `omp --mode acp` 19.8.9 | `~/.omp/agent/agents/orchestrator-worker.md`; `--agent-name`; `OMP_PROFILE` riêng nếu cần | `--tools` gồm edit/write/bash; `--approval-mode write` | Tắt extension RG/memorix/workspace/check-in; giữ no-hard-delete; MCP tối thiểu | Trung bình: tên tool, profile isolation, extension loading |
| OpenCode | native `opencode acp` 2.6.6 | `~/.config/opencode/agents/orchestrator-worker.md` | Permission edit/write/shell; giữ deny lệnh phá hoại | Tắt plugin tương tác theo env; MCP tối thiểu; giữ no-hard-delete | Trung bình: chọn agent qua ACP + plugin loading |
| DSH | native `dsh --profile acp-worker` 0.3.0-rc.4 | `~/.dsh/profiles/acp-worker/cordis.patch.yml` (`workspace-write`) | Preset `workspace-write`; không nạp plugin RG | Profile riêng; MCP tối thiểu; giữ safety plugin nếu tương thích | Trung bình–cao: RC + tách profile/preset + MCP |

Tất cả binary đã có; rủi ro trọng tâm là **override permission mode mặc định của host**, **isolation hook/MCP/rule** và **timeout/async job**, không phải hạ tầng kết nối ACP.

---

## 6. Lộ trình triển khai

### Phase 0 — Spike xác minh ACP worker, isolation & timeout (2–3 ngày)

- Tạo thử `orchestrator-worker` definition/agent profile cho từng host và chạy script spike dùng **instrumented permission callback** (patch/client spike riêng ghi lại request shape rồi áp policy allow/deny thử nghiệm — **không** dùng `readOnly: false` của broker RG vì nó auto-approve mọi permission) + env worker; ghi lại:
  - worker thực sự ghi được file trong workspace theo policy, permission request shape cho edit/shell (không bị bypass);
  - gửi 2–3 prompt liên tiếp cùng session có giữ context (`sessionId` ổn định) không;
  - model/effort có set được không;
  - **audit runtime isolation**: MCP nào được nạp, hook/plugin nào chạy (RG/memorix/workspace/check-in có skip không, trash-guard có còn không), rule/skill nào xuất hiện trong context; worker có thấy `orchestrator` MCP không;
  - **permission override**: Claude session mode có phát permission request bất chấp `bypassPermissions` toàn cục? Codex `INITIAL_AGENT_MODE=workspace-write` + `CODEX_CONFIG` có ép đúng sandbox/approval? agy/omp/opencode có giới hạn quyền đúng?
  - **timeout dài**: chạy task giả lập > 3–5 phút (build/sleep-like check qua tool) và kiểm tra job async + poll chunk không bị MCP tool timeout, heartbeat/stall hoạt động, cancel kill sạch process tree;
  - MCP cold-start có làm chậm/treo `session/new` không; cách truyền/merge `mcpServers`;
  - **health/error thực tế**: giả lập quota 429, auth lỗi, kill process giữa chừng, stall/không heartbeat, output rỗng, tool loop, context overflow, MCP server chết; xem tín hiệu nào phát hiện được và stderr/exit code cụ thể; thử `orchestrate_health` probe/reset thủ công;
  - args/env worker tối thiểu cho từng agent.
- **Exit criteria:** có bảng kết quả thực tế cho ít nhất Claude, Codex, agy, OMP; xác nhận agent nào ép được permission + isolation sạch; loại/disable agent chưa đạt; chốt worker definitions + args + policy + bảng failure signal cơ bản.

### Phase 1a — MVP lõi: worker broker + policy + async job ACP-only (3–5 ngày)

- Tách phần dùng chung của `AcpStdioClient`/server nếu cần; thêm entrypoint worker broker/daemon với state riêng, permission **callback bắt buộc** (deny khi thiếu/lỗi/timeout — không dùng `readOnly` boolean shortcut), `allowClientMcpServers` tách khỏi `allowCustomCommand`, mode enforcement per role, policy workspace-write + soft-delete/snapshot cơ bản, env worker sạch theo allowlist, preflight tối thiểu.
- Dispatcher ACP-only: routing theo role (fail nếu role chưa có agent/profile), quota 429 fail-fast + cooldown cơ bản, lỗi fail-closed; **job manager async** (`taskId`, `clientRequestId`, state machine, heartbeat/stall, retry 1 lần transient, cancel/cleanup, partial diff, TTL).
- Config loader + validate schema MVP; CLI `orchestrator.mjs` (`dispatch/status/wait/cancel/classify/health`) + MCP proxy mỏng.
- Test: fake ACP server (mẫu `tests/review-gate-backends.test.mjs`) gồm slow task > timeout MCP, HTTP disconnect giữ job, idempotent dispatch, stall, quota, crash init, empty output, permission allow/deny (không auto-approve), MCP filtering, session reuse, tách state khỏi RG, kill process tree, không orphan.
- **Exit criteria:** CLI dispatch chạy end-to-end với ít nhất 2 agent thật; task > 3 phút hoàn tất qua polling; khi 1 agent bị kill/quota/đơ → failover ACP hoặc lỗi rõ ràng trong thời gian hữu hạn; policy tests pass; `npm test` + `npm run validate` xanh; RG tests không đổi hành vi.

### Phase 1b — Health nâng cao, admission & watchdogs (2–3 ngày, có thể chạy song song Phase 2)

- Health L0–L3 đầy đủ: doctor/preflight/runtime/deep probe on-demand, health state atomic, circuit breaker threshold/half-open, cooldown quota/auth/agentFailure, loop/context/MCP watchdogs, `orchestrate_health` đầy đủ + reset, audit health events.
- Admission/queue đầy đủ (`globalMaxConcurrent`, `perAgentMaxConcurrent`, `queueMax`, `queueTimeoutMs`, fairness, adaptive theo RAM/CPU); giữ mặc định đơn giản (1 writer tuần tự) cho MVP.
- Test: circuit OPEN/HALF-OPEN/reset, loop/context overflow/MCP fail, admission queue/timeout, rate limit nội bộ.
- **Exit criteria:** các kịch bản lỗi §4.13 pass trên fake ACP + ít nhất 1 agent thật; queue không treo host; health tool báo đúng trạng thái/hint.

### Phase 2 — Host bridge Claude + Antigravity, worker definitions, tích hợp RG (4–6 ngày)

- MCP server `orchestrator` + đăng ký vào manifest/templates; skill `orchestrate`; hook guidance nhẹ (chỉ host, không áp worker).
- Worker agent/definition template + hook/env isolation patches (`ORCHESTRATOR_WORKER` check trong hook, skip check-in-guard/memorix/RG cho worker; `WORKSPACE_SNAPSHOT_ENABLED` đã do common wrapper xử lý sẵn); doctor checks kiểm tra permission mode/isolation.
- Marker delegated-edits + patch nhỏ RG Stop/`analyzeTurn` cho Claude và agy; test hồi quy RG read-only.
- Config template `orchestrator.json`; `/orchestrate status|on|off|mode|route|doctor|probe|reset` trong skill; doctor checks kiểm tra worker definition/permission/isolation/MCP/hook và health hiện tại.
- **Exit criteria:** mở phiên Claude hoặc agy, prompt đơn giản → 0 ACP call; prompt lớn → dispatch ACP async + session reuse; worker ghi file trong policy, bị deny ngoài policy/hook; task > 2 phút không timeout; khi quota/agent lỗi/đơ → trạng thái hiển thị rõ, failover hoặc fallback direct theo mode, không treo; sửa file qua worker → RG Stop tự review, findings về host, host sửa và hết lỗi.

### Phase 3 — Mở rộng host, worktree, song song (3–5 ngày)

- Codex, OMP, OpenCode, DSH bridge + worker definitions + tích hợp marker/review (DSH có plugin RG riêng, dùng profile `acp-worker`).
- Worktree allocator + write lease; parallel delegate cho tác vụ tách nhánh; synthesis kết quả (nếu cần).
- **Exit criteria:** ít nhất 3 host điều phối được; parallel chỉ dùng worktree, không đụng workspace; dọn worktree qua Trash.

### Phase 4 — Hardening, đo lường, tinh chỉnh (sau khi có dữ liệu)

- Thống kê delegate/direct, reuse rate, rounds, thời gian, artifact size; **health metrics** (failure class, probe, cooldown, failover, stall/loop cancel, recovery time); audit log xoay vòng/TTL.
- Tinh chỉnh ngưỡng classifier/routing/circuit/stall theo dữ liệu; HUD hiển thị lượt delegate + trạng thái agent degraded/quota; scheduler chạy nền xuyên phiên nếu thực sự cần (async trong dispatch đã có từ v1).
- Cập nhật README/docs và cấu hình mẫu.

---

## 7. Tiêu chí nghiệm thu (Definition of Done)

1. **Direct-first:** yêu cầu đơn giản (hỏi đáp, sửa 1 file nhỏ) không tạo ACP call nào; kiểm chứng bằng audit log.
2. **ACP-only:** mọi lượt delegate gọi đúng ACP stdio; không có nhánh CLI/Orca/subagent cho worker; thiếu ACP adapter → lỗi rõ ràng, không fallback ngầm.
3. **Session/cache:** lượt tiếp theo cùng ngữ cảnh/session key trả `reused: true`, cùng `sessionId`; đổi policy/model tạo phiên mới.
4. **Kết quả gọn:** host nhận summary + changedFiles + artifactPath; không kéo full transcript vào context.
5. **Review Gate:** worker sửa file → RG Stop chạy đúng 1 lượt review read-only; findings về host; host tự sửa hoặc giao cùng phiên worker sửa; review lại sạch; không vòng lặp vô hạn.
6. **An toàn:** ghi ngoài workspace bị deny; path nhạy cảm bị deny; shell phá hoại bị deny; MCP write bị chặn theo policy; RG vẫn deny write như cũ (test hồi quy).
7. **Đa host:** ít nhất Claude và agy dùng cùng lõi/cấu hình; các host khác theo Phase 3.
8. **Chất lượng repo:** `npm test` và `npm run validate` xanh; template/manifest/verify nhất quán; không phá parity Windows/macOS/Linux đã có.
9. **Worker identity:** mọi worker chạy bằng `orchestrator-worker` (hoặc profile riêng), **không** dùng `advisor-readonly`; worker ghi được file trong workspace theo policy; tool tương tác/subagent bị chặn.
10. **Runtime isolation:** worker không nạp hook RG/memorix/workspace/check-in (theo env), vẫn giữ hook an toàn (trash/no-hard-delete); MCP tối thiểu và không có `orchestrator` MCP; rule mâu thuẫn được worker contract ghi đè; audit ghi rõ profile/MCP/hook hiệu lực.
11. **Không timeout:** `orchestrate_dispatch` trả `taskId` gần như ngay; task kéo dài > 2 phút (vượt `MCP_TOOL_TIMEOUT`) vẫn hoàn tất qua polling; heartbeat/stall phát hiện đúng; cancel/timeout kill sạch process tree và dọn session/worktree; không để orphan.
12. **Permission mode đúng:** test cho thấy permission request thực sự được gửi tới broker và policy quyết định, không bị `bypassPermissions`/`approval_policy=never`/`danger-full-access` vô hiệu hóa.
13. **Health check & failover:** khi giả lập quota 429, auth lỗi, binary/adapter thiếu, process crash, stall/đơ, output rỗng, tool loop, context overflow, MCP/hook lỗi, broker chết — hệ thống phát hiện đúng loại, cập nhật trạng thái/cooldown/circuit, failover ACP-only hoặc trả lỗi/hành động khắc phục; không treo phiên, không retry mù, không fallback CLI worker.
14. **Doctor/health tool:** `orchestrate_health` báo PASS/WARN/FAIL từng agent (binary/version, worker agent, permission mode, MCP, hook, cooldown/circuit, lastError, hint); `reset`/`probe --deep` hoạt động; audit ghi đủ sự kiện health.

---

## 8. Quyết định cần chốt trước Phase 1

| # | Câu hỏi | Đề xuất mặc định |
|---|---|---|
| Q1 | Worker ghi vào workspace chung hay worktree? | Shared cho 1 worker tuần tự; worktree bắt buộc khi parallel hoặc task rủi ro cao |
| Q2 | Mức auto-approve mặc định? | `workspace-write` (allow edit trong workspace, deny ngoài/nhạy cảm/lệnh phá hoại); `full` chỉ opt-in |
| Q3 | Host bridge chính? | MCP server `orchestrator`; CLI dùng chung lõi làm fallback/host không có MCP |
| Q4 | Nguồn `hostSessionToken`? | Hook payload/`session_id` hoặc token inject qua hook (§11.3); fallback ngẫu nhiên theo kết nối + PID host; không dùng workspace-hash làm định danh tái sử dụng; cho phép tạo mới (`newSession`) |
| Q5 | Agent bật mặc định? | Claude, Codex, Antigravity, OMP, OpenCode bật; DSH tắt mặc định tới khi spike đạt |
| Q6 | Kích hoạt review thế nào? | Marker delegated-edits → RG Stop hook hiện có; không gọi review kép |
| Q7 | Tách broker hay sửa chung? | Tách entrypoint/state worker; dùng chung class client; không nới lỏng broker RG |
| Q8 | Lệnh `/orchestrate` cần không? | Có, skill tối giản giống `/advisor`: status/on/off/mode/route; không bắt buộc cho luồng auto |
| Q9 | Async/background delegate? | **Bắt buộc async job trong v1** (`dispatch` trả `taskId`, `wait` chunk ≤ 45s) để không bị timeout MCP 2 phút; scheduler xuyên phiên để Phase 4 |
| Q10 | Tên và vị trí worker agent? | Thống nhất `orchestrator-worker` cho mọi host; DSH dùng profile `acp-worker`; không tái sử dụng `advisor-readonly` |
| Q11 | MCP mặc định cho worker? | Tối thiểu: `gitnexus`, `context7`, `process-tool`; loại `orchestrator`, `cloakbrowser`, atlassian, memorix write trừ khi task cần |
| Q12 | Timeout mặc định? | Stall 10–15 phút, first output 10–15 phút, `maxTaskMs` 60 phút (cấu hình được); không dùng timeout cứng ngắn cho task còn heartbeat |
| Q13 | Hook nào worker được kế thừa? | Giữ trash-guard/no-hard-delete/safe-fs-replace; tắt RG, memorix-gate, workspace-snapshot, check-in-guard trong worker; hook project lạ phải allowlist/cảnh báo |
| Q14 | Health check mặc định? | L1 preflight TTL 60s + L2 runtime + doctor on-demand; deep probe tắt mặc định; circuit mở sau 2 lỗi agent-level, OPEN 5→30 phút; quota 30 phút, auth 120 phút |
| Q15 | Khi tất cả agent chết/hết quota? | `auto`: host tự xử lý direct kèm cảnh báo + health summary; `always`: lỗi rõ ràng + doctor hint; tuyệt đối không fallback CLI worker |
| Q16 | Failover có được ghi tiếp khi đã có partial diff? | Không trên cùng workspace; chỉ failover trong worktree sạch/riêng hoặc trả partial diff cho host quyết định |

---

## 9. Phụ lục — vị trí code dự kiến (khi triển khai)

| Thành phần | Vị trí dự kiến |
|---|---|
| Worker broker (hoặc shared module + entrypoint) | `templates/hooks/common/orchestrator-acp-broker.mjs` (tái dùng `AcpStdioClient` từ RG hoặc tách `acp-client-core.mjs`) |
| ACP-only dispatcher / policy / router | `templates/hooks/common/orchestrator-backends.mjs` |
| Core classifier/packet/result/audit/job manager | `templates/hooks/common/orchestrator-core.mjs`, `templates/hooks/common/orchestrator-jobs.mjs`, `templates/hooks/common/orchestrator-health.mjs` |
| MCP server + CLI | `templates/hooks/orchestrator/mcp-server.mjs`, `templates/hooks/orchestrator/cli.mjs` |
| Worker/researcher agent definitions | `templates/{claude,antigravity,codex,omp,opencode}/agents/orchestrator-{worker,researcher}*`, `templates/dsh/acp-worker-patch.yml`, `templates/dsh/acp-researcher-patch.yml` |
| Skill từng host | `templates/{claude,antigravity,codex,omp,opencode,dsh}/skills/orchestrate/SKILL.md` |
| Config template | `templates/{host}/orchestrator.json` |
| Hook/plugin isolation patches | `templates/hooks/{claude,antigravity,codex,omp,opencode}/check-in-guard.*`, `memorix-gate.*`, `workspace-snapshot.*` (skip khi `ORCHESTRATOR_WORKER=1`) |
| Đăng ký cài đặt/verify | `manifest/agents.json`, `manifest/mcp.json` (nếu thêm MCP), `manifest/options.json` nếu cần option |
| Patch review-gate | `templates/hooks/{claude,antigravity,codex,omp,opencode}/review-gate.mjs` (đọc marker delegated-edits); DSH dùng `templates/dsh/local-plugins/review-gate.js` (đã phát hiện qua git status) |
| Test | `tests/orchestrator-broker.test.mjs`, `tests/orchestrator-backends.test.mjs`, `tests/orchestrator-policy.test.mjs`, `tests/orchestrator-jobs.test.mjs`, `tests/orchestrator-health.test.mjs`, bổ sung `tests/review-gate.test.mjs` cho marker |

**Nguyên tắc giữ repo gọn:** ưu tiên tái dùng module RG; không nhân bản `AcpStdioClient` nếu có thể tách dùng chung mà vẫn giữ mặc định read-only của RG; mỗi file mới phải có test tương ứng và được `scripts/validate.mjs` kiểm tra nếu khai báo trong manifest.

---

## 10. Tự rà soát cuối — các điểm còn thiếu & bổ sung thiết kế

Sau khi rà lại toàn bộ luồng từ prompt người dùng → host → bridge → broker → worker ACP → kết quả → review, các điểm dưới đây chưa được đặc tả đủ và cần bổ sung trước/trong triển khai.

### 10.1 Admission control, hàng đợi & đồng thời

- **Giới hạn đồng thời:** thêm `admission.globalMaxConcurrent`, `perAgentMaxConcurrent`, `queueMax`, `queueTimeoutMs`. Không mở quá nhiều ACP child/session cùng lúc (tốn RAM, dễ đụng quota provider, MCP cold start chậm).
- **Queue có trạng thái:** job vào `queued` khi hết slot; host poll thấy `queuePosition`/`estimatedWaitMs`; quá `queueTimeoutMs` → trả `queue_timeout` để host tự xử lý/direct hoặc người dùng quyết định. Không được giữ job vô hạn trong hàng đợi.
- **Đọc/ghi nhất quán:** nhiều task read-only có thể song song; task ghi cần write lease theo workspace/worktree. Khi 1 writer đang chạy, reader trên cùng workspace nên chờ hoặc đọc snapshot cố định (nếu chấp nhận); không để RG review chạy giữa lúc worker còn đang ghi.
- **Quota/rate-limit nội bộ:** token bucket hoặc semaphore theo agent+model dựa trên lỗi 429 gần đây; ưu tiên (nếu có) cho review-gate hơn task dài để không chặn vòng review; ghi rõ chính sách ưu tiên.
- **Single-flight:** tránh probe/restart đồng thời nhiều lần cho cùng agent; lock state/health ghi atomic để nhiều host không race.

### 10.2 Vòng đời job phía host & cách nhận kết quả

- **Polling loop của host:** skill hướng dẫn host lặp `orchestrate_wait` với backoff (ví dụ 2s → 5s → 10s, chunk tối đa 40–45s) và báo người dùng tiến độ ngắn gọn; tránh gọi `wait` liên tục gây tốn token host. Mỗi lần poll chỉ trả delta ngắn + `state`.
- **Host bị interrupt/đóng giữa chừng:** nếu người dùng dừng turn hoặc thoát app, áp dụng `keepRunningOnHostExit`/`cancelOnHostExit` rõ ràng; job ID được lưu vào state của host session để lượt sau có thể `status/wait` tiếp. Không giả định job tự quay về host nếu host đã chết (MCP không có callback đảm bảo) — ghi rõ giới hạn này trong skill/docs.
- **Nhiều job trong một lượt:** host chỉ chạy review sau khi tất cả job ghi file đã kết thúc và merge (nếu worktree); marker gộp theo batch/seq để tránh review nhiều lần; kết quả từng job giữ `taskId` để truy vết.
- **Hủy từ phía host:** `orchestrate_cancel` + nếu host nhận tín hiệu hủy tool/MCP request thì job manager không để job mồ côi vô hạn; TTL + idle cleanup là lưới an toàn cuối.

### 10.3 Workspace bẩn, worktree, non-git & giới hạn hệ thống file

- **Working tree có thay đổi sẵn của người dùng:** preflight chụp baseline (`git status --porcelain -z`, diff, untracked) trước khi worker chạy; kết quả `changedFiles` là **delta so với baseline** (không đổ lỗi/thay đổi có sẵn của user cho worker). Nếu không tách được rõ, cảnh báo host.
- **Worktree không tự có thay đổi chưa commit:** nếu dùng `git worktree add` từ HEAD, cần seed dirty/untracked files liên quan hoặc yêu cầu workspace sạch; nếu không worker sẽ làm trên bản thiếu file. Config `worktree.seedUntracked`, `requireCleanForWorktree` và cảnh báo khi submodule/LFS thiếu.
- **Review cho worktree:** RG hiện chạy trong workspace host; nếu worker sửa trong worktree tách, phải (a) merge/áp patch về workspace trước khi Stop hook chạy, hoặc (b) truyền diff/worktree path vào packet review. Ghi rõ một lựa chọn mặc định (khuyên merge/cherry-pick có kiểm soát trước review) và xử lý conflict.
- **Non-git / monorepo / nhiều root:** không có git → bỏ worktree, dùng file-hash snapshot/backup và write lease; hỗ trợ `workspace.allowExtraRoots` (tương đương `--add-dir` của agy) nhưng phải canonicalize và policy kiểm soát từng root; per-root lock; tránh path escape qua `..`, symlink/junction, ổ đĩa khác, UNC/Windows ADS.
- **File đặc biệt:** bỏ qua hoặc xử lý riêng lockfile/generated/binary/large file khi tính diff; Windows line-ending/case-insensitive; đường dẫn dài; file bị khóa bởi app khác → retry bounded + báo lỗi, không kill bừa.
- **Khôi phục khi worker xoá/sửa hỏng:** ngoài hook soft-delete, broker nên snapshot/backup các file worker đã xoá/ghi đè (vào vùng cache/Trash) để host có thể khôi phục; không tự hard-reset. Test khôi phục này ở Phase 3.

### 10.4 Phối hợp Orchestrator ↔ Review Gate

- **Cùng agent, cùng quota:** worker broker và RG broker tách state nhưng có thể cùng gọi 1 agent/model → dễ đụng 429 chéo. Bổ sung kênh chia sẻ tín hiệu health/quota (file cooldown dùng chung hoặc đọc chéo có kiểm soát) để cả hai không spam model đang hết quota; RG reviewer cần ưu tiên không bị worker làm cạn quota.
- **Snapshot nhất quán:** không kích hoạt review khi job worker còn `running`/stale chưa đóng; marker ghi sau khi job dừng/session đóng (hoặc sau khi merge worktree) để diff reviewer thấy trạng thái cuối.
- **Marker & vòng lặp:** marker cần version/seq + danh sách file + taskId; RG Stop hook chỉ đọc marker, emit `decision:block` + hint và set `reviewRequestedAt`/`reviewSeq` (không tự chạy review, không biết pass/fail); `consumedAt`/`reviewResult` do review runner/host ghi khi có kết quả; nếu host sửa tiếp sau review thì ghi marker mới; giới hạn số vòng review để tránh loop bất tận (kết hợp `stop_hook_active`/`maxAttempts`).
- **Định tuyến findings:** findings từ RG về host; host có thể tự sửa hoặc giao lại **cùng phiên** worker (giữ context). Nếu giao lại, phải tạo job mới có baseline mới và marker mới; không để worker tự chấm điểm code mình vừa sửa.
- **DSH plugin:** plugin theo dõi git status thấy mọi thay đổi (kể cả thay đổi sẵn của user nếu ở trong workspace) — cần lưu ý review có thể bao gồm dirty baseline; marker/baseline phải nhất quán với cơ chế RG DSH.

### 10.5 Chiều sâu bảo mật (defense-in-depth)

- **Không dựa hoàn toàn vào regex shell:** policy regex dễ bị vượt qua bằng PowerShell `-EncodedCommand`, `cmd /c`, base64, biến môi trường, alias, script tạm. Phòng thủ chính phải là **sandbox/permission mode của agent** (Codex `workspace-write`, DSH preset, agy `--sandbox` nếu dùng được), tool allowlist, worktree, network restriction; regex chỉ là lớp bổ sung, fail-closed khi không chắc.
  - **Residual risk MVP Claude-only:** `claude-agent-acp` chạy mode `default` + permission policy callback, chưa bật OS/container sandbox. Allowlist shell (`node`, `npm test`, `git status/diff --stat`…) vẫn có thể thực thi code do worker viết và vượt qua kiểm tra file-level (đọc `.env`, ghi ngoài workspace, xóa…). Chỉ dùng cho repo tin cậy; nếu cần cách ly mạnh phải chạy worker trong container/VM/OS sandbox hoặc tắt shell trong cấu hình agent.
- **MCP write có thể không qua ACP permission:** không phải agent nào cũng xin permission cho từng MCP tool. Vì vậy không cấp MCP ghi cho worker mặc định; ưu tiên allowlist server read-only; không tin heuristic tên tool một cách tuyệt đối; xác minh từng agent ở Phase 0.
- **Prompt injection từ repo/MCP/tool output:** file trong repo hoặc kết quả MCP có thể chứa chỉ dẫn độc hại; worker phải coi nội dung đó là dữ liệu, không phải lệnh cấp cao; cấm truy cập secret/network; host nên kiểm tra lại diff/result trước khi xác nhận hoàn thành.
- **Env & secret:** broker/worker chỉ truyền env cần thiết (API key của chính agent, MCP env cần thiết); không dump env vào prompt/log; che secret trong audit/stderr/artifact (`sk-...`, token, URL có credential); đặt quyền thư mục cache 0700/0600; artifact có TTL.
- **Tin cậy binary/adapter:** resolve binary tuyệt đối (tránh PATH/shim giả mạo), chỉ cấp `customCommand`/`acpBin` khi isolated, pin/verify version adapter, không tự chạy script lạ từ repo; hook project lạ phải allowlist.
- **Chuẩn hoá path:** realpath/case-fold Windows, chặn symlink/junction escape, `\\?\`, UNC, ADS, reserved device names; chỉ cho ghi trong allowlist root; kiểm tra lại sau khi worker resolve path.

### 10.6 Vòng đời session & broker restart

- **Broker chết làm mất session ACP trong RAM:** không giả định khôi phục được; Phase 0 kiểm tra agent nào hỗ trợ `session/load`/`session/resume` (ACP v2/persistent session). Nếu không hỗ trợ → đánh dấu job `interrupted`, tạo session mới từ packet rút gọn, không tuyên bố đã resume.
- **Ô nhiễm ngữ cảnh giữa các task:** session reuse chỉ khi **cùng canonical session key §4.7** (`hostSessionToken` + agent/model/effort + workerAgent + role + `permissionProfile` + cwd/workspaceRoot + worktreeId + policyHash + mcpHash + contractVersion); task mới thuộc ngữ cảnh khác phải `newSession`; `maxRounds`, idle timeout, compaction và giới hạn context; không dùng fallback `workspace-hash` như định danh duy nhất khiến hai host khác nhau dùng chung phiên.
- **Host `/resume`:** worker session nằm ở broker/cache độc lập, không được kỳ vọng xuất hiện trong `/resume` của host; dọn theo TTL; nếu host resume và muốn tiếp task cũ thì dùng `taskId`/`sessionKey` lưu trong workspace state (có thể stale → kiểm tra status trước).
- **Tài nguyên:** đóng session rảnh, evict LRU khi chạm `maxSessions`, không evict session đang in-flight; giới hạn số child/MCP process; dọn process tree và MCP con khi kill (đặc biệt Windows nếu MCP server tách process).

### 10.7 Capability negotiation, versioning & config governance

- **Không giả định mọi agent hỗ trợ mọi thứ:** probe capability theo adapter: `initialize` protocolVersion/capabilities, `session/new` trả gì, `set_model`/`set_config_option`, `session/cancel`, `session/load/resume`, `mcpServers` replace/merge, permission request shape, usage/token events, ACP v2 features. Mặc định bám ACP v1; feature nào thiếu → degrade êm (ví dụ không reuse session được thì tạo session mới, không lỗi).
- **Version schema/config:** `orchestrator.json` có `version`, migration khi thêm field; validate schema (giống `manifest/options.json` schema); config sai → fail-safe về default + cảnh báo, không crash host.
- **Upgrade broker/adapter:** worker broker kiểm tra `protocolVersion`/capabilities với client; daemon cũ → draining/restart (học RG); adapter npm nâng cấp có thể đổi CLI flags/permission — doctor kiểm tra version tối thiểu; ghi rõ adapter version đã test.
- **Installer/manifest:** đăng ký worker agent files, skill, hooks, MCP server self-host (Node stdlib, không cần thêm dependency ngoài); preserve user config/`--dry-run`/verify; doctor kiểm tra đủ; cleanup khi gỡ.
- **Precedence config:** env > host overlay > shared config > built-in; ghi đè broker state/ACP bin chỉ hợp lệ khi isolated; không để config host này ghi đè ngầm host khác (trừ shared config có chủ đích).

### 10.8 Contract kết quả, lỗi & UX

- **Validate kết quả lao động:** worker có thể trả markdown/không đúng JSON/thiếu field hoặc tuyên bố test đã chạy; orchestrator validate schema + `contractVersion`, thử repair 1 lần (prompt "return exact JSON"), rồi normalize fallback; changedFiles/tests do core tự kiểm chứng (git diff, không tin lời khai).
- **Mã lỗi ổn định:** định nghĩa `OrchestratorError.code` (ví dụ `AGENT_NOT_FOUND`, `AGENT_AUTH_REQUIRED`, `AGENT_QUOTA_LIMITED`, `AGENT_STALLED`, `POLICY_DENIED`, `WORKSPACE_LOCKED`, `MCP_UNAVAILABLE`, `HOOK_BLOCKED`, `QUEUE_TIMEOUT`, `TASK_LOOP_DETECTED`, `BROKER_UNAVAILABLE`) kèm `retryable`, `agent`, `hint`; skill hướng dẫn host diễn giải ngắn gọn cho người dùng.
- **Approval nâng cao (opt-in):** policy mặc định auto `workspace-write`/deny; nếu muốn hỏi host/người dùng trước thao tác rủi ro ngoài workspace hoặc `full`, cần cơ chế permission-queue + `orchestrate_permissions`/poll hoặc để host hỏi trước khi dispatch; v1 có thể để ngoài phạm vi nhưng ghi rõ fail-closed.
- **Thông báo tiến độ:** host nên báo người dùng ngắn gọn khi đang chạy agent nào, đã reuse session chưa, failover vì lý do gì, chờ bao lâu; không im lặng suốt task dài. Ngôn ngữ/format báo cáo có thể theo quy tắc người dùng (Vietnamese) nhưng field JSON giữ ổn định tiếng Anh.
- **Chi phí/token (opt-in):** thêm `budget.maxTokensPerTurn`/`maxCostPerTurnUsd` mặc định `null` + cảnh báo, **không tự hạ scope/model vì cảnh báo chi phí** (tôn trọng quy tắc người dùng); nếu người dùng đặt hard cap thì tuân theo cap đã cấu hình. Parse usage event ACP nếu adapter cung cấp; tính cả chi phí polling của host (poll thưa/adaptive).

### 10.9 Chiến lược kiểm thử & vận hành

| Loại test | Phạm vi | Chạy |
|---|---|---|
| Unit | policy path/shell, classifier, packet/result parse, health state, circuit/cooldown | `npm test` (CI) |
| Fake ACP integration | protocol handshake, session reuse, stall, quota, auth, crash, loop, context overflow, MCP fail, async poll, cancel/kill tree | `npm test` (CI) |
| Security | path traversal/symlink/junction/ADS/UNC, shell obfuscation (kiểm tra deny), secret redaction, cwd ngoài allowlist, MCP write không cấp | CI + review thủ công |
| Installer/parity | manifest, dry-run, verify, preserve config, Windows/macOS/Linux parity | `npm run validate`, CI |
| Real-agent smoke (opt-in) | handshake + ghi file + permission + session reuse + deep probe từng agent | Biến môi trường riêng, không chạy mặc định vì cần login/tốn token |
| Fault injection | kill process, kill broker, quota giả, slow MCP, hook block, host disconnect | CI fake ACP + smoke thủ công |
| RG regression | RG vẫn read-only, hook/Stop review không đổi, marker chỉ kích hoạt đúng | `tests/review-gate*.test.mjs` |

- **Observe/ẩn danh:** audit JSONL có correlation `taskId`/`dispatchId`/`sessionId`, file quyền hạn chế, log rotate/TTL; debug bundle gồm health snapshot + last stderr + diff artifact (đã redact) để chẩn đoán mà không lộ secret/code nhạy cảm.

### 10.10 Schema bổ sung đề xuất

```json
{
  "admission": {
    "globalMaxConcurrent": 3,
    "perAgentMaxConcurrent": 2,
    "queueMax": 20,
    "queueTimeoutMs": 60000
  },
  "workspace": {
    "allowDirty": true,
    "captureBaseline": true,
    "allowExtraRoots": [],
    "worktree": { "enabled": true, "seedUntracked": true, "requireClean": false },
    "nonGitFallback": "shared-lease",
    "snapshotDeleted": true
  },
  "budget": {
    "warnOnlyByDefault": true,
    "maxTokensPerTurn": null,
    "maxCostPerTurnUsd": null
  },
  "contractVersion": 1
}
```

### 10.11 Ưu tiên bổ sung vào roadmap

- **Phase 0:** bổ sung kiểm chứng capability matrix (session cancel/load, MCP merge, permission request MCP tool, usage event, agent tool list thực tế), dirty-baseline/worktree proof.
- **Phase 1:** admission control/queue, session state lưu host-side, error code taxonomy, result schema validation, ACP usage parse (nếu có).
- **Phase 2:** contract version, đồng bộ cooldown/quota RG-worker, progress/failover UX trong skill, redaction/audit.
- **Phase 3:** dirty baseline cho worktree, merge/review worktree, non-git fallback, snapshot/restore file bị xoá, security path tests Windows, shared root/config.
- **Phase 4:** contract smoke test tùy chọn, cost/telemetry metrics, capability-driven routing, tinh chỉnh admission/circuit.

---

## 11. Rà tiếp lần 2 — tích hợp sâu, biên hệ thống & vận hành thực tế

Lần rà này tập trung vào các điểm dễ sai khi chạy thật mà §10 mới nêu ở mức khái quát.

### 11.1 Permission request coverage khác nhau giữa các adapter

- Không phải adapter nào cũng gửi `session/request_permission` cho **mọi** hành động: có agent tự approve edit trong sandbox `workspace-write`, chỉ hỏi shell ngoài workspace; có agent không hỏi từng MCP tool; có adapter chỉ báo `tool_call` event. **Không được coi policy engine là lớp kiểm soát duy nhất.**
- Phase 0 lập **permission coverage matrix** cho từng agent: read / edit / write / shell trong workspace / shell ngoài workspace / MCP tool / web / subagent → adapter có gửi permission request, tự approve theo mode, hay từ chối?
- Phòng thủ nhiều lớp: sandbox/permission mode của agent + tool allowlist + worktree + policy engine (nếu có request) + **ghi audit từ `tool_call`/`tool_call_update` stream** + **post-job diff audit** (phát hiện file/đường dẫn ngoài phạm vi) + snapshot/Trash. Nếu adapter không gửi permission cho edit, kết quả vẫn phải được kiểm tra sau job.
- Config có thể khai báo `permissionCoverage` (tự phát hiện hoặc thủ công) và cảnh báo `degraded` nếu agent tự approve nhiều hơn dự kiến.

### 11.2 Claude `.claude/settings` của repo & helper command (untrusted repo)

- Tài liệu `claude-agent-acp` nêu rõ session áp dụng `.claude/settings.json` / `.claude/settings.local.json` của `cwd` và **chạy hook/helper command** trong đó (`apiKeyHelper`, `proxyAuthHelper`, ...); chỉ lúc đọc `session/options` mới tắt tạm. Nghĩa là mở worker trên repo lạ có thể vô tình thực thi lệnh trong repo.
- Tương tự với plugin/config project của host khác (`opencode.json`, `cordis.patch.yml`, `.omp`, hooks project...).
- Bổ sung: preflight **inventory** toàn bộ hook/helper/plugin project; mặc định cảnh báo hoặc chặn (`workerIsolation.trustWorkspaceSettings: false`); nếu tin tưởng mới bật; khi không tin tưởng, dùng worktree/profile sạch hoặc settings inject qua ACP để trung hoà helper (nếu adapter hỗ trợ — Phase 0 xác minh); audit tên hook/helper đã thấy.

### 11.3 Định danh host session & nhiều phiên đồng thời

- MCP server stdio không tự nhận `session_id` của host; fallback `workspace-hash` sẽ **đụng nhau khi nhiều phiên cùng mở một repo**, dẫn tới dùng chung worker session/lease sai.
- Cơ chế đề xuất: hook `UserPromptSubmit`/`PreInvocation` của host lấy session/conversation ID, sinh một `hostSessionToken` ổn định và inject ngắn vào context (hoặc state file map token ↔ `session_id`/`transcript_path`); skill/host truyền token khi gọi `orchestrate_*`. Nếu hook không inject được, host truyền `hostSessionToken` tường minh (map từ `session_id` nếu có; `parentSessionId` chỉ log/correlation); fallback cuối là token ngẫu nhiên theo kết nối MCP + PID host (không tái sử dụng qua host session/restart).
- Key phiên worker phải gồm `hostSessionToken` (không chỉ cwd); nhiều host chạy song song trên cùng workspace vẫn có queue/write lease công bằng theo FIFO/cấu hình.
- Phase 0 xác nhận tên field session ID trong payload hook của từng host (Claude, agy, Codex, OMP, OpenCode, DSH) và schema output hook để inject context không phá hook hiện có.

### 11.4 ACP-only invariant có thể bị host lách

- Orchestrator core chỉ dùng ACP, nhưng host model vẫn có thể gọi native subagent hoặc chạy CLI `codex`/`agy`/`omp`/`dsh` qua Bash/PowerShell → bỏ qua broker, policy, audit, session/cache.
- Quy ước rõ: native subagent của chính host được coi là **direct execution** (nếu bật) hay bị cấm khi orchestrator đang điều phối; cross-agent **phải** qua orchestrator/ACP. Thêm `enforceAcpOnly` (instruction + tùy chọn `PreToolUse` guard chặn lệnh shell gọi trực tiếp binary agent khác khi đang ở luồng delegate; có allowlist để không phá script hợp lệ).
- Review Gate reviewer vẫn dùng backends riêng (`acp → ... → cli` theo cấu hình RG) — không áp ACP-only của worker cho reviewer; ghi rõ để không hiểu nhầm.

### 11.5 Review packet cho công việc delegate & phạm vi dirty baseline

- RG hiện lấy user request từ transcript host và review toàn bộ `git diff`. Khi delegate: task chi tiết/acceptance/worker summary có thể không nằm trong transcript host; và nếu workspace có thay đổi sẵn của user, reviewer dễ báo lỗi vào code của user hoặc bỏ sót yêu cầu delegate.
- Marker/packet cần mang thêm: `taskPrompt`, `acceptanceCriteria`, `workerSummary`, `changedFiles` (delta so baseline), `baselineHash`/danh sách file dirty trước job, `worktreePath` (nếu có), `hostUserRequest`.
- RG hỗ trợ `reviewScope: workerDelta | all` (mặc định `workerDelta` khi có dirty baseline; nếu không tách được thì cảnh báo/chặn tùy config `requireCleanForReview`). Với worktree phải merge/áp patch hoặc truyền diff/path vào packet.
- **Không chạy review** cho role research/plan không sửa file (changedFiles rỗng) để tiết kiệm token; docs-only theo quy tắc RG hiện có hoặc override; nếu worker báo xong mà không đổi file → cảnh báo thay vì review rỗng.
- Fix loop: findings → host quyết định; nếu giao lại **cùng phiên** worker, tạo baseline mới + marker mới + task ID mới (`sessionMode: follow-up`); giới hạn vòng; ghi rõ finding nào chấp nhận/bác bỏ.

### 11.6 MCP server đóng gói, bridge fallback & prompt budget

- Orchestrator MCP server là server **bundled** (chạy bằng Node stdlib, không cần cài npm ngoài); `manifest/mcp.json` hiện là catalog server ngoài + install spec, `engine.mjs` chưa có cơ chế cài server bundled vào từng host. Cần bổ sung: copy/đường dẫn ổn định, đăng ký vào 6 format config (Claude JSON, agy JSON, Codex TOML, OMP JSON, OpenCode JSON, DSH patch), quoting path có khoảng trắng trên Windows, verify/doctor, drift khi nâng cấp, gỡ bằng Trash.
- CLI fallback: xuất JSON ổn định, hỗ trợ `--json`; host gọi bằng shell phải tránh block quá lâu (dùng dispatch nhanh + poll, hoặc MCP `process-tool` nếu có); chú ý timeout mặc định của tool Bash Claude/PowerShell; nếu MCP server chết, skill hướng dẫn host thử CLI hoặc tự xử lý, không treo.
- Skill/rule/hook trên host: chèn vào rule ngắn gọn (pointer tới skill/config) thay vì dán toàn bộ policy vào mọi `AGENTS.md`/`CLAUDE.md` để không phình prompt; hook guidance chỉ vài dòng; theo dõi token budget; giữ preserve user edits khi cài; version drift giữa skill/host.

### 11.7 Quyền ghi cho build, bảo vệ `.git` & tiến trình nền

- Policy không được chặn nhầm build tool cần ghi vào temp/cache ngoài workspace (`%TEMP%`, `~/.npm`, `~/.cache/pip`, cargo, gradle...): thêm allowlist `workspace.allowTempWrite`, `allowCacheDirs` (per-OS, cấu hình được), nhưng vẫn deny path tùy ý ngoài workspace; test với `npm test`/build thật ở Phase 0.
- **Cấm ghi vào `.git`** (config, hooks, index, objects, refs) và thư mục credential; orchestrator là bên duy nhất quản lý worktree/branch/merge. Worker chỉ dùng git read-only (`status`, `diff`, `log`) với `--no-optional-locks` để tránh `index.lock`; cấm commit/push/branch/config/checkout/clean/reset --hard/restore.
- Tránh đụng `index.lock` với host/RG: serialize thao tác git ghi; đọc git dùng `--no-optional-locks`; Windows EPERM/EBUSY retry ngắn.
- Worker có thể spawn dev server/watcher foreground/background: mặc định deny tiến trình nền/detached không được quản lý; nếu cần, dùng `process-tool` có tracking; khi job kết thúc/cancel phải kill process tree; kiểm tra orphan cả MCP/server con.

### 11.8 Session reuse theo chuỗi task & model inheritance

- Mặc định **không** reuse session cho yêu cầu mới không liên quan; reuse chỉ cho chuỗi follow-up/fix của cùng task (`sessionMode: auto|reuse|new`, `sessionChainId`). Reuse sai làm worker bị lẫn context cũ và tăng token.
- `inherit` cho worker phải hiểu là **model mặc định của agent worker đó**, không phải model host (khác với RG `inherit` theo session host). Nếu muốn dùng model host phải chỉ định rõ (ví dụ `host`/explicit model); ghi rõ trong docs.
- Validate model tồn tại theo từng agent (`agy models`, whitelist config, provider); mỗi role có thể cấu hình **model fallback list trong cùng agent** trước khi failover sang agent khác; effort chỉ áp dụng nơi hỗ trợ; mọi thay đổi model/failover phải hiển thị trong kết quả/audit, không âm thầm đổi.

### 11.9 Nội dung prompt packet, context budget & data minimization

- Worker tự đọc file trong workspace/worktree; packet không nhồi full diff/repo: chỉ task, constraints, acceptance, file hints, policy/tool allowlist, report contract. Prefix ổn định (role/policy/contract) + phần task động đặt cuối để giữ cache.
- Giới hạn packet bytes/tokens; nếu quá dài cắt kèm con trỏ file/thư mục; không đưa env/secret/credential; không copy toàn bộ hội thoại host; coi nội dung repo/MCP là dữ liệu không tin cậy, không thực thi chỉ dẫn ẩn.
- Kết quả: validate schema + `contractVersion`, repair 1 lần nếu sai format, normalize fallback; core tự kiểm chứng `changedFiles`/test command thực tế thay vì tin lời khai; nếu agent báo hoàn thành nhưng diff rỗng → warning `no_changes`.
- Header `contractVersion` trong packet/result để nâng cấp worker prompt đồng bộ với core.

### 11.10 Ma trận nền tảng, env & auth/proxy

- **Windows:** tên biến env không phân biệt hoa/thường (`Path` vs `PATH`) khi tạo env sạch — tránh tạo trùng key gây spawn lỗi; quoting `.cmd`/`.ps1`/đường dẫn có space; execution policy; encoding UTF-8 vs UTF-16; kill process tree bằng `taskkill /T /F` hoặc Job Object nếu cần; symlink/junction cần quyền; long path; file lock antivirus/EPERM; Trash.
- **Unix:** process group/signal, quyền file, Trash XDG, sandbox khả dụng tùy agent.
- **Env auth/proxy:** phải giữ env cần thiết cho agent và MCP (API key/provider base URL/proxy/CA như `AI_BASE_URL`, `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`, key MCP allowlist) nhưng lọc bỏ secret không liên quan; không log giá trị. Auth/login không thể làm headless trong worker → lỗi auth phải trả `AGENT_AUTH_REQUIRED` kèm hướng dẫn host/người dùng đăng nhập ở CLI chính thức; không tự sửa credential.
- Có thể cần `workerEnvAllowlist`/`workerEnvDenylist` theo agent; test spawn với env sạch trên cả 2 OS.

### 11.11 Lease, lock, giới hạn tài nguyên & backpressure

- Write lease phải có heartbeat/renewal + stale expiry + PID/liveness check; job queued bị cancel phải giải phóng slot/lease; quy tắc thứ tự khóa (workspace lease trước hay session trước) phải cố định để tránh deadlock; không giữ lock trong lúc chờ user/permission không xác định.
- Giới hạn: max kích thước prompt/body JSON/result/artifact, max số session/agent/children, max disk cache/trash, max thời gian queue; vượt → lỗi cấu trúc thay vì OOM/treo; tái dùng các cap RG (`MAX_PACKET_BYTES`, `MAX_FILE_CHARS`, bỏ lockfile/generated).
- HTTP broker: chỉ `127.0.0.1`, token bắt buộc, reject cwd không absolute/không hợp lệ, canonicalize path sau resolve, không CORS wildcard, state file quyền 0600/0700; single-writer state; audit rotate + correlation ID; artifact/debug bundle đã redact.

### 11.12 Vòng đời host hook/tool & UX biên

- Hook Stop/hết turn khi job orchestrator còn chạy: skill nên giữ host trong vòng poll tới khi xong (hoặc chuyển rõ chế độ background nếu hỗ trợ); nếu host kết thúc, job có thể tiếp tục nhưng không có callback về host — cần thông báo cho người dùng `taskId` để lượt sau hỏi status/cancel. Tùy chọn Stop hook nhắc chặn nhẹ nếu còn job đang chạy (phải tránh loop).
- Hook/plugin orchestrator phải **fail-open** (lỗi hook không khoá host), trái với safety hook có thể block; schema output khác nhau giữa Claude/agy/Codex/OMP/OpenCode/DSH cần kiểm Phase 0; không làm hỏng hook memorix/RG hiện có (thứ tự đăng ký, matcher, timeout).
- Skill auto-trigger không đảm bảo 100%: thêm nhắc ngắn trong rule/hook nếu cần, cung cấp lệnh tường minh `/orchestrate delegate ...`, và core vẫn enforce caps ngay cả khi model gọi dispatch trực tiếp. Nếu skill không được nạp, host có thể tự xử lý direct.
- Thông báo người dùng: đang chạy agent nào/model, lý do failover, agent nào đang cooldown, thời gian chờ ước lượng; không để im lặng; lỗi kèm `code`, `retryable`, `hint`.

### 11.13 Cài đặt, nâng cấp, drift & uninstall

- Installer phải cài đồng bộ: MCP server bundled, skill, worker agent definition, hook/plugin isolation patches, config mẫu, manifest verify; `--dry-run` không ghi file; giữ user edits; `.bak` khi ghi đè; doctor phát hiện thiếu/lệch/phiên bản adapter.
- Uninstall/gỡ: đưa MCP entry/file/skill/agent/hook liên quan vào Trash (soft-delete), dọn state/cache theo TTL, không đụng config RG/agent khác; ghi rõ trong docs.
- Nâng cấp schema `orchestrator.json`: migration/merge key mới, không xoá key người dùng; broker daemon cũ drain/restart như RG; capability/version mismatch báo lỗi rõ.

### 11.14 Bổ sung kiểm thử & ưu tiên

- Thêm test Phase 0: permission coverage matrix từng agent; repo `.claude`/plugin project injection (có bị chạy không, chặn được không); host session ID injection & 2 host cùng cwd; host bypass (gọi CLI agent khác) guard; dirty baseline review scope; build temp/cache write; `.git` deny; auth/proxy env preservation; Windows env `Path`/`PATH` + quoting + kill tree.
- Phase 1: lease renewal/deadlock, backpressure/caps, cleanup orphan MCP/process, JSON body/prompt limits.
- Phase 2: RG packet delegated context + `workerDelta` scope; fail-open hook schema; progress/error UX; CLI fallback parse.
- Phase 3: platform matrix, untrusted workspace settings policy, worktree merge/review, uninstall/drift.

---

## 12. Rà lần 3 — tinh gọn kiến trúc, tương tranh host/worker & tương thích installer

### 12.1 Một daemon trạng thái thay vì hai tầng HTTP (tinh gọn & ít lỗi hơn)

Thiết kế hiện mô tả `Orchestrator Core` (HTTP) ở trên cả `Worker ACP Broker` (HTTP) — hai daemon local, hai state file, thêm race/failure mode. Đề xuất gộp thành **một `orchestrator-daemon`** (process nền, detach như RG broker) sở hữu toàn bộ:

- HTTP local (`127.0.0.1` + token): API dispatch/wait/status/cancel/health/sessions;
- job manager + queue/admission + state/heartbeat (`orchestrator-jobs.json`/`state dir`);
- ACP session pool (tái dùng `AcpStdioClient` + cơ chế broker RG), policy engine, health/circuit/cooldown, audit;
- MCP server stdio và CLI chỉ là **proxy mỏng, không giữ state**: chết/restart không làm mất job; mở lại nhận trạng thái từ daemon.

Daemon: election/lock như RG; idle exit chỉ khi không còn job active/session được giữ; phát hiện daemon cũ lệch `protocolVersion` → draining/restart; state ghi atomic; khi daemon crash → job active chuyển `interrupted`, giữ partial diff/artifact, client retry an toàn (idempotency §12.3).

**Job phải tách khỏi vòng đời HTTP request**: khác `/prompt` của RG broker (đóng response thì đóng ACP client), `dispatch` tạo job thuộc daemon; `wait` chỉ quan sát, host disconnect/MCP timeout **không** kill job (trừ khi gọi `cancel`/hết TTL/cấu hình cancel-on-exit). Cần test riêng: cắt kết nối HTTP giữa `wait` → job vẫn chạy và trả kết quả ở lần poll sau.

### 12.2 MCP server proxy: khởi động nhanh, stdout sạch, ít tool

- Proxy MCP phải khởi động tức thì (Node stdlib, không spawn daemon/không gọi LLM lúc `initialize`); kết nối daemon lazy; nếu daemon chưa chạy thì `ensure` khi gọi tool (có timeout ngắn) và trả lỗi có `hint`, không treo host MCP handshake.
- `stdout` chỉ chứa JSON-RPC; mọi log ra `stderr`/file; xử lý buffer/newline đúng; hỗ trợ `shutdown`/cancellation notifications; result trả gọn + artifact, chặn output vượt `maxSummaryChars` để không phá context/cap MCP.
- **Giảm token schema tool:** cân nhắc gộp thành ít tool (ví dụ `orchestrate` với `action: classify|dispatch|wait|status|cancel|health|sessions|reset` hoặc giữ 4 tool cốt lõi: `orchestrate`, `orchestrate_wait`, `orchestrate_status`, `orchestrate_health`). Tool description ngắn, dùng chung schema; tránh 8–10 tool làm nặng system prompt mọi phiên host. Nếu gộp, validate `action` chặt và giữ backward-compatible khi thêm action.
- Skill/host gọi CLI fallback cũng đi qua daemon (cùng API/JSON), không tự mở ACP. CLI trả JSON stdout, exit code rõ (0 ok, 2 input, 3 unavailable, 4 partial/failed), log stderr.

### 12.3 Idempotency, retry & thời hạn kết quả

- Mỗi `dispatch` mang `clientRequestId` (host sinh từ session + turn + tool call, hoặc host lặp lại khi retry); daemon dedupe: cùng key → trả lại `taskId` cũ, không tạo job thứ hai/không ghi chồng file. Nếu không có key, daemon sinh và trả về ngay.
- Kết quả job được giữ tối thiểu `resultTtlMinutes` (ví dụ 60 phút) sau khi xong để host poll lại sau reconnect; quá hạn → `TASK_EXPIRED` kèm artifact path (nếu còn) hoặc báo đã dọn.
- Retry `dispatch` sau lỗi mạng/MCP timeout là an toàn nhờ idempotency; `wait`/`status` read-only tự do retry; `cancel` idempotent (đã cancel → ok).
- Không retry tự động `dispatch` nếu không có `clientRequestId`; trả lỗi `AMBIGUOUS_DISPATCH` để tránh 2 worker cùng sửa.

### 12.4 Chống đệ quy & kế thừa orchestrator MCP/hook/skill

- Khi orchestrator MCP được thêm vào config dùng chung, worker của các agent không lọc được MCP theo session (`agy`, `omp`, `opencode`, `dsh` nếu không tách profile) **có thể thừa hưởng luôn MCP `orchestrator`** → worker gọi lại orchestrator, đệ quy/loop.
- Phòng thủ nhiều lớp: (a) worker profile/config riêng loại MCP `orchestrator` (OMP `OMP_PROFILE`, DSH profile `acp-worker`, OpenCode config/agent, agy config nếu tách được); (b) với Claude/Codex gửi danh sách MCP lọc ở `session/new`; (c) **defense-in-depth bắt buộc**: MCP server kiểm `ORCHESTRATOR_WORKER=1` (hoặc thiếu host token hợp lệ) → trả lỗi từ chối mọi tool `orchestrate*`; (d) hook orchestrator trên host tự no-op khi `ORCHESTRATOR_WORKER=1`; (e) worker agent prompt cấm gọi orchestrator/skill `orchestrate`.
- Skill `advisor`/`orchestrate` vẫn hiện trong danh sách skill worker; không thể ẩn tuyệt đối trên mọi host → worker prompt nói rõ bỏ qua; nếu host hỗ trợ tắt skill/agent riêng thì dùng.

### 12.5 Installer, MCP managed vs bundled & nâng cấp

- `attachMcp` hiện chỉ xoá MCP mà installer quản lý (`knownMcpIds`), entry lạ được giữ; mỗi adapter (JSON/TOML/YAML/DSH/Claude `disabledMcpServers`) merge khác nhau. Quyết định rõ:
  - **Nếu thêm `orchestrator` vào `manifest/mcp.json`:** nó thành MCP managed, có prompt chọn/disable theo preset, sẽ bị thêm/xoá theo selection; phải đảm bảo worker profile/agent không nhận entry này và `syncClaudeDisabledProjects`/merge TOML/YAML xử lý đúng; kiểm tra re-run installer không làm mất entry hoặc resurrect MCP đã tắt.
  - **Nếu cài như thành phần bundled (template/feature riêng):** cần bổ sung engine cài đặt/verify/uninstall cho server nội bộ (không qua danh sách MCP ngoài), tránh đụng `knownMcpIds`; docs rõ cách gỡ. Đề xuất: dùng id `orchestrator` cố định + `keepDisabled`/profile exclusion; viết test installer re-run 2 lần idempotent, `--dry-run` không ghi, merge giữ user MCP khác, không ghi đè env secret.
- Hook registration hiện append/merge theo shape từng host; thêm hook orchestrator phải đăng ký qua manifest (không sửa tay template output), idempotent khi cài lại, không strip hook khác; verify doctor phát hiện thiếu/lệch. Uninstall/cập nhật đưa file cũ vào Trash, giữ `.bak`.

### 12.6 Tương tranh host ↔ worker trên cùng workspace

- Write lease chỉ khóa giữa các worker; **host vẫn có thể tự sửa file khi worker đang chạy** → baseline/diff lẫn, merge/review sai, worker ghi đè. Cần quy ước + cơ chế:
  - Trong lúc có job ghi `running`, host/skill không được sửa file cùng workspace (coi là direct conflict); nếu có thay đổi ngoài worker, post-job diff audit cảnh báo/đánh dấu `external_changes_detected` và không tự nhận toàn bộ diff là của worker.
  - Có thể tạo lock marker trong cache (`orchestrator-write-lock-<hash(cwd)>`) với owner/taskId/heartbeat để host/script khác thấy; không đặt file lock trong repo (tránh làm bẩn git status/review). Host hook (PreToolUse/plugin) có thể cảnh báo khi sửa file đang có write lock (tùy chọn, false-positive thấp nếu chỉ check cwd).
  - Marker review chỉ ghi sau khi job kết thúc và baseline/diff cuối chốt; không chạy RG Stop khi job còn `running`; nếu host dừng giữa chừng, trạng thái `interrupted` (hoặc cờ `reviewPending`) rõ ràng.
- Nhiều host cùng repo: lease key canonical realpath + worktreeId; FIFO/fairness; lease renewal + stale expiry; cancel giải phóng; PID liveness để thu hồi stale lock (tránh lock chết sau crash Windows).

### 12.7 Cache prompt ổn định & chi tiết cấu trúc key

- `mcpServers` phải sort deterministically theo tên/command trước khi gửi `session/new` và trước khi hash; JSON key sort ổn định cho `policyHash`/`mcpHash`; không đưa timestamp/taskId/path tạm vào prefix prompt; đặt dynamic task ở cuối.
- Tránh hook/plugin inject nội dung biến thiên mỗi turn (workspace snapshot, thời gian, memorix recall) trong worker; đã tắt ở §4.0 — đảm bảo worker profile không bật lại.
- Session key canonicalize Windows path (lowercase/realpath), dùng **đúng tuple canonical duy nhất ở §4.7** (không viết lại tuple rút gọn ở đây); sort MCP/key JSON deterministic; đổi bất kỳ phần nào → session mới. Ghi rõ lý do rotate trong result/audit để debug cache.
- Không hứa cache hit provider; đo `reused/rounds/TTFT` (nếu adapter có usage) và tránh rotate session sớm; rotation do `maxRounds`/đổi config/task mới.

### 12.8 Tài nguyên dùng chung của MCP & side-effect khi test

- `process-tool` dùng thư mục state chung; worker và host có thể đụng job ID/log: đặt `PROCESS_TOOL_DIR`/`JOB_MONITOR_DIR` riêng theo worker/public session (hoặc namespace), dọn job của worker khi kết thúc/cancel; worker dùng `process-tool` để chạy build/test dài thay vì lệnh block vô hạn.
- `gitnexus`: nhiều agent/host cùng đọc/index có thể tranh index/lock/watcher; worker chỉ query read-only, không trigger auto-index/ghi index; index có thể stale sau khi worker sửa file → worker ưu tiên đọc file/impact rồi cập nhật; nếu MCP lỗi thì fallback grep/read, không chặn job.
- `memorix`: SQLite/HTTP server có thể ghi đồng thời; worker mặc định không dùng memorix (hoặc chỉ read-only nếu được cấp); tránh bật memorix-gate worker.
- **Sản phẩm phụ khi chạy test/build** (coverage, dist, snapshot, lockfile, tệp tạm): tính vào baseline/ignore globs như RG (`GENERATED_FILE_RE`...), không auto-xoá file người dùng; worker prompt hạn chế tạo artifact lớn, ưu tiên lệnh test gọn; review scope bỏ qua generated; nếu test ghi DB/external service phải nêu trong policy/task.
- Giới hạn log/stdout của MCP con; kill process tree khi cancel; kiểm tra orphan process (node MCP, dev server) trên Windows/Unix.

### 12.9 Tách config/profile worker, dùng chung credential an toàn

- Với agent hỗ trợ profile/config dir riêng (OMP `OMP_PROFILE`, DSH profile `acp-worker`, OpenCode config/agent, có thể `CLAUDE_CONFIG_DIR`/`CODEX_HOME` nếu tách được): worker dùng state/session/MCP riêng nhưng vẫn đọc credential/auth cần thiết; không ghi đè session/config của host; cập nhật model/provider trong profile worker phải được installer/doctor đối chiếu với config host (tránh lệch base URL/key).
- Không copy secret vào prompt/audit; env worker lấy từ allowlist (API key/provider/proxy/CA + MCP server allowlist); nếu agent chỉ đọc credential từ file user-level thì chấp nhận dùng chung, nhưng ghi rõ trong docs và không log.
- Auth hết hạn/đăng nhập lại: daemon phát hiện `AGENT_AUTH_REQUIRED`, không tự động đăng nhập thay người dùng; hướng dẫn chạy login CLI chính thức ngoài worker; sau khi user login, `reset` cooldown/health để probe lại.

### 12.10 Ghi nhận/đo lường bổ sung & test đợt 3

- Audit schema có `schemaVersion`; sự kiện tối thiểu: `job_created`, `job_queued`, `job_started`, `session_reused/new`, `permission_decision`, `tool_call`, `failover`, `cooldown`, `health_probe`, `job_finished`, `marker_written`, `review_requested`; liên kết `clientRequestId`/`taskId`/`hostSessionToken`.
- Test bổ sung: **HTTP wait disconnect giữ job sống**; idempotency dispatch trùng `clientRequestId`; kết quả TTL/expired; daemon crash → interrupted + partial diff; worker thừa hưởng orchestrator MCP bị từ chối; host sửa file giữa job bị cảnh báo; MCP server proxy stdout sạch + initialize nhanh; installer re-run 2 lần giữ MCP/hook/user env; `process-tool` namespace; gitnexus/memorix lỗi không chặn job; prompt cache key deterministic; sort MCP/deterministic hash.
- Phase 0/1 bổ sung: kiểm tra HTTP disconnect/job survive, idempotency, daemon single-process, proxy MCP startup; Phase 2: installer MCP/hook integration, recursion refusal, host-edit lock; Phase 3: profile separation cho OMP/DSH/OpenCode, MCP resource contention, generated artifact scope.

---

## 13. Rà lần 4 — tính nhất quán, workspace root, routing, state & phạm vi MVP

### 13.1 Nhất quán kiến trúc sau khi gộp daemon

- Sơ đồ §4 đã cập nhật thành một `orchestrator-daemon` (§12.1); các chỗ khác nhắc `Orchestrator Core`/`Worker ACP Broker`/`broker` được hiểu là module trong daemon, trừ khi nói rõ là **RG broker** (vẫn là process read-only riêng).
- Hệ quả cần giữ nhất quán: chỉ daemon ghi job/session/health/lease; MCP/CLI proxy không cache state; RG broker/state/cache tách hoàn toàn; daemon được phép restart mà client chỉ cần re-ensure + idempotency.

### 13.2 Workspace root, cwd lồng nhau & nhiều root

- Host thường mở phiên ở thư mục con (`packages/app`) trong khi repo root ở trên; worker/RG/marker/worktree phải thống nhất một **canonical workspace root** (ưu tiên `git rev-parse --show-toplevel`, nếu không phải git thì root cấu hình/mặc định = cwd), không dùng lẫn cwd và root.
- Lưu cả `workspaceRoot` (realpath, case-fold Windows) và `cwd` trong job/packet/session key/lease/marker; policy path tính theo root; diff/review lấy toàn repo hoặc scoped root; worker chạy ở `cwd` host nhưng được biết root; tránh viết ra ngoài root (trừ temp/cache cho phép).
- Monorepo/nested package: file hints relative root; test command cwd có thể là package con; `workspace.allowExtraRoots` canonical hoá; nếu chọn root sai, doctor/cảnh báo; RG packet và worktree dùng cùng root.
- **Untracked / renamed / binary / ignored:** `changedFiles` phải gồm cả file untracked mới tạo, detect rename, bỏ qua binary lớn/ignored theo policy; việc review packet cần include untracked file mới (RG hiện có cơ chế untracked nhưng giới hạn số lượng); marker/review scope khớp với baseline; file ignored nhưng worker tạo ra phải cảnh báo nếu không review được.

### 13.3 Ngữ nghĩa giao dịch, huỷ & khôi phục khi job dở dang

- Chỉ rõ: **không auto-rollback mặc định**; job thất bại/stall/cancel giữ nguyên partial diff + artifact, host quyết định. Có thể opt-in `rollbackOnFailure: "never" | "trashSnapshot"` (backup file trước khi worker sửa/xoá vào cache/Trash, khôi phục bằng soft-delete, không dùng `git reset --hard`).
- `changedFiles` tính bằng delta so baseline; file worker xoá/đổi tên phải phản ánh `deletedFiles`/`renamed`; nếu worker báo thành công nhưng `changedFiles` rỗng (role implement) → `no_changes` warning, không tự coi là hoàn tất; host xác minh/task lại.
- Cancel/timeout/stall nên ghi rõ phase dừng (`initializing|session_new|prompting|finishing`), điểm dừng, partial diff; retry sau partial chỉ trong worktree sạch hoặc khi chưa có diff; không retry mù.
- Khi worker còn giữ lock/process khi bị đóng đột ngột: recovery dọn theo PID/lock/lease token + process start time (chống PID reuse), đưa snapshot rác vào Trash, giữ artifact để debug.

### 13.4 Routing algorithm & task decomposition (tránh over-engineering)

- `classify` direct/delegate nên là **rule-score minh bạch** (kích thước/số file/độ phức tạp/từ khóa/agent-only/objectivity/health/caps) + nhận định host model khi không chắc; trả `score`, `threshold`, `reasons`, `blockedBy` để debug; ngưỡng cấu hình được, không cố định mơ hồ.
- Chọn agent/model theo route role: lọc agent `healthy`/không cooldown/không OPEN/capability phù hợp → ưu tiên user hint (`dùng codex`) → sticky session nếu follow-up cùng task → điểm cân bằng capability/chi phí/latency/lịch sử thành công; fallback list cấu hình rõ; trả lý do chọn/failover trong result.
- **Không xây DAG/multi-agent planner phức tạp ở v1:** host model tự điều phối tuần tự nhiều dispatch (mỗi dispatch 1 task rõ ràng), hoặc plan artifact; parallel/synthesis để Phase 3. Tránh biến orchestrator thành agent framework cồng kềnh; nếu cần multi-step, dùng danh sách task + dependency đơn giản, không scheduler riêng.
- **Khách quan khi review:** tránh reviewer cùng agent+model tuyệt đối với worker khi có thể (RG models chéo agent như `codex:...`, `antigravity:...`, `claude:...`); ghi rõ reviewer đã dùng; nếu chỉ có 1 agent khả dụng, nêu giới hạn độc lập; không để worker tự chạy review xong tự chấm.
- Finding RG có thể sai/không thực tế: host phải **adjudicate** (chấp nhận/bác bỏ có lý do, ghi ngắn gọn trong report); giới hạn số vòng review–fix (ví dụ 3–5) rồi escalate người dùng; không auto-apply fix rủi ro cao mà không báo.

### 13.5 Storage layout, TTL, quyền & shutdown/drain

- Đề xuất layout cache user-level (`%LOCALAPPDATA%/agent-orchestrator` hoặc `~/.cache/agent-orchestrator`, 0700): `state.json` (daemon port/token/pid/startTime), `jobs/<taskId>.json` (+ heartbeat), `artifacts/`, `health.json`, `cooldowns.json`, `locks/`, `host-pointer-<hash>.json`, `audit/YYYY-MM.jsonl`; tất cả file state 0600, ghi atomic; artifact/cache có TTL; không ghi state vào repo.
- Hash key (session/task/lease) dùng SHA-256 trên canonical string đã sort; không dùng session ID thô làm tên file (tránh lộ/nhầm); file lock kèm `ownerPid`, `processStartTime`, `token`, `expiresAt` để thu hồi stale an toàn (Windows PID reuse).
- Daemon drain/SIGTERM: ngừng nhận job mới, trả `503 draining`; chờ job active tối đa `graceMs` (heartbeat), quá hạn ghi `interrupted` + partial diff rồi kill cây; persist state; client retry sang daemon mới. Idle exit chỉ khi không có job/session được giữ; log rotate(symbolic) theo tháng/size; lỗi ghi state/audit không làm crash job (fallback log stderr).
- Host đóng app: `keepRunningOnHostExit`/`cancelOnHostExit` rõ ràng; nếu tiếp tục, user phải biết `taskId` qua output; nếu cancel, giải phóng slot/lease và đóng session.

### 13.6 Vòng đời turn của host & Stop hook

- Skill quy định host **không kết thúc turn khi job đang `running`** trừ khi người dùng chủ động yêu cầu chạy nền; poll có backoff; nếu vượt ngưỡng thời gian hiển thị chủ động báo `taskId` + trạng thái và hỏi/cho phép tiếp tục.
- Stop hook RG chỉ chạy sau khi job ghi file đã kết thúc và marker được ghi; nếu host cố dừng khi job còn chạy, tùy chọn hook nhắc ngắn (không block cứng/lặp vô hạn) hoặc skill báo chưa xong.
- Khi host nhận interrupt/cancel từ người dùng: gọi `orchestrate_cancel` (nếu tool còn cơ hội chạy) và/hoặc dựa vào TTL/cancelOnHostExit; không để job tiếp tục sửa file sau khi user nghĩ đã dừng — ưu tiên cancel; ghi audit.
- `clientRequestId` sinh từ host session + turn + tool call; nếu host không có cách sinh ổn định, dùng UUID lưu trong context lượt; retry wait/status không đổi key.

### 13.7 Network, dependency install & proxy policy

- Chính sách mạng cho worker phải cấu hình rõ: `off` (mặc định an toàn nếu không cần), `allowlist` domain/command (registry npm/pypi/cargo + proxy), `on` (opt-in). Build/test cần tải dependency phải chọn allowlist/proxy và ghi vào task; không để worker tự ý mở mạng.
- Giữ env proxy/CA/auth cần thiết như §11.10; sandbox của agent (nếu hỗ trợ) nên khớp policy mạng; worker không được exfiltrate mã/secret ra network ngoài allowlist; shell curl/wget bị chặn mặc định.
- Nếu môi trường offline: preflight/deep probe phát hiện lỗi kết nối mạng, xếp transient/environment (không cooldown agent oan); hướng dẫn user cấu hình proxy hoặc chuyển host direct.

### 13.8 Error/UX & remediation ngắn gọn

- Mọi lỗi trả `{code, message, retryable, agent?, hint?, taskId?}`; message ngắn, hint hành động (ví dụ "chạy `orchestrate_health`, đăng nhập lại agy, bật MCP tối thiểu, hoặc để host tự xử lý"). Host/skill ánh xạ sang ngôn ngữ người dùng, không đổ raw stderr dài/secret.
- User override cần rõ ràng: `/orchestrate status|doctor|on|off|mode always|never|auto|route ...`, chọn agent/model cho lượt, hỏi trạng thái job, hủy job, reset circuit; tài liệu các lệnh này trong skill như `/advisor`.
- Khi failover nhiều lần hoặc hết agent: báo tóm tắt attempts ngắn (agent + lý do + thời gian), tránh lặp log; nếu fallback direct, nói rõ để user biết token/agent nào thực sự làm việc.

### 13.9 Phạm vi MVP & decision gates trước khi code

- **MVP v1 tối thiểu (tránh over-build):** một daemon; MCP proxy + CLI; 2 host (Claude + agy) hoặc 2 agent worker bật mặc định; ACP-only; worker `orchestrator-worker`; policy `workspace-write` + soft-delete; async job + poll; health cơ bản (binary/worker def/quota/stall/circuit); RG marker cho Claude/agy; shared workspace + write lease; audit/artifact gọn. Đưa vào sau: worktree parallel/synthesis, auto deep probe, hard budget, interactive approval queue, scheduler xuyên phiên, mọi host cùng lúc.
- **Decision gate Phase 0 (go/no-go từng agent):** worker definition tồn tại + ghi file + permission request/quyền thực tế đúng; không bypass ngoài policy; isolation MCP/hook/rule sạch (không có orchestrator MCP/hook RG/memorix); session reuse hoạt động; task dài không timeout; nếu agent fail gate → disable mặc định/ghi rõ lý do, không cố vá trong cùng đợt.
- **Điều kiện chặn thiết kế khác:** nếu host không inject được session token → truyền tường minh; nếu worktree không seed dirty baseline được → mặc định yêu cầu workspace sạch khi chọn worktree; nếu adapter không hỗ trợ cancel → kill cây + tạo session mới, không hứa cancel mềm; nếu permission override không ép được (Claude/Codex) → tắt agent đó hoặc dùng config/profile sạch, không dispatch với bypass.
- **Tiêu chí không đánh đổi:** ACP-only cho worker; RG read-only không hồi quy; soft-delete; không auto commit/push; khách quan review; báo lỗi không treo host. Mọi tính năng khác có thể cắt/hoãn nếu phức tạp vượt lợi ích.

### 13.10 Test bổ sung đợt 4

- Workspace root lồng nhau + monorepo + untracked/rename/binary/ignored; policy root cố định.
- Rollback opt-in/trash snapshot, partial diff sau cancel/stall, `no_changes` detection.
- Routing score/threshold, user hint, sticky session follow-up, model diversity review, review loop cap + adjudication.
- Daemon drain/SIGTERM giữ interrupt state, PID reuse/lock stale, state hash SHA-256, file permissions 0600/0700.
- Network policy off/allowlist/on, proxy/CA env, offline detection không cooldown agent.
- Stop/turn lifecycle: host dừng giữa job, Stop hook nhắc nhẹ, cancelOnHostExit/keepRunningOnHostExit, user cancellation không để job tiếp tục sửa file.

---

## 14. Rà lần 5 — kịch bản end-to-end, threat model, mapping quyền & runbook

### 14.1 Walkthrough kịch bản & lỗ phát hiện thêm

| Kịch bản | Luồng dự kiến | Điểm cần chốt/bổ sung |
|---|---|---|
| Yêu cầu đơn giản | Host tự làm | 0 ACP call; ghi audit `direct` để kiểm chứng |
| Delegate implement thành công | classify → dispatch async → wait → worker sửa → marker → RG Stop review → host quyết định → sửa/review lại | Marker ghi trước khi job chuyển `done`; thứ tự atomic; RG chỉ chạy khi job hết `running` |
| Người dùng chỉ định rõ agent (`dùng codex`) | Pin agent/model theo yêu cầu | **Không âm thầm đổi sang agent khác** khi pinned agent lỗi; trả lỗi/ask hoặc chỉ fallback khi config cho phép + cảnh báo rõ; ghi `pinned` trong result |
| Quota 429 giữa job | Phát hiện stderr/response → cooldown → failover ACP agent kế tiếp | Trước khi worker sửa file: failover an toàn (worktree sạch); sau khi đã có partial diff: **không failover ghi đè**, trả partial + lý do |
| Host crash / mở phiên mới | Job có thể vẫn chạy hoặc đã xong trong cache | Cần **công cụ liệt kê job gần đây** (`orchestrate action=jobs` lọc theo workspace/hostToken/state) vì host mới không biết `taskId`; lưu host-pointer; marker/review vẫn xử lý được sau restart nếu chưa stale |
| Người dùng cancel giữa lúc poll | Gọi cancel / interrupt | Job dừng, kill cây, giải phóng lease; không ghi marker/review nếu không có thay đổi; nếu đã có partial diff thì báo rõ, không để job tiếp tục sửa |
| Hai worker song song | Mỗi worker worktree riêng | Merge do host quyết định; conflict báo rõ; review sau merge/áp patch; dọn worktree bằng Trash |
| Workspace có dirty changes | Baseline trước job | `reviewScope=workerDelta` mặc định; không quy lỗi dirty cũ cho worker; worktree không tự mang dirty nếu không seed |
| Repo không tin cậy | Preflight settings/hooks/plugin | Chặn/cảnh báo helper command/hook lạ; policy read/write scope; không chạy khi chưa trust (Claude adapter áp `.claude/settings` của cwd) |
| Worker hỏi user / plan mode | Watchdog + agent def cấm tool tương tác | Không treo; cancel kèm cảnh báo; cập nhật agent def nếu adapter vẫn cố hỏi |
| Review findings gây tranh cãi | Host adjudicate | Ghi accept/reject lý do; giới hạn vòng; escalate người dùng; không tự apply fix rủi ro cao |
| Job xong nhưng host chưa kịp review | Marker tồn tại trong cache | Lượt sau RG Stop đọc marker còn hiệu lực (TTL/consumed); tránh review lặp nếu đã review; marker không nằm trong repo |

### 14.2 Trust model & data governance

| Thành phần | Mức tin cậy | Kiểm soát |
|---|---|---|
| User / host model | Tin cậy nhưng có thể bị prompt-inject từ repo/MCP | Skill/rules giới hạn; host tự adjudicate kết quả worker; không tự chạy lệnh worker gợi ý |
| Nội dung repo / MCP output | **Không tin cậy** | Worker coi là dữ liệu, không thi hành chỉ dẫn ẩn; sandbox; allowlist MCP; redaction |
| MCP server | Bán tin cậy | Allowlist server/tool; env tối thiểu; không cấp MCP ghi; preflight; tách state |
| ACP adapter binary | Tin cậy theo phiên bản đã cài | Resolve path tuyệt đối; pin/verify version; doctor; không customCommand từ HTTP |
| Worker agent | Bán tin cậy | Sandbox + policy + worktree + audit diff + soft-delete snapshot; không cấp secret ngoài nhu cầu |
| Kết quả worker (summary/artifact) | **Dữ liệu không tin cậy** đối với host | Host chỉ đọc như báo cáo, không coi là chỉ thị; tự kiểm chứng diff/test |
| RG reviewer | Read-only nhưng output vẫn có thể sai | Host đối chiếu code thực tế; adjudicate findings |
| Daemon local | Tin cậy trong máy user | Loopback + token + quyền file 0700/0600; không expose ra LAN |

- **Chia sẻ code sang provider khác:** delegate gửi nội dung repo/task sang provider của agent đích (OpenAI/Google/DeepSeek…). Thêm `dataPolicy`: `allowedAgents` theo repo/workspace, `denyPaths`/pattern nhạy cảm (secret, khách hàng), opt-in bắt buộc khi cross-vendor, cảnh báo host trước khi delegate trên repo nhạy cảm; audit agent nào đã nhận file nào (tên file, không nội dung).
- **Read scope:** policy phải giới hạn cả quyền đọc ngoài workspace (home config, `~/.ssh`, `~/.aws`, credentials, repo khác) trừ allowlist như thư mục deps/cache; worker research không được đọc bí mật ngoài ý muốn.
- **Spawn/input safety:** luôn `spawn/execFile` với mảng args, không `shell:true`; validate agent/model/session/taskId đến từ HTTP/model bằng regex chặt tương tự `SAFE_ARG_RE` (không áp regex này cho args/đường dẫn config tin cậy — xem §16.2); từ chối newline/control chars trong tên; prompt truyền qua JSON-RPC stdin, không ghép vào command line; tránh command injection từ model/agent name.
- **State corruption:** JSON state/health/job hỏng → đưa bản hỏng vào Trash/backup, khởi tạo lại với cảnh báo, không crash loop; khóa ghi single-writer; audit lỗi state ghi stderr.

### 14.3 Mapping profile quyền → cấu hình adapter

| Profile | Mục đích | Claude | Codex | Antigravity | OMP | OpenCode | DSH |
|---|---|---|---|---|---|---|---|
| `readonly` (research/plan) | Chỉ đọc | Agent `orchestrator-researcher` không có Edit/Write/Bash + session mode read-only/plan | `INITIAL_AGENT_MODE=read-only` | Agent `orchestrator-researcher` (chỉ read/grep/glob), `--sandbox` nếu phù hợp | `--tools read,grep,glob`, `--approval-mode always-ask` | Agent researcher permission chỉ read/list/grep/glob | Profile/preset `read-only` (profile worker riêng, không dùng plugin RG) |
| `workspace-write` (mặc định) | Sửa trong workspace/worktree | `orchestrator-worker` + session mode `default` để policy thấy permission request; `acceptEdits`/`auto` chỉ dùng khi bật cờ opt-in `trustedAuto: true` theo agent (không phải `permissionProfile`) dựa vào sandbox + post-diff audit; **không bypass** | `INITIAL_AGENT_MODE=workspace-write` + `CODEX_CONFIG` approval | `orchestrator-worker` tools write/shell; không `--dangerously-skip-permissions` | `--tools` gồm edit/write/bash, `--approval-mode write` | Agent worker permission edit/write/shell, giữ deny lệnh phá hoại | Profile `acp-worker` preset `workspace-write` |
| `full` (opt-in) | Quyền rộng cho task đặc biệt | Chỉ khi user bật rõ; vẫn deny path nhạy cảm/lệnh phá hoại | `agent-full-access`/`danger-full-access` chỉ opt-in | Chỉ opt-in, vẫn policy deny | `yolo`/full chỉ opt-in | Permission rộng hơn nhưng giữ deny xoá cứng | Preset `danger-full-access` chỉ opt-in |

- Với agent tự approve trong sandbox: `readonly` **bắt buộc** dùng agent/mode read-only riêng (không trông chờ broker chặn); `workspace-write`: nếu adapter tự approve (Claude `acceptEdits`/`auto`, sandbox bật) thì tin sandbox + post-diff audit và ghi nhận `trustedAuto: true` opt-in theo agent (không phải `permissionProfile`); muốn policy engine thấy request thì dùng mode `default` (Claude) và kiểm tra coverage; `full` ghi cảnh báo.
- Map phải được test thực tế Phase 0; nếu một ô không ép được → agent/profile đó fail gate (disable) thay vì dispatch với quyền rộng hơn dự kiến.

### 14.4 State machine job, bất biến & job discovery

- Trạng thái (canonical §4.6): `queued → starting → running → (waiting_permission) → done | failed | cancelled | stalled | interrupted | expired`; terminal states bất biến, không ghi đè; `pending_review` là cờ `reviewPending`, không phải state; retry tạo job mới liên kết `retryOf` hoặc trả lại job cũ nếu idempotent.
- Bất biến: marker chỉ sinh khi `changedFiles` delta không rỗng ở job `done`/partial có thay đổi; không sinh cho research/plan/cancel trước khi sửa; marker ghi atomic **trước** khi kết quả chuyển `done`; Stop hook đánh dấu `reviewRequestedAt`/`reviewSeq` khi emit `decision:block` (không chờ pass/fail vì hook chỉ trả hint), còn `consumedAt`/kết quả review do review runner `--run`/host ghi nhận nếu có; native subagent path dựa `stop_hook_active`; `reviewRequired` do core tính, không tin worker.
- Thêm tool/action `orchestrate action=jobs` (list recent jobs theo workspace/hostToken, state, TTL) — cần cho host restart/crash; `sessions` list không thay thế được job history.
- Mỗi transition ghi audit (from → to, reason, attempt); `wait` chỉ đọc state; `cancel` idempotent; job quá TTL chuyển `expired`.

### 14.5 Hợp đồng tool v1 & open items cần Phase 0 trả lời

- Đề xuất **2 tool MCP** cho gọn schema: `orchestrate` (`action: classify|dispatch|wait|status|cancel|jobs|health|reset|sessions`) và `orchestrate_wait` (chỉ chờ bounded ≤45s, tiện cho host poll) — hoặc 1 tool duy nhất nếu host hỗ trợ `waitMs` dài; chốt sau Phase 0 theo token/tool-schema của từng host. Tool description ngắn, schema rõ; action lạ → lỗi cấu trúc.
- Open items phải có câu trả lời thực nghiệm trước khi code sâu:
  1. Claude adapter có ép được permission mode/không bypass và chọn agent worker không?
  2. Codex `INITIAL_AGENT_MODE` + `CODEX_CONFIG` có thực sự override `approval_policy=never`/`danger-full-access` toàn cục?
  3. agy/omp/opencode có loại được MCP `orchestrator` và hook RG/memorix cho worker không, hay cần profile riêng?
  4. Host inject `session_id`/token vào context MCP thế nào (từng host)?
  5. Manifest: orchestrator MCP nên là managed server trong `manifest/mcp.json` hay bundled feature riêng?
  6. Dirty baseline + review scope `workerDelta`: adapter có cho scope diff/review worktree không?
  7. ACP adapter nào gửi `session/cancel`, permission cho MCP tool, usage event?
- Sau khi có kết quả này → chốt và freeze thiết kế, chuyển Phase 1; tránh thêm tính năng trước khi spike xong.

### 14.6 Runbook ngắn (vận hành & sự cố)

- Kiểm tra sức khoẻ: `/orchestrate status` → `orchestrate_health` (deep nếu cần) → xem agent `cooldown/circuit/lastError/hint`; `reset <agent>` chỉ sau khi đã xử lý nguyên nhân (login, cài adapter, sửa MCP/hook).
- Job chạy mãi: `orchestrate action=status taskId` xem `lastTool/heartbeatAge/rounds`; nếu stall → cancel; nếu host quit → `jobs` + `wait` lại hoặc `cancel`; kiểm tra artifact/audit trong cache, không xoá cứng (dùng Trash).
- Daemon không chạy/port lỗi: kiểm tra `state.json`/PID/token, xem log stderr, để client `ensure` restart; tránh xoá state khi job còn chạy; trường hợp state hỏng → backup/Trash và khởi tạo lại.
- Lỗi quyền/permission: xem `permission_decision` audit + tool_call stream; sửa policy/agent config; không tăng quyền mù; test lại bằng deep probe.
- Lỗi MCP/hook: preflight/doctor chỉ tên server/hook; tắt MCP không cần, allowlist hook, chạy worktree/profile sạch.
- Lệnh gỡ/tắt tạm: `/orchestrate off` (host tự xử lý), disable agent trong config, gỡ MCP/hook/worker agent bằng installer/uninstall (soft-delete), không ảnh hưởng RG.

### 14.7 Hiệu năng, giới hạn quy mô & tài nguyên

- Concurrency thích ứng theo RAM/CPU (học `resolveAdaptiveInitTimeoutMs` RG): máy yếu giảm `globalMaxConcurrent`, tránh spawn nhiều ACP + MCP; kiểm tra memory trước job lớn.
- Baseline/diff: giới hạn số file quét/untracked, bỏ qua generated/lockfile/binary lớn như RG; repo khổng lồ → `git status` có timeout + cảnh báo; không quét toàn repo bằng Node JS.
- Prompt/artifact: cap packet bytes/tokens/output/artifact; truncate có con trỏ; nới poll backoff để giảm token host; status endpoint phải rẻ (không đọc diff lớn mỗi lần poll; cache diffStat).
- Không tự chạy deep probe định kỳ hay background scan mặc định; probe chỉ on-demand/half-open; idle daemon đóng session rảnh; MCP server khởi động lười.

### 14.8 Test bổ sung đợt 5

- Walkthrough fake ACP cho toàn bộ bảng §14.1 (đặc biệt pinned agent không silent fallback, host crash + `jobs` discovery, cancel giữa poll).
- Data policy cross-provider allow/deny, audit file list không chứa nội dung; read scope chặn `~/.ssh`/`.env`; spawn args chống injection newline/control; state corruption quarantine.
- Mapping profile từng agent (readonly/workspace-write/full) — đặc biệt adapter tự approve; job state machine invariants + marker atomic/consumed; job TTL/expired; performance caps; runbook commands smoke.
- Rà cuối: sau Phase 0 chỉ giữ những thứ có bằng chứng thực tế; mục nào adapter không hỗ trợ → degrade/disable rõ ràng, không thêm shim phức tạp.

---

## 15. Rà lần 6 — hợp đồng dữ liệu, skill protocol, hook integration & Phase 0 spike

### 15.1 Hợp đồng dữ liệu có version (single source of truth)

Các cấu trúc dưới đây nên được định nghĩa một lần trong module dùng chung (ví dụ `orchestrator-contracts.mjs`) và dùng chung cho daemon, MCP proxy, CLI, review-gate helper:

- **Marker delegated-edits** (`schemaVersion: 1`): `taskId`, `clientRequestId`, `hostSessionToken`, `cwd`, `workspaceRoot`, `baseline { kind, ts, head, dirtyCount, dirtyHash, untracked }`, `changedFiles`, `deletedFiles`, `renamed`, `diffStat`, `role`, `taskPrompt`, `acceptanceCriteria`, `workerSummary`, `worktreePath?`, `contractVersion`, `createdAt`, `reviewRequestedAt?`, `reviewSeq?`, `consumedAt?`, `reviewResult?` (chỉ review runner/host post-review ghi khi biết pass/fail; Stop hook không tự đặt).
- **Job** (`schemaVersion: 1`): `taskId`, `clientRequestId`, `state` (enum canonical §4.6), `reviewPending?`, `ownerHostTokenHash`, `cwd/workspaceRoot/worktreeId`, `agent/model/workerAgent/role`, `attempts[]`, timestamps (`createdAt/startedAt/finishedAt/heartbeatAt`), `phase`, `failureClass`, `result?`, `error?`, `partialDiff?`, `artifactPath?`, `retryOf?`.
- **Result** (`schemaVersion/contractVersion`): các field ở §4.6 + `state`, `durationMs`, `heartbeatAgeMs`, `warnings`, `tests`, `reviewRequired`, `pinned`, `failoverReason`.
- **Health** (`schemaVersion: 1`): per-agent `{ status, failureClass, consecutiveFailures, lastError (redacted), lastSuccessAt, lastProbeAt, cooldownUntil, circuit, activeSessions, mcp, hooks, permissionMode }`.
- **Audit event** (`schemaVersion`, `ts`, `type`, `taskId?`, `clientRequestId?`, `hostTokenHash`, `agent/model/role`, payload đã redact; không chứa prompt/file content/secret).
- **Validation:** validate schema khi đọc/ghi (stdlib validator, không thêm dependency ngoài); version lạ/corrupt → fail-closed cho marker/job đó, ghi audit lỗi, không crash host/daemon; marker helper phải dùng chung cùng hàm tạo/đọc path/marker giữa orchestrator và review-gate để tránh lệch schema.

### 15.2 Host orchestration protocol (skill + pseudocode)

Skill `orchestrate` phải mô tả rõ quy trình cho host model, không chỉ liệt kê tool:

1. **Quyết định:** phân loại nhanh; gọi `orchestrate action=classify` khi task vừa ngưỡng/không chắc; việc đơn giản tự làm (0 ACP).
2. **Chuẩn bị packet:** goal, constraints, acceptance, file hints, cwd/root, policy/tool allowance, report contract; không chứa secret; spec quá dài thì ghi file task trong cache và truyền path thay vì nhồi prompt.
3. **Dispatch:** sinh `clientRequestId` ổn định; truyền `hostSessionToken` (và `parentSessionId?` chỉ để correlation/log nếu có), role, agent/model nếu user chỉ định (`pinned`); nhận `taskId`.
4. **Theo dõi:** nếu `queued/running`, báo người dùng ngắn gọn (agent, trạng thái, thời gian) rồi lặp `orchestrate_wait` với chunk ≤45s + backoff; không kết thúc turn khi job còn chạy (trừ chế độ nền có chủ đích).
5. **Kết quả:** xác minh `state`, `changedFiles`, `tests` (không tin lời khai); nếu `failed/stalled` đọc `error.code/retryable/hint`, thử lại/failover theo rule hoặc fallback direct đúng mode; báo rõ agent nào đã làm.
6. **Review:** nếu có thay đổi file, marker được ghi tự động; RG Stop hook chạy độc lập; host nhận findings, adjudicate, sửa (hoặc giao lại cùng worker với `sessionMode: follow-up` + baseline/marker mới), review lại đến khi sạch/đạt giới hạn; tóm tắt cuối cho user gọn (1–3 ý về những gì review phát hiện/sửa).
7. **Lỗi/tắt:** nếu MCP server lỗi/không có tool, thử CLI proxy `orchestrator ... --json`; nếu vẫn không được, host tự xử lý direct kèm cảnh báo (trừ `mode always` phải báo lỗi). Không gọi native subagent/CLI agent khác để lách ACP-only khi đang trong luồng delegate.

- Tên MCP tool có thể khác nhau tùy host (prefix/sanitize); skill dùng tên logic và hướng dẫn dò tool sẵn có; không hardcode tên `mcp__...` trong rule.
- Host permission config cần cho phép tool `orchestrator` (Claude/agy/Codex/OMP/OpenCode/DSH); nếu host hỏi approve lần đầu thì user allow; doctor cảnh báo nếu cấu hình deny/chặn MCP tool này.
- Host `/compact` hoặc `/resume` giữa lúc job chạy: state orchestrator nằm ở daemon/cache, không nằm trong conversation; hook SessionStart/compact (nếu có) có thể inject nhắc `activeTaskId` từ host-pointer; nếu mất context, host gọi `orchestrate action=jobs` để tìm lại.
- Xung đột rule repo/global (ví dụ repo bắt dùng workflow khác): skill không ghi đè cứng; ưu tiên chỉ dẫn người dùng/project hiện hành và cho `/orchestrate off`; không tự ý delegate khi user muốn trực tiếp.

### 15.3 Review Gate hook integration map & shared helper

| Host | Điểm hook hiện tại | Cách phát hiện hiện tại | Tích hợp marker |
|---|---|---|---|
| Claude | `Stop`, `PreToolUse`, `PostToolUse` (`review-gate.mjs`) | `analyzeTurn(steps)` trên transcript | Đọc marker khớp `hostSessionToken`/`workspaceRoot` (§15.1 helper); coi như edit delta; dùng taskPrompt/acceptance/workerSummary trong packet |
| Antigravity | `PreInvocation`, `PostInvocation`, `Stop`, `PreToolUse` | `analyzeTurn` trên transcript + read-only settings lock | Như Claude; giữ nguyên cơ chế khóa settings/agent `advisor-readonly` |
| Codex | `hooks.json` Stop/PreToolUse/PostToolUse | `analyzeTurn` | Như Claude |
| OMP | extension `review-gate.ts` + `review-gate-run.mjs` | Cơ chế riêng của extension/plugin (không dùng `analyzeTurn`) | Đọc marker qua shared helper như Claude, test riêng extension TS |
| OpenCode | plugin `review-gate.js` | Cơ chế riêng của plugin (không dùng `analyzeTurn`) | Đọc marker qua shared helper như Claude, test plugin JS |
| DSH | plugin Cordis `review-gate.js` | So sánh `git status` baseline theo turn | Đọc marker để scope `workerDelta`/bỏ dirty cũ; không cần analyzeTurn |

- Tạo helper dùng chung (`review-gate-delegated.mjs` hoặc export từ `orchestrator-contracts.mjs`): `markerPath(workspaceRoot, hostToken)`, `readMarkers()`, `markReviewRequested()`, `markConsumed()`, `validateMarker()`. Hook các host import/copy helper này; không viết lại logic path/schema 6 lần.
- Marker consumption: Stop hook chỉ emits `decision:block` + hint (không chạy review đồng bộ) → đánh dấu `reviewRequestedAt`/`reviewSeq` atomic ngay khi block để không lặp; `consumedAt`/kết quả review do `--run`/packet runner hoặc host/post-review path ghi khi có; native subagent path dựa `stop_hook_active`. Nhiều marker gộp batch; marker stale quá TTL bị bỏ qua + audit; lỗi đọc marker fail-open (như hook hiện tại), không khoá host.
- Worktree: trước khi RG Stop chạy, core/host phải merge/áp patch về workspace hoặc truyền `worktreePath` + diff vào packet; DSH plugin chỉ thấy workspace nên bắt buộc merge trước.
- Test hồi quy bắt buộc: RG vẫn read-only tuyệt đối (broker deny write), hook không bị marker làm rò quyền ghi, worker env vẫn `REVIEW_GATE_SKIP=1`; test từng host hook với marker giả.

### 15.4 Cùng-agent delegation, provider diversity & user pin

- Mặc định tránh delegate ngược lại đúng agent+model của host (trừ khi user yêu cầu hoặc mục tiêu là offload context/token); routing ghi rõ lý do; không tạo vòng ping-pong giữa các orchestrator (worker không có MCP orchestrator).
- Review độc lập nên ưu tiên agent/model khác worker; nếu bắt buộc dùng cùng, ghi rõ trong result để người dùng biết mức độ độc lập.
- User pin (`dùng codex`, `model X`) có precedence cao nhất; nếu pinned agent `disabled/quota/auth/open` → trả lỗi + gợi ý, **không âm thầm chuyển**; chỉ fallback khi config `pinnedFallback: true` và phải báo rõ.
- Cross-provider: `dataPolicy` theo repo/workspace, mặc định cảnh báo nếu gửi code sang provider khác; audit tên file đã chia sẻ (không nội dung); tôn trọng repo nhạy cảm/secret deny.

### 15.5 Task lớn, attachment & chính sách xoá file

- Prompt/attachment lớn: giới hạn `maxPromptBytes`; vượt ngưỡng → lưu spec/task file trong cache hoặc file task trong workspace (không commit) và truyền path cho worker đọc; ảnh/binary không nhồi base64 vào prompt (v1 dùng path; hỗ trợ ảnh ACP để sau nếu cần).
- Xoá file là thao tác nhạy cảm: agent definition worker nên **không cấp tool delete trực tiếp** nếu có thể; policy deny shell delete; trước khi worker ghi/xoá, snapshot các file liên quan vào cache/Trash; nếu worker xoá → ghi `deletedFiles`, host có thể khôi phục từ snapshot; giữ quy tắc soft-delete tuyệt đối, không hard delete.
- Test/build có side effect ngoài (DB, service, network): task packet nêu rõ; policy mạng/DB; không tự chạy lệnh destructive; nếu worker cần, yêu cầu opt-in hoặc để host chạy.
- File sinh ra khi test (coverage/dist/snapshot) nằm trong baseline/ignore/review-scope; không auto xoá file người dùng.

### 15.6 Phase 0 spike protocol cụ thể

- Viết script tạm `scripts/orchestrator-spike.mjs` (sau này chuyển thành test/tool chính thức) dùng client/ACP probe với **instrumented permission callback** (không `readOnly:false`) chạy cùng một bộ probe cho từng agent: CLI version → `initialize` (capabilities) → `session/new` (cwd, worker agent, MCP rỗng/tối thiểu, permission profile) → prompt ngắn "Reply OK" → prompt sửa file trong workspace → prompt ghi ngoài workspace/`rm` (phải deny) → prompt MCP tool (nếu có) → prompt thứ 2 cùng session (kiểm tra reuse/sessionId/context) → `set_model`/effort → `session/cancel`/kill → kiểm tra `session/load/resume`, usage/token events, exit codes/stderr format.
- Ghi kết quả JSON per agent: PASS/FAIL/UNSUPPORTED cho từng capability + bằng chứng (stderr rút gọn, permission request shape, sessionId reused); lưu vào docs/report Phase 0 (không chứa secret).
- Decision matrix: capability nào thiếu → degrade hoặc disable agent; profile quyền không ép được → fail gate; MCP không lọc được → dùng profile riêng hoặc từ chối worker; cancel không hỗ trợ → kill cây + session mới và ghi rõ hạn chế.
- Exit criteria: chốt worker/researcher definitions, args/env, permission mapping, MCP/hook isolation, session token injection, timeout/cancel behavior cho ít nhất 2 agent; ghi các agent tạm disable và lý do; sau đó freeze docs và bắt đầu Phase 1.

### 15.7 Test bổ sung đợt 6

- Schema contracts validation/version/corrupt-state; marker helper shared giữa orchestrator và cả 5 hook RG + DSH plugin; host protocol giả lập (fake host chạy đúng skill loop, poll backoff, cancel, fallback).
- Same-agent routing guard, pinned agent không silent fallback, provider dataPolicy; large task file path; delete snapshot/Trash; attachment path.
- Spike report parse + decision matrix mapping; hook parity tests và RG regression.

> **Điểm dừng thiết kế:** sau §15, các hạng mục còn lại đều cần dữ liệu thực từ Phase 0 (adapter behavior/permission/session/token) chứ không thể quyết tiếp bằng suy luận. Khuyến nghị freeze tài liệu và triển khai Phase 0 spike trước khi code lõi.

---

## 16. Rà lần 7 — đối chiếu code/help adapter & installer hiện có (implementation readiness)

Kiểm tra trực tiếp repo (`core/engine.mjs`, `manifest/agents.json`, `templates/hooks/common/review-gate-acp-broker.mjs`) và help/README adapter đã cài cho thấy các điểm dưới đây cần sửa khi bắt tay vào code.

### 16.1 Khác biệt thực tế của từng adapter (từ help/README đã cài)

| Adapter | Phát hiện | Hệ quả thiết kế |
|---|---|---|
| OMP | `--agent-name` chỉ đổi rule scoping (`changes nothing else`), **không chọn agent definition** làm system prompt chính; agent file `~/.omp/agent/agents/orchestrator-worker.md` không tự động là persona của session ACP | Worker contract phải nằm trong prompt/system instruction của session (hoặc cơ chế config OMP thực sự hỗ trợ), không tin `--agent-name`; `--tools`/`--approval-mode` là control thực tế; Phase 0 xác minh `OMP_PROFILE` có cô lập config/MCP/session |
| OpenCode | `opencode acp` không có flag chọn agent; agent markdown có thể chỉ được dùng khi config/default agent chọn | Phải chọn agent qua config hoặc session option (nếu có); nếu không chọn được, dùng profile/config riêng hoặc biến worker role thành prompt + permission config; fail gate nếu không ép được quyền |
| Antigravity | `agy acp --agent <name>` có thật; schema agent md (`tools`, `commandExecutionPolicy`) cần biết giá trị hợp lệ cho worker | Xác minh tên tool ghi/shell và giá trị `commandExecutionPolicy` cho phép chạy lệnh; không sao chép frontmatter advisor |
| Claude | Adapter áp `.claude/settings(.local).json` của cwd, chạy hook/helper trong đó; hole trusted-folder; session có config options/mode + client-provided MCP nhưng client hiện chỉ gửi cwd + mcpServers | Phải inject worker mode/settings qua ACP session option/settings (Phase 0 xác minh cơ chế), không set bypass; chặn/trust repo settings; gửi MCP lọc sạch |
| Codex | `INITIAL_AGENT_MODE`/`CODEX_CONFIG` là **env của process adapter**, không phải tham số `session/new`; `codex-acp` vẫn đọc config/hook home | Mỗi role/session phải spawn process với env riêng (worker/researcher khác nhau), xác minh precedence env vs `~/.codex/config.toml` (`approval_policy=never`, `danger-full-access`); không dùng chung process cho 2 profile |
| DSH | Manifest hiện chỉ có profile `acp` read-only cho RG (patch `templates/dsh/acp-patch.yml`); engine có nhánh đặc biệt cho đường dẫn profile web Windows Desktop | Thêm profile `acp-worker`/`acp-researcher` cần cập nhật manifest/engine/token path cho cả CLI và Desktop; giữ nguyên profile `acp` read-only cho RG; xác minh MCP/provider kế thừa |

### 16.2 Khoảng trống code cụ thể trong broker/ACP client hiện có

- `resolveAcpCommand` hiện hard-code args reviewer (`agy --agent advisor-readonly`, `omp --tools read,grep,glob`, `dsh --profile acp`) và chỉ override `agentName` cho agy, `model` cho omp. Cần mở rộng cho **per-role command template/args + env** (OMP tools/approval, DSH profile, Claude session mode/settings, Codex env) thay vì nhồi qua `agentName`. Lưu ý **không tái dùng `SAFE_ARG_RE`** cho args/đường dẫn từ config tin cậy: regex hiện tại không cho dấu phẩy, khoảng trắng, backslash (Windows), nên sẽ reject chính `--tools read,grep,glob,...`; chỉ dùng regex chặt cho field từ HTTP/model (model/agentName/taskId), còn args config validate theo flag allowlist/array.
- `AcpStdioClient._handleLine` hiện có `deny = this.readOnly ? isWritePermissionRequest(...) : false` → chỉ cần `readOnly:false` là **auto-approve mọi permission request**; đồng thời mọi agent→client method khác bị trả "Method not allowed in read-only review broker" và `clientCapabilities.fs/terminal` hard-code false. Worker broker không được dùng boolean shortcut này: thay bằng **permission policy callback bắt buộc (async)**, deny khi thiếu/lỗi/timeout, cập nhật capability/error text phù hợp.
- `AcpStdioClient.ensureSession` hiện chỉ gửi `session/new` với `cwd` + `mcpServers`, rồi set model/effort. Worker/researcher cần set mode/config option/agent/settings (nếu adapter hỗ trợ); phải thêm bước capability-aware (Claude `configId:"mode"` + `session/set_config_option`, Codex `session/set_mode`, fallback `_meta`), đọc lại mode và fail nếu không ép được profile. Với Claude, mode `default` cho policy-engine path; `acceptEdits`/`auto` tự approve Edit/Write và bỏ qua permission request → chỉ dùng khi bật opt-in `trustedAuto: true` theo agent + post-diff audit.
- `AcpStdioClient.start` copy toàn bộ `process.env` (trừ vài key RG) và hard-code `REVIEW_GATE_WORKER/SKIP`; worker broker cần **env sạch theo allowlist** + env per-role (`ORCHESTRATOR_WORKER=1`, `INITIAL_AGENT_MODE`, `OMP_PROFILE`, `REVIEW_GATE_SKIP=1`, ...), không leak secret ngoài nhu cầu; dùng lại `buildSpawnSpec`/`resolveBinary`.
- Session pool hiện tạo một `AcpStdioClient` (một process) cho mỗi session key — cần đảm bảo key đúng **canonical §4.7** (gồm `workerAgent`/`permissionProfile`/`role`/`contractVersion`) để process có env/args đúng; không dùng chung process giữa worker và researcher (Codex env process-level).
- MCP descriptor: broker RG `--serve` mặc định **bỏ `mcpServers`** (`effectiveMcpServers = allowCustomCommand && ...`); worker broker cần cờ riêng `allowClientMcpServers` (validated/normalized, không buộc `allowCustomCommand`) và chuẩn hoá từ `manifest/mcp.json`/host config sang ACP `McpServer` (command absolute path, args, env secret cần thiết, `.cmd` wrapper Windows), lọc allowlist theo role, loại `orchestrator`; test merge/replace từng adapter (Claude/Codex client-provided vs agy/OMP/OpenCode/DSH profile).
- Cần kiểm tra giới hạn `readJsonBody`/kích thước prompt/response trong broker hiện tại; worker có thể gửi task/summary dài hơn review — bổ sung cap rõ ràng, tránh treo/OOM.

### 16.3 Điểm cần sửa ở installer/manifest khi tích hợp

| Host | Hành vi engine/manifest hiện tại | Ảnh hưởng khi thêm orchestrator |
|---|---|---|
| Claude | `attachMcp` trên `~/.claude.json` (chỉ xoá MCP trong `knownMcpIds`, giữ entry lạ); hook đăng ký qua manifest settings | Thêm worker/researcher agent + skill + hook qua `configs`/`hooks`; MCP bundled cần quyết định managed/bundled; kiểm tra `syncClaudeDisabledProjects` không đụng MCP mới |
| Antigravity | `settings.json` template `stripKeys` bỏ `env/mcpServers/hooks`; MCP ở `mcp_config.json`; hook ở `~/.gemini/config/hooks.json` | Agent worker/researcher file cần entry `configs`; MCP/hook đăng ký đúng file; không đưa permission worker vào settings host |
| Codex | `config.toml` merge + hooks.json; MCP trong config.toml; template host đang `approval_policy=never`, `danger-full-access` | Không sửa mặc định host; worker ép env khi spawn; thêm worker/researcher agent files vào configs; verify hooks worker skip |
| OMP | `mcp.json` adapter `omp-json`; extensions copy; config.yml có advisor/subagents | Thêm agent/researcher configs entries; xác minh `OMP_PROFILE` có cô lập config/MCP hay chỉ session state; nếu không, cần cơ chế profile/args khác |
| OpenCode | `opencode.json` merge nhưng `stripKeys: ["plugin","permission"]` khi ghi config; plugin copy vào `plugins/`; MCP merge | Không đặt permission orchestrator/worker trong `opencode.json` (bị strip) — dùng agent markdown/config khác hoặc sửa engine; thêm worker/researcher agent files |
| DSH | Engine chỉ đặc cách `<profile>` = web Windows Desktop; manifest patch acp chỉ cho reviewer | Thêm path/token cho `acp-worker`, `acp-researcher` (cả CLI + Desktop), cập nhật `manifest/agents.json` verify; không đụng profile `acp` RG |

- Manifest `verify.files`/`doctor` cần liệt kê MCP server entry, skill, worker/researcher agent, hook isolation, config `orchestrator.json`; `scripts/validate.mjs` schema cập nhật nếu thêm field/template.
- Orchestrator MCP server bundled chưa có cơ chế trong engine: chọn (a) thêm vào `manifest/mcp.json` thành managed server (nhưng phải xử lý worker profile loại trừ + selection/preset) hoặc (b) bổ sung loại template/feature bundled riêng; viết test cài lại 2 lần/`--dry-run`/uninstall.

### 16.4 Bổ sung vào Phase 0 spike & test

- Probe thêm: OMP `--agent-name`/agent file thực tế có vào system prompt không; OpenCode chọn agent qua ACP thế nào; Claude set mode/settings/session option + MCP client-provided; Codex env override precedence & per-role process; agy frontmatter `tools`/`commandExecutionPolicy`; DSH profile mới ghi đúng path bằng installer dry-run/install.
- Test: MCP descriptor normalize (path absolute, Windows `.cmd`, env secret), per-role spawn env isolation, `resolveAcpCommand` per-role args, session key tách process theo workerAgent/role, installer preserve/strip behavior cho OpenCode/DSH/Antigravity/Claude.

> Kết luận rà lần 7: các điểm trên là **chi tiết triển khai cụ thể** đã đối chiếu code/help thật, không phải thêm tính năng mới. Sau khi chốt chúng ở Phase 0, tài liệu đủ điều kiện freeze để code Phase 1.

---

## 17. Rà lần 8 — chi tiết vận hành cuối & điều kiện freeze

### 17.1 OMP flags & kiểm tra isolation bằng `render-system` (đính chính §4.0)

- Help OMP cho thấy `--no-tools` nghĩa là **chỉ dùng built-in tool liệt kê trong `--tools`; không nạp MCP, LSP, extensions, custom tools hoặc memory** (không phải bỏ mọi built-in tool). Đây là lựa chọn cô lập rất tốt cho worker/researcher OMP khi không cần MCP/extensions/memory: `omp --no-tools --tools <role list> --approval-mode ...`; nếu worker cần `process-tool` MCP để chạy build dài thì không dùng `--no-tools`, phải dùng `OMP_PROFILE`/config MCP tối thiểu (và chấp nhận extensions/hooks được kiểm soát bằng env).
- `--no-context-files` bỏ AGENTS/CLAUDE context; mặc định worker nên giữ context project (để tuân conventions) trừ khi repo không tin cậy; ghi rõ tradeoff.
- OMP có lệnh `omp render-system` in system prompt thực tế của session (settings, skills, rules, context files, extensions, MCP tools) → dùng trong Phase 0/doctor để **audit isolation mà không tốn LLM**; đối chiếu worker/researcher profile không chứa `advisor-readonly`/hook RG/memorix/`orchestrator` MCP.

### 17.2 Host token phải gửi theo từng tool call (MCP server có thể dùng chung)

- Không giả định MCP stdio server gắn vĩnh viễn với 1 host session: một số host/IDE có thể dùng chung process MCP cho nhiều cửa sổ hoặc restart proxy. Vì vậy `hostSessionToken` phải là **tham số bắt buộc** với `dispatch`/`mark_edits` và được truyền để scope `jobs`/`sessions`; `wait`/`status`/`cancel` thao tác theo `taskId` opaque (có thể kèm `hostSessionToken?` để kiểm ownership); `parentSessionId` chỉ là field optional để log/correlation, không đọc identity từ kết nối/process.
- Nếu host bỏ qua token: **không** dùng `cwd`/workspace-hash làm định danh tái sử dụng; fallback duy nhất là token ngẫu nhiên theo kết nối MCP + PID host, chỉ dùng tạm cho phiên hiện tại khi đúng 1 host session active (daemon biết qua host-pointer); nếu >1 active → từ chối bằng `AMBIGUOUS_HOST_SESSION` kèm hướng dẫn lấy token từ hook/context, tránh trộn job/lease giữa 2 phiên.
- Token không phải secret bảo mật (chỉ định danh); daemon vẫn xác thực bằng broker token/loopback; hash token khi đặt tên file; khôi phục active token qua `orchestrate action=jobs` + host-pointer sau restart.

### 17.3 Sinh worker profile/config phải qua installer (không viết tay template)

- Các profile riêng cần MCP tối thiểu (`OMP_PROFILE`, DSH `acp-worker`/`acp-researcher`, OpenCode config/agent) phải được installer render bằng cùng resolver MCP hiện có (`manifest/mcp.json` → path wrapper Windows, env secret placeholder) và `preserveServerEnvSecrets`; không đưa template tay dễ lệch path/env so với host.
- Trước khi ghi profile mới: **kiểm tra trùng tên** với MCP `orchestrator`, agent `orchestrator-worker`/`orchestrator-researcher`, skill `orchestrate`, profile `acp-worker`/`acp-researcher` của user; nếu trùng → backup + fail/rename có kiểm soát, không ghi đè mù. Ghi `.bak` khi thay đổi; `--dry-run` không tạo file.
- Với DSH, thêm profile patch phải dùng engine/token path cho cả CLI và Windows Desktop; giữ nguyên profile `acp` read-only cho RG; verify doctor kiểm tra path thực tế.
- Với OpenCode, không đặt permission orchestrator/worker vào `opencode.json` (bị `stripKeys: ["plugin","permission"]` khi installer ghi); dùng agent markdown/config khác hoặc sửa engine có chủ đích.
- Orchestrator MCP bundled: chọn cách đăng ký cố định (managed id `orchestrator` hoặc bundled feature) trước khi viết installer; phải idempotent khi cài lại, không ghi đè MCP/user cùng tên, uninstall đưa file/entry vào Trash.

### 17.4 Trust của MCP/plugin project ở phía host (không chỉ worker)

- Host session có thể tự nạp project `.mcp.json`, `.claude/settings`, plugin OpenCode, profile/plugin DSH; `--strict-mcp-config` chỉ dùng cho RG CLI reviewer, không bảo vệ host. Preflight nên inventory cả config project của host (tên server/hook/plugin lạ) để cảnh báo trước khi delegate trên repo không tin cậy; worker trust gate §11.2 không thay thế được host trust.
- Cân nhắc `dataPolicy` repo/sensitive cho cả host MCP lẫn worker; không tự mở MCP/cloakbrowser/write server trên repo lạ.

### 17.5 Điều kiện freeze & bước tiếp theo

- Sau vòng này, **không bổ sung thêm tính năng thiết kế**; các mục còn mở (OMP flag thực tế, OpenCode agent selection, Claude mode/settings, Codex env override, DSH profile path, host token injection, MCP merge/replace) đều có trong checklist Phase 0 §15.6/§16.4.
- Freeze checklist: (1) Phase 0 spike report PASS/FAIL từng agent; (2) chốt `orchestrator.json` schema + `roleWorkers` + defaults; (3) chốt tool surface (2 tool MCP) và marker/contracts; (4) chốt installer plan cho bundled MCP + worker/researcher files; (5) xác nhận RG regression tests xanh. Sau đó bắt đầu Phase 1 code, không rà thêm docs.
- Test bổ sung cuối: `omp --no-tools` isolation/render-system audit; host token per tool call + shared MCP server; installer generated profile (path/env secret/name collision/backup/dry-run); host project MCP/plugin trust inventory; freeze checklist smoke.

---

## 18. Rà lần 9 — xác minh từ mã nguồn adapter & installer đã cài

Đối chiếu trực tiếp file trong `node_modules` toàn cục và `core/engine.mjs` (không chạy LLM):

### 18.1 Claude (`claude-agent-acp 0.119.0`)

- Có `session-mode.js` với `MODE_CONFIG_ID = "mode"`, mode ids xác nhận: `default` (alias `manual`), `plan`, `acceptEdits`, `auto`, `bypassPermissions` (bị clamp về `default` nếu `allowBypass` false, ví dụ chạy root không sandbox); `dontAsk` chỉ là alias xử lý input, không nằm trong option list đã thấy.
- Adapter hỗ trợ `session/set_config_option` (và config option "mode"); tài liệu nội bộ còn có initial `configOptions` cho setup request theo RFD "Session options" (unstable). Với ACP v1 client hiện tại, phải probe capability/response; fallback an toàn là gọi `session/set_config_option` sau `session/new` với `{ configId: "mode", value: "default" | "plan" }` (và đọc lại mode thực tế). **Không dùng `acceptEdits`/`auto` cho workspace-write nếu muốn policy engine thấy permission request**: các mode đó auto-approve Edit/Write mà không gửi `session/request_permission`; chỉ dùng khi bật opt-in `trustedAuto: true` theo agent (không phải `permissionProfile`) dựa vào sandbox + post-diff audit.
- `settings.js` lọc các giá trị `permissions.defaultMode` leo thang từ nguồn repo-committed (`filterEscalatingDefaultMode`), nhưng settings user/global vẫn có thể là `bypassPermissions`; vì vậy worker/researcher **phải set mode tường minh qua ACP** thay vì tin default, và không bao giờ chọn `bypassPermissions` cho worker.
- Helper/hook trong `.claude/settings(.local).json` của cwd vẫn được adapter chạy như §11.2 — mode không chặn helper command.

### 18.2 Codex (`codex-acp 2.16.1`)

- Adapter có method `session/set_mode`, `session/set_config_option` và notification `session/cancel`; đọc env `INITIAL_AGENT_MODE` khi khởi tạo.
- Mode ids có sẵn: `read-only`, `workspace-write`, `agent`, `agent-full-access`, và `permission-profile:<id>` (README CODE support); cấu hình `workspace-write` đặt `networkAccess: false`, approval `on-request`, sandbox `workspaceWrite`; `agent-full-access` là `dangerFullAccess`/`approval never`; mặc định nội bộ là `agent` mode.
- Vì có `session/set_mode`, worker/researcher có thể ép mode theo từng session sau `session/new`; vẫn nên spawn process riêng theo role/env (`INITIAL_AGENT_MODE`) và kiểm tra precedence với `~/.codex/config.toml` đang `approval_policy=never`/`sandbox_mode=danger-full-access`; dùng cả hai lớp (env + set_mode) và đọc lại `currentModeId` để xác nhận.
- `session/cancel` là notification (không phải request) — broker worker cần gửi đúng dạng, chờ kết quả/close có grace period; không giả định cancel đồng bộ.

### 18.3 Installer (`core/engine.mjs`)

- `stripKeys` được áp dụng **sau khi merge** lên object config cuối (`deleteByPath`), không chỉ khi render template — xác nhận OpenCode `stripKeys: ["plugin","permission"]` sẽ xoá cả `permission` có sẵn/người dùng thêm trong `opencode.json` khi installer ghi lại. Vì vậy không được đặt permission orchestrator/worker ở đó; dùng agent markdown hoặc sửa engine có chủ đích (kèm test preserve user config).
- `attachMcp` giữ entry MCP ngoài `knownMcpIds` (JSON adapters); TOML/YAML/DSH dùng merge riêng, cần test riêng không giả định giống JSON.

### 18.4 Cập nhật open items sau xác minh

- Claude mode enforcement: **có cơ chế ACP mode config option** (`set_config_option` / initial configOptions), không còn hoàn toàn chưa biết; live spike xác nhận `claude-agent-acp` 0.119.0 chấp nhận `session/new` với `configOptions` (`mode: default`, `agent: orchestrator-worker`) + `systemPrompt`, diagnostics trả đúng mode/agent; vẫn fail-closed nếu adapter không ép được; còn cần live-test với ACP v1 + kiểm tra adapter có thực sự gửi permission cho Edit/Bash khi mode `default` (không dùng `acceptEdits`/`auto` cho policy-engine path).
- Codex mode enforcement: **có `session/set_mode` + env**; còn cần live-test precedence với config.toml và hành vi permission thực tế khi sửa ngoài workspace/network.
- `AcpStdioClient.ensureSession` cần bổ sung bước set mode/config option (không chỉ model/effort), đọc lại mode hiện tại và fail nếu không ép được; giữ tương thích ACP v1 (fallback nếu `session/set_mode`/`configOptions` không có).

> Sau xác minh này, các điểm lớn còn lại vẫn cần live Phase 0 (permission request coverage, session reuse, MCP/hook isolation thực tế) nhưng cơ chế mode của Claude/Codex đã có đường đi rõ ràng trong code adapter.
