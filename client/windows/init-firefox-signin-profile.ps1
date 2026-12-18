<#
.SYNOPSIS
    Initialize a clean, isolated Firefox ESR profile with anti-leak user.js for manual sign-in.
.DESCRIPTION
    Compatible with Windows PowerShell 5.1 and PowerShell 7+. Zero external dependencies.
    Creates a user-only NTFS ACL profile directory (via icacls.exe), writes UTF-8 (no BOM)
    user.js with strict anti-leak preferences, and prints one clean vanilla Firefox launch
    command. Never automates sign-in, never attaches debugging ports, never installs custom
    extensions, and never spoofs User-Agent.
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\client\windows\init-firefox-signin-profile.ps1 -SocksPort 1080
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\client\windows\init-firefox-signin-profile.ps1 -Dir "$env:USERPROFILE\.orca-claude\firefox-profiles\claude-1" -SocksPort 1080 -Lang en-US -Force
#>
[CmdletBinding()]
param(
    [string]$Dir = "",
    [int]$SocksPort = 0,
    [string]$SocksHost = "127.0.0.1",
    [string]$Lang = "en-US",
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

Initialize a clean, isolated Firefox ESR profile for manual sign-in.

Options:
  -Dir <profile_dir>      Target profile directory (default: new isolated dir under %USERPROFILE%\.orca-claude\firefox-profiles\)
  -SocksPort <port>       Optional local SOCKS5 proxy port (1-65535, e.g. 1080)
  -SocksHost <host>       SOCKS5 proxy host (default: 127.0.0.1)
  -Lang <locale>          Preferred locale tag (default: en-US -> emits paired "en-US,en")
  -Force                  Overwrite an existing user.js in -Dir
  -Help                   Show this help message
"@
    Write-Host $msg
}

# Also support POSIX-style --dir / --socks-port / --socks-host / --lang / --force flags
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
            '^--dir$' {
                if ($i + 1 -ge $ExtraArgs.Count) { throw "Missing value for --dir" }
                $Dir = $ExtraArgs[$i + 1]
                $i += 2
            }
            '^--dir=(.+)$' {
                $Dir = $Matches[1]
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

# Normalize and validate Lang -> paired "<lang>,<base>"
$langClean = ($Lang -replace '_', '-' -replace '\s+', '')
if ([string]::IsNullOrWhiteSpace($langClean) -or ($langClean -notmatch '^[A-Za-z0-9,-]+$')) {
    Write-Error "Invalid -Lang value: $Lang"
    exit 2
}
$primaryLocale = ($langClean -split ',')[0]
if ([string]::IsNullOrWhiteSpace($primaryLocale)) {
    Write-Error "Invalid -Lang value: $Lang"
    exit 2
}
if ($langClean.Contains(',')) {
    $acceptLanguages = $langClean
} elseif ($primaryLocale.Contains('-')) {
    $baseLang = ($primaryLocale -split '-')[0]
    $acceptLanguages = "$primaryLocale,$baseLang"
} else {
    $acceptLanguages = $primaryLocale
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
if (Test-Path $userJs) {
    $fileItem = Get-Item -LiteralPath $userJs -Force
    if ($fileItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        Write-Error "Refusing to overwrite reparse point / symlink: $userJs"
        exit 1
    }
    if (-not $Force) {
        Write-Error "$userJs already exists (re-run with -Force to overwrite)"
        exit 1
    }
}

$lines = [System.Collections.Generic.List[string]]::new()
$lines.Add('// Clean isolated Firefox ESR sign-in profile generated by orca-claude')
$lines.Add('// Manual sign-in only: no debugging ports, no automation extensions, no UA spoofing.')
$lines.Add("user_pref(""intl.accept_languages"", ""$acceptLanguages"");")
$lines.Add("user_pref(""intl.locale.requested"", ""$primaryLocale"");")
$lines.Add('user_pref("media.peerconnection.enabled", false);')
$lines.Add('user_pref("network.http.http3.enable", false);')
$lines.Add('user_pref("network.trr.mode", 5);')
$lines.Add('user_pref("signon.rememberSignons", false);')
$lines.Add('user_pref("browser.shell.checkDefaultBrowser", false);')

if ($SocksPort -gt 0) {
    $lines.Add('user_pref("network.proxy.type", 1);')
    $lines.Add("user_pref(""network.proxy.socks"", ""$SocksHost"");")
    $lines.Add("user_pref(""network.proxy.socks_port"", $SocksPort);")
    $lines.Add('user_pref("network.proxy.socks_version", 5);')
    $lines.Add('user_pref("network.proxy.socks_remote_dns", true);')
    $lines.Add('user_pref("network.proxy.no_proxies_on", "");')
    $lines.Add('user_pref("network.proxy.failover_direct", false);')
    $lines.Add('user_pref("network.dns.disablePrefetch", true);')
}

$content = ($lines -join "`n") + "`n"
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$tmpJs = Join-Path $Dir ".user.js.tmp.$PID"
try {
    [System.IO.File]::WriteAllText($tmpJs, $content, $utf8NoBom)
    if (Get-Command "icacls.exe" -ErrorAction SilentlyContinue) {
        & icacls.exe $tmpJs /inheritance:r /grant:r "$($env:USERNAME):(F)" | Out-Null
    }
    Move-Item -LiteralPath $tmpJs -Destination $userJs -Force
    if (Get-Command "icacls.exe" -ErrorAction SilentlyContinue) {
        & icacls.exe $userJs /inheritance:r /grant:r "$($env:USERNAME):(F)" | Out-Null
    }
} finally {
    if (Test-Path $tmpJs) {
        Remove-Item -LiteralPath $tmpJs -Force -ErrorAction SilentlyContinue
    }
}

Write-Host "PROFILE_DIR=$Dir"
Write-Host "USER_JS=$userJs"
Write-Host "ACCEPT_LANGUAGES=$acceptLanguages"
if ($SocksPort -gt 0) {
    Write-Host "SOCKS5_PROXY=${SocksHost}:${SocksPort} (remote_dns=true, failover_direct=false)"
}
Write-Host ""
Write-Host "Launch vanilla Firefox ESR manually (account owner completes sign-in directly):"
Write-Host "firefox --no-remote --profile `"$Dir`""
