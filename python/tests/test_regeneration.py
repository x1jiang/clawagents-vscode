"""Exercise the real retry endpoints with a local agent and disposable history."""
import json
import threading
from types import SimpleNamespace

import httpx
import pytest

import app
import chats
import paths
import regeneration as retry
from clawagents.providers.llm import LLMMessage


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def history(tmp_path, monkeypatch):
    for mod in (paths, app, chats):
        monkeypatch.setattr(mod, "WORKSPACE", tmp_path)
    for mod in (paths, chats, retry):
        monkeypatch.setattr(mod, "SESSIONS_MEMORY_DIR", tmp_path / "memory")
    for mod in (paths, chats):
        monkeypatch.setattr(mod, "CHATS_DIR", tmp_path / "chats")
    monkeypatch.setattr(paths, "SNAPSHOTS_DIR", tmp_path / "snapshots")
    monkeypatch.setattr(app, "GATEWAY_API_KEY", "fixture")
    for mod in (chats, app):
        monkeypatch.setattr(mod, "load_settings", lambda: {
            "provider": "openai", "model": "gpt-4o", "mcp_enabled": False,
        })
    monkeypatch.setattr("spawn_secrets.resolve_api_key", lambda *args: "test")
    monkeypatch.setattr(chats, "apply_scoped_pinned_context", lambda *args: None)
    monkeypatch.setattr("skills_catalog.resolve_skill_dir_paths", lambda _: [])
    chats.create_chat(chat_id="a", title="Original")
    chats.patch_chat("a", message_count=3)
    ui = paths.chat_ui_log_path("a")
    memory = paths.SESSIONS_MEMORY_DIR / "a.jsonl"
    with memory.open("w") as f:
        for i, task in enumerate(["continue", "other", "continue"]):
            for role, text in (("user", task), ("assistant", f"answer {i}")):
                chats.append_ui_event("a", {"kind": role, "text": text, "turn_id": str(i)})
                print(json.dumps({"role": role, "content": text}), file=f)
    return ui, memory


def client():
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app.create_app()), base_url="http://test",
        headers={"Authorization": "Bearer fixture"},
    )


@pytest.mark.anyio
@pytest.mark.parametrize("outcome", ["done", "error", "cancelled", "empty", "unsaved"])
async def test_preview_and_stream(history, monkeypatch, outcome):
    ui, memory = history
    before = [p.read_bytes() for p in history]

    class Agent:
        tools = SimpleNamespace(tools={}, register=lambda tool: None)
        after_tool = None

        async def invoke(self, task, session, run_context, **kw):
            assert run_context._metadata["rewind_chat_id"] == "a"
            assert run_context._metadata["rewind_turn_id"]
            assert len(await session.get_items()) == 4
            if outcome != "unsaved":
                await session.add_items([LLMMessage(role="user", content=task),
                                         LLMMessage(role="assistant", content="new")])
            assert [p.read_bytes() for p in history] == before
            return SimpleNamespace(
                result="" if outcome == "empty" else "new", iterations=1,
                status=outcome if outcome in ("error", "cancelled") else "done",
            )

    monkeypatch.setattr("clawagents.agent.create_claw_agent", lambda workspace=None: Agent())
    async with client() as c:
        preview = (await c.post("/chats/a/retry-preview")).json()
        assert (await c.post("/chats/a/regenerate")).json() == preview
        assert [p.read_bytes() for p in history] == before
        body = dict(task=preview["task"], chat_id="a", retry_revision=preview["revision"])
        assert (await c.post("/chat/stream", json={**body, "task": "different"})).status_code == 409
        resp = await c.post("/chat/stream", json=body)
        assert resp.status_code == 200
        if outcome == "done":
            assert '"new"' in resp.text, resp.text
            assert (await c.post("/chat/stream", json=body)).status_code == 409
            assert [e["text"] for e in chats.read_ui_events("a") if e["kind"] == "assistant"] == [
                "answer 0", "answer 1", "new",
            ]
            assert json.loads(memory.read_text().splitlines()[-1])["content"] == "new"
            assert chats.get_chat("a")["message_count"] == 3
        else:
            assert "Previous answer kept." in resp.text, resp.text
            assert [p.read_bytes() for p in history] == before
        assert not list(ui.parent.glob(".retry-*"))


def test_mid_commit_recovery_and_stale_draft(history, monkeypatch):
    ui, memory = history
    rev = retry.retry_preview("a")["revision"]
    with retry.stage_retry("a", rev, "continue") as draft:
        ui.write_bytes(ui.read_bytes() + b"\n")
        with pytest.raises(ValueError, match="changed"):
            draft.commit()
    rev = retry.retry_preview("a")["revision"]
    replace = retry.os.replace

    def interrupted(src, dest):
        if dest == ui:
            raise OSError("interrupted")
        replace(src, dest)

    with retry.stage_retry("a", rev, "continue") as draft:
        draft.ui.write_text('{"kind":"user","text":"new"}\n')
        draft.memory.write_text('{"role":"user","content":"new"}\n')
        with monkeypatch.context() as m:
            m.setattr(retry.os, "replace", interrupted)
            with pytest.raises(OSError, match="interrupted"):
                draft.commit()
    assert b"new" in memory.read_bytes() and b"new" not in ui.read_bytes()
    chats.get_chat("a")
    assert retry.retry_preview("a")["task"] == "new"
    assert not list(ui.parent.glob("*.committing"))


def test_large_unicode_prompt_and_mismatched_memory(history):
    ui, memory = history
    text = "长" * 90000
    prefix = ui.read_bytes()
    chats.append_ui_event("a", {"kind": "user", "text": text})
    with ui.open("ab") as out:
        out.write(b"corrupt\n" + b"x" * 70000)
    preview = retry.retry_preview("a")
    assert preview["offset"] == len(prefix)
    assert preview["task"] == text
    with pytest.raises(ValueError, match="do not match"):
        with retry.stage_retry("a", preview["revision"], text):
            pytest.fail("mismatched retry accepted")


def test_repeated_rewind_prompt_requires_identity(history):
    ui, memory = history
    original = ui.read_bytes()
    with pytest.raises(ValueError, match="uniquely"):
        chats.truncate_to_prompt_index("a", 3, user_text="continue")
    assert ui.read_bytes() == original
    chats.truncate_to_prompt_index("a", 3, turn_id="2")
    assert [e["turn_id"] for e in chats.read_ui_events("a") if e["kind"] == "user"] == ["0", "1", "2"]
    assert len(memory.read_text().splitlines()) == 5


@pytest.mark.anyio
async def test_active_run_owns_chat(history):
    run = app._register_run(threading.Event(), chat_id="a")
    try:
        async with client() as c:
            assert (await c.post("/chats/a/retry-preview")).status_code == 409
            assert (await c.post("/chat/stream", json={"chat_id": "a", "task": "new"})).status_code == 409
            assert (await c.delete("/chats/a")).status_code == 409
    finally:
        app._unregister_run(run)


@pytest.mark.anyio
async def test_backfill_in_worker_merges_current_metadata(history, monkeypatch):
    main = threading.get_ident()
    path = paths.chat_meta_path("a")
    meta = json.loads(path.read_text())
    del meta["session_cost_usd"]
    path.write_text(json.dumps(meta))
    original = chats._cost_events

    def during_scan(cid):
        assert threading.get_ident() != main
        path.write_text(json.dumps({**meta, "title": "Renamed"}))
        yield from original(cid)

    monkeypatch.setattr(chats, "_cost_events", during_scan)
    chats.append_ui_event("a", {"kind": "done", "usage": {"run_cost_usd": 0.3}})
    async with client() as c:
        data = (await c.get("/chats/a")).json()
        assert data["title"] == "Renamed"
        assert data["session_cost_usd"] == 0.3
