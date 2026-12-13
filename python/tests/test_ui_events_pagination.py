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
