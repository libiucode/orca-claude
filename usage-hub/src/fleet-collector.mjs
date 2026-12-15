import fs from "node:fs";
import path from "node:path";
import { parseClaudeJsonlLine } from "./parser.mjs";
import { listFleetInstanceDirs, readClaudeAccountMeta, readCooldowns, toEpochSec } from "./quotas.mjs";

/**
 * Host-side READ-ONLY collector for the US 5-node isolated Claude fleet.
 * Reads bind-mounted `/instances/claude-N/home/.claude/projects/**\/*.jsonl`
 * and `/instances/claude-N/home/.claude.json` (emailAddress ONLY — never reads
 * `.credentials.json` or OAuth tokens!) plus `/state/quota.json`.
 * Zero outbound network traffic from inside any Claude container.
 */

const MAX_CLAUDE_JSON_BYTES = 8 * 1024 * 1024;
const MAX_INCREMENT_BYTES = 32 * 1024 * 1024;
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

function walkJsonlFiles(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkJsonlFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl") && !isForbiddenCredentialPath(full)) {
      out.push(full);
    }
  }
  return out;
}

function readIncrementalLines(filePath, startOffset) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { lines: [], nextOffset: Number(startOffset || 0), mtimeMs: stat.mtimeMs, size: stat.size };
    }
    let offset = Number(startOffset || 0);
    if (stat.size < offset) {
      // File truncated or rotated
      offset = 0;
    }
    if (stat.size === offset) {
      return { lines: [], nextOffset: offset, mtimeMs: stat.mtimeMs, size: stat.size };
    }
    const len = Math.min(stat.size - offset, MAX_INCREMENT_BYTES);
    const buf = Buffer.alloc(len);
    const got = fs.readSync(fd, buf, 0, len, offset);
    const text = buf.subarray(0, got).toString("utf8");
    const lastNl = text.lastIndexOf("\n");
    if (lastNl === -1) {
      if (got >= MAX_INCREMENT_BYTES) {
        return { lines: [], nextOffset: offset + got, mtimeMs: stat.mtimeMs, size: stat.size };
      }
      // Incomplete trailing line, wait for newline
      return { lines: [], nextOffset: offset, mtimeMs: stat.mtimeMs, size: stat.size };
    }
    const completeChunk = text.slice(0, lastNl + 1);
    const consumedBytes = Buffer.byteLength(completeChunk, "utf8");
    const lines = completeChunk.split("\n").filter(Boolean);
    return {
      lines,
      nextOffset: offset + consumedBytes,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function collectUsFleet(store, { instancesDir = "", stateDir = "", fullRescan = false } = {}) {
  const report = {
    instances_scanned: 0,
    files_scanned: 0,
    events_ingested: 0,
    quotas_updated: 0,
    skipped: false,
  };

  if (!instancesDir || !fs.existsSync(instancesDir)) {
    report.skipped = true;
    return report;
  }

  let dirs;
  try {
    dirs = fs.readdirSync(instancesDir, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith("claude-"));
  } catch {
    report.skipped = true;
    return report;
  }

  const emailMap = new Map();

  for (const d of dirs.sort((a, b) => a.name.localeCompare(b.name))) {
    const inst = d.name;
    const envName = `us-${inst}`;
    const homeDir = path.join(instancesDir, inst, "home");
    const projectsDir = path.join(homeDir, ".claude", "projects");
    const email = readAccountEmailFromClaudeJson(homeDir) || envName;
    emailMap.set(inst, email);
    report.instances_scanned += 1;

    const files = walkJsonlFiles(projectsDir);
    const batch = [];
    const cursorUpdates = [];

    for (const f of files) {
      let stat;
      try {
        stat = fs.lstatSync(f);
        if (!stat.isFile()) continue; // symlink swapped in after readdir
      } catch {
        continue;
      }
      const prev = fullRescan ? null : store.getFileCursor(f);
      if (prev && prev.byte_offset === stat.size && Math.floor(stat.mtimeMs) === prev.mtime_ms) {
        continue;
      }
      report.files_scanned += 1;
      let inc;
      try {
        inc = readIncrementalLines(f, prev ? prev.byte_offset : 0);
      } catch {
        continue; // ELOOP (symlink) / vanished file: skip, never follow
      }
      const { lines, nextOffset, mtimeMs, size } = inc;
      const rel = path.relative(projectsDir, f);
      const projectDirName = rel.split(path.sep)[0] || "";
      const sessionId = path.basename(f, ".jsonl");

      for (const line of lines) {
        const ev = parseClaudeJsonlLine(line, {
          deviceId: envName,
          deviceName: `US ${envName}`,
          sourceType: "us_fleet",
          accountId: email,
          projectDirName,
          sessionId,
          fallbackTs: Math.floor(mtimeMs),
        });
        if (ev) batch.push(ev);
      }
      cursorUpdates.push([f, nextOffset, mtimeMs, size]);
    }

    if (batch.length > 0 || report.instances_scanned > 0) {
      store.ingestBatch(batch, {
        device_id: envName,
        device_name: `US ${envName}`,
        source_type: "us_fleet",
        platform: "linux-docker-isolated",
      });
      report.events_ingested += batch.length;
    }
    for (const [f, off, mt, sz] of cursorUpdates) {
      store.setFileCursor(f, off, mt, sz);
    }
  }

  const q = collectFleetQuotas(store, { instancesDir, stateDir, emailMap });
  report.quotas_updated = q.quotas_updated;
  report.nodes_discovered = q.nodes.length;

  return report;
}

function readQuotaJson(stateDir) {
  if (!stateDir) return {};
  try {
    const obj = JSON.parse(fs.readFileSync(path.join(stateDir, "quota.json"), "utf8") || "{}");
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
export function collectFleetQuotas(store, { instancesDir = "", stateDir = "", emailMap = null } = {}) {
  const report = { quotas_updated: 0, nodes: [] };
  const metaByInst = new Map();
  for (const inst of listFleetInstanceDirs(instancesDir)) {
    metaByInst.set(inst, readClaudeAccountMeta(path.join(instancesDir, inst, "home")));
  }
  const qData = readQuotaJson(stateDir);
  const cooldowns = readCooldowns(stateDir);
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
