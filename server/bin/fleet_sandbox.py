"""Run project tests in a disposable container, with no account home or live network."""
import json
import pathlib
import subprocess
import os
import sys
import secrets

TESTS = {
    "python": ["python3", "-B", "-m", "unittest", "discover", "-s", "tests"],
    "node": ["node", "--test"],
    "npm": ["npm", "test", "--offline"],
    "offline": ["/bin/bash", "tests/run-all.sh"],
    "isolation": ["python3", "-I", "-B", "-c",
        "import pathlib,os,socket; p=pathlib.Path; "
        "assert not p('/home/coder/.claude').exists() and not p('/run/secrets/egress_proxy_url').exists(); "
        "assert not p('/var/run/docker.sock').exists(); "
        "assert not p('/git-relay').is_mount(); "
        "assert set(os.listdir('/sys/class/net'))=={'lo'}; "
        "assert p('fixture').read_text()=='test'; p('disposable').write_text('isolated')"],
}


def run(image, rows, test, timeout=180):
    if test not in TESTS:
        raise ValueError("unsupported_suite")
    label = "task-test-" + secrets.token_hex(12)
    # Only a fresh tmpfs receives the files. No untrusted volume or script path is
    # passed to Docker, and the container has neither the home nor credentials.
    cmd = ["docker", "run", "--rm", "-i", "--init", "--name", label, "--network", "none",
           "--user", "1001:1001", "--read-only", "--cap-drop", "ALL",
           "--security-opt", "no-new-privileges:true", "--pids-limit", "128",
           "--cpus", "1", "--memory", "640m", "--memory-swap", "640m",
           "--ulimit", "nofile=512:512", "--ulimit", "core=0",
           "--tmpfs", "/tmp:rw,nosuid,nodev,size=96m,mode=1777",
           "--tmpfs", "/work:rw,nosuid,nodev,size=192m,uid=1001,gid=1001,mode=700",
           "--workdir", "/work", "--entrypoint", "/usr/bin/python3", image, "-I", "-B", "-c",
           "import sys,json,os,pathlib; sys.path.insert(0,'/opt/fleet-tools'); "
           "from fleet_task import materialize; "
           "materialize(pathlib.Path('/work/src'),json.load(sys.stdin)); "
           "os.chdir('/work/src'); os.mkdir('/tmp/user',0o700); "
           "os.execvpe(sys.argv[1],sys.argv[1:],dict(HOME='/tmp/user',LANG='C.UTF-8',"
           "PATH='/usr/local/bin:/usr/bin:/bin',GIT_CONFIG_NOSYSTEM='1',CI='1'))",
           *TESTS[test]]
    try:
        p = subprocess.run(cmd, input=json.dumps(rows, ensure_ascii=False).encode(),
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=timeout)
        return {"suite": test, "ok": p.returncode == 0, "exit": p.returncode}
    except subprocess.TimeoutExpired:
        return {"suite": test, "ok": False, "exit": 124}
    finally:
        subprocess.run(["docker", "rm", "-f", label], capture_output=True, timeout=20)
