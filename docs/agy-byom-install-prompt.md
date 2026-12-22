# Prompt Cài Đặt Tự Động `agy-byom` Trên Máy Windows Khác

Copy toàn bộ khối prompt bên dưới và gửi cho AI coding agent (Antigravity, Claude Code, Codex, OMP, ...) trên máy Windows mới để tái tạo đúng cấu hình `agy-byom` giống máy chuẩn.

> **Lưu ý bảo mật:** Prompt này **không** chứa API key hay hostname cá nhân. Agent sẽ tự đọc `baseUrl`, `apiKey` (qua biến môi trường tạm, không in ra log) và danh sách model từ `~\.omp\agent\models.yml` trên máy đích (hoặc hỏi bạn nếu file chưa có).

````markdown
Hãy cài đặt và cấu hình `agy-byom` cho Google Antigravity (`agy` CLI `1.6.1+`) trên máy Windows này theo đúng các bước sau. **Tuyệt đối không in, echo hay ghi log bất kỳ API key nào.**

### Bước 1 — Cài đặt `agy-byom`
- Chạy: `npx -y agy-byom@latest install`
- Xác nhận đã có:
  - `%LOCALAPPDATA%\agy-byom\bin\agy-byom.exe`
  - `%APPDATA%\agy-byom\config.json`
  - `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\agy-byom.vbs`
  - `%USERPROFILE%\.gemini\config\plugins\agy-byom`

### Bước 2 — Thêm provider `custom` từ gateway hiện có
- **Không** dùng tool đọc nguyên file `%USERPROFILE%\.omp\agent\models.yml` (vì chứa `apiKey`) và **không** bảo người dùng dán API key vào chat.
- **Quy tắc chung cho cả 2 nhánh dưới đây:** nếu `<BASE_URL>` dùng `http://` trên IP LAN nội bộ (không phải `localhost`/`127.0.0.1`), hãy truyền URL tạm `http://127.0.0.1:<PORT>/v1` khi chạy `add-provider`, rồi mới bật `allowInsecureLan: true` và đổi lại URL LAN thực tế ở Bước 3.
- Nếu **chưa có** `models.yml` (hoặc không tìm thấy `apiKey` trong khối `custom:`): dừng lại, hướng dẫn người dùng tự chạy **toàn bộ** khối `add-provider` dưới đây trong terminal riêng (nhập key qua `Read-Host -AsSecureString`), rồi báo lại để agent chạy tiếp từ **Bước 3**:
  ```powershell
  $sec = Read-Host "API key cho Custom Gateway" -AsSecureString
  $env:CUSTOM_GATEWAY_API_KEY = [System.Net.NetworkCredential]::new('', $sec).Password
  try {
    & "$env:LOCALAPPDATA\agy-byom\bin\agy-byom.exe" add-provider `
      --id custom --name "Custom Gateway" --api openai-compatible `
      --base-url "<BASE_URL>" --auth bearer --api-key-env CUSTOM_GATEWAY_API_KEY `
      --model "<MODEL_1,MODEL_2,...>" --context 1000000 --max-tokens 64000 `
      --reasoning on --efforts "minimal,low,medium,high,xhigh" --json
  } finally {
    $env:CUSTOM_GATEWAY_API_KEY = $null; $sec = $null
  }
  ```
- Nếu **có** `models.yml`, dùng snippet sau để chỉ in `baseUrl` và danh sách `- id:` trong đúng khối `custom:`:
  ```powershell
  $yml = Get-Content "$env:USERPROFILE\.omp\agent\models.yml"
  $inCustom = $false; $baseIndent = -1
  $customBlock = foreach ($l in $yml) {
    if ($l -match '^(\s*)custom:\s*$') { $inCustom = $true; $baseIndent = $Matches[1].Length; continue }
    if ($inCustom -and $l -match '^(\s*)\S' -and $Matches[1].Length -le $baseIndent) { break }
    if ($inCustom) { $l }
  }
  $customBlock | Select-String -Pattern '^\s*(baseUrl:|-\s*id:)' | ForEach-Object { $_.Line.Trim() }
  ```
- Sau khi xác định được `<BASE_URL>` và `<MODEL_1,MODEL_2,...>`, tự nạp `apiKey` của đúng khối `custom:` (cắt comment YAML `# ...` nếu có) trong `try { ... } finally { ... }` và gọi `agy-byom.exe` bằng đường dẫn đầy đủ:
  ```powershell
  $yml = Get-Content "$env:USERPROFILE\.omp\agent\models.yml"
  $inCustom = $false; $baseIndent = -1; $keyLine = $null
  foreach ($l in $yml) {
    if ($l -match '^(\s*)custom:\s*$') { $inCustom = $true; $baseIndent = $Matches[1].Length; continue }
    if ($inCustom -and $l -match '^(\s*)\S' -and $Matches[1].Length -le $baseIndent) { break }
    if ($inCustom -and $l -match '^\s*apiKey:\s*(.+)$') { $keyLine = $Matches[1]; break }
  }
  if (-not $keyLine) { throw "Khong tim thay apiKey trong khoi providers.custom — hay tu chay toan bo khoi add-provider bang Read-Host -AsSecureString trong terminal rieng roi tiep tuc tu Buoc 3." }
  $env:CUSTOM_GATEWAY_API_KEY = ($keyLine -replace '\s+#.*$', '').Trim().Trim('"').Trim("'")
  try {
    & "$env:LOCALAPPDATA\agy-byom\bin\agy-byom.exe" add-provider `
      --id custom `
      --name "Custom Gateway" `
      --api openai-compatible `
      --base-url "<BASE_URL>" `
      --auth bearer `
      --api-key-env CUSTOM_GATEWAY_API_KEY `
      --model "<MODEL_1,MODEL_2,...>" `
      --context 1000000 `
      --max-tokens 64000 `
      --reasoning on `
      --efforts "minimal,low,medium,high,xhigh" `
      --json
  } finally {
    $env:CUSTOM_GATEWAY_API_KEY = $null
  }
  ```

### Bước 3 — Hiệu chỉnh `%APPDATA%\agy-byom\config.json` (UTF-8 không BOM, không lộ secret)
- **Không** mở `config.json` bằng tool đọc/sửa file thông thường (vì file chứa `apiKey`). Dùng PowerShell sửa đúng provider có `id -eq 'custom'` (không giả định `providers[0]`) và ghi **UTF-8 không BOM** (`[Text.UTF8Encoding]::new($false)`) để tương thích cả Windows PowerShell 5.1 lẫn `pwsh` 7:
  ```powershell
  $cfgPath = "$env:APPDATA\agy-byom\config.json"
  $cfg = [IO.File]::ReadAllText($cfgPath) | ConvertFrom-Json
  $prov = $cfg.providers | Where-Object { $_.id -eq 'custom' } | Select-Object -First 1
  if (-not $prov) { throw "Khong tim thay provider custom" }
  $vision = @('claude-fable-5','claude-opus-5','claude-sonnet-5','claude-haiku-4-5-20251001','deepseek-v4-pro','deepseek-flash')
  foreach ($m in $prov.models) {
    if ($vision -contains $m.id) { $m.inputs = @('text', 'image') }
    if ($m.id -eq 'claude-haiku-4-5-20251001') { $m.contextWindow = 200000 }
  }
  # CHỈ bỏ comment 2 dòng dưới nếu baseUrl dùng http:// trên private LAN IP (KHÔNG bật với https://):
  # $cfg.server | Add-Member -NotePropertyName allowInsecureLan -NotePropertyValue $true -Force
  # $prov.baseUrl = "http://<LAN_GATEWAY_IP>:<PORT>/v1"
  [IO.File]::WriteAllText($cfgPath, ($cfg | ConvertTo-Json -Depth 20), [Text.UTF8Encoding]::new($false))
  ```

### Bước 4 — Khởi chạy lại gateway độc lập bằng `.vbs` (trước khi sync)
- Dừng mọi tiến trình `agy-byom` đang chạy cũ (`Get-Process agy-byom -ErrorAction SilentlyContinue | Stop-Process -Force`).
- Khởi chạy tách rời khỏi shell/job object hiện tại để gateway nạp metadata mới và tiếp tục chạy khi đóng terminal:
  ```powershell
  $vbs = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup\agy-byom.vbs"
  Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "wscript.exe `"$vbs`"" }
  ```

### Bước 5 — Đồng bộ Antigravity & tương thích `agy` CLI `1.6.1+`
- Chạy: `& "$env:LOCALAPPDATA\agy-byom\bin\agy-byom.exe" sync-antigravity`
- Với `agy-byom >= v1.5.13`, **không cần xóa** `"customModelsConfig"` vì đã ghi đúng dạng object/map (`{ "<id>": { ... } }`) tương thích `agy` CLI `1.6.1+`. Chỉ xóa block `"customModelsConfig"` trong `%USERPROFILE%\.gemini\antigravity-cli\settings.json` nếu đang dùng bản `< v1.5.13` ghi `customModels` dạng mảng (`[...]`).

### Bước 6 — Thiết lập biến môi trường bền cho terminal & Orca
- Kiểm tra giá trị User-level hiện có của 4 biến trước khi ghi. **Nếu bất kỳ biến nào đã có giá trị khác** (đặc biệt `GEMINI_API_KEY` hoặc `GOOGLE_GEMINI_BASE_URL`), **dừng lại hỏi người dùng** trước khi ghi đè:
  ```powershell
  $vars = [ordered]@{
    CLOUD_CODE_URL         = "http://127.0.0.1:24180"
    GOOGLE_GEMINI_BASE_URL = "http://127.0.0.1:24180"
    AICODE_ENDPOINT_URL    = "http://127.0.0.1:24180"
    GEMINI_API_KEY         = "agy-byom-local"
  }
  $conflicts = foreach ($k in $vars.Keys) {
    $cur = [Environment]::GetEnvironmentVariable($k, "User")
    if ($cur -and $cur -ne $vars[$k]) { $k }
  }
  if ($conflicts) {
    throw "Bien User da co gia tri khac ($($conflicts -join ', ')) — dung lai hoi nguoi dung truoc khi ghi bat ky bien nao."
  }
  foreach ($k in $vars.Keys) {
    [Environment]::SetEnvironmentVariable($k, $vars[$k], "User")
  }
  ```
- Kiểm tra máy có `pwsh` 7 (`Get-Command pwsh -ErrorAction SilentlyContinue`); lấy đúng đường dẫn profile của `pwsh` 7 (không ghi nhầm sang `WindowsPowerShell` khi agent chạy PowerShell 5.1) và chỉ chèn nếu chưa có marker `# agy-byom gateway environment`:
  ```powershell
  if (Get-Command pwsh -ErrorAction SilentlyContinue) {
    $pwshProfile = (pwsh -NoProfile -Command '$PROFILE.CurrentUserAllHosts').Trim()
    $marker = '# agy-byom gateway environment'
    $block = @(
      ''
      "$marker for Antigravity CLI (applies to this pwsh shell;"
      '# note: GOOGLE_GEMINI_BASE_URL / GEMINI_API_KEY are also read by gemini-cli & Google GenAI SDK)'
      'if ($env:LOCALAPPDATA -and (Test-Path "$env:LOCALAPPDATA\agy\bin")) {'
      '  $agyBin = "$env:LOCALAPPDATA\agy\bin"'
      '  if (($env:Path -split ";") -notcontains $agyBin) { $env:Path = "$agyBin;$env:Path" }'
      '}'
      'if ($env:APPDATA -and (Test-Path "$env:APPDATA\agy-byom\config.json")) {'
      '  if (-not $env:CLOUD_CODE_URL) { $env:CLOUD_CODE_URL = "http://127.0.0.1:24180" }'
      '  if (-not $env:GOOGLE_GEMINI_BASE_URL) { $env:GOOGLE_GEMINI_BASE_URL = "http://127.0.0.1:24180" }'
      '  if (-not $env:AICODE_ENDPOINT_URL) { $env:AICODE_ENDPOINT_URL = "http://127.0.0.1:24180" }'
      '  if (-not $env:GEMINI_API_KEY) { $env:GEMINI_API_KEY = "agy-byom-local" }'
      '}'
    ) -join "`r`n"
    $dir = Split-Path $pwshProfile -Parent
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $existing = if (Test-Path $pwshProfile) { [IO.File]::ReadAllText($pwshProfile) } else { '' }
    if ($existing -notmatch [regex]::Escape($marker)) {
      [IO.File]::WriteAllText($pwshProfile, ($existing.TrimEnd() + $block + "`r`n"), [Text.UTF8Encoding]::new($false))
    }
  }
  ```

### Bước 7 — Kiểm chứng ở shell tách rời
1. `Get-Process agy-byom` đang chạy (không bị tắt theo shell Bước 4).
2. `Invoke-RestMethod http://127.0.0.1:24180/v1beta/models` trả đủ danh sách model.
3. `& "$env:LOCALAPPDATA\agy-byom\bin\agy-byom.exe" doctor --json` có `ok: true`, `gatewayOnline: true`, `validationOk: true`, `plugin.upToDate: true`, `hub.inSync: true`, `cli.inSync: true` (trên `agy-byom >= v1.5.13` khi có `agy` CLI; chỉ `cli.inSync: false` nếu dùng bản `< v1.5.13` đã xóa tay `customModelsConfig` hoặc chế độ App-only không có `agy` CLI), `userEnv: true`.
4. `pwsh -Command "agy models"` trả exit `0` và thấy đủ `byom/<model>-<effort>` (mỗi model × 4 mức `low/medium/high/xhigh`).
5. Test streaming tool-call theo `:streamGenerateContent?alt=sse` với ít nhất 1 model nhẹ (vd. `claude-haiku-4-5-20251001`) đạt `STATUS=200 HAS_FUNCTION_CALL=True`:
   ```powershell
   $body = @{
     contents = @(@{ role = "user"; parts = @(@{ text = "Call get_time now." }) })
     tools = @(@{
       functionDeclarations = @(@{
         name = "get_time"
         description = "Get the current time."
         parameters = @{ type = "OBJECT"; properties = @{} }
       })
     })
   } | ConvertTo-Json -Depth 10
   $resp = Invoke-WebRequest `
     -Uri "http://127.0.0.1:24180/v1beta/models/claude-haiku-4-5-20251001:streamGenerateContent?alt=sse" `
     -Method Post -ContentType "application/json" -Body $body -TimeoutSec 60
   Write-Output "STATUS=$($resp.StatusCode) HAS_FUNCTION_CALL=$($resp.Content -match '"functionCall"')"
   ```
6. Báo cáo ngắn gọn kết quả (không lộ API key), kèm gợi ý `/advisor byom/<model>-high,gemini-4-neon-high,inherit` nếu muốn dùng cho Review Gate.
````
