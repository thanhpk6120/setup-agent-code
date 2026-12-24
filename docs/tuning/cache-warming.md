# Giữ ấm prompt cache cho các phiên đang mở (2026-12)

Cache prompt nằm ở provider/gateway; agent chỉ điều khiển được **TTL cache**, **keep-alive ping khi rảnh** và **session affinity**. Mục tiêu: quay lại phiên đang mở thì prefix còn nóng → đọc cache thay vì prefill lại toàn bộ lịch sử.

## 1. Ma trận theo agent

| Agent | Cơ chế | Cấu hình đã áp dụng (template + máy) | Giới hạn / lưu ý |
| --- | --- | --- | --- |
| `claude-code` | TTL 1h cho main + subagent; hot-reload `settings.json` | `promptCacheTtl: "1h"`, `subagentPromptCacheTtl: "1h"` trong `~/.claude/settings.json` | Không có idle ping; cache giữ tối đa 1h sau request cuối. Cache write 1h đắt 2× (5m = 1,25×). `CLAUDE_CODE_PROMPT_CACHE_TTL`/`CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` ghi đè. Khi bật 1h + `autoCompactEnabled: true`, phiên >200k token rảnh ~1h có thể bị idle compaction; đặt `idleCompaction: false` (hợp lệ từ Claude Code v2.1.290+, Any file; xem `docs/settings-reference/claude-code.md`) nếu không muốn. |
| `omp` | Native idle cache warming + retention | `providers.cacheRetention: long`, `providers.cacheWarming: idle`, `providers.cacheWarmingStrategy: keepalive`, `providers.anthropic.cacheKeepalive: true` trong `~/.omp/agent/config.yml` | OMP tự ping nhẹ khi phiên rảnh; giới hạn an toàn ~30 phút idle. `keepalive` giữ nguyên prefix (khác `compact` làm đổi lịch sử). Task con có thể override bằng `task.agentCacheRetentionOverrides`. |
| `opencode` | Native session warming (ping định kỳ) | `"warming": { "interval": "4 minutes", "duration": "1 hour" }` trong `~/.config/opencode/opencode.json` (top-level) | Đặt `interval` tường minh 4 phút để không phụ thuộc `cache.ttl` model catalog (nếu catalog gắn ttl 1h, `"auto"` sẽ ping 54 phút và trượt cache 5m của gateway). Chỉ warm phiên top-level (không warm subagent). Ping làm miss cache → tự dừng warming phiên đó. Tăng `duration` nếu cần giữ phiên rảnh lâu hơn 1h. |
| `dsh` | `cacheRetention` của pi-ai → `prompt_cache_retention` + `prompt_cache_key` | `providers.deepseek.cacheRetention: long` trong profile `web` | pi-ai gửi `prompt_cache_retention: "24h"` (OpenAI-completions) hoặc `ttl: "1h"` (Anthropic-messages) và `prompt_cache_key` → gateway dùng session affinity. `compat.supportsLongCacheRetention: false` để bỏ field retention nếu gateway từ chối; `compat.promptCacheKeyMode: "enabled"` để luôn gửi key. Không có idle ping. |
| `codex-cli` | Provider cache + gateway session affinity | Không có key TTL/warming trong `config.toml`; t-router tự inject `prompt_cache_key` cho Codex | Không cần sửa template. Giữ nguyên session/model/prefix; tránh đổi provider/account giữa phiên. |
| `antigravity-cli` | Built-in keep-alive ping trong `modelapiccpa.keepAlives` (`prompt_cache_keep_alive`, `prompt_cache_keep_alive_max_pings`) | Không cần cấu hình thêm | Schema `settings.json` strict, không thêm key lạ (gây `Settings Error`). |
| `goose` | TTL cache Anthropic | `GOOSE_CACHE_TTL: "1h"` trong `config.yaml` | Chỉ có tác dụng với provider Anthropic; nhận `"5m"` hoặc `"1h"`. Không có idle ping. |
| `roo-code` | Provider tự ghi cache breakpoint | Không có key TTL/warming phía người dùng | Extension chưa cài trên máy; không sửa template. |

## 2. Phía gateway (t-router)

- `anchorClaudeCache`: ghim block system cuối + tool cuối ở `ttl: "1h"`, giữ nguyên marker client trên message và thêm marker 5m cho first turn/assistant cuối khi còn budget 4 marker.
- `openai-to-claude`: system + tool cuối `ttl: "1h"`, assistant cuối `cache_control` ephemeral.
- `sessionManager`: lấy session key từ header/session của Claude Code, `request.sessionId` của Antigravity, `prompt_cache_key`, `session_id`, `conversation_id`, `x-client-request-id` → sticky account/model để không đổi account làm mất cache upstream.
- Đã kiểm chứng gateway `http://192.168.1.68:20126/v1` nhận `cache_control: {type:"ephemeral", ttl:"1h"}` (HTTP 200) và chấp nhận `prompt_cache_retention: "24h"` + `prompt_cache_key` trên chat completions (HTTP 200).

## 3. Đánh đổi chi phí

- Cache write 1h trên Anthropic đắt 2× input (5m là 1,25×); cache read rẻ ~0,1×. Chỉ lãi khi phiên thực sự rảnh >5 phút giữa các lượt.
- Warming requests là request thật: tốn token (chủ yếu cache read), tính vào rate limit. Tăng `warming.duration` hoặc giảm `interval` làm tăng số ping; chỉ cân nhắc khi cần giữ phiên qua khoảng nghỉ dài.

## 4. Kiểm chứng đã chạy

- `node scripts/validate.mjs` → `OK: 8 agents, 6 MCP servers, 4 prerequisites, 8 prompts, 19 options`.
- `node --experimental-vm-modules --test tests/engine.test.mjs` → `74 tests, 72 pass, 0 fail, 2 skipped`.
- `omp config get providers.cacheRetention|cacheWarming|cacheWarmingStrategy|anthropic.cacheKeepalive` → `long`, `idle`, `keepalive`, `true`.
- `dsh --profile web --dump-config` → exit 0, `cacheRetention: long` được merge vào route `deepseek`.
- `opencode models` → exit 0 (config load OK); `opencode reload` → `Configuration reloaded`; `opencode debug config` giải mã `warming.interval = 240000 millis`, `warming.duration = 3600000 millis`.
- `~/.claude/settings.json` parse JSON OK với `promptCacheTtl`/`subagentPromptCacheTtl` = `1h`; `GOOSE_CACHE_TTL: "1h"` có trong config Goose.
- Backup trước khi sửa: `*.bak.20261224-020927` cạnh từng file config.
