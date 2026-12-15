// Unified multi-provider model normalization and pricing engine (USD per 1M tokens)
// Verified against Claude Code v2.1.347 native costBasis="list" telemetry,
// OpenAI API / Codex pricing, and Google Gemini / Antigravity tier pricing.

export const USD_TO_CNY_DEFAULT = 7.25;

export const PROVIDER_META = {
  claude: { key: "claude", label: "Claude (Anthropic)", shortLabel: "Claude" },
  openai: { key: "openai", label: "OpenAI (GPT / Codex)", shortLabel: "OpenAI" },
  gemini: { key: "gemini", label: "Gemini (Google / Antigravity)", shortLabel: "Gemini" },
  moonshot: { key: "moonshot", label: "Moonshot (Kimi)", shortLabel: "Kimi" },
  minimax: { key: "minimax", label: "MiniMax", shortLabel: "MiniMax" },
  xai: { key: "xai", label: "xAI (Grok)", shortLabel: "Grok" },
  zhipu: { key: "zhipu", label: "Zhipu (GLM)", shortLabel: "GLM" },
  system: { key: "system", label: "Synthetic / System", shortLabel: "System" },
  other: { key: "other", label: "Other Provider", shortLabel: "Other" },
};

const PROVIDER_ALIASES = {
  all: "",
  claude: "claude",
  anthropic: "claude",
  openai: "openai",
  gpt: "openai",
  codex: "openai",
  chatgpt: "openai",
  gemini: "gemini",
  google: "gemini",
  antigravity: "gemini",
  agy: "gemini",
  moonshot: "moonshot",
  kimi: "moonshot",
  minimax: "minimax",
  xai: "xai",
  grok: "xai",
  zhipu: "zhipu",
  glm: "zhipu",
  system: "system",
  other: "other",
};

export function normalizeProvider(rawProvider) {
  const s = String(rawProvider || "").trim().toLowerCase();
  if (!s || s === "all") return "";
  return Object.prototype.hasOwnProperty.call(PROVIDER_ALIASES, s) ? PROVIDER_ALIASES[s] : s.slice(0, 32);
}

export function getProviderLabel(provider) {
  const key = normalizeProvider(provider) || "other";
  return PROVIDER_META[key]?.label || key;
}

// Ordered by specificity (most specific first)
const PRICING_RULES = [
  {
    match: (m) => m === "<synthetic>" || m === "synthetic" || m === "unknown",
    provider: "system",
    display: "Synthetic / System",
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },

  // === Anthropic Claude ===
  {
    match: (m) => m.startsWith("claude-fable-5-2") || m.startsWith("claude-fable-5.2"),
    provider: "claude",
    display: "Claude Fable 5.2",
    input: 8.0,
    output: 40.0,
    cacheRead: 0.2,
    cacheWrite5m: 10.0,
    cacheWrite1h: 16.0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("claude-opus-5-5") || m.startsWith("claude-opus-5.5"),
    provider: "claude",
    display: "Claude Opus 5.5",
    input: 4.0,
    output: 20.0,
    cacheRead: 0.2,
    cacheWrite5m: 5.0,
    cacheWrite1h: 8.0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("claude-sonnet-5-5") || m.startsWith("claude-sonnet-5.5"),
    provider: "claude",
    display: "Claude Sonnet 5.5",
    input: 2.0,
    output: 10.0,
    cacheRead: 0.1,
    cacheWrite5m: 2.5,
    cacheWrite1h: 4.0,
    isFallback: false,
  },
  {
    match: (m) =>
      m.startsWith("claude-opus-4-6") ||
      m.startsWith("claude-opus-4.6") ||
      m.startsWith("claude-opus-4-5") ||
      m.startsWith("claude-opus-4.5"),
    provider: "claude",
    display: "Claude Opus 4.5 / 4.6",
    input: 5.0,
    output: 25.0,
    cacheRead: 0.5,
    cacheWrite5m: 6.25,
    cacheWrite1h: 10.0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("claude-opus-4"),
    provider: "claude",
    display: "Claude Opus 4",
    input: 15.0,
    output: 75.0,
    cacheRead: 1.5,
    cacheWrite5m: 18.75,
    cacheWrite1h: 30.0,
    isFallback: false,
  },
  {
    match: (m) =>
      m.startsWith("claude-sonnet-4") ||
      m.startsWith("claude-3-7-sonnet") ||
      m.startsWith("claude-3-5-sonnet"),
    provider: "claude",
    display: "Claude Sonnet 4 / 3.x",
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    cacheWrite5m: 3.75,
    cacheWrite1h: 6.0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("claude-haiku-4"),
    provider: "claude",
    display: "Claude Haiku 4",
    input: 1.0,
    output: 5.0,
    cacheRead: 0.1,
    cacheWrite5m: 1.25,
    cacheWrite1h: 2.0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("claude-3-5-haiku") || m.startsWith("claude-3-haiku"),
    provider: "claude",
    display: "Claude Haiku 3.5",
    input: 0.8,
    output: 4.0,
    cacheRead: 0.08,
    cacheWrite5m: 1.0,
    cacheWrite1h: 1.6,
    isFallback: false,
  },
  {
    match: (m) => m.includes("claude"),
    provider: "claude",
    display: "Claude (Fallback)",
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    cacheWrite5m: 3.75,
    cacheWrite1h: 6.0,
    isFallback: true,
  },

  // === OpenAI GPT / Codex / Reasoning Series ===
  {
    match: (m) => m.startsWith("gpt-6.3") || m.startsWith("gpt-6.2") || m.startsWith("gpt-6.1") || m.startsWith("gpt-6"),
    provider: "openai",
    display: "GPT-6 Series",
    input: 2.0,
    output: 10.0,
    cacheRead: 0.1,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-5.4-mini"),
    provider: "openai",
    display: "GPT-5.4 Mini",
    input: 0.75,
    output: 4.5,
    cacheRead: 0.075,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-5.4-nano"),
    provider: "openai",
    display: "GPT-5.4 Nano",
    input: 0.2,
    output: 1.25,
    cacheRead: 0.02,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-5.4"),
    provider: "openai",
    display: "GPT-5.4 Series",
    input: 2.5,
    output: 15.0,
    cacheRead: 0.25,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-5.3") || m.startsWith("gpt-5.2"),
    provider: "openai",
    display: "GPT-5.2 / 5.3",
    input: 1.75,
    output: 14.0,
    cacheRead: 0.18,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-5-mini") || m.startsWith("gpt-5.1-codex-mini"),
    provider: "openai",
    display: "GPT-5 Mini",
    input: 0.25,
    output: 2.0,
    cacheRead: 0.025,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-5-nano"),
    provider: "openai",
    display: "GPT-5 Nano",
    input: 0.05,
    output: 0.4,
    cacheRead: 0.005,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-5") || m.startsWith("codex-"),
    provider: "openai",
    display: "GPT-5 / Codex",
    input: 1.25,
    output: 10.0,
    cacheRead: 0.125,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-4.1-nano"),
    provider: "openai",
    display: "GPT-4.1 Nano",
    input: 0.1,
    output: 0.4,
    cacheRead: 0.025,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-4.1-mini"),
    provider: "openai",
    display: "GPT-4.1 Mini",
    input: 0.4,
    output: 1.6,
    cacheRead: 0.1,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-4.1"),
    provider: "openai",
    display: "GPT-4.1",
    input: 2.0,
    output: 8.0,
    cacheRead: 0.5,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-4o-mini"),
    provider: "openai",
    display: "GPT-4o Mini",
    input: 0.15,
    output: 0.6,
    cacheRead: 0.075,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-4o"),
    provider: "openai",
    display: "GPT-4o",
    input: 2.5,
    output: 10.0,
    cacheRead: 1.25,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("o4-mini") || m.startsWith("o3-mini") || m.startsWith("o1-mini"),
    provider: "openai",
    display: "OpenAI o-series Mini",
    input: 1.1,
    output: 4.4,
    cacheRead: 0.275,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("o3"),
    provider: "openai",
    display: "OpenAI o3",
    input: 2.0,
    output: 8.0,
    cacheRead: 0.5,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("o1"),
    provider: "openai",
    display: "OpenAI o1",
    input: 15.0,
    output: 60.0,
    cacheRead: 7.5,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-") || m.includes("codex"),
    provider: "openai",
    display: "OpenAI GPT (Fallback)",
    input: 2.0,
    output: 10.0,
    cacheRead: 0.2,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: true,
  },

  // === Google Gemini / Antigravity ===
  {
    match: (m) => m.startsWith("gemini-4-neon"),
    provider: "gemini",
    display: "Gemini 4 Neon",
    input: 2.5,
    output: 15.0,
    cacheRead: 0.25,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-4-hydrogen"),
    provider: "gemini",
    display: "Gemini 4 Hydrogen",
    input: 0.5,
    output: 3.0,
    cacheRead: 0.05,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-4"),
    provider: "gemini",
    display: "Gemini 4 Series",
    input: 2.0,
    output: 12.0,
    cacheRead: 0.2,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-3") && m.includes("flash"),
    provider: "gemini",
    display: "Gemini 3 Flash",
    input: 0.5,
    output: 3.0,
    cacheRead: 0.05,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-3"),
    provider: "gemini",
    display: "Gemini 3 Pro",
    input: 2.0,
    output: 12.0,
    cacheRead: 0.2,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-2.5-pro") || m.startsWith("gemini-2-5-pro"),
    provider: "gemini",
    display: "Gemini 2.5 Pro",
    input: 1.25,
    output: 10.0,
    cacheRead: 0.125,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-2.5-flash-lite") || m.startsWith("gemini-2-5-flash-lite"),
    provider: "gemini",
    display: "Gemini 2.5 Flash-Lite",
    input: 0.1,
    output: 0.4,
    cacheRead: 0.01,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-2.5-flash") || m.startsWith("gemini-2-5-flash"),
    provider: "gemini",
    display: "Gemini 2.5 Flash",
    input: 0.3,
    output: 2.5,
    cacheRead: 0.03,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-2.0-flash") || m.startsWith("gemini-2-0-flash"),
    provider: "gemini",
    display: "Gemini 2.0 Flash",
    input: 0.1,
    output: 0.4,
    cacheRead: 0.025,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-1.5-pro"),
    provider: "gemini",
    display: "Gemini 1.5 Pro",
    input: 1.25,
    output: 5.0,
    cacheRead: 0.3125,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-1.5-flash"),
    provider: "gemini",
    display: "Gemini 1.5 Flash",
    input: 0.075,
    output: 0.3,
    cacheRead: 0.01875,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.includes("gemini") || m.includes("antigravity"),
    provider: "gemini",
    display: "Gemini (Fallback)",
    input: 1.25,
    output: 10.0,
    cacheRead: 0.125,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: true,
  },

  // === Other third-party models seen via gateways ===
  {
    match: (m) => m.startsWith("kimi") || m.startsWith("k3.") || m === "k3",
    provider: "moonshot",
    display: "Kimi Series",
    input: 0.6,
    output: 2.5,
    cacheRead: 0.15,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("grok"),
    provider: "xai",
    display: "Grok Series",
    input: 3.0,
    output: 15.0,
    cacheRead: 0.75,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("minimax"),
    provider: "minimax",
    display: "MiniMax Series",
    input: 0.3,
    output: 1.2,
    cacheRead: 0.03,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("glm-"),
    provider: "zhipu",
    display: "GLM Series",
    input: 0.5,
    output: 2.0,
    cacheRead: 0.1,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
];

const PROVIDER_FALLBACKS = {
  claude: {
    provider: "claude",
    display: "Claude (Fallback)",
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    cacheWrite5m: 3.75,
    cacheWrite1h: 6.0,
    isFallback: true,
  },
  openai: {
    provider: "openai",
    display: "OpenAI (Fallback)",
    input: 2.0,
    output: 10.0,
    cacheRead: 0.2,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: true,
  },
  gemini: {
    provider: "gemini",
    display: "Gemini (Fallback)",
    input: 1.25,
    output: 10.0,
    cacheRead: 0.125,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: true,
  },
};

const FALLBACK_RULE = {
  provider: "other",
  display: "Other Model (Fallback)",
  input: 3.0,
  output: 15.0,
  cacheRead: 0.3,
  cacheWrite5m: 3.75,
  cacheWrite1h: 6.0,
  isFallback: true,
};

export function normalizeModel(rawModel) {
  const raw = String(rawModel || "").trim();
  if (!raw) return "unknown";
  const lower = raw.toLowerCase();
  if (lower === "<synthetic>" || lower === "synthetic") return "<synthetic>";
  // Strip proxy/router prefixes like "remote-magpie/claude/claude-opus-5-5",
  // "models/gemini-2.5-pro", "antigravity/gemini-3.8-flash", "codex/gpt-6.2-sol"
  let tail = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  if (tail.startsWith("auto-")) tail = tail.slice(5);
  // Strip trailing YYYYMMDD date snapshots if attached (keep core family clean)
  tail = tail.replace(/-(20\d{6})$/, "");
  return tail || lower;
}

export function getModelRate(rawModel, providerHint = "") {
  const canonical = normalizeModel(rawModel);
  for (const rule of PRICING_RULES) {
    if (rule.match(canonical)) {
      return {
        canonical,
        ...rule,
        matchedBy: rule.isFallback ? "provider_fallback" : "exact_prefix",
      };
    }
  }
  const normHint = normalizeProvider(providerHint);
  if (normHint && PROVIDER_FALLBACKS[normHint]) {
    return {
      canonical,
      ...PROVIDER_FALLBACKS[normHint],
      matchedBy: "provider_fallback",
    };
  }
  return {
    canonical,
    ...FALLBACK_RULE,
    matchedBy: "global_fallback",
  };
}

export function round8(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 1e8) / 1e8;
  return r === 0 ? 0 : r;
}

export function calculateCostUsd({
  model,
  providerHint = "",
  inputTokens = 0,
  outputTokens = 0,
  cacheReadTokens = 0,
  cacheCreate5mTokens = 0,
  cacheCreate1hTokens = 0,
}) {
  const rate = getModelRate(model, providerHint);
  const cost =
    (Math.max(0, Number(inputTokens) || 0) * rate.input +
      Math.max(0, Number(outputTokens) || 0) * rate.output +
      Math.max(0, Number(cacheReadTokens) || 0) * rate.cacheRead +
      Math.max(0, Number(cacheCreate5mTokens) || 0) * rate.cacheWrite5m +
      Math.max(0, Number(cacheCreate1hTokens) || 0) * rate.cacheWrite1h) /
    1_000_000;
  return {
    canonicalModel: rate.canonical,
    provider: rate.provider,
    costUsd: round8(cost),
    pricingDisplay: rate.display,
    isFallback: Boolean(rate.isFallback),
    matchedBy: rate.matchedBy,
  };
}
