/** Provider / Bedrock catalog helpers for Settings + model pickers. */

export type Provider = {
  id: string;
  name: string;
  available?: boolean;
  models?: Array<{
    id: string;
    label: string;
    available?: boolean;
    input_per_mtok?: number;
    output_per_mtok?: number;
  }>;
  base_url?: string;
};

export const MAX_LOCAL_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_LOCAL_ATTACHMENTS_PER_PICK = 12;
export const LOCAL_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
export const LOCAL_DOCUMENT_TYPES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/markdown",
  "text/x-markdown",
  "text/plain",
  "text/csv",
  "text/tab-separated-values",
  "text/html",
  "text/xml",
  "text/yaml",
  "text/x-yaml",
  "text/x-python",
  "text/x-sh",
  "text/x-sql",
  "text/x-tex",
  "text/x-rst",
  "text/javascript",
  "text/css",
  "application/json",
  "application/jsonl",
  "application/x-ndjson",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/javascript",
  "application/typescript",
]);

export const GEMMA_DEFAULT_MODEL = "gemma4-agentic-v2";
export const GEMMA_DEFAULT_BASE_URL = "http://127.0.0.1:18080/v1";

export const META_DEFAULT_MODEL = "Muse-Glimmer-30B";
export const META_DEFAULT_BASE_URL = "";

export const PREFERRED_OPENAI_MODEL = "gpt-6.1-terra";
export const PREFERRED_GEMINI_MODEL = "gemini-3.7-flash";
export const PREFERRED_ANTHROPIC_MODEL = "claude-sonnet-4-5";
export const PREFERRED_XAI_MODEL = "grok-4.5";
export const PREFERRED_EFFORT = "medium";

/** Shown when the sidecar has not returned a catalog yet (e.g. remote Python missing deps). */
export const FALLBACK_PROVIDERS: Provider[] = [
  {
    id: "openai",
    name: "OpenAI",
    models: [
      { id: PREFERRED_OPENAI_MODEL, label: "GPT-6.1 Terra" },
      { id: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
      { id: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
      { id: "gpt-6.2-astra-healthcare", label: "GPT-6.2 Astra Healthcare" },
      { id: "gpt-6.2-sol-healthcare", label: "GPT-6.2 Sol Healthcare" },
      { id: "gpt-6-astra", label: "GPT-6 Astra" },
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { id: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
      { id: "gpt-6-sol", label: "GPT-6 Sol" },
      { id: "gpt-6-luna", label: "GPT-6 Luna" },
      { id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
      { id: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
      { id: "gpt-4o", label: "GPT-4o" },
    ],
  },
  {
    id: "anthropic",
    name: "Anthropic",
    models: [
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
      { id: "claude-fable-5-2", label: "Claude Fable 5.2" },
      { id: "claude-fable-5-1", label: "Claude Fable 5.1" },
      { id: "claude-opus-5-6", label: "Claude Opus 5.6" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
      { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6" },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
      { id: "claude-opus-5", label: "Claude Opus 5" },
      { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
      { id: "claude-opus-4-8", label: "Claude Opus 4.8" },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
    ],
  },
  {
    id: "gemini",
    name: "Google Gemini",
    models: [
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
      { id: "gemini-helium", label: "Gemini Helium" },
      { id: "gemini-4-neon", label: "Gemini Neon" },
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
      { id: "gemini-4-argon", label: "Gemini 4 Argon (legacy)" },
      { id: "gemini-3.7-flash", label: "Gemini 3.7 Flash" },
      { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash" },
      { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash" },
      { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite" },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
    ],
  },
  {
    id: "xai",
    name: "xAI (Grok)",
    models: [
      { id: "grok-4.5", label: "Grok 4.5" },
      { id: "grok-4.6", label: "Grok 4.6" },
      { id: "grok-4.3", label: "Grok 4.3" },
      { id: "grok-4.20-0309-reasoning", label: "Grok 4.20 Reasoning" },
      { id: "grok-4.20-0309-non-reasoning", label: "Grok 4.20 Non-reasoning" },
      { id: "grok-4.20-multi-agent-0309", label: "Grok 4.20 Multi-agent" },
      { id: "grok-build-0.1", label: "Grok Build 0.1" },
    ],
  },
  {
    id: "ollama",
    name: "Ollama (local)",
    models: [{ id: "llama3.1", label: "Llama 3.1" }],
  },
  { id: "meta", name: "Meta (Glimmer)", base_url: META_DEFAULT_BASE_URL,
    models: [{ id: META_DEFAULT_MODEL, label: META_DEFAULT_MODEL }] },
  {
    id: "bedrock",
    name: "AWS Bedrock",
    models: [
      {
        id: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        label: "Claude Sonnet 4.5 (US)",
      },
      {
        id: "us.anthropic.claude-opus-4-6-v1",
        label: "Claude Opus 4.6 (US)",
      },
      {
        id: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
        label: "Claude Haiku 4.5 (US)",
      },
      { id: "us.anthropic.claude-opus-5-5", label: "Claude Opus 5.5 (US)" },
      { id: "us.anthropic.claude-sonnet-5-5", label: "Claude Sonnet 5.5 (US)" },
      { id: "us.anthropic.claude-haiku-5-5", label: "Claude Haiku 5.5 (US)" },
      { id: "global.anthropic.claude-haiku-5-5", label: "Claude Haiku 5.5 (Global)" },
      { id: "us.anthropic.claude-opus-5", label: "Claude Opus 5 (US)" },
      { id: "us.anthropic.claude-sonnet-5", label: "Claude Sonnet 5 (US)" },
      { id: "us.anthropic.claude-fable-5-2", label: "Claude Fable 5.2 · requires AWS review opt-in (US)" },
      { id: "global.anthropic.claude-fable-5-2", label: "Claude Fable 5.2 · requires AWS review opt-in (Global)" },
      { id: "us.anthropic.claude-fable-5-1", label: "Claude Fable 5.1 · requires AWS review opt-in (US)" },
      { id: "us.amazon.nova-2-lite-v1:0", label: "Amazon Nova 2 Lite (US)" },
      { id: "us.meta.llama4-maverick-17b-instruct-v1:0", label: "Llama 4 Maverick (US)" },
      { id: "amazon.nova-pro-v1:0", label: "Amazon Nova Pro" },
      { id: "amazon.nova-lite-v1:0", label: "Amazon Nova Lite" },
      { id: "amazon.nova-micro-v1:0", label: "Amazon Nova Micro" },
      { id: "meta.llama3-3-70b-instruct-v1:0", label: "Llama 3.3 70B" },
      { id: "openai.gpt-oss-120b-1:0", label: "GPT-OSS 120B" },
    ],
  },
  { id: "profile:gemma-agentic", name: "Gemma Agentic Q4 (coordinator)", base_url: GEMMA_DEFAULT_BASE_URL, models: [{id: GEMMA_DEFAULT_MODEL, label: GEMMA_DEFAULT_MODEL}] },
];

/** Default Mantle model — chat-completions safe (frontier GPT/Claude use other paths). */
export const MANTLE_DEFAULT_MODEL = "openai.gpt-oss-20b";

/** Client fallback when sidecar catalog is empty but Settings say Mantle. */
export const MANTLE_FALLBACK_MODELS: Array<{ id: string; label: string }> = [
  { id: "openai.gpt-oss-20b", label: "GPT-OSS 20B (Mantle · chat)" },
  { id: "minimax.minimax-m2.5", label: "MiniMax M2.5 (Mantle · chat)" },
  { id: "mistral.devstral-2-123b", label: "Devstral 2 123B (Mantle · chat)" },
  { id: "qwen.qwen3-coder-next", label: "Qwen3 Coder Next (Mantle · chat)" },
  { id: "nvidia.nemotron-super-3-120b", label: "Nemotron Super 3 120B (Mantle · chat)" },
  { id: "mistral.mistral-large-3-675b-instruct", label: "Mistral Large 3 (Mantle · chat)" },
  { id: "deepseek.v3.2", label: "DeepSeek V3.2 (Mantle · chat)" },
  { id: "anthropic.claude-fable-5-2", label: "Claude Fable 5.2 (Mantle · messages · requires AWS review opt-in)" },
  { id: "anthropic.claude-opus-5-5", label: "Claude Opus 5.5 (Mantle · messages)" },
  { id: "anthropic.claude-sonnet-5-5", label: "Claude Sonnet 5.5 (Mantle · messages)" },
  { id: "anthropic.claude-haiku-5-5", label: "Claude Haiku 5.5 (Mantle · messages)" },
  { id: "anthropic.claude-haiku-4-5", label: "Claude Haiku 4.5 (Mantle · messages)" },
  { id: "anthropic.claude-opus-5", label: "Claude Opus 5 (Mantle · messages · us-east-1 / EU / Melbourne)" },
  { id: "anthropic.claude-sonnet-5", label: "Claude Sonnet 5 (Mantle · messages · us-east-1 / EU / Melbourne)" },
  { id: "anthropic.claude-opus-4-8", label: "Claude Opus 4.8 (Mantle · messages)" },
  { id: "anthropic.claude-fable-5", label: "Claude Fable 5 (Mantle · requires AWS review opt-in)" },
  { id: "openai.gpt-6-astra", label: "GPT-6 Astra (Mantle · responses · us-west-2 only)" },
  { id: "openai.gpt-5.6-sol", label: "GPT-5.6 Sol (Mantle · responses · us-east-1/2)" },
  { id: "openai.gpt-5.6-luna", label: "GPT-5.6 Luna (Mantle · responses)" },
  { id: "openai.gpt-5.6-terra", label: "GPT-5.6 Terra (Mantle · responses)" },
  { id: "openai.gpt-5.5", label: "GPT-5.5 (Mantle · responses)" },
  { id: "xai.grok-4.6", label: "Grok 4.6 (Mantle · responses · us-west-2 only)" },
  { id: "xai.grok-4.3", label: "xAI Grok 4.3 (Mantle · openai/v1)" },
  { id: "zai.glm-5", label: "Z.ai GLM-5 (Mantle · chat)" },
];

export function isMantleSettings(settings: Record<string, unknown>): boolean {
  const mode = String(settings.bedrock_mode || "").toLowerCase();
  const base = String(settings.base_url || "");
  return mode === "mantle" || /bedrock-mantle\./i.test(base);
}

export function isMantleAnthropicModel(id: string): boolean {
  let m = String(id || "")
    .trim()
    .toLowerCase();
  if (m.startsWith("bedrock/")) m = m.slice("bedrock/".length);
  // AWS APAC geo prefix is ``apac.`` (not ``ap.``); newer cards also add ``au.`` / ``jp.``.
  for (const p of ["us.", "eu.", "apac.", "au.", "jp.", "global."] as const) {
    if (m.startsWith(p)) {
      m = m.slice(p.length);
      break;
    }
  }
  return m.startsWith("anthropic.") || m.startsWith("claude");
}

export function isMantleOpenAIResponsesModel(id: string): boolean {
  let m = String(id || "")
    .trim()
    .toLowerCase();
  if (m.startsWith("openai.")) m = m.slice("openai.".length);
  if (!m || m.includes("gpt-oss")) return false;
  return /gpt-5\.[3456]|gpt-6-astra|gpt-6\.2/.test(m);
}

/** xAI Grok on Mantle — must use ``…/openai/v1``, not plain ``…/v1``. */
export function isMantleXaiModel(id: string): boolean {
  let m = String(id || "")
    .trim()
    .toLowerCase();
  if (m.startsWith("bedrock/")) m = m.slice("bedrock/".length);
  for (const p of ["us.", "eu.", "apac.", "au.", "jp.", "global."] as const) {
    if (m.startsWith(p)) {
      m = m.slice(p.length);
      break;
    }
  }
  return m.startsWith("xai.") || m.startsWith("grok-");
}

/** Wire API to save with a Mantle model (Claude Messages ignores wire_api). */
export function mantleWireApiForModel(id: string): string {
  if (isMantleAnthropicModel(id)) return "auto";
  if (isMantleOpenAIResponsesModel(id) || isMantleXaiModel(id)) return "responses";
  return "chat_completions";
}

export function providerIsAvailable(provider: Provider): boolean {
  return provider.available !== false;
}

/** UI-only provider ids for Bedrock access modes (saved provider stays `bedrock`). */
export const BEDROCK_SELECT_IAM = "bedrock-iam";
export const BEDROCK_SELECT_MANTLE = "bedrock-mantle";
export const BEDROCK_SELECT_BAG = "bedrock-bag";

export function bedrockModeFromSettings(settings: Record<string, unknown>): "iam" | "mantle" | "bag" {
  const mode = String(settings.bedrock_mode || "iam").toLowerCase();
  if (mode === "mantle" || isMantleSettings(settings)) return "mantle";
  if (mode === "bag") return "bag";
  return "iam";
}

export function providerSelectValue(settings: Record<string, unknown>): string {
  const p = String(settings.provider || "auto");
  if (p !== "bedrock") return p;
  const mode = bedrockModeFromSettings(settings);
  if (mode === "mantle") return BEDROCK_SELECT_MANTLE;
  if (mode === "bag") return BEDROCK_SELECT_BAG;
  return BEDROCK_SELECT_IAM;
}

export function isNativeBedrockModelId(id: string): boolean {
  const m = String(id || "").trim();
  if (!m) return false;
  if (/^(us|eu|apac|au|jp|global)\./i.test(m)) return true;
  if (/^(amazon|meta)\./i.test(m)) return true;
  // Bedrock-hosted OSS (inference profile style)
  if (/gpt-oss/i.test(m) && (m.includes(":") || m.startsWith("openai.gpt-oss"))) {
    return true;
  }
  return false;
}

export function isMantleCatalogModelId(id: string): boolean {
  const m = String(id || "").trim().toLowerCase();
  if (!m || m.includes(":") || /^(us|eu|apac|au|jp|global)\./.test(m)) return false;
  return (
    m.startsWith("openai.") ||
    m.startsWith("anthropic.") ||
    m.startsWith("deepseek.") ||
    m.startsWith("xai.") ||
    m.startsWith("zai.") ||
    m.startsWith("minimax.") ||
    m.startsWith("mistral.") ||
    m.startsWith("qwen.") ||
    m.startsWith("nvidia.") ||
    m.startsWith("moonshotai.")
  );
}

/** Local Ollama-style ids (not Bedrock ``meta.llama…`` / Mantle ``openai.…``). */
export function modelLooksLikeOllamaLocalId(id: string): boolean {
  const m = String(id || "").trim().toLowerCase();
  if (!m) return false;
  // Vendor-prefixed / geo-prefixed ids belong to Bedrock / Mantle, not Ollama.
  // Version dots like ``llama3.1`` are still local.
  if (
    /^(openai|anthropic|amazon|meta|deepseek|xai|zai|minimax|mistral|qwen|nvidia|moonshotai)\./.test(m) ||
    /^(us|eu|apac|au|jp|global)\./.test(m)
  ) {
    return false;
  }
  return /^(llama|llava|qwen|mistral|mixtral|phi|deepseek|codellama|gemma|nomic|tinyllama)/.test(
    m,
  );
}

/** Models that were often auto-picked before host keys hydrated (race → Grok/Ollama). */
export function isWeakAutoDefaultModel(model: string): boolean {
  const m = String(model || "").trim().toLowerCase();
  if (!m) return true;
  if (m.startsWith("grok")) return true;
  return modelLooksLikeOllamaLocalId(m);
}

export function defaultModelForProvider(provider: string): string {
  switch (String(provider || "").trim().toLowerCase()) {
    case "profile:gemma-agentic":
      return GEMMA_DEFAULT_MODEL;
    case "meta":
      return META_DEFAULT_MODEL;
    case "openai":
      return PREFERRED_OPENAI_MODEL;
    case "gemini":
      return PREFERRED_GEMINI_MODEL;
    case "anthropic":
      return PREFERRED_ANTHROPIC_MODEL;
    case "xai":
      return PREFERRED_XAI_MODEL;
    case "ollama":
      return "llama3.1";
    case "bedrock":
      return "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
    default:
      return PREFERRED_OPENAI_MODEL;
  }
}

/**
 * True when ``model`` is plausible for ``provider``. Used when switching
 * vendors so a leftover ``llama3.1`` is not sent to api.openai.com.
 */
export function modelFitsProvider(model: string, provider: string): boolean {
  const m = String(model || "").trim();
  if (!m) return false;
  const p = String(provider || "").trim().toLowerCase();
  const ml = m.toLowerCase();
  switch (p) {
    case "profile:gemma-agentic":
      return ml.startsWith("gemma");
    case "meta":
      return !/^(gpt-|claude|gemini|grok)/.test(ml) && !isNativeBedrockModelId(m);
    case "openai":
      if (ml.startsWith("muse-glimmer")) return false;
      if (isMantleCatalogModelId(m) || isNativeBedrockModelId(m)) return false;
      if (modelLooksLikeOllamaLocalId(m)) return false;
      if (ml.startsWith("claude") || ml.includes("gemini") || ml.startsWith("grok")) {
        return false;
      }
      return true;
    case "anthropic":
      return ml.includes("claude") || ml.startsWith("anthropic.");
    case "gemini":
      return ml.includes("gemini");
    case "xai":
      return ml.startsWith("grok");
    case "ollama":
      return modelLooksLikeOllamaLocalId(m);
    case "bedrock":
      return isNativeBedrockModelId(m) || isMantleCatalogModelId(m);
    default:
      return true;
  }
}

/** Per-access-mode Bedrock credential flags (do not OR them into one boolean). */
export type BedrockCredFlags = {
  /** Native AWS credential chain (IAM / profile / env). */
  iam: boolean;
  /** Mantle / OneHUB API key (BEDROCK_API_KEY or MANTLE_API_KEY). */
  mantle: boolean;
  /** Bedrock Access Gateway API key. */
  bag: boolean;
};

/** Split sidecar `bedrock` into IAM / Mantle / Gateway rows in the Provider menu. */
export function expandBedrockProviderChoices(
  providers: Provider[],
  creds: boolean | BedrockCredFlags,
): Provider[] {
  const flags: BedrockCredFlags =
    typeof creds === "boolean"
      ? { iam: creds, mantle: creds, bag: creds }
      : creds;
  const fallbackIam =
    FALLBACK_PROVIDERS.find((p) => p.id === "bedrock")?.models || [];
  const out: Provider[] = [];
  for (const p of providers) {
    if (p.id !== "bedrock") {
      out.push(p);
      continue;
    }
    const catalog = p.models || [];
    const iamModels = catalog.filter((m) => isNativeBedrockModelId(m.id));
    // Native GPT-OSS IDs also look like Mantle IDs. They must not suppress
    // the Mantle fallback catalog when discovery is for the IAM endpoint.
    const mantleEndpoint = (p.base_url || "").includes("bedrock-mantle.");
    const mantleModels = catalog.filter((m) => isMantleCatalogModelId(m.id)
      && (mantleEndpoint || !isNativeBedrockModelId(m.id)));
    const mark = (
      models: Array<{
        id: string;
        label?: string;
        available?: boolean;
        input_per_mtok?: number;
        output_per_mtok?: number;
      }>,
      modeAvail: boolean,
    ) =>
      models.map((m) => ({
        ...m,
        label: m.label || m.id,
        available: modeAvail && ("available" in m ? m.available !== false : true),
      }));
    out.push({
      id: BEDROCK_SELECT_IAM,
      name: "AWS Bedrock (IAM)",
      available: flags.iam,
      models: mark(iamModels.length ? iamModels : fallbackIam, flags.iam),
    });
    out.push({
      id: BEDROCK_SELECT_MANTLE,
      name: "AWS Bedrock Mantle",
      available: flags.mantle,
      models: mark(
        mantleModels.length ? mantleModels : MANTLE_FALLBACK_MODELS,
        flags.mantle,
      ),
    });
    out.push({
      id: BEDROCK_SELECT_BAG,
      name: "AWS Bedrock Gateway",
      available: flags.bag,
      models: mark(iamModels.length ? iamModels : fallbackIam, flags.bag),
    });
  }
  return out;
}

export function modelsForKeys(
  providers: Provider[],
  selectedProvider: string,
  autoBedrockSelectId?: string,
) {
  const visibleProviders = providers.filter(providerIsAvailable);
  const selected =
    selectedProvider === "auto"
      ? visibleProviders.filter(
          (p) =>
            (!p.id.startsWith("bedrock-") ||
              p.id === (autoBedrockSelectId || BEDROCK_SELECT_IAM)) &&
            p.id !== "meta" &&
            p.id !== "profile:gemma-agentic",
        )
      : visibleProviders.filter((p) => p.id === selectedProvider);
  const seen = new Set<string>();
  return selected.flatMap((p) =>
    (p.models || []).filter((m) => {
      if (!m?.id || seen.has(m.id)) return false;
      seen.add(m.id);
      return m.available !== false;
    }),
  );
}

export function pickPreferredModel(providers: Provider[]) {
  // Prefer a provider that actually has a key. OpenAI / Terra wins when present.
  const openai = providers.find((p) => p.id === "openai" && providerIsAvailable(p));
  if (openai) {
    return {
      model: PREFERRED_OPENAI_MODEL,
      effort: PREFERRED_EFFORT,
      provider: "openai" as const,
    };
  }
  const anthropic = providers.find(
    (p) => p.id === "anthropic" && providerIsAvailable(p),
  );
  if (anthropic) {
    return {
      model: PREFERRED_ANTHROPIC_MODEL,
      provider: "anthropic" as const,
    };
  }
  const gemini = providers.find((p) => p.id === "gemini" && providerIsAvailable(p));
  if (gemini) {
    return { model: PREFERRED_GEMINI_MODEL, provider: "gemini" as const };
  }
  const xai = providers.find((p) => p.id === "xai" && providerIsAvailable(p));
  if (xai) {
    return { model: PREFERRED_XAI_MODEL, provider: "xai" as const };
  }
  return { model: modelsForKeys(providers, "auto")[0]?.id || "" };
}

export function applyKeyFlagsToFallback(
  providers: Provider[],
  keys: Record<string, boolean>,
): Provider[] {
  return providers.map((provider) => {
    // Providers without a key slot (Ollama, etc.) keep their default availability.
    if (!(provider.id in keys)) {
      return provider;
    }
    const avail = keys[provider.id] === true;
    return {
      ...provider,
      available: avail,
      models: (provider.models || []).map((model) => ({
        ...model,
        available: avail,
      })),
    };
  });
}

/**
 * Host key flags win over a stale/failed sidecar catalog probe so the
 * Provider menu does not show "(no key)" when a key is already saved.
 */
export function overlayHostKeyAvailability(
  providers: Provider[],
  flags: {
    openai: boolean;
    anthropic: boolean;
    gemini: boolean;
    xai: boolean;
    iam: boolean;
    mantle: boolean;
    bag: boolean;
  },
): Provider[] {
  const hostHas = (id: string): boolean | undefined => {
    if (id === "openai") return flags.openai;
    if (id === "anthropic") return flags.anthropic;
    if (id === "gemini") return flags.gemini;
    if (id === "xai") return flags.xai;
    if (id === BEDROCK_SELECT_IAM) return flags.iam;
    if (id === BEDROCK_SELECT_MANTLE) return flags.mantle;
    if (id === BEDROCK_SELECT_BAG) return flags.bag;
    if (id === "bedrock") return flags.iam || flags.mantle || flags.bag;
    return undefined;
  };
  return providers.map((p) => {
    const has = hostHas(p.id);
    if (has !== true) {
      return p;
    }
    return {
      ...p,
      available: true,
      models: (p.models || []).map((m) => ({
        ...m,
        // Parent was gated false → models inherited false; re-open them.
        available: true,
      })),
    };
  });
}

/** Short provider label for the chat header. */
export function providerDisplayLabel(settings: Record<string, unknown>): string {
  const p = String(settings.provider || "auto").trim().toLowerCase();
  if (p === "bedrock") {
    const mode = bedrockModeFromSettings(settings);
    if (mode === "mantle") return "Bedrock Mantle";
    if (mode === "bag") return "Bedrock Gateway";
    return "Bedrock IAM";
  }
  if (p === "meta") return "Meta (Glimmer)";
  if (p === "openai") return "OpenAI";
  if (p === "anthropic") return "Anthropic";
  if (p === "gemini") return "Gemini";
  if (p === "xai") return "xAI (Grok)";
  if (p === "ollama") return "Ollama";
  if (p.startsWith("profile:")) return p.slice("profile:".length) || "profile";
  return "auto";
}

/** When provider is ``auto``, show which catalog row owns the active model. */
export function effectiveProviderLabel(
  settings: Record<string, unknown>,
  modelId: string,
  providers: Provider[],
): string {
  const saved = providerDisplayLabel(settings);
  if (saved !== "auto") {
    return saved;
  }
  const mid = String(modelId || "").trim();
  if (!mid) {
    return "auto";
  }
  for (const p of providers) {
    if (p.available === false) continue;
    if ((p.models || []).some((m) => m.id === mid)) {
      if (p.id === BEDROCK_SELECT_IAM) return "Bedrock IAM";
      if (p.id === BEDROCK_SELECT_MANTLE) return "Bedrock Mantle";
      if (p.id === BEDROCK_SELECT_BAG) return "Bedrock Gateway";
      if (p.id === "openai") return "OpenAI";
      if (p.id === "anthropic") return "Anthropic";
      if (p.id === "gemini") return "Gemini";
      if (p.id === "xai") return "xAI (Grok)";
      if (p.id === "ollama") return "Ollama";
      return p.name || p.id;
    }
  }
  return "auto";
}

/** Infer the provider choice ID (including bedrock-iam / bedrock-mantle / bedrock-bag) that owns a model ID. */
export function inferProviderForModel(
  modelId: string,
  providers: Provider[],
  currentChoice?: string,
): string {
  const mid = String(modelId || "").trim();
  const cur = String(currentChoice || "auto").trim();
  if (!mid) {
    return cur || "auto";
  }
  if (cur && cur !== "auto") {
    const curRow = providers.find((p) => p.id === cur);
    if (curRow && (curRow.models || []).some((m) => m.id === mid)) {
      return cur;
    }
    const baseProv = cur.startsWith("bedrock-") ? "bedrock" : cur;
    if (baseProv !== "bedrock" && modelFitsProvider(mid, baseProv)) {
      return cur;
    }
    if (cur === BEDROCK_SELECT_IAM && isNativeBedrockModelId(mid)) {
      return cur;
    }
    if (cur === BEDROCK_SELECT_MANTLE && isMantleCatalogModelId(mid)) {
      return cur;
    }
    if (cur === BEDROCK_SELECT_BAG && isNativeBedrockModelId(mid)) {
      return cur;
    }
  }
  for (const p of providers) {
    if (p.available === false) continue;
    if ((p.models || []).some((m) => m.id === mid)) {
      return p.id;
    }
  }
  for (const p of providers) {
    if ((p.models || []).some((m) => m.id === mid)) {
      return p.id;
    }
  }
  if (isNativeBedrockModelId(mid)) return BEDROCK_SELECT_IAM;
  if (isMantleCatalogModelId(mid)) return BEDROCK_SELECT_MANTLE;
  for (const candidate of [
    "openai",
    "anthropic",
    "gemini",
    "xai",
    "ollama",
    "profile:gemma-agentic",
    "meta",
  ]) {
    if (modelFitsProvider(mid, candidate)) {
      return candidate;
    }
  }
  return cur || "auto";
}

