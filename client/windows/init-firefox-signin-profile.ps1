<#
.SYNOPSIS
    Initialize or maintain a clean, isolated Firefox ESR profile for manual sign-in.
.DESCRIPTION
    Compatible with Windows PowerShell 5.1 and PowerShell 7+. Zero external dependencies.
    Aligned with Claude-Cage v0.2.7-rc / PR #1831 & #1825:
      - Keeps vanilla Firefox native defaults (does NOT force-write artificial intl.*/
        WebRTC/HTTP3/TRR/startup.page overrides into user.js).
      - Writes minimal SOCKS5 proxy preferences to UTF-8 (no BOM) user.js ONLY when
        -SocksProxy or -SocksPort is explicitly provided.
      - Losslessly migrates legacy orca-claude v2.7 user.js / prefs.js overrides by
        exact key-value match while preserving cookies, sessions, and unrelated user prefs.
      - Detects WebDriver / Marionette / BiDi automation contamination in prefs.js / user.js
        and supports -CleanAutomation to strip frozen automation keys + extensions.lastAppBuildId.
      - Creates a user-only NTFS ACL profile directory (via icacls.exe) and prints one clean
        vanilla Firefox launch command. Never automates sign-in, never attaches debugging ports,
        never installs custom extensions, and never spoofs User-Agent.
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\client\windows\init-firefox-signin-profile.ps1
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\client\windows\init-firefox-signin-profile.ps1 -Dir "$env:USERPROFILE\.orca-claude\firefox-profiles\claude-1" -SocksProxy 127.0.0.1:1080
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\client\windows\init-firefox-signin-profile.ps1 -Dir "$env:USERPROFILE\.orca-claude\firefox-profiles\claude-1" -CleanAutomation
#>
[CmdletBinding()]
param(
    [string]$Dir = "",
    [string]$SocksProxy = "",
    [int]$SocksPort = 0,
    [string]$SocksHost = "127.0.0.1",
    [string]$Lang = "",
    [switch]$Migrate,
    [switch]$CleanAutomation,
    [switch]$Force,
    [switch]$Help,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ExtraArgs
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Show-Usage {
    $msg = @"
Usage: init-firefox-signin-profile.ps1 [options]

Initialize or maintain a clean, isolated Firefox ESR profile for manual sign-in.
By default, creates a user-only ACL profile directory with NO unnecessary user.js
overrides so Firefox keeps its natural native defaults.

Options:
  -Dir <profile_dir>        Target profile directory (default: new isolated dir under %USERPROFILE%\.orca-claude\firefox-profiles\)
  -SocksProxy <host:port>   Optional SOCKS5 proxy (e.g. 127.0.0.1:1080 or [::1]:1080); writes minimal SOCKS5 user.js
  -SocksPort <port>         Optional local SOCKS5 proxy port (1-65535; alternative to -SocksProxy)
  -SocksHost <host>         SOCKS5 proxy host when using -SocksPort (default: 127.0.0.1)
  -Migrate                  Explicitly run lossless v2.7 legacy user.js/prefs.js migration (also runs automatically)
  -CleanAutomation          Remove frozen WebDriver/Marionette/BiDi contamination prefs and clear extensions.lastAppBuildId
  -Lang <locale>            Deprecated (ignored; Firefox inherits natural locale from OS/env)
  -Force                    Replace existing user.js proxy block when writing minimal SOCKS5 config
  -Help                     Show this help message
"@
    Write-Host $msg
}

# Also support POSIX-style flags
if ($ExtraArgs -and $ExtraArgs.Count -gt 0) {
    $i = 0
    while ($i -lt $ExtraArgs.Count) {
        $arg = $ExtraArgs[$i]
        switch -Regex ($arg) {
            '^(-h|--help)$' {
                $Help = $true
                $i++
            }
            '^--force$' {
                $Force = $true
                $i++
            }
            '^--migrate$' {
                $Migrate = $true
                $i++
            }
            '^--clean-automation$' {
                $CleanAutomation = $true
                $i++
            }
            '^--dir$' {
                if ($i + 1 -ge $ExtraArgs.Count) { throw "Missing value for --dir" }
                $Dir = $ExtraArgs[$i + 1]
                $i += 2
            }
            '^--dir=(.+)$' {
                $Dir = $Matches[1]
                $i++
            }
            '^--socks-proxy$' {
                if ($i + 1 -ge $ExtraArgs.Count) { throw "Missing value for --socks-proxy" }
                $SocksProxy = $ExtraArgs[$i + 1]
                $i += 2
            }
            '^--socks-proxy=(.+)$' {
                $SocksProxy = $Matches[1]
                $i++
            }
            '^--socks-port$' {
                if ($i + 1 -ge $ExtraArgs.Count) { throw "Missing value for --socks-port" }
                $SocksPort = [int]$ExtraArgs[$i + 1]
                $i += 2
            }
            '^--socks-port=(\d+)$' {
                $SocksPort = [int]$Matches[1]
                $i++
            }
            '^--socks-host$' {
                if ($i + 1 -ge $ExtraArgs.Count) { throw "Missing value for --socks-host" }
                $SocksHost = $ExtraArgs[$i + 1]
                $i += 2
            }
            '^--socks-host=(.+)$' {
                $SocksHost = $Matches[1]
                $i++
            }
            '^--lang$' {
                if ($i + 1 -ge $ExtraArgs.Count) { throw "Missing value for --lang" }
                $Lang = $ExtraArgs[$i + 1]
                $i += 2
            }
            '^--lang=(.+)$' {
                $Lang = $Matches[1]
                $i++
            }
            default {
                Write-Error "Unknown argument: $arg"
                Show-Usage
                exit 2
            }
        }
    }
}

if ($Help) {
    Show-Usage
    exit 0
}

# Parse -SocksProxy HOST:PORT or [IPv6]:PORT
if (-not [string]::IsNullOrWhiteSpace($SocksProxy)) {
    if ($SocksProxy -match '^\[([^\]]+)\]:(\d+)$') {
        $SocksHost = $Matches[1]
        $SocksPort = [int]$Matches[2]
    } elseif ($SocksProxy -match '^([^:]+):(\d+)$') {
        $SocksHost = $Matches[1]
        $SocksPort = [int]$Matches[2]
    } else {
        Write-Error "Invalid -SocksProxy value (expected HOST:PORT): $SocksProxy"
        exit 2
    }
}

# Validate SocksHost
if ([string]::IsNullOrWhiteSpace($SocksHost) -or ($SocksHost -notmatch '^[A-Za-z0-9._:-]+$')) {
    Write-Error "Invalid -SocksHost value: $SocksHost"
    exit 2
}

# Validate SocksPort
if ($SocksPort -lt 0 -or $SocksPort -gt 65535) {
    Write-Error "-SocksPort must be between 1 and 65535"
    exit 2
}

if (-not [string]::IsNullOrWhiteSpace($Lang)) {
    Write-Warning "-Lang is deprecated; native Firefox defaults inherit natural locale from OS/env without writing intl.* user.js overrides."
}

# Resolve target profile directory
if ([string]::IsNullOrWhiteSpace($Dir)) {
    $stamp = (Get-Date).ToString("yyyyMMdd-HHmmss")
    $baseRoot = Join-Path $env:USERPROFILE ".orca-claude\firefox-profiles"
    $Dir = Join-Path $baseRoot "signin-$stamp-$PID"
}

if (Test-Path $Dir) {
    $dirItem = Get-Item -LiteralPath $Dir -Force
    if ($dirItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        Write-Error "Refusing to use reparse point / symlink profile directory: $Dir"
        exit 1
    }
} else {
    New-Item -ItemType Directory -Force -Path $Dir | Out-Null
}

# Restrict directory ACL strictly to current user (equivalent to POSIX 0700)
if (Get-Command "icacls.exe" -ErrorAction SilentlyContinue) {
    & icacls.exe $Dir /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" | Out-Null
}

$userJs = Join-Path $Dir "user.js"
$prefsJs = Join-Path $Dir "prefs.js"

foreach ($checkPath in @($userJs, $prefsJs)) {
    if (Test-Path $checkPath) {
        $item = Get-Item -LiteralPath $checkPath -Force
        if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
            Write-Error "Refusing to modify reparse point / symlink: $checkPath"
            exit 1
        }
    }
}

function Parse-PrefLine {
    param([string]$Line)
    $trimmed = $Line.Trim()
    if ($trimmed -match '^user_pref\s*\(\s*"([^"]+)"\s*,\s*(.+?)\s*\)\s*;?$') {
        return @{ Key = $Matches[1]; Val = $Matches[2].Trim() }
    }
    return $null
}

function Test-LegacyPref {
    param([string]$Key, [string]$Val)
    if ($Key -eq "intl.accept_languages" -and ($Val -eq '"en-US,en"' -or $Val -eq '"en-US"')) { return $true }
    if ($Key -eq "intl.locale.requested" -and $Val -eq '"en-US"') { return $true }
    if ($Key -eq "media.peerconnection.enabled" -and $Val -eq "false") { return $true }
    if ($Key -eq "network.http.http3.enable" -and $Val -eq "false") { return $true }
    if ($Key -eq "network.trr.mode" -and $Val -eq "5") { return $true }
    if ($Key -eq "browser.startup.page" -and $Val -eq "0") { return $true }
    if ($Key -eq "signon.rememberSignons" -and $Val -eq "false") { return $true }
    if ($Key -eq "browser.shell.checkDefaultBrowser" -and $Val -eq "false") { return $true }
    if ($Key -eq "network.dns.disablePrefetch" -and $Val -eq "true") { return $true }
    return $false
}

function Test-AutomationPref {
    param([string]$Key, [string]$Val)
    if ($Key -eq "remote.prefs.recommended.applied" -and $Val -eq "true") { return $true }
    if ($Key -eq "focusmanager.testmode" -and $Val -eq "true") { return $true }
    if ($Key -eq "marionette.port") { return $true }
    if ($Key -eq "marionette.log.level") { return $true }
    if ($Key -eq "remote.active-protocols") { return $true }
    if ($Key -eq "remote.enabled" -and $Val -eq "true") { return $true }
    if ($Key -eq "extensions.enabledScopes" -and $Val -eq "5") { return $true }
    if ($Key -eq "extensions.autoDisableScopes" -and $Val -eq "10") { return $true }
    if ($Key -eq "extensions.webextensions.restrictedDomains" -and $Val -eq '""') { return $true }
    return $false
}

$proxyKeys = @(
    "network.proxy.type",
    "network.proxy.socks",
    "network.proxy.socks_port",
    "network.proxy.socks_version",
    "network.proxy.socks_remote_dns",
    "network.proxy.no_proxies_on",
    "network.proxy.failover_direct"
)

$legacyHeaders = @(
    '// Clean isolated Firefox ESR sign-in profile generated by orca-claude',
    '// Manual sign-in only: no debugging ports, no automation extensions, no UA spoofing.',
    '// Minimal SOCKS5 proxy configuration generated by orca-claude',
    '// Manual sign-in only: native Firefox defaults preserved, zero debugging ports, zero UA spoofing.'
)

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

function Write-AtomicProtectedFile {
    param([string]$TargetPath, [string]$Content)
    $parentDir = Split-Path -Parent $TargetPath
    $baseName = Split-Path -Leaf $TargetPath
    $tmpPath = Join-Path $parentDir ".$baseName.tmp.$PID"
    try {
        [System.IO.File]::WriteAllText($tmpPath, $Content, $utf8NoBom)
        if (Get-Command "icacls.exe" -ErrorAction SilentlyContinue) {
            & icacls.exe $tmpPath /inheritance:r /grant:r "$($env:USERNAME):(F)" | Out-Null
        }
        Move-Item -LiteralPath $tmpPath -Destination $TargetPath -Force
        if (Get-Command "icacls.exe" -ErrorAction SilentlyContinue) {
            & icacls.exe $TargetPath /inheritance:r /grant:r "$($env:USERNAME):(F)" | Out-Null
        }
    } finally {
        if (Test-Path $tmpPath) {
            Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue
        }
    }
}

function Process-PrefFile {
    param(
        [string]$FilePath,
        [bool]$IsUserJs,
        [bool]$DoCleanAuto,
        [bool]$StripProxy
    )
    $stats = @{
        DetectedAuto = [System.Collections.Generic.List[string]]::new()
        LegacyRemoved = 0
        AutoRemoved = 0
        BuildIdRemoved = 0
        ProxyRemoved = 0
    }
    if (-not (Test-Path $FilePath)) {
        return $stats
    }
    $rawLines = [System.IO.File]::ReadAllLines($FilePath)
    $outLines = [System.Collections.Generic.List[string]]::new()
    $keptMeaningful = 0

    foreach ($line in $rawLines) {
        $trimmed = $line.Trim()
        if ($IsUserJs -and ($legacyHeaders -contains $trimmed)) {
            $stats.LegacyRemoved++
            continue
        }
        $parsed = Parse-PrefLine -Line $line
        if ($null -ne $parsed) {
            $k = $parsed.Key
            $v = $parsed.Val
            if (Test-AutomationPref -Key $k -Val $v) {
                if (-not $stats.DetectedAuto.Contains($k)) {
                    $stats.DetectedAuto.Add($k)
                }
                if ($DoCleanAuto) {
                    $stats.AutoRemoved++
                    continue
                }
            }
            if (Test-LegacyPref -Key $k -Val $v) {
                $stats.LegacyRemoved++
                continue
            }
            if ($DoCleanAuto -and $k -eq "extensions.lastAppBuildId") {
                $stats.BuildIdRemoved++
                continue
            }
            if ($StripProxy -and ($proxyKeys -contains $k)) {
                $stats.ProxyRemoved++
                continue
            }
            $keptMeaningful++
            $outLines.Add($line)
            continue
        }
        if (-not [string]::IsNullOrWhiteSpace($trimmed)) {
            $keptMeaningful++
        }
        $outLines.Add($line)
    }

    $changed = ($stats.LegacyRemoved -gt 0) -or ($stats.AutoRemoved -gt 0) -or ($stats.BuildIdRemoved -gt 0) -or ($stats.ProxyRemoved -gt 0)
    if ($changed) {
        if ($IsUserJs -and $keptMeaningful -eq 0) {
            Remove-Item -LiteralPath $FilePath -Force
        } else {
            $content = ($outLines -join "`n") + "`n"
            Write-AtomicProtectedFile -TargetPath $FilePath -Content $content
        }
    }
    return $stats
}

$wantSocks = ($SocksPort -gt 0)
$pStats = Process-PrefFile -FilePath $prefsJs -IsUserJs $false -DoCleanAuto ([bool]$CleanAutomation) -StripProxy $false
$uStats = Process-PrefFile -FilePath $userJs -IsUserJs $true -DoCleanAuto ([bool]$CleanAutomation) -StripProxy $wantSocks

$autoDetected = [System.Collections.Generic.List[string]]::new()
foreach ($k in $pStats.DetectedAuto) { if (-not $autoDetected.Contains($k)) { $autoDetected.Add($k) } }
foreach ($k in $uStats.DetectedAuto) { if (-not $autoDetected.Contains($k)) { $autoDetected.Add($k) } }

$totalLegacyRemoved = $pStats.LegacyRemoved + $uStats.LegacyRemoved
$totalAutoRemoved = $pStats.AutoRemoved + $uStats.AutoRemoved
$clearedBuildCache = (($pStats.BuildIdRemoved + $uStats.BuildIdRemoved) -gt 0)

if ($autoDetected.Count -gt 0) {
    $autoCsv = ($autoDetected -join ",")
    if ($CleanAutomation) {
        Write-Host "INFO: cleaned WebDriver/automation contamination keys: $autoCsv"
    } else {
        Write-Warning "WebDriver/automation contamination detected in profile ($autoCsv). Re-run with -CleanAutomation to clean without resetting cookies/sessions."
    }
}

$userJsStatus = "none"
if ($wantSocks) {
    $lines = [System.Collections.Generic.List[string]]::new()
    if ((Test-Path $userJs) -and (-not $Force)) {
        $existing = [System.IO.File]::ReadAllText($userJs).TrimEnd()
        if (-not [string]::IsNullOrWhiteSpace($existing)) {
            $lines.Add($existing)
            $lines.Add("")
        }
    }
    $lines.Add('// Minimal SOCKS5 proxy configuration generated by orca-claude')
    $lines.Add('// Manual sign-in only: native Firefox defaults preserved, zero debugging ports, zero UA spoofing.')
    $lines.Add('user_pref("network.proxy.type", 1);')
    $lines.Add("user_pref(""network.proxy.socks"", ""$SocksHost"");")
    $lines.Add("user_pref(""network.proxy.socks_port"", $SocksPort);")
    $lines.Add('user_pref("network.proxy.socks_version", 5);')
    $lines.Add('user_pref("network.proxy.socks_remote_dns", true);')
    $lines.Add('user_pref("network.proxy.no_proxies_on", "");')
    $lines.Add('user_pref("network.proxy.failover_direct", false);')

    $content = ($lines -join "`n") + "`n"
    Write-AtomicProtectedFile -TargetPath $userJs -Content $content
    $userJsStatus = $userJs
} elseif (Test-Path $userJs) {
    $userJsStatus = "$userJs (user-preserved)"
}

Write-Host "PROFILE_DIR=$Dir"
Write-Host "USER_JS=$userJsStatus"
Write-Host "PREF_MODE=native-default"
if ($totalLegacyRemoved -gt 0 -or $Migrate) {
    Write-Host "LEGACY_PREFS_REMOVED=$totalLegacyRemoved"
}
if ($autoDetected.Count -gt 0) {
    Write-Host ("AUTOMATION_POLLUTION=" + ($autoDetected -join ","))
}
if ($CleanAutomation) {
    Write-Host "AUTOMATION_CLEANED=$totalAutoRemoved"
    Write-Host ("CLEARED_EXT_BUILD_CACHE=" + ($(if ($clearedBuildCache) { 1 } else { 0 })))
}
if ($wantSocks) {
    Write-Host "SOCKS5_PROXY=${SocksHost}:${SocksPort} (remote_dns=true, failover_direct=false)"
}
Write-Host ""
Write-Host "Launch vanilla Firefox ESR manually (account owner completes sign-in directly):"
Write-Host "firefox --no-remote --profile `"$Dir`""
