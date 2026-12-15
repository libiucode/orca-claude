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

        # Stale RTT (> RTT_STALE_SEC) fails open with 0 penalty when no fresh sample exists
        data["instances"][0]["egress_rtt"]["ts"] = now - (fleet_probe.RTT_STALE_SEC + 100)
        data["instances"][1]["egress_rtt"]["ts"] = now - (fleet_probe.RTT_STALE_SEC + 100)
        r_stale = fleet_probe.select(data, "demo", "", "", mode="interactive")
        self.assertTrue(all(not n.startswith("rtt=") for n in r_stale["candidates"][0]["notes"]))

    def test_v21_relative_rtt_crossover_and_batch_7d(self):
        now = int(time.time())
        def mk(inst, fh, sd, warm, cold):
            return {
                "instance": inst, "env_name": "us-" + inst, "claude_email": inst + "@example.com",
                "claude_tier": "pro", "tz": "UTC", "eligible": True, "block_reasons": [],
                "repos": ["demo"], "mem": "650MiB / 3GiB", "mem_pct": "20%", "in_warmup": False,
                "quota": {"five_hour_pct": fh, "seven_day_pct": sd, "last_used_at": now - 600},
                "egress_rtt": {"ok": True, "warm_rtt_ms": warm, "cold_tls_ms": cold, "ts": now},
            }
        # Interactive: fast node at 30% 5H still beats slow node at 0% 5H (crossover ~47%)
        data = {"timestamp": now, "instances": [mk("claude-1", 30.0, 10.0, 277, 900), mk("claude-3", 0.0, 5.0, 460, 1400)]}
        self.assertEqual(fleet_probe.select(data, "demo", "", "", mode="interactive")["selected"]["instance"], "claude-1")
        # Batch: 7D weighted 2x harder (0.6) so lower-7D node wins even with slower RTT
        data_b = {"timestamp": now, "instances": [mk("claude-1", 10.0, 60.0, 277, 900), mk("claude-3", 10.0, 5.0, 460, 1400)]}
        self.assertEqual(fleet_probe.select(data_b, "demo", "", "", mode="batch")["selected"]["instance"], "claude-3")

    def test_worker_and_workspace_collision_protection(self):
        now = int(time.time())
        c = fleet_probe.Container("orca-claude-3|running|Up 1h|")
        c.probe = {
            "tz": "UTC", "proxy": True, "print": 0, "worker": 1, "tui": 1,
            "has_tool_child": False, "age": 45, "repos": ["demo"],
            "repo_git_lock": False, "repo_recent_age": 999,
            "auth": {"loggedIn": True, "email": "node3@example.com", "tier": "pro"},
        }
        info = fleet_probe.build_info(c, now, {}, {}, True, None, False)
        self.assertTrue(info["busy"])
        self.assertEqual(info["busy_reason"], "busy(worker)")
        self.assertFalse(info["eligible"])

        # Git lock blocks container even if worker/tui jsonl is old
        c.probe["worker"] = 0
        c.probe["age"] = 9999
        c.probe["repo_git_lock"] = True
        info2 = fleet_probe.build_info(c, now, {}, {}, True, None, False)
        self.assertTrue(info2["busy"])
        self.assertEqual(info2["busy_reason"], "busy(git_lock)")

        # Active repo edit while interactive TUI is open avoids collision
        c.probe["repo_git_lock"] = False
        c.probe["repo_recent_age"] = 30
        info3 = fleet_probe.build_info(c, now, {}, {}, True, None, False)
        self.assertTrue(info3["busy"])
        self.assertEqual(info3["busy_reason"], "busy(repo_active)")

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
