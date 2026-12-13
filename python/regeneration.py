"""Read-only retry previews and staged, revision-checked turn replacement."""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from threading import RLock
from typing import Iterator

from paths import SESSIONS_MEMORY_DIR, chat_ui_log_path, safe_id

_commit_lock = RLock()


def _revision(path: Path) -> tuple[int, ...] | None:
    try:
        s = path.stat()
    except FileNotFoundError:
        return None
    return s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns


def _version(chat_id: str, ui: Path, memory: Path) -> str:
    rev = (chat_id, _revision(ui), _revision(memory))
    return hashlib.sha256(repr(rev).encode()).hexdigest()


def _last_user(path: Path, key: str) -> tuple[int, dict]:
    """Scan backwards in blocks, keeping only the incomplete line at each boundary."""
    with path.open("rb") as stream:
        end = stream.seek(0, os.SEEK_END)
        suffix = b""
        while end:
            start = max(0, end - 65536)
            stream.seek(start)
            block = stream.read(end - start) + suffix
            pos = len(block)
            while pos:
                split = block.rfind(b"\n", 0, pos)
                if split < 0 and start:
                    break
                line = block[split + 1:pos]
                pos = split
                try:
                    row = json.loads(line)
                except (ValueError, RecursionError):
                    continue
                if isinstance(row, dict) and row.get(key) == "user":
                    return start + split + 1, row
            suffix = block[:max(pos, 0)]
            end = start
    raise ValueError("No matching user turn. The previous answer was kept.")


def _copy_prefix(src: Path, dest: Path, size: int) -> None:
    with dest.open("xb") as out:
        if not size:
            return
        with src.open("rb") as stream:
            while size:
                chunk = stream.read(min(size, 1024 * 1024))
                if not chunk:
                    raise ValueError("History changed during retry")
                out.write(chunk)
                size -= len(chunk)


def _files(chat_id: str) -> tuple[Path, Path, Path]:
    safe_id(chat_id, kind="chat_id")
    ui = chat_ui_log_path(chat_id)
    memory = SESSIONS_MEMORY_DIR / f"{chat_id}.jsonl"
    return ui, memory, ui.parent / f".{chat_id}.committing"


def recover_retry(chat_id: str) -> None:
    """Finish a committed pair after interruption between the two renames."""
    ui, memory, pending = _files(chat_id)
    with _commit_lock:
        if not pending.exists():
            return
        if pending.is_symlink() or not pending.is_dir():
            raise ValueError("Invalid retry state")
        for name, dest in (("memory", memory), ("ui", ui)):
            source = pending / name
            if source.is_symlink():
                raise ValueError("Invalid retry file")
            if source.is_file():
                os.replace(source, dest)
        pending.rmdir()


def retry_preview(chat_id: str) -> dict:
    recover_retry(chat_id)
    ui, memory, _ = _files(chat_id)
    version = _version(chat_id, ui, memory)
    offset, event = _last_user(ui, "kind")
    text = str(event.get("text") or "")
    if not text.strip() or _version(chat_id, ui, memory) != version:
        raise ValueError("No stable prompt to regenerate")
    return {"task": text, "chat_id": chat_id, "revision": version, "offset": offset}


@dataclass
class RetryDraft:
    chat_id: str
    revision: str
    ui: Path
    memory: Path

    def commit(self) -> None:
        ui, memory, pending = _files(self.chat_id)
        for file in (self.ui, self.memory):
            with file.open("rb") as stream:
                os.fsync(stream.fileno())
        with _commit_lock:
            if _version(self.chat_id, ui, memory) != self.revision or pending.exists():
                raise ValueError("Conversation changed. Retry discarded.")
            # Only a completed pair is made visible to crash recovery.
            self.ui.parent.rename(pending)
            recover_retry(self.chat_id)


@contextmanager
def stage_retry(chat_id: str, revision: str, task: str) -> Iterator[RetryDraft]:
    preview = retry_preview(chat_id)
    if preview["revision"] != revision or preview["task"].strip() != task.strip():
        raise ValueError("The requested turn changed. Reload the chat and try again.")
    ui, memory, _ = _files(chat_id)
    with tempfile.TemporaryDirectory(dir=ui.parent, prefix=".retry-") as tmp:
        draft = RetryDraft(chat_id, revision, Path(tmp) / "ui", Path(tmp) / "memory")
        _copy_prefix(ui, draft.ui, preview["offset"])
        offset = 0
        if memory.exists() and memory.stat().st_size:
            offset, user = _last_user(memory, "role")
            content = user.get("content")
            if not isinstance(content, str):
                raise ValueError("Resend the original attachments to repeat this turn.")
            content = content.split("\n\n---\nEditor context:\n", 1)[0]
            if content.startswith("<workspace_system_prompt>"):
                content = content.partition("</workspace_system_prompt>")[2]
            if content.strip() != task.strip():
                raise ValueError("Session and transcript do not match. Previous answer kept.")
        _copy_prefix(memory, draft.memory, offset)
        if _version(chat_id, ui, memory) != revision:
            raise ValueError("Conversation changed. Retry discarded.")
        yield draft
