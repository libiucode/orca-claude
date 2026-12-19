<#
.SYNOPSIS
    Non-interactive one-line bundle installer for native Windows 10/11 PowerShell (Zero WSL).
.DESCRIPTION
    Run inside an extracted bundle created by scripts/pack-client.sh:
      powershell -ExecutionPolicy Bypass -File .\install-bundle.ps1

    Automatically performs:
      1. Installs dedicated SSH private key and locks NTFS ACL via icacls (removes inheritance).
      2. Writes %USERPROFILE%\.config\orca-claude\config.ps1 and installs orca-claude CLI to PATH.
      3. Registers logon Scheduled Task (OrcaClaudeFleetTunnels) and starts per-port SSH tunnels.
      4. Auto-pairs remote Orca environment(s) when local `orca` CLI is installed (friendly skip if absent).
      5. Configures UsageHub cusage reporter if bundle enables UsageHub and Node.js is available.
      6. Runs `orca-claude doctor` and prints the green/red acceptance report.
#>
[CmdletBinding()]
param(
    [string]$BundleDir = "",
    [ValidateSet("", "single", "docker-fleet")]
    [string]$Mode = "",
    [string]$ConfigDir = (Join-Path $env:USERPROFILE ".config\orca-claude"),
    [string]$InstallDir = (Join-Path $env:USERPROFILE ".local\bin\orca-claude"),
    [switch]$SkipTunnels,
    [switch]$SkipPair,
    [switch]$SkipCusage,
    [switch]$SkipDoctor,
    [switch]$NoPathEdit,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
[Console]::InputEncoding  = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding           = [System.Text.UTF8Encoding]::new($false)

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ([string]::IsNullOrWhiteSpace($BundleDir)) {
    if (Test-Path (Join-Path $ScriptDir "config.ps1")) {
        $BundleDir = $ScriptDir
    } elseif (Test-Path (Join-Path (Split-Path -Parent $ScriptDir) "config.ps1")) {
        $BundleDir = Split-Path -Parent $ScriptDir
    } else {
        Write-Error "无法找到接入包 config.ps1，请使用 -BundleDir 指定解压目录。"
        exit 1
    }
}

$BundleConfig = Join-Path $BundleDir "config.ps1"
$BundleKey    = Join-Path $BundleDir "keys\id_ed25519"
if (-not (Test-Path $BundleConfig)) { Write-Error "缺少 $BundleConfig"; exit 1 }
if (-not (Test-Path $BundleKey))    { Write-Error "缺少 $BundleKey"; exit 1 }

# Defaults overridden by bundle config.ps1
$script:OrcaFleetMode       = "single"
$script:OrcaFleetHost       = ""
$script:OrcaFleetRemoteDir  = "/opt/orca-fleet"
$script:OrcaFleetPorts      = @(16768)
$script:OrcaSingleEnvName   = "us-claude-1"
$script:OrcaUsageHubPort    = ""
$script:OrcaCliCommand      = "orca"

. $BundleConfig

if (-not [string]::IsNullOrWhiteSpace($Mode)) {
    if ($Mode -ne $script:OrcaFleetMode) { throw "Bundle mode mismatch" }
}
if ([string]::IsNullOrWhiteSpace($script:OrcaFleetHost)) {
    Write-Error "config.ps1 中未配置 OrcaFleetHost。"
    exit 1
}

if ($script:OrcaFleetMode -notin @("docker-fleet","single")) { throw "Unknown bundle mode" }
if ($script:OrcaFleetMode -eq "docker-fleet") {
    if ($script:OrcaFleetHost -cnotmatch '^orcatunnel@([a-zA-Z0-9][a-zA-Z0-9.-]*)$') { throw "Tunnel role required" }
    $target = $script:OrcaFleetHost.Split("@")[1]
    $opsHost = (Get-Content -Raw -LiteralPath (Join-Path $BundleDir "ops-endpoint")).Trim()
    if ($opsHost -cne "orcaops@$target") { throw "Invalid operations endpoint" }
    $opsKey = Join-Path $BundleDir "keys\ops"
    if ((Get-FileHash $opsKey).Hash -eq (Get-FileHash $BundleKey).Hash) { throw "Separate keys required" }
    $pinned = Join-Path $BundleDir "known_hosts"
    & ssh-keygen.exe -F $target -f $pinned | & ssh-keygen.exe -l -f - | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Missing verified host key for this server" }
    if (Get-Command py.exe -ErrorAction SilentlyContinue) { & py.exe -3 -I -c "import sys; assert sys.version_info >= (3,9)" }
    else { & python.exe -I -c "import sys; assert sys.version_info >= (3,9)" }
    if ($LASTEXITCODE -ne 0) { throw "Python 3.9+ required" }
    if (-not (Get-Command icacls.exe -ErrorAction SilentlyContinue)) { throw "NTFS ACL support required" }
    $SkipCusage = $true
}

$WinSrcDir = Join-Path $BundleDir "client\windows"
if (-not (Test-Path (Join-Path $WinSrcDir "orca-claude.ps1"))) {
    $WinSrcDir = $ScriptDir
}

$LogDir     = Join-Path $ConfigDir "logs"
$KeyDst     = Join-Path $ConfigDir "id_ed25519"
$KnownHosts = Join-Path $ConfigDir "known_hosts"
$ConfigFile = Join-Path $ConfigDir "config.ps1"

if ($DryRun) {
    Write-Host "=== DRY-RUN: install-bundle.ps1 ===" -ForegroundColor Cyan
    Write-Host "  BundleDir  : $BundleDir"
    Write-Host "  Mode       : $($script:OrcaFleetMode)"
    Write-Host "  Host       : $($script:OrcaFleetHost)"
    Write-Host "  Ports      : $($script:OrcaFleetPorts -join ', ')"
    Write-Host "  ConfigDir  : $ConfigDir"
    Write-Host "  InstallDir : $InstallDir"
    Write-Host "DRY_RUN_OK"
    exit 0
}

Write-Host "=== orca-claude Windows 一键接入安装 (mode=$($script:OrcaFleetMode)) ===" -ForegroundColor Cyan

# Check prerequisites
foreach ($tool in @("ssh.exe", "git.exe")) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        Write-Host "WARN: 未检测到 $tool，部分功能可能受限。" -ForegroundColor Yellow
    }
}

# 1. Install private key & lock NTFS ACL via icacls
Write-Host "[1/6] 安装 SSH 私钥并使用 icacls 加固 NTFS 权限..."
New-Item -ItemType Directory -Force -Path $ConfigDir, $LogDir, $InstallDir | Out-Null
if ($script:OrcaFleetMode -eq "docker-fleet") {
    & icacls.exe $ConfigDir /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)(F)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Cannot protect configuration directory" }
}
Copy-Item -Force $BundleKey $KeyDst
if (Test-Path "$BundleKey.pub") {
    Copy-Item -Force "$BundleKey.pub" "$KeyDst.pub"
}
if (Get-Command "icacls.exe" -ErrorAction SilentlyContinue) {
    & icacls.exe $KeyDst /inheritance:r /grant:r "$($env:USERNAME):(R)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Cannot protect tunnel key" }
}

$BundleKh = Join-Path $BundleDir "known_hosts"
$HasHostKey = $false
if (Test-Path $BundleKh) {
    $ValidLines = Get-Content $BundleKh | Where-Object { $_ -and ($_ -notmatch "^\s*#") }
    if ($ValidLines.Count -gt 0) {
        Copy-Item -Force $BundleKh $KnownHosts
        $HasHostKey = $true
    }
}
if (-not $HasHostKey -and $script:OrcaFleetMode -eq "docker-fleet") { throw "Host key required" }
if (-not $HasHostKey) {
    $HostOnly = if ($script:OrcaFleetHost.Contains("@")) { $script:OrcaFleetHost.Split("@")[1] } else { $script:OrcaFleetHost }
    if ((-not $SkipTunnels) -and (Get-Command "ssh-keyscan.exe" -ErrorAction SilentlyContinue)) {
        Write-Host "  正在扫描并固定服务器指纹 ($HostOnly)..."
        $ScanOut = & ssh-keyscan.exe -H -T 10 $HostOnly 2>$null
        if ($ScanOut) {
            [System.IO.File]::WriteAllText($KnownHosts, (($ScanOut -join "`n") + "`n"), [System.Text.UTF8Encoding]::new($false))
        } elseif (Test-Path $BundleKh) {
            Copy-Item -Force $BundleKh $KnownHosts
        }
    } elseif (Test-Path $BundleKh) {
        Copy-Item -Force $BundleKh $KnownHosts
    }
}

if ($script:OrcaFleetMode -eq "docker-fleet") {
    $ops = Join-Path $ConfigDir "ops"
    Copy-Item -Force (Join-Path $BundleDir "keys\ops") $ops
    & icacls.exe $ops /inheritance:r /grant:r "$($env:USERNAME):(R)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Cannot protect operations key" }
    $profileJson = @{
        endpoint = (Get-Content -Raw -LiteralPath (Join-Path $BundleDir "ops-endpoint")).Trim()
        key = $ops
        known_hosts = $KnownHosts
        ports = @($script:OrcaFleetPorts)
    } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText((Join-Path $ConfigDir "isolated.json"),$profileJson,[System.Text.UTF8Encoding]::new($false))
    $SkipPair = $true
}

# 2. Write config.ps1 & install CLI scripts into User PATH
Write-Host "[2/6] 写入配置 ($ConfigFile) 并安装 orca-claude CLI..."
$PortsLiteral = (([int[]]$script:OrcaFleetPorts) -join ", ")
$Fields = [ordered]@{
    OrcaFleetMode = $script:OrcaFleetMode
    OrcaFleetHost = $script:OrcaFleetHost
    OrcaFleetSshKey = $KeyDst
    OrcaFleetKnownHosts = $KnownHosts
    OrcaFleetRemoteDir = $script:OrcaFleetRemoteDir
    OrcaSingleEnvName = $script:OrcaSingleEnvName
    OrcaUsageHubPort = $script:OrcaUsageHubPort
    OrcaCliCommand = $script:OrcaCliCommand
}
$ConfigLines = foreach ($entry in $Fields.GetEnumerator()) {
    '$script:' + $entry.Key + " = '" + ([string]$entry.Value).Replace("'","''") + "'"
}
$ConfigLines += '$script:OrcaFleetPorts = @(' + $PortsLiteral + ')'
$ConfigContent = $ConfigLines -join [Environment]::NewLine
[System.IO.File]::WriteAllText($ConfigFile, $ConfigContent, [System.Text.UTF8Encoding]::new($true))

foreach ($f in @("fleet_client.py", "fleet_snapshot.py")) {
    Copy-Item -Force (Join-Path (Split-Path -Parent $WinSrcDir) $f) (Join-Path $InstallDir $f)
}
foreach ($f in @("orca-claude.ps1", "orca-claude.cmd", "Start-Tunnels.ps1", "Stop-Tunnels.ps1")) {
    $src = Join-Path $WinSrcDir $f
    if (Test-Path $src) {
        Copy-Item -Force $src (Join-Path $InstallDir $f)
    }
}

if (-not $NoPathEdit) {
    $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if (-not $UserPath) { $UserPath = "" }
    $Parts = $UserPath -split ";" | Where-Object { $_ -ne "" }
    if ($Parts -notcontains $InstallDir) {
        $NewPath = ($Parts + $InstallDir) -join ";"
        [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
        $env:Path = "$InstallDir;$env:Path"
        Write-Host "  已将 $InstallDir 添加到用户 PATH。" -ForegroundColor Green
    }
}

# 3. Register logon Scheduled Task & start per-port tunnels
if ($SkipTunnels) {
    Write-Host "[3/6] 已跳过隧道启动 (-SkipTunnels)"
} else {
    Write-Host "[3/6] 注册开机自启计划任务并启动持久化 SSH 隧道..."
    $TaskName = "OrcaClaudeFleetTunnels"
    $StartScript = Join-Path $InstallDir "Start-Tunnels.ps1"
    try {
        $Action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$StartScript`" -ConfigPath `"$ConfigFile`""
        $Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
        $Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0)
        Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null
        Write-Host "  已注册登录自启计划任务: $TaskName" -ForegroundColor Green
    } catch {
        Write-Host "  WARN: 注册计划任务失败 ($($_.Exception.Message))，将继续立即启动后台隧道。" -ForegroundColor Yellow
    }
    if (Test-Path $StartScript) {
        & $StartScript -ConfigPath $ConfigFile
    }
}

# 4. Auto-pair local Orca CLI if present
$CliPath = Join-Path $InstallDir "orca-claude.ps1"
if ($SkipPair) {
    Write-Host "[4/6] 已跳过自动配对 (-SkipPair)"
} elseif (Get-Command $script:OrcaCliCommand -ErrorAction SilentlyContinue) {
    Write-Host "[4/6] 检测到本地 $($script:OrcaCliCommand) CLI，正在自动配对..."
    if ($script:OrcaFleetMode -eq "single") {
        try {
            & $CliPath pair $script:OrcaSingleEnvName
        } catch {
            Write-Host "  WARN: 单节点自动配对未完成，稍后可手动运行: orca-claude pair $($script:OrcaSingleEnvName)" -ForegroundColor Yellow
        }
    } else {
        $HubPortInt = if ($script:OrcaUsageHubPort -match "^\d+$") { [int]$script:OrcaUsageHubPort } else { 0 }
        $NodePorts = @($script:OrcaFleetPorts | Where-Object { [int]$_ -ne $HubPortInt })
        for ($i = 1; $i -le $NodePorts.Count; $i++) {
            try {
                & $CliPath pair "claude-$i"
            } catch {
                Write-Host "  WARN: claude-$i 配对跳过，稍后可手动运行: orca-claude pair claude-$i" -ForegroundColor Yellow
            }
        }
    }
} else {
    Write-Host "[4/6] 未检测到本地 $($script:OrcaCliCommand) CLI，已友好跳过配对（安装 Orca 后执行: orca-claude pair）" -ForegroundColor Yellow
}

# 5. Optional UsageHub cusage configuration
$HubEnv = Join-Path $BundleDir "usage-hub.env"
if ($SkipCusage) {
    Write-Host "[5/6] 已跳过 UsageHub cusage 配置 (-SkipCusage)"
} elseif (Test-Path $HubEnv) {
    $HubUrl = ""; $HubToken = ""; $HubDev = $env:COMPUTERNAME
    foreach ($line in (Get-Content $HubEnv)) {
        if ($line -match '^USAGE_HUB_URL="?([^"]+)"?')    { $HubUrl = $Matches[1] }
        if ($line -match '^USAGE_HUB_TOKEN="?([^"]+)"?')  { $HubToken = $Matches[1] }
        if ($line -match '^USAGE_HUB_DEVICE="?([^"]+)"?') { $HubDev = $Matches[1] }
    }
    if ($HubUrl -and $HubToken -and ($HubToken -ne "REPLACE_WITH_INGEST_TOKEN")) {
        if (Get-Command "node.exe" -ErrorAction SilentlyContinue) {
            Write-Host "[5/6] 正在配置 Windows UsageHub reporter..."
            $PluginDir = Join-Path $env:USERPROFILE ".claude-usage-hub\plugin\scripts"
            New-Item -ItemType Directory -Force -Path $PluginDir | Out-Null
            $Reporter = Join-Path $PluginDir "usage-reporter.mjs"
            try {
                Invoke-WebRequest -UseBasicParsing -Headers @{ Authorization = "Bearer $HubToken" } -Uri "$($HubUrl.TrimEnd('/'))/plugin/usage-reporter.mjs" -OutFile $Reporter
                & node.exe $Reporter config --url $HubUrl --token $HubToken --device $HubDev
                & node.exe $Reporter sync --full
            } catch {
                Write-Host "  WARN: UsageHub 自动下载/同步未完成 ($($_.Exception.Message))" -ForegroundColor Yellow
            }
        } else {
            Write-Host "[5/6] 未检测到 Node.js，跳过 UsageHub reporter 配置（安装 Node.js 22+ 后可配置）。" -ForegroundColor Yellow
        }
    } else {
        Write-Host "[5/6] UsageHub 模板未填写有效 Token，跳过配置。"
    }
} else {
    Write-Host "[5/6] 未启用 UsageHub，跳过配置。"
}

# 6. Run orca-claude doctor
if ($SkipDoctor) {
    Write-Host "[6/6] 已跳过 doctor 验收 (-SkipDoctor)"
} elseif (Test-Path $CliPath) {
    Write-Host "[6/6] 正在执行 orca-claude doctor 验收体检..." -ForegroundColor Cyan
    $env:ORCA_CLAUDE_CONFIG = $ConfigFile
    & $CliPath doctor
}

Write-Host ""
Write-Host "=== Windows 安装流程结束 ===" -ForegroundColor Cyan
Write-Host "账号授权请由本人完成，详见 docs/SIGNIN_CHECKLIST.md。"
if ($script:OrcaFleetMode -eq "single") {
    Write-Host "  ssh $($script:OrcaFleetHost) `"su - coder -c 'claude auth login'`""
} else {
    Write-Host "  托管节点由管理员单独配置，日常设备无宿主机登录权限。"
}
