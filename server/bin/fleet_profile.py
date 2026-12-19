"""Build and check the same worker contract in Compose and in Docker's live state."""
import copy
import json
import pathlib
import re
import subprocess
import ipaddress

import fleet_policy as policy

ROOT = pathlib.Path("/opt/orca-fleet/isolation-v29")
CAPS = ["CHOWN","DAC_OVERRIDE","FOWNER","SETGID","SETUID","SETPCAP","NET_BIND_SERVICE","KILL"]
TMP = [
    "/tmp:rw,nosuid,nodev,size=192m,mode=1777",
    "/etc/gost:rw,nosuid,nodev,noexec,size=1m,mode=700",
    "/run/orca-dns:rw,nosuid,nodev,noexec,size=1m,mode=755",
    "/run/orca-proxy:rw,nosuid,nodev,noexec,size=2m,mode=755",
    "/var/log:rw,nosuid,nodev,noexec,size=32m,mode=755",
    "/etc/profile.d:rw,nosuid,nodev,noexec,size=1m,mode=755",
    "/workspace:rw,nosuid,nodev,size=128m,uid=1001,gid=1001,mode=700",
]
SETTINGS = ["timezone","localtime","resolv.conf","resolv.conf.docker"]


def mounts(node,root=ROOT):
    policy.validate_node(node)
    settings=root/"settings"/node
    items = {
        "/home/coder": (root.parent/"instances"/node/"home",True),
        "/run/secrets/egress_proxy_url": (root.parent/"secrets"/(node+".proxy"),False),
        "/home/coder/.local/share/claude/versions": (settings/"blocked-versions",False),
        "/home/coder/workspaces": (root/"empty"/node,False),
        "/run/fleet-work": (root/"work"/node,True),
        "/run/fleet-control": (root/"permits"/node,False),
    }
    items.update({"/etc/"+k:(settings/k,False) for k in SETTINGS})
    return {target:(str(src),rw) for target,(src,rw) in items.items()}


def worker(old, node, image, addr, net="z_claude_isolated",root=ROOT):
    """Produce a reduced profile. Never copy arbitrary mounts or privileged settings."""
    policy.validate_node(node)
    if old.get("container_name") != "orca-"+node or list(old["networks"]) != [net]:
        raise ValueError("unexpected_container")
    if not all(isinstance(p,str) and re.fullmatch(r"127\.0\.0\.1:\d{1,5}:\d{1,5}(?:/tcp)?",p)
               for p in old["ports"]):
        raise ValueError("nonlocal_listener")
    env = old.get("environment", {})
    if isinstance(env, list):
        pairs = [v.split("=",1) for v in env]
        if any(len(v)!=2 for v in pairs) or len(pairs)!=len(dict(pairs)):
            raise ValueError("review_unknown_environment")
        env = dict(pairs)
    safe = {"CONTAINER_WORKSPACE_DIR":"/workspace", "ORCA_READONLY_ROOT":"1",
            "DISABLE_AUTOUPDATER":"1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":"1",
            "NODE_USE_ENV_PROXY":"1"}
    if not isinstance(env, dict) or any(k not in safe or v!=safe[k] for k,v in env.items()):
        raise ValueError("review_unknown_environment")
    env = dict(env, CONTAINER_WORKSPACE_DIR="/workspace", ORCA_READONLY_ROOT="1")
    if set(old) - set(("environment","image","container_name","hostname","restart","depends_on","networks","env_file",
                       "ports","volumes","dns","sysctls","security_opt","pids_limit","shm_size","mem_limit",
                       "init","read_only","cap_drop","cap_add","tmpfs","cpus")):
        raise ValueError("review_unknown_compose_keys")
    new = copy.deepcopy(old)
    new.update(image=image, environment=env, networks={net:{"ipv4_address":str(ipaddress.IPv4Address(addr))}},
               read_only=True,cap_drop=["ALL"],cap_add=CAPS,tmpfs=TMP,security_opt=["no-new-privileges:true"],
               init=True,cpus=min(2.0,float(old.get("cpus") or 2.0)),
               pids_limit=min(512,int(old.get("pids_limit") or 512)),
               mem_limit=old.get("mem_limit") or "3g",
               volumes=[src+":"+dest+(":rw" if rw else ":ro") for dest,(src,rw) in mounts(node,root).items()])
    memory_limit(new["mem_limit"])
    new.setdefault("sysctls",{})["net.ipv6.conf.all.disable_ipv6"]="1"
    return new


def memory_limit(value):
    """Interpret an operator-approved Compose ceiling, with a finite upper bound."""
    m = re.fullmatch(r"([1-9][0-9]{0,9})([bkmg]?)",str(value).lower())
    if not m:
        raise ValueError("bad_memory_limit")
    total = int(m[1]) * {"":1,"b":1,"k":1024,"m":1024**2,"g":1024**3}[m[2]]
    if not 0 < total <= 4 * 1024**3:
        raise ValueError("bad_memory_limit")
    return total


def verify_state(node,data,conf,root=ROOT):
    """No environment, credentials or caller-provided paths are consulted."""
    if ("orca-"+node not in conf["workers"] or data["name"]!="/orca-"+node or
            data["image"]!=conf["image"] or not re.fullmatch(r"sha256:[0-9a-f]{64}",conf["image"])):
        return False
    limits = conf.get("memory_bytes")
    if limits is not None:
        if type(limits) is not dict or set(limits)!=set(conf["workers"]):
            return False
        expected = limits["orca-"+node]
        if type(expected) is not int or not 0 < expected <= 4 * 1024**3 or data["memory"]!=expected:
            return False
    elif not 0 < data["memory"] <= 3*1024**3:
        return False
    if (data["privileged"] is not False or data["read_only"] is not True or data["init"] is not True or
            data["pid"] or data["ipc"] not in ("private","") or data["devices"] or data["group_add"] or
            data["volumes_from"] or data["extra_hosts"] or
            data["security"] not in (["no-new-privileges"],["no-new-privileges:true"]) or
            not 0 < data["pids"] <= 512 or
            not 0 < data["nano_cpus"] <= 2*10**9):
        return False
    def caps(values):
        return {re.sub("^CAP_","",c.upper()) for c in values}
    if caps(data["drop"]) != {"ALL"} or caps(data["add"]) != set(CAPS):
        return False
    if any(v.get("HostIp")!="127.0.0.1" for binds in data["ports"].values() for v in (binds or [])):
        return False
    actual={v["Destination"]:(v["Source"],v["RW"]) for v in data["mounts"] if v["Type"]=="bind"}
    if len(actual)!=len(data["mounts"]) or actual!=mounts(node,root):
        return False
    expected={v.split(":")[0]:set(v.split(":")[1].split(",")) for v in TMP}
    if {k:set(v.split(",")) for k,v in data["tmpfs"].items()}!=expected:
        return False
    return True


def inspect(node):
    fields = {"name":".Name","image":".Image","privileged":".HostConfig.Privileged",
              "read_only":".HostConfig.ReadonlyRootfs","init":".HostConfig.Init",
              "pid":".HostConfig.PidMode","ipc":".HostConfig.IpcMode",
              "devices":".HostConfig.Devices","group_add":".HostConfig.GroupAdd",
              "volumes_from":".HostConfig.VolumesFrom","extra_hosts":".HostConfig.ExtraHosts",
              "security":".HostConfig.SecurityOpt","pids":".HostConfig.PidsLimit",
              "memory":".HostConfig.Memory","nano_cpus":".HostConfig.NanoCpus",
              "drop":".HostConfig.CapDrop","add":".HostConfig.CapAdd","tmpfs":".HostConfig.Tmpfs",
              "ports":".HostConfig.PortBindings","mounts":".Mounts"}
    def render(k):
        if k.startswith(".HostConfig."):
            return '{{json (index .HostConfig "' + k.split(".")[-1] + '")}}'
        return '{{json '+k+'}}'
    template = "["+",".join(render(v) for v in fields.values())+"]"
    raw=subprocess.run(["/usr/bin/docker","inspect","--format",template,"orca-"+policy.validate_node(node)],
                       check=True,capture_output=True,timeout=6).stdout
    return dict(zip(fields,json.loads(raw)))


def check(node):
    try:
        conf=json.loads((ROOT/"network.json").read_text())
        return verify_state(node,inspect(node),conf)
    except (ValueError,KeyError,TypeError,OSError,subprocess.SubprocessError,policy.Denied):
        return False
