<#
.SYNOPSIS
    Native Windows PowerShell CLI for the isolated multi-account Orca + Claude fleet.
.DESCRIPTION
    Zero WSL/bash dependency. Compatible with Windows PowerShell 5.1 and PowerShell 7+.
    Reads configuration from %USERPROFILE%\.config\orca-claude\config.ps1 (created by
    install-windows.ps1). Supports status, pick, board, repos, runs, run (--stream),
    push, pull, work/go, dispatch, result, and tunnels start|stop|status on managed nodes.
#>
[CmdletBinding()]
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$CliArgs
)

$ErrorActionPreference = "Stop"
[Console]::InputEncoding  = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding           = [System.Text.UTF8Encoding]::new($false)

$ScriptDir   = Split-Path -Parent $MyInvocation.MyCommand.Path
$ConfigDir   = Join-Path $env:USERPROFILE ".config\orca-claude"
$ConfigFile  = if ($env:ORCA_CLAUDE_CONFIG) { $env:ORCA_CLAUDE_CONFIG } else { Join-Path $ConfigDir "config.ps1" }
if ($env:ORCA_CLAUDE_CONFIG) { $ConfigDir = Split-Path -Parent ([IO.Path]::GetFullPath($ConfigFile)) }
$JournalDir  = Join-Path $env:USERPROFILE ".orca-claude"
$JournalFile = Join-Path $JournalDir "journal.tsv"

$script:OrcaClaudeVersion   = "2.9.0"
$script:OrcaFleetMode       = if ($env:ORCA_FLEET_MODE) { $env:ORCA_FLEET_MODE } else { "docker-fleet" }
$script:OrcaFleetHost       = $env:ORCA_FLEET_HOST
$script:OrcaFleetSshKey     = Join-Path $ConfigDir "id_ed25519"
$script:OrcaFleetKnownHosts = Join-Path $ConfigDir "known_hosts"
$script:OrcaFleetRemoteDir  = "/opt/orca-fleet"
$script:OrcaFleetPorts      = @(16768, 16769, 16770, 16771, 16772)
$script:OrcaSingleEnvName   = if ($env:ORCA_SINGLE_ENV_NAME) { $env:ORCA_SINGLE_ENV_NAME } else { "us-claude-1" }
$script:OrcaInstancePrefix  = if ($env:ORCA_INSTANCE_PREFIX) { $env:ORCA_INSTANCE_PREFIX } elseif ($env:INSTANCE_PREFIX) { $env:INSTANCE_PREFIX } else { "orca" }
$script:OrcaWorkspaceDir    = if ($env:ORCA_CONTAINER_WORKSPACE_DIR) { $env:ORCA_CONTAINER_WORKSPACE_DIR } elseif ($env:CONTAINER_WORKSPACE_DIR) { $env:CONTAINER_WORKSPACE_DIR } else { "/home/coder/workspaces" }
$script:OrcaRelayMountDir   = if ($env:ORCA_RELAY_MOUNT_DIR) { $env:ORCA_RELAY_MOUNT_DIR } elseif ($env:RELAY_MOUNT_DIR) { $env:RELAY_MOUNT_DIR } else { "/srv/relay" }
$script:OrcaUsageHubPort    = if ($env:ORCA_USAGE_HUB_PORT) { $env:ORCA_USAGE_HUB_PORT } else { "" }
$script:OrcaCliCommand      = "orca"

if (Test-Path $ConfigFile) {
    . $ConfigFile
}
if ($script:OrcaFleetMode -eq "single" -and (-not (Test-Path $ConfigFile)) -and (-not $env:ORCA_FLEET_PORTS)) {
    $script:OrcaFleetPorts = @(16768)
}

function Show-Usage {
    if ($script:OrcaFleetMode -eq "docker-fleet") {
        Write-Output "Managed CLI requires Python 3.9+. Use status, board, doctor, pick, run, dispatch, work, fanout, push, pull --run-id, result --run-id, repos, runs or tunnels. Results are never merged automatically."
        return
    }
    $msg = @"
Usage: orca-claude <command> [args]

Daily commands (Native Windows PowerShell, Zero WSL):
  work|go [local-dir] [options] "<prompt>"   Push -> smart pick -> run -> pull to local branch
    Options: --repo <name> --wip --force --auto-merge --no-pull --stream --model <m>
             --effort <lvl> --prefer <claude-N> --exclude <a,b> --dry-run --json
  run [options] "<prompt>"                   Run remote Claude with auto 5H/7D rate-limit failover
    Options: --repo <name> --stream --model <m> --effort <lvl> --permission-mode <mode>
             --prefer <claude-N> --exclude <a,b> --pick-mode <interactive|batch>
             --prompt <text> --prompt-file <path> --json --quiet
  dispatch [options] "<spec>"                Pick best idle node & launch Orca supervised worker
    Options: --repo <name> --sync [dir] --wip --force --spec <text> --keep-open --json --dry-run
  capabilities [--json]                      Print CLI protocol version, modes, operations & preflight capabilities (local, zero SSH)
  status [--check-egress] [--check-rtt] [--json]
                                             Show local split tunnels + remote single/fleet status
  doctor [--json]                            Run end-to-end health & delivery acceptance checklist
                                             ([PASS]/[WARN]/[FAIL]/[SKIP] for config/ACL, SSH, tunnels,
                                             remote runtime, Orca pairing, UsageHub, and egress preflight)
  egress-check [--preflight] [--check-doh] [--geoip-host-fallback] [--lock-baseline] [--check-split] [--node <claude-N>] [--json] [--mask-ip]
                                             Run pre-node/pre-signin preflight (geo+DoH+SNI split-routing+TZ) or baseline guard
  board [--json]                             One screen: tunnels + status + recent runs + journal
  pick [--repo <name>] [--mode interactive|batch] [--prefer <x>] [--exclude <x>] [--json]
  repos [--json]                             List repos synced in /git-relay
  runs [limit] [--json]                      Show recent auto-failover execution history
  push [dir] [--repo <name>] [--wip] [--force]
  pull [dir] [--repo <name>] [--ref <ref>] [--branch <branch>] [--merge]
  pair <claude-N>                            Pair remote node into local Windows Orca
  cooldown <set|set-until|warmup|clear|list> ...
  handoff --from <src> --repo <name> [--to <dst>] [--json]
  tunnels <start|stop|status>                Manage local per-port Windows SSH tunnels

Config: $ConfigFile  (run client\windows\install-windows.ps1 to initialize)
Note  : Windows OpenSSH does not support Unix ControlMaster; for 7x faster CLI mux use WSL2.
"@
    Write-Host $msg
}

function Assert-Configured {
    if ([string]::IsNullOrWhiteSpace($script:OrcaFleetHost)) {
        Write-Error "未配置 ORCA_FLEET_HOST。请先运行 client\windows\install-windows.ps1 创建 $ConfigFile"
        exit 1
    }
    if (-not (Test-Path $script:OrcaFleetSshKey)) {
        Write-Error "SSH 私钥不存在: $($script:OrcaFleetSshKey)"
        exit 1
    }
    if (-not (Test-Path $script:OrcaFleetKnownHosts)) {
        Write-Error "known_hosts 不存在: $($script:OrcaFleetKnownHosts)"
        exit 1
    }
}

function Quote-Sh([string]$s) {
    if ($null -eq $s) { return "''" }
    return "'" + ($s -replace "'", "'`"'`"'") + "'"
}

function Get-SshArgs {
    return @(
        "-i", $script:OrcaFleetSshKey,
        "-o", "UserKnownHostsFile=$($script:OrcaFleetKnownHosts)",
        "-o", "StrictHostKeyChecking=yes",
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=10",
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3",
        "-o", "IPQoS=af21 af21",
        "-o", "Compression=no"
    )
}

function Get-GitSshCommand {
    $k = $script:OrcaFleetSshKey -replace "\\", "/"
    $kh = $script:OrcaFleetKnownHosts -replace "\\", "/"
    return "ssh -i `"$k`" -o UserKnownHostsFile=`"$kh`" -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=10"
}

function Invoke-Remote([string]$RemoteCmd, [string]$StdinText = $null, [switch]$Capture) {
    Assert-Configured
    $sshArgs = (Get-SshArgs) + @($script:OrcaFleetHost, $RemoteCmd)
    if ($Capture) {
        if ($null -ne $StdinText) {
            $out = $StdinText | & ssh.exe @sshArgs
        } else {
            $out = & ssh.exe @sshArgs
        }
        return [PSCustomObject]@{ ExitCode = $LASTEXITCODE; Output = ($out -join "`n") }
    }
    if ($null -ne $StdinText) {
        $StdinText | & ssh.exe @sshArgs
    } else {
        & ssh.exe @sshArgs
    }
    return [PSCustomObject]@{ ExitCode = $LASTEXITCODE; Output = "" }
}

function Show-TunnelStatus {
    $up = @()
    foreach ($p in $script:OrcaFleetPorts) {
        $conn = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $p -State Listen -ErrorAction SilentlyContinue
        if ($conn) { $up += "127.0.0.1:$p" }
    }
    if ($up.Count -gt 0) {
        Write-Host ("=== Local Windows Split SSH Tunnels: {0} ===" -f ($up -join " "))
    } else {
        Write-Host "=== Local Windows Split SSH Tunnels: DOWN! (run: orca-claude tunnels start) ===" -ForegroundColor Yellow
    }
}

function Add-Journal([string]$Kind, [string]$Repo, [string]$Dir, [string]$Ref, [string]$EnvName, [string]$Branch, [string]$Sha, [string]$Status) {
    try {
        New-Item -ItemType Directory -Force -Path $JournalDir | Out-Null
        $ts = (Get-Date).ToString("yyyy-MM-ddTHH:mm:ss")
        $line = "$ts`t$Kind`t$Repo`t$Dir`t$Ref`t$EnvName`t$Branch`t$Sha`t$Status"
        Add-Content -Path $JournalFile -Value $line -Encoding UTF8
    } catch { }
}

function Resolve-LocalRepo([string]$Dir, [string]$ExplicitName) {
    if (-not (Test-Path $Dir)) { throw "Directory not found: $Dir" }
    $top = (& git.exe -C $Dir rev-parse --show-toplevel 2>$null)
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($top)) {
        throw "'$Dir' is not a Git repository."
    }
    $top = $top.Trim()
    & git.exe -C $top rev-parse --verify HEAD *> $null
    if ($LASTEXITCODE -ne 0) { throw "Repository '$top' has no commits yet." }
    $name = if ($ExplicitName) { $ExplicitName } else { Split-Path -Leaf $top }
    if ($name -notmatch "^[A-Za-z0-9._-]+$") {
        throw "Invalid repo name '$name' (use --repo <safe-name>)."
    }
    return [PSCustomObject]@{ Top = $top; Name = $name }
}

function Invoke-GitRelay([string]$TopDir, [string[]]$GitArgs) {
    $prev = $env:GIT_SSH_COMMAND
    try {
        $env:GIT_SSH_COMMAND = Get-GitSshCommand
        & git.exe -C $TopDir @GitArgs
        return $LASTEXITCODE
    } finally {
        $env:GIT_SSH_COMMAND = $prev
    }
}

function Cmd-Push([string[]]$SubArgs) {
    $dir = "."; $repoName = ""; $wip = $false; $force = $false
    for ($i = 0; $i -lt $SubArgs.Count; $i++) {
        switch ($SubArgs[$i]) {
            "--repo"  { $repoName = $SubArgs[++$i] }
            "--wip"   { $wip = $true }
            "--force" { $force = $true }
            default   { $dir = $SubArgs[$i] }
        }
    }
    $r = Resolve-LocalRepo $dir $repoName
    $top = $r.Top; $name = $r.Name
    $curBranch = (& git.exe -C $top rev-parse --abbrev-ref HEAD).Trim()
    if ($curBranch -eq "HEAD") { $curBranch = "detached" }
    $pushRef = (& git.exe -C $top rev-parse HEAD).Trim()

    $trackedDirty = (& git.exe -C $top status --porcelain --untracked-files=no)
    if ($wip -and $trackedDirty) {
        $tmpIdx = [System.IO.Path]::GetTempFileName()
        $realIdx = (& git.exe -C $top rev-parse --git-path index).Trim()
        if (-not [System.IO.Path]::IsPathRooted($realIdx)) { $realIdx = Join-Path $top $realIdx }
        if (Test-Path $realIdx) { Copy-Item -Force $realIdx $tmpIdx }
        $prevIdx = $env:GIT_INDEX_FILE
        try {
            $env:GIT_INDEX_FILE = $tmpIdx
            & git.exe -C $top add -u
            $tree = (& git.exe -C $top write-tree).Trim()
            $pushRef = (& git.exe -C $top commit-tree $tree -p HEAD -m "wip(orca-claude): snapshot on $curBranch").Trim()
        } finally {
            $env:GIT_INDEX_FILE = $prevIdx
            Remove-Item -Force $tmpIdx -ErrorAction SilentlyContinue
        }
        [Console]::Error.WriteLine("[orca-claude push] Packing tracked edits ($($pushRef.Substring(0,7)))...")
    }

    $relayDir = "$($script:OrcaFleetRemoteDir)/git-relay"
    $remoteBare = "$relayDir/$name.git"
    $remoteUrl = "$($script:OrcaFleetHost):$remoteBare"

    $initCmd = "mkdir -p $relayDir && if [ ! -d '$remoteBare' ]; then git init --bare '$remoteBare' >/dev/null && git --git-dir='$remoteBare' symbolic-ref HEAD refs/heads/fleet/latest && chown -R 1001:1001 '$remoteBare'; fi; git --git-dir='$remoteBare' rev-parse -q --verify refs/heads/fleet/latest 2>/dev/null || true"
    $res = Invoke-Remote $initCmd -Capture
    if ($res.ExitCode -ne 0) { exit $res.ExitCode }
    $remoteSha = ($res.Output -split "`n" | Select-Object -Last 1).Trim()
    $lastMine = (& git.exe -C $top rev-parse -q --verify "refs/us-fleet/last-push/$name" 2>$null)
    if ($lastMine) { $lastMine = $lastMine.Trim() }

    if ($remoteSha -and (-not $force) -and ($remoteSha -ne $lastMine)) {
        & git.exe -C $top cat-file -e "${remoteSha}^{commit}" 2>$null
        if ($LASTEXITCODE -ne 0) {
            Invoke-GitRelay $top @("fetch", "-q", $remoteUrl, "refs/heads/fleet/latest:refs/remotes/us-fleet/latest") | Out-Null
        }
        & git.exe -C $top merge-base --is-ancestor $remoteSha $pushRef 2>$null
        if ($LASTEXITCODE -ne 0) {
            [Console]::Error.WriteLine("ERROR: Remote '$name' (fleet/latest @ $($remoteSha.Substring(0,7))) has unpulled commits! Run 'orca-claude pull' or pass --force.")
            exit 2
        }
    }

    $rc = Invoke-GitRelay $top @("push", "-q", "--force", $remoteUrl, "${pushRef}:refs/heads/fleet/latest", "${pushRef}:refs/heads/local/${curBranch}")
    if ($rc -ne 0) { exit $rc }
    & git.exe -C $top update-ref "refs/us-fleet/last-push/$name" $pushRef | Out-Null

    $shortSha = (& git.exe -C $top rev-parse --short $pushRef).Trim()
    $subj = (& git.exe -C $top log -1 --pretty=%s $pushRef).Trim()
    $metaCmd = "find '$remoteBare' ! -uid 1001 -exec chown 1001:1001 {} + && python3 -c 'import json,os,sys,time,datetime; meta={""repo"":sys.argv[1],""last_writer"":""win-local"",""source_branch"":sys.argv[2],""sha"":sys.argv[3],""full_sha"":sys.argv[4],""subject"":sys.argv[5],""updated_at"":datetime.datetime.utcnow().strftime(""%Y-%m-%dT%H:%M:%SZ""),""updated_ts"":int(time.time())}; p=""$relayDir/""+sys.argv[1]+"".sync.json""; open(p,""w"").write(json.dumps(meta,indent=2,ensure_ascii=False)+""\n""); os.chown(p,1001,1001)' $(Quote-Sh $name) $(Quote-Sh $curBranch) $(Quote-Sh $shortSha) $(Quote-Sh $pushRef) $(Quote-Sh $subj)"
    Invoke-Remote $metaCmd | Out-Null

    Write-Host "PUSH_OK: $name ($curBranch @ $shortSha) -> /git-relay (fleet/latest)"
    return [PSCustomObject]@{ Top = $top; Name = $name; Sha = $pushRef; Branch = $curBranch }
}

function Cmd-Pull([string[]]$SubArgs) {
    $dir = "."; $repoName = ""; $doMerge = $false; $ref = "fleet/latest"; $lbranch = ""
    for ($i = 0; $i -lt $SubArgs.Count; $i++) {
        switch ($SubArgs[$i]) {
            "--repo"   { $repoName = $SubArgs[++$i] }
            "--merge"  { $doMerge = $true }
            "--ref"    { $ref = $SubArgs[++$i] }
            "--branch" { $lbranch = $SubArgs[++$i] }
            default    { $dir = $SubArgs[$i] }
        }
    }
    $r = Resolve-LocalRepo $dir $repoName
    $top = $r.Top; $name = $r.Name
    $ref = $ref -replace "^refs/heads/", ""
    if (-not $lbranch) {
        $lbranch = if ($ref -eq "fleet/latest") { "us-fleet-latest" } else { "us-fleet/" + ($ref.Split("/")[-1]) }
    }
    $remoteUrl = "$($script:OrcaFleetHost):$($script:OrcaFleetRemoteDir)/git-relay/$name.git"
    $tracking = "refs/remotes/us-fleet/$ref"
    $rc = Invoke-GitRelay $top @("fetch", "-q", "--force", $remoteUrl, "refs/heads/${ref}:${tracking}")
    if ($rc -ne 0) { Write-Error "Could not fetch '$name' (refs/heads/$ref)."; exit 1 }
    $fetchedSha = (& git.exe -C $top rev-parse $tracking).Trim()
    $curBranch = (& git.exe -C $top rev-parse --abbrev-ref HEAD).Trim()
    if ($curBranch -ne $lbranch) { & git.exe -C $top branch -f $lbranch $tracking | Out-Null }
    $ahead = [int]((& git.exe -C $top rev-list --count "HEAD..$fetchedSha").Trim())
    $shortSha = (& git.exe -C $top rev-parse --short $fetchedSha).Trim()
    if ($ahead -eq 0) {
        Write-Host "ALREADY_UP_TO_DATE: $name local HEAD already includes $ref ($shortSha)."
        return
    }
    Write-Host "PULL_OK: fetched $ahead new commit(s) ($name @ $shortSha) -> branch $lbranch"
    & git.exe -C $top log --oneline "HEAD..$fetchedSha"
    if ($doMerge) {
        $dirty = (& git.exe -C $top status --porcelain --untracked-files=no)
        if ($dirty) { Write-Error "Working tree dirty; commit/stash before --merge (branch '$lbranch' is safe)."; exit 2 }
        & git.exe -C $top merge --no-edit $fetchedSha
        if ($LASTEXITCODE -ne 0) {
            & git.exe -C $top merge --abort 2>$null
            Write-Error "Merge conflict; aborted cleanly. Resolve manually: git merge $lbranch"
            exit 2
        }
        Write-Host "MERGED_OK: merged $ref ($shortSha) into '$curBranch'."
    }
}

function Cmd-Run([string[]]$SubArgs) {
    $promptText = ""; $promptFile = ""; $remoteArgs = @(); $pos = @()
    $valueFlags = @("--repo","--git-url","--prefer","--exclude","--model","--effort","--permission-mode","--max-attempts","--timeout-sec","--progress","--heartbeat-sec","--abort-grace-sec","--retry-abort-after","--first-event-timeout-sec","--pick-mode")
    $boolFlags  = @("--json","--quiet","--stream","--no-latest")
    for ($i = 0; $i -lt $SubArgs.Count; $i++) {
        $a = $SubArgs[$i]
        if ($a -eq "--prompt") { $promptText = $SubArgs[++$i] }
        elseif ($a -eq "--prompt-file") { $promptFile = $SubArgs[++$i] }
        elseif ($valueFlags -contains $a) { $remoteArgs += $a; $remoteArgs += $SubArgs[++$i] }
        elseif ($boolFlags -contains $a) { $remoteArgs += $a }
        elseif ($a -eq "-h" -or $a -eq "--help") { Show-Usage; exit 0 }
        else { $pos += $a }
    }
    if ($promptFile) { $promptText = Get-Content -Raw -Encoding UTF8 $promptFile }
    elseif (-not $promptText -and $pos.Count -gt 0) { $promptText = ($pos -join " ") }
    if ([string]::IsNullOrWhiteSpace($promptText)) {
        Write-Error "Prompt is empty. Usage: orca-claude run [options] `"<prompt>`""
        exit 1
    }
    $runner = if ($script:OrcaFleetMode -eq "single") { "single-run.sh" } else { "fleet-run.sh" }
    $cmd = "$($script:OrcaFleetRemoteDir)/bin/$runner --prompt-stdin"
    foreach ($ra in $remoteArgs) { $cmd += " " + (Quote-Sh $ra) }
    $r = Invoke-Remote $cmd -StdinText $promptText
    exit $r.ExitCode
}

function Cmd-Work([string[]]$SubArgs) {
    $dir = ""; $repo = ""; $wip = $false; $force = $false; $autoMerge = $false; $noPull = $false; $dry = $false; $json = $false
    $promptText = ""; $promptFile = ""; $runArgs = @(); $pos = @()
    $passVal = @("--model","--effort","--permission-mode","--prefer","--exclude","--max-attempts","--timeout-sec","--pick-mode","--progress","--heartbeat-sec")
    for ($i = 0; $i -lt $SubArgs.Count; $i++) {
        $a = $SubArgs[$i]
        switch ($a) {
            { $_ -in @("-C","--dir") } { $dir = $SubArgs[++$i] }
            "--repo" { $repo = $SubArgs[++$i] }
            "--wip" { $wip = $true }
            "--force" { $force = $true }
            { $_ -in @("--auto-merge","--merge") } { $autoMerge = $true }
            "--no-pull" { $noPull = $true }
            "--dry-run" { $dry = $true }
            "--json" { $json = $true }
            "--stream" { $runArgs += "--stream" }
            "--quiet" { $runArgs += "--quiet" }
            "--prompt" { $promptText = $SubArgs[++$i] }
            "--prompt-file" { $promptFile = $SubArgs[++$i] }
            { $passVal -contains $_ } { $runArgs += $a; $runArgs += $SubArgs[++$i] }
            default { $pos += $a }
        }
    }
    if (-not $dir -and $pos.Count -ge 1 -and (Test-Path $pos[0] -PathType Container)) {
        if ($pos.Count -ge 2 -or $promptText -or $promptFile) {
            $dir = $pos[0]
            $pos = if ($pos.Count -gt 1) { $pos[1..($pos.Count - 1)] } else { @() }
        }
    }
    if (-not $dir) { $dir = "." }
    if ($promptFile) { $promptText = Get-Content -Raw -Encoding UTF8 $promptFile }
    elseif (-not $promptText -and $pos.Count -gt 0) { $promptText = ($pos -join " ") }
    if ([string]::IsNullOrWhiteSpace($promptText)) { Write-Error "Prompt is empty."; exit 1 }

    $r = Resolve-LocalRepo $dir $repo
    if ($dry) {
        Write-Host "[dry-run] work repo=$($r.Name) dir=$($r.Top) wip=$wip autoMerge=$autoMerge"
        if ($json) { @{ ok = $true; dry_run = $true; repo = $r.Name } | ConvertTo-Json -Compress }
        return
    }

    $pushArgs = @($r.Top, "--repo", $r.Name)
    if ($wip) { $pushArgs += "--wip" }
    if ($force) { $pushArgs += "--force" }
    $pushed = Cmd-Push $pushArgs

    $runner = if ($script:OrcaFleetMode -eq "single") { "single-run.sh" } else { "fleet-run.sh" }
    $cmd = "$($script:OrcaFleetRemoteDir)/bin/$runner --prompt-stdin --json --repo $(Quote-Sh $r.Name)"
    foreach ($ra in $runArgs) { $cmd += " " + (Quote-Sh $ra) }
    $res = Invoke-Remote $cmd -StdinText $promptText -Capture
    $idx = $res.Output.IndexOf("{")
    $data = if ($idx -ge 0) { $res.Output.Substring($idx) | ConvertFrom-Json } else { $null }
    if (-not $data -or -not $data.ok) {
        if ($json -and $data) { Write-Output ($data | ConvertTo-Json -Depth 6) }
        else { Write-Error "Run failed: $($data.error) $($data.detail)" }
        if ($data -and $data.error -eq "all_accounts_exhausted") { exit 3 }
        exit 1
    }
    if (-not $json) { Write-Host $data.result }

    $lb = "-"
    if ($data.relay_sync -and $data.relay_sync.changed -and (-not $noPull)) {
        $lb = "us-fleet/" + (Get-Date -Format "yyyyMMdd-HHmmss")
        $pullArgs = @($r.Top, "--repo", $r.Name, "--ref", "runs/$($data.run_id)", "--branch", $lb)
        if ($autoMerge) { $pullArgs += "--merge" }
        Cmd-Pull $pullArgs
    }
    Add-Journal "work" $r.Name $r.Top "runs/$($data.run_id)" $data.final_env $lb ($data.relay_sync.sha) "ok"
    if ($json) {
        @{ ok = $true; run_id = $data.run_id; env = $data.final_env; local_branch = $lb; result = $data.result } | ConvertTo-Json -Depth 5
    }
}

function Cmd-Capabilities([string[]]$SubArgs) {
    $jsonMode = ($SubArgs -contains "--json")
    $curMode = if ($script:OrcaFleetMode -in @("single", "docker-fleet")) { $script:OrcaFleetMode } else { "docker-fleet" }
    $payload = [ordered]@{
        protocolVersion      = "1.0"
        version              = $script:OrcaClaudeVersion
        platform             = "windows"
        configuredMode       = $curMode
        modes                = @("single", "docker-fleet")
        operations           = @(
            "capabilities", "doctor", "status", "board", "work", "go", "run",
            "dispatch", "pair", "egress-check", "fanout", "pick", "push", "pull",
            "repos", "runs", "cooldown", "handoff", "tunnels"
        )
        preflightChecks      = @("egress", "doh", "split-routing", "doctor")
        usageHubSupported    = $true
        installBundleScripts = [ordered]@{
            unix     = "install-bundle.sh"
            windows  = "install-bundle.ps1"
            packager = "scripts/pack-client.sh"
        }
    }
    if ($curMode -eq "docker-fleet") {
        $payload.operations = @("capabilities","doctor","status","board","work","go","run","dispatch",
            "egress-check","fanout","pick","push","pull","result","repos","runs","tunnels")
        $payload.preflightChecks = @("firewall","sidecar","status","ready")
        $payload["protocol"] = "isolated/1"
        $payload["cross_account_handoff"] = $false
    }
    if ($jsonMode) {
        Write-Output ($payload | ConvertTo-Json -Depth 5)
    } else {
        Write-Host "=== orca-claude capabilities ===" -ForegroundColor Cyan
        Write-Host "  Protocol Version : 1.0"
        Write-Host "  CLI Version      : $($script:OrcaClaudeVersion)"
        Write-Host "  Platform         : windows (configured mode: $curMode)"
        Write-Host "  Modes            : single, docker-fleet"
        Write-Host "  Preflight Checks : egress, doh, split-routing, doctor"
        Write-Host "  UsageHub         : supported"
        Write-Host "  Bundle Scripts   : install-bundle.sh, install-bundle.ps1, scripts/pack-client.sh"
    }
}

function Cmd-Doctor([string[]]$SubArgs) {
    $jsonMode = ($SubArgs -contains "--json")
    $checks = @()
    $passC = 0; $warnC = 0; $failC = 0

    function Add-DocCheck([string]$Id, [string]$Status, [string]$Title, [string]$Detail, [string]$Hint = "") {
        if ($Status -eq "PASS") { $script:docPass++ }
        elseif ($Status -eq "WARN") { $script:docWarn++ }
        elseif ($Status -eq "SKIP") { $script:docSkip++ }
        else { $script:docFail++ }
        $script:docList += [PSCustomObject]@{
            id     = $Id
            status = $Status
            title  = $Title
            detail = $Detail
            hint   = $Hint
        }
    }
    $script:docPass = 0; $script:docWarn = 0; $script:docFail = 0; $script:docSkip = 0; $script:docList = @()

    # 1. Config & SSH key NTFS ACL check
    $cfgIssues = @()
    if ([string]::IsNullOrWhiteSpace($script:OrcaFleetHost)) { $cfgIssues += "OrcaFleetHost is empty" }
    if (-not (Test-Path $script:OrcaFleetSshKey)) {
        $cfgIssues += "SSH key missing ($($script:OrcaFleetSshKey))"
    } else {
        try {
            $acl = Get-Acl -Path $script:OrcaFleetSshKey -ErrorAction Stop
            $badRules = @($acl.Access | Where-Object {
                $_.AccessControlType -eq "Allow" -and
                $_.IdentityReference.Value -match "(Everyone|Users|Authenticated Users|BUILTIN\\Users)$"
            })
            if ($badRules.Count -gt 0) {
                $cfgIssues += "SSH key NTFS permissions too open"
            }
        } catch { }
    }
    if (-not (Test-Path $script:OrcaFleetKnownHosts)) {
        $cfgIssues += "known_hosts missing ($($script:OrcaFleetKnownHosts))"
    }
    if ($cfgIssues.Count -gt 0) {
        Add-DocCheck "config_key" "FAIL" "Config & SSH key permissions" ($cfgIssues -join "; ") "Run: icacls `"$($script:OrcaFleetSshKey)`" /inheritance:r /grant:r `"$($env:USERNAME):(R)`""
    } else {
        Add-DocCheck "config_key" "PASS" "Config & SSH key permissions" "mode=$($script:OrcaFleetMode), host=$($script:OrcaFleetHost), key ACL locked" ""
    }

    # 2. SSH connectivity & mux note
    $sshOk = $false
    if ($cfgIssues.Count -eq 0) {
        try {
            $sshRes = Invoke-Remote "echo ORCA_SSH_OK" -Capture
            if ($sshRes.ExitCode -eq 0 -and $sshRes.Output -match "ORCA_SSH_OK") {
                $sshOk = $true
                Add-DocCheck "ssh_mux" "PASS" "SSH connectivity" "connected to $($script:OrcaFleetHost) (native Windows OpenSSH)" ""
            } else {
                Add-DocCheck "ssh_mux" "FAIL" "SSH connectivity" "cannot connect to $($script:OrcaFleetHost)" "Check VPS authorized_keys, known_hosts, and network"
            }
        } catch {
            Add-DocCheck "ssh_mux" "FAIL" "SSH connectivity" "ssh error: $($_.Exception.Message)" "Check ssh.exe and network connectivity"
        }
    } else {
        Add-DocCheck "ssh_mux" "FAIL" "SSH connectivity" "skipped because config/key check failed" "Fix config & SSH key first"
    }

    # 3. Local required tunnel ports listening
    $missingPorts = @()
    $upPorts = @()
    foreach ($p in $script:OrcaFleetPorts) {
        $conn = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $p -State Listen -ErrorAction SilentlyContinue
        if ($conn) { $upPorts += $p } else { $missingPorts += $p }
    }
    if ($missingPorts.Count -eq 0) {
        Add-DocCheck "tunnels" "PASS" "Local SSH tunnel ports" "all $($upPorts.Count)/$($script:OrcaFleetPorts.Count) loopback ports listening ($($upPorts -join ' '))" ""
    } else {
        Add-DocCheck "tunnels" "FAIL" "Local SSH tunnel ports" "$($upPorts.Count)/$($script:OrcaFleetPorts.Count) listening; missing: $($missingPorts -join ' ')" "Run: orca-claude tunnels start"
    }

    # 4. Remote runtime health (mode-aware)
    if ($sshOk) {
        if ($script:OrcaFleetMode -eq "single") {
            $stRes = Invoke-Remote "$($script:OrcaFleetRemoteDir)/bin/single-status.sh --json" -Capture
            $stObj = $null
            if ($stRes.Output -and $stRes.Output.IndexOf("{") -ge 0) {
                try { $stObj = $stRes.Output.Substring($stRes.Output.IndexOf("{")) | ConvertFrom-Json } catch { }
            }
            if (-not $stObj) {
                Add-DocCheck "remote_runtime" "FAIL" "Remote runtime (single mode)" "could not query single-status.sh on VPS" "Re-run server/setup-server.sh --mode single"
            } else {
                $det = "orca-single.service=$($stObj.service_state), loopback=127.0.0.1:$($stObj.port)($($stObj.loopback_listening)), claude=$($stObj.claude_version), auth=$($stObj.claude_auth)"
                if ($stObj.service_state -ne "active" -or (-not $stObj.loopback_listening) -or $stObj.public_exposed -or (-not $stObj.claude_version)) {
                    Add-DocCheck "remote_runtime" "FAIL" "Remote runtime (single mode)" $det "Check systemctl status orca-single.service"
                } elseif ($stObj.claude_auth -notin @("logged_in", "api_key")) {
                    Add-DocCheck "remote_runtime" "WARN" "Remote runtime (single mode)" $det "End-user action required: su - coder -c 'claude auth login' (or configure personal API Key)"
                } else {
                    Add-DocCheck "remote_runtime" "PASS" "Remote runtime (single mode)" $det ""
                }
            }
        } else {
            $stRes = Invoke-Remote "$($script:OrcaFleetRemoteDir)/bin/fleet-status.sh --json" -Capture
            $stObj = $null
            if ($stRes.Output -and $stRes.Output.IndexOf("{") -ge 0) {
                try { $stObj = $stRes.Output.Substring($stRes.Output.IndexOf("{")) | ConvertFrom-Json } catch { }
            }
            if (-not $stObj) {
                Add-DocCheck "remote_runtime" "FAIL" "Remote runtime (docker-fleet)" "could not query fleet-status.sh on VPS" "Verify /opt/orca-fleet/bin/fleet-status.sh"
            } else {
                $ksOk = ($stObj.killswitch_active -is [bool]) -and $stObj.killswitch_active
                $mihStr = if ($stObj.mihomo) { "$($stObj.mihomo)" } else { "$($stObj.mihomo_status)" }
                $mihOk = $mihStr -match "^(running|up|ok|active)$"
                $insts = @($stObj.instances)
                $readyC = 0; $driftNames = @()
                foreach ($it in $insts) {
                    if ($it.eligible -isnot [bool]) { $ksOk = $false } elseif ($it.eligible) { $readyC++ }
                    if ("$($it.cooldown_reason)$($it.cooldown)" -match "egress_drift") { $driftNames += "$($it.instance)" }
                }
                $det = "KillSwitch=$(if($ksOk){'ON'}else{'OFF'}), Mihomo=$mihStr, Ready=$readyC/$($insts.Count), egress_drift=$($driftNames.Count)"
                if ((-not $ksOk) -or (-not $mihOk) -or ($readyC -eq 0)) {
                    Add-DocCheck "remote_runtime" "FAIL" "Remote runtime (docker-fleet)" $det "Check orca-claude status and VPS killswitch/mihomo"
                } elseif ($driftNames.Count -gt 0) {
                    Add-DocCheck "remote_runtime" "WARN" "Remote runtime (docker-fleet)" $det "Inspect drifted nodes with: orca-claude egress-check"
                } elseif ($readyC -lt $insts.Count -or $insts.Count -eq 0) {
                    Add-DocCheck "remote_runtime" "WARN" "Remote runtime (docker-fleet)" $det "Inspect nodes with: orca-claude status"
                } else {
                    Add-DocCheck "remote_runtime" "PASS" "Remote runtime (docker-fleet)" $det ""
                }
            }
        }
    } else {
        Add-DocCheck "remote_runtime" "FAIL" "Remote runtime ($($script:OrcaFleetMode))" "skipped because SSH is unreachable" "Fix SSH connectivity first"
    }

    # 5. Local Orca pairing environment
    if (Get-Command $script:OrcaCliCommand -ErrorAction SilentlyContinue) {
        $want = if ($script:OrcaFleetMode -eq "single") { $script:OrcaSingleEnvName } else { "us-claude-" }
        $orcaOut = (& $script:OrcaCliCommand environment list --json 2>$null) -join "`n"
        if ($orcaOut -and $orcaOut.Contains($want)) {
            Add-DocCheck "orca_pairing" "PASS" "Local Orca pairing" "$($script:OrcaCliCommand) CLI installed and '$want' paired" ""
        } else {
            Add-DocCheck "orca_pairing" "WARN" "Local Orca pairing" "$($script:OrcaCliCommand) CLI installed, '$want' not paired yet" "Run: orca-claude pair"
        }
    } else {
        Add-DocCheck "orca_pairing" "WARN" "Local Orca pairing" "local '$($script:OrcaCliCommand)' CLI not found (optional)" "Install Orca Desktop if needed, then run: orca-claude pair"
    }

    # 6. Optional UsageHub /health check
    $hubPort = $script:OrcaUsageHubPort
    if (-not $hubPort -and ($script:OrcaFleetPorts -contains 18790)) { $hubPort = "18790" }
    if ($hubPort) {
        $hubOk = $false
        foreach ($ep in @("/health", "/healthz")) {
            try {
                $resp = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 -Uri "http://127.0.0.1:${hubPort}${ep}"
                if ($resp.StatusCode -eq 200) { $hubOk = $true; break }
            } catch { }
        }
        if ($hubOk) {
            Add-DocCheck "usage_hub" "PASS" "UsageHub (optional)" "http://127.0.0.1:${hubPort}/health OK" ""
        } else {
            Add-DocCheck "usage_hub" "WARN" "UsageHub (optional)" "http://127.0.0.1:${hubPort}/health unreachable" "Ensure UsageHub service and port $hubPort tunnel are running"
        }
    } else {
        Add-DocCheck "usage_hub" "PASS" "UsageHub (optional)" "not enabled (skipped)" ""
    }

    # 7. Egress & Preflight summary (DoH + SNI split-routing + region alignment)
    if ($sshOk) {
        $pfObj = $null
        try {
            $pfRes = Invoke-Remote "$($script:OrcaFleetRemoteDir)/bin/egress-guard.sh --status-summary --json" -Capture
            if ($pfRes.Output -and $pfRes.Output.IndexOf("{") -ge 0) {
                $pfObj = $pfRes.Output.Substring($pfRes.Output.IndexOf("{")) | ConvertFrom-Json
            }
        } catch { }
        if (-not $pfObj -or ($null -eq $pfObj.hasPreflight)) {
            Add-DocCheck "egress_preflight" "SKIP" "Egress & Preflight status" "remote egress preflight summary unavailable or not enabled" "Run: orca-claude egress-check --preflight (before sign-in, see docs/SIGNIN_CHECKLIST.md)"
        } elseif (-not $pfObj.hasPreflight) {
            Add-DocCheck "egress_preflight" "WARN" "Egress & Preflight status" "preflight not recorded yet (baselines=$($pfObj.baselineNodeCount))" "Run: orca-claude egress-check --preflight (before sign-in, see docs/SIGNIN_CHECKLIST.md)"
        } else {
            $pf = $pfObj.preflight
            $pfDet = "country=$($pf.country), doh=$($pf.dohReachable), split=$($pf.splitRoutingDetected), tz=$($pf.recommendedTz), at=$($pf.checked_at)"
            if ($pf.ok) {
                Add-DocCheck "egress_preflight" "PASS" "Egress & Preflight status" "preflight PASS ($pfDet)" ""
            } else {
                Add-DocCheck "egress_preflight" "WARN" "Egress & Preflight status" "last preflight FAILED ($pfDet)" "Re-check proxy/DoH/split-routing: orca-claude egress-check --preflight"
            }
        }
    } else {
        Add-DocCheck "egress_preflight" "SKIP" "Egress & Preflight status" "skipped because SSH is unreachable" "Once connected, run: orca-claude egress-check --preflight"
    }

    if ($jsonMode) {
        $payload = [PSCustomObject]@{
            ok     = ($script:docFail -eq 0)
            mode   = $script:OrcaFleetMode
            pass   = $script:docPass
            warn   = $script:docWarn
            fail   = $script:docFail
            skip   = $script:docSkip
            checks = $script:docList
        }
        Write-Output ($payload | ConvertTo-Json -Depth 6)
    } else {
        Write-Host "=== orca-claude doctor (mode=$($script:OrcaFleetMode)) ===" -ForegroundColor Cyan
        foreach ($c in $script:docList) {
            $col = if ($c.status -eq "PASS") { "Green" } elseif ($c.status -eq "WARN") { "Yellow" } elseif ($c.status -eq "SKIP") { "DarkGray" } else { "Red" }
            Write-Host ("[{0}] {1} — {2}" -f $c.status, $c.title, $c.detail) -ForegroundColor $col
            if ($c.hint) { Write-Host ("       hint: {0}" -f $c.hint) -ForegroundColor DarkGray }
        }
        Write-Host "---"
        $verdict = if ($script:docFail -eq 0) { "READY" } else { "ACTION REQUIRED" }
        Write-Host ("Summary: {0} PASS, {1} WARN, {2} SKIP, {3} FAIL  ->  {4}" -f $script:docPass, $script:docWarn, $script:docSkip, $script:docFail, $verdict)
    }
    if ($script:docFail -gt 0) { exit 1 }
}

# --- Main command dispatch ---
if (-not $CliArgs -or $CliArgs.Count -eq 0) { $CliArgs = @("status") }
$Cmd = $CliArgs[0]
$Rest = if ($CliArgs.Count -gt 1) { $CliArgs[1..($CliArgs.Count - 1)] } else { @() }

if ($script:OrcaFleetMode -notin @("single","docker-fleet")) { throw "Unknown fleet mode" }
if ($script:OrcaFleetMode -eq "docker-fleet" -and $Cmd -notin @("capabilities","help","-h","--help")) {
    $profilePath = if ($env:ORCA_ISOLATED_CONFIG) { $env:ORCA_ISOLATED_CONFIG } else { Join-Path $ConfigDir "isolated.json" }
    if (($Cmd -eq "tunnels") -and ($Rest -contains "start" -or $Rest -contains "stop")) {
        # Only the local Windows tunnel manager implements these lifecycle commands.
    } elseif ((Test-Path -LiteralPath $profilePath) -or $CliArgs -contains "--dry-run" -or $Cmd -eq "handoff") {
        $env:ORCA_ISOLATED_CONFIG = $profilePath
        $driver = Join-Path $ScriptDir "fleet_client.py"
        if (-not (Test-Path -LiteralPath $driver)) { $driver = Join-Path (Split-Path -Parent $ScriptDir) "fleet_client.py" }
        if (-not (Test-Path -LiteralPath $driver)) { throw "Missing fleet_client.py" }
        if (Get-Command py.exe -ErrorAction SilentlyContinue) { & py.exe -3 -I -B $driver @CliArgs }
        else { & python.exe -I -B $driver @CliArgs }
        exit $LASTEXITCODE
    } else {
        throw "Fleet commands require isolated.json. Legacy task submission is disabled."
    }
}

switch ($Cmd) {
    { $_ -in @("-h","--help","help") } { Show-Usage; exit 0 }

    "capabilities" { Cmd-Capabilities $Rest }

    "doctor" { Cmd-Doctor $Rest }

    "egress-check" {
        if ($script:OrcaFleetMode -eq "single") {
            $allowSingle = ($Rest -contains "--preflight") -or ($Rest -contains "--check-doh") -or ($Rest -contains "--status-summary")
            if (-not $allowSingle) {
                Write-Error "In single mode, pass --preflight or --check-doh (baseline drift guard requires docker-fleet mode)."
                exit 1
            }
        }
        $c = "$($script:OrcaFleetRemoteDir)/bin/egress-guard.sh"
        foreach ($a in $Rest) { $c += " " + (Quote-Sh $a) }
        exit (Invoke-Remote $c).ExitCode
    }

    "tunnels" {
        $sub = if ($Rest.Count -gt 0) { $Rest[0] } else { "status" }
        switch ($sub) {
            "start"  { & (Join-Path $ScriptDir "Start-Tunnels.ps1") -ConfigPath $ConfigFile }
            "stop"   { & (Join-Path $ScriptDir "Stop-Tunnels.ps1") -ConfigPath $ConfigFile }
            "status" { Show-TunnelStatus }
            default  { Write-Error "Usage: orca-claude tunnels <start|stop|status>"; exit 1 }
        }
    }

    "status" {
        if ($Rest -notcontains "--json") { Show-TunnelStatus }
        $stBin = if ($script:OrcaFleetMode -eq "single") { "single-status.sh" } else { "fleet-status.sh" }
        $rcmd = "$($script:OrcaFleetRemoteDir)/bin/$stBin"
        foreach ($a in $Rest) { $rcmd += " " + (Quote-Sh $a) }
        exit (Invoke-Remote $rcmd).ExitCode
    }

    "board" {
        if ($script:OrcaFleetMode -eq "single") {
            if ($Rest -contains "--json") {
                $st = (Invoke-Remote "$($script:OrcaFleetRemoteDir)/bin/single-status.sh --json" -Capture).Output
                Write-Output "{`"mode`":`"single`",`"status`":$st}"
            } else {
                Show-TunnelStatus
                Invoke-Remote "$($script:OrcaFleetRemoteDir)/bin/single-status.sh" | Out-Null
            }
        } else {
            if ($Rest -contains "--json") {
                $st = (Invoke-Remote "$($script:OrcaFleetRemoteDir)/bin/fleet-status.sh --json" -Capture).Output
                $rn = (Invoke-Remote "$($script:OrcaFleetRemoteDir)/bin/fleet-runs.sh 8 --json" -Capture).Output
                Write-Output "{`"status`":$st,`"runs`":$rn}"
            } else {
                Show-TunnelStatus
                Invoke-Remote "$($script:OrcaFleetRemoteDir)/bin/fleet-status.sh" | Out-Null
                Write-Host "`n=== Recent fleet runs ==="
                Invoke-Remote "$($script:OrcaFleetRemoteDir)/bin/fleet-runs.sh 8" | Out-Null
            }
        }
    }

    "pick"     { $c = "$($script:OrcaFleetRemoteDir)/bin/fleet-pick.sh"; foreach ($a in $Rest) { $c += " " + (Quote-Sh $a) }; exit (Invoke-Remote $c).ExitCode }
    "repos"    {
        if ($script:OrcaFleetMode -eq "single") {
            exit (Invoke-Remote "ls -1 '$($script:OrcaFleetRemoteDir)/git-relay' 2>/dev/null | sed -n 's/\.git$//p'").ExitCode
        }
        $c = "$($script:OrcaFleetRemoteDir)/bin/fleet-repos.sh"; foreach ($a in $Rest) { $c += " " + (Quote-Sh $a) }; exit (Invoke-Remote $c).ExitCode
    }
    "runs"     { $c = "$($script:OrcaFleetRemoteDir)/bin/fleet-runs.sh"; foreach ($a in $Rest) { $c += " " + (Quote-Sh $a) }; exit (Invoke-Remote $c).ExitCode }
    "cooldown" { $c = "$($script:OrcaFleetRemoteDir)/bin/fleet-cooldown.sh"; foreach ($a in $Rest) { $c += " " + (Quote-Sh $a) }; exit (Invoke-Remote $c).ExitCode }
    "handoff"  { $c = "$($script:OrcaFleetRemoteDir)/bin/handoff-wip.sh"; foreach ($a in $Rest) { $c += " " + (Quote-Sh $a) }; exit (Invoke-Remote $c).ExitCode }
    "run"      { Cmd-Run $Rest }
    "push"     { Cmd-Push $Rest | Out-Null }
    "pull"     { Cmd-Pull $Rest }
    { $_ -in @("work","go") } { Cmd-Work $Rest }

    "pair" {
        if ($script:OrcaFleetMode -eq "single") {
            $envName = if ($Rest.Count -ge 1) { $Rest[0] } else { $script:OrcaSingleEnvName }
            $res = Invoke-Remote "$($script:OrcaFleetRemoteDir)/bin/single-pair-code.sh" -Capture
            $url = $res.Output.Trim()
            if (-not $url) { Write-Error "Could not obtain pairing URL from orca-single.service"; exit 1 }
            & $script:OrcaCliCommand environment add --name $envName --pairing-code $url --json
            & $script:OrcaCliCommand repo add --path /home/coder/workspaces --kind folder --environment $envName --json
        } else {
            if ($Rest.Count -lt 1) { Write-Error "Usage: orca-claude pair <claude-N>"; exit 1 }
            $pfx = $script:OrcaInstancePrefix
            $inst = $Rest[0] -replace ("^(" + [regex]::Escape($pfx) + "-|orca-|us-)"), ""
            $envName = "us-$inst"
            $pairCmd = "c='$pfx-$inst'; docker inspect `"`$c`" >/dev/null 2>&1 || c='orca-$inst'; u=`$(docker logs `"`$c`" 2>&1 | grep -oE 'orca://pair\?code=[A-Za-z0-9._-]+' | tail -n 1); [ -n `"`$u`" ] || u=`$($($script:OrcaFleetRemoteDir)/bin/pair-code.sh '$inst' 2>&1 | grep -oE 'orca://pair\?code=[A-Za-z0-9._-]+' | tail -n 1); printf '%s' `"`$u`""
            $res = Invoke-Remote $pairCmd -Capture
            $url = $res.Output.Trim()
            if (-not $url) { Write-Error "Could not obtain pairing URL for $inst"; exit 1 }
            & $script:OrcaCliCommand environment add --name $envName --pairing-code $url --json
            & $script:OrcaCliCommand repo add --path $script:OrcaWorkspaceDir --kind folder --environment $envName --json
        }
    }

    "dispatch" {
        $repo = ""; $spec = ""; $sync = $false; $syncDir = "."; $wip = $false; $force = $false; $keep = $false; $json = $false; $dry = $false; $pos = @()
        for ($i = 0; $i -lt $Rest.Count; $i++) {
            switch ($Rest[$i]) {
                "--repo" { $repo = $Rest[++$i] }
                "--spec" { $spec = $Rest[++$i] }
                "--sync" { $sync = $true; if (($i + 1) -lt $Rest.Count -and (Test-Path $Rest[$i + 1] -PathType Container)) { $syncDir = $Rest[++$i] } }
                "--wip"  { $wip = $true }
                "--force"{ $force = $true }
                "--keep-open" { $keep = $true }
                "--json" { $json = $true }
                "--dry-run" { $dry = $true }
                default  { $pos += $Rest[$i] }
            }
        }
        if (-not $spec -and $pos.Count -gt 0) { $spec = ($pos -join " ") }
        if (-not $spec) { Write-Error "Spec is empty."; exit 1 }
        if ($sync) {
            $lr = Resolve-LocalRepo $syncDir $repo
            $repo = $lr.Name
            if (-not $dry) {
                $pa = @($lr.Top, "--repo", $repo)
                if ($wip) { $pa += "--wip" }
                if ($force) { $pa += "--force" }
                Cmd-Push $pa | Out-Null
            }
        }
        if ($dry) { Write-Host "[dry-run] dispatch repo=$repo sync=$sync mode=$($script:OrcaFleetMode)"; exit 0 }
        $targetEnv = $script:OrcaSingleEnvName
        if ($script:OrcaFleetMode -ne "single") {
            $pickCmd = "$($script:OrcaFleetRemoteDir)/bin/fleet-pick.sh --json"
            if ($repo) { $pickCmd += " --repo " + (Quote-Sh $repo) }
            $pickData = (Invoke-Remote $pickCmd -Capture).Output | ConvertFrom-Json
            if (-not $pickData.ok) { Write-Error "No eligible node available."; exit 3 }
            $targetEnv = $pickData.selected.env_name
        }
        $wtJson = (& $script:OrcaCliCommand worktree list --environment $targetEnv --json) | ConvertFrom-Json
        $wtId = "id:" + $wtJson.result.worktrees[0].id
        $orcaArgs = @("orchestration", "worker-start", "--on", $targetEnv, "--worktree", $wtId, "--agent", "claude", "--spec-file", "-")
        if ($keep) { $orcaArgs += "--keep-open" }
        if ($json) { $orcaArgs += "--json" }
        $spec | & $script:OrcaCliCommand @orcaArgs
    }

    default {
        # Shorthand: `orca-claude "prompt"` -> `orca-claude run "prompt"`
        Cmd-Run $CliArgs
    }
}
