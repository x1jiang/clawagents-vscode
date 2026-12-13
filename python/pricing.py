"""Approximate API list prices (USD per 1M tokens).

Used for sidebar cost estimates. Not a billing system — rates drift; verify on
the provider's pricing page.

Prompt caching (when the engine reports ``cached_input_tokens`` /
``cache_creation_tokens``):
- Cache *reads* are typically ~10% of the uncached input rate (90% off).
- Cache *writes* (Anthropic / GPT-5.6) are typically 1.25× the uncached input
  rate. Without cache fields the estimate is an upper bound (all input at
  full price).

Bedrock / Mantle defaults = commercial us-east-1 **Global** Standard
(Claude parity with Anthropic API). Do not use the GovCloud Anthropic row
($6/$30 Opus) — that is not OneHUB/Mantle. Regional is typically +10%.
See aws_management/BEDROCK_COST_COMPARISON.md and
https://aws.amazon.com/bedrock/pricing/

xAI Grok text rates: https://docs.x.ai/developers/pricing
(≥200K prompt tokens → 2× input / cached / output for the full request).
"""

from __future__ import annotations

# model_id → (input, output, cached_input_read, cache_write)
# cached/write of 0 → derive as 0.1× / 1.25× input at lookup time.
PriceTuple = tuple[float, float, float, float]

# Direct API list prices (Anthropic / OpenAI / Gemini / xAI)
PRICES: dict[str, PriceTuple] = {
    # https://developers.openai.com/api/docs/models/gpt-6.3-astra
    "gpt-6.3-astra": (8.0, 40.0, 0.4, 10.0),
    # https://developers.openai.com/api/docs/models/gpt-6.2-astra
    "gpt-6.2-astra": (8.0, 40.0, 0.4, 10.0),
    # https://developers.openai.com/api/docs/models/gpt-6.2-sol
    "gpt-6.2-sol": (2.0, 10.0, 0.1, 2.5),
    "gpt-6-astra": (10.0, 50.0, 1.0, 12.5),
    # https://developers.openai.com/api/docs/models/gpt-6.1-sol
    "gpt-6.1-sol": (2.0, 10.0, 0.1, 2.5),
    "gpt-6.1-terra": (1.0, 5.0, 0.05, 1.25),
    # Gated (Daybreak Red). https://developers.openai.com/api/docs/models/gpt-6-cyber
    "gpt-6-cyber": (20.0, 100.0, 2.0, 25.0),
    "gpt-6-sol": (2.0, 10.0, 0.2, 2.5),
    "gpt-6-luna": (0.1, 0.5, 0.01, 0.125),
    # OpenAI GPT-5.6 family (Sol / Terra / Luna) — cached read = 10%, write = 1.25×
    "gpt-5.6": (5.0, 30.0, 0.5, 6.25),
    "gpt-5.6-sol": (5.0, 30.0, 0.5, 6.25),
    "gpt-5.6-terra": (2.0, 12.0, 0.20, 2.5),
    "gpt-5.6-luna": (0.20, 1.20, 0.02, 0.25),
    # OpenAI GPT-5.5
    "gpt-5.5": (5.0, 30.0, 0.5, 6.25),
    "gpt-5.5-pro": (30.0, 180.0, 3.0, 37.5),
    # OpenAI GPT-5.4
    "gpt-5.4": (2.5, 15.0, 0.25, 3.125),
    "gpt-5.4-mini": (0.75, 4.5, 0.075, 0.9375),
    "gpt-5.4-nano": (0.2, 1.25, 0.02, 0.25),
    "gpt-5.4-pro": (30.0, 180.0, 3.0, 37.5),
    # Legacy / still listed
    "gpt-4o": (2.5, 10.0, 1.25, 3.125),
    "gpt-4o-mini": (0.15, 0.6, 0.075, 0.1875),
    # Anthropic direct API (cache read ~2.5–10%, write ~1.25×)
    "claude-fable-5-2": (8.0, 40.0, 0.2, 10.0),
    "claude-mythos-5-2": (8.0, 40.0, 0.2, 10.0),
    "claude-fable-5-1": (10.0, 50.0, 0.25, 12.5),
    "claude-opus-5-5": (4.0, 20.0, 0.2, 5.0),
    "claude-opus-5": (5.0, 25.0, 0.5, 6.25),
    "claude-opus-4": (5.0, 25.0, 0.5, 6.25),
    "claude-opus-4-5": (5.0, 25.0, 0.5, 6.25),
    "claude-opus-4-6": (5.0, 25.0, 0.5, 6.25),
    "claude-opus-4-7": (5.0, 25.0, 0.5, 6.25),
    "claude-opus-4-8": (5.0, 25.0, 0.5, 6.25),
    "claude-sonnet-5-5": (2.0, 10.0, 0.1, 2.5),
    "claude-sonnet-4": (3.0, 15.0, 0.3, 3.75),
    "claude-sonnet-4-5": (3.0, 15.0, 0.3, 3.75),
    "claude-sonnet-4-6": (3.0, 15.0, 0.3, 3.75),
    "claude-sonnet-5": (2.0, 10.0, 0.2, 2.5),
    "claude-haiku-5-5": (0.1, 0.5, 0.01, 0.125),
    "claude-haiku-5": (0.1, 0.5, 0.01, 0.125),
    "claude-haiku-4-5": (1.0, 5.0, 0.1, 1.25),
    "claude-haiku-4-5-20251001": (1.0, 5.0, 0.1, 1.25),
    # Gemini (approx; standard paid tier — cache rates when reported)
    # 4 Hydrogen (GA 2026-11-12): $1.50/$7.50 ($0.075 cache read) flat across 1M.
    "gemini-4-hydrogen": (1.5, 7.5, 0.075, 1.875),
    # 4 Argon / 4 Carbon intro $2.00/$10.00 ($0.10 cache read) through 2026-11-30.
    # The pricing page on 2026-11-11 lists $4.00/$20.00 ($0.20 cache read) from
    # 2026-12-01 for both — update these rows then.
    "gemini-4-carbon": (2.0, 10.0, 0.1, 2.5),
    # 3.8 / 3.7 / 3.6 Flash intro $0.75/$3.75 through 2026-12-31, then $1.50/$7.50.
    "gemini-4-argon": (2.0, 10.0, 0.1, 2.5),
    "gemini-4": (2.0, 10.0, 0.1, 2.5),
    # Meta Model API — hosted Muse (https://dev.meta.ai/docs/pricing-rate-limits).
    # Meta publishes no cache-write rate, so writes are estimated at the full
    # input rate rather than an invented premium. Contributor ids come first:
    # prefix lookup must not resolve them through the Standard row.
    "muse-wonder-1.0": (4.0, 20.0, 0.20, 4.0),
    "muse-spark-1.3-contributor": (0.10, 0.20, 0.002, 0.10),
    "muse-spark-1.2-contributor": (0.10, 0.20, 0.002, 0.10),
    "muse-spark-1.3": (1.25, 4.25, 0.15, 1.25),
    "muse-spark-1.2": (1.25, 4.25, 0.15, 1.25),
    "muse-spark-1.1": (1.25, 4.25, 0.15, 1.25),
    # Up to 200K input; over that the whole request is billed at 3x (below).
    "muse-ember-1.0": (0.10, 0.50, 0.004, 0.10),
    "gemini-3.8-flash": (0.75, 3.75, 0.075, 0.9375),
    "gemini-3.7-flash": (0.75, 3.75, 0.075, 0.9375),
    "gemini-3.6-flash": (0.75, 3.75, 0.075, 0.9375),
    "gemini-3.5-flash": (1.5, 9.0, 0.15, 1.875),
    "gemini-3.5-flash-lite": (0.3, 2.5, 0.03, 0.375),
    "gemini-3.1-pro-preview": (2.0, 12.0, 0.2, 2.5),
    "gemini-3.1-flash-lite": (0.25, 1.5, 0.025, 0.3125),
    "gemini-3-flash-preview": (0.5, 3.0, 0.05, 0.625),
    "gemini-2.5-pro": (1.25, 10.0, 0.125, 1.5625),
    "gemini-2.5-flash": (0.3, 2.5, 0.03, 0.375),
    # xAI Grok — short-context (<200K prompt) list prices
    # https://docs.x.ai/developers/pricing
    "grok-4.6": (2.0, 6.0, 0.50, 2.0),
    "grok-4.5": (2.0, 6.0, 0.30, 2.5),
    "grok-4.3": (1.25, 2.50, 0.20, 1.5625),
    "grok-4.20-0309-reasoning": (1.25, 2.50, 0.20, 1.5625),
    "grok-4.20-0309-non-reasoning": (1.25, 2.50, 0.20, 1.5625),
    "grok-4.20-multi-agent-0309": (1.25, 2.50, 0.20, 1.5625),
    "grok-4.20": (1.25, 2.50, 0.20, 1.5625),
    "grok-build-0.1": (1.0, 2.0, 0.20, 1.25),
    "grok-build": (1.0, 2.0, 0.20, 1.25),
}

# Amazon Bedrock / Mantle — commercial US Standard on-demand
# (us-east-1 / us-east-2 / us-west-2) from https://aws.amazon.com/bedrock/pricing/
# OpenAI GPT-5.x-on-Bedrock ~+10% vs OpenAI API (including cache tiers).
# 2-tuple entries derive cache read/write as 0.1× / 1.25× input at lookup.
BEDROCK_PRICES: dict[str, PriceTuple] = {
    "grok-4.6": (2.2, 6.6, 0.55, 2.2),
    # Cache tiers unverified for these AWS cards; estimate at full input rate.
    "minimax-m2.5": (0.3, 1.2, 0.3, 0.3),
    "devstral-2-123b": (0.4, 2, 0.4, 0.4),
    "qwen3-coder-next": (0.5, 1.2, 0.5, 0.5),
    "nemotron-super-3-120b": (0.15, 0.65, 0.15, 0.15),
    "mistral-large-3-675b-instruct": (0.5, 1.5, 0.5, 0.5),
    # https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-astra.html
    # Mantle / in-region / US geo; global inference uses direct rates below.
    "gpt-6-astra": (11.0, 55.0, 1.1, 13.75),
    "claude-opus-4": (5.0, 25.0, 0.5, 6.25),
    "claude-opus-4-5": (5.0, 25.0, 0.5, 6.25),
    "claude-opus-4-6": (5.0, 25.0, 0.5, 6.25),
    "claude-opus-4-7": (5.0, 25.0, 0.5, 6.25),
    "claude-opus-4-8": (5.0, 25.0, 0.5, 6.25),
    "claude-sonnet-4": (3.0, 15.0, 0.3, 3.75),
    "claude-sonnet-4-5": (3.0, 15.0, 0.3, 3.75),
    "claude-sonnet-4-6": (3.0, 15.0, 0.3, 3.75),
    "claude-haiku-4-5": (1.0, 5.0, 0.1, 1.25),
    "gpt-5.6": (5.5, 33.0, 0.55, 6.875),
    "gpt-5.6-sol": (5.5, 33.0, 0.55, 6.875),
    "gpt-5.6-terra": (2.2, 13.2, 0.22, 2.75),
    "gpt-5.6-luna": (0.22, 1.32, 0.022, 0.275),
    "gpt-5.5": (5.5, 33.0, 0.55, 6.875),
    "gpt-5.4": (2.75, 16.5, 0.275, 3.4375),
    # OpenAI open-weight / safeguard (US Standard)
    "gpt-oss-20b": (0.07, 0.30, 0.0, 0.0),
    "gpt-oss-120b": (0.15, 0.60, 0.0, 0.0),
    "gpt-oss-safeguard-20b": (0.07, 0.20, 0.0, 0.0),
    "gpt-oss-safeguard-120b": (0.15, 0.60, 0.0, 0.0),
    # xAI (Mantle) — same short-context list as direct API
    "grok-4.5": (2.0, 6.0, 0.30, 2.5),
    "grok-4.3": (1.25, 2.50, 0.20, 1.5625),
    "grok-4.20-0309-reasoning": (1.25, 2.50, 0.20, 1.5625),
    "grok-4.20-0309-non-reasoning": (1.25, 2.50, 0.20, 1.5625),
    "grok-4.20-multi-agent-0309": (1.25, 2.50, 0.20, 1.5625),
    "grok-4.20": (1.25, 2.50, 0.20, 1.5625),
    "grok-build-0.1": (1.0, 2.0, 0.20, 1.25),
    "grok-build": (1.0, 2.0, 0.20, 1.25),
    # DeepSeek (keep dotted catalog id — stripping ``deepseek.`` → ``v3.2`` is ambiguous)
    "deepseek.v3.2": (0.62, 1.85, 0.0, 0.0),
    "deepseek.v3.1": (0.60, 1.73, 0.0, 0.0),
    # Moonshot
    "kimi-k2.5": (0.60, 3.00, 0.0, 0.0),
    "kimi-k2-thinking": (0.60, 2.50, 0.0, 0.0),
    # Z.AI
    "glm-5": (1.00, 3.20, 0.0, 0.0),
    "glm-4.7": (0.60, 2.20, 0.0, 0.0),
    "glm-4.7-flash": (0.07, 0.40, 0.0, 0.0),
    "glm-4.6": (0.60, 2.20, 0.0, 0.0),
}

_GEO_PREFIXES = (
    "global.",
    "us.",
    "eu.",
    "apac.",
    "au.",
    "jp.",
    "ap.",
    "af.",
    "me.",
    "ca.",
    "sa.",
)
_PROVIDER_DOT_PREFIXES = (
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
)

# Detect Mantle/Bedrock catalog shape, but do not strip — ``deepseek.v3.2``
# would collapse to ambiguous ``v3.2``.
_MANTLE_KEEP_DOT_PREFIXES = (
    "deepseek.",
)


def _looks_bedrock(model_id: str) -> bool:
    """True for Mantle / Bedrock FM ids (``anthropic.claude-…``, ``us.openai.…``)."""
    m = (model_id or "").strip().lower()
    if not m:
        return False
    if m.startswith("bedrock/") or m.startswith("bedrock."):
        return True
    if m.startswith(_GEO_PREFIXES):
        return True
    if m.startswith(_PROVIDER_DOT_PREFIXES) or m.startswith(_MANTLE_KEEP_DOT_PREFIXES):
        return True
    return False


def normalize_model_id(model_id: str) -> str:
    """Strip Bedrock geo / provider prefixes and ``:revision`` suffixes."""
    key = (model_id or "").strip().lower()
    if not key:
        return key
    if key.startswith("bedrock/"):
        key = key[len("bedrock/") :]
    for prefix in _GEO_PREFIXES:
        if key.startswith(prefix):
            key = key[len(prefix) :]
            break
    # Keep ``deepseek.v3.*`` intact for pricing lookups.
    if key.startswith(_MANTLE_KEEP_DOT_PREFIXES):
        if ":" in key:
            key = key.split(":", 1)[0]
        return key
    for prefix in _PROVIDER_DOT_PREFIXES:
        if key.startswith(prefix):
            key = key[len(prefix) :]
            break
    if ":" in key:
        key = key.split(":", 1)[0]
    if key.startswith(("claude-fable-", "claude-mythos-", "claude-opus-", "claude-sonnet-", "claude-haiku-")) and "." in key:
        key = key.replace(".", "-")
    return key


def _normalize_rates(raw: tuple[float, ...] | None) -> PriceTuple | None:
    if raw is None:
        return None
    if len(raw) >= 4:
        inp, out, cached, write = float(raw[0]), float(raw[1]), float(raw[2]), float(raw[3])
    elif len(raw) == 2:
        inp, out = float(raw[0]), float(raw[1])
        cached, write = inp * 0.1, inp * 1.25
    else:
        return None
    if cached <= 0:
        cached = inp * 0.1
    if write <= 0:
        write = inp * 1.25
    return (inp, out, cached, write)


def _lookup_table(table: dict[str, PriceTuple], key: str) -> PriceTuple | None:
    if key in table:
        return _normalize_rates(table[key])
    best: PriceTuple | None = None
    best_len = -1
    for prefix, rates in table.items():
        if key.startswith(prefix + "-") or key.startswith(prefix + "_"):
            if len(prefix) > best_len:
                best = _normalize_rates(rates)
                best_len = len(prefix)
    return best


def price_for(
    model_id: str, *, provider: str | None = None
) -> tuple[float, float] | None:
    """Return ``(input_per_mtok, output_per_mtok)`` for catalog display."""
    full = price_for_full(model_id, provider=provider)
    if full is None:
        return None
    return (full[0], full[1])


def price_for_full(
    model_id: str, *, provider: str | None = None
) -> PriceTuple | None:
    """Return ``(input, output, cached_read, cache_write)`` USD per 1M tokens."""
    if not model_id:
        return None
    raw = model_id.strip()
    key = normalize_model_id(raw)
    if not key or key == "default":
        return None
    prov = (provider or "").strip().lower()
    force_bedrock = prov in ("bedrock", "mantle", "amazon", "aws")
    use_bedrock = force_bedrock or _looks_bedrock(raw)
    if use_bedrock and key.startswith(
        (
            "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol",
            "gpt-6.1-sol", "gpt-6.1-terra",
            "gpt-6-sol",
            "gpt-6-luna",
            "claude-fable-5",
            "claude-mythos-5",
            "claude-opus-5",
            "claude-sonnet-5",
            "claude-haiku-5",
        )
    ):
        return None  # Current AWS rates unverified; never substitute direct API rates.
    if key.startswith(("gpt-6-astra", "grok-4.6")) and raw.lower().removeprefix("bedrock/").startswith("global."):
        return _lookup_table(PRICES, key)
    table = BEDROCK_PRICES if use_bedrock else PRICES
    hit = _lookup_table(table, key)
    if hit is not None:
        return hit
    other = PRICES if table is BEDROCK_PRICES else BEDROCK_PRICES
    return _lookup_table(other, key)


# GPT-5.6 family: prompts with >272K input tokens are priced at 2× input
# (including cached read / cache write) and 1.5× output for the full request.
# xAI Grok: prompts that reach ≥200K use 2× all token rates (docs.x.ai/pricing).
# Claude Haiku 5.5: prompts with >100K input tokens are priced at 5× all token rates.
_LONG_CONTEXT_THRESHOLD_GPT56 = 272_000
_LONG_CONTEXT_THRESHOLD_GROK = 200_000
_LONG_CONTEXT_THRESHOLD_HAIKU5 = 100_000
_LONG_CONTEXT_INPUT_MULT = 2.0
_LONG_CONTEXT_OUTPUT_MULT_GPT56 = 1.5
_LONG_CONTEXT_OUTPUT_MULT_GROK = 2.0
_LONG_CONTEXT_MULT_HAIKU5 = 5.0
# Muse Ember: requests over 200K input tokens are billed at 3x on every rate
# ($0.30 / $0.012 cached / $1.50), applied to the whole request.
_LONG_CONTEXT_THRESHOLD_MUSE_EMBER = 200_000
_LONG_CONTEXT_MULT_MUSE_EMBER = 3.0


def _is_gpt56_family(model_id: str) -> bool:
    key = normalize_model_id(model_id)
    return (key.startswith(("gpt-5.6", "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-6-cyber", "gpt-5.5"))
            or (key.startswith("gpt-5.4") and not key.startswith(("gpt-5.4-mini", "gpt-5.4-nano"))))


def _is_grok_family(model_id: str) -> bool:
    key = normalize_model_id(model_id)
    return key.startswith("grok")


def _is_haiku5_family(model_id: str) -> bool:
    key = normalize_model_id(model_id)
    return key.startswith("claude-haiku-5")


def long_context_multipliers(
    model_id: str, prompt_tokens: int
) -> tuple[float, float] | None:
    """Return ``(input_mult, output_mult)`` when ``prompt_tokens`` crosses a cliff."""
    prompt = max(0, int(prompt_tokens or 0))
    if _is_gpt56_family(model_id) and prompt > _LONG_CONTEXT_THRESHOLD_GPT56:
        return (_LONG_CONTEXT_INPUT_MULT, _LONG_CONTEXT_OUTPUT_MULT_GPT56)
    if _is_grok_family(model_id) and prompt >= _LONG_CONTEXT_THRESHOLD_GROK:
        return (_LONG_CONTEXT_INPUT_MULT, _LONG_CONTEXT_OUTPUT_MULT_GROK)
    if _is_haiku5_family(model_id) and prompt > _LONG_CONTEXT_THRESHOLD_HAIKU5:
        return (_LONG_CONTEXT_MULT_HAIKU5, _LONG_CONTEXT_MULT_HAIKU5)
    if (
        normalize_model_id(model_id).startswith("muse-ember")
        and prompt > _LONG_CONTEXT_THRESHOLD_MUSE_EMBER
    ):
        return (_LONG_CONTEXT_MULT_MUSE_EMBER, _LONG_CONTEXT_MULT_MUSE_EMBER)
    return None


def estimate_usd(
    model_id: str,
    *,
    prompt_tokens: int = 0,
    completion_tokens: int = 0,
    cached_input_tokens: int = 0,
    cache_creation_tokens: int = 0,
    provider: str | None = None,
    fast_mode: bool = False,
) -> float | None:
    """Estimate USD for one run, applying prompt-cache discounts when reported.

    ``prompt_tokens`` is the provider's total input (including cached reads).
    Cached reads are billed at the cached rate; the remainder at full input.
    Cache *writes* (``cache_creation_tokens``) are billed at the write rate and
    are not subtracted from ``prompt_tokens`` (providers usually count them
    inside input already — we only add the write premium above base input when
    ``cache_creation_tokens`` is set and we treat creation as a separate line).

    Practical formula used here (matches OpenAI/Anthropic host dashboards):
    - ``cached = min(cached_input_tokens, prompt_tokens)``
    - ``uncached = prompt_tokens - cached``
    - cost = uncached×input + cached×cached_read + creation×(write−input)
      + completion×output

    The ``creation×(write−input)`` term charges only the write *premium* so we
    do not double-count tokens already in ``prompt_tokens``.

    Long-context cliffs:
    - GPT-5.6 (Sol/Terra/Luna): ``prompt_tokens`` > 272K → 2× input-side, 1.5× out
    - xAI Grok: ``prompt_tokens`` ≥ 200K → 2× all token rates
    """
    rates = price_for_full(model_id, provider=provider)
    if rates is None:
        return None
    inp, out, cached_rate, write_rate = rates
    prompt = max(0, int(prompt_tokens or 0))
    completion = max(0, int(completion_tokens or 0))
    cached = min(max(0, int(cached_input_tokens or 0)), prompt)
    uncached = prompt - cached
    creation = max(0, int(cache_creation_tokens or 0))
    mults = long_context_multipliers(model_id, prompt)
    if mults:
        in_m, out_m = mults
        inp *= in_m
        cached_rate *= in_m
        write_rate *= in_m
        out *= out_m
    write_premium = max(0.0, write_rate - inp)
    total = (
        (uncached / 1_000_000.0) * inp
        + (cached / 1_000_000.0) * cached_rate
        + (creation / 1_000_000.0) * write_premium
        + (completion / 1_000_000.0) * out
    )
    # Fast is billed at twice the model's standard token rates. This remains
    # an estimate because the API can report a different processed tier.
    return total * (2 if fast_mode else 1)


def attach_prices(models: list[dict]) -> list[dict]:
    out: list[dict] = []
    for m in models:
        mid = str(m.get("id") or "")
        rates = price_for_full(mid)
        row = dict(m)
        if rates:
            row["input_per_mtok"] = rates[0]
            row["output_per_mtok"] = rates[1]
            row["cached_input_per_mtok"] = rates[2]
            row["cache_write_per_mtok"] = rates[3]
        out.append(row)
    return out
