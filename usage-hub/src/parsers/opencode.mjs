// OpenCode (sst/opencode) usage parser.
//
// Supported shapes (all reduced to numeric token counters + model/time/ids, never message parts/text):
//   * storage message file  ~/.local/share/opencode/storage/message/<sessionID>/<msgID>.json
//       { id, sessionID, role: "assistant", modelID, providerID, time: { created, completed },
//         path: { cwd, root }, cost, tokens: { input, output, reasoning, cache: { read, write } } }
//   * the same object as one JSONL line
//   * `opencode export` documents: { info, messages: [ { info: <message>, parts: [...] } ] }
//   * step-finish parts: { type: "step-finish", id, messageID, sessionID, tokens, cost } (when a
//     message object carries no tokens itself)
// OpenCode `tokens.input` is UNCACHED input; cache reads/writes are reported separately.
import { normalizeProjectName } from "../parser.mjs";
import { buildUsageEvent, obj, parseJsonObject, scalarId } from "./common.mjs";

export const OPENCODE_ID = "opencode";

function messageEvent(m, context, fallbackSessionId = "") {
  const t = obj(m.tokens);
  if (!t) return null;
  if (m.role !== undefined && m.role !== "assistant") return null;
  const cache = obj(t.cache) || {};
  const id = scalarId(m.id);
  const sessionId = scalarId(m.sessionID) || scalarId(m.sessionId) || fallbackSessionId || scalarId(context.sessionId);
  const time = obj(m.time) || {};
  const p = obj(m.path) || {};
  const cwd = scalarId(p.root) || scalarId(p.cwd);
  const providerId = scalarId(m.providerID).toLowerCase();
  const modelId = scalarId(m.modelID) || scalarId(m.model) || "unknown";
  const keyId = id || `${scalarId(m.messageID)}|${scalarId(time.created)}|${scalarId(t.input)}|${scalarId(t.output)}`;
  return buildUsageEvent({
    keyMaterial: `opencode|sess:${sessionId}|msg:${keyId}`,
    rawTs: time.completed ?? time.created ?? m.timestamp,
    context,
    sourceType: "opencode_local",
    client: "opencode",
    accountId: `opencode:${providerId || "default"}`,
    project: cwd ? normalizeProjectName(cwd) : "(workspace)",
    sessionId,
    requestId: id,
    messageId: scalarId(m.messageID) || id,
    rawModel: modelId,
    providerHint: providerId,
    input: t.input,
    output: t.output,
    cacheRead: cache.read,
    cacheWrite5m: cache.write,
    thinking: t.reasoning,
  });
}

/** Parse one OpenCode message / step-finish JSON line. */
export function parseOpenCodeLine(line, context = {}) {
  const o = parseJsonObject(line);
  if (!o || Array.isArray(o)) return null;
  return messageEvent(o, context);
}

/**
 * Parse an OpenCode JSON document (single message, array of messages, or `opencode export`).
 * Step-finish parts are only used for messages whose `info` carries no token counters,
 * so the same usage is never counted twice.
 */
export function parseOpenCodeDocument(text, context = {}) {
  const root = parseJsonObject(text);
  if (!root) return [];
  const out = [];
  const sessionId = scalarId(obj(root.info)?.id) || scalarId(context.sessionId);
  const items = Array.isArray(root) ? root : Array.isArray(root.messages) ? root.messages : [root];
  for (const item of items) {
    const it = obj(item);
    if (!it) continue;
    const info = obj(it.info) || it;
    const ev = messageEvent(info, context, sessionId);
    if (ev) {
      out.push(ev);
      continue;
    }
    if (info.role !== undefined && info.role !== "assistant") continue;
    if (Array.isArray(it.parts)) {
      for (const part of it.parts) {
        const pp = obj(part);
        if (!pp || pp.type !== "step-finish") continue;
        const merged = { ...pp, modelID: info.modelID, providerID: info.providerID, path: info.path, role: undefined, time: pp.time || info.time };
        const e = messageEvent(merged, context, sessionId || scalarId(info.sessionID));
        if (e) out.push(e);
      }
    }
  }
  return out;
}

export function sniffOpenCode(line) {
  return line.includes('"modelID"') && line.includes('"tokens"');
}
