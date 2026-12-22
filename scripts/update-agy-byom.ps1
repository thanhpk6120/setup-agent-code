[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [switch]$ForceRestart,
    [switch]$SkipUpdate,
    [string]$GatewayUrl = "http://127.0.0.1:24180"
)

$ErrorActionPreference = 'Stop'
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
    $PSNativeCommandUseErrorActionPreference = $false
}
try {
    $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    [Console]::OutputEncoding = $OutputEncoding
} catch {
}

if ($CheckOnly -and ($SkipUpdate -or $ForceRestart)) {
    throw "Tham so -CheckOnly khong the dung chung voi -SkipUpdate hoac -ForceRestart."
}

function Invoke-NativeCaptured {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @()
    )
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $FilePath
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    if ($psi.PSObject.Properties.Name -contains 'ArgumentList') {
        foreach ($arg in $Arguments) {
            [void]$psi.ArgumentList.Add($arg)
        }
    } else {
        $escaped = $Arguments | ForEach-Object {
            if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
        }
        $psi.Arguments = ($escaped -join ' ')
    }

    $proc = [System.Diagnostics.Process]::new()
    $proc.StartInfo = $psi
    [void]$proc.Start()
    $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
    $stderrTask = $proc.StandardError.ReadToEndAsync()
    $proc.WaitForExit()

    return [PSCustomObject]@{
        ExitCode = $proc.ExitCode
        StdOut   = $stdoutTask.GetAwaiter().GetResult()
        StdErr   = $stderrTask.GetAwaiter().GetResult()
    }
}

function Resolve-ByomVbsInfo {
    $startupDir = [Environment]::GetFolderPath('Startup')
    $vbsPath = Join-Path $startupDir "agy-byom.vbs"
    if (-not (Test-Path -LiteralPath $vbsPath)) {
        throw "Khong tim thay Startup VBS: $vbsPath"
    }
    $content = Get-Content -LiteralPath $vbsPath -Raw
    if ($content -notmatch '(?i)agy-byom\.exe' -or $content -notmatch '(?i)\bserve\b') {
        throw "Noi dung Startup VBS khong khop (thieu agy-byom.exe hoac serve): $vbsPath"
    }

    # VBScript escapes quotes inside strings as ""
    $exePath = $null
    if ($content -match '(?i)""([^"]+?agy-byom\.exe)""') {
        $exePath = $Matches[1]
    } elseif ($content -match '(?i)"([^"]+?agy-byom\.exe)"') {
        $exePath = $Matches[1]
    } elseif ($content -match '(?i)([A-Za-z]:\\[^\r\n"]+agy-byom\.exe)') {
        $exePath = $Matches[1]
    }

    if (-not $exePath) {
        throw "Khong trich xuat duoc duong dan agy-byom.exe tu Startup VBS: $vbsPath"
    }
    $exePath = [Environment]::ExpandEnvironmentVariables($exePath.Trim())
    if (-not (Test-Path -LiteralPath $exePath)) {
        throw "Duong dan agy-byom.exe trong Startup VBS khong ton tai: $exePath (tu $vbsPath)"
    }

    return [PSCustomObject]@{
        VbsPath = $vbsPath
        ExePath = $exePath
    }
}

function Get-ByomServeProcesses {
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'agy-byom.exe'" -ErrorAction SilentlyContinue
    if (-not $procs) {
        return @()
    }
    return @($procs | Where-Object { $_.CommandLine -and ($_.CommandLine -match '(?i)\bserve\b') })
}

$vbsInfo = Resolve-ByomVbsInfo
$vbsPath = $vbsInfo.VbsPath
$byomExe = $vbsInfo.ExePath
$serveProcs = Get-ByomServeProcesses
$servePids = if ($serveProcs.Count -gt 0) { ($serveProcs | ForEach-Object { $_.ProcessId }) -join ', ' } else { 'none' }

$shouldRestart = $false

if (-not $SkipUpdate) {
    $checkRes = Invoke-NativeCaptured -FilePath $byomExe -Arguments @('update', '--check', '--json')
    if ($checkRes.ExitCode -ne 0) {
        throw "Lenh 'agy-byom update --check --json' that bai (exit $($checkRes.ExitCode)). StdErr: $($checkRes.StdErr.Trim()) StdOut: $($checkRes.StdOut.Trim())"
    }
    $checkText = $checkRes.StdOut.Trim()
    try {
        $check = $checkText | ConvertFrom-Json
    } catch {
        throw "Khong the parse JSON tu 'agy-byom update --check --json': $checkText (StdErr: $($checkRes.StdErr.Trim()))"
    }
    if (-not $check.ok) {
        throw "Kiem tra cap nhat khong thanh cong: $checkText"
    }

    $currentVer = $check.currentVersion
    $latestVer = $check.latestVersion
    $updateAvailable = [bool]$check.updateAvailable

    if ($CheckOnly) {
        Write-Host "Current version : v$currentVer"
        Write-Host "Latest version  : v$latestVer"
        Write-Host "Update available: $updateAvailable"
        Write-Host "Binary          : $byomExe"
        Write-Host "Startup VBS     : $vbsPath"
        Write-Host "Serve PID(s)    : $servePids"
        exit 0
    }

    if ($updateAvailable) {
        Write-Host "Dang cap nhat agy-byom: v$currentVer -> v$latestVer ..."
        $updateRes = Invoke-NativeCaptured -FilePath $byomExe -Arguments @('update', '--yes', '--json')
        if ($updateRes.ExitCode -ne 0) {
            throw "Lenh 'agy-byom update --yes --json' that bai (exit $($updateRes.ExitCode)). StdErr: $($updateRes.StdErr.Trim()) StdOut: $($updateRes.StdOut.Trim())"
        }
        $updateText = $updateRes.StdOut.Trim()
        try {
            $updateResult = $updateText | ConvertFrom-Json
            if ($null -ne $updateResult.ok -and -not [bool]$updateResult.ok) {
                throw "Cap nhat that bai: $updateText"
            }
        } catch {
            if ($_.Exception.Message -like "Cap nhat that bai:*") {
                throw
            }
            throw "Khong the parse JSON ket qua update: $updateText (StdErr: $($updateRes.StdErr.Trim()))"
        }
        Write-Host "Cap nhat thanh cong."
        $shouldRestart = $true
    } elseif (-not $ForceRestart) {
        if ($serveProcs.Count -eq 0) {
            Write-Host "agy-byom da o ban moi nhat (v$currentVer) nhung chua co tien trinh serve. Se khoi dong bang VBS."
            $shouldRestart = $true
        } else {
            Write-Host "agy-byom da o ban moi nhat (v$currentVer). Serve PID(s): $servePids. Khong can restart."
            exit 0
        }
    }
}

if ($SkipUpdate -or $ForceRestart) {
    $shouldRestart = $true
}

if (-not $shouldRestart) {
    exit 0
}

# Re-query serve processes right before stopping (update --yes may restart or spawn a new PID)
$serveProcs = Get-ByomServeProcesses
if ($serveProcs.Count -gt 0) {
    $servePids = ($serveProcs | ForEach-Object { $_.ProcessId }) -join ', '
    Write-Host "Dang dung tien trinh agy-byom serve (PID: $servePids)..."
    foreach ($proc in $serveProcs) {
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    }
    $stopDeadline = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $stopDeadline) {
        $remaining = Get-ByomServeProcesses
        if ($remaining.Count -eq 0) {
            break
        }
        foreach ($proc in $remaining) {
            Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
        }
        Start-Sleep -Milliseconds 250
    }
    $remaining = Get-ByomServeProcesses
    if ($remaining.Count -gt 0) {
        $remPids = ($remaining | ForEach-Object { $_.ProcessId }) -join ', '
        throw "Khong the dung hoan toan tien trinh agy-byom serve con lai (PID: $remPids)."
    }
}

Write-Host "Dang khoi dong lai qua VBS (tach khoi Job Object): $vbsPath"
$launchCmd = 'wscript.exe "' + $vbsPath + '"'
$createResult = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $launchCmd }
if (-not $createResult -or $createResult.ReturnValue -ne 0) {
    $code = if ($createResult) { $createResult.ReturnValue } else { 'null' }
    throw "Khong the khoi chay VBS qua Win32_Process.Create (ReturnValue: $code)."
}

$healthUrl = ($GatewayUrl.TrimEnd('/')) + '/v1beta/models'
$deadline = (Get-Date).AddSeconds(15)
$healthy = $false
$newProcs = @()

while ((Get-Date) -lt $deadline) {
    $newProcs = Get-ByomServeProcesses
    if ($newProcs.Count -gt 0) {
        try {
            $null = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 3
            $healthy = $true
            break
        } catch {
        }
    }
    Start-Sleep -Milliseconds 500
}

$versionRes = Invoke-NativeCaptured -FilePath $byomExe -Arguments @('--version')
$versionOut = ($versionRes.StdOut + ' ' + $versionRes.StdErr).Trim()
$newPids = if ($newProcs.Count -gt 0) { ($newProcs | ForEach-Object { $_.ProcessId }) -join ', ' } else { 'none' }

if (-not $healthy) {
    throw "Restart qua VBS chua dat health-check tai $healthUrl trong 15s (Version: $versionOut, Serve PID(s): $newPids)."
}

Write-Host "Version    : $versionOut"
Write-Host "Serve PID  : $newPids"
Write-Host "Startup VBS: $vbsPath"
Write-Host "Health     : OK ($healthUrl)"
exit 0
