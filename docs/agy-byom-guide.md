# Hướng Dẫn Cài Đặt & Cấu Hình `agy-byom` cho Google Antigravity

Tài liệu này hướng dẫn chi tiết cách cài đặt, cấu hình provider/model bên thứ 3 (cloud preset, custom gateway nội bộ/LAN, local LLM, ChatGPT OAuth), đồng bộ vào Google Antigravity và kiểm thử/xử lý sự cố với **`agy-byom`** (kiến trúc local gateway — không sửa file lõi của Antigravity).

> **Lưu ý bảo mật:** Mọi ví dụ trong tài liệu này sử dụng placeholder (`<YOUR_API_KEY>`, `http://<LAN_GATEWAY_IP>:<PORT>/v1`). **Không** hardcode API key thật vào git, tài liệu, hoặc command history; hãy truyền qua biến môi trường (`--api-key-env`).

---

## 1. Tổng Quan Kiến Trúc

`agy-byom` chạy một **local gateway** loopback tại `http://127.0.0.1:24180` đóng vai trò cầu nối giữa Google Antigravity và các API bên thứ 3:

```text
Antigravity (App / IDE / CLI)
   │  Gemini protocol (/v1beta/models/...:streamGenerateContent?alt=sse)
   ▼
agy-byom local gateway (http://127.0.0.1:24180)
   │  Dịch dialect (openai-compatible / openai-responses / anthropic-messages / kiro)
   │  Quản lý prompt cache, fallback, circuit-breaker, thinking/effort
   ▼
Provider bên thứ 3 (OpenRouter, Anthropic, OpenAI, DeepSeek, Ollama, LAN Gateway...)
```

Các thành phần chính được cài đặt trên máy:

| Thành phần | Đường dẫn mặc định (Windows) | Vai trò |
|---|---|---|
| Binary CLI & Gateway | `%LOCALAPPDATA%\agy-byom\bin\agy-byom.exe` | Lệnh CLI + tiến trình HTTP gateway |
| Config Vault (`0600`) | `%APPDATA%\agy-byom\config.json` | Lưu provider, model, routing, guardrails, update |
| Antigravity Plugin | `%USERPROFILE%\.gemini\config\plugins\agy-byom` | BYOM Studio sidecar UI, MCP telemetry, Rules, Skill |
| Startup Launcher | `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\agy-byom.vbs` | Tự khởi động ngầm gateway cùng Windows |
| Desktop Hook | `%APPDATA%\agy-byom\launch-antigravity.cmd` | Định tuyến Antigravity qua gateway |

> **Quan trọng:** Vì `agy-byom` là local proxy, gateway phải đang chạy thì các model bên thứ 3 mới hoạt động được. Trên Windows, `agy-byom.vbs` lo việc chạy ngầm tự động mỗi lần đăng nhập.

---

## 2. Cài Đặt

### 2.1. Chọn lệnh cài đặt theo hệ điều hành

| Môi trường | Lệnh cài đặt |
|---|---|
| **Mọi OS có Node.js 18+ (Khuyên dùng)** | `npx -y agy-byom@latest install` |
| **Windows (PowerShell fallback)** | `irm https://raw.githubusercontent.com/minhdevtry/agy-byom/main/get.ps1 \| iex` |
| **macOS / Linux (không cần Node.js)** | `curl -fsSL https://raw.githubusercontent.com/minhdevtry/agy-byom/main/get.sh \| bash` |

> Chạy lại lệnh cài đặt sẽ cập nhật bản mới và giữ nguyên `config.json`.

### 2.2. Quản lý tiến trình gateway chạy nền

Sau khi cài đặt, mở **terminal mới** để nhận User `PATH` mới cho lệnh `agy-byom`.

- **Chạy thủ công để debug:**
  ```powershell
  agy-byom serve
  ```
- **Chạy ngầm ngay trên Windows (không hiện cửa sổ console):**
  Click đúp file:
  ```text
  %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\agy-byom.vbs
  ```
- **Kiểm tra nhanh gateway đang sống:**
  ```powershell
  Invoke-RestMethod http://127.0.0.1:24180/v1beta/models
  ```

---

## 3. Cấu Hình Provider & Model

### 3.1. Dùng Preset Cloud có sẵn (Khuyên dùng)

Xem toàn bộ danh sách preset (OpenRouter, Anthropic, OpenAI, DeepSeek, Groq, Together, Fireworks, Gemini, Qwen, Mistral, xAI, MiniMax, OpenCode, Workers AI, ...):

```powershell
agy-byom presets
# Hoặc dạng JSON cho script/agent:
agy-byom presets --json
```

Thêm provider bằng biến môi trường (tránh lộ API key):

```powershell
$env:OPENROUTER_API_KEY = "<YOUR_API_KEY>"
agy-byom add-provider `
  --preset openrouter `
  --api-key-env OPENROUTER_API_KEY `
  --model anthropic/claude-sonnet-4.5 `
  --sync --json
$env:OPENROUTER_API_KEY = $null
```

### 3.2. Dùng Custom OpenAI-compatible Gateway / LAN HTTP Gateway

Áp dụng khi bạn có proxy/gateway nội bộ (tương tự cấu hình của `omp` hoặc `claude`) cung cấp nhiều model dưới một endpoint OpenAI-compatible.

> **Lưu ý về HTTP trên IP LAN (private IP):**
> Mặc định `agy-byom` chặn `http://` đối với địa chỉ không phải `localhost`/`127.0.0.1` để phòng SSRF. Nếu gateway nội bộ của bạn chạy HTTP trên IP LAN (`http://<LAN_GATEWAY_IP>:<PORT>/v1`), bạn cần opt-in `"allowInsecureLan": true` bên trong object **`"server"`** của `%APPDATA%\agy-byom\config.json` (lưu ý: **không** đặt field này bên trong object provider).

**Bước 1 — Tạo khung provider chuẩn schema bằng URL localhost tạm:**

```powershell
$env:CUSTOM_GATEWAY_API_KEY = "<YOUR_API_KEY>"
try {
  agy-byom add-provider `
    --id custom `
    --name "Custom Gateway" `
    --api openai-compatible `
    --base-url "http://127.0.0.1:<PORT>/v1" `
    --auth bearer `
    --api-key-env CUSTOM_GATEWAY_API_KEY `
    --model "claude-fable-5,claude-opus-5,claude-sonnet-5,claude-haiku-4-5-20251001,deepseek-v4-pro,deepseek-flash" `
    --context 1000000 `
    --max-tokens 64000 `
    --reasoning on `
    --efforts "minimal,low,medium,high,xhigh" `
    --json
} finally {
  $env:CUSTOM_GATEWAY_API_KEY = $null
}
```

> *Mẹo:* Nếu bạn dùng shell có hook chặn `Remove-Item`, hãy xóa biến môi trường tạm bằng `$env:CUSTOM_GATEWAY_API_KEY = $null`.

**Bước 2 — Nếu gateway dùng HTTP qua IP LAN, chỉnh `%APPDATA%\agy-byom\config.json`:**

1. Trong object `"server"`, thêm `"allowInsecureLan": true`:
   ```json
   "server": {
     "host": "127.0.0.1",
     "port": 24180,
     "readTimeoutSec": 60,
     "writeTimeoutSec": 600,
     "upstreamTimeoutSec": 300,
     "logPrompts": false,
     "allowInsecureLan": true
   }
   ```
2. Trong provider `"custom"`, đổi `"baseUrl"` về địa chỉ LAN thực tế:
   ```json
   "baseUrl": "http://<LAN_GATEWAY_IP>:<PORT>/v1"
   ```
3. Rà soát lại từng model trong mảng `"models"` của `%APPDATA%\agy-byom\config.json` (do `add-provider` áp chung một bộ tham số mặc định cho tất cả model):
   - **Multimodal (`inputs`):** Mặc định `add-provider` chỉ sinh `"inputs": ["text"]`. Nếu bật `"multimodalAutoRoute": true`, hãy đổi sang `"inputs": ["text", "image"]` cho các model hỗ trợ ảnh/vision (ví dụ `deepseek-v4-pro`, `deepseek-flash`, `claude-sonnet-5`, `claude-opus-5`, `claude-fable-5`, `claude-haiku-4-5-20251001`).
   - **Context window (`contextWindow`):** Chỉnh lại đúng giới hạn thực cho từng model khi gộp chung một lệnh `add-provider` (ví dụ `claude-haiku-4-5-20251001` dùng `200000` thay vì `1000000` để Antigravity kích hoạt compact/trim đúng ngưỡng).

> **Ghi chú:** Nếu gateway hỗ trợ HTTPS (`https://...`) hoặc chạy ngay trên `127.0.0.1`, bạn **không** cần bật `allowInsecureLan`.

**Bước 3 — Khởi động lại gateway (bắt buộc sau khi sửa tay `config.json`) & đồng bộ sang Antigravity:**

`agy-byom serve` không tự hot-reload toàn bộ metadata khi sửa file `config.json` trực tiếp. Hãy dừng tiến trình `agy-byom.exe` đang chạy, khởi động lại bằng `agy-byom.vbs` (hoặc `agy-byom serve`), rồi kiểm tra lại:

```powershell
agy-byom doctor --json
Invoke-RestMethod http://127.0.0.1:24180/v1beta/models
```

Nếu dùng Antigravity App/IDE, đồng bộ tiếp bằng:

```powershell
agy-byom sync-antigravity
```

> **Cảnh báo `agy` CLI `1.6.1+`:** `agy-byom sync-antigravity` (và cờ `--sync`) ghi block `"customModelsConfig"` theo schema cũ vào `%USERPROFILE%\.gemini\antigravity-cli\settings.json`, khiến `agy` CLI `1.6.1` báo `Settings Error: invalid settings: customModelsConfig` ngay khi khởi động. Sau mỗi lần chạy `sync-antigravity` / `--sync`, hãy xóa block `"customModelsConfig"` trong file đó (xem thêm Mục 6).

### 3.3. Local LLM (Ollama, LM Studio, vLLM, llama.cpp)

Tự động dò runtime local đang chạy và thêm vào Antigravity:

```powershell
agy-byom detect-local --add --sync --json
```

### 3.4. ChatGPT Subscription OAuth

Kiểm tra trạng thái tài khoản OAuth và đồng bộ model:

```powershell
agy-byom chatgpt status --json
agy-byom chatgpt models --add --sync --json
```

### 3.5. Cấu hình Routing, Proxy & Ẩn/Hiện Model

```powershell
# Xem cấu hình hiện tại (proxy, fallback statuses, hidden models)
agy-byom settings --json

# Ẩn/hiện model khỏi picker nhưng vẫn giữ khả năng routing
agy-byom settings --hide custom/claude-fable-5 --sync
agy-byom settings --unhide custom/claude-fable-5 --sync

# Xuất / nhập cấu hình đã lược bỏ secret (an toàn để chia sẻ hoặc backup)
agy-byom export-config --format json --out config-export.json
agy-byom import-config --file config-export.json --mode merge --sync
```

---

## 4. Đồng Bộ & Sử Dụng Trong Antigravity

| Giao diện | Cách dùng |
|---|---|
| **BYOM Studio (Sidecar UI)** | Mở panel **BYOM Studio** bên phải trong Antigravity App/IDE (các tab: `Models`, `Usage`, `Connect`, `More`, `Advanced`; có nút chuyển ngôn ngữ `EN \| VI`) |
| **Browser Studio** | Mở trình duyệt tại `http://127.0.0.1:24180/studio` (chỉ truy cập được qua loopback) |
| **Antigravity App / IDE** | Chạy `agy-byom sync-antigravity` (trên `agy` CLI `1.6.1+` cần xóa lại block `customModelsConfig` trong `~/.gemini/antigravity-cli/settings.json` sau đó) rồi **thoát hoàn toàn** Antigravity và mở lại |
| **Antigravity CLI (`agy`)** | `agy` CLI `1.6.1+` tự nạp model `byom/<model>-<effort>` qua gateway khi đặt đủ 4 biến môi trường (xem bên dưới) rồi kiểm tra bằng `agy models` |

> **Chạy `agy` CLI với model `agy-byom` trên Windows (PATH & đủ 4 biến môi trường):**
> `agy` cần `%LOCALAPPDATA%\agy\bin` trong `PATH` (hoặc `%USERPROFILE%\.gemini\bin\agy.exe`) và đủ 4 biến môi trường như trong `%APPDATA%\agy-byom\launch-antigravity.cmd`:
> ```powershell
> $env:Path = "$env:LOCALAPPDATA\agy\bin;$env:Path"
> $env:CLOUD_CODE_URL = "http://127.0.0.1:24180"
> $env:GOOGLE_GEMINI_BASE_URL = "http://127.0.0.1:24180"
> $env:AICODE_ENDPOINT_URL = "http://127.0.0.1:24180"
> $env:GEMINI_API_KEY = "agy-byom-local"
>
> agy models      # thiếu env: 23 native; đủ env + gateway bật: 47 (23 native + 24 byom/*)
> agy --model byom/claude-sonnet-5-high --print="Hello"
> ```
> Có thể dùng wrapper `agy-byom agy` thay cho khối export trên, nhưng wrapper vẫn cần `agy.exe` tìm thấy trong `PATH` hoặc `~/.gemini/bin`.
>
> **Shell/terminal đang giữ môi trường cũ (Orca, terminal mở trước khi cài `agy`/`agy-byom`):**
> - **Chẩn đoán nhanh bằng `agy models`:** thiếu 4 biến env → chỉ 23 model native (picker TUI `/model` chỉ có 7 họ Gemini Neon/Carbon/Helium/Hydrogen + Orchestrator + Claude Opus 5.5 + Claude Sonnet 5.5) trong khi Antigravity App vẫn thấy model BYOM nhờ `customModelsConfig`; đủ env nhưng gateway tắt → `agy models` báo timeout (không fallback về 23 native); đủ env + gateway bật → 47 model (23 native + 24 `byom/<model>-<effort>`, 6 model × 4 mức `low/medium/high/xhigh`).
> - **Orca:** thoát UI/restart Orca **không** khởi động lại daemon nền (`Orca.exe` + `orca-terminal-host.exe`); pane mới vẫn là con của `orca-terminal-host.exe` cũ nên giữ nguyên env block trước khi cài `agy`, thiếu cả 4 biến lẫn `%LOCALAPPDATA%\agy\bin` trong `PATH` (khi đó `agy-byom agy` báo `exec: "agy": executable file not found in %PATH%`). Kiểm tra tiến trình: `Get-CimInstance Win32_Process | Where-Object Name -match 'Orca|terminal-host' | Select ProcessId,Name,CreationDate`.
> - **Sửa ngay trong pane đó:** export 4 biến như khối trên rồi gọi `agy` (hoặc full path `& "$env:LOCALAPPDATA\agy\bin\agy.exe"` nếu `PATH` chưa có); muốn dùng wrapper thì thêm `$env:Path = "$env:LOCALAPPDATA\agy\bin;$env:Path"` trước `agy-byom agy`.
> - **Sửa bền:** thêm khối `$env:Path` + 4 biến vào `$PROFILE.CurrentUserAllHosts` (`Documents\PowerShell\profile.ps1`; pwsh của Orca không chạy với `-NoProfile`), hoặc thoát hẳn Orca rồi kill cả cây daemon (`Get-Process Orca,orca-terminal-host -ErrorAction SilentlyContinue | Stop-Process -Force`) trước khi mở lại. Sau khi sửa, xác nhận `agy models` ra 47 và `/model` có thêm 6 họ BYOM.
>
> **Dùng model `agy-byom` cho `/advisor` / `review-gate`:**
> `review-gate.mjs` giữ nguyên các biến môi trường của phiên cha (`buildIsolatedAgyChildEnv` chỉ loại bỏ `ANTIGRAVITY_LS_ADDRESS` và `ANTIGRAVITY_CSRF_TOKEN`). Vì `/advisor` ghi đè cấu hình toàn cục (`~/.gemini/antigravity-cli/review-gate.json`) còn model `byom/*` chỉ chạy được khi gateway đang bật và phiên hiện tại đã đặt đủ 4 biến môi trường trên, **luôn kèm fallback** để các phiên `agy` bình thường không bị gãy:
> ```text
> /advisor byom/claude-sonnet-5-high,gemini-4-neon-high,inherit
> ```
> Hoặc chạy trực tiếp thủ công (cờ `--packet` chỉ là tùy chọn khi replay file tạm do Stop hook sinh ra):
> ```powershell
> node "$env:USERPROFILE\.gemini\antigravity-cli\hooks\review-gate.mjs" --run --model byom/claude-sonnet-5-high
> # Hoặc giới hạn file/thư mục:
> node "$env:USERPROFILE\.gemini\antigravity-cli\hooks\review-gate.mjs" --run --model byom/claude-sonnet-5-high --cwd "<PROJECT_DIR>" --files "<REL_PATH>"
> ```

---

## 5. Kiểm Tra, Test & Chẩn Đoán

### 5.1. Các lệnh kiểm tra chuẩn

| Lệnh | Mục đích |
|---|---|
| `agy-byom verify` | Kiểm tra toàn chuỗi: Gateway, Settings sync, Desktop hook, `CLOUD_CODE_URL`, request từ App |
| `agy-byom doctor --json` | Chẩn đoán chi tiết (tự mask API key), kiểm tra validation config, plugin version, probe upstream |
| `agy-byom test-tools --provider <id> --model <model> --json` | Kiểm tra tương thích tool-calling (gửi request non-streaming) |
| `agy-byom fix` | Tự sửa các lỗi an toàn (vault permissions, gateway down, sync, plugin) |
| `agy-byom update --check --json` | Kiểm tra bản cập nhật mới |
| `agy-byom update --yes --json` | Tự cập nhật có xác minh SHA-256 + refresh plugin + restart service |

### 5.2. Lưu ý quan trọng khi `test-tools` báo `invalid character 'd' after top-level value`

Nếu lệnh `agy-byom test-tools` trả về:

```json
{"error":"decode upstream tool-test response: invalid character 'd' after top-level value","ok":false,"statusCode":200}
```

Nguyên nhân thường gặp là **upstream gateway luôn trả về SSE stream (`data: {...}`)** kể cả khi `test-tools` gửi request non-streaming (`stream: false`), khiến bộ decode JSON đơn bị lỗi ở ký tự `d` đầu tiên của dòng `data:`.

Khi Antigravity hoạt động thực tế, nó gọi endpoint **streaming** (`:streamGenerateContent?alt=sse`), do đó model vẫn có thể chạy và gọi tool hoàn toàn bình thường. Bạn có thể **test end-to-end đúng cách Antigravity gọi** bằng PowerShell:

```powershell
$body = @{
  contents = @(
    @{ role = "user"; parts = @(@{ text = "Call get_time now." }) }
  )
  tools = @(
    @{
      functionDeclarations = @(
        @{
          name = "get_time"
          description = "Get the current time."
          parameters = @{ type = "OBJECT"; properties = @{} }
        }
      )
    }
  )
} | ConvertTo-Json -Depth 10

$resp = Invoke-WebRequest `
  -Uri "http://127.0.0.1:24180/v1beta/models/<MODEL_ID>:streamGenerateContent?alt=sse" `
  -Method Post -ContentType "application/json" -Body $body -TimeoutSec 60

Write-Output "STATUS=$($resp.StatusCode) HAS_FUNCTION_CALL=$($resp.Content -match '"functionCall"')"
```

Kết quả đạt chuẩn là `STATUS=200` và `HAS_FUNCTION_CALL=True` (có `"functionCall":{"name":"get_time",...}` trong stream).

---

## 6. Xử Lý Sự Cố Thường Gặp

| Triệu chứng | Nguyên nhân | Cách khắc phục |
|---|---|---|
| `[Gateway] ✗ Offline at http://127.0.0.1:24180` | Tiến trình gateway chưa chạy hoặc bị tắt theo shell tạm | Click đúp `agy-byom.vbs` trong Startup folder, hoặc chạy `agy-byom serve` trong terminal riêng / `agy-byom fix` |
| `insecure http:// rejected for "<IP>"` | Dùng `http://` với private LAN IP nhưng chưa opt-in | Đặt `"allowInsecureLan": true` trong object **`"server"`** của `%APPDATA%\agy-byom\config.json` (không đặt trong object provider) |
| `[User environment] ✗ CLOUD_CODE_URL is not set` | Chưa đồng bộ biến môi trường cho Antigravity mở từ Start Menu | Chạy `agy-byom sync-antigravity` rồi khởi động lại Antigravity |
| Model không hiện trong model picker | Chưa restart hoàn toàn Antigravity sau khi sync, hoặc chạy `agy` trực tiếp không qua gateway | Thoát hẳn Antigravity (cả tray icon nếu có) rồi mở lại; với CLI hãy dùng `agy-byom agy` hoặc export 4 biến env rồi chạy `agy` (xem mục 4) |
| App có model BYOM nhưng CLI `/model` chỉ có 7 họ native (`agy models` ra 23) | Shell/terminal (vd. Orca) giữ env block cũ, thiếu 4 biến gateway; nếu đủ env mà gateway tắt thì `agy models` timeout | Export 4 biến env trong pane đó rồi chạy `agy` (hoặc `agy-byom agy`); sửa bền bằng `$PROFILE` hoặc restart hẳn daemon Orca (xem mục 4) |
| `agy-byom agy` báo `agy` CLI not found in PATH or ~/.gemini/bin | Shell thiếu `%LOCALAPPDATA%\agy\bin` trong `PATH` (thường do terminal/daemon giữ env cũ) | `$env:Path = "$env:LOCALAPPDATA\agy\bin;$env:Path"` rồi chạy lại, hoặc gọi trực tiếp `& "$env:LOCALAPPDATA\agy\bin\agy.exe"` |
| `test-tools` lỗi `invalid character 'd' after top-level value` (HTTP `200`) | Upstream luôn trả SSE (`data: ...`) cho request non-stream | Chạy test streaming `:streamGenerateContent?alt=sse` ở mục 5.2 để xác minh thực tế |
| `Settings Error: invalid settings: customModelsConfig` trên `agy` CLI `1.6.1` | `agy-byom sync-antigravity` ghi block `customModelsConfig` theo schema cũ không tương thích `agy` CLI `1.6.1` | Xóa block `"customModelsConfig": { ... }` khỏi `%USERPROFILE%\.gemini\antigravity-cli\settings.json`. `agy` CLI vẫn tự nạp đủ các model `byom/<model>-<effort>` qua 4 biến môi trường gateway |
| `failed to create Gemini client: api key is required for Google AI backend` | Chạy `agy` CLI chỉ set `CLOUD_CODE_URL` mà thiếu biến môi trường Gemini client | Đặt thêm `GOOGLE_GEMINI_BASE_URL`, `AICODE_ENDPOINT_URL` (`http://127.0.0.1:24180`) và `GEMINI_API_KEY=agy-byom-local` (xem mục 4) |
| `Picker (agy CLI) - skipped` | Chưa tìm thấy `agy` CLI trong `PATH` hoặc `~/.gemini/bin` (chế độ App-only) | Bình thường nếu dùng Antigravity App/IDE; nếu dùng CLI hãy kiểm tra `PATH` |

---

## 7. Gỡ Bỏ / Khôi Phục Về Mặc Định

Nếu muốn ngừng dùng `agy-byom`:
1. Xóa/vô hiệu hóa file startup `agy-byom.vbs` (chuyển vào Recycle Bin).
2. Dừng tiến trình `agy-byom.exe` đang chạy nền.
3. Gỡ biến môi trường User `CLOUD_CODE_URL` (nếu đã set) và khôi phục file backup `settings.json` mà `agy-byom sync-antigravity` đã tạo tự động.
4. Khởi động lại Antigravity để dùng lại trực tiếp tài khoản mặc định.
