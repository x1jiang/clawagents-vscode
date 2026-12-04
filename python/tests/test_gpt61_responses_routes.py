"""GPT-6.1 Sol / GPT-6 Astra coding chats must use Responses before the agent starts."""
import json

import pytest

import chats
import spawn_secrets


@pytest.mark.parametrize("model", [
    "gpt-6.2-astra",
    "gpt-6.2-astra-healthcare",
    "gpt-6.2-sol",
    "gpt-6.2-sol-healthcare",
    "gpt-6.1-sol",
    "gpt-6.1-sol-healthcare",
    "gpt-6.1-terra",
    "gpt-6-astra",
])
@pytest.mark.parametrize("provider", ["openai", "auto", "profile:openai"])
@pytest.mark.parametrize("wire", ["", "auto", "chat_completions", "responses"])
def test_gpt61_saved_model_routes_require_responses(model, provider, wire):
    route = chats.normalize_model_route({"provider": provider, "model": model, "wire_api": wire})
    assert route["wire_api"] == "responses"


@pytest.mark.parametrize("model", [
    "gpt-6.2-astra",
    "gpt-6.2-astra-healthcare",
    "gpt-6.2-sol",
    "gpt-6.2-sol-healthcare",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-astra",
])
@pytest.mark.parametrize("wire", ["", "auto", "chat_completions", "responses"])
def test_gpt61_settings_kwargs_require_responses(model, wire, monkeypatch):
    monkeypatch.setattr(spawn_secrets, "resolve_api_key", lambda *args: "test")
    kwargs = chats._resolve_model_kwargs(None, {
        "provider": "openai", "model": model, "wire_api": wire,
    })
    assert kwargs["wire_api"] == "responses"


def test_gpt61_legacy_openai_wire_api_cannot_force_chat(monkeypatch):
    monkeypatch.setattr(spawn_secrets, "resolve_api_key", lambda *args: "test")
    kwargs = chats._resolve_model_kwargs("gpt-6.1-sol", {
        "provider": "openai", "openai_wire_api": "chat_completions",
    })
    assert kwargs["wire_api"] == "responses"


def test_gpt61_existing_chat_pin_migrates_to_responses(tmp_path, monkeypatch):
    chat_id = "chat_gpt61"
    meta_path = tmp_path / f"{chat_id}.json"
    meta_path.write_text(json.dumps({"id": chat_id, "updated_at": "unchanged",
        "model_route": {"provider": "openai", "model": "gpt-6.1-sol", "wire_api": "chat_completions"}}))
    monkeypatch.setattr(chats, "chat_meta_path", lambda _: meta_path)
    meta = chats.get_chat(chat_id)
    assert meta["model_route"]["wire_api"] == "responses"
    assert json.loads(meta_path.read_text())["model_route"]["wire_api"] == "responses"
    assert meta["updated_at"] == "unchanged"


@pytest.mark.parametrize("provider,model", [
    ("openai", "gpt-6-sol"), ("openai", "gpt-6-luna"), ("ollama", "gpt-6.1-sol"),
    ("bedrock", "openai.gpt-6-astra"),
    ("bedrock", "openai.gpt-6.1-sol"), ("auto", "openai.gpt-6.1-sol"),
])
def test_other_routes_preserve_explicit_chat(provider, model):
    route = chats.normalize_model_route({"provider": provider, "model": model,
        "wire_api": "chat_completions"})
    assert route["wire_api"] == "chat_completions"


@pytest.mark.parametrize("model", [
    "gpt-6.2-astra",
    "gpt-6.2-astra-healthcare",
    "gpt-6.2-sol",
    "gpt-6.2-sol-healthcare",
])
def test_gpt62_compat_guard_clears_temperature_and_clamps_effort_on_older_core(model, monkeypatch):
    import asyncio
    from types import SimpleNamespace
    import clawagents.providers.llm as llm_mod

    monkeypatch.setattr(llm_mod, "openai_model_rejects_temperature", lambda _m: False)
    seen_temps = []

    class _FakeLLM:
        def __init__(self):
            self.model = model
            self._temperature = 0.0
            self._reasoning_effort = "none"
            self._max_tokens = 200_000

        async def chat(self, *args, **kwargs):
            seen_temps.append(self._temperature)
            return SimpleNamespace(content="ok")

    fake_llm = _FakeLLM()
    chats._apply_openai_compat_guard(fake_llm)
    assert fake_llm._temperature is None
    assert fake_llm._reasoning_effort == "low"
    assert fake_llm._max_tokens == 128_000
    # Simulate turn_response.py empty-response retry bumping _temperature to 0.4.
    fake_llm._temperature = 0.4
    asyncio.run(fake_llm.chat())
    assert seen_temps == [None]
    assert fake_llm._temperature is None


def test_gpt62_resolve_kwargs_clamps_none_effort(monkeypatch):
    monkeypatch.setattr(spawn_secrets, "resolve_api_key", lambda *args: "test")
    kwargs = chats._resolve_model_kwargs(None, {
        "provider": "openai",
        "model": "gpt-6.2-sol-healthcare",
        "reasoning_effort": "none",
    })
    assert kwargs["wire_api"] == "responses"
    assert kwargs["reasoning_effort"] == "low"

    # Vendor-prefixed and future GPT-6.3+ reasoning models also clamp none -> low.
    prefixed = chats._resolve_model_kwargs(None, {
        "provider": "openai",
        "model": "openai.gpt-6.2-astra",
        "reasoning_effort": "none",
    })
    assert prefixed["reasoning_effort"] == "low"

    future = chats._resolve_model_kwargs(None, {
        "provider": "openai",
        "model": "gpt-6.3-astra",
        "reasoning_effort": "none",
        "wire_api": "chat_completions",
    })
    assert future["wire_api"] == "responses"
    assert future["reasoning_effort"] == "low"

    # Delimiter-bounded media exclusion does not reject normal names with short substrings.
    assert chats._is_gpt6_reasoning_model("gpt-6-watts")
    assert chats._is_gpt6_reasoning_model("gpt-6.2-pilgrimage")
    assert not chats._is_gpt6_reasoning_model("gpt-6-audio")
    assert not chats._is_gpt6_reasoning_model("gpt-6.2-tts")

