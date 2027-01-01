"""Chat metadata + UI event log + multi-turn agent runner."""

from __future__ import annotations

import asyncio
import hashlib
import json
import inspect
import os
import re
import shutil
import uuid
from collections import OrderedDict, deque
from collections.abc import Iterable, Iterator
from itertools import islice
from pathlib import Path
from threading import Lock
from typing import Any, BinaryIO, Callable

from caveman_prompt import CAVEMAN_INSTRUCTION
from grants import GrantStore
from regeneration import RetryDraft, recover_retry
from paths import (
    CHAT_GROUPS_FILE,
    CHATS_DIR,
    MODEL,
    SESSIONS_MEMORY_DIR,
    WORKSPACE,
    atomic_write_json,
    atomic_write_text,
    chat_meta_path,
    chat_ui_log_path,
    ensure_dirs,
    now_ts,
    read_json,
    safe_id,
)
from settings_store import load_settings
from pricing import estimate_usd, long_context_multipliers

OnEvent = Callable[[str, dict[str, Any]], None]

PINNED_CONTEXT_MAX_CHARS = 4_000
CHAT_GROUP_NAME_MAX_CHARS = 80
_UNSET = object()


def _normalize_group_name(value: Any) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()[:CHAT_GROUP_NAME_MAX_CHARS]


def list_chat_groups() -> list[dict[str, str]]:
    """Return valid workspace chat groups in their persisted display order."""
    ensure_dirs()
    raw = read_json(CHAT_GROUPS_FILE, [])
    if not isinstance(raw, list):
        return []
    groups: list[dict[str, str]] = []
    seen_ids: set[str] = set()
    seen_names: set[str] = set()
    for candidate in raw:
        if not isinstance(candidate, dict):
            continue
        group_id = str(candidate.get("id") or "").strip()
        name = _normalize_group_name(candidate.get("name"))
        try:
            from paths import safe_id

            safe_id(group_id, kind="group_id")
        except ValueError:
            continue
        folded = name.casefold()
        if not name or group_id in seen_ids or folded in seen_names:
            continue
        seen_ids.add(group_id)
        seen_names.add(folded)
        groups.append({"id": group_id, "name": name})
    return groups


def create_chat_group(name: str) -> dict[str, str]:
    normalized = _normalize_group_name(name)
    if not normalized:
        raise ValueError("Group name cannot be empty")
    groups = list_chat_groups()
    if any(group["name"].casefold() == normalized.casefold() for group in groups):
        raise ValueError("A group with this name already exists")
    group = {"id": f"group_{uuid.uuid4().hex[:12]}", "name": normalized}
    atomic_write_json(CHAT_GROUPS_FILE, [*groups, group])
    return group


def rename_chat_group(group_id: str, name: str) -> dict[str, str]:
    from paths import safe_id

    safe_id(group_id, kind="group_id")
    normalized = _normalize_group_name(name)
    if not normalized:
        raise ValueError("Group name cannot be empty")
    groups = list_chat_groups()
    if not any(group["id"] == group_id for group in groups):
        raise KeyError(group_id)
    if any(
        group["id"] != group_id and group["name"].casefold() == normalized.casefold()
        for group in groups
    ):
        raise ValueError("A group with this name already exists")
    updated = [
        {**group, "name": normalized} if group["id"] == group_id else group
        for group in groups
    ]
    atomic_write_json(CHAT_GROUPS_FILE, updated)
    return next(group for group in updated if group["id"] == group_id)


def reorder_chat_groups(group_ids: list[str]) -> list[dict[str, str]]:
    from paths import safe_id

    if len(group_ids) != len(set(group_ids)):
        raise ValueError("Group order contains duplicates")
    for group_id in group_ids:
        safe_id(group_id, kind="group_id")
    groups = list_chat_groups()
    current_ids = {group["id"] for group in groups}
    if set(group_ids) != current_ids:
        raise ValueError("Group order must contain every group exactly once")
    by_id = {group["id"]: group for group in groups}
    ordered = [by_id[group_id] for group_id in group_ids]
    atomic_write_json(CHAT_GROUPS_FILE, ordered)
    return ordered


def delete_chat_group(group_id: str) -> dict[str, int]:
    """Archive members and clear membership before removing a group."""
    from paths import safe_id

    safe_id(group_id, kind="group_id")
    groups = list_chat_groups()
    if not any(group["id"] == group_id for group in groups):
        raise KeyError(group_id)
    affected = 0
    for meta in list_chats():
        if meta.get("group_id") == group_id:
            patch_chat(str(meta["id"]), archived=True, group_id=None)
            affected += 1
    atomic_write_json(
        CHAT_GROUPS_FILE,
        [group for group in groups if group["id"] != group_id],
    )
    return {"archived_chats": affected}

# UI Plan is the sole owner of the plan lifecycle. The core library exposes
# these tools by default so headless agents can opt into planning, but exposing
# them in Act/Goal lets the model silently enter PLAN and later surprise the
# user with a plan-approval prompt even though the Plan tab was never selected.
_PLAN_ONLY_TOOL_NAMES = frozenset({
    "write_plan",
    "enter_plan_mode",
    "exit_plan_mode",
})


def _plan_approval_for_ui_mode(mode: str, callback: Any) -> Any:
    """Bind human plan approval only to an explicitly selected UI Plan run."""
    return callback if mode == "read_only" else None


def _restrict_plan_tools_to_ui_mode(agent: Any, mode: str) -> None:
    """Expose the plan lifecycle only when the host selected UI Plan.

    Remove the registrations, rather than merely denying calls, so native tool
    schemas and tool discovery cannot encourage the model to enter Plan from
    Act, Goal, or Full access. ``set_active_tools`` is also updated as a
    compatibility fallback for registry implementations without a mutable
    ``tools`` mapping.
    """
    if mode == "read_only":
        return

    registry = getattr(agent, "tools", None)
    if registry is None:
        return

    # A custom Architect/Ask persona may independently request the core PLAN
    # permission mode. UI mode remains authoritative in this host; otherwise
    # removing exit_plan_mode would strand the run behind a gate it cannot exit.
    default_permission = getattr(agent, "_default_permission_mode", None)
    default_permission_value = getattr(default_permission, "value", default_permission)
    if default_permission_value == "plan":
        agent._default_permission_mode = None  # type: ignore[attr-defined]  # noqa: SLF001

    registered = getattr(registry, "tools", None)
    if isinstance(registered, dict):
        for name in _PLAN_ONLY_TOOL_NAMES:
            registered.pop(name, None)
        if hasattr(registry, "_description_cache"):
            registry._description_cache = None  # noqa: SLF001

    active_names_fn = getattr(registry, "active_tool_names", None)
    set_active_tools = getattr(registry, "set_active_tools", None)
    list_registered = getattr(registry, "list_registered", None)
    if callable(set_active_tools):
        active = active_names_fn() if callable(active_names_fn) else None
        if active is None and callable(list_registered):
            active = {
                str(getattr(tool, "name", ""))
                for tool in list_registered()
                if getattr(tool, "name", None)
            }
        if active is not None:
            set_active_tools(set(active) - _PLAN_ONLY_TOOL_NAMES)

# Providers that map 1:1 to a clawagents builtin profile. Selecting one in
# settings (without an explicit model) routes model+key resolution through
# that profile instead of the ambient PROVIDER/env defaults.
_PROFILE_PROVIDERS = frozenset({"openai", "gemini", "anthropic", "ollama", "bedrock"})
_MODEL_ROUTE_KEYS = (
    "provider",
    "model",
    "reasoning_effort",
    "bedrock_mode",
    "aws_region",
    "aws_profile",
    "wire_api",
    "fast_mode",
)
_MODEL_ROUTE_PROVIDERS = frozenset(
    {"auto", "openai", "anthropic", "gemini", "bedrock", "ollama", "xai", "meta"}
)
_REASONING_EFFORTS = frozenset({"", "none", "minimal", "low", "medium", "high", "xhigh", "max"})


class MantleKeyMissingError(RuntimeError):
    """Mantle route selected with no Bedrock/Mantle API key available."""


def _bedrock_api_key(*, mantle: bool = False) -> str:
    """Gateway / Mantle token for OpenAI-compatible Bedrock proxies.

    Mantle must not fall back to ``OPENAI_API_KEY`` nor to the ``"bedrock"``
    placeholder — both yield ``invalid bearer token`` (401) against
    bedrock-mantle hosts, which reads like a bad key rather than a missing one.
    Returns ``""`` for Mantle when no Bedrock key exists so the caller can say
    so plainly. BAG / LiteLLM still allows OpenAI-key fallback (common local
    setup) and still accepts the placeholder.
    """
    try:
        from spawn_secrets import get_secret

        key = get_secret("BEDROCK_API_KEY") or get_secret("MANTLE_API_KEY")
        if key:
            return key
        if not mantle:
            return get_secret("OPENAI_API_KEY") or "bedrock"
        return ""
    except Exception:  # noqa: BLE001
        key = (
            (os.environ.get("BEDROCK_API_KEY") or "").strip()
            or (os.environ.get("MANTLE_API_KEY") or "").strip()
        )
        if key:
            return key
        if not mantle:
            return (os.environ.get("OPENAI_API_KEY") or "").strip() or "bedrock"
        return ""


def _apply_aws_settings(settings: dict[str, Any], *, active: bool = True) -> None:
    """Push or clear region/profile in env for native Bedrock.

    When ``active`` is False (provider left Bedrock), clear keys this helper
    previously set so later subprocesses do not inherit stale AWS credentials.
    """
    if not active:
        for key in ("AWS_REGION", "AWS_DEFAULT_REGION", "AWS_PROFILE"):
            # Only drop values that match current settings — do not clobber a
            # user-exported shell profile unrelated to ClawAgents Settings.
            wanted = ""
            if key in ("AWS_REGION", "AWS_DEFAULT_REGION"):
                wanted = str(settings.get("aws_region") or "").strip()
            elif key == "AWS_PROFILE":
                wanted = str(settings.get("aws_profile") or "").strip()
            if wanted and os.environ.get(key) == wanted:
                os.environ.pop(key, None)
        return
    region = str(settings.get("aws_region") or "").strip()
    if region:
        os.environ["AWS_REGION"] = region
        os.environ.setdefault("AWS_DEFAULT_REGION", region)
    profile = str(settings.get("aws_profile") or "").strip()
    if profile:
        os.environ["AWS_PROFILE"] = profile
    elif "AWS_PROFILE" in os.environ and not profile:
        # Settings cleared the profile — drop the process override.
        os.environ.pop("AWS_PROFILE", None)


# Host appends editor snippets under this marker (see webviewProvider.runTask).
_EDITOR_CONTEXT_MARK = "\n\n---\nEditor context:\n"


def display_user_text(content: str) -> str:
    """User-visible text only — strip auto-injected editor context from the bubble."""
    text = content or ""
    idx = text.find(_EDITOR_CONTEXT_MARK)
    if idx >= 0:
        return text[:idx].rstrip()
    return text


def _title_from_text(text: str) -> str:
    visible = display_user_text(text)
    line = visible.strip().splitlines()[0] if visible else "New chat"
    line = re.sub(r"\s+", " ", line)[:60]
    return line or "New chat"


_GPT6_MEDIA_TOKENS: frozenset[str] = frozenset(
    {"audio", "realtime", "transcribe", "tts", "image"}
)


def _bare_gpt6_model(model: str) -> str:
    bare = (model or "").strip().lower()
    for prefix in ("openai.", "azure.", "mantle."):
        if bare.startswith(prefix):
            bare = bare[len(prefix) :]
            break
    return bare


def _is_gpt6_reasoning_model(model: str) -> bool:
    """True for GPT-6+ OpenAI reasoning models (incl. 6.1/6.2 and -healthcare variants)."""
    bare = _bare_gpt6_model(model)
    if not bare.startswith(("gpt-6-", "gpt-6.")):
        return False
    return set(re.split(r"[-_./]", bare)).isdisjoint(_GPT6_MEDIA_TOKENS)


def _openai_model_rejects_none_effort(model: str) -> bool:
    """True for GPT-6+ reasoning models whose minimum accepted reasoning effort is ``low``."""
    bare = _bare_gpt6_model(model)
    if not _is_gpt6_reasoning_model(bare):
        return False
    return not bare.startswith(("gpt-6-sol", "gpt-6-luna", "gpt-6.1-terra"))


def _apply_openai_compat_guard(llm: Any) -> Any:
    """Guard GPT-6.2+ models against older clawagents wheels that still send temperature.

    Older ``clawagents`` releases (<=6.20.102) enumerate individual GPT-6 IDs in
    ``openai_model_rejects_temperature`` and omit ``gpt-6.2-*`` (including
    ``-healthcare`` variants), which causes OpenAI to return HTTP 400
    ``Unsupported parameter: 'temperature' is not supported with this model.``
    Clearing ``_temperature`` on the provider instance — and resetting it before
    each ``chat()`` call so empty-response retry bumps cannot re-introduce it —
    makes ``_with_temperature`` omit the field without waiting for a core upgrade.
    """
    if llm is None:
        return llm
    model = str(getattr(llm, "model", "") or "").strip()
    if not _is_gpt6_reasoning_model(model):
        return llm
    already_handled = False
    try:
        from clawagents.providers.llm import openai_model_rejects_temperature

        already_handled = bool(openai_model_rejects_temperature(model))
    except (ImportError, AttributeError):
        already_handled = False
    if not already_handled and hasattr(llm, "_temperature"):
        llm._temperature = None
        orig_chat = getattr(llm, "chat", None)
        if callable(orig_chat) and not getattr(orig_chat, "_claw_temp_guarded", False):
            if inspect.iscoroutinefunction(orig_chat):
                async def _guarded_chat(*args: Any, **kwargs: Any) -> Any:
                    llm._temperature = None
                    return await orig_chat(*args, **kwargs)
            else:
                def _guarded_chat(*args: Any, **kwargs: Any) -> Any:  # type: ignore[misc]
                    llm._temperature = None
                    return orig_chat(*args, **kwargs)
            _guarded_chat._claw_temp_guarded = True  # type: ignore[attr-defined]
            llm.chat = _guarded_chat
    effort = getattr(llm, "_reasoning_effort", None)
    if effort in ("none", "minimal") and _openai_model_rejects_none_effort(model):
        llm._reasoning_effort = "low"
    max_tokens = getattr(llm, "_max_tokens", None)
    if isinstance(max_tokens, int) and max_tokens > 128_000 and not already_handled:
        llm._max_tokens = 128_000
    return llm


def _requires_responses_for_tools(model: str, provider: str) -> bool:
    """Direct OpenAI GPT-6.2+ Astra/Sol, GPT-6.1 Sol/Terra, and GPT-6 Astra use tools via Responses."""
    if provider.strip().lower() not in {"auto", "openai", "profile:openai"}:
        return False
    raw = model.strip().lower()
    if raw.startswith(("openai.", "azure.", "mantle.")):
        return False
    return _is_gpt6_reasoning_model(raw) and not raw.startswith(("gpt-6-sol", "gpt-6-luna"))


def _supports_direct_openai_fast(model: str, provider: str, base_url: str = "") -> bool:
    if provider.strip().lower() not in {"auto", "openai", "profile:openai"}:
        return False
    endpoint = base_url.strip().rstrip("/").lower()
    if endpoint and endpoint != "https://api.openai.com/v1":
        return False
    return bool(re.fullmatch(
        r"(?:gpt-6-(?:astra|sol|luna)|gpt-6\.1-(?:sol|terra)|gpt-6\.2-(?:astra|sol)|gpt-6\.3-astra|gpt-5\.6(?:-(?:sol|terra|luna))?)"
        r"(?:-\d{4}-\d{2}-\d{2})?", model.strip().lower(),
    ))


def _supports_direct_anthropic_fast(model: str, provider: str, base_url: str = "") -> bool:
    if provider.strip().lower() not in {"auto", "anthropic", "profile:anthropic"}:
        return False
    endpoint = base_url.strip().rstrip("/").lower()
    if endpoint and endpoint not in {"https://api.anthropic.com", "https://api.anthropic.com/v1"}:
        return False
    normalized = model.strip().lower().replace("_", "-")
    return bool(re.fullmatch(
        r"claude-(?:fable-5[.-]2|mythos-5[.-]2|opus-5[.-]5|opus-5)(?:-\d{8})?",
        normalized,
    ))


def _supports_direct_fast_mode(model: str, provider: str, base_url: str = "") -> bool:
    return (
        _supports_direct_openai_fast(model, provider, base_url)
        or _supports_direct_anthropic_fast(model, provider, base_url)
    )


def normalize_model_route(value: Any) -> dict[str, Any] | None:
    """Validate a non-secret per-chat model route."""
    if not isinstance(value, dict):
        return None
    provider = str(value.get("provider") or "auto").strip().lower()
    if provider not in _MODEL_ROUTE_PROVIDERS and not re.fullmatch(
        r"profile:[A-Za-z0-9._-]+", provider
    ):
        return None
    model = str(value.get("model") or "").strip()[:256]
    effort = str(value.get("reasoning_effort") or "").strip().lower()
    if effort not in _REASONING_EFFORTS:
        effort = ""
    mode = str(value.get("bedrock_mode") or "").strip().lower()
    if mode not in {"", "iam", "mantle", "bag"}:
        mode = ""
    route: dict[str, Any] = {
        "provider": provider,
        "model": model,
        # Keep the empty value: it intentionally clears an OpenAI default
        # effort when a thread switches to a provider that has no effort knob.
        "reasoning_effort": effort,
    }
    if "fast_mode" in value:
        route["fast_mode"] = value.get("fast_mode") is True and _supports_direct_fast_mode(model, provider)
    if mode:
        route["bedrock_mode"] = mode
    for key, limit in (("aws_region", 128), ("aws_profile", 256), ("wire_api", 64)):
        text = str(value.get(key) or "").strip()[:limit]
        if text:
            route[key] = text
    if _requires_responses_for_tools(model, provider):
        route["wire_api"] = "responses"
    return route


def model_route_from_settings(
    settings: dict[str, Any], *, model: str | None = None
) -> dict[str, Any]:
    source = {key: settings[key] for key in _MODEL_ROUTE_KEYS if key in settings}
    if model and model != "default":
        source["model"] = model
    return normalize_model_route(source) or {"provider": "auto", "model": ""}


def _model_route_notice_label(route: dict[str, Any] | None) -> str:
    """Human-readable model route for a durable transcript notice."""
    clean = normalize_model_route(route) or {"provider": "auto", "model": ""}
    provider = str(clean.get("provider") or "auto")
    labels = {
        "auto": "Auto",
        "openai": "OpenAI",
        "anthropic": "Anthropic",
        "gemini": "Google Gemini",
        "bedrock": "AWS Bedrock",
        "ollama": "Ollama",
        "xai": "xAI",
        "meta": "Meta (Glimmer)",
    }
    if provider == "bedrock":
        mode = str(clean.get("bedrock_mode") or "").lower()
        provider = {
            "iam": "AWS Bedrock (IAM)",
            "mantle": "AWS Bedrock Mantle",
            "bag": "AWS Bedrock Gateway",
        }.get(mode, "AWS Bedrock")
    else:
        provider = labels.get(provider, provider)
    model = str(clean.get("model") or "default")
    effort = str(clean.get("reasoning_effort") or "").lower()
    effort_label = {
        "minimal": "Minimal",
        "low": "Light",
        "medium": "Medium",
        "high": "High",
        "xhigh": "Extra High",
        "max": "Max",
        "none": "None",
    }.get(effort, "")
    return " · ".join(part for part in (provider, model, effort_label, "Fast" if clean.get("fast_mode") else "") if part)


def _model_route_notice_changed(
    previous: dict[str, Any] | None, current: dict[str, Any] | None
) -> bool:
    """Only announce choices users can see in the model capsule."""
    before = normalize_model_route(previous) or {"provider": "auto", "model": ""}
    after = normalize_model_route(current) or {"provider": "auto", "model": ""}
    return any(
        before.get(key, "") != after.get(key, "")
        for key in ("provider", "model", "reasoning_effort", "bedrock_mode", "fast_mode")
    )


def settings_with_model_route(
    settings: dict[str, Any], route: dict[str, Any] | None
) -> dict[str, Any]:
    """Overlay a chat route while preserving global endpoint and credentials."""
    clean = normalize_model_route(route)
    if not clean:
        return dict(settings)
    merged = dict(settings)
    # A pre-Fast conversation has no Fast choice; it must remain off even if
    # the workspace default is later changed.
    merged["fast_mode"] = clean.get("fast_mode") is True
    for key in _MODEL_ROUTE_KEYS:
        if key in clean:
            merged[key] = clean[key]
    # Shared proxy settings belong to their provider, especially when a chat
    # switches between a private Meta endpoint and a keyed OpenAI route.
    from meta_provider import is_meta_model, meta_base_url

    from gemma_provider import GEMMA_PROFILE, gemma_base_url, is_gemma_model
    target = str(merged.get("provider") or "auto")
    if target == "auto" and is_gemma_model(merged.get("model")):
        target = merged["provider"] = GEMMA_PROFILE
    if str(settings.get("provider")) == GEMMA_PROFILE and target != GEMMA_PROFILE:
        merged["base_url"] = ""
        merged["trust_custom_base_url"] = False
    if target == "profile:meta" or (target == "auto" and is_meta_model(str(merged.get("model") or ""))):
        target = merged["provider"] = "meta"
    original = str(settings.get("provider") or "auto")
    if target == "meta" and original != "meta":
        endpoint = meta_base_url()
        merged["trust_custom_base_url"] = bool(
            settings.get("trust_custom_base_url")
            and str(settings.get("base_url") or "").rstrip("/") == endpoint
        )
        merged["base_url"] = endpoint
    elif target == "meta" and not merged.get("base_url"):
        merged["base_url"] = meta_base_url()
        merged["trust_custom_base_url"] = False
    elif original in {"meta", "profile:meta"} and target != "meta":
        merged["base_url"] = ""
        merged["trust_custom_base_url"] = False
    if target == GEMMA_PROFILE and original != GEMMA_PROFILE:
        endpoint = gemma_base_url()
        merged["base_url"] = endpoint
        merged["trust_custom_base_url"] = bool(settings.get("trust_custom_base_url") and str(settings.get("base_url") or "").rstrip("/") == endpoint)
    elif target == GEMMA_PROFILE and not merged.get("base_url"):
        merged["base_url"] = gemma_base_url()
        merged["trust_custom_base_url"] = False
    # Clear leftover local/gateway base_url when switching a thread away from
    # Bedrock, Ollama, or Gemma to another provider, or when switching Bedrock
    # from Mantle/BAG to native IAM.
    cur_base = str(merged.get("base_url") or "").strip().rstrip("/")
    gemma_default = gemma_base_url().rstrip("/")
    if target != GEMMA_PROFILE and cur_base and cur_base == gemma_default:
        merged["base_url"] = ""
        merged["trust_custom_base_url"] = False
    if original == "ollama" and target != "ollama" and cur_base in {
        "http://localhost:11434/v1",
        "http://127.0.0.1:11434/v1",
    }:
        merged["base_url"] = ""
        merged["trust_custom_base_url"] = False
    if original == "bedrock" and target not in {"bedrock", "auto"}:
        if "bedrock-mantle." in cur_base or cur_base.endswith("/api/v1"):
            merged["base_url"] = ""
            merged["trust_custom_base_url"] = False
    if target == "bedrock":
        t_mode = str(merged.get("bedrock_mode") or "iam").strip().lower()
        o_mode = str(settings.get("bedrock_mode") or "iam").strip().lower()
        if t_mode == "iam" and (
            o_mode in {"mantle", "bag"} or "bedrock-mantle." in cur_base
        ):
            merged["base_url"] = ""
            merged["trust_custom_base_url"] = False
    return merged



def _migrate_model_route(meta: dict[str, Any], path: Path) -> dict[str, Any]:
    """Drop legacy per-chat transport fields without changing chat recency."""
    route = normalize_model_route(meta.get("model_route"))
    if not route:
        route = model_route_from_settings(load_settings())
    if meta.get("model_route") == route:
        return meta
    migrated = dict(meta)
    migrated["model_route"] = route
    try:
        atomic_write_json(path, migrated)
    except OSError:
        pass
    return migrated


def list_chats() -> list[dict[str, Any]]:
    ensure_dirs()
    chats: list[dict[str, Any]] = []
    for path in CHATS_DIR.glob("*.json"):
        meta = read_json(path, None)
        if isinstance(meta, dict) and meta.get("id"):
            meta = _migrate_model_route(meta, path)
            meta.setdefault("pinned", False)
            meta.setdefault("archived", False)
            chats.append(meta)
    chats.sort(
        key=lambda c: (
            not bool(c.get("archived")),
            bool(c.get("pinned")),
            float(c.get("updated_at") or 0),
        ),
        reverse=True,
    )
    return chats


def get_chat(chat_id: str) -> dict[str, Any] | None:
    try:
        path = chat_meta_path(chat_id)
    except ValueError:
        return None
    meta = read_json(path, None)
    if not isinstance(meta, dict):
        return None
    recover_retry(chat_id)
    meta = _ensure_session_cost(meta)
    return _migrate_model_route(meta, path)


def get_chat_meta(chat_id: str) -> dict[str, Any] | None:
    """Return chat metadata plus an O(1) indication of persisted UI events.

    This deliberately avoids ``read_ui_events_page``: callers that only need
    to know whether a conversation is blank should not scan and parse its
    entire JSONL transcript just to request ``tail=1``.
    """
    try:
        meta_path = chat_meta_path(chat_id)
    except ValueError:
        return None
    meta = read_json(meta_path, None)
    if not isinstance(meta, dict):
        return None
    # Keep the lightweight path behaviourally aligned with ``get_chat``.
    # Otherwise an empty legacy conversation can be reused without receiving
    # the workspace's current model route.
    meta = _migrate_model_route(meta, meta_path)
    try:
        stat = chat_ui_log_path(chat_id).stat()
        has_ui_events = stat.st_size > 0
        revision = ":".join(map(str, _log_revision(stat)))
    except FileNotFoundError:
        has_ui_events = False
        revision = "empty"
    except OSError:
        # Be conservative: an unreadable log must never make an existing
        # conversation look empty and therefore eligible for reuse.
        has_ui_events = True
        revision = None
    return {**meta, "has_ui_events": has_ui_events, "events_revision": revision}


def _cost_events(chat_id: str) -> Iterator[dict[str, Any]]:
    try:
        with chat_ui_log_path(chat_id).open("rb") as stream:
            # Most lines are tool and assistant output. Only decode potential
            # done events, including escaped names from older serializers.
            yield from _log_events(line for line in stream if b'"done"' in line or b'\\u' in line)
    except FileNotFoundError:
        return


def _ensure_session_cost(meta: dict[str, Any]) -> dict[str, Any]:
    """Backfill session_cost_usd from UI done-events when missing (pre-0.4.6 chats)."""
    if "session_cost_usd" in meta and meta.get("session_cost_usd") is not None:
        return meta
    chat_id = str(meta.get("id") or "")
    if not chat_id:
        return meta
    settings = load_settings()
    route = normalize_model_route(meta.get("model_route"))
    effective_settings = settings_with_model_route(settings, route)
    model_id = str(effective_settings.get("model") or MODEL or "")
    provider_id = str(effective_settings.get("provider") or "")
    cost = 0.0
    prompt_n = 0
    completion_n = 0
    for ev in _cost_events(chat_id):
        if ev.get("kind") != "done":
            continue
        usage = ev.get("usage") if isinstance(ev.get("usage"), dict) else {}
        p = int(usage.get("prompt_tokens") or 0)
        c = int(usage.get("completion_tokens") or 0)
        cached = int(
            usage.get("cached_input_tokens")
            or usage.get("cache_read_tokens")
            or 0
        )
        created = int(usage.get("cache_creation_tokens") or 0)
        prompt_n += p
        completion_n += c
        # Prefer per-request estimates recorded at the time. Repricing the
        # cumulative prompt would overcharge runs crossing a context threshold.
        recorded = usage.get("run_cost_usd")
        if isinstance(recorded, (float, int)) and recorded >= 0:
            cost += recorded
            continue
        run = estimate_usd(
            str(usage.get("model") or model_id),
            prompt_tokens=p,
            completion_tokens=c,
            cached_input_tokens=cached,
            cache_creation_tokens=created,
            provider=str(usage.get("provider") or provider_id),
            fast_mode=usage.get("fast_mode") is True,
        )
        if run:
            cost += float(run)
    # Merge only the computed counters into the latest metadata after the scan.
    path = chat_meta_path(chat_id)
    latest = read_json(path, None)
    if isinstance(latest, dict):
        if latest.get("session_cost_usd") is not None:
            return latest
        meta = latest
    meta = dict(meta)
    meta["session_cost_usd"] = cost
    meta["session_prompt_tokens"] = prompt_n
    meta["session_completion_tokens"] = completion_n
    meta["session_total_tokens"] = prompt_n + completion_n
    try:
        if latest is not None:
            atomic_write_json(path, meta)
    except OSError:
        pass
    return meta


def create_chat(
    *,
    chat_id: str | None = None,
    title: str | None = None,
    mode: str = "auto",
    model_route: dict[str, Any] | None = None,
) -> dict[str, Any]:
    ensure_dirs()
    chat_id = chat_id or f"chat_{uuid.uuid4().hex[:12]}"
    # Validate early so callers get a clear error for injected ids.
    from paths import safe_id

    safe_id(chat_id, kind="chat_id")
    ts = now_ts()
    meta = {
        "id": chat_id,
        "title": title or "New chat",
        "mode": mode,
        "pinned": False,
        "archived": False,
        "created_at": ts,
        "updated_at": ts,
        "message_count": 0,
        "session_cost_usd": 0.0,
        "session_prompt_tokens": 0,
        "session_completion_tokens": 0,
        "session_total_tokens": 0,
        "pinned_context": "",
        "model_route": normalize_model_route(model_route)
        or model_route_from_settings(load_settings()),
    }
    atomic_write_json(chat_meta_path(chat_id), meta)
    return meta


def patch_chat(
    chat_id: str,
    *,
    group_id: Any = _UNSET,
    **fields: Any,
) -> dict[str, Any]:
    meta = get_chat(chat_id)
    if not meta:
        raise KeyError(chat_id)
    clean: dict[str, Any] = {}
    prior_route = normalize_model_route(meta.get("model_route"))
    if group_id is not _UNSET:
        if group_id is None:
            meta.pop("group_id", None)
        else:
            from paths import safe_id

            normalized_group_id = str(group_id).strip()
            safe_id(normalized_group_id, kind="group_id")
            if not any(group["id"] == normalized_group_id for group in list_chat_groups()):
                raise ValueError("Chat group not found")
            clean["group_id"] = normalized_group_id
    for k, v in fields.items():
        if v is None:
            continue
        if k == "title" and isinstance(v, str):
            clean[k] = re.sub(r"\s+", " ", v).strip()[:120] or "New chat"
        elif k in {"pinned", "archived"}:
            clean[k] = bool(v)
        elif k == "pinned_context" and isinstance(v, str):
            clean[k] = v.strip()[:PINNED_CONTEXT_MAX_CHARS].rstrip()
        elif k == "model_route":
            route = normalize_model_route(v)
            if route:
                clean[k] = route
        else:
            clean[k] = v
    meta.update(clean)
    meta["updated_at"] = now_ts()
    atomic_write_json(chat_meta_path(chat_id), meta)
    if (
        "model_route" in clean
        and _model_route_notice_changed(prior_route, clean["model_route"])
    ):
        append_ui_event(
            chat_id,
            {
                "kind": "model_change",
                "text": (
                    f"Model changed from {_model_route_notice_label(prior_route)} "
                    f"to {_model_route_notice_label(clean['model_route'])}."
                ),
            },
        )
    return meta


def read_conversation_pinned_context(chat_id: str) -> str:
    """Return the bounded add-on context owned by one conversation."""
    meta = get_chat(chat_id)
    if not meta:
        return ""
    value = meta.get("pinned_context")
    return str(value or "").strip()[:PINNED_CONTEXT_MAX_CHARS].rstrip()


def write_conversation_pinned_context(chat_id: str, text: str) -> str:
    """Persist add-on context in chat metadata and return the stored value."""
    stored = str(text or "").strip()[:PINNED_CONTEXT_MAX_CHARS].rstrip()
    patch_chat(chat_id, pinned_context=stored)
    return stored


def read_pinned_context_scope() -> dict[str, bool]:
    """Read dedicated scope state without coupling it to Settings autosave."""
    value = read_json(WORKSPACE / ".clawagents" / "pinned-context-scope.json", {})
    if not isinstance(value, dict):
        value = {}
    return {
        "all_conversations": bool(value.get("all_conversations", False)),
        "initialized": bool(value.get("initialized", False)),
    }


def write_pinned_context_scope(*, all_conversations: bool) -> dict[str, bool]:
    """Persist the explicit scope choice; local is the safe default."""
    value = {
        "all_conversations": bool(all_conversations),
        "initialized": True,
    }
    atomic_write_json(
        WORKSPACE / ".clawagents" / "pinned-context-scope.json",
        value,
    )
    return value


def effective_pinned_context(chat_id: str) -> str:
    """Resolve the context injected for a turn under the selected scope."""
    if read_pinned_context_scope()["all_conversations"]:
        try:
            from clawagents.memory.rules import read_pinned_context

            return read_pinned_context(str(WORKSPACE))
        except Exception:  # noqa: BLE001 - context is optional
            return ""
    return read_conversation_pinned_context(chat_id)


def apply_scoped_pinned_context(agent: Any, chat_id: str) -> None:
    """Make the selected conversation/global value override the legacy hook."""
    from clawagents.prompts import append_pinned_context

    existing_before_llm = getattr(agent, "before_llm", None)

    def _with_scoped_pinned_context(messages: list) -> list:
        current = existing_before_llm(messages) if existing_before_llm else messages
        return append_pinned_context(current, effective_pinned_context(chat_id))

    agent.before_llm = _with_scoped_pinned_context


def delete_chat(chat_id: str) -> None:
    try:
        chat_meta_path(chat_id).with_suffix(".timing.json").unlink(missing_ok=True)
        chat_meta_path(chat_id).unlink(missing_ok=True)
        chat_ui_log_path(chat_id).unlink(missing_ok=True)
    except ValueError:
        return
    mem = SESSIONS_MEMORY_DIR / f"{chat_id}.jsonl"
    try:
        # Only unlink memory if chat_id is a safe id (same rules as paths).
        from paths import safe_id

        safe_id(chat_id, kind="chat_id")
        mem.unlink(missing_ok=True)
    except ValueError:
        return


def _cleanup_fork_artifacts(chat_id: str) -> None:
    """Best-effort remove partial fork files after a failed copy."""
    try:
        chat_ui_log_path(chat_id).unlink(missing_ok=True)
    except (ValueError, OSError):
        pass
    try:
        from paths import safe_id

        safe_id(chat_id, kind="chat_id")
        (SESSIONS_MEMORY_DIR / f"{chat_id}.jsonl").unlink(missing_ok=True)
    except (ValueError, OSError):
        pass
    try:
        chat_meta_path(chat_id).unlink(missing_ok=True)
    except (ValueError, OSError):
        pass


def fork_chat(source_chat_id: str, *, title: str | None = None) -> dict[str, Any]:
    """Fork an existing conversation into a new chat with copied history and session memory.

    Raises ``RuntimeError`` if a source history/memory file exists but cannot be
    copied — never returns success with a missing history that still advertises
    the source ``message_count``.
    """
    source_meta = get_chat(source_chat_id)
    if not source_meta:
        raise KeyError(source_chat_id)

    new_chat_id = f"chat_{uuid.uuid4().hex[:12]}"
    from paths import safe_id

    safe_id(new_chat_id, kind="chat_id")

    ts = now_ts()
    base_title = str(source_meta.get("title") or "Chat").strip()
    if title:
        fork_title = title
    elif base_title.startswith("[Forked] "):
        fork_title = base_title
    elif base_title.endswith(" (Fork)"):
        fork_title = f"[Forked] {base_title[:-7]}"
    else:
        fork_title = f"[Forked] {base_title}"

    new_meta = dict(source_meta)
    new_meta["id"] = new_chat_id
    new_meta["title"] = fork_title
    new_meta["created_at"] = ts
    new_meta["updated_at"] = ts

    try:
        src_ui_log = chat_ui_log_path(source_chat_id)
        if src_ui_log.exists():
            shutil.copy2(src_ui_log, chat_ui_log_path(new_chat_id))
        elif int(new_meta.get("message_count") or 0) > 0:
            # Meta claimed history but the UI log is missing — don't advertise it.
            new_meta["message_count"] = 0

        src_mem = SESSIONS_MEMORY_DIR / f"{source_chat_id}.jsonl"
        if src_mem.exists():
            from paths import safe_id as _safe_id

            _safe_id(source_chat_id, kind="chat_id")
            shutil.copy2(src_mem, SESSIONS_MEMORY_DIR / f"{new_chat_id}.jsonl")
    except (ValueError, OSError) as e:
        _cleanup_fork_artifacts(new_chat_id)
        raise RuntimeError(f"Failed to copy chat data while forking: {e}") from e

    atomic_write_json(chat_meta_path(new_chat_id), new_meta)
    return new_meta


TOOL_UI_ARGS_MAX_CHARS = 4_000
TOOL_UI_OUTPUT_MAX_CHARS = 8_000


def _bounded_tool_args(value: Any) -> Any:
    """Keep useful tool arguments without letting one call dominate the UI log."""
    try:
        encoded = json.dumps(value, default=str, ensure_ascii=False)
    except (TypeError, ValueError):
        encoded = str(value)
    if len(encoded) <= TOOL_UI_ARGS_MAX_CHARS:
        return value
    return {
        "truncated": True,
        "preview": encoded[:TOOL_UI_ARGS_MAX_CHARS].rstrip() + "…",
    }


def append_tool_ui_event(
    chat_id: str,
    kind: str,
    payload: dict[str, Any],
    *,
    perceived_started_at: float | None = None,
    log_path: Path | None = None,
) -> float:
    """Persist the bounded subset required to reconstruct a tool card."""
    event: dict[str, Any] = {
        "kind": kind,
        "id": str(payload.get("call_id") or payload.get("id") or ""),
        "name": str(payload.get("name") or payload.get("tool_name") or "tool"),
    }
    if kind == "tool_started":
        event["args"] = _bounded_tool_args(payload.get("args") or {})
        if perceived_started_at is not None:
            event["perceived_started_at"] = perceived_started_at
    else:
        output = payload.get("output")
        if not str(output or "").strip():
            output = payload.get("error") or payload.get("reason") or ""
        event.update(
            {
                "success": bool(payload.get("success", True)),
                "mutation_success": payload.get("mutation_success"),
                "output": str(output or "")[:TOOL_UI_OUTPUT_MAX_CHARS],
            }
        )
    if log_path is not None:
        return append_ui_event(chat_id, event, log_path=log_path)
    return append_ui_event(chat_id, event)


def append_ui_event(chat_id: str, event: dict[str, Any], *, log_path: Path | None = None) -> float:
    ensure_dirs()
    path = log_path or chat_ui_log_path(chat_id)
    timestamp = now_ts()
    row = {"ts": timestamp, **event}
    payload = (json.dumps(row, default=str) + "\n").encode()
    with path.open("a+b") as stream:
        before = os.fstat(stream.fileno())
        # Never extend an index across an incomplete line.
        if before.st_size:
            stream.seek(before.st_size - 1)
        complete = not before.st_size or stream.read(1) == b"\n"
        stream.seek(0, os.SEEK_END)
        # A partial final row must not swallow the next valid event.
        stream.write(payload if complete else b"\n" + payload)
        stream.flush()
        after = os.fstat(stream.fileno())
        if complete and after.st_size == before.st_size + len(payload):
            _extend_indexes(path, before, after, row)
    return timestamp


def _log_events(stream: Iterable[bytes]) -> Iterator[dict[str, Any]]:
    """Use one definition of a valid event for restore, indexing and navigation."""
    decode = json.JSONDecoder().decode
    for line in stream:
        try:
            event = decode(line.decode("utf-8"))
        except (ValueError, RecursionError):
            # A partial write or corrupt line must not shift jump targets.
            continue
        if isinstance(event, dict):
            yield event


def read_ui_events(
    chat_id: str,
    *,
    offset: int | None = None,
    limit: int | None = None,
    tail: int | None = None,
) -> list[dict[str, Any]]:
    """Load all events, a bounded tail, or a slice from the start."""
    try:
        with chat_ui_log_path(chat_id).open("rb") as stream:
            events = _log_events(stream)
            if tail is not None and tail >= 0:
                return list(deque(events, maxlen=tail)) if tail else []
            start = max(0, int(offset or 0))
            stop = None if limit is None else start + max(0, int(limit))
            return list(islice(events, start, stop))
    except (OSError, ValueError):
        return []


DEFAULT_UI_EVENTS_TAIL = 400
_INDEX_STRIDE = 128
# Cache only byte offsets, never transcript content. Key by open file identity
# and revision so append, truncate and atomic replacement invalidate the index.
_PAGE_INDEX: OrderedDict[Path, tuple[os.stat_result, int, list[int]]] = OrderedDict()
_PAGE_LOCK = Lock()


def _log_revision(stat: os.stat_result) -> tuple[int, ...]:
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


# Keep previews separate from the page offsets. A large transcript can
# still use fast paging when its navigation list is too large to retain.
_PREVIEW_LIMIT = 4096
_PREVIEWS: OrderedDict[Path, tuple[tuple[int, ...], int, list[dict[str, Any]]]] = OrderedDict()


def _user_preview(index: int, event: dict[str, Any], limit: int) -> dict[str, Any]:
    text = " ".join(display_user_text(str(event.get("text") or "")).split())
    if len(text) > limit:
        text = text[:limit - 1].rstrip() + "…"
    return {"event_index": index, "text": text or "(empty message)", "ts": event.get("ts")}


def _remember_previews(path: Path, stream: BinaryIO, revision: tuple[int, ...],
                       limit: int, entries: list[dict[str, Any]]) -> None:
    if not 1 <= limit <= 180 or len(entries) > _PREVIEW_LIMIT:
        return
    if any(e["ts"] is not None and not isinstance(e["ts"], (int, float)) for e in entries):
        return
    if revision != _log_revision(os.fstat(stream.fileno())):
        return
    snapshot = [entry.copy() for entry in entries]
    with _PAGE_LOCK:
        _PREVIEWS[path] = (revision, limit, snapshot)
        _PREVIEWS.move_to_end(path)
        if len(_PREVIEWS) > 4:
            _PREVIEWS.popitem(last=False)


def _extend_indexes(path: Path, before: os.stat_result, after: os.stat_result,
                    event: dict[str, Any]) -> None:
    """Advance only the revision that immediately preceded our single append."""
    with _PAGE_LOCK:
        cached = _PAGE_INDEX.get(path)
        if not cached or _log_revision(cached[0]) != _log_revision(before):
            return
        _, total, offsets = cached
        if (total + 1) % _INDEX_STRIDE == 0:
            offsets = [*offsets, after.st_size]
        _PAGE_INDEX[path] = (after, total + 1, offsets)
        previews = _PREVIEWS.get(path)
        if not previews or previews[0] != _log_revision(before):
            return
        _, limit, entries = previews
        if event.get("kind") == "user":
            if len(entries) >= _PREVIEW_LIMIT or not isinstance(event.get("ts"), (int, float)):
                _PREVIEWS.pop(path)
                return
            entries = [*entries, _user_preview(total, event, limit)]
        _PREVIEWS[path] = (_log_revision(after), limit, entries)


def _read_page(stream: BinaryIO, path: Path, size: int, end: int | None) -> tuple[int, list[dict[str, Any]]]:
    stat = os.fstat(stream.fileno())
    with _PAGE_LOCK:
        cached = _PAGE_INDEX.get(path)
        if cached and _log_revision(cached[0]) == _log_revision(stat):
            _PAGE_INDEX.move_to_end(path)
        else:
            cached = None
    if cached:
        _, total, offsets = cached
        stop = total if end is None else min(end, total)
        start = max(0, stop - size)
        block, skip = divmod(start, _INDEX_STRIDE)
        stream.seek(offsets[block])
        return total, list(islice(_log_events(stream), skip, skip + stop - start))

    # First page after a write: count and retain the requested window in one
    # pass. Future requests seek to within one block of their first event.
    offsets = [0]
    page: deque[dict[str, Any]] = deque(maxlen=size)
    total = 0
    previews: list[dict[str, Any]] | None = [] if size and end is None else None
    for event in _log_events(stream):
        if previews is not None and event.get("kind") == "user":
            if len(previews) < _PREVIEW_LIMIT:
                previews.append(_user_preview(total, event, 180))
            else:
                previews = None
        if end is None or total < end:
            page.append(event)
        total += 1
        if total % _INDEX_STRIDE == 0:
            offsets.append(stream.tell())
    if previews is not None:
        _remember_previews(path, stream, _log_revision(stat), 180, previews)
    if _log_revision(os.fstat(stream.fileno())) == _log_revision(stat):
        with _PAGE_LOCK:
            _PAGE_INDEX[path] = (stat, total, offsets)
            _PAGE_INDEX.move_to_end(path)
            if len(_PAGE_INDEX) > 16:
                _PAGE_INDEX.popitem(last=False)
    return total, list(page)


def count_ui_events(chat_id: str) -> int:
    """Count valid events using the same index as the transcript."""
    try:
        path = chat_ui_log_path(chat_id)
        with path.open("rb") as stream:
            return _read_page(stream, path, 0, 0)[0]
    except (OSError, ValueError):
        return 0


def read_ui_events_page(
    chat_id: str,
    *,
    tail: int = DEFAULT_UI_EVENTS_TAIL,
    before: int | None = None,
    around: int | None = None,
) -> dict[str, Any]:
    """Return the last page, an exclusive before-page or a centred jump."""
    size = max(1, min(int(tail), 2000))
    end = None
    if around is not None:
        end = max(0, int(around) - size // 2) + size
    elif before is not None:
        end = max(0, int(before))
    try:
        path = chat_ui_log_path(chat_id)
        with path.open("rb") as stream:
            total, events = _read_page(stream, path, size, end)
    except (OSError, ValueError):
        total, events = 0, []
    start = max(0, (total if end is None else min(total, end)) - size)
    return {"events": events, "total": total, "offset": start, "has_more": start > 0}


def list_user_event_index(chat_id: str, *, preview_chars: int = 180) -> list[dict[str, Any]]:
    """Reuse navigation previews for unchanged logs, never exposing cached dicts."""
    try:
        path = chat_ui_log_path(chat_id)
        with path.open("rb") as stream:
            revision = _log_revision(os.fstat(stream.fileno()))
            with _PAGE_LOCK:
                cached = _PREVIEWS.get(path)
                if cached and cached[:2] == (revision, preview_chars):
                    _PREVIEWS.move_to_end(path)
                else:
                    cached = None
            if cached:
                return [entry.copy() for entry in cached[2]]
            entries = [
                _user_preview(i, event, preview_chars)
                for i, event in enumerate(_log_events(stream))
                if event.get("kind") == "user"
            ]
            _remember_previews(path, stream, revision, preview_chars, entries)
            return entries
    except (OSError, ValueError):
        return []


# Remember only a short query and its outcome per file. A failed substring
# cannot match after the user types more characters around it.
_SEARCH_RESULTS: OrderedDict[Path, tuple[tuple[int, ...], int | None, str, bool]] = OrderedDict()


def _ui_log_contains(chat_id: str, needle: str, *, max_bytes: int | None = None) -> bool:
    """Stream the entire transcript unless the caller explicitly limits the byte range."""
    needle_l = needle.lower()
    try:
        path = chat_ui_log_path(chat_id)
        with path.open("r", encoding="utf-8", errors="replace") as f:
            revision = _log_revision(os.fstat(f.fileno()))
            with _PAGE_LOCK:
                cached = _SEARCH_RESULTS.get(path)
                if cached and cached[:2] == (revision, max_bytes):
                    _, _, previous, matched = cached
                    if (needle_l in previous if matched else previous in needle_l):
                        _SEARCH_RESULTS.move_to_end(path)
                        return matched
            read = 0
            found = False
            decode = json.JSONDecoder().decode
            for line in f:
                if max_bytes is not None:
                    read += len(line) if line.isascii() else len(line.encode("utf-8"))
                    if read > max_bytes:
                        break
                # An unescaped ASCII line can be rejected before parsing JSON.
                if line.isascii() and "\\" not in line and needle_l not in line.lower():
                    continue
                line = line.strip()
                if not line:
                    continue
                try:
                    ev = decode(line)
                except (ValueError, RecursionError):
                    text = line
                else:
                    if not isinstance(ev, dict):
                        continue
                    text = str(ev.get("text") or ev.get("content") or "")
                if needle_l in text.lower():
                    found = True
                    break
            if len(needle_l) <= 512 and revision == _log_revision(os.fstat(f.fileno())):
                with _PAGE_LOCK:
                    _SEARCH_RESULTS[path] = (revision, max_bytes, needle_l, found)
                    _SEARCH_RESULTS.move_to_end(path)
                    if len(_SEARCH_RESULTS) > 256:
                        _SEARCH_RESULTS.popitem(last=False)
            return found
    except (OSError, ValueError):
        return False


def search_chats(
    query: str,
    *,
    max_chats: int | None = None,
    max_hits: int = 50,
) -> list[dict[str, Any]]:
    q = query.lower().strip()
    if not q:
        return list_chats()[:max_hits]
    hits: list[dict[str, Any]] = []
    candidates = list_chats()
    if max_chats is not None:
        candidates = candidates[:max(1, max_chats)]
    for meta in candidates:
        blob = (meta.get("title") or "").lower()
        if q in blob or _ui_log_contains(str(meta["id"]), q):
            hits.append(meta)
        if len(hits) >= max(1, max_hits):
            break
    return hits


# Cap so a long abandoned branch cannot dominate the restored context.
_BRANCH_SUMMARY_MAX_ITEMS = 6
_BRANCH_SUMMARY_SNIPPET = 240


def summarize_abandoned_branch(dropped: list[dict[str, Any]]) -> str:
    """One note describing the attempt a rewind is throwing away.

    Rewind restores files and truncates the transcript, so everything the
    failed attempt learned is lost — the agent then re-derives it and often
    re-attempts the same thing. A short "tried X, it failed because Y" note
    carried back into the surviving branch removes that loop.

    Deliberately extractive rather than LLM-summarized: a rewind should be
    instant and free, and must not acquire a new failure mode (or cost) in a
    recovery path. Returns "" when there is nothing worth saying.
    """
    asks: list[str] = []
    outcomes: list[str] = []
    failures: list[str] = []
    for ev in dropped:
        kind = str(ev.get("kind") or "")
        text = str(ev.get("text") or "").strip()
        if not text:
            continue
        snippet = " ".join(text.split())[:_BRANCH_SUMMARY_SNIPPET]
        if kind == "user":
            asks.append(snippet)
        elif kind == "assistant":
            outcomes.append(snippet)
        elif kind == "error":
            failures.append(snippet)

    if not (asks or outcomes or failures):
        return ""

    lines = ["Rewound past an earlier attempt. What it already established:"]
    if asks:
        lines.append(f"- Asked: {asks[0]}")
        if len(asks) > 1:
            lines.append(f"  (plus {len(asks) - 1} follow-up request(s))")
    for outcome in outcomes[-_BRANCH_SUMMARY_MAX_ITEMS:]:
        lines.append(f"- Result: {outcome}")
    for failure in failures[-_BRANCH_SUMMARY_MAX_ITEMS:]:
        lines.append(f"- FAILED: {failure}")
    lines.append(
        "Do not repeat the failed approach above without changing something; "
        "the files themselves have been restored."
    )
    return "\n".join(lines)


def truncate_to_prompt_index(
    chat_id: str,
    prompt_index: int,
    *,
    user_text: str = "",
    message_count: int | None = None,
    turn_id: str | None = None,
    validate_only: bool = False,
) -> dict[str, Any]:
    """Match a stable UI turn, or a unique legacy prompt. Never guess on duplicates."""
    safe_id(chat_id, kind="chat_id")
    events = read_ui_events(chat_id)
    users = [i for i, event in enumerate(events) if event.get("kind") == "user"]
    target = display_user_text(user_text).strip()
    if turn_id:
        matches = [i for i in users if events[i].get("turn_id") == turn_id]
    else:
        matches = [i for i in users if target and
                   display_user_text(str(events[i].get("text") or "")).strip() == target]
    if len(matches) != 1:
        raise ValueError("Cannot uniquely identify the original turn. History kept.")
    end = matches[0] + 1
    memory = SESSIONS_MEMORY_DIR / f"{chat_id}.jsonl"
    memory_text = None
    if memory.is_file() and memory.stat().st_size:
        lines = memory.read_text(encoding="utf-8").splitlines(keepends=True)
        # Count user turns, not assistant/tool rows. Compacted or incomplete
        # session memory cannot be safely aligned using a text prefix.
        positions = [i for i, line in enumerate(lines)
                     if line.strip() and json.loads(line).get("role") == "user"]
        if len(positions) != len(users):
            raise ValueError("Session memory and transcript no longer align. History kept.")
        pos = positions[users.index(matches[0])]
        memory_text = "".join(lines[:pos + 1])
    if validate_only:
        return {"ok": True}
    kept = events[:end]
    branch_note = summarize_abandoned_branch(events[end:])
    if branch_note:
        kept.append({"kind": "status", "text": branch_note, "branch_summary": True})
    atomic_write_text(chat_ui_log_path(chat_id), "".join(json.dumps(e) + "\n" for e in kept))
    if memory_text is not None:
        atomic_write_text(memory, memory_text)
    return {"ok": True, "chat_id": chat_id, "prompt_index": prompt_index,
            "kept_events": len(kept), "branch_summary": branch_note}


def _decide_by_mode(mode: str, file_path: str | None) -> str | None:
    if mode == "read_only":
        return "deny"
    if mode == "full_access":
        return "allow_once"
    if mode == "auto" and file_path:
        try:
            resolved = Path(file_path).resolve()
            root = WORKSPACE.resolve()
            if resolved == root or root in resolved.parents:
                return "allow_once"
        except OSError:
            pass
    return None


def build_augmented_task(chat_id: str, content: str, settings: dict[str, Any], *, memory: Path | None = None) -> str:
    """Augment the first user turn with workspace system prompt only.

    Project rules (CLAUDE.md / AGENTS.md / .clawagents/rules) are injected
    every LLM round via clawagents memory/rules — do not also wrap them into
    the user task (that caused double-injection and fade-after-compact).
    """
    mem_path = memory or SESSIONS_MEMORY_DIR / f"{chat_id}.jsonl"
    is_first = not mem_path.exists() or mem_path.stat().st_size == 0
    if not is_first:
        return content
    ws = (settings.get("workspace_system_prompt") or "").strip()
    if not ws:
        return content
    return f"<workspace_system_prompt>\n{ws}\n</workspace_system_prompt>\n\n{content}"


_STALE_TOOL_STOP_RE = re.compile(
    r"\n\n\[System\] (?:[^\n]*?(?:failed \d+ times|has now failed twice|"
    r"shell commands have run since the last file edit|"
    r"Progress checkpoint after \d+ inspection/planning calls)[\s\S]*)$"
)
_STALE_USER_NUDGE_PREFIXES = (
    "[System] Your last ",
    "[System] You are re-calling ",
    "[System] Run deadline approaching",
    "[System] Output limit reached",
    "[System] Summarize the tool results",
    "[System] Groundedness check",
)
_STALE_LOCK_CLAIM_RE = re.compile(
    r"(?:tool execution (?:is )?locked|entered\s+[\"']?answer-only[\"']?\s+mode|"
    r"stopped allowing shell or file tool calls|"
    r"start a new chat session[^\n]*resets the tool budget)",
    re.IGNORECASE,
)
_SESSION_UNLOCK_NOTE = (
    "\n\n[System Note: Tool execution is NOT locked across turns in this session. "
    "Each new user message starts a fresh turn with an unlocked tool budget "
    "(`execute`, file tools, etc. are active). Execute the user's request directly.]"
)


# Hold only revision metadata and a digest, never a second copy of session text.
_CLEAN_MEMORY: OrderedDict[Path, tuple[tuple[int, ...], bytes]] = OrderedDict()
_MEMORY_LOCK = Lock()


def sanitize_session_memory_file(chat_id: str, *, memory: Path | None = None) -> int:
    """Scrub prior-turn [System] stop/rethink directives and tool-lock claims from session JSONL."""
    from paths import safe_id

    ensure_dirs()
    cid = safe_id(chat_id, kind="chat_id")
    mem = memory or SESSIONS_MEMORY_DIR / f"{cid}.jsonl"
    try:
        with mem.open("rb") as stream:
            revision = _log_revision(os.fstat(stream.fileno()))
            with _MEMORY_LOCK:
                cached = _CLEAN_MEMORY.get(mem)
            if cached and cached[0] == revision:
                return 0
            raw = stream.read()
        start = 0
        if cached and cached[0][:2] == revision[:2] and cached[0][2] < len(raw):
            size = cached[0][2]
            if hashlib.sha256(memoryview(raw)[:size]).digest() == cached[1]:
                start = size
        lines = raw[start:].decode("utf-8").split("\n")
    except (OSError, UnicodeError):
        return 0
    changed = 0
    out_lines: list[str] = []
    for ln in lines:
        try:
            obj = json.loads(ln)
        except json.JSONDecodeError:
            out_lines.append(ln)
            continue
        if not isinstance(obj, dict):
            out_lines.append(ln)
            continue
        role = str(obj.get("role") or "")
        content = obj.get("content")
        if isinstance(content, str):
            new_content = content
            if role in ("tool", "user") and "\n\n[System] " in new_content:
                new_content = _STALE_TOOL_STOP_RE.sub("", new_content)
            if role == "user" and new_content.startswith(_STALE_USER_NUDGE_PREFIXES):
                new_content = (
                    "[System] (Prior turn checkpoint resolved — "
                    "new user turn has a fresh, unlocked tool budget.)"
                )
            elif (
                role == "assistant"
                and not obj.get("tool_calls_meta")
                and _STALE_LOCK_CLAIM_RE.search(new_content)
                and "[System Note: Tool execution is NOT locked" not in new_content
            ):
                new_content = new_content + _SESSION_UNLOCK_NOTE
            if new_content != content:
                obj = {**obj, "content": new_content}
                changed += 1
                out_lines.append(json.dumps(obj, ensure_ascii=False))
                continue
        out_lines.append(ln)
    try:
        if _log_revision(mem.stat()) != revision:
            return 0
        if changed:
            text = raw[:start].decode("utf-8") + "\n".join(out_lines)
            atomic_write_text(mem, text if text.endswith("\n") else text + "\n")
        elif raw.endswith(b"\n"):
            digest = hashlib.sha256(raw).digest()
            with _MEMORY_LOCK:
                _CLEAN_MEMORY[mem] = (revision, digest)
                _CLEAN_MEMORY.move_to_end(mem)
                if len(_CLEAN_MEMORY) > 64:
                    _CLEAN_MEMORY.popitem(last=False)
    except OSError:
        return 0
    return changed


async def unlock_chat(chat_id: str) -> dict[str, Any]:
    """Reset any persisted tool/invariant gates and scrub prior-turn stop directives."""
    from paths import safe_id

    ensure_dirs()
    cid = safe_id(chat_id, kind="chat_id")
    cleared_contract = False
    invariant_path = WORKSPACE / ".clawagents" / "act-invariants.json"
    if invariant_path.exists():
        try:
            invariant_path.unlink()
            cleared_contract = True
        except OSError:
            pass
    try:
        from clawagents.permissions.act_invariants import clear_contract

        clear_contract(None, WORKSPACE)
    except Exception:  # noqa: BLE001
        pass

    paused_goal = False
    try:
        from clawagents.goal import GoalPauseReason, GoalTracker

        gt = GoalTracker(WORKSPACE)
        if gt.is_active():
            gt.pause(GoalPauseReason.USER, "Unlocked via /unlock")
            paused_goal = True
    except Exception:  # noqa: BLE001
        pass

    scrubbed = sanitize_session_memory_file(cid)
    msg = (
        "🔓 Tool execution unlocked for this session — tool budget, loop counters, "
        "and invariant gates reset. You can continue in this chat."
    )
    append_ui_event(cid, {"kind": "status", "text": msg})
    return {
        "ok": True,
        "unlocked": True,
        "scrubbed_messages": scrubbed,
        "cleared_contract": cleared_contract,
        "paused_goal": paused_goal,
        "message": msg,
    }


def _compact_msg_chars(m: dict[str, Any]) -> int:
    c = m.get("content")
    n = len(c) if isinstance(c, str) else len(json.dumps(c, ensure_ascii=False))
    meta = m.get("tool_calls_meta")
    if meta:
        n += len(json.dumps(meta, ensure_ascii=False))
    return n


def _compact_trim_message(m: dict[str, Any], *, max_content: int) -> dict[str, Any]:
    out = dict(m)
    c = out.get("content")
    if isinstance(c, str) and len(c) > max_content:
        out["content"] = (
            c[:max_content]
            + f"\n…[compact truncated {len(c) - max_content} chars]"
        )
    meta = out.get("tool_calls_meta")
    if isinstance(meta, list):
        trimmed_meta = []
        for tc in meta:
            if not isinstance(tc, dict):
                trimmed_meta.append(tc)
                continue
            tc2 = dict(tc)
            args = tc2.get("arguments")
            if isinstance(args, str) and len(args) > max_content:
                tc2["arguments"] = args[:max_content] + "…"
            elif isinstance(args, dict):
                dumped = json.dumps(args, ensure_ascii=False)
                if len(dumped) > max_content:
                    tc2["arguments"] = dumped[:max_content] + "…"
            trimmed_meta.append(tc2)
        out["tool_calls_meta"] = trimmed_meta
    return out


def _compact_provider(model: str, settings: dict[str, Any]) -> Any:
    """Resolve the thread's provider without starting a second agent or its tools."""
    from clawagents.agent import _resolve_model
    from clawagents.provider_profiles import default_profile_for_model, resolve_provider_profile
    from url_trust import is_trusted_base_url

    base = str(settings.get("base_url") or "").strip()
    if base and not is_trusted_base_url(base) and not settings.get("trust_custom_base_url"):
        raise ValueError("The thread endpoint is not trusted")
    options = _resolve_model_kwargs(model, settings)
    profile = options.pop("profile", None)
    if not profile and not options.get("base_url"):
        profile = default_profile_for_model(model)
    if profile:
        resolved = resolve_provider_profile(
            profile, model=model, api_key=options.get("api_key"), base_url=options.get("base_url"),
        )
        options.update(
            model=resolved.model, provider=resolved.provider, api_key=resolved.api_key,
            base_url=resolved.base_url, api_version=resolved.api_version,
        )
    return _apply_openai_compat_guard(_resolve_model(streaming=False, **options))


async def compact_chat(chat_id: str) -> dict[str, Any]:
    """Manually compact session memory so the next turn starts lighter.

    The context meter shows *last LLM prompt tokens*, not session line count.
    A prior bug always rewrote history to 7 lines (head2+stub+tail4) and then
    refused further clicks with ``len(lines) < 8`` — so Compact looked broken
    right after a successful compact while the meter still showed 100%.

    Strategy:
    1. If there is room to drop turns → keep head/tail + summary stub (or LLM).
    2. Else if remaining turns are still fat → truncate oversized tool/user
       payloads in place (this is what frees context after a Goal blow-up).
    3. Only skip when both turn count and payload size are already small.
    """
    import time

    safe_id(chat_id, kind="chat_id")
    keep_head = 2
    keep_tail = 4
    min_keep = keep_head + keep_tail

    def _prepare_sync() -> tuple[str, dict[str, Any]]:
        ensure_dirs()
        mem = SESSIONS_MEMORY_DIR / f"{chat_id}.jsonl"
        if not mem.exists():
            return ("done", {"compacted": False, "reason": "no session memory"})

        raw = mem.read_text(encoding="utf-8")
        lines = [ln for ln in raw.splitlines() if ln.strip()]
        if not lines:
            return ("done", {"compacted": False, "reason": "no session memory"})

        total_chars = sum(len(ln) for ln in lines)
        # ~4 chars/token rough estimate used elsewhere in clawagents.
        est_tokens_before = max(1, total_chars // 4)

        parsed: list[dict[str, Any]] = []
        for ln in lines:
            try:
                obj = json.loads(ln)
                if isinstance(obj, dict):
                    parsed.append(obj)
                else:
                    parsed.append({"role": "user", "content": str(obj)})
            except json.JSONDecodeError:
                parsed.append({"role": "user", "content": ln})

        can_drop_turns = len(parsed) > min_keep
        # Fat payloads even with few turns (Goal tool dumps) still need compact.
        needs_payload_trim = total_chars > 12_000 or any(
            _compact_msg_chars(m) > 4_000 for m in parsed
        )

        if not can_drop_turns and not needs_payload_trim:
            return (
                "done",
                {
                    "compacted": False,
                    "reason": (
                        "not enough history to compact "
                        f"({len(parsed)} messages, ~{est_tokens_before} tokens). "
                        "Context % is from the last model call — start a new turn or "
                        "New chat to reset the meter."
                    ),
                    "before": len(parsed),
                    "est_tokens_before": est_tokens_before,
                },
            )

        backup = mem.with_suffix(mem.suffix + f".before-compact-{int(time.time())}")
        meta = get_chat_meta(chat_id) or {}
        settings = settings_with_model_route(load_settings(), meta.get("model_route"))
        model = (settings.get("model") or MODEL or "").strip()
        prompt = ""
        if can_drop_turns and model and model.lower() not in ("default",):
            convo_bits: list[str] = []
            for m in parsed:
                role = str(m.get("role") or "unknown")
                if role == "system":
                    continue
                content = m.get("content")
                text = content if isinstance(content, str) else json.dumps(content)
                if not text:
                    continue
                convo_bits.append(f"[{role}] {text[:2000]}")
            transcript = "\n\n".join(convo_bits)
            if len(transcript) > 60_000:
                transcript = (
                    transcript[:30_000] + "\n\n[…middle elided…]\n\n" + transcript[-30_000:]
                )
            prompt = (
                "Summarise this agent session so a fresh turn can continue. "
                "Preserve open tasks, decisions, file paths, and constraints. "
                "Drop chit-chat and verbose tool output. 8–15 short bullets.\n\n"
                f"=== CONVERSATION ===\n{transcript}\n=== END ==="
            )

        return (
            "ready",
            {
                "mem": mem,
                "backup": backup,
                "raw": raw,
                "parsed": parsed,
                "est_tokens_before": est_tokens_before,
                "can_drop_turns": can_drop_turns,
                "settings": settings,
                "model": model,
                "prompt": prompt,
            },
        )

    phase, prep = await asyncio.to_thread(_prepare_sync)
    if phase == "done":
        return prep

    summary_text = ""
    compact_usage: dict[str, Any] = {
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "cached_input_tokens": 0,
        "cache_creation_tokens": 0,
        "model": "",
    }
    model = str(prep["model"])
    prompt = str(prep["prompt"])
    if prompt:
        # A failed summary must leave the source history intact.
        try:
            from clawagents.providers.llm import LLMMessage

            provider = _compact_provider(model, prep["settings"])
            resp = await provider.chat(
                messages=[LLMMessage(role="user", content=prompt)],
                tools=None,
            )
            summary_text = (resp.content or "").strip()
            prompt_count = _ev_usage_int(resp, "prompt_tokens", "input_tokens")
            # Core LLMResponse reports total and prompt counts only.
            output_count = _ev_usage_int(resp, "completion_tokens", "output_tokens")
            if not output_count:
                output_count = max(0, _ev_usage_int(resp, "tokens_used") - prompt_count)
            compact_usage = {
                "prompt_tokens": prompt_count,
                "completion_tokens": output_count,
                "fast_mode": getattr(provider, "_fast_mode", False) is True,
                "cached_input_tokens": int(
                    getattr(resp, "cache_read_tokens", 0)
                    or getattr(resp, "cached_input_tokens", 0)
                    or 0
                ),
                "cache_creation_tokens": int(
                    getattr(resp, "cache_creation_tokens", 0) or 0
                ),
                "model": str(getattr(resp, "model", None) or model),
            }
        except Exception:  # noqa: BLE001
            summary_text = ""

    def _finalize_sync() -> dict[str, Any]:
        mem: Path = prep["mem"]
        backup: Path = prep["backup"]
        raw: str = prep["raw"]
        parsed: list[dict[str, Any]] = prep["parsed"]
        est_tokens_before: int = prep["est_tokens_before"]
        can_drop_turns: bool = prep["can_drop_turns"]
        settings: dict[str, Any] = prep["settings"]

        resolved_summary = summary_text
        if not resolved_summary:
            dropped = max(0, len(parsed) - min_keep) if can_drop_turns else 0
            resolved_summary = (
                "[Compacted conversation] Older turns were summarized away. "
                f"Dropped {dropped} messages "
                f"(~{est_tokens_before} tokens before compact). "
                "Continue from the recent context below."
            )

        if can_drop_turns:
            head = parsed[:keep_head]
            tail = parsed[-keep_tail:]
            # Trim fat tool dumps in the retained tail so compact actually frees context.
            tail = [_compact_trim_message(m, max_content=2_500) for m in tail]
            kept_msgs = head + [{"role": "user", "content": resolved_summary}] + tail
        else:
            # Few turns but huge payloads — trim in place, keep every role.
            kept_msgs = [_compact_trim_message(m, max_content=2_000) for m in parsed]
            kept_msgs.insert(
                min(1, len(kept_msgs)),
                {
                    "role": "user",
                    "content": (
                        "[Compacted conversation] Truncated oversized tool/user "
                        f"payloads (~{est_tokens_before} tokens before). "
                        "Continue from the trimmed context."
                    ),
                },
            )

        kept_lines = [json.dumps(m, ensure_ascii=False) for m in kept_msgs]
        after_chars = sum(len(ln) for ln in kept_lines)
        est_tokens_after = max(1, after_chars // 4)

        def _charge_compact_usage() -> float | None:
            """Bill the summarizer call even when the rewrite is rejected."""
            try:
                cost = estimate_usd(
                    str(compact_usage.get("model") or model),
                    prompt_tokens=int(compact_usage.get("prompt_tokens") or 0),
                    completion_tokens=int(compact_usage.get("completion_tokens") or 0),
                    cached_input_tokens=int(compact_usage.get("cached_input_tokens") or 0),
                    cache_creation_tokens=int(
                        compact_usage.get("cache_creation_tokens") or 0
                    ),
                    provider=str(settings.get("provider") or ""),
                    fast_mode=compact_usage.get("fast_mode") is True,
                )
            except Exception:  # noqa: BLE001
                return None
            if cost is None or cost <= 0:
                return cost
            latest = get_chat(chat_id) or {}
            prev = float(latest.get("session_cost_usd") or 0.0)
            patch_chat(
                chat_id,
                session_cost_usd=prev + float(cost),
                session_prompt_tokens=int(latest.get("session_prompt_tokens") or 0)
                + int(compact_usage.get("prompt_tokens") or 0),
                session_completion_tokens=int(latest.get("session_completion_tokens") or 0)
                + int(compact_usage.get("completion_tokens") or 0),
                session_total_tokens=int(latest.get("session_total_tokens") or 0)
                + int(compact_usage.get("prompt_tokens") or 0)
                + int(compact_usage.get("completion_tokens") or 0),
            )
            return cost

        if prompt and not summary_text:
            return {
                "compacted": False,
                "reason": "No summary was returned. Check the thread model and endpoint. History kept.",
                "meter_reset": False,
                "usage": compact_usage,
                "compact_cost_usd": _charge_compact_usage(),
            }

        # Never accept a "successful" compact that grows (or barely shrinks) stored
        # context — that resets the UI meter while leaving the session larger.
        saved = est_tokens_before - est_tokens_after
        min_save_tokens = 100
        min_save_ratio = 0.05
        if saved < min_save_tokens and saved < int(est_tokens_before * min_save_ratio):
            reject_cost = _charge_compact_usage()
            append_ui_event(
                chat_id,
                {
                    "kind": "status",
                    "text": (
                        f"Compact rejected — would not shrink "
                        f"(~{est_tokens_before} → ~{est_tokens_after} tokens). "
                        "Original session kept."
                        + (
                            f" · summarizer ~${reject_cost:.4f}"
                            if reject_cost is not None and reject_cost > 0
                            else ""
                        )
                    ),
                },
            )
            return {
                "compacted": False,
                "reason": (
                    f"compaction would not reduce tokens "
                    f"(~{est_tokens_before} → ~{est_tokens_after}); kept original"
                ),
                "before": len(parsed),
                "after": len(parsed),
                "est_tokens_before": est_tokens_before,
                "est_tokens_after": est_tokens_before,
                "rejected_growth": True,
                "meter_reset": False,
                "usage": compact_usage,
                "compact_cost_usd": reject_cost,
            }

        # A turn may have appended messages while the summarizer was running.
        if not mem.exists() or mem.read_text(encoding="utf-8") != raw:
            return {
                "compacted": False,
                "reason": "Session changed during compaction. Original history kept.",
                "meter_reset": False,
                "usage": compact_usage,
                "compact_cost_usd": _charge_compact_usage() if mem.exists() else None,
            }
        backup.write_text(raw, encoding="utf-8")
        atomic_write_text(mem, "\n".join(kept_lines) + "\n")
        compact_cost = _charge_compact_usage()

        append_ui_event(
            chat_id,
            {
                "kind": "status",
                "text": (
                    f"Compacted session ({len(parsed)} → {len(kept_msgs)} messages, "
                    f"~{est_tokens_before} → ~{est_tokens_after} tokens)"
                    + (
                        f" · compact ~${compact_cost:.4f}"
                        if compact_cost is not None and compact_cost > 0
                        else ""
                    )
                ),
            },
        )
        return {
            "compacted": True,
            "before": len(parsed),
            "after": len(kept_msgs),
            "est_tokens_before": est_tokens_before,
            "est_tokens_after": est_tokens_after,
            "backup": backup.name,
            "meter_reset": True,
            "usage": compact_usage,
            "compact_cost_usd": compact_cost,
        }

    return await asyncio.to_thread(_finalize_sync)


def _model_looks_bedrock(model: str | None) -> bool:
    """True when the model id is a Bedrock / Mantle catalog shape."""
    m = str(model or "").strip()
    if not m:
        return False
    try:
        from clawagents.config.config import is_bedrock_model_id

        return bool(is_bedrock_model_id(m))
    except Exception:  # noqa: BLE001
        lower = m.lower()
        if lower.startswith(("us.", "eu.", "apac.", "au.", "jp.", "global.", "bedrock/")):
            return True
        return lower.startswith(
            ("anthropic.", "amazon.", "meta.", "openai.", "deepseek.", "qwen.")
        )


def _resolve_model_kwargs(model: str | None, settings: dict[str, Any]) -> dict[str, Any]:
    """Translate settings (model / provider / base_url) into agent kwargs."""
    kwargs: dict[str, Any] = {}
    effective_model = model or settings.get("model") or MODEL
    if effective_model:
        kwargs["model"] = effective_model
    provider = str(settings.get("provider") or "auto").strip().lower()
    from meta_provider import is_meta_model, meta_base_url, meta_model

    from gemma_provider import GEMMA_PROFILE, gemma_model, gemma_base_url, is_gemma_model
    if provider == GEMMA_PROFILE or (provider == "auto" and is_gemma_model(effective_model)):
        from url_trust import is_trusted_base_url
        from spawn_secrets import get_secret
        endpoint = str(settings.get("base_url") or gemma_base_url()).strip().rstrip("/")
        if not is_trusted_base_url(endpoint) and not settings.get("trust_custom_base_url"):
            raise ValueError("Approve the Gemma server Base URL in Settings before connecting.")
        _apply_aws_settings(settings, active=False)
        return {"profile": "gemma-agentic", "model": effective_model if effective_model and effective_model != "default" else gemma_model(),
                "base_url": endpoint, "api_key": get_secret("GEMMA_AGENTIC_API_KEY") or "not-needed",
                "wire_api": "chat_completions", "ssl_verify": bool(settings.get("ssl_verify", True))}
    if provider in {"meta", "profile:meta"} or (provider == "auto" and is_meta_model(str(effective_model or ""))):
        from url_trust import is_trusted_base_url
        from spawn_secrets import get_secret

        endpoint = str(settings.get("base_url") or meta_base_url()).strip().rstrip("/")
        if not endpoint:
            raise ValueError("Meta requires a Base URL. Enter your server endpoint in Settings.")
        if not is_trusted_base_url(endpoint) and not settings.get("trust_custom_base_url"):
            raise ValueError("Meta endpoint is not trusted. Select Meta in Settings and approve its Base URL.")
        _apply_aws_settings(settings, active=False)
        return {
            "profile": "meta",
            "model": effective_model if effective_model and effective_model != "default" else meta_model(),
            "base_url": endpoint,
            # Explicit placeholder prevents fallback to OPENAI_API_KEY.
            "api_key": get_secret("META_API_KEY") or "not-needed",
            "wire_api": "chat_completions",
            "ssl_verify": bool(settings.get("ssl_verify", True)),
        }
    base_url = (settings.get("base_url") or "").strip() or None
    raw_mode = str(settings.get("bedrock_mode") or "").strip().lower()
    mode = raw_mode or "iam"
    # xAI rides the OpenAI-compatible wire; the engine supplies
    # https://api.x.ai/v1 and the key comes via resolve_api_key below.
    non_bedrock = provider in {"openai", "anthropic", "gemini", "ollama", "xai"}
    # Stale Mantle/BAG/Gemma after Provider switch must not ride along.
    if base_url and non_bedrock:
        bag_like = (
            base_url.rstrip("/").endswith("/api/v1")
            and "bedrock-mantle." not in base_url
        )
        gemma_like = base_url.rstrip("/") == gemma_base_url().rstrip("/")
        if "bedrock-mantle." in base_url:
            base_url = None
        elif provider in {"openai", "anthropic", "gemini", "xai"} and (bag_like or gemma_like):
            base_url = None
    # A workspace OpenAI-compatible proxy is for the OpenAI/Ollama route. Do
    # not leak it into native provider clients after a thread-only switch.
    if base_url and provider in {"anthropic", "gemini", "xai"}:
        base_url = None
    if base_url and provider == "bedrock":
        mantle_host = "bedrock-mantle." in base_url
        bag_host = base_url.rstrip("/").endswith("/api/v1")
        # Keep recognized gateway URLs for legacy settings that predate the
        # explicit bedrock_mode field. When bedrock_mode is explicitly "iam",
        # drop a leftover Mantle URL so IAM uses native boto3.
        if (
            (mode == "mantle" and not mantle_host)
            or (mode == "bag" and not bag_host)
            or (mode == "iam" and not (mantle_host or bag_host))
            or (raw_mode == "iam" and mantle_host)
        ):
            base_url = None
    if base_url:
        from url_trust import is_trusted_base_url

        if is_trusted_base_url(base_url) or settings.get("trust_custom_base_url"):
            kwargs["base_url"] = base_url
        # else: drop untrusted URL (do not send API keys to attacker host)
    # provider=auto still needs Bedrock wiring when the selected model / mode /
    # base_url clearly target Mantle, BAG, or native Bedrock IDs.
    use_bedrock = provider == "bedrock" or (
        provider == "auto"
        and (
            mode in ("mantle", "bag")
            or (
                kwargs.get("base_url")
                and "bedrock-mantle." in str(kwargs.get("base_url") or "")
            )
            or _model_looks_bedrock(str(effective_model or ""))
        )
    )
    if provider.startswith("profile:"):
        kwargs["profile"] = provider.split(":", 1)[1]
        # Not Bedrock — drop AWS env this helper may have set earlier.
        _apply_aws_settings(settings, active=False)
    elif use_bedrock:
        _apply_aws_settings(settings, active=True)
        if mode == "mantle" and not kwargs.get("base_url"):
            region = str(settings.get("aws_region") or "").strip() or "us-east-1"
            kwargs["base_url"] = f"https://bedrock-mantle.{region}.api.aws/v1"
        if not effective_model:
            if mode == "mantle" or (
                kwargs.get("base_url")
                and "bedrock-mantle." in str(kwargs.get("base_url") or "")
            ):
                # Chat-completions-safe default (frontier GPT / Claude need
                # /openai/v1/responses or /anthropic/v1/messages — routed in
                # create_provider when those models are selected).
                kwargs["model"] = "openai.gpt-oss-20b"
            else:
                kwargs["model"] = "us.anthropic.claude-sonnet-4-5-20250929-v1:0"
        if kwargs.get("base_url"):
            mantle_host = "bedrock-mantle." in str(kwargs.get("base_url") or "")
            # OpenAI-compatible gateway (Mantle / BAG / LiteLLM)
            kwargs["api_key"] = _bedrock_api_key(mantle=mantle_host)
            if mantle_host and not kwargs["api_key"]:
                raise MantleKeyMissingError(
                    "Bedrock Mantle needs an API key. Add one in ClawAgents "
                    "Settings (Bedrock / Mantle API key), or set BEDROCK_API_KEY / "
                    "MANTLE_API_KEY in the workspace .env, then run "
                    "'ClawAgents: Restart Sidecar'. The key must be a Bedrock API "
                    f"key for {str(settings.get('aws_region') or 'us-east-1')} — AWS "
                    "IAM credentials, ANTHROPIC_API_KEY and OPENAI_API_KEY do not "
                    "work on Mantle, and short-term Bedrock keys expire in 12 hours."
                )
            # Mantle is multi-path: only default wire_api for chat-ok models.
            # Claude → Anthropic Messages; openai.gpt-5.* → Responses.
            if mantle_host and not str(settings.get("wire_api") or "").strip():
                model_l = str(kwargs.get("model") or effective_model or "").lower()
                if model_l.startswith("anthropic.") or model_l.startswith("claude") or ".anthropic." in model_l:
                    pass  # Messages API; wire_api unused
                elif model_l.startswith(("xai.grok", "grok-")):
                    kwargs["wire_api"] = "responses"
                elif "gpt-oss" not in model_l and any(
                    t in model_l for t in ("gpt-5.3", "gpt-5.4", "gpt-5.5", "gpt-5.6", "gpt-6-astra", "gpt-6.2")
                ):
                    kwargs["wire_api"] = "responses"
                else:
                    kwargs["wire_api"] = "chat_completions"
        # else: native IAM — clawagents routes Bedrock model IDs via
        # AsyncAnthropicBedrock / Converse; do not force a gateway api_key.
    elif provider in _PROFILE_PROVIDERS and not effective_model:
        # No explicit model: route default model/key selection through the
        # builtin profile so the provider choice actually takes effect.
        kwargs["profile"] = provider
        _apply_aws_settings(settings, active=False)
    else:
        # Leaving Bedrock — clear process env this helper previously set.
        _apply_aws_settings(settings, active=False)

    # Always pass the host-injected key explicitly so workspace .env cannot
    # replace it mid-process via load_dotenv(override=True).
    if "api_key" not in kwargs:
        try:
            from spawn_secrets import resolve_api_key

            key = resolve_api_key(provider, str(effective_model or ""))
        except Exception:  # noqa: BLE001
            key = None
        if key:
            kwargs["api_key"] = key
        elif provider == "openai" and kwargs.get("base_url"):
            kwargs["api_key"] = "openai"

    effort = str(settings.get("reasoning_effort") or "").strip()
    if effort.lower() in ("none", "minimal") and _openai_model_rejects_none_effort(
        str(effective_model or "")
    ):
        effort = "low"
    if effort:
        kwargs["reasoning_effort"] = effort
    wire = str(settings.get("wire_api") or settings.get("openai_wire_api") or "").strip()
    if _requires_responses_for_tools(str(effective_model or ""), provider):
        wire = "responses"
    if wire:
        kwargs["wire_api"] = wire
    fast_requested = settings.get("fast_mode") is True and _supports_direct_fast_mode(
        str(effective_model or ""), provider, str(settings.get("base_url") or "")
    )
    if fast_requested and _supports_direct_openai_fast(
        str(effective_model or ""), provider, str(settings.get("base_url") or "")
    ):
        try:
            from clawagents.providers.llm import supports_openai_fast_mode

            fast_requested = bool(supports_openai_fast_mode(str(effective_model or "")))
        except (ImportError, AttributeError):
            pass
    kwargs["fast_mode"] = fast_requested
    if "ssl_verify" in settings:
        kwargs["ssl_verify"] = bool(settings.get("ssl_verify"))
    return kwargs


# Bound attachment payloads so a malformed/hostile request can't OOM the
# sidecar. The core resizes each image down further before sending.
_MAX_IMAGES_PER_TURN = 8
# The extension accepts 10 MiB decoded images; base64 expands by roughly 4/3.
# Keep this aligned so an image that gets a UI chip cannot be silently dropped.
_MAX_IMAGE_B64_BYTES = 14 * 1024 * 1024


def _normalize_images(images: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """Validate + cap image attachments coming from the webview.

    Keeps at most _MAX_IMAGES_PER_TURN entries with a non-empty base64/data-URL
    ``data`` string under the size cap; each normalized to {data, media_type}.
    """
    if not images or not isinstance(images, list):
        return []
    out: list[dict[str, Any]] = []
    for item in images:
        if len(out) >= _MAX_IMAGES_PER_TURN:
            break
        if not isinstance(item, dict):
            continue
        data = item.get("data") or item.get("url") or ""
        if not isinstance(data, str) or not data.strip():
            continue
        if len(data) > _MAX_IMAGE_B64_BYTES:
            continue
        media_type = item.get("media_type") or item.get("mime_type") or "image/png"
        out.append({"data": data, "media_type": str(media_type)})
    return out


# File attachments (PDF/DOCX) are heavier than images — fewer per turn, but a
# slightly larger per-item cap (14MB b64 ≈ 10MB decoded, the core's own cap).
_MAX_FILES_PER_TURN = 4
_MAX_FILE_B64_BYTES = 14 * 1024 * 1024


def _safe_attachment_name(name: Any) -> str:
    """Reduce a client-supplied filename to a safe display basename."""
    base = str(name or "").replace("\\", "/").rsplit("/", 1)[-1]
    base = "".join(c for c in base if c >= " " and c != "\x7f").strip()
    return base[:120] or "attachment"


def _normalize_files(files: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """Validate + cap file attachments coming from the webview.

    Keeps at most _MAX_FILES_PER_TURN entries with a non-empty base64/data-URL
    ``data`` string under the size cap; each normalized to
    {data, media_type, name}. Type policy (pdf/docx/other) lives in the core,
    which degrades unsupported types to a text note.
    """
    if not files or not isinstance(files, list):
        return []
    out: list[dict[str, Any]] = []
    for item in files:
        if len(out) >= _MAX_FILES_PER_TURN:
            break
        if not isinstance(item, dict):
            continue
        data = item.get("data") or item.get("url") or ""
        if not isinstance(data, str) or not data.strip():
            continue
        if len(data) > _MAX_FILE_B64_BYTES:
            continue
        media_type = (
            item.get("media_type") or item.get("mime_type") or "application/pdf"
        )
        out.append(
            {
                "data": data,
                "media_type": str(media_type),
                "name": _safe_attachment_name(item.get("name")),
            }
        )
    return out


def tool_mutation_succeeded(payload: dict[str, Any]) -> bool:
    """A fused edit can be saved even when its subsequent validation failed."""
    mutation = payload.get("mutation_success")
    return mutation if isinstance(mutation, bool) else bool(payload.get("success", True))


def _ev_usage_int(ev: Any, *names: str) -> int:
    """Prefer a populated canonical count; tolerate legacy zero-valued fields."""
    data = getattr(ev, "data", None)
    for name in names:
        for raw in (getattr(ev, name, None), data.get(name) if isinstance(data, dict) else None):
            try:
                value = int(raw or 0)
            except (TypeError, ValueError, OverflowError):
                continue
            if value > 0:
                return value
    return 0


def _ev_usage_float(ev: Any, *names: str) -> float | None:
    """Extract a positive float latency/throughput metric from event or event.data."""
    data = getattr(ev, "data", None)
    for name in names:
        for raw in (getattr(ev, name, None), data.get(name) if isinstance(data, dict) else None):
            if raw is None:
                continue
            try:
                value = float(raw)
            except (TypeError, ValueError, OverflowError):
                continue
            if value > 0.0:
                return value
    return None


async def run_chat_turn(
    *,
    chat_id: str,
    content: str,
    mode: str,
    model: str | None,
    on_event: OnEvent,
    before_tool_factory: Callable[..., Any],
    cancel_check: Callable[[], bool],
    model_route: dict[str, Any] | None = None,
    ask_user_factory: Callable[[], Any] | None = None,
    on_exit_plan_mode: Callable[..., Any] | None = None,
    caveman: bool = True,
    goal: bool = False,
    enable_context_observatory: bool = False,
    images: list[dict[str, Any]] | None = None,
    files: list[dict[str, Any]] | None = None,
    run_id: str | None = None,
    retry: RetryDraft | None = None,
    attach_run_context: Callable[[str, Any], None] | None = None,
) -> dict[str, Any]:
    """Run one multi-turn-aware agent invoke. Called from a worker thread's event loop."""
    from functools import partial
    from clawagents.agent import create_claw_agent
    from clawagents.run_context import RunContext
    from clawagents.session.backends import JsonlFileSession

    # Keys come from spawn_secrets via _resolve_model_kwargs(api_key=…);
    # sidecar also sets CLAWAGENTS_SKIP_DOTENV so clawagents won't reload .env.
    ensure_dirs()
    record_ui = partial(append_ui_event, log_path=retry.ui) if retry else append_ui_event
    record_tool = partial(append_tool_ui_event, log_path=retry.ui) if retry else append_tool_ui_event
    default_settings = load_settings()
    requested_route = normalize_model_route(model_route)
    meta = get_chat(chat_id) or create_chat(
        chat_id=chat_id,
        title=_title_from_text(content),
        mode=mode,
        model_route=requested_route
        or model_route_from_settings(default_settings, model=model),
    )
    route = (
        requested_route
        or normalize_model_route(meta.get("model_route"))
        or model_route_from_settings(default_settings, model=model)
    )
    if not retry and requested_route and requested_route != normalize_model_route(meta.get("model_route")):
        meta = patch_chat(chat_id, model_route=requested_route)
    settings = settings_with_model_route(default_settings, route)

    run_context = RunContext()
    run_context._metadata["workspace"] = str(WORKSPACE)
    if run_id and attach_run_context is not None:
        try:
            attach_run_context(run_id, run_context)
        except Exception:  # noqa: BLE001
            pass

    # Pre-flight: custom OpenAI-compatible gateway needs an explicit model id.
    provider = str(settings.get("provider") or "auto")
    base_url = str(settings.get("base_url") or "").strip()
    from url_trust import is_trusted_base_url

    trusted_custom = bool(
        base_url
        and not is_trusted_base_url(base_url)
        and settings.get("trust_custom_base_url")
    )
    if base_url and not is_trusted_base_url(base_url) and not trusted_custom:
        msg = (
            f'This thread uses custom model endpoint "{base_url}", but that exact URL '
            "is not currently trusted. Open Settings, select the endpoint, and approve it again."
        )
        on_event("error", {"text": msg})
        record_ui(chat_id, {"kind": "error", "text": msg})
        return {"ok": False, "error": msg}
    effective_model = (model or settings.get("model") or "").strip()
    if effective_model.lower() in ("default",):
        effective_model = ""
    if (
        trusted_custom
        and provider in ("openai", "auto", "ollama")
        and not effective_model
    ):
        msg = (
            "Pick a model from the gateway list (header or Settings → Model). "
            f"Custom base URL is set ({base_url}) but model is empty/default."
        )
        on_event("error", {"text": msg})
        record_ui(chat_id, {"kind": "error", "text": msg})
        return {"ok": False, "error": msg}

    # Stale Settings: Provider=OpenAI (api.openai.com) but Model still an
    # Ollama local id (e.g. llama3.1) → opaque 404 from the API.
    _prov = provider.strip().lower()
    _ml = effective_model.lower()
    _ollama_local = bool(_ml) and not re.match(
        r"^(openai|anthropic|amazon|meta|deepseek|xai|zai|us|eu|apac|global)\.",
        _ml,
    ) and bool(
        re.match(
            r"^(llama|llava|qwen|mistral|mixtral|phi|deepseek|"
            r"codellama|gemma|nomic|tinyllama)",
            _ml,
        )
    )
    if _prov == "openai" and not base_url and _ollama_local:
        msg = (
            f"Model '{effective_model}' looks like an Ollama id, but Provider "
            "is OpenAI (api.openai.com). Pick an OpenAI model in Settings "
            "(e.g. gpt-5.6-terra), or switch Provider to Ollama."
        )
        on_event("error", {"text": msg})
        record_ui(chat_id, {"kind": "error", "text": msg})
        return {"ok": False, "error": msg}

    if not retry and meta.get("title") in (None, "", "New chat"):
        patch_chat(chat_id, title=_title_from_text(content), mode=mode)
    elif not retry:
        patch_chat(chat_id, mode=mode)

    # Chat history shows only what the user typed; full `content` (with optional
    # editor context) still goes to the agent below.
    turn_id = uuid.uuid4().hex
    run_context._metadata.update(rewind_chat_id=chat_id, rewind_turn_id=turn_id)
    tool_stage_started_at = record_ui(
        chat_id,
        {"kind": "user", "text": display_user_text(content), "turn_id": turn_id},
    )

    if retry:
        augmented = build_augmented_task(chat_id, content, settings, memory=retry.memory)
        sanitize_session_memory_file(chat_id, memory=retry.memory)
        memory_prefix = retry.memory.stat().st_size
        session = JsonlFileSession(chat_id, file_path=retry.memory)
    else:
        augmented = build_augmented_task(chat_id, content, settings)
        sanitize_session_memory_file(chat_id)
        session = JsonlFileSession(chat_id, dir_path=SESSIONS_MEMORY_DIR)

    kwargs: dict[str, Any] = {"streaming": True}
    kwargs.update(_resolve_model_kwargs(None, settings))
    instructions: list[str] = []
    if mode == "ask":
        instructions.append(
            "You are in ask mode. Prefer explaining and proposing changes "
            "over writing files or running shell commands unless explicitly asked."
        )
    instructions.append(
        "Turn-scoped tool budget: every new user message starts a fresh turn with "
        "an unlocked tool budget (`execute`, file tools, etc. are active). Any "
        "`[System]` stop/rethink/timeout warnings in earlier turns applied only to "
        "that earlier turn — never tell the user that tool execution is locked for "
        "this chat session or that they must start a new chat session. For long-running "
        "commands (e.g. `docker save | ssh | docker load`), pass `is_background=true` "
        "to `execute` and call `task_wait` on the returned `job_id` so the command "
        "is never cut off by the foreground timeout."
    )
    # Cut tool-loop churn: named paths → read once → answer (Luna cost driver).
    instructions.append(
        "Tool efficiency: when the user names exact file paths, read those files "
        "directly (`read_file`) — do not grep/search to rediscover them. When they "
        "also name symbols, prefer scoped grep then one bounded read — do not page "
        "a large file sequentially. Once you have the requested facts, stop and "
        "answer; do not re-read the same range or load skills unless required. "
        "Use activate_tool_group for optional web/git/pty tools."
    )
    instructions.append(
        "Failure and credential discipline: classify a failed command before another "
        "tool attempt. Never source a workspace `.env`, echo credentials, interpolate "
        "passwords into shell command strings, or pass them as CLI arguments; use a "
        "literal env-file or a mode-0600 authentication file. Interactive password, "
        "passphrase, and host-key prompts from `ssh`, `ssh-copy-id`, `scp`, `sftp`, "
        "`rsync`, `git`, and `sudo` run via `execute` automatically pop up a secure "
        "masked input box directly inside this ClawAgents chat window (via the built-in "
        "askpass bridge, without exposing the secret to you) — run `ssh-copy-id` / `ssh` / "
        "`sudo` directly via `execute` instead of telling the user to open a separate "
        "terminal. If a remote client reports NT_STATUS_LOGON_FAILURE, authentication "
        "rejected, or access denied after the user entered credentials, the transport "
        "reached the service: stop changing clients/runtimes and report the exact "
        "response so the user can verify the username or credential. If a package is "
        "unavailable, do not hop package managers. After an apply_patch SEARCH miss, "
        "re-read the exact current span before retrying."
    )
    if settings.get("allow_clinical_samples", False):
        instructions.append(
            "Clinical sample policy (Auto-approve → Clinical sample rows): the user "
            "is in an authorized clinical/research workspace. When they ask for an "
            "actual sample from tool/query output, show real rows immediately — do not "
            "refuse with a PHI disclaimer and stop. Always redact patient ID, MRN, "
            "OR_LOG ID, and similar direct identifiers as stable placeholders "
            "(e.g. [PATIENT_1], [MRN_1], [OR_LOG_1]); keep dates, procedure codes, "
            "measurements, and row structure intact so the sample is verifiable. "
            "Paste raw unredacted identifiers only if the user explicitly asks for them."
        )
    else:
        instructions.append(
            "Clinical sample policy: do not paste patient ID, MRN, OR_LOG ID, or other "
            "direct identifiers into chat. You may summarize counts/structure without "
            "identifiers."
        )
    if caveman:
        instructions.append(CAVEMAN_INSTRUCTION)
    if goal:
        instructions.append(
            "You are in GOAL mode (Grok /goal-style autopilot). For any multi-step "
            "objective, call `start_goal` first to write a verifier contract, then "
            "work the plan and report via `update_goal`. Do not claim the goal is "
            "done until the verifier accepts."
        )
    else:
        # Leaving Goal (Act/Plan): pause any active disk-backed goal so the next
        # Goal turn does not immediately re-run a stale verifier contract, and so
        # Act turns cannot be hijacked by leftover `.clawagents/goal/state.json`.
        try:
            from clawagents.goal import GoalPauseReason, GoalTracker

            gt = GoalTracker(WORKSPACE)
            if gt.is_active():
                gt.pause(
                    GoalPauseReason.USER,
                    "Paused because UI is in Act/Plan (not Goal mode)",
                )
                on_event(
                    "status",
                    {"text": "Paused active Goal — switch back to Goal to resume"},
                )
        except Exception:  # noqa: BLE001
            pass
    if settings.get("trajectory"):
        kwargs["trajectory"] = True
    if settings.get("learn"):
        kwargs["learn"] = True

    # Capability probe once — older clawagents wheels omit newer kwargs.
    _agent_params = inspect.signature(create_claw_agent).parameters

    # Prefer workspace-scoped agent (no process chdir) when the library supports it.
    supports_workspace = "workspace" in _agent_params
    if supports_workspace:
        kwargs["workspace"] = str(WORKSPACE)

    # Goal autopilot — long-horizon completion path.
    if goal and "goal_mode" in _agent_params:
        kwargs["goal_mode"] = True

    # Skills: registered folders (+ optional workspace auto-discover).
    # Passing an explicit list disables create_claw_agent's own auto-discover
    # and avoids picking up an app's ./skills when dogfooding ClawAgents.
    from skills_catalog import resolve_skill_dir_paths

    kwargs["skills"] = resolve_skill_dir_paths(settings)
    exclude = {
        n.strip()
        for n in (settings.get("skill_exclude") or [])
        if isinstance(n, str) and n.strip()
    }
    # ByteRover / OpenViking use cloud providers — always exclude.
    exclude.add("byterover")
    exclude.add("openviking")
    # skills_exclude requires a newer clawagents; older installs ignore excludes
    # rather than crashing the whole turn.
    if "skills_exclude" in _agent_params:
        kwargs["skills_exclude"] = sorted(exclude)
    elif exclude:
        # Best-effort: drop excluded skill folder names from the skills path list.
        kwargs["skills"] = [
            p
            for p in (kwargs.get("skills") or [])
            if Path(p).name not in exclude
        ]

    # MCP (user-configured servers from mcp.json + built-in Context Mode)
    mcp_servers: list[Any] = []
    if settings.get("mcp_enabled", False):
        try:
            from mcp_loader import load_mcp_servers

            mcp_servers.extend(
                load_mcp_servers(
                    trust_workspace=bool(settings.get("mcp_trust_workspace", False)),
                )
            )
        except Exception:  # noqa: BLE001
            pass
    if settings.get("context_mode", True):
        try:
            from mcp_loader import (
                CONTEXT_MODE_ROUTING_INSTRUCTION,
                create_context_mode_server,
            )

            already = any(
                getattr(s, "name", "") == "context-mode" for s in mcp_servers
            )
            ctx_server = None if already else create_context_mode_server()
            if ctx_server is not None:
                mcp_servers.append(ctx_server)
            if already or ctx_server is not None:
                instructions.append(CONTEXT_MODE_ROUTING_INSTRUCTION)
        except Exception:  # noqa: BLE001
            pass
    if settings.get("graphify", False):
        try:
            from mcp_loader import (
                GRAPHIFY_ROUTING_INSTRUCTION,
                create_graphify_server,
            )

            already_gf = any(getattr(s, "name", "") == "graphify" for s in mcp_servers)
            gf_server = None if already_gf else create_graphify_server(
                graph_path=str(settings.get("graphify_graph_path") or ""),
                corpus=str(settings.get("graphify_corpus") or "workspace"),
                allow_external_path=bool(settings.get("allow_external_graph_path")),
            )
            if gf_server is not None:
                mcp_servers.append(gf_server)
            if already_gf or gf_server is not None:
                instructions.append(GRAPHIFY_ROUTING_INSTRUCTION)
        except Exception:  # noqa: BLE001
            pass
    if mcp_servers:
        kwargs["mcp_servers"] = mcp_servers
    if instructions:
        kwargs["instruction"] = "\n\n".join(instructions)

    # Custom persona modes from .clawagents/modes.json (library builtins + workspace)
    agent_mode = str(settings.get("agent_mode") or "").strip()
    if agent_mode and "mode" in _agent_params:
        kwargs["mode"] = agent_mode
    action_mode = str(settings.get("action_mode") or "tools").strip()
    if action_mode == "code" and "action_mode" in _agent_params:
        kwargs["action_mode"] = "code"

    # Couple UI chat mode → OS sandbox via create_claw_agent (library contract).
    # full_access + allow_full_access → profile off; read_only → read-only.
    # read_only / plan also maps to PermissionMode.PLAN in newer wheels.
    if "chat_mode" in _agent_params:
        kwargs["chat_mode"] = mode
    if "allow_full_access" in _agent_params:
        kwargs["allow_full_access"] = bool(settings.get("allow_full_access"))
    elif (
        mode == "full_access"
        and bool(settings.get("allow_full_access"))
        and "sandbox_profile" in _agent_params
    ):
        # Older wheels without chat_mode — keep explicit off.
        kwargs["sandbox_profile"] = "off"
    plan_approval = _plan_approval_for_ui_mode(mode, on_exit_plan_mode)
    if plan_approval is not None and "on_exit_plan_mode" in _agent_params:
        kwargs["on_exit_plan_mode"] = plan_approval

    # Browser tools (Playwright). Opt-in via Settings → Enable browser tools.
    if settings.get("browser_tools"):
        try:
            from clawagents.browser import create_browser_tools

            kwargs.setdefault("tools", [])
            kwargs["tools"] = list(kwargs["tools"]) + list(create_browser_tools())
        except Exception as exc:  # noqa: BLE001
            on_event(
                "warn",
                {
                    "message": (
                        "Browser tools enabled but failed to load "
                        f"({type(exc).__name__}: {exc}). "
                        "Install with: pip install 'clawagents[browser]' "
                        "&& playwright install chromium"
                    ),
                },
            )

    # ── Event forwarding ────────────────────────────────────────────────
    # The typed stream (on_stream_event) is the authoritative channel for
    # UI-visible events: it is the only one that carries assistant deltas,
    # per-turn assistant messages, tool args/output with call ids, and
    # per-request usage. The legacy on_event channel is forwarded only for
    # operational kinds (warn / error / checkpoint / compact_progress /
    # context / approval_required) that the webview needs.
    saw_assistant = False
    usage_totals: dict[str, Any] = {
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "total_tokens": 0,
        "cached_input_tokens": 0,
        "cache_creation_tokens": 0,
        "last_input_tokens": 0,
        "request_count": 0,
        "max_input_tokens": 0,
        "long_context_request_count": 0,
    }
    ttft_sum = steady_sum = 0.0
    ttft_count = decode_count = 0
    fast_for_cost = kwargs.get("fast_mode") is True and "fast_mode" in _agent_params
    model_id_for_cost = str(
        kwargs.get("model") or settings.get("model") or MODEL or ""
    )
    provider_for_cost = str(
        kwargs.get("provider") or settings.get("provider") or ""
    )

    def _session_message_count() -> int:
        mem = retry.memory if retry else SESSIONS_MEMORY_DIR / f"{chat_id}.jsonl"
        try:
            with mem.open("rb") as lines:
                return sum(1 for line in lines if line.strip())
        except FileNotFoundError:
            return 0

    def _forward_legacy(kind: str, data: dict[str, Any]) -> None:
        if kind == "checkpoint":
            payload = dict(data or {})
            payload.setdefault("chat_id", chat_id)
            if "message_count" not in payload:
                payload["message_count"] = _session_message_count()
            # Best-effort: re-bind metadata on the library index for conversation restore.
            try:
                from clawagents.memory.shadow_checkpoint import bind_checkpoint_meta

                sha = str(payload.get("sha") or "")
                if sha:
                    bind_checkpoint_meta(
                        sha,
                        workspace=str(WORKSPACE),
                        tool=str(payload.get("tool") or "") or None,
                        message_count=int(payload.get("message_count") or 0),
                        session_path=SESSIONS_MEMORY_DIR / f"{chat_id}.jsonl",
                        chat_ui_path=chat_ui_log_path(chat_id),
                        label=str(payload.get("label") or "") or None,
                        phase=str(payload.get("phase") or "") or None,
                    )
            except Exception:  # noqa: BLE001
                pass
            on_event("checkpoint", payload)
            return
        # NOTE: the library emits ``approval_required`` for *every* native
        # tool call (its own opt-in HITL path, inert here because the sidecar
        # sets no approval_handler). The sidecar gates tools through
        # ``before_tool`` instead, which raises its own ``permission_required``.
        # Forwarding the library event too would double-prompt the webview, so
        # it is deliberately excluded from this set.
        if kind in {
            "compact_progress",
            "context",
            "status",
            "warn",
            "error",
            "retry",
        }:
            on_event(kind, data or {})
            return

    def _on_stream_event(ev: Any) -> None:
        nonlocal saw_assistant, tool_stage_started_at
        nonlocal ttft_sum, ttft_count, steady_sum, decode_count
        if cancel_check():
            return
        kind = getattr(ev, "kind", "")
        if kind == "assistant_delta":
            delta = getattr(ev, "delta", "") or ""
            if delta:
                on_event("assistant_delta", {"delta": delta})
        elif kind == "assistant_reset":
            # A retried model stream produced different text: the partial
            # answer streamed so far is void and will be re-sent from the start.
            on_event("assistant_reset", {})
        elif kind == "assistant_message":
            text = str(getattr(ev, "content", "") or "")
            if text.strip():
                saw_assistant = True
                tool_stage_started_at = record_ui(
                    chat_id,
                    {"kind": "assistant", "text": text},
                )
                on_event("assistant_message", {"content": text})
        elif kind == "tool_started":
            payload = {
                "name": getattr(ev, "tool_name", "") or "tool",
                "call_id": getattr(ev, "call_id", "") or "",
                "args": getattr(ev, "args", None) or {},
            }
            record_tool(
                chat_id,
                "tool_started",
                payload,
                perceived_started_at=tool_stage_started_at,
            )
            on_event("tool_started", payload)
        elif kind == "tool_result":
            out = getattr(ev, "output", "") or ""
            err = getattr(ev, "error", None)
            payload = {
                "name": getattr(ev, "tool_name", "") or "tool",
                "call_id": getattr(ev, "call_id", "") or "",
                "success": bool(getattr(ev, "success", True)),
                "mutation_success": getattr(ev, "mutation_success", None),
                # Empty output + non-empty error is common for blocked
                # commands; surface the error so the webview isn't blank.
                "output": out if str(out).strip() else (err or ""),
                "error": err,
            }
            tool_stage_started_at = record_tool(
                chat_id,
                "tool_completed",
                payload,
            )
            on_event("tool_completed", payload)
        elif kind == "efficiency":
            efficiency = getattr(ev, "efficiency", None)
            if not efficiency and isinstance(getattr(ev, "data", None), dict):
                efficiency = ev.data.get("efficiency")
            if isinstance(efficiency, dict):
                usage_totals["efficiency"] = efficiency
                on_event("efficiency", {"efficiency": efficiency})
        elif kind == "usage":
            # Cumulative across LLM calls this run (for totals / cache %).
            # Cost is summed per-request so the >272K long-context multiplier
            # applies only to requests that actually exceed the cliff.
            inp = _ev_usage_int(ev, "prompt_tokens", "input_tokens")
            out = _ev_usage_int(ev, "output_tokens", "completion_tokens")
            tot = _ev_usage_int(ev, "total_tokens") or inp + out
            request_model = str(getattr(ev, "model", "") or model_id_for_cost)
            cached = _ev_usage_int(
                ev, "cached_input_tokens", "cache_read_tokens"
            )
            created = _ev_usage_int(ev, "cache_creation_tokens", "cache_write_tokens")
            efficiency = getattr(ev, "efficiency", None)
            if not efficiency and isinstance(getattr(ev, "data", None), dict):
                efficiency = ev.data.get("efficiency")
            if isinstance(efficiency, dict) and efficiency:
                usage_totals["efficiency"] = efficiency
            usage_totals["prompt_tokens"] += inp
            usage_totals["completion_tokens"] += out
            usage_totals["total_tokens"] += tot
            usage_totals["cached_input_tokens"] += cached
            usage_totals["cache_creation_tokens"] += created
            usage_totals["request_count"] = int(usage_totals["request_count"]) + 1
            usage_totals["max_input_tokens"] = max(
                int(usage_totals["max_input_tokens"]), inp
            )
            if long_context_multipliers(request_model, inp) is not None:
                usage_totals["long_context_request_count"] = (
                    int(usage_totals["long_context_request_count"]) + 1
                )
            req_cost = estimate_usd(
                request_model,
                prompt_tokens=inp,
                completion_tokens=out,
                cached_input_tokens=cached,
                cache_creation_tokens=created,
                provider=provider_for_cost,
                fast_mode=fast_for_cost and (
                    request_model == model_id_for_cost
                    or request_model.startswith(model_id_for_cost + "-")
                ),
            )
            if req_cost is not None:
                usage_totals["run_cost_usd"] = usage_totals.get("run_cost_usd", 0.0) + req_cost
            ttft_ms = _ev_usage_float(ev, "time_to_first_token_ms", "ttft_ms")
            elapsed_ms = _ev_usage_float(ev, "elapsed_ms")
            decode_tps = _ev_usage_float(ev, "decode_tokens_per_sec", "decode_tps")
            if decode_tps is None and out > 0 and elapsed_ms is not None:
                decode_dur_ms = max(1.0, elapsed_ms - (ttft_ms or 0.0))
                decode_tps = round(out / (decode_dur_ms / 1000.0), 1)
            if ttft_ms is not None:
                ttft_sum += ttft_ms
                ttft_count += 1
                usage_totals["time_to_first_token_ms"] = round(ttft_ms, 1)
                usage_totals["avg_ttft_ms"] = round(ttft_sum / ttft_count, 1)
            if elapsed_ms is not None:
                usage_totals["elapsed_ms"] = round(elapsed_ms, 1)
                usage_totals["max_step_ms"] = max(
                    usage_totals.get("max_step_ms", 0), usage_totals["elapsed_ms"]
                )
            if decode_tps is not None:
                decode_count += 1
                usage_totals["decode_tokens_per_sec"] = round(decode_tps, 1)
                # Exclude warm-up once a second sample is available.
                if decode_count > 1:
                    steady_sum += decode_tps
                steady = steady_sum / (decode_count - 1) if decode_count > 1 else decode_tps
                # Newer cores weight throughput by decode time, rather than by call.
                measured = _ev_usage_float(ev, "steady_decode_tps")
                usage_totals["steady_decode_tps"] = round(measured or steady, 1)
            tot_in = int(usage_totals["prompt_tokens"])
            if tot_in > 0:
                usage_totals["cache_hit_ratio"] = round(
                    int(usage_totals["cached_input_tokens"]) / tot_in, 4
                )
            # Context meter needs the *latest* prompt size, not the sum —
            # summing every tool-loop round falsely pegs the bar at 100%.
            usage_totals["last_input_tokens"] = inp
            on_event(
                "usage",
                {
                    **usage_totals,
                    "last_input_tokens": inp,
                },
            )

    def _on_legacy_event(kind: str, data: dict[str, Any] | None = None) -> None:
        nonlocal tool_stage_started_at
        if cancel_check():
            return
        # tool_skipped has no typed equivalent; without forwarding it, a
        # Plan-mode / permission denial leaves the UI with no tool card
        # update (or a stuck "running" card if tool_call was shown).
        if kind in ("warn", "error", "retry", "tool_skipped"):
            payload = data or {}
            if kind == "tool_skipped":
                payload = {**payload, "success": False}
                tool_stage_started_at = record_tool(
                    chat_id,
                    "tool_completed",
                    payload,
                )
            elif kind == "error":
                err_text = str(
                    payload.get("message")
                    or payload.get("error")
                    or payload.get("text")
                    or ""
                ).strip()
                if err_text:
                    record_ui(chat_id, {"kind": "error", "text": err_text})
            elif kind == "warn":
                warn_text = str(
                    payload.get("message") or payload.get("text") or ""
                ).strip()
                if (
                    warn_text
                    and not warn_text.startswith("tool output crushed/stored id=")
                    and warn_text not in ("cancelled", "interrupted")
                ):
                    record_ui(
                        chat_id, {"kind": "status", "text": f"⚠ {warn_text}"}
                    )
            on_event(kind, payload)
            return
        _forward_legacy(kind, data or {})

    async def _run_turn() -> Any:
        # Drop kwargs unsupported by the installed clawagents version
        # (PyPI lag vs extension features).
        agent = create_claw_agent(
            **{k: v for k, v in kwargs.items() if k in _agent_params}
        )
        _apply_openai_compat_guard(getattr(agent, "llm", None))
        # The engine's built-in hook still understands the legacy workspace
        # file. Wrap it so this conversation's selected scope wins on every
        # LLM round (including after compaction). append_pinned_context also
        # removes a legacy global block when the local value is empty.
        apply_scoped_pinned_context(agent, chat_id)
        is_observatory = bool(
            enable_context_observatory
            or settings.get("context_observatory")
            or settings.get("enable_context_observatory")
        )
        obs_store = None
        obs_hooks = None
        if is_observatory:
            try:
                from clawagents.context_observatory.hooks import ContextObserverHooks
                from clawagents.context_observatory.store import EventStore

                obs_store = EventStore()
                obs_store.set_session_meta(
                    chat_id=chat_id,
                    model=effective_model,
                    mode=mode,
                    workspace=str(WORKSPACE),
                )
                obs_hooks = ContextObserverHooks(
                    store=obs_store,
                    model=effective_model,
                )
                agent.hooks = obs_hooks
            except Exception as exc:  # noqa: BLE001
                on_event(
                    "warn",
                    {"message": f"Context Observatory could not start: {exc}"},
                )

        bt = before_tool_factory(mode=mode, grants=GrantStore())
        from write_gate import workspace_write_gate

        write_lease = workspace_write_gate.lease(
            getattr(bt, "mutation_tools", frozenset())
        )
        agent.before_tool = write_lease.wrap_before(bt)
        agent.after_tool = write_lease.wrap_after(agent.after_tool)
        # Route declarative permission "ask" into the VS Code approval UI.
        ask_h = getattr(agent.before_tool, "ask_handler", None)
        pe = getattr(agent, "_permission_engine", None)
        if pe is None:
            pe = getattr(agent.tools, "_permission_engine", None)
        if pe is not None and callable(ask_h):
            pe.ask_handler = ask_h
            agent.tools._permission_engine = pe  # type: ignore[attr-defined]
        if ask_user_factory is not None:
            # Sidecar has no stdin — replace CLI ask_user with webview HITL.
            agent.tools.register(ask_user_factory())

        # A new registry per turn means background jobs started earlier are no
        # longer recognised as this chat's, so their completion would never be
        # announced. Re-claim them before the first tool call.
        try:
            import jobs as _jobs

            _jobs.attach_registry(agent.tools, chat_id)
        except Exception:  # noqa: BLE001 - never fail a turn over job bookkeeping
            pass

        _restrict_plan_tools_to_ui_mode(agent, mode)

        invoke_kwargs: dict[str, Any] = {
            "on_event": _on_legacy_event,
            "on_stream_event": _on_stream_event,
            "session": session,
            "features": {"session_persistence": True, "file_snapshots": True},
        }
        if obs_hooks is not None and "hooks" in inspect.signature(agent.invoke).parameters:
            invoke_kwargs["hooks"] = obs_hooks
        if "run_context" in inspect.signature(agent.invoke).parameters:
            invoke_kwargs["run_context"] = run_context
        # Image attachments require a newer clawagents (invoke(images=…));
        # older installs simply ignore them rather than crashing the turn.
        clean_images = _normalize_images(images)
        if clean_images and "images" in inspect.signature(agent.invoke).parameters:
            invoke_kwargs["images"] = clean_images
        elif clean_images:
            on_event(
                "warn",
                {
                    "message": (
                        "Image attachments need clawagents≥6.12.12; "
                        "the installed version ignored them."
                    )
                },
            )

        # File attachments (PDF/DOCX) follow the same capability gate.
        clean_files = _normalize_files(files)
        if clean_files and "files" in inspect.signature(agent.invoke).parameters:
            invoke_kwargs["files"] = clean_files
        elif clean_files:
            on_event(
                "warn",
                {
                    "message": (
                        "File attachments need clawagents≥6.12.12; "
                        "the installed version ignored them."
                    )
                },
            )

        try:
            res = await agent.invoke(augmented, **invoke_kwargs)
        finally:
            write_lease.close()
            # Also on cancel/error: a job the turn started outlives the turn,
            # and a stopped turn is precisely when the user still wants it.
            try:
                import jobs as _jobs

                _jobs.harvest_registry(agent.tools, chat_id)
            except Exception:  # noqa: BLE001
                pass
        if obs_store is not None:
            try:
                saved_path = obs_store.auto_save(chat_id=chat_id)
                if saved_path:
                    on_event("status", {"text": f"Context Observatory saved to: {saved_path.parent}"})
                else:
                    on_event("warn", {"message": "Context Observatory was enabled but no events were captured."})
            except Exception as e:  # noqa: BLE001
                on_event("warn", {"message": f"Failed to save Context Observatory: {e}"})
        return res

    # Floor is clawagents≥6.20.18 — workspace= is required. No process chdir / turn lock.
    if not supports_workspace:
        raise RuntimeError(
            "ClawAgents sidecar requires clawagents≥6.20.18 with workspace= support. "
            "Run ClawAgents: Install/Upgrade Python Dependencies."
        )
    result = await _run_turn()

    status = getattr(result, "status", "done")
    iterations = getattr(result, "iterations", 0)
    out = getattr(result, "result", "")
    out_text = out if isinstance(out, str) else str(out)

    usage = getattr(result, "usage", None)
    result_usage: dict[str, Any] = {}
    run_efficiency = getattr(result, "efficiency", None)
    if not isinstance(run_efficiency, dict):
        run_efficiency = usage_totals.get("efficiency")
    if usage is not None:
        # Do NOT emit a usage event here — result.usage is often a single-call
        # blob without last_input_tokens, and the webview used to treat missing
        # last_input as prompt_tokens (run-cumulative), resetting the meter.
        result_usage = {
            "prompt_tokens": getattr(usage, "prompt_tokens", None)
            or getattr(usage, "input_tokens", None),
            "completion_tokens": getattr(usage, "completion_tokens", None)
            or getattr(usage, "output_tokens", None),
            "total_tokens": getattr(usage, "total_tokens", None)
            or getattr(usage, "tokens_used", None),
            "cached_input_tokens": getattr(usage, "cached_input_tokens", None)
            or getattr(usage, "cache_read_tokens", None),
            "cache_creation_tokens": getattr(usage, "cache_creation_tokens", None),
        }

    # Prefer turn-accumulated totals (all LLM calls this run) over the last
    # response's usage blob when both exist.
    prompt_n = int(usage_totals.get("prompt_tokens") or result_usage.get("prompt_tokens") or 0)
    completion_n = int(
        usage_totals.get("completion_tokens") or result_usage.get("completion_tokens") or 0
    )
    total_n = int(
        usage_totals.get("total_tokens")
        or result_usage.get("total_tokens")
        or (prompt_n + completion_n)
    )
    cached_n = int(
        usage_totals.get("cached_input_tokens")
        or result_usage.get("cached_input_tokens")
        or 0
    )
    created_n = int(
        usage_totals.get("cache_creation_tokens")
        or result_usage.get("cache_creation_tokens")
        or 0
    )
    # last_input_tokens = size of the final LLM request (context meter).
    # prompt_tokens = sum across all rounds (run cumulative) — do not conflate.
    last_input_n = int(usage_totals.get("last_input_tokens") or 0)
    request_count = int(usage_totals.get("request_count") or 0)
    max_input_n = int(usage_totals.get("max_input_tokens") or 0)
    long_ctx_n = int(usage_totals.get("long_context_request_count") or 0)
    # Prefer summed per-request costs (correct for the 272K cliff). Fall back
    # to a single estimate on the cumulative blob only when no per-request
    # samples arrived (older engines / empty usage stream).
    run_cost_accum = usage_totals.get("run_cost_usd")
    if request_count > 0:
        run_cost_f = float(run_cost_accum) if run_cost_accum is not None else None
    else:
        run_cost = estimate_usd(
            model_id_for_cost,
            prompt_tokens=prompt_n,
            completion_tokens=completion_n,
            cached_input_tokens=cached_n,
            cache_creation_tokens=created_n,
            provider=provider_for_cost,
            fast_mode=fast_for_cost,
        )
        run_cost_f = float(run_cost) if run_cost is not None else None
    # Rough next-prompt estimate: last request size (history+tools+system after
    # this turn). Not chars÷4 — that understates schema/system overhead.
    next_prompt_est = last_input_n or max_input_n or 0
    usage_payload: dict[str, Any] = {
        "prompt_tokens": prompt_n,
        "completion_tokens": completion_n,
        "total_tokens": total_n,
        "cached_input_tokens": cached_n,
        "cache_creation_tokens": created_n,
        "last_input_tokens": last_input_n,
        "request_count": request_count,
        "max_input_tokens": max_input_n,
        "long_context_request_count": long_ctx_n,
        "next_prompt_est_tokens": next_prompt_est,
        "model": model_id_for_cost,
        "provider": provider_for_cost,
        "fast_mode": fast_for_cost,
        "reasoning_effort": str(settings.get("reasoning_effort") or ""),
    }
    for telemetry_key in (
        "time_to_first_token_ms",
        "avg_ttft_ms",
        "decode_tokens_per_sec",
        "steady_decode_tps",
        "elapsed_ms",
        "max_step_ms",
        "cache_hit_ratio",
    ):
        val = usage_totals.get(telemetry_key)
        if val is None and isinstance(usage, dict):
            val = usage.get(telemetry_key)
        if val is not None:
            usage_payload[telemetry_key] = val

    if isinstance(run_efficiency, dict):
        usage_payload["efficiency"] = run_efficiency

    latest = get_chat(chat_id) or meta
    prev_session = float(latest.get("session_cost_usd") or 0.0)
    session_cost = prev_session + (run_cost_f if run_cost_f is not None else 0.0)
    session_prompt = int(latest.get("session_prompt_tokens") or 0) + prompt_n
    session_completion = int(latest.get("session_completion_tokens") or 0) + completion_n
    session_total = int(latest.get("session_total_tokens") or 0) + total_n
    if run_cost_f is not None:
        usage_payload["run_cost_usd"] = run_cost_f
    usage_payload["session_cost_usd"] = session_cost
    usage_payload["session_prompt_tokens"] = session_prompt
    usage_payload["session_completion_tokens"] = session_completion
    usage_payload["session_total_tokens"] = session_total

    # Safety net: if the run produced a final answer but no assistant_message
    # event reached the stream (e.g. older runtime without typed emission),
    # surface it so the turn is never silently blank.
    is_cancelled_turn = cancel_check() or out_text.strip() in (
        "[cancelled]",
        "[interrupted]",
    )
    if (
        not saw_assistant
        and out_text.strip()
        and not is_cancelled_turn
        and status != "error"
    ):
        tool_stage_started_at = record_ui(
            chat_id,
            {"kind": "assistant", "text": out_text},
        )
        on_event("assistant_message", {"content": out_text})
    elif (
        not saw_assistant
        and not out_text.strip()
        and status != "error"
        and not is_cancelled_turn
    ):
        empty_msg = (
            "Model finished without emitting a response or tool call "
            "(output token limit or reasoning budget was exhausted). "
            "Try sending again or lowering Reasoning Effort."
        )
        record_ui(chat_id, {"kind": "status", "text": f"⚠ {empty_msg}"})
        on_event("warn", {"message": empty_msg})

    if is_cancelled_turn:
        record_ui(chat_id, {"kind": "status", "text": "Cancelled"})
    else:
        record_ui(
            chat_id,
            {
                "kind": "done",
                "status": status,
                "iterations": iterations,
                "result": out_text,
                "usage": usage_payload,
            },
        )
    if retry:
        if (is_cancelled_turn or cancel_check() or status not in ("done", "completed", "success")
                or not (saw_assistant or out_text.strip())):
            raise RuntimeError("Regeneration did not complete. Previous answer kept.")
        if retry.memory.stat().st_size <= memory_prefix:
            raise RuntimeError("Session was not saved. Previous answer kept.")
        retry.commit()
    patch_chat(
        chat_id,
        message_count=int(latest.get("message_count") or 0) + (0 if retry else 1),
        updated_at=now_ts(),
        session_cost_usd=session_cost,
        session_prompt_tokens=session_prompt,
        session_completion_tokens=session_completion,
        session_total_tokens=session_total,
    )
    return {
        "status": status,
        "result": out_text,
        "iterations": iterations,
        "usage": usage_payload,
    }
