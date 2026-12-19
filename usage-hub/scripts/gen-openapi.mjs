#!/usr/bin/env node
// Generates docs/openapi.json (OpenAPI 3.1). Run: node scripts/gen-openapi.mjs [--check]
// The spec is validated against live responses by tests/openapi-conformance.test.mjs.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "docs", "openapi.json");

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const reqBody = (name, required = true) => ({ required, content: { "application/json": { schema: ref(name) } } });
const int = { type: "integer" };
const num = { type: "number" };
const str = { type: "string" };
const bool = { type: "boolean" };
const nullable = (t) => ({ type: [t, "null"] });
const arr = (items) => ({ type: "array", items });
/** Strict object: every listed key required unless in `optional`, no extra keys. */
function obj(properties, { optional = [], additional = false, description } = {}) {
  const o = { type: "object", properties, required: Object.keys(properties).filter((k) => !optional.includes(k)), additionalProperties: additional };
  if (description) o.description = description;
  return o;
}

const STATE = ["ok", "warn", "cooldown", "metered", "pending", "error"];
const QSTATUS = ["ok", "metered", "pending", "error", "unavailable", "cooldown"];

const tokenCols = {
  requests: int,
  input_tokens: int,
  output_tokens: int,
  cache_read_tokens: int,
  cache_write_tokens: int,
  thinking_tokens: int,
  total_tokens: int,
  cost_usd: num,
  cost_cny: num,
};

const schemas = {
  Error: obj(
    { ok: { const: false }, error: { type: "string", minLength: 1, maxLength: 160, description: "Machine-readable code or redacted message. Never contains stack traces or credentials." } },
    { description: "Uniform error envelope for every non-2xx JSON response." },
  ),
  Health: obj({ ok: { const: true }, ts: int }),
  AuthStatus: obj({
    ok: { const: true },
    authenticated: bool,
    role: { type: ["string", "null"], enum: ["admin", "workspace", "read", null] },
  }),
  LoginRequest: obj({ token: { type: "string", maxLength: 4096 } }, { additional: true }),
  LoginResponse: obj({
    ok: { const: true },
    authenticated: { const: true },
    role: { type: "string", enum: ["admin", "workspace", "read"] },
  }),
  OneTimeCodeRequest: obj(
    {
      token: { type: "string", maxLength: 4096 },
      tab: { type: "string", enum: ["workspace", "dashboard"] },
    },
    { optional: ["token", "tab"], additional: true },
  ),
  OneTimeCodeResponse: obj({
    ok: { const: true },
    code: { type: "string", minLength: 16, maxLength: 128 },
    expiresInSec: { type: "integer", minimum: 1 },
    redeemPath: { type: "string", pattern: "^/api/auth/redeem\\?code=" },
  }),
  OkOnly: obj({ ok: { const: true } }),
  FiltersApplied: obj({
    range: str,
    from: str,
    to: str,
    account: str,
    device: str,
    project: str,
    model: str,
    provider: str,
    client: str,
    excludeSynthetic: bool,
  }),
  Summary: obj({
    requests: int,
    input_tokens: int,
    output_tokens: int,
    cache_read_tokens: int,
    cache_create_5m_tokens: int,
    cache_create_1h_tokens: int,
    cache_write_tokens: int,
    thinking_tokens: int,
    total_tokens: int,
    cost_usd: num,
    cost_cny: num,
    cache_hit_rate_pct: num,
    active_accounts: int,
    active_devices: int,
    active_projects: int,
    active_models: int,
    active_providers: int,
    active_clients: int,
    first_ts: int,
    last_ts: int,
  }),
  AccountQuotaBrief: obj(
    {
      env_name: str,
      provider: str,
      plan_type: str,
      state: { type: "string", enum: STATE },
      five_hour_pct: nullable("number"),
      five_hour_resets_at: int,
      seven_day_pct: nullable("number"),
      seven_day_resets_at: int,
      monthly_pct: nullable("number"),
      monthly_resets_at: int,
      buckets: arr(ref("QuotaBucket")),
      updated_at: int,
    },
    { additional: true },
  ),
  BreakdownRow: obj(
    {
      key: nullable("string"),
      label: nullable("string"),
      ...tokenCols,
      cache_create_5m_tokens: int,
      cache_create_1h_tokens: int,
      token_share_pct: num,
      cost_share_pct: num,
      devices_count: int,
      accounts_count: int,
      models_count: int,
      providers: arr(str),
      last_ts: int,
      provider: str,
      pricing_match: str,
      quota: ref("AccountQuotaBrief"),
    },
    { optional: ["provider", "pricing_match", "quota"] },
  ),
  ProviderRow: obj({
    provider: str,
    key: str,
    label: str,
    ...tokenCols,
    cache_create_5m_tokens: int,
    cache_create_1h_tokens: int,
    token_share_pct: num,
    cost_share_pct: num,
    cache_hit_rate_pct: num,
    accounts_count: int,
    devices_count: int,
    models_count: int,
    projects_count: int,
    clients: arr(str),
    last_ts: int,
  }),
  TimeseriesRow: obj({ bucket: str, ...tokenCols, input_tokens: int, output_tokens: int, cache_read_tokens: int, cache_write_tokens: int, thinking_tokens: int }),
  TimeseriesProviderRow: obj({
    bucket: str,
    requests: int,
    total_tokens: int,
    cost_usd: num,
    cost_cny: num,
    providers: { type: "object", additionalProperties: ref("ProviderBucket") },
  }),
  HourlyProviderRow: obj({
    bucket: str,
    hour: { type: "integer", minimum: 0, maximum: 23 },
    requests: int,
    total_tokens: int,
    cost_usd: num,
    cost_cny: num,
    providers: { type: "object", additionalProperties: ref("ProviderBucket") },
  }),
  ForecastBucket: obj({
    cost_usd: num,
    elapsed_ms: int,
    period_ms: int,
    byProvider: arr(obj({ provider: str, cost_usd: num, total_tokens: int })),
  }),
  ForecastBlock: obj({
    day: ref("ForecastBucket"),
    month: ref("ForecastBucket"),
  }),
  ComparisonBlock: obj({
    label: str,
    labelKey: str,
    labelN: nullable("integer"),
    fromTs: int,
    toTs: int,
    summary: ref("Summary"),
  }),
  PricingEntry: obj({
    id: str,
    display: str,
    provider: str,
    input: num,
    output: num,
    cacheRead: num,
    cacheWrite5m: num,
    cacheWrite1h: num,
  }),
  PricingLookup: obj({
    id: str,
    canonical: str,
    display: str,
    provider: str,
    isFallback: bool,
    matchedBy: str,
    input: num,
    output: num,
    cacheRead: num,
    cacheWrite5m: num,
    cacheWrite1h: num,
  }),
  PricingResponse: obj({
    ok: { const: true },
    unit: { type: "string", const: "usd_per_1m_tokens" },
    usdToCny: num,
    catalog: arr(ref("PricingEntry")),
    models: { type: "object", additionalProperties: ref("PricingLookup") },
  }),
  RedactedEventRow: obj({
    id: str,
    ts: int,
    day_cst: str,
    account_id: str,
    device_name: str,
    source_type: str,
    client: str,
    project: str,
    model: str,
    provider: str,
    input_tokens: int,
    output_tokens: int,
    cache_read_tokens: int,
    cache_create_5m_tokens: int,
    cache_create_1h_tokens: int,
    cache_write_tokens: int,
    thinking_tokens: int,
    total_tokens: int,
    cost_usd: num,
    cache_hit_rate_pct: num,
  }),
  EventsResponse: obj({
    ok: { const: true },
    filtersApplied: obj({ range: str, from: str, to: str, provider: str, client: str, account: str, model: str, project: str }),
    rows: arr(ref("RedactedEventRow")),
    hasMore: bool,
    nextCursor: nullable("string"),
    limit: int,
    cursorReset: bool,
  }),
  ProviderBucket: obj(tokenCols),
  RegisteredDevice: obj({ device_id: str, device_name: str, source_type: str, platform: str, last_seen_at: int, total_batches: int }),
  FilterOptions: obj({
    accounts: arr(str),
    devices: arr(obj({ device_id: str, device_name: nullable("string"), source_type: nullable("string"), last_ts: int })),
    projects: arr(str),
    models: arr(str),
    providers: arr(obj({ key: str, label: str })),
    clients: arr(str),
    registeredDevices: arr(ref("RegisteredDevice")),
  }),
  QuotaBucket: obj({ label: str, pct: nullable("number"), resets_at: int, window_minutes: num }),
  QuotaCredits: obj(
    { available_count: int, total_earned_count: int, next_expires_at: int, prepaid_balance: num, currency: str },
    { optional: ["available_count", "total_earned_count", "next_expires_at", "prepaid_balance", "currency"] },
  ),
  QuotaAccount: obj({
    quota_key: str,
    provider: str,
    source: str,
    group_label: str,
    account_id: str,
    account_label: str,
    node_name: str,
    device_id: str,
    plan_type: str,
    status: { type: "string", enum: QSTATUS },
    five_hour_pct: nullable("number"),
    five_hour_resets_at: int,
    seven_day_pct: nullable("number"),
    seven_day_resets_at: int,
    monthly_pct: nullable("number"),
    monthly_resets_at: int,
    buckets: arr(ref("QuotaBucket")),
    credits: { anyOf: [ref("QuotaCredits"), { type: "null" }] },
    aliases: arr(str),
    cooldown_until: int,
    cooldown_reason: str,
    error_message: str,
    updated_at_ms: int,
    group_key: { type: "string", enum: ["us_fleet", "gemini", "codex", "claude", "other"] },
    peak_pct: nullable("number"),
    stale: bool,
    state: { type: "string", enum: STATE },
    callable: bool,
    today_cost_usd: num,
    today_cost_cny: num,
    today_requests: int,
  }),
  QuotaSummary: obj({
    total: int,
    available: int,
    ok: int,
    warn: int,
    cooldown: int,
    metered: int,
    pending: int,
    error: int,
    fleet_nodes: int,
    local_accounts: int,
    last_refreshed_ms: int,
    groups: arr(obj({ key: str, label: str, count: int, available: int, last_updated_ms: int })),
    last_bridge_refresh: int,
  }),
  FleetQuota: obj({
    instance: str,
    env_name: nullable("string"),
    account_id: nullable("string"),
    five_hour_pct: nullable("number"),
    five_hour_resets_at: int,
    five_hour_status: nullable("string"),
    seven_day_pct: nullable("number"),
    seven_day_resets_at: int,
    seven_day_status: nullable("string"),
    updated_at: int,
  }),
  FleetSyncReport: {
    description: "Result of the last host fleet scan; `skipped` when no FLEET_INSTANCES_DIR, `error` (redacted) on failure.",
    anyOf: [
      { type: "null" },
      {
        type: "object",
        properties: {
          skipped: bool,
          error: str,
          instances_scanned: int,
          files_scanned: int,
          events_ingested: int,
          quotas_updated: int,
          nodes_discovered: int,
          ran_at: int,
        },
        additionalProperties: true,
      },
    ],
  },
  RefreshSource: obj(
    {
      id: { type: "string", pattern: "^(fleet|local(-\\d+)?)$" },
      kind: { type: "string", enum: ["fleet", "local"] },
      transport: { type: "string", enum: ["", "unix", "http"] },
      target: { type: "string", description: "Redacted target: scheme://host/path or unix:<basename>; never userinfo or query." },
      ok: bool,
      status: { type: "string", enum: ["refreshed", "unauthorized", "error", "timeout", "offline", "not_configured"] },
      http_status: int,
      accounts: nullable("integer"),
      debounced: bool,
      coalesced: bool,
      error: str,
      ms: int,
    },
    { optional: ["http_status", "debounced", "coalesced"] },
  ),
  QuotasResponse: obj({
    ok: { const: true },
    quotas: arr(ref("FleetQuota")),
    accounts: arr(ref("QuotaAccount")),
    allQuotas: arr(ref("QuotaAccount")),
    summary: ref("QuotaSummary"),
    fleetQuotas: arr(ref("FleetQuota")),
    serverTime: int,
  }),
  RefreshResponse: obj(
    {
      ok: { const: true },
      refreshedAt: int,
      partial: bool,
      sources: arr(ref("RefreshSource")),
      rescan: { anyOf: [obj({ ok: { const: true } }), obj({ error: str })] },
      debounced: { const: true },
      coalesced: { const: true },
      hint: str,
      error: str,
      quotas: arr(ref("FleetQuota")),
      accounts: arr(ref("QuotaAccount")),
      allQuotas: arr(ref("QuotaAccount")),
      summary: ref("QuotaSummary"),
      fleetQuotas: arr(ref("FleetQuota")),
      serverTime: int,
    },
    { optional: ["rescan", "debounced", "coalesced", "hint", "error"] },
  ),
  DashboardResponse: obj(
    {
      ok: { const: true },
      filtersApplied: ref("FiltersApplied"),
      usdToCny: num,
      summary: ref("Summary"),
      timeseries: arr(ref("TimeseriesRow")),
      timeseriesByProvider: arr(ref("TimeseriesProviderRow")),
      hourlyByProvider: { anyOf: [arr(ref("HourlyProviderRow")), { type: "null" }] },
      byProvider: arr(ref("ProviderRow")),
      byClient: arr(ref("BreakdownRow")),
      byAccount: arr(ref("BreakdownRow")),
      byDevice: arr(ref("BreakdownRow")),
      byProject: arr(ref("BreakdownRow")),
      byModel: arr(ref("BreakdownRow")),
      byDay: arr(ref("BreakdownRow")),
      filterOptions: ref("FilterOptions"),
      quotas: arr(ref("FleetQuota")),
      fleetQuotas: arr(ref("FleetQuota")),
      allQuotas: arr(ref("QuotaAccount")),
      quotaSummary: ref("QuotaSummary"),
      lastFleetSync: ref("FleetSyncReport"),
      forecast: ref("ForecastBlock"),
      comparison: { anyOf: [ref("ComparisonBlock"), { type: "null" }] },
      serverTime: int,
    },
    { optional: ["comparison"] },
  ),
  ProvidersResponse: obj({ ok: { const: true }, filtersApplied: ref("FiltersApplied"), usdToCny: num, summary: ref("Summary"), providers: arr(ref("ProviderRow")), serverTime: int }),
  SummaryResponse: obj({ ok: { const: true }, filtersApplied: ref("FiltersApplied"), usdToCny: num, summary: ref("Summary") }),
  BreakdownResponse: obj({
    ok: { const: true },
    by: str,
    filtersApplied: ref("FiltersApplied"),
    usdToCny: num,
    summary: ref("Summary"),
    rows: arr({ anyOf: [ref("BreakdownRow"), ref("ProviderRow")] }),
  }),
  TimeseriesResponse: obj(
    {
      ok: { const: true },
      bucket: str,
      filtersApplied: ref("FiltersApplied"),
      usdToCny: num,
      rows: arr({ anyOf: [ref("TimeseriesRow"), ref("HourlyProviderRow")] }),
      byProvider: arr({ anyOf: [ref("TimeseriesProviderRow"), ref("HourlyProviderRow")] }),
    },
    { optional: ["byProvider"] },
  ),
  DevicesResponse: obj({ ok: { const: true }, filtersApplied: ref("FiltersApplied"), devices: arr(ref("BreakdownRow")), registered: arr(ref("RegisteredDevice")) }),
  OnboardingResponse: obj({
    ok: { const: true },
    publicBase: { type: "string", pattern: "^https?://" },
    installCommand: str,
    installCommandWindows: str,
    tokenHint: { type: "string", pattern: "^.{0,6}\\.\\.\\..{0,4}$", description: "First 6 and last 4 chars only." },
  }),
  ExportRow: obj({
    day_cst: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    ts: int,
    account_id: str,
    device_name: str,
    device_id: str,
    source_type: str,
    client: str,
    project: str,
    canonical_model: str,
    raw_model: str,
    provider: str,
    input_tokens: int,
    output_tokens: int,
    cache_read_tokens: int,
    cache_create_5m_tokens: int,
    cache_create_1h_tokens: int,
    thinking_tokens: int,
    total_tokens: int,
    cost_usd: num,
    request_id: str,
    session_id: str,
  }),
  ExportJsonResponse: obj({ ok: { const: true }, count: { type: "integer", minimum: 0, maximum: 50000 }, rows: arr(ref("ExportRow")) }),
  IngestEvent: {
    type: "object",
    description: "One usage event. Unknown fields are ignored; events with zero tokens are skipped.",
    properties: {
      ts: { type: "number", description: "epoch ms" },
      input_tokens: { type: "integer", minimum: 0 },
      output_tokens: { type: "integer", minimum: 0 },
      cache_read_tokens: { type: "integer", minimum: 0 },
      cache_create_5m_tokens: { type: "integer", minimum: 0 },
      cache_create_1h_tokens: { type: "integer", minimum: 0 },
      thinking_tokens: { type: "integer", minimum: 0 },
      model: { type: "string", maxLength: 120 },
      raw_model: { type: "string", maxLength: 120 },
      provider: str,
      client: str,
      account_id: { type: "string", maxLength: 120 },
      device_id: { type: "string", maxLength: 80 },
      device_name: { type: "string", maxLength: 80 },
      source_type: { type: "string", maxLength: 32 },
      project: { type: "string", maxLength: 80 },
      session_id: { type: "string", maxLength: 80 },
      request_id: { type: "string", maxLength: 80 },
      message_id: { type: "string", maxLength: 80 },
      event_key: { type: "string", pattern: "^[a-f0-9]{16,64}$" },
    },
    additionalProperties: true,
  },
  DeviceMeta: {
    type: "object",
    properties: { device_id: str, device_name: str, source_type: str, platform: str, account_id: str },
    additionalProperties: true,
  },
  IngestRequest: {
    type: "object",
    properties: { device: ref("DeviceMeta"), events: { type: "array", maxItems: 5000, items: ref("IngestEvent") } },
    additionalProperties: true,
  },
  IngestResponse: obj({ ok: { const: true }, accepted: { type: "integer", minimum: 0 }, skipped: { type: "integer", minimum: 0 }, server_time: int }),
  QuotaRecordIn: {
    type: "object",
    description: "Whitelisted quota record. Fields that look like credentials are dropped server-side.",
    properties: {
      provider: str,
      source: str,
      account_id: str,
      account_label: str,
      quota_key: str,
      status: { type: "string", enum: QSTATUS },
      plan_type: str,
      five_hour_pct: nullable("number"),
      five_hour_resets_at: { type: ["number", "string"] },
      seven_day_pct: nullable("number"),
      seven_day_resets_at: { type: ["number", "string"] },
      monthly_pct: nullable("number"),
      monthly_resets_at: { type: ["number", "string"] },
      buckets: arr({ type: "object" }),
      credits: { type: "object" },
      cooldown_until: { type: ["number", "string"] },
      cooldown_reason: str,
      error_message: str,
      aliases: arr(str),
      updated_at_ms: num,
    },
    additionalProperties: true,
  },
  QuotaIngestRequest: {
    type: "object",
    properties: {
      device: ref("DeviceMeta"),
      source: str,
      snapshot: { type: "boolean", description: "Replace all previous records of this device+source." },
      quotas: { type: "array", maxItems: 500, items: ref("QuotaRecordIn") },
      accounts: { type: "array", maxItems: 500, items: ref("QuotaRecordIn"), description: "Alias of quotas." },
    },
    additionalProperties: true,
  },
  QuotaIngestResponse: obj({ ok: { const: true }, accepted: { type: "integer", minimum: 0 }, skipped: { type: "integer", minimum: 0 }, removed: { type: "integer", minimum: 0 }, server_time: int }),
  RefreshRequest: { type: "object", properties: { force: { type: "boolean" } }, additionalProperties: true },
  RescanRequest: { type: "object", properties: { full: { type: "boolean" } }, additionalProperties: true },
  RescanResponse: obj({ ok: { const: true }, report: ref("FleetSyncReport") }),
};

const errorResponse = (description) => ({ description, content: { "application/json": { schema: ref("Error") } } });
const responses = {
  BadRequest: errorResponse("Malformed JSON, non-object body, batch over limit, or invalid request target."),
  Unauthorized: {
    ...errorResponse("Missing, invalid, expired or revoked credentials (`unauthorized` / `invalid_token`). The precise reason is audited, never disclosed."),
    headers: { "WWW-Authenticate": { schema: str } },
  },
  Forbidden: errorResponse(
    "Authenticated but not allowed (RBAC least privilege). Codes: `forbidden` (role lacks the permission), `scope_violation` (outside allowed_devices / allowed_providers), `scope_filter_required` (several values in scope: pick one with ?provider= / ?device=), `scope_not_supported` (endpoint cannot be scoped).",
  ),
  Conflict: errorResponse("Resource limit reached (`too_many_tokens`, `too_many_webhooks`)."),
  MethodNotAllowed: { ...errorResponse("Known route, wrong method. `Allow` lists the permitted method."), headers: { Allow: { schema: str } } },
  PayloadTooLarge: errorResponse("Body exceeds the route limit; the connection is closed."),
  TooManyRequests: errorResponse("Per-client rate limit (`rate_limited` / `too_many_attempts`)."),
  NotFound: errorResponse("Unknown route or asset (`not_found`)."),
  ServiceUnavailable: {
    ...errorResponse(
      "Transient overload; retry after `Retry-After` seconds. Codes: `database_busy` (SQLite lock beyond busy_timeout), `server_busy` (read-worker queue full), `query_timeout`, `worker_crashed` (worker auto-restarts), `shutting_down`, `too_many_streams` (SSE limit).",
    ),
    headers: { "Retry-After": { schema: str } },
  },
  NotModified: {
    description: "If-None-Match matched the current ETag: no body. ETags change on every write that affects the resource (data version) and are never reused across restarts.",
    headers: { ETag: { schema: str } },
  },
  InternalError: errorResponse("Unexpected failure (`internal_error`); details are never returned."),
};
const R = (name) => ({ $ref: `#/components/responses/${name}` });
const json = (schema, description = "OK") => ({ description, content: { "application/json": { schema: typeof schema === "string" ? ref(schema) : schema } } });

const filterParams = [
  { name: "range", in: "query", schema: { type: "string", enum: ["today", "7d", "30d", "90d", "month", "all", "custom"] }, description: "Unknown values behave like `all`. Default `30d` (`today` for dashboard)." },
  { name: "from", in: "query", schema: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, description: "With range=custom (CST day)." },
  { name: "to", in: "query", schema: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } },
  { name: "account", in: "query", schema: str },
  { name: "device", in: "query", schema: str },
  { name: "project", in: "query", schema: str },
  { name: "model", in: "query", schema: str },
  { name: "provider", in: "query", schema: str, description: "Provider key or alias; `all` = no filter." },
  { name: "client", in: "query", schema: str },
  { name: "includeSynthetic", in: "query", schema: { type: "string", enum: ["0", "1"] } },
].map((p) => ({ required: false, ...p }));
const bucketParam = { name: "bucket", in: "query", required: false, schema: { type: "string", enum: ["day", "week", "month"] }, description: "Unknown values fall back to day grouping." };
const limitParam = (def) => ({ name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 50000, default: def }, description: "Clamped to 1..50000; invalid -> default." });

const DASH = [{ bearerAuth: [] }, { usageToken: [] }, { sessionCookie: [] }];
const INGEST = [{ bearerAuth: [] }, { usageToken: [] }];
const PUBLIC = [];

const std = (extra = []) => Object.fromEntries(["Unauthorized", "Forbidden", "MethodNotAllowed", ...extra, "ServiceUnavailable", "InternalError"].map((n) => [codeOf(n), R(n)]));
function codeOf(n) {
  return { BadRequest: "400", Unauthorized: "401", Forbidden: "403", NotFound: "404", MethodNotAllowed: "405", Conflict: "409", PayloadTooLarge: "413", TooManyRequests: "429", ServiceUnavailable: "503", InternalError: "500" }[n];
}
const ADMIN_NOTE = "Requires role `admin` (DASHBOARD_TOKEN or admin API token; independent INGEST_TOKEN defaults to role `ingest`).";

function dashboardGet(operationId, summary) {
  return {
    get: { operationId, summary, tags: ["dashboard"], security: DASH, parameters: [...filterParams, bucketParam], responses: { 200: json("DashboardResponse"), ...std() } },
  };
}
function providersGet(operationId) {
  return { get: { operationId, summary: "Per-provider summary", tags: ["dashboard"], security: DASH, parameters: filterParams, responses: { 200: json("ProvidersResponse"), ...std() } } };
}
function ingestPost(operationId, summary) {
  return {
    post: {
      operationId,
      summary,
      tags: ["ingest"],
      security: INGEST,
      description: "Rate limit 180/min per client. Body cap 4 MiB. Max 5000 events per batch.",
      requestBody: { required: true, content: { "application/json": { schema: ref("IngestRequest") } } },
      responses: { 200: json("IngestResponse"), ...std(["BadRequest", "PayloadTooLarge", "TooManyRequests"]) },
    },
  };
}

const SSE_DOC = `Server-Sent Events stream of **redacted** data-version signals (no usage data).
Frames: \`retry: 3000\`, then \`event: hello\` (SseHello), \`event: version\` (SseVersion; coalesced ~100 ms after writes),
heartbeat comments \`: ping <ts>\` every SSE_HEARTBEAT_MS (default 15 s), and \`event: shutdown\` before graceful close.
Limits: SSE_MAX_CLIENTS (64) global, SSE_MAX_PER_IP (8); slow consumers (>256 KiB buffered) are dropped.
Clients should refetch (with If-None-Match) when a version changes.`;

const paths = {
  "/api/v1/events/stream": {
    get: {
      operationId: "eventsStream",
      summary: "Live data-version change stream (SSE)",
      tags: ["dashboard"],
      security: DASH,
      description: SSE_DOC,
      responses: {
        200: { description: "text/event-stream", content: { "text/event-stream": { schema: { type: "string" } } } },
        401: R("Unauthorized"),
        403: R("Forbidden"),
        405: R("MethodNotAllowed"),
        503: R("ServiceUnavailable"),
      },
    },
  },
  "/healthz": { get: { operationId: "healthz", summary: "Liveness", tags: ["meta"], security: PUBLIC, responses: { 200: json("Health"), 405: R("MethodNotAllowed") } } },
  "/health": { get: { operationId: "health", summary: "Liveness (alias of /healthz)", tags: ["meta"], security: PUBLIC, responses: { 200: json("Health"), 405: R("MethodNotAllowed") } } },
  "/api/v1/openapi.json": {
    get: { operationId: "openapi", summary: "This document", tags: ["meta"], security: PUBLIC, responses: { 200: json({ type: "object", required: ["openapi", "paths"] }), 404: R("NotFound") } },
  },
  "/api/auth/status": { get: { operationId: "authStatus", summary: "Is the caller authenticated?", tags: ["auth"], security: PUBLIC, responses: { 200: json("AuthStatus"), 405: R("MethodNotAllowed") } } },
  "/api/auth/login": {
    post: {
      operationId: "login",
      summary: "Exchange the dashboard token for an HttpOnly session cookie",
      tags: ["auth"],
      security: PUBLIC,
      description: "Rate limit 15 attempts / 5 min per client. Sets `cuh_session` (HttpOnly; SameSite=Lax; Secure per COOKIE_SECURE).",
      requestBody: { required: true, content: { "application/json": { schema: ref("LoginRequest") } } },
      responses: {
        200: { ...json("LoginResponse"), headers: { "Set-Cookie": { schema: str } } },
        400: R("BadRequest"),
        401: R("Unauthorized"),
        405: R("MethodNotAllowed"),
        413: R("PayloadTooLarge"),
        429: R("TooManyRequests"),
      },
    },
  },
  "/api/auth/logout": {
    post: { operationId: "logout", summary: "Clear the session cookie", tags: ["auth"], security: PUBLIC, responses: { 200: { ...json("OkOnly"), headers: { "Set-Cookie": { schema: str } } }, 405: R("MethodNotAllowed") } },
  },
  "/api/auth/one-time-code": {
    post: {
      operationId: "issueOneTimeCode",
      summary: "Issue a 30-second single-use sign-in redeem code (workspace, admin, or read token)",
      tags: ["auth"],
      security: INGEST,
      description:
        "Accepts `Authorization: Bearer <token>`, `X-Usage-Token`, or JSON `{ token }`. Requires role `workspace`, `admin`, or `read` (`ingest`-only tokens receive 403). Keeps at most 64 unexpired codes in memory (never written to SQLite). Rate limit 30/5 min per client.",
      requestBody: { required: false, content: { "application/json": { schema: ref("OneTimeCodeRequest") } } },
      responses: {
        200: json("OneTimeCodeResponse"),
        400: R("BadRequest"),
        401: R("Unauthorized"),
        403: R("Forbidden"),
        405: R("MethodNotAllowed"),
        413: R("PayloadTooLarge"),
        429: R("TooManyRequests"),
      },
    },
  },
  "/api/auth/redeem": {
    get: {
      operationId: "redeemOneTimeCode",
      summary: "Atomically redeem a 30-second single-use code, set cuh_session cookie, and redirect (302)",
      tags: ["auth"],
      security: PUBLIC,
      description:
        "Consumes and deletes `code` atomically on first use. Replays or expired codes return 401 without setting any cookie. Redirects only to whitelisted `/#tab=workspace` or `/#tab=dashboard` with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.",
      parameters: [
        { name: "code", in: "query", required: true, schema: str },
        { name: "tab", in: "query", required: false, schema: { type: "string", enum: ["workspace", "dashboard"], default: "workspace" } },
      ],
      responses: {
        302: {
          description: "Redirect to `/#tab=workspace` or `/#tab=dashboard` with HttpOnly `cuh_session` cookie.",
          headers: {
            Location: { schema: str },
            "Set-Cookie": { schema: str },
            "Cache-Control": { schema: { type: "string", const: "no-store" } },
            "Referrer-Policy": { schema: { type: "string", const: "no-referrer" } },
          },
        },
        401: R("Unauthorized"),
        405: R("MethodNotAllowed"),
        429: R("TooManyRequests"),
      },
    },
  },
  "/api/v1/ingest": ingestPost("ingestEvents", "Ingest usage events"),
  "/api/v1/events/ingest": ingestPost("ingestEventsAlias", "Ingest usage events (alias of /api/v1/ingest)"),
  "/api/v1/quotas/ingest": {
    post: {
      operationId: "ingestQuotas",
      summary: "Ingest sanitized account quota snapshots",
      tags: ["quotas"],
      security: INGEST,
      description: "Rate limit 120/min per client. Body cap 1 MiB. Max 500 records.",
      requestBody: { required: true, content: { "application/json": { schema: ref("QuotaIngestRequest") } } },
      responses: { 200: json("QuotaIngestResponse"), ...std(["BadRequest", "PayloadTooLarge", "TooManyRequests"]) },
    },
  },
  "/api/v1/dashboard": dashboardGet("dashboard", "Full dashboard payload"),
  "/api/dashboard": dashboardGet("dashboardAlias", "Full dashboard payload (alias)"),
  "/api/v1/providers": providersGet("providers"),
  "/api/providers": providersGet("providersAlias"),
  "/api/v1/summary": { get: { operationId: "summary", summary: "Totals for the filter", tags: ["dashboard"], security: DASH, parameters: filterParams, responses: { 200: json("SummaryResponse"), ...std() } } },
  "/api/v1/breakdown": {
    get: {
      operationId: "breakdown",
      summary: "Grouped totals (top 200)",
      tags: ["dashboard"],
      security: DASH,
      parameters: [
        ...filterParams,
        { name: "by", in: "query", required: false, schema: { type: "string", enum: ["account", "device", "project", "model", "client", "day", "month", "provider"], default: "account" }, description: "Unknown values group by account." },
      ],
      responses: { 200: json("BreakdownResponse"), ...std() },
    },
  },
  "/api/v1/timeseries": {
    get: {
      operationId: "timeseries",
      summary: "Bucketed time series",
      tags: ["dashboard"],
      security: DASH,
      parameters: [
        ...filterParams,
        bucketParam,
        { name: "groupBy", in: "query", required: false, schema: { type: "string", enum: ["provider"] } },
        { name: "splitProvider", in: "query", required: false, schema: { type: "string", enum: ["0", "1"] } },
      ],
      responses: { 200: json("TimeseriesResponse"), ...std() },
    },
  },
  "/api/v1/devices": { get: { operationId: "devices", summary: "Per-device totals and registered devices", tags: ["dashboard"], security: DASH, parameters: filterParams, responses: { 200: json("DevicesResponse"), ...std() } } },
  "/api/v1/quotas": { get: { operationId: "quotas", summary: "All callable accounts with live quota state", tags: ["quotas"], security: DASH, responses: { 200: json("QuotasResponse"), ...std() } } },
  "/api/v1/quotas/refresh": {
    post: {
      operationId: "refreshQuotas",
      summary: "Fan out to the refresh bridges, then return fresh quotas",
      tags: ["quotas"],
      security: DASH,
      description:
        "Concurrent calls share one in-flight refresh (singleflight, `coalesced: true`); calls within QUOTA_REFRESH_MIN_INTERVAL_MS return the cached result (`debounced: true`) unless force. Bridge failures never fail the request: `partial: true` and per-source status. Rate limit 20/min per client. Body cap 16 KiB (malformed JSON tolerated).",
      parameters: [{ name: "force", in: "query", required: false, schema: { type: "string", enum: ["1"] } }],
      requestBody: { required: false, content: { "application/json": { schema: ref("RefreshRequest") } } },
      responses: { 200: json("RefreshResponse"), ...std(["PayloadTooLarge", "TooManyRequests"]) },
    },
  },
  "/api/v1/rescan": {
    post: {
      operationId: "rescan",
      summary: "Rescan the host fleet directories",
      tags: ["quotas"],
      security: DASH,
      requestBody: { required: false, content: { "application/json": { schema: ref("RescanRequest") } } },
      responses: { 200: json("RescanResponse"), ...std(["BadRequest", "PayloadTooLarge"]) },
    },
  },
  "/api/v1/sync-fleet": {
    post: {
      operationId: "syncFleet",
      summary: "Alias of /api/v1/rescan",
      tags: ["quotas"],
      security: DASH,
      requestBody: { required: false, content: { "application/json": { schema: ref("RescanRequest") } } },
      responses: { 200: json("RescanResponse"), ...std(["BadRequest", "PayloadTooLarge"]) },
    },
  },
  "/api/v1/onboarding": { get: { operationId: "onboarding", summary: "Client install command (token masked)", tags: ["meta"], security: DASH, responses: { 200: json("OnboardingResponse"), ...std() } } },
  "/api/v1/export.json": {
    get: {
      operationId: "exportJson",
      summary: "Raw events as JSON attachment (credential patterns redacted)",
      tags: ["export"],
      security: DASH,
      parameters: [...filterParams, limitParam(10000)],
      responses: { 200: { ...json("ExportJsonResponse"), headers: { "Content-Disposition": { schema: str } } }, ...std() },
    },
  },
  "/api/v1/export.csv": {
    get: {
      operationId: "exportCsv",
      summary: "Raw events as RFC 4180 CSV (formula-injection safe)",
      tags: ["export"],
      security: DASH,
      description: "Cells beginning with = + - @ TAB CR (or fullwidth variants) are prefixed with ' and quoted. Header row is fixed.",
      parameters: [...filterParams, limitParam(20000)],
      responses: {
        200: {
          description: "CSV",
          headers: { "Content-Disposition": { schema: str } },
          content: {
            "text/csv": {
              schema: { type: "string" },
              example:
                "day_cst,ts,account_id,device_name,source_type,client,project,canonical_model,raw_model,provider,input_tokens,output_tokens,cache_read_tokens,cache_create_5m_tokens,cache_create_1h_tokens,thinking_tokens,total_tokens,cost_usd,request_id,session_id\n",
            },
          },
        },
        ...std(),
      },
    },
  },
  "/api/v1/tokens": {
    get: { operationId: "listTokens", summary: "List API tokens (never hashes or plaintext)", tags: ["admin"], security: DASH, description: ADMIN_NOTE, responses: { 200: json("TokenListResponse"), ...std() } },
    post: {
      operationId: "createToken",
      summary: "Create a role-scoped API token; the plaintext is returned exactly once",
      tags: ["admin"],
      security: DASH,
      description: `${ADMIN_NOTE} Only SHA-256(token) and the public prefix are stored. Default expiry 90 days (\`expires_in_days: 0\` = never). Scopes apply to read/ingest tokens only. At most 500 active tokens.`,
      requestBody: { required: true, content: { "application/json": { schema: ref("TokenCreateRequest") } } },
      responses: { 201: json("TokenCreateResponse", "Created"), ...std(["BadRequest", "Conflict", "PayloadTooLarge"]) },
    },
  },
  "/api/v1/tokens/{id}": {
    delete: {
      operationId: "revokeToken",
      summary: "Revoke a token (immediate; also ends sessions opened with it). Idempotent.",
      tags: ["admin"],
      security: DASH,
      description: ADMIN_NOTE,
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", pattern: "^[a-f0-9]{8}$" } }],
      responses: { 200: json("TokenRevokeResponse"), 404: R("NotFound"), ...std() },
    },
  },
  "/api/v1/audit": {
    get: {
      operationId: "auditQuery",
      summary: "Query the append-only audit log (newest first, keyset pagination)",
      tags: ["admin"],
      security: DASH,
      description: `${ADMIN_NOTE} Records auth-failure bursts, rejected revoked/expired tokens, 403s, logins, token lifecycle, quota refresh, rescans, exports and webhook changes. Never contains secrets.`,
      parameters: [
        { name: "action", in: "query", required: false, schema: str, description: "Exact action, or a prefix ending in `*` (e.g. `token.*`)." },
        { name: "actor", in: "query", required: false, schema: str },
        { name: "since", in: "query", required: false, schema: int, description: "epoch ms" },
        { name: "until", in: "query", required: false, schema: int },
        { name: "before", in: "query", required: false, schema: int, description: "Return ids below this (from next_before)." },
        { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 1000, default: 100 } },
      ],
      responses: { 200: json("AuditQueryResponse"), ...std() },
    },
  },
  "/api/v1/audit/verify": {
    get: { operationId: "auditVerify", summary: "Recompute the HMAC hash chain over the whole audit log", tags: ["admin"], security: DASH, description: ADMIN_NOTE, responses: { 200: json("AuditVerifyResponse"), ...std() } },
  },
  "/metrics": {
    get: {
      operationId: "metrics",
      summary: "OpenMetrics 1.0 exposition (Prometheus scrape target)",
      tags: ["observability"],
      security: DASH,
      description:
        "Requires role `read` or `admin`. Bounded cardinality: `route` is a route template (unknown paths -> `unmatched`), methods/statuses come from fixed sets, and a hard series cap folds the rest into `overflow`. Families: usagehub_http_requests_total, usagehub_http_request_duration_seconds (histogram), cache hits/misses/coalesced/evictions, read-pool workers/busy/queued/tasks/crashes/restarts, SSE clients/connections, SQLite db/WAL bytes, event-loop lag, auth failures, API tokens, audit rows, process memory.",
      responses: {
        200: { description: "OpenMetrics text, terminated by `# EOF`", content: { "application/openmetrics-text": { schema: str } } },
        401: R("Unauthorized"),
        403: R("Forbidden"),
        405: R("MethodNotAllowed"),
      },
    },
  },
  "/api/v1/diagnostics": {
    get: {
      operationId: "diagnostics",
      summary: "Event-loop lag percentiles, memory profile and component health",
      tags: ["observability"],
      security: DASH,
      description: "Requires role `read` or `admin`. Event-loop lag = monitorEventLoopDelay sample minus its resolution; `current` is the open window (EVENT_LOOP_WINDOW_MS, default 60 s), `previous` the last closed one.",
      responses: { 200: json("DiagnosticsResponse"), ...std() },
    },
  },
  "/plugin/{name}": {
    get: {
      operationId: "pluginFile",
      summary: "Download a whitelisted plugin file",
      tags: ["meta"],
      security: INGEST,
      parameters: [{ name: "name", in: "path", required: true, schema: { type: "string", enum: ["plugin.json", "hooks.json", "SKILL.md", "usage-reporter.mjs", "hook-sync.mjs"] } }],
      responses: { 200: { description: "File", content: { "text/plain": { schema: str }, "application/json": { schema: { type: "object" } }, "application/javascript": { schema: str } } }, 401: R("Unauthorized"), 403: R("Forbidden"), 404: R("NotFound") },
    },
  },
  "/api/v1/pricing": {
    get: {
      operationId: "pricing",
      summary: "Public pricing catalog and exact per-model billing rates for what-if simulation",
      tags: ["analytics"],
      security: DASH,
      parameters: [{ name: "models", in: "query", required: false, schema: str, description: "Comma-separated model@provider pairs (at most 200)." }],
      responses: { 200: json("PricingResponse"), ...std() },
    },
  },
  "/api/v1/events": {
    get: {
      operationId: "listEvents",
      summary: "Redacted per-event drilldown stream with keyset cursor pagination",
      tags: ["analytics"],
      security: DASH,
      parameters: [
        ...filterParams,
        { name: "cursor", in: "query", required: false, schema: str, description: "Opaque base64url keyset cursor from previous page." },
        { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200, default: 50 } },
      ],
      responses: { 200: json("EventsResponse"), ...std() },
    },
  },
  "/install.sh": {
    get: { operationId: "installScript", summary: "Public client installer (no secrets)", tags: ["meta"], security: PUBLIC, responses: { 200: { description: "Shell script", content: { "text/x-shellscript": { schema: str } } } } },
  },
  "/install.ps1": {
    get: { operationId: "installScriptWindows", summary: "Public Windows PowerShell client installer (no secrets)", tags: ["meta"], security: PUBLIC, responses: { 200: { description: "PowerShell script", content: { "text/plain": { schema: str } } } } },
  },
  "/": {
    get: {
      operationId: "ui",
      summary: "Dashboard HTML shell (strict nonce CSP)",
      tags: ["ui"],
      security: PUBLIC,
      responses: { 200: { description: "HTML", headers: { "Content-Security-Policy": { schema: str } }, content: { "text/html": { schema: str } } } },
    },
  },
  "/ui/{asset}": {
    get: {
      operationId: "uiAsset",
      summary: "Static UI asset under src/ui (traversal-safe)",
      tags: ["ui"],
      security: PUBLIC,
      parameters: [{ name: "asset", in: "path", required: true, schema: str }],
      responses: { 200: { description: "Asset" }, 404: R("NotFound") },
    },
  },
  "/api/v1/workspace/status": {
    get: {
      operationId: "workspaceStatus",
      summary: "Check Claude Code Web Workspace availability and single-concurrency flock status (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      responses: { 200: json("WorkspaceStatusResponse"), ...std() },
    },
  },
  "/api/v1/workspace/projects": {
    get: {
      operationId: "workspaceProjectsList",
      summary: "List project directories under the workspace root (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      responses: { 200: json("WorkspaceProjectsResponse"), ...std() },
    },
    post: {
      operationId: "workspaceProjectsCreate",
      summary: "Create a new project directory under the workspace root (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      requestBody: reqBody("WorkspaceProjectCreateRequest"),
      responses: { 201: json("WorkspaceProjectCreateResponse"), 409: json("Error", "Project already exists"), ...std(["BadRequest", "PayloadTooLarge"]) },
    },
  },
  "/api/v1/workspace/projects/{project}/files": {
    get: {
      operationId: "workspaceProjectFiles",
      summary: "List files and directories inside a workspace project (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      parameters: [
        { name: "project", in: "path", required: true, schema: str },
        { name: "subpath", in: "query", required: false, schema: str },
      ],
      responses: { 200: json("WorkspaceProjectFilesResponse"), 404: R("NotFound"), ...std(["BadRequest"]) },
    },
  },
  "/api/v1/workspace/projects/{project}/file-preview": {
    get: {
      operationId: "workspaceProjectFilePreview",
      summary: "Preview a safe text/code (<= 256 KiB) or verified image file inside a workspace project (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      parameters: [
        { name: "project", in: "path", required: true, schema: str },
        { name: "path", in: "query", required: true, schema: str },
      ],
      responses: { 200: json("WorkspaceFilePreviewResponse"), 404: R("NotFound"), ...std(["BadRequest", "PayloadTooLarge"]) },
    },
  },
  "/api/v1/workspace/projects/{project}/download": {
    get: {
      operationId: "workspaceProjectFileDownload",
      summary: "Download a single file from a workspace project (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      parameters: [
        { name: "project", in: "path", required: true, schema: str },
        { name: "path", in: "query", required: true, schema: str },
      ],
      responses: {
        200: { description: "File binary stream", headers: { "Content-Disposition": { schema: str } }, content: { "application/octet-stream": { schema: str } } },
        404: R("NotFound"),
        ...std(["BadRequest"]),
      },
    },
  },
  "/api/v1/workspace/projects/{project}/archive.zip": {
    get: {
      operationId: "workspaceProjectArchiveZip",
      summary: "Download a workspace project or subdirectory as a safe deflated ZIP archive (<= 100 MiB, workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      parameters: [
        { name: "project", in: "path", required: true, schema: str },
        { name: "subpath", in: "query", required: false, schema: str },
      ],
      responses: {
        200: { description: "ZIP archive", headers: { "Content-Disposition": { schema: str } }, content: { "application/zip": { schema: str } } },
        404: R("NotFound"),
        ...std(["BadRequest", "PayloadTooLarge"]),
      },
    },
  },
  "/api/v1/workspace/sessions": {
    get: {
      operationId: "workspaceSessionsList",
      summary: "List workspace chat sessions ordered by updated_at DESC (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      responses: { 200: json("WorkspaceSessionsResponse"), ...std() },
    },
    post: {
      operationId: "workspaceSessionsCreate",
      summary: "Create a new workspace chat session (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      requestBody: reqBody("WorkspaceSessionCreateRequest"),
      responses: { 201: json("WorkspaceSessionResponse"), 404: R("NotFound"), ...std(["BadRequest", "PayloadTooLarge"]) },
    },
  },
  "/api/v1/workspace/sessions/{id}": {
    get: {
      operationId: "workspaceSessionGet",
      summary: "Get a workspace session and its message history (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      parameters: [{ name: "id", in: "path", required: true, schema: str }],
      responses: { 200: json("WorkspaceSessionDetailResponse"), 404: R("NotFound"), ...std(["BadRequest"]) },
    },
    patch: {
      operationId: "workspaceSessionUpdate",
      summary: "Rename a workspace session or change its default model (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      parameters: [{ name: "id", in: "path", required: true, schema: str }],
      requestBody: reqBody("WorkspaceSessionUpdateRequest"),
      responses: { 200: json("WorkspaceSessionResponse"), 404: R("NotFound"), ...std(["BadRequest", "PayloadTooLarge"]) },
    },
    delete: {
      operationId: "workspaceSessionDelete",
      summary: "Delete a workspace session and its uploaded attachments (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      parameters: [{ name: "id", in: "path", required: true, schema: str }],
      responses: { 200: json("WorkspaceSessionDeleteResponse"), 404: R("NotFound"), 409: json("Error", "Session currently running"), ...std(["BadRequest"]) },
    },
  },
  "/api/v1/workspace/sessions/{id}/stream": {
    get: {
      operationId: "workspaceSessionStream",
      summary: "Reconnect to a running workspace session SSE stream with snapshot catch-up (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      parameters: [{ name: "id", in: "path", required: true, schema: str }],
      responses: {
        200: { description: "SSE stream (snapshot, thinking, text, tool_use, tool_result, done, aborted, timeout, error)", content: { "text/event-stream": { schema: str } } },
        404: R("NotFound"),
        ...std(["BadRequest"]),
      },
    },
  },
  "/api/v1/workspace/sessions/{id}/attachments/{name}": {
    get: {
      operationId: "workspaceAttachmentGet",
      summary: "Fetch a verified uploaded image attachment for a workspace session (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      parameters: [
        { name: "id", in: "path", required: true, schema: str },
        { name: "name", in: "path", required: true, schema: str },
      ],
      responses: {
        200: { description: "Image binary", content: { "image/png": { schema: str }, "image/jpeg": { schema: str }, "image/gif": { schema: str }, "image/webp": { schema: str } } },
        404: R("NotFound"),
        ...std(["BadRequest"]),
      },
    },
  },
  "/api/v1/workspace/upload": {
    post: {
      operationId: "workspaceUpload",
      summary: "Upload a magic-byte verified image or safe text/code attachment via Base64 JSON (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      requestBody: reqBody("WorkspaceUploadRequest"),
      responses: { 201: json("WorkspaceUploadResponse"), 404: R("NotFound"), ...std(["BadRequest", "PayloadTooLarge"]) },
    },
  },
  "/api/v1/workspace/chat": {
    post: {
      operationId: "workspaceChat",
      summary: "Stream a native Claude CLI conversation turn over Server-Sent Events under a POSIX flock (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      requestBody: reqBody("WorkspaceChatRequest"),
      responses: {
        200: { description: "SSE stream (start, init, thinking, text, tool_use, tool_result, done, aborted, error)", content: { "text/event-stream": { schema: str } } },
        404: R("NotFound"),
        409: json("WorkspaceBusyError", "Exclusive account is busy in another session"),
        503: json("Error", "Claude CLI not available"),
        ...std(["BadRequest", "PayloadTooLarge"]),
      },
    },
  },
  "/api/v1/workspace/abort": {
    post: {
      operationId: "workspaceAbort",
      summary: "Abort the currently running Claude CLI workspace turn and release the session lock (workspace or admin)",
      tags: ["workspace"],
      security: DASH,
      requestBody: reqBody("WorkspaceAbortRequest", false),
      responses: { 200: json("WorkspaceAbortResponse"), ...std(["BadRequest", "PayloadTooLarge"]) },
    },
  },
};

// Versioned, cacheable reads: ETag (weak for JSON with serverTime, strong for byte-stable
// exports), If-None-Match -> 304, `Cache-Control: private, no-cache`.
const CACHED = ["/api/v1/dashboard", "/api/dashboard", "/api/v1/providers", "/api/providers", "/api/v1/summary", "/api/v1/breakdown", "/api/v1/timeseries", "/api/v1/devices", "/api/v1/quotas", "/api/v1/events", "/api/v1/export.json", "/api/v1/export.csv"];
for (const p of CACHED) {
  const op = paths[p].get;
  op.parameters = [...(op.parameters || []), { name: "If-None-Match", in: "header", required: false, schema: str, description: "ETag from a previous response." }];
  const ok = op.responses["200"];
  ok.headers = { ...(ok.headers || {}), ETag: { schema: str }, "Cache-Control": { schema: { type: "string", const: "private, no-cache" } } };
  op.responses = { 200: ok, 304: R("NotModified"), ...Object.fromEntries(Object.entries(op.responses).filter(([k]) => k !== "200")) };
}

schemas.SseHello = obj({ eventsVersion: { type: "integer", minimum: 0 }, quotasVersion: { type: "integer", minimum: 0 }, heartbeatMs: { type: "integer", minimum: 1 } });
schemas.SseVersion = obj({
  eventsVersion: { type: "integer", minimum: 0 },
  quotasVersion: { type: "integer", minimum: 0 },
  reasons: arr({ type: "string", enum: ["ingest", "quota_ingest", "quota_refresh", "quota_rescan", "fleet_sync"] }),
  ts: int,
});
schemas.SseShutdown = obj({ reconnectMs: int });

const ROLE = { type: "string", enum: ["read", "ingest", "workspace", "admin"] };
schemas.TokenRecord = obj({
  id: { type: "string", pattern: "^[a-f0-9]{8}$" },
  prefix: { type: "string", pattern: "^cuh_[a-f0-9]{8}$", description: "Public identifier; safe to log." },
  name: { type: "string", maxLength: 64 },
  role: ROLE,
  allowed_devices: arr(str),
  allowed_providers: arr(str),
  created_at: int,
  created_by: str,
  expires_at: { type: "integer", description: "epoch ms; 0 = never" },
  revoked_at: { type: "integer", description: "epoch ms; 0 = active" },
  last_used_at: { type: "integer", description: "epoch ms, updated at most once a minute" },
  status: { type: "string", enum: ["active", "expired", "revoked"] },
});
schemas.TokenCreateRequest = obj(
  {
    role: ROLE,
    name: { type: "string", maxLength: 64 },
    expires_in_days: { type: "number", minimum: 0, maximum: 3650, default: 90 },
    expires_at: { type: "integer", description: "epoch ms (future, <= 10 years); overrides expires_in_days" },
    allowed_devices: { type: "array", maxItems: 64, items: { type: "string", pattern: "^[A-Za-z0-9._:@-]{1,80}$" } },
    allowed_providers: { type: "array", maxItems: 64, items: str },
  },
  { optional: ["name", "expires_in_days", "expires_at", "allowed_devices", "allowed_providers"], additional: true },
);
schemas.TokenCreateResponse = obj({ ok: { const: true }, token: { type: "string", pattern: "^cuh_[a-f0-9]{8}_[A-Za-z0-9_-]{43}$", description: "Shown once." }, record: ref("TokenRecord") });
schemas.TokenListResponse = obj({ ok: { const: true }, tokens: arr(ref("TokenRecord")) });
schemas.TokenRevokeResponse = obj({ ok: { const: true }, record: ref("TokenRecord") });
schemas.EventLoopWindow = obj({
  samples: { type: "integer", minimum: 1 },
  p50Ms: num,
  p90Ms: num,
  p99Ms: num,
  maxMs: num,
  meanMs: num,
  stddevMs: num,
  windowStart: int,
  windowMs: int,
});
const loopWin = { anyOf: [ref("EventLoopWindow"), { type: "null" }] };
schemas.DiagnosticsResponse = obj({
  ok: { const: true },
  ts: int,
  uptimeS: int,
  node: str,
  eventLoop: obj({ resolutionMs: int, current: loopWin, previous: loopWin }),
  memory: obj({ rss: int, heapUsed: int, heapTotal: int, external: int, arrayBuffers: int }),
  readPool: obj({
    size: int,
    completed: int,
    failed: int,
    rejected: int,
    timeouts: int,
    crashes: int,
    restarts: int,
    maxQueued: int,
    queueMax: int,
    workers: int,
    busy: int,
    queued: int,
    closing: bool,
    health: { type: "string", enum: ["ok", "busy", "saturated", "inline", "closing"] },
  }),
  cache: obj({ hits: int, misses: int, coalesced: int, evictions: int, bytes: int, oversize: int, entries: int, inflight: int, disabled: bool }),
  sse: obj({ opened: int, closed: int, rejected: int, dropped: int, broadcasts: int, clients: int, lastId: int }),
  db: obj({ dbBytes: int, walBytes: int, shmBytes: int }),
  versions: obj({ eventsVersion: int, quotasVersion: int }),
  http: obj({ inflight: int, notModified: int, internalErrors: int, busyErrors: int }),
  audit: obj({ written: int, failed: int }),
  tokens: int,
});
schemas.AuditEvent = obj({
  id: { type: "integer", minimum: 1 },
  ts: int,
  actor: { type: "string", description: "legacy:ingest | legacy:workspace | legacy:dashboard | session:legacy | session:workspace | token:cuh_<id> | session:cuh_<id> | anonymous" },
  role: str,
  action: str,
  target: str,
  ip: str,
  status: int,
  details: { type: "object" },
  hash: { type: "string", pattern: "^[a-f0-9]{64}$" },
});
schemas.AuditQueryResponse = obj({ ok: { const: true }, events: arr(ref("AuditEvent")), next_before: nullable("integer") });
schemas.AuditVerifyResponse = obj({
  ok: { const: true },
  valid: bool,
  checked: { type: "integer", minimum: 0 },
  foreign_key_rows: { type: "integer", minimum: 0, description: "Rows signed with a previous AUDIT_HMAC_KEY (chain-linked but not re-verifiable)." },
  first_invalid_id: nullable("integer"),
  head: { type: "string", pattern: "^[a-f0-9]{64}$" },
});
schemas.WorkspaceModelOption = obj({ id: str, label: str });
schemas.WorkspaceStatusResponse = obj({
  ok: { const: true },
  claudeBinAvailable: bool,
  lockBusy: bool,
  egressBlocked: bool,
  activeSessionId: str,
  workspaceRoot: str,
  models: arr(ref("WorkspaceModelOption")),
  defaultPermissionMode: { type: "string", enum: ["bypassPermissions", "acceptEdits", "plan"] },
  permissionModes: arr({ type: "string", enum: ["bypassPermissions", "acceptEdits", "plan"] }),
});
schemas.WorkspaceProject = obj({ name: str, updated_at: int });
schemas.WorkspaceProjectsResponse = obj({ ok: { const: true }, workspaceRoot: str, projects: arr(ref("WorkspaceProject")) });
schemas.WorkspaceProjectCreateRequest = obj({ name: str }, { additional: true });
schemas.WorkspaceProjectCreateResponse = obj({ ok: { const: true }, project: ref("WorkspaceProject") });
schemas.WorkspaceFileEntry = obj({
  path: str,
  name: str,
  kind: { type: "string", enum: ["file", "dir"] },
  size: int,
  mtimeMs: int,
  previewKind: { type: "string", enum: ["text", "image", "none"] },
});
schemas.WorkspaceProjectFilesResponse = obj({
  ok: { const: true },
  project: str,
  subpath: str,
  files: arr(ref("WorkspaceFileEntry")),
  truncated: bool,
});
schemas.WorkspaceFilePreviewResponse = obj({
  ok: { const: true },
  project: str,
  path: str,
  name: str,
  kind: { type: "string", enum: ["text", "image"] },
  mimeType: str,
  size: int,
  content: str,
  dataUrl: str,
});
schemas.WorkspaceSession = obj({
  id: str,
  title: str,
  project: str,
  model: str,
  claude_session_id: str,
  created_at: int,
  updated_at: int,
  total_cost_usd: num,
  total_tokens: int,
  turn_count: int,
});
schemas.WorkspaceAttachment = obj(
  {
    id: str,
    sessionId: str,
    filename: str,
    safeName: str,
    mimeType: str,
    kind: { type: "string", enum: ["image", "text", "file"] },
    sizeBytes: int,
  },
  { optional: ["sessionId"] },
);
schemas.WorkspaceToolEvent = obj({
  id: str,
  name: str,
  summary: str,
  input: str,
  output: str,
  isError: bool,
  done: bool,
});
schemas.WorkspaceMessage = obj({
  id: str,
  session_id: str,
  role: { type: "string", enum: ["user", "assistant"] },
  content: str,
  thinking: str,
  tool_events: arr(ref("WorkspaceToolEvent")),
  attachments: arr(ref("WorkspaceAttachment")),
  usage: { type: "object" },
  cost_usd: num,
  duration_ms: int,
  status: { type: "string", enum: ["streaming", "done", "aborted", "error", "timeout", "interrupted"] },
  created_at: int,
});
schemas.WorkspaceSessionsResponse = obj({ ok: { const: true }, sessions: arr(ref("WorkspaceSession")) });
schemas.WorkspaceSessionCreateRequest = obj({ title: str, project: str, model: str }, { optional: ["title", "project", "model"], additional: true });
schemas.WorkspaceSessionUpdateRequest = obj({ title: str, model: str }, { optional: ["title", "model"], additional: true });
schemas.WorkspaceSessionResponse = obj({ ok: { const: true }, session: ref("WorkspaceSession") });
schemas.WorkspaceSessionDetailResponse = obj({ ok: { const: true }, session: ref("WorkspaceSession"), messages: arr(ref("WorkspaceMessage")) });
schemas.WorkspaceSessionDeleteResponse = obj({ ok: { const: true }, deleted: str });
schemas.WorkspaceUploadRequest = obj({ sessionId: str, filename: str, mimeType: str, dataBase64: str }, { optional: ["mimeType"], additional: true });
schemas.WorkspaceUploadResponse = obj({ ok: { const: true }, attachment: ref("WorkspaceAttachment") });
schemas.WorkspaceChatRequest = obj(
  { sessionId: str, message: str, model: str, permissionMode: str, attachments: arr(ref("WorkspaceAttachment")) },
  { optional: ["message", "model", "permissionMode", "attachments"], additional: true },
);
schemas.WorkspaceBusyError = obj({ ok: { const: false }, error: str, message: str }, { optional: ["message"] });
schemas.WorkspaceAbortRequest = obj({ sessionId: str }, { optional: ["sessionId"], additional: true });
schemas.WorkspaceAbortResponse = obj({ ok: { const: true }, aborted: bool, activeSessionId: str });

const spec = {
  openapi: "3.1.0",
  info: {
    title: "UsageHub API",
    version: "1.0.0",
    description:
      "Cross-device, multi-account AI usage aggregation hub. All JSON errors use the `Error` envelope. Responses carry `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` and a CSP. Rate limits are keyed on the client IP (see TRUST_PROXY).",
    license: { name: "Proprietary" },
  },
  servers: [{ url: "/" }],
  tags: ["meta", "auth", "ingest", "dashboard", "quotas", "export", "admin", "observability", "ui", "workspace"].map((name) => ({ name })),
  security: DASH,
  paths,
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        description: "INGEST_TOKEN (defaults to role `ingest` when DASHBOARD_TOKEN or WORKSPACE_TOKEN is set separately), WORKSPACE_TOKEN (role `workspace`), DASHBOARD_TOKEN (role `admin`), or a role-scoped `cuh_<id>_<secret>` API token (read | ingest | workspace | admin).",
      },
      usageToken: { type: "apiKey", in: "header", name: "X-Usage-Token" },
      sessionCookie: { type: "apiKey", in: "cookie", name: "cuh_session", description: "HMAC-signed session from /api/auth/login (dashboard routes only). Sessions opened with an API token carry its role and end when it is revoked or expires." },
    },
    responses,
    schemas,
  },
};

const text = JSON.stringify(spec, null, 2) + "\n";
if (process.argv.includes("--check")) {
  const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8") : "";
  if (cur !== text) {
    console.error("docs/openapi.json is out of date; run: node scripts/gen-openapi.mjs");
    process.exit(1);
  }
  console.log("docs/openapi.json up to date");
} else {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, text);
  console.log(`wrote ${path.relative(ROOT, OUT)} (${Object.keys(paths).length} paths, ${Object.keys(schemas).length} schemas)`);
}
