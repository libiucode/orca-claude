#!/usr/bin/env python3
"""Create first-use local state in the drained state. No Compose, SSH or login changes."""
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys
import argparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
from prepare import TAG, unique, render, profile, policy, require


def checked_file(path, owner=0, mode=0o600):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and
            info.st_uid == owner and stat.S_IMODE(info.st_mode) == mode and
            0 < info.st_size <= 1024*1024, "bad_file")
    return path


def owned(path, owner=0):
    info = path.lstat()
    require(path.resolve() == path and stat.S_ISDIR(info.st_mode) and info.st_uid == owner
            and not info.st_mode & 0o022, "wrong_owner")


def read_inputs(fleet, site, stage, saved, image, uid=0, coder=1001):
    owned(fleet, uid)
    owned(stage, uid)
    require(not os.path.lexists(fleet/"isolation-v29"), "already_exists")
    for path in ("instances", "state", "state/locks", "state/runs", "secrets", "bin"):
        owned(fleet/path, uid)
    # No conversion of existing holds, historical jobs, reviews or sessions.
    require({v.name for v in (fleet/"state").iterdir()} == {"runs","locks"} and
            all(not any((fleet/"state"/k).iterdir()) for k in ("runs","locks")), "existing_state")
    configs = render(site,saved)
    require(configs["network.json"]["image"] == image, "image_changed")
    for key, value in configs.items():
        actual = checked_file(stage/key,uid).read_text().strip()
        # Match the exact canonical JSON from prepare.py, including JSON scalar types.
        require(actual == json.dumps(value,sort_keys=True,separators=(",",":")), "config_changed")
    require({p.name for p in (fleet/"instances").iterdir()} == set(configs["access.json"]["nodes"]),
            "unreviewed_instances")
    zones = {}
    for row in site["workers"]:
        node = row["node"]
        base = fleet/"instances"/node
        owned(base, uid)
        owned(base/"home", coder)
        require(not any((base/"home").iterdir()), "existing_home")
        checked_file(fleet/"secrets"/(node+".proxy"),uid)
        env = checked_file(base/".env",uid).read_text().splitlines()
        require(len(env)==2 and env[0]==f"ORCA_PORT={row['port']}" and
                re.fullmatch(r"TZ=[A-Za-z0-9_+-]+(?:/[A-Za-z0-9_+-]+)*",env[1]), "bad_env")
        name = env[1][3:]
        zone = (Path("/usr/share/zoneinfo")/name).resolve(strict=True)
        require(Path("/usr/share/zoneinfo").resolve() in zone.parents and zone.is_file() and
                0 < zone.stat().st_size <= 128*1024 and zone.read_bytes().startswith(b"TZif"), "bad_zone")
        zones[node] = (name,zone.read_bytes())
    return configs,zones


def initialize(fleet, configs, zones, store, meter, coder=(1001,1001)):
    def mkdir(path, mode=0o700, owner=None):
        path.mkdir(mode=0o700)
        if owner:
            os.chown(path, *owner)
        path.chmod(mode)

    def add(path, data, mode=0o644):
        with path.open("xb") as fp:
            fp.write(data)
            fp.flush()
            os.fchmod(fp.fileno(), mode)
            os.fsync(fp.fileno())

    state, root = fleet/"state", fleet/"isolation-v29"
    mkdir(root)
    for sub in ("permits","work","empty","settings","jobs","recovery","results","archive","backup"):
        mkdir(root/sub)
    mkdir(root/"store",owner=store)
    mkdir(root/"hub-run",0o750,meter)
    for sub in ("summary","summary/events","meter"):
        mkdir(root/sub,0o755)
    for node in configs["access.json"]["nodes"]:
        with policy.lock(state,node):
            policy.change(state,node,"drained","maintenance",create=True)
        mkdir(root/"work"/node,owner=coder)
        mkdir(root/"empty"/node,0o755)
        mkdir(root/"permits"/node,0o755)
        add(root/"permits"/node/"session.lock",b"")
        mkdir(root/"summary/events"/node,0o755)
        settings=root/"settings"/node
        mkdir(settings)
        mkdir(settings/"blocked-versions",0o755)
        name,tzdata=zones[node]
        add(settings/"timezone",(name+"\n").encode())
        add(settings/"localtime",tzdata)
        add(settings/"resolv.conf",b"nameserver 127.0.0.1\noptions ndots:0\n")
        add(settings/"resolv.conf.docker",b"nameserver 127.0.0.11\noptions ndots:0\n")
        # First-use Home must be empty and offline. No walking a pre-existing user's tree.
        home = fleet/"instances"/node/"home"
        for rel in ("workspaces",".local",".local/bin",".local/share",".local/share/claude",
                    ".local/share/claude/versions"):
            mkdir(home/rel,owner=coder)
        (home/".local/bin/claude").symlink_to("/usr/local/bin/claude")
    policy.put(state/"quota.json",{},replace=False)
    policy.put(root/"summary/quota.json",{},mode=0o644,replace=False)
    policy.put(root/"network.json",configs["network.json"],replace=False)
    policy.put(root/"access.json",configs["access.json"],replace=False)
    root.chmod(0o755)


def account(key):
    entry = pwd.getpwnam(key)
    return entry.pw_uid,entry.pw_gid


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("site",type=Path)
    ap.add_argument("stage",type=Path)
    args=ap.parse_args()
    os.umask(0o077)
    try:
        require(os.geteuid()==0 and sys.platform=="linux","operator_only")
        store,meter=account("orcagit"),account("orcameter")
        require(len({0,1001,store[0],meter[0]})==4 and len({0,1001,store[1],meter[1]})==4,
                "separate_roles")
        fleet=profile.ROOT.parent
        require(not os.path.lexists(profile.ROOT), "already_exists")
        def command(*argv):
            return subprocess.run(argv,timeout=15,capture_output=True,check=True,text=True,
                                  env={"PATH":"/usr/sbin:/usr/bin:/sbin:/bin"}).stdout.strip()
        image=command("/usr/bin/docker","image","inspect","--format","{{.Id}}",TAG)
        saved=command("iptables","-w","5","-S")
        require(not command("/usr/bin/docker","ps","-a","--filter","name=^/orca-claude-",
                            "--format","{{.Names}}"),"existing_workers")
        site=json.loads(checked_file(args.site).read_text(),object_pairs_hook=unique)
        conf,zones=read_inputs(fleet,site,args.stage.absolute(),saved,image)
        initialize(fleet,conf,zones,store,meter)
        print("Fresh state created. Every node remains drained. Continue with docs/ISOLATION.md.")
        return 0
    except (ValueError,KeyError,OSError,TypeError,policy.Denied,subprocess.SubprocessError) as exc:
        print("Stopped without enabling workers:", type(exc).__name__,file=sys.stderr)
        return 2


if __name__=="__main__":
    sys.exit(main())
