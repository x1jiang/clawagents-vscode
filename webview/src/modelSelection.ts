import { normalizeModelId } from "./pricing";

/** Direct OpenAI and direct Anthropic model families documented for Fast processing. */
export function modelSupportsFastMode(model: string, provider: string, baseUrl: string): boolean {
  const prov = provider.trim().toLowerCase();
  const endpoint = baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  const m = model.trim().toLowerCase().replace(/_/g, "-");
  if (
    ["auto", "openai", "profile:openai"].includes(prov)
    && (!endpoint || endpoint === "https://api.openai.com/v1")
    && /^(?:gpt-6-(?:astra|sol|luna)|gpt-6\.1-(?:sol|terra)|gpt-6\.2-(?:astra|sol)|gpt-6\.3-astra|gpt-5\.6(?:-(?:sol|terra|luna))?)(?:-\d{4}-\d{2}-\d{2})?$/.test(m)
  ) {
    return true;
  }
  if (
    ["auto", "anthropic", "profile:anthropic"].includes(prov)
    && (!endpoint || endpoint === "https://api.anthropic.com" || endpoint === "https://api.anthropic.com/v1")
    && /^claude-(?:fable-5[.-]2|mythos-5[.-]2|opus-5[.-]5|opus-5)(?:-\d{8})?$/.test(m)
  ) {
    return true;
  }
  return false;
}

const GPT6_MEDIA_TOKENS = new Set(["audio", "realtime", "transcribe", "tts", "image"]);

function isGpt6ReasoningModel(normalizedModel: string): boolean {
  if (!/^gpt-6[.-]/.test(normalizedModel)) return false;
  return !normalizedModel.split(/[-_./]/).some((tok) => GPT6_MEDIA_TOKENS.has(tok));
}

/** ClawAgents chats call tools, which GPT-6.2+ Astra/Sol, GPT-6.1 Sol/Terra, and GPT-6 Astra support only in Responses. */
export function modelRequiresResponsesForTools(model: string, provider: string): boolean {
  if (!["auto", "openai", "profile:openai"].includes(provider.trim().toLowerCase())) return false;
  const raw = model.trim().toLowerCase();
  if (/^(?:openai|azure|mantle)\./.test(raw)) return false;
  return isGpt6ReasoningModel(raw) && !/^gpt-6-(?:sol|luna)(?:$|[-_])/.test(raw);
}

export function compatibleWireApiForModel(model: string, provider: string, wireApi: string): string {
  return modelRequiresResponsesForTools(model, provider)
    ? "responses" : wireApi;
}

/** Model-specific reasoning controls shared by Settings and the thread picker. */
export function modelSupportsEffort(model: string): boolean {
  const m = normalizeModelId(model);
  if (isGpt6ReasoningModel(m)) {
    return true;
  }
  return /^(grok|gemini-helium|gemini-3\.8|gemini-4|claude-(?:fable|mythos)-5|claude-opus-5|claude-sonnet-5|claude-haiku-5|o1|o3|o4|gpt-5\.5|gpt-5\.6)/.test(m)
    || m === "gpt-5" || m.startsWith("gpt-5-");
}

const EFFORT_OPTIONS = [
  { value: "low", label: "Light" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra High" },
  { value: "none", label: "None" },
];

export function effortOptionsForModel(model: string) {
  const m = normalizeModelId(model);
  if (m.startsWith("gemini-helium")) {
    return [{ value: "minimal", label: "Minimal" }, ...EFFORT_OPTIONS.filter(o => o.value !== "none")];
  }
  if (m.startsWith("gemini-4-neon") || m.startsWith("gemini-4-hydrogen")) return EFFORT_OPTIONS.filter(o => ["low", "medium", "high", "xhigh"].includes(o.value));
  if (m.startsWith("gemini-3.8") || m.startsWith("gemini-4")) return EFFORT_OPTIONS.filter(o => ["low", "medium", "high"].includes(o.value));
  if (m.startsWith("grok")) return EFFORT_OPTIONS.filter(o => o.value !== "none");
  if (/^(gpt-6-(sol|luna)|gpt-6\.1-terra)/.test(m)) return [...EFFORT_OPTIONS, { value: "max", label: "Max" }];
  if (
    isGpt6ReasoningModel(m)
    || /^(claude-(?:fable|mythos)-5|claude-opus-5|claude-sonnet-5|claude-haiku-5)/.test(m)
  ) {
    return [...EFFORT_OPTIONS.filter((option) => option.value !== "none"),
      { value: "max", label: "Max" }];
  }
  return EFFORT_OPTIONS;
}

export function compatibleEffortForModel(model: string, effort: string): string {
  if (!effort || !modelSupportsEffort(model)) return "";
  const options = effortOptionsForModel(model).map(o => o.value);
  if (options.includes(effort)) return effort;
  if (effort === "none" && options.includes("minimal")) return "minimal";
  if (effort === "none" || effort === "minimal") return "low";
  if (effort === "max" || effort === "xhigh") return options.includes("xhigh") ? "xhigh" : "high";
  return "medium";
}
