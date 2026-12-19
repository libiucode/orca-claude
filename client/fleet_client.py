#!/usr/bin/env python3
"""Private SSH client. Only immutable trees and a bounded JSON request cross the wire."""
import argparse
import concurrent.futures
import contextlib
import datetime
import errno
import json
import os
import pathlib
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from fleet_snapshot import (ATTACH_DIR, ID, IMAGE_EXTS, MAX_ATTACH_BYTES, MAX_ATTACH_IMAGES,
                            MAX_BYTES, MAX_FILES, MAX_WIRE, OID, VIDEO_EXTS, Invalid, apply_result,
                            check_image_magic, check_video_magic, commit_bytes, name, pack,
                            redact_sensitive_urls, require, safe_path, tree_id, unpack_attachments,
                            verify_source)

HOME = pathlib.Path.home()
CONFIG = pathlib.Path(os.getenv("ORCA_ISOLATED_CONFIG") or HOME/".config"/"orca-claude"/"isolated.json")
CAPS = {"version":"2.9.0","protocol":"isolated/1","mode":"docker-fleet","cross_account_handoff":False,
        "commands":["status","doctor","pick","board","run","dispatch","work","go","fanout","push",
                    "pull","result","runs","repos","capabilities","tunnels","egress-check"],
        "attachments":{"max_images":MAX_ATTACH_IMAGES,"max_bytes":MAX_ATTACH_BYTES,
                       "images":sorted(IMAGE_EXTS),"videos":sorted(VIDEO_EXTS)}}

SINGLE_IMAGE_COMPRESS_BYTES = 3 * 1024 * 1024
BATCH_COMPRESS_BYTES = 20 * 1024 * 1024
VIDEO_FRAME_MAX_DIM = 1280
MAX_LOCAL_IMAGE_READ = 128 * 1024 * 1024
MAX_LOCAL_VIDEO_READ = 1024 * 1024 * 1024
EST_FRAME_BYTES = 120 * 1024


def ssh(cfg, action, **kwargs):
    endpoint = cfg["endpoint"]
    require(re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*", endpoint)
            and endpoint.split("@",1)[0].lower() not in {"root","administrator","admin"}, "invalid_endpoint")
    hosts_path = pathlib.Path(cfg["known_hosts"]).expanduser().as_posix()
    require(hosts_path and not re.search(r'["\x00-\x1f\x7f]',hosts_path),"invalid_host_file")
    payload = json.dumps({"action":action,"args":kwargs},ensure_ascii=False,separators=(",",":")).encode()
    require(len(payload) <= MAX_WIRE, "size_limit")
    args = ["ssh","-T","-F","none","-o","BatchMode=yes","-o","ForwardAgent=no",
            "-o","StrictHostKeyChecking=yes","-o","IdentitiesOnly=yes","-o","ClearAllForwardings=yes",
            "-o","ConnectTimeout=12","-o","ServerAliveInterval=20","-o","ServerAliveCountMax=4",
            "-o",'UserKnownHostsFile="' + hosts_path.replace('%','%%') + '"',
            "-i",str(pathlib.Path(cfg["key"]).expanduser()),endpoint,"fleet-v1"]
    proc = subprocess.run(args,input=payload,stdout=subprocess.PIPE,
                          stderr=None if kwargs.get("stream") else subprocess.PIPE,
                          timeout=int(kwargs.get("timeout", 60))+300)
    require(proc.returncode in (0,2) and 0 < len(proc.stdout) <= MAX_WIRE, "gateway_unavailable")
    out = json.loads(proc.stdout)
    require(isinstance(out,dict) and type(out.get("ok")) is bool and out["ok"] == (proc.returncode==0),
            "bad_gateway_response")
    if not out.get("ok") and action not in ("run","pick","fetch","upload"):
        raise Invalid(out.get("error","request_failed"))
    if action == "status":
        require(out.get("protocol")=="isolated/1","wrong_protocol")
    return out


def git(directory, *args, data=None, env=None):
    proc = subprocess.run(["git","-c","core.hooksPath="+os.devnull,"-c","core.fsmonitor=false",
                           "-C",str(directory),*args],input=data,capture_output=True,
                          env=env,timeout=120)
    require(proc.returncode == 0,"git_"+args[0]+"_failed")
    return proc.stdout


def gittext(directory,*args,**kw):
    return git(directory,*args,**kw).decode().strip()


def load_source(cwd, base, scope=()):
    require(isinstance(base,str) and OID.fullmatch(base), "invalid_base")
    require(isinstance(scope,(list,tuple)) and len(scope)<=128,"invalid_scope")
    for path in scope:
        safe_path(path)
    matches = set()
    listing = git(cwd,"ls-tree","-rz","-l",base)
    todo, total = [], 0
    for line in listing.rstrip(b"\0").split(b"\0") if listing else []:
        pre, path = line.split(b"\t",1)
        if scope:
            found = [p for p in scope if path == p.encode() or path.startswith(p.encode()+b"/")]
            if not found:
                continue
            matches.update(found)
        mode, kind, sha, size = pre.decode().split()
        require(kind == "blob" and mode in ("100644","100755"), "symlink_or_submodule")
        total += int(size)
        require(total <= MAX_BYTES and len(todo)<MAX_FILES,"size_limit")
        todo.append((safe_path(path.decode()),mode,sha,int(size)))
    require(matches == set(scope), "scope_not_found")
    raw = git(cwd,"cat-file","--batch",data=b"".join((q[2]+"\n").encode() for q in todo))
    pos = 0
    files = {}
    for path,mode,sha,size in todo:
        end = raw.index(b"\n",pos)
        require(raw[pos:end].decode() == f"{sha} blob {size}","object_mismatch")
        pos = end + 1
        files[path] = (mode, raw[pos:pos+size])
        pos += size+1
    src = {"base":base, "tree":tree_id(files) if scope else gittext(cwd,"rev-parse",base+"^{tree}"), "files":pack(files)}
    verify_source(src)
    return src


def source(cwd,wip=False,scope=()):
    base = gittext(cwd,"rev-parse","--verify","HEAD^{commit}")
    dirt = bool(git(cwd,"status","--porcelain","--untracked-files=no"))
    require(not dirt or wip,"tracked_edits_use_wip")
    if dirt:
        snap = gittext(cwd,"stash","create","isolated input")
        require(OID.fullmatch(snap),"wip_missing")
        base = snap
    return load_source(cwd,base,scope)


def new_id(prefix):
    dt = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S")
    return prefix+"-"+dt+"-"+secrets.token_hex(12)


def pin_source(cwd,src,rid,scope=()):
    require(bool(ID.fullmatch(rid)) and rid.startswith("src-"))
    if scope:
        manifest = json.dumps({"include":scope,"tree":src["tree"],"base":src["base"]},ensure_ascii=False).encode()
        blob = gittext(cwd,"hash-object","-w","--stdin",data=manifest)
        git(cwd,"update-ref","refs/orca-scopes/"+rid,blob,"0"*40)
    git(cwd,"update-ref","refs/orca-inputs/"+rid,src["base"],"0"*40)


def publish(cwd,src,receipt,repo,rid,node,expected,scope=()):
    require(ID.fullmatch(rid) and OID.fullmatch(expected), "bad_receipt")
    files = apply_result(src,receipt,repo,rid,node,expected)
    if scope:
        old = {x[0] for x in src["files"]}
        allowed = {p for p in scope if p in old}
        directories = tuple(p+"/" for p in scope if p not in allowed)
        require(all(p in allowed or p.startswith(directories) for p in files),"outside_scope")
    if not receipt["changed"]:
        return None
    # Build objects via plumbing. Never run hooks, checkout, filters, or a merge.
    with tempfile.TemporaryDirectory(prefix="orca-index-") as tmp:
        env = dict(os.environ,GIT_INDEX_FILE=str(pathlib.Path(tmp)/"index"))
        git(cwd,"read-tree",src["base"],env=env)
        edits = []
        expected_entries = {}
        for path in receipt["removed"]:
            edits.append(b"0 "+b"0"*40+b"\t"+path.encode()+b"\0")
        for path,mode,_ in receipt["files"]:
            blob = gittext(cwd,"hash-object","-w","--stdin",data=files[path][1])
            expected_entries[path]=(mode,blob)
            edits.append(f"{mode} {blob}\t{path}".encode()+b"\0")
        git(cwd,"update-index","-z","--index-info",env=env,data=b"".join(edits))
        tree = gittext(cwd,"write-tree",env=env)
        if scope:
            # The service only knows the selected files. Prove that overlaying its
            # verified result kept every other path from the original parent.
            paths = git(cwd,"diff-tree","-r","-z","--name-only","--no-renames","--no-ext-diff",
                        src["base"],tree).split(b"\0")
            changed = set(receipt["removed"]) | {r[0] for r in receipt["files"]}
            require({p.decode() for p in paths if p} == changed,"outside_scope")
            seen={}
            for raw in git(cwd,"ls-tree","-rz",tree).split(b"\0"):
                if not raw:
                    continue
                pre, path = raw.split(b"\t",1)
                path = path.decode()
                if path in changed:
                    mode, kind, blob = pre.decode().split()
                    require(kind=="blob","wrong_tree")
                    seen[path]=(mode,blob)
            require(seen==expected_entries,"wrong_tree")
        else:
            require(tree==receipt["tree"],"wrong_tree")
    local = dict(receipt,tree=tree)
    actual = gittext(cwd,"hash-object","-w","-t","commit","--stdin",data=commit_bytes(local))
    if scope:
        require(tree_id(files)==receipt["tree"],"wrong_tree")
        require(gittext(cwd,"rev-parse",actual+"^{tree}")==tree,"wrong_commit")
    else:
        require(actual == expected, "wrong_commit")
    branch = "us-fleet/"+rid
    ref = "refs/heads/"+branch
    exists = subprocess.run(["git","-C",str(cwd),"show-ref","--verify","--hash",ref],capture_output=True)
    if exists.returncode:
        git(cwd,"update-ref",ref,actual,"0"*40)
    else:
        require(exists.stdout.decode().strip()==actual,"branch_collision")
    return branch


def transfer(cfg, cwd, src, repo, scope=()):
    source_id = new_id("src")
    pin_source(cwd,src,source_id,scope)
    obj = ssh(cfg,"upload",rid=source_id,repo=repo,src=src,**({"scope":list(scope)} if scope else {}))
    require(not obj.get("ok") or obj.get("scope",[])==list(scope),"scope_mismatch")
    require(obj.get("ok"),obj.get("error","upload_failed"))
    require(obj["source_id"]==source_id and obj["base"]==src["base"] and obj["repo"]==repo
            and obj["input_tree"]==src["tree"], "upload_mismatch")
    return obj


def fetch(cfg,cwd,repo,rid,node,sha,source_id):
    require(ID.fullmatch(rid) and rid.startswith("run-") and ID.fullmatch(source_id)
            and source_id.startswith("src-") and OID.fullmatch(sha),"bad_receipt")
    base=gittext(cwd,"rev-parse","--verify","refs/orca-inputs/"+source_id+"^{commit}")
    data=ssh(cfg,"fetch",rid=rid,node=node,repo=repo)
    require(data.get("ok"),data.get("error","receipt_missing"))
    row=data["receipt"]
    require(row["source_id"]==source_id,"wrong_source")
    scope_ref="refs/orca-scopes/"+source_id
    saved=gittext(cwd,"for-each-ref","--format=%(objectname)",scope_ref)
    require(type(data.get("scoped",False)) is bool and bool(saved)==data.get("scoped",False),"scope_mismatch")
    if not saved:
        return publish(cwd,load_source(cwd,base),row,repo,rid,node,sha)
    require(OID.fullmatch(saved),"invalid_scope")
    manifest=json.loads(git(cwd,"cat-file","blob",saved))
    scope=manifest["include"]
    require(scope and manifest["base"]==base and manifest["tree"]==row["input_tree"],"scope_mismatch")
    return publish(cwd,load_source(cwd,base,scope),row,repo,rid,node,sha,scope)


def node_id(s):
    if s.startswith("us-"):
        s=s[3:]
    require(re.fullmatch(r"claude-[1-9][0-9]{0,2}",s),"bad_node")
    return s


def _natural_key(s):
    return [int(tok) if tok.isdigit() else tok.casefold() for tok in re.split(r"(\d+)", s)]


def _clean_stem(filename, fallback):
    stem = pathlib.Path(filename).stem
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "_", stem).strip("_")[:48]
    return cleaned or fallback


def _clean_basename(filename):
    base = os.path.basename(str(filename))
    base = re.sub(r"[\x00-\x1f\x7f]+", "", base).strip()
    return base[:120] or "media"


def _validate_input_path(raw_path):
    require(isinstance(raw_path, str) and bool(raw_path.strip()) and
            not re.search(r"[\x00-\x1f\x7f]", raw_path), "invalid_attachment_path")
    parts = pathlib.PurePath(raw_path).parts
    require(".." not in parts, "invalid_attachment_path", "附件路径禁止包含 '..'")
    return raw_path


def _open_regular_nofollow(path_str, dir_fd=None):
    flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(path_str, flags, dir_fd=dir_fd)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise Invalid("symlink_not_allowed", "拒绝符号链接附件: " + _clean_basename(path_str))
        if exc.errno == errno.ENOENT:
            raise Invalid("attachment_not_found", "附件文件不存在: " + _clean_basename(path_str))
        if exc.errno == errno.EISDIR:
            raise Invalid("invalid_attachment", "目录请使用 --attach-dir 指定")
        raise Invalid("attachment_unreadable", "无法读取附件: " + _clean_basename(path_str))
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise Invalid("invalid_attachment", "仅允许常规文件作为附件: " + _clean_basename(path_str))
        return fd, st
    except Exception:
        os.close(fd)
        raise


def _read_media_file(path_str, full_path, dir_fd=None):
    fd, st = _open_regular_nofollow(path_str, dir_fd=dir_fd)
    try:
        ext = pathlib.Path(path_str).suffix.lower()
        if ext in IMAGE_EXTS:
            require(0 < st.st_size <= MAX_LOCAL_IMAGE_READ, "attachment_size_limit")
            with os.fdopen(fd, "rb") as fp:
                fd = -1
                data = fp.read(MAX_LOCAL_IMAGE_READ + 1)
            require(0 < len(data) <= MAX_LOCAL_IMAGE_READ, "attachment_size_limit")
            require(check_image_magic(ext, data), "invalid_attachment_magic",
                    "图片魔数与扩展名不匹配: " + _clean_basename(path_str))
            return {"kind": "image", "source_name": _clean_basename(path_str),
                    "ext": ".jpg" if ext == ".jpeg" else ext, "size": len(data), "data": data}
        if ext in VIDEO_EXTS:
            require(0 < st.st_size <= MAX_LOCAL_VIDEO_READ, "attachment_size_limit")
            with os.fdopen(fd, "rb") as fp:
                fd = -1
                head = fp.read(64)
            require(check_video_magic(ext, head), "invalid_attachment_magic",
                    "视频魔数与扩展名不匹配: " + _clean_basename(path_str))
            return {"kind": "video", "source_name": _clean_basename(path_str),
                    "ext": ext, "size": st.st_size, "path": full_path}
        raise Invalid("unsupported_media_type", "不支持的附件类型: " + _clean_basename(path_str))
    finally:
        if fd >= 0:
            os.close(fd)


def _collect_media_inputs(attach_paths, attach_dirs):
    items = []
    for raw in attach_paths:
        p = _validate_input_path(raw)
        items.append(_read_media_file(p, p))
    for raw_dir in attach_dirs:
        d = _validate_input_path(raw_dir)
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        try:
            dfd = os.open(d, flags)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise Invalid("symlink_not_allowed", "拒绝符号链接目录: " + _clean_basename(d))
            if exc.errno == errno.ENOENT:
                raise Invalid("attachment_not_found", "附件目录不存在: " + _clean_basename(d))
            if exc.errno == errno.ENOTDIR:
                raise Invalid("invalid_attachment_dir", "不是有效目录: " + _clean_basename(d))
            raise Invalid("attachment_unreadable", "无法读取附件目录: " + _clean_basename(d))
        try:
            entries = sorted(os.listdir(dfd), key=_natural_key)
            found = 0
            for entry in entries:
                if entry.startswith("."):
                    continue
                st = os.stat(entry, dir_fd=dfd, follow_symlinks=False)
                if stat.S_ISLNK(st.st_mode):
                    raise Invalid("symlink_not_allowed", "目录内禁止符号链接: " + _clean_basename(entry))
                if not stat.S_ISREG(st.st_mode):
                    continue
                ext = pathlib.Path(entry).suffix.lower()
                if ext not in IMAGE_EXTS and ext not in VIDEO_EXTS:
                    continue
                items.append(_read_media_file(entry, os.path.join(d, entry), dir_fd=dfd))
                found += 1
            require(found > 0, "no_media_found", "目录中未找到合法图片或视频: " + _clean_basename(d))
        finally:
            os.close(dfd)
    return items


def _parse_fps(rate_str):
    if not rate_str or rate_str in ("0/0", "N/A"):
        return 0.0
    try:
        if "/" in str(rate_str):
            num, den = str(rate_str).split("/", 1)
            den_f = float(den)
            return round(float(num) / den_f, 3) if den_f > 0 else 0.0
        return round(float(rate_str), 3)
    except (ValueError, ZeroDivisionError):
        return 0.0


def _probe_video(video_path, source_name, size_bytes, ffprobe_bin):
    proc = subprocess.run(
        [ffprobe_bin, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", video_path],
        stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30
    )
    require(proc.returncode == 0 and proc.stdout.strip(), "video_probe_failed",
            "无法解析视频元数据: " + source_name)
    try:
        info = json.loads(proc.stdout)
    except ValueError:
        raise Invalid("video_probe_failed", "视频元数据解析失败: " + source_name)
    streams = info.get("streams") or []
    fmt = info.get("format") or {}
    vstream = next((s for s in streams if isinstance(s, dict) and s.get("codec_type") == "video"), None)
    astream = next((s for s in streams if isinstance(s, dict) and s.get("codec_type") == "audio"), None)
    require(vstream is not None, "video_probe_failed", "文件中未找到视频流: " + source_name)
    dur = 0.0
    for cand in (fmt.get("duration"), vstream.get("duration")):
        try:
            val = float(cand)
            if val > 0:
                dur = round(val, 3)
                break
        except (TypeError, ValueError):
            pass
    fps = _parse_fps(vstream.get("avg_frame_rate")) or _parse_fps(vstream.get("r_frame_rate"))
    if dur <= 0 and fps > 0:
        try:
            nb = int(vstream.get("nb_frames") or 0)
            if nb > 0:
                dur = round(nb / fps, 3)
        except (TypeError, ValueError):
            pass
    width = int(vstream.get("width") or 0)
    height = int(vstream.get("height") or 0)
    return {
        "source_name": source_name,
        "duration_sec": max(0.0, dur),
        "width": max(0, width),
        "height": max(0, height),
        "fps": max(0.0, fps),
        "video_codec": str(vstream.get("codec_name") or "")[:64],
        "audio_codec": str((astream or {}).get("codec_name") or "")[:64],
        "has_audio": astream is not None,
        "size_bytes": int(size_bytes),
    }


def _frame_timestamps(duration_sec, count):
    if duration_sec and duration_sec > 0:
        cap = max(0.0, duration_sec - 0.05) if duration_sec > 0.1 else max(0.0, duration_sec * 0.5)
        return [round(max(0.0, min(duration_sec * (i + 0.5) / count, cap)), 3) for i in range(count)]
    return [0.0]


def _extract_video_frames(video_path, timestamps, tmpdir, ffmpeg_bin, prefix):
    frames = []
    vf = "scale='min(iw,{d})':'min(ih,{d})':force_original_aspect_ratio=decrease".format(d=VIDEO_FRAME_MAX_DIM)
    for idx, ts in enumerate(timestamps, 1):
        out_path = os.path.join(tmpdir, "{}_f{:02d}.jpg".format(prefix, idx))
        for seek_ts in (ts, 0.0):
            proc = subprocess.run(
                [ffmpeg_bin, "-v", "error", "-nostdin", "-y", "-ss", "{:.3f}".format(seek_ts),
                 "-i", video_path, "-frames:v", "1", "-vf", vf, "-q:v", "3", "-f", "image2", out_path],
                stdin=subprocess.DEVNULL, capture_output=True, timeout=60
            )
            if proc.returncode == 0 and os.path.isfile(out_path) and os.path.getsize(out_path) > 0:
                break
        require(os.path.isfile(out_path) and os.path.getsize(out_path) > 0, "video_extract_failed",
                "视频抽帧失败: " + _clean_basename(video_path))
        data = pathlib.Path(out_path).read_bytes()
        require(check_image_magic(".jpg", data), "video_extract_failed",
                "视频抽帧输出异常: " + _clean_basename(video_path))
        frames.append((ts, data))
    return frames


def _compress_image(data, ext, max_dim, q_ffmpeg, q_sips, tmpdir, tag, ffmpeg_bin, sips_bin):
    in_path = os.path.join(tmpdir, "in_{}{}".format(tag, ext))
    out_path = os.path.join(tmpdir, "out_{}.jpg".format(tag))
    pathlib.Path(in_path).write_bytes(data)
    if ffmpeg_bin:
        vf = "scale='min(iw,{d})':'min(ih,{d})':force_original_aspect_ratio=decrease".format(d=max_dim)
        proc = subprocess.run(
            [ffmpeg_bin, "-v", "error", "-nostdin", "-y", "-i", in_path, "-frames:v", "1",
             "-vf", vf, "-q:v", str(q_ffmpeg), "-f", "mjpeg", out_path],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=60
        )
        if proc.returncode == 0 and os.path.isfile(out_path) and os.path.getsize(out_path) > 0:
            out_bytes = pathlib.Path(out_path).read_bytes()
            if check_image_magic(".jpg", out_bytes):
                return out_bytes
    if sips_bin:
        need_resize = False
        probe = subprocess.run([sips_bin, "-g", "pixelWidth", "-g", "pixelHeight", in_path],
                               stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20)
        if probe.returncode == 0:
            dims = [int(m) for m in re.findall(r":\s*(\d+)", probe.stdout)]
            if dims and max(dims) > max_dim:
                need_resize = True
        cmd = [sips_bin]
        if need_resize:
            cmd += ["-Z", str(max_dim)]
        cmd += ["-s", "format", "jpeg", "-s", "formatOptions", str(q_sips), in_path, "--out", out_path]
        proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
        if proc.returncode == 0 and os.path.isfile(out_path) and os.path.getsize(out_path) > 0:
            out_bytes = pathlib.Path(out_path).read_bytes()
            if check_image_magic(".jpg", out_bytes):
                return out_bytes
    return None


def _fmt_size(n):
    if n >= 1024 * 1024:
        return "{:.2f} MiB".format(n / (1024.0 * 1024.0))
    return "{:.1f} KiB".format(n / 1024.0)


def prepare_attachments(attach_paths, attach_dirs, video_frames=8, max_image_dim=1600, dry_run=False):
    require(1 <= video_frames <= 24, "invalid_video_frames")
    require(256 <= max_image_dim <= 8192, "invalid_max_image_dim")
    raw_items = _collect_media_inputs(attach_paths, attach_dirs)
    require(bool(raw_items), "no_media_found")

    has_video = any(x["kind"] == "video" for x in raw_items)
    ffmpeg_bin = shutil.which("ffmpeg")
    ffprobe_bin = shutil.which("ffprobe")
    sips_bin = shutil.which("sips") if sys.platform == "darwin" else None
    if has_video and (not ffmpeg_bin or not ffprobe_bin):
        raise Invalid(
            "ffmpeg_required_for_video",
            "处理视频附件需要本机安装 ffmpeg 和 ffprobe（macOS 可执行: brew install ffmpeg）",
        )

    plan_items = []
    planned_images = 0
    video_count = 0
    est_bytes = 0
    compression_needed = False

    for idx, item in enumerate(raw_items, 1):
        prefix = "{:02d}".format(idx)
        if item["kind"] == "image":
            stem = _clean_stem(item["source_name"], "img")
            will_compress = item["size"] > SINGLE_IMAGE_COMPRESS_BYTES
            if will_compress:
                compression_needed = True
            target_ext = ".jpg" if will_compress else item["ext"]
            target_path = "{}/{}_{}{}".format(ATTACH_DIR, prefix, stem, target_ext)
            planned_images += 1
            est_bytes += min(item["size"], 600 * 1024) if will_compress else item["size"]
            plan_items.append({
                "kind": "image", "index": idx, "prefix": prefix, "stem": stem,
                "source_name": item["source_name"], "ext": item["ext"],
                "target_path": target_path, "orig_bytes": item["size"],
                "will_compress": will_compress, "data": item["data"],
            })
        else:
            stem = _clean_stem(item["source_name"], "video")
            meta = _probe_video(item["path"], item["source_name"], item["size"], ffprobe_bin)
            ts_list = _frame_timestamps(meta["duration_sec"], video_frames)
            frame_paths = ["{}/{}_{}_frame_{:02d}.jpg".format(ATTACH_DIR, prefix, stem, i)
                           for i in range(1, len(ts_list) + 1)]
            meta_path = "{}/{}_{}_video_meta.json".format(ATTACH_DIR, prefix, stem)
            planned_images += len(ts_list)
            video_count += 1
            est_bytes += len(ts_list) * EST_FRAME_BYTES + 1024
            plan_items.append({
                "kind": "video", "index": idx, "prefix": prefix, "stem": stem,
                "source_name": item["source_name"], "path": item["path"],
                "meta": meta, "timestamps": ts_list,
                "frame_paths": frame_paths, "meta_path": meta_path,
            })

    require(planned_images <= MAX_ATTACH_IMAGES, "attachment_limit_exceeded",
            "附件图片与视频抽帧总数 {} 超过上限 {}".format(planned_images, MAX_ATTACH_IMAGES))

    if est_bytes > BATCH_COMPRESS_BYTES:
        compression_needed = True

    if dry_run:
        if est_bytes > MAX_ATTACH_BYTES and not (ffmpeg_bin or sips_bin):
            raise Invalid("attachment_size_limit",
                          "附件总大小超过 24 MiB 上限且本机缺少 ffmpeg/sips 压缩工具")
        dry_items = []
        for it in plan_items:
            if it["kind"] == "image":
                dry_items.append({
                    "kind": "image", "source_name": it["source_name"],
                    "target_path": it["target_path"], "bytes": it["orig_bytes"],
                    "will_compress": it["will_compress"] or compression_needed,
                })
            else:
                m = it["meta"]
                dry_items.append({
                    "kind": "video", "source_name": it["source_name"],
                    "duration_sec": m["duration_sec"], "width": m["width"], "height": m["height"],
                    "fps": m["fps"], "video_codec": m["video_codec"], "has_audio": m["has_audio"],
                    "frames_planned": len(it["timestamps"]), "timestamps_sec": it["timestamps"],
                    "meta_path": it["meta_path"], "frame_paths": it["frame_paths"],
                })
        return None, "", {
            "validation": "ok",
            "image_count": planned_images,
            "video_count": video_count,
            "estimated_bytes": est_bytes,
            "limit_bytes": MAX_ATTACH_BYTES,
            "limit_images": MAX_ATTACH_IMAGES,
            "compression_needed": compression_needed,
            "items": dry_items,
        }

    # Real preparation inside an auto-cleaned temporary directory (zero local residue).
    files = {}
    manifest_lines = [
        "[附件清单 / Attachments in ./{}/]".format(ATTACH_DIR),
        "请使用 Read 工具逐一查看以下只读附件文件：",
    ]
    image_entries = []  # mutable list for optional batch re-compression

    with tempfile.TemporaryDirectory(prefix="orca-media-") as tmpdir:
        for it in plan_items:
            if it["kind"] == "image":
                data = it["data"]
                ext = it["ext"]
                compressed = False
                if len(data) > SINGLE_IMAGE_COMPRESS_BYTES:
                    out = _compress_image(data, ext, max_image_dim, 3, 85, tmpdir,
                                          "img_" + it["prefix"], ffmpeg_bin, sips_bin)
                    if out is not None and len(out) < len(data):
                        data = out
                        ext = ".jpg"
                        compressed = True
                path = "{}/{}_{}{}".format(ATTACH_DIR, it["prefix"], it["stem"], ext)
                image_entries.append({
                    "kind": "image", "path": path, "ext": ext, "data": data,
                    "source_name": it["source_name"], "prefix": it["prefix"],
                    "stem": it["stem"], "compressed": compressed,
                })
            else:
                frames = _extract_video_frames(it["path"], it["timestamps"], tmpdir, ffmpeg_bin,
                                               "vid_" + it["prefix"])
                frame_entries = []
                for f_idx, (ts, fdata) in enumerate(frames, 1):
                    fpath = it["frame_paths"][f_idx - 1]
                    entry = {"kind": "frame", "path": fpath, "ext": ".jpg", "data": fdata,
                             "ts": ts, "compressed": False, "tag": "{}_f{:02d}".format(it["prefix"], f_idx)}
                    image_entries.append(entry)
                    frame_entries.append(entry)
                meta_obj = dict(it["meta"], frames_extracted=len(frames), frame_files=it["frame_paths"])
                meta_bytes = (json.dumps(meta_obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
                files[it["meta_path"]] = ("100644", meta_bytes)
                it["_meta_obj"] = meta_obj
                it["_frame_entries"] = frame_entries

        def total_bytes():
            return sum(len(v[1]) for v in files.values()) + sum(len(e["data"]) for e in image_entries)

        # Pass 1: if total > 20 MiB, compress remaining uncompressed images.
        if total_bytes() > BATCH_COMPRESS_BYTES and (ffmpeg_bin or sips_bin):
            for idx_e, e in enumerate(image_entries):
                if e["kind"] == "image" and not e["compressed"]:
                    out = _compress_image(e["data"], e["ext"], max_image_dim, 4, 82, tmpdir,
                                          "b1_{}".format(idx_e), ffmpeg_bin, sips_bin)
                    if out is not None and len(out) < len(e["data"]):
                        e["data"] = out
                        e["ext"] = ".jpg"
                        e["path"] = "{}/{}_{}.jpg".format(ATTACH_DIR, e["prefix"], e["stem"])
                        e["compressed"] = True

        # Pass 2: if total STILL > 24 MiB, tighter fallback pass across images and frames.
        if total_bytes() > MAX_ATTACH_BYTES and (ffmpeg_bin or sips_bin):
            tight_dim = min(max_image_dim, 1200)
            for idx_e, e in enumerate(image_entries):
                out = _compress_image(e["data"], e["ext"], tight_dim, 6, 72, tmpdir,
                                      "b2_{}".format(idx_e), ffmpeg_bin, sips_bin)
                if out is not None and len(out) < len(e["data"]):
                    e["data"] = out
                    if e["kind"] == "image":
                        e["ext"] = ".jpg"
                        e["path"] = "{}/{}_{}.jpg".format(ATTACH_DIR, e["prefix"], e["stem"])
                    e["compressed"] = True

        final_bytes = total_bytes()
        require(final_bytes <= MAX_ATTACH_BYTES, "attachment_size_limit",
                "附件总大小 {} 超过 24 MiB 上限".format(_fmt_size(final_bytes)))

        for e in image_entries:
            files[e["path"]] = ("100644", e["data"])

        # Build concise manifest in input order (never expose local directory paths).
        img_by_prefix = {e["prefix"]: e for e in image_entries if e["kind"] == "image"}
        for it in plan_items:
            if it["kind"] == "image":
                e = img_by_prefix[it["prefix"]]
                manifest_lines.append("- ./{} (image, orig: {}, {})".format(
                    e["path"], it["source_name"], _fmt_size(len(e["data"]))))
            else:
                m = it["_meta_obj"]
                manifest_lines.append(
                    "- ./{} (video metadata, orig: {}, {}s, {}x{}, {}fps, {}, audio={}, {} frames)".format(
                        it["meta_path"], m["source_name"], m["duration_sec"], m["width"], m["height"],
                        m["fps"], m["video_codec"] or "unknown", "yes" if m["has_audio"] else "no",
                        m["frames_extracted"]))
                for fe in it["_frame_entries"]:
                    manifest_lines.append("  - ./{} (t={}s, {})".format(
                        fe["path"], fe["ts"], _fmt_size(len(fe["data"]))))

    packed = pack(files)
    unpack_attachments(packed)
    return packed, "\n".join(manifest_lines), {
        "image_count": planned_images,
        "video_count": video_count,
        "total_bytes": final_bytes,
    }


def parse(argv):
    p=argparse.ArgumentParser(prog="us-claude",allow_abbrev=False,description="Isolated Claude tasks · verified per-run delivery")
    p.add_argument("command",nargs="?",default="")
    p.add_argument("rest",nargs="*")
    for f in ("json","quiet","dry-run","no-pull","wip","review","stream","fresh","deep",
              "check-egress","check-rtt","no-check-rtt","no-latest","preflight"):
        p.add_argument("--"+f,action="store_true")
    for f in ("repo","prefer","exclude","model","effort","prompt","prompt-file","spec","spec-file",
              "ref","source","run-id","suite","node","tasks-file","pick-mode","mode"):
        p.add_argument("--"+f,default="")
    p.add_argument("--permission-mode",choices=["acceptEdits","plan"],default="acceptEdits")
    p.add_argument("-C","--dir",dest="cwd",default="")
    p.add_argument("--sync",nargs="?",const=".",default="")
    p.add_argument("--timeout-sec",type=int,default=900)
    p.add_argument("--max-parallel",type=int,default=4)
    p.add_argument("--include",action="append",default=[],metavar="PATH",help="send only this tracked project-relative file or directory, repeatable")
    p.add_argument("--attach","--media",dest="attach",action="append",default=[],metavar="PATH",help="attach an image or video file (repeatable)")
    p.add_argument("--attach-dir",dest="attach_dir",action="append",default=[],metavar="DIR",help="attach all valid images/videos in a directory in natural order (repeatable)")
    p.add_argument("--video-frames",type=int,default=8,metavar="N",help="number of evenly spaced frames to extract per video (1..24, default: 8)")
    p.add_argument("--max-image-dim",type=int,default=1600,metavar="PX",help="max image dimension when auto-resizing oversized images/batches (default: 1600)")
    p.add_argument("-t","--task",action="append",default=[])
    p.add_argument("--progress",choices=["text","ndjson"],default="text")
    p.add_argument("--max-attempts",type=int,choices=[1],default=1)
    o=p.parse_intermixed_args(argv)
    if not o.command:
        o.command="run" if (o.prompt or o.prompt_file or o.spec or o.spec_file or o.attach or o.attach_dir) else "status"
    return o


def quota_notice(q):
    """Report sample quality separately from access and login health."""
    if not isinstance(q,dict) or type(q.get("updated_at")) is not int or q["updated_at"] <= 0:
        return "no_sample"
    if q.get("stale") is not False or q.get("refresh_ok") is False:
        return "cached"
    if any(type(q.get(key)) not in (int,float) or not 0 <= q[key] <= 100
           for key in ("five_hour_pct","seven_day_pct")):
        return "incomplete"
    return ""


def sample_time(q):
    try:
        t=q.get("updated_at")
        if type(t) is int and t > 0:
            return datetime.datetime.fromtimestamp(t,datetime.timezone.utc).astimezone().isoformat(timespec="seconds")
    except (OverflowError,OSError,ValueError):
        pass
    return "unknown"


def doctor(summary,ports):
    import socket
    checks=[]
    def check(k,b):
        checks.append({"name":k,"status":"PASS" if b else "FAIL"})
    check("protocol",summary.get("protocol")=="isolated/1")
    check("firewall",summary.get("killswitch_active") is True)
    check("sidecar",summary.get("mihomo_status")=="running")
    rows=summary.get("instances",[])
    ready=sum(x.get("eligible") is True for x in rows)
    check("status",bool(rows) and summary.get("total")==len(rows) and ready==summary.get("ready_idle")
          and all(type(x.get("eligible")) is bool and x.get("policy_state") in
                  ("ready","review","drained","running") for x in rows))
    check("ready",ready>0)
    for port in ports:
        try:
            with socket.create_connection(("127.0.0.1",int(port)),timeout=1):
                check("tunnel-"+str(port),True)
        except OSError:
            check("tunnel-"+str(port),False)
    for row in rows:
        q=row.get("quota") or {}
        notice=quota_notice(q)
        if notice:
            checks.append({"name":"quota-"+str(row.get("instance","unknown")),"status":"WARN",
                           "reason":notice,"sampled_at":sample_time(q) if isinstance(q,dict) else "unknown"})
    warned=sum(x["status"]=="WARN" for x in checks)
    failed=sum(x["status"]=="FAIL" for x in checks)
    return {"ok":failed==0, "checks":checks, "mode":"docker-fleet","fail":failed,
            "pass":len(checks)-failed-warned,"skip":0,"warn":warned,
            "ready_idle":ready,"total":len(rows)}


def execute(cfg, o):
    cmd=o.command
    has_attach=bool(o.attach or o.attach_dir)
    require(not o.include or cmd in ("work","push","go","fanout") or (cmd in ("run","dispatch") and o.sync),"include_requires_source")
    require(not has_attach or cmd in ("run","dispatch","work","go","fanout"),"attach_requires_task")
    if cmd=="capabilities":
        return {"ok":True,**CAPS,"protocolVersion":"1.0","configuredMode":"docker-fleet",
                "platform":"windows" if os.name=="nt" else sys.platform,"operations":CAPS["commands"],
                "modes":["single","docker-fleet"],"preflightChecks":["firewall","sidecar","status","ready"],
                "usageHubSupported":True,"installBundleScripts":{"unix":"install-bundle.sh",
                "windows":"install-bundle.ps1","packager":"scripts/pack-client.sh"}}
    require(not o.dry_run or cmd in ("work","go","push","run","dispatch","fanout"),
            "dry_run_requires_submission")
    if cmd=="handoff":
        return {"ok":False,"error":"cross_node_handoff_disabled"}
    if cmd not in CAPS["commands"]:
        if cmd in {"cooldown","pair","ssh","exec","add-node","mux","enable","release","hold","recover","drain","install","setup","uninstall","tunnel","revoke","review-clear","unlock","admin","config","clear","reset","service",
                   "grant-project","revoke-project","revoke-device","archive","run_info","fetch","upload",
                   "publish","login","logout","auth","policy","grant","delete","restart","stop","start"}:
            return {"ok":False,"error":"admin_only"}
        # Preserve a quoted free-form request without turning an unknown command
        # or misspelled operator verb into a paid model call.
        require(not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_-]*",cmd), "unknown_command_use_run")
        o.rest.insert(0,cmd)
        cmd="run"
    if cmd in ("status","board","doctor","egress-check","tunnels"):
        require(not o.rest or (cmd=="tunnels" and o.rest==["status"]),"unsupported_operation")
        summary=ssh(cfg,"status",fresh=True) if o.fresh else ssh(cfg,"status")
        if cmd in ("doctor","egress-check","tunnels"):
            return doctor(summary,cfg.get("ports",[]))
        if cmd=="board":
            summary["runs"]=ssh(cfg,"runs").get("runs",[])[:5]
        return summary
    if cmd=="result":
        rid=o.run_id or (o.rest[0] if len(o.rest)==1 else "")
        require(ID.fullmatch(rid) and rid.startswith("run-"), "explicit_run_required")
        return ssh(cfg,"result",rid=rid)
    if cmd in ("runs","repos"):
        return ssh(cfg,cmd)
    prefer=node_id(o.prefer or o.node) if (o.prefer or o.node) else ""
    exclude=[node_id(x) for x in o.exclude.split(",") if x]
    if cmd=="pick":
        return ssh(cfg,"pick",prefer=prefer,exclude=exclude)
    require(not o.source or (cmd in ("run","dispatch") and o.repo and not o.sync),"source_requires_explicit_repo")
    require(not o.prefer or not o.node or node_id(o.prefer)==node_id(o.node),"ambiguous_node")
    work=cmd in ("work","go","push","pull","fanout") or bool(o.sync)
    require(not o.wip or work,"wip_requires_work")
    require(not o.suite or work or o.repo,"tests_require_source")
    if work and not (o.cwd or o.sync) and o.rest and pathlib.Path(o.rest[0]).is_dir():
        o.cwd=o.rest.pop(0)
    cwd=pathlib.Path(o.cwd or o.sync or ".").resolve()
    if work:
        cwd=pathlib.Path(gittext(cwd,"rev-parse","--show-toplevel"))
    repo=name(o.repo or cwd.name) if work else (name(o.repo) if o.repo else "")
    if cmd=="pull":
        require(not (o.ref and o.run_id),"ambiguous_run")
        require(not o.ref or re.fullmatch(r"(?:refs/heads/)?(?:runs/|us-fleet/)?run-[a-f0-9-]+",o.ref),"explicit_run_required")
        rid=(o.ref or o.run_id).split("/")[-1]
        require(ID.fullmatch(rid) and rid.startswith("run-"),"explicit_run_required")
        meta=ssh(cfg,"run_info",rid=rid).get("record")
        require(meta and meta["repo"]==repo and meta.get("relay_sync",{}).get("synced") is True,"missing_delivery")
        branch=fetch(cfg,cwd,repo,rid,meta["instance"],meta["relay_sync"]["full_sha"],meta["source_id"])
        return {"ok":True,"run_id":rid,"local_branch":branch,"merged":"no",
                "delivery_sha":meta["relay_sync"]["full_sha"],
                "local_sha":gittext(cwd,"rev-parse","refs/heads/"+branch) if branch else None}
    prompts=o.task.copy()
    if cmd=="fanout":
        require(not o.rest and not (o.prompt or o.spec or o.prompt_file or o.spec_file), "independent_tasks_required")
        if o.tasks_file:
            prompts.extend(line for line in pathlib.Path(o.tasks_file).read_text().splitlines() if line.strip())
        require(1 <= len(prompts) <= 8 and 1<=o.max_parallel<=8 and not prefer and all(q.strip() for q in prompts)
                and len(set(q.strip() for q in prompts))==len(prompts),"independent_tasks_required")
    elif cmd!="push":
        require(not prompts,"unexpected_tasks")
        prompt=o.prompt or o.spec or " ".join(o.rest)
        if o.prompt_file or o.spec_file:
            prompt=pathlib.Path(o.prompt_file or o.spec_file).read_text()
        if not prompt and not sys.stdin.isatty():
            prompt=sys.stdin.read()
        if not (o.dry_run and has_attach):
            require(bool(prompt.strip()),"missing_prompt")
        prompts=[prompt]
    require(not o.run_id and not o.ref,"run_id_for_retrieval_only")
    require(10 <= o.timeout_sec <= 7200, "invalid_timeout")
    require(o.effort in ("","low","medium","high","xhigh","max"),"invalid_effort")
    require(not o.suite or o.suite in ("python","node","npm","offline"),"bad_suite")
    scope=sorted({safe_path(p.removesuffix("/")) for p in o.include})
    if o.dry_run:
        # Exercise the same local filters without uploading or invoking the service.
        checked=source(cwd,o.wip,scope) if work else None
        out={"ok":True,"dry_run":True,"files":len(checked["files"]) if checked else 0,"scoped":bool(scope),"operation":cmd,"repo":repo,"tasks":len(prompts),
             "review":o.review,"suite":o.suite,"merge":False}
        if has_attach:
            _,_,att_plan=prepare_attachments(o.attach,o.attach_dir,o.video_frames,o.max_image_dim,dry_run=True)
            out["attachments"]=att_plan
        return out
    attach_rows, attach_manifest = None, ""
    if has_attach:
        attach_rows, attach_manifest, _ = prepare_attachments(o.attach,o.attach_dir,o.video_frames,o.max_image_dim,dry_run=False)
        prompts = [(p.rstrip() + "\n\n" + attach_manifest) for p in prompts]
        require(all(len(p) <= 128000 for p in prompts), "bad_prompt")
    if work:
        src=source(cwd,o.wip,scope)
        if cmd=="push":
            return transfer(cfg,cwd,src,repo,scope)
    else:
        src=None
    if not work and repo:
        sid=o.source
        if not sid:
            data=ssh(cfg,"repos")["repos"]
            ids=[x["source_id"] for x in data if x["repo"]==repo]
            require(len(ids)==1,"specify_source_id_or_sync")
            sid=ids[0]
    else:
        sid=""
    # Resolve all prospective nodes before creating any remote input. The
    # server repeats eligibility and ACL checks inside the exclusive node lock.
    assigned=[]
    for _ in prompts:
        chosen=ssh(cfg,"pick",prefer=prefer,exclude=exclude)
        require(chosen["ok"],"no_eligible_node")
        node=node_id(chosen["selected"]["instance"])
        require((not prefer or node==prefer) and node not in exclude,"wrong_assignment")
        exclude.append(node)
        assigned.append(node)
    jobs=[]
    for prompt,node in zip(prompts,assigned):
        source_id=transfer(cfg,cwd,src,repo,scope)["source_id"] if work else sid
        req=dict(repo=repo,source_id=source_id,run_id=new_id("run"),node=node,prompt=prompt,
                 model=o.model,effort=o.effort,review=o.review or o.permission_mode=="plan",
                 timeout=o.timeout_sec,suite=o.suite,stream=o.stream)
        if attach_rows:
            req["attachments"]=attach_rows
        jobs.append(req)
    def launch(req):
        rid=req["run_id"]
        if not o.quiet:
            print("Task",rid,"·","us-"+req["node"],file=sys.stderr,flush=True)
        try:
            out=ssh(cfg,"run",**req)
            require(out.get("run_id",rid)==rid and out.get("failovers",0)==0 and
                    out.get("instance",req["node"])==req["node"],"wrong_assignment")
            if out.get("ok") and repo:
                d=out["relay_sync"]
                require(d["synced"] is True and d["source_id"]==req["source_id"] and d["run_id"]==rid
                        and d["node"]==req["node"] and d["repo"]==repo and OID.fullmatch(d["full_sha"]),
                        "wrong_receipt")
                if work and not o.no_pull:
                    out["local_branch"]=fetch(cfg,cwd,repo,rid,req["node"],d["full_sha"],req["source_id"])
                    if out["local_branch"]:
                        out["local_sha"]=gittext(cwd,"rev-parse","refs/heads/"+out["local_branch"])
                out["merged"]="no"
            return out
        except Exception as e:
            return {"ok":False,"run_id":rid,"error":str(e) if isinstance(e,Invalid) else "check_receipt_before_retry"}
    if cmd=="fanout":
        with concurrent.futures.ThreadPoolExecutor(max_workers=o.max_parallel) as pool:
            result=list(pool.map(launch,jobs))
        return {"ok":all(x["ok"] for x in result),"tasks":result}
    return launch(jobs[0])


def main(argv):
    if argv==["help"]:
        argv=["--help"]
    o=parse(argv)
    try:
        cfg={} if o.command in ("capabilities","handoff") or o.dry_run else json.loads(CONFIG.read_text(encoding="utf-8-sig"))
        reply=execute(cfg,o)
    except Invalid as exc:
        reply={"ok":False,"error":redact_sensitive_urls(str(exc))}
        if getattr(exc,"detail",""):
            reply["detail"]=redact_sensitive_urls(exc.detail)
    except Exception as exc:
        reply={"ok":False,"error":"request_failed","kind":type(exc).__name__}
    if isinstance(reply,dict):
        for k in ("error","detail","result"):
            if isinstance(reply.get(k),str):
                reply[k]=redact_sensitive_urls(reply[k])
    if o.json or not reply.get("ok"):
        print(json.dumps(reply,ensure_ascii=False,indent=2))
    elif "instances" in reply:
        print("Ready {}/{}".format(reply["ready_idle"],reply["total"]))
        for n in reply["instances"]:
            q=n["quota"] if isinstance(n.get("quota"),dict) else {}
            notice=quota_notice(q)
            def pct(x):
                return str(x)+"%" if type(x) in (int,float) and 0 <= x <= 100 else "?"
            print(n["env_name"],"READY" if n["eligible"] else ",".join(n["block_reasons"]),
                  "5H",pct(q.get("five_hour_pct")),"7D",pct(q.get("seven_day_pct")),
                  "sample",sample_time(q),("("+notice+")") if notice else "")
    elif "result" in reply:
        print(reply["result"])
        if reply.get("local_branch"):
            print("Review branch",reply["local_branch"],file=sys.stderr)
    else:
        print(json.dumps(reply,ensure_ascii=False,indent=2))
    return 0 if reply["ok"] else 2


if __name__=="__main__":
    sys.exit(main(sys.argv[1:]))
