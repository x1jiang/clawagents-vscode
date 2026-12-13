"""GPT-6 OpenAI catalogs and provider-specific price estimates."""
import pytest
import providers
import pricing

@pytest.mark.parametrize("model,rates", [
    ("gpt-6.3-astra", (8, 40, .4, 10)),
    ("gpt-6.2-astra", (8, 40, .4, 10)),
    ("gpt-6.2-sol", (2, 10, .1, 2.5)),
    ("gpt-6.2-astra-healthcare", (8, 40, .4, 10)),
    ("gpt-6.2-sol-healthcare", (2, 10, .1, 2.5)),
    ("gpt-6.1-sol", (2, 10, .1, 2.5)),
    ("gpt-6.1-terra", (1, 5, .05, 1.25)),
    ("gpt-6-sol", (2, 10, .2, 2.5)),
    ("gpt-6-luna", (.1, .5, .01, .125)),
])
def test_gpt6_catalog_and_prices(model, rates):
    openai = next(p for p in providers._CATALOG if p["id"] == "openai")
    assert openai["models"][0]["id"] == "gpt-6.1-terra"
    assert any(m["id"] == model for m in openai["models"])
    assert pricing.price_for_full(model) == rates
    assert pricing.price_for_full(model + "-2026-09-22") == rates
    assert pricing.price_for_full(model, provider="bedrock") is None
    assert pricing.price_for_full("openai." + model) is None

    assert pricing.long_context_multipliers(model, 272_000) is None
    assert pricing.long_context_multipliers(model, 272_001) == (2, 1.5)


def test_astra_63_fast_route_and_costs():
    import chats

    model = "gpt-6.3-astra"
    route = chats.normalize_model_route({
        "provider": "openai", "model": model, "fast_mode": True, "reasoning_effort": "none",
    })
    assert route["fast_mode"] is True
    kwargs = chats._resolve_model_kwargs(None, chats.settings_with_model_route({}, route))
    assert kwargs["wire_api"] == "responses"
    assert kwargs["fast_mode"] is True
    assert kwargs["reasoning_effort"] == "low"
    assert not chats._supports_direct_openai_fast(model, "openai", "https://proxy.example.test/v1")
    for tokens, cost in [(100_000, .84), (300_000, 4.68)]:
        for fast in (False, True):
            assert pricing.estimate_usd(
                model, prompt_tokens=tokens, completion_tokens=10_000,
                cached_input_tokens=50_000, cache_creation_tokens=10_000, fast_mode=fast,
            ) == pytest.approx(cost * (2 if fast else 1))


def test_gpt61_sol_cached_input_pricing():
    assert pricing.estimate_usd("gpt-6.1-sol", prompt_tokens=100_000, completion_tokens=10_000,
        cached_input_tokens=50_000) == pytest.approx(.205)
