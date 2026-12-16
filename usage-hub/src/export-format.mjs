// Export serialization shared by the main thread and the read worker threads.
import { redactSecretTokens } from "./quotas.mjs";

// Leading characters that make spreadsheet apps (Excel, LibreOffice, Sheets) evaluate a cell
// as a formula / DDE payload. Fullwidth variants are normalized to ASCII by some apps.
const CSV_FORMULA_LEAD = /^[=+\-@\t\r＝＋－＠]/;

export const EXPORT_CSV_COLUMNS = [
  "day_cst", "ts", "account_id", "device_name", "source_type", "client", "project",
  "canonical_model", "raw_model", "provider",
  "input_tokens", "output_tokens", "cache_read_tokens",
  "cache_create_5m_tokens", "cache_create_1h_tokens", "thinking_tokens",
  "total_tokens", "cost_usd", "request_id", "session_id",
];

export function csvCell(v) {
  if (v == null) return "";
  if (typeof v === "number" || typeof v === "bigint") return Number.isFinite(Number(v)) ? String(v) : "";
  let s = redactSecretTokens(String(v));
  if (CSV_FORMULA_LEAD.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s) || s !== s.trim() || s.startsWith("'")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/** Defensive scrub of free-text string fields in exported rows (numbers are untouched). */
export function redactExportRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = typeof v === "string" ? redactSecretTokens(v) : v;
  return out;
}

export function buildCsv(rows) {
  const lines = [EXPORT_CSV_COLUMNS.join(",")];
  for (const r of rows) lines.push(EXPORT_CSV_COLUMNS.map((c) => csvCell(r[c])).join(","));
  return lines.join("\n") + "\n";
}
