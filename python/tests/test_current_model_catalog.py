import sys
from pathlib import Path
import pytest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import providers
import pricing

@pytest.mark.parametrize(
 "provider,ids",
 [
  ("anthropic",["claude-opus-5-6","claude-sonnet-5-6","claude-fable-5-2","claude-fable-5-1","claude-opus-5-5","claude-sonnet-5-5","claude-haiku-5-5","claude-opus-5","claude-sonnet-5"]),
  ("gemini",["gemini-helium","gemini-4-neon","gemini-4-hydrogen","gemini-4-carbon","gemini-4-argon","gemini-3.8-flash"]),
  ("bedrock",["us.anthropic.claude-fable-5-2","global.anthropic.claude-fable-5-2","us.anthropic.claude-opus-5-5","us.anthropic.claude-sonnet-5-5","us.anthropic.claude-haiku-5-5","global.anthropic.claude-haiku-5-5"]),
  ("xai",["grok-4.6"]),
 ],
)
def test_current_direct_catalog(provider,ids):
 models={m["id"] for p in providers._CATALOG if p["id"]==provider for m in p["models"]}
 assert set(ids)<=models
 assert "claude-mythos-5-2" not in {m["id"] for p in providers._CATALOG for m in p["models"]}

@pytest.mark.parametrize(
 "model,rates",
 [
  ("claude-fable-5-2",(8,40,.2,10)),
  ("claude-mythos-5-2",(8,40,.2,10)),
  ("claude-fable-5-1",(10,50,.25,12.5)),
  ("claude-opus-5-5",(4,20,.2,5)),
  ("claude-sonnet-5-5",(2,10,.1,2.5)),
  ("claude-haiku-5-5",(.1,.5,.01,.125)),
  ("claude-haiku-5.5",(.1,.5,.01,.125)),
  ("claude-opus-5",(5,25,.5,6.25)),
  ("gemini-4-hydrogen",(1.5,7.5,.075,1.875)),
  ("gemini-4-argon",(4,20,.2,5)),
  ("gemini-helium",(1.5,7.5,.075,1.875)),
  ("gemini-4-neon",(3,15,.15,3.75)),
  ("claude-opus-5-6",(4,20,.2,5)),
  ("claude-sonnet-5-6",(2,10,.1,2.5)),
  ("gemini-4-neon_snapshot-1",(3,15,.15,3.75)),
  ("gemini-3.8-flash",(1.5,7.5,.15,1.875)),
  ("gemini-4-carbon",(4,20,.2,5)),
  ("gpt-6-cyber",(20,100,2,25)),
  ("muse-wonder-1.0",(4,20,.2,4)),
  ("muse-spark-1.3",(1.25,4.25,.15,1.25)),
  ("muse-spark-1.3-contributor",(.1,.2,.002,.1)),
  ("muse-spark-1.2-contributor",(.1,.2,.002,.1)),
  ("muse-spark-1.1",(1.25,4.25,.15,1.25)),
  ("muse-ember-1.0",(.1,.5,.004,.1)),
  ("grok-4.6",(2,6,.5,2)),
  ("gemini-3.6-flash",(1.5,7.5,.15,1.875)),
 ],
)
def test_current_rates(model,rates):
 assert pricing.price_for_full(model)==rates

@pytest.mark.parametrize("model",["gpt-5.4","gpt-5.5"])
def test_current_openai_pricing_cliffs(model):
 assert pricing.long_context_multipliers(model,272000) is None
 assert pricing.long_context_multipliers(model,272001)==(2,1.5)
 assert pricing.long_context_multipliers("gpt-5.4-mini",300000) is None

def test_current_haiku_55_pricing_cliff():
 assert pricing.long_context_multipliers("claude-haiku-5-5",100000) is None
 assert pricing.long_context_multipliers("claude-haiku-5-5",100001)==(5,5)
 assert pricing.estimate_usd("claude-haiku-5-5",prompt_tokens=100000,completion_tokens=10000)==pytest.approx(0.015)
 assert pricing.estimate_usd("claude-haiku-5-5",prompt_tokens=200000,completion_tokens=10000)==pytest.approx(0.125)

@pytest.mark.parametrize("model",["minimax.minimax-m2.5","mistral.devstral-2-123b","qwen.qwen3-coder-next","nvidia.nemotron-super-3-120b","mistral.mistral-large-3-675b-instruct"])
def test_mantle_models_route_to_chat(model,monkeypatch):
 import chats
 monkeypatch.setattr(chats,"_bedrock_api_key",lambda **kwargs:"test")
 assert model in {m["id"] for m in providers._MANTLE_MODELS}
 kwargs=chats._resolve_model_kwargs(model,{"provider":"bedrock","bedrock_mode":"mantle","aws_region":"us-east-1"})
 assert kwargs["wire_api"]=="chat_completions"
 assert "bedrock-mantle.us-east-1.api.aws" in kwargs["base_url"]

@pytest.mark.parametrize("model",["anthropic.claude-fable-5-2","anthropic.claude-opus-5-5","anthropic.claude-sonnet-5-5","anthropic.claude-haiku-5-5"])
def test_mantle_claude_55_routes_to_anthropic_messages(model,monkeypatch):
 import chats
 monkeypatch.setattr(chats,"_bedrock_api_key",lambda **kwargs:"test")
 assert model in {m["id"] for m in providers._MANTLE_MODELS}
 kwargs=chats._resolve_model_kwargs(model,{"provider":"bedrock","bedrock_mode":"mantle","aws_region":"us-east-1"})
 assert "wire_api" not in kwargs
 assert "bedrock-mantle.us-east-1.api.aws" in kwargs["base_url"]

@pytest.mark.parametrize("model",["us.anthropic.claude-fable-5-2","global.anthropic.claude-fable-5-2","anthropic.claude-fable-5-2","us.anthropic.claude-opus-5-5","us.anthropic.claude-sonnet-5-5","us.anthropic.claude-haiku-5-5","au.anthropic.claude-haiku-5-5","jp.anthropic.claude-haiku-5-5","us.anthropic.claude-opus-5","anthropic.claude-sonnet-5","us.anthropic.claude-fable-5-1"])
def test_unverified_aws_prices_stay_unknown(model):
 assert pricing.price_for_full(model) is None

def test_mantle_grok_current_route_and_price(monkeypatch):
 import chats
 monkeypatch.setattr(chats,"_bedrock_api_key",lambda **kwargs:"test")
 kwargs=chats._resolve_model_kwargs("xai.grok-4.6",{"provider":"bedrock","bedrock_mode":"mantle","aws_region":"us-west-2"})
 assert kwargs["wire_api"]=="responses"
 assert pricing.price_for_full("xai.grok-4.6")== (2.2,6.6,.55,2.2)
 assert pricing.price_for_full("global.xai.grok-4.6")== (2,6,.5,2)


def test_muse_ember_and_gpt6_cyber_long_context_tiers():
 import pricing
 assert pricing.long_context_multipliers("muse-ember-1.0", 200_000) is None
 assert pricing.long_context_multipliers("muse-ember-1.0", 200_001) == (3.0, 3.0)
 assert pricing.long_context_multipliers("muse-spark-1.3", 900_000) is None
 assert pricing.long_context_multipliers("gpt-6-cyber", 272_001) == (2.0, 1.5)
 # Ember over the cliff: $0.30 in / $1.50 out per 1M.
 assert abs(pricing.estimate_usd("muse-ember-1.0", prompt_tokens=300_000, completion_tokens=10_000) - 0.105) < 1e-9
 assert abs(pricing.estimate_usd("muse-ember-1.0", prompt_tokens=100_000, completion_tokens=10_000) - 0.015) < 1e-9


def test_helium_minimal_route():
    import chats
    route = {"model": "gemini-helium", "provider": "gemini", "reasoning_effort": "minimal"}
    assert chats.normalize_model_route(route) == route
    assert "Minimal" in chats._model_route_notice_label(route)
