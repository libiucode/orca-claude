import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseClaudeJsonlLine } from "./parser.mjs";
import { scanJsonlFileSync } from "./stream-parser.mjs";
import { listFleetInstanceDirs, readClaudeAccountMeta, readCooldowns, toEpochSec } from "./quotas.mjs";

/**
 * Host-side READ-ONLY collector for the US 5-node isolated Claude fleet.
 * Reads bind-mounted `/instances/claude-N/home/.claude/projects/**\/*.jsonl`
 * and `/instances/claude-N/home/.claude.json` (emailAddress ONLY — never reads
 * `.credentials.json` or OAuth tokens!) plus `/state/quota.json`.
 * Zero outbound network traffic from inside any Claude container.
 */

const MAX_CLAUDE_JSON_BYTES = 8 * 1024 * 1024;
// Per-file bytes consumed per pass; streaming keeps memory at one 64 KiB chunk + one line.
export const MAX_INCREMENT_BYTES = 64 * 1024 * 1024;
// Files above this are skipped entirely (corrupt / runaway logs).
export const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
// Single JSONL line cap (Claude rows with inlined images can reach several MB).
export const MAX_LINE_BYTES = 32 * 1024 * 1024;
export const HEAD_SIG_BYTES = 4096;
const MAX_WALK_DEPTH = 16;
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

export function readRegularFileNoFollow(p, maxBytes) {
  const fd = fs.openSync(p, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) {
      throw Object.assign(new Error("not_regular_or_too_large"), { code: "EUNSAFE" });
    }
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = fs.readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function isForbiddenCredentialPath(p) {
  return /(^|[\\/])\.credentials\.json$/.test(p) || /(^|[\\/])\.(ssh|gnupg)([\\/]|$)/.test(p);
}

function readAccountEmailFromClaudeJson(homeDir) {
  const p = path.join(homeDir, ".claude.json");
  try {
    const raw = readRegularFileNoFollow(p, MAX_CLAUDE_JSON_BYTES);
    const obj = JSON.parse(raw);
    const email = obj && obj.oauthAccount && obj.oauthAccount.emailAddress;
    return email ? String(email).trim() : "";
  } catch {
    return "";
  }
}

function walkJsonlFiles(dir, out = [], depth = 0) {
  if (depth > MAX_WALK_DEPTH) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    // Dirent types come from lstat semantics: symlinked dirs/files are neither isDirectory() nor isFile()
    if (ent.isDirectory()) {
      walkJsonlFiles(full, out, depth + 1);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl") && !isForbiddenCredentialPath(full)) {
      out.push(full);
    }
  }
  return out;
}

export function isPathInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve `p` and require the real path to stay inside `rootReal`.
 * Defends against symlinked intermediate directories swapped in after the walk
 * (O_NOFOLLOW only protects the final path component).
 */
export function resolveInsideRoot(p, rootReal) {
  let real;
  try {
    real = fs.realpathSync(p);
  } catch {
    return null;
  }
  return isPathInside(real, rootReal) ? real : null;
}

export function fileIdentity(st) {
  return `${st.dev}:${st.ino}`;
}

/** Signature of the first min(len, HEAD_SIG_BYTES) bytes: detects copy-truncate rewrites and inode reuse. */
export function computeHeadSig(fd, len) {
  const n = Math.max(0, Math.min(Math.floor(len), HEAD_SIG_BYTES));
  if (n === 0) return "";
  const buf = Buffer.alloc(n);
  let got = 0;
  while (got < n) {
    const r = fs.readSync(fd, buf, got, n - got, got);
    if (r <= 0) break;
    got += r;
  }
  if (got < n) return `${n}:short`;
  return `${n}:${crypto.createHash("sha256").update(buf).digest("hex").slice(0, 32)}`;
}

/**
 * Decide where to resume reading a file given its stored cursor.
 * Returns { start, reason } where reason is one of: new | resume | rotated | truncated | rewritten.
 */
export function planResume(fd, st, prev) {
  if (!prev) return { start: 0, reason: "new" };
  const offset = Math.max(0, Math.floor(Number(prev.byte_offset) || 0));
  if (prev.file_id && prev.file_id !== fileIdentity(st)) return { start: 0, reason: "rotated" };
  if (st.size < offset) return { start: 0, reason: "truncated" };
  if (prev.head_sig) {
    const n = Number(String(prev.head_sig).split(":")[0]) || 0;
    if (n > st.size || computeHeadSig(fd, n) !== prev.head_sig) return { start: 0, reason: "rewritten" };
  }
  return { start: offset, reason: "resume" };
}

/**
 * Byte-exact incremental read of complete JSONL lines from an already-open fd.
 * Offsets are tracked on the raw Buffer (never re-derived from decoded text), so invalid UTF-8
 * cannot shift the cursor, multi-byte characters are never torn, and a half-written trailing
 * line is left for the next pass.
 */
export function readIncrementalLinesFd(fd, startOffset, { maxBytes = MAX_INCREMENT_BYTES, maxLineBytes = MAX_LINE_BYTES, chunkBytes } = {}) {
  const lines = [];
  const scan = scanJsonlFileSync(fd, {
    start: startOffset,
    maxBytes,
    maxLineBytes,
    chunkBytes,
    final: false,
    onLine: (line) => lines.push(line),
  });
  return { lines, nextOffset: scan.resumeOffset, scan };
}

export function readIncrementalLines(filePath, startOffset, opts = {}) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { lines: [], nextOffset: Number(startOffset || 0), mtimeMs: stat.mtimeMs, size: stat.size };
    }
    let offset = Math.max(0, Math.floor(Number(startOffset) || 0));
    if (stat.size < offset) offset = 0; // truncated
    const { lines, nextOffset, scan } = readIncrementalLinesFd(fd, offset, opts);
    return { lines, nextOffset, mtimeMs: stat.mtimeMs, size: stat.size, scan };
  } finally {
    fs.closeSync(fd);
  }
}

function newReport() {
  return {
    instances_scanned: 0,
    files_scanned: 0,
    events_ingested: 0,
    quotas_updated: 0,
    skipped: false,
    files_rotated: 0,
    files_truncated: 0,
    files_rewritten: 0,
    files_unsafe: 0,
    files_oversize: 0,
    oversize_lines: 0,
    bytes_read: 0,
  };
}

/**
 * Scan one projects dir; returns { batch, cursorUpdates }.
 * `limits` lets tests shrink MAX_FILE_BYTES / MAX_INCREMENT_BYTES / MAX_LINE_BYTES.
 */
function scanProjectsDir(
  store,
  report,
  { projectsDir, rootReal, envName, deviceName = "", sourceType = "us_fleet", email, fullRescan, limits },
) {
  const batch = [];
  const cursorUpdates = [];
  for (const f of walkJsonlFiles(projectsDir)) {
    const real = resolveInsideRoot(f, rootReal);
    if (!real) {
      report.files_unsafe += 1;
      continue;
    }
    let fd;
    try {
      fd = fs.openSync(f, fs.constants.O_RDONLY | NOFOLLOW);
    } catch {
      report.files_unsafe += 1; // ELOOP (symlink swapped in) / vanished file: never follow
      continue;
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) {
        report.files_unsafe += 1;
        continue;
      }
      // The fd we hold must be the very file the realpath check validated (no swap in between)
      let realSt;
      try {
        realSt = fs.statSync(real);
      } catch {
        report.files_unsafe += 1;
        continue;
      }
      if (realSt.ino !== st.ino || realSt.dev !== st.dev) {
        report.files_unsafe += 1;
        continue;
      }
      if (st.size > limits.maxFileBytes) {
        report.files_oversize += 1;
        continue;
      }
      const prev = fullRescan ? null : store.getFileCursor(f);
      if (
        prev &&
        prev.byte_offset === st.size &&
        Math.floor(st.mtimeMs) === prev.mtime_ms &&
        (!prev.file_id || prev.file_id === fileIdentity(st))
      ) {
        continue;
      }
      const plan = planResume(fd, st, prev);
      if (plan.reason === "rotated") report.files_rotated += 1;
      else if (plan.reason === "truncated") report.files_truncated += 1;
      else if (plan.reason === "rewritten") report.files_rewritten += 1;
      report.files_scanned += 1;

      const { lines, nextOffset, scan } = readIncrementalLinesFd(fd, plan.start, {
        maxBytes: limits.maxIncrementBytes,
        maxLineBytes: limits.maxLineBytes,
        chunkBytes: limits.chunkBytes,
      });
      report.bytes_read += scan.bytesRead;
      report.oversize_lines += scan.oversizeLines;

      const rel = path.relative(projectsDir, f);
      const projectDirName = rel.split(path.sep)[0] || "";
      const sessionId = path.basename(f, ".jsonl");
      for (const line of lines) {
        const ev = parseClaudeJsonlLine(line, {
          deviceId: envName,
          deviceName: deviceName || `US ${envName}`,
          sourceType,
          accountId: email,
          projectDirName,
          sessionId,
          fallbackTs: Math.floor(st.mtimeMs),
        });
        if (ev) batch.push(ev);
      }
      cursorUpdates.push([f, nextOffset, st.mtimeMs, st.size, { fileId: fileIdentity(st), headSig: computeHeadSig(fd, nextOffset) }]);
    } catch {
      // unreadable mid-scan: leave cursor untouched, retry next pass
    } finally {
      fs.closeSync(fd);
    }
  }
  return { batch, cursorUpdates };
}

export function collectUsFleet(store, { instancesDir = "", stateDir = "", fullRescan = false, limits = {} } = {}) {
  const report = newReport();
  const lim = {
    maxFileBytes: limits.maxFileBytes ?? MAX_FILE_BYTES,
    maxIncrementBytes: limits.maxIncrementBytes ?? MAX_INCREMENT_BYTES,
    maxLineBytes: limits.maxLineBytes ?? MAX_LINE_BYTES,
    chunkBytes: limits.chunkBytes,
  };

  if (!instancesDir || !fs.existsSync(instancesDir)) {
    report.skipped = true;
    return report;
  }

  let dirs;
  let instancesReal;
  try {
    instancesReal = fs.realpathSync(instancesDir);
    dirs = fs.readdirSync(instancesDir, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith("claude-"));
  } catch {
    report.skipped = true;
    return report;
  }

  const emailMap = new Map();

  for (const d of dirs.sort((a, b) => a.name.localeCompare(b.name))) {
    const inst = d.name;
    const envName = `us-${inst}`;
    const instDir = path.join(instancesDir, inst);
    const homeDir = path.join(instDir, "home");
    const projectsDir = path.join(homeDir, ".claude", "projects");
    const email = readAccountEmailFromClaudeJson(homeDir) || envName;
    emailMap.set(inst, email);
    report.instances_scanned += 1;

    // The whole projects tree must resolve inside this instance dir (a symlinked home/.claude/projects
    // pointing at the host filesystem is refused outright).
    const instReal = resolveInsideRoot(instDir, instancesReal);
    const projectsReal = instReal && fs.existsSync(projectsDir) ? resolveInsideRoot(projectsDir, instReal) : null;
    let batch = [];
    let cursorUpdates = [];
    if (projectsReal) {
      ({ batch, cursorUpdates } = scanProjectsDir(store, report, {
        projectsDir,
        rootReal: projectsReal,
        envName,
        email,
        fullRescan,
        limits: lim,
      }));
    } else if (fs.existsSync(projectsDir)) {
      report.files_unsafe += 1;
    }

    store.ingestBatch(batch, {
      device_id: envName,
      device_name: `US ${envName}`,
      source_type: "us_fleet",
      platform: "linux-docker-isolated",
    });
    report.events_ingested += batch.length;
    for (const [f, off, mt, sz, identity] of cursorUpdates) {
      store.setFileCursor(f, off, mt, sz, identity);
    }
  }

  const q = collectFleetQuotas(store, { instancesDir, stateDir, emailMap });
  report.quotas_updated = q.quotas_updated;
  report.nodes_discovered = q.nodes.length;

  return report;
}

/**
 * Single-node READ-ONLY incremental collector for local `~/.claude/projects/**\/*.jsonl`.
 * Reuses scanProjectsDir cursors, O_NOFOLLOW, and rootReal containment checks.
 */
export function collectLocalClaudeProjects(
  store,
  {
    projectsDir = "",
    homeDir = "",
    deviceId = "local-workstation",
    deviceName = "Claude 独享工作站",
    accountId = "",
    fullRescan = false,
    limits = {},
  } = {},
) {
  const report = newReport();
  const lim = {
    maxFileBytes: limits.maxFileBytes ?? MAX_FILE_BYTES,
    maxIncrementBytes: limits.maxIncrementBytes ?? MAX_INCREMENT_BYTES,
    maxLineBytes: limits.maxLineBytes ?? MAX_LINE_BYTES,
    chunkBytes: limits.chunkBytes,
  };

  if (!projectsDir || !fs.existsSync(projectsDir)) {
    report.skipped = true;
    return report;
  }

  let projectsReal;
  try {
    projectsReal = fs.realpathSync(projectsDir);
    if (!fs.statSync(projectsReal).isDirectory()) {
      report.skipped = true;
      return report;
    }
  } catch {
    report.skipped = true;
    return report;
  }

  const inferredHome =
    homeDir ||
    (path.basename(projectsReal) === "projects" && path.basename(path.dirname(projectsReal)) === ".claude"
      ? path.dirname(path.dirname(projectsReal))
      : "");
  const email = (inferredHome ? readAccountEmailFromClaudeJson(inferredHome) : "") || accountId || "claude-node";
  report.instances_scanned = 1;

  const { batch, cursorUpdates } = scanProjectsDir(store, report, {
    projectsDir: projectsReal,
    rootReal: projectsReal,
    envName: deviceId,
    deviceName,
    sourceType: "local",
    email,
    fullRescan,
    limits: lim,
  });

  if (batch.length > 0) {
    store.ingestBatch(batch, {
      device_id: deviceId,
      device_name: deviceName,
      source_type: "local",
      platform: process.platform || "linux",
    });
  }
  report.events_ingested = batch.length;
  for (const [f, off, mt, sz, identity] of cursorUpdates) {
    store.setFileCursor(f, off, mt, sz, identity);
  }
  return report;
}

function readQuotaJson(stateDir) {
  if (!stateDir) return {};
  try {
    const obj = JSON.parse(readRegularFileNoFollow(path.join(stateDir, "quota.json"), MAX_CLAUDE_JSON_BYTES) || "{}");
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

/**
 * Quota-only pass over the US fleet (cheap; used by the live refresh endpoint too).
 * Every node found in /instances/claude-*, /state/quota.json or /state/cooldown.json is
 * registered in account_quotas so all nodes are always listed, even without quota.json data.
 */
export function collectFleetQuotas(store, { instancesDir = "", stateDir = "", emailMap = null, validatedQuotas = null } = {}) {
  const report = { quotas_updated: 0, nodes: [] };
  const metaByInst = new Map();
  for (const inst of listFleetInstanceDirs(instancesDir)) {
    metaByInst.set(inst, readClaudeAccountMeta(path.join(instancesDir, inst, "home")));
  }
  const qData = validatedQuotas ?? readQuotaJson(stateDir);
  const cooldowns = validatedQuotas ? new Map() : readCooldowns(stateDir);
  const names = new Set([...metaByInst.keys(), ...cooldowns.keys()]);
  for (const k of Object.keys(qData)) if (/^claude-[A-Za-z0-9_-]+$/.test(k)) names.add(k);

  for (const inst of [...names].sort((a, b) => a.localeCompare(b, "en", { numeric: true }))) {
    const envName = `us-${inst}`;
    const meta = metaByInst.get(inst) || { email: "", plan: "" };
    const email = meta.email || (emailMap && emailMap.get(inst)) || "";
    const cd = cooldowns.get(inst) || { until: 0, reason: "" };
    const quotaKey = `us_fleet:${inst}`;
    report.nodes.push(inst);

    store.touchAccountQuota({
      quota_key: quotaKey,
      provider: "claude",
      source: "us_fleet",
      group_label: "美国 Claude 集群",
      account_id: email || envName,
      account_label: email || envName,
      node_name: inst,
      plan_type: meta.plan,
      cooldown_until: cd.until,
      cooldown_reason: cd.reason,
    });

    const q = qData[inst];
    if (!q || typeof q !== "object") continue;
    const updatedMs = Number(q.updated_at || 0) * 1000 || Date.now();
    const accountId = email || envName;
    store.upsertFleetQuota({
      instance: inst,
      env_name: envName,
      account_id: accountId,
      five_hour_pct: q.five_hour_pct ?? null,
      five_hour_resets_at: Number(q.five_hour_resets_at || 0),
      five_hour_status: q.five_hour_status || "",
      seven_day_pct: q.seven_day_pct ?? null,
      seven_day_resets_at: Number(q.seven_day_resets_at || 0),
      seven_day_status: q.seven_day_status || "",
      updated_at: updatedMs,
    });
    const rejected = /reject|block|exceed/i.test(`${q.five_hour_status || ""} ${q.seven_day_status || ""}`);
    store.upsertAccountQuotas([
      {
        quota_key: quotaKey,
        provider: "claude",
        source: "us_fleet",
        group_label: "美国 Claude 集群",
        account_id: accountId,
        account_label: accountId,
        node_name: inst,
        device_id: "",
        plan_type: meta.plan || (typeof q.plan_type === "string" ? q.plan_type.slice(0, 40) : ""),
        status: rejected ? "cooldown" : "ok",
        five_hour_pct: q.five_hour_pct ?? null,
        five_hour_resets_at: toEpochSec(q.five_hour_resets_at),
        seven_day_pct: q.seven_day_pct ?? null,
        seven_day_resets_at: toEpochSec(q.seven_day_resets_at),
        monthly_pct: null,
        monthly_resets_at: 0,
        buckets: [],
        credits: null,
        aliases: [envName],
        cooldown_until: cd.until,
        cooldown_reason: cd.reason,
        error_message: "",
        updated_at_ms: updatedMs,
      },
    ]);
    report.quotas_updated += 1;
  }
  return report;
}
