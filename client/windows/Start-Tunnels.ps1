<#
.SYNOPSIS
    Start independent per-port auto-reconnecting SSH loopback tunnels on Windows.
.DESCRIPTION
    Launches one hidden background PowerShell watchdog per port so a packet loss or burst
    on one node never causes Head-of-Line (HoL) blocking on the other nodes.
#>
[CmdletBinding()]
param(
    [string]$ConfigPath = (Join-Path $env:USERPROFILE ".config\orca-claude\config.ps1")
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

if (-not (Test-Path $ConfigPath)) {
    Write-Error "配置文件不存在: $ConfigPath (请先运行 install-windows.ps1)"
    exit 1
}

. $ConfigPath

$ConfigDir = Split-Path -Parent $ConfigPath
$LogDir = Join-Path $ConfigDir "logs"
$PidFile = Join-Path $ConfigDir "tunnels.json"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

# Stop any previously tracked watchdogs first to avoid duplicate port binds
$StopScript = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) "Stop-Tunnels.ps1"
if (Test-Path $StopScript) {
    & $StopScript -ConfigPath $ConfigPath -Quiet
}

$SshExe = (Get-Command ssh.exe -ErrorAction Stop).Source
$Records = @()

foreach ($Port in $script:OrcaFleetPorts) {
    $LogPath = Join-Path $LogDir "tunnel-$Port.log"
    $WatchdogCode = @"
`$ErrorActionPreference = 'Continue'
while (`$true) {
    `$ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    Add-Content -Path '$LogPath' -Value "[`$ts] starting ssh tunnel 127.0.0.1:$Port"
    & '$SshExe' -N -T `
        -o BatchMode=yes `
        -o ExitOnForwardFailure=yes `
        -o ConnectTimeout=10 `
        -o ServerAliveInterval=15 `
        -o ServerAliveCountMax=3 `
        -o TCPKeepAlive=yes `
        -o 'IPQoS=af21 af21' `
        -o Compression=no `
        -o StrictHostKeyChecking=yes `
        -o 'UserKnownHostsFile=$($script:OrcaFleetKnownHosts)' `
        -i '$($script:OrcaFleetSshKey)' `
        -L "127.0.0.1:${Port}:127.0.0.1:${Port}" `
        '$($script:OrcaFleetHost)' *>> '$LogPath'
    Start-Sleep -Seconds 3
}
"@
    $Encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($WatchdogCode))
    $Proc = Start-Process -FilePath "powershell.exe" `
        -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-EncodedCommand", $Encoded) `
        -PassThru
    $Records += [PSCustomObject]@{
        port = [int]$Port
        watchdog_pid = $Proc.Id
        log = $LogPath
    }
}

$Json = $Records | ConvertTo-Json -Depth 3
[System.IO.File]::WriteAllText($PidFile, $Json, [System.Text.UTF8Encoding]::new($false))

Start-Sleep -Seconds 3
Write-Host "=== Windows 独立 SSH 隧道状态 ===" -ForegroundColor Cyan
foreach ($Port in $script:OrcaFleetPorts) {
    $Listening = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if ($Listening) {
        Write-Host ("  127.0.0.1:{0,-5}  LISTEN (PID={1})" -f $Port, $Listening[0].OwningProcess) -ForegroundColor Green
    } else {
        Write-Host ("  127.0.0.1:{0,-5}  STARTING/DOWN (查看日志: {1})" -f $Port, (Join-Path $LogDir "tunnel-$Port.log")) -ForegroundColor Yellow
    }
}
