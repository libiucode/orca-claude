"""Offline checks of the staged installation, with no host or Docker changes."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
HERE = ROOT/"server"/"isolated"
sys.path.insert(0, str(HERE))
import prepare
import bootstrap

BASE = """-A FORWARD -j DOCKER-USER
-A DOCKER-USER -j ORCA-KILLSWITCH
-A ORCA-KILLSWITCH -i br-orca-claude -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
-A ORCA-KILLSWITCH -d 172.30.0.2/32 -i br-orca-claude -o br-orca-claude -j RETURN
-A ORCA-KILLSWITCH -s 172.30.0.2/32 -i br-orca-claude -j RETURN
-A ORCA-KILLSWITCH -i br-orca-claude -j DROP
-A ORCA-KILLSWITCH -j RETURN
"""


def sample():
    site = json.loads((HERE/"site.example.json").read_text())
    site["image"] = "sha256:"+"e3"*32
    return site


class FreshSite(unittest.TestCase):
    def test_complete_worker_contract(self):
        site = sample()
        site["workers"][0]["memory"] = "4g"
        result = prepare.render(site, BASE)
        workers = result["worker-services.json"]["services"]
        net = result["network.json"]
        self.assertEqual(net["memory_bytes"], {"orca-claude-1":4*1024**3, "orca-claude-2":3*1024**3})
        rules = result["access.json"]["devices"]["owner"]
        self.assertEqual(rules["repos"], [])
        self.assertFalse(rules["own_projects"])
        self.assertEqual(rules["test_image"], site["image"])
        for node, data in workers.items():
            self.assertEqual(data["container_name"], "orca-"+node)
            self.assertTrue(data["read_only"] and data["init"])
            self.assertEqual(data["cap_drop"],["ALL"])
            self.assertNotIn("SYS_ADMIN", data["cap_add"])
            self.assertEqual(data["pids_limit"], 512)
            self.assertEqual(data["cpus"], 2)
            self.assertEqual(data["security_opt"],["no-new-privileges:true"])
            self.assertEqual(data["env_file"],["./instances/"+node+"/.env"])
            self.assertTrue(all(p.startswith("127.0.0.1:") for p in data["ports"]))
            self.assertEqual(len(data["networks"]),1)
            rw = {p.split(":")[1] for p in data["volumes"] if p.endswith(":rw")}
            self.assertEqual(rw, {"/home/coder","/run/fleet-work"})
            self.assertTrue(any(p.endswith(":/run/secrets/egress_proxy_url:ro") for p in data["volumes"]))
            self.assertFalse(any("relay" in p or "docker.sock" in p for p in data["volumes"]))
            self.assertEqual(data["environment"]["ORCA_READONLY_ROOT"], "1")
            self.assertEqual(data["environment"]["CONTAINER_WORKSPACE_DIR"], "/workspace")
            self.assertEqual(net["workers"]["orca-"+node], data["networks"]["z_claude_isolated"]["ipv4_address"])

    def test_invalid_baselines(self):
        for bad in [BASE.replace("-d 172.30.0.2/32 ",""),BASE.replace("-j DROP","-j RETURN"),
                    BASE+"-A ORCA-KILLSWITCH -j ACCEPT\n",BASE.replace("FORWARD","OTHER"),
                    BASE+"-A INPUT -j ORCA-WORKERS-IN\n",BASE.replace("br-orca-claude","br-any")]:
            with self.assertRaises(ValueError):
                prepare.render(sample(),bad)

    def test_disallow_duplicate_ambiguous_or_expanded_scope(self):
        for changes in ({"address":"172.30.0.3"}, {"address":"172.30.0.2"}, {"address":"10.0.0.99"},
                        {"node":"claude-1"},{"port":16768},{"service_port":10011},{"port":True},
                        {"port":18790},{"service_port":66666},{"privileged":True},{"memory":"6g"},
                        {"volumes":["/home:/host"]},{"node":"../foreign"}):
            with self.subTest(changes=changes), self.assertRaises((ValueError,prepare.policy.Denied)):
                site = sample()
                site["workers"][1].update(changes)
                prepare.render(site,BASE)
        for changes in ({"repos":["*"]},{"repos":["abc","aBc"]},{"image":"latest"},
                        {"own_projects":True},{"workers":[]}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                prepare.render(dict(sample(),**changes),BASE)
        with self.assertRaises(ValueError):
            json.loads('{"key":1,"key":2}',object_pairs_hook=prepare.unique)

    def test_private_output_no_overwrite(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/"site").write_text(json.dumps(sample()))
            (root/"policy").write_text(BASE)
            output = root/"rendered"
            command = [sys.executable,"-I","-B",str(HERE/"prepare.py"),"site","policy",str(output)]
            rc = subprocess.run(command,cwd=root,capture_output=True)
            self.assertEqual(rc.returncode,0,rc.stderr)
            self.assertEqual(output.stat().st_mode&0o777,0o700)
            for path in output.iterdir():
                self.assertEqual(path.stat().st_mode&0o777,0o600)
            marker = output/"network.json"
            marker.write_text("existing")
            self.assertNotEqual(subprocess.run(command,cwd=root,capture_output=True).returncode,0)
            self.assertEqual(marker.read_text(),"existing")
            (root/"link").symlink_to(output,target_is_directory=True)
            command[-1]="link"
            self.assertNotEqual(subprocess.run(command,cwd=root,capture_output=True).returncode,0)
            self.assertEqual(marker.read_text(),"existing")

    def test_refuse_existing_deployment(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/"isolation-v29").mkdir()
            env = dict(os.environ,FLEET_ROOT=tmp)
            for args in [[ROOT/"server/setup-server.sh","--mode","docker-fleet"],
                         [ROOT/"server/setup-server.sh","--mode","single"],
                         [ROOT/"server/bin/add-instance.sh","claude-2","16769","UTC","http://mihomo:10012"]]:
                rc = subprocess.run(["bash",*args],env=env,stdin=subprocess.DEVNULL,capture_output=True)
                self.assertEqual(rc.returncode,2)
                self.assertIn(b"Existing",rc.stderr)
            self.assertEqual(len(list(root.iterdir())),1)
        helper = (ROOT/"server/bin/add-instance.sh").read_text()
        self.assertNotIn("docker compose up",helper)
        self.assertNotIn("docker logs",helper)

    def test_first_use_is_drained_and_never_clobbers(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp).resolve()
            fleet=root/"fleet"
            stage=root/"review"
            site=sample()
            fixture=prepare.render(site,BASE)
            for path in ("state/locks","state/runs","instances","secrets","bin"):
                (fleet/path).mkdir(parents=True,mode=0o700)
            stage.mkdir(mode=0o700)
            for key,value in fixture.items():
                prepare.policy.put(stage/key,value,replace=False)
            for row in site["workers"]:
                base=fleet/"instances"/row["node"]
                (base/"home").mkdir(mode=0o700,parents=True)
                for f,text in ((base/".env","ORCA_PORT="+str(row["port"])+"\nTZ=UTC\n"),
                               (fleet/"secrets"/(row["node"]+".proxy"),"placeholder\n")):
                    f.write_text(text)
                    f.chmod(0o600)
            def check():
                return bootstrap.read_inputs(fleet,site,stage,BASE,site["image"],os.getuid(),os.getuid())
            for path in (fleet/"state/locks/busy",fleet/"instances/claude-1/home/active"):
                path.touch()
                with self.assertRaises(ValueError):
                    check()
                path.unlink()
            access=stage/"access.json"
            before=access.read_bytes()
            access.write_bytes(before.replace(b"false",b"true"))
            with self.assertRaises(ValueError):
                check()
            access.write_bytes(before)
            settings,zones=check()
            ids=(os.getuid(),os.getgid())
            bootstrap.initialize(fleet,settings,zones,ids,ids,ids)
            deployed=fleet/"isolation-v29"
            self.assertEqual(json.loads((deployed/"access.json").read_text()),fixture["access.json"])
            for node in ("claude-1","claude-2"):
                state=prepare.policy.state(fleet/"state",node)
                self.assertEqual(state["status"],"drained")
                self.assertTrue((deployed/"settings"/node/"localtime").is_file())
                self.assertEqual((deployed/"work"/node).stat().st_mode&0o777,0o700)
                self.assertEqual((deployed/"permits"/node/"session.lock").stat().st_mode&0o777,0o644)
                self.assertFalse((deployed/"permits"/node/"permit.json").exists())
            prepare.policy.change(fleet/"state","claude-1","review","manual_hold")
            with self.assertRaises(ValueError):
                check()
            self.assertEqual(prepare.policy.state(fleet/"state","claude-1")["status"],"review")

    def test_fleet_bundle_refuses_hub_secrets(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=subprocess.run(["bash", ROOT/"scripts/pack-client.sh","--mode","docker-fleet","--name","test",
                              "--host","example.invalid","--known-hosts","unused","--usage-hub-token",
                              "fixture","--out-dir",tmp],capture_output=True)
            self.assertEqual(p.returncode,2)
            self.assertIn(b"cannot include dashboard",p.stderr)
            self.assertFalse(any(Path(tmp).iterdir()))

    def test_scanner_does_not_echo_matches(self):
        import shutil
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/"scripts").mkdir()
            src=root/"scripts/secret-scan.sh"
            shutil.copyfile(ROOT/"scripts/secret-scan.sh",src)
            canary="sensitive"+"-fixture-for-scan"
            (root/"check.txt").write_text(canary)
            pattern=root/"patterns"
            pattern.write_text("sensitive"+"-fixture-for-scan")
            p=subprocess.run(["bash",src],env=dict(os.environ,SECRET_SCAN_EXTRA_PATTERNS_FILE=str(pattern)),
                             capture_output=True,text=True)
            self.assertEqual(p.returncode,1)
            self.assertIn("value suppressed",p.stderr)
            self.assertNotIn(canary,p.stderr+p.stdout)

    def test_fixed_roles(self):
        for line in (HERE/"sudoers").read_text().splitlines():
            self.assertTrue(line.endswith(' ""') and "*" not in line)
        self.assertIn("exec /usr/bin/env -i", (HERE/"orca-daily").read_text())
        self.assertIn("--device owner", (HERE/"orca-daily").read_text())
        self.assertIn("MaxSessions 0", (HERE/"roles.conf").read_text())
        for path in ("orca-daily","orca-daily-ssh","orca-quota-read"):
            self.assertEqual(subprocess.run(["sh",str(HERE/path),"invalid"],capture_output=True).returncode,77)
        for cmd in ("", "bash", "fleet-v1 extra"):
            p = subprocess.run(["sh", str(HERE/"orca-daily-ssh")], env={"SSH_ORIGINAL_COMMAND":cmd})
            self.assertEqual(p.returncode,77)

    def test_image_context_is_tiny_and_pinned(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            docker = root/"docker"
            docker.write_text("""#!/bin/bash
set -eu
if [[ "$1" == image ]]; then echo "$EXPECTED"; exit; fi
[[ "$1" == build && "$2" == --network=none && "$3" == --pull=false ]] || exit 9
ls -A "${!#}" > "$OUT"
""")
            docker.chmod(0o700)
            dest = root/"inventory"
            expected = sample()["image"]
            cmd=["bash",HERE/"build-image.sh","demo:verified",expected]
            env=dict(os.environ,PATH=tmp+os.pathsep+os.environ["PATH"],OUT=str(dest),EXPECTED="unreviewed")
            self.assertNotEqual(subprocess.run(cmd,env=env,capture_output=True).returncode,0)
            self.assertFalse(dest.exists())
            env["EXPECTED"]=expected
            subprocess.run(cmd,env=env,capture_output=True,check=True)
            self.assertEqual(set(dest.read_text().splitlines()),
                {"Dockerfile.isolated","entrypoint.sh","fleet_task.py","fleet_snapshot.py","fleet_session.py"})


if __name__ == "__main__":
    unittest.main()
