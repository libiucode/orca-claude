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
    if ([int]$Port -lt 1 -or [int]$Port -gt 65535) { throw "Invalid tunnel port" }
    # Keep user paths (including spaces and quotes) as data in the child process.
    $Parameters = @{
        Ssh = $SshExe
        Log = $LogPath
        Port = [int]$Port
        Target = $script:OrcaFleetHost
        Key = $script:OrcaFleetSshKey
        Known = $script:OrcaFleetKnownHosts
    } | ConvertTo-Json -Compress
    $Payload = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($Parameters))
    $WatchdogCode = @'
$ErrorActionPreference = 'Continue'
$settings = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PAYLOAD__')) | ConvertFrom-Json
$exe = $settings.Ssh
$log = $settings.Log
$port = $settings.Port
$forward = "127.0.0.1:$($port):127.0.0.1:$port"
$sshArguments = @(
    '-N','-T','-F','none','-o','IdentitiesOnly=yes','-o','ForwardAgent=no',
    '-o','BatchMode=yes','-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=10',
    '-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3','-o','TCPKeepAlive=yes',
    '-o','IPQoS=af21 af21','-o','Compression=no','-o','StrictHostKeyChecking=yes',
    '-o',('UserKnownHostsFile="' + $settings.Known.Replace('\','/') + '"'),
    '-i',$settings.Key,'-L',$forward,$settings.Target
)
while ($true) {
    Add-Content -LiteralPath $log -Value "[$(Get-Date -Format s)] starting SSH on 127.0.0.1:$port"
    & $exe @sshArguments *>> $log
    Start-Sleep -Seconds 3
}
'@
    $WatchdogCode = $WatchdogCode.Replace('__PAYLOAD__', $Payload)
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
