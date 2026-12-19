// Fixed schema. No sessions, file paths, source text or identity fields from nodes.
import fs from "node:fs";
import path from "node:path";
import { parseClaudeJsonlObject } from "./parser.mjs";
import { collectFleetQuotas } from "./fleet-collector.mjs";

function readSmall(file, max) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > max || st.nlink !== 1) throw new Error("bad_summary");
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } finally { fs.closeSync(fd); }
}
export function validateEvent(event, node) {
  const fields = ["node", "ts", "input", "output", "read", "short", "long"];
  if (!event || Object.keys(event).length !== fields.length ||
      !fields.every(k => Object.hasOwn(event, k)) || event.node !== node ||
      !/^claude-[1-9][0-9]{0,2}$/.test(node) ||
      !Number.isSafeInteger(event.ts) || event.ts < 946684800000 || event.ts > Date.now() + 300000 ||
      !fields.slice(2).every(k => Number.isSafeInteger(event[k]) && event[k] >= 0 && event[k] <= 1e10))
    throw new Error("invalid_event");
}

export function collectSummaries(store, dir, nodes) {
  const report = {instances_scanned: nodes.length, events_ingested: 0, rejected: 0, quotas_updated: 0};
  const root = path.join(dir, "events");
  for (const node of nodes) {
    if (!/^claude-[1-9][0-9]{0,2}$/.test(node)) throw new Error("bad_node");
    const folder = path.join(root, node);
    if (!fs.existsSync(folder) || !fs.lstatSync(folder).isDirectory()) continue;
    const events = [];
    const cursors = [];
    for (const f of fs.readdirSync(folder)) {
      if (!/^[a-f0-9]{64}\.json$/.test(f)) { report.rejected++; continue; }
      const key = "summary/" + node + "/" + f;
      if (store.getFileCursor(key)) continue;
      try {
        const e = readSmall(path.join(folder, f), 512);
        validateEvent(e, node);
        const who = "us-" + node;
        const event = parseClaudeJsonlObject({
          timestamp:e.ts, uuid:f.slice(0,64),
          message:{model:"unknown",usage:{
            input_tokens:e.input, output_tokens:e.output, cache_read_input_tokens:e.read,
            cache_creation_input_tokens:e.short+e.long,
            cache_creation:{ephemeral_5m_input_tokens:e.short,ephemeral_1h_input_tokens:e.long},
          }},
        }, {deviceId:who,deviceName:who, accountId:who, sourceType:"us_fleet", projectDirName:"isolated"});
        if (!event) throw new Error("invalid_event");
        event.event_key = "fleet-" + node + "-" + f.slice(0, 64);
        events.push(event);
        cursors.push(key);
      } catch { report.rejected++; }
      if (events.length >= 1024) break;
    }
    if (events.length) {
      store.ingestBatch(events, {device_id:"us-"+node,device_name:"us-"+node,source_type:"us_fleet",platform:"isolated"});
      for (const key of cursors) store.setFileCursor(key, 1, 0, 1);
      report.events_ingested += events.length;
    }
  }
  // The only file consumed from this directory is a host-generated numeric quota snapshot.
  const qPath = path.join(dir, "quota.json");
  const q = fs.existsSync(qPath) ? readSmall(qPath, 256*1024) : {};
  const fields = ["five_hour_pct","seven_day_pct","five_hour_resets_at","seven_day_resets_at",
                  "five_hour_status","seven_day_status","updated_at"];
  for (const [node,v] of Object.entries(q)) {
    if (!nodes.includes(node) || !v || Object.keys(v).some(k=>!fields.includes(k)) ||
        !Number.isSafeInteger(v.updated_at) || v.updated_at <=0 || v.updated_at>Date.now()/1000+300 ||
        !["five_hour","seven_day"].every(w=>{
          const n=v[w+"_pct"], r=v[w+"_resets_at"], s=v[w+"_status"];
          return (n==null || (Number.isFinite(n)&&n>=0&&n<=100)) &&
              Number.isSafeInteger(r) && r>=0 && ["","allowed","allowed_warning","rejected","expired"].includes(s);
        })) throw new Error("invalid_quota_summary");
  }
  report.quotas_updated = collectFleetQuotas(store, {stateDir:dir, validatedQuotas:q}).quotas_updated;
  return report;
}
