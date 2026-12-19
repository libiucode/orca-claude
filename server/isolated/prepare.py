#!/usr/bin/env python3
"""Offline review of a fresh site's worker contracts. Never changes Docker or active files."""
import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT/"server/bin"), str(ROOT/"client")]
import fleet_firewall as firewall
import fleet_profile as profile
import fleet_policy as policy
from fleet_snapshot import require, name

TAG = "orca-claude-node:isolation-v29"


def unique(pairs):
    fields = dict(pairs)
    require(len(fields) == len(pairs), "duplicate_key")
    return fields


def reviewed_filter(saved):
    def rows(chain):
        return [x for x in saved.splitlines() if x.startswith("-A " + chain + " ")]
    require(rows("FORWARD")[:1] == ["-A FORWARD -j DOCKER-USER"], "unexpected_forward")
    require(rows("DOCKER-USER")[:1] == ["-A DOCKER-USER -j ORCA-KILLSWITCH"] and
            rows("DOCKER-USER").count("-A DOCKER-USER -j ORCA-KILLSWITCH") == 1, "unexpected_filter")
    require(not any("ORCA-WORKERS" in x for x in saved.splitlines()), "existing_deployment")
    rules = rows("ORCA-KILLSWITCH")
    # Accept only the five rules from apply-killswitch.sh in their original order.
    prefix = "-A ORCA-KILLSWITCH "
    bridge = "-i br-orca-claude "
    expected = [
        bridge + "-m conntrack --ctstate ESTABLISHED,RELATED -j RETURN",
        bridge + "-o br-orca-claude -d 172.30.0.2/32 -j RETURN",
        bridge + "-s 172.30.0.2/32 -j RETURN",
        bridge + "-j DROP",
        "-j RETURN",
    ]
    require([firewall.normalized(x) for x in rules] ==
            [firewall.normalized(prefix+x) for x in expected], "unreviewed_base")
    return hashlib.sha256("\n".join(rules).encode()).hexdigest()


def render(site, saved):
    require(type(site) is dict and set(site) == {"image","workers","repos"}, "unexpected_config")
    image, rows, repos = site["image"], site["workers"], site["repos"]
    require(isinstance(image,str) and re.fullmatch(r"sha256:[0-9a-f]{64}", image) and
            image != "sha256:"+"0"*64, "missing_image")
    require(type(rows) is list and 1 <= len(rows) <= 64 and type(repos) is list, "bad_site")
    require(len({name(v).lower() for v in repos}) == len(repos), "duplicate_repo")
    network = dict(network="orca-fleet_z_claude_isolated", bridge="br-orca-claude",
                   proxy="orca-mihomo", service="172.30.0.2", workers={}, ports={}, image=image,
                   memory_bytes={}, base_filter=reviewed_filter(saved))
    services, ports = {}, {18790,18791}
    for row in rows:
        require(type(row) is dict and set(row) == {"node","address","port","memory","service_port"},
                "unknown_worker_option")
        node = policy.validate_node(row["node"])
        container = "orca-" + node
        port, target = row["port"], row["service_port"]
        require(node not in services and type(port) is int and type(target) is int and
                1024 <= port <= 65535 and 1024 <= target <= 65535 and
                port not in ports and target not in network["ports"].values(), "ambiguous_route")
        ports.add(port)
        require(isinstance(row["address"],str), "invalid_address")
        addr = ipaddress.IPv4Address(row["address"])
        require(ipaddress.IPv4Address("172.30.0.3") <= addr < ipaddress.IPv4Address("172.30.0.255"),
                "out_of_subnet")
        require(row["memory"] in ("1g","2g","3g","4g"), "bad_memory")
        raw = dict(container_name=container, hostname="orca-node-"+node,
                   restart="unless-stopped", depends_on=["mihomo"], networks=["z_claude_isolated"],
                   ports=[f"127.0.0.1:{port}:{port}"], env_file=["./instances/"+node+"/.env"],
                   shm_size="256m", mem_limit=row["memory"], sysctls={"net.ipv6.conf.default.disable_ipv6":1})
        services[node] = profile.worker(raw, node, TAG, str(addr))
        network["workers"][container] = str(addr)
        network["ports"][container] = target
        network["memory_bytes"][container] = profile.memory_limit(row["memory"])
    firewall.policy(network)
    nodes = list(services)
    access = dict(nodes=nodes, devices={"owner":dict(enabled=True, nodes=nodes, own_projects=False,
                                                   repos=sorted(repos), test_image=image)})
    return {"worker-services.json":{"services":services},"access.json":access,"network.json":network}


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("site",type=Path)
    ap.add_argument("filter",type=Path,help="reviewed iptables -w 5 -S text, before the first migration")
    ap.add_argument("out",type=Path,help="new directory outside the live deployment")
    args=ap.parse_args()
    os.umask(0o077)
    try:
        require(profile.ROOT.parent not in args.out.resolve().parents and
                args.out.resolve() != profile.ROOT.parent, "choose_private_staging_area")
        configs = render(json.loads(args.site.read_text(),object_pairs_hook=unique),
                         args.filter.read_text())
        args.out.mkdir(mode=0o700)
        for key, value in configs.items():
            policy.put(args.out/key,value,replace=False)
        print("Staged 3 private configuration files. No services changed.")
        return 0
    except (ValueError, policy.Denied, OSError, TypeError, KeyError) as exc:
        print("Preparation refused:", type(exc).__name__, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
