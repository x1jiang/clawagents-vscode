/** USD per 1M tokens — mirrors python/pricing.py for offline header estimates.
 *
 * Bedrock / Mantle = commercial us-east-1 Global Standard (Claude parity with
 * Anthropic). GovCloud Opus $6/$30 is NOT used — that is a different table.
 * OpenAI-on-Bedrock is ~+10% vs OpenAI API.
 *
 * Cache tiers: cached input read (~10% of input) and cache write (1.25× input).
 * When the host reports cached_input_tokens / cache_creation_tokens, estimates
 * apply those discounts; otherwise all input is billed at the full rate.
 */

type Rates = {
  input: number;
  output: number;
  cachedInput: number;
  cacheWrite: number;
};

function withCache(input: number, output: number, cached?: number, write?: number): Rates {
  return {
    input,
    output,
    cachedInput: cached ?? input * 0.1,
    cacheWrite: write ?? input * 1.25,
  };
}

const PRICES: Record<string, Rates> = {
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra
  "gpt-6.3-astra": withCache(8, 40, 0.4, 10),
  // https://developers.openai.com/api/docs/models/gpt-6.2-astra
  "gpt-6.2-astra": withCache(8, 40, 0.4, 10),
  // https://developers.openai.com/api/docs/models/gpt-6.2-sol
  "gpt-6.2-sol": withCache(2, 10, 0.1, 2.5),
  "gpt-6-astra": withCache(10, 50, 1, 12.5),
  // https://developers.openai.com/api/docs/models/gpt-6.1-sol
  "gpt-6.1-sol": withCache(2, 10, 0.1, 2.5),
  "gpt-6.1-terra": withCache(1, 5, 0.05, 1.25),
  // Gated (Daybreak Red). https://developers.openai.com/api/docs/models/gpt-6-cyber
  "gpt-6-cyber": withCache(20, 100, 2, 25),
  "gpt-6-sol": withCache(2, 10, 0.2, 2.5),
  "gpt-6-luna": withCache(0.1, 0.5, 0.01, 0.125),
  "gpt-5.6": withCache(5, 30, 0.5, 6.25),
  "gpt-5.6-sol": withCache(5, 30, 0.5, 6.25),
  "gpt-5.6-terra": withCache(2, 12, 0.2, 2.5),
  "gpt-5.6-luna": withCache(0.2, 1.2, 0.02, 0.25),
  "gpt-5.5": withCache(5, 30, 0.5, 6.25),
  "gpt-5.5-pro": withCache(30, 180, 3, 37.5),
  "gpt-5.4": withCache(2.5, 15, 0.25, 3.125),
  "gpt-5.4-mini": withCache(0.75, 4.5, 0.075, 0.9375),
  "gpt-5.4-nano": withCache(0.2, 1.25, 0.02, 0.25),
  "gpt-5.4-pro": withCache(30, 180, 3, 37.5),
  "gpt-4o": withCache(2.5, 10, 1.25, 3.125),
  "gpt-4o-mini": withCache(0.15, 0.6, 0.075, 0.1875),
  "claude-fable-5-2": withCache(8, 40, 0.2, 10),
  "claude-mythos-5-2": withCache(8, 40, 0.2, 10),
  "claude-fable-5-1": withCache(10, 50, 0.25, 12.5),
  "claude-opus-5-6": withCache(4, 20, 0.2, 5),
  "claude-opus-5-5": withCache(4, 20, 0.2, 5),
  "claude-opus-5": withCache(5, 25, 0.5, 6.25),
  "claude-opus-4": withCache(5, 25, 0.5, 6.25),
  "claude-opus-4-5": withCache(5, 25, 0.5, 6.25),
  "claude-opus-4-6": withCache(5, 25, 0.5, 6.25),
  "claude-opus-4-7": withCache(5, 25, 0.5, 6.25),
  "claude-opus-4-8": withCache(5, 25, 0.5, 6.25),
  "claude-sonnet-5-6": withCache(2, 10, 0.1, 2.5),
  "claude-sonnet-5-5": withCache(2, 10, 0.1, 2.5),
  "claude-sonnet-4": withCache(3, 15, 0.3, 3.75),
  "claude-sonnet-4-5": withCache(3, 15, 0.3, 3.75),
  "claude-sonnet-4-6": withCache(3, 15, 0.3, 3.75),
  "claude-sonnet-5": withCache(2, 10, 0.2, 2.5),
  "claude-haiku-5-5": withCache(0.1, 0.5, 0.01, 0.125),
  "claude-haiku-5": withCache(0.1, 0.5, 0.01, 0.125),
  "claude-haiku-4-5": withCache(1, 5, 0.1, 1.25),
  "claude-haiku-4-5-20251001": withCache(1, 5, 0.1, 1.25),
  "gemini-helium": withCache(1.5, 7.5, 0.075, 1.875),
  "gemini-4-neon": withCache(3, 15, 0.15, 3.75),
  "gemini-4-hydrogen": withCache(1.5, 7.5, 0.075, 1.875),
  "gemini-4-carbon": withCache(4, 20, 0.2, 5),
  "gemini-4-argon": withCache(4, 20, 0.2, 5),
  "gemini-4": withCache(2, 10, 0.1, 2.5),
  // Meta Model API — hosted Muse. No published cache-write rate, so writes
  // are estimated at the full input rate. Contributor ids first (prefix lookup).
  "muse-wonder-1.0": withCache(4, 20, 0.2, 4),
  "muse-spark-1.3-contributor": withCache(0.1, 0.2, 0.002, 0.1),
  "muse-spark-1.2-contributor": withCache(0.1, 0.2, 0.002, 0.1),
  "muse-spark-1.3": withCache(1.25, 4.25, 0.15, 1.25),
  "muse-spark-1.2": withCache(1.25, 4.25, 0.15, 1.25),
  "muse-spark-1.1": withCache(1.25, 4.25, 0.15, 1.25),
  "muse-ember-1.0": withCache(0.1, 0.5, 0.004, 0.1),
  "gemini-3.8-flash": withCache(1.5, 7.5),
  "gemini-3.7-flash": withCache(1.5, 7.5),
  "gemini-3.6-flash": withCache(1.5, 7.5),
  "gemini-3.5-flash": withCache(1.5, 9),
  "gemini-3.5-flash-lite": withCache(0.3, 2.5),
  "gemini-3.1-pro-preview": withCache(2, 12),
  "gemini-3.1-flash-lite": withCache(0.25, 1.5),
  "gemini-3-flash-preview": withCache(0.5, 3),
  "gemini-2.5-pro": withCache(1.25, 10),
  "gemini-2.5-flash": withCache(0.3, 2.5),
  // xAI Grok — short-context (<200K) from https://docs.x.ai/developers/pricing
  "grok-4.6": withCache(2, 6, 0.5, 2),
  "grok-4.5": withCache(2, 6, 0.3, 2.5),
  "grok-4.3": withCache(1.25, 2.5, 0.2, 1.5625),
  "grok-4.20-0309-reasoning": withCache(1.25, 2.5, 0.2, 1.5625),
  "grok-4.20-0309-non-reasoning": withCache(1.25, 2.5, 0.2, 1.5625),
  "grok-4.20-multi-agent-0309": withCache(1.25, 2.5, 0.2, 1.5625),
  "grok-4.20": withCache(1.25, 2.5, 0.2, 1.5625),
  "grok-build-0.1": withCache(1, 2, 0.2, 1.25),
  "grok-build": withCache(1, 2, 0.2, 1.25),
};

/** Bedrock / Mantle US Standard on-demand (aws.amazon.com/bedrock/pricing/). */
const BEDROCK_PRICES: Record<string, Rates> = {
  "grok-4.6": withCache(2.2, 6.6, 0.55, 2.2),
  // Cache tiers unverified for these AWS cards; estimate at full input rate.
  "minimax-m2.5": withCache(0.3, 1.2, 0.3, 0.3),
  "devstral-2-123b": withCache(0.4, 2, 0.4, 0.4),
  "qwen3-coder-next": withCache(0.5, 1.2, 0.5, 0.5),
  "nemotron-super-3-120b": withCache(0.15, 0.65, 0.15, 0.15),
  "mistral-large-3-675b-instruct": withCache(0.5, 1.5, 0.5, 0.5),
  "claude-opus-4": withCache(5, 25, 0.5, 6.25),
  "claude-opus-4-5": withCache(5, 25, 0.5, 6.25),
  "claude-opus-4-6": withCache(5, 25, 0.5, 6.25),
  "claude-opus-4-7": withCache(5, 25, 0.5, 6.25),
  "claude-opus-4-8": withCache(5, 25, 0.5, 6.25),
  "claude-sonnet-4": withCache(3, 15, 0.3, 3.75),
  "claude-sonnet-4-5": withCache(3, 15, 0.3, 3.75),
  "claude-sonnet-4-6": withCache(3, 15, 0.3, 3.75),
  "claude-haiku-4-5": withCache(1, 5, 0.1, 1.25),
  // AWS Astra model card: in-region / US geo; Mantle only in us-west-2.
  "gpt-6-astra": withCache(11, 55, 1.1, 13.75),
  "gpt-5.6": withCache(5.5, 33, 0.55, 6.875),
  "gpt-5.6-sol": withCache(5.5, 33, 0.55, 6.875),
  "gpt-5.6-terra": withCache(2.2, 13.2, 0.22, 2.75),
  "gpt-5.6-luna": withCache(0.22, 1.32, 0.022, 0.275),
  "gpt-5.5": withCache(5.5, 33, 0.55, 6.875),
  "gpt-5.4": withCache(2.75, 16.5, 0.275, 3.4375),
  "gpt-oss-20b": withCache(0.07, 0.3),
  "gpt-oss-120b": withCache(0.15, 0.6),
  "gpt-oss-safeguard-20b": withCache(0.07, 0.2),
  "gpt-oss-safeguard-120b": withCache(0.15, 0.6),
  "grok-4.5": withCache(2, 6, 0.3, 2.5),
  "grok-4.3": withCache(1.25, 2.5, 0.2, 1.5625),
  "grok-4.20-0309-reasoning": withCache(1.25, 2.5, 0.2, 1.5625),
  "grok-4.20-0309-non-reasoning": withCache(1.25, 2.5, 0.2, 1.5625),
  "grok-4.20-multi-agent-0309": withCache(1.25, 2.5, 0.2, 1.5625),
  "grok-4.20": withCache(1.25, 2.5, 0.2, 1.5625),
  "grok-build-0.1": withCache(1, 2, 0.2, 1.25),
  "grok-build": withCache(1, 2, 0.2, 1.25),
  "deepseek.v3.2": withCache(0.62, 1.85),
  "deepseek.v3.1": withCache(0.6, 1.73),
  "kimi-k2.5": withCache(0.6, 3),
  "kimi-k2-thinking": withCache(0.6, 2.5),
  "glm-5": withCache(1, 3.2),
  "glm-4.7": withCache(0.6, 2.2),
  "glm-4.7-flash": withCache(0.07, 0.4),
  "glm-4.6": withCache(0.6, 2.2),
};

const GEO_PREFIXES = ["global.", "us.", "eu.", "apac.", "au.", "jp.", "ap.", "af.", "me.", "ca.", "sa."] as const;
const PROVIDER_DOT_PREFIXES = [
  "anthropic.",
  "openai.",
  "amazon.",
  "meta.",
  "minimax.",
  "qwen.",
  "nvidia.",
  "mistral.",
  "cohere.",
  "ai21.",
  "xai.",
  "moonshot.",
  "moonshotai.",
  "zai.",
] as const;
const MANTLE_KEEP_DOT_PREFIXES = ["deepseek."] as const;

export type ModelPrice = {
  input_per_mtok?: number;
  output_per_mtok?: number;
  cached_input_per_mtok?: number;
  cache_write_per_mtok?: number;
};

function looksBedrock(modelId: string): boolean {
  const m = modelId.trim().toLowerCase();
  if (!m) return false;
  if (m.startsWith("bedrock/") || m.startsWith("bedrock.")) return true;
  if (GEO_PREFIXES.some((p) => m.startsWith(p))) return true;
  if (PROVIDER_DOT_PREFIXES.some((p) => m.startsWith(p))) return true;
  if (MANTLE_KEEP_DOT_PREFIXES.some((p) => m.startsWith(p))) return true;
  return false;
}

export function normalizeModelId(modelId: string): string {
  let key = modelId.trim().toLowerCase();
  if (!key) return key;
  if (key.startsWith("bedrock/")) key = key.slice("bedrock/".length);
  for (const p of GEO_PREFIXES) {
    if (key.startsWith(p)) {
      key = key.slice(p.length);
      break;
    }
  }
  if (MANTLE_KEEP_DOT_PREFIXES.some((p) => key.startsWith(p))) {
    if (key.includes(":")) key = key.split(":", 1)[0]!;
    return key;
  }
  for (const p of PROVIDER_DOT_PREFIXES) {
    if (key.startsWith(p)) {
      key = key.slice(p.length);
      break;
    }
  }
  if (key.includes(":")) key = key.split(":", 1)[0]!;
  if (/^claude-(fable|mythos|opus|sonnet|haiku)-/.test(key) && key.includes(".")) {
    key = key.replace(/\./g, "-");
  }
  return key;
}

function lookupTable(table: Record<string, Rates>, key: string): Rates | null {
  // Try only complete suffix boundaries, longest first. Ignore inherited keys.
  if (Object.prototype.hasOwnProperty.call(table, key)) return table[key];
  for (let i = key.length - 1; i > 0; i--) {
    if (key[i] !== "-" && key[i] !== "_") continue;
    const prefix = key.slice(0, i);
    if (Object.prototype.hasOwnProperty.call(table, prefix)) return table[prefix];
  }
  return null;
}

function lookup(
  modelId: string,
  fromModel?: ModelPrice,
  provider?: string,
): Rates | null {
  if (
    fromModel &&
    typeof fromModel.input_per_mtok === "number" &&
    typeof fromModel.output_per_mtok === "number"
  ) {
    const inp = fromModel.input_per_mtok;
    return {
      input: inp,
      output: fromModel.output_per_mtok,
      cachedInput:
        typeof fromModel.cached_input_per_mtok === "number"
          ? fromModel.cached_input_per_mtok
          : inp * 0.1,
      cacheWrite:
        typeof fromModel.cache_write_per_mtok === "number"
          ? fromModel.cache_write_per_mtok
          : inp * 1.25,
    };
  }
  const raw = modelId.trim();
  const key = normalizeModelId(raw);
  if (!key || key === "default") return null;
  const prov = (provider || "").trim().toLowerCase();
  const forceBedrock = ["bedrock", "mantle", "amazon", "aws"].includes(prov);
  if ((key.startsWith("gpt-6-astra") || key.startsWith("grok-4.6")) && raw.toLowerCase().replace(/^bedrock\//, "").startsWith("global.")) {
    return lookupTable(PRICES, key);
  }
  if ((forceBedrock || looksBedrock(raw)) && /^(gpt-6\.3-astra|gpt-6\.2-(astra|sol)|gpt-6\.1-(sol|terra)|gpt-6-(sol|luna)|claude-fable-5|claude-mythos-5|claude-opus-5|claude-sonnet-5|claude-haiku-5)/.test(key)) return null;
  const primary = forceBedrock || looksBedrock(raw) ? BEDROCK_PRICES : PRICES;
  const hit = lookupTable(primary, key);
  if (hit) return hit;
  const other = primary === BEDROCK_PRICES ? PRICES : BEDROCK_PRICES;
  return lookupTable(other, key);
}

/** GPT-5.6: >272K → 2× input-side, 1.5× output. xAI Grok: ≥200K → 2× all rates. Claude Haiku 5.5: >100K → 5× all rates. */
const LONG_CONTEXT_THRESHOLD_GPT56 = 272_000;
const LONG_CONTEXT_THRESHOLD_GROK = 200_000;
const LONG_CONTEXT_THRESHOLD_HAIKU5 = 100_000;
const LONG_CONTEXT_INPUT_MULT = 2;
const LONG_CONTEXT_OUTPUT_MULT_GPT56 = 1.5;
const LONG_CONTEXT_OUTPUT_MULT_GROK = 2;
const LONG_CONTEXT_MULT_HAIKU5 = 5;
/** Muse Ember: over 200K input tokens the whole request is billed at 3×. */
const LONG_CONTEXT_THRESHOLD_MUSE_EMBER = 200_000;
const LONG_CONTEXT_MULT_MUSE_EMBER = 3;

function isGpt56Family(modelId: string): boolean {
  const key = normalizeModelId(modelId);
  return key.startsWith("gpt-5.6") || key.startsWith("gpt-6.3-astra") || key.startsWith("gpt-6.2-astra") || key.startsWith("gpt-6.2-sol") || key.startsWith("gpt-6.1-sol") || key.startsWith("gpt-6.1-terra") || /^gpt-6-(astra|sol|luna|cyber)/.test(key) || key.startsWith("gpt-5.5")
    || (key.startsWith("gpt-5.4") && !/^gpt-5\.4-(mini|nano)/.test(key));
}

function isGrokFamily(modelId: string): boolean {
  return normalizeModelId(modelId).startsWith("grok");
}

function isHaiku5Family(modelId: string): boolean {
  return normalizeModelId(modelId).startsWith("claude-haiku-5");
}

function longContextMultipliers(
  modelId: string,
  promptTokens: number,
): { input: number; output: number } | null {
  const prompt = Math.max(0, promptTokens || 0);
  if (isGpt56Family(modelId) && prompt > LONG_CONTEXT_THRESHOLD_GPT56) {
    return { input: LONG_CONTEXT_INPUT_MULT, output: LONG_CONTEXT_OUTPUT_MULT_GPT56 };
  }
  if (isGrokFamily(modelId) && prompt >= LONG_CONTEXT_THRESHOLD_GROK) {
    return { input: LONG_CONTEXT_INPUT_MULT, output: LONG_CONTEXT_OUTPUT_MULT_GROK };
  }
  if (isHaiku5Family(modelId) && prompt > LONG_CONTEXT_THRESHOLD_HAIKU5) {
    return { input: LONG_CONTEXT_MULT_HAIKU5, output: LONG_CONTEXT_MULT_HAIKU5 };
  }
  if (normalizeModelId(modelId).startsWith("muse-ember") && prompt > LONG_CONTEXT_THRESHOLD_MUSE_EMBER) {
    return { input: LONG_CONTEXT_MULT_MUSE_EMBER, output: LONG_CONTEXT_MULT_MUSE_EMBER };
  }
  return null;
}

export function estimateCostUsd(
  modelId: string,
  promptTokens: number,
  completionTokens: number,
  fromModel?: ModelPrice,
  provider?: string,
  cachedInputTokens: number = 0,
  cacheCreationTokens: number = 0,
  fastMode: boolean = false,
): number | null {
  const rates = lookup(modelId, fromModel, provider);
  if (!rates) {
    return null;
  }
  const prompt = Math.max(0, promptTokens || 0);
  const completion = Math.max(0, completionTokens || 0);
  const cached = Math.min(Math.max(0, cachedInputTokens || 0), prompt);
  const uncached = prompt - cached;
  const creation = Math.max(0, cacheCreationTokens || 0);
  let inp = rates.input;
  let out = rates.output;
  let cachedRate = rates.cachedInput;
  let writeRate = rates.cacheWrite;
  const mults = longContextMultipliers(modelId, prompt);
  if (mults) {
    inp *= mults.input;
    cachedRate *= mults.input;
    writeRate *= mults.input;
    out *= mults.output;
  }
  const writePremium = Math.max(0, writeRate - inp);
  const total = (
    (uncached / 1_000_000) * inp +
    (cached / 1_000_000) * cachedRate +
    (creation / 1_000_000) * writePremium +
    (completion / 1_000_000) * out
  );
  return total * (fastMode ? 2 : 1);
}

/** Format like $0.12 / $1.20 / <$0.01 */
export function formatUsd(amount: number): string {
  if (amount < 0.01 && amount > 0) {
    return "<$0.01";
  }
  if (amount < 1) {
    return `$${amount.toFixed(2)}`;
  }
  if (amount < 100) {
    return `$${amount.toFixed(2)}`;
  }
  return `$${amount.toFixed(0)}`;
}
