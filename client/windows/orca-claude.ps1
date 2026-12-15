<#
.SYNOPSIS
    Native Windows PowerShell CLI for the isolated multi-account Orca + Claude fleet.
.DESCRIPTION
    Zero WSL/bash dependency. Compatible with Windows PowerShell 5.1 and PowerShell 7+.
    Reads configuration from %USERPROFILE%\.config\orca-claude\config.ps1 (created by
    install-windows.ps1). Supports status, pick, board, repos, runs, run (--stream),
    push, pull, work/go, dispatch, pair, cooldown, handoff, and tunnels start|stop|status.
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
$JournalDir  = Join-Path $env:USERPROFILE ".orca-claude"
$JournalFile = Join-Path $JournalDir "journal.tsv"

$script:OrcaFleetHost       = $env:ORCA_FLEET_HOST
$script:OrcaFleetSshKey     = Join-Path $ConfigDir "id_ed25519"
$script:OrcaFleetKnownHosts = Join-Path $ConfigDir "known_hosts"
$script:OrcaFleetRemoteDir  = "/opt/orca-fleet"
$script:OrcaFleetPorts      = @(16768, 16769, 16770, 16771, 16772)
$script:OrcaCliCommand      = "orca"

if (Test-Path $ConfigFile) {
    . $ConfigFile
}

function Show-Usage {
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
  status [--check-egress] [--check-rtt] [--json]
                                             Show local split tunnels + remote 5-node status & RTT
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
    $cmd = "$($script:OrcaFleetRemoteDir)/bin/fleet-run.sh --prompt-stdin"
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

    $cmd = "$($script:OrcaFleetRemoteDir)/bin/fleet-run.sh --prompt-stdin --json --repo $(Quote-Sh $r.Name)"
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

# --- Main command dispatch ---
if (-not $CliArgs -or $CliArgs.Count -eq 0) { $CliArgs = @("status") }
$Cmd = $CliArgs[0]
$Rest = if ($CliArgs.Count -gt 1) { $CliArgs[1..($CliArgs.Count - 1)] } else { @() }

switch ($Cmd) {
    { $_ -in @("-h","--help","help") } { Show-Usage; exit 0 }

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
        $rcmd = "$($script:OrcaFleetRemoteDir)/bin/fleet-status.sh"
        foreach ($a in $Rest) { $rcmd += " " + (Quote-Sh $a) }
        exit (Invoke-Remote $rcmd).ExitCode
    }

    "board" {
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

    "pick"     { $c = "$($script:OrcaFleetRemoteDir)/bin/fleet-pick.sh"; foreach ($a in $Rest) { $c += " " + (Quote-Sh $a) }; exit (Invoke-Remote $c).ExitCode }
    "repos"    { $c = "$($script:OrcaFleetRemoteDir)/bin/fleet-repos.sh"; foreach ($a in $Rest) { $c += " " + (Quote-Sh $a) }; exit (Invoke-Remote $c).ExitCode }
    "runs"     { $c = "$($script:OrcaFleetRemoteDir)/bin/fleet-runs.sh"; foreach ($a in $Rest) { $c += " " + (Quote-Sh $a) }; exit (Invoke-Remote $c).ExitCode }
    "cooldown" { $c = "$($script:OrcaFleetRemoteDir)/bin/fleet-cooldown.sh"; foreach ($a in $Rest) { $c += " " + (Quote-Sh $a) }; exit (Invoke-Remote $c).ExitCode }
    "handoff"  { $c = "$($script:OrcaFleetRemoteDir)/bin/handoff-wip.sh"; foreach ($a in $Rest) { $c += " " + (Quote-Sh $a) }; exit (Invoke-Remote $c).ExitCode }
    "run"      { Cmd-Run $Rest }
    "push"     { Cmd-Push $Rest | Out-Null }
    "pull"     { Cmd-Pull $Rest }
    { $_ -in @("work","go") } { Cmd-Work $Rest }

    "pair" {
        if ($Rest.Count -lt 1) { Write-Error "Usage: orca-claude pair <claude-N>"; exit 1 }
        $inst = $Rest[0] -replace "^(orca-|us-)", ""
        $envName = "us-$inst"
        $pairCmd = "u=`$(docker logs 'orca-$inst' 2>&1 | grep -oE 'orca://pair\?code=[A-Za-z0-9._-]+' | tail -n 1); [ -n `"`$u`" ] || u=`$($($script:OrcaFleetRemoteDir)/bin/pair-code.sh '$inst' 2>&1 | grep -oE 'orca://pair\?code=[A-Za-z0-9._-]+' | tail -n 1); printf '%s' `"`$u`""
        $res = Invoke-Remote $pairCmd -Capture
        $url = $res.Output.Trim()
        if (-not $url) { Write-Error "Could not obtain pairing URL for $inst"; exit 1 }
        & $script:OrcaCliCommand environment add --name $envName --pairing-code $url --json
        & $script:OrcaCliCommand repo add --path /home/coder/workspaces --kind folder --environment $envName --json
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
        if ($dry) { Write-Host "[dry-run] dispatch repo=$repo sync=$sync"; exit 0 }
        $pickCmd = "$($script:OrcaFleetRemoteDir)/bin/fleet-pick.sh --json"
        if ($repo) { $pickCmd += " --repo " + (Quote-Sh $repo) }
        $pickData = (Invoke-Remote $pickCmd -Capture).Output | ConvertFrom-Json
        if (-not $pickData.ok) { Write-Error "No eligible node available."; exit 3 }
        $targetEnv = $pickData.selected.env_name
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
