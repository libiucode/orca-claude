<#
.SYNOPSIS
    Stop all Windows per-port SSH tunnel watchdogs and their child ssh.exe processes.
#>
[CmdletBinding()]
param(
    [string]$ConfigPath = (Join-Path $env:USERPROFILE ".config\orca-claude\config.ps1"),
    [switch]$Quiet
)

$ErrorActionPreference = "SilentlyContinue"
$ConfigDir = Split-Path -Parent $ConfigPath
$PidFile = Join-Path $ConfigDir "tunnels.json"

function Stop-ProcessTree([int]$ParentPid) {
    $Children = Get-CimInstance Win32_Process -Filter "ParentProcessId=$ParentPid" -ErrorAction SilentlyContinue
    foreach ($c in $Children) {
        Stop-ProcessTree -ParentPid $c.ProcessId
    }
    Stop-Process -Id $ParentPid -Force -ErrorAction SilentlyContinue
}

if (Test-Path $PidFile) {
    try {
        $Items = Get-Content -Raw $PidFile | ConvertFrom-Json
        if ($Items -isnot [System.Array]) { $Items = @($Items) }
        foreach ($it in $Items) {
            if ($it.watchdog_pid) {
                Stop-ProcessTree -ParentPid ([int]$it.watchdog_pid)
            }
        }
    } catch { }
    Remove-Item -Force $PidFile -ErrorAction SilentlyContinue
}

if (-not $Quiet) {
    Write-Host "已停止全部 orca-claude Windows 后台 SSH 隧道。" -ForegroundColor Green
}
