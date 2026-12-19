#!/usr/bin/env python3
"""Static syntax & hygiene validator for Windows PowerShell (.ps1) and batch (.cmd) files.

Runs cleanly on macOS/Linux even when `pwsh` is not installed, verifying:
  - Valid UTF-8 decoding (no mojibake or invalid bytes)
  - Balanced braces {}, parentheses (), brackets [], and PowerShell here-strings @"..."@
  - Required safety/config constructs (icacls ACL fix, ServerAliveInterval, UTF-8 encoding)
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
WIN_DIR = ROOT / "client" / "windows"


def check_ps1_balance(path: pathlib.Path):
    text = path.read_text(encoding="utf-8")
    lines = text.splitlines()
    # 1. Verify balanced @" ... "@ and @' ... '@ here-strings
    in_here = None
    filtered_lines = []
    for lineno, line in enumerate(lines, 1):
        if in_here is None:
            if line.rstrip().endswith('@"'):
                in_here = '"'
                filtered_lines.append("")
                continue
            if line.rstrip().endswith("@'"):
                in_here = "'"
                filtered_lines.append("")
                continue
            filtered_lines.append(line)
        else:
            if (in_here == '"' and line.strip() == '"@') or (in_here == "'" and line.strip() == "'@"):
                in_here = None
            filtered_lines.append("")
    if in_here is not None:
        raise AssertionError(f"{path.name}: unclosed here-string (@{in_here})")

    # 2. Verify balanced {} () [] outside comments and quoted strings
    stack = []
    pairs = {"}": "{", ")": "(", "]": "["}
    in_block_comment = False
    for lineno, line in enumerate(filtered_lines, 1):
        i = 0
        n = len(line)
        in_sq = False
        in_dq = False
        while i < n:
            ch = line[i]
            nxt = line[i + 1] if i + 1 < n else ""
            if in_block_comment:
                if ch == "#" and nxt == ">":
                    in_block_comment = False
                    i += 2
                    continue
                i += 1
                continue
            if not in_sq and not in_dq and ch == "<" and nxt == "#":
                in_block_comment = True
                i += 2
                continue
            if not in_sq and not in_dq and ch == "#":
                break
            if ch == "`" and in_dq and i + 1 < n:
                i += 2
                continue
            if ch == "'" and not in_dq:
                in_sq = not in_sq
                i += 1
                continue
            if ch == '"' and not in_sq:
                in_dq = not in_dq
                i += 1
                continue
            if not in_sq and not in_dq:
                if ch in "{([":
                    stack.append((ch, lineno))
                elif ch in "})]":
                    if not stack or stack[-1][0] != pairs[ch]:
                        raise AssertionError(f"{path.name}:{lineno}: unmatched '{ch}' (stack={stack[-3:]})")
                    stack.pop()
            i += 1
    if in_block_comment:
        raise AssertionError(f"{path.name}: unclosed <# ... #> block comment")
    if stack:
        raise AssertionError(f"{path.name}: unclosed delimiter(s): {stack[:5]}")


def main():
    ps1_files = sorted(WIN_DIR.glob("*.ps1"))
    assert len(ps1_files) >= 5, f"Expected >= 5 .ps1 files in {WIN_DIR}, found {len(ps1_files)}"
    for f in ps1_files:
        check_ps1_balance(f)
        print(f"ok   - PowerShell static check: {f.name}")

    # Semantic sanity assertions
    inst = (WIN_DIR / "install-windows.ps1").read_text(encoding="utf-8")
    assert "install-bundle.ps1" in inst and "ssh-copy-id" not in inst and "root@" not in inst
    inst_b = (WIN_DIR / "install-bundle.ps1").read_text(encoding="utf-8")
    assert "icacls.exe" in inst_b and "Register-ScheduledTask" in inst_b and "doctor" in inst_b
    start = (WIN_DIR / "Start-Tunnels.ps1").read_text(encoding="utf-8")
    assert "ServerAliveInterval=15" in start and "IPQoS=af21 af21" in start and "127.0.0.1:" in start
    cli = (WIN_DIR / "orca-claude.ps1").read_text(encoding="utf-8")
    for sub in ('"capabilities"', '"status"', '"doctor"', '"egress-check"', '"pick"', '"board"', '"repos"', '"runs"', '"run"', '"push"', '"pull"', '"dispatch"', '"pair"', '"tunnels"'):
        assert sub in cli, f"Missing subcommand {sub} in orca-claude.ps1"
    assert "OrcaFleetMode" in cli and "single-status.sh" in cli and "single-run.sh" in cli
    for v24_sym in (
        "protocolVersion",
        "2.9.0",
        "preflightChecks",
        "usageHubSupported",
        "installBundleScripts",
        "egress_preflight",
        "--preflight",
        "--check-doh",
        "OrcaInstancePrefix",
        "OrcaWorkspaceDir",
        "OrcaRelayMountDir",
    ):
        assert v24_sym in cli, f"Missing v2.4 symbol '{v24_sym}' in orca-claude.ps1"
    cmd = (WIN_DIR / "orca-claude.cmd").read_text(encoding="utf-8")
    assert "orca-claude.ps1" in cmd
    ff = (WIN_DIR / "init-firefox-signin-profile.ps1").read_text(encoding="utf-8")
    assert "icacls.exe" in ff and "network.proxy.socks_remote_dns" in ff and "firefox --no-remote --profile" in ff
    assert "--remote-debugging-port" not in ff
    print("ok   - Windows CLI, bundle installer, Firefox profile & tunnel semantic checks passed")


if __name__ == "__main__":
    main()
