// Unified multi-provider model normalization and pricing engine (USD per 1M tokens)
// Verified against Claude Code v2.1.347 native costBasis="list" telemetry,
// OpenAI API / Codex pricing, and Google Gemini / Antigravity tier pricing.

export const USD_TO_CNY_DEFAULT = 7.25;

// Bump whenever a rate, tier or matching rule changes (surfaced for audit / cache invalidation).
export const PRICING_VERSION = "2026-12-15.3";

export const PROVIDER_META = {
  claude: { key: "claude", label: "Claude (Anthropic)", shortLabel: "Claude" },
  openai: { key: "openai", label: "OpenAI (GPT / Codex)", shortLabel: "OpenAI" },
  gemini: { key: "gemini", label: "Gemini (Google / Antigravity)", shortLabel: "Gemini" },
  moonshot: { key: "moonshot", label: "Moonshot (Kimi)", shortLabel: "Kimi" },
  minimax: { key: "minimax", label: "MiniMax", shortLabel: "MiniMax" },
  xai: { key: "xai", label: "xAI (Grok)", shortLabel: "Grok" },
  zhipu: { key: "zhipu", label: "Zhipu (GLM)", shortLabel: "GLM" },
  deepseek: { key: "deepseek", label: "DeepSeek", shortLabel: "DeepSeek" },
  mistral: { key: "mistral", label: "Mistral AI", shortLabel: "Mistral" },
  qwen: { key: "qwen", label: "Qwen (Alibaba)", shortLabel: "Qwen" },
  meta: { key: "meta", label: "Meta Llama", shortLabel: "Llama" },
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
  deepseek: "deepseek",
  mistral: "mistral",
  mistralai: "mistral",
  qwen: "qwen",
  alibaba: "qwen",
  meta: "meta",
  "meta-llama": "meta",
  llama: "meta",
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
    probe: "<synthetic>",
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },

  // === Anthropic Claude ===
  {
    match: (m) => m.startsWith("claude-fable-5-2"),
    provider: "claude",
    display: "Claude Fable 5.2",
    probe: "claude-fable-5-2",
    input: 8.0,
    output: 40.0,
    cacheRead: 0.2,
    cacheWrite5m: 10.0,
    cacheWrite1h: 16.0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("claude-opus-5-5"),
    provider: "claude",
    display: "Claude Opus 5.5",
    probe: "claude-opus-5-5",
    input: 4.0,
    output: 20.0,
    cacheRead: 0.2,
    cacheWrite5m: 5.0,
    cacheWrite1h: 8.0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("claude-sonnet-5-5"),
    provider: "claude",
    display: "Claude Sonnet 5.5",
    probe: "claude-sonnet-5-5",
    input: 2.0,
    output: 10.0,
    cacheRead: 0.1,
    cacheWrite5m: 2.5,
    cacheWrite1h: 4.0,
    isFallback: false,
  },
  {
    // Opus 4.6+ supports the 1M context window; prompts > 200k tokens bill at the long-context tier
    match: (m) => /^claude-opus-4-[6-9](?!\d)/.test(m),
    provider: "claude",
    display: "Claude Opus 4.6+",
    probe: "claude-opus-4-6",
    input: 5.0,
    output: 25.0,
    cacheRead: 0.5,
    cacheWrite5m: 6.25,
    cacheWrite1h: 10.0,
    longContext: { threshold: 200_000, input: 10.0, output: 37.5, cacheRead: 1.0, cacheWrite5m: 12.5, cacheWrite1h: 20.0 },
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("claude-opus-4-5"),
    provider: "claude",
    display: "Claude Opus 4.5",
    probe: "claude-opus-4-5-20251101",
    input: 5.0,
    output: 25.0,
    cacheRead: 0.5,
    cacheWrite5m: 6.25,
    cacheWrite1h: 10.0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("claude-opus-4") || m.startsWith("claude-3-opus"),
    provider: "claude",
    display: "Claude Opus 4 / 4.1 / 3",
    probe: "claude-opus-4-1",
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
      m.startsWith("claude-3-5-sonnet") ||
      m.startsWith("claude-3-sonnet"),
    provider: "claude",
    display: "Claude Sonnet 4 / 3.x",
    probe: "claude-sonnet-4-5",
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    cacheWrite5m: 3.75,
    cacheWrite1h: 6.0,
    // Sonnet 4 / 4.5 / 4.6 1M-context: prompts > 200k tokens (3.x models cannot exceed 200k)
    longContext: { threshold: 200_000, input: 6.0, output: 22.5, cacheRead: 0.6, cacheWrite5m: 7.5, cacheWrite1h: 12.0 },
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("claude-haiku-4"),
    provider: "claude",
    display: "Claude Haiku 4",
    probe: "claude-haiku-4-5",
    input: 1.0,
    output: 5.0,
    cacheRead: 0.1,
    cacheWrite5m: 1.25,
    cacheWrite1h: 2.0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("claude-3-5-haiku"),
    provider: "claude",
    display: "Claude Haiku 3.5",
    probe: "claude-3-5-haiku",
    input: 0.8,
    output: 4.0,
    cacheRead: 0.08,
    cacheWrite5m: 1.0,
    cacheWrite1h: 1.6,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("claude-3-haiku"),
    provider: "claude",
    display: "Claude Haiku 3",
    probe: "claude-3-haiku-20240307",
    input: 0.25,
    output: 1.25,
    cacheRead: 0.03,
    cacheWrite5m: 0.3,
    cacheWrite1h: 0.5,
    isFallback: false,
  },
  {
    match: (m) => m.includes("claude"),
    provider: "claude",
    display: "Claude (Fallback)",
    probe: "claude-instant-1",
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
    probe: "gpt-6.2-sol",
    input: 2.0,
    output: 10.0,
    cacheRead: 0.1,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => /^gpt-5\.[2-3]-pro/.test(m),
    provider: "openai",
    display: "GPT-5.2 Pro",
    probe: "gpt-5.2-pro",
    input: 21.0,
    output: 168.0,
    cacheRead: 21.0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-5-pro"),
    provider: "openai",
    display: "GPT-5 Pro",
    probe: "gpt-5-pro",
    input: 15.0,
    output: 120.0,
    cacheRead: 15.0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-5.4-mini"),
    provider: "openai",
    display: "GPT-5.4 Mini",
    probe: "gpt-5.4-mini",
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
    probe: "gpt-5.4-nano",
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
    probe: "gpt-5.4",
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
    probe: "gpt-5.3-codex",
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
    probe: "gpt-5-mini",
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
    probe: "gpt-5-nano",
    input: 0.05,
    output: 0.4,
    cacheRead: 0.005,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("codex-mini"),
    provider: "openai",
    display: "Codex Mini",
    probe: "codex-mini-latest",
    input: 1.5,
    output: 6.0,
    cacheRead: 0.375,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-5") || m.startsWith("codex-"),
    provider: "openai",
    display: "GPT-5 / Codex",
    probe: "gpt-5.1-codex",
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
    probe: "gpt-4.1-nano",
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
    probe: "gpt-4.1-mini",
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
    probe: "gpt-4.1",
    input: 2.0,
    output: 8.0,
    cacheRead: 0.5,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("chatgpt-4o"),
    provider: "openai",
    display: "ChatGPT-4o Latest",
    probe: "chatgpt-4o-latest",
    input: 5.0,
    output: 15.0,
    cacheRead: 5.0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-4o-mini"),
    provider: "openai",
    display: "GPT-4o Mini",
    probe: "gpt-4o-mini",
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
    probe: "gpt-4o",
    input: 2.5,
    output: 10.0,
    cacheRead: 1.25,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-4-turbo") || /^gpt-4-\d{4}-preview/.test(m),
    provider: "openai",
    display: "GPT-4 Turbo",
    probe: "gpt-4-turbo",
    input: 10.0,
    output: 30.0,
    cacheRead: 10.0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m === "gpt-4" || /^gpt-4-\d{4}$/.test(m),
    provider: "openai",
    display: "GPT-4",
    probe: "gpt-4",
    input: 30.0,
    output: 60.0,
    cacheRead: 30.0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gpt-3.5-turbo"),
    provider: "openai",
    display: "GPT-3.5 Turbo",
    probe: "gpt-3.5-turbo",
    input: 0.5,
    output: 1.5,
    cacheRead: 0.5,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("o4-mini"),
    provider: "openai",
    display: "OpenAI o4-mini",
    probe: "o4-mini",
    input: 1.1,
    output: 4.4,
    cacheRead: 0.275,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("o3-mini") || m.startsWith("o1-mini"),
    provider: "openai",
    display: "OpenAI o3-mini / o1-mini",
    probe: "o3-mini",
    input: 1.1,
    output: 4.4,
    cacheRead: 0.55,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("o3-pro"),
    provider: "openai",
    display: "OpenAI o3-pro",
    probe: "o3-pro",
    input: 20.0,
    output: 80.0,
    cacheRead: 20.0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("o1-pro"),
    provider: "openai",
    display: "OpenAI o1-pro",
    probe: "o1-pro",
    input: 150.0,
    output: 600.0,
    cacheRead: 150.0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("o3"),
    provider: "openai",
    display: "OpenAI o3",
    probe: "o3",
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
    probe: "o1",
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
    probe: "gpt-oss-120b",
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
    probe: "gemini-4-neon",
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
    probe: "gemini-4-hydrogen",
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
    probe: "gemini-4-ultra",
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
    probe: "gemini-3-flash",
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
    probe: "gemini-3-pro",
    input: 2.0,
    output: 12.0,
    cacheRead: 0.2,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    longContext: { threshold: 200_000, input: 4.0, output: 18.0, cacheRead: 0.4, cacheWrite5m: 0, cacheWrite1h: 0 },
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-2.5-pro") || m.startsWith("gemini-2-5-pro"),
    provider: "gemini",
    display: "Gemini 2.5 Pro",
    probe: "gemini-2.5-pro",
    input: 1.25,
    output: 10.0,
    cacheRead: 0.125,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    longContext: { threshold: 200_000, input: 2.5, output: 15.0, cacheRead: 0.25, cacheWrite5m: 0, cacheWrite1h: 0 },
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-2.5-flash-lite") || m.startsWith("gemini-2-5-flash-lite"),
    provider: "gemini",
    display: "Gemini 2.5 Flash-Lite",
    probe: "gemini-2.5-flash-lite",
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
    probe: "gemini-2.5-flash",
    input: 0.3,
    output: 2.5,
    cacheRead: 0.03,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-2.0-flash-lite") || m.startsWith("gemini-2-0-flash-lite"),
    provider: "gemini",
    display: "Gemini 2.0 Flash-Lite",
    probe: "gemini-2.0-flash-lite",
    input: 0.075,
    output: 0.3,
    cacheRead: 0.01875,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-2.0-flash") || m.startsWith("gemini-2-0-flash"),
    provider: "gemini",
    display: "Gemini 2.0 Flash",
    probe: "gemini-2.0-flash",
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
    probe: "gemini-1.5-pro",
    input: 1.25,
    output: 5.0,
    cacheRead: 0.3125,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    longContext: { threshold: 128_000, input: 2.5, output: 10.0, cacheRead: 0.625, cacheWrite5m: 0, cacheWrite1h: 0 },
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("gemini-1.5-flash"),
    provider: "gemini",
    display: "Gemini 1.5 Flash",
    probe: "gemini-1.5-flash",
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
    probe: "gemini-exp-1206",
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
    probe: "kimi-k2",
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
    probe: "grok-4",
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
    probe: "minimax-m2",
    input: 0.3,
    output: 1.2,
    cacheRead: 0.03,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("deepseek"),
    provider: "deepseek",
    display: "DeepSeek V3.x",
    probe: "deepseek-chat",
    input: 0.28,
    output: 0.42,
    cacheRead: 0.028,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  // Mistral / Qwen / Llama: list prices as published by the first-party APIs (OpenRouter
  // passthrough). Prefix families are priced at their flagship coding SKU.
  {
    match: (m) => m.startsWith("codestral"),
    provider: "mistral",
    display: "Codestral",
    probe: "codestral-2501",
    input: 0.3,
    output: 0.9,
    cacheRead: 0.03,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("devstral-medium") || m.startsWith("mistral-medium"),
    provider: "mistral",
    display: "Mistral Medium / Devstral Medium",
    probe: "devstral-medium-2507",
    input: 0.4,
    output: 2.0,
    cacheRead: 0.04,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("devstral") || m.startsWith("mistral-small"),
    provider: "mistral",
    display: "Mistral Small / Devstral Small",
    probe: "devstral-small-2507",
    input: 0.1,
    output: 0.3,
    cacheRead: 0.01,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("mistral-large") || m.startsWith("magistral") || m.startsWith("mistral"),
    provider: "mistral",
    display: "Mistral Large / Magistral",
    probe: "mistral-large-2411",
    input: 2.0,
    output: 6.0,
    cacheRead: 0.2,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("qwen3-coder") || m.startsWith("qwen-coder"),
    provider: "qwen",
    display: "Qwen3 Coder",
    probe: "qwen3-coder-plus",
    input: 1.0,
    output: 5.0,
    cacheRead: 0.1,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("qwen") || m.startsWith("qwq"),
    provider: "qwen",
    display: "Qwen Series",
    probe: "qwen3-235b-a22b",
    input: 0.4,
    output: 1.2,
    cacheRead: 0.08,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("llama") || m.startsWith("meta-llama"),
    provider: "meta",
    display: "Llama Series",
    probe: "llama-3.3-70b-instruct",
    input: 0.2,
    output: 0.6,
    cacheRead: 0.2,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    isFallback: false,
  },
  {
    match: (m) => m.startsWith("glm-"),
    provider: "zhipu",
    display: "GLM Series",
    probe: "glm-4.6",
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
  // Claude Code context-window marker: "claude-sonnet-4-5[1m]" (billing tier is decided by actual prompt size)
  tail = tail.replace(/\[[^\]]*\]$/, "");
  // AWS Bedrock ids: "us.anthropic.claude-opus-4-5-20251101-v1:0", "anthropic.claude-3-haiku-20240307-v1:0"
  tail = tail.replace(/^(?:[a-z]{2,6}\.)?anthropic\./, "");
  tail = tail.replace(/-v\d+(?::\d+)?$/, "");
  // GCP Vertex ids: "claude-sonnet-4@20250514", "claude-3-5-haiku@latest"
  tail = tail.replace(/@[\w.-]*$/, "");
  // OpenRouter variant suffixes: "claude-3.7-sonnet:thinking", "deepseek-chat:free"
  tail = tail.replace(/:(?:thinking|free|beta|extended|nitro|floor|online)$/, "");
  // Claude dotted versions ("claude-3.5-haiku", "claude-opus-4.1") -> dashed canonical ids
  if (tail.startsWith("claude-")) tail = tail.replace(/(\d)\.(\d)/g, "$1-$2");
  // Strip trailing YYYYMMDD / YYYY-MM-DD date snapshots if attached (keep core family clean)
  tail = tail.replace(/-(20\d{6})$/, "").replace(/-20\d{2}-\d{2}-\d{2}$/, "");
  return tail || lower;
}

// Bounded memo: real logs contain a handful of distinct (model, hint) pairs repeated millions of times.
const RATE_CACHE_MAX = 512;
const rateCache = new Map();

/**
 * Resolve list pricing for a model. Returned objects are frozen and may be shared between calls.
 */
export function getModelRate(rawModel, providerHint = "") {
  const cacheKey = `${providerHint}\u0000${rawModel}`;
  const hit = rateCache.get(cacheKey);
  if (hit) return hit;
  const rate = Object.freeze(resolveModelRate(rawModel, providerHint));
  if (rateCache.size >= RATE_CACHE_MAX) rateCache.clear();
  rateCache.set(cacheKey, rate);
  return rate;
}

function resolveModelRate(rawModel, providerHint) {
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

const RATE_FIELDS = ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h"];
const pickRates = (r) => Object.fromEntries(RATE_FIELDS.map((k) => [k, Number(r[k]) || 0]));

/** Stable id for a pricing rule's display name: "Claude Opus 5.5" → "claude-opus-5.5". */
export function pricingId(display) {
  return String(display || "")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Public price list (USD per 1M tokens) for the what-if simulator: one entry per exact
 * pricing rule, in specificity order. Fallback and synthetic rules are left out.
 */
export function pricingCatalog() {
  const seen = new Set();
  const out = [];
  for (const r of PRICING_RULES) {
    if (r.isFallback || r.provider === "system") continue;
    const id = pricingId(r.display);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, display: r.display, provider: r.provider, ...pickRates(r) });
  }
  return out;
}

/** The exact rate the ingest path bills a model with (same lookup as calculateCostUsd). */
export function pricingFor(model, providerHint = "") {
  const r = getModelRate(model, providerHint);
  return { id: pricingId(r.display), canonical: r.canonical, display: r.display, provider: r.provider, isFallback: Boolean(r.isFallback), matchedBy: r.matchedBy, ...pickRates(r) };
}

/**
 * Round to 8 decimal places using decimal-exponent shifting so binary-float ties round
 * correctly (Math.round(1.5e-8 * 1e8) is 1 because 1.5e-8 * 1e8 === 1.4999999999999998).
 */
export function round8(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  // Fast path: when the scaled value is not within float noise of a .5 tie, plain rounding is
  // exact (k / 1e8 and Number(`${k}e-8`) are both the correctly rounded value of k * 10^-8).
  const x = n * 1e8;
  if (Math.abs(x) < 2 ** 52) {
    const frac = x - Math.floor(x);
    if (Math.abs(frac - 0.5) > 1e-6) {
      const r = Math.round(x) / 1e8;
      return r === 0 ? 0 : r;
    }
  }
  const r = shiftDecimal(Math.round(shiftDecimal(n, 8)), -8);
  return r === 0 || !Number.isFinite(r) ? 0 : r;
}

// Multiply by 10^places via the decimal string form (exact for the shortest round-trip repr).
function shiftDecimal(n, places) {
  const [mantissa, exp = "0"] = String(n).split("e");
  return Number(`${mantissa}e${Number(exp) + places}`);
}

function tokenCount(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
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
  const inp = tokenCount(inputTokens);
  const out = tokenCount(outputTokens);
  const cr = tokenCount(cacheReadTokens);
  const cw5 = tokenCount(cacheCreate5mTokens);
  const cw1 = tokenCount(cacheCreate1hTokens);
  // Long-context tier applies to the whole request when the total prompt (incl. cache) exceeds the threshold
  const promptTokens = inp + cr + cw5 + cw1;
  const lc = rate.longContext;
  const longTier = Boolean(lc && promptTokens > lc.threshold);
  const r = longTier ? lc : rate;
  const cost = (inp * r.input + out * r.output + cr * r.cacheRead + cw5 * r.cacheWrite5m + cw1 * r.cacheWrite1h) / 1_000_000;
  return {
    canonicalModel: rate.canonical,
    provider: rate.provider,
    costUsd: round8(cost),
    pricingDisplay: longTier ? `${rate.display} (>${lc.threshold / 1000}k context)` : rate.display,
    isFallback: Boolean(rate.isFallback),
    matchedBy: rate.matchedBy,
    pricingTier: longTier ? "long_context" : "standard",
  };
}

/** Read-only snapshot of the ordered pricing rules (without matcher functions). */
export function listPricingRules() {
  return PRICING_RULES.map((r, index) => {
    const { match, ...rest } = r;
    return { index, ...rest, longContext: r.longContext ? { ...r.longContext } : null };
  });
}

function checkRates(where, r, issues) {
  for (const f of RATE_FIELDS) {
    const v = r[f];
    if (typeof v !== "number" || !Number.isFinite(v)) issues.push(`${where}: ${f} is not a finite number (${v})`);
    else if (v < 0) issues.push(`${where}: ${f} is negative (${v})`);
  }
  if (r.provider !== "system" && !(r.input > 0 && r.output > 0)) issues.push(`${where}: non-system rule has zero input/output rate`);
  if (r.cacheRead > r.input) issues.push(`${where}: cacheRead (${r.cacheRead}) exceeds input (${r.input})`);
  if (r.provider === "claude" && !(r.cacheWrite5m >= r.input && r.cacheWrite1h >= r.cacheWrite5m)) {
    issues.push(`${where}: Claude cache write rates must satisfy input <= 5m <= 1h`);
  }
}

/**
 * Self-check of the whole pricing table. Returns a list of human-readable issues (empty = healthy):
 * non-finite / negative / missing rates, unknown providers, duplicate displays, invalid long-context
 * tiers, and dead rules (a rule whose own probe model resolves to a different, earlier rule).
 */
export function validatePricingTable({ rules = PRICING_RULES, providerFallbacks = PROVIDER_FALLBACKS, fallback = FALLBACK_RULE } = {}) {
  const issues = [];
  const displays = new Set();
  rules.forEach((r, i) => {
    const where = `rule#${i} "${r.display}"`;
    if (typeof r.match !== "function") issues.push(`${where}: missing match()`);
    if (!r.display) issues.push(`rule#${i}: missing display`);
    if (displays.has(r.display)) issues.push(`${where}: duplicate display`);
    displays.add(r.display);
    if (!PROVIDER_META[r.provider]) issues.push(`${where}: unknown provider "${r.provider}"`);
    if (typeof r.isFallback !== "boolean") issues.push(`${where}: isFallback must be boolean`);
    checkRates(where, r, issues);
    if (r.longContext) {
      const lc = r.longContext;
      if (!(Number.isInteger(lc.threshold) && lc.threshold > 0)) issues.push(`${where}: long-context threshold invalid`);
      checkRates(`${where} [long-context]`, { ...lc, provider: r.provider }, issues);
      for (const f of RATE_FIELDS) if (lc[f] < r[f]) issues.push(`${where}: long-context ${f} cheaper than base`);
    }
    if (!r.probe) {
      issues.push(`${where}: missing probe model`);
    } else {
      const canonical = normalizeModel(r.probe);
      const winner = rules.findIndex((x) => typeof x.match === "function" && x.match(canonical));
      if (winner !== i) issues.push(`${where}: dead rule, probe "${r.probe}" resolves to rule#${winner}`);
    }
  });
  for (const [k, r] of Object.entries(providerFallbacks)) checkRates(`provider_fallback.${k}`, r, issues);
  checkRates("global_fallback", fallback, issues);
  return issues;
}
