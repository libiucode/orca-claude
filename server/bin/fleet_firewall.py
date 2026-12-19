#!/usr/bin/env python3
"""Scope additional isolation to reserved worker addresses, without flushing Docker chains."""
import ipaddress
import hashlib
import json
import pathlib
import re
import shlex
import subprocess
import sys
import os

ROOT = pathlib.Path("/opt/orca-fleet/isolation-v29")
CHAIN = "ORCA-WORKERS"
LOCAL = "ORCA-WORKERS-IN"


def cmd(*args, data=None):
    return subprocess.run(args, input=data, text=True, timeout=15, capture_output=True, check=True).stdout.strip()


def policy(conf):
    bridge = conf["bridge"]
    if not re.fullmatch(r"[a-zA-Z0-9_.-]{1,15}", bridge):
        raise ValueError("bad_bridge")
    src = [str(ipaddress.IPv4Address(x)) + "/32" for x in conf["workers"].values()]
    gateway = str(ipaddress.IPv4Address(conf["service"])) + "/32"
    if len(set(src)) != len(src) or not src or gateway in src:
        raise ValueError("bad_worker_network")
    pairs, local = [], []
    ports = conf["ports"]
    if set(ports) != set(conf["workers"]):
        raise ValueError("incomplete_service_map")
    for worker, ip in zip(conf["workers"],src):
        port = ports[worker]
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError("bad_service")
        pairs.extend([
            "-i {} -s {} -o {} -d {} -p tcp -m tcp --dport {} -j RETURN".format(bridge, ip, bridge, gateway, port),
            "-i {} -s {} -j DROP".format(bridge, ip),
            "-i {} -d {} -j DROP".format(bridge, ip),
        ])
        local.extend([
            "-i {} -s {} -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN".format(bridge, ip),
            "-i {} -s {} -j DROP".format(bridge, ip),
        ])
    # Replies from the designated network service go to the original rules.
    pairs.insert(0, "-i {} -s {} -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN".format(bridge, gateway))
    return [("DOCKER-USER", CHAIN, pairs), ("INPUT", LOCAL, local)]


def render(conf, saved):
    lines = ["*filter"]
    for parent, name, rules in policy(conf):
        lines.append(":" + name + " - [0:0]")
        lines.append("-F " + name)
        for r in rules:
            lines.append("-A " + name + " " + r)
        jump = "-A " + parent + " -j " + name
        for _ in range(saved.splitlines().count(jump)):
            lines.append("-D " + parent + " -j " + name)
        lines.append("-I " + parent + " 1 -j " + name)
    return "\n".join(lines+["COMMIT", ""])


def normalized(rule):
    # iptables may reorder input, output, source and destination selectors.
    params = shlex.split(rule)
    if len(params) % 2 or len(set(params[::2])) != len(params[::2]):
        raise ValueError("unexpected_filter")
    result = dict(zip(params[::2], params[1::2]))
    if "--ctstate" in result:
        result["--ctstate"] = ",".join(sorted(result["--ctstate"].split(",")))
    return result


def match(conf, saved):
    def rows(chain):
        return [x for x in saved.splitlines() if x.startswith("-A " + chain + " ")]
    if conf.get("base_filter"):
        # Site-specific baseline is pinned on a reviewed installation only.
        # Foreign jumps, deletions and reordering invalidate subsequent launches.
        digest=hashlib.sha256("\n".join(rows("ORCA-KILLSWITCH")).encode()).hexdigest()
        if digest!=conf["base_filter"]:
            return False
    if rows("FORWARD")[:1] != ["-A FORWARD -j DOCKER-USER"] or rows("DOCKER-USER")[1:2] != ["-A DOCKER-USER -j ORCA-KILLSWITCH"] or not any(" -j DROP" in rule for rule in rows("ORCA-KILLSWITCH")):
        return False
    for parent, name, rules in policy(conf):
        if rows(parent)[:1] != ["-A " + parent + " -j " + name] or rows(parent).count("-A " + parent + " -j " + name) != 1:
            return False
        if [normalized(q) for q in rows(name)] != [normalized("-A "+name+" "+q) for q in rules]:
            return False
    return True


def load():
    return json.loads((ROOT / "network.json").read_text())


def verify(conf=None):
    try:
        if conf is None:
            conf=load()
            if not conf.get("base_filter"):
                return False
        if pathlib.Path("/proc/sys/net/bridge/bridge-nf-call-iptables").read_text().strip() != "1":
            return False
        saved = cmd("iptables", "-w", "5", "-S")
        if not match(conf, saved):
            return False
        net = json.loads(cmd("docker", "network", "inspect", conf["network"]))[0]
        if net["Options"].get("com.docker.network.bridge.name") != conf["bridge"] or net.get("EnableIPv6") is not False:
            return False
        actual = {x["Name"]: x["IPv4Address"].split("/")[0] for x in net["Containers"].values()}
        if actual.get(conf["proxy"]) != conf["service"]:
            return False
        if any(actual.get(name) != ip for name, ip in conf["workers"].items()):
            return False
        names = list(conf["workers"])
        details = cmd("docker", "inspect", "--format",
                      "{{.Name}} {{len .NetworkSettings.Networks}} {{index .HostConfig.Sysctls \"net.ipv6.conf.all.disable_ipv6\"}}", *names)
        return len(details.splitlines()) == len(names) and all(x.endswith(" 1 1") for x in details.splitlines())
    except Exception:
        return False


def install(conf):
    data = render(conf, cmd("iptables", "-w", "5", "-S"))
    cmd("iptables-restore", "--wait", "5", "--noflush", "--test", data=data)
    cmd("iptables-restore", "--wait", "5", "--noflush", data=data)
    if not match(conf, cmd("iptables", "-w", "5", "-S")):
        raise RuntimeError("policy_mismatch")


if __name__ == "__main__":
    if sys.argv[1:] == ["apply"]:
        install(load())
    elif sys.argv[1:] == ["check"]:
        state=verify()
        print("active" if state else "unverified")
        sys.exit(0 if state else 1)
    else:
        sys.exit(2)
