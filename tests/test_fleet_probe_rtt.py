#!/usr/bin/env python3
"""Offline unit tests for server/bin/fleet_probe.py (RTT weighting, sizing, cgroups, quotas)."""
import pathlib
import sys
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server" / "bin"))
sys.dont_write_bytecode = True
import fleet_probe  # noqa: E402


class TestFleetProbeV2(unittest.TestCase):
    def test_rtt_weighting_interactive_vs_batch(self):
        now = int(time.time())
        data = {
            "timestamp": now,
            "instances": [
                {
                    "instance": "claude-1",
                    "env_name": "us-claude-1",
                    "claude_email": "node1@example.com",
                    "claude_tier": "pro",
                    "tz": "America/New_York",
                    "eligible": True,
                    "block_reasons": [],
                    "repos": ["demo"],
                    "mem": "650MiB / 3GiB",
                    "mem_pct": "21%",
                    "in_warmup": False,
                    "quota": {"five_hour_pct": 5.0, "seven_day_pct": 10.0, "last_used_at": now - 600},
                    "egress_rtt": {"ok": True, "warm_rtt_ms": 120, "cold_tls_ms": 350, "colo": "ORD", "ts": now},
                },
                {
                    "instance": "claude-2",
                    "env_name": "us-claude-2",
                    "claude_email": "node2@example.com",
                    "claude_tier": "pro",
                    "tz": "Asia/Kolkata",
                    "eligible": True,
                    "block_reasons": [],
                    "repos": ["demo"],
                    "mem": "650MiB / 3GiB",
                    "mem_pct": "21%",
                    "in_warmup": False,
                    "quota": {"five_hour_pct": 0.0, "seven_day_pct": 0.0, "last_used_at": 0},
                    "egress_rtt": {"ok": True, "warm_rtt_ms": 486, "cold_tls_ms": 1230, "colo": "BOM", "ts": now},
                },
            ],
        }
        r_int = fleet_probe.select(data, "demo", "", "", mode="interactive")
        self.assertTrue(r_int["ok"])
        self.assertEqual(r_int["selected"]["instance"], "claude-1")

        r_bat = fleet_probe.select(data, "demo", "", "", mode="batch")
        self.assertTrue(r_bat["ok"])
        self.assertEqual(r_bat["selected"]["instance"], "claude-2")

        # Stale RTT (>3600s) fails open with 0 penalty
        data["instances"][1]["egress_rtt"]["ts"] = now - 4000
        r_stale = fleet_probe.select(data, "demo", "", "", mode="interactive")
        self.assertTrue(all(not n.startswith("rtt=") for n in r_stale["candidates"][0]["notes"]))

    def test_bytes_size(self):
        gib = 1024 ** 3
        for n, expected in (
            (0, "0B"),
            (1023, "1023B"),
            (1024, "1KiB"),
            (806277120, "768.9MiB"),
            (3 * gib, "3GiB"),
        ):
            self.assertEqual(fleet_probe.bytes_size(n), expected)

    def test_cgroup_paths(self):
        cid = "ab" * 32
        self.assertEqual(
            fleet_probe.cgroup_dirs("0::/system.slice/docker-%s.scope/init" % cid, cid)[::2],
            ("/sys/fs/cgroup/system.slice/docker-%s.scope" % cid, True),
        )
        self.assertRaises(fleet_probe.Uncertain, fleet_probe.cgroup_dirs, "0::/user.slice", cid)


if __name__ == "__main__":
    unittest.main()
