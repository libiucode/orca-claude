// Aider (`.aider.chat.history.md` / terminal transcript) cost-report parser.
//
// Aider interleaves the whole conversation with short status lines. ONLY these lines are matched
// (everything else, including every prompt and reply, is ignored without being stored):
//   # aider chat started at 2025-01-15 10:23:45
//   > Main model: claude-3-5-sonnet-20241022 with diff edit format, infinite output
//   > Model: gpt-4o with diff edit format
//   > Tokens: 10k sent, 9.2k cache write, 1.5k cache hit, 314 received. Cost: $0.04 message, $0.29 session.
// Aider rounds counts ("2.5k", "12k"); values are expanded to integers. `sent` is the full prompt,
// which includes cache writes and cache hits, so uncached input = sent - write - hit.
// Aider timestamps carry no zone: they are interpreted with `context.aiderUtcOffsetMinutes`
// (minutes east of UTC) when given, otherwise as the parsing host's local time.
import { buildUsageEvent, sanitizeModelName } from "./common.mjs";

export const AIDER_ID = "aider";

export function createAiderParserState(initial = {}) {
  return {
    sessionStart: String(initial.sessionStart || ""),
    sessionTs: Number(initial.sessionTs) || 0,
    model: String(initial.model || ""),
    seq: Math.max(0, Math.floor(Number(initial.seq) || 0)),
  };
}

const START_RE = /^#\s*aider chat started at\s+(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/i;
const MODEL_RE = /^>?\s*(?:Main model|Model):\s*([^\s,]+)/i;
const TOKENS_RE = /^>?\s*Tokens:\s*(.+?)(?:\.\s*Cost:.*)?$/i;
function normalizeThousands(s) {
  return s.replace(/(\d),(?=\d{3}(?:\D|$))/g, "$1");
}

const PART_RE = /^([\d.,]+)\s*([kKmM]?)\s+(sent|received|cache write|cache hit)$/i;

/** Expand Aider's rounded token strings: "314", "2,345", "2.5k", "12k", "1.2M". */
export function parseAiderCount(raw) {
  const m = /^([\d.,]+)\s*([kKmM]?)$/.exec(String(raw || "").trim());
  if (!m) return 0;
  const n = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(n) || n < 0) return 0;
  const mult = m[2] === "k" || m[2] === "K" ? 1e3 : m[2] === "m" || m[2] === "M" ? 1e6 : 1;
  return Math.round(n * mult);
}

function startToMs(date, time, offsetMinutes) {
  if (Number.isFinite(offsetMinutes)) {
    const utc = Date.parse(`${date}T${time}Z`);
    return Number.isFinite(utc) ? utc - offsetMinutes * 60_000 : NaN;
  }
  return Date.parse(`${date}T${time}`);
}

/** Parse one transcript line; returns an event for `Tokens:` lines, otherwise updates state. */
export function parseAiderLine(line, state, context = {}) {
  const s = String(line ?? "").trim();
  if (!s || (s[0] !== "#" && s[0] !== ">" && s[0] !== "T" && s[0] !== "M")) return null;

  const start = START_RE.exec(s);
  if (start) {
    state.sessionStart = `${start[1]} ${start[2]}`;
    state.sessionTs = startToMs(start[1], start[2], Number(context.aiderUtcOffsetMinutes)) || 0;
    state.seq = 0;
    return null;
  }
  const model = MODEL_RE.exec(s);
  if (model) {
    state.model = sanitizeModelName(model[1]);
    return null;
  }
  const tok = TOKENS_RE.exec(s);
  if (!tok) return null;

  const counts = { sent: 0, received: 0, "cache write": 0, "cache hit": 0 };
  let matched = 0;
  // Drop thousands separators ("2,345 sent") before splitting the comma-separated parts
  for (const part of normalizeThousands(tok[1]).split(",").map((x) => x.trim()).filter(Boolean)) {
    const m = PART_RE.exec(part);
    if (!m) continue;
    counts[m[3].toLowerCase()] = parseAiderCount(`${m[1]}${m[2]}`);
    matched++;
  }
  if (!matched) return null;
  state.seq += 1;

  const sent = counts.sent;
  const write = counts["cache write"];
  const hit = counts["cache hit"];
  const uncached = Math.max(0, sent - write - hit);
  const sessionKey = String(context.sessionId || state.sessionStart || "nosession");
  return buildUsageEvent({
    keyMaterial: `aider|dev:${context.deviceId || ""}|sess:${sessionKey}|seq:${state.seq}|s:${sent}|r:${counts.received}|w:${write}|h:${hit}`,
    // Aider prints no per-message time: order messages within the session by sequence
    rawTs: state.sessionTs ? state.sessionTs + state.seq : undefined,
    context,
    sourceType: "aider_local",
    client: "aider",
    accountId: "aider",
    project: context.project || "(workspace)",
    sessionId: sessionKey,
    requestId: `seq:${state.seq}`,
    rawModel: state.model || context.defaultModel || "unknown",
    input: uncached,
    output: counts.received,
    cacheRead: hit,
    cacheWrite5m: write,
  });
}


/** Parse a whole history file. */
export function parseAiderHistory(text, context = {}, state = createAiderParserState()) {
  const out = [];
  for (const line of String(text ?? "").split(/\r\n|\r|\n/)) {
    const ev = parseAiderLine(line, state, context);
    if (ev) out.push(ev);
  }
  return out;
}

export function sniffAider(line) {
  const s = line.trimStart();
  return /^(?:>\s*)?(?:Tokens:|Main model:|Model:)/.test(s) || /^#\s*aider chat started/i.test(s);
}
