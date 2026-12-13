"""UI log pagination for long-session chat restore."""

from __future__ import annotations

import json
from pathlib import Path

import chats


def test_read_ui_events_page_tail_and_before(tmp_path: Path, monkeypatch):
    chat_id = "chat_page_test"
    log = tmp_path / "ui.jsonl"
    log.write_text(
        "".join(json.dumps({"kind": "user", "text": f"m{i}"}) + "\n" for i in range(10)),
        encoding="utf-8",
    )

    monkeypatch.setattr(chats, "chat_ui_log_path", lambda cid: log)
    monkeypatch.setattr(chats, "ensure_dirs", lambda: None)

    page = chats.read_ui_events_page(chat_id, tail=3)
    assert page["total"] == 10
    assert page["offset"] == 7
    assert page["has_more"] is True
    assert [e["text"] for e in page["events"]] == ["m7", "m8", "m9"]

    older = chats.read_ui_events_page(chat_id, tail=3, before=page["offset"])
    assert older["offset"] == 4
    assert [e["text"] for e in older["events"]] == ["m4", "m5", "m6"]
    assert older["has_more"] is True

    head = chats.read_ui_events_page(chat_id, tail=4, before=4)
    assert head["offset"] == 0
    assert head["has_more"] is False
    assert [e["text"] for e in head["events"]] == ["m0", "m1", "m2", "m3"]


def test_malformed_rows_and_indexed_pages_share_offsets(tmp_path, monkeypatch):
    log = tmp_path / "events.jsonl"
    monkeypatch.setattr(chats, "chat_ui_log_path", lambda _: log)
    rows = [{"kind": "user" if i % 7 == 0 else "assistant", "text": f"turn {i} 中"} for i in range(515)]
    with log.open("wb") as f:
        for i, row in enumerate(rows):
            if i % 31 == 0:
                f.write(b'\n{\nnull\n42\n[]\n\xff\n')
            f.write(json.dumps(row, ensure_ascii=False).encode() + b'\n')
        f.write(b'{"partial":')
    for _ in range(2):
        for args, start in [({}, 505), ({"before": 257}, 247), ({"around": 257}, 252),
                            ({"around": -2}, 0), ({"around": 999}, 505)]:
            page = chats.read_ui_events_page("test", tail=10, **args)
            assert page == {"events": rows[start:start+10], "total": 515,
                            "offset": start, "has_more": start > 0}
    assert chats.read_ui_events_page("test", before=0)["events"] == []
    assert chats.count_ui_events("test") == len(rows)
    assert chats.read_ui_events("test", offset=252, limit=10) == rows[252:262]
    assert chats.read_ui_events("test", tail=3) == rows[-3:]
    assert [item["event_index"] for item in chats.list_user_event_index("test")] == list(range(0, 515, 7))


def test_page_cache_seeks_and_invalidates_on_changes(tmp_path, monkeypatch):
    log = tmp_path / "events.jsonl"
    monkeypatch.setattr(chats, "chat_ui_log_path", lambda _: log)
    log.write_text('{"kind":"user"}\n' * 1000)
    assert chats.count_ui_events("test") == 1000
    reads = []
    original = chats._log_events

    def tracking(stream):
        reads.append(stream.tell())
        yield from original(stream)

    monkeypatch.setattr(chats, "_log_events", tracking)
    assert len(chats.read_ui_events_page("test", tail=4)["events"]) == 4
    assert reads[-1] > 0
    with log.open("a") as f:
        f.write('{"kind":"done"}\n')
    assert chats.read_ui_events_page("test", tail=1)["events"] == [{"kind": "done"}]
    assert reads[-1] == 0
    log.write_text('{"kind":"A"}\n')
    assert chats.count_ui_events("test") == 1
    other = tmp_path / "replacement"
    other.write_text('{"kind":"B"}\n')
    other.replace(log)
    assert chats.read_ui_events_page("test")["events"] == [{"kind": "B"}]
    assert reads[-1] == 0


def test_preview_cache_is_bounded_isolated_and_revision_aware(tmp_path, monkeypatch):
    log = tmp_path / "nav.jsonl"
    monkeypatch.setattr(chats, "chat_ui_log_path", lambda _: log)
    log.write_text('{"kind":"user","text":"hello"}\n')
    chats.read_ui_events_page("nav")
    original = chats._log_events
    reads = []

    def tracked(stream):
        reads.append(stream.name)
        yield from original(stream)

    monkeypatch.setattr(chats, "_log_events", tracked)
    chats.list_user_event_index("nav")[0]["text"] = "mutated"
    assert chats.list_user_event_index("nav")[0]["text"] == "hello"
    assert not reads
    assert chats.list_user_event_index("nav", preview_chars=3)[0]["text"] == "he…"
    assert len(reads) == 1
    with log.open("a") as f:
        f.write('bad\n{"kind":"user","text":"next"}\n')
    assert chats.list_user_event_index("nav")[-1]["event_index"] == 1
    log.write_text('{"kind":"user","text":"replaced"}\n')
    assert chats.list_user_event_index("nav")[0]["text"] == "replaced"
    monkeypatch.setattr(chats, "_PREVIEW_LIMIT", 1)
    log.write_text('{"kind":"user","text":"many"}\n' * 2)
    assert len(chats.list_user_event_index("nav")) == 2
    assert len(chats.list_user_event_index("nav")) == 2
    assert len(reads) == 5


def test_search_reuses_only_safe_substrings_and_invalidates(tmp_path, monkeypatch):
    log = tmp_path / "search.jsonl"
    monkeypatch.setattr(chats, "chat_ui_log_path", lambda _: log)
    log.write_text('null\n[]\n{"text":"Føø bar"}\nmalformed text\n', encoding="utf-8")
    contains = chats._ui_log_contains
    assert not contains("s", "absent")
    with monkeypatch.context() as ctx:
        ctx.setattr(chats.json, "JSONDecoder", lambda: (_ for _ in ()).throw(AssertionError()))
        assert not contains("s", "still absent")
    assert contains("s", "FØØ")
    assert contains("s", "ø")
    assert not contains("s", "føø baz")
    assert contains("s", "malformed")
    assert not contains("s", "malformed", max_bytes=5)
    assert not contains("s", "absent")
    with log.open("a") as f:
        f.write('{"content":"absent"}\n')
    assert contains("s", "absent")
    replacement = tmp_path / "new"
    replacement.write_text('{"text":"other"}\n')
    replacement.replace(log)
    assert not contains("s", "absent")


def test_history_requests_leave_the_event_loop(tmp_path, monkeypatch):
    import threading
    from fastapi.testclient import TestClient
    import app

    loop = []
    workers = []
    monkeypatch.setattr(app, "_auth_or_401", lambda _: loop.append(threading.get_ident()))
    monkeypatch.setattr(app, "ensure_dirs", lambda: None)
    monkeypatch.setattr(app, "list_chats", lambda: workers.append(threading.get_ident()) or [])
    monkeypatch.setattr(app, "search_chats", lambda q: workers.append(threading.get_ident()) or [])
    with TestClient(app.create_app()) as client:
        assert client.get("/chats").json() == []
        assert client.get("/chats?q=test").json() == []
    assert len(workers) == len(loop) == 2
    assert set(loop).isdisjoint(workers)


def test_owned_append_advances_page_and_preview_together(tmp_path, monkeypatch):
    log = tmp_path / "pages"
    monkeypatch.setattr(chats, "chat_ui_log_path", lambda _: log)
    monkeypatch.setattr(chats, "ensure_dirs", lambda: None)
    log.write_bytes(b'{"kind":"user","text":"line"}\n' * 511)
    chats.read_ui_events_page("id")
    original = chats._log_events
    reads = []

    def track(stream):
        reads.append(stream.tell())
        yield from original(stream)

    monkeypatch.setattr(chats, "_log_events", track)
    for text in ["at stride", "after stride"]:
        chats.append_ui_event("id", {"kind": "user", "text": text})
        assert chats.read_ui_events_page("id", tail=1)["events"][0]["text"] == text
        assert chats.list_user_event_index("id")[-1]["text"] == text
    assert len(reads) == 2 and min(reads) > 0
    assert chats.count_ui_events("id") == 513
    assert chats.list_user_event_index("id")[-1]["event_index"] == 512
    log.write_bytes(b'{"partial":')
    chats.count_ui_events("id")
    chats.append_ui_event("id", {"kind": "user", "text": "after partial"})
    assert chats.count_ui_events("id") == 1
    assert reads[-1] == 0


def test_search_matches_middle_and_tail_beyond_old_limits(tmp_path, monkeypatch):
    log = tmp_path / "history"
    large = json.dumps({"text": "x" * 520000}) + "\n"
    log.write_text(large + '{"text":"middle"}\n' + large +
                   json.dumps({"text": "最後の確認"}) + "\n")
    monkeypatch.setattr(chats, "chat_ui_log_path", lambda cid: tmp_path / cid)
    rows = [{"id": str(i)} for i in range(201)] + [{"id": "history"}]
    monkeypatch.setattr(chats, "list_chats", lambda: rows)
    assert chats.search_chats("middle") == [rows[-1]]
    assert chats.search_chats("最後") == [rows[-1]]
    assert not chats.search_chats("middle", max_chats=200)
    log.write_text('{"text":"new"}\n')
    assert not chats.search_chats("最後")


def test_cleanup_skips_only_verified_prefix(tmp_path, monkeypatch):
    mem = tmp_path / "session"
    monkeypatch.setattr(chats, "ensure_dirs", lambda: None)
    clean = b'{"role":"user","content":"ok"}\n'
    stale = b'{"role":"user","content":"[System] Your last tool failed"}\n'
    mem.write_bytes(clean * 100)
    sanitize = lambda: chats.sanitize_session_memory_file("id", memory=mem)
    assert sanitize() == 0
    original = chats.json.loads
    decoded = []

    def tracked(line, *args, **kwargs):
        decoded.append(line)
        return original(line, *args, **kwargs)

    monkeypatch.setattr(chats.json, "loads", tracked)
    assert sanitize() == 0 and not decoded
    with mem.open("ab") as f:
        f.write(stale)
    assert sanitize() == 1
    assert len([s for s in decoded if s]) == 1
    assert mem.read_bytes().startswith(clean * 100)
    assert b"Prior turn checkpoint" in mem.read_bytes()
    assert sanitize() == 0
    mem.write_bytes(stale + clean * 150)
    assert sanitize() == 1
    assert b"Your last tool failed" not in mem.read_bytes()
    mem.write_bytes(stale[:-4])
    assert sanitize() == 0
    with mem.open("ab") as f:
        f.write(stale[-4:])
    assert sanitize() == 1


def test_metadata_revision_changes_on_same_count_replace(tmp_path, monkeypatch):
    meta = tmp_path / "meta.json"
    meta.write_text('{"id":"a"}')
    log = tmp_path / "events"
    monkeypatch.setattr(chats, "chat_meta_path", lambda _: meta)
    monkeypatch.setattr(chats, "chat_ui_log_path", lambda _: log)
    monkeypatch.setattr(chats, "_migrate_model_route", lambda row, path: row)
    log.write_text('{"text":"a"}\n')
    old = chats.get_chat_meta("a")["events_revision"]
    other = tmp_path / "replace"
    other.write_text('{"text":"b"}\n')
    other.replace(log)
    assert chats.get_chat_meta("a")["events_revision"] != old
