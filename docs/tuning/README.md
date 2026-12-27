# Tổng hợp tinh chỉnh & cấu hình tối ưu cho 8 Coding Agents (2026)

Tài liệu này tổng hợp kinh nghiệm cấu hình từ cộng đồng (Reddit, Hacker News, docs chính thức, blog kỹ thuật, diễn đàn) cho 8 coding agent được quản lý bởi `setup-agent-code`, đối chiếu với thiết lập hiện tại của repo và ghi nhận kết quả áp dụng/kiểm thử thực tế trên máy.

## 1. Danh sách 8 Agent & Trạng thái trên máy

| Agent | Nhà phát triển | Cài trên máy | Phiên bản | File cấu hình chính | File hướng dẫn | Tài liệu chi tiết |
| --- | --- | :---: | --- | --- | --- | --- |
| `antigravity-cli` (`agy`) | Google | Có | `1.6.1` | `~/.gemini/antigravity-cli/settings.json` | `~/.gemini/AGENTS.md` | [antigravity-cli.md](./antigravity-cli.md) |
| `claude-code` (`claude`) | Anthropic | Có | `2.1.332` | `~/.claude/settings.json` | `~/.claude/CLAUDE.md` | [claude-code.md](./claude-code.md) |
| `omp` (`omp`) | oh-my-pi | Có | `omp/19.8.12` | `~/.omp/agent/config.yml` | `~/.omp/agent/AGENTS.md` | [omp.md](./omp.md) |
| `codex-cli` (`codex`) | OpenAI | Có | `0.172.0` | `~/.codex/config.toml` | `~/.codex/AGENTS.md` | [codex-cli.md](./codex-cli.md) |
| `dsh` (`dsh`) | DeepSeek | Có | `0.3.0-rc.1` | `~/.dsh/profiles/web/cordis.patch.yml` | `~/.dsh/AGENTS.md` | [dsh.md](./dsh.md) |
| `opencode` | Anomaly | Có | `v2.6.6` | `~/.config/opencode/opencode.json` | `~/.config/opencode/AGENTS.md` | [opencode.md](./opencode.md) |
| `goose` | Block / AAIF | Không (doctor hiện báo thiếu binary/config) | — (lịch sử: `1.64.0`) | `%APPDATA%/Block/goose/config/config.yaml` | `.goosehints` | [goose.md](./goose.md) |
| `roo-code` | Roo Code Inc | Chưa | — | VS Code globalStorage / `.roo/` | `.roorules` / `AGENTS.md` | [roo-code.md](./roo-code.md) |

## 2. Các nguyên tắc tinh chỉnh chung (Best Practices 2026)

1. **Tách bạch "luật cứng" và "bối cảnh mềm":**
   - Ràng buộc bảo mật, quyền thực thi, deny đọc file nhạy cảm (`.env`, `.env.local`, `.env.*.local`, `*.pem`, `id_rsa`, `id_ed25519`, `secrets.json`, `secrets/**`), hook chặn xóa cứng phải nằm trong config/hook của ứng dụng (`settings.json`, `config.toml`, `cordis.patch.yml`, `PreToolUse`). *(Lưu ý: rule `Read(...)` của Claude Code chỉ chặn tool `Read`/`Grep`/`Glob`, không chặn lệnh shell như `cat`/`Get-Content` khi bật `bypassPermissions`.)*
   - File hướng dẫn (`AGENTS.md`, `CLAUDE.md`, `.goosehints`, `.roorules`) chỉ giữ kiến trúc, lệnh build/test, và ràng buộc đặc thù dự án.
2. **Chống "Context Rot" (suy giảm chất lượng ngữ cảnh):**
   - Giữ instruction luôn nạp (always-on) ngắn gọn (repo đã tối ưu `templates/common/instructions.md` rất súc tích).
   - Quy trình dài/chuyên biệt tách sang `skills/` để nạp theo nhu cầu.
   - Bật hoặc quản lý compaction rõ ràng; khi model sửa sai 2 lần liên tiếp trên cùng một lỗi thì nên reset phiên thay vì kéo dài.
3. **Phân tầng model theo vai trò (Multi-model Routing):**
   - Model nặng / reasoning cao cho planning, architecture, review (`plan`, `slow`, `advisor`, `Architect`).
   - Model nhanh, cân bằng cho sửa code hằng ngày (`default`, `task`, `Code`).
   - Model rẻ/nhẹ cho tác vụ phụ (`smol`, `tiny`, `commit`, `Ask`).
4. **Giảm nhiễu TUI & kiểm soát output:**
   - Tắt tips thừa, giảm verbosity, tắt hiệu ứng động (`prefersReducedMotion`), tránh repaint liên tục trên status line.
   - Tăng giới hạn output cho lệnh build/test (`BASH_MAX_OUTPUT_LENGTH` trên Claude Code) để agent đọc trọn stacktrace.
5. **Khai thác hệ sinh thái Hook & MCP đồng nhất:**
   - `setup-agent-code` đã có sẵn bộ khung vượt trội so với mặt bằng chung: `trash-guard`, `check-in-guard`, `workspace-snapshot`, `memorix-gate`, `review-gate` (advisor độc lập chỉ đọc), và bộ MCP (`gitnexus`, `context7`, `memorix`, `process-tool`, `cloakbrowser`, `company-atlassian`).

## 3. Tinh chỉnh an toàn đã áp dụng vào template & máy thật

| Agent | Template đã cập nhật | Key tinh chỉnh | Ghi chú |
| --- | --- | --- | --- |
| `claude-code` | `templates/claude/settings.json` | `attribution` (rỗng), `prefersReducedMotion: true`, `env.BASH_MAX_OUTPUT_LENGTH: "99999"`, `permissions.deny` thu hẹp (`.env`, `.env.local`, `.env.*.local`, `*.pem`, `id_rsa`, `id_ed25519`, `secrets.json`, `secrets/**`) | Giữ nguyên gateway, `bypassPermissions`, hooks, HUD; `unionArrayKeys` bảo toàn rule của user |
| `antigravity-cli` | `templates/antigravity/settings.json` | `verbosity: "low"`, `showTips: false`, `copyOnSelect: true` | Đã kiểm chứng CLI và áp dụng lên máy thật; `preserveDefaultKeys` bảo toàn lựa chọn của user |
| `opencode` | `templates/opencode/opencode.json` | `compaction.auto: true`, `warming: { interval: "4 minutes", duration: "1 hour" }` | Đã cài v2.6.6; `opencode models` / `reload` / `debug config` xác nhận warming được nạp |
| `claude-code`, `omp`, `opencode`, `dsh`, `goose` | Templates tương ứng | Cache warming/TTL: `promptCacheTtl`/`subagentPromptCacheTtl`, `providers.cacheWarming`, `warming`, `cacheRetention`, `GOOSE_CACHE_TTL` | Chi tiết + kiểm chứng: [cache-warming.md](./cache-warming.md) |
| `codex-cli`, `roo-code` | Giữ nguyên template hiện tại | Không có key cache TTL/warming phía người dùng | Xem chi tiết từng file để cân nhắc nâng cấp tùy nhu cầu |

## 4. Kết quả kiểm thử trên máy hiện tại

- **Validate & Unit test repo (`setup-agent-code`):**
  - `npm run validate` → `OK: 8 agents, 6 MCP servers, 4 prerequisites, 8 prompts, 19 options`
  - `npm test` (toàn bộ hiện tại) → `501 tests, 499 pass, 0 fail, 2 skipped` (2 ca opt-in env `SAC_TEST_LAUNCHERS=1`, `SAC_TEST_REAL_CLI=1`).
  - Test có mục tiêu sau bản vá (`tests/merge-safety.test.mjs` + `tests/engine.test.mjs`) → `80 tests, 78 pass, 0 fail, 2 skipped`; test tích hợp idempotent 2 lượt (`--test-name-pattern="unionArrayKeys and preserveDefaultKeys"`) → `1/1 pass` (`1.2s`).

| Agent | Lệnh kiểm thử | Exit code | Kết quả |
| --- | --- | :---: | --- |
| `antigravity-cli` (`agy 1.6.1`) | `agy --settings '{"verbosity":"low","showTips":false,"copyOnSelect":true}' agents` & `agy agents` | `0` | Trả về `advisor-readonly`, không lỗi schema |
| `claude-code` (`2.1.332`) | `claude --version` & parse JSON `~/.claude/settings.json` | `0` | `CLAUDE_JSON_OK`, giữ nguyên gateway/hooks/HUD |
| `omp` (`omp/19.8.12`) | `omp config list --scope=global`; `omp config list --json` | `0` | Đọc config OK; key `extensions` hợp lệ và merge với auto-discovery; `snapcompact.systemPrompt` cũng đã kiểm tra trên 19.8.6 trước đây |
| `codex-cli` (`0.172.0`) | `codex --version` | `0` | Hoạt động bình thường |
| `dsh` (`0.3.0-rc.1`) | `dsh --profile web --dump-config` | `0` | Merge Cordis sạch, không lỗi schema |
| `opencode` (`v2.6.6`) | `opencode models`; `opencode reload`; `opencode debug config` | `0` | Config load OK; warming decode `240000`/`3600000` millis |
| `goose` (`1.64.0`, lịch sử — hiện chưa cài) | `goose --version`; kiểm tra `GOOSE_CACHE_TTL: "1h"` trong config | `0` | Kết quả lịch sử lúc còn cài: nhận key hợp lệ (`5m`/`1h`); chưa chạy smoke test session. Doctor hiện báo thiếu binary/config |
| `roo-code` | — | — | Chưa cài (VS Code extension), bỏ qua |

## 5. Giữ ấm prompt cache cho phiên đang mở

Cấu hình TTL/keep-alive theo từng agent và trạng thái gateway: xem [cache-warming.md](./cache-warming.md).
