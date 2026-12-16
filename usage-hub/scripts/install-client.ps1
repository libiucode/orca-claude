<#
.SYNOPSIS
  Native Windows installer for the UsageHub Claude Code plugin and the `cusage` CLI.

.DESCRIPTION
  Downloads the plugin from your UsageHub, links it into %USERPROFILE%\.claude\skills\usage-hub,
  creates a `cusage` command, writes the client config with an owner-only ACL, runs the initial
  backfill sync, and optionally registers a Scheduled Task for periodic background sync.

  Credentials never appear as parameters or on any command line:
    * the ingest token is read from $env:USAGE_HUB_TOKEN, or prompted for as a SecureString;
    * the optional quota refresh secret is read from $env:USAGE_HUB_QUOTA_REFRESH_SECRET;
    * both are sent to the Hub as an HTTP header (in-process) and to `cusage config` via stdin.

.EXAMPLE
  $env:USAGE_HUB_TOKEN = '<token>'   # or omit it to be prompted
  powershell -ExecutionPolicy Bypass -File .\install-client.ps1 -Url https://hub.example.com -InstallDaemon
#>
#Requires -Version 5.1
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][ValidatePattern('^https?://')][string]$Url,
  [ValidatePattern('^(https?://.*)?$')][string]$FallbackUrl = '',
  [string]$Device = $env:COMPUTERNAME,
  [string]$Account = '',
  [switch]$InstallDaemon,
  [ValidateRange(1, 1440)][int]$SyncInterval = 5,
  [string]$OrcaCli = '',
  [switch]$NoInitialSync
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Write-Step([string]$Message) { Write-Host "[usage-hub] $Message" }

# TLS 1.2+ for Windows PowerShell 5.1 (PowerShell 7 already defaults to it).
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch { }

# --- Prerequisites ---------------------------------------------------------------------------
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { throw 'Node.js (>=18, recommended >=22.13) is required: https://nodejs.org/' }
$NodeBin = $nodeCmd.Source

# --- Credentials (never parameters) ----------------------------------------------------------
$Token = $env:USAGE_HUB_TOKEN
if ([string]::IsNullOrWhiteSpace($Token)) {
  $secure = Read-Host -AsSecureString -Prompt 'UsageHub ingest token'
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $Token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
$Token = "$Token".Trim()
if ($Token.Length -lt 16) { throw 'The UsageHub token is missing or too short (>= 16 chars).' }
$QuotaSecret = "$($env:USAGE_HUB_QUOTA_REFRESH_SECRET)".Trim()

$HubBase = $Url.TrimEnd('/')
$InstallBase = Join-Path $env:USERPROFILE '.claude-usage-hub\plugin'
$BinDir = Join-Path $env:USERPROFILE '.claude-usage-hub\bin'
$Reporter = Join-Path $InstallBase 'scripts\usage-reporter.mjs'
foreach ($d in @("$InstallBase\.claude-plugin", "$InstallBase\hooks", "$InstallBase\scripts", $BinDir)) {
  New-Item -ItemType Directory -Force -Path $d | Out-Null
}

# --- Download (atomic per file, token only in an in-process header) --------------------------
function Get-PluginFile([string]$Name, [string]$Dest) {
  $tmp = "$Dest.download.$PID"
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "$HubBase/plugin/$Name" -Headers @{ Authorization = "Bearer $Token" } `
      -OutFile $tmp -TimeoutSec 120 -MaximumRedirection 0
    Move-Item -Force -Path $tmp -Destination $Dest
  } catch {
    Remove-Item -Force -ErrorAction SilentlyContinue -Path $tmp
    throw "Failed to download $Name from $HubBase ($($_.Exception.Message))"
  }
}

Write-Step "Downloading UsageHub plugin & CLI from $HubBase ..."
Get-PluginFile 'plugin.json' "$InstallBase\.claude-plugin\plugin.json"
Get-PluginFile 'hooks.json' "$InstallBase\hooks\hooks.json"
Get-PluginFile 'SKILL.md' "$InstallBase\SKILL.md"
Get-PluginFile 'usage-reporter.mjs' $Reporter
Get-PluginFile 'hook-sync.mjs' "$InstallBase\scripts\hook-sync.mjs"

# --- Link into Claude Code skills (directory junction: no admin / developer mode needed) ----
function Set-Junction([string]$Link, [string]$Target) {
  $parent = Split-Path -Parent $Link
  New-Item -ItemType Directory -Force -Path $parent | Out-Null
  if (Test-Path -LiteralPath $Link) {
    $item = Get-Item -LiteralPath $Link -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { $item.Delete() }
    else { throw "$Link exists and is not a link; move it away first." }
  }
  New-Item -ItemType Junction -Path $Link -Target $Target | Out-Null
}
Set-Junction (Join-Path $env:USERPROFILE '.claude\skills\usage-hub') $InstallBase
if (Test-Path (Join-Path $env:USERPROFILE '.ccpool-claude')) {
  Set-Junction (Join-Path $env:USERPROFILE '.ccpool-claude\skills\usage-hub') $InstallBase
}

# --- `cusage` command on the user PATH -------------------------------------------------------
$shim = "@echo off`r`n`"$NodeBin`" `"$Reporter`" %*`r`n"
[IO.File]::WriteAllText((Join-Path $BinDir 'cusage.cmd'), $shim, (New-Object Text.ASCIIEncoding))
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not $userPath) { $userPath = '' }
if (($userPath -split ';') -notcontains $BinDir) {
  [Environment]::SetEnvironmentVariable('Path', (($userPath.TrimEnd(';') + ";$BinDir").TrimStart(';')), 'User')
  Write-Step "Added $BinDir to your user PATH (open a new terminal to use 'cusage')."
}

# --- Client config: secrets via stdin, then owner-only ACL -----------------------------------
$cfgArgs = @($Reporter, 'config', '--url', $HubBase, '--device', $Device, '--secrets-stdin')
if ($FallbackUrl) { $cfgArgs += @('--fallback-url', $FallbackUrl.TrimEnd('/')) }
if ($Account) { $cfgArgs += @('--account', $Account) }
if (-not $OrcaCli) {
  $orca = Get-Command orca -ErrorAction SilentlyContinue
  if (-not $orca) { $orca = Get-Command orca-ide -ErrorAction SilentlyContinue }
  if ($orca) { $OrcaCli = $orca.Source }
}
if ($OrcaCli) { $cfgArgs += @('--orca-cli', $OrcaCli) }
$secretsJson = @{ token = $Token; quotaRefreshSecret = $QuotaSecret } | ConvertTo-Json -Compress
$secretsJson | & $NodeBin @cfgArgs
if ($LASTEXITCODE -ne 0) { throw 'cusage config failed.' }
$secretsJson = $null

$ConfigDir = if ($env:USAGE_HUB_CONFIG_DIR) { $env:USAGE_HUB_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.config\claude-usage-hub' }
$ConfigPath = Join-Path $ConfigDir 'config.json'

function Lock-OwnerOnly([string]$Target, [bool]$IsDirectory) {
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  if ($IsDirectory) {
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', $inherit, 'None', 'Allow')
  } else {
    $acl = New-Object Security.AccessControl.FileSecurity
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'Allow')
  }
  # Drop inherited ACEs (Users / Authenticated Users) and grant only the current user.
  $acl.SetAccessRuleProtection($true, $false)
  $acl.SetOwner($sid)
  $acl.AddAccessRule($rule)
  Set-Acl -LiteralPath $Target -AclObject $acl
}
Lock-OwnerOnly $ConfigDir $true
foreach ($f in Get-ChildItem -LiteralPath $ConfigDir -File -Force) { Lock-OwnerOnly $f.FullName $false }
Write-Step "Config locked to $([Security.Principal.WindowsIdentity]::GetCurrent().Name) only: $ConfigPath"

# --- Initial backfill (non-fatal: offline events are spooled for retry) ---------------------
if (-not $NoInitialSync) {
  Write-Step 'Running initial multi-provider historical backfill sync (Claude + Codex + Gemini)...'
  & $NodeBin $Reporter sync --full
  if ($LASTEXITCODE -ne 0) { Write-Warning "Initial sync did not complete (events spooled for retry; run 'cusage doctor')." }
}

# --- Optional background sync via Task Scheduler --------------------------------------------
if ($InstallDaemon) {
  Write-Step "Registering Scheduled Task 'UsageHub cusage sync' (every $SyncInterval min)..."
  $action = New-ScheduledTaskAction -Execute $NodeBin -Argument "`"$Reporter`" sync --quiet"
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $SyncInterval)
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -Hidden
  $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName 'UsageHub cusage sync' -Action $action -Trigger $trigger -Settings $settings `
    -Principal $principal -Description 'UsageHub incremental usage sync (no credentials stored in the task)' -Force | Out-Null
} else {
  Write-Step "Tip: Codex/Gemini have no Stop hook. Re-run with -InstallDaemon for background sync."
}

Write-Step 'Syncing live quotas of every callable account (orca account list --json)...'
& $NodeBin $Reporter quotas --sync *> $null
if ($LASTEXITCODE -ne 0) { Write-Step 'Note: quota sync skipped (Orca CLI not found?). Re-run with -OrcaCli <path>.' }

$Token = $null
$QuotaSecret = $null
Write-Step "Installed! Plugin auto-loads as 'usage-hub@skills-dir' in Claude Code; run 'cusage doctor' to verify."
