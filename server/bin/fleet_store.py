#!/usr/bin/env python3
"""Private content-addressed delivery store. No docker, shell, fetch, hook or checkout."""
import contextlib
import fcntl
import gzip
import hashlib
import json
import os
import pathlib
import re
import shutil
import sys
import time
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from fleet_snapshot import (MAX_WIRE, require, name, ID, Invalid, verify_source,
                            unpack, receipt, apply_result, safe_path)
from fleet_policy import put, validate_node


def check_scope(scope, initial, output=None):
    if scope is None:
        return
    require(type(scope) is list and 0 < len(scope) <= 128, "invalid_scope")
    for path in scope:
        safe_path(path)
        require(any(p == path or p.startswith(path+"/") for p in initial), "scope_not_found")
    files = {p for p in scope if p in initial}
    directories = tuple(p+"/" for p in scope if p not in files)
    for path in initial if output is None else output:
        require(path in files or path.startswith(directories), "outside_scope")


class Store:
    def __init__(self, root, owner):
        self.root = pathlib.Path(root) / name(owner)
        self.root.mkdir(mode=0o700, exist_ok=True, parents=True)
        self.blobs = self.root / "objects"
        self.blobs.mkdir(mode=0o700, exist_ok=True)

    def entry(self, kind, rid):
        prefix = "src-" if kind == "inputs" else "run-"
        require(isinstance(rid, str) and ID.fullmatch(rid) and rid.startswith(prefix), "invalid_id")
        return self.root / kind / (rid + ".json")

    def read(self, kind, rid):
        try:
            return json.loads(self.entry(kind, rid).read_text())
        except FileNotFoundError:
            raise Invalid("missing_" + kind)

    def put_blob(self, obj):
        payload = json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
        require(len(payload) <= MAX_WIRE, "size_limit")
        key = hashlib.sha256(payload).hexdigest()
        path = self.blobs / key
        if not path.exists():
            require(shutil.disk_usage(self.root).free > len(payload) + 2 * 1024**3, "low_disk")
            tmp = self.blobs / (".tmp-" + os.urandom(12).hex())
            try:
                with tmp.open("xb") as f:
                    f.write(gzip.compress(payload, compresslevel=3))
                    f.flush()
                    os.fsync(f.fileno())
                with contextlib.suppress(FileExistsError):
                    os.link(tmp, path)
                fd = os.open(str(self.blobs), os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
            finally:
                with contextlib.suppress(FileNotFoundError):
                    tmp.unlink()
        self.get_blob(key)
        return key

    def get_blob(self, key):
        require(bool(re.fullmatch("[a-f0-9]{64}", key)), "bad_object")
        with gzip.open(self.blobs / key, "rb") as fp:
            data = fp.read(MAX_WIRE + 1)
        require(len(data) <= MAX_WIRE and hashlib.sha256(data).hexdigest() == key, "corrupt_object")
        return json.loads(data)

    def upload(self, rid, repo, src, scope=None):
        name(repo)
        path = self.entry("inputs", rid)
        check_scope(scope, verify_source(src))
        meta = dict(source_id=rid, repo=repo, base=src["base"], input_tree=src["tree"])
        if scope is not None:
            meta["scope"] = scope
        put(path, dict(meta, object=self.put_blob(src)), replace=False)
        return meta

    def begin(self, rid, repo, source_id, node, review):
        meta = self.read("inputs", source_id)
        require(meta["repo"] == name(repo) and meta["source_id"] == source_id and type(review) is bool,
                "wrong_source")
        source = self.get_blob(meta["object"])
        check_scope(meta.get("scope"),verify_source(source))
        require(meta["input_tree"] == source["tree"] and meta["base"] == source["base"])
        binding = dict(meta, run_id=rid, node=validate_node(node), review=review)
        put(self.entry("tasks", rid), binding, replace=False)
        return {"source": source, "binding": binding}

    def verify_task(self, rid, repo, node):
        task = self.read("tasks", rid)
        require(task["run_id"] == rid and task["repo"] == name(repo) and
                task["node"] == validate_node(node), "wrong_task")
        return task

    def finish(self, rid, repo, node, rows):
        task = self.verify_task(rid, repo, node)
        before = verify_source(self.get_blob(task["object"]))
        after = unpack(rows)
        check_scope(task.get("scope"),before,after)
        result = receipt(task, before, after, time.time())
        b = self.put_blob(result)
        pointer = {"object": b, "full_sha": result["full_sha"], "tree": result["tree"]}
        path = self.entry("receipts", rid)
        try:
            put(path, pointer, replace=False)
        except FileExistsError:
            old = self.fetch(rid, repo, node)
            require(old["tree"] == result["tree"], "already_delivered")
            result = old
        self.fetch(rid, repo, node)
        return {k: v for k, v in result.items() if k not in ("files", "removed")}

    def fetch(self, rid, repo, node):
        task = self.verify_task(rid, repo, node)
        ptr = self.read("receipts", rid)
        result = self.get_blob(ptr["object"])
        require(result["source_id"] == task["source_id"] and
                result["review"] == task["review"] and result["tree"] == ptr["tree"], "binding_mismatch")
        src = self.get_blob(task["object"])
        after = apply_result(src, result, repo, rid, node, ptr["full_sha"])
        check_scope(task.get("scope"),{r[0] for r in src["files"]},after)
        return result

    def records(self):
        out = []
        for f in sorted((self.root/"inputs").glob("src-*.json"), reverse=True):
            meta = self.read("inputs", f.stem)
            out.append({k: meta[k] for k in ("repo", "source_id", "base", "input_tree")})
        return out


def main():
    os.umask(0o077)
    require(os.getuid() != 0, "store_must_be_unprivileged")
    request = json.loads(sys.stdin.buffer.read(MAX_WIRE+1))
    store = Store("/opt/orca-fleet/isolation-v29/store", request["owner"])
    op = request["operation"]
    routes = {"upload": store.upload, "begin": store.begin, "finish": store.finish,
              "fetch": store.fetch, "records": store.records}
    require(op in routes, "bad_operation")
    return routes[op](**request["args"])


if __name__ == "__main__":
    try:
        reply = {"ok": True, "value": main()}
    except Invalid as e:
        reply = {"ok": False, "error": str(e)}
    except Exception:
        reply = {"ok": False, "error": "store_failure"}
    print(json.dumps(reply, ensure_ascii=False, separators=(",", ":")))
