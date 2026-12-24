# Tham chiếu Setting/Config nội bộ — Oh My Pi (`omp/19.8.12`)

Danh sách dưới đây được trích từ `omp config list` trên `omp/19.8.12` (bao gồm kiểu dữ liệu và tập giá trị enum chính xác; đối chiếu thêm `omp-extension-roots.ts` cho key `extensions`). Các mục 7–11 tóm tắt theo nhóm; để xem toàn bộ tên key và giá trị mặc định máy đọc được hãy chạy `omp config list --json`.

- **Nơi lưu:** `~/.omp/agent/config.yml` (global), `<cwd>/.omp/config.yml` (project-local), `~/.omp/agent/models.yml` (định nghĩa model/provider).
- **Xem toàn bộ:** `omp config list` (hoặc `--scope=global` / `--scope=project` / `--json`).
- **Đọc / ghi / reset:** `omp config get <key>`, `omp config set <key> <value>`, `omp config reset <key>`.

---

## 1. `[appearance]` — Giao diện, TUI, Status line & Hiển thị

| Key | Kiểu / Giá trị hợp lệ | Ý nghĩa |
| --- | --- | --- |
| `theme.dark` / `theme.light` | `string` (vd: `titanium`, `light`) | Theme tối / sáng. |
| `symbolPreset` | `unicode` / `nerd` / `ascii` | `unicode`: icon Unicode chuẩn; `nerd`: cần Nerd Font đẹp hơn; `ascii`: chỉ ký tự ASCII thuần (tương thích mọi terminal). |
| `colorBlindMode` | `boolean` | Chế độ màu thân thiện người mù màu. |
| `composer.shape` | `string` (vd: `claude`) | Kiểu khung nhập liệu. |
| `composer.tokenRate` | `boolean` | Hiện tốc độ token trên khung nhập. |
| `composer.providerIcon` | `boolean` | Hiện icon provider trên khung nhập. |
| `composer.bar` | `string[]` (vd: `["mode","path","git","pr","collab","stream","cost"]`) | Các mục trên thanh composer. |
| `statusLine.preset` | `default` / `minimal` / `compact` / `full` / `nerd` / `ascii` / `custom` | Chọn bố cục thanh trạng thái từ gọn nhẹ (`minimal`/`compact`) đến đầy đủ (`full`/`nerd`), thuần ASCII (`ascii`), hoặc tự chọn segment (`custom`). |
| `statusLine.separator` | `powerline` / `powerline-thin` / `slash` / `pipe` / `block` / `none` / `ascii` | Ký tự ngăn cách giữa các segment: `powerline`/`powerline-thin` (tam giác/nét mảnh, cần Nerd Font), `slash` (`/`), `pipe` (`\|`), `block` (khối liền), `none` (không vạch), `ascii` (ký tự ASCII thuần). |
| `statusLine.contextLine` | `off` / `percentage` / `annotated` / `embedded` | `off`: ẩn; `percentage`: chỉ hiện `%`; `annotated`: hiện kèm chú thích; `embedded`: nhúng thanh context gọn ngay trong status line. |
| `statusLine.sessionAccent` | `boolean` | Dùng màu nhấn theo phiên. |
| `statusLine.transparent` | `boolean` | Nền trong suốt cho status line. |
| `statusLine.compactThinkingLevel` | `boolean` | Rút gọn nhãn thinking level. |
| `statusLine.showHookStatus` | `boolean` | Hiện trạng thái hook. |
| `statusLine.leftSegments` / `statusLine.rightSegments` / `statusLine.segmentOptions` | `array` / `record` | Các segment trái/phải (`vim`, `model`, `mode`, `hostname`, `path`, `git`, `context_pct`, `cache_hit`, `cost`, `usage`, `subagents`) và tùy chọn chi tiết *(lưu trong `[internal]`)*. |
| `terminal.showImages` | `boolean` | Hiển thị ảnh inline trong terminal. |
| `terminal.showProgress` | `boolean` | Hiện progress bar giao thức terminal. |
| `terminal.programStatus` | `boolean` | Gửi trạng thái chương trình ra terminal. |
| `images.evictionStep` | `number` (`25`) | Bước dọn ảnh cũ khỏi bộ nhớ hiển thị. |
| `images.noAutoResize` | `boolean` | Tắt tự động resize ảnh trước khi gửi. |
| `images.blockImages` | `boolean` | Chặn ảnh inline. |
| `tui.screen` | `inline` / `fullscreen` | `inline`: in nối tiếp trong scrollback terminal; `fullscreen`: chiếm toàn màn hình bằng alternate screen buffer. |
| `tui.resizeScrollback` | `append` / `rebuild` / `preserve` | Khi đổi cỡ cửa sổ terminal: `append` nối tiếp, `rebuild` vẽ lại sạch (mượt nhất), `preserve` cố giữ nguyên lịch sử. |
| `tui.copyOnSelect` | `boolean` | Tự copy khi bôi đen. |
| `tui.wheelLines` | `number` (`0` = mặc định) | Số dòng cuộn mỗi nấc chuột. |
| `tui.fullscreenMouse` / `tui.mouse` | `boolean` | Bật/tắt hỗ trợ chuột. |
| `tui.exitTranscript` | `boolean` | Giữ transcript sau khi thoát. |
| `tui.scrollbar` | `boolean` | Hiện thanh cuộn. |
| `tui.textSizing` | `boolean` | Giao thức thay đổi cỡ chữ terminal. |
| `tui.colorfulMarkdown` | `boolean` | Tô màu Markdown. |
| `tui.renderMermaid` / `tui.renderSvg` / `tui.renderEmbeds` | `boolean` | Render sơ đồ Mermaid, SVG, embeds. |
| `tui.codeFrame` | `boolean` | Đóng khung code block. |
| `tui.autoGraph` | `auto` / `smart` / `always` / `off` | Tự vẽ đồ thị trực quan: `auto` khi phát hiện dữ liệu phù hợp, `smart` chọn lọc kỹ hơn, `always` luôn vẽ, `off` tắt. |
| `tui.reactions` | `boolean` | Hiển thị reaction/icon phản hồi. |
| `tui.codexResetFireworks` | `boolean` | Hiệu ứng khi reset quota Codex. |
| `tui.titleState` / `tui.titlePrefix` / `tui.titleSpinner` | `boolean` / `string` / `braille\|centered\|pulse\|dots\|line` | Bật trạng thái trên tiêu đề, chuỗi tiền tố cố định, và kiểu hoạt ảnh spinner (`braille`, `centered`, `pulse`, `dots`, `line`). |
| `tui.spinnerInterval` | `number` | Chu kỳ xoay spinner (ms). |
| `tui.maxFps` | `number` (`30`) | Giới hạn tốc độ khung hình render TUI (chống lag). |
| `tui.showLinkUrl` / `tui.hyperlinks` | `boolean` / `off\|auto\|always` | Hiện URL gốc cạnh nhãn link; `hyperlinks`: `off` tắt OSC-8, `auto` tự nhận terminal hỗ trợ, `always` luôn phát mã hyperlink. |
| `tui.tight` | `boolean` | Giao diện nén gọn ít khoảng trắng. |
| `tui.motion` | `full` / `reduced` / `none` | `full`: đủ hiệu ứng; `reduced`: giảm chuyển động; `none`: tắt hoàn toàn (chống lag/nháy). |
| `tui.imeSafeCursor` / `showHardwareCursor` | `boolean` | Tương thích bộ gõ IME & con trỏ phần cứng (`showHardwareCursor` không có prefix `tui.`). |
| `display.shimmer` | `classic` / `kitt` / `disabled` | Hiệu ứng ánh sáng chạy khi đang xử lý: kiểu cổ điển / kiểu quét qua lại (`kitt`) / tắt. |
| `display.pinnedAgents` | `off` / `collapsed` / `full` | Cách hiển thị thanh ghim subagent đang chạy: ẩn / thu gọn 1 dòng / bung đầy đủ. |
| `display.subagentLivePreview` | `boolean` | Xem trước hoạt động subagent trực tiếp. |
| `display.smoothStreaming` | `boolean` | Làm mượt chữ đang stream. |
| `display.toolActivity` | `detailed` / `concise` / `hidden` | `detailed`: hiện chi tiết lệnh & kết quả; `concise`: tóm tắt 1 dòng; `hidden`: ẩn hẳn log gọi tool. |
| `display.usage.enabled` / `display.usage.items` | `boolean` / `string[]` | Hiện thống kê (`turn.time`, `turn.tokens`, `turn.cost`). |
| `display.stepSummaries` / `display.cacheMissMarker` | `boolean` | Tóm tắt từng bước / đánh dấu cache miss. |
| `display.requestStatusDelaySeconds` | `number` (`60`) | Số giây chờ trước khi hiện trạng thái request chậm. |
| `display.shellVisualization` | `boolean` | Trực quan hóa lệnh shell. |
| `display.advisorCollapsedLines` | `number` (`0`) | Số dòng mặc định hiển thị khi thu gọn ghi chú advisor. |
| `display.collapseCompacted` | `boolean` | Thu gọn các đoạn đã nén (compacted). |
| `task.showResolvedModelBadge` | `boolean` | Hiện nhãn model thực tế của subagent. |
| `title.icons` | `nf+emoji` / `emoji` / `boring` | Icon trên tiêu đề cửa sổ: Nerd Font + Emoji / chỉ Emoji / không dùng icon. |

## 2. `[context]` — Ngữ cảnh, Compaction & Snapcompact

| Key | Kiểu / Giá trị hợp lệ | Ý nghĩa |
| --- | --- | --- |
| `workspace.additionalDirectories` | `string[]` | Thư mục workspace bổ sung. |
| `contextFiles.extra` | `string[]` | File ngữ cảnh nạp thêm. |
| `context.applyToolChangesImmediately` | `boolean` | Áp dụng thay đổi từ tool vào context ngay lập tức. |
| `contextPromotion.enabled` | `boolean` | Tự nâng cấp ngữ cảnh. |
| `extendedContext` | `boolean` | Bật cửa sổ ngữ cảnh mở rộng (nếu model hỗ trợ). |
| `compaction.enabled` | `boolean` (`true`) | Bật/tắt tự động nén ngữ cảnh. |
| `compaction.experimentalContextManagement` | `boolean` | Chế độ quản lý context thử nghiệm. |
| `compaction.midTurnEnabled` | `boolean` | Cho phép nén ngay giữa lượt dài. |
| `compaction.methodOrder` | `["remote","snapcompact","handoff","spotlight","shake","smolscan","soft"]` | Thứ tự ưu tiên thử thuật toán nén: `remote` (nén qua server/provider), `snapcompact` (nén trực quan dạng ảnh/raster), `handoff` (tóm tắt bàn giao phiên mới), `spotlight` (giữ điểm nhấn tới ngưỡng token), `shake` (rũ bỏ chi tiết thừa), `smolscan` (quét nén bằng model nhỏ), `soft` (lược nhẹ giữ cấu trúc). |
| `compaction.thresholdPercent` / `compaction.thresholdTokens` | `number` (`-1` = auto) | Ngưỡng `%` hoặc token để bắt đầu nén. |
| `compaction.handoffSaveToDisk` / `compaction.handoffTimeoutSeconds` | `boolean` / `number` | Lưu bản handoff xuống đĩa và timeout (giây). |
| `compaction.remoteStreamingV2Enabled` / `compaction.asyncEnabled` | `boolean` | Bật streaming V2 và nén bất đồng bộ. |
| `compaction.idleEnabled` / `compaction.idleMethodOrder` / `compaction.idleThresholdTokens` / `compaction.idleTimeoutSeconds` | `boolean` / `array` / `number` (`200000`) / `number` (`300`) | Nén nền khi phiên rảnh: `idleEnabled` bật/tắt; `idleMethodOrder` thứ tự thuật toán nén nền; `idleThresholdTokens` ngưỡng token tối thiểu mới nén; `idleTimeoutSeconds` số giây chờ không hoạt động trước khi nén. |
| `compaction.supersedeReads` / `compaction.dropUseless` | `boolean` | Bỏ bản đọc file cũ đã bị đọc lại và bỏ dữ liệu vô ích. |
| `compaction.spotlightTargetTokens` | `number` (`64000`) | Mục tiêu token của Spotlight compaction. |
| `snapcompact.systemPrompt` | `none` / `agents-md` / `all` | `none`: không đưa system prompt vào snapcompact; `agents-md`: chỉ nén phần `AGENTS.md`; `all`: nén toàn bộ system prompt *(lưu ý: `agents-md,rules-md` không hợp lệ ở `19.8.6`)*. |
| `snapcompact.toolResults` | `boolean` | Có nén kết quả tool bằng snapcompact không. |
| `snapcompact.shape` | `auto` / `<WxH>-*` / `doc-*` / `cjk16-bw` | Bố cục lưới raster ảnh cho snapcompact: `auto` tự chọn theo model; các biến thể kích thước (`8x8r`, `6x6u`, `8on16`...) tối ưu mật độ chữ/độ nét (hậu tố `-bw` đen trắng, `-sent` theo câu, `-dim` tối mờ), `cjk16-bw` cho chữ CJK, `doc-*` cho tài liệu dài. |
| `tools.textToolCalls` | `boolean` | Cho phép parse tool call dạng text khi model không trả structured tool call. |
| `tools.format` | `auto` / `native` / `glm` / `hermes` / `kimi` / `xml` / `anthropic` / `deepseek` / `harmony` / `qwen3` / `gemini` / `gemma` / `minimax` | Định dạng cú pháp gọi tool: `auto` tự nhận diện theo model; `native` dùng JSON tool API gốc; các giá trị còn lại ép parser theo chuẩn từng họ model. |
| `branchSummary.enabled` | `boolean` | Tóm tắt khi rẽ nhánh hội thoại. |
| `ttsr.enabled` | `boolean` | Bật/tắt hệ thống Time-Traveling Stream Rules (TTSR). |
| `ttsr.judge` | `auto` / `on` / `off` | Đánh giá vi phạm TTSR: `auto` chỉ dùng LLM judge khi cần, `on` luôn dùng, `off` chỉ dựa vào regex/rule cứng. |
| `ttsr.contextMode` | `discard\|keep` | Hủy hay giữ phần ngữ cảnh đã tạo trước khi ngắt. |
| `ttsr.interruptMode` | `never` / `prose-only` / `tool-only` / `always` | Thời điểm TTSR được ngắt stream: không bao giờ / chỉ khi viết text / chỉ khi gọi tool / luôn luôn. |
| `ttsr.repeatMode` | `once\|after-gap` | Chỉ nhắc 1 lần hay lặp lại sau khoảng cách `repeatGap`. |
| `ttsr.repeatGap` | `number` (`10`) | Số lượt tối thiểu trước khi nhắc lại TTSR. |
| `ttsr.builtinRules` | `boolean` | Bật bộ quy tắc TTSR có sẵn. |
| `ttsr.disabledRules` | `string[]` | Danh sách ID quy tắc TTSR bị tắt. |

## 3. `[files]` — Đọc, Sửa file & LSP

| Key | Kiểu / Giá trị hợp lệ | Ý nghĩa |
| --- | --- | --- |
| `edit.mode` | `apply_patch` / `hashline` / `patch` / `replace` / `sloppy` / `magic` / `none` | Chiến lược sửa file: `apply_patch`/`patch` (unified diff), `hashline` (neo theo hash dòng), `replace` (thay chuỗi chính xác), `sloppy` (khớp mờ linh hoạt, mặc định), `magic` (dùng model phụ `edit.magic.model` hợp nhất code), `none` (tắt sửa file). |
| `edit.magic.model` | `string` | Model dùng cho chế độ `magic` edit. |
| `edit.fuzzyMatch` / `edit.fuzzyThreshold` | `boolean` / `number` (`0.95`) | Khớp mờ khi anchor hơi lệch. |
| `edit.streamingAbort` | `boolean` | Hủy stream sớm khi phát hiện lỗi định dạng edit. |
| `edit.recoverInlineEdits` | `boolean` | Tự khôi phục các khối edit inline bị cắt hoặc lệch format. |
| `edit.blockAutoGenerated` | `boolean` | Chặn agent vô tình sửa các file sinh tự động (generated). |
| `edit.enforceSeenLines` | `boolean` | Bắt buộc agent phải đọc dòng file trước khi được sửa. |
| `edit.blackbox.enabled` / `edit.autoRepair.enabled` | `boolean` | Ghi log lỗi edit / tự sửa patch lỗi. |
| `readLineNumbers` | `boolean` | Hiện số dòng khi đọc file bằng tool `read`. |
| `read.defaultLimit` | `number` (`300` dòng) | Số dòng đọc mặc định mỗi lần gọi `read` nếu không chỉ định range. |
| `read.renderMarkdown` / `read.toolResultPreview` | `boolean` | Định dạng Markdown hoặc hiện preview ngắn khi đọc. |
| `read.summarize.enabled` / `prose` / `minBodyLines` (`4`) / `minCommentLines` (`6`) / `minTotalLines` (`100`) / `unfoldUntil` (`50`) / `unfoldLimit` (`100`) | `boolean` / `number` | Tự gập thân hàm/comment dài khi đọc file: `enabled` bật/tắt; `prose` gập cả văn xuôi; `minBodyLines`/`minCommentLines`/`minTotalLines` ngưỡng dòng bắt đầu gập; `unfoldUntil`/`unfoldLimit` giới hạn tự bung lại vùng đang đọc. |
| `lsp.enabled` / `lazy` / `shared` / `projectConfig` / `localBinaries` / `workspaceDiagnostics` / `formatOnWrite` / `diagnosticsOnWrite` / `diagnosticsOnEdit` / `diagnosticsDeduplicate` / `requestTimeout` (`10`s) | `boolean` / `number` | LSP tích hợp: `lazy` khởi động khi cần; `shared` dùng chung giữa phiên; `projectConfig`/`localBinaries` đọc config & binary trong repo; `workspaceDiagnostics`/`OnWrite`/`OnEdit` lấy lỗi ở cấp workspace hay sau khi ghi/sửa; `formatOnWrite` tự format khi ghi; `diagnosticsDeduplicate` gộp lỗi trùng. |

## 4. `[interaction]` — Tương tác, Phím tắt, Quyền & Chia sẻ

| Key | Kiểu / Giá trị hợp lệ | Ý nghĩa |
| --- | --- | --- |
| `autoResume` | `boolean` | Tự khôi phục phiên gần nhất. |
| `git.enabled` / `git.childRepoDiscovery` | `boolean` | Tích hợp Git & dò repo con. |
| `steeringMode` / `followUpMode` | `all` / `one-at-a-time` | `all`: gửi gộp toàn bộ tin nhắn đang xếp hàng; `one-at-a-time`: xử lý lần lượt từng tin một. |
| `interruptMode` | `immediate` / `wait` | `immediate`: ngắt agent ngay lập tức; `wait`: chờ bước hiện tại hoàn tất rồi mới ngắt. |
| `btw.inject` / `steeringTarget` | `boolean` / `steer` / `aside` | `btw.inject`: có chèn tin `/btw` trực tiếp vào phiên chính không; `steeringTarget`: `steer` đưa vào luồng điều hướng chính, `aside` xử lý tách riêng như ghi chú phụ *(không có prefix `btw.`)*. |
| `tui.vimMode` | `boolean` | Bật/tắt chế độ gõ Vim. |
| `tui.vimModeDisplay` | `text` / `icon` / `none` | Hiển thị nhãn mode Vim dạng chữ (`NORMAL`/`INSERT`), icon, hoặc ẩn. |
| `tui.vimShowCommand` | `boolean` | Hiển thị phím lệnh Vim đang gõ dở. |
| `tui.vimYankToClipboard` | `boolean` | Copy nội dung `yank` ra clipboard hệ thống. |
| `tui.vimStartMode` | `insert` / `normal` | Chế độ mặc định khi mở ô nhập (gõ ngay hay điều hướng trước). |
| `loop.mode` / `loop.conditionTimeoutMs` | `prompt` / `compact` / `reset` & `number` (`30000` ms) | Giữa các vòng lặp: `prompt` giữ nguyên nối tiếp; `compact` nén lịch sử trước vòng mới; `reset` làm mới ngữ cảnh. `conditionTimeoutMs`: timeout kiểm tra điều kiện dừng vòng lặp. |
| `doubleEscapeAction` | `rewind` / `tree` / `none` | Khi bấm `Esc` 2 lần: `rewind` quay lại bước trước; `tree` mở cây hội thoại; `none` không làm gì. |
| `input.bareExitOnEmptySession` | `boolean` | Cho phép thoát nhanh khi phiên còn rỗng. |
| `input.confirmExit` / `input.confirmClear` | `off` / `double` / `confirm` | `off`: thực hiện ngay; `double`: bấm phím 2 lần; `confirm`: hiện hộp hỏi xác nhận. |
| `input.confirmInterrupt` | `boolean` | Hỏi xác nhận trước khi ngắt tác vụ đang chạy. |
| `input.bareSlashCommands` | `boolean` | Cho phép chạy slash command không cần tham số/dấu cách. |
| `input.continueShortcuts` | `string[]` (`[".","c"]`) | Các phím tắt tiếp tục nhanh phiên. |
| `treeFilterMode` | `branches` / `default` / `no-tools` / `user-only` / `labeled-only` / `all` | Lọc nút khi mở cây hội thoại: chỉ nhánh rẽ / mặc định / ẩn bước tool / chỉ tin nhắn user / chỉ nút gắn nhãn / tất cả. |
| `autocompleteMaxVisible` | `number` (`10`) | Số mục gợi ý autocomplete. |
| `spelling.typoDetection` | `boolean` | Phát hiện lỗi chính tả trong câu lệnh nhập. |
| `spelling.autocomplete` | `off` / `auto` / `ngram` / `smollm` / `apple` | Engine gợi ý từ: tắt / tự chọn / thống kê n-gram / model nhỏ local / dictionary macOS Apple. |
| `spelling.autocorrect` | `boolean` | Tự động sửa lỗi chính tả. |
| `emojiAutocomplete` | `boolean` | Gợi ý emoji khi gõ `:name:`. |
| `composer.predictions` | `boolean` | Bật gợi ý câu nhập tiếp theo. |
| `composer.predictionAlternatives` | `boolean` | Hiển thị nhiều gợi ý thay thế. |
| `composer.predictionTimeoutMs` | `number` (`15000` ms) | Thời gian chờ tối đa khi tạo gợi ý. |
| `composer.recallClearedDrafts` | `boolean` | Lưu nháp vừa xóa để có thể gọi lại. |
| `paste.largeMenuThreshold` / `paste.autoFileThreshold` | `number` (`100` / `2000`) | Ngưỡng hiện menu hoặc lưu file khi dán nội dung lớn. |
| `startup.quiet` | `boolean` | Ẩn bớt log khi khởi động. |
| `startup.modelScopeNotice` | `boolean` | Hiện thông báo phạm vi model. |
| `startup.showSplash` | `boolean` | Hiện màn hình chào splash. |
| `startup.setupWizard` | `boolean` | Mở trình hướng dẫn cài đặt lần đầu. |
| `startup.checkUpdate` | `boolean` | Tự kiểm tra bản mới lúc khởi động. |
| `startup.changelogMode` | `summary` / `expanded` / `hidden` | Hiện changelog sau cập nhật dạng tóm tắt / chi tiết đầy đủ / ẩn. |
| `update.channel` / `update.auto` / `marketplace.autoUpdate` | `stable\|canary` / `boolean` / `off\|notify\|auto` | Kênh ổn định hay thử nghiệm sớm (`canary`); tự cập nhật CLI; `marketplace.autoUpdate`: tắt / chỉ báo / tự cập nhật plugin/skill. |
| `magicKeywords.enabled` / `ultrathink` / `chillax` / `orchestrate` / `workflow` / `jevify` | `boolean` | Từ khóa kích hoạt nhanh trong prompt: `ultrathink` (tăng thinking tối đa), `chillax` (giảm độ phức tạp/nhẹ nhàng), `orchestrate` (điều phối đa subagent), `workflow` (theo quy trình nhiều bước), `jevify` (tối ưu/chuẩn hóa phản hồi kiểu Jev). |
| `completion.notify` / `error.notify` / `ask.notify` / `pty.notify` | `on` / `off` | Bật/tắt thông báo âm thanh/hệ thống khi xong việc, gặp lỗi, cần hỏi, hoặc xong PTY. |
| `ask.timeout` | `number` (`0` = không giới hạn) | Thời gian chờ tối đa (giây) để bạn trả lời prompt `ask` trước khi hết hạn. |
| `recap.enabled` / `recap.idleSeconds` | `boolean` / `number` (`240`) | Tóm tắt nhanh khi quay lại sau thời gian rảnh. |
| `session.worktreeScope` | `directory` / `repo` | Gắn phiên theo đúng thư mục con (`directory`) hay toàn bộ gốc Git repo (`repo`). |
| `power.sleepPrevention` | `off` / `idle` / `display` / `system` | Chống ngủ máy khi chạy: tắt / chặn idle / giữ sáng màn hình / giữ hệ thống thức hoàn toàn. |
| `features.unexpectedStopDetection` | `none` / `mechanical` / `smart` | `none`: tắt; `mechanical`: kiểm tra luật cứng khi agent dừng giữa chừng; `smart`: dùng LLM phân tích nguyên nhân dừng bất thường. |
| `tools.approvalMode` | `always-ask` / `always-ask-cached` / `write` / `yolo` | `always-ask`: luôn hỏi trước mọi tool; `always-ask-cached`: nhớ quyết định duyệt cũ; `write`: chỉ hỏi khi ghi/sửa/shell; `yolo`: tự duyệt hết không hỏi. |
| `tools.approvalKeys` | `default` / `strict` | `default`: phím duyệt nhanh thông thường; `strict`: yêu cầu xác nhận chặt hơn tránh bấm nhầm. |
| `tools.approval` / `tools.restrictedFolders` | `record` / `string[]` | Quy tắc duyệt chi tiết & thư mục hạn chế. |
| `toolInterceptor.enabled` | `boolean` | Bật/tắt bộ chặn nhắc dùng tool chuyên dụng thay vì shell/eval. |
| `skills.registryUrl` | `string` | URL kho skill. |
| `stt.enabled` / `stt.submitTrigger` | `boolean` / `never\|release\|release-complete\|say-submit` | Chuyển giọng nói thành văn bản; gửi prompt: không tự gửi / khi thả phím / khi thả và hoàn tất nhận diện / khi nói lệnh gửi. |
| `collab.relayUrl` / `collab.webUrl` / `collab.displayName` | `string` | Endpoint relay, web URL và tên hiển thị khi cộng tác trực tiếp. |
| `collab.autoStart` | `off\|view\|control` | Tự khởi động phiên cộng tác (tắt / chỉ xem / điều khiển). |
| `share.serverUrl` | `string` | URL server chia sẻ phiên. |
| `share.store` | `blob` / `gist` | Lưu bản chia sẻ lên kho blob của server (`blob`) hay GitHub Gist (`gist`). |
| `share.redactSecrets` | `boolean` (`true`) | Tự động ẩn secret khi chia sẻ phiên. |
| `stream.serverUrl` / `stream.redactPatterns` | `string` / `string[]` | Endpoint stream trực tiếp và pattern regex ẩn dữ liệu nhạy cảm. |

## 5. `[memory]` — Bộ nhớ dài hạn

| Key | Kiểu / Giá trị hợp lệ | Ý nghĩa |
| --- | --- | --- |
| `memory.backend` | `off` / `local` / `hindsight` / `mnemopi` / `sharpshooter` | `off`: tắt bộ nhớ; `local`: tóm tắt markdown cục bộ; `hindsight`: server vector semantic; `mnemopi`: engine nhớ tích hợp cục bộ; `sharpshooter`: engine ghi nhớ gọn nhanh. |
| `sharpshooter.model` | `string` | Model riêng cho Sharpshooter backend. |
| `autolearn.enabled` / `autolearn.autoContinue` | `boolean` | Tự rút kinh nghiệm sau các lượt làm việc. |
| `mnemopi.*` | `scoping` (`global\|per-project\|per-project-tagged`), `embeddingVariant` (`en\|multilingual`), `recallRelevance` (`auto\|on\|off`), `llmMode` (`none\|smol\|remote`), `autoRecall`/`autoRetain`, `dbPath`, `bank` | Engine nhớ cục bộ: `scoping` (phạm vi nhớ toàn cục/theo repo/gắn tag); `embeddingVariant` (tiếng Anh hay đa ngữ); `recallRelevance` (lọc độ liên quan khi nạp); `llmMode` (không dùng LLM / model nhỏ / endpoint xa). |
| `hindsight.*` | `apiUrl`, `apiToken`, `bankId`, `scoping`, `globalScope`, `autoRecall`, `autoRetain`, `retainMode` (`full-session\|last-turn`), `mentalModelsEnabled`, `mentalModelAutoSeed` | Kết nối Hindsight server: `retainMode` lưu toàn bộ phiên (`full-session`) hay chỉ lượt cuối (`last-turn`); `mentalModelsEnabled`/`AutoSeed` bật/tự khởi tạo mô hình trí nhớ dự án. |

## 6. `[model]` — Vai trò model, Thinking, Retry & Advisor

| Key | Kiểu / Giá trị hợp lệ | Ý nghĩa |
| --- | --- | --- |
| `modelRoleStorage` | `global` / `project` | Lưu bảng `modelRoles` ở config máy (`global`) hay riêng từng repo (`project`). |
| `defaultThinkingLevel` | `minimal` / `low` / `medium` / `high` / `xhigh` / `max` / `persistent` / `auto` | Mức ngân sách thinking mặc định (`minimal` nhanh nhất → `max` sâu nhất; `persistent` nhớ mức lần trước; `auto` tự chọn theo độ khó tác vụ). |
| `hideThinkingBlock` / `expandThinkingBlocks` / `proseOnlyThinking` / `omitThinking` / `thinkingProgressUpdates` / `externalThinking` | `boolean` | `hideThinkingBlock` ẩn khung suy nghĩ trên UI; `expandThinkingBlocks` tự bung sẵn; `proseOnlyThinking` chỉ giữ văn bản suy luận bỏ rác; `omitThinking` bỏ hẳn khỏi lịch sử gửi API; `thinkingProgressUpdates` hiện cập nhật tiến độ khi đang nghĩ; `externalThinking` dùng suy luận ngoài. |
| `prewalk.enabled` | `boolean` (`false`) | Bật chế độ chạy nháp bước đầu bằng model nhỏ trước khi giao model lớn. |
| `prewalk.from` / `prewalk.into` / `prewalk.autoTarget` | `string` (`@role`: `@default`, `@smol`, `@smol`) | `from`: vai trò nguồn; `into`: model chạy nháp khi bật tay; `autoTarget`: model đích khi `prewalk.auto` tự kích hoạt. |
| `prewalk.auto` / `prewalk.escalateTimeoutMs` | `off\|suggest\|on\|escalate` / `number` (`1000` ms) | `off`: tắt tự động; `suggest`: chỉ gợi ý; `on`: luôn bật; `escalate`: tự leo thang về model gốc nếu vượt `escalateTimeoutMs`. |
| `model.loopGuard.enabled` / `model.loopGuard.checkAssistantContent` / `model.loopGuard.toolCallReminder` | `boolean` | Bật/tắt guard chống lặp nội dung trả lời và nhắc gọi tool khi bị kẹt. |
| `model.toolCallLoopGuard.enabled` | `boolean` | Bật/tắt guard chống lặp lời gọi tool giống nhau. |
| `model.toolCallLoopGuard.threshold` | `number` (`5`) | Số lần gọi tool lặp tối đa trước khi chặn/cảnh báo. |
| `model.toolCallLoopGuard.exemptTools` | `string[]` (`["wait","vibe_wait"]`) | Danh sách tool được miễn kiểm tra lặp. |
| `inlineToolDescriptors` | `auto` / `on` / `off` | Nhúng mô tả tool trực tiếp vào prompt: tự động / luôn nhúng / tắt. |
| `includeModelInPrompt` / `includeWorkspaceTree` / `skillful` | `boolean` | Đưa tên model, cây thư mục, khả năng skill vào prompt. |
| `personality` | `default` / `friendly` / `pragmatic` / `none` | Giọng điệu trả lời: mặc định / thân thiện / thực dụng súc tích / trung tính không định hướng. |
| `temperature` / `topP` / `topK` / `minP` / `presencePenalty` / `repetitionPenalty` | `number` (`-1` = mặc định) | Tham số lấy mẫu: `temperature` (độ sáng tạo/ngẫu nhiên), `topP`/`topK`/`minP` (cắt ngưỡng xác suất token), `presencePenalty`/`repetitionPenalty` (phạt lặp ý/lặp từ). |
| `textVerbosity` | `low` / `medium` / `high` | Mức độ dài/chi tiết của câu trả lời văn bản (ngắn gọn / cân bằng / đầy đủ). |
| `tier.openai` / `tier.anthropic` / `tier.google` / `tier.devin` | `none\|auto\|default\|flex\|scale\|priority\|ultrafast` *(tùy provider)* | Hạng dịch vụ API: `none` không gửi tham số tier; `auto` để provider tự chọn; `default` tier chuẩn; `flex` linh hoạt/rẻ hơn; `scale` tải lớn; `priority`/`ultrafast` ưu tiên độ trễ thấp nhất. |
| `tier.subagent` / `tier.advisor` | `inherit\|none\|auto\|default\|flex\|scale\|priority\|ultrafast` | Hạng dịch vụ riêng cho subagent và advisor (`inherit`: kế thừa từ phiên chính; các giá trị còn lại giống hàng trên). |
| `retry.maxRetries` / `retry.maxDelayMs` | `number` (`10` / `300000` ms) | Số lần thử lại tối đa và độ trễ chờ tối đa giữa các lần thử (ms). |
| `retry.fallbackOn` | `any` / `usage-limit` / `except-usage-limit` | Điều kiện chuyển model dự phòng: `any` (mọi lỗi), `usage-limit` (chỉ khi chạm giới hạn quota), `except-usage-limit` (mọi lỗi trừ hết quota). |
| `retry.usageReservePct` / `retry.usageReservePolicy` / `retry.fallbackRevertPolicy` | `number` (`10`%) / `confirm\|auto\|fail-closed` / `cooldown-expiry\|never` | Khi quota dưới `usageReservePct`%: `confirm` hỏi trước, `auto` tự chuyển model dự phòng, `fail-closed` chặn request. `fallbackRevertPolicy`: quay lại model chính khi hết cooldown (`cooldown-expiry`) hay giữ nguyên (`never`). |
| `advisor.enabled` / `advisor.reviewMode` / `advisor.reviewInterval` | `boolean` (`true`) / `turn\|agent-end` / `number` (`1`) | Bật advisor nội bộ; `reviewMode`: review sau mỗi `turn` hay lúc kết thúc (`agent-end`) theo chu kỳ `reviewInterval` lượt. |
| `advisor.syncBacklog` | `off` / `1` / `3` / `5` / `strict` | Đồng bộ ghi chú tồn đọng từ advisor: `off` tắt chờ, `1`/`3`/`5` chặn khi tồn đủ số ghi chú, `strict` bắt đồng bộ ngay mọi ghi chú. |
| `advisor.continueSeverity` | `nit` / `concern` / `blocker` | Mức độ nghiêm trọng tối thiểu buộc agent tự sửa tiếp (`nit` góp ý nhỏ / `concern` vấn đề đáng lưu ý / `blocker` lỗi chặn). |
| `advisor.immuneTurns` / `advisor.maxNotesPerUpdate` / `advisor.evictStaleResults` | `number` (`3`) / `number` (`4`) / `boolean` (`true`) | `immuneTurns`: số lượt miễn nhắc lại; `maxNotesPerUpdate`: trần ghi chú mỗi đợt; `evictStaleResults`: tự loại bỏ nhận xét cũ lỗi thời. |
| `images.describeForTextModels` | `boolean` (`true`) | Tự tạo mô tả văn bản cho ảnh khi gửi tới model chỉ hỗ trợ text. |
| `images.urls.enabled` / `images.urls.backends` / `images.urls.ttlHours` | `boolean` (`false`) / `string[]` / `number` (`72` giờ) | Host URL ảnh tạm khi model cần truy cập qua link: `provider-files` (tải lên Files API của provider), `tailscale` (phục vụ nội bộ qua Tailscale), `cloudflared` (mở tunnel Cloudflare tạm), `litterbox` (upload host tạm công khai); `ttlHours`: thời hạn sống của URL tạm. |

## 7. `[providers]` — Kết nối, Cache, Live Voice & Web

| Key | Kiểu / Giá trị hợp lệ | Ý nghĩa |
| --- | --- | --- |
| `providers.cacheRetention` | `auto` / `short` / `long` / `none` | `auto`: theo provider; `short`: cache ngắn hạn; `long`: giữ cache lâu hơn (tốt cho phiên dài); `none`: tắt caching. |
| `providers.cacheWarming` | `off` / `streaming` / `idle` | `off`: tắt giữ ấm; `streaming`: giữ ấm khi đang stream; `idle`: gửi ping/nén khi phiên rảnh để không hết hạn cache. |
| `providers.cacheWarmingStrategy` | `auto` / `keepalive` / `compact` | `auto`: tự chọn chiến lược phù hợp; `keepalive`: ping nhẹ giữ cache nóng; `compact`: nén bớt context để tiết kiệm chi phí giữ cache. |
| `providers.cacheWarmingCompactPercent` / `providers.cacheWarmingCompactTokens` | `number` (`60`% / `150000` token) | Ngưỡng `%` hoặc token để nén khi giữ ấm cache. |
| `providers.anthropic.cacheKeepalive` | `boolean` (`true`) | Giữ ấm cache 1h của phiên Claude subscription khi đang active: renew mỗi 30 giây qua beta `cache-keepalive-2026-09-03` (khi account hỗ trợ); cache hết hạn ~5 phút sau lần renew cuối thay vì 1h sau request cuối. |
| `providers.streamFirstEventTimeoutSeconds` / `providers.streamIdleTimeoutSeconds` | `number` (`-1` = mặc định) | Timeout nhận sự kiện đầu tiên và giữa các chunk stream (giây). |
| `providers.fetch` | `auto` / `local` / `parallel` / `firecrawl` / `jina` | `auto`: tự chọn backend khả dụng; `local`: tải HTTP trực tiếp; `parallel`: gọi song song nhiều nguồn/fallback; `firecrawl`/`jina`: dịch vụ bóc tách Markdown sạch. |
| `providers.webSearchTimeoutSeconds` | `number` (`60` s) | Timeout tìm kiếm web. |
| `providers.openrouterVariant` | `default` / `nitro` / `floor` / `online` / `exacto` | `nitro`: ưu tiên tốc độ nhanh nhất; `floor`: rẻ nhất; `online`: gắn web search; `exacto`: ưu tiên độ chính xác tool call. |
| `usage.refreshInterval` | `30s` / `1m` / `5m` / `off` | Chu kỳ làm mới số liệu quota/usage (`off`: không tự làm mới). |
| `codexResets.autoRedeem5h` / `codexResets.autoRedeemWeekly` / `claudeResets.autoRedeem5h` / `claudeResets.autoRedeemWeekly` / `claudeResets.autoRedeemFable` | `unset` / `yes` / `no` | `unset`: hỏi trước khi đổi credit reset quota; `yes`: tự đổi khi chạm giới hạn; `no`: không bao giờ tự đổi. |
| `secrets.enabled` | `auto` / `on` / `off` | `auto`: tự bật khi có kho secret/keyring khả dụng; `on`: luôn bật quản lý & che secrets; `off`: tắt hoàn toàn. |

*(Các khóa phụ khác của `[providers]`: `auth.unpausedProviders`, `providers.maxInFlightRequests`, `providers.anthropic.dumpRefusals`, `providers.ollama-cloud.maxConcurrency`, `providers.openaiExternalWebAccess`, `providers.fireworksTier`, `providers.tinyModelDevice`, `providers.tinyModelDtype`, `providers.kimiApiFormat`, `providers.openaiWebsockets`, `providers.openaiResponsesWebsockets`, `providers.deltaTunnel`, `providers.openaiLiveSteering`, `providers.geminiStreamToolArguments`, `providers.muse-code.storeResponses`, `providers.openai-codex.daybreak`, `providers.webSearchProviderChoice`, `providers.webKeyless`, `live.*`, `tts.*`, `speech.*`, `codexResets.{minBlockedMinutes,keepCredits,salvageHorizonHours,expirySalvage}`, `claudeResets.{minBlockedMinutes,keepCredits,salvageHorizonHours}`, `telemetry.otlpExportEnabled`, `exa.*`, `searxng.endpoint`.)*

## 8. `[shell]` — Shell, Eval & Python

| Key | Kiểu / Giá trị hợp lệ | Ý nghĩa |
| --- | --- | --- |
| `bash.enabled` | `boolean` (`true`) | Bật/tắt tool chạy lệnh shell. |
| `bash.allowCompoundCommands` | `boolean` (`false`) | Cho phép lệnh ghép nhiều bước. |
| `bash.gitGuard` | `boolean` (`false`) | Bật guard kiểm soát lệnh Git rủi ro. |
| `bashInterceptor.enabled` | `boolean` (`false`) | Chặn các lệnh shell phổ biến (cat/grep/find/sed) để nhắc dùng tool gốc (`read`/`grep`/`glob`/`edit`). |
| `bash.direnv` / `bash.direnvLoadTimeoutMs` | `auto\|off` / `number` (`30000` ms) | `auto`: tự nạp `.envrc` qua `direnv` nếu có trong repo; `off`: bỏ qua `direnv`. |
| `shellMinimizer.enabled` / `shellMinimizer.sourceOutlineLevel` | `boolean` / `default\|aggressive` | Thu gọn output shell dài: `default` rút gọn hợp lý; `aggressive` nén mạnh tối đa để tiết kiệm token. |
| `eval.py` / `eval.js` / `eval.autoProvision` | `boolean` | Bật runtime đánh giá Python/JS và tự cấp môi trường. |
| `python.kernelMode` / `python.interpreter` | `session\|per-call` / `string` | Giữ kernel Python xuyên phiên hay tạo mới mỗi lệnh, và đường dẫn interpreter. |

*(Các khóa phụ khác của `[shell]`: `bash.patterns`, `bash.allowedEnvVars`, `eval.tools.enabled`, `eval.workpool.freshAgents`.)*

## 9. `[tasks]` — Subagent, Isolation, Plan & Goal

| Key | Kiểu / Giá trị hợp lệ | Ý nghĩa |
| --- | --- | --- |
| `task.eager` | `default` / `preferred` / `always` | `default`: chỉ spawn subagent khi thật sự cần; `preferred`: ưu tiên chia nhỏ chạy song song; `always`: luôn tận dụng subagent. |
| `task.batch` | `boolean` (`true`) | Cho phép gộp gọi nhiều subagent trong 1 lượt. |
| `task.maxConcurrency` | `number` (`8`) | Số subagent chạy song song tối đa. |
| `task.maxRecursionDepth` | `number` (`1`) | Độ sâu tối đa khi subagent gọi lồng subagent. |
| `task.maxEffort` | `minimal\|low\|medium\|high\|xhigh\|max` | Trần thinking effort cho subagent. |
| `task.isolation.enabled` | `boolean` (`false`) | Cô lập mỗi subagent trong worktree/overlay riêng. |
| `task.agentCacheRetentionOverrides` | `Record<agentName, "auto"\|"short"\|"long"\|"none">` (`{}`) | Ghi đè `providers.cacheRetention` theo tên agent chính xác (vd `reviewer: short`); áp dụng cho cả cache warming/cold revive của agent đó và không kế thừa cho con của nó. |
| `isolation.backend` | `auto` / `apfs` / `btrfs` / `zfs` / `reflink` / `overlayfs` / `projfs` / `block-clone` / `rcopy` | Backend cô lập filesystem *(không có prefix `task.`)*: `auto` tự chọn tốt nhất theo OS; `apfs` (macOS), `btrfs`/`zfs`/`reflink`/`overlayfs` (Linux CoW/overlay), `projfs`/`block-clone` (Windows), `rcopy` (copy thường khi không hỗ trợ CoW). |
| `worktree.onStart` / `worktree.onExit` | `off\|ask\|create` / `keep\|ask\|remove\|force` | Lúc bắt đầu (`off` không tạo, `ask` hỏi, `create` tự tạo worktree mới); lúc thoát (`keep` giữ, `ask` hỏi, `remove` xóa sạch, `force` ép xóa kể cả chưa commit). |
| `plan.enabled` / `plan.defaultOnStartup` / `plan.autosave` | `boolean` | Bật chế độ Plan, mặc định bật lúc khởi động, tự lưu file plan (`plan.autosaveDir`). |
| `goal.enabled` / `goal.statusInFooter` / `goal.continuationModes` | `boolean` / `boolean` / `string[]` | Bật chế độ Goal, hiển thị ở footer, danh sách mode tự tiếp tục. |

*(Các khóa phụ khác của `[tasks]`: `task.autoParallel`, `task.steps`, `task.structured`, `task.speculativeLaunch`, `task.enableEffort`, `task.perCallModel`, `task.perCallModelAllow`, `task.workerThreads`, `task.enableLsp`, `task.crossInstance`, `task.peerMessaging`, `task.maxRuntimeMs`, `task.pendingJobs`, `task.completionProbe`, `task.agentIdleTtlMs`, `task.maxIdleAgents`, `task.softRequestBudget`, `task.softRequestBudgetNotice`, `task.promptCacheFanout`, `task.prewalk`, `worktree.clone`, `worktree.cleanSource`, `worktree.base`, `task.isolation.apply`, `task.isolation.merge`, `task.isolation.commits`, `ovnfs.path`, `title.generator`, `title.refreshOnReplan`, `title.refreshAfterPrompts`, `skills.enableSkillCommands`, `commands.enableClaudeProject`, `commands.enableOpencodeProject`.)*

## 10. `[tools]` — Công cụ tích hợp, Browser, MCP & Disassembler

| Key | Kiểu / Giá trị hợp lệ | Ý nghĩa |
| --- | --- | --- |
| `tools.artifactSpillThreshold` | `number` (`50`) | Ngưỡng kích thước output tool; vượt quá sẽ lưu ra artifact và giữ phần cuối inline *(metadata `omp config list --json` không ghi tên đơn vị; khuyến nghị kiểm tra trong `/config` của TUI trước khi đặt số lớn)*. |
| `tools.artifactTailBytes` | `number` (`20`) | Lượng nội dung cuối (tail) giữ inline khi spill ra artifact *(mặc định `20`; không nhập trực tiếp theo byte thô nếu chưa kiểm tra đơn vị trong `/config`)*. |
| `tools.artifactHeadBytes` | `number` (`20`) | Lượng nội dung đầu (head) giữ inline cùng tail (`0` = chỉ giữ tail; kiểm tra đơn vị trong `/config` trước khi đặt số lớn). |
| `tools.outputMaxColumns` | `number` (`768` byte/dòng) | Giới hạn byte mỗi dòng cho streaming output (`bash`, `python`, `js eval`, `read`; `0` = tắt). |
| `tools.artifactTailLines` | `number` (`500` dòng) | Số dòng tail tối đa giữ inline khi output spill. |
| `tools.artifactMaxBytes` | `number` (`16`) | Kích thước tối đa của file artifact lưu output streaming (`0` = không giới hạn; phần đầu giữ tối đa 3 MB theo mô tả CLI; kiểm tra đơn vị trong `/config`). |
| `computer.enabled` | `boolean` (`true`) | Bật công cụ điều khiển máy tính (GUI). |
| `computer.takeover` | `fallback` / `foreground` / `always` / `refuse` | `fallback`: chỉ chiếm focus màn hình nếu chạy nền thất bại; `foreground`: đưa cửa sổ lên trước; `always`: luôn chiếm quyền; `refuse`: từ chối chiếm focus chuột/bàn phím. |
| `mcp.startupTimeoutMs` | `number` (`250` ms) | Thời gian chờ khám phá MCP tool ban đầu (`0` = chờ tới khi kết nối ổn định). |
| `dev.autoqaConsent` | `unset` / `granted` / `denied` | `unset`: chưa quyết định (sẽ hỏi); `granted`: đồng ý gửi dữ liệu AutoQA (`templates/omp/config.yml`); `denied`: từ chối gửi. |

*(Các khóa phụ khác của `[tools]`: `todo.*`, `tasks.todoClearDelay`, `glob.enabled`, `grep.*`, `astGrep.enabled`, `astEdit.enabled`, `find.*`, `act.enabled`, `debug.enabled`, `launch.enabled`, `speechgen.enabled`, `generate_image.enabled`, `computer.{display,maxWidth,maxHeight,agentCursor}`, `ratchet.enabled`, `archive.enabled`, `commit.enabled`, `checkpoint.enabled`, `fetch.enabled`, `vault.enabled`, `github.*`, `gitlab.enabled`, `web_search.enabled`, `security.enabled`, `ask.enabled`, `tools.{intentTracing,abortOnFabricatedResult,maxTimeout,commands,commandDocs,commandInline,commandNotices}`, `async.*`, `wait.idleTimeout`, `dev.{autoqa,autoqaPush.endpoint,perfSampling}`, `ssh.multiplexing`, `extensionHandlers.*`, `extensionRenderers.*`, `browser.*`, `disassembler.*`, `ida.*`, `ghidra.*`, `binja.*`, `mcp.{enableProjectConfig,shared,idleStopMinutes,evalNamespaces,namespaceThreshold,builtinTransforms,renderMarkdownResults,notifications,notificationDebounceMs}`, `spotlight.{experiment.enabled,model}`.)*

## 11. `[internal]` — Các khóa nâng cao & template đang dùng

| Key | Kiểu | Ý nghĩa |
| --- | --- | --- |
| `modelRoles` | `record` | Ánh xạ từng vai trò → `<provider>/<model>:<effort>`: `default` (code thường ngày), `plan`/`slow` (kiến trúc/suy luận sâu), `task` (subagent), `advisor` (reviewer độc lập), `smol`/`tiny`/`commit` (việc nhẹ/commit), `vision` (đọc ảnh), `designer` (UI), `memory` (tóm tắt bộ nhớ). |
| `thinkingBudgets.<level>` | `number` | Ngân sách token thinking theo cấp (`minimal: 1024`, `low: 2048`, `medium: 8192`, `high: 16384`, `xhigh: 32768`, `max: 32768`). |
| `task.agentModelOverrides` | `record` | Ghi đè model (`<provider>/<model>:<effort>`) cho từng loại subagent (`task`, `scout`, `sonic`, `architect`, `plan-reviewer`, `reviewer`, `security-reviewer`, `docs-*`, `memory`). |
| `task.agentAdvisor` / `task.agentPrewalk` | `record` | Bật/tắt (`"on"\|"off"`) advisor và prewalk cho từng loại subagent. |
| `shellPath` | `string` | Đường dẫn binary shell dùng cho tool bash (trên Windows thường trỏ Git Bash). |
| `setupVersion` | `number` (`3`) | Phiên bản schema cấu hình khởi tạo bởi OMP. |
| `session.warnCost` / `session.maxCost` | `number` | Ngưỡng cảnh báo và trần chi phí tối đa cho mỗi phiên. |
| `enabledModels` / `disabledProviders` | `string[]` | Lọc danh sách model bật hoặc provider bị tắt. |
| `extensions` / `disabledExtensions` / `enabledExtensions` | `string[]` | Danh sách path extension. Xác nhận trên OMP 19.8.12: `extensions` được **merge** thêm vào auto-discovery (`~/.omp/agent/extensions/*.ts` và plugin roots), không thay thế; template vẫn liệt kê `~/.omp/agent/extensions/hud-activity.ts` tường minh để an toàn trên bản có semantics thay thế. `disabledExtensions`/`enabledExtensions` lọc module theo tên. |

*(Các khóa nội bộ khác: `auth.{broker.*,encrypt,accountPolicies}`, `modelPresets`, `modelPreset`, `modelTags`, `modelProviderOrder`, `cycleOrder`, `statusLine.{leftSegments,rightSegments,segmentOptions}`, `systemPromptTemplates`, `retry.{enabled,baseDelayMs}`, `compaction.{modelThresholds,modelThresholdsEnabled,reserveTokens,summaryMaxTokens,keepRecentTokens,autoContinue,remoteEndpoint,v2RetainedMessageBudget}`, `memories.*`, `sharpshooter.*`, `autolearn.{minToolCalls,maxTurns}`, `mnemopi.*`, `hindsight.*`, `toolInterceptor.rules`, `bashInterceptor.patterns`, `shellMinimizer.*`, `eval.envPassthrough.*`, `skills.*`, `searxng.*`, `mcp.{allowedServers,acpServers}`, `commit.*`, `gc.*`, `spotlight.*`, `models.{noJudge,noSpotlight,offline}`, `shellCommandPrefix`, `providers.anthropic.slowMode`, `providers.antigravity-cli.conversationSweep`.)*

## 12. Schema nội bộ của `~/.omp/agent/models.yml`

Theo cấu trúc thực tế trong `templates/omp/models.yml`:

| Key | Kiểu | Ý nghĩa |
| --- | --- | --- |
| `providers.<id>.baseUrl` | `string` | Endpoint API tương thích (vd: proxy/gateway). |
| `providers.<id>.api` | `string` | Định dạng giao thức (vd: `"openai-completions"`). |
| `providers.<id>.apiKey` | `string` | Khóa xác thực provider. |
| `providers.<id>.disableStrictTools` | `boolean` | Tắt strict schema tool calling khi backend không hỗ trợ đầy đủ. |
| `providers.<id>.compat.supportsDeveloperRole` | `boolean` | Đánh dấu backend hỗ trợ role `developer`. |
| `providers.<id>.compat.supportsReasoningEffort` | `boolean` | Đánh dấu backend nhận tham số `reasoning_effort`. |
| `providers.<id>.compat.disableReasoningOnToolChoice` | `boolean` | Tắt reasoning khi ép `tool_choice` để tránh lỗi API. |
| `providers.<id>.models[].id` / `name` | `string` | ID model gửi API và tên hiển thị. |
| `providers.<id>.models[].contextWindow` / `maxTokens` | `number` | Giới hạn context window và output token tối đa. |
| `providers.<id>.models[].reasoning` | `boolean` | Đánh dấu model có hỗ trợ reasoning. |
| `providers.<id>.models[].input` | `string[]` | Kiểu đầu vào hỗ trợ (vd: `["text", "image"]`). |
| `providers.<id>.models[].contextPromotionTarget` | `string` | Model đích để tự nâng cấp khi vượt context (vd: `claude-haiku-4-5` → `claude-sonnet-5`). |
| `providers.<id>.models[].thinking.{mode,efforts}` | `object` | Chế độ thinking (vd: `"effort"`) và danh sách mức hợp lệ (`[minimal, low, medium, high, xhigh]`). |
