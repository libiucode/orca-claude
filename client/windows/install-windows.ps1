# Forward named PowerShell parameters, including switches.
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
if (-not $BundleDir) {
    $BundleDir = Read-Host "请输入已验证的设备包解压目录"
    if (-not $BundleDir) { throw "Bundle directory required" }
    $PSBoundParameters['BundleDir'] = $BundleDir
}
& (Join-Path $PSScriptRoot "install-bundle.ps1") @PSBoundParameters
